import type { Item, Timeline, TimelineSource } from "../../contracts/editor";
import { libraryDb } from "../library/db";
import { savedQuery } from "../library/collections";
import { NeedsKey, wordsOf } from "../library/transcribe";
import { buildAssetQuery, cursorFor, MAX_LIMIT, type CardRow } from "../library/query";
import { cosineTop, embedRoute, embedTexts, floorOf, rrf, type EmbedRoute } from "../library/embed";
import { deviceEmbedModelKept } from "../lib/device-embed";
import type { ProbeSummary } from "../library/media/probe";
import { LOOKAWAY_KIND } from "../../contracts/devices";
import { isOnline, listDevices } from "../lib/devices";
import { enqueueJob } from "../library/jobs";
import { Waiting } from "./analyze";
import { gazeWanted, onScreen, readGaze, stretches, subtract } from "./lookaway";
import { brollMinFrames } from "./qa";
import { AI_NOTE, ownerOf, plainWhy, readDraft, saveDraft, seesClip, sourcesWorkspace, type EditMeta } from "./store";
import { afterIntro, introAgain } from "./intro";
import { noPicture, sourceOf } from "./timeline";
import type { StepContext } from "./worker";

/**
 * The AI Editor's B-roll step: cutaways from a library collection laid over the speaker track (V2). The speaker track
 * keeps running underneath, so a cutaway never moves his voice or his cuts. The placement rules are code, not a model:
 * no cut in the hook or the CTA, every cutaway MIN..MAX long, his face between two cutaways, each cutaway ends on one
 * of his cuts, and no moment of a clip used twice. Which moment gets which clip is round-robin here: a model planner
 * can replace `pool` later.
 *
 * A cut whose takes have no picture (a voice recording, or a voice made from the script) has no face to keep: its
 * whole picture comes from the collection (placeCover), a shot per stretch of each line, from the first frame to the last.
 */

/** Notes this step writes start with this, so a rerun replaces them. */
export const BROLL_NOTE = "B-roll: ";

/* The rules are written in frames of a 25 fps timeline, the Python engine's; rulesAt() scales them to the timeline's rate. */
/** The hook's first frames stay on his face (about 1.5 s). */
export const HOOK_FRAMES = 37;
/** A cutaway lasts MIN to MAX frames at 25 fps (1.2 s to 2.4 s); the minimum is QA.minBrollS at any rate. */
export const MAX_SHOT_FRAMES = 60;
/** His face between two cutaways is at least this long, else the later cutaway is dropped. */
export const FACE_GAP_FRAMES = 20;
/** A cover of a look-away moves its edge onto a speaker cut this near (frames at 25 fps). */
export const SNAP_FRAMES = 12;

/** The placement rules in frames of a timeline at `fps`. */
export function rulesAt(fps: number) {
  const f = (n: number) => Math.round((n * fps) / 25);
  return { hook: f(HOOK_FRAMES), min: brollMinFrames(fps), max: f(MAX_SHOT_FRAMES), gap: f(FACE_GAP_FRAMES), snap: f(SNAP_FRAMES) };
}

export interface BrollResult {
  timeline: Timeline;
  notes: string[];
}

/** A cutaway's place on the timeline, in timeline frames. */
interface Window {
  rec: number;
  len: number;
}

/** The first source frame, from `from` on, where `frames` fit clear of `taken` (sorted or not) and inside `dur`; null if none does. */
export function freeStart(taken: [number, number][], frames: number, dur: number, from = 0): number | null {
  let s = from;
  for (const [a, b] of [...taken].sort((x, y) => x[0] - y[0])) {
    if (s + frames <= a) break;
    if (s < b) s = b;
  }
  return s + frames <= dur ? s : null;
}

/**
 * One cutaway over each speaker shot long enough to keep his face at its head: from the shot's head (after the face
 * gap, and never in the hook) to its cut, and never past the CTA's start. A shot too long for MAX_SHOT_FRAMES keeps
 * its cut at the end and starts later.
 */
/** Where the CTA starts: the last line's marker, else the end of the picture. */
const ctaOf = (tl: Timeline, picture: number) => (tl.markers.length ? Math.max(...tl.markers.map((m) => m.rec)) : picture);

export function windowsOf(tl: Timeline): Window[] {
  const speaker = [...tl.tracks.V1.items].sort((a, b) => a.rec - b.rec);
  const picture = Math.max(0, ...speaker.map((i) => i.rec + i.len));
  // the CTA is the last line: from its marker to the end of the picture
  const ctaFrom = ctaOf(tl, picture);
  const r = rulesAt(tl.fps);
  const wins: Window[] = [];
  for (const i of speaker) {
    const b = Math.min(i.rec + i.len, ctaFrom);
    let a = Math.max(i.rec + r.gap, r.hook);
    if (b - a > r.max) a = b - r.max;
    if (b - a < r.min) continue;
    const prev = wins[wins.length - 1];
    if (prev && a - (prev.rec + prev.len) < r.gap) continue;
    wins.push({ rec: a, len: b - a });
  }
  return wins;
}

