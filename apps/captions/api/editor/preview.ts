import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { filterEscape, requireFontsDir } from "../export";
import { timelineWords } from "./rhythm";
import { ffmpegCommand } from "../ffmpeg-runtime";
import path from "node:path";
import type { Critique } from "../../contracts/edit-plan";
import { isLocalSource, isStillSource, timelineTrackIds, trackIdsOf, type EdjTrans, type Item, type Key, type KeyProp, type Renders, type Timeline, type TimelineSource, type TransType } from "../../contracts/editor";
import { cdl as gradeToCdl, isNeutral as isNeutralGrade, type Grade } from "../../contracts/grade";
import { addVersion, fileTimelineView, readMeta, setApproval, toLibrary, writeReviewPeaks } from "../review";
import { fileStems, soundDue, stemsFor } from "./voice-mix";
import { wordsOf } from "../library/transcribe";
import { draftView } from "./edits";
import { blobs, fileBlur, isBlurred, libraryDb, playOf, SOUND_ONLY_SQL } from "../library/db";
import { enqueueJob } from "../library/jobs";
import { readable, safeEditFile } from "./media";
import { libraryRole } from "../library/access";
import { ffmpeg, ffmpegSlot, ffmpegTo } from "../library/media/run";
import { detectVideoColor, hdrTonemapFilter, isHdrTransfer, probe } from "../library/media/probe";
import { makeSprite } from "../library/media/sprite";
import { makeThumb } from "../library/media/thumb";
import { makeWave } from "../library/media/wave";
import { ask, onComputer, pathOf } from "../work/on-computer";
import { keepReviewPreview } from "../work/cache";
import { env, serverKind } from "../lib/env";
import { checkRender, ffprobe, type ProbeSummary } from "../library/media/probe";
import { Waiting } from "./analyze";
import { type Cdl, cdlFilter } from "./grade";
import { frameDuration } from "./fcpxml";
import { fitted } from "./framing";
import { sayFor } from "./progress";
import { followPicked, HELD_NOTE } from "./subject";
import { hasActiveMusicBed, hasIntentionalVoiceAttenuation, masterAudioChain, measureAudioFileLufs, measureConcatVoiceLufs, measureMixedLufs, renderVoiceBusWav, voiceBusGainDb, voiceBusPreFilter } from "./audio-bus";
import { analyzeAudioQc } from "./audio-qc";
import { atempo, audioAvailability, planShots, renderChunkedSfxMix, renderPlanPreview } from "./plan-render";
import { cachedSegment, segDir, trimSegments } from "./segcache";
import { AI_NOTE, type DraftFile, editDir, type EditMeta, gradeOf, markDraft, ownerOf, plainWhy, POST_UNFINISHED, postFiles, postUnfinished, readDraft, readEdit, readFiled, readStep, saveDraft, saveFiled, saveStep } from "./store";
import { nextPass, PASS_WORD } from "./passes";
import { jobFiles } from "./reach";
import { kindOf } from "../library/routes";
import { emitEvent, hears } from "../lib/events";
import { fileSymbolicReviewMap } from "./symbolic";
import { resolveManifestForDraft } from "./materialize";
import type { StepContext } from "./worker";

/**
 * The AI Editor's preview: a draft rendered by the server's own ffmpeg into a watchable video, filed in Review as a
 * new version of the draft's own Review video (the first preview makes it), so reviewers comment on it there. The draft's
 * timeline goes with it (Review draws it under the player, and its hand edits can be cut into the next version). Adjacent
 * pieces batch into chunked filter graphs using lossless ALAC in `.mov` containers, then concat-copied with sound levelled
 * to -14 LUFS. The `file` step then marks the Review video's library version as made from the footage (`derived_from`).
 */

/**
 * The highest timeline version (`contracts/editor.ts` `edj_version`) these renders take.
 * Unified Edj v2: keyframes, transitions, rotation, opacity, 4-edge crop, flip, blend modes, grades, and norm_db all render.
 */
export const RENDERS_EDJ = 2;

/** Maximum pieces batched into a single chunked FFmpeg pass to eliminate N-process explosion on long timelines. */
export const CHUNK_CLIPS = 12;
/** Maximum `-i` inputs per chunked FFmpeg pass to stay comfortably within OS/FFmpeg graph limits. */
const CHUNK_MAX_INPUTS = 32;

const SOUND = ["gain_db", "speed", "fade_in", "fade_out", "enabled", "mute"];
const VIDEO_ALL = ["zoom", "pan", "tilt", "rot", "opacity", "speed", "fade_in", "fade_out", "enabled", "flip", "crop", "freeze", "hidden"];
const OVERLAY_VIDEO_TRACKS = ["V2", "V3", "V4", "V5", "V6", "V7", "V8", "V9"] as const;
const OVERLAY_AUDIO_TRACKS = ["A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9"] as const;

/** Four-edge fractional crop `[left, top, right, bottom]` carried by Edj v2 items at runtime. */
export type EdgeCrop = [number, number, number, number];

/** Runtime timeline item carrying Edj v2 fields passed through `fromNle()`. */
export type RenderItem = Omit<Item, "crop"> & {
  crop?: Item["crop"] | EdgeCrop;
  rot?: number;
  opacity?: number;
  flip?: "" | "h" | "v" | "hv";
  gain_db?: number;
  norm_db?: number;
  keys?: Partial<Record<KeyProp, Key[]>>;
  trans?: EdjTrans;
  grade?: Grade;
  blend_mode?: string;
};

/**
 * What `renderPreview` (and `plan-render.ts`) draws of a draft, per track (`contracts/editor.ts` `Renders`):
 * full unified V1..V9 / A1..A9 Edj v2 capability set.
 */
export function rendersOf(_tl: Timeline): Renders {
  const overlays: Record<string, string[]> = {
    ...Object.fromEntries(OVERLAY_VIDEO_TRACKS.map((t) => [t, VIDEO_ALL])),
    ...Object.fromEntries(OVERLAY_AUDIO_TRACKS.map((t) => [t, SOUND])),
  };
  return {
    edj_version: RENDERS_EDJ,
    tracks: { V1: VIDEO_ALL, A1: SOUND, ...overlays },
  };
}

const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

/** A clip's fade as an ffmpeg filter over one piece of it: the piece starts `k` frames into the clip (negative when head-padded) and is `frames` long. */
export function fadeFilter(
  it: Pick<Item, "len" | "fade_in" | "fade_out">,
  k: number,
  frames: number,
  fps: number,
  sound = false,
  alpha = false,
  opts?: { omitTrailingFps?: boolean },
): string[] {
  const out: string[] = [];
  const fi = it.fade_in ?? 0;
  const fo = it.fade_out ?? 0;
  const aFlag = !sound && alpha ? ":alpha=1" : "";
  const s = it.len - fo - k;
  const midIn = fi > k && k > 0;
  const midOut = fo > 0 && k > 0 && s < 0 && fo + s > 0;
  if (midIn || midOut) {
    // Shift PTS to clip-relative time so pieces starting mid-fade continue smoothly from their true progress instead of restarting at 0.
    const shift = (k / fps).toFixed(6);
    out.push(sound ? `asetpts=PTS-STARTPTS+${shift}/TB` : `setpts=PTS-STARTPTS+${shift}/TB`);
    if (fi > k) {
      out.push(sound ? `afade=t=in:st=0:d=${(fi / fps).toFixed(6)}` : `fade=t=in:st=0:d=${(fi / fps).toFixed(6)}${aFlag}`);
    }
    if (fo > 0 && s < frames && fo + s > 0) {
      out.push(
        sound
          ? `afade=t=out:st=${((it.len - fo) / fps).toFixed(6)}:d=${(fo / fps).toFixed(6)}`
          : `fade=t=out:st=${((it.len - fo) / fps).toFixed(6)}:d=${(fo / fps).toFixed(6)}${aFlag}`,
      );
    }
    if (sound) {
      out.push("asetpts=PTS-STARTPTS");
    } else if (opts?.omitTrailingFps) {
      out.push("setpts=PTS-STARTPTS");
    } else {
      const [num, den] = frameDuration(fps);
      // fps after setpts: ffmpeg 7.1+ CFR mode drops frames when setpts strips frame duration
      out.push(`setpts=PTS-STARTPTS,fps=${den}/${num}`);
    }
    return out;
  }
  if (fi > 0 && k <= 0) {
    const inStart = k < 0 ? -k : 0;
    if (inStart < frames) {
      out.push(
        sound
          ? `afade=t=in:st=${inStart ? (inStart / fps).toFixed(6) : "0"}:d=${(fi / fps).toFixed(6)}`
          : `fade=t=in:s=${inStart}:n=${fi}${aFlag}`,
      );
    }
  }
  if (fo > 0 && s < frames && fo + s > 0) out.push(sound ? `afade=t=out:st=${(Math.max(0, s) / fps).toFixed(6)}:d=${((fo + Math.min(0, s)) / fps).toFixed(6)}` : `fade=t=out:s=${Math.max(0, s)}:n=${fo + Math.min(0, s)}${aFlag}`);
  return out;
}

/** The longest side of a preview: 1080x1920 from a 4K vertical timeline. */
const MAX_SIDE = 1920;
const even = (x: number) => Math.max(2, Math.round(x / 2) * 2);

/** The preview's size: the timeline's, scaled down so its longest side is MAX_SIDE at most. */
export function previewSize(tl: Pick<Timeline, "width" | "height">): { w: number; h: number; k: number } {
  const k = Math.min(1, MAX_SIDE / Math.max(tl.width, tl.height));
  return { w: even(tl.width * k), h: even(tl.height * k), k };
}

/**
 * Extracts a normalized 4-edge crop `[l, t, r, b]` from an item if any edge is positive, else null.
 * Distinguishes NLE 4-edge array crops from Review's object `WindowCrop`.
 */
export function edgeCropOf(it: RenderItem): EdgeCrop | null {
  const c = it.crop;
  if (!Array.isArray(c) || c.length !== 4) return null;
  const [l, t, r, b] = c.map((v) => Math.max(0, Math.min(0.99, Number(v) || 0))) as EdgeCrop;
  if (l + r >= 0.999 || t + b >= 0.999) return null;
  if (l <= 1e-4 && t <= 1e-4 && r <= 1e-4 && b <= 1e-4) return null;
  return [l, t, r, b];
}

const BLEND_MODE_MAP: Record<string, string> = {
  add: "addition",
  addition: "addition",
  linear_dodge: "addition",
  lineardodge: "addition",
  screen: "screen",
  multiply: "multiply",
  overlay: "overlay",
  darken: "darken",
  lighten: "lighten",
  soft_light: "softlight",
  softlight: "softlight",
  hard_light: "hardlight",
  hardlight: "hardlight",
  difference: "difference",
  exclusion: "exclusion",
  burn: "burn",
  color_burn: "burn",
  colorburn: "burn",
  dodge: "dodge",
  color_dodge: "dodge",
  colordodge: "dodge",
};

/** Maps an Edj `blend_mode` string to its FFmpeg `blend=all_mode=...` value, or null for normal blending. */
export function normalizeBlendMode(mode?: string): string | null {
  if (!mode) return null;
  const key = mode.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!key || key === "normal") return null;
  return BLEND_MODE_MAP[key] ?? null;
}

/** True when an item animates spatial framing (`zoom`, `pan`, or `tilt`) via Edj v2 keyframes. */
export function hasDynamicSpatialKeys(it: RenderItem): boolean {
  const k = it.keys;
  return !!(k && (k.zoom?.length || k.pan?.length || k.tilt?.length));
}

/**
 * Compiles sorted Edj v2 `[srcFrame, value, ease]` keyframes into a balanced binary-tree FFmpeg expression
 * (`O(log N)` depth so 200+ keyframes never hit FFmpeg parser recursion limits).
 * Caller should wrap the expression in single quotes (`'...'`) inside FFmpeg filter options.
 */
export function keyExpr(
  keys: Key[],
  startSrcFrame: number,
  srcFramesPerSec: number,
  windowFrames?: [number, number],
  timeVar = "t",
): string {
  const sorted = [...keys].sort((a, b) => a[0] - b[0]);
  if (!sorted.length) return "0";
  let ks = sorted;
  if (windowFrames && sorted.length > 2) {
    const [w0, w1] = windowFrames;
    let lo = 0;
    for (let i = 0; i < sorted.length; i++) if (sorted[i]![0] <= w0) lo = i;
    let hi = sorted.length - 1;
    for (let i = sorted.length - 1; i >= 0; i--) if (sorted[i]![0] >= w1) hi = i;
    ks = sorted.slice(lo, Math.max(lo + 1, hi + 1));
  }
  if (ks.length === 1) return String(r4(ks[0]![1]));

  const F = startSrcFrame === 0
    ? `(${timeVar}*${r4(srcFramesPerSec)})`
    : `(${r4(startSrcFrame)}+${timeVar}*${r4(srcFramesPerSec)})`;

  const segs: string[] = [String(r4(ks[0]![1]))];
  for (let i = 0; i < ks.length - 1; i++) {
    const [f0, v0, how] = ks[i]!;
    const [f1, v1] = ks[i + 1]!;
    const span = f1 - f0;
    const dv = v1 - v0;
    if (how === "hold" || span <= 1e-6 || Math.abs(dv) <= 1e-6) {
      segs.push(String(r4(v0)));
    } else {
      const u = `clip((${F}-${r4(f0)})/${r4(span)},0,1)`;
      const curve = how === "linear" ? u : `(pow(${u},2)*(3-2*${u}))`;
      segs.push(`(${r4(v0)}+(${r4(dv)})*${curve})`);
    }
  }
  segs.push(String(r4(ks[ks.length - 1]![1])));
  const bounds = ks.map((k) => r4(k[0]));

  const build = (lo: number, hi: number): string => {
    if (lo === hi) return segs[lo]!;
    const mid = (lo + hi) >> 1;
    return `if(lt(${F},${bounds[mid]!}),${build(lo, mid)},${build(mid + 1, hi)})`;
  };
  return build(0, segs.length - 1);
}

/**
 * Compiles an audio clip's static gain (`gainDb` / `gain_db`), `norm_db`, and/or `keys.gain_db` into an FFmpeg
 * `volume` filter string, or null when gain is 0 dB.
 */
