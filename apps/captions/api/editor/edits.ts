import { DEFAULT_EYELINE, defaultTrackName, isOverlayTrack, isStillSource, isTrackId, timelineTrackIds, TRACKS, type AnyTrackId, type Item, type Timeline, type TimelineSource, type Track } from "../../contracts/editor";
import { editedSpan, playPlan, splitView, type ItemEdit, type TakeSwap, type TimelineItem, type TimelineView } from "../../contracts/edit-timeline";
import type { TimedWord } from "../library/transcribe";
import type { PathKey } from "./framing";
import { centreOn, fillZoom, fitted, pathIn, pickKey, tiltFor, tiltLimit, windowOf } from "./framing";

/**
 * A draft on Review's timeline, and the hand edits made there cut into the draft's next version with no AI.
 *
 * draftView is what Review draws under a version (contracts/edit-timeline.ts): every item keyed "<track>:<frame>".
 * applyEdits takes the same timeline and the edits made on that view, and returns the timeline they make. It reads
 * the edits through the functions Review's player reads them through (splitView, playPlan), so the frames the player
 * skips are the frames that go and the frames it holds are the frames a longer shot gains.
 *
 * What the render can play decides what is made (preview.ts: a speaker shot plays with its linked voice, B-roll over it):
 * - a speaker shot (V1): cut, taken out, an edge in (those words go, the rest moves up) or out (more of the take, the
 *   rest moves later); its voice goes with it;
 * - a voice (A1): cut, taken out, an edge in: the picture stays and plays silent there. It never moves or runs past its shot;
 * - B-roll and the other sound (V2, A2, A3): moved, trimmed, slipped, cut, copied, taken out. One dropped on another
 *   takes its place there (except A3 sound effects, which mix concurrently). Under frames a speaker edit takes out it gets
 *   shorter at its end, its clip running on unbroken.
 * - a reframed speaker shot (a moment cut to 9:16, Item.path): its window held where the hand put it, or following
 *   another speaker or who talks again (Timeline.reframe), and that stays on the next versions' pieces of it.
 */

/** An edit that can't be made into a cut: the message is the whole line the person reads. */
export class EditRefused extends Error {}

const end = (i: { rec: number; len: number }) => i.rec + i.len;
/** Source frames as timeline frames, never more than there are. */
const recFrames = (n: number, sfps: number, fps: number) => Math.floor((n * fps) / sfps);
/** Total timeline frames a take swap occupies (sum of each cut segment when multi-segment). */
const takeFrames = (tl: Timeline, t: TakeSwap): number => {
  const fps = tl.sources[t.src]?.fps || tl.fps;
  return t.cuts?.length
    ? t.cuts.reduce((n, [a, b]) => n + recFrames(b - a, fps, tl.fps), 0)
    : recFrames(t.len, fps, tl.fps);
};
/** Zoom that crops a B-roll clip to fill the timeline frame without black bars (omitted when the aspect already matches). */
function coverZoom(src: TimelineSource, tl: Pick<Timeline, "width" | "height">): { zoom?: number } {
  if (!src.w || !src.h || !tl.width || !tl.height) return {};
  const z = fillZoom(src, tl.width, tl.height);
  return z > 1.001 ? { zoom: Math.ceil(z * 1e4) / 1e4 } : {};
}
/** Keeps fade_in and fade_out non-negative and within `len` so render filters never receive out-of-range fades. */
export function clampFades(item: Item, len: number): void {
  let fi = item.fade_in && item.fade_in > 0 ? Math.min(item.fade_in, len) : 0;
  let fo = item.fade_out && item.fade_out > 0 ? Math.min(item.fade_out, len) : 0;
  if (fi + fo > len) {
    const scale = len / (fi + fo);
    fi = Math.floor(fi * scale);
    fo = Math.floor(fo * scale);
  }
  if (fi > 0) item.fade_in = fi;
  else delete item.fade_in;
  if (fo > 0) item.fade_out = fo;
  else delete item.fade_out;
}
/** An OTIO marker colour (RED) as Review names it (Red). */
const colourName = (c: string) => (c ? c[0]!.toUpperCase() + c.slice(1).toLowerCase() : c);

