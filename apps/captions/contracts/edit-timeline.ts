/**
 * A timeline in Review as a path-free view to draw (an imported timeline file,
 * contracts/timeline-import.ts, or one a plug-in files), and the hand edits a
 * manager makes on it: moves, trims, cuts, copies, reframes and grades, played
 * on the rendered cut and sent with a comment (src/components/ReviewEdits.tsx).
 */

import type { WindowCrop } from "./editor";
import { cleanGrade, describeGrade, type Grade } from "./grade";

export interface TimelineItem {
  /** stable within a timeline: "<track>:<record frame>" */
  key: string;
  track: string;
  rec: number;
  len: number;
  label: string;
  detail?: string;
  /** source key (never a path): shots of one camera take share it */
  src?: string;
  /** V1: the shot's framing (a reframe starts from it) */
  zoom?: number;
  pan?: number;
  tilt?: number;
  /** V1: the grade it's rendered with */
  grade?: Grade;
  /** an overlay a plug-in can play (its clip id) */
  clip?: number;
  /** where in its media (`src`, or `clip`) this item starts, in seconds: what plays it from the original */
  ins?: number;
  /** record frames of its media before its first frame and after its last (none = no end known):
   *  how far an edge can be pulled out or the clip slipped */
  before?: number;
  after?: number;
  /** a piece of a split item: the key of the item it was cut from (splitView) */
  from?: string;
  /** a copy (paste, Option-drag): the key of the item it copies */
  copyOf?: string;
  /** switched off in its timeline (a clip or its track disabled): it never shows or sounds */
  off?: boolean;
  /**
   * V1, a reframed shot (an AI Editor moment): its window over the picture as it is cut (`path`, Focus.x from `from`
   * seconds into its media: the shot's first, kept on the pieces it is cut into), the window's width as a share of the
   * picture's, what a hand set it to (`crop`), and the paths it can be set to: "0" following who talks, "n" Speaker n.
   */
  window?: { path: { t: number; x: number }[]; from: number; w: number; crop?: WindowCrop; follow: Record<string, { t: number; x: number }[]> };
}

export interface TimelineView {
  name: string;
  fps: number;
  duration: number;
  /** frame size in timeline px (pan/tilt are in these); 0 when the file doesn't say */
  width: number;
  height: number;
  tracks: { id: string; name: string; items: TimelineItem[] }[];
  markers: { frame: number; name: string; color?: string }[];
  words: { t: string; rs: number; re: number }[];
  flags: { rec: number; len?: number; check: string; what: string }[];
}

// ---- hand edits in Review ---------------------------------------------------
// A manager moves, trims, extends, removes and reframes items on the Review
// timeline; the edits ride on a comment (a plug-in may make them into the next
// version). Frames of the reviewed cut. head/tail
// > 0 = longer at that end (an overlay's picture stays where it is; a talent
// shot runs on, silent), < 0 = shorter (a talent shot loses those words and
// everything after moves up); move = the whole overlay later (< 0 earlier);
// track = the overlay goes to that layer (V2 <-> V3 ..., A2 <-> A3 ...);
// split = record frames it is cut at, before anything else: the first piece
// keeps the key, every other one is "<track>:<frame>" with edits of its own;
// copyOf = this key is a new item, a copy of that one (paste, Option-drag),
// with the rest of its edit on the copy; slip = an overlay's span plays that
// many frames later in its clip (< 0 earlier), where it is (the slip tool);
// gain = a sound clip that many dB louder (< 0 quieter) than it is; off = an
// overlay switched off (its lane hidden or muted): it stays on the timeline
// and neither shows nor sounds.
// add = a new clip on V2, A2 or A3 from a source on the timeline (key "<track>:new…"), laid over what it lands on;
// take = a speaker shot (V1) cut from another take of its camera, its voice with it: the shot takes that length and
// what follows moves by the difference.

/** A clip added to B-roll (V2), music (A2) or sound effects (A3). `in` and `len` are its source's frames (from `src` in
 *  tl.sources); `rec` is the version's timeline frame, as the keys are. */
export interface ClipAdd { track: string; src: string; in: number; rec: number; len: number }
/** A new take of a speaker shot: the source frames it is cut from (`in`, `len`, or multi-segment `[start, end]` pairs in `cuts`); its voice is that take's sound. */
export interface TakeSwap {
  src: string;
  in: number;
  len: number;
  /** Source-frame `[start, end]` pairs for multi-segment takes where internal pauses were cut. */
  cuts?: [number, number][];
}

export interface ItemEdit {
  key: string;
  label: string;
  remove?: boolean;
  move?: number;
  head?: number;
  tail?: number;
  track?: string;
  split?: number[];
  copyOf?: string;
  slip?: number;
  /** V1 reframe: the shot's new framing */
  zoom?: number;
  pan?: number;
  tilt?: number;
  /** V1: the shot's new grade (contracts/grade.ts) */
  grade?: Grade;
  /** V1, a reframed shot (TimelineItem.window): its window held at x, or following a speaker (0 = whoever talks) */
  crop?: WindowCrop;
  /** a sound clip: dB more (< 0 less) than it has */
  gain?: number;
  /** an overlay switched off */
  off?: boolean;
  /** a talent shot (V1) played at this rate, its voice with it (1.5 = 150 %, 0.5 to 2): it takes its length / speed
   *  frames and everything after moves up */
  speed?: number;
  /** a clip added to V2, A2 or A3 (key "<track>:new…") */
  add?: ClipAdd;
  /** V1: the shot is cut from this take instead; it replaces the whole shot */
  take?: TakeSwap;
}