/** Extra matching hooks for B-roll placement: preferred start second inside a clip, and whole-cut topic fallback when a window's own words match nothing. */
export interface BrollMatchOpts {
  startAt?: (text: string, versionId: string) => number | undefined;
  topic?: string;
}

/** The script line spoken at timeline frame `rec`, from the latest marker at or before it. */
const lineAt = (tl: Timeline, rec: number): string =>
  tl.markers
    .filter((m) => m.rec <= rec)
    .sort((a, b) => b.rec - a.rec)[0]?.note ?? "";

/** First free stretch of `frames` in `src`, preferring `sec` (a matched moment inside a long clip) before falling back to frame 0. */
function freeMoment(used: [number, number][], frames: number, src: TimelineSource, sec?: number): number | null {
  if (sec && sec > 0) {
    const from = Math.min(Math.round(sec * src.fps), Math.max(0, src.dur - frames));
    const at = freeStart(used, frames, src.dur, from);
    if (at !== null) return at;
  }
  return freeStart(used, frames, src.dur, 0);
}

/** Candidates for one shot: best matches for `text` (or `topic` when `text` matches nothing), then the rest from `turn`, least-shown first and preferring same orientation on fallback. */
function pickOrder(
  tl: Timeline,
  clips: TimelineSource[],
  taken: Map<string, [number, number][]>,
  turn: number,
  rank: (text: string) => string[],
  text: string,
  topic?: string,
): { order: TimelineSource[]; matchedText: string } {
  const shown = (s: TimelineSource) => taken.get(s.versionId)?.length ?? 0;
  const sameSide = (s: TimelineSource) => (tl.width >= tl.height) === (s.w >= s.h);
  const direct = text ? rank(text) : [];
  const matchedText = direct.length ? text : (topic ?? "");
  const ids = direct.length ? direct : (topic ? rank(topic) : []);
  const fits = ids.flatMap((id) => clips.filter((c) => c.versionId === id));
  const rest = clips.map((_, k) => clips[(turn + k) % clips.length]!).filter((c) => !fits.includes(c));
  // sort is stable: among clips shown equally often, best fit stays first; among fallbacks, same orientation beats opposite
  const order = [...fits]
    .sort((a, b) => shown(a) - shown(b))
    .concat(rest.sort((a, b) => shown(a) - shown(b) || Number(sameSide(b)) - Number(sameSide(a))));
  return { order, matchedText };
}

/**
 * Lays cutaways from `pool` over the speaker track of `tl` (a copy comes back; V1 is untouched). `rank` names the clips
 * that fit what is spoken under each cutaway, best first; a clip shown less often goes before one shown more. A window
 * no clip fits (too short, or every moment of every clip already used) gets a note and no cutaway. `aways`: where the
 * speaker's eyes leave the lens ([a, b) timeline frames, lookaway.ts onScreen): every one is covered edge to edge
 * (coverAways), except in the hook and the CTA, which stay on the face by rule and are noted.
 */
export function placeBroll(
  tl: Timeline,
  pool: TimelineSource[],
  aways: [number, number][] = [],
  rank: (text: string) => string[] = () => [],
  said?: (rec: number, len: number) => string,
  opts: BrollMatchOpts = {},
): BrollResult {
  const out = structuredClone(tl);
  const notes: string[] = [];
  const clips = pool.filter((s, k) => s.dur > 0 && s.w > 0 && pool.findIndex((o) => o.versionId === s.versionId) === k);
  if (!clips.length) {
    out.tracks.V2.items = [];
    return { timeline: out, notes: [`${BROLL_NOTE}no clip with picture in the folder`] };
  }
  const taken = new Map<string, [number, number][]>();
  const placed: Item[] = [];
  let turn = 0;
  for (const w of windowsOf(tl)) {
    const { order, matchedText } = pickOrder(tl, clips, taken, turn, rank, said?.(w.rec, w.len) || lineAt(tl, w.rec), opts.topic);
    const pick = order.flatMap((src) => {
      const frames = Math.round((w.len * src.fps) / tl.fps);
      const start = freeMoment(taken.get(src.versionId) ?? [], frames, src, opts.startAt?.(matchedText, src.versionId));
      return start === null ? [] : [{ src, start, frames }];
    })[0];
    if (!pick) {
      notes.push(`${BROLL_NOTE}no clip has a free moment long enough for the cut at ${w.rec}`);
      continue;
    }
    taken.set(pick.src.versionId, [...(taken.get(pick.src.versionId) ?? []), [pick.start, pick.start + pick.frames]]);
    out.sources[pick.src.versionId] = pick.src;
    placed.push({ src: pick.src.versionId, in: pick.start, len: w.len, rec: w.rec });
    turn = (clips.indexOf(pick.src) + 1) % clips.length;
  }
  out.tracks.V2.items = placed;
  if (aways.length) notes.push(...coverAways(out, aways, clips, taken, rank, said, turn, opts));
  return { timeline: out, notes };
}