/** The draft as Review's timeline. `words`: each source's transcript, for the words lane and each shot's label. */
export function draftView(tl: Timeline, words: Record<string, TimedWord[]> = {}): TimelineView {
  const trackIds = timelineTrackIds(tl.tracks);
  const off = (track: AnyTrackId, i: Item) =>
    i.enabled === false || !!tl.tracks[track]?.mute || (track.startsWith("V") && track !== "V1" && !!tl.tracks[track]?.hidden);
  const said: TimelineView["words"] = [];
  const line = new Map<number, string>(); // a shot's first words, by its frame
  for (const a of tl.tracks.A1.items) {
    if (off("A1", a)) continue;
    const sfps = tl.sources[a.src]?.fps || tl.fps;
    const spd = typeof a.speed === "number" && Number.isFinite(a.speed) && a.speed > 0 ? a.speed : 1;
    const s0 = a.in / sfps;
    const mine = (words[a.src] ?? []).filter((w) => w.e > s0 && w.s < s0 + (a.len / tl.fps) * spd);
    for (const w of mine) {
      const rs = Math.max(a.rec, a.rec + Math.round(((w.s - s0) / spd) * tl.fps));
      const re = Math.min(end(a), a.rec + Math.round(((w.e - s0) / spd) * tl.fps));
      if (re > rs) said.push({ t: w.w, rs, re });
    }
    if (mine.length) line.set(a.rec, mine.slice(0, 7).map((w) => w.w).join(" "));
  }
  /** A reframed shot's window and the paths it can take, over its own frames (TimelineItem.window). */
  const windowIn = (i: Item, s: Timeline["sources"][string], sfps: number): TimelineItem["window"] => {
    const r = tl.reframe?.[i.src];
    if ((!i.path?.length && !r) || !s?.w) return undefined;
    const [inS, lenS] = [i.in / sfps, i.len / tl.fps];
    const follow = Object.fromEntries([["0", r?.auto], ...Object.entries(r?.speakers ?? {})].filter((e): e is [string, PathKey[]] => !!e[1]?.length).map(([k, keys]) => [k, pathIn(keys, inS, lenS)]));
    const w = Math.round(windowOf(s, tl.width, tl.height, i.zoom ?? fillZoom(s, tl.width, tl.height)) * 1e4) / 1e4;
    return { path: i.path ?? [{ t: 0, x: 0.5 }], from: Math.round(inS * 1000) / 1000, w, follow, ...(i.crop ? { crop: i.crop } : {}) };
  };
  const item = (track: AnyTrackId, i: Item): TimelineItem => {
    const s = tl.sources[i.src];
    const sfps = s?.fps || tl.fps;
    const window = track === "V1" ? windowIn(i, s, sfps) : undefined;
    const name = s?.name ?? i.src;
    const text = track === "V1" || track === "A1" ? line.get(i.rec) : undefined;
    return {
      key: `${track}:${i.rec}`,
      track,
      rec: i.rec,
      len: i.len,
      label: text ?? name,
      ...(text ? { detail: name } : {}),
      src: i.src,
      ...(track === "V1" && i.zoom ? { zoom: i.zoom } : {}),
      ...(track === "V1" && i.pan ? { pan: i.pan } : {}),
      ...(track === "V1" && i.tilt ? { tilt: i.tilt } : {}),
      ins: Math.round((i.in / sfps) * 1000) / 1000,
      // a voice has no room of its own: it runs for as long as its shot does
      before: track === "A1" ? 0 : recFrames(i.in, sfps, tl.fps),
      after: track === "A1" || !s ? 0 : isStillSource(s) ? Math.round(tl.fps * 3600) : Math.max(0, recFrames(s.dur - i.in, sfps, tl.fps) - i.len),
      ...(off(track, i) ? { off: true } : {}),
      ...(window ? { window } : {}),
    };
  };
  return {
    name: tl.name,
    fps: tl.fps,
    duration: Math.max(0, ...trackIds.flatMap((t) => (tl.tracks[t]?.items ?? []).filter((i) => !off(t, i)).map(end))),
    width: tl.width,
    height: tl.height,
    tracks: trackIds.filter((t) => t === "V1" || t === "A1" || (tl.tracks[t]?.items.length ?? 0) > 0).map((t) => ({
      id: t,
      name: tl.tracks[t]!.name,
      items: [...tl.tracks[t]!.items].sort((a, b) => a.rec - b.rec).map((i) => item(t, i)),
    })),
    markers: tl.markers.map((m) => ({ frame: m.rec, name: m.name, color: colourName(m.color) })),
    words: said.sort((a, b) => a.rs - b.rs),
    flags: [],
  };
}