const neutral = (e: ItemEdit) => !e.remove && !e.move && !e.head && !e.tail && !e.track && !e.split?.length && !e.copyOf && !e.slip && e.zoom === undefined && !e.grade && !e.crop && e.gain === undefined && !e.off && !e.speed && !e.add && !e.take;
/** Layers an overlay may go to: the same kind, never the talent or its voice. */
export const layerFor = (from: string, to: string) => to !== from && to[0] === from[0] && /^[VA][2-9]$/.test(to);
const whole = (v: unknown) => (Number.isInteger(v) && v !== 0 && Math.abs(v as number) <= 100_000 ? (v as number) : undefined);
const real = (v: unknown, lo: number, hi: number, per = 10) =>
  typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * per) / per : undefined;

/** A clip added or a take, as a comment keeps it: the shape only (ranges and sources are checked when it is made). */
const cleanAdd = (v: unknown): ClipAdd | undefined => {
  const a = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const [track, src] = [a.track, a.src];
  const nums = [a.in, a.rec, a.len];
  if (typeof track !== "string" || typeof src !== "string" || !src || !nums.every((n) => Number.isInteger(n) && Math.abs(n as number) <= 1e8)) return undefined;
  return { track, src: src.slice(0, 100), in: nums[0] as number, rec: nums[1] as number, len: nums[2] as number };
};
const cleanTake = (v: unknown): TakeSwap | undefined => {
  const t = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const src = t.src;
  if (typeof src !== "string" || !src) return undefined;
  let cuts: [number, number][] | undefined;
  if (t.cuts !== undefined) {
    if (!Array.isArray(t.cuts) || t.cuts.length < 1 || t.cuts.length > 30) return undefined;
    cuts = [];
    let prevB = 0;
    for (const p of t.cuts) {
      if (!Array.isArray(p) || p.length !== 2) return undefined;
      const [a, b] = p;
      if (!Number.isInteger(a) || !Number.isInteger(b) || (a as number) < prevB || (a as number) >= (b as number) || (b as number) >= 10_000_000) return undefined;
      cuts.push([a as number, b as number]);
      prevB = b as number;
    }
  }
  const nums = t.in === undefined && t.len === undefined && cuts
    ? [cuts[0]![0], cuts.reduce((n, [a, b]) => n + (b - a), 0)]
    : [t.in, t.len];
  if (!nums.every((n) => Number.isInteger(n) && Math.abs(n as number) <= 1e8)) return undefined;
  return { src: src.slice(0, 100), in: nums[0] as number, len: nums[1] as number, ...(cuts ? { cuts } : {}) };
};

const uniqueNewKey = (out: Map<string, ItemEdit>, track: string, key: string): string => {
  if (!out.has(key)) return key;
  let n = 1;
  while (out.has(`${track}:new${n}`)) n++;
  return `${track}:new${n}`;
};

