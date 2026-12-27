import type { Item, Timeline, TimelineSource } from "../../contracts/editor";
import { resolveEditPolicy, type EditPolicy } from "../../contracts/editor-policy";
import { canReferenceLibraryFromWorkspace, homeOf, isOrgSharedLibrary } from "../library/access";
import { libraryDb } from "../library/db";
import { savedQuery } from "../library/collections";
import { NeedsKey, wordsOf, type Segment, type TimedWord } from "../library/transcribe";
import { buildAssetQuery, FINISHED } from "../library/query";
import { readerOf } from "../library/reader";
import { assetRef, canSee } from "../library/sources";
import { cosineTop, embedRoute, embedTexts, floorOf, rrf, whyNoMeaning, type EmbedRoute } from "../library/embed";
import { deviceEmbedModelKept } from "../lib/device-embed";
import { mayHaveAudio, type ProbeSummary } from "../library/media/probe";
import { rollFromSpeech } from "../library/roll";
import { LOOKAWAY_KIND } from "../../contracts/devices";
import { isOnline, listDevices } from "../lib/devices";
import { enqueueJob } from "../library/jobs";
import { Waiting } from "./analyze";
import { gazeWanted, onScreen, readGaze, stretches, subtract } from "./lookaway";
import { allBroll } from "./plan";
import { brollMinFrames } from "./qa";
import { rhythmicCoverWindows } from "./rhythm";
import { AI_NOTE, allEdits, ownerOf, plainWhy, readDraft, readStep, saveDraft, type EditMeta } from "./store";
import { afterIntro, introAgain } from "./intro";
import { fillZoom } from "./framing";
import { noPicture, sourceOf } from "./timeline";
import type { StepContext } from "./worker";

/**
 * The AI Editor's B-roll step: cutaways from a library collection laid over the speaker track (V2). The speaker track
 * keeps running underneath, so a cutaway never moves his voice or his cuts. Placement obeys the edit's EditPolicy
 * (`brollPolicy`: `"none"`, `"ai_sparse"`, `"talking_head_cadence"` with `brollCadence`, or `"full_cover"`).
 *
 * A cut whose takes have no picture (a voice recording, or a voice made from the script) has no face to keep: its
 * whole picture comes from the collection (placeCover), a shot per stretch of each line, from the first frame to the last.
 */

/** Notes this step writes start with this, so a rerun replaces them. */
export const BROLL_NOTE = "B-roll: ";

/* The default talking-head rules are written in frames of a 25 fps timeline; rulesAt() scales them or reads policy.brollCadence. */
/** The hook's first frames stay on his face (about 1.5 s). */
export const HOOK_FRAMES = 37;
/** A cutaway lasts MIN to MAX frames at 25 fps (1.2 s to 2.4 s); the minimum is QA.minBrollS at any rate. */
export const MAX_SHOT_FRAMES = 60;
/** His face between two cutaways is at least this long, else the later cutaway is dropped. */
export const FACE_GAP_FRAMES = 20;
/** Breather on his face between consecutive cutaways inside one long speaker shot (1.6 s at 25 fps). */
export const FACE_HOLD_FRAMES = 40;
/** Maximum face-hold reserved for the closing CTA (4 s at 25 fps), so a long final line still gets B-roll before its CTA. */
export const CTA_MAX_FRAMES = 100;
/** A cover of a look-away moves its edge onto a speaker cut this near (frames at 25 fps). */
export const SNAP_FRAMES = 12;

/** The placement rules in frames of a timeline at `fps` (honoring `policy.brollCadence` when provided). */
export function rulesAt(fps: number, policy?: Pick<EditPolicy, "brollCadence" | "qaRules"> | null) {
  const f = (n: number) => Math.round((n * fps) / 25);
  const cad = policy?.brollCadence;
  if (cad) {
    const min = Math.ceil(cad.minS * fps - 1e-9);
    return {
      hook: Math.round(cad.hookHoldS * fps),
      min,
      max: Math.max(min, Math.round(cad.maxS * fps)),
      gap: f(FACE_GAP_FRAMES),
      snap: f(SNAP_FRAMES),
    };
  }
  return { hook: f(HOOK_FRAMES), min: brollMinFrames(fps, policy), max: f(MAX_SHOT_FRAMES), gap: f(FACE_GAP_FRAMES), snap: f(SNAP_FRAMES) };
}

const faceHoldFrames = (fps: number, policy?: Pick<EditPolicy, "brollCadence"> | null) =>
  policy?.brollCadence ? Math.round(policy.brollCadence.faceHoldS * fps) : Math.round((FACE_HOLD_FRAMES * fps) / 25);

const ctaMaxFrames = (fps: number, policy?: Pick<EditPolicy, "brollCadence"> | null) =>
  policy?.brollCadence ? Math.round(policy.brollCadence.ctaHoldS * fps) : Math.round((CTA_MAX_FRAMES * fps) / 25);

export interface BrollResult {
  timeline: Timeline;
  notes: string[];
}