const secs = (spans: [number, number][], fps: number) => spans.map(([a, b]) => `${(a / fps).toFixed(1)}–${(b / fps).toFixed(1)} s`).join(", ");

/** Splits one uncovered look-away `[a0, b0)` into snapped MIN..MAX cutaway windows clear of `occupied`, the hook, and the CTA. */
function snapAway(tl: Timeline, occupied: [number, number][], cuts: number[], cta: number, end: number, a0: number, b0: number): Window[] {
  const r = rulesAt(tl.fps);
  const lo = Math.max(0, ...occupied.map(([, e]) => e).filter((e) => e <= a0));
  const hi = Math.min(end, ...occupied.map(([s]) => s).filter((s) => s >= b0));
  // onto the cutaway beside it when the face between would be a sliver, else onto a speaker cut near it
  // never into the hook or the CTA, which keep the face
  const first = Math.max(lo, r.hook);
  const last = Math.min(hi, cta);
  let a = Math.max(first, a0 - lo < r.gap ? lo : Math.min(a0, ...cuts.filter((c) => c <= a0 && a0 - c <= r.snap)));
  let b = Math.min(last, hi - b0 < r.gap ? hi : Math.max(b0, ...cuts.filter((c) => c >= b0 && c - b0 <= r.snap)));
  if (b - a < r.min) {
    b = Math.min(last, a + r.min);
    a = Math.max(first, b - r.min);
  }
  const n = Math.max(1, Math.ceil((b - a) / r.max));
  return Array.from({ length: n }, (_, j) => {
    const rec = a + Math.floor(((b - a) * j) / n);
    return { rec, len: a + Math.floor(((b - a) * (j + 1)) / n) - rec };
  });
}

/**
 * Covers every look-away the picture still shows (`out` is changed in place): from the cutaway before it or a speaker cut
 * near its start to the next cutaway or a speaker cut near its end, so no sliver of the face shows between, in shots of
 * MIN..MAX frames, each from a clip moment not used yet. The hook and the CTA keep the face (noted); a look-away no clip
 * is left for is noted too. Returns the notes.
 */
export function coverAways(
  out: Timeline,
  aways: [number, number][],
  clips: TimelineSource[],
  taken: Map<string, [number, number][]>,
  rank: (text: string) => string[] = () => [],
  said?: (rec: number, len: number) => string,
  startTurn = 0,
  opts: BrollMatchOpts = {},
): string[] {
  const r = rulesAt(out.fps);
  const v1 = out.tracks.V1.items;
  const end = Math.max(0, ...v1.map((i) => i.rec + i.len));
  const cta = ctaOf(out, end);
  const hold: [number, number][] = [[0, r.hook], [cta, end]];
  const need = subtract(aways, hold);
  const kept = subtract(aways, need);
  const cuts = [...new Set(v1.flatMap((i) => [i.rec, i.rec + i.len]))];
  const left: [number, number][] = [];
  let turn = startTurn;
  for (const [a0, b0] of subtract(need, out.tracks.V2.items.map((i): [number, number] => [i.rec, i.rec + i.len]))) {
    const v2 = out.tracks.V2.items;
    const wins = snapAway(out, v2.map((i): [number, number] => [i.rec, i.rec + i.len]), cuts, cta, end, a0, b0);
    const spanEnd = wins[wins.length - 1] ? wins[wins.length - 1]!.rec + wins[wins.length - 1]!.len : b0;
    for (const w of wins) {
      const { order, matchedText } = pickOrder(out, clips, taken, turn, rank, said?.(w.rec, w.len) || lineAt(out, w.rec), opts.topic);
      const pick = order.flatMap((src) => {
        const frames = Math.round((w.len * src.fps) / out.fps);
        const start = freeMoment(taken.get(src.versionId) ?? [], frames, src, opts.startAt?.(matchedText, src.versionId));
        return start === null ? [] : [{ src, start, frames }];
      })[0];
      if (!pick) {
        left.push([w.rec, spanEnd]);
        break;
      }
      taken.set(pick.src.versionId, [...(taken.get(pick.src.versionId) ?? []), [pick.start, pick.start + pick.frames]]);
      out.sources[pick.src.versionId] = pick.src;
      v2.push({ src: pick.src.versionId, in: pick.start, len: w.len, rec: w.rec });
      turn = (clips.indexOf(pick.src) + 1) % clips.length;
    }
    v2.sort((x, y) => x.rec - y.rec);
  }
  return [
    ...(kept.length ? [`${BROLL_NOTE}the eyes leave the lens in the hook or the call to action, kept on the face: ${secs(kept, out.fps)}`] : []),
    ...(left.length ? [`${BROLL_NOTE}no clip is left to cover the eyes off the lens at ${secs(left, out.fps)}`] : []),
  ];
}

