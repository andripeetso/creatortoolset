/**
 * A timeline in Review as a path-free view to draw (an imported timeline file,
 * contracts/timeline-import.ts, or one a plug-in files), and the hand edits a
 * manager makes on it: moves, trims, cuts, copies, reframes and grades, played
 * on the rendered cut and sent with a comment (src/components/ReviewEdits.tsx).
 */

import { KEY_EASES, KEY_PROPS, TRANS_TYPES, type EdjTrans, type Key, type KeyEase, type KeyProp, type WindowCrop } from "./editor";
import { cleanGrade, describeGrade, type Grade } from "./grade";
import {
  isSymbolicUnmaterialized,
  type ClosedGenerator,
  type SymbolKind,
  type SymbolicMeta,
} from "./closed-manifest";

export { isSymbolicUnmaterialized, type ClosedGenerator, type SymbolKind, type SymbolicMeta };

/** Four-edge NLE crop fractions [left, top, right, bottom], each in [0, 1) with left+right < 1 and top+bottom < 1. */
export type EdgeCrop = [number, number, number, number];
export const isEdgeCrop = (c: unknown): c is EdgeCrop =>
  Array.isArray(c) &&
  c.length === 4 &&
  c.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n < 1) &&
  c[0]! + c[2]! < 1 &&
  c[1]! + c[3]! < 1;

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
  /** V1..V9: the clip's framing (a reframe starts from it) */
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
  /** Closed-first symbolic manifest id, kind, and whether this item was baked into the master. */
  symbolId?: string;
  symbolKind?: SymbolKind;
  baked?: boolean;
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
  /** Present on timelines derived from a closed-first symbolic manifest. */
  symbolic?: SymbolicMeta;
}

// ---- hand edits in Review ---------------------------------------------------
// A manager or agent moves, reorders, trims, extends, removes, speeds, fades,
// transitions, crops and reframes items across V1..V9 and A1..A9.

/** A clip added to any track (V1..V9 or A1..A9). `in` and `len` are its source's frames (from `src` in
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
  /** V1: target 0-based shot index to move this shot (with its linked voice) to */
  reorder?: number;
  head?: number;
  tail?: number;
  track?: string;
  split?: number[];
  copyOf?: string;
  slip?: number;
  /** V1..V9 framing: scale (0.05..10), pan/tilt in timeline px */
  zoom?: number;
  pan?: number;
  tilt?: number;
  /** V1..V9 rotation in degrees (-360..360) */
  rot?: number;
  /** V1..V9 opacity (0..1) */
  opacity?: number;
  /** V1..V9 grade (contracts/grade.ts) */
  grade?: Grade;
  /** V1 reframed window crop ({x}|{speaker}|{subject}) */
  crop?: WindowCrop;
  /** V1..V9 four-edge NLE crop [left, top, right, bottom] (also accepted as array `crop` in cleanEdits) */
  edgeCrop?: EdgeCrop;
  /** V1..V9 / A1..A9 timeline frames of fade in (0 clears) */
  fade_in?: number;
  /** V1..V9 / A1..A9 timeline frames of fade out (0 clears) */
  fade_out?: number;
  /** V1..V9 / A1..A9 transition on this clip (null clears) */
  trans?: EdjTrans | null;
  /** A1..A9 sound clip level in dB (-60..30; 0 resets) */
  gain?: number;
  /** Alias for `gain`, normalized to `gain` by cleanEdits */
  gainDb?: number;
  /** EDJ v2 keyframes per property (`[srcFrame, value, ease?]` or `{ p: 0..1 | t_s | f, v, ease? }`); null clears all keys, prop: null/[] clears that prop */
  keys?: EditKeys | null;
  /** an overlay switched off */
  off?: boolean;
  /** V1..V9 / A1..A9 playback rate (0.25..4; 1 resets). On V1 its voice follows and what follows ripples. */
  speed?: number;
  /** a clip added to any V1..V9 or A1..A9 track (key "<track>:new…") */
  add?: ClipAdd;
  /** V1: the shot is cut from this take instead; it replaces the whole shot */
  take?: TakeSwap;
}