/** A cutaway's place on the timeline, in timeline frames. */
export interface Window {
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

/** Where the CTA starts: the last line's marker, capped to `ctaHoldS` / CTA_MAX_FRAMES so a long closing line still gets B-roll before its CTA. */
const ctaOf = (tl: Timeline, picture: number, policy?: Pick<EditPolicy, "brollCadence"> | null) => {
  if (!tl.markers.length) return picture;
  const last = Math.max(...tl.markers.map((m) => m.rec));
  const maxHold = ctaMaxFrames(tl.fps, policy);
  return Math.max(last, picture - maxHold);
};

/**
 * Cutaways over each speaker shot long enough to keep his face at its head: anchored on the shot's cut (or CTA start)
 * and never in the hook or CTA. A long speaker shot gets additional cutaways spaced by `faceHoldS` / FACE_HOLD_FRAMES.
 */
export function windowsOf(tl: Timeline, policy?: Pick<EditPolicy, "brollCadence" | "qaRules"> | null): Window[] {
  const speaker = [...tl.tracks.V1.items].sort((a, b) => a.rec - b.rec);
  const picture = Math.max(0, ...speaker.map((i) => i.rec + i.len));
  const ctaFrom = ctaOf(tl, picture, policy);
  const r = rulesAt(tl.fps, policy);
  const faceHold = faceHoldFrames(tl.fps, policy);
  const wins: Window[] = [];
  for (const i of speaker) {
    const b = Math.min(i.rec + i.len, ctaFrom);
    const prev = wins[wins.length - 1];
    const lo = Math.max(i.rec + r.gap, r.hook, prev ? prev.rec + prev.len + r.gap : 0);
    if (b - lo < r.min) continue;
    const local: Window[] = [];
    for (let end = b; end - lo >= r.min; ) {
      const start = Math.max(lo, end - r.max);
      local.push({ rec: start, len: end - start });
      end = start - faceHold;
    }
    local.reverse();
    wins.push(...local);
  }
  return wins;
}

/** Regular cutaway windows, deferring mid-shot filler windows that overlap a look-away so `coverAways` divides that look-away into even shots. */
export function baseWindows(tl: Timeline, aways: [number, number][], policy?: Pick<EditPolicy, "brollCadence" | "qaRules"> | null): Window[] {
  const wins = windowsOf(tl, policy);
  if (!aways.length) return wins;
  const picture = Math.max(0, ...tl.tracks.V1.items.map((i) => i.rec + i.len));
  const anchors = new Set([ctaOf(tl, picture, policy), ...tl.tracks.V1.items.map((i) => i.rec + i.len)]);
  return wins.filter((w) => anchors.has(w.rec + w.len) || !aways.some(([a, b]) => w.rec < b && a < w.rec + w.len));
}

/** Visual quality profile of a B-roll clip from its `stretches` rows (look.ts qualityOf / rated lines). */
export interface ClipQuality {
  /** False when every measured stretch of the clip is flawed (blurry, too dark, shaky) or junk. */
  clean: boolean;
  /** Best stretch quality 0..1 (1 = well taken); defaults to 1 when unmeasured. */
  score: number;
  /** Clean (non-flawed, non-junk) stretches `[a, b)` in seconds, best quality first. */
  good: [number, number][];
  /** Flawed or junk stretches `[a, b)` in seconds. */
  bad: [number, number][];
}

/** Extra matching hooks for B-roll placement: preferred start second inside a clip, whole-cut topic fallback, per-clip visual quality, and active EditPolicy. */
export interface BrollMatchOpts {
  startAt?: (text: string, versionId: string) => number | undefined;
  topic?: string;
  quality?: ReadonlyMap<string, ClipQuality>;
  spoken?: Record<string, TimedWord[]>;
  policy?: EditPolicy;
}

/** The script line spoken at timeline frame `rec`, from the latest marker at or before it. */
export const lineAt = (tl: Timeline, rec: number): string =>
  tl.markers
    .filter((m) => m.rec <= rec)
    .sort((a, b) => b.rec - a.rec)[0]?.note ?? "";

/** True when `[start, start + frames)` overlaps a flawed or junk stretch by at least 20% of its length. */
function overlapsBad(start: number, frames: number, fps: number, bad: [number, number][]): boolean {
  if (!bad.length) return false;
  const s0 = start / fps;
  const span = frames / fps;
  const s1 = s0 + span;
  const minOverlap = Math.max(0.2 * span, 1e-3);
  return bad.some(([a, b]) => Math.min(s1, b) - Math.max(s0, a) >= minOverlap);
}

/** First free stretch of `frames` in `src`, preferring `sec` (if clean), then clean measured stretches (advancing forward first), then advancing forward after already-used stretches before wrapping to frame 0. */
export function freeMoment(used: [number, number][], frames: number, src: TimelineSource, sec?: number, quality?: ClipQuality): number | null {
  if (sec && sec > 0) {
    const from = Math.min(Math.round(sec * src.fps), Math.max(0, src.dur - frames));
    const at = freeStart(used, frames, src.dur, from);
    if (at !== null && (!quality || !overlapsBad(at, frames, src.fps, quality.bad))) return at;
  }
  if (quality?.good.length) {
    const after = used.length ? Math.max(...used.map(([, b]) => b)) : 0;
    const tryGood = (minFrame: number): number | null => {
      for (const [a, b] of quality.good) {
        const ga = Math.max(minFrame, Math.round(a * src.fps));
        const gb = Math.min(src.dur, Math.round(b * src.fps));
        if (gb - ga < frames) continue;
        const hit = freeStart(used, frames, gb, ga);
        if (hit !== null) return hit;
      }
      return null;
    };
    if (after > 0) {
      const fwdGood = tryGood(after);
      if (fwdGood !== null) return fwdGood;
    }
    const anyGood = tryGood(0);
    if (anyGood !== null) return anyGood;
    if (quality.bad.length) return null;
  }
  if (used.length) {
    const after = Math.max(...used.map(([, b]) => b));
    const fwd = freeStart(used, frames, src.dur, after);
    if (fwd !== null) return fwd;
  }
  return freeStart(used, frames, src.dur, 0);
}

/** Zoom that crops a B-roll clip to fill the timeline frame without black bars (omitted when the aspect already matches). */
export function coverZoom(src: TimelineSource, tl: Pick<Timeline, "width" | "height">): { zoom?: number } {
  if (!src.w || !src.h || !tl.width || !tl.height) return {};
  const z = fillZoom(src, tl.width, tl.height);
  return z > 1.001 ? { zoom: Math.ceil(z * 1e4) / 1e4 } : {};
}

/** Deduplicates clips with picture into O(1) lookup tables so large B-roll pools stay linear. */
export function uniqueClips(pool: TimelineSource[]): { clips: TimelineSource[]; byId: Map<string, TimelineSource>; indexById: Map<string, number> } {
  const byId = new Map<string, TimelineSource>();
  const indexById = new Map<string, number>();
  const clips: TimelineSource[] = [];
  for (const s of pool) {
    if (s.dur <= 0 || s.w <= 0 || byId.has(s.versionId)) continue;
    indexById.set(s.versionId, clips.length);
    byId.set(s.versionId, s);
    clips.push(s);
  }
  return { clips, byId, indexById };
}

/** First candidate in `order` with a free moment of `len` timeline frames (short-circuits on the first hit). */
function firstFree(
  order: TimelineSource[],
  taken: Map<string, [number, number][]>,
  len: number,
  tlFps: number,
  matchedText: string,
  startAt?: (text: string, versionId: string) => number | undefined,
  quality?: ReadonlyMap<string, ClipQuality>,
): { src: TimelineSource; start: number; frames: number } | null {
  for (const src of order) {
    const frames = Math.round((len * src.fps) / tlFps);
    const start = freeMoment(taken.get(src.versionId) ?? [], frames, src, startAt?.(matchedText, src.versionId), quality?.get(src.versionId));
    if (start !== null) return { src, start, frames };
  }
  return null;
}

/** Candidates for one shot: clean clips always precede all-flawed/junk clips; within clean clips, unshown matches go first, then unshown rest (preferring clips not reserved for upcoming direct matches, same orientation, then higher measured quality), then already-shown matches/rest. */
function pickOrder(
  tl: Timeline,
  clips: TimelineSource[],
  byId: Map<string, TimelineSource>,
  taken: Map<string, [number, number][]>,
  turn: number,
  rank: (text: string) => string[],
  text: string,
  topic?: string,
  reserved?: ReadonlySet<string>,
  quality?: ReadonlyMap<string, ClipQuality>,
): { order: TimelineSource[]; matchedText: string } {
  const shown = (s: TimelineSource) => taken.get(s.versionId)?.length ?? 0;
  const sameSide = (s: TimelineSource) => (tl.width >= tl.height) === (s.w >= s.h);
  const isClean = (s: TimelineSource) => quality?.get(s.versionId)?.clean ?? true;
  const qScore = (s: TimelineSource) => quality?.get(s.versionId)?.score ?? 1;
  const direct = text ? rank(text) : [];
  const matchedText = direct.length ? text : (topic ?? "");
  const ids = direct.length ? direct : (topic ? rank(topic) : []);
  const unshownFits: TimelineSource[] = [];
  const shownFits: TimelineSource[] = [];
  const fitSet = new Set<string>();
  for (const id of ids) {
    const c = byId.get(id);
    if (c && !fitSet.has(id)) {
      fitSet.add(id);
      (shown(c) === 0 ? unshownFits : shownFits).push(c);
    }
  }
  const unshownRest: TimelineSource[] = [];
  const shownRest: TimelineSource[] = [];
  for (let k = 0; k < clips.length; k++) {
    const c = clips[(turn + k) % clips.length]!;
    if (!fitSet.has(c.versionId)) (shown(c) === 0 ? unshownRest : shownRest).push(c);
  }
  const orient = (a: TimelineSource, b: TimelineSource) => Number(sameSide(b)) - Number(sameSide(a));
  const byQuality = (a: TimelineSource, b: TimelineSource) => qScore(b) - qScore(a);
  const keepForLater = (a: TimelineSource, b: TimelineSource) => Number(!!reserved?.has(a.versionId)) - Number(!!reserved?.has(b.versionId));
  const raw = unshownFits
    .concat(unshownRest.sort((a, b) => keepForLater(a, b) || orient(a, b) || byQuality(a, b)))
    .concat(shownFits.sort((a, b) => shown(a) - shown(b)))
    .concat(shownRest.sort((a, b) => shown(a) - shown(b) || orient(a, b) || byQuality(a, b)));
  if (!quality?.size) return { order: raw, matchedText };
  const clean: TimelineSource[] = [];
  const flawed: TimelineSource[] = [];
  for (const c of raw) (isClean(c) ? clean : flawed).push(c);
  return { order: clean.concat(flawed), matchedText };
}

/** Memoizes `rank` per placement run so lookahead reservations never re-rank the same window text O(W^2) times. */
function memoRank(rank: (text: string) => string[]): (text: string) => string[] {
  const cache = new Map<string, string[]>();
  return (text) => {
    if (!text) return [];
    let hit = cache.get(text);
    if (!hit) {
      hit = rank(text);
      cache.set(text, hit);
    }
    return hit;
  };
}

/** Collects the top direct-match clip id for each text so fallback shots avoid stealing clips directly matched by upcoming windows. */
function reservedIds(texts: string[], rank: (text: string) => string[], quality?: ReadonlyMap<string, ClipQuality>): Set<string> {
  const out = new Set<string>();
  const ok = quality?.size ? (id: string) => quality.get(id)?.clean ?? true : null;
  for (const t of texts) {
    if (!t) continue;
    const hit = ok ? rank(t).find(ok) : rank(t)[0];
    if (hit) out.add(hit);
  }
  return out;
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
  const brollPolicy = opts.policy?.brollPolicy;
  if (brollPolicy === "none") {
    return { timeline: clearBroll(tl).timeline, notes: [] };
  }
  if (brollPolicy === "full_cover") {
    return placeCover(tl, pool, rank, said, opts);
  }
  const { timeline: out } = clearBroll(tl);
  const existingCards = [...(out.tracks.V2?.items ?? [])];
  const notes: string[] = [];
  const { clips, byId, indexById } = uniqueClips(pool);
  if (!clips.length) {
    return { timeline: out, notes: [`${BROLL_NOTE}no clip with picture in the folder`] };
  }
  const cachedRank = memoRank(rank);
  const taken = new Map<string, [number, number][]>();
  const placed: Item[] = [];
  let turn = 0;
  const effAways = opts.policy?.lookawayCover === false ? [] : aways;
  const wins = baseWindows(tl, effAways, opts.policy).filter(
    (w) => !existingCards.some((c) => w.rec < c.rec + c.len && w.rec + w.len > c.rec),
  );
  const winTexts = wins.map((w) => said?.(w.rec, w.len) || lineAt(tl, w.rec));
  for (let i = 0; i < wins.length; i++) {
    const w = wins[i]!;
    const reserved = reservedIds(winTexts.slice(i + 1), cachedRank, opts.quality);
    const { order, matchedText } = pickOrder(tl, clips, byId, taken, turn, cachedRank, winTexts[i]!, opts.topic, reserved, opts.quality);
    const pick = firstFree(order, taken, w.len, tl.fps, matchedText, opts.startAt, opts.quality);
    if (!pick) {
      notes.push(`${BROLL_NOTE}no clip has a free moment long enough for the cut at ${w.rec}`);
      continue;
    }
    taken.set(pick.src.versionId, [...(taken.get(pick.src.versionId) ?? []), [pick.start, pick.start + pick.frames]]);
    out.sources[pick.src.versionId] = pick.src;
    placed.push({ src: pick.src.versionId, in: pick.start, len: w.len, rec: w.rec, ...coverZoom(pick.src, tl) });
    turn = ((indexById.get(pick.src.versionId) ?? 0) + 1) % clips.length;
  }
  out.tracks.V2.items = [...existingCards, ...placed].sort((a, b) => a.rec - b.rec);
  if (effAways.length) notes.push(...coverAways(out, effAways, clips, taken, cachedRank, said, turn, opts));
  pruneUnusedSources(out);
  return { timeline: out, notes };
}

/** Drops sources no longer referenced by any track item so stale B-roll clips don't linger in timeline.sources. */
export function pruneUnusedSources(tl: Timeline): void {
  if (!tl.sources || !tl.tracks) return;
  const used = new Set<string>();
  for (const track of Object.values(tl.tracks)) {
    for (const item of track?.items ?? []) used.add(item.src);
  }
  for (const id of Object.keys(tl.sources)) {
    if (!used.has(id)) delete tl.sources[id];
  }
}

/** Strips non-card B-roll cutaways from V2 while preserving drawn animation cards (sources with `.file`) and pruning unused sources. */
export function clearBroll(tl: Timeline): { timeline: Timeline; removed: number } {
  const out = structuredClone(tl);
  const v2 = out.tracks?.V2?.items;
  if (!v2?.length) return { timeline: out, removed: 0 };
  const keep = v2.filter((i) => !!out.sources?.[i.src]?.file);
  const removed = v2.length - keep.length;
  if (!removed) return { timeline: out, removed: 0 };
  out.tracks.V2.items = keep;
  pruneUnusedSources(out);
  return { timeline: out, removed };
}

export const secs = (spans: [number, number][], fps: number) => spans.map(([a, b]) => `${(a / fps).toFixed(1)}–${(b / fps).toFixed(1)} s`).join(", ");

/** Shared look-away setup for `coverAways` and `brollStep`: hook/CTA exclusions, speaker cuts, and uncovered spans. */
export function awayPlan(tl: Timeline, aways: [number, number][], policy?: Pick<EditPolicy, "brollCadence" | "qaRules"> | null) {
  const r = rulesAt(tl.fps, policy);
  const v1 = tl.tracks.V1.items;
  const end = Math.max(0, ...v1.map((i) => i.rec + i.len));
  const cta = ctaOf(tl, end, policy);
  const hold: [number, number][] = [[0, r.hook], [cta, end]];
  const need = subtract(aways, hold);
  const kept = subtract(aways, need);
  const cuts = [...new Set(v1.flatMap((i) => [i.rec, i.rec + i.len]))];
  return { end, cta, need, kept, cuts };
}

/** Splits one uncovered look-away `[a0, b0)` into snapped MIN..MAX cutaway windows clear of `occupied`, the hook, and the CTA. */
export function snapAway(
  tl: Timeline,
  occupied: [number, number][],
  cuts: number[],
  cta: number,
  end: number,
  a0: number,
  b0: number,
  policy?: Pick<EditPolicy, "brollCadence" | "qaRules"> | null,
): Window[] {
  const r = rulesAt(tl.fps, policy);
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
  const { end, cta, need, kept, cuts } = awayPlan(out, aways, opts.policy);
  const byId = new Map(clips.map((c) => [c.versionId, c]));
  const indexById = new Map(clips.map((c, i) => [c.versionId, i]));
  const left: [number, number][] = [];
  let turn = startTurn;
  for (const [a0, b0] of subtract(need, out.tracks.V2.items.map((i): [number, number] => [i.rec, i.rec + i.len]))) {
    const v2 = out.tracks.V2.items;
    const wins = snapAway(out, v2.map((i): [number, number] => [i.rec, i.rec + i.len]), cuts, cta, end, a0, b0, opts.policy);
    const spanEnd = wins[wins.length - 1] ? wins[wins.length - 1]!.rec + wins[wins.length - 1]!.len : b0;
    for (const w of wins) {
      const { order, matchedText } = pickOrder(out, clips, byId, taken, turn, rank, said?.(w.rec, w.len) || lineAt(out, w.rec), opts.topic, undefined, opts.quality);
      const pick = firstFree(order, taken, w.len, out.fps, matchedText, opts.startAt, opts.quality);
      if (!pick) {
        left.push([w.rec, spanEnd]);
        break;
      }
      taken.set(pick.src.versionId, [...(taken.get(pick.src.versionId) ?? []), [pick.start, pick.start + pick.frames]]);
      out.sources[pick.src.versionId] = pick.src;
      v2.push({ src: pick.src.versionId, in: pick.start, len: w.len, rec: w.rec, ...coverZoom(pick.src, out) });
      turn = ((indexById.get(pick.src.versionId) ?? 0) + 1) % clips.length;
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
 * The shots of a covered picture: every frame from 0 to the end of the voice. When word timestamps (`spoken`) are
 * available, cuts snap to breath pauses and clause boundaries with varied tempo (rhythmicCoverWindows) instead of
 * robotic equal-length slices. Without word timestamps, falls back to marker-based slicing.
 */
export function coverWindows(tl: Timeline, spoken?: Record<string, TimedWord[]>, policy?: Pick<EditPolicy, "brollCadence" | "qaRules"> | null): CoverWindow[] {
  const end = Math.max(0, ...tl.tracks.V1.items.map((i) => i.rec + i.len));
  const { min } = rulesAt(tl.fps, policy);
  if (spoken) {
    const rhythmic = rhythmicCoverWindows(tl, spoken, min, policy);
    if (rhythmic?.length) return rhythmic;
  }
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
  const { timeline: out } = clearBroll(tl);
  const existingCards = [...(out.tracks.V2?.items ?? [])];
  const { clips, byId, indexById } = uniqueClips(pool);
  if (!clips.length) {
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
    placed.push({ src: src.versionId, in: start, len: w.len, rec: w.rec, ...coverZoom(src, tl) });
    turn = ((indexById.get(src.versionId) ?? 0) + 1) % clips.length;
  };
  const cachedRank = memoRank(rank);
  const rawQueue = coverWindows(tl, opts.spoken, opts.policy);
  const queue = existingCards.length
    ? rawQueue.filter((w) => !existingCards.some((c) => w.rec < c.rec + c.len && w.rec + w.len > c.rec))
    : rawQueue;
  for (let n = 0; n < queue.length; n++) {
    const w = queue[n]!;
    const reserved = reservedIds(queue.slice(n + 1).map((u) => said?.(u.rec, u.len) || u.text), cachedRank, opts.quality);
    // matched on the words said under this shot when they are known (finer than its whole line), else on its line
    const { order, matchedText } = pickOrder(tl, clips, byId, taken, turn, cachedRank, said?.(w.rec, w.len) || w.text, opts.topic, reserved, opts.quality);
    const isClean = (s: TimelineSource) => opts.quality?.get(s.versionId)?.clean ?? true;
    const cleanOrder = opts.quality?.size ? order.filter(isClean) : order;
    const usable = cleanOrder.length ? cleanOrder : order;
    const free = firstFree(usable, taken, w.len, tl.fps, matchedText, opts.startAt, opts.quality);
    if (free) {
      take(free.src, free.start, w);
      continue;
    }
    // nothing unused is long enough: the usable clip with the most room (the least shown first), reusing a clean stretch when available
    const src = [...usable].sort((a, b) => Math.min(w.len, roomOf(b, tl.fps)) - Math.min(w.len, roomOf(a, tl.fps)))[0]!;
    const len = Math.max(1, Math.min(w.len, roomOf(src, tl.fps)));
    const frames = Math.round((len * src.fps) / tl.fps);
    const q = opts.quality?.get(src.versionId);
    const cleanSpan = q?.good
      .map(([a, b]): [number, number] => [Math.max(0, Math.round(a * src.fps)), Math.min(src.dur, Math.round(b * src.fps))])
      .find(([ga, gb]) => gb - ga >= frames);
    const [spanA, spanB] = cleanSpan ?? [0, src.dur];
    // a moment its earlier shots did not start on, where the span is long enough to have one
    const start = Math.max(spanA, Math.min(spanB - frames, spanA + ((shown(src) * frames) % Math.max(1, spanB - spanA - frames + 1))));
    take(src, start, { rec: w.rec, len });
    again++;
    if (len < w.len) queue.splice(n + 1, 0, { rec: w.rec + len, len: w.len - len, text: w.text });
  }
  out.tracks.V2.items = [...existingCards, ...placed].sort((a, b) => a.rec - b.rec);
  pruneUnusedSources(out);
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
export const roomOf = (s: TimelineSource, fps: number) => Math.floor((s.dur * fps) / s.fps + 1e-6);

interface CollectionRow {
  id: string;
  asset_id?: string;
  library_id?: string;
  title: string;
  probe: string | null;
  filed_roll?: string | null;
}

/** Max videos loaded from a smart B-roll folder: large enough to search a whole library, bounded for SQLite and memory. */
export const BROLL_POOL_MAX = 10_000;

const BROLL_SELECT = "v.id, a.id AS asset_id, a.library_id, a.title, v.probe, a.filed_roll";

/** Loads up to `BROLL_POOL_MAX` videos from `buildAssetQuery` in one lightweight query so a smart B-roll folder searches the whole library. */
function queryBroll(libraryId: string, query: Parameters<typeof buildAssetQuery>[1], kind: "video" | "image" | "audio" = "video"): CollectionRow[] {
  const q = buildAssetQuery(libraryId, { ...query, kind: [kind], limit: BROLL_POOL_MAX }, { select: BROLL_SELECT, maxLimit: BROLL_POOL_MAX });
  return (libraryDb().prepare(q.sql).all(...q.params) as unknown as CollectionRow[]).slice(0, q.limit);
}

/** A B-roll collection's clips: a manual folder and its subfolders in order, or a smart folder up to BROLL_POOL_MAX items of `kind`. */
export function brollRows(collectionId: string, kind: "video" | "image" | "audio" = "video"): CollectionRow[] {
  const d = libraryDb();
  const col = d.prepare("SELECT library_id, kind, query FROM collections WHERE id = ?").get(collectionId) as { library_id: string; kind: string; query: string | null } | undefined;
  if (!col) return [];
  if (col.kind === "smart") return queryBroll(col.library_id, savedQuery(JSON.parse(col.query ?? "{}")), kind);
  return d
    .prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT id FROM collections WHERE id = ?
         UNION SELECT k.id FROM collections k JOIN sub ON k.parent_id = sub.id
       )
       SELECT v.id, a.id AS asset_id, a.library_id, a.title, v.probe, a.filed_roll
       FROM collection_items ci JOIN assets a ON a.id = ci.asset_id
       JOIN asset_versions v ON v.id = a.current_version_id
       WHERE ci.collection_id IN (SELECT id FROM sub) AND a.kind = ?
         AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL${kind === "video" ? ` AND NOT ${FINISHED}` : ""}
       GROUP BY v.id
       ORDER BY MIN(CASE WHEN ci.collection_id = ? THEN 0 ELSE 1 END), MIN(ci.position), a.id`,
    )
    .all(collectionId, kind, collectionId) as unknown as CollectionRow[];
}

/** Batched library visibility check (same rules as store.ts seesClip, resolving `readerOf` once per library). */
export async function filterVisible(actor: string, rows: CollectionRow[]): Promise<CollectionRow[]> {
  if (!rows.length) return [];
  const viewers = new Map<string, Awaited<ReturnType<typeof readerOf>>>();
  const out: CollectionRow[] = [];
  for (const r of rows) {
    if (!r.library_id || !r.asset_id) continue;
    if (!viewers.has(r.library_id)) viewers.set(r.library_id, await readerOf(actor, r.library_id));
    const viewer = viewers.get(r.library_id);
    if (!viewer) continue;
    if (viewer.role === "owner" || (await canSee(viewer, assetRef(r.library_id, r.asset_id, r.id)))) out.push(r);
  }
  return out;
}

const TALKING_KINDS = new Set(["talking head", "talking-head", "selfie", "monologue", "to camera", "interview", "vlog"]);

/**
 * Strips A-roll leaks out of a broad (smart / whole-library) B-roll pool while respecting clips the user explicitly
 * filed as B-roll (`filed_roll = 'b'`) and never wiping out real B-roll filmed in the same auto shoot or mixed project folder:
 * 1. Sibling clips with audio inside manual non-shoot take folders (where at least half of videos are A-roll or `edit.sources`).
 * 2. Sources of other non-planned talking edits in the same workspace (short-circuited to edits whose sources actually overlap `rows`).
 * 3. Unfiled clips whose AI description marks them as A-roll / talking head, or whose transcript passes `rollFromSpeech === 'a'`.
 */
function excludeArollFromBroadPool(edit: EditMeta, rows: CollectionRow[]): CollectionRow[] {
  if (!rows.length) return rows;
  const d = libraryDb();
  const rawIds = new Set(rows.map((r) => r.id));
  const blockedVersions = new Set<string>();
  const blockedTakeFolderAssets = new Set<string>();

  // 1. Sibling clips in manual non-shoot folders that are predominantly talking takes (>= 50% roll='a' or edit.sources)
  if (edit.sources.length) {
    const ph = edit.sources.map(() => "?").join(",");
    const folders = d
      .prepare(
        `SELECT DISTINCT ci.collection_id AS id
         FROM asset_versions v
         JOIN collection_items ci ON ci.asset_id = v.asset_id
         JOIN collections c ON c.id = ci.collection_id
         WHERE v.id IN (${ph}) AND c.kind = 'manual' AND c.shoot IS NULL AND NOT (c.parent_id IS NULL AND c.name = 'Finals')`,
      )
      .all(...edit.sources) as { id: string }[];
    const candidateFolders = folders.map((f) => f.id).filter((id) => id !== edit.brollCollectionId);
    const takeFolderIds: string[] = [];
    const stats = d.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN a.roll = 'a' OR a.current_version_id IN (${ph}) THEN 1 ELSE 0 END) AS talking
       FROM collection_items ci JOIN assets a ON a.id = ci.asset_id
       WHERE ci.collection_id = ? AND a.kind = 'video' AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND NOT ${FINISHED}`,
    );
    for (const fid of candidateFolders) {
      const s = stats.get(...edit.sources, fid) as { total: number; talking: number } | undefined;
      if (s && s.total > 0 && s.talking * 2 >= s.total) takeFolderIds.push(fid);
    }
    if (takeFolderIds.length) {
      const fph = takeFolderIds.map(() => "?").join(",");
      const siblings = d
        .prepare(`SELECT DISTINCT asset_id FROM collection_items WHERE collection_id IN (${fph})`)
        .all(...takeFolderIds) as { asset_id: string }[];
      for (const s of siblings) blockedTakeFolderAssets.add(s.asset_id);
    }
  }

  // 2. Sources of other non-planned talking edits in the same workspace (skip edits that share zero clips with `rows`)
  for (const other of allEdits()) {
    if (other.id === edit.id || other.trashedAt || other.workspaceId !== edit.workspaceId || other.plan) continue;
    if (!other.sources.some((s) => rawIds.has(s))) continue;
    const isTalking = !!other.script?.trim() || (readStep(other.id, "analysis")?.sentences?.length ?? 0) > 0 || !allBroll(other);
    if (!isTalking) continue;
    for (const s of other.sources) blockedVersions.add(s);
  }

  // 3. Unfiled candidates whose AI description says roll='a' / talking head, or whose transcript is continuous A-roll speech
  const unfiled = rows.filter((r) => !r.filed_roll);
  const aiAroll = new Set<string>();
  const transcriptMap = new Map<string, string>();
  for (let i = 0; i < unfiled.length; i += 500) {
    const slice = unfiled.slice(i, i + 500).map((r) => r.id);
    const ph = slice.map(() => "?").join(",");
    const descs = d
      .prepare(`SELECT version_id, roll, kind FROM descriptions WHERE source = 'ai' AND version_id IN (${ph})`)
      .all(...slice) as { version_id: string; roll: string | null; kind: string | null }[];
    for (const desc of descs) {
      if (desc.roll === "a" || (desc.kind && TALKING_KINDS.has(desc.kind.trim().toLowerCase()))) aiAroll.add(desc.version_id);
    }
    const trs = d
      .prepare(`SELECT version_id, segments FROM transcripts WHERE version_id IN (${ph})`)
      .all(...slice) as { version_id: string; segments: string }[];
    for (const tr of trs) transcriptMap.set(tr.version_id, tr.segments);
  }

  return rows.filter((r) => {
    if (r.filed_roll === "b") return true;
    if (blockedVersions.has(r.id)) return false;
    if (aiAroll.has(r.id)) return false;
    let probe: ProbeSummary | null = null;
    if (r.probe) {
      try {
        probe = JSON.parse(r.probe) as ProbeSummary;
      } catch {
        /* ignore malformed JSON */
      }
    }
    // Silent cutaways inside a talking-take folder stay usable; only sibling clips with audio are treated as aborted takes
    if (r.asset_id && blockedTakeFolderAssets.has(r.asset_id) && (!probe || mayHaveAudio(probe))) return false;
    const segs = transcriptMap.get(r.id);
    if (segs && probe) {
      try {
        if (rollFromSpeech(probe.duration, mayHaveAudio(probe), JSON.parse(segs) as Segment[]) === "a") return false;
      } catch {
        /* ignore malformed JSON */
      }
    }
    return true;
  });
}

/**
 * O(unique libraries) equivalent of `sourcesWorkspace` for already-loaded B-roll rows (usually 1 library).
 * Allows org-shared libraries (`sharedAcrossOrg: true`) to be referenced from any workspace in the org, while
 * blocking private libraries that belong to another client workspace or inaccessible org.
 */
export function rowsWorkspace(owner: string, rows: CollectionRow[], targetWorkspaceId?: string): string | null {
  const libs = new Set<string>();
  for (const r of rows) {
    if (!r.library_id) return null;
    libs.add(r.library_id);
  }
  if (!libs.size) return null;
  const d = libraryDb();
  const readWs = d.prepare("SELECT workspace_id FROM libraries WHERE id = ?");
  let ws: string | null = null;
  let sawShared = false;
  for (const libId of libs) {
    if (!canReferenceLibraryFromWorkspace(owner, libId, targetWorkspaceId)) return null;
    const row = readWs.get(libId) as { workspace_id: string } | undefined;
    if (!row) return null;
    if (isOrgSharedLibrary(libId)) {
      sawShared = true;
      continue;
    }
    if (ws && ws !== row.workspace_id) return null;
    ws = row.workspace_id;
  }
  return ws ?? (sawShared ? homeOf(owner) : null);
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
  const textById = new Map<string, string>();
  for (let i = 0; i < rows.length; i += 500) {
    const slice = rows.slice(i, i + 500).map((r) => r.id);
    const ph = slice.map(() => "?").join(",");
    const found = d
      .prepare(`SELECT v.id, s.title || ' ' || s.tags || ' ' || s.description AS text FROM asset_versions v JOIN search_assets s ON s.asset_id = v.asset_id WHERE v.id IN (${ph})`)
      .all(...slice) as { id: string; text: string }[];
    for (const f of found) textById.set(f.id, f.text);
  }
  const df = new Map<string, number>();
  const clips = rows.map((r) => {
    const words = new Set(wordsIn(textById.get(r.id) ?? ""));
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

/** Search by meaning could not run: what its service said, in one line, and what the matches went by instead. */
const meaningFailed = (e: unknown): string => `search by meaning did not run (${whyNoMeaning(e)}): clips were matched by their words alone`;

/**
 * Semantic + lexical B-roll ranker over `rows`: embeds every unique spoken window query once on `actor`'s embed route
 * (matching the library's `embeddings` vectors) and fuses cosine hits with `rankByWords` via RRF, also recording the
 * best matching moment (`start_s`) inside long clips. Falls back cleanly to `rankByWords` alone when there is no embed
 * route, the on-device model is not downloaded yet, no vectors exist for `rows`, or embedding fails: a failure is said
 * (`note`), never taken in silence, so whoever reads the ranking knows it went by words alone and why.
 */
export async function buildBrollRanker(
  rows: { id: string }[],
  actor: string,
  queries: string[],
  embedOverride?: (texts: string[], route: EmbedRoute) => Promise<Float32Array[]>,
): Promise<{ rank: (text: string) => string[]; startAt: (text: string, versionId: string) => number | undefined; note?: string }> {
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
  } catch (e) {
    return { ...lexical, note: meaningFailed(e) };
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

/** FTS5 leaves asset_id unindexed. Scan once, then map matches to every requested version.
 * Keep duplicate search rows in scan order so the last nonempty text still wins. */
export function loadBrollDescriptions(ids: string[]) {
  if (!ids.length) return [];
  const ph = ids.map(() => "?").join(",");
  return libraryDb()
    .prepare(`WITH wanted AS MATERIALIZED (
      SELECT id, asset_id FROM asset_versions WHERE id IN (${ph})
    ), matched AS MATERIALIZED (
      SELECT rowid AS seq, asset_id, tags, description FROM search_assets WHERE asset_id IN (SELECT asset_id FROM wanted)
    )
    SELECT v.id, s.tags, s.description FROM wanted v JOIN matched s ON s.asset_id = v.asset_id
    ORDER BY v.id, s.seq`)
    .all(...ids) as { id: string; tags: string | null; description: string | null }[];
}

/** Reads measured visual quality and flaws from `stretches` for candidate B-roll clips (unindexed clips are omitted and stay eligible). */
export function loadBrollQuality(rows: { id: string }[]): Map<string, ClipQuality> {
  const out = new Map<string, ClipQuality>();
  if (!rows.length) return out;
  const d = libraryDb();
  const grouped = new Map<string, { good: { a: number; b: number; q: number }[]; bad: [number, number][]; badScores: number[] }>();
  for (let i = 0; i < rows.length; i += 500) {
    const slice = rows.slice(i, i + 500).map((r) => r.id);
    const ph = slice.map(() => "?").join(",");
    const found = d
      .prepare(`SELECT version_id, seg, a, b, action, text, quality, flaws FROM stretches WHERE version_id IN (${ph}) ORDER BY version_id, seg, source = 'user' DESC`)
      .all(...slice) as {
      version_id: string;
      seg: number;
      a: number;
      b: number;
      action: number | null;
      text: string;
      quality: number | null;
      flaws: string | null;
    }[];
    let lastKey = "";
    for (const r of found) {
      const k = `${r.version_id}:${r.seg}`;
      if (k === lastKey) continue;
      lastKey = k;
      let flaws: string[] = [];
      if (r.flaws) {
        try {
          const parsed = JSON.parse(r.flaws) as unknown;
          if (Array.isArray(parsed)) flaws = parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
        } catch {
          /* ignore malformed JSON */
        }
      }
      const isBad = flaws.length > 0 || r.action === 0 || /^junk\b/i.test(r.text ?? "") || (r.quality !== null && r.quality < 0.5);
      let entry = grouped.get(r.version_id);
      if (!entry) {
        entry = { good: [], bad: [], badScores: [] };
        grouped.set(r.version_id, entry);
      }
      if (isBad) {
        entry.bad.push([r.a, r.b]);
        entry.badScores.push(r.quality ?? 0);
      } else {
        entry.good.push({ a: r.a, b: r.b, q: r.quality ?? 1 });
      }
    }
  }
  for (const [id, g] of grouped) {
    g.good.sort((x, y) => x.a - y.a || x.b - y.b);
    const merged: { a: number; b: number; q: number }[] = [];
    for (const s of g.good) {
      const prev = merged.at(-1);
      if (prev && s.a <= prev.b + 0.05) {
        prev.b = Math.max(prev.b, s.b);
        prev.q = Math.max(prev.q, s.q);
      } else {
        merged.push({ ...s });
      }
    }
    merged.sort((x, y) => y.q - x.q || x.a - y.a);
    const clean = merged.length > 0;
    const score = clean ? merged[0]!.q : Math.max(0, ...g.badScores);
    out.set(id, { clean, score, good: merged.map((s) => [s.a, s.b]), bad: g.bad });
  }
  return out;
}

/** Loads candidate B-roll rows for an edit, stripping own sources, A-roll leaks in broad pools, and clips invisible to the actor. */
export async function loadBrollCandidates(edit: EditMeta, actor: string, cover: boolean): Promise<{ rows: CollectionRow[]; broad: boolean }> {
  const col = edit.brollCollectionId
    ? (libraryDb().prepare("SELECT kind FROM collections WHERE id = ?").get(edit.brollCollectionId) as { kind: string } | undefined)
    : undefined;
  const broad = !edit.brollCollectionId || col?.kind === "smart";
  const lib =
    cover && !edit.brollCollectionId
      ? (libraryDb().prepare("SELECT a.library_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(edit.sources[0] ?? "") as { library_id: string } | undefined)
      : undefined;
  // never the edit's own takes; in a broad/smart pool, also strip sibling shoot takes, other talking edits' takes, and talking-head/continuous-speech clips
  const raw = (edit.brollCollectionId ? brollRows(edit.brollCollectionId) : lib ? sortedBroll(lib.library_id) : []).filter((r) => !edit.sources.includes(r.id));
  const candidates = broad ? excludeArollFromBroadPool(edit, raw) : raw;
  // only clips the one who asked for this step may see (store.ts seesClip): a teammate's cut never shows them more than the library does
  const rows = await filterVisible(actor, candidates);
  return { rows, broad };
}

/** The B-roll step for one version's draft: obeys EditPolicy (`none`, `ai_sparse`, `talking_head_cadence`, `full_cover`), saved over the draft. */
export async function brollStep({ edit, job, variant, signal }: StepContext): Promise<void> {
  if (!variant) return; // a whole-edit step is not a draft: each version's draft queues its own
  const draft = readDraft(edit.id, variant);
  if (!draft) throw new Error(`No draft ${variant} to add B-roll to`);
  if (draft.timeline.plan) return; // a planned edit's picture is its plan's (plan.ts)
  // B-roll goes over the person's own cut, never over an intro (intro.ts) or the reaction on it
  const own = afterIntro(draft.timeline);
  const cover = noPicture(own);
  const durFrames = Math.max(0, ...(own.tracks?.V1?.items ?? []).map((i) => i.rec + i.len));
  const policy = resolveEditPolicy(edit, {
    portrait: own.height > own.width,
    totalSourceDurationS: own.fps > 0 ? durFrames / own.fps : undefined,
  });
  const hadAiBroll = draft.notes.some((n) => n === `${AI_NOTE} (B-roll)` || n.startsWith(BROLL_NOTE));
  const clearAndSave = async () => {
    if (!hadAiBroll) return;
    const cleared = clearBroll(own);
    if (!cleared.removed) return;
    const timeline = introAgain(draft.timeline, cleared.timeline);
    const ai = `${AI_NOTE} (B-roll)`;
    await saveDraft(edit.id, variant, {
      timeline,
      notes: [...draft.notes.filter((n) => !n.startsWith(BROLL_NOTE) && n !== ai)],
      ...(edit.mode === "agent" ? {} : { due: 1 }),
    });
  };
  // Policy "none" (e.g. POV vlog, podcast, screen demo, visualizer, slideshow): skip B-roll completely
  if (!cover && policy.brollPolicy === "none") {
    await clearAndSave();
    return;
  }
  if (!edit.brollCollectionId && !cover) {
    await clearAndSave();
    return;
  }
  const { rows, broad } = await loadBrollCandidates(edit, job.actor ?? "", cover);
  // a cut with no picture and nothing to show is a black video: it waits here, in words, before a preview is made of it (Retry carries on)
  if (!rows.length && cover) throw new NeedsKey(edit.brollCollectionId ? NO_COVER_IN_FOLDER : NO_COVER);
  if (!rows.length) {
    await clearAndSave();
    return;
  }
  // read again at this step: the creator may have lost a library or the collection's footage since the edit was made
  if (rowsWorkspace(ownerOf(edit), rows, edit.projectId) !== edit.workspaceId) throw new Error("This account can no longer read the B-roll folder");
  const pool = rows.flatMap((r) => (r.probe ? [sourceOf(r.id, r.title, JSON.parse(r.probe) as ProbeSummary)] : []));
  if (signal.aborted) return;
  const fullCover = cover || policy.brollPolicy === "full_cover";
  const sparseMode = !fullCover && policy.brollPolicy === "ai_sparse";
  // Look-away coverage applies ONLY to direct-to-camera talking-head cadence (never vlogs, interviews, docs, or sparse mode)
  const look = !fullCover && !sparseMode && policy.lookawayCover ? lookAways(edit, job.actor ?? "", variant, own) : { spans: [], notes: [] };
  const spokenIds = [...new Set([...own.tracks.V1.items, ...(own.tracks.A1?.items ?? [])].map((i) => i.src))];
  const spoken = Object.fromEntries(spokenIds.map((id) => [id, wordsOf(libraryDb(), id) ?? []]));
  const said = saidUnder(own, spoken);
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
  const { collectWindows, directBroll } = await import("./broll-ai");
  const collected = collectWindows(own, look.spans, fullCover, said, spoken, policy);
  const queryTexts = [
    ...(topic ? [topic] : []),
    ...collected.windows.map((w) => w.said),
    ...(sparseMode ? own.markers.map((m) => m.note).filter(Boolean) : []),
  ];
  const [{ rank, startAt, note: unranked }, quality] = [await buildBrollRanker(rows, job.actor ?? "", queryTexts), loadBrollQuality(rows)];
  if (signal.aborted) return;
  const opts: BrollMatchOpts = { startAt, topic: topic || undefined, spoken, policy, ...(quality.size ? { quality } : {}) };
  const directed = await directBroll({ edit, actor: job.actor ?? "", tl: own, pool, aways: look.spans, cover: fullCover, rank, said, opts, collected, signal });
  if (signal.aborted) return;
  // In ai_sparse mode, NEVER silently fall back to carpet-bombing placeBroll when AI is unavailable or returns empty picks
  const placed =
    directed ??
    (sparseMode
      ? { timeline: clearBroll(own).timeline, notes: [`${BROLL_NOTE}kept primary footage uncovered (AI director unavailable for sparse B-roll)`] }
      : fullCover
        ? placeCover(own, pool, rank, said, opts)
        : placeBroll(own, pool, look.spans, rank, said, opts));
  const timeline = introAgain(draft.timeline, placed.timeline);
  const notes = [...look.notes, ...placed.notes, ...(unranked ? [`${BROLL_NOTE}${unranked}`] : [])];
  if (cover && !placed.timeline.tracks.V2.items.length) throw new NeedsKey(NO_COVER_IN_FOLDER);
  // a new cut the AI made: looked at again before Review (critique.ts), an earlier look's verdict gone with the old cut
  const ai = `${AI_NOTE} (B-roll)`;
  await saveDraft(edit.id, variant, {
    timeline,
    notes: [...draft.notes.filter((n) => !n.startsWith(BROLL_NOTE) && n !== ai), ...notes, ai],
    ...(edit.mode === "agent" ? {} : { due: 1 }),
  });
}