/** The longest shot of a covered picture, in frames at 25 fps (3 s): a longer line is cut into equal shots. */
export const COVER_SHOT_FRAMES = 75;

/** A shot of a covered picture, with the words said under it (what its clip is matched on). */
export interface CoverWindow extends Window {
  text: string;
}

/**
 * The shots of a covered picture: every frame from 0 to the end of the voice, a cut where each line starts, and a
 * line longer than COVER_SHOT_FRAMES cut into equal shots. A line shorter than the shortest cutaway shares the shot
 * of the line before it (a short first line takes the next one in).
 */
export function coverWindows(tl: Timeline): CoverWindow[] {
  const end = Math.max(0, ...tl.tracks.V1.items.map((i) => i.rec + i.len));
  const { min } = rulesAt(tl.fps);
  const max = Math.round((COVER_SHOT_FRAMES * tl.fps) / 25);
  const marks = tl.markers.filter((m) => m.rec < end).sort((x, y) => x.rec - y.rec);
  const lines: CoverWindow[] = [];
  marks.forEach((m, k) => {
    const rec = k === 0 ? 0 : m.rec;
    const len = (marks[k + 1]?.rec ?? end) - rec;
    const prev = lines[lines.length - 1];
    if (prev && (len < min || prev.len < min)) {
      prev.len += len;
      prev.text = `${prev.text} ${m.note}`.trim();
    } else if (len > 0) lines.push({ rec, len, text: m.note });
  });
  if (!lines.length && end > 0) lines.push({ rec: 0, len: end, text: "" });
  return lines.flatMap((l) => {
    const n = Math.max(1, Math.ceil(l.len / max));
    return Array.from({ length: n }, (_, j) => {
      const at = l.rec + Math.floor((l.len * j) / n);
      return { rec: at, len: l.rec + Math.floor((l.len * (j + 1)) / n) - at, text: l.text };
    });
  });
}

/**
 * The whole picture of a cut with no picture of its own, from `pool` (a copy comes back; V1 is untouched). `rank`
 * names the clips that fit a shot's words, best first; a shot takes the best one with a moment still unused, else the
 * next clip in turn, and a clip shown less often goes before one shown more. No frame stays black: when every moment
 * is used, or no clip is as long as the shot, a moment is shown again (the note says how many) and a short clip is
 * followed by another. `said` gives the words spoken from a timeline frame on (saidUnder); without it a shot is
 * matched on its whole line.
 */
export function placeCover(
  tl: Timeline,
  pool: TimelineSource[],
  rank: (text: string) => string[] = () => [],
  said?: (rec: number, len: number) => string,
  opts: BrollMatchOpts = {},
): BrollResult {
  const out = structuredClone(tl);
  const clips = pool.filter((s, k) => s.dur > 0 && s.w > 0 && pool.findIndex((o) => o.versionId === s.versionId) === k);
  if (!clips.length) {
    out.tracks.V2.items = [];
    return { timeline: out, notes: [`${BROLL_NOTE}no clip with picture in the folder`] };
  }
  const taken = new Map<string, [number, number][]>();
  const shown = (s: TimelineSource) => taken.get(s.versionId)?.length ?? 0;
  const placed: Item[] = [];
  let turn = 0;
  let again = 0;
  const take = (src: TimelineSource, start: number, w: Window) => {
    taken.set(src.versionId, [...(taken.get(src.versionId) ?? []), [start, start + Math.round((w.len * src.fps) / tl.fps)]]);
    out.sources[src.versionId] = src;
    placed.push({ src: src.versionId, in: start, len: w.len, rec: w.rec });
    turn = (clips.indexOf(src) + 1) % clips.length;
  };
  const queue = coverWindows(tl);
  for (let n = 0; n < queue.length; n++) {
    const w = queue[n]!;
    // matched on the words said under this shot when they are known (finer than its whole line), else on its line
    const { order, matchedText } = pickOrder(tl, clips, taken, turn, rank, said?.(w.rec, w.len) || w.text, opts.topic);
    const free = order.flatMap((src) => {
      const start = freeMoment(taken.get(src.versionId) ?? [], Math.round((w.len * src.fps) / tl.fps), src, opts.startAt?.(matchedText, src.versionId));
      return start === null ? [] : [{ src, start }];
    })[0];
    if (free) {
      take(free.src, free.start, w);
      continue;
    }
    // nothing unused is long enough: the clip with the most room (the least shown first), a moment of it again
    const src = [...order].sort((a, b) => Math.min(w.len, roomOf(b, tl.fps)) - Math.min(w.len, roomOf(a, tl.fps)))[0]!;
    const len = Math.max(1, Math.min(w.len, roomOf(src, tl.fps)));
    const frames = Math.round((len * src.fps) / tl.fps);
    // a moment its earlier shots did not start on, where the clip is long enough to have one
    const start = Math.max(0, Math.min(src.dur - frames, (shown(src) * frames) % Math.max(1, src.dur - frames + 1)));
    take(src, start, { rec: w.rec, len });
    again++;
    if (len < w.len) queue.splice(n + 1, 0, { rec: w.rec + len, len: w.len - len, text: w.text });
  }
  out.tracks.V2.items = placed;
  return { timeline: out, notes: again ? [`${BROLL_NOTE}the folder has less footage than this video is long: ${again} ${again === 1 ? "shot shows" : "shots show"} a moment again`] : [] };
}