/** A clip added by hand: where it can't go, why; undefined when it can. When `cutEnd` is given, also checks it stays within the cut. */
function addWhy(tl: Timeline, e: ItemEdit, cutEnd?: number): string | undefined {
  const a = e.add!;
  const src = tl.sources[a.src];
  const sfps = src?.fps || tl.fps;
  if (!isOverlayTrack(a.track) || e.key.split(":")[0] !== a.track) return `${e.label}: a clip can only be added to V2..V9 or A2..A9`;
  if (!src) return `${e.label}: no source ${a.src} on this timeline`;
  if (a.track.startsWith("V") && (!(src.w > 0 && src.h > 0) || src.mediaKind === "audio")) return `${e.label}: source ${a.src} has no picture for ${a.track}`;
  if (a.track.startsWith("A")) {
    if (isStillSource(src)) return `${e.label}: a still can't be added to ${a.track}`;
    if ((src as { sound?: boolean }).sound === false) return `${e.label}: source ${a.src} has no sound for ${a.track}`;
  }
  if (![a.in, a.rec, a.len].every(Number.isInteger) || a.rec < 0) return `${e.label} starts before the timeline or has no valid frames`;
  if (a.in < 0 || a.len < 1 || (!isStillSource(src) && a.in + a.len > src.dur)) return `${e.label}: no more footage there`;
  if (recFrames(a.len, sfps, tl.fps) < 1) return `${e.label} is too short to show`;
  // the same end a card's range is kept to (cards/place.ts rangeWindow)
  if (cutEnd !== undefined && a.rec + recFrames(a.len, sfps, tl.fps) > cutEnd) return `${e.label} runs past the end of the cut`;
  return undefined;
}

/** A new take on a speaker shot: why it can't be made; undefined when it can. `items` is the cut view. */
function takeWhy(tl: Timeline, items: TimelineItem[], edits: ItemEdit[], e: ItemEdit): string | undefined {
  const t = e.take!;
  const it = items.find((i) => i.key === e.key)!;
  const src = tl.sources[t.src];
  if (it.track !== "V1") return `${e.label}: a new take can only replace a speaker shot`;
  if (!src) return `${e.label}: no source ${t.src} on this timeline`;
  if (isStillSource(src)) return `${e.label}: a still can't be a new take`;
  if (!(src.w > 0 && src.h > 0) || src.mediaKind === "audio") return `${e.label}: source ${t.src} has no picture for a new take`;
  const sfps = src.fps || tl.fps;
  if (t.cuts?.length) {
    let prevB = 0;
    for (const [a, b] of t.cuts) {
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b <= a || b > src.dur) return `${e.label}: no more footage there`;
      if (a < prevB) return `${e.label}: take cuts must be in order without overlapping`;
      if (recFrames(b - a, sfps, tl.fps) < 1) return `${e.label}: new take is too short to show`;
      prevB = b;
    }
  } else {
    if (t.in < 0 || t.len < 1 || t.in + t.len > src.dur) return `${e.label}: no more footage there`;
    if (recFrames(t.len, sfps, tl.fps) < 1) return `${e.label}: new take is too short to show`;
  }
  if (e.remove) return `${e.label} is taken out, so it can't get a new take`;
  if (e.split?.length || it.from !== undefined || items.some((x) => x.from === it.key))
    return `${e.label}: a new take replaces the whole shot, so it can't also be cut`;
  if (e.head || e.tail) return `${e.label}: a new take replaces the whole shot, so it can't also be trimmed`;
  if (items.some((v) => v.track === "A1" && v.rec < it.rec + it.len && it.rec < v.rec + v.len && edits.some((x) => x.key === v.key)))
    return `${e.label}: its voice is cut, so it can't get a new take`;
  const orig0 = tl.tracks.V1.items.find((i) => i.rec <= it.rec && it.rec < end(i));
  const matchedVoice = orig0?.link
    ? tl.tracks.A1.items.find((a) => a.link === orig0.link && a.rec === orig0.rec && a.len === orig0.len)
    : undefined;
  if (orig0 && !matchedVoice && (orig0.link || tl.tracks.A1.items.some((a) => a.rec < end(orig0) && orig0.rec < end(a))))
    return `${e.label}: its voice is offset from its picture (L/J-cut), so it can't get a new take`;
  return undefined;
}