/** A comment's edits as the server keeps them (one per item, nothing on the voice track). */
export function cleanEdits(v: unknown): ItemEdit[] {
  const out = new Map<string, ItemEdit>();
  for (const raw of Array.isArray(v) ? v.slice(0, 200) : []) {
    const e = raw as Record<string, unknown> | null;
    if (!e || typeof e.key !== "string" || !/^[VA][1-9]:(\d{1,7}|new\w{0,12})$/.test(e.key)) continue;
    const talent = e.key.startsWith("V1:");
    // the voice (A1) alone: cut, its edges, moved
    // along its lane, a piece out (silence); never onto another lane, slipped or copied
    const voice = e.key.startsWith("A1:");
    const rawLabel = typeof e.label === "string" ? e.label.replace(/[\r\n]+/g, " ").trim() : "";
    const x: ItemEdit = { key: e.key, label: rawLabel ? rawLabel.slice(0, 120) : e.key };
    if (e.add !== undefined) {
      const a = cleanAdd(e.add);
      // a sound effect's level (dB) comes with the add: applyEdits puts it on the clip as gainDb (audio tracks only)
      const gain = a && a.track[0] === "A" ? real(e.gain, -30, 30) : undefined;
      if (a && e.key.startsWith(`${a.track}:new`)) {
        x.key = uniqueNewKey(out, a.track, x.key);
        out.set(x.key, { ...x, add: a, ...(gain !== undefined ? { gain } : {}) });
      }
      continue;
    }
    if (e.remove === true) x.remove = true;
    else {
      const [move, head, tail, slip] = [talent ? undefined : whole(e.move), whole(e.head), whole(e.tail), talent || voice ? undefined : whole(e.slip)];
      Object.assign(x, move && { move }, head && { head }, tail && { tail }, slip && { slip });
      const from = e.key.slice(0, 2);
      if (!talent && !voice && typeof e.track === "string" && layerFor(from, e.track)) x.track = e.track;
      const zoom = talent ? real(e.zoom, 1, 3, 1000) : undefined;
      if (zoom !== undefined) {
        const pan = real(e.pan, -5000, 5000);
        const tilt = real(e.tilt, -5000, 5000);
        Object.assign(x, { zoom }, pan !== undefined && { pan }, tilt !== undefined && { tilt });
      }
      const grade = talent ? cleanGrade(e.grade) : undefined;
      if (grade) x.grade = grade;
      const c = talent && e.crop && typeof e.crop === "object" ? (e.crop as Record<string, unknown>) : null;
      const cx = c ? real(c.x, 0, 1, 10_000) : undefined;
      if (cx !== undefined) x.crop = { x: cx };
      else if (c && Number.isInteger(c.speaker) && (c.speaker as number) >= 0 && (c.speaker as number) <= 50) x.crop = { speaker: c.speaker as number };
      else if (c?.subject && typeof c.subject === "object") {
        const s = c.subject as Record<string, unknown>;
        const [t, sx, sy] = [real(s.t, 0, 1e6, 1000), real(s.x, 0, 1, 10_000), real(s.y, 0, 1, 10_000)];
        if (t !== undefined && sx !== undefined && sy !== undefined) x.crop = { subject: { t, x: sx, y: sy } };
      }
      const gain = e.key[0] === "A" ? real(e.gain, -30, 30) : undefined;
      if (gain !== undefined) x.gain = gain;
      if (e.off === true && /^[VA][2-9]:/.test(e.key)) x.off = true;
      const speed = talent ? real(e.speed, 0.5, 2, 100) : undefined;
      if (speed && speed !== 1) x.speed = speed;
      const take = talent ? cleanTake(e.take) : undefined;
      if (take) x.take = take;
    }
    // cuts stand whatever else the first piece gets (a removed first piece leaves the others)
    const split = Array.isArray(e.split)
      ? [...new Set(e.split.filter((f): f is number => Number.isInteger(f) && f > 0 && f < 10_000_000))].sort((a, b) => a - b).slice(0, 50)
      : [];
    if (split.length) x.split = split;
    // a copy: an overlay of the same kind (never the talent or its voice), not itself
    if (typeof e.copyOf === "string" && /^[VA][2-9]:\d{1,7}$/.test(e.copyOf) && e.copyOf !== e.key && e.copyOf[0] === e.key[0] && !talent && !voice) {
      x.copyOf = e.copyOf;
      delete x.remove;
    }
    if (!neutral(x)) out.set(x.key, x);
  }
  return [...out.values()];
}

/** The pending list with `patch` laid on `key`'s edit (an edit back to nothing goes). */
export function mergeEdit(list: ItemEdit[], key: string, label: string, patch: Partial<ItemEdit>): ItemEdit[] {
  const next: ItemEdit = { ...(list.find((e) => e.key === key) ?? { key, label }), ...patch };
  for (const k of Object.keys(next) as (keyof ItemEdit)[]) {
    const v = next[k];
    if (v === undefined || (v === 0 && k !== "pan" && k !== "tilt" && k !== "gain") || v === false || (Array.isArray(v) && !v.length)) delete next[k];
  }
  if (next.zoom === undefined) {
    delete next.pan;
    delete next.tilt;
  }
  const rest = list.filter((e) => e.key !== key);
  return neutral(next) ? rest : [...rest, next];
}

/**
 * Several comments' edits as one, oldest first (the timeline stays edited
 * after Send): an item's latest edit is where it stands
 * (Review starts a new one from it, so it is whole), its cuts add up and a
 * copy stays a copy.
 */
export function stackEdits(lists: ItemEdit[][]): ItemEdit[] {
  const out = new Map<string, ItemEdit>();
  for (const e of lists.flat()) {
    if (e.add !== undefined) {
      const key = uniqueNewKey(out, e.add.track, e.key);
      out.set(key, key === e.key ? { ...e } : { ...e, key });
      continue;
    }
    const was = out.get(e.key);
    const split = [...new Set([...(was?.split ?? []), ...(e.split ?? [])])].sort((a, b) => a - b);
    const copyOf = e.copyOf ?? was?.copyOf;
    out.set(e.key, { ...e, ...(split.length ? { split } : {}), ...(copyOf ? { copyOf } : {}) });
  }
  return [...out.values()];
}

/**
 * How far an edit may go in its item's media (a dragged edge stops at the
 * clip's limits): the most
 * head and tail it can have with this slip, and the slip's range with this
 * head and tail. Infinity where the media's end isn't known (a still).
 */
export function mediaRoom(it: TimelineItem, e?: Partial<ItemEdit>) {
  const [before, after] = [it.before ?? Infinity, it.after ?? Infinity];
  const [head, tail, slip] = [e?.head ?? 0, e?.tail ?? 0, e?.slip ?? 0];
  return { head: before + slip, tail: after - slip, slip: [head - before, after - tail] as [number, number] };
}