/** A keyframe input: canonical `[srcFrame, value, ease]` or clip-relative shorthand `{ p: 0..1, v, ease? }` / `{ t_s, v, ease? }` / `{ f, v, ease? }`. */
export type KeyInput =
  | Key
  | { p: number; v: number; ease?: KeyEase }
  | { t_s: number; v: number; ease?: KeyEase }
  | { f: number; v: number; ease?: KeyEase };

export type EditKeys = Partial<Record<KeyProp, KeyInput[] | null>>;

export const VIDEO_KEY_PROPS: readonly KeyProp[] = ["zoom", "pan", "tilt", "rot", "opacity"];
export const AUDIO_KEY_PROPS: readonly KeyProp[] = ["gain_db"];

const keyBounds = (prop: KeyProp): [number, number, number] => {
  switch (prop) {
    case "zoom":
      return [0.05, 10, 1000];
    case "pan":
    case "tilt":
      return [-5000, 5000, 10];
    case "rot":
      return [-360, 360, 100];
    case "opacity":
      return [0, 1, 1000];
    case "gain_db":
      return [-60, 30, 10];
  }
};

const cleanEase = (v: unknown): KeyEase | undefined =>
  v === undefined ? "ease" : typeof v === "string" && (KEY_EASES as readonly string[]).includes(v) ? (v as KeyEase) : undefined;

const cleanKeyEntry = (raw: unknown, prop: KeyProp): KeyInput | undefined => {
  const [lo, hi, per] = keyBounds(prop);
  if (Array.isArray(raw)) {
    if (raw.length < 2 || raw.length > 3) return undefined;
    const f = raw[0];
    const val = real(raw[1], lo, hi, per);
    const ease = cleanEase(raw[2]);
    if (typeof f !== "number" || !Number.isFinite(f) || f < 0 || f > 1e8 || val === undefined || !ease) return undefined;
    return [Math.round(f), val, ease];
  }
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const val = real(o.v ?? o.value, lo, hi, per);
  const ease = cleanEase(o.ease);
  if (val === undefined || !ease) return undefined;
  const hasP = o.p !== undefined;
  const hasTs = o.t_s !== undefined;
  const hasF = o.f !== undefined;
  if (Number(hasP) + Number(hasTs) + Number(hasF) !== 1) return undefined;
  if (hasP) {
    const p = real(o.p, 0, 1, 10_000);
    return p !== undefined ? { p, v: val, ease } : undefined;
  }
  if (hasTs) {
    const t_s = real(o.t_s, 0, 1e6, 1000);
    return t_s !== undefined ? { t_s, v: val, ease } : undefined;
  }
  const f = o.f;
  if (typeof f !== "number" || !Number.isFinite(f) || f < 0 || f > 1e8) return undefined;
  return [Math.round(f), val, ease];
};

/** Validate and normalize an `EditKeys | null` payload for a video or audio track (`undefined` = invalid). */
export function cleanKeys(v: unknown, trackKind: "V" | "A"): EditKeys | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const allowed = trackKind === "V" ? VIDEO_KEY_PROPS : AUDIO_KEY_PROPS;
  const entries = Object.entries(v as Record<string, unknown>);
  if (!entries.length) return undefined;
  const out: EditKeys = {};
  for (const [prop, rawList] of entries) {
    if (!(allowed as readonly string[]).includes(prop)) return undefined;
    const kp = prop as KeyProp;
    if (rawList === null) {
      out[kp] = null;
      continue;
    }
    if (!Array.isArray(rawList) || rawList.length > 200) return undefined;
    if (rawList.length === 0) {
      out[kp] = null;
      continue;
    }
    const list: KeyInput[] = [];
    for (const entry of rawList) {
      const cleaned = cleanKeyEntry(entry, kp);
      if (!cleaned) return undefined;
      list.push(cleaned);
    }
    out[kp] = list;
  }
  return out;
}