/**
 * The words spoken under a stretch of the cut, from each take's own transcript: the voice pieces the stretch runs
 * over, each read back to its seconds in the recording.
 */
export function saidUnder(tl: Timeline, words: Record<string, { w: string; s: number; e: number }[]>): (rec: number, len: number) => string {
  return (rec, len) => {
    const out: string[] = [];
    for (const i of [...tl.tracks.V1.items].sort((a, b) => a.rec - b.rec)) {
      const a = Math.max(rec, i.rec);
      const b = Math.min(rec + len, i.rec + i.len);
      const src = tl.sources[i.src];
      if (b <= a || !src) continue;
      const at = (frame: number) => i.in / src.fps + (frame - i.rec) / tl.fps;
      // a word counts where its middle falls, so one on a cut is said once
      for (const w of words[i.src] ?? []) if ((w.s + w.e) / 2 >= at(a) && (w.s + w.e) / 2 < at(b)) out.push(w.w);
    }
    return out.join(" ");
  };
}

/** A clip's whole length in timeline frames. */
const roomOf = (s: TimelineSource, fps: number) => Math.floor((s.dur * fps) / s.fps + 1e-6);

interface CollectionRow {
  id: string;
  title: string;
  probe: string | null;
}

/** Max videos loaded from a smart B-roll folder: large enough to search a whole library, bounded for SQLite and memory. */
export const BROLL_POOL_MAX = 10_000;

/** Pages `buildAssetQuery` up to `BROLL_POOL_MAX` videos so a smart B-roll folder searches the whole library, not only its newest 200. */
function queryBroll(libraryId: string, query: Parameters<typeof buildAssetQuery>[1]): CollectionRow[] {
  const d = libraryDb();
  const out: CollectionRow[] = [];
  let cursor: string | undefined;
  while (out.length < BROLL_POOL_MAX) {
    const q = buildAssetQuery(libraryId, { ...query, kind: ["video"], limit: Math.min(MAX_LIMIT, BROLL_POOL_MAX - out.length), cursor });
    const rows = d.prepare(q.sql).all(...q.params) as unknown as CardRow[];
    const page = rows.slice(0, q.limit);
    for (const r of page) out.push({ id: r.version_id, title: r.title, probe: r.probe });
    if (rows.length <= q.limit || !page.length) break;
    cursor = cursorFor(page[page.length - 1]!);
  }
  return out;
}

/** A B-roll collection's clips: a folder's in its order; a smart folder's (B-roll: every clip sorted B-roll) up to BROLL_POOL_MAX videos. */
export function brollRows(collectionId: string): CollectionRow[] {
  const d = libraryDb();
  const col = d.prepare("SELECT library_id, kind, query FROM collections WHERE id = ?").get(collectionId) as { library_id: string; kind: string; query: string | null } | undefined;
  if (col?.kind === "smart") return queryBroll(col.library_id, savedQuery(JSON.parse(col.query ?? "{}")));
  return d
    .prepare(
      `SELECT v.id, a.title, v.probe FROM collection_items ci JOIN assets a ON a.id = ci.asset_id
       JOIN asset_versions v ON v.id = a.current_version_id
       WHERE ci.collection_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL ORDER BY ci.position, a.id`,
    )
    .all(collectionId) as unknown as CollectionRow[];
}