export function gainFilter(it: RenderItem, startSrcFrame: number, srcFramesPerSec: number, pieceDurSec?: number): string | null {
  const normDb = typeof it.norm_db === "number" && Number.isFinite(it.norm_db) ? it.norm_db : 0;
  const gainKeys = it.keys?.gain_db;
  if (gainKeys?.length) {
    const win: [number, number] | undefined =
      pieceDurSec !== undefined ? [startSrcFrame, startSrcFrame + pieceDurSec * srcFramesPerSec] : undefined;
    const expr = keyExpr(gainKeys, startSrcFrame, srcFramesPerSec, win);
    const totalDb = Math.abs(normDb) > 1e-4 ? `((${expr})+(${r4(normDb)}))` : `(${expr})`;
    return `volume='pow(10,${totalDb}/20)':eval=frame`;
  }
  const baseRaw = it.gainDb ?? it.gain_db ?? 0;
  const baseDb = typeof baseRaw === "number" && Number.isFinite(baseRaw) ? baseRaw : 0;
  const total = baseDb + normDb;
  if (Math.abs(total) <= 1e-4) return null;
  const rounded = Math.abs(normDb) <= 1e-4 ? baseDb : r4(total);
  return `volume=${rounded}dB`;
}

/**
 * True ONLY when a V2..V9 overlay completely and opaquely fills the `W×H` preview frame (so V1 underneath is 100%
 * invisible and can be skipped). Any alpha source, transparency, fade, crop, rotation, blend mode, transition,
 * visual keyframes, or partial/letterboxed/shifted framing returns `false` so V1 remains visible underneath.
 */
export function isOpaqueFullFrame(tl: Timeline, item: RenderItem): boolean {
  const src = tl.sources[item.src];
  if (!src || !src.w || !src.h || src.alpha) return false;
  if ((item.opacity ?? 1) < 0.999) return false;
  if ((item.fade_in ?? 0) > 0 || (item.fade_out ?? 0) > 0) return false;
  if (edgeCropOf(item)) return false;
  if (Math.abs(item.rot ?? 0) > 1e-3) return false;
  if (normalizeBlendMode(item.blend_mode)) return false;
  if (item.trans && item.trans.len >= 1) return false;
  const ks = item.keys;
  if (ks && (ks.zoom?.length || ks.pan?.length || ks.tilt?.length || ks.rot?.length || ks.opacity?.length)) return false;
  if (item.frame === "blur" || item.frame === "letterbox") return true;
  const { w: PW, h: PH, k } = previewSize(tl);
  const f = fitted(src, tl.width, tl.height);
  const z = item.zoom ?? 1;
  const sw = even(f.w * k * z);
  const sh = even(f.h * k * z);
  if (sw < PW || sh < PH) return false;
  const fx = item.path?.length && sw > PW ? item.path[0]!.x : item.focus && sw > PW ? item.focus.x : 0.5;
  const fy = item.focus && sh > PH ? item.focus.y : 0.5;
  const x = Math.round(-(sw - PW) * fx + (item.pan ?? 0) * k);
  const y = Math.round(-(sh - PH) * fy - (item.tilt ?? 0) * k);
  return x <= 0 && y <= 0 && x + sw >= PW && y + sh >= PH;
}

/** Resolves per-item ASC CDL grade (from `item.grade`) into a `Cdl`, or undefined if neutral/absent. */
function itemGradeCdl(g?: Grade): Cdl | undefined {
  if (!g || isNeutralGrade(g)) return undefined;
  const c = gradeToCdl(g);
  return { slope: c.slope, offset: c.offset, power: c.power, saturation: c.sat };
}

/** Formats one `Cdl` as an FFmpeg filter chain; preserves alpha (`yuva420p`) when `clear` is true. */
function alphaSafeCdl(cdl: Cdl | undefined, clear: boolean): string[] {
  if (!cdl) return [];
  if (!clear) {
    const f = cdlFilter(cdl);
    return f ? [f] : [];
  }
  const f = cdlFilter({ ...cdl, saturation: 1 });
  const out: string[] = [];
  if (f) out.push("format=rgba", f, "format=yuva420p");
  if (Math.abs(cdl.saturation - 1) > 1e-4) out.push(`hue=s=${cdl.saturation.toFixed(6)}`);
  return out;
}

function combinedCdlFilters(item: RenderItem, trackGrade: Cdl | undefined, clear: boolean): string[] {
  const itemCdl = itemGradeCdl(item.grade);
  return [...alphaSafeCdl(trackGrade, clear), ...alphaSafeCdl(itemCdl, clear)];
}

function flipFilters(flip?: string): string[] {
  if (flip === "h") return ["hflip"];
  if (flip === "v") return ["vflip"];
  if (flip === "hv") return ["hflip", "vflip"];
  return [];
}

export function opacityFilters(item: RenderItem, clear: boolean, startSf: number, sfPerSec: number, win?: [number, number]): string[] {
  const opKeys = item.keys?.opacity;
  if (opKeys?.length) {
    const expr = `clip(${keyExpr(opKeys, startSf, sfPerSec, win, "T")},0,1)`;
    if (clear) {
      return ["format=yuva420p", `geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='alpha(X,Y)*${expr}'`];
    }
    return ["format=rgba", `geq=r='r(X,Y)*${expr}':g='g(X,Y)*${expr}':b='b(X,Y)*${expr}':a='255'`, "format=yuv420p"];
  }
  const op = item.opacity ?? 1;
  if (op >= 0.999) return [];
  const clamped = Math.max(0, Math.min(1, op)).toFixed(4);
  if (clear) return ["format=rgba", `colorchannelmixer=aa=${clamped}`, "format=yuva420p"];
  return ["format=rgba", `colorchannelmixer=rr=${clamped}:gg=${clamped}:bb=${clamped}`, "format=yuv420p"];
}

/**
 * A reframed shot's window x (Item.path) as an ffmpeg expression of the filter's time `t`, which starts `from` seconds
 * into the item: eased from key to key as framing.ts pathAt does, a cut where two keys share a time. Commas escaped for
 * a filter chain.
 */
export function pathExpr(keys: { t: number; x: number }[], from = 0, speed = 1): string {
  const T = speed !== 1 ? `(t*${speed}+${from})` : `(t+${from})`;
  let e = String(keys.at(-1)!.x);
  for (let i = keys.length - 2; i >= 0; i--) {
    const [a, b] = [keys[i]!, keys[i + 1]!];
    const u = `clip((${T}-${a.t})/${b.t - a.t},0,1)`;
    const seg = b.t > a.t && b.x !== a.x ? `(${a.x}+${Math.round((b.x - a.x) * 1e4) / 1e4}*${u}*${u}*(3-2*${u}))` : String(a.x);
    e = `if(lt(${T},${b.t}),${seg},${e})`;
  }
  return e.replace(/,/g, "\\,");
}

/**
 * The video filter for one shot: the source fitted into the frame, flipped, edge-cropped, scaled by its zoom, rotated,
 * moved up by its tilt and right by its pan (timeline px), cut to what shows and padded black (or transparent when
 * `clear` is true) to the preview's size, at the timeline's rate, then graded and opacity-adjusted.
 * Plain clips emit the exact compact `scale,crop,pad,setsar,fps,format` chain.
 */
const LETTERBOX_RATIO = 2.39;

/**
 * Ends a render's picture chain. A clip filmed upright is turned as it is read, but FFmpeg 7.1 leaves its quarter-turn
 * tag on a first frame it held while another input (a card, the sound) was still opening. That tag became the
 * segment's, the join copied the first segment's onto the draft, and the upright picture played on its side.
 */
export const NO_TURN_TAG = "sidedata=mode=delete:type=DISPLAYMATRIX";

/**
 * A draft is drawn upright, so a turn tag on its finished file is always wrong: every player would turn the picture
 * again. A tag found there is taken off, the picture untouched, before the draft is checked or filed. True when one was.
 */
export async function keepUpright(file: string): Promise<boolean> {
  if (!(await probe(file)).rotation) return false;
  console.warn(`[editor] ${path.basename(file)} was written with a turn tag: taken off`);
  await ffmpegTo(file, ["-display_rotation", "0", "-i", file, "-map", "0", "-c", "copy", "-movflags", "+faststart", "-f", "mp4"]);
  return true;
}

// sources whose file is HDR (render-local copies from withHdr): their tonemap to normal video
const sdrOf = new WeakMap<object, string>();
/** The filter turning this source's HDR picture into normal video, or "" (a draft mixing both carried one label and showed the other clips neon) */
export const toSdr = (src?: object): string => (src && sdrOf.get(src)) || "";

/**
 * A copy of the timeline whose sources know which of their files are HDR, for toSdr. Only clips in the cut are
 * checked, four at a time. The mark lives on these source objects: never clone them after this (structuredClone
 * would drop it and the draft would show HDR clips unconverted again).
 */
export async function withHdr(tl: Timeline, files: Record<string, string>): Promise<Timeline> {
  const sources = Object.fromEntries(Object.entries(tl.sources).map(([id, s]) => [id, { ...s }]));
  const used = new Set(Object.values(tl.tracks).flatMap((t) => t.items.flatMap((it) => [it.src, ...(it.split ?? []).map((p) => p.src)])));
  const todo = [...used].filter((id) => files[id] && sources[id]?.w && !sources[id].alpha && !isStillSource(sources[id]));
  const check = async (): Promise<void> => {
    for (let id = todo.pop(); id; id = todo.pop()) {
      const color = await detectVideoColor(files[id]!);
      if (isHdrTransfer(color.colorTransfer)) sdrOf.set(sources[id]!, hdrTonemapFilter(color));
    }
  };
  await Promise.all([check(), check(), check(), check()]);
  return { ...tl, sources };
}

export function shotFilter(tl: Timeline, item: RenderItem, grade?: Cdl, band?: number, from = 0, clear = false, speed = 1, padPrefix = ""): string {
  const sdr = toSdr(tl.sources[item.src]);
  const chain = shotChain(tl, item, grade, band, from, clear, speed, padPrefix);
  return sdr ? `${sdr},${chain}` : chain;
}