/**
 * Resolve validated `EditKeys` (which may mix source-frame `[f, v, ease]` tuples with clip-relative `{ p }` / `{ t_s }`)
 * into canonical EDJ v2 `Partial<Record<KeyProp, Key[]>>` sorted by source frame with one key per frame.
 */
export function resolveClipKeys(
  raw: EditKeys | Record<string, unknown> | null | undefined,
  ctx: { srcIn: number; lenFrames: number; tlFps: number; srcFps: number; speed?: number; trackKind: "V" | "A"; existing?: Partial<Record<KeyProp, Key[]>> },
): Partial<Record<KeyProp, Key[]>> | undefined {
  if (raw === null) return undefined;
  const cleaned = cleanKeys(raw, ctx.trackKind);
  if (cleaned === undefined) return ctx.existing;
  if (cleaned === null) return undefined;
  const spd = typeof ctx.speed === "number" && Number.isFinite(ctx.speed) && ctx.speed > 0 ? ctx.speed : 1;
  const sfps = ctx.srcFps > 0 ? ctx.srcFps : ctx.tlFps || 30;
  const tlFps = ctx.tlFps > 0 ? ctx.tlFps : 30;
  const clipSrcFrames = (ctx.lenFrames / tlFps) * spd * sfps;
  const next: Partial<Record<KeyProp, Key[]>> = { ...(ctx.existing ?? {}) };
  for (const [k, list] of Object.entries(cleaned) as [KeyProp, KeyInput[] | null][]) {
    if (!list || !list.length) {
      delete next[k];
      continue;
    }
    const byFrame = new Map<number, Key>();
    for (const entry of list) {
      if (Array.isArray(entry)) {
        const f = Math.max(0, Math.round(entry[0]));
        byFrame.set(f, [f, entry[1], entry[2]]);
      } else if ("p" in entry) {
        const f = Math.max(0, Math.round(ctx.srcIn + entry.p * clipSrcFrames));
        byFrame.set(f, [f, entry.v, entry.ease ?? "ease"]);
      } else if ("t_s" in entry) {
        const f = Math.max(0, Math.round(ctx.srcIn + entry.t_s * spd * sfps));
        byFrame.set(f, [f, entry.v, entry.ease ?? "ease"]);
      } else {
        const f = Math.max(0, Math.round(entry.f));
        byFrame.set(f, [f, entry.v, entry.ease ?? "ease"]);
      }
    }
    next[k] = [...byFrame.values()].sort((a, b) => a[0] - b[0]);
  }
  return Object.keys(next).length ? next : undefined;
}

const neutral = (e: ItemEdit) =>
  !e.remove &&
  !e.move &&
  e.reorder === undefined &&
  !e.head &&
  !e.tail &&
  !e.track &&
  !e.split?.length &&
  !e.copyOf &&
  !e.slip &&
  e.zoom === undefined &&
  e.pan === undefined &&
  e.tilt === undefined &&
  e.rot === undefined &&
  e.opacity === undefined &&
  !e.grade &&
  !e.crop &&
  !e.edgeCrop &&
  e.fade_in === undefined &&
  e.fade_out === undefined &&
  e.trans === undefined &&
  e.gain === undefined &&
  e.gainDb === undefined &&
  e.keys === undefined &&
  !e.off &&
  e.speed === undefined &&
  !e.add &&
  !e.take;
/** Layers an overlay may go to: the same kind, never the talent or its voice. */
export const layerFor = (from: string, to: string) => to !== from && to[0] === from[0] && /^[VA][2-9]$/.test(to);
const whole = (v: unknown) => (Number.isInteger(v) && v !== 0 && Math.abs(v as number) <= 100_000 ? (v as number) : undefined);
const nonNegInt = (v: unknown, hi = 100_000) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= hi ? (v as number) : undefined);
const real = (v: unknown, lo: number, hi: number, per = 10) =>
  typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * per) / per : undefined;

