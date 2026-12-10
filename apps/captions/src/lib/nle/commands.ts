import { MARKER_COLORS, type EdjMarker, type MarkerColor, type TransType } from "@contracts/editor";
import {
  addMarker, blade, boundedDur, setMarker, clipAt, clipsFrom, closeGap, copyOf, duplicate, endOf, extract, find, fixTrans, gapAt, handlesAt, isVideo, lengthOf, lengthTo, lift, markerAt, markersOf, move,
  freezeFrame, paste, rateOf, remove, removeMarker, rippleToPlayhead, roomOf, setItems, setMark, setTrack, trackNo, withLinked, type Gap, type Marks, type NleItem, type NleSource, type NleTimeline, type PlaceMode,
} from "./model";
import { blocksIn, DUCK, gated, lowerUnderVoice, lufsToEnergy, measured, normalize, normTarget, soundKeys, speechSpans } from "./loudness";
import { INSPECTOR_COMMANDS } from "./inspector-commands";
import { addTransition, removeTransition } from "./trans";
import { pendingText, placeText } from "./text-clip";
import { captionsStale } from "./captions";

// Every edit that can be made to an open timeline, by id: the keys (keys.ts), the menus and the chat's nle_run all run
// these (keys.ts commandOfKey), so a key and the chat do the same thing. A command is pure: the editor's state in, the state after it out.
// What only the page can do (play, undo, Save, tools, zoom, panels, the source viewer) is listed too, as `chat: false`,
// so every key is one command; the page does those itself.

export interface NleState {
  tl: NleTimeline;
  /** the picked clips' handles */
  sel: string[];
  /** in timeline frames */
  playhead: number;
  marks: Marks;
  /** what Paste lays (⌘C, ⌘X) */
  clipboard?: { track: string; item: NleItem }[];
  /** what a clip put on the timeline does to what is under it */
  mode?: PlaceMode;
  /** a gap picked on the timeline: either delete key closes it */
  gap?: Gap | null;
  /** a transition picked on the timeline: the handle of the clip after its cut */
  trans?: string | null;
  /** Make or Update Captions asked for: the page sends the saved cut's render to Caption Studio (lib/nle/captions.ts) */
  captionsAsk?: "make" | "update" | null;
}

export interface NleRunContext {
  /** True when invoked by the human UI (e.g. Inspector) rather than AI chat nle_run. */
  ui?: boolean;
  resolvedSources?: Record<string, NleSource | Partial<NleSource> | { [k: string]: unknown } | object>;
  audioContext?: {
    speechSpans?: [number, number][];
    speechSpansS?: [number, number][];
    sourceLufs?: Record<string, number>;
    measuredBlocks?: Record<string, string>;
  };
}

export interface StateViewOptions {
  from_s?: number;
  to_s?: number;
  include?: readonly ("words" | "details" | "markers" | "sources")[];
  include_speech_clips?: boolean;
}

export interface NleParam {
  type: "number" | "text" | "boolean" | "cuts" | "track";
  about: string;
  optional?: true;
  /** a text param's only values */
  oneOf?: readonly string[];
}