function shotChain(tl: Timeline, item: RenderItem, grade?: Cdl, band?: number, from = 0, clear = false, speed = 1, padPrefix = ""): string {
  const src = tl.sources[item.src]!;
  const { w: PW, h: PH, k } = previewSize(tl);
  const f = fitted(src, tl.width, tl.height);
  const z = item.zoom ?? 1;
  const sw = even(f.w * k * z);
  const sh = even(f.h * k * z);
  const [num, den] = frameDuration(tl.fps);
  const srcFps = src.fps || tl.fps;
  const startSf = item.in + from * srcFps;
  const sfPerSec = srcFps * speed;
  const flips = flipFilters(item.flip);
  const rawCrop = edgeCropOf(item);
  // In picture.ts crop happens in source coords before flip, so flipping swaps the opposite cropped edges
  const ec: EdgeCrop | null = rawCrop
    ? [
        item.flip === "h" || item.flip === "hv" ? rawCrop[2] : rawCrop[0],
        item.flip === "v" || item.flip === "hv" ? rawCrop[3] : rawCrop[1],
        item.flip === "h" || item.flip === "hv" ? rawCrop[0] : rawCrop[2],
        item.flip === "v" || item.flip === "hv" ? rawCrop[1] : rawCrop[3],
      ]
    : null;
  const hasRotKeys = !!item.keys?.rot?.length;
  const staticRot = !hasRotKeys && Math.abs(item.rot ?? 0) > 1e-3 ? item.rot! : 0;

  // a planned shot's crop where its picture moves (item.focus), in the window it shows through: the frame, or a
  // letterbox's band of height `band` (or standalone 2.39:1 letterbox when called directly by renderPreview)
  const ownLetterboxBar = band === undefined && !clear && item.frame === "letterbox" && sw >= PW ? Math.round((PH - PW / LETTERBOX_RATIO) / 2) : 0;
  const wh = band ?? (ownLetterboxBar > 0 ? PH - 2 * ownLetterboxBar : PH);
  const fx = item.path?.length && sw > PW ? item.path[0]!.x : item.focus && sw > PW ? item.focus.x : 0.5;
  const fy = item.focus && sh > wh ? item.focus.y : 0.5;
  const x = Math.round((sw > PW ? -(sw - PW) * fx : (PW - sw) / 2) + (item.pan ?? 0) * k);
  const y = Math.round((sh > wh ? (PH - wh) / 2 - (sh - wh) * fy : (PH - sh) / 2) - (item.tilt ?? 0) * k);

  const colour = combinedCdlFilters(item, grade, clear);
  const opFilters = opacityFilters(item, clear, startSf, sfPerSec);
  const letterboxBars =
    ownLetterboxBar > 0
      ? [
          `drawbox=x=0:y=0:w=iw:h=${ownLetterboxBar}:c=black:t=fill`,
          `drawbox=x=0:y=ih-${ownLetterboxBar}:w=iw:h=${ownLetterboxBar}:c=black:t=fill`,
        ]
      : [];

  // Blurred cover background behind fitted foreground (`reframeTimeline({ mode: "blur_bg" })`)
  if (item.frame === "blur" && !clear && !staticRot && !hasRotKeys && !ec) {
    const p = padPrefix;
    const covK = Math.max(PW / src.w, PH / src.h);
    const covW = even(src.w * covK);
    const covH = even(src.h * covK);
    const covX = item.focus ? Math.round((covW - PW) * item.focus.x) : Math.round((covW - PW) / 2);
    const covY = item.focus ? Math.round((covH - PH) * item.focus.y) : Math.round((covH - PH) / 2);
    const sigma = Math.max(4, Math.round(PH / 18));
    // Flatten only the blurred background when src has alpha so straight-alpha [pfg] is not double-premultiplied by overlay.
    const bgPremul = src.alpha ? "format=rgba,premultiply=inplace=1,format=yuv420p," : "";
    const bgChain = `${bgPremul}scale=${covW}:${covH},crop=${PW}:${PH}:${covX}:${covY},gblur=sigma=${sigma},eq=brightness=-0.12`;
    const fgChain = `scale=${sw}:${sh}`;
    const blurGraph = `split[${p}pa][${p}pb];[${p}pa]${bgChain}[${p}pbg];[${p}pb]${fgChain}[${p}pfg];[${p}pbg][${p}pfg]overlay=x=${x}:y=${y}`;
    return [
      ...flips,
      blurGraph,
      "setsar=1",
      `fps=${den}/${num}`,
      ...colour,
      ...opFilters,
      "format=yuv420p",
    ].join(",");
  }

  // Static or animated rotation path
  if (staticRot || hasRotKeys) {
    const el = ec ? Math.round(sw * ec[0]) : 0;
    const et = ec ? Math.round(sh * ec[1]) : 0;
    const er = ec ? Math.round(sw * ec[2]) : 0;
    const eb = ec ? Math.round(sh * ec[3]) : 0;
    const ew = Math.max(2, sw - el - er);
    const eh = Math.max(2, sh - et - eb);
    const preCrop = ec ? [`crop=${ew}:${eh}:${el}:${et}`, "format=yuva420p", `pad=${sw}:${sh}:${el}:${et}:black@0`] : [];
    const padBg = clear ? "black@0" : "black";
    if (hasRotKeys) {
      const rotExpr = keyExpr(item.keys!.rot!, startSf, sfPerSec);
      const diag = even(Math.ceil(Math.hypot(sw, sh)));
      const rx = Math.round((PW - diag) / 2 + (item.pan ?? 0) * k);
      const ry = Math.round((PH - diag) / 2 - (item.tilt ?? 0) * k);
      const rcx = Math.max(0, -rx);
      const rcy = Math.max(0, -ry);
      const rcw = Math.min(diag - rcx, PW - Math.max(0, rx));
      const rch = Math.min(diag - rcy, PH - Math.max(0, ry));
      if (rcw < 2 || rch < 2) {
        return [`scale=${PW}:${PH}`, ...(clear ? ["format=yuva420p"] : []), `drawbox=c=${padBg}:t=fill:replace=1`, "setsar=1", `fps=${den}/${num}`, clear ? "format=yuva420p" : "format=yuv420p"].join(",");
      }
      return [
        ...flips,
        `scale=${sw}:${sh}`,
        ...preCrop,
        `fps=${den}/${num}`,
        "format=yuva420p",
        `rotate='-(${rotExpr})*PI/180':ow=${diag}:oh=${diag}:c=${padBg}`,
        `crop=${rcw}:${rch}:${rcx}:${rcy}`,
        `pad=${PW}:${PH}:${Math.max(0, rx)}:${Math.max(0, ry)}:${padBg}`,
        "setsar=1",
        ...colour,
        ...opFilters,
        ...letterboxBars,
        ...(clear ? ["format=yuva420p"] : src.alpha ? ["format=rgba", "premultiply=inplace=1", "format=yuv420p"] : ["format=yuv420p"]),
      ].join(",");
    }
    const rad = (-staticRot * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const rw = even(Math.ceil(sw * cos + sh * sin));
    const rh = even(Math.ceil(sw * sin + sh * cos));
    const rx = Math.round((PW - rw) / 2 + (item.pan ?? 0) * k);
    const ry = Math.round((PH - rh) / 2 - (item.tilt ?? 0) * k);
    const rcx = Math.max(0, -rx);
    const rcy = Math.max(0, -ry);
    const rcw = Math.min(rw - rcx, PW - Math.max(0, rx));
    const rch = Math.min(rh - rcy, PH - Math.max(0, ry));
    if (rcw < 2 || rch < 2) {
      return [`scale=${PW}:${PH}`, ...(clear ? ["format=yuva420p"] : []), `drawbox=c=${padBg}:t=fill:replace=1`, "setsar=1", `fps=${den}/${num}`, clear ? "format=yuva420p" : "format=yuv420p"].join(",");
    }
    return [
      ...flips,
      `scale=${sw}:${sh}`,
      ...preCrop,
      "format=yuva420p",
      `rotate=${rad.toFixed(6)}:ow=${rw}:oh=${rh}:c=${padBg}`,
      `crop=${rcw}:${rch}:${rcx}:${rcy}`,
      `pad=${PW}:${PH}:${Math.max(0, rx)}:${Math.max(0, ry)}:${padBg}`,
      "setsar=1",
      `fps=${den}/${num}`,
      ...colour,
      ...opFilters,
      ...letterboxBars,
      ...(clear ? ["format=yuva420p"] : src.alpha ? ["format=rgba", "premultiply=inplace=1", "format=yuv420p"] : ["format=yuv420p"]),
    ].join(",");
  }

  // Non-rotated path (exact backwards-compatible output for plain clips!)
  const el = ec ? Math.round(sw * ec[0]) : 0;
  const et = ec ? Math.round(sh * ec[1]) : 0;
  const er = ec ? Math.round(sw * ec[2]) : 0;
  const eb = ec ? Math.round(sh * ec[3]) : 0;
  const vx0 = Math.max(0, x + el);
  const vy0 = Math.max(0, y + et);
  const vx1 = Math.min(PW, x + sw - er);
  const vy1 = Math.min(PH, y + sh - eb);
  const cw = vx1 - vx0;
  const ch = vy1 - vy0;
  const cx = vx0 - x;
  const cy = vy0 - y;
  // moved wholly out of the frame by its pan, tilt or crop: nothing of it shows, and ffmpeg takes no crop of no size
  if (cw < 2 || ch < 2) return [`scale=${PW}:${PH}`, ...(clear ? ["format=yuva420p"] : []), `drawbox=c=black${clear ? "@0" : ""}:t=fill:replace=1`, "setsar=1", `fps=${den}/${num}`, clear ? "format=yuva420p" : "format=yuv420p"].join(",");
  const moving = item.path && item.path.length > 1 && sw > PW && !ec;
  return [
    ...flips,
    `scale=${sw}:${sh}`,
    moving ? `crop=${PW}:${ch}:${sw - PW}*${pathExpr(item.path!, from, speed)}:${cy}` : `crop=${cw}:${ch}:${cx}:${cy}`,
    ...(clear ? ["format=yuva420p"] : []),
    `pad=${PW}:${PH}:${vx0}:${vy0}:${clear ? "black@0" : "black"}`,
    "setsar=1",
    `fps=${den}/${num}`,
    ...colour,
    ...opFilters,
    ...letterboxBars,
    ...(clear ? ["format=yuva420p"] : src.alpha ? ["format=rgba", "premultiply=inplace=1", "format=yuv420p"] : ["format=yuv420p"]),
  ].join(",");
}

/**
 * Builds filter_complex chain(s) for a visual clip with animated spatial keyframes (`zoom`, `pan`, `tilt`),
 * using a background canvas + dynamic `scale=eval=frame` + `overlay=eval=frame` so Ken Burns on stills and
 * screen-demo zoom-to-region render smoothly even when scale crosses 1.0.
 */
export function buildVisualChain(
  inLabel: string,
  outLabel: string,
  tl: Timeline,
  item: RenderItem,
  opts: {
    prep: string;
    frames: number;
    from: number;
    speed: number;
    clear: boolean;
    grade?: Cdl;
    prefix: string;
    fadeArgs?: string[];
  },
): string[] {
  const src = tl.sources[item.src]!;
  const { w: PW, h: PH, k } = previewSize(tl);
  const f = fitted(src, tl.width, tl.height);
  const [num, den] = frameDuration(tl.fps);
  const srcFps = src.fps || tl.fps;
  const startSf = item.in + opts.from * srcFps;
  const sfPerSec = srcFps * opts.speed;
  const win: [number, number] = [startSf, startSf + (opts.frames / tl.fps) * sfPerSec];

  const zoomExpr = item.keys?.zoom?.length ? keyExpr(item.keys.zoom, startSf, sfPerSec, win) : String(r4(item.zoom ?? 1));
  const panExpr = item.keys?.pan?.length ? keyExpr(item.keys.pan, startSf, sfPerSec, win) : String(r4(item.pan ?? 0));
  const tiltExpr = item.keys?.tilt?.length ? keyExpr(item.keys.tilt, startSf, sfPerSec, win) : String(r4(item.tilt ?? 0));

  const flips = flipFilters(item.flip);
  const rawCrop = edgeCropOf(item);
  const ec: EdgeCrop | null = rawCrop
    ? [
        item.flip === "h" || item.flip === "hv" ? rawCrop[2] : rawCrop[0],
        item.flip === "v" || item.flip === "hv" ? rawCrop[3] : rawCrop[1],
        item.flip === "h" || item.flip === "hv" ? rawCrop[0] : rawCrop[2],
        item.flip === "v" || item.flip === "hv" ? rawCrop[1] : rawCrop[3],
      ]
    : null;
  const cropWFrac = ec ? 1 - ec[0] - ec[2] : 1;
  const cropHFrac = ec ? 1 - ec[1] - ec[3] : 1;
  const bw = f.w * k * cropWFrac;
  const bh = f.h * k * cropHFrac;
  const cropShiftX = ec ? ((ec[0] - ec[2]) / 2) * f.w * k : 0;
  const cropShiftY = ec ? ((ec[1] - ec[3]) / 2) * f.h * k : 0;

  const fgFilters: string[] = [];
  if (toSdr(src)) fgFilters.push(toSdr(src));
  if (opts.prep) fgFilters.push(opts.prep);
  fgFilters.push(`fps=${den}/${num}`, `tpad=stop_mode=clone:stop=${opts.frames}`, `trim=end_frame=${opts.frames}`, "setpts=PTS-STARTPTS");
  fgFilters.push(...flips);
  if (ec) fgFilters.push(`crop=w='max(2,iw*${r4(cropWFrac)})':h='max(2,ih*${r4(cropHFrac)})':x='iw*${r4(ec[0])}':y='ih*${r4(ec[1])}'`);
  fgFilters.push(`scale=w='trunc(max(2,${r4(bw)}*(${zoomExpr}))/2)*2':h='trunc(max(2,${r4(bh)}*(${zoomExpr}))/2)*2':eval=frame`, "setsar=1");

  if (item.keys?.rot?.length) {
    const rotExpr = keyExpr(item.keys.rot, startSf, sfPerSec, win);
    fgFilters.push("format=yuva420p", `rotate='-(${rotExpr})*PI/180':ow='rotw(0)':oh='roth(0)':c=black@0`);
  } else if (Math.abs(item.rot ?? 0) > 1e-3) {
    const rad = (-item.rot! * Math.PI) / 180;
    fgFilters.push("format=yuva420p", `rotate=${rad.toFixed(6)}:c=black@0`);
  }
  fgFilters.push(...combinedCdlFilters(item, opts.grade, true));
  fgFilters.push(...opacityFilters(item, true, startSf, sfPerSec, win));
  fgFilters.push("format=yuva420p");

  const bgLabel = `${opts.prefix}_bg`;
  const fgLabel = `${opts.prefix}_fg`;
  const xExpr = Math.abs(cropShiftX) > 1e-3
    ? `(W-w)/2+(${panExpr})*${r4(k)}+(${r4(cropShiftX)})*(${zoomExpr})`
    : `(W-w)/2+(${panExpr})*${r4(k)}`;
  const yExpr = Math.abs(cropShiftY) > 1e-3
    ? `(H-h)/2-(${tiltExpr})*${r4(k)}+(${r4(cropShiftY)})*(${zoomExpr})`
    : `(H-h)/2-(${tiltExpr})*${r4(k)}`;

  // tpad + fps immediately follow fadeTail below; omit any redundant trailing fps from mid-fade setpts
  // so fps never drops the real final frame before tpad clones it.
  const redundantFps = `setpts=PTS-STARTPTS,fps=${den}/${num}`;
  const cleanFades = opts.fadeArgs?.map((arg) => (arg === redundantFps ? "setpts=PTS-STARTPTS" : arg));
  const fadeTail = cleanFades?.length ? `,${cleanFades.join(",")}` : "";
  const outFmt = opts.clear ? "yuva420p" : "yuv420p";
  return [
    `color=c=${opts.clear ? "black@0" : "black"}:s=${PW}x${PH}:r=${den}/${num},format=${outFmt},trim=end_frame=${opts.frames}[${bgLabel}]`,
    `[${inLabel}]${fgFilters.join(",")}[${fgLabel}]`,
    // FFmpeg 6.1 overlay does not carry frame duration to EOF, so a bare downstream fps filter drops the last frame;
    // cloning 1 tail frame before fps and trimming to exact opts.frames keeps frame count identical on FFmpeg 6 and 7+.
    `[${bgLabel}][${fgLabel}]overlay=x='${xExpr}':y='${yExpr}':eval=frame:shortest=1${opts.clear ? ":format=auto" : ""}${fadeTail},tpad=stop_mode=clone:stop=1,fps=${den}/${num},trim=end_frame=${opts.frames},format=${outFmt}[${outLabel}]`,
  ];
}

/**
 * Composites overlay `[overLabel]` onto base `[baseLabel]` into `[outLabel]`, using either standard `overlay`
 * or alpha-preserving RGB `blend` + `alphamerge` + `overlay` when a non-normal `blendMode` is set.
 */
export function buildOverlayComposite(
  baseLabel: string,
  overLabel: string,
  outLabel: string,
  blendMode: string | null,
  suffix: string,
  tail = "",
): string[] {
  if (!blendMode) {
    return [`[${baseLabel}][${overLabel}]overlay=0:0:shortest=1${tail}[${outLabel}]`];
  }
  const b1 = `bm_b1_${suffix}`;
  const b2 = `bm_b2_${suffix}`;
  const o1 = `bm_o1_${suffix}`;
  const o2 = `bm_o2_${suffix}`;
  const oa = `bm_oa_${suffix}`;
  const bl = `bm_bl_${suffix}`;
  const ba = `bm_ba_${suffix}`;
  return [
    `[${baseLabel}]format=rgba,split[${b1}][${b2}]`,
    `[${overLabel}]format=rgba,split[${o1}][${o2}]`,
    `[${b1}][${o1}]blend=all_mode=${blendMode}:shortest=1[${bl}]`,
    `[${o2}]alphaextract[${oa}]`,
    `[${bl}][${oa}]alphamerge[${ba}]`,
    `[${b2}][${ba}]overlay=0:0:shortest=1:format=auto${tail}[${outLabel}]`,
  ];
}

/** One stretch of a speaker shot: from timeline frame `at`, `frames` long; `cut` is the B-roll cutaway over it, if any. */
export interface Piece {
  at: number;
  frames: number;
  cut?: Item;
}

/**
 * The stretches of one speaker shot: his picture where no cutaway lies over it, the cutaway's where one does. The
 * cutaways are V2 items in timeline order; one that starts before the shot or runs past it is cut to the shot.
 */
export function piecesOf(shot: Item, cutaways: Item[]): Piece[] {
  const end = shot.rec + shot.len;
  const out: Piece[] = [];
  let at = shot.rec;
  for (const c of cutaways) {
    const s = Math.max(c.rec, at);
    const e = Math.min(c.rec + c.len, end);
    if (e <= s) continue;
    if (s > at) out.push({ at, frames: s - at });
    out.push({ at: s, frames: e - s, cut: c });
    at = e;
  }
  if (at < end) out.push({ at, frames: end - at });
  return out;
}

/** Visible overlay stack for one timeline interval: optional opaque cutaway base plus PiP/alpha/FX layers above it (bottom-to-top). */
export interface OverlaySpan {
  rec: number;
  len: number;
  base?: Item;
  overs: Item[];
}

const clipSpeed = (it: Pick<RenderItem, "speed"> | undefined): number =>
  it && typeof it.speed === "number" && Number.isFinite(it.speed) && it.speed > 0 && it.speed !== 1 ? it.speed : 1;

/** The clips a draft's render draws or plays: V1..V9 unless hidden, A1..A9 unless muted; never one switched off. */
const played = (tl: Timeline): Item[] =>
  timelineTrackIds(tl.tracks).flatMap((t) => {
    const tr = tl.tracks[t];
    if (!tr || tr.mute || (t.startsWith("V") && t !== "V1" && tr.hidden)) return [];
    return tr.items.filter((i) => i.enabled !== false);
  });
/** Where a draft's render ends, in frames: with the last clip it draws or plays, as the editor's timeline does. */
const endOf = (tl: Timeline) => Math.max(0, ...played(tl).map((i) => i.rec + i.len));

/**
 * Build non-overlapping overlay stacks across visible V2..V9 tracks (skipping audio-only or missing-file items).
 * Walks top-down until the first truly opaque full-frame overlay (`isOpaqueFullFrame`), keeping all PiP, alpha,
 * faded, cropped, rotated, blended, keyed, or letterboxed overlays above it in ascending track order so FFmpeg
 * composites them faithfully over V1.
 */
export function overlaySpans(tl: Timeline, files: Record<string, string>): OverlaySpan[] {
  const tracks = trackIdsOf(tl.tracks, "V", true).filter((t) => !tl.tracks[t]?.hidden).reverse();
  const layers = tracks
    .map((t) =>
      (tl.tracks[t]?.items ?? [])
        .filter((it) => it.enabled !== false && it.len > 0 && !!tl.sources[it.src]?.w && !!files[it.src])
        .sort((a, b) => a.rec - b.rec),
    )
    .filter((l) => l.length > 0);
  if (!layers.length) return [];
  const edges = [...new Set(layers.flatMap((l) => l.flatMap((i) => [i.rec, i.rec + i.len])))].sort((a, b) => a - b);
  const out: OverlaySpan[] = [];
  for (let k = 0; k + 1 < edges.length; k++) {
    const a = edges[k]!;
    const b = edges[k + 1]!;
    let base: Item | undefined;
    const topDownOvers: Item[] = [];
    for (const layer of layers) {
      const hit = layer.find((i) => i.rec <= a && a < i.rec + i.len);
      if (!hit) continue;
      if (isOpaqueFullFrame(tl, hit as RenderItem)) {
        base = hit;
        break;
      }
      topDownOvers.push(hit);
    }
    if (!base && !topDownOvers.length) continue;
    const overs = topDownOvers.reverse();
    const prev = out.at(-1);
    if (prev && prev.rec + prev.len === a && prev.base === base && prev.overs.length === overs.length && prev.overs.every((o, i) => o === overs[i])) {
      prev.len += b - a;
      continue;
    }
    out.push({ rec: a, len: b - a, ...(base ? { base } : {}), overs });
  }
  return out;
}

/** Decoder args needed before `-i` to preserve alpha (FFmpeg's default native vp9 decoder drops alpha from WebM). */
export function alphaDecoderArgs(src: { alpha?: boolean } | undefined, file: string): string[] {
  return src?.alpha && file.toLowerCase().endsWith(".webm") ? ["-c:v", "libvpx-vp9"] : [];
}

const OVERLAY_FRAME_TIMEOUT_MS = 15_000;
const STILL_EXT = /\.(png|jpe?g|webp|gif|bmp|tiff?|avif|heic|heif)$/i;

/** Extracts one RGBA PNG frame from a local alpha overlay file (WebM VP9+alpha or RGBA image) scaled inside tile × tile. */
export function extractOverlayPng(
  file: string,
  inS: number,
  still: boolean,
  signal?: AbortSignal,
  deadline = Date.now() + OVERLAY_FRAME_TIMEOUT_MS,
  tile = 256,
): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted"));
  if (deadline - Date.now() <= 0) return Promise.reject(new Error("Timed out"));
  const isStill = still || STILL_EXT.test(file);
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    ...alphaDecoderArgs({ alpha: true }, file),
    ...(isStill ? [] : ["-ss", String(Math.max(0, inS))]),
    "-i",
    file,
    "-frames:v",
    "1",
    "-vf",
    `scale=${tile}:${tile}:force_original_aspect_ratio=decrease`,
    "-f",
    "image2pipe",
    "-vcodec",
    "png",
    "-pix_fmt",
    "rgba",
    "pipe:1",
  ];
  return ffmpegSlot(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Aborted"));
          return;
        }
        const remain = Math.min(OVERLAY_FRAME_TIMEOUT_MS, deadline - Date.now());
        if (remain <= 0) {
          reject(new Error("Timed out"));
          return;
        }
        const p = spawn(ffmpegCommand(), args);
        const out: Buffer[] = [];
        let err = "";
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          fn();
        };
        const kill = () => {
          try {
            p.kill("SIGKILL");
          } catch {
            /* already exited */
          }
        };
        const onAbort = () => {
          kill();
          finish(() => reject(new Error("Aborted")));
        };
        const timer = setTimeout(() => {
          kill();
          finish(() => reject(new Error(`ffmpeg overlay extract timed out after ${remain}ms`)));
        }, remain);
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
        p.stdout.on("data", (d: Buffer) => out.push(d));
        p.stderr.on("data", (d) => (err = (err + d.toString()).slice(-2000)));
        p.on("error", (e) => finish(() => reject(e)));
        p.on("close", (code) =>
          finish(() => {
            const buf = Buffer.concat(out);
            if (code === 0 && buf.length > 0) resolve(buf);
            else reject(new Error(err || `ffmpeg ${code}`));
          }),
        );
      }),
    true,
  );
}