/** Why a cut with no picture waits: it has nothing to show. The step is parked (Needs setup) and Retry runs it once there is. */
export const NO_COVER = "This video has no filmed takes, so its whole picture comes from B-roll: add videos to the Media Library, or choose a B-roll folder for this edit";
export const NO_COVER_IN_FOLDER = "This video has no filmed takes, so its whole picture comes from the B-roll folder, and that folder has no video: add some, or choose another folder for this edit";

/** Every clip the library sorted as B-roll, newest first: what covers a cut with no picture when the edit names no folder. */
function sortedBroll(libraryId: string): CollectionRow[] {
  return queryBroll(libraryId, { roll: "b" });
}

const stem = (w: string) => (w.endsWith("ies") && w.length > 4 ? `${w.slice(0, -3)}y` : w.endsWith("s") && !w.endsWith("ss") && w.length > 3 ? w.slice(0, -1) : w);
const wordsIn = (text: string): string[] => [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).map(stem))];

/**
 * Ranks `rows` against a shot's words by their title, tags and description (the library's search text), best first.
 * A word counts for more the fewer of the clips have it, and for nothing when they all do ("the"); a clip that shares
 * no word that counts is left out.
 */
export function rankByWords(rows: { id: string }[]): (text: string) => string[] {
  const d = libraryDb();
  const read = d.prepare("SELECT s.title || ' ' || s.tags || ' ' || s.description AS text FROM asset_versions v JOIN search_assets s ON s.asset_id = v.asset_id WHERE v.id = ?");
  const df = new Map<string, number>();
  const clips = rows.map((r) => {
    const words = new Set(wordsIn((read.get(r.id) as { text: string } | undefined)?.text ?? ""));
    for (const w of words) df.set(w, (df.get(w) ?? 0) + 1);
    return { id: r.id, words };
  });
  const weight = (w: string) => Math.log(clips.length / (df.get(w) ?? clips.length));
  return (text) => {
    const ws = wordsIn(text);
    if (!ws.length) return [];
    return clips
      .map((c) => ({ id: c.id, score: ws.reduce((n, w) => (c.words.has(w) ? n + weight(w) : n), 0) }))
      .filter((c) => c.score > 0)
      .sort((x, y) => y.score - x.score)
      .map((c) => c.id);
  };
}

/**
 * Semantic + lexical B-roll ranker over `rows`: embeds every unique spoken window query once on `actor`'s embed route
 * (matching the library's `embeddings` vectors) and fuses cosine hits with `rankByWords` via RRF, also recording the
 * best matching moment (`start_s`) inside long clips. Falls back cleanly to `rankByWords` alone when there is no embed
 * route, the on-device model is not downloaded yet, no vectors exist for `rows`, or embedding fails.
 */
export async function buildBrollRanker(
  rows: { id: string }[],
  actor: string,
  queries: string[],
  embedOverride?: (texts: string[], route: EmbedRoute) => Promise<Float32Array[]>,
): Promise<{ rank: (text: string) => string[]; startAt: (text: string, versionId: string) => number | undefined }> {
  const wordRank = rankByWords(rows);
  const lexical = { rank: wordRank, startAt: () => undefined as number | undefined };
  if (!rows.length) return lexical;
  const qs = [...new Set(queries.map((q) => q.trim()).filter(Boolean))];
  if (!qs.length) return lexical;
  let route: EmbedRoute;
  try {
    route = embedRoute(actor);
  } catch {
    return lexical;
  }
  if (!embedOverride && "device" in route && !deviceEmbedModelKept()) return lexical;
  const d = libraryDb();
  const chunkRows: { version_id: string; start_s: number; vec: Float32Array }[] = [];
  for (let i = 0; i < rows.length; i += 500) {
    const slice = rows.slice(i, i + 500).map((r) => r.id);
    const found = d
      .prepare(`SELECT version_id, start_s, vec FROM embeddings WHERE model = ? AND dims > 0 AND version_id IN (${slice.map(() => "?").join(",")})`)
      .all(route.model, ...slice) as { version_id: string; start_s: number; vec: Uint8Array }[];
    for (const r of found) {
      chunkRows.push({
        version_id: r.version_id,
        start_s: r.start_s,
        vec: new Float32Array(Uint8Array.from(r.vec).buffer),
      });
    }
  }
  if (!chunkRows.length) return lexical;
  const qVecs: Float32Array[] = [];
  try {
    for (let i = 0; i < qs.length; i += 100) qVecs.push(...(await (embedOverride ?? embedTexts)(qs.slice(i, i + 100), route)));
  } catch {
    return lexical;
  }
  if (qVecs.length !== qs.length) return lexical;
  const floor = floorOf(route.model);
  const semRank = new Map<string, string[]>();
  const moments = new Map<string, Map<string, number>>();
  qs.forEach((q, idx) => {
    const top = cosineTop(qVecs[idx]!, chunkRows, 80, floor);
    if (!top.length) return;
    const seen = new Set<string>();
    const ids: string[] = [];
    const starts = new Map<string, number>();
    for (const hit of top) {
      if (!seen.has(hit.version_id)) {
        seen.add(hit.version_id);
        ids.push(hit.version_id);
        if (hit.start_s > 0) starts.set(hit.version_id, hit.start_s);
      } else if (!starts.has(hit.version_id) && hit.start_s > 0) {
        starts.set(hit.version_id, hit.start_s);
      }
    }
    semRank.set(q, ids);
    if (starts.size) moments.set(q, starts);
  });
  const rank = (text: string): string[] => {
    const k = text.trim();
    if (!k) return [];
    const lex = wordRank(k);
    const sem = semRank.get(k);
    if (!sem?.length) return lex;
    return lex.length ? rrf([sem, lex], (id) => id) : sem;
  };
  const startAt = (text: string, versionId: string): number | undefined => moments.get(text.trim())?.get(versionId);
  return { rank, startAt };
}