export interface NleCommand {
  id: string;
  title: string;
  params: Record<string, NleParam>;
  /** false: the page does it (see above); the chat never sends it */
  chat: boolean;
  enabled: (s: NleState, ctx?: NleRunContext) => boolean;
  /** `t`: the text params; `raw`: validated params including booleans/arrays; `ctx`: resolved sources & audio context */
  run: (s: NleState, p: Record<string, number>, t?: Record<string, string>, raw?: Record<string, unknown>, ctx?: NleRunContext) => NleState;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const fpsOf = (s: NleState) => s.tl.timeline.fps;
const lastFrame = (s: NleState) => Math.max(0, lengthOf(s.tl) - 1);
const any = () => true;
const picked = (s: NleState) => s.sel.length > 0;
const at = (s: NleState, playhead: number): NleState => ({ ...s, playhead: Math.max(0, Math.round(playhead)) });
const edits = (s: NleState) => [...new Set([0, ...Object.values(s.tl.tracks).flatMap((t) => t.items.flatMap((i) => [i.rec, endOf(i)]))])].sort((a, b) => a - b);
const seconds = (about: string, optional?: true): NleParam => ({ type: "number", about, ...(optional ? { optional } : {}) });

const pageOnly = (id: string, title: string): NleCommand => ({ id, title, params: {}, chat: false, enabled: any, run: (s) => s });
const cmd = (id: string, title: string, enabled: NleCommand["enabled"], run: NleCommand["run"], params: NleCommand["params"] = {}): NleCommand =>
  ({ id, title, params, chat: true, enabled, run });

let bridgeSeq = 0;
const nextHandle = () => `cb${++bridgeSeq}`;

const basenameOnly = (raw: string) => raw.split(/[/\\]/).pop() ?? raw;

function safeSrcKey(tl: NleTimeline, srcId: string): string {
  const vid = tl.sources[srcId]?.versionId;
  if (typeof vid === "string" && vid.length > 0) return basenameOnly(vid);
  return srcId.includes("/") || srcId.includes("\\") ? basenameOnly(srcId) : srcId;
}

function sourceKindLabel(src?: NleSource): "video" | "image" | "audio" {
  if (!src) return "video";
  if (src.mediaKind === "image" || src.kind === "image" || src.dur === 0) return "image";
  if (src.mediaKind === "audio" || src.kind === "audio") return "audio";
  if ((src.w ?? 0) === 0 && (src.h ?? 0) === 0 && src.kind !== "design" && src.w !== undefined) return "audio";
  return "video";
}

function sourceHasAudio(src?: NleSource): boolean {
  if (!src || sourceKindLabel(src) === "image") return false;
  if (typeof src.sound === "boolean") return src.sound;
  if (typeof src.hasAudio === "boolean") return src.hasAudio;
  return true;
}

function findSourceKey(tl: NleTimeline, raw: string): string | null {
  if (tl.sources[raw]) return raw;
  for (const [k, s] of Object.entries(tl.sources)) {
    if (s.versionId === raw) return k;
  }
  return null;
}

function validateTrackId(track: string): { isVideo: boolean; num: number } {
  const m = /^([VA])([1-9])$/.exec(track);
  if (!m) throw new Error(`invalid track \`${track}\`: expected V1..V9 or A1..A9`);
  return { isVideo: m[1] === "V", num: Number(m[2]) };
}

function nextUniqueLink(tl: NleTimeline): string {
  const used = new Set<string>();
  for (const tr of Object.values(tl.tracks)) {
    for (const it of tr.items) if (it.link !== undefined) used.add(String(it.link));
  }
  for (let n = 1; ; n++) {
    const cand = `L${n}`;
    if (!used.has(cand)) return cand;
  }
}

function coverZoomFor(src: NleSource, tl: NleTimeline): number | null {
  const sw = typeof src.w === "number" && src.w > 0 ? src.w : 0;
  const sh = typeof src.h === "number" && src.h > 0 ? src.h : 0;
  const tw = typeof tl.timeline.width === "number" && tl.timeline.width > 0 ? tl.timeline.width : 0;
  const th = typeof tl.timeline.height === "number" && tl.timeline.height > 0 ? tl.timeline.height : 0;
  if (!sw || !sh || !tw || !th) return null;
  const scale = Math.min(tw / sw, th / sh);
  const fittedW = sw * scale;
  const fittedH = sh * scale;
  if (fittedW <= 0 || fittedH <= 0) return null;
  const z = Math.max(tw / fittedW, th / fittedH);
  return z > 1.001 ? Math.ceil(z * 1e4) / 1e4 : null;
}

function refOfKey(tl: NleTimeline, key: string): string {
  const hit = find(tl, key);
  if (!hit) return key;
  const items = [...(tl.tracks[hit.track]?.items ?? [])].sort((a, b) => a.rec - b.rec);
  const idx = items.findIndex((i) => i._k === key);
  return idx >= 0 ? `${hit.track}:${idx + 1}` : key;
}

function flushLinkedGroup(tl: NleTimeline, key: string): { track: string; key: string }[] {
  const hit = find(tl, key);
  if (!hit) return [];
  const out = [{ track: hit.track, key }];
  if (hit.item.link !== undefined) {
    const ls = String(hit.item.link);
    for (const [tid, tr] of Object.entries(tl.tracks)) {
      for (const it of tr.items) {
        if (it._k && it._k !== key && it.link !== undefined && String(it.link) === ls && it.rec === hit.item.rec && it.len === hit.item.len) {
          out.push({ track: tid, key: it._k });
        }
      }
    }
  }
  return out;
}

function trackHasOverlap(tl: NleTimeline, tid: string, rec: number, end: number): boolean {
  return (tl.tracks[tid]?.items ?? []).some((i) => i.rec < end && endOf(i) > rec);
}

function findFreeBoundedTrack(tl: NleTimeline, video: boolean, startNum: number, rec: number, end: number): string | null {
  const prefix = video ? "V" : "A";
  for (let n = startNum; n <= 9; n++) {
    const tid = `${prefix}${n}`;
    if (tl.tracks[tid]?.locked) continue;
    if (!trackHasOverlap(tl, tid, rec, end)) return tid;
  }
  return null;
}

function clearRangeMut(tl: NleTimeline, tid: string, a: number, b: number, keep: Set<string>) {
  const tr = tl.tracks[tid];
  if (!tr) return;
  const next: NleItem[] = [];
  for (const it of tr.items) {
    if ((it._k && keep.has(it._k)) || endOf(it) <= a || it.rec >= b) {
      next.push(it);
      continue;
    }
    const r = rateOf(tl, it);
    if (it.rec < a) {
      next.push({ ...it, len: a - it.rec, fade_out: undefined });
    }
    if (endOf(it) > b) {
      if (it.rec < b) {
        const d = b - it.rec;
        const { trans: _, ...rest } = structuredClone(it);
        next.push({ ...rest, _k: nextHandle(), rec: b, len: endOf(it) - b, in: Math.max(0, Math.round(it.in + d * r)), fade_in: undefined });
      } else {
        next.push(it);
      }
    }
  }
  tr.items = next;
}

function rippleForwardMut(tl: NleTimeline, atFrame: number, delta: number, skip: Set<string>) {
  if (!delta) return;
  for (const tr of Object.values(tl.tracks)) {
    if (tr.locked) continue;
    for (const it of tr.items) {
      if ((!it._k || !skip.has(it._k)) && it.rec >= atFrame) it.rec = Math.max(0, it.rec + delta);
    }
  }
  const floor = atFrame + Math.min(delta, 0);
  for (const m of tl.markers ?? []) {
    if (m.frame >= atFrame) m.frame = Math.max(floor, m.frame + delta);
  }
}

/** Per-track collision-safe negative ripple: closes gaps without letting downstream clips collide, keeping linked tracks in sync. */
function rippleNegativeMut(tl: NleTimeline, atFrame: number, delta: number, skip: Set<string>, floorMark: number) {
  if (delta >= 0) return;
  const trackDelta = new Map<string, number>();
  const linkTracks = new Map<string, Set<string>>();

  for (const [tid, tr] of Object.entries(tl.tracks)) {
    const later = tr.items.filter((i) => (!i._k || !skip.has(i._k)) && i.rec >= atFrame);
    if (!later.length) continue;
    for (const it of later) {
      if (it.link !== undefined) {
        const key = String(it.link);
        let set = linkTracks.get(key);
        if (!set) linkTracks.set(key, (set = new Set()));
        set.add(tid);
      }
    }
    if (tr.locked) {
      trackDelta.set(tid, 0);
      continue;
    }
    const beforeMax = Math.max(0, ...tr.items.filter((i) => i.rec < atFrame).map(endOf));
    const laterMin = Math.min(...later.map((i) => i.rec));
    trackDelta.set(tid, Math.max(delta, Math.min(0, beforeMax - laterMin), -laterMin));
  }

  // Propagate least-negative delta across tracks that share any moved linked clip.
  for (let changed = true; changed; ) {
    changed = false;
    for (const tids of linkTracks.values()) {
      if (tids.size < 2) continue;
      const groupDelta = Math.max(...[...tids].map((t) => trackDelta.get(t) ?? 0));
      for (const tid of tids) {
        if (trackDelta.get(tid) !== groupDelta) {
          trackDelta.set(tid, groupDelta);
          changed = true;
        }
      }
    }
  }

  for (const [tid, tr] of Object.entries(tl.tracks)) {
    if (tr.locked) continue;
    const safeDelta = trackDelta.get(tid) ?? 0;
    if (!safeDelta) continue;
    for (const it of tr.items) {
      if ((!it._k || !skip.has(it._k)) && it.rec >= atFrame) it.rec = Math.max(0, it.rec + safeDelta);
    }
  }

  const markerDelta = trackDelta.get("V1") ?? delta;
  for (const m of tl.markers ?? []) {
    if (m.frame >= atFrame) m.frame = Math.max(floorMark, m.frame + markerDelta);
  }
}

function decodeMeasuredBlocks(b64: string): Float32Array | null {
  try {
    const bin = atob(b64);
    if (bin.length < 4 || bin.length % 4 !== 0) return null;
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Float32Array(bytes.buffer);
  } catch {
    return null;
  }
}

function sortTracksMut(tl: NleTimeline) {
  for (const tr of Object.values(tl.tracks)) tr.items.sort((a, b) => a.rec - b.rec);
}

function sanitizeResolvedSource(src: object): NleSource {
  const out: NleSource = {};
  for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
    if (k === "localPath" || k === "localProxyPath" || k === "local_path" || k === "local_proxy_path") continue;
    if (k === "path" && typeof v === "string") {
      out.path = basenameOnly(v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/** In and Out both marked: the frames from In up to the one after Out */
const range = (s: NleState): [number, number] | null =>
  s.marks[0] !== null && s.marks[1] !== null && s.marks[1] >= s.marks[0] ? [s.marks[0], s.marks[1] + 1] : null;
const transPicked = (s: NleState) => !!s.trans && !!find(s.tl, s.trans)?.item.trans;
// a picked transition, a picked gap, the picked clips, or (nothing picked, In and Out marked) the range: lift, or extract with ripple
const remove_ = (ripple: boolean) => (s: NleState): NleState => {
  if (transPicked(s)) return { ...s, tl: removeTransition(s.tl, s.trans!), trans: null };
  if (s.gap) return { ...s, tl: closeGap(s.tl, s.gap), gap: null };
  const r = range(s);
  if (!picked(s) && r) return { ...s, tl: (ripple ? extract : lift)(s.tl, r[0], r[1]) };
  return { ...s, tl: remove(s.tl, s.sel, ripple) };
};
const removable = (s: NleState) => picked(s) || !!s.gap || transPicked(s) || !!range(s);
/** A 1 s transition at the cut nearest the playhead on the picked clips' tracks (their picture tracks when any; none
 *  picked: V1); the linked sound at that cut gets a crossfade. */
const transAt = (type: TransType) => (s: NleState): NleState => {
  const on = [...new Set(s.sel.map((k) => find(s.tl, k)?.track).filter((t): t is string => !!t))];
  const tracks = on.some(isVideo) ? on.filter(isVideo) : on.length ? on : ["V1"];
  let tl = s.tl;
  for (const id of tracks) {
    const t = s.tl.tracks[id];
    const cut = t && !t.locked ? t.items.filter((i) => handlesAt(s.tl, i._k!)).sort((a, b) => Math.abs(a.rec - s.playhead) - Math.abs(b.rec - s.playhead))[0] : undefined;
    if (cut) tl = addTransition(tl, cut._k!, { ...(isVideo(id) ? { type } : {}), len: fpsOf(s) });
  }
  return { ...s, tl };
};
/** a marker's name, colour and note, as the chat gives them */
const markerText = {
  name: { type: "text", about: "its name", optional: true },
  color: { type: "text", about: "its colour", optional: true, oneOf: Object.keys(MARKER_COLORS) },
  note: { type: "text", about: "a note", optional: true },
} as const satisfies NleCommand["params"];
const markerPatch = (p: Record<string, number>, t: Record<string, string> = {}): Partial<EdjMarker> => ({
  ...(t.name !== undefined ? { name: t.name } : {}),
  ...(t.color !== undefined ? { color: t.color as MarkerColor } : {}),
  ...(t.note !== undefined ? { note: t.note } : {}),
  ...(p.frames !== undefined ? { dur: p.frames } : {}),
});
const markerTo = (dir: 1 | -1) => (s: NleState) => {
  const f = markersOf(s.tl).map((m) => m.frame).filter((x) => (dir > 0 ? x > s.playhead : x < s.playhead));
  return f.length ? at(s, dir > 0 ? f[0] : f.at(-1)!) : s;
};
const nudge = (d: number) => (s: NleState) => ({ ...s, tl: move(s.tl, s.sel, d) });
const mark = (what: Parameters<typeof setMark>[1]) => (s: NleState) => ({ ...s, marks: setMark(s.marks, what, s.playhead) });
/** A frame count from `frames`, or from `seconds` at the timeline's rate. */
const framesOf = (s: NleState, p: Record<string, number>): number => {
  if (p.frames !== undefined) return Math.round(p.frames);
  if (p.seconds !== undefined) return Math.round(p.seconds * fpsOf(s));
  throw new Error("give frames or seconds");
};

function hasLoudnessFor(tl: NleTimeline, src: string, ctx?: NleRunContext): boolean {
  const safe = safeSrcKey(tl, src);
  if (measured.has(src) || measured.has(safe)) return true;
  if (ctx?.audioContext?.measuredBlocks?.[src] || ctx?.audioContext?.measuredBlocks?.[safe]) return true;
  if (typeof ctx?.audioContext?.sourceLufs?.[src] === "number" || typeof ctx?.audioContext?.sourceLufs?.[safe] === "number") return true;
  return false;
}

const SPEECH_NAME_RE = /\b(voice|speech|dialogue|dialog|vocals?|narration|voiceover|vo|host|guest|speaker|mic|interview)\b/i;
const MUSIC_NAME_RE = /\b(music|bgm|song|songs|soundtrack|score|instrumental|underscore|ost|lofi|melody|backing|jingle)\b/i;
const SFX_NAME_RE = /\b(sfx|foley|stinger|whoosh|pop|click|hit|impact|boom|ding|chime|swipe|riser|sound[\s_-]?effects?)\b/i;

function defaultNormTargetFor(tl: NleTimeline, hit: { track: string; item: NleItem }): number {
  if (hit.track === "A1" || hit.track === "A2") return normTarget(hit.track);
  const trackName = tl.tracks[hit.track]?.name ?? "";
  if (SPEECH_NAME_RE.test(trackName)) return -16;
  const src = tl.sources[hit.item.src];
  const name = `${src?.name ?? ""} ${hit.item.name ?? ""}`;
  if (SFX_NAME_RE.test(name)) return normTarget(hit.track);
  if (MUSIC_NAME_RE.test(name)) return -30;
  const durS = tl.timeline.fps > 0 ? hit.item.len / tl.timeline.fps : 0;
  const audioOnly = src ? !(src.w && src.h) : false;
  return audioOnly && durS >= 20 ? -30 : normTarget(hit.track);
}

function runNormalizeWithCtx(s: NleState, p: Record<string, number>, ctx?: NleRunContext): NleState {
  const keys = soundKeys(s.tl, s.sel);
  if (!keys.length) throw new Error("nothing to do it on: pick sound clips with ref");
  const target = p.target ?? defaultNormTargetFor(s.tl, find(s.tl, keys[0]!)!);
  const relative = p.relative === 1;
  const sourceLufs = ctx?.audioContext?.sourceLufs;
  const measuredBlocks = ctx?.audioContext?.measuredBlocks;

  // If all clips have measured blocks (standard Web NLE path) and no host audioContext overrides, use loudness.ts directly.
  if (keys.some((k) => measured.has(find(s.tl, k)!.item.src)) && !sourceLufs && !measuredBlocks) {
    return { ...s, tl: normalize(s.tl, s.sel, target, relative) };
  }

  const decodedCache = new Map<string, Float32Array | null>();
  const getMeasured = (src: string): { blocks: ArrayLike<number> } | null => {
    const safe = safeSrcKey(s.tl, src);
    const local = measured.get(src) ?? measured.get(safe);
    if (local) return local;
    const raw = measuredBlocks?.[src] ?? measuredBlocks?.[safe];
    if (!raw) return null;
    if (!decodedCache.has(src)) decodedCache.set(src, decodeMeasuredBlocks(raw));
    const arr = decodedCache.get(src);
    return arr ? { blocks: arr } : null;
  };

  const clipLufs: { key: string; lufs: number }[] = [];
  const pooledBlocks: number[] = [];
  for (const k of keys) {
    const hit = find(s.tl, k);
    if (!hit) continue;
    const sfps = s.tl.sources[hit.item.src]?.fps || fpsOf(s);
    const from = hit.item.in / sfps;
    const dur = (hit.item.len * rateOf(s.tl, hit.item)) / sfps;
    const m = getMeasured(hit.item.src);
    if (m) {
      const sub = blocksIn(m, from, dur);
      const l = gated(sub);
      if (Number.isFinite(l)) {
        clipLufs.push({ key: k, lufs: l });
        pooledBlocks.push(...sub);
        continue;
      }
    }
    const safe = safeSrcKey(s.tl, hit.item.src);
    const fallback = sourceLufs?.[hit.item.src] ?? sourceLufs?.[safe];
    if (typeof fallback === "number" && Number.isFinite(fallback)) {
      clipLufs.push({ key: k, lufs: fallback });
      const e = lufsToEnergy(fallback);
      const count = Math.max(1, Math.min(6000, Math.round(dur * 10)));
      for (let i = 0; i < count; i++) pooledBlocks.push(e);
    }
  }
  if (!clipLufs.length) throw new Error("selected sound clips have not been measured for loudness yet");
  if (relative) {
    const allLufs = gated(pooledBlocks);
    if (!Number.isFinite(allLufs)) throw new Error("selected sound clips are silent");
    const gain = Math.round((target - allLufs) * 10) / 10;
    return { ...s, tl: setItems(s.tl, clipLufs.map((c) => c.key), { norm_db: gain }) };
  }
  let tl = s.tl;
  for (const c of clipLufs) {
    const gain = Math.round((target - c.lufs) * 10) / 10;
    tl = setItems(tl, [c.key], { norm_db: gain });
  }
  return { ...s, tl };
}

function runPlaceClip(s: NleState, p: Record<string, number>, t: Record<string, string> = {}, raw: Record<string, unknown> = {}): NleState {
  const rawSrc = t.src;
  const srcKey = findSourceKey(s.tl, rawSrc);
  if (!srcKey) throw new Error(`unknown source \`${rawSrc}\``);
  const src = s.tl.sources[srcKey]!;
  const kind = sourceKindLabel(src);

  const defaultTrack = kind === "audio" ? "A3" : "V2";
  const reqTrack = t.track ?? defaultTrack;
  const { isVideo: targetIsVideo, num: targetNum } = validateTrackId(reqTrack);
  if (targetIsVideo && kind === "audio") throw new Error(`audio-only source \`${rawSrc}\` cannot be placed on video track ${reqTrack}`);
  if (!targetIsVideo && kind === "image") throw new Error(`image source \`${rawSrc}\` cannot be placed on audio track ${reqTrack}`);

  const tlFps = fpsOf(s);
  const srcFps = typeof src.fps === "number" && src.fps > 0 ? src.fps : tlFps;
  const rate = srcFps / tlFps;

  let rec: number;
  if (p.at !== undefined) {
    if (p.at < 0) throw new Error("at must be >= 0");
    rec = Math.round(p.at * tlFps);
  } else {
    rec = Math.max(0, s.playhead);
  }

  const inS = p.in ?? 0;
  if (inS < 0) throw new Error("in must be >= 0");
  const inFrame = inS * srcFps;

  const dur = boundedDur(src);
  let len: number;
  if (p.len !== undefined) {
    if (p.len <= 0) throw new Error("len must be > 0");
    len = Math.max(1, Math.round(p.len * tlFps));
  } else if (dur !== null) {
    const remS = Math.max(0, dur - inFrame) / srcFps;
    if (remS <= 0) throw new Error(`in=${inS}s is past the end of \`${rawSrc}\``);
    len = Math.max(1, Math.round(remS * tlFps));
  } else {
    len = Math.max(1, Math.round(5 * tlFps));
  }

  if (dur !== null && inFrame + len * rate > dur + 1e-2) {
    const availS = r3(Math.max(0, dur - inFrame) / srcFps);
    const reqS = r3(len / tlFps);
    throw new Error(`source \`${rawSrc}\` only has ${availS}s available from in=${r3(inFrame / srcFps)}; requested ${reqS}s`);
  }

  const gainDb = p.gainDb;
  if (gainDb !== undefined && (gainDb < -48 || gainDb > 24)) throw new Error("gainDb must be between -48 and 24");

  const mode = (t.mode ?? "overwrite") as "overwrite" | "insert" | "auto_track";
  const withAudio = raw.withAudio as boolean | undefined;
  const coverZoom = (raw.coverZoom as boolean | undefined) ?? false;
  const includeAudio = targetIsVideo && (withAudio ?? reqTrack === "V1") && kind !== "image" && sourceHasAudio(src);
  const end = rec + len;

  let primaryTrack: string;
  let audioTrack: string | null = null;
  if (mode === "auto_track") {
    const found = findFreeBoundedTrack(s.tl, targetIsVideo, targetNum, rec, end);
    if (!found) throw new Error(`no free ${targetIsVideo ? "V" : "A"}${targetNum}..${targetIsVideo ? "V" : "A"}9 track available at ${r3(rec / tlFps)}s`);
    primaryTrack = found;
    if (includeAudio) {
      const aStart = Math.max(1, trackNo(primaryTrack));
      const aFound = findFreeBoundedTrack(s.tl, false, aStart, rec, end);
      if (!aFound) throw new Error(`no free A${aStart}..A9 track available at ${r3(rec / tlFps)}s`);
      audioTrack = aFound;
    }
  } else {
    primaryTrack = reqTrack;
    audioTrack = includeAudio ? `A${targetNum}` : null;
  }

  if (s.tl.tracks[primaryTrack]?.locked) throw new Error(`${primaryTrack} is locked`);
  if (audioTrack && s.tl.tracks[audioTrack]?.locked) throw new Error(`${audioTrack} is locked`);

  let out = structuredClone(s.tl);
  if (mode === "overwrite") {
    clearRangeMut(out, primaryTrack, rec, end, new Set());
    if (audioTrack) clearRangeMut(out, audioTrack, rec, end, new Set());
  } else if (mode === "insert") {
    out = blade(out, rec);
    rippleForwardMut(out, rec, len, new Set());
  }

  const link = audioTrack ? nextUniqueLink(out) : undefined;
  const keys: string[] = [];

  const primaryKey = nextHandle();
  const primaryItem: NleItem = {
    src: srcKey,
    rec,
    len,
    in: inFrame,
    _k: primaryKey,
    ...(link !== undefined ? { link } : {}),
  };
  if (!targetIsVideo) {
    if (gainDb !== undefined && Math.abs(gainDb) > 1e-6) primaryItem.gain_db = r3(gainDb);
  } else if (coverZoom) {
    const z = coverZoomFor(src, out);
    if (z !== null) {
      primaryItem.zoom = z;
      primaryItem.cover_zoom = true;
    }
  }
  out.tracks[primaryTrack] ??= { name: primaryTrack, items: [] };
  out.tracks[primaryTrack].items.push(primaryItem);
  keys.push(primaryKey);

  if (audioTrack) {
    const audioKey = nextHandle();
    const audioItem: NleItem = {
      src: srcKey,
      rec,
      len,
      in: inFrame,
      _k: audioKey,
      ...(link !== undefined ? { link } : {}),
      ...(gainDb !== undefined && Math.abs(gainDb) > 1e-6 ? { gain_db: r3(gainDb) } : {}),
    };
    out.tracks[audioTrack] ??= { name: audioTrack, items: [] };
    out.tracks[audioTrack].items.push(audioItem);
    keys.push(audioKey);
  }

  sortTracksMut(out);
  return { ...s, tl: fixTrans(out), sel: keys };
}

function runSwapTake(s: NleState, p: Record<string, number>, t: Record<string, string> = {}, raw: Record<string, unknown> = {}): NleState {
  if (s.sel.length !== 1) throw new Error("swapTake targets a single V1 clip ref");
  const v1Key = s.sel[0]!;
  const hit = find(s.tl, v1Key);
  if (!hit) throw new Error("target clip not found");
  if (hit.track !== "V1") throw new Error(`swapTake only works on V1 clips (got ${hit.track})`);
  if (s.tl.tracks.V1?.locked) throw new Error("V1 is locked");
  if (s.tl.tracks.A1?.locked) throw new Error("A1 is locked");

  const v1Old = hit.item;
  let a1Old: NleItem | null = null;
  if (v1Old.link !== undefined) {
    const ls = String(v1Old.link);
    const linkedA1 = (s.tl.tracks.A1?.items ?? []).filter((i) => i.link !== undefined && String(i.link) === ls);
    if (linkedA1.length > 1) throw new Error("cannot swapTake: V1 clip has split/multiple linked A1 voice clips");
    if (linkedA1.length === 1) {
      const a1 = linkedA1[0]!;
      if (a1.rec !== v1Old.rec || a1.len !== v1Old.len) {
        throw new Error("cannot swapTake: linked A1 voice is offset (L/J-cut); trim flush first");
      }
      a1Old = a1;
    }
  }

  const rawSrc = t.src;
  const srcKey = findSourceKey(s.tl, rawSrc);
  if (!srcKey) throw new Error(`unknown source \`${rawSrc}\``);
  const src = s.tl.sources[srcKey]!;
  if (sourceKindLabel(src) === "audio") throw new Error(`audio-only source \`${rawSrc}\` cannot replace a V1 video take`);
  const tlFps = fpsOf(s);
  const srcFps = typeof src.fps === "number" && src.fps > 0 ? src.fps : tlFps;
  const rate = srcFps / tlFps;

  const segments: [number, number][] = [];
  if (raw.cuts !== undefined) {
    const cuts = raw.cuts as [number, number][];
    for (const [a, b] of cuts) {
      segments.push([a * srcFps, Math.max(1, Math.round((b - a) * tlFps))]);
    }
  } else {
    const inS = p.in ?? 0;
    if (inS < 0) throw new Error("in must be >= 0");
    if (p.len === undefined) throw new Error("needs len");
    if (p.len <= 0) throw new Error("len must be > 0");
    segments.push([inS * srcFps, Math.max(1, Math.round(p.len * tlFps))]);
  }

  const dur = boundedDur(src);
  if (dur !== null) {
    for (const [segIn, segLen] of segments) {
      if (segIn + segLen * rate > dur + 1e-2) {
        throw new Error(`swapTake range exceeds source \`${rawSrc}\` duration (${r3(dur / srcFps)}s)`);
      }
    }
  }

  const oldRec = v1Old.rec;
  const oldLen = v1Old.len;
  const oldEnd = endOf(v1Old);
  const newTotalLen = segments.reduce((sum, [, l]) => sum + l, 0);
  const delta = newTotalLen - oldLen;

  const out = structuredClone(s.tl);
  if (out.tracks.V1) out.tracks.V1.items = out.tracks.V1.items.filter((i) => i._k !== v1Key);
  if (a1Old?._k && out.tracks.A1) out.tracks.A1.items = out.tracks.A1.items.filter((i) => i._k !== a1Old!._k);

  if (delta > 0) rippleForwardMut(out, oldEnd, delta, new Set());

  const includeA1 = !!a1Old && sourceHasAudio(src);
  let cursor = oldRec;
  const newV1Keys: string[] = [];
  const placedKeys = new Set<string>();
  out.tracks.V1 ??= { name: "V1", items: [] };
  if (includeA1) out.tracks.A1 ??= { name: "A1", items: [] };

  for (const [segIn, segLen] of segments) {
    const link = includeA1 ? nextUniqueLink(out) : undefined;
    const vk = nextHandle();
    const vItem: NleItem = {
      src: srcKey,
      rec: cursor,
      len: segLen,
      in: segIn,
      _k: vk,
      ...(link !== undefined ? { link } : {}),
      ...(v1Old.zoom !== undefined ? { zoom: v1Old.zoom } : {}),
      ...(v1Old.pan !== undefined ? { pan: v1Old.pan } : {}),
      ...(v1Old.tilt !== undefined ? { tilt: v1Old.tilt } : {}),
      ...(v1Old.rot !== undefined ? { rot: v1Old.rot } : {}),
      ...(v1Old.opacity !== undefined ? { opacity: v1Old.opacity } : {}),
    };
    out.tracks.V1.items.push(vItem);
    newV1Keys.push(vk);
    placedKeys.add(vk);

    if (includeA1) {
      const ak = nextHandle();
      const aItem: NleItem = {
        src: srcKey,
        rec: cursor,
        len: segLen,
        in: segIn,
        _k: ak,
        ...(link !== undefined ? { link } : {}),
        ...(a1Old?.gain_db !== undefined ? { gain_db: a1Old.gain_db } : {}),
        ...(a1Old?.norm_db !== undefined ? { norm_db: a1Old.norm_db } : {}),
      };
      out.tracks.A1.items.push(aItem);
      placedKeys.add(ak);
    }
    cursor += segLen;
  }

  if (delta < 0) rippleNegativeMut(out, oldEnd, delta, placedKeys, oldRec + newTotalLen);

  sortTracksMut(out);
  return { ...s, tl: fixTrans(out), sel: newV1Keys };
}

function runTrimClip(s: NleState, p: Record<string, number>, _t?: Record<string, string>, raw: Record<string, unknown> = {}): NleState {
  if (s.sel.length !== 1) throw new Error("trimClip targets one clip at a time");
  const key = s.sel[0]!;
  const refLbl = refOfKey(s.tl, key);
  const hit = find(s.tl, key);
  if (!hit) throw new Error("target clip not found");
  if (p.head === undefined && p.tail === undefined) throw new Error("trimClip needs head and/or tail (seconds)");
  const ripple = (raw.ripple as boolean | undefined) ?? (hit.track === "V1");

  const group = flushLinkedGroup(s.tl, key);
  for (const g of group) if (s.tl.tracks[g.track]?.locked) throw new Error(`${g.track} is locked`);

  const fps = fpsOf(s);
  const headF = p.head !== undefined ? Math.round(p.head * fps) : 0;
  const tailF = p.tail !== undefined ? Math.round(p.tail * fps) : 0;
  const newLen = hit.item.len + headF + tailF;
  if (newLen < 1) throw new Error(`${refLbl} cannot be trimmed to <= 0s (current length ${r3(hit.item.len / fps)}s)`);

  for (const g of group) {
    const git = find(s.tl, g.key)?.item;
    if (!git) continue;
    const room = roomOf(s.tl, git);
    if (headF > room.before) throw new Error(`${refLbl} only has ${r3(room.before / fps)}s of head headroom; requested +${r3(headF / fps)}s`);
    if (Number.isFinite(room.after) && tailF > room.after) {
      throw new Error(`${refLbl} only has ${r3(room.after / fps)}s of tail headroom; requested +${r3(tailF / fps)}s`);
    }
  }

  const groupKeys = new Set(group.map((g) => g.key));
  const oldRec = hit.item.rec;
  const oldEnd = endOf(hit.item);

  if (!ripple) {
    const newRec = oldRec - headF;
    if (newRec < 0) throw new Error(`${refLbl} cannot extend head before 0s`);
    const newEnd = newRec + newLen;
    for (const g of group) {
      for (const other of s.tl.tracks[g.track]?.items ?? []) {
        if (other._k && groupKeys.has(other._k)) continue;
        if (other.rec < newEnd && endOf(other) > newRec) {
          throw new Error(`${refLbl} trim would overlap neighboring clip on ${g.track}`);
        }
      }
    }
  }

  const out = structuredClone(s.tl);
  const delta = headF + tailF;
  if (ripple && delta > 0) rippleForwardMut(out, oldEnd, delta, groupKeys);

  for (const g of group) {
    const it = out.tracks[g.track]?.items.find((i) => i._k === g.key);
    if (!it) continue;
    const r = rateOf(out, it);
    if (!ripple) it.rec -= headF;
    it.len = newLen;
    it.in = Math.max(0, it.in - headF * r);
  }

  if (ripple && delta < 0) rippleNegativeMut(out, oldEnd, delta, groupKeys, oldRec + newLen);

  sortTracksMut(out);
  return { ...s, tl: fixTrans(out) };
}

function runSlipClip(s: NleState, p: Record<string, number>): NleState {
  const deltaS = p.delta!;
  const all = withLinked(s.tl, s.sel);
  for (const k of all) {
    const hit = find(s.tl, k);
    if (hit && s.tl.tracks[hit.track]?.locked) throw new Error("target clip is on a locked track");
  }
  const fps = fpsOf(s);
  const deltaTl = Math.round(deltaS * fps);
  const updates: { track: string; key: string; newIn: number }[] = [];

  for (const k of all) {
    const hit = find(s.tl, k);
    if (!hit) continue;
    const refLbl = refOfKey(s.tl, k);
    const r = rateOf(s.tl, hit.item);
    const newIn = hit.item.in + deltaTl * r;
    const room = roomOf(s.tl, hit.item);
    if (newIn < -1e-3) {
      throw new Error(`${refLbl} only has ${r3(room.before / fps)}s of head headroom; cannot slip by ${r3(deltaS)}s`);
    }
    const dur = boundedDur(s.tl.sources[hit.item.src]);
    if (!hit.item.freeze && dur !== null && newIn + hit.item.len * r > dur + 1e-2) {
      const avail = Number.isFinite(room.after) ? r3(room.after / fps) : 0;
      throw new Error(`${refLbl} only has ${avail}s of tail headroom; cannot slip by +${r3(deltaS)}s`);
    }
    updates.push({ track: hit.track, key: k, newIn: Math.max(0, newIn) });
  }

  const out = structuredClone(s.tl);
  for (const u of updates) {
    const it = out.tracks[u.track]?.items.find((i) => i._k === u.key);
    if (it) it.in = u.newIn;
  }
  return { ...s, tl: fixTrans(out) };
}

function runMoveClip(s: NleState, p: Record<string, number>, t: Record<string, string> = {}): NleState {
  if (s.sel.length !== 1) throw new Error("moveClip targets one clip at a time");
  if (p.at === undefined && p.delta === undefined && t.track === undefined) {
    throw new Error("moveClip needs at, delta, or track");
  }
  if (p.at !== undefined && p.at < 0) throw new Error("at must be >= 0");

  const key = s.sel[0]!;
  const hit = find(s.tl, key);
  if (!hit) throw new Error("target clip not found");
  const srcTid = hit.track;
  if (trackNo(srcTid) <= 1) throw new Error(`moveClip is for overlay clips (V2..V9, A2..A9), not ${srcTid}`);
  if (s.tl.tracks[srcTid]?.locked) throw new Error(`${srcTid} is locked`);

  let destTid = srcTid;
  if (t.track !== undefined) {
    const v = validateTrackId(t.track);
    if (v.isVideo !== isVideo(srcTid)) throw new Error(`cannot move ${srcTid} clip to track ${t.track}`);
    if (v.num <= 1) throw new Error(`cannot move overlay clip onto ${t.track}; use V2..V9 or A2..A9`);
    destTid = t.track;
  }
  if (s.tl.tracks[destTid]?.locked) throw new Error(`${destTid} is locked`);

  const fps = fpsOf(s);
  const newRec = p.at !== undefined ? Math.round(p.at * fps) : p.delta !== undefined ? Math.max(0, hit.item.rec + Math.round(p.delta * fps)) : hit.item.rec;
  const shiftF = newRec - hit.item.rec;

  // Check and move linked overlay partners by the same time delta to preserve A/V sync.
  const linkedPartners: NonNullable<ReturnType<typeof find>>[] = [];
  if (shiftF !== 0 || destTid !== srcTid) {
    for (const lk of withLinked(s.tl, [key])) {
      if (lk === key) continue;
      const lp = find(s.tl, lk);
      if (!lp) continue;
      if (trackNo(lp.track) <= 1) throw new Error(`cannot move overlay clip linked to main track ${lp.track}`);
      if (lp.track === destTid && lp.track !== srcTid) {
        throw new Error(`cannot move clip onto ${destTid} with linked partner on ${lp.track}`);
      }
      if (shiftF !== 0) {
        if (s.tl.tracks[lp.track]?.locked) throw new Error(`${lp.track} is locked`);
        if (lp.item.rec + shiftF < 0) throw new Error(`linked clip on ${lp.track} cannot move before 0s`);
        linkedPartners.push(lp);
      }
    }
  }

  const out = structuredClone(s.tl);
  const groupKeys = new Set([key, ...linkedPartners.map((lp) => lp.item._k!)]);

  // Remove all moving clips first before clearing target ranges.
  out.tracks[srcTid].items = out.tracks[srcTid].items.filter((i) => i._k !== key);
  for (const lp of linkedPartners) {
    out.tracks[lp.track].items = out.tracks[lp.track].items.filter((i) => i._k !== lp.item._k);
  }

  const moved = structuredClone(hit.item);
  moved.rec = newRec;
  out.tracks[destTid] ??= { name: destTid, items: [] };
  clearRangeMut(out, destTid, moved.rec, endOf(moved), groupKeys);
  out.tracks[destTid].items.push(moved);

  for (const lp of linkedPartners) {
    const copy = structuredClone(lp.item);
    copy.rec = Math.max(0, copy.rec + shiftF);
    clearRangeMut(out, lp.track, copy.rec, endOf(copy), groupKeys);
    out.tracks[lp.track].items.push(copy);
  }
  sortTracksMut(out);
  return { ...s, tl: fixTrans(out) };
}

function runSetSpeed(s: NleState, p: Record<string, number>, _t?: Record<string, string>, raw: Record<string, unknown> = {}): NleState {
  if (s.sel.length !== 1) throw new Error("setSpeed targets one clip at a time");
  const newSpeed = p.speed!;
  if (newSpeed < 0.25 || newSpeed > 4.0) throw new Error("speed must be between 0.25 and 4.0");
  const appliedSpeed = Math.abs(newSpeed - 1) < 1e-6 ? 1 : r3(newSpeed);
  const key = s.sel[0]!;
  const hit = find(s.tl, key);
  if (!hit) throw new Error("target clip not found");
  const ripple = (raw.ripple as boolean | undefined) ?? (hit.track === "V1");

  const group = flushLinkedGroup(s.tl, key);
  for (const g of group) {
    if (s.tl.tracks[g.track]?.locked) throw new Error(`${g.track} is locked`);
    const git = find(s.tl, g.key)?.item;
    if (git?.freeze) throw new Error("cannot change speed of a frozen clip");
  }

  const oldSpeed = typeof hit.item.speed === "number" && Number.isFinite(hit.item.speed) && hit.item.speed > 0 ? hit.item.speed : 1;
  const oldLen = hit.item.len;
  const oldRec = hit.item.rec;
  const oldEnd = endOf(hit.item);
  let newLen = Math.max(1, Math.round((oldLen * oldSpeed) / appliedSpeed));
  const groupKeys = new Set(group.map((g) => g.key));

  // Verify each clip's source has enough duration for the retimed length (matching handCheck's exact 1e-6 tolerance).
  const tlFps = fpsOf(s);
  for (const g of group) {
    const git = find(s.tl, g.key)?.item;
    if (!git) continue;
    const src = s.tl.sources[git.src];
    const dur = boundedDur(src);
    if (dur !== null) {
      const sfps = typeof src?.fps === "number" && src.fps > 0 ? src.fps : tlFps;
      const newRate = (sfps / tlFps) * appliedSpeed;
      if (git.in + Math.ceil(newLen * newRate - 1e-6) > dur) {
        const maxLen = Math.floor((dur - git.in) / newRate + 1e-6);
        if (maxLen >= 1 && newLen - maxLen <= 1) {
          newLen = maxLen;
        } else {
          throw new Error(`retimed length exceeds source duration for ${refOfKey(s.tl, g.key)}`);
        }
      }
    }
  }

  const delta = newLen - oldLen;
  const out = structuredClone(s.tl);
  if (ripple && delta > 0) rippleForwardMut(out, oldEnd, delta, groupKeys);

  for (const g of group) {
    const it = out.tracks[g.track]?.items.find((i) => i._k === g.key);
    if (!it) continue;
    if (appliedSpeed === 1) delete it.speed;
    else it.speed = appliedSpeed;
    it.len = newLen;
  }

  if (ripple && delta < 0) {
    rippleNegativeMut(out, oldEnd, delta, groupKeys, oldRec + newLen);
  } else if (!ripple && delta > 0) {
    for (const g of group) clearRangeMut(out, g.track, oldEnd, oldRec + newLen, groupKeys);
  }

  sortTracksMut(out);
  return { ...s, tl: fixTrans(out) };
}

function runSetAudio(s: NleState, p: Record<string, number>, _t?: Record<string, string>, raw: Record<string, unknown> = {}): NleState {
  const gainDb = p.gainDb;
  const fadeIn = p.fadeIn;
  const fadeOut = p.fadeOut;
  const muted = raw.muted as boolean | undefined;
  if (gainDb === undefined && fadeIn === undefined && fadeOut === undefined && muted === undefined) {
    throw new Error("setAudio needs gainDb, fadeIn, fadeOut, or muted");
  }
  if (gainDb !== undefined && (gainDb < -48 || gainDb > 24)) throw new Error("gainDb must be between -48 and 24");
  if (fadeIn !== undefined && (fadeIn < 0 || fadeIn > 10)) throw new Error("fadeIn must be between 0 and 10 seconds");
  if (fadeOut !== undefined && (fadeOut < 0 || fadeOut > 10)) throw new Error("fadeOut must be between 0 and 10 seconds");

  const targets: { track: string; key: string }[] = [];
  const seen = new Set<string>();
  for (const k of s.sel) {
    const hit = find(s.tl, k);
    if (!hit) continue;
    if (!isVideo(hit.track)) {
      if (!seen.has(k)) { seen.add(k); targets.push({ track: hit.track, key: k }); }
    } else {
      for (const lk of withLinked(s.tl, [k])) {
        const lh = find(s.tl, lk);
        if (lh && !isVideo(lh.track) && !seen.has(lk)) {
          seen.add(lk);
          targets.push({ track: lh.track, key: lk });
        }
      }
    }
  }
  if (!targets.length) throw new Error("setAudio requires an audio clip (e.g. A1:1, A2:1)");
  for (const tg of targets) if (s.tl.tracks[tg.track]?.locked) throw new Error(`${tg.track} is locked`);

  const fps = fpsOf(s);
  const out = structuredClone(s.tl);
  for (const tg of targets) {
    const it = out.tracks[tg.track]?.items.find((i) => i._k === tg.key);
    if (!it) continue;
    if (gainDb !== undefined) {
      if (Math.abs(gainDb) < 1e-6) delete it.gain_db;
      else it.gain_db = r3(gainDb);
    }
    if (fadeIn !== undefined) {
      const f = Math.max(0, Math.round(fadeIn * fps));
      if (f > 0) it.fade_in = Math.min(f, it.len);
      else delete it.fade_in;
    }
    if (fadeOut !== undefined) {
      const f = Math.max(0, Math.round(fadeOut * fps));
      const maxFo = Math.max(0, it.len - (it.fade_in ?? 0));
      if (f > 0 && maxFo > 0) it.fade_out = Math.min(f, maxFo);
      else delete it.fade_out;
    }
    if (muted !== undefined) {
      if (muted) it.enabled = false;
      else delete it.enabled;
    }
  }
  return { ...s, tl: out };
}

function runSetFraming(s: NleState, p: Record<string, number>): NleState {
  const { zoom, pan, tilt } = p;
  if (zoom === undefined && pan === undefined && tilt === undefined) throw new Error("setFraming needs zoom, pan, or tilt");
  if (zoom !== undefined && (zoom < 1 || zoom > 4)) throw new Error("zoom must be between 1.0 and 4.0");

  const targets: { track: string; key: string }[] = [];
  for (const k of s.sel) {
    const hit = find(s.tl, k);
    if (!hit) continue;
    if (!isVideo(hit.track)) throw new Error(`setFraming only applies to video clips (got ${hit.track})`);
    if (s.tl.tracks[hit.track]?.locked) throw new Error(`${hit.track} is locked`);
    targets.push({ track: hit.track, key: k });
  }
  if (!targets.length) throw new Error("setFraming requires a video clip");

  const out = structuredClone(s.tl);
  for (const tg of targets) {
    const it = out.tracks[tg.track]?.items.find((i) => i._k === tg.key);
    if (!it) continue;
    if (zoom !== undefined) {
      if (Math.abs(zoom - 1) < 1e-6) delete it.zoom;
      else it.zoom = r3(zoom);
    }
    if (pan !== undefined) {
      if (Math.abs(pan) < 1e-6) delete it.pan;
      else it.pan = r3(pan);
    }
    if (tilt !== undefined) {
      if (Math.abs(tilt) < 1e-6) delete it.tilt;
      else it.tilt = r3(tilt);
    }
  }
  return { ...s, tl: out };
}

const LIST: NleCommand[] = [
  pageOnly("play", "Play / pause"),
  pageOnly("stop", "Stop"),
  pageOnly("forward", "Play forward"),
  pageOnly("reverse", "Play reverse"),
  pageOnly("save", "Save"),
  pageOnly("undo", "Undo"),
  pageOnly("redo", "Redo"),
  // the picked clips under the playhead, or (none there) every clip under it on the unlocked tracks
  cmd("split", "Split at playhead", any, (s) => {
    const under = s.sel.filter((k) => { const it = find(s.tl, k)?.item; return !!it && it.rec < s.playhead && s.playhead < endOf(it); });
    return { ...s, tl: blade(s.tl, s.playhead, under.length ? under : undefined) };
  }),
  cmd("copy", "Copy", picked, (s) => ({ ...s, clipboard: copyOf(s.tl, s.sel) })),
  cmd("cut", "Cut", picked, (s) => ({ ...s, clipboard: copyOf(s.tl, s.sel), tl: remove(s.tl, s.sel) })),
  cmd("paste", "Paste at playhead", (s) => !!s.clipboard?.length, (s) => {
    const made = paste(s.tl, s.clipboard!, s.playhead, s.mode);
    return { ...s, tl: made.tl, sel: made.keys };
  }),
  cmd("duplicate", "Duplicate", picked, (s) => {
    const made = duplicate(s.tl, s.sel);
    return { ...s, tl: made.keys.length ? made.tl : s.tl, sel: made.keys };
  }),
  cmd("selectAll", "Select all", any, (s) => ({ ...s, sel: Object.values(s.tl.tracks).flatMap((t) => t.items.map((i) => i._k!)) })),
  cmd("deselect", "Deselect all", any, (s) => ({ ...s, sel: [] })),
  cmd("selectForward", "Select clips from the playhead on", any, (s) => ({ ...s, sel: clipsFrom(s.tl, s.playhead, 1) })),
  cmd("selectBack", "Select clips up to the playhead", any, (s) => ({ ...s, sel: clipsFrom(s.tl, s.playhead, -1) })),
  // the playhead goes to the cut, where the next shot now starts
  cmd("rippleStart", "Ripple trim start to playhead", any, (s) => {
    const h = clipAt(s.tl, s.playhead, s.sel);
    const tl = rippleToPlayhead(s.tl, s.playhead, "head", s.sel);
    return { ...s, tl, playhead: h && tl !== s.tl ? h.item.rec : s.playhead };
  }),
  cmd("rippleEnd", "Ripple trim end to playhead", any, (s) => ({ ...s, tl: rippleToPlayhead(s.tl, s.playhead, "tail", s.sel) })),
  cmd("delete", "Delete (leaves a gap); nothing picked and In and Out marked: lift that range", removable, remove_(false)),
  cmd("rippleDelete", "Ripple delete; nothing picked and In and Out marked: extract that range", removable, remove_(true)),
  cmd("closeGap", "Close Gap", (s) => !!s.gap, (s) => ({ ...s, tl: closeGap(s.tl, s.gap!), gap: null }), {
    track: { type: "track", about: "track id (default V1) when closing a gap at the playhead", optional: true },
  }),
  cmd("freezeFrame", "Freeze Frame: the picked clip on V1 under the playhead holds that frame to its end", (s) => freezeFrame(s.tl, s.sel, s.playhead) !== s.tl,
    (s) => ({ ...s, tl: freezeFrame(s.tl, s.sel, s.playhead) })),
  pageOnly("changeDuration", "Change Clip Duration…"),
  pageOnly("findInMediaPool", "Find in Media Pool"),
  cmd("enable", "Clip on / off", picked, (s) => ({ ...s, tl: setItems(s.tl, s.sel, { enabled: find(s.tl, s.sel[0])!.item.enabled === false ? undefined : false }) })),
  cmd("markIn", "Mark In at playhead", any, mark("in")),
  cmd("markOut", "Mark Out at playhead", any, mark("out")),
  cmd("clearMarks", "Clear In and Out", any, mark("clear")),
  cmd("clearIn", "Clear In", any, mark("clearIn")),
  cmd("clearOut", "Clear Out", any, mark("clearOut")),
  pageOnly("toolSelect", "Selection mode"),
  pageOnly("toolTrim", "Trim edit mode"),
  pageOnly("toolBlade", "Blade edit mode"),
  pageOnly("toolSlide", "Slide edit mode"),
  pageOnly("toolStretch", "Rate stretch edit mode"),
  pageOnly("snap", "Snapping"),
  pageOnly("linkedSelection", "Linked selection"),
  cmd("nudgeBack", "Nudge one frame earlier", picked, nudge(-1)),
  cmd("nudgeBack5", "Nudge five frames earlier", picked, nudge(-5)),
  cmd("nudgeOn", "Nudge one frame later", picked, nudge(1)),
  cmd("nudgeOn5", "Nudge five frames later", picked, nudge(5)),
  cmd("frameBack", "Playhead one frame back", any, (s) => at(s, s.playhead - 1)),
  cmd("frameOn", "Playhead one frame on", any, (s) => at(s, s.playhead + 1)),
  cmd("secondBack", "Playhead one second back", any, (s) => at(s, s.playhead - fpsOf(s))),
  cmd("secondOn", "Playhead one second on", any, (s) => at(s, s.playhead + fpsOf(s))),
  cmd("prevEdit", "Playhead to the previous edit", any, (s) => at(s, edits(s).filter((x) => x < s.playhead).at(-1) ?? s.playhead)),
  cmd("nextEdit", "Playhead to the next edit", any, (s) => at(s, edits(s).find((x) => x > s.playhead) ?? s.playhead)),
  cmd("start", "Playhead to the start", any, (s) => at(s, 0)),
  cmd("end", "Playhead to the last frame", any, (s) => at(s, lastFrame(s))),
  pageOnly("zoomIn", "Zoom in"),
  pageOnly("zoomOut", "Zoom out"),
  pageOnly("zoomFit", "Zoom to fit"),
  pageOnly("mediaPool", "Media Pool"),
  pageOnly("inspector", "Inspector"),
  pageOnly("keyboard", "Keyboard Customization"),
  cmd("lock", "Lock / unlock a track", any, (s, p, t) => {
    const id = t?.track ?? (p.track !== undefined ? `V${p.track}` : "");
    const tr = s.tl.tracks[id];
    return tr ? { ...s, tl: setTrack(s.tl, id, { locked: tr.locked ? undefined : true }) } : s;
  }, { track: { type: "track", about: "track id (e.g. V2, A1) or video track number (3 = V3)" } }),
  pageOnly("insertEdit", "Insert from the source viewer"),
  pageOnly("overwriteEdit", "Overwrite from the source viewer"),
  pageOnly("loop", "Loop"),
  // M on a marker opens it (the page's own dialog): addMarker is off there
  cmd("addMarker", "Add a marker at the playhead", (s) => !markerAt(s.tl, s.playhead), (s, p, t) => ({ ...s, tl: addMarker(s.tl, s.playhead, markerPatch(p, t)) }), markerText),
  cmd("editMarker", "Change the marker at the playhead", (s) => !!markerAt(s.tl, s.playhead), (s, p, t) => ({ ...s, tl: setMarker(s.tl, markerAt(s.tl, s.playhead)!.frame, markerPatch(p, t)) }), {
    ...markerText, frames: { type: "number", about: "its duration in frames", optional: true },
  }),
  cmd("deleteMarker", "Delete the marker at the playhead", (s) => !!markerAt(s.tl, s.playhead), (s) => ({ ...s, tl: removeMarker(s.tl, markerAt(s.tl, s.playhead)!.frame) })),
  cmd("prevMarker", "Playhead to the previous marker", any, markerTo(-1)),
  cmd("nextMarker", "Playhead to the next marker", any, markerTo(1)),
  pageOnly("exportMarkers", "Export Markers"),
  cmd("addDissolve", "Add a 1 s cross dissolve at the cut nearest the playhead on the picked clips' tracks (none picked: V1)", any, transAt("dissolve")),
  cmd("addDipToBlack", "Add a 1 s dip to black at the cut nearest the playhead (as addDissolve)", any, transAt("dip_black")),
  cmd("addDipToWhite", "Add a 1 s dip to white at the cut nearest the playhead (as addDissolve)", any, transAt("dip_white")),
  // the chat's own: what a key does by pointing and dragging
  cmd("select", "Pick the clips given in ref", any, (s) => s),
  cmd("seek", "Playhead to a time", any, (s, p) => at(s, p.seconds * fpsOf(s)), { seconds: seconds("seconds from the start") }),
  cmd("move", "Move the picked clips (and their linked clips) later, or earlier with a minus", picked, (s, p) => ({ ...s, tl: move(s.tl, s.sel, framesOf(s, p)) }), {
    frames: { type: "number", about: "frames later (minus: earlier)", optional: true },
    seconds: seconds("or seconds", true),
  }),
  // media placement, take swap, and direct surgical editing
  cmd("placeClip", "Place a source or library clip on a track", any, runPlaceClip, {
    src: { type: "text", about: "source key or library version_id" },
    track: { type: "text", about: "V1..V9 or A1..A9 (default V2 video/image, A3 audio)", optional: true },
    at: seconds("timeline position in seconds (default playhead)", true),
    in: seconds("source in-point in seconds (default 0)", true),
    len: seconds("duration in seconds", true),
    mode: { type: "text", about: "placement mode", optional: true, oneOf: ["overwrite", "insert", "auto_track"] },
    withAudio: { type: "boolean", about: "link clip audio to matching A track", optional: true },
    gainDb: { type: "number", about: "gain in dB (-48..24)", optional: true },
    coverZoom: { type: "boolean", about: "zoom to fill canvas aspect ratio", optional: true },
  }),
  cmd("swapTake", "Replace a V1 clip with another take (ripples downstream, syncs linked A1)", picked, runSwapTake, {
    src: { type: "text", about: "source key or library version_id" },
    in: seconds("source in-point in seconds (default 0)", true),
    len: seconds("duration in seconds (required unless cuts given)", true),
    cuts: { type: "cuts", about: "array of [start_s, end_s] pairs", optional: true },
  }),
  cmd("trimClip", "Extend (+) or trim (-) a clip's head and/or tail in seconds", picked, runTrimClip, {
    head: seconds("seconds to extend (+) or trim (-) head", true),
    tail: seconds("seconds to extend (+) or trim (-) tail", true),
    ripple: { type: "boolean", about: "ripple downstream (default true on V1, false on overlays)", optional: true },
  }),
  cmd("slipClip", "Slip clip content inside its source by delta seconds", picked, runSlipClip, {
    delta: seconds("seconds to slip source in-point"),
  }),
  cmd("moveClip", "Move an overlay clip (V2..V9 or A2..A9) in time and/or to another track", picked, runMoveClip, {
    at: seconds("new timeline start in seconds", true),
    delta: seconds("shift in seconds", true),
    track: { type: "text", about: "destination track (V2..V9 or A2..A9)", optional: true },
  }),
  cmd("setSpeed", "Change clip playback speed (0.25..4.0)", picked, runSetSpeed, {
    speed: { type: "number", about: "playback speed multiplier (0.25..4.0)" },
    ripple: { type: "boolean", about: "ripple downstream (default true on V1, false on overlays)", optional: true },
  }),
  cmd("setAudio", "Set audio gain, fades, or mute on audio clips (or linked audio)", picked, runSetAudio, {
    gainDb: { type: "number", about: "gain in dB (-48..24)", optional: true },
    fadeIn: seconds("fade-in seconds (0..10)", true),
    fadeOut: seconds("fade-out seconds (0..10)", true),
    muted: { type: "boolean", about: "mute/unmute clip", optional: true },
  }),
  cmd("setFraming", "Set zoom, pan, or tilt on video clips", picked, runSetFraming, {
    zoom: { type: "number", about: "zoom (1.0..4.0)", optional: true },
    pan: { type: "number", about: "horizontal pan in px", optional: true },
    tilt: { type: "number", about: "vertical tilt in px", optional: true },
  }),
  // sound (loudness.ts): from what the page has measured (its menus measure first) or host audioContext
  cmd("normalize", "Normalize Audio Levels: the picked sound clips to a loudness", (s, ctx) =>
    soundKeys(s.tl, s.sel).some((k) => hasLoudnessFor(s.tl, find(s.tl, k)!.item.src, ctx)),
    (s, p, _t, _raw, ctx) => runNormalizeWithCtx(s, p, ctx), {
      target: { type: "number", about: "LUFS (A1 -15, A4 -30, else -14)", optional: true },
      relative: { type: "number", about: "1: one gain for all, kept level with each other", optional: true },
    }),
  cmd("lowerUnderVoice", "Lower Under Voice: a sound track's clips come down where A1 speaks, as volume keys", any, (s, p, _t, _raw, ctx) => {
    const track = `A${p.track}`;
    if (track === "A1") throw new Error("A1 is the voice: lower another sound track under it");
    if (!s.tl.tracks[track]?.items.length) throw new Error(`${track} has no clips`);
    const fps = fpsOf(s);
    let spans: [number, number][] = [];
    if (ctx?.audioContext?.speechSpans?.length) {
      spans = ctx.audioContext.speechSpans;
    } else if (ctx?.audioContext?.speechSpansS?.length) {
      spans = ctx.audioContext.speechSpansS.map(([a, b]) => [a * fps, b * fps]);
    } else {
      spans = speechSpans(s.tl);
    }
    if (!spans.length && ctx?.audioContext) {
      const a1 = s.tl.tracks.A1;
      if (a1 && a1.enabled !== false && !a1.mute) {
        spans = a1.items.filter((i) => i.enabled !== false).map((i) => [i.rec, endOf(i)]);
      }
    }
    // the speech is read by the track menu's Lower Under Voice…, which measures first; the chat never writes keys without it
    if (!spans.length) throw new Error("No speech on A1 is known yet: use Lower Under Voice… on the track's menu, which reads it first");
    return { ...s, tl: lowerUnderVoice(s.tl, track, spans, { amount: -Math.abs(p.amount ?? DUCK.amount), attackMs: p.attack ?? DUCK.attackMs, releaseMs: p.release ?? DUCK.releaseMs }) };
  }, {
    track: { type: "number", about: "the sound track's number (4 = A4)" },
    amount: { type: "number", about: "dB down (12)", optional: true },
    attack: { type: "number", about: "ms to come down (150)", optional: true },
    release: { type: "number", about: "ms to come back up (400)", optional: true },
  }),
  cmd("setLength", "Set the timeline's length: V1's last shot and its voice run on to it, or everything past it is cut", any,
    (s, p) => ({ ...s, tl: lengthTo(s.tl, Math.max(1, Math.round(p.seconds * fpsOf(s)))) }), { seconds: seconds("the new length in seconds") }),
  // the editor makes its design (lib/nle/text-design.ts) once it is laid
  cmd("newText", "New Text: a 5 s title at the playhead, on the first free picture track above V1", any, (s, _p, t) => {
    const made = placeText(s.tl, pendingText(s.tl, t?.words ?? ""), s.playhead);
    return { ...s, tl: made.tl, sel: [made.key] };
  }, { words: { type: "text", about: "its words", optional: true } }),
  // captions are Caption Studio's (lib/nle/captions.ts): made from the saved cut's render, which the page sends
  cmd("makeCaptions", "Make Captions: the saved cut's render to Caption Studio, transcribed there, its captions on the Captions lane", (s) => !s.tl.captions,
    (s) => ({ ...s, captionsAsk: "make" })),
  cmd("updateCaptions", "Update Captions: captions from an older cut moved through the edit, only new material transcribed (save the cut first)",
    (s) => captionsStale(s.tl), (s) => ({ ...s, captionsAsk: "update" })),
  cmd("burnCaptions", "Burn in the captions on export and in the render, or not", (s) => !!s.tl.captions,
    (s, p) => ({ ...s, tl: { ...s.tl, captions: { ...s.tl.captions!, burn: p.on === undefined ? !s.tl.captions!.burn : p.on !== 0 } } }),
    { on: { type: "number", about: "1 on, 0 off (left out: switched)", optional: true } }),
  ...INSPECTOR_COMMANDS,
];

export const COMMANDS: Record<string, NleCommand> = Object.fromEntries(LIST.map((c) => [c.id, c]));

/** The chat's command list, a line each: `id(param: about, …) title`. */
export const commandLines = (): string =>
  LIST.filter((c) => c.chat)
    .map((c) => `${c.id}${Object.keys(c.params).length ? `(${Object.entries(c.params).map(([k, v]) => `${k}${v.optional ? "?" : ""}: ${v.about}${v.oneOf ? ` (${v.oneOf.join(" | ")})` : ""}`).join(", ")})` : ""} ${c.title}`)
    .join("\n");

/** Slim grouped command reference for the MCP `nle_run` tool description. */
export const nleCommandSummary = (): string =>
  [
    "Media, graphics & takes:",
    "  placeClip(src, track?, at?, in?, len?, mode?: overwrite|insert|auto_track, withAudio?, gainDb?, coverZoom?) — place library/timeline clip (default V2 video/image, A3 audio)",
    "  addGraphic(at?, len?, track?, mode?, name?, text?, layers?) — add native live-editable multi-layer graphic clip (text + shape layers, gradients, strokes, background pills, shadows, keyframes) on V2..V9",
    "  editGraphic(name?, text?, layers?, replaceLayers?, removeLayers?) [ref: V2..V9] — surgically update/add/remove individual text or shape layers by uid, index, or name",
    "  placeSfx(prompt, at?, seconds?, track?, gainDb?) — find/generate sound effect and place on free A2..A9 track (default A3, max 5/batch)",
    "  swapTake(src, in?, len?, cuts?) [ref: V1:*] — replace V1 take, ripple downstream, sync linked A1",
    "Surgical clip edits (seconds; refs are pre-batch 'V1:2'):",
    "  trimClip(head?, tail?, ripple?) [ref] — extend (+) or trim (-) head/tail; default ripple=true on V1, false on overlays",
    "  slipClip(delta) [ref] — slip source in-point without moving timeline position",
    "  moveClip(at?, delta?, track?) [ref: V2..V9|A2..A9] — move overlay clip in time or across same-kind tracks",
    "  setSpeed(speed, ripple?) [ref] — playback rate 0.25..4.0; scales length",
    "  setFraming(zoom?, pan?, tilt?) [ref: V*] — framing (zoom 1..4, pan/tilt px)",
    "Audio:",
    "  setAudio(gainDb?, fadeIn?, fadeOut?, muted?) [ref] — clip gain (-48..24 dB), fades (0..10 s), mute",
    "  normalize(target?, relative?) [ref] — BS.1770-4 loudness normalization (LUFS)",
    "  lowerUnderVoice(track, amount?, attack?, release?) — duck audio track (e.g. track=4 for A4) under A1 speech",
    "Timeline & navigation:",
    "  split, delete, rippleDelete, rippleStart, rippleEnd, closeGap(track?), enable, freezeFrame, copy, cut, paste, duplicate, move(frames?|seconds?), nudgeBack/On/Back5/On5, setLength(seconds), lock(track)",
    "  seek(seconds), select, deselect, selectAll, selectForward, selectBack, frameBack/On, secondBack/On, prevEdit, nextEdit, start, end, markIn, markOut, clearMarks/In/Out",
    "Transitions, keyframes, markers & captions:",
    "  addDissolve, addDipToBlack, addDipToWhite, transition(type?, frames?, at?, sound?)",
    "  key(prop: zoom|pan|tilt|rot|opacity|gain_db, value?, ease?), deleteKey(prop), prevKey(prop), nextKey(prop)",
    "  addMarker(name?, color?, note?), editMarker(name?, color?, note?, frames?), deleteMarker, prevMarker, nextMarker",
    "  burnCaptions(on?)",
  ].join("\n");

/** "V2:3": the third clip on V2 (by where it starts); its handle, or null. */
export function clipOfRef(tl: NleTimeline, ref: string): string | null {
  const m = /^([VA]\d+):(\d+)$/.exec(ref.trim());
  const items = m ? [...(tl.tracks[m[1]]?.items ?? [])].sort((a, b) => a.rec - b.rec) : [];
  return (m && items[Number(m[2]) - 1]?._k) ?? null;
}

/** Active enabled video clip refs (e.g. ["V1:3", "V2:1"]) covering timeline `frame`. */
export function activeVideoClipRefsAt(tl: NleTimeline, frame: number): string[] {
  const videoTracks = Object.entries(tl.tracks)
    .filter(([id, tr]) => isVideo(id) && tr.enabled !== false && !tr.hidden)
    .sort(([a], [b]) => trackNo(a) - trackNo(b));
  const out: string[] = [];
  for (const [tid, tr] of videoTracks) {
    const items = [...tr.items].sort((a, b) => a.rec - b.rec);
    items.forEach((it, idx) => {
      if (it.enabled !== false && it.rec <= frame && frame < endOf(it)) out.push(`${tid}:${idx + 1}`);
    });
  }
  return out;
}

export interface NleRun {
  id: string;
  params?: Record<string, unknown>;
  /** the clips the command works on, as nle_state names them ("V2:3"); picked before it runs */
  ref?: string | string[];
}

/**
 * The chat's commands run in order as one edit: all of them, or (one is wrong) none, with what was wrong. Refs are
 * read on the timeline as it was before the first command, so "V1:2" stays the same clip through the list.
 */
export function runAll(start: NleState, list: NleRun[], ctx?: NleRunContext): NleState {
  let s = start;
  if (ctx?.resolvedSources && Object.keys(ctx.resolvedSources).length > 0) {
    const mergedSources = { ...s.tl.sources };
    let added = false;
    for (const [key, src] of Object.entries(ctx.resolvedSources)) {
      if (!mergedSources[key]) {
        mergedSources[key] = sanitizeResolvedSource(src);
        added = true;
      }
    }
    if (added) s = { ...s, tl: { ...s.tl, sources: mergedSources } };
  }
  list.forEach((r, n) => {
    const c = COMMANDS[r.id];
    const no = (why: string) => new Error(`Command ${n + 1} (${r.id}): ${why}`);
    if (!c || (!c.chat && !ctx?.ui)) throw no("not a command here");
    const p: Record<string, number> = {};
    const t: Record<string, string> = {};
    const raw: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r.params ?? {})) {
      if (v === undefined || v === null) continue;
      const spec = c.params[k];
      if (!spec) throw no(`takes no ${k}`);
      if (spec.type === "text") {
        if (typeof v !== "string" || (spec.oneOf && !spec.oneOf.includes(v))) throw no(`${k} is ${spec.oneOf ? `one of ${spec.oneOf.join(", ")}` : "text"}`);
        t[k] = v;
        raw[k] = v;
      } else if (spec.type === "track") {
        if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 9) {
          p[k] = v;
          t[k] = `V${v}`;
          raw[k] = v;
        } else if (typeof v === "string" && /^[VA][1-9]$/.test(v.trim())) {
          const tid = v.trim();
          t[k] = tid;
          raw[k] = tid;
        } else {
          throw no(`${k} is a track id (e.g. V1, A1) or video track number (1..9)`);
        }
      } else if (spec.type === "boolean") {
        if (typeof v !== "boolean") throw no(`${k} is a boolean`);
        raw[k] = v;
      } else if (spec.type === "cuts") {
        if (!Array.isArray(v) || v.length === 0) throw no(`${k} must be a non-empty array of [start_s, end_s] pairs`);
        for (const pair of v) {
          if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "number" || typeof pair[1] !== "number" || !Number.isFinite(pair[0]) || !Number.isFinite(pair[1]) || pair[0] < 0 || pair[1] <= pair[0]) {
            throw no("each cut must be [start_s, end_s] with 0 <= start_s < end_s");
          }
        }
        raw[k] = v;
      } else if (typeof v !== "number" || !Number.isFinite(v)) throw no(`${k} is a number`);
      else {
        p[k] = v;
        raw[k] = v;
      }
    }
    for (const [k, spec] of Object.entries(c.params)) if (!spec.optional && raw[k] === undefined) throw no(`needs ${k}`);
    if (r.ref !== undefined) {
      const refs = Array.isArray(r.ref) ? r.ref : [r.ref];
      const keys = refs.map((x) => clipOfRef(start.tl, String(x)));
      if (keys.some((k) => !k)) throw no(`no clip ${refs[keys.indexOf(null)]}`);
      s = { ...s, sel: keys.filter((k): k is string => !!k && !!find(s.tl, k)), gap: null };
    }
    if (r.id === "closeGap" && (t.track !== undefined || !s.gap)) {
      const track = t.track ?? "V1";
      const g = gapAt(s.tl, track, s.playhead);
      if (!g) throw no(`no gap at playhead on ${track}`);
      s = { ...s, gap: g };
    }
    if (!c.enabled(s, ctx)) throw no("nothing to do it on: pick clips with ref (paste: copy first)");
    try {
      s = c.run(s, p, t, raw, ctx);
    } catch (e) {
      throw no((e as Error).message);
    }
  });
  return { ...s, sel: s.sel.filter((k) => find(s.tl, k)) };
}