function shotPieces(shot: Pick<RenderItem, "rec" | "len">, spans: OverlaySpan[]): { at: number; frames: number; base?: Item; overs: Item[] }[] {
  const end = shot.rec + shot.len;
  const out: { at: number; frames: number; base?: Item; overs: Item[] }[] = [];
  let at = shot.rec;
  for (const sp of spans) {
    const s = Math.max(sp.rec, at);
    const e = Math.min(sp.rec + sp.len, end);
    if (e <= s) continue;
    if (s > at) out.push({ at, frames: s - at, overs: [] });
    out.push({ at: s, frames: e - s, base: sp.base, overs: sp.overs });
    at = e;
  }
  if (at < end) out.push({ at, frames: end - at, overs: [] });
  return out;
}

/** One piece prepared for chunked FFmpeg rendering. */
export interface RenderPiece {
  v: RenderItem;
  a?: RenderItem;
  at: number;
  frames: number;
  base?: RenderItem;
  overs: RenderItem[];
  /** Extra frames appended to the end of this piece to overlap into the next piece's transition. */
  tailPad: number;
  /** Extra frames prepended before the start of this piece to overlap from the previous piece's transition. */
  headPad: number;
  /** Transition joining the previous piece into this piece (guaranteed to stay in the same chunk). */
  transFromPrev?: { type: TransType; len: number };
}