/** How long the B-roll waits for a Mac to find the look-aways, and how often it looks again (seconds). */
const LOOK_MS = 10 * 60_000;
const LOOK_WAKE_S = 15;
/** When each version's look-away step was asked for (lost on a restart: the wait starts again then). */
const lookAsked = new Map<string, number>();

/**
 * Where the cut's speaker track shows the eyes off the lens ([a, b) timeline frames, lookaway.ts). A take never measured
 * is measured first by a Mac of the account that lists the `lookaway` step: it is asked for and the B-roll waits
 * (Waiting) while that Mac is online, up to LOOK_MS. With no such Mac the cut is covered as before; a measure that was
 * asked for and did not come is noted.
 */
export function lookAways(edit: Pick<EditMeta, "id" | "workspaceId">, actor: string, variant: string, tl: Timeline, now = Date.now()): { spans: [number, number][]; notes: string[] } {
  const notes: string[] = [];
  if (gazeWanted(tl).length) {
    const db = libraryDb();
    const vid = `${edit.id}:${variant}`;
    const row = db.prepare("SELECT state, error FROM edit_jobs WHERE version_id = ? AND kind = ?").get(vid, LOOKAWAY_KIND) as { state: string; error: string | null } | undefined;
    const on = listDevices((d) => d.owner === actor && !!d.kinds?.includes(LOOKAWAY_KIND) && isOnline(d.id)).length > 0;
    const out = row?.state === "queued" || row?.state === "running";
    if (!row && on) {
      enqueueJob(db, edit.workspaceId, vid, LOOKAWAY_KIND, actor, true, "edit_jobs");
      lookAsked.set(vid, now);
      throw new Waiting(LOOK_WAKE_S, LOOK_LINE);
    }
    if (!lookAsked.has(vid)) lookAsked.set(vid, now);
    if (out && on && now - lookAsked.get(vid)! < LOOK_MS) throw new Waiting(LOOK_WAKE_S, LOOK_LINE);
    if (row) {
      db.prepare("DELETE FROM edit_jobs WHERE version_id = ? AND kind = ?").run(vid, LOOKAWAY_KIND);
      if (row.state !== "done") {
        const why = row.error ? (plainWhy(row.error) ?? "the Mac could not measure it") : on ? "the Mac took over 10 minutes" : "the Mac went offline";
        notes.push(`${BROLL_NOTE}where the eyes leave the lens was not found (${why})`);
      }
    }
    lookAsked.delete(vid);
  }
  const aways: Record<string, [number, number][]> = {};
  for (const id of new Set(tl.tracks.V1.items.map((i) => i.src))) {
    const g = readGaze(id);
    const fps = tl.sources[id]?.fps;
    if (g && fps) aways[id] = stretches(g).map(([a, b]) => [Math.round((a * fps) / g.fps), Math.round((b * fps) / g.fps)]);
  }
  return { spans: onScreen(tl, aways), notes };
}

/** Said beside the B-roll step while it waits for the look-aways. */
export const LOOK_LINE = "Waiting for a Mac to find where the eyes leave the lens";