/** Why these edits can't be made on this view, one line per edit; empty when they all can. */
function refusals(tl: Timeline, items: TimelineItem[], edits: ItemEdit[]): string[] {
  const pieceOf = (e: ItemEdit) => items.find((i) => i.key === e.key);
  const why: string[] = [];
  for (const e of edits) {
    if (e.add) {
      const w = addWhy(tl, e);
      if (w) why.push(w);
      continue;
    }
    const it = items.find((i) => i.key === e.key);
    if (!it) {
      why.push(`${e.label} is not on this version's timeline`);
      continue;
    }
    if (!isTrackId(e.track ?? it.track) || (e.track && (e.track[0] !== it.track[0] || !isOverlayTrack(e.track)))) {
      why.push(`${e.label}: this editor has no layer ${e.track ?? it.track}`);
      continue;
    }
    if (e.zoom !== undefined && (it.track !== "V1" || pieceOf(e)?.window)) {
      why.push(`${e.label}: a reframe can't be made into a version here`);
      continue;
    }
    // the draft's render plays no speed (preview.ts rendersOf): said, never dropped
    if (e.speed) {
      why.push(`${e.label}: a speed change can't be made into a version here; change its speed in the editor`);
      continue;
    }
    if (e.grade) {
      why.push(`${e.label}: a colour change can't be made into a version here`);
      continue;
    }
    if (e.take) {
      const w = pieceOf(e)?.window ? `${e.label}: a reframed shot can't get a new take here` : takeWhy(tl, items, edits, e);
      if (w) {
        why.push(w);
        continue;
      }
    }
    if (e.crop) {
      if (!pieceOf(e)?.window) {
        why.push(`${e.label} is not reframed`);
        continue;
      }
      if ("speaker" in e.crop && !pieceOf(e)!.window!.follow[e.crop.speaker]) {
        why.push(`${e.label}: ${e.crop.speaker ? `Speaker ${e.crop.speaker}` : "who talks"} can't be followed in this shot`);
        continue;
      }
    }
    if (it.track === "A1" && (e.move || (e.head ?? 0) > 0 || (e.tail ?? 0) > 0)) {
      why.push(`${e.label}: a voice stays with its picture, it can only be cut or removed`);
      continue;
    }
    if (!e.remove && it.len + (e.head ?? 0) + (e.tail ?? 0) < 1) {
      why.push(`${e.label} is trimmed to nothing: remove it`);
    }
  }
  return why;
}

/**
 * What changed between two timelines, per track, in seconds: "V2 Roll: moved 1.00 s later", "V1 Take A: removed (was at
 * 0.00 s)", "A2 Music: added at 4.00 s". Clips are matched by source: same start in the source first, else the same
 * source where they overlap. [] = nothing changed.
 */
export function timelineDiff(before: Timeline, after: Timeline): string[] {
  const fps = after.fps || before.fps;
  const sec = (f: number) => `${(Math.abs(f) / fps).toFixed(2)} s`;
  const name = (tl: Timeline, i: Item) => tl.sources[i.src]?.name ?? i.src;
  const cropEq = (x: Item["crop"], y: Item["crop"]) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);
  const out: string[] = [];
  const trackIds = timelineTrackIds([...timelineTrackIds(before.tracks), ...timelineTrackIds(after.tracks)]);
  for (const t of trackIds) {
    const was = [...(before.tracks[t]?.items ?? [])];
    const now = [...(after.tracks[t]?.items ?? [])];
    const pairs: [Item, Item][] = [];
    // each clip goes with the nearest candidate: an added clip from the same source at the same start stays apart
    const match = (ok: (b: Item, a: Item) => boolean) => {
      for (const b of [...was]) {
        const near = (a: Item) => Math.abs(a.rec - b.rec);
        const cands = now.filter((a) => a.src === b.src && ok(b, a));
        if (!cands.length) continue;
        const a = cands.reduce((p, q) => (near(q) < near(p) ? q : p));
        pairs.push([b, a]);
        now.splice(now.indexOf(a), 1);
        was.splice(was.indexOf(b), 1);
      }
    };
    match((b, a) => a.in === b.in); // same start in its source: moved, or trimmed at the end
    match((b, a) => a.rec < b.rec + b.len && b.rec < a.rec + a.len); // else where it overlaps: trimmed at the start, slipped, or same-source take
    for (const [b, a] of pairs) {
      const [dStart, dEnd] = [a.rec - b.rec, a.rec + a.len - (b.rec + b.len)];
      const dIn = a.in - b.in;
      const moved = dIn === 0 && dStart !== 0;
      const later = (d: number) => `${sec(d)} ${d < 0 ? "earlier" : "later"}`;
      const sfps = after.sources[a.src]?.fps || before.sources[b.src]?.fps || fps;
      const srcSec = (f: number) => `${(Math.abs(f) / sfps).toFixed(2)} s`;
      // Distinguish same-source take swaps and slips from simple head trims (where source out-point is unchanged)
      const pureHeadTrim = dStart === 0 && dEnd !== 0 && Math.abs((a.in + (a.len * sfps) / fps) - (b.in + (b.len * sfps) / fps)) <= 1.5;
      const slipMsg = dStart === 0 && dIn !== 0 && !pureHeadTrim
        ? (t === "V1" || t === "A1" ? `different take (${dIn > 0 ? "+" : "-"}${srcSec(dIn)})` : `slipped ${dIn > 0 ? "+" : "-"}${srcSec(dIn)}`)
        : false;
      const bGain = b.gainDb ?? 0;
      const aGain = a.gainDb ?? 0;
      const bZoom = b.zoom ?? 1;
      const aZoom = a.zoom ?? 1;
      const what = [
        moved && `moved ${later(dStart)}`,
        !moved && dStart && `start ${later(dStart)}`,
        slipMsg,
        !moved && dEnd && `end ${later(dEnd)}`,
        moved && dEnd - dStart && `length ${dEnd - dStart > 0 ? "+" : "-"}${sec(dEnd - dStart)}`,
        aGain !== bGain && (aGain === 0 ? "gain reset to 0 dB" : `gain ${aGain > 0 ? "+" : ""}${aGain} dB`),
        aZoom !== bZoom && (aZoom === 1 ? "zoom reset" : `zoom ${aZoom}x`),
        (a.pan ?? 0) !== (b.pan ?? 0) && `pan ${a.pan ?? 0}`,
        (a.tilt ?? 0) !== (b.tilt ?? 0) && `tilt ${a.tilt ?? 0}`,
        !cropEq(b.crop, a.crop) && (!a.crop ? "crop reset" : "x" in a.crop ? `crop x=${a.crop.x}` : "subject" in a.crop ? "crop subject" : `crop speaker ${a.crop.speaker}`),
        (a.fade_in ?? 0) !== (b.fade_in ?? 0) && ((a.fade_in ?? 0) ? `fade in ${sec(a.fade_in!)}` : "fade in removed"),
        (a.fade_out ?? 0) !== (b.fade_out ?? 0) && ((a.fade_out ?? 0) ? `fade out ${sec(a.fade_out!)}` : "fade out removed"),
        (a.enabled !== false) !== (b.enabled !== false) && (a.enabled !== false ? "enabled" : "disabled"),
      ].filter(Boolean);
      if (what.length) out.push(`${t} ${name(after, a)}: ${what.join(", ")}`);
    }
    for (const b of was) out.push(`${t} ${name(before, b)}: removed (was at ${sec(b.rec)})`);
    for (const a of now) out.push(`${t} ${name(after, a)}: added at ${sec(a.rec)}`);
  }
  return out;
}