function overlapsWindow(start: number, end: number, fromF?: number, toF?: number): boolean {
  if (fromF !== undefined && toF !== undefined && fromF === toF) return start <= fromF && end >= fromF;
  if (fromF !== undefined && end <= fromF) return false;
  if (toF !== undefined && start >= toF) return false;
  return true;
}

function markerInWindow(frame: number, fromF?: number, toF?: number): boolean {
  if (fromF !== undefined && frame < fromF) return false;
  if (toF !== undefined && frame > toF) return false;
  return true;
}

/** The timeline as the chat reads it (nle_state): seconds, clips as refs, nothing of the editor's own handles. */
export function stateView(s: NleState, opts?: StateViewOptions) {
  const fps = fpsOf(s);
  const sec = (f: number) => r3(f / fps);
  const lengthS = sec(lengthOf(s.tl));

  const fromS = typeof opts?.from_s === "number" && Number.isFinite(opts.from_s) ? Math.max(0, opts.from_s) : undefined;
  const toS = typeof opts?.to_s === "number" && Number.isFinite(opts.to_s) ? Math.max(0, opts.to_s) : undefined;
  const fromF = fromS !== undefined ? Math.floor(fromS * fps) : undefined;
  const toF = toS !== undefined ? Math.ceil(toS * fps) : undefined;

  const inc = opts?.include ? new Set(opts.include) : null;
  const includeDetails = inc ? inc.has("details") : false;
  const includeMarkers = inc ? inc.has("markers") : true;
  const includeSources = inc ? inc.has("sources") : false;
  const includeSpeechClips = Boolean(opts?.include_speech_clips) || (inc ? inc.has("words") : false);

  const refs = new Map<string, string>();
  let totalClips = 0;

  const tracks = Object.fromEntries(Object.entries(s.tl.tracks).map(([id, t]) => {
    const items = [...t.items].sort((a, b) => a.rec - b.rec);
    totalClips += items.length;
    const video = isVideo(id);
    const clips: Record<string, unknown>[] = [];
    items.forEach((i, n) => {
      const ref = `${id}:${n + 1}`;
      if (i._k) refs.set(i._k, ref);
      if (!overlapsWindow(i.rec, endOf(i), fromF, toF)) return;

      const srcEntry = s.tl.sources[i.src];
      const srcRaw = (typeof srcEntry?.name === "string" && srcEntry.name) || srcEntry?.path || i.src;
      const src = basenameOnly(String(srcRaw));
      const srcKey = safeSrcKey(s.tl, i.src);
      const obj: Record<string, unknown> = {
        ref,
        rec: sec(i.rec),
        len: sec(i.len),
        ...(typeof i.name === "string" && i.name ? { name: i.name } : {}),
        src,
        src_key: srcKey,
        ...(i.enabled === false ? { off: true } : {}),
        ...(i.link !== undefined ? { link: String(i.link) } : {}),
      };

      if (!video) {
        const gain = i.gain_db ?? 0;
        if (Math.abs(gain) > 1e-6) obj.gain_db = r3(gain);
        const norm = typeof i.norm_db === "number" ? i.norm_db : 0;
        if (Math.abs(norm) > 1e-6) obj.norm_db = r3(norm);
        const gKeys = i.keys?.gain_db;
        if (gKeys && gKeys.length > 0) {
          const vals = gKeys.map((k) => k[1]).filter((v) => typeof v === "number" && Number.isFinite(v));
          if (vals.length > 0) {
            const lo = r3(Math.min(...vals));
            const hi = r3(Math.max(...vals));
            if (hi - lo >= 0.5) obj.gain_range = [lo, hi];
          }
        }
      }

      if (includeDetails) {
        const sfps = typeof srcEntry?.fps === "number" && srcEntry.fps > 0 ? srcEntry.fps : fps;
        const rate = rateOf(s.tl, i);
        const room = roomOf(s.tl, i);
        obj.in = r3(i.in / sfps);
        obj.before = sec(room.before);
        if (Number.isFinite(room.after)) obj.after = sec(room.after);
        const speed = i.speed ?? 1;
        if (Math.abs(speed - 1) > 1e-6) obj.speed = r3(speed);
        if (i.fade_in && i.fade_in > 0) obj.fade_in = sec(i.fade_in);
        if (i.fade_out && i.fade_out > 0) obj.fade_out = sec(i.fade_out);
        if (i.enabled === false || t.mute) obj.muted = true;
        if (video) {
          const zoom = i.zoom ?? 1;
          if (Math.abs(zoom - 1) > 1e-6) obj.zoom = r3(zoom);
          const pan = i.pan ?? 0;
          if (Math.abs(pan) > 1e-6) obj.pan = r3(pan);
          const tilt = i.tilt ?? 0;
          if (Math.abs(tilt) > 1e-6) obj.tilt = r3(tilt);
          if (i.cover_zoom === true) obj.cover_zoom = true;
        }
        if (i.trans) obj.trans_in = { type: i.trans.type, len: sec(i.trans.len) };
        const nextIt = items[n + 1];
        if (nextIt && nextIt.rec === endOf(i) && nextIt.trans) obj.trans_out = { type: nextIt.trans.type, len: sec(nextIt.trans.len) };
        if (i.keys) {
          const kf: Record<string, unknown[]> = {};
          for (const [prop, list] of Object.entries(i.keys)) {
            if (!list?.length) continue;
            kf[prop] = list.map((k) => {
              const tRel = rate > 0 ? r3((k[0] - i.in) / rate / fps) : 0;
              return { t: tRel, v: r3(k[1]), ...(k[2] && k[2] !== "linear" ? { ease: k[2] } : {}) };
            });
          }
          if (Object.keys(kf).length) obj.keyframes = kf;
        }
      }

      clips.push(obj);
    });
    return [id, {
      ...(t.name ? { name: t.name } : {}),
      ...(t.locked ? { locked: true } : {}),
      ...(t.mute ? { mute: true } : {}),
      clips,
    }];
  }));

  const allMarkers = markersOf(s.tl);
  const w = s.tl.timeline.width;
  const h = s.tl.timeline.height;

  const out: Record<string, unknown> = {
    fps,
    length: lengthS,
    ...(typeof w === "number" && typeof h === "number" && w > 0 && h > 0 ? { size: [w, h] } : {}),
    playhead: sec(s.playhead),
    in: s.marks[0] === null ? null : sec(s.marks[0]),
    out: s.marks[1] === null ? null : sec(s.marks[1]),
    selection: s.sel.map((k) => refs.get(k)).filter(Boolean),
    ...(fromS !== undefined || toS !== undefined ? { window: { from_s: r3(fromS ?? 0), to_s: r3(toS ?? lengthS) } } : {}),
    ...(includeMarkers ? {
      markers: allMarkers
        .filter((m) => markerInWindow(m.frame, fromF, toF))
        .slice(0, 100)
        .map((m) => ({
          t: sec(m.frame),
          name: m.name,
          color: m.color.toLowerCase(),
          ...(m.note ? { note: m.note } : {}),
        })),
    } : {}),
    counts: { clips: totalClips, markers: allMarkers.length },
    tracks,
  };

  if (includeSources) {
    const sources: Record<string, unknown> = {};
    for (const [srcId, src] of Object.entries(s.tl.sources)) {
      const sfps = typeof src.fps === "number" && src.fps > 0 ? src.fps : fps;
      const dur = boundedDur(src);
      const durS = dur !== null ? r3(dur / sfps) : 0;
      const name = basenameOnly(String((typeof src.name === "string" && src.name) || src.path || srcId));
      sources[safeSrcKey(s.tl, srcId)] = {
        ...(typeof src.versionId === "string" && src.versionId ? { version_id: basenameOnly(src.versionId) } : {}),
        name,
        kind: sourceKindLabel(src),
        dur: durS,
        fps: sfps,
        ...(typeof src.w === "number" && typeof src.h === "number" && src.w > 0 && src.h > 0 ? { size: [src.w, src.h] } : {}),
        has_audio: sourceHasAudio(src),
      };
    }
    out.sources = sources;
  }

  if (includeSpeechClips) {
    const a1 = s.tl.tracks.A1;
    const hasA1 = !!a1?.items.length;
    const speechTid = !hasA1
      ? "V1"
      : a1.enabled !== false && !a1.mute && a1.items.some((i) => i.enabled !== false)
        ? "A1"
        : null;
    const tr = speechTid ? s.tl.tracks[speechTid] : undefined;
    const speechClips: Record<string, unknown>[] = [];
    if (tr && speechTid) {
      const items = [...tr.items].sort((a, b) => a.rec - b.rec);
      items.forEach((it, idx) => {
        if (!overlapsWindow(it.rec, endOf(it), fromF, toF)) return;
        const sfps = typeof s.tl.sources[it.src]?.fps === "number" && s.tl.sources[it.src]!.fps! > 0 ? s.tl.sources[it.src]!.fps! : fps;
        speechClips.push({
          ref: `${speechTid}:${idx + 1}`,
          rec: sec(it.rec),
          len: sec(it.len),
          in: r3(it.in / sfps),
          speed: r3(it.speed ?? 1),
          src_key: safeSrcKey(s.tl, it.src),
          ...(it.enabled === false || tr.mute ? { off: true } : {}),
        });
      });
    }
    out.speech_clips = speechClips;
  }

  return out as {
    fps: number;
    length: number;
    size?: [number, number];
    playhead: number;
    in: number | null;
    out: number | null;
    selection: string[];
    window?: { from_s: number; to_s: number };
    markers?: { t: number; name: string; color: string; note?: string }[];
    counts: { clips: number; markers: number };
    tracks: Record<string, { name?: string; locked?: true; clips: Record<string, unknown>[] }>;
    sources?: Record<string, unknown>;
    speech_clips?: Record<string, unknown>[];
  };
}