const cleanEdgeCrop = (v: unknown): EdgeCrop | undefined => {
  if (!isEdgeCrop(v)) return undefined;
  return v.map((n) => Math.round(n * 10_000) / 10_000) as EdgeCrop;
};

const cleanTrans = (v: unknown): EdjTrans | null | undefined => {
  if (v === null) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const t = v as Record<string, unknown>;
  const type = t.type;
  const len = t.len;
  const at = t.at ?? "center";
  if (typeof type !== "string" || !(TRANS_TYPES as readonly string[]).includes(type)) return undefined;
  if (!Number.isInteger(len) || (len as number) < 1 || (len as number) > 10_000) return undefined;
  if (at !== "center" && at !== "start" && at !== "end") return undefined;
  return { type: type as EdjTrans["type"], len: len as number, at };
};

/** A clip added or a take, as a comment keeps it: the shape only (ranges and sources are checked when it is made). */
const cleanAdd = (v: unknown): ClipAdd | undefined => {
  const a = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const [track, src] = [a.track, a.src];
  const nums = [a.in, a.rec, a.len];
  if (typeof track !== "string" || !/^[VA][1-9]$/.test(track) || typeof src !== "string" || !src || !nums.every((n) => Number.isInteger(n) && Math.abs(n as number) <= 1e8)) return undefined;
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

/** Extract clip-level visual/audio modifiers for a track kind. */
function cleanModifiers(e: Record<string, unknown>, track: string, allowWindowCrop: boolean): Partial<ItemEdit> {
  const video = track[0] === "V";
  const audio = track[0] === "A";
  const out: Partial<ItemEdit> = {};
  if (video) {
    const zoom = real(e.zoom, 0.05, 10, 1000);
    if (zoom !== undefined) out.zoom = zoom;
    const pan = real(e.pan, -5000, 5000);
    if (pan !== undefined) out.pan = pan;
    const tilt = real(e.tilt, -5000, 5000);
    if (tilt !== undefined) out.tilt = tilt;
    const rot = real(e.rot, -360, 360, 100);
    if (rot !== undefined) out.rot = rot;
    const opacity = real(e.opacity, 0, 1, 1000);
    if (opacity !== undefined) out.opacity = opacity;
    const grade = cleanGrade(e.grade);
    if (grade) out.grade = grade;
    const rawEdge = e.edgeCrop !== undefined ? e.edgeCrop : Array.isArray(e.crop) ? e.crop : undefined;
    if (rawEdge !== undefined) {
      const ec = cleanEdgeCrop(rawEdge);
      if (ec) out.edgeCrop = ec;
    } else if (allowWindowCrop && e.crop && typeof e.crop === "object") {
      const c = e.crop as Record<string, unknown>;
      const cx = real(c.x, 0, 1, 10_000);
      if (cx !== undefined) out.crop = { x: cx };
      else if (Number.isInteger(c.speaker) && (c.speaker as number) >= 0 && (c.speaker as number) <= 50) out.crop = { speaker: c.speaker as number };
      else if (c.subject && typeof c.subject === "object") {
        const s = c.subject as Record<string, unknown>;
        const [t, sx, sy] = [real(s.t, 0, 1e6, 1000), real(s.x, 0, 1, 10_000), real(s.y, 0, 1, 10_000)];
        if (t !== undefined && sx !== undefined && sy !== undefined) out.crop = { subject: { t, x: sx, y: sy } };
      }
    }
  }
  if (audio) {
    const rawGain = e.gain !== undefined ? e.gain : e.gainDb;
    const gain = real(rawGain, -60, 30);
    if (gain !== undefined) out.gain = gain;
  }
  if (e.keys !== undefined && (video || audio)) {
    const keys = cleanKeys(e.keys, video ? "V" : "A");
    if (keys !== undefined) out.keys = keys;
  }
  const fadeIn = nonNegInt(e.fade_in);
  if (fadeIn !== undefined) out.fade_in = fadeIn;
  const fadeOut = nonNegInt(e.fade_out);
  if (fadeOut !== undefined) out.fade_out = fadeOut;
  const trans = cleanTrans(e.trans);
  if (trans !== undefined) out.trans = trans;
  const speed = real(e.speed, 0.25, 4, 100);
  if (speed !== undefined) out.speed = speed;
  return out;
}

/** A comment's or agent's edits as the server keeps them (unified across V1..V9 and A1..A9). */
export function cleanEdits(v: unknown): ItemEdit[] {
  const out = new Map<string, ItemEdit>();
  for (const raw of Array.isArray(v) ? v.slice(0, 200) : []) {
    const e = raw as Record<string, unknown> | null;
    if (!e || typeof e.key !== "string" || !/^[VA][1-9]:(\d{1,7}|new\w{0,12}|[a-zA-Z][\w:.-]{0,63})$/.test(e.key)) continue;
    const track = e.key.slice(0, 2);
    const talent = track === "V1";
    const voice = track === "A1";
    const rawLabel = typeof e.label === "string" ? e.label.replace(/[\r\n]+/g, " ").trim() : "";
    const x: ItemEdit = { key: e.key, label: rawLabel ? rawLabel.slice(0, 120) : e.key };
    if (e.add !== undefined) {
      const a = cleanAdd(e.add);
      if (a && e.key.startsWith(`${a.track}:new`)) {
        const mods = cleanModifiers(e, a.track, false);
        x.key = uniqueNewKey(out, a.track, x.key);
        out.set(x.key, { ...x, add: a, ...mods });
      }
      continue;
    }
    if (e.remove === true) x.remove = true;
    else {
      const [move, head, tail, slip] = [whole(e.move), whole(e.head), whole(e.tail), whole(e.slip)];
      Object.assign(x, move && { move }, head && { head }, tail && { tail }, slip && { slip });
      const reorder = talent ? nonNegInt(e.reorder, 10_000) : undefined;
      if (reorder !== undefined) x.reorder = reorder;
      if (!talent && !voice && typeof e.track === "string" && layerFor(track, e.track)) x.track = e.track;
      Object.assign(x, cleanModifiers(e, track, talent));
      if (e.off === true && /^[VA][2-9]:/.test(e.key)) x.off = true;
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

/** Human-readable reason explaining why a specific field on an edit for `key` was rejected by cleanEdits. */
export function diagnoseEditField(raw: Record<string, unknown>, field: string, key: string): string {
  const track = key.slice(0, 2);
  const video = track[0] === "V";
  const audio = track[0] === "A";
  const val = raw[field];
  if (!/^[VA][1-9]:(\d{1,7}|new\w{0,12})$/.test(key)) {
    return `key ${JSON.stringify(key)} is not a valid clip key (<V1..V9|A1..A9>:<frame|newN>)`;
  }
  switch (field) {
    case "remove":
      return `remove must be true (got ${JSON.stringify(val)})`;
    case "move":
    case "head":
    case "tail":
    case "slip":
      return `${field} must be a non-zero integer frame offset within ±100,000 (got ${JSON.stringify(val)})`;
    case "reorder":
      if (track !== "V1") return `reorder is only supported on V1 shots (not ${track})`;
      return `reorder must be a non-negative integer V1 slot index (got ${JSON.stringify(val)})`;
    case "track":
      if (track === "V1" || track === "A1") return `track cannot move ${track} clips to another lane`;
      return `track must be another ${track[0]}2..${track[0]}9 lane (got ${JSON.stringify(val)})`;
    case "split":
      return `split must be an array of positive integer timeline frame numbers (got ${JSON.stringify(val)})`;
    case "copyOf":
    case "copy_of":
      if (track === "V1" || track === "A1") return `copy_of is only supported on overlay tracks (V2..V9, A2..A9), not ${track}`;
      return `copy_of must name a different ${track[0]}2..${track[0]}9 clip key (got ${JSON.stringify(val)})`;
    case "zoom":
      if (!video) return `zoom is only supported on video tracks V1..V9 (not ${track})`;
      return `zoom must be a finite number between 0.05 and 10 (got ${JSON.stringify(val)})`;
    case "pan":
    case "tilt":
      if (!video) return `${field} is only supported on video tracks V1..V9 (not ${track})`;
      return `${field} must be a finite number between -5000 and 5000 px (got ${JSON.stringify(val)})`;
    case "rot":
      if (!video) return `rot is only supported on video tracks V1..V9 (not ${track})`;
      return `rot must be a finite angle in degrees between -360 and 360 (got ${JSON.stringify(val)})`;
    case "opacity":
      if (!video) return `opacity is only supported on video tracks V1..V9 (not ${track})`;
      return `opacity must be a finite number between 0 and 1 (got ${JSON.stringify(val)})`;
    case "edgeCrop":
      if (!video) return `edgeCrop is only supported on video tracks V1..V9 (not ${track})`;
      return `crop array must be [left, top, right, bottom] with each value in [0, 1), left+right < 1, and top+bottom < 1 (got ${JSON.stringify(val)})`;
    case "crop":
      if (!video) return `crop is only supported on video tracks V1..V9 (not ${track})`;
      if (Array.isArray(val)) return `crop array must be [left, top, right, bottom] with each value in [0, 1), left+right < 1, and top+bottom < 1 (got ${JSON.stringify(val)})`;
      if (track !== "V1") return `crop on ${track} must be a 4-edge array [left, top, right, bottom] (window crop objects are V1-only; got ${JSON.stringify(val)})`;
      return `crop must be [left, top, right, bottom] in [0, 1) or V1 window crop {x: 0..1} | {speaker: 0..50} | {subject: {t, x, y}} (got ${JSON.stringify(val)})`;
    case "fade_in":
    case "fade_out":
      return `${field} must be a non-negative integer frame count <= 100,000 (got ${JSON.stringify(val)})`;
    case "trans":
      return `trans must be null or { type: "${TRANS_TYPES.join('"|"')}", len: integer >= 1, at?: "center"|"start"|"end" } (got ${JSON.stringify(val)})`;
    case "speed":
      return `speed must be a finite number between 0.25 and 4 (got ${JSON.stringify(val)})`;
    case "gain":
    case "gainDb":
      if (!audio) return `${field} is only supported on audio tracks A1..A9 (not ${track})`;
      return `${field} must be a finite number in dB between -60 and 30 (got ${JSON.stringify(val)})`;
    case "keys": {
      const allowed = video ? VIDEO_KEY_PROPS : audio ? AUDIO_KEY_PROPS : KEY_PROPS;
      return `keys must be null or an object of ${allowed.join("/")}: null | array of [srcFrame, value, "ease"|"linear"|"hold"] or { p: 0..1 | t_s | f, v, ease? } (got ${JSON.stringify(val)})`;
    }
    case "off":
      if (track === "V1" || track === "A1") return `off is only supported on overlay tracks V2..V9 / A2..A9 (not ${track})`;
      return `off must be true (got ${JSON.stringify(val)})`;
    case "add": {
      const a = val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
      if (!a) return `add must be an object { track, src, in, rec, len } (got ${JSON.stringify(val)})`;
      if (typeof a.track !== "string" || !/^[VA][1-9]$/.test(a.track)) return `add.track must be V1..V9 or A1..A9 (got ${JSON.stringify(a.track)})`;
      if (!key.startsWith(`${a.track}:new`)) return `key "${key}" must start with "${a.track}:new" to match add.track "${a.track}"`;
      if (typeof a.src !== "string" || !a.src) return `add.src must be a non-empty source id (got ${JSON.stringify(a.src)})`;
      for (const f of ["in", "rec", "len"]) {
        if (!Number.isInteger(a[f])) return `add.${f} must be an integer frame number (got ${JSON.stringify(a[f])})`;
      }
      return `add has unexpected or invalid fields (${JSON.stringify(val)})`;
    }
    case "take": {
      if (track !== "V1") return `take is only supported on V1 shots (not ${track})`;
      const t = val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
      if (!t) return `take must be an object { src, in, len } or { src, cuts } (got ${JSON.stringify(val)})`;
      if (typeof t.src !== "string" || !t.src) return `take.src must be a non-empty source id (got ${JSON.stringify(t.src)})`;
      if (t.cuts !== undefined) return `take.cuts must be 1..30 ordered non-overlapping integer [start, end] pairs with start < end (got ${JSON.stringify(t.cuts)})`;
      return `take requires integer in and len frame counts (got ${JSON.stringify(val)})`;
    }
    default:
      return `${field} has an invalid value (${JSON.stringify(val)})`;
  }
}

/** The pending list with `patch` laid on `key`'s edit (an edit back to nothing goes). */
export function mergeEdit(list: ItemEdit[], key: string, label: string, patch: Partial<ItemEdit>): ItemEdit[] {
  const next: ItemEdit = { ...(list.find((e) => e.key === key) ?? { key, label }), ...patch };
  const keepZero = new Set<keyof ItemEdit>(["pan", "tilt", "gain", "gainDb", "rot", "opacity", "fade_in", "fade_out", "reorder"]);
  for (const k of Object.keys(next) as (keyof ItemEdit)[]) {
    const v = next[k];
    if (v === undefined || (v === 0 && !keepZero.has(k)) || v === false || (Array.isArray(v) && !v.length)) delete next[k];
  }
  if ("zoom" in patch && patch.zoom === undefined) {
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
  const gain = e.gain !== undefined ? e.gain : e.gainDb;
  return [
    e.reorder !== undefined && `reordered to slot ${e.reorder}`,
    e.move && `${f(e.move)} ${e.move < 0 ? "earlier" : "later"}`,
    e.head && (e.head < 0 ? `${f(e.head)} off the start` : `${f(e.head)} more at the start`),
    e.tail && (e.tail < 0 ? `${f(e.tail)} off the end` : `${f(e.tail)} more at the end`),
    e.track && `to ${e.track}`,
    e.slip && `plays ${f(e.slip)} ${e.slip < 0 ? "earlier" : "later"} in its clip`,
    e.copyOf && "a copy",
    e.split?.length && `split ${e.split.length === 1 ? "in two" : `in ${e.split.length + 1}`}`,
    e.zoom !== undefined && `reframed to ${e.zoom.toFixed(2)}×`,
    e.pan !== undefined && e.zoom === undefined && `pan ${e.pan}`,
    e.tilt !== undefined && e.zoom === undefined && `tilt ${e.tilt}`,
    e.rot !== undefined && `rotated ${e.rot}°`,
    e.opacity !== undefined && `opacity ${Math.round(e.opacity * 100)}%`,
    e.grade && `graded: ${describeGrade(e.grade)}`,
    e.edgeCrop && `cropped [${e.edgeCrop.join(",")}]`,
    e.crop && ("x" in e.crop ? `held at ${Math.round(e.crop.x * 100)}% across` : "subject" in e.crop ? "following what was clicked" : e.crop.speaker ? `following Speaker ${e.crop.speaker}` : "following who talks"),
    e.fade_in !== undefined && (e.fade_in > 0 ? `fade in ${f(e.fade_in)}` : "fade in cleared"),
    e.fade_out !== undefined && (e.fade_out > 0 ? `fade out ${f(e.fade_out)}` : "fade out cleared"),
    e.trans !== undefined && (e.trans ? `${e.trans.type} transition (${f(e.trans.len)})` : "transition removed"),
    gain !== undefined && `${gain > 0 ? "+" : ""}${gain} dB`,
    e.keys !== undefined && (e.keys === null ? "keyframes cleared" : `keyframed ${Object.keys(e.keys).join(", ")}`),
    e.off && "switched off",
    e.speed !== undefined && (e.key.startsWith("V1:")
      ? `plays at ${Math.round(e.speed * 100)} % with its voice, what follows moves up`
      : `plays at ${Math.round(e.speed * 100)} %`),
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