/** `tl` with the hand edits made on its view (draftView) cut in. Throws EditRefused, naming every edit it can't make. */
export function applyEdits(tl: Timeline, edits: ItemEdit[]): Timeline {
  const cut = splitView(draftView(tl), edits);
  const items = cut.tracks.flatMap((t) => t.items);
  const why = refusals(tl, items, edits);
  if (why.length) throw new EditRefused(why.join(". "));
  const sfps = (src: string) => tl.sources[src]?.fps || tl.fps;
  // a new take is a shot whose length changes: as much as a tail edit of that length (its frames held or skipped after)
  const made = edits.map((e): ItemEdit => (e.take ? { ...e, tail: takeFrames(tl, e.take) - items.find((i) => i.key === e.key)!.len } : e));
  const editOf = new Map(made.map((e) => [e.key, e]));
  const plan = playPlan(cut, made);
  // the window centred on a click, until its subject is followed
  const clickedAt = (i: Item, x: number) => {
    const s = tl.sources[i.src];
    return s?.w ? centreOn(x, windowOf(s, tl.width, tl.height, i.zoom ?? fillZoom(s, tl.width, tl.height))) : 0.5;
  };
  // the frames that go, joined where they touch
  const skips: [number, number][] = [];
  for (const [a, b] of [...plan.skips].sort((x, y) => x[0] - y[0])) {
    const last = skips.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else skips.push([a, b]);
  }
  /** A frame of the filed cut on the new timeline: the holds before it added, the frames taken out before it gone. */
  const at = (r: number) =>
    r + plan.holds.reduce((n, h) => n + (h.at < r ? h.frames : 0), 0) - skips.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, r) - a), 0);
  const muted = (r: number) => plan.mutes.some(([a, b]) => r >= a && r < b);
  const toSrc = (frames: number, src: string) => Math.round((frames * sfps(src)) / tl.fps);
  const inOf = (i: TimelineItem) => Math.round((i.ins ?? 0) * sfps(i.src!));
  // each track as it was set (hidden, muted), plus any dynamically created overlay tracks (V2..V9, A2..A9)
  const targetTrackIds = timelineTrackIds([
    ...TRACKS,
    ...timelineTrackIds(tl.tracks),
    ...edits.flatMap((e) => [e.track, e.add?.track].filter((t): t is string => typeof t === "string")),
  ]);
  const tracks = Object.fromEntries(
    targetTrackIds.map((t): [AnyTrackId, Track] => [t, { ...(tl.tracks[t] ?? { name: defaultTrackName(t) }), items: [] as Item[] }]),
  ) as Timeline["tracks"];

  // the speaker and his voice: each shot as its edit leaves it, cut where its voice goes silent, changes gain, or comes back
  const voiceOf = (v: Item) => (v.link ? tl.tracks.A1.items.find((a) => a.link === v.link && a.rec === v.rec && a.len === v.len) : undefined);
  const a1Cut = cut.tracks.find((t) => t.id === "A1")?.items ?? [];
  let links = 0;
  for (const p of cut.tracks.find((t) => t.id === "V1")?.items ?? []) {
    const e = editOf.get(p.key);
    if (e?.remove) continue;
    const orig0 = tl.tracks.V1.items.find((i) => i.rec <= p.rec && p.rec < end(i))!;
    const origVoice = voiceOf(orig0);
    // a new take: the shot and its voice are cut from it, from the frame the shot starts at (its length is the tail edit)
    const take = e?.take;
    const takeSrcObj = take ? tl.sources[take.src] : undefined;
    const takeMuted = !!take && (takeSrcObj as { sound?: boolean } | undefined)?.sound === false;
    const rec = at(p.rec);
    const { link: _link, crop: _crop, ...shot } = orig0;
    if (take) {
      shot.src = take.src;
      if (take.src !== orig0.src) {
        delete shot.zoom;
        delete shot.pan;
        delete shot.tilt;
        delete shot.path;
      }
    } else {
      if (p.rec > orig0.rec) delete shot.fade_in;
      if (end(p) < end(orig0)) delete shot.fade_out;
    }
    const src = tl.sources[shot.src];
    if (e?.zoom !== undefined) {
      delete shot.zoom;
      delete shot.pan;
      delete shot.tilt;
      if (e.zoom > 1) {
        shot.zoom = e.zoom;
        const f = src?.w ? fitted(src, tl.width, tl.height) : null;
        const clamp = (v: number, lim: number) => Math.round(Math.max(-lim, Math.min(lim, v)) * 100) / 100;
        if (e.pan !== undefined) {
          const pan = f ? clamp(e.pan, tiltLimit(f.w, tl.width, e.zoom)) : e.pan;
          if (pan) shot.pan = pan;
        }
        if (e.tilt !== undefined) {
          const tilt = f ? clamp(e.tilt, tiltLimit(f.h, tl.height, e.zoom)) : e.tilt;
          if (tilt) shot.tilt = tilt;
        } else if (e.pan === undefined && src?.w) {
          const autoTilt = tiltFor(src, tl.width, tl.height, e.zoom, DEFAULT_EYELINE);
          if (autoTilt) shot.tilt = autoTilt;
        }
      }
    }
    // multi-segment take swap: emit one V1 (+ linked A1 when voiced) piece per [start, end] cut, chained consecutively
    if (take?.cuts?.length) {
      const takeFps = sfps(take.src);
      const voiceBase = origVoice && !takeMuted ? { ...origVoice, src: take.src } : undefined;
      let cursor = rec;
      take.cuts.forEach(([segIn, segEnd], idx) => {
        const segLen = recFrames(segEnd - segIn, takeFps, tl.fps);
        const isFirst = idx === 0;
        const isLast = idx === take.cuts!.length - 1;
        const vItem: Item = { ...shot, in: segIn, len: segLen, rec: cursor };
        if (!isFirst) delete vItem.fade_in;
        if (!isLast) delete vItem.fade_out;
        clampFades(vItem, segLen);
        if (!voiceBase) {
          tracks.V1.items.push(vItem);
        } else {
          const link = orig0.link === "intro" && cursor === 0 ? "intro" : `c${++links}`;
          vItem.link = link;
          tracks.V1.items.push(vItem);
          const aItem: Item = { ...voiceBase, in: segIn, len: segLen, rec: cursor, link };
          if (!isFirst) delete aItem.fade_in;
          if (!isLast) delete aItem.fade_out;
          clampFades(aItem, segLen);
          tracks.A1.items.push(aItem);
        }
        cursor += segLen;
      });
      continue;
    }
    const orig = take ? { ...orig0, src: take.src, in: take.in, rec: p.rec } : orig0;
    const voice = take ? (origVoice && !takeMuted ? { ...origVoice, src: take.src, in: take.in, rec: p.rec } : undefined) : origVoice;
    const [head, tail] = [e?.head ?? 0, e?.tail ?? 0];
    const start = p.rec - head; // its first frame in the filed cut's frames (before the shot when it was made longer)
    const len = p.len + head + tail;
    // counted from the draft's own item, as its voice is below: the two stay on the same source frame
    const srcAt = (k: number) => orig.in + toSrc(start + k - orig.rec, orig.src);
    if (srcAt(0) < 0 || (src && !isStillSource(src) && srcAt(len) > src.dur)) throw new EditRefused(`${e?.label ?? p.label}: no more footage there`);
    const [bodyA, bodyB] = [p.rec + Math.max(0, -head), end(p) - Math.max(0, -tail)];
    // a frame it gained takes the voice of the edge it was pulled from
    const silent = (k: number) => !voice || muted(Math.min(bodyB - 1, Math.max(bodyA, start + k)));
    const gainAt = (k: number): number | undefined => {
      const r = Math.min(bodyB - 1, Math.max(bodyA, start + k));
      const ap = a1Cut.find((a) => a.rec <= r && r < end(a));
      const ae = ap ? editOf.get(ap.key) : undefined;
      if (ae?.gain !== undefined) return ae.gain === 0 ? undefined : ae.gain;
      return voice?.gainDb;
    };
    // a reframed shot's window: the one set by hand (held, or another source path), else its own; `from`: the path's 0 in its take's seconds
    const crop = e?.crop ?? (take && take.src !== orig0.src ? undefined : orig.crop);
    const set = e?.crop;
    const keys = !set ? (shot.path ? { path: shot.path, from: orig.in / sfps(orig.src) } : null)
      : "x" in set ? { path: [{ t: 0, x: set.x }], from: 0 }
        // a clicked subject: its path once a computer followed it (preview.ts), held on the click until then
        : "subject" in set ? { path: tl.reframe?.[orig.src]?.picked?.[pickKey(set.subject)] ?? [{ t: 0, x: clickedAt(orig, set.subject.x) }], from: 0 }
          : { path: set.speaker ? tl.reframe![orig.src]!.speakers[set.speaker]! : tl.reframe![orig.src]!.auto, from: 0 };
    const hand = crop && !("speaker" in crop && !crop.speaker) ? { crop } : {};
    for (let k0 = 0, k = 1; k <= len; k++) {
      if (k < len && silent(k) === silent(k0) && (silent(k) || gainAt(k) === gainAt(k0))) continue;
      const isFirst = k0 === 0;
      const isLast = k === len;
      const segLen = k - k0;
      // the window's path from where this piece starts in its take
      const path = keys && pathIn(keys.path, srcAt(k0) / sfps(orig.src) - keys.from, segLen / tl.fps);
      const here = { in: srcAt(k0), len: segLen, rec: rec + k0, ...(path?.length ? { path } : {}), ...hand };
      const vItem: Item = { ...shot, ...here };
      if (!isFirst) delete vItem.fade_in;
      if (!isLast) delete vItem.fade_out;
      clampFades(vItem, segLen);
      if (silent(k0)) tracks.V1.items.push(vItem);
      else {
        // the intro (intro.ts) stays the intro while it still opens the cut
        const link = orig.link === "intro" && rec + k0 === 0 ? "intro" : `c${++links}`;
        vItem.link = link;
        tracks.V1.items.push(vItem);
        const g = gainAt(k0);
        const aItem: Item = { ...voice!, in: voice!.in + toSrc(start + k0 - voice!.rec, voice!.src), len: segLen, rec: rec + k0, link };
        if (g !== undefined) aItem.gainDb = g;
        else delete aItem.gainDb;
        if (!isFirst || (!take && p.rec > orig0.rec)) delete aItem.fade_in;
        if (!isLast || (!take && end(p) < end(orig0))) delete aItem.fade_out;
        clampFades(aItem, segLen);
        tracks.A1.items.push(aItem);
      }
      k0 = k;
    }
  }
  if (tl.tracks.V1.items.length && !tracks.V1.items.length) throw new EditRefused("Nothing would be left of the cut");

  // B-roll and the other sound, in the filed cut's frames: the ones left alone first, an edited one over what it lands on
  const layInto = (list: Item[], top: Item): Item[] => [
    ...list.flatMap((o) => {
      if (end(o) <= top.rec || o.rec >= end(top)) return [o];
      const pieces: Item[] = [];
      if (top.rec > o.rec) {
        const left: Item = { ...o, len: top.rec - o.rec };
        delete left.fade_out;
        clampFades(left, left.len);
        pieces.push(left);
      }
      if (end(o) > end(top)) {
        const src = tl.sources[o.src];
        const right: Item = {
          ...o,
          rec: end(top),
          len: end(o) - end(top),
          in: src && isStillSource(src) ? o.in : o.in + toSrc(end(top) - o.rec, o.src),
        };
        delete right.fade_in;
        clampFades(right, right.len);
        pieces.push(right);
      }
      return pieces;
    }),
    top,
  ];
  const laid = Object.fromEntries(targetTrackIds.map((t) => [t, [] as Item[]])) as Record<AnyTrackId, Item[]>;
  const lay = (track: AnyTrackId, top: Item) => {
    // A3 SFX mix concurrently (preview.ts sfxMix), so never split/truncate overlapping A3 items
    if (track === "A3") laid[track].push(top);
    else laid[track] = layInto(laid[track], top);
  };
  /** The draft's own item a piece or a copy comes from (its gain goes with it). */
  const origin = (p: TimelineItem): Item | undefined => {
    let q = p;
    for (let n = 0; q.copyOf && n < 50; n++) q = items.find((i) => i.key === q.copyOf) ?? { ...q, copyOf: undefined };
    return tl.tracks[q.track as AnyTrackId]?.items.find((i) => i.rec <= q.rec && q.rec < end(i));
  };
  // a sound put on A1 by hand, or an L/J cut slid or trimmed apart from its shot: carried as the other sound is
  const bound = new Set(tl.tracks.V1.items.map(voiceOf).filter((a): a is Item => !!a));
  const loose = (p: TimelineItem) => {
    const o = origin(p);
    return !o || !bound.has(o);
  };
  const overlays = items.filter((p) => p.track !== "V1" && (p.track !== "A1" || loose(p)) && !editOf.get(p.key)?.remove);
  for (const edited of [false, true]) {
    for (const p of overlays) {
      const e = editOf.get(p.key);
      if (!!e !== edited) continue;
      const span = editedSpan(p, e);
      const first = Math.max(0, inOf(p) + toSrc((e?.slip ?? 0) - (e?.head ?? 0), p.src!));
      const targetTrack = (e?.track ?? p.track) as AnyTrackId;
      const item: Item = { ...origin(p), src: p.src!, in: first, len: span.len, rec: Math.max(0, span.rec) };
      delete item.link;
      if (e?.gain !== undefined && targetTrack[0] === "A") {
        if (e.gain === 0) delete item.gainDb;
        else item.gainDb = e.gain;
      }
      if (e?.off === true) item.enabled = false;
      clampFades(item, item.len);
      if (edited) lay(targetTrack, item);
      else laid[p.track as AnyTrackId].push(item);
    }
  }
  // then onto the new timeline: shorter by the frames taken out under it, longer by the frames gained, as far as its clip goes
  for (const t of targetTrackIds) {
    for (const o of laid[t]) {
      const [a, b] = [at(o.rec), at(end(o))];
      const gone = skips.find(([x, y]) => o.rec >= x && o.rec < y); // its start was under frames taken out
      const src = tl.sources[o.src];
      const first = o.in + (gone && !(src && isStillSource(src)) ? toSrc(Math.min(gone[1], end(o)) - o.rec, o.src) : 0);
      const len = Math.min(b - a, src && !isStillSource(src) ? recFrames(src.dur - first, sfps(o.src), tl.fps) : b - a);
      if (len > 0) {
        const placed: Item = { ...o, in: first, rec: a, len };
        clampFades(placed, len);
        tracks[t]!.items.push(placed);
      }
    }
  }
  // clips added by hand are validated against the post-edit timeline end and laid directly onto post-edit tracks
  const postCutEnd = tracks.V1.items.length
    ? Math.max(0, ...tracks.V1.items.map(end))
    : Math.max(0, ...targetTrackIds.flatMap((t) => tracks[t]!.items.map(end)));
  const addEndWhy = edits.filter((e) => e.add).map((e) => addWhy(tl, e, postCutEnd)).filter((w): w is string => !!w);
  if (addEndWhy.length) throw new EditRefused(addEndWhy.join(". "));
  for (const e of edits) {
    if (!e.add) continue;
    const t = e.add.track as AnyTrackId;
    const src = tl.sources[e.add.src]!;
    const item: Item = {
      src: e.add.src,
      in: e.add.in,
      len: recFrames(e.add.len, sfps(e.add.src), tl.fps),
      rec: e.add.rec,
      ...(t.startsWith("V") ? coverZoom(src, tl) : {}),
      ...(t[0] === "A" && e.gain !== undefined && e.gain !== 0 ? { gainDb: e.gain } : {}),
    };
    if (t === "A3") tracks.A3.items.push(item);
    else tracks[t]!.items = layInto(tracks[t]!.items, item);
  }
  if (!targetTrackIds.some((t) => tracks[t]!.items.length)) throw new EditRefused("Nothing would be left of the cut");
  for (const t of targetTrackIds) tracks[t]!.items.sort((x, y) => x.rec - y.rec);
  const used = new Set(targetTrackIds.flatMap((t) => tracks[t]!.items.map((i) => i.src)));
  return {
    // everything the timeline carries that a cut doesn't touch (its size, its processing, its reframe paths, its plan)
    ...tl,
    sources: Object.fromEntries(Object.entries(tl.sources).filter(([k]) => used.has(k))),
    tracks,
    markers: tl.markers.map((m) => ({ ...m, rec: at(m.rec) })),
    ...(tl.speakers ? { speakers: tl.speakers.map((x) => ({ ...x, rec: at(x.rec), len: at(x.rec + x.len) - at(x.rec) })).filter((x) => x.len > 0) } : {}),
  };
}