/** Splits `pieces` into bounded chunks (`maxClips` pieces and `maxInputs` FFmpeg inputs), keeping transition pairs together. */
export function planRenderChunks<T extends { overs: unknown[]; transFromPrev?: unknown }>(
  pieces: T[],
  maxClips = CHUNK_CLIPS,
  maxInputs = CHUNK_MAX_INPUTS,
): T[][] {
  const chunks: T[][] = [];
  let cur: T[] = [];
  let curInputs = 0;
  for (const p of pieces) {
    const needInputs = 2 + p.overs.length;
    const mustKeepWithPrev = !!p.transFromPrev && cur.length > 0;
    if (cur.length > 0 && !mustKeepWithPrev && (cur.length >= maxClips || curInputs + needInputs > maxInputs)) {
      chunks.push(cur);
      cur = [];
      curInputs = 0;
    }
    cur.push(p);
    curInputs += needInputs;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

function xfadeName(type: TransType): string {
  if (type === "dip_black") return "fadeblack";
  if (type === "dip_white") return "fadewhite";
  return "fade";
}

function transSplit(tr: EdjTrans): { pre: number; post: number } {
  const len = Math.max(1, Math.round(tr.len));
  if (tr.at === "start") return { pre: 0, post: len };
  if (tr.at === "end") return { pre: len, post: 0 };
  const pre = Math.floor(len / 2);
  return { pre, post: len - pre };
}

export type PreviewWindow = {
  cache?: string | null;
  start: number;
  end: number;
  segments: { start: number; end: number; reused: boolean }[];
};

let tool: Promise<string> | null = null;
/** The encoder's version line: a cached segment another build made is not reused (segcache.ts). */
export const toolVersion = () => (tool ??= promisify(execFile)(ffmpegCommand(), ["-version"]).then((r) => r.stdout.split("\n", 1)[0] ?? "", () => ""));

/**
 * Renders the speaker track V1 with its voice from A1, and overlays (V2..V9) laid over it, into `out` (.mp4),
 * to where the last clip on any track ends. Adjacent pieces batch into chunked FFmpeg filter graphs using
 * compressed lossless ALAC audio in `.mov` chunks (1-second scrub GOP, 90 kHz timescale), then concat-copied
 * with A2..A9 / unlinked A1 mixed and levelled to -14 LUFS.
 */
export async function renderPreview(
  tl: Timeline,
  files: Record<string, string>,
  out: string,
  signal?: AbortSignal,
  grade?: Cdl,
  opts?: { writeSig?: boolean; window?: PreviewWindow },
): Promise<void> {
  const window = opts?.window;
  const writeSig = !window && opts?.writeSig !== false;
  if (window && window.cache === undefined) window.cache = segDir();
  tl = await withHdr(tl, files);
  // a planned edit's shots have speeds, effects and texts, and a song under them (plan-render.ts)
  if (tl.plan) {
    await renderPlanPreview(tl, files, out, signal, grade, window);
    await keepUpright(out);
    if (writeSig) await writeSigAtomic(sigPathFor(out), timelineSignature(tl, { grade: grade ?? null }));
    return;
  }
  const [num, den] = frameDuration(tl.fps);
  const secs = (frames: number) => ((frames * num) / den).toFixed(6);
  const parts = `${out}.parts`;
  await rm(parts, { recursive: true, force: true });
  await mkdir(parts, { recursive: true });
  // on the person's Mac a chunk that did not change comes from the segment cache (segcache.ts)
  const cache = window ? window.cache : segDir();
  const seen = new Map<string, string>();
  const version = cache ? await toolVersion() : "";
  try {
    const list: string[] = [];
    // a clip switched off is not there; a hidden B-roll track and a muted voice track neither
    const inWindow = (it: Pick<Item, "rec" | "len">) => !window || (it.rec < window.end && it.rec + it.len > window.start);
    const on = (it: Item) => it.enabled !== false;
    const shots = tl.tracks.V1.items.filter(on).sort((a, b) => a.rec - b.rec) as RenderItem[];
    const overlays = overlaySpans(tl, files);
    // his voice goes with his shot where it lies exactly under it; any other clip on A1 (unlinked, or slid or trimmed
    // apart from its picture: an L or a J cut) is mixed in at its own place, as the music is
    const { silent, hasAudioAt, looseVoices } = await audioAvailability(tl, files, signal);
    const a1 = tl.tracks.A1.mute ? [] : tl.tracks.A1.items.filter((x) => on(x) && !silent.has(x.src));
    const voiceOf = (v: Pick<RenderItem, "src" | "link" | "rec" | "len">) => (v.src && v.link ? a1.find((x) => x.link === v.link && x.rec === v.rec && x.len === v.len) : undefined);
    const under = new Set(shots.map(voiceOf));
    // a gap on V1 (a clip taken out or switched off) is black under silence, with any cutaway over it, as the editor
    // plays it; so is what a cutaway or a sound runs on for past the last shot
    const spans: RenderItem[] = [];
    const gapTo = (f: number) => {
      const at = spans.length ? spans.at(-1)!.rec + spans.at(-1)!.len : 0;
      if (f > at) spans.push({ src: "", in: 0, len: f - at, rec: at });
    };
    for (const v of shots) {
      gapTo(v.rec);
      spans.push(v);
    }
    gapTo(endOf(tl));

    let heard = false;
    const allPieces: RenderPiece[] = [];
    for (const v of spans) {
      const a = voiceOf(v);
      for (const p of shotPieces(v, overlays)) {
        allPieces.push({
          v,
          a,
          at: p.at,
          frames: p.frames,
          base: p.base as RenderItem | undefined,
          overs: p.overs as RenderItem[],
          tailPad: 0,
          headPad: 0,
        });
      }
    }
    if (!allPieces.length) throw new Error("The draft has no clip switched on");

    // Wire V1 transitions (`Item.trans`) between abutting pieces of adjacent V1 shots
    for (let i = 1; i < allPieces.length; i++) {
      const prev = allPieces[i - 1]!;
      const curr = allPieces[i]!;
      const tr = curr.v.trans;
      if (!tr || tr.len < 1) continue;
      if (!prev.v.src || !curr.v.src || prev.v === curr.v) continue;
      if (curr.at !== curr.v.rec || prev.at + prev.frames !== curr.at) continue;
      const { pre: rawPre, post: rawPost } = transSplit(tr);
      const maxPre = Math.max(0, prev.frames - 1 - prev.headPad);
      const maxPost = Math.max(0, curr.frames - 1);
      const pre = Math.min(rawPre, maxPre);
      const post = Math.min(rawPost, maxPost);
      const tLen = pre + post;
      if (tLen < 1) continue;
      prev.tailPad = post;
      curr.headPad = pre;
      curr.transFromPrev = { type: tr.type, len: tLen };
    }

    const inputArgs = (file: string, atSec: number, still: boolean, src?: TimelineSource) => [
      ...alphaDecoderArgs(src, file),
      ...(still ? ["-i", file] : ["-ss", Math.max(0, atSec).toFixed(6), "-i", file]),
    ];

    const gop = Math.max(12, Math.round((tl.fps || 30) / 2));
    // When the local segment cache is active, cache each piece individually (transition pairs still stay together via transFromPrev)
    // so editing one shot reuses every unchanged shot's cached segment; non-cached renders batch up to CHUNK_CLIPS pieces per pass.
    const chunks = planRenderChunks(allPieces, cache || window ? 1 : CHUNK_CLIPS);
    const { w: PW, h: PH } = previewSize(tl);
    // Keep words on their own source clip so moving, repeating or restoring a take retimes them.
    const spoken = a1.flatMap(item => (!item.captionSource || item.captionSource === item.src) && Array.isArray(item.captionWords) ?
      timelineWords({ ...tl, tracks: { ...tl.tracks, A1: { ...tl.tracks.A1, items: [item] } } }, { [item.src]: item.captionWords }) : []);
    const cues = spoken.length ? (await import("./film-credits")).groupTimelineWords(spoken, { maxChars: 22, maxDurationS: 2 }) : [];
    const font = cues.length ? filterEscape(path.join(requireFontsDir(), "Inter-Bold.ttf")) : "";

    for (const chunk of chunks) {
      if (signal?.aborted) throw new Error("Stopped");
      // Keep clip-relative clocks for source seeks, fades and keyframes. A transition needs
      // both sides at their original lengths, so trim that group after compositing.
      const first = chunk[0]!;
      const last = chunk.at(-1)!;
      const start = Math.max(first.at, window?.start ?? first.at);
      const end = Math.min(last.at + last.frames, window?.end ?? Infinity);
      if (window && end <= start) continue;
      if (window && chunk.length === 1) {
        first.at = start;
        first.frames = end - start;
      }
      const cmdInputs: string[] = [];
      const cacheFiles: string[] = [];
      const chains: string[] = [];
      let nextIn = 0;

      const addInput = (args: string[], file?: string): number => {
        const idx = nextIn++;
        cmdInputs.push(...args);
        if (file) cacheFiles.push(file);
        return idx;
      };

      const pieceRenderedFrames: number[] = [];
      for (let pi = 0; pi < chunk.length; pi++) {
        const p = chunk[pi]!;
        const v = p.v;
        let a = p.a;
        const vs = v.src ? tl.sources[v.src]! : { fps: tl.fps, w: 0 };
        const vSpeed = clipSpeed(v);
        const aSpeed = a && typeof a.speed === "number" && Number.isFinite(a.speed) && a.speed > 0 ? a.speed : vSpeed;
        const effAt = p.at - p.headPad;
        const effFrames = p.frames + p.headPad + p.tailPad;
        pieceRenderedFrames.push(effFrames);

        const off = ((effAt - v.rec) / tl.fps) * vSpeed;
        const aOff = ((effAt - v.rec) / tl.fps) * aSpeed;

        // 1. Base picture input + filter chain -> [b0_{pi}] (or [pv{pi}] if no overlays)
        const c = p.base;
        const cStill = !!c && isStillSource(tl.sources[c.src]);
        const cSpeed = clipSpeed(c);
        const cOff = c ? ((effAt - c.rec) / tl.fps) * cSpeed : 0;
        const vStill = isStillSource(vs);
        // Hold the last frame after fps normalization if a source hits EOF before effFrames (VFR rounding, transition tail, or over-length clip); downstream trim stops it.
        const tailHold = `tpad=stop_mode=clone:stop=${effFrames}`;

        const baseTarget = p.overs.length ? `b_${pi}_0` : `pv${pi}`;
        if (c) {
          const cSrc = tl.sources[c.src]!;
          const cInIdx = addInput(inputArgs(files[c.src]!, cStill ? 0 : c.in / cSrc.fps + cOff, cStill, cSrc), files[c.src]!);
          const cPrep = cStill || c.freeze ? "trim=end_frame=1,tpad=stop=-1:stop_mode=clone" : cSpeed !== 1 ? `setpts=(PTS-STARTPTS)/${cSpeed}` : "setpts=PTS-STARTPTS";
          if (hasDynamicSpatialKeys(c)) {
            chains.push(
              ...buildVisualChain(`${cInIdx}:v`, baseTarget, tl, c, {
                prep: cPrep,
                frames: effFrames,
                from: cOff,
                speed: cSpeed,
                clear: false,
                prefix: `c${pi}`,
              }),
            );
          } else {
            chains.push(
              `[${cInIdx}:v]${cPrep},${shotFilter(tl, c, undefined, undefined, cOff, false, cSpeed, `c${pi}_`)},${tailHold},trim=end_frame=${effFrames},format=yuv420p[${baseTarget}]`,
            );
          }
        } else if (vs.w > 0) {
          const vInIdx = addInput(inputArgs(files[v.src]!, vStill ? 0 : v.in / vs.fps + (v.freeze ? 0 : off), vStill, tl.sources[v.src]), files[v.src]!);
          const vPrep = v.freeze || vStill ? "trim=end_frame=1,tpad=stop=-1:stop_mode=clone" : vSpeed !== 1 ? `setpts=(PTS-STARTPTS)/${vSpeed}` : "setpts=PTS-STARTPTS";
          // Skip clip fade on an edge taken over by a transition (picture.ts: a transition replaces the fade on its edge)
          const fadeItem: Pick<Item, "len" | "fade_in" | "fade_out"> = {
            len: v.len,
            fade_in: p.transFromPrev ? 0 : v.fade_in,
            fade_out: p.tailPad > 0 ? 0 : v.fade_out,
          };
          const vKeyed = hasDynamicSpatialKeys(v);
          const vFades = fadeFilter(fadeItem, effAt - v.rec, effFrames, tl.fps, false, false, { omitTrailingFps: vKeyed });
          if (vKeyed) {
            chains.push(
              ...buildVisualChain(`${vInIdx}:v`, baseTarget, tl, v, {
                prep: vPrep,
                frames: effFrames,
                from: off,
                speed: vSpeed,
                clear: false,
                grade,
                prefix: `v${pi}`,
                fadeArgs: vFades,
              }),
            );
          } else {
            chains.push(
              `[${vInIdx}:v]${[vPrep, shotFilter(tl, v, grade, undefined, off, false, vSpeed, `v${pi}_`), tailHold, ...vFades, `trim=end_frame=${effFrames}`, "format=yuv420p"].join(",")}[${baseTarget}]`,
            );
          }
        } else {
          const blkIdx = addInput(["-f", "lavfi", "-i", `color=c=black:s=${PW}x${PH}:r=${den}/${num}`]);
          chains.push(`[${blkIdx}:v]trim=end_frame=${effFrames},format=yuv420p[${baseTarget}]`);
        }

        // 2. Voice input + filter chain -> [pa{pi}]
        const aSrc = a ? tl.sources[a.src]! : undefined;
        // apad needs an input frame. A seek past the last audio sample leaves the filter graph empty.
        const audioStart = a ? Math.max(0, a.in / aSrc!.fps + aOff) : 0;
        if (a && !(await hasAudioAt(a.src, audioStart))) a = undefined;
        // A transition group may start before the requested range and be trimmed after compositing.
        if (a && !heard && effAt < end && effAt + effFrames > start) {
          heard = start <= effAt || await hasAudioAt(a.src, audioStart + ((start - effAt) / tl.fps) * aSpeed);
        }
        const aInIdx = a
          ? addInput(["-ss", audioStart.toFixed(6), "-i", files[a.src]!], files[a.src]!)
          : addInput(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]);
        const aStartSf = a ? a.in + aOff * aSrc!.fps : 0;
        const aGain = a ? gainFilter(a, aStartSf, aSrc!.fps * aSpeed, effFrames / tl.fps) : null;
        const aFadeItem: Pick<Item, "len" | "fade_in" | "fade_out"> | undefined = a
          ? { len: a.len, fade_in: p.transFromPrev ? 0 : a.fade_in, fade_out: p.tailPad > 0 ? 0 : a.fade_out }
          : undefined;
        const voiceAf = a
          ? [
              ...(aSpeed !== 1 ? atempo(aSpeed) : []),
              ...(aGain ? [aGain] : []),
              ...fadeFilter(aFadeItem!, effAt - a.rec, effFrames, tl.fps, true),
            ]
          : [];
        const aDur = secs(effFrames);
        chains.push(
          `[${aInIdx}:a:0]${["asetpts=PTS-STARTPTS", ...voiceAf, "aresample=48000", "aformat=channel_layouts=stereo", `apad=whole_dur=${aDur}`, `atrim=0:${aDur}`, "asetpts=PTS-STARTPTS"].join(",")}[pa${pi}]`,
        );

        // 3. Overlay stack V2..V9 (bottom-to-top) -> [pv{pi}]
        if (p.overs.length) {
          for (let oi = 0; oi < p.overs.length; oi++) {
            const over = p.overs[oi]!;
            const overSrc = tl.sources[over.src]!;
            const overStill = isStillSource(overSrc);
            const overSpeed = clipSpeed(over);
            const overOff = ((effAt - over.rec) / tl.fps) * overSpeed;
            const oInIdx = addInput(inputArgs(files[over.src]!, overStill ? 0 : over.in / overSrc.fps + overOff, overStill, overSrc), files[over.src]!);
            const overPrep = overStill || over.freeze
              ? "trim=end_frame=1,tpad=stop=-1:stop_mode=clone"
              : overSpeed !== 1
                ? `setpts=(PTS-STARTPTS)/${overSpeed}`
                : "setpts=PTS-STARTPTS";
            const overKeyed = hasDynamicSpatialKeys(over);
            const overFades = fadeFilter(over, effAt - over.rec, effFrames, tl.fps, false, true, { omitTrailingFps: overKeyed });
            const oLabel = `o_${pi}_${oi}`;
            if (overKeyed) {
              chains.push(
                ...buildVisualChain(`${oInIdx}:v`, oLabel, tl, over, {
                  prep: overPrep,
                  frames: effFrames,
                  from: overOff,
                  speed: overSpeed,
                  clear: true,
                  prefix: `o${pi}_${oi}`,
                  fadeArgs: overFades,
                }),
              );
            } else {
              chains.push(
                `[${oInIdx}:v]${[overPrep, shotFilter(tl, over, undefined, undefined, overOff, true, overSpeed, `o${pi}_${oi}_`), tailHold, ...overFades, `trim=end_frame=${effFrames}`, "format=yuva420p"].join(",")}[${oLabel}]`,
              );
            }
            const isLast = oi === p.overs.length - 1;
            const outLbl = isLast ? `pv${pi}` : `b_${pi}_${oi + 1}`;
            const tail = isLast ? `,tpad=stop_mode=clone:stop=1,fps=${den}/${num},trim=end_frame=${effFrames},format=yuv420p` : "";
            chains.push(...buildOverlayComposite(`b_${pi}_${oi}`, oLabel, outLbl, normalizeBlendMode(over.blend_mode), `${pi}_${oi}`, tail));
          }
        }
      }

      // 4. Join pieces inside the chunk via concat / xfade + acrossfade
      const hasTrans = chunk.some((p) => !!p.transFromPrev);
      let finalV = "pv0";
      let finalA = "pa0";
      let chunkFrames = 0;
      if (chunk.length === 1) {
        chunkFrames = pieceRenderedFrames[0]!;
      } else if (!hasTrans) {
        chunkFrames = pieceRenderedFrames.reduce((s, n) => s + n, 0);
        chains.push(`${chunk.map((_, i) => `[pv${i}]`).join("")}concat=n=${chunk.length}:v=1:a=0,fps=${den}/${num}[cv]`);
        chains.push(`${chunk.map((_, i) => `[pa${i}]`).join("")}concat=n=${chunk.length}:v=0:a=1[ca]`);
        finalV = "cv";
        finalA = "ca";
      } else {
        let curV = "pv0";
        let curA = "pa0";
        let acc = pieceRenderedFrames[0]!;
        for (let i = 1; i < chunk.length; i++) {
          const tr = chunk[i]!.transFromPrev;
          const nextV = `xv${i}`;
          const nextA = `xa${i}`;
          if (tr) {
            const offset = Math.max(0, acc - tr.len);
            chains.push(`[${curV}][pv${i}]xfade=transition=${xfadeName(tr.type)}:duration=${secs(tr.len)}:offset=${secs(offset)},fps=${den}/${num}[${nextV}]`);
            chains.push(`[${curA}][pa${i}]acrossfade=d=${secs(tr.len)}:c1=qsin:c2=qsin[${nextA}]`);
            acc = acc + pieceRenderedFrames[i]! - tr.len;
          } else {
            chains.push(`[${curV}][pv${i}]concat=n=2:v=1:a=0,fps=${den}/${num}[${nextV}]`);
            chains.push(`[${curA}][pa${i}]concat=n=2:v=0:a=1[${nextA}]`);
            acc += pieceRenderedFrames[i]!;
          }
          curV = nextV;
          curA = nextA;
        }
        finalV = curV;
        finalA = curA;
        chunkFrames = acc;
      }

      if (window && (first.at < start || end - start < chunkFrames)) {
        const skip = start - first.at;
        chunkFrames = end - start;
        chains.push(`[${finalV}]trim=start_frame=${skip}:end_frame=${skip + chunkFrames},setpts=PTS-STARTPTS[rangeV]`);
        chains.push(`[${finalA}]atrim=start=${secs(skip)}:end=${secs(skip + chunkFrames)},asetpts=PTS-STARTPTS[rangeA]`);
        finalV = "rangeV";
        finalA = "rangeA";
      }
      const captions: string[] = [];
      const offset = Number(secs(start));
      for (const cue of cues) {
        if (cue.end <= offset || cue.start >= Number(secs(end))) continue;
        const hash = createHash("sha256").update(cue.text).digest("hex");
        const file = path.join(parts, hash + ".txt");
        await writeFile(file, cue.text);
        const size = Math.max(1, Math.round(Math.min(PH * 0.055, PW * 0.8 / Math.max(10, cue.text.length * 0.62))));
        captions.push(`drawtext=fontfile='${font}':textfile='${filterEscape(file)}':expansion=none:fontsize=${size}:fontcolor=white:borderw=${Math.max(1, Math.round(size / 14))}:bordercolor=black:x=(w-tw)/2:y=h*0.78-th/2:enable='gte(t,${cue.start - offset})*lt(t,${cue.end - offset})'`);
      }
      if (captions.length) {
        chains.push(`[${finalV}]${captions.join(",")}[captioned]`);
        finalV = "captioned";
      }
      // every draft is normal (bt709) video: its first clip's label would otherwise stand for the whole file
      chains.push(`[${finalV}]setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709,${NO_TURN_TAG}[vout]`);
      const graph = chains.join(";");
      const outputArgs = [
        "-map", "[vout]", "-map", `[${finalA}]`,
        "-frames:v", String(chunkFrames), "-t", secs(chunkFrames),
        "-fps_mode", "cfr", "-video_track_timescale", "90000",
        "-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-crf", "23",
        "-maxrate", "6M", "-bufsize", "12M",
        "-g", String(gop),
        "-keyint_min", String(gop),
        "-sc_threshold", "0",
        "-c:a", "pcm_s16le",
      ];
      // Hash the whole graph as before, but keep long caption lists off the command line.
      const args = [...cmdInputs, "-filter_complex", graph, ...outputArgs];
      const renderSegment = async (output: string) => {
        if (!captions.length) return ffmpeg([...args, "-f", "mov", output]);
        const script = path.join(parts, "captions.ffgraph");
        await writeFile(script, graph);
        const run = (option: string) => ffmpeg([...cmdInputs, option, script, ...outputArgs, "-f", "mov", output]);
        try {
          await run("-/filter_complex");
        } catch (error) {
          // Older FFmpeg versions only support the original script option.
          if (!String(error).includes("Unrecognized option '/filter_complex'")) throw error;
          await run("-filter_complex_script");
        }
      };
      let reused = !!cache;
      const seg = cache
        ? await cachedSegment(cache, args, cacheFiles, seen, (o) => { reused = false; return renderSegment(o); }, version)
        : path.join(parts, `${String(list.length).padStart(4, "0")}.mov`);
      if (!cache) await renderSegment(seg);
      window?.segments.push({ start, end, reused });
      list.push(`file '${seg.replace(/'/g, "'\\''")}'`);
    }

    const listFile = path.join(parts, "list.txt");
    await writeFile(listFile, list.join("\n"));
    // Calibrate the full A1 voice bus (both V1-linked clips in listFile and unlinked/L/J-cut A1 clips)
    // to -16 LUFS BEFORE mixing A2 music & A3..A9 SFX so SFX hits never pump voice and separate voice tracks
    // are never left unnormalized against music.
    const looseA1 = await looseVoices(a1.filter((it) => !under.has(it) && inWindow(it)), window?.start);
    const mixOptions = { tempDir: parts, durationS: window ? Number(secs(window.end - window.start)) : previewSeconds(tl), signal, fromFrame: window?.start };
    const nonA1Tracks = trackIdsOf(tl.tracks, "A", true);
    const hasVoice = heard || looseA1.size > 0;
    let voiceBusWav: string | null = null;
    if (looseA1.size > 0) {
      const a1Mix = await renderChunkedSfxMix(
        tl,
        files,
        1,
        "[0:a]",
        ["A1"],
        (it) => looseA1.has(it),
        mixOptions,
      );
      if (a1Mix) {
        voiceBusWav = await renderVoiceBusWav(listFile, a1Mix, path.join(parts, "voice-bus.wav"), signal);
      }
    }
    const voiceLufs = voiceBusWav
      ? await measureAudioFileLufs(voiceBusWav, signal)
      : heard
        ? await measureConcatVoiceLufs(listFile, signal)
        : null;
    const voiceGainDb = voiceBusGainDb(voiceLufs, undefined, { respectAttenuation: hasIntentionalVoiceAttenuation(tl) });
    const voiceInput = voiceBusWav ? "[1:a]" : "[0:a]";
    const { bed, pre: voicePre } = voiceBusPreFilter(hasVoice, voiceGainDb, voiceInput);
    const sfx = await renderChunkedSfxMix(
      tl,
      files,
      voiceBusWav ? 2 : 1,
      bed,
      nonA1Tracks,
      (it) => inWindow(it) && !silent.has(it.src),
      mixOptions,
    );
    const postMixGainDb = !hasVoice && sfx && hasActiveMusicBed(tl) ? voiceBusGainDb(await measureMixedLufs(listFile, sfx)) : 0;
    const master = masterAudioChain({ heard: hasVoice, voicePre, sfxFilter: sfx?.filter ?? null, postMixGainDb, voiceInput });
    await ffmpegTo(out, [
      "-f", "concat", "-safe", "0", "-i", listFile,
      ...(voiceBusWav ? ["-i", voiceBusWav] : []),
      ...(sfx?.inputs ?? []),
      ...(master.afOnly && !voiceBusWav
        ? ["-af", master.afOnly]
        : ["-filter_complex", master.filter, "-map", "0:v", "-map", "[a]"]),
      "-c:v", "copy", "-ar", "48000",
      "-c:a", "aac", "-b:a", "192k",
      "-movflags", "+faststart",
    ]);
    await keepUpright(out);
    if (writeSig) await writeSigAtomic(sigPathFor(out), timelineSignature(tl, { grade: grade ?? null }));
    if (cache) await trimSegments(cache).catch((e) => console.warn(`[editor] segment cache: ${e}`));
  } finally {
    await rm(parts, { recursive: true, force: true });
  }
}

/** Said when a plug-in step would be handed a proxy: it rewrites footage, and its copies take the originals' place. */
export const onlyProxy = (title: string) => `Post-processing can't run here: this server has only the proxy of ${title}, not the original`;

/**
 * Local files for a timeline's sources (a bucket library's are downloaded into the library's cache once). With `editId`
 * the edit's own clips (a card, TimelineSource.file) are in the answer too; without it they are left out. With `proxies`
 * a source whose original is not on this server is its proxy (a render for Review); post-processing reads originals
 * only, as its copies take the originals' place in the exports: a source whose original is gone (a library that keeps
 * only proxies, worker.ts dropOriginal, where the source is the proxy) is refused (onlyProxy), never handed over as one.
 */
export async function localFiles(tl: Timeline, editId?: string, proxies = false): Promise<Record<string, string>> {
  const q = libraryDb().prepare(
    `SELECT v.source_key, a.title, d.storage_key AS proxy FROM asset_versions v JOIN assets a ON a.id = v.asset_id
     LEFT JOIN derivatives d ON d.version_id = v.id AND d.kind = 'proxy' WHERE v.id = ?`,
  );
  const out: Record<string, string> = {};
  for (const id of Object.keys(tl.sources)) {
    const s = tl.sources[id]!;
    if (isLocalSource(s)) throw new Error("Process and ingest local clips to Media Library before rendering");
    const own = s.file;
    if (own) {
      if (editId) out[id] = safeEditFile(editId, own);
      continue;
    }
    // on a computer: the file the worker resolved; post takes only an original already on it (WorkFile.original)
    if (onComputer.on) {
      const f = onComputer.pkg!.files.find((x) => x.id === id);
      if (!proxies && !f?.original) throw new Error(onlyProxy(f?.title ?? id));
      out[id] = pathOf(id);
      continue;
    }
    // a file marked Blur faces is read as its blurred render (the editor source rule, db.ts playOf)
    const play = playOf(id);
    const row = q.get(play) as { source_key: string; title: string; proxy: string | null } | undefined;
    if (!row) throw new Error("Some footage was not found in the Media Library");
    if (!proxies && row.source_key === row.proxy) throw new Error(onlyProxy(row.title));
    out[id] = await (proxies ? readable(play, row.source_key) : blobs.localCopy(row.source_key));
  }
  return out;
}

const DRAFT_VARIANT = /^(|[vms][1-9]\d?)$/;
const validVariant = (variant: string): string => {
  if (!DRAFT_VARIANT.test(variant)) throw new Error(`Invalid draft variant: ${variant}`);
  return variant;
};

/** Where a version's preview is rendered, before Review takes it. */
export const previewFile = (editId: string, variant: string) => path.join(editDir(editId), "previews", `${validVariant(variant)}.mp4`);

/** Sibling signature file written atomically alongside `preview.mp4` (`<variant>.sig`). */
export const previewSigPath = (editId: string, variant: string) => path.join(editDir(editId), "previews", `${validVariant(variant)}.sig`);

const sigPathFor = (mp4Path: string): string => (/\.mp4$/i.test(mp4Path) ? mp4Path.replace(/\.mp4$/i, ".sig") : `${mp4Path}.sig`);

async function writeSigAtomic(sigPath: string, sig: string): Promise<void> {
  await mkdir(path.dirname(sigPath), { recursive: true });
  const tmp = `${sigPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${sig}\n`, "utf8");
    await rename(tmp, sigPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function canonicalValue(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") return Object.is(val, -0) ? 0 : val;
  if (typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map((v) => canonicalValue(v));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(val as Record<string, unknown>).sort()) {
    const v = (val as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = canonicalValue(v);
  }
  return out;
}

export interface TimelineSignatureOptions {
  /** Resolved ASC CDL colour grade applied during render, if any. */
  grade?: Cdl | null;
  /** Bundle grade name from `edit.bundle.grade` (omitted / null when `"none"`). */
  bundleGrade?: string | null;
  /** Active voice-mix stem descriptor applied via `withMix`, if any. */
  mix?: { voice?: string; key?: string } | null;
}

/**
 * Deterministic SHA-256 hex digest of a timeline's render-relevant state: canvas (`width`, `height`, `fps`),
 * source identities/revisions, track mute/hidden flags, each item's timing, source, sound link, framing
 * (`zoom`, `pan`, `tilt`, `crop`, `fit`, `frame`, `focus`, `path`, `rot`, `flip`, `keys`), grade, opacity, mute,
 * plus optional edit colour grade (`grade` / `bundleGrade`) and voice mix stem signature (`mix`).
 */
export function timelineSignature(tl: Timeline, opts?: TimelineSignatureOptions): string {
  const tracks = timelineTrackIds(tl.tracks).map((tid) => {
    const tr = tl.tracks[tid];
    const items = [...(tr?.items ?? [])]
      .sort((a, b) => a.rec - b.rec || a.len - b.len || a.src.localeCompare(b.src) || a.in - b.in)
      .map((raw) => {
        const it = raw as RenderItem & { fit?: unknown; mute?: unknown };
        return {
          src: it.src,
          in: it.in,
          len: it.len,
          rec: it.rec,
          link: it.link ?? null,
          ...(it.captionWords ? { captionSource: it.captionSource, captionWords: it.captionWords } : {}),
          enabled: it.enabled !== false,
          freeze: Boolean(it.freeze),
          speed: typeof it.speed === "number" && Number.isFinite(it.speed) && it.speed > 0 ? it.speed : 1,
          ramp: it.ramp ?? null,
          zoom: it.zoom ?? 1,
          pan: it.pan ?? 0,
          tilt: it.tilt ?? 0,
          rot: it.rot ?? 0,
          flip: it.flip ?? "",
          crop: it.crop ?? null,
          fit: it.fit ?? null,
          frame: it.frame ?? null,
          focus: it.focus ?? null,
          path: it.path ?? null,
          split: it.split ?? null,
          fx: it.fx ?? null,
          enter: it.enter ?? null,
          grade: it.grade ?? null,
          opacity: it.opacity ?? 1,
          blend_mode: it.blend_mode ?? null,
          fade_in: it.fade_in ?? 0,
          fade_out: it.fade_out ?? 0,
          trans: it.trans ?? null,
          keys: it.keys ?? null,
          mute: Boolean(it.mute),
          gainDb: it.gainDb ?? it.gain_db ?? 0,
          norm_db: it.norm_db ?? 0,
        };
      });
    return {
      id: tid,
      hidden: Boolean(tr?.hidden),
      mute: Boolean(tr?.mute),
      items,
    };
  });

  const sources = Object.keys(tl.sources ?? {})
    .sort()
    .map((id) => {
      const s = tl.sources[id]!;
      return {
        id,
        versionId: s.versionId ?? id,
        file: s.file ?? null,
        local: Boolean(s.local),
        localPath: s.localPath ?? null,
        alpha: Boolean(s.alpha),
        rev: s.rev ?? 0,
        w: s.w ?? 0,
        h: s.h ?? 0,
        fps: s.fps ?? 0,
        dur: s.dur ?? 0,
        mediaKind: s.mediaKind ?? null,
        sound: s.sound ?? true,
      };
    });

  const normBundleGrade = opts?.bundleGrade && opts.bundleGrade !== "none" ? opts.bundleGrade : null;
  const normMix = opts?.mix && (opts.mix.voice || opts.mix.key) ? { voice: opts.mix.voice ?? null, key: opts.mix.key ?? null } : null;
  const payload = {
    v: 2,
    width: tl.width,
    height: tl.height,
    fps: tl.fps,
    sources,
    tracks,
    plan: tl.plan ?? null,
    processing: tl.processing ?? null,
    grade: opts?.grade ?? null,
    bundleGrade: normBundleGrade,
    mix: normMix,
  };
  return createHash("sha256").update(JSON.stringify(canonicalValue(payload))).digest("hex");
}

/** What a cut honestly is (SPEC "Honest marks"): every picture in it a blurred render, or some of it as filmed. */
export type CutMark = "blurred" | "asFilmed";

/**
 * Computes the informational mark (`blurred` vs `asFilmed`) for one cut of an edit and triggers background Face Blur
 * (`library.version.blur`) for any source marked Blur faces that does not have a blurred render yet.
 *
 * Face blur is strictly background-only and NEVER blocks rendering, packaging, uploading, or publishing to Review:
 * it is the user's choice when to check and publish. Sources with a blurred render are preferred via `playOf`; any
 * source without one plays as filmed and the cut is marked `asFilmed`.
 */
export function editLeaves(editId: string, variant: string): { ok: true; mark: CutMark } {
  const db = libraryDb();
  const waiting = jobFiles({ version_id: `${editId}:${variant}` }).filter((r) => {
    const f = fileBlur(r.id);
    return f?.blur === "yes" && !f.blurredVersionId;
  });
  if (waiting.length) {
    const of = db.prepare("SELECT a.library_id, a.created_by FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?");
    for (const r of waiting) {
      const a = of.get(r.id) as { library_id: string; created_by: string } | undefined;
      if (a) emitEvent("library.version.blur", { libraryId: a.library_id, versionId: r.id, owner: a.created_by });
    }
  }
  const tl = readDraft(editId, variant)?.timeline.sources;
  const e = readEdit(editId);
  const ids = tl ? Object.keys(tl) : [...(e?.sources ?? []), ...(typeof e?.song === "string" ? [e.song] : [])];
  const soundOf = db.prepare(`SELECT ${SOUND_ONLY_SQL} AS sound FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?`);
  let pictures = 0;
  let asFilmed = false;
  for (const id of ids) {
    if (isLocalSource(tl?.[id])) continue;
    const own = tl?.[id]?.file;
    // a sound has no picture: an own file by its name (a voice take the editor made), a Library one by what was read in it
    const row = own ? null : (soundOf.get(id) as { sound: number } | undefined);
    if (own ? kindOf(own) === "audio" : row?.sound) continue;
    pictures++;
    // the edit's own file, or one the Library no longer has: as filmed
    if (own || !row || !isBlurred(playOf(id))) asFilmed = true;
  }
  return { ok: true, mark: pictures > 0 && !asFilmed ? "blurred" : "asFilmed" };
}

/**
 * The preview step (one version): render, then into Review as the next version of the draft's Review video. A planned
 * cut the AI made waits for its look (critique.ts), which files it.
 */
/**
 * A step of version `variant` starts (editor/worker.ts runStep on the server, work/package.ts for a computer): what its
 * pictures are made of now. Once any step of it started with something as filmed it stays so: a copy made then (a post
 * step's, a render's) may be in the cut, whatever its sources are switched to later.
 */
export function markStart(editId: string, variant: string, mark: CutMark): void {
  libraryDb()
    .prepare(
      `INSERT INTO render_marks (edit_id, variant, mark) VALUES (?, ?, ?)
       ON CONFLICT (edit_id, variant) DO UPDATE SET mark = CASE WHEN render_marks.mark = 'asFilmed' THEN 'asFilmed' ELSE excluded.mark END`,
    )
    .run(editId, variant, mark);
}

/** The mark a cut is filed with: blurred only when its steps started blurred and it still is (no start known: as filmed). */
/**
 * Whose faces a cut shows as filmed, for the assistant (editor_view): each Library picture on the timeline that plays
 * unblurred, with why (kept as filmed, or marked Blur faces and its copy not made yet), and whether a plug-in that
 * makes the blurred copies is loaded here.
 */
export function facesOf(tl: Timeline): { here: boolean; pictures: number; asFilmed: { asset: string; name: string; waiting: boolean }[] } {
  const db = libraryDb();
  const of = db.prepare(`SELECT a.id, a.title, ${SOUND_ONLY_SQL} AS sound FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?`);
  const asFilmed: { asset: string; name: string; waiting: boolean }[] = [];
  let pictures = 0;
  for (const [id, src] of Object.entries(tl.sources)) {
    if (src.file || isLocalSource(src)) continue; // the edit's own files (cards, voices) and clips not in the Library yet
    const row = of.get(id) as { id: string; title: string; sound: number } | undefined;
    if (!row || row.sound) continue;
    pictures++;
    const f = fileBlur(id);
    if (f && !(f.blur === "yes" && f.blurredVersionId) && !isBlurred(id)) asFilmed.push({ asset: row.id, name: row.title, waiting: f.blur === "yes" });
  }
  return { here: hears("library.version.blur"), pictures, asFilmed };
}

const markOf = (editId: string, variant: string): { blurred?: true; asFilmed?: true } => {
  const left = editLeaves(editId, variant);
  const start = (libraryDb().prepare("SELECT mark FROM render_marks WHERE edit_id = ? AND variant = ?").get(editId, variant) as { mark: CutMark } | undefined)?.mark;
  return left.mark === "blurred" && start === "blurred" ? { blurred: true } : { asFilmed: true };
};

/** Prefix for deterministic pre-file Audio QC notes recorded on a draft (`previewStep`). */
export const AUDIO_QC_NOTE = "Audio QC: ";
const AUDIO_QC_FAIL_PREFIX = "Audio QC (";
/** The sound check's "no sound at all for … from …" on a draft, in plain words ("" when it found none): said with the draft, since nothing else plays one back before the user does. */
export const deadAirSaid = (d: Pick<DraftFile, "critique"> | null | undefined): string => {
  const head = `${AUDIO_QC_FAIL_PREFIX}DEAD_AIR): `;
  return d?.critique?.fails.find((f) => f.why.startsWith(head))?.why.slice(head.length) ?? "";
};

const timelineHasAudio = (tl: Timeline): boolean =>
  Boolean(tl.plan) ||
  trackIdsOf(tl.tracks, "A").some((tid) => {
    const tr = tl.tracks[tid];
    return Boolean(tr && !tr.mute && tr.items.some((i) => i.enabled !== false && i.len > 0));
  });

export async function previewStep({ edit, job, variant, signal }: StepContext): Promise<void> {
  // Queue background blur for any unblurred sources on direct calls; never blocks rendering or publishing.
  if (!onComputer.on) editLeaves(edit.id, variant);
  let d = readDraft(edit.id, variant);
  if (!d) throw new Error(`Draft ${variant || "the versions"} first`);
  // a preview from an older run's copies would be filed in Review as this cut (faces unblurred, say)
  if (postUnfinished(edit.id, variant)) throw new Error(POST_UNFINISHED);
  const out = previewFile(edit.id, variant);
  await mkdir(path.dirname(out), { recursive: true });
  const grade = onComputer.on ? (await ask<{ cdl?: Cdl }>("grade")).cdl : await gradeOf(ownerOf(edit), edit.bundle);
  const files = await localFiles(d.timeline, edit.id, true);
  // a subject clicked in Review is followed here, on the computer that renders (subject.ts); when it can't be (no card,
  // the tracker failed: its install, the card's memory), the window stays on the click, the note says why, the cut renders
  const followed = await followPicked(d.timeline, files, signal, () => sayFor(job, "Setting up the subject tracker, the first time only (about 4 GB)")).catch((e: Error) => e);
  if (signal.aborted) return;
  const others = d.notes.filter((n) => !n.startsWith(HELD_NOTE));
  const why = followed instanceof Error ? (plainWhy(followed.message) ?? "Could not follow the picked subject") : null;
  const held = why ? `${HELD_NOTE} (${why})` : followed === "held" ? HELD_NOTE : null;
  if (held && !d.notes.includes(held)) await saveDraft(edit.id, variant, (d = { ...d, notes: [...others, held] }));
  else if (followed && !held) await saveDraft(edit.id, variant, (d = { ...d, timeline: followed as Timeline, notes: [...others, `${AI_NOTE} (framing)`] }));
  await renderPreview(d.timeline, { ...files, ...postFiles(edit.id, variant) }, out, signal, grade, { writeSig: false });
  // a voice the person picked plays as the sound step mixed it (voice-mix.ts; mix.m4a comes to a computer with the package)
  const stems = await stemsFor(edit, variant, d.timeline);
  const mixSig = stems && stems.set.voice !== "off" ? { voice: stems.set.voice, key: stems.key } : null;
  if (stems && stems.set.voice !== "off" && !signal.aborted) await withMix(out, stems.dir);
  if (signal.aborted) return;
  // the joined file as Review will play it (docs/video-output-checks-prd.md §4.2): a short, silent, or solid-black one fails the render
  const durS = previewSeconds(d.timeline);
  const checked = await checkRender(out, { duration: durS, sound: true, rejectBlack: true });
  if (!checked.ok) {
    await rm(previewSigPath(edit.id, variant), { force: true }).catch(() => {});
    throw new Error(checked.why);
  }
  const bundleGrade = edit.bundle?.grade && edit.bundle.grade !== "none" ? edit.bundle.grade : null;
  await writeSigAtomic(sigPathFor(out), timelineSignature(d.timeline, { grade: grade ?? null, bundleGrade, mix: mixSig }));
  if (d.due || d.critiqueOnly) return;
  // Deterministic pre-file audio QC on all cuts that bypass critiqueStep (/cut, /render, /intent/*, PUT /timeline)
  let audioQc = await analyzeAudioQc(out, { durationS: durS, hasAudioClips: timelineHasAudio(d.timeline), signal });
  if (signal.aborted) return;
  if (!d.audioQcRetried && !audioQc.unchecked && audioQc.issues.some((i) => i.code === "CLIPPING" || i.code === "SFX_SPIKE")) {
    const { fixAudioIssues } = await import("./critique");
    const fixed = fixAudioIssues(d.timeline, audioQc);
    if (fixed.changed) {
      const needsSound = Boolean(stems || soundDue(edit));
      await saveDraft(
        edit.id,
        variant,
        (d = {
          ...d,
          timeline: fixed.timeline,
          notes: [...d.notes, ...fixed.notes],
          ...(needsSound ? { audioQcRetried: true as const } : {}),
        }),
      );
      // If voice stems were active (or sound step applies), stemsKey changed with the new gain:
      // re-run soundStep once to rebuild enhanced stems instead of filing raw un-enhanced voice audio.
      if (needsSound) {
        enqueueJob(libraryDb(), edit.workspaceId, `${edit.id}:${variant}`, "sound", job.actor, true, "edit_jobs");
        return;
      }
      await renderPreview(d.timeline, { ...files, ...postFiles(edit.id, variant) }, out, signal, grade, { writeSig: false });
      if (signal.aborted) return;
      const nextDurS = previewSeconds(d.timeline);
      const nextChecked = await checkRender(out, { duration: nextDurS, sound: true, rejectBlack: true });
      if (!nextChecked.ok) {
        await rm(previewSigPath(edit.id, variant), { force: true }).catch(() => {});
        throw new Error(nextChecked.why);
      }
      await writeSigAtomic(sigPathFor(out), timelineSignature(d.timeline, { grade: grade ?? null, bundleGrade, mix: null }));
      audioQc = await analyzeAudioQc(out, { durationS: nextDurS, hasAudioClips: timelineHasAudio(d.timeline), signal });
      if (signal.aborted) return;
    }
  }
  const hadAudioQcRetried = Boolean(d.audioQcRetried);
  const { audioQcRetried: _aqr, ...cleanDraft } = d;
  d = cleanDraft;
  const prevNotes = d.notes.filter((n) => !n.startsWith(AUDIO_QC_NOTE));
  if (audioQc.unchecked) {
    const uncheckedNote = `${AUDIO_QC_NOTE}unchecked (${audioQc.error ?? "analysis unavailable"})`;
    if (!d.notes.includes(uncheckedNote) || hadAudioQcRetried) {
      await markDraft(edit.id, variant, (d = { ...d, notes: [...prevNotes, uncheckedNote] }));
    }
  } else {
    const qcFails = audioQc.issues.map((i) => ({ n: 0, why: `${AUDIO_QC_FAIL_PREFIX}${i.code}): ${i.detail}` }));
    const hadStaleQcNote = prevNotes.length !== d.notes.length;
    const prevFails = d.critique?.fails ?? [];
    const nonQcFails = prevFails.filter((f) => !(f.n === 0 && f.why.startsWith(AUDIO_QC_FAIL_PREFIX)));
    const hadStaleQcFail = nonQcFails.length !== prevFails.length;
    if (qcFails.length > 0) {
      const qcNote = `${AUDIO_QC_NOTE}${audioQc.issues.map((i) => `${i.code}: ${i.detail}`).join("; ")}`;
      const nextCritique: Critique = {
        ...(d.critique ?? { ok: false, fails: [], round: 1 }),
        ok: false,
        fails: [...nonQcFails, ...qcFails],
        round: d.critique?.round ?? 1,
      };
      await markDraft(edit.id, variant, (d = { ...d, notes: [...prevNotes, qcNote], critique: nextCritique }));
    } else if (hadStaleQcNote || hadStaleQcFail || hadAudioQcRetried) {
      const nextCritique = d.critique
        ? { ...d.critique, fails: nonQcFails, ok: nonQcFails.length === 0 && !d.critique.flow }
        : undefined;
      await markDraft(edit.id, variant, (d = { ...d, notes: prevNotes, ...(nextCritique ? { critique: nextCritique } : {}) }));
    }
  }
  await fileInReview(edit, variant, d.timeline, saidOf(d), job.actor, {
    levels: { lufs: audioQc.integratedLufs, peak_dbtp: audioQc.truePeakDbtp, sampled: audioQc.sampled },
  });
}

/** How long the joined preview is: a plan's shots one after another (plan-render.ts), else up to the last clip that plays on any track, gaps black. */
export function previewSeconds(tl: Timeline): number {
  const [num, den] = frameDuration(tl.fps);
  const frames = tl.plan ? tl.tracks.V1.items.reduce((n, i) => n + i.len, 0) : endOf(tl);
  return (frames * num) / den;
}

/** Resolve only footage needed for this interval, including connected transition groups. */
export function rangeSources(tl: Timeline, start: number, end: number) {
  const shots = tl.tracks.V1.items.filter(i => i.enabled !== false).sort((a, b) => a.rec - b.rec) as RenderItem[];
  for (let i = 0; !tl.plan && i < shots.length; ++i) {
    const first = shots[i]!;
    let last = first;
    while (shots[i + 1]?.trans && shots[i + 1]!.rec === last.rec + last.len) last = shots[++i]!;
    if (last !== first && first.rec < end && last.rec + last.len > start) {
      start = Math.min(start, first.rec);
      end = Math.max(end, last.rec + last.len);
    }
  }
  const ids = new Set(Object.entries(tl.tracks).flatMap(([id, track]) =>
    (id.startsWith("A") ? track.mute : id === "V1" ? !!tl.plan : track.hidden) ? [] :
      track.items.filter(i => i.enabled !== false && i.rec < end && i.rec + i.len > start).map(i => i.src)));
  if (tl.plan) for (const { item, prev } of planShots(tl, { start, end })) {
    ids.add(item.src);
    for (const cell of item.split ?? []) ids.add(cell.src);
    if (item.frame === "inset" && prev) ids.add(prev.src);
    const voice = item.link && !tl.tracks.A1.mute && tl.tracks.A1.items.find(x => x.enabled !== false && x.link === item.link);
    if (voice) ids.add(voice.src);
  }
  return Object.fromEntries(Object.entries(tl.sources).filter(([id]) => ids.has(id)));
}

/** Portable renderer. An edit and its database need only exist on the coordinating server. */
export async function writePreviewWindow(
  tmp: string, tl: Timeline, window: PreviewWindow, files: Record<string, string>,
  options: { current?: string; grade?: Cdl; savedMix?: string; signal?: AbortSignal },
) {
  const { current, grade, savedMix, signal } = options;
  const { start, end } = window;
  const [num, den] = frameDuration(tl.fps);
  const in_s = start * num / den;
  const out_s = end * num / den;
  let mix = current ? "full_preview" : "range_loudness";
  if (current) {
    await ffmpeg(["-ss", in_s.toFixed(9), "-i", current, "-t", (out_s - in_s).toFixed(9),
      "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
      "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", tmp]);
  } else {
    await renderPreview(tl, files, tmp, signal, grade, { window });
    if (savedMix) {
      await ffmpegTo(tmp, ["-i", tmp, "-ss", in_s.toFixed(9), "-i", savedMix,
        "-t", (out_s - in_s).toFixed(9), "-map", "0:v", "-map", "1:a", "-c:v", "copy",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]);
      mix = "saved_mix";
    }
  }
  const { streams } = await ffprobe(tmp, ["-show_entries", "stream=codec_type,nb_frames,start_time,duration"]);
  const video = streams?.find(s => s.codec_type === "video");
  const audio = streams?.find(s => s.codec_type === "audio");
  const actualFrames = Number(video?.nb_frames);
  const hasAudio = !!audio;
  if (actualFrames !== end - start) throw new Error(`Expected ${end - start} frames, got ${actualFrames}.`);
  const first_s = Number(video?.start_time ?? 0);
  return { actualFrames, hasAudio, mix, first_s, last_s: first_s + (actualFrames - 1) * num / den,
    audio_start_s: audio && Number(audio.start_time ?? 0), audio_duration_s: audio && Number(audio.duration) };
}

/** The rendered preview's sound replaced by the voice's mix (the picture copied as it is). */
export async function withMix(video: string, dir: string): Promise<void> {
  await ffmpegTo(video, ["-i", video, "-i", path.join(dir, "mix.m4a"), "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "copy", "-shortest", "-movflags", "+faststart", "-f", "mp4"]);
}

/**
 * What a draft's Review version says of the look before Review: the shots that don't hold up and, as shot 0 (no shot's
 * own line), that the look or its fix could not be made and why. Nothing for a cut that passed, or was never due one.
 */
export const saidOf = (d: Pick<DraftFile, "critique" | "unchecked">): Critique["fails"] => [
  ...(d.critique?.fails ?? []),
  ...(d.critique && !d.critique.ok && d.critique.flow ? [{ n: 0, why: `Narrative flow: ${d.critique.flow}` }] : []),
  ...(d.unchecked ? [{ n: 0, why: d.unchecked }] : []),
];
/** Max flagged shots listed in chat before summarizing the rest. */
const MAX_SAID_SHOTS = 4;

/** saidOf in the chat's words, said with the cut being ready (owner, 2026-11-16: in the chat, not as lines on the Review page). */
export function saidWords(fails: Critique["fails"]): string {
  const shots = fails.filter((f) => f.n).map((f) => `shot ${f.n} (${f.why})`);
  const list =
    shots.length > MAX_SAID_SHOTS
      ? `${shots.slice(0, MAX_SAID_SHOTS - 1).join(", ")}, and ${shots.length - (MAX_SAID_SHOTS - 1)} more shots — see Review for details`
      : shots.length > 1
        ? `${shots.slice(0, -1).join(", ")} and ${shots.at(-1)}`
        : shots[0];
  return [list ? `Notes on this draft: ${list}.` : "", ...fails.filter((f) => !f.n).map((f) => f.why.replace(/\.?$/, "."))].filter(Boolean).join(" ");
}

/**
 * Derives Review's `peaks.json` (`25/s`) in pure JS from a computer-relayed `wave.json` (`10/s`),
 * avoiding any server-side FFmpeg decode while keeping Review waveform peaks populated (GAP-08c).
 */
async function writePeaksFromWaveFile(wavePath: string, outPath: string): Promise<void> {
  const { readFileSync } = await import("node:fs");
  const { writeJsonAtomic } = await import("../lib/write-json");
  const raw = JSON.parse(readFileSync(wavePath, "utf8")) as { perSecond?: number; peaks?: number[] };
  const srcPeaks = Array.isArray(raw.peaks) ? raw.peaks : [];
  const srcRate = typeof raw.perSecond === "number" && raw.perSecond > 0 ? raw.perSecond : 10;
  const targetRate = 25;
  if (!srcPeaks.length) {
    await writeJsonAtomic(outPath, { perSecond: targetRate, peaks: [] });
    return;
  }
  const durationS = srcPeaks.length / srcRate;
  const targetLen = Math.max(1, Math.round(durationS * targetRate));
  const peaks: number[] = new Array(targetLen);
  for (let i = 0; i < targetLen; i++) {
    const pos = (i / targetRate) * srcRate;
    const lo = Math.min(srcPeaks.length - 1, Math.floor(pos));
    const hi = Math.min(srcPeaks.length - 1, lo + 1);
    const frac = pos - lo;
    const v = srcPeaks[lo]! * (1 - frac) + srcPeaks[hi]! * frac;
    peaks[i] = Math.round(v * 1000) / 1000;
  }
  await writeJsonAtomic(outPath, { perSecond: targetRate, peaks });
}

/** Transcodes a VP9+alpha overlay WebM onto a dark canvas H.264 MP4 for Review playback (used by Animator Closed-First). */
export async function transcodeOverlayWebmToMp4(
  srcWebm: string,
  outMp4: string,
  width: number,
  height: number,
  fps: number,
  seconds: number,
): Promise<void> {
  const gop = String(Math.max(12, Math.round((fps || 30) / 2)));
  await ffmpeg([
    "-y",
    "-c:v", "libvpx-vp9",
    "-i", srcWebm,
    "-f", "lavfi", "-i", `color=c=#111318:s=${width}x${height}:r=${fps}:d=${seconds}`,
    "-filter_complex", "[1:v][0:v]overlay=shortest=1:format=auto,format=yuv420p[v]",
    "-map", "[v]",
    "-c:v", "libx264", "-preset", "veryfast", "-bf", "0",
    "-g", gop, "-keyint_min", gop, "-sc_threshold", "0",
    "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    outMp4,
  ]);
}

/** Resolves a verified Media Library blob `sourceKey` to a local readable copy for editor/sandbox rendering. */
export async function resolveSourceKeyLocalFile(sourceKey: string): Promise<string> {
  return blobs.localCopy(sourceKey);
}

/**
 * The rendered preview into Review as the next version of the draft's Review video, with the timeline it was cut from.
 * `fails`: the shots its look found still don't hold up, named on that Review version (saidOf: and a look that was not
 * made). It is filed in the Review of the edit's workspace (ownerOf), so its owner sees and comments on a teammate's
 * edit as on their own; `by`: who asked for this version, kept on it.
 */
/**
 * A draft's file name in Review: the edit's name, then its version's own title or tag where that tells it from another.
 * An edit's one version is named for the edit alone: its "v1" read as a version number beside "Draft 5". Any other
 * keeps its tag: an edit asked for one version has filed a "v2" too, and two videos must not share a name.
 */
export const reviewFileName = (edit: Pick<EditMeta, "name" | "versions">, variant: string, title?: string): string => {
  const tag = title || (edit.versions > 1 || variant !== "v1" ? variant : "");
  return `${edit.name}${tag ? ` ${tag}` : ""}.mp4`;
};

type PreviewFacts = NonNullable<import("../../contracts/editor").ReviewPreview["measured"]>;
function measuredPreview(p: ProbeSummary, levels?: Partial<PreviewFacts>): PreviewFacts {
  return { width: p.width, height: p.height, fps: p.fps, duration_s: p.duration, audio: !!p.acodec, ...levels };
}

export async function fileInReview(edit: EditMeta, variant: string, timeline: Timeline, fails: Critique["fails"] = [], by?: string | null, given: { levels?: Pick<PreviewFacts, "lufs" | "peak_dbtp" | "sampled">; measured?: PreviewFacts; thumb?: string; wave?: string; sprite?: string; local?: string; localDeviceId?: string } = {}): Promise<void> {
  const out = previewFile(edit.id, variant);
  // on a computer: the server files it (work/result.ts), with Review's thumbnail, sprite strip and the library's waveform made here
  if (onComputer.on) {
    const p = await probe(out);
    const thumb = out.replace(/\.mp4$/, ".jpg");
    const sprite = out.replace(/\.mp4$/, ".sprite.jpg");
    const wave = out.replace(/\.mp4$/, ".wave.json");
    await makeThumb(out, thumb, p.duration);
    await makeSprite(out, sprite, p.duration).catch(() => {});
    await makeWave(out, wave, !!p.acodec);
    // keep a copy in this account's cache so Review plays off disk on this computer instead of streaming back from the server
    const local = await keepReviewPreview(edit.id, variant, out);
    // paths relative to the data folder, as the result's uploads are (work/result.ts)
    onComputer.server!.review({
      variant,
      fails,
      measured: measuredPreview(p, given.levels),
      thumb: path.relative(env.dataDir, thumb),
      wave: path.relative(env.dataDir, wave),
      ...(existsSync(sprite) ? { sprite: path.relative(env.dataDir, sprite) } : {}),
      ...(local ? { local } : {}),
    });
    return;
  }
  // a moment of a long recording is filed under its own title, so twenty of them in Review can be told apart
  // an edit in passes: approving this cut starts the version's next pass (passes.ts approvePass)
  const pass = nextPass(edit, variant);
  const title = edit.moments ? readStep(edit.id, "plan")?.plans.find((p) => p.name === variant)?.title.replace(/[/\\]/g, " ") : undefined;
  const local: string | true | undefined = given.local ?? (serverKind() === "mac" ? true : undefined);
  // a new Review video is in the edit's workspace (a step runs outside the window's request)
  const v = { owner: ownerOf(edit), name: reviewFileName(edit, variant, title), mime: "video/mp4", bytes: (await stat(out)).size, draft: { edit: edit.id, name: variant, ...(by ? { by } : {}), ...(fails.length ? { fails } : {}) }, workspace: edit.projectId, ...(pass ? { next: PASS_WORD[pass] } : {}),
    ...(local ? { local } : {}),
    ...(given.localDeviceId ? { localDeviceId: given.localDeviceId } : {}),
    // honest marks (SPEC), computed here, never a computer's word: blurred only when every picture is a blurred render;
    // a cut with nothing left to blur but some of it as filmed passes as asFilmed; one still waiting for a blur, neither
    ...markOf(edit.id, variant) };
  // `given`: the thumbnail and waveform made where the preview was rendered (a computer, api/work/result.ts), so Review
  // and the library take them instead of decoding the preview again
  let measured = given.measured;
  const place = async (dest: string) => {
    await rename(out, dest);
    await rm(previewSigPath(edit.id, variant), { force: true }).catch(() => {});
    const dir = path.dirname(dest);
    if (given.thumb) await rename(given.thumb, path.join(dir, "thumb.jpg"));
    if (given.sprite && existsSync(given.sprite)) await rename(given.sprite, path.join(dir, "sprite.jpg"));
    if (given.wave) {
      const waveOut = path.join(dir, "wave.json");
      await rename(given.wave, waveOut);
      // Derive Review peaks.json in pure JS from the Mac-relayed wave.json so zero FFmpeg decode runs on the server (local-first + GAP-08c).
      await writePeaksFromWaveFile(waveOut, path.join(dir, "peaks.json")).catch(() => {});
    } else {
      const p = await probe(dest).catch(() => null);
      if (p) measured = measuredPreview(p, given.levels);
      if (p) await makeWave(dest, path.join(dir, "wave.json"), !!p.acodec).catch(() => {});
      await writeReviewPeaks(dest, path.join(dir, "peaks.json")).catch(() => {});
    }
  };
  const filed = readStep(edit.id, "review") ?? {};
  // the same Review video every time, so a re-run is its next version; one deleted from Review gets a new video
  const added = (filed[variant] && (await addVersion(filed[variant].assetId, v, place))) || (await addVersion(undefined, v, place));
  if (!added) throw new Error("Could not file the preview in Review");
  // the cut's sound in parts, for Review's voice controls (voice-mix.ts): a nicety, never a reason not to file
  await fileStems(edit, variant, timeline, added.meta.id, added.n).catch((e) => console.warn(`[editor] stems ${edit.id} ${variant}: ${e}`));
  // a new cut after Approve (its next pass), Request changes, Reject, or In progress waits for review again, as the new version it is
  if (added.n > 1 && ["approved", "changes", "rejected", "in_progress"].includes(added.meta.approval.status)) await setApproval(added.meta.id, "needs_review", ownerOf(edit));
  // the timeline this version shows: kept as it is now (a later cut of the draft doesn't change what this version's keys name)
  await saveFiled(edit.id, added.meta.id, added.n, { variant, timeline });
  const db = libraryDb();
  const { fileReport } = await import("./film-credits");
  fileReport(db, ownerOf(edit), edit.projectId ?? "", edit.id, variant, added.meta.id, added.n, timeline, added.versionId);
  const words = Object.fromEntries(Object.keys(timeline.sources).flatMap((id) => {
    const w = timeline.sources[id]!.file ? null : wordsOf(db, timeline.sources[id]!.versionId || id);
    return w ? [[id, w]] : [];
  }));
  const draft = readDraft(edit.id, variant);
  const baseView = draftView(timeline, words);
  if (draft?.symbolic && !draft.symbolic.materialized) {
    const manifest = resolveManifestForDraft(edit.id, variant, draft);
    if (manifest) {
      await fileSymbolicReviewMap({
        assetId: added.meta.id,
        versionN: added.n,
        manifest,
        editId: edit.id,
        variant,
        materialized: false,
        ...(draft.symbolic.materializing ? { materializing: true } : {}),
        words: baseView.words,
      });
    } else {
      await fileTimelineView(added.meta.id, added.n, `${variant}-${added.n}.view.json`, { ...baseView, symbolic: draft.symbolic });
    }
  } else {
    const view = draft?.symbolic ? { ...baseView, symbolic: draft.symbolic } : baseView;
    await fileTimelineView(added.meta.id, added.n, `${variant}-${added.n}.view.json`, view);
  }
  await saveStep(edit.id, "review", { ...filed, [variant]: { assetId: added.meta.id, n: added.n, ...(measured ? { measured } : {}), ...(by ? { by } : {}) } });
  const pending = draft?.symbolic?.pendingRevision;
  if (pending && pending.assetId === added.meta.id && added.n > pending.fromVersion && pending.commentIds.length > 0) {
    const { answerComments } = await import("../review");
    await answerComments(
      added.meta.id,
      pending.fromVersion,
      "AI Editor",
      pending.commentIds.map((id) => ({ id, reply: `Applied in v${added.n}.`, resolve: true })),
    ).catch((e) => console.warn(`[editor] symbolic resolve ${edit.id} ${variant}: ${e}`));
    const { pendingRevision: _pr, ...cleanSymbolic } = draft.symbolic!;
    await markDraft(edit.id, variant, { ...draft, symbolic: cleanSymbolic }).catch(() => {});
  }
}

/**
 * The file step: once Review has the preview ready, its library version is marked as made from each source of the
 * draft the creator may still read. A Review video the library leaves out (a guest's) is fine: nothing to mark.
 */
export async function fileStep({ edit, job, variant }: StepContext): Promise<void> {
  const p = readStep(edit.id, "review")?.[variant];
  const d = readDraft(edit.id, variant);
  if (!p || !d) throw new Error("No preview in Review");
  const v = (await readMeta(p.assetId))?.versions.find((x) => x.n === p.n);
  if (!v) throw new Error("Preview not found in Review");
  if (v.status === "processing") throw new Waiting(10);
  if (v.status === "error") throw new Error(`Review could not read the preview: ${v.error ?? "unknown error"}`);
  await toLibrary(p.assetId); // Review mirrors it right after it is ready; this makes sure it has
  const vid = (await readMeta(p.assetId))?.versions.find((x) => x.n === p.n)?.versionId;
  const db = libraryDb();
  if (!vid || !db.prepare("SELECT 1 FROM output_versions WHERE id = ?").get(vid)) return;
  const filed = readFiled(edit.id, p.assetId, p.n);
  if (!filed) return;
  const { shots } = await import("./film-credits");
  const lib = db.prepare("SELECT a.library_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?");
  for (const src of new Set(shots(db, filed.timeline, edit.id).map(x => x.version))) {
    const row = lib.get(src) as { library_id: string } | undefined;
    if (row && libraryRole(job.actor!, row.library_id)) {
      db.prepare("INSERT OR IGNORE INTO output_inputs (version_id, source_version_id) VALUES (?, ?)").run(vid, src);
    }
  }
}