/** Where an item sits once its edit is made (no ripple: Review's video is the old cut). */
export const editedSpan = (it: { rec: number; len: number }, e?: Partial<ItemEdit>) => ({
  rec: it.rec + (e?.move ?? 0) - (e?.head ?? 0),
  len: it.len + (e?.head ?? 0) + (e?.tail ?? 0),
});

export function describeEdit(e: ItemEdit, fps: number): string {
  const f = (n: number) => (Math.abs(n) < fps ? `${Math.abs(n)} f` : `${(Math.abs(n) / fps).toFixed(2)} s`);
  if (e.add) return `added to ${e.add.track}`;
  if (e.remove) return e.key.startsWith("V1:") ? "taken out with its voice, what follows moves up"
    : e.key.startsWith("A1:") ? "voice taken out (silent there, the picture stays)" : "removed";
  return [
    e.move && `${f(e.move)} ${e.move < 0 ? "earlier" : "later"}`,
    e.head && (e.head < 0 ? `${f(e.head)} off the start` : `${f(e.head)} more at the start`),
    e.tail && (e.tail < 0 ? `${f(e.tail)} off the end` : `${f(e.tail)} more at the end`),
    e.track && `to ${e.track}`,
    e.slip && `plays ${f(e.slip)} ${e.slip < 0 ? "earlier" : "later"} in its clip`,
    e.copyOf && "a copy",
    e.split?.length && `split ${e.split.length === 1 ? "in two" : `in ${e.split.length + 1}`}`,
    e.zoom !== undefined && `reframed to ${e.zoom.toFixed(2)}×`,
    e.grade && `graded: ${describeGrade(e.grade)}`,
    e.crop && ("x" in e.crop ? `held at ${Math.round(e.crop.x * 100)}% across` : "subject" in e.crop ? "following what was clicked" : e.crop.speaker ? `following Speaker ${e.crop.speaker}` : "following who talks"),
    e.gain !== undefined && `${e.gain > 0 ? "+" : ""}${e.gain} dB`,
    e.off && "switched off",
    e.speed && `plays at ${Math.round(e.speed * 100)} % with its voice, what follows moves up`,
    e.take && "a new take, what follows moves by the difference",
  ].filter(Boolean).join(", ");
}

/** A reframed shot's window x at `t` (Item.path): eased (smoothstep) between keys, held before the first and after the last. */
export function pathAt(keys: { t: number; x: number }[], t: number): number {
  if (!keys.length) return 0.5;
  let i = 0;
  while (i + 1 < keys.length && keys[i + 1]!.t <= t) i++;
  const [a, b] = [keys[i]!, keys[i + 1]];
  if (!b || t <= a.t) return a.x;
  const u = (t - a.t) / (b.t - a.t);
  return a.x + (b.x - a.x) * u * u * (3 - 2 * u);
}

// Reframe on Review's video (the rendered cut): a 9:16 box inside the frame,
// x/y = its top-left and k = its width, as fractions of the frame. The
// render is out_x = W/2 + z (x - W/2) + pan, out_y = H/2 + z (y - H/2) - tilt
// (the framing a render uses); showing only the box scales that by 1/k.

export type Framing = { zoom: number; pan: number; tilt: number };
export type CropBox = { x: number; y: number; k: number };

export function cropToFraming(f: Framing, b: CropBox, w: number, h: number): Framing {
  if (!(b.k > 0 && f.zoom > 0 && w > 0 && h > 0)) return { ...f };
  const zoom = Math.min(3, f.zoom / b.k);
  const k = f.zoom / zoom;
  const lim = (v: number, half: number) => Math.round(Math.max(-(zoom - 1) * half, Math.min((zoom - 1) * half, v)) * 10) / 10;
  return {
    zoom: Math.round(zoom * 1000) / 1000,
    pan: lim((w / 2 + f.pan - b.x * w) / k - w / 2, w / 2),
    tilt: lim(h / 2 - (h / 2 - f.tilt - b.y * h) / k, h / 2),
  };
}

export function framingToCrop(f: Framing, g: Framing, w: number, h: number): CropBox {
  if (!(g.zoom > 0 && w > 0 && h > 0)) return { x: 0, y: 0, k: 1 };
  const k = f.zoom / g.zoom;
  return { x: (w / 2 + f.pan - (g.pan + w / 2) * k) / w, y: (h / 2 - f.tilt - (h / 2 - g.tilt) * k) / h, k };
}

/**
 * A reframe box kept on the camera frame (the footage moves inside the
 * window): the new zoom stays 1x-3x, so the box may be bigger than
 * the render (out to the whole camera frame, which reaches past the render
 * when `f` is zoomed in) and never shows past the camera frame's edges.
 */
export function clampCrop(f: Framing, b: CropBox, w: number, h: number): CropBox {
  if (!(f.zoom > 0 && w > 0 && h > 0)) return { x: 0, y: 0, k: 1 };
  const k = Math.min(f.zoom, Math.max(f.zoom / 3, b.k));
  const [x0, y0] = [0.5 + f.pan / w - f.zoom / 2, 0.5 - f.tilt / h - f.zoom / 2]; // the camera frame's corner, in the render
  const r = (v: number) => Math.round(v * 1e6) / 1e6;
  return { k: r(k), x: r(Math.min(x0 + f.zoom - k, Math.max(x0, b.x))), y: r(Math.min(y0 + f.zoom - k, Math.max(y0, b.y))) };
}