/** The B-roll step for one version's draft: its cutaways from the edit's collection (a cut with no picture: its whole picture), saved over the draft. */
export async function brollStep({ edit, job, variant, signal }: StepContext): Promise<void> {
  if (!variant) return; // a whole-edit step is not a draft: each version's draft queues its own
  const draft = readDraft(edit.id, variant);
  if (!draft) throw new Error(`No draft ${variant} to add B-roll to`);
  if (draft.timeline.plan) return; // a planned edit's picture is its plan's (plan.ts)
  // B-roll goes over the person's own cut, never over an intro (intro.ts) or the reaction on it
  const own = afterIntro(draft.timeline);
  const cover = noPicture(own);
  if (!edit.brollCollectionId && !cover) return;
  const lib = cover && !edit.brollCollectionId ? (libraryDb().prepare("SELECT a.library_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(edit.sources[0] ?? "") as { library_id: string } | undefined) : undefined;
  // never the edit's own takes: a take read off a phone can be sorted B-roll, and would show the same words over themselves
  const all = (edit.brollCollectionId ? brollRows(edit.brollCollectionId) : lib ? sortedBroll(lib.library_id) : []).filter((r) => !edit.sources.includes(r.id));
  // only clips the one who asked for this step may see (store.ts seesClip): a teammate's cut never shows them more than the library does
  const seen = await Promise.all(all.map((r) => seesClip(job.actor ?? "", r.id)));
  const rows = all.filter((_, i) => seen[i]);
  // a cut with no picture and nothing to show is a black video: it waits here, in words, before a preview is made of it (Retry carries on)
  if (!rows.length && cover) throw new NeedsKey(edit.brollCollectionId ? NO_COVER_IN_FOLDER : NO_COVER);
  if (!rows.length) return;
  // read again at this step: the creator may have lost a library or the collection's footage since the edit was made
  if (sourcesWorkspace(ownerOf(edit), rows.map((r) => r.id)) !== edit.workspaceId) throw new Error("This account can no longer read the B-roll folder");
  const pool = rows.flatMap((r) => (r.probe ? [sourceOf(r.id, r.title, JSON.parse(r.probe) as ProbeSummary)] : []));
  if (signal.aborted) return;
  // a cut with a picture of its own: its look-aways first, so its B-roll covers them (a voice cut is all cover anyway)
  const look = cover ? { spans: [], notes: [] } : lookAways(edit, job.actor ?? "", variant, own);
  const spoken = Object.fromEntries([...new Set(own.tracks.V1.items.map((i) => i.src))].map((id) => [id, wordsOf(libraryDb(), id) ?? []]));
  const said = saidUnder(own, spoken);
  const col = edit.brollCollectionId
    ? (libraryDb().prepare("SELECT kind FROM collections WHERE id = ?").get(edit.brollCollectionId) as { kind: string } | undefined)
    : undefined;
  const broad = !edit.brollCollectionId || col?.kind === "smart";
  const topic = (
    broad
      ? [edit.brief, ...own.markers.map((m) => m.note)].filter(Boolean).join(" ").trim() ||
        Object.values(spoken)
          .flat()
          .map((w) => w.w)
          .join(" ")
          .trim()
      : (edit.brief ?? "").trim()
  ).slice(0, 600);
  const queryTexts: string[] = [];
  if (topic) queryTexts.push(topic);
  if (cover) {
    for (const w of coverWindows(own)) queryTexts.push(said(w.rec, w.len) || w.text);
  } else {
    const baseWins = windowsOf(own);
    for (const w of baseWins) queryTexts.push(said(w.rec, w.len) || lineAt(own, w.rec));
    if (look.spans.length) {
      const r = rulesAt(own.fps);
      const v1 = own.tracks.V1.items;
      const end = Math.max(0, ...v1.map((i) => i.rec + i.len));
      const cta = ctaOf(own, end);
      const cuts = [...new Set(v1.flatMap((i) => [i.rec, i.rec + i.len]))];
      const occ: [number, number][] = baseWins.map((w) => [w.rec, w.rec + w.len]);
      const need = subtract(look.spans, [[0, r.hook], [cta, end]]);
      for (const [a0, b0] of subtract(need, occ)) {
        const wins = snapAway(own, occ, cuts, cta, end, a0, b0);
        for (const w of wins) {
          queryTexts.push(said(w.rec, w.len) || lineAt(own, w.rec));
          occ.push([w.rec, w.rec + w.len]);
        }
      }
    }
  }
  const { rank, startAt } = await buildBrollRanker(rows, job.actor ?? "", queryTexts);
  if (signal.aborted) return;
  const opts: BrollMatchOpts = { startAt, topic: topic || undefined };
  const placed = cover ? placeCover(own, pool, rank, said, opts) : placeBroll(own, pool, look.spans, rank, said, opts);
  const timeline = introAgain(draft.timeline, placed.timeline);
  const notes = [...look.notes, ...placed.notes];
  if (cover && !placed.timeline.tracks.V2.items.length) throw new NeedsKey(NO_COVER_IN_FOLDER);
  // a new cut the AI made: looked at again before Review (critique.ts), an earlier look's verdict gone with the old cut
  const ai = `${AI_NOTE} (B-roll)`;
  await saveDraft(edit.id, variant, { timeline, notes: [...draft.notes.filter((n) => !n.startsWith(BROLL_NOTE) && n !== ai), ...notes, ai], due: 1 });
}