/** Where the camera frame sits in the reframe window (fractions of the window: corner, size). */
export const cameraIn = (f: Framing, b: CropBox, w: number, h: number) =>
  b.k > 0 && w > 0 && h > 0
    ? { x: (0.5 + f.pan / w - f.zoom / 2 - b.x) / b.k, y: (0.5 - f.tilt / h - f.zoom / 2 - b.y) / b.k, s: f.zoom / b.k }
    : { x: 0, y: 0, s: 1 };

/** Talent shots framed like this one: the same camera take at the same zoom. */
export const likeThis = (view: TimelineView, it: TimelineItem) =>
  (view.tracks.find((t) => t.id === "V1")?.items ?? []).filter(
    (x) => x.src === it.src && Math.abs((x.zoom ?? 1) - (it.zoom ?? 1)) <= 0.05);

/** Talent shots of the same camera take, any framing: one light, one grade. */
export const sameTake = (view: TimelineView, it: TimelineItem) =>
  (view.tracks.find((t) => t.id === "V1")?.items ?? []).filter((x) => x.src === it.src);

// ---- playing the edits on the old cut -----------------------------------------
// Review's video is the cut as rendered, so while it plays: a talent shot's
// cut frames are skipped, one made longer holds its end (the take isn't here),
// a reframe zooms the picture, and B-roll / graphics / placeholders that now
// cover a span show a card there (their frames aren't here either).

export type PlaceholderLook = "card" | "solid" | "outline";
export const PLACEHOLDER_LOOKS: PlaceholderLook[] = ["card", "solid", "outline"];
export type PlanHole = { track: string; rec: number; len: number; text?: string; look?: PlaceholderLook; color?: string };
export type PlayCard = {
  from: number; to: number; track: string; label: string;
  /** added = it covers this now, gone = it no longer does, hole = a placeholder */
  kind: "added" | "gone" | "hole"; look?: PlaceholderLook; color?: string;
  /** an added overlay a plug-in can play: its clip, and the second of it that plays at `from` */
  clip?: number; at?: number;
};
export interface PlayPlan {
  /** frames to jump over, [from, to) */
  skips: [number, number][];
  /** voice taken out (A1 pieces removed or trimmed): the video plays silent there */
  mutes: [number, number][];
  /** hold the picture at `at` for `frames` */
  holds: { at: number; frames: number }[];
  cards: PlayCard[];
  /** a reframed shot where nothing covers it */
  frames: { from: number; to: number; box: CropBox }[];
  /** a regraded shot where nothing covers it: `was` is what the render has */
  grades: { from: number; to: number; key: string; was?: Grade; grade: Grade }[];
  /** a talent shot played faster or slower (ItemEdit.speed): the cut's frames [from, to) play at `rate` */
  rates?: { from: number; to: number; rate: number }[];
}

/** The rate the cut's frame `r` plays at (a speed edit's), else 1. */
export const rateAt = (plan: { rates?: PlayPlan["rates"] }, r: number) => plan.rates?.find((x) => r >= x.from && r < x.to)?.rate ?? 1;

/** [from, to) spans minus the others. */
function minus(a: [number, number], cuts: [number, number][]): [number, number][] {
  let out: [number, number][] = [a];
  for (const [c0, c1] of cuts) {
    out = out.flatMap(([x0, x1]): [number, number][] =>
      c1 <= x0 || c0 >= x1 ? [[x0, x1]] : [...(c0 > x0 ? [[x0, c0] as [number, number]] : []), ...(c1 < x1 ? [[c1, x1] as [number, number]] : [])]);
  }
  return out.filter(([x0, x1]) => x1 > x0);
}

/** Sorts and merges overlapping or adjacent [a, b) spans so skips/mutes are never double-subtracted. */
function mergeSpans(spans: [number, number][]): [number, number][] {
  const valid = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: [number, number][] = [];
  for (const [a, b] of valid) {
    const prev = out.at(-1);
    if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
    else out.push([a, b]);
  }
  return out;
}

export function playPlan(view: TimelineView, edits: ItemEdit[], holes: PlanHole[] = []): PlayPlan {
  const items = view.tracks.flatMap((t) => t.items);
  const covers = items.filter((i) => i.track !== "V1" && i.track[0] === "V").map((i): [number, number] => [i.rec, i.rec + i.len]);
  const plan: PlayPlan = { skips: [], mutes: [], holds: [], cards: [], frames: [], grades: [] };
  for (const e of edits) {
    const it = items.find((i) => i.key === e.key);
    if (!it) continue;
    const end = it.rec + it.len;
    if (it.track === "A1") { // the render has the voice: what's taken out plays silent (a longer one can't be heard here)
      if (e.remove || e.move) plan.mutes.push([it.rec, end]); // moved: gone from here (where it goes, the render has other sound)
      else {
        if ((e.head ?? 0) < 0) plan.mutes.push([it.rec, Math.min(end, it.rec - e.head!)]);
        if ((e.tail ?? 0) < 0) plan.mutes.push([Math.max(it.rec, end + e.tail!), end]);
      }
      continue;
    }
    if (it.track === "V1") {
      if (e.remove) plan.skips.push([it.rec, end]);
      if (e.remove) continue;
      if ((e.head ?? 0) < 0) plan.skips.push([it.rec, Math.min(end, it.rec - e.head!)]);
      if ((e.tail ?? 0) < 0) plan.skips.push([Math.max(it.rec, end + e.tail!), end]);
      if ((e.head ?? 0) > 0) plan.holds.push({ at: it.rec, frames: e.head! });
      if ((e.tail ?? 0) > 0) plan.holds.push({ at: end - 1, frames: e.tail! });
      if (e.zoom !== undefined) {
        const box = framingToCrop({ zoom: it.zoom ?? 1, pan: it.pan ?? 0, tilt: it.tilt ?? 0 },
          { zoom: e.zoom, pan: e.pan ?? 0, tilt: e.tilt ?? 0 }, view.width, view.height);
        for (const [from, to] of minus([it.rec, end], covers)) plan.frames.push({ from, to, box });
      }
      if (e.grade) for (const [from, to] of minus([it.rec, end], covers)) plan.grades.push({ from, to, key: it.key, was: it.grade, grade: e.grade });
      // what's left of the shot plays at its speed (a shot made longer and faster is refused: the frames would not agree)
      if (e.speed && e.speed !== 1) {
        const from = it.rec + Math.max(0, -(e.head ?? 0));
        const to = end - Math.max(0, -(e.tail ?? 0));
        if (from < to) (plan.rates ??= []).push({ from, to, rate: e.speed });
      }
      continue;
    }
    const now = editedSpan(it, e);
    const was: [number, number] = [it.rec, end];
    const is: [number, number] = [now.rec, now.rec + now.len];
    const moved = !!e.move || !!e.track;
    const card = (kind: PlayCard["kind"], track: string) => ([from, to]: [number, number]) =>
      plan.cards.push({ from, to, track, label: it.label, kind,
        // the clip's picture where it now plays: the same second of it as before the move
        ...(kind === "added" && it.clip !== undefined ? { clip: it.clip, at: (it.ins ?? 0) + (from - it.rec - (e.move ?? 0) + (e.slip ?? 0)) / view.fps } : {}) });
    if (e.copyOf) { // a copy covers its whole span: nothing of it is in the render
      card("added", e.track ?? it.track)(is);
      continue;
    }
    if (e.remove || e.off) {
      card("gone", it.track)(was);
      continue;
    }
    (moved ? [was] : minus(was, [is])).forEach(card("gone", it.track));
    // what an extension adds reaches one frame into the rendered clip: the card or the real clip is up
    // before the render's last frame of it has gone, so playback never shows a frame of what's under it
    // slipped: all of it shows another part of its clip (none of that is in the render)
    (moved || e.slip ? [is] : minus(is, [was]).map(([a, b]): [number, number] => [a === end ? a - 1 : a, b === it.rec ? b + 1 : b]))
      .forEach(card("added", e.track ?? it.track));
  }
  plan.skips = mergeSpans(plan.skips);
  plan.mutes = mergeSpans(plan.mutes);
  for (const h of holes) {
    plan.cards.push({ from: h.rec, to: h.rec + h.len, track: h.track, label: h.text || "Placeholder", kind: "hole",
      look: h.look ?? "card", ...(h.color ? { color: h.color } : {}) });
  }
  return plan;
}

/**
 * The view with the edits' cuts made (Review's blade) and copies added (paste,
 * Option-drag): a cut item's first piece keeps its
 * key, the others are "<track>:<frame>" with `from` = the key they were cut
 * from; a talent shot's voice (the A1 item at the same frame) is cut with it;
 * a copy is its source's item at its own key.
 */
export function splitView(view: TimelineView, edits: ItemEdit[]): TimelineView {
  const cuts = new Map(edits.filter((e) => e.split?.length).map((e) => [e.key, e.split!]));
  const copies = edits.filter((e) => e.copyOf);
  if (!cuts.size && !copies.length) return view;
  const voice = view.tracks.find((t) => t.id === "A1")?.items ?? [];
  for (const it of view.tracks.find((t) => t.id === "V1")?.items ?? []) {
    const c = cuts.get(it.key);
    const vo = c && voice.find((a) => a.rec === it.rec);
    if (vo) cuts.set(vo.key, [...new Set([...(cuts.get(vo.key) ?? []), ...c])].sort((a, b) => a - b)); // and the voice's own cuts
  }
  const cut: TimelineView = {
    ...view,
    tracks: view.tracks.map((t) => ({
      ...t,
      items: t.items.flatMap((it) => {
        const at = (cuts.get(it.key) ?? []).filter((f) => f > it.rec && f < it.rec + it.len);
        if (!at.length) return [it];
        const edges = [it.rec, ...at, it.rec + it.len];
        return edges.slice(0, -1).map((a, k): TimelineItem => ({
          ...it,
          key: k ? `${t.id}:${a}` : it.key,
          rec: a,
          len: edges[k + 1] - a,
          ...(k ? { from: it.key } : {}),
          ...(it.ins !== undefined ? { ins: Math.round((it.ins + (a - it.rec) / view.fps) * 1000) / 1000 } : {}),
          // its own media room: the pieces before it are media before it, those after it after
          ...(it.before !== undefined ? { before: it.before + a - it.rec } : {}),
          ...(it.after !== undefined ? { after: it.after + it.rec + it.len - edges[k + 1] } : {}),
        }));
      }),
    })),
  };
  if (!copies.length) return cut;
  const all = cut.tracks.flatMap((t) => t.items);
  const tracks = cut.tracks.map((t) => ({ ...t, items: [...t.items] }));
  for (const e of copies) { // in order: a copy of a copy follows the first
    const src = all.find((i) => i.key === e.copyOf);
    if (!src) continue;
    const [id, rec] = e.key.split(":");
    const item: TimelineItem = { ...src, key: e.key, track: id, rec: Number(rec), from: undefined, copyOf: e.copyOf };
    all.push(item);
    let lane = tracks.find((t) => t.id === id);
    if (!lane) tracks.push((lane = { id, name: id, items: [] }));
    lane.items.push(item);
  }
  for (const t of tracks) t.items.sort((a, b) => a.rec - b.rec);
  return { ...cut, tracks };
}

// ---- the edit as it plays from its originals --------------------------------
// The preview above plays the old cut with skips and holds. Played from the originals, the voice (A1) runs on its own
// clock, the edited timeline: the render's frames with every hold put in and every skip taken out. A clip's voice plays
// from its own recording there, handles included (a longer clip plays the words the cut left out).

type Spans = Pick<PlayPlan, "skips" | "holds" | "rates">;
const ms = (s: number) => Math.round(s * 1000) / 1000;

/**
 * A frame of the cut as a frame of the edited timeline: the holds it is past added, the skipped frames before it taken
 * out, a frame played at a rate counted 1 / rate (so a shot at 2× takes half its frames; fractional then). The player
 * holds on the middle of a held frame and plays on from there (lib/review-play.ts), so from that middle the hold is
 * behind it.
 */
export function editedFrame(plan: Spans, r: number): number {
  let e = r;
  for (const h of plan.holds) if (r >= h.at + 0.5) e += h.frames;
  for (const [a, b] of plan.skips) e -= Math.max(0, Math.min(b, r) - a);
  for (const x of plan.rates ?? []) e -= Math.max(0, Math.min(x.to, r) - x.from) * (1 - 1 / x.rate);
  return e;
}

/** [a, b) without the skips, cut after each held frame (the timeline goes on there while the picture waits) and where
 *  a rate starts or ends (a span plays at one rate). */
function playedSpans(a: number, b: number, plan: Spans): [number, number][] {
  return minus([a, b], plan.skips).flatMap(([x, y]) => {
    const cuts = [...plan.holds.map((h) => h.at + 1), ...(plan.rates ?? []).flatMap((r) => [r.from, r.to])]
      .filter((c, i, all) => c > x && c < y && all.indexOf(c) === i).sort((p, q) => p - q);
    const edges = [x, ...cuts, y];
    return edges.slice(0, -1).map((c, i): [number, number] => [c, edges[i + 1]]);
  });
}

/** One stretch of a recording on the edited timeline: from frame `at` for `frames`, `offset` seconds into `src`; `rate`
 *  = seconds of the recording a second of the timeline plays (a speed edit; none = 1), so it covers frames × rate of it. */
export type SoundPiece = { src: string; at: number; frames: number; offset: number; rate?: number };

/** Pieces that run on from each other, in the timeline and in the recording, as one. */
function joined(list: SoundPiece[], fps: number): SoundPiece[] {
  const out: SoundPiece[] = [];
  for (const p of list) {
    const q = out.at(-1);
    if (q && q.src === p.src && q.rate === p.rate && Math.abs(q.at + q.frames - p.at) < 1e-6
      && Math.abs(q.offset + (q.frames * (q.rate ?? 1)) / fps - p.offset) < 1e-6) q.frames += p.frames;
    else out.push({ ...p });
  }
  return out;
}

/** The cut's own sound (a stem the length of the render) on the edited timeline: what plays between skips and holds. */
export function renderPieces(plan: Spans, frames: number, fps: number, src = "render"): SoundPiece[] {
  return joined(playedSpans(0, frames, plan).map(([a, b]) => ({ src, at: editedFrame(plan, a), offset: ms(a / fps), ...spanAt(plan, a, b) })), fps);
}

/** The edited frames a played span [a, b) of the cut takes, and its rate when that isn't 1. */
function spanAt(plan: Spans, a: number, b: number): { frames: number; rate?: number } {
  const k = rateAt(plan, a);
  return k === 1 ? { frames: b - a } : { frames: (b - a) / k, rate: k };
}

/** A shot as it plays from its camera original: a sound piece with the shot's framing (its own or the edit's reframe). */
export type PicturePiece = SoundPiece & Framing & { key: string };

/**
 * The items of one track on the edited timeline, from their media (`src` from `ins` seconds): what the picture skips is
 * cut from them too, an edge pulled out plays the media past it (into the hold, when the talent shot was made longer
 * with it), a move puts it that much later. `view` is the split view (splitView), so a cut item's pieces are items of
 * their own.
 */
function trackPieces(view: TimelineView, edits: ItemEdit[], plan: Spans, track: string): (SoundPiece & { it: TimelineItem; e?: ItemEdit })[] {
  const fps = view.fps;
  const out: (SoundPiece & { it: TimelineItem; e?: ItemEdit })[] = [];
  for (const it of view.tracks.find((t) => t.id === track)?.items ?? []) {
    const e = edits.find((x) => x.key === it.key);
    if (!it.src || it.ins === undefined || e?.remove || it.off) continue;
    const [move, head, tail, slip] = [e?.move ?? 0, e?.head ?? 0, e?.tail ?? 0, e?.slip ?? 0];
    const src = it.src;
    const sec = (r: number) => ms(it.ins! + (r - it.rec + slip) / fps);
    const pieces: SoundPiece[] = playedSpans(it.rec + Math.max(0, -head), it.rec + it.len - Math.max(0, -tail), plan)
      .map(([a, b]) => ({ src, at: editedFrame(plan, a) + move, offset: sec(a), ...spanAt(plan, a, b) }));
    if (!pieces.length) continue;
    if (head > 0) {
      const first = pieces[0];
      // the talent shot made longer at its start holds on its first frame: that time comes before the shot here
      const held = plan.holds.some((h) => h.at === it.rec && h.frames === head);
      pieces.unshift({ src, at: held ? first.at : first.at - head, frames: head, offset: ms(first.offset - head / fps) });
      if (held) first.at += head;
    }
    if (tail > 0) {
      const p = pieces.at(-1)!;
      pieces.push({ src, at: p.at + p.frames, frames: tail, offset: ms(p.offset + (p.frames * (p.rate ?? 1)) / fps) });
    }
    // nothing before the media's first second (an edge pulled out further than it has)
    const inside = pieces.map((p) => {
      const cut = p.offset < 0 ? Math.round(-p.offset * fps) / (p.rate ?? 1) : 0; // in timeline frames
      return cut ? { ...p, at: p.at + cut, frames: p.frames - cut, offset: 0 } : p;
    }).filter((p) => p.frames > 0);
    out.push(...joined(inside, fps).map((p) => ({ ...p, it, e })));
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The clips of these audio tracks on the edited timeline, each from its own file. */
export const soundPieces = (view: TimelineView, edits: ItemEdit[], plan: Spans, tracks: string[]): SoundPiece[] =>
  tracks.flatMap((t) => trackPieces(view, edits, plan, t)).map(({ src, at, frames, offset, rate }) => ({ src, at, frames, offset, ...(rate ? { rate } : {}) }))
    .sort((a, b) => a.at - b.at);

/** Each voice clip (A1) on the edited timeline, from its recording. */
export const voicePieces = (view: TimelineView, edits: ItemEdit[], plan: Spans): SoundPiece[] => soundPieces(view, edits, plan, ["A1"]);

/**
 * The picture as an editing app shows it, from the originals: at each moment the topmost switched-on clip, from its
 * file, framed as cut (or as reframed), its edges pulled out playing the file past them. Where that clip's file can't
 * be played (`playable` false: not found, a graphic, a catalog clip) nothing is given, so the render shows there and
 * nothing under it shows through.
 */
export function picturePieces(view: TimelineView, edits: ItemEdit[], plan: Spans, playable: (src: string) => boolean = () => true): PicturePiece[] {
  const lanes = view.tracks.filter((t) => /^V\d+$/.test(t.id)).sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1)));
  const taken: [number, number][] = [];
  const out: PicturePiece[] = [];
  for (const lane of lanes) {
    const pieces = trackPieces(view, edits, plan, lane.id);
    for (const { src, at, frames, offset, rate, it, e } of pieces) {
      if (!playable(src)) continue;
      const f = e?.zoom !== undefined ? { zoom: e.zoom, pan: e.pan ?? 0, tilt: e.tilt ?? 0 } : { zoom: it.zoom ?? 1, pan: it.pan ?? 0, tilt: it.tilt ?? 0 };
      for (const [a, b] of minus([at, at + frames], taken)) {
        out.push({ key: it.key, src, at: a, frames: b - a, offset: ms(offset + ((a - at) * (rate ?? 1)) / view.fps), ...(rate ? { rate } : {}), ...f });
      }
    }
    // what this layer covers, played from a file or not, hides the layers under it
    taken.push(...pieces.map((p): [number, number] => [p.at, p.at + p.frames]));
    for (const i of lane.items) {
      const e = edits.find((x) => x.key === i.key);
      if (i.off || e?.remove || pieces.some((p) => p.it === i)) continue;
      const span = editedSpan(i, e);
      taken.push([editedFrame(plan, span.rec), editedFrame(plan, span.rec + span.len)]);
    }
  }
  return out.sort((a, b) => a.at - b.at);
}
