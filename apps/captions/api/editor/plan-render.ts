import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isVertical } from "../../contracts/design";
import type { PlanEffect, PlanText } from "../../contracts/edit-plan";
import { isStillSource, trackIdsOf, type AnyTrackId, type Item, type Timeline } from "../../contracts/editor";
import { filterEscape, requireFontsDir } from "../export";
import { ffprobe } from "../library/media/probe";
import { ffmpeg, ffmpegTo, runMediaBuffer, withSignal } from "../library/media/run";
import { hasActiveMusicBed, hasIntentionalVoiceAttenuation, masterAudioChain, measureAudioFileLufs, measureConcatVoiceLufs, measureMixedLufs, renderVoiceBusWav, voiceBusGainDb, voiceBusPreFilter } from "./audio-bus";
import { frameDuration } from "./fcpxml";
import { fitted } from "./framing";
import { cdlFilter, type Cdl } from "./grade";
import { cachedSegment, trimSegments } from "./segcache";
import { LETTERBOX, sourceSpan, speedAt } from "./plan";
import {
  alphaDecoderArgs,
  buildVisualChain,
  fadeFilter,
  gainFilter,
  hasDynamicSpatialKeys,
  isOpaqueFullFrame,
  NO_TURN_TAG,
  normalizeBlendMode,
  previewSize,
  shotFilter,
  toSdr,
  type RenderItem,
  type PreviewWindow,
  toolVersion,
} from "./preview";

/**
 * The preview of a planned edit (plan.ts): each shot drawn with its speed, effects, entry and the texts over it, its
 * own sound where it plays it, then joined, with the song laid under the whole at full level. A shot whose speed ramps
 * is drawn as short stretches of steady speed (split where the ramp bends, then every RAMP_STEP_S), each at the speed
 * of its middle, which plays the same source seconds as the ramp does.
 */

const RAMP_STEP_S = 0.1;
/** The face text is drawn in when the plan names none of a design system's (Anton ships in public/fonts). */
const TEXT_FONT = "Anton-Regular.ttf";

const tailOf = (format: string) => `scale=out_color_matrix=bt709:out_range=tv,format=${format},setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709`;
/** The end of every shot's filter: converted to and marked as HD colour. */
export const TAIL = tailOf("yuv420p");

/** One stretch of steady speed of a shot: from `off` seconds into the shot, `frames` long. */
export interface Stretch {
  off: number;
  frames: number;
  speed: number;
}

/** A shot's stretches of steady speed. One for a shot without a ramp. */
export function stretchesOf(item: Pick<Item, "len" | "speed" | "ramp">, fps: number): Stretch[] {
  if (!item.ramp?.length) return [{ off: 0, frames: item.len, speed: item.speed ?? 1 }];
  const dur = item.len / fps;
  const bends = [0, ...item.ramp.map((p) => p.t).filter((t) => t > 0 && t < dur), dur];
  const cuts = new Set<number>();
  for (let k = 1; k < bends.length; k++) {
    const a = bends[k - 1]!;
    const n = Math.max(1, Math.ceil((bends[k]! - a) / RAMP_STEP_S));
    for (let j = 0; j <= n; j++) cuts.add(Math.round((a + ((bends[k]! - a) * j) / n) * fps));
  }
  const fs = [...cuts].filter((f) => f >= 0 && f <= item.len).sort((a, b) => a - b);
  const out: Stretch[] = [];
  for (let k = 1; k < fs.length; k++) {
    const frames = fs[k]! - fs[k - 1]!;
    if (frames > 0) out.push({ off: fs[k - 1]! / fps, frames, speed: speedAt(item.ramp, (fs[k - 1]! + fs[k]!) / 2 / fps) });
  }
  return out;
}

const n4 = (x: number) => (Math.round(x * 10000) / 10000).toString();
/** A window of the shot's own time, `t` being the stretch's time from `off` on. */
const inside = (off: number, a: number, b: number) => `between(t+${n4(off)},${n4(a)},${n4(b)})`;

/** A text over the timeline: the file its words are in (no escaping of what the AI wrote), when and where. */
export interface TextOn extends PlanText {
  file: string;
}

const even = (x: number) => Math.max(2, Math.round(x / 2) * 2);
/** A picture scaled to cover w×h, the middle kept, or the window at `focus` (where it moves). */
const cover = (src: { w: number; h: number }, w: number, h: number, focus?: { x: number; y: number }) => {
  const k = Math.max(w / src.w, h / src.h);
  const [sw, sh] = [even(src.w * k), even(src.h * k)];
  return `scale=${sw}:${sh},crop=${w}:${h}${focus ? `:${Math.round((sw - w) * focus.x)}:${Math.round((sh - h) * focus.y)}` : ""}`;
};

/**
 * The picture of one stretch before its effects, as the shot's frame says: input 0 is the shot; for an inset with
 * `under`, input 2 is the shot before it, playing on; for a split, inputs 2 and 3 are its other pictures. The other
 * frames need only input 0 (shotFilter draws fill, fit and an inset over black from the item's zoom).
 */
/** Clamps a stretch speed to the finite >= 0.05 floor used for setpts, atempo, gain keyframes, and source advance. */
export const safeStretchSpeed = (speed: number): number => (Number.isFinite(speed) ? Math.max(0.05, speed) : 1);

const sdrPre = (src?: object) => (toSdr(src) ? `${toSdr(src)},` : "");

function framed(tl: Timeline, item: Item, s: Stretch, o: { grade?: Cdl; under?: { w: number; h: number; alpha?: boolean } }): string[] {
  const src = tl.sources[item.src]!;
  const { w: PW, h: PH, k } = previewSize(tl);
  const [num, den] = frameDuration(tl.fps);
  const safeSpeed = safeStretchSpeed(s.speed);
  const speed = `setpts=(PTS-STARTPTS)/${n4(safeSpeed)}`;
  // backwards: the stretch's own source seconds, read and reversed
  const head = item.fx?.some((f) => f.type === "reverse") ? [`trim=duration=${n4((s.frames / tl.fps) * safeSpeed + 1 / src.fps)}`, "reverse", speed] : [speed];
  // the split, blur and inset pictures below skip shotFilter, so turn HDR into normal video here
  const sdrHead = toSdr(src) ? [toSdr(src), ...head] : head;
  const end = ["setsar=1", `fps=${den}/${num}`, ...(cdlFilter(o.grade) ? [cdlFilter(o.grade)] : []), "format=yuv420p"];
  const tidy = `setsar=1,fps=${den}/${num},format=yuv420p`;
  const premul = (x?: { alpha?: boolean }) => (x?.alpha ? "format=rgba,premultiply=inplace=1," : "");
  const f = fitted(src, tl.width, tl.height);
  if (item.split?.length) {
    const pics = [{ src, at: "", focus: item.focus }, ...item.split.map((p, j) => ({ src: tl.sources[p.src]!, at: `[${j + 2}:v]${speed},${sdrPre(tl.sources[p.src])}`, focus: p.focus }))];
    const h = pics.map((_, j) => (j < pics.length - 1 ? even(PH / pics.length) : PH - even(PH / pics.length) * (pics.length - 1)));
    const cells = pics.map((p, j) => `${j ? p.at : ""}${cover(p.src, PW, h[j]!, p.focus)},${premul(p.src)}${tidy}[c${j}]`);
    return [...sdrHead, `${cells.join(";")};${pics.map((_, j) => `[c${j}]`).join("")}vstack=inputs=${pics.length}`, ...end];
  }
  const z = typeof item.zoom === "number" && Number.isFinite(item.zoom) && item.zoom > 0 ? item.zoom : 1;
  const sw = even(f.w * k * z);
  const sh = even(f.h * k * z);
  if (item.frame === "blur") {
    const fx = item.focus?.x ?? 0.5;
    const fy = item.focus?.y ?? 0.5;
    const ox = Math.round((sw > PW ? -(sw - PW) * fx : (PW - sw) / 2) + (item.pan ?? 0) * k);
    const oy = Math.round((sh > PH ? -(sh - PH) * fy : (PH - sh) / 2) - (item.tilt ?? 0) * k);
    const bgPremul = src.alpha ? "format=rgba,premultiply=inplace=1,format=yuv420p," : "";
    return [...sdrHead, `split[pa][pb];[pa]${bgPremul}${cover(src, PW, PH, item.focus)},gblur=sigma=${Math.max(4, Math.round(PH / 18))},eq=brightness=-0.12[pbg];[pb]scale=${sw}:${sh}[pfg];[pbg][pfg]overlay=x=${ox}:y=${oy}`, ...end];
  }
  if (item.frame === "inset" && o.under) {
    const b = Math.max(2, Math.round(PH / 160));
    return [
      ...sdrHead,
      `${premul(src)}scale=${sw}:${sh},pad=iw+${2 * b}:ih+${2 * b}:${b}:${b}:white,${tidy}[fg];[2:v]${speed},${sdrPre(o.under)}${premul(o.under)}${cover(o.under, PW, PH)},${tidy},eq=brightness=-0.08[bg];[bg][fg]overlay=x=(W-w)/2:y=(H-h)/2`,
      ...end,
    ];
  }
  const bar = Math.round((PH - PW / LETTERBOX) / 2);
  const addBars = item.frame === "letterbox" && bar > 0 && sw >= PW;
  const base = [...head, shotFilter(tl, item, o.grade, addBars ? PH - 2 * bar : undefined)];
  if (addBars) base.push(`drawbox=x=0:y=0:w=iw:h=${bar}:c=black:t=fill`, `drawbox=x=0:y=ih-${bar}:w=iw:h=${bar}:c=black:t=fill`);
  return base;
}

/**
 * The video filter of one stretch: steady speed, the shot framed as its frame says (framed: its zoom, the grade),
 * then its effects, its entry and the texts that fall on it. `at`: where the stretch starts on the timeline (seconds),
 * for the texts. Every effect's window is in the shot's own time. A split or an inset over the shot before reads
 * more inputs (framed), so the result goes in a filter_complex after [0:v].
 */
export function stretchFilter(tl: Timeline, item: Item, s: Stretch, at: number, o: { grade?: Cdl; texts?: TextOn[]; font?: string; under?: { w: number; h: number; alpha?: boolean }; crossfade?: boolean } = {}): string {
  const { w: PW, h: PH } = previewSize(tl);
  const fx: PlanEffect[] = [...(item.fx ?? [])];
  if (item.enter === "flash") fx.push({ type: "flash", at: 0, dur: 0.12 });
  const out = framed(tl, item, s, o);
  const T = `(t+${n4(s.off)})`;

  // a stutter plays a slice again, a freeze holds a frame: frames repeated where they fall in this stretch, the
  // shot's length kept (its end is cut instead)
  let extra = 0;
  for (const f of fx.filter((x) => x.type === "stutter" || x.type === "freeze").sort((a, b) => ("at" in a ? (a.at ?? 0) : 0) - ("at" in b ? (b.at ?? 0) : 0))) {
    if (f.type !== "stutter" && f.type !== "freeze") continue;
    const f0 = Math.round(((f.at ?? 0) - s.off) * tl.fps);
    if (f0 < 0 || f0 >= s.frames) continue;
    const size = f.type === "stutter" ? Math.max(1, Math.round((f.dur ?? 0.1) * tl.fps)) : 1;
    const times = f.type === "stutter" ? Math.max(1, (f.amount ?? 3) - 1) : Math.max(1, Math.round((f.dur ?? 0.4) * tl.fps));
    out.push(`loop=loop=${times}:size=${size}:start=${f0 + extra}`);
    extra += times * size;
  }
  if (extra) {
    const [num, den] = frameDuration(tl.fps);
    // fps after it: ffmpeg 7.1's setpts leaves each frame with no length, and its constant-rate output then drops about
    // one frame in six of a chain that ends on one (the shot came out short)
    out.push(`setpts=round(N*${num}/${den}/TB)`, `fps=${den}/${num}`);
  }

  // the frame's scale over time (punch, zoom) and a margin to shake in, drawn by one scale and a crop
  const scales: string[] = [];
  const dx: string[] = [];
  const dy: string[] = [];
  for (const f of fx) {
    if (f.type === "reverse") continue;
    const a = f.at ?? 0;
    if (f.type === "punch") {
      const k = f.amount ?? 1.2;
      // in at once, back out over 0.3 s
      scales.push(`if(${inside(s.off, a, a + 0.3)},${n4(k)}-${n4(k - 1)}*(${T}-${n4(a)})/0.3,1)`);
    } else if (f.type === "zoom") {
      const [z0, z1, d] = [f.from ?? 1, f.to ?? 1.2, Math.max(0.01, f.dur ?? 1)];
      scales.push(`if(lt(${T},${n4(a)}),${n4(z0)},if(lt(${T},${n4(a + d)}),${n4(z0)}+${n4(z1 - z0)}*(${T}-${n4(a)})/${n4(d)},${n4(z1)}))`);
    } else if (f.type === "zoomblur") {
      const d = Math.max(0.01, f.dur ?? 0.25);
      scales.push(`if(${inside(s.off, a, a + d)},1+${n4(0.15 * (f.amount ?? 0.6))}*(1-(${T}-${n4(a)})/${n4(d)}),1)`);
    } else if (f.type === "shake") {
      const m = 0.02 + 0.06 * (f.amount ?? 0.5);
      scales.push(n4(1 + 2 * m));
      dx.push(`if(${inside(s.off, a, a + (f.dur ?? 0.3))},${Math.round(m * PW)}*sin(${T}*83),0)`);
      dy.push(`if(${inside(s.off, a, a + (f.dur ?? 0.3))},${Math.round(m * PH)}*cos(${T}*71),0)`);
    }
  }
  if (scales.length) {
    // never under 1: a punch's float end (0.9999…) trunc'd 2 px under the crop, and ffmpeg failed or crashed
    const z = `max(1,${scales.map((x) => `(${x})`).join("*")})`;
    out.push(`scale=w='trunc(${PW}*${z}/2)*2':h='trunc(${PH}*${z}/2)*2':eval=frame`);
    // copied after the crop: a filter drawing in place over a crop of a frame whose size changes every frame (negate,
    // lut) crashes ffmpeg 9 (measured on 9.0.2)
    out.push(`crop=${PW}:${PH}:x='(iw-ow)/2${dx.map((x) => `+${x}`).join("")}':y='(ih-oh)/2${dy.map((x) => `+${x}`).join("")}'`, "copy");
  }
  let zb = 0;
  for (const f of fx) {
    if (f.type === "reverse") continue;
    const a = f.at ?? 0;
    const b = a + ("dur" in f && f.dur ? f.dur : 0.3);
    const on = `enable='${inside(s.off, a, b)}'`;
    const amt = "amount" in f ? (f.amount ?? 0.5) : 0.5;
    if (f.type === "flash") {
      // white fades out over the flash; a colour is laid over it
      if (f.color) {
        const hex = /^#[0-9a-fA-F]{6}$/.test(f.color) ? f.color.slice(1) : "ffffff";
        out.push(`drawbox=c=0x${hex}@0.85:t=fill:${on}`);
      } else {
        out.push(`eq=brightness='if(${inside(s.off, a, b)},1-(${T}-${n4(a)})/${n4(b - a)},0)':eval=frame`);
      }
    } else if (f.type === "glitch" || f.type === "rgb") {
      const px = Math.max(2, Math.round(amt * 0.04 * PW));
      out.push(`rgbashift=rh=${px}:bh=-${px}:gv=${f.type === "glitch" ? Math.round(px / 2) : 0}:${on}`);
      if (f.type === "glitch") out.push(`noise=alls=${Math.round(20 + 60 * amt)}:allf=t:${on}`);
    } else if (f.type === "blur") out.push(`gblur=sigma=${n4(1 + 24 * amt)}:${on}`);
    else if (f.type === "invert") out.push(`negate=${on}`);
    else if (f.type === "strobe") out.push(`negate=enable='${inside(s.off, a, b)}*lt(mod(n,4),2)'`);
    else if (f.type === "zoomblur") {
      // the picture averaged with two larger copies of itself: streaks out from the middle
      const z = [1.04 + 0.08 * amt, 1.08 + 0.16 * amt].map((k) => `scale=${even(PW * k)}:${even(PH * k)},crop=${PW}:${PH}`);
      const l = (x: string) => `[zb${zb}${x}]`;
      out.push(`split=3${l("a")}${l("b")}${l("c")};${l("b")}${z[0]}${l("d")};${l("c")}${z[1]}${l("e")};${l("a")}${l("d")}blend=all_mode=average:${on}${l("f")};${l("f")}${l("e")}blend=all_mode=average:${on}`);
      zb++;
    }
  }
  if (item.enter === "whip") out.push(`gblur=sigma=40:sigmaV=0.01:enable='${inside(s.off, 0, 0.12)}'`);
  if (item.enter === "dissolve" && s.off === 0 && !o.crossfade) out.push(`fade=t=in:st=0:d=${n4(Math.min(0.3, item.len / tl.fps / 2))}`);

  for (const x of o.texts ?? []) {
    if (!o.font) break;
    const size = Math.round(Math.min(PH * 0.07, (PW * 1.7) / Math.max(4, x.text.length)));
    // a reel's buttons and caption cover its top 14 % and bottom 35 %
    const [top, bottom] = isVertical(tl.width, tl.height) ? ["0.14", "0.65"] : ["0.12", "0.82"];
    const y = x.place === "top" ? `h*${top}` : x.place === "bottom" ? `h*${bottom}-th` : "(h-th)/2";
    out.push(
      `drawtext=fontfile='${filterEscape(o.font)}':textfile='${filterEscape(x.file)}':fontsize=${size}:fontcolor=white:borderw=${Math.max(2, Math.round(PH / 240))}:bordercolor=black:x=(w-tw)/2:y=${y}:enable='between(t+${n4(at)},${n4(x.at)},${n4(x.at + x.dur)})'`,
    );
  }
  // every shot ends in one colour space, so the joined preview never changes it between shots (a player or a later
  // filter would start over at each change)
  out.push(TAIL);
  return out.join(",");
}

/**
 * Builds an FFmpeg filter graph that cross-dissolves the final frame of an outgoing segment (`[0:v]`)
 * into an incoming rendered segment (`[1:v][1:a]`) over `dissolveFrames`, keeping the outgoing segment
 * untouched (O(1) per dissolve, no generational re-encoding) while preserving `nextFrames` exactly.
 */
export function dissolveInFilter(opts: {
  nextFrames: number;
  fps: number;
  dissolveFrames?: number;
}): { filter: string; dissolveFrames: number } | null {
  const { nextFrames, fps } = opts;
  if (nextFrames < 2 || !Number.isFinite(fps) || fps <= 0) return null;
  if (opts.dissolveFrames !== undefined && !(opts.dissolveFrames >= 1)) return null;
  const want = opts.dissolveFrames ?? Math.round(0.3 * fps);
  const dFrames = Math.max(1, Math.min(want, nextFrames - 1));
  const [num, den] = frameDuration(fps);
  const secs = (frames: number) => (frames * num) / den;
  const nextS = secs(nextFrames);
  const dS = secs(dFrames);
  const filter = [
    `[0:v]reverse,select=eq(n\\,0),loop=loop=${dFrames}:size=1:start=0,setpts=PTS-STARTPTS,fps=${den}/${num},settb=${num}/${den},fps=${den}/${num},format=yuv420p[dv0]`,
    `[1:v]fps=${den}/${num},settb=${num}/${den},fps=${den}/${num},format=yuv420p[dv1]`,
    `[dv0][dv1]xfade=transition=fade:duration=${dS.toFixed(6)}:offset=0,fps=${den}/${num},trim=end_frame=${nextFrames},${TAIL}[v]`,
    `[1:a]asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,afade=t=in:st=0:d=${dS.toFixed(6)}:curve=qsin,apad=whole_dur=${nextS.toFixed(6)},atrim=0:${nextS.toFixed(6)},asetpts=PTS-STARTPTS[a]`,
  ].join(";");
  return { filter, dissolveFrames: dFrames };
}

/** atempo at `k` (ffmpeg takes 0.5 to 100 per stage; clamped to [0.05, 1000] to stay finite and bounded). */
export function atempo(k: number): string[] {
  if (!Number.isFinite(k) || k <= 0) return [];
  const out: string[] = [];
  let r = Math.min(1000, Math.max(0.05, k));
  while (r < 0.5) {
    out.push("atempo=0.5");
    r /= 0.5;
  }
  while (r > 100) {
    out.push("atempo=100");
    r /= 100;
  }
  if (Math.abs(r - 1) > 1e-4) out.push(`atempo=${n4(r)}`);
  return out;
}

/**
 * The clips on sound `tracks` (the sound effects on A3) as ffmpeg inputs (from input `first` on) and a filter that mixes
 * them under `bed` (a label) into [sfxm]: each one trimmed, at its level and fades, delayed to its place. Null when none
 * is heard. `files`: source key → file. `only`: which of the tracks' clips (a draft's render leaves out the voice it has
 * put under its shot, and a clip of a file with no sound).
 */
export const SFX_MIX_CHUNK_SIZE = 24;

function audioPosition(tl: Timeline, it: Item, fromFrame: number) {
  const spd = typeof it.speed === "number" ? Math.min(1000, safeStretchSpeed(it.speed)) : 1;
  const skip = Math.max(0, fromFrame - it.rec);
  const start = it.in + (skip / tl.fps) * tl.sources[it.src]!.fps * spd;
  return { spd, skip, start };
}

function sfxItemsMix(tl: Timeline, items: Item[], files: Record<string, string>, first: number, bed: string, fromFrame = 0): { inputs: string[]; filter: string } {
  const inputs: string[] = [];
  const chains: string[] = [];
  items.forEach((it, k) => {
    const src = tl.sources[it.src]!;
    const { spd, skip, start } = audioPosition(tl, it, fromFrame);
    const len = it.len - skip;
    inputs.push("-ss", (start / src.fps).toFixed(6), "-i", files[it.src]!);
    const fades = fadeFilter(it, skip, len, tl.fps, true).map((f) => `${f},`).join("");
    const tempo = spd !== 1 ? atempo(spd) : [];
    const speed = tempo.length ? `${tempo.join(",")},` : "";
    const gain = gainFilter(it as RenderItem, start, src.fps * spd, len / tl.fps);
    chains.push(
      `[${first + k}:a]asetpts=PTS-STARTPTS,${speed}atrim=0:${(len / tl.fps).toFixed(6)},${gain ? `${gain},` : ""}${fades}adelay=${Math.max(0, Math.round(((it.rec - fromFrame) / tl.fps) * 1000))}:all=1,aresample=48000,aformat=channel_layouts=stereo[f${k}]`,
    );
  });
  chains.push(`${bed}${items.map((_, k) => `[f${k}]`).join("")}amix=inputs=${items.length + 1}:duration=first:normalize=0[sfxm]`);
  return { inputs, filter: chains.join(";") };
}

export function sfxMix(tl: Timeline, files: Record<string, string>, first: number, bed: string, tracks: AnyTrackId[] = ["A3"], only: (it: Item) => boolean = () => true): { inputs: string[]; filter: string } | null {
  // a muted track and a clip switched off are not heard
  const items = tracks.filter((t) => !tl.tracks[t]?.mute).flatMap((t) => tl.tracks[t]?.items ?? []).filter((it) => it.enabled !== false && only(it));
  if (!items.length) return null;
  return sfxItemsMix(tl, items, files, first, bed);
}

/**
 * Like `sfxMix`, but when more than `SFX_MIX_CHUNK_SIZE` (24) audio cues are active, pre-mixes them in
 * batches of 24 into temporary stereo 48 kHz WAV submixes under `tempDir` so a single FFmpeg process
 * never hits `EMFILE` (`ulimit -n 256`) on long-form timelines with 200+ SFX cues.
 */
export async function renderChunkedSfxMix(
  tl: Timeline,
  files: Record<string, string>,
  first: number,
  bed: string,
  tracks: AnyTrackId[],
  only: (it: Item) => boolean,
  opts: { tempDir: string; durationS: number; fromFrame?: number; chunkSize?: number; signal?: AbortSignal },
): Promise<{ inputs: string[]; filter: string } | null> {
  const items = tracks.filter((t) => !tl.tracks[t]?.mute).flatMap((t) => tl.tracks[t]?.items ?? []).filter((it) => it.enabled !== false && only(it));
  if (!items.length) return null;
  const chunkSize = Math.max(2, opts.chunkSize ?? SFX_MIX_CHUNK_SIZE);
  if (items.length <= chunkSize) {
    return sfxItemsMix(tl, items, files, first, bed, opts.fromFrame);
  }
  const dur = Math.max(0.1, Number.isFinite(opts.durationS) ? opts.durationS : 0.1);
  const submixPaths: string[] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    if (opts.signal?.aborted) throw new Error("Aborted");
    const chunk = items.slice(i, i + chunkSize);
    const sub = sfxItemsMix(tl, chunk, files, 1, "[0:a]", opts.fromFrame);
    const outWav = path.join(opts.tempDir, `sfx-submix-${submixPaths.length}.wav`);
    const submixArgs = [
      "-f", "lavfi", "-t", dur.toFixed(6), "-i", "anullsrc=r=48000:cl=stereo",
      ...sub.inputs,
      "-filter_complex", sub.filter,
      "-map", "[sfxm]",
      "-vn",
      "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
      outWav,
    ];
    await (opts.signal ? withSignal(opts.signal, () => ffmpeg(submixArgs)) : ffmpeg(submixArgs));
    submixPaths.push(outWav);
  }
  const inputs = submixPaths.flatMap((p) => ["-i", p]);
  const filter = `${bed}${submixPaths.map((_, k) => `[${first + k}:a]`).join("")}amix=inputs=${submixPaths.length + 1}:duration=first:normalize=0[sfxm]`;
  return { inputs, filter };
}

/**
 * The B-roll on V2..V9 that shows (the track not hidden, a clip switched on with a picture and a file here) as ffmpeg inputs
 * (from input `first` on) and a filter that lays each over `[0:v]` in ascending track order (higher track on top) for exactly
 * its own frames, into `[v]`. Ungraded, as a draft's cutaways are (preview.ts). Null when overlays draw nothing.
 */
export function v2OverlayFilter(tl: Timeline, files: Record<string, string>, first: number, from = 0, until = Infinity): { inputs: string[]; filter: string } | null {
  const overlayTracks = trackIdsOf(tl.tracks, "V", true);
  const items = overlayTracks.flatMap((t) => {
    const tr = tl.tracks[t];
    if (!tr || tr.hidden) return [];
    return tr.items.filter((it) => it.enabled !== false && it.rec < until && it.rec + it.len > from && !!files[it.src] && !!tl.sources[it.src]?.w).sort((a, b) => a.rec - b.rec);
  });
  if (!items.length) return null;
  const [num, den] = frameDuration(tl.fps);
  const secs = (frames: number) => ((frames * num) / den).toFixed(6);
  const inputs: string[] = [];
  // the joined shots on the timeline's own frame grid: at 23.976 their 90 kHz stamps fall a tick off it, and a cutaway lost its last frame
  const chains = [`[0:v]fps=${den}/${num}[v2b]`];
  items.forEach((rawIt, k) => {
    const it = rawIt as RenderItem;
    // Keep keyframes, fades and holds on the original clip clock. Trim after drawing it.
    const skip = Math.max(0, from - it.rec);
    const rec = Math.max(0, it.rec - from);
    const clip = skip ? `trim=start_frame=${skip}:end_frame=${it.len},setpts=PTS-STARTPTS` : `trim=end_frame=${it.len}`;
    const src = tl.sources[it.src]!;
    const still = isStillSource(src);
    const spd = typeof it.speed === "number" ? safeStretchSpeed(it.speed) : 1;
    // a frame more than the clip is read, then cut to the frame (trim): a source at another rate never ends one short
    inputs.push(...alphaDecoderArgs(src, files[it.src]!), ...(still ? [] : ["-ss", (it.in / src.fps).toFixed(6), "-t", secs(Math.ceil((it.len + 1) * spd))]), "-i", files[it.src]!);
    // truly opaque full-frame overlays replace what's under them; anything with alpha, fade, opacity, crop, rot, blend, keys or partial framing sits over
    const clear = !isOpaqueFullFrame(tl, it);
    const hold = still || it.freeze ? "trim=end_frame=1,tpad=stop=-1:stop_mode=clone" : spd !== 1 ? `setpts=(PTS-STARTPTS)/${spd}` : "";
    const fades = fadeFilter(it, 0, it.len, tl.fps, false, clear);
    const blendMode = normalizeBlendMode(it.blend_mode);
    const baseLabel = k ? `v2m_${k - 1}` : "v2b";
    const outSuffix = k === items.length - 1 ? `,${TAIL}[v]` : `[v2m_${k}]`;

    if (hasDynamicSpatialKeys(it)) {
      chains.push(
        ...buildVisualChain(`${first + k}:v`, `v2k_${k}`, tl, it, {
          prep: hold,
          frames: it.len,
          from: 0,
          speed: spd,
          clear,
          prefix: `p2_${k}`,
          fadeArgs: fades,
        }),
        `[v2k_${k}]${clip},${tailOf(clear ? "yuva420p" : "yuv420p")}${blendMode ? "" : `,setpts=PTS-STARTPTS+round(${secs(rec)}/TB)`}[v2_${k}]`,
      );
    } else {
      const head = hold ? `${hold},` : "";
      const fadeStr = fades.length ? `,${fades.join(",")}` : "";
      const ptsShift = blendMode ? ",setpts=PTS-STARTPTS" : `,setpts=PTS-STARTPTS+round(${secs(rec)}/TB)`;
      chains.push(
        `[${first + k}:v]${head}${shotFilter(tl, it, undefined, undefined, 0, clear, spd, `v2_${k}_`)}${fadeStr},${clip},${tailOf(clear ? "yuva420p" : "yuv420p")}${ptsShift}[v2_${k}]`,
      );
    }

    if (blendMode) {
      chains.push(
        `[${baseLabel}]split[v2s1_${k}][v2s2_${k}]`,
        `[v2s1_${k}]trim=start_frame=${rec}:end_frame=${rec + it.len - skip},setpts=PTS-STARTPTS,format=rgba[v2bg_${k}]`,
        `[v2_${k}]format=rgba,split[v2o1_${k}][v2o2_${k}]`,
        `[v2bg_${k}][v2o1_${k}]blend=all_mode=${blendMode}:shortest=1[v2bl_${k}]`,
        `[v2o2_${k}]alphaextract[v2oa_${k}]`,
        `[v2bl_${k}][v2oa_${k}]alphamerge,setpts=PTS-STARTPTS+round(${secs(rec)}/TB)[v2ba_${k}]`,
        `[v2s2_${k}][v2ba_${k}]overlay=eof_action=pass${outSuffix}`,
      );
    } else {
      chains.push(`[${baseLabel}][v2_${k}]overlay=eof_action=pass${outSuffix}`);
    }
  });
  return { inputs, filter: chains.join(";") };
}

/** Audio can end before the picture. Input seeks are relative to the container start. */
export async function audioAvailability(tl: Timeline, files: Record<string, string>, signal?: AbortSignal) {
  const silent = new Set<string>();
  const ends = new Map<string, number>();
  const audioTracks = trackIdsOf(tl.tracks, "A");
  for (const src of new Set(audioTracks.flatMap((t) => (tl.tracks[t]?.items ?? []).map((i) => i.src)))) {
    if (!files[src]) continue;
    const info = await ffprobe(files[src], ["-select_streams", "a:0", "-show_entries", "stream=start_time,duration:stream_tags=DURATION:format=start_time"]).catch(() => null);
    if (!info) continue;
    const stream = info.streams?.[0];
    if (!stream) {
      silent.add(src);
      continue;
    }
    // Matroska's DURATION tag gives the end timestamp, including the track's initial offset.
    const tag = /^(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)$/.exec(stream.tags?.DURATION ?? "");
    const duration = Number(stream.duration);
    // Standalone audio (e.g. WAV) can omit both start times.
    const origin = Number(info.format?.start_time ?? 0);
    const seconds = duration > 0
      ? Number(stream.start_time ?? origin) - origin + duration
      : tag ? Number(tag[1]) * 3600 + Number(tag[2]) * 60 + Number(tag[3]) - origin : NaN;
    if (Number.isFinite(seconds) && seconds > 0) ends.set(src, Number(seconds.toFixed(6)));
  }

  async function hasAudioAt(src: string, seconds: number) {
    const seek = seconds.toFixed(6);
    if (silent.has(src)) return false;
    const end = ends.get(src);
    if (end !== undefined) return Number(seek) < end;
    // Unfinalized recordings may lack both durations. Match the renderer's seek and decode just one frame.
    const sample = () => runMediaBuffer(["-ss", seek, "-i", files[src]!, "-map", "0:a:0", "-frames:a", "1", "-f", "s16le", "-"]);
    const frame = await (signal ? withSignal(signal, sample) : sample());
    return frame.length > 0;
  }

  async function looseVoices(items: Item[], fromFrame = 0) {
    const audible = new Set<Item>();
    for (const it of items) {
      const { start } = audioPosition(tl, it, fromFrame);
      if (await hasAudioAt(it.src, start / tl.sources[it.src]!.fps)) audible.add(it);
    }
    return audible;
  }
  return { silent, hasAudioAt, looseVoices };
}

/** Keep the full renderer's stretch boundaries and clocks. A dissolve uses the previous rendered tail,
 * and a dissolving ramp is composited after joining all its stretches. */
export function planShots(tl: Timeline, window?: Pick<PreviewWindow, "start" | "end">) {
  const shots = [...tl.tracks.V1.items].sort((a, b) => a.rec - b.rec);
  const [num, den] = frameDuration(tl.fps);
  let frame = 0;
  const indexed = shots.map((item, i) => {
    const start = frame;
    let source = 0;
    const stretches = stretchesOf(item, tl.fps).map(s => {
      const at = frame, srcOff = source;
      source += ((s.frames * num) / den) * safeStretchSpeed(s.speed);
      frame += s.frames;
      return { ...s, at, srcOff };
    });
    return { item, prev: shots[i - 1], start, end: frame, stretches };
  });
  if (!window) return indexed;
  let first = indexed.findIndex(x => x.end > window.start);
  if (first < 0) return [];
  while (first > 0 && indexed[first]!.item.enter === "dissolve") --first;
  return indexed.slice(first).filter(x => x.start < window.end).map(x => {
    if (x.item.enter === "dissolve") return x;
    // A predecessor may only be needed to supply a final frame.
    const stretches = x.end <= window.start ? x.stretches.slice(-1)
      : x.stretches.filter(s => s.at < window.end && s.at + s.frames > window.start);
    return { ...x, stretches };
  });
}

/**
 * Renders a planned timeline into `out` (.mp4): V1's shots with their effects, the B-roll on V2 over them (the picture
 * is encoded again only then), the linked A1 sound where a shot plays its own, the song on A2 at its level under all of
 * it, and the sound effects on A3, brought to -14 LUFS as every preview is.
 */
export async function renderPlanPreview(tl: Timeline, files: Record<string, string>, out: string, signal?: AbortSignal, grade?: Cdl, window?: PreviewWindow): Promise<void> {
  const [num, den] = frameDuration(tl.fps);
  const secs = (frames: number) => (frames * num) / den;
  const gop = Math.max(12, Math.round((tl.fps || 30) / 2));
  const parts = `${out}.parts`;
  await rm(parts, { recursive: true, force: true });
  await mkdir(parts, { recursive: true });
  try {
    const texts: TextOn[] = [];
    for (const [k, x] of (tl.plan?.texts ?? []).entries()) {
      const file = path.join(parts, `text-${k}.txt`);
      await writeFile(file, x.text);
      texts.push({ ...x, file });
    }
    const font = texts.length ? path.join(requireFontsDir(), TEXT_FONT) : undefined;
    const { w: PW, h: PH } = previewSize(tl);
    const segs: { file: string; frames: number }[] = [];
    let segSeq = 0;
    let total = 0;
    const shots = planShots(tl, window);
    const cache = window?.cache;
    const seen = new Map<string, string>();
    const version = cache ? await toolVersion() : "";
    const fromFrame = window?.start ?? 0;
    const totalFrames = tl.tracks.V1.items.reduce((n, item) => n + item.len, 0);
    const until = window?.end ?? totalFrames;
    const overlaps = (it: Item) => it.len > 0 && it.rec < until && it.rec + it.len > fromFrame;
    const { silent, hasAudioAt, looseVoices } = await audioAvailability(tl, files, signal);
    const voices = tl.tracks.A1.mute ? [] : tl.tracks.A1.items.filter((x) => x.enabled !== false && !silent.has(x.src));
    const usedVoices = new Set(tl.tracks.V1.items.map(v => voices.find(x => v.link && x.link === v.link)));
    let heard = false;
    for (const { item: v, prev: preceding, stretches } of shots) {
      const linked = voices.find((x) => v.link && x.link === v.link);
      const src = tl.sources[v.src]!;
      // an inset plays over the shot before it, from where that shot ends (pulled back when its source ends sooner)
      const prev = v.frame === "inset" ? preceding : undefined;
      const under = prev && tl.sources[prev.src]!.w ? tl.sources[prev.src]! : undefined;
      const underFrom = prev && under ? Math.max(0, Math.min(prev.in / under.fps + sourceSpan(prev.len / tl.fps, prev.speed, prev.ramp), under.dur / under.fps - (v.len / tl.fps) * 4)) : 0;
      const multiDissolve = v.enter === "dissolve" && stretches.length > 1;
      const shotSegs: Array<{ file: string; frames: number }> = [];
      for (const s of stretches) {
        const { srcOff } = s;
        if (signal?.aborted) throw new Error("Stopped");
        const safeSpeed = safeStretchSpeed(s.speed);
        const safeStretch: Stretch = safeSpeed === s.speed ? s : { ...s, speed: safeSpeed };
        let seg = path.join(parts, `${String(segSeq++).padStart(4, "0")}.mov`);
        const at = secs(v.rec) + s.off;
        const from = v.in / src.fps + srcOff;
        const vStill = isStillSource(src);
        const picIn = (s: { alpha?: boolean } | undefined, file: string, atSec: number, still: boolean) => [
          ...alphaDecoderArgs(s, file),
          ...(still ? ["-i", file] : ["-ss", atSec.toFixed(6), "-i", file]),
        ];
        const picture = src.w ? picIn(src, files[v.src]!, from, vStill) : ["-f", "lavfi", "-i", `color=c=black:s=${PW}x${PH}:r=${den}/${num}`];
        const audioStart = linked ? linked.in / tl.sources[linked.src]!.fps + srcOff : 0;
        const a = linked && await hasAudioAt(linked.src, audioStart) ? linked : undefined;
        if (a && !heard && s.at + s.frames > fromFrame && s.at < until) {
          heard = s.at >= fromFrame || await hasAudioAt(a.src, audioStart + secs(fromFrame - s.at) * safeSpeed);
        }
        const sound = a ? ["-ss", audioStart.toFixed(6), "-i", files[a.src]!] : ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"];
        const more = src.w
          ? [
              ...(under ? picIn(under, files[prev!.src]!, underFrom + srcOff, isStillSource(under)) : []),
              ...(v.split ?? []).flatMap((p) => {
                const ps = tl.sources[p.src]!;
                return picIn(ps, files[p.src]!, p.in / ps.fps + srcOff, isStillSource(ps));
              }),
            ]
          : [];
        const aSrcFps = a ? tl.sources[a.src]!.fps : tl.fps;
        const aGain = a ? gainFilter(a as RenderItem, a.in + srcOff * aSrcFps, aSrcFps * safeSpeed, secs(s.frames)) : null;
        const aDur = secs(s.frames).toFixed(6);
        const af = [
          "asetpts=PTS-STARTPTS",
          ...(a ? atempo(safeSpeed) : []),
          ...(aGain ? [aGain] : []),
          "aresample=48000",
          "aformat=channel_layouts=stereo",
          `apad=whole_dur=${aDur}`,
          `atrim=0:${aDur}`,
          "asetpts=PTS-STARTPTS",
        ];
        const stillPrep = vStill ? "trim=end_frame=1,tpad=stop=-1:stop_mode=clone," : "";
        const prevSeg = !multiDissolve && v.enter === "dissolve" && s.off === 0 && segs.length > 0 && segs[segs.length - 1]!.frames >= 1 ? segs[segs.length - 1] : undefined;
        const dissolveIn = prevSeg
          ? dissolveInFilter({
              nextFrames: s.frames,
              fps: tl.fps,
              dissolveFrames: Math.max(1, Math.min(Math.round(0.3 * tl.fps), Math.floor(v.len / 2))),
            })
          : null;
        const args = [
          ...picture,
          ...sound,
          ...more,
          "-filter_complex", `[0:v]${src.w ? `${stillPrep}${stretchFilter(tl, v, safeStretch, at, { grade, texts, font, ...(under ? { under } : {}), crossfade: multiDissolve || !!dissolveIn })}` : "format=yuv420p"},${NO_TURN_TAG}[v]`,
          "-map", "[v]", "-map", "1:a:0",
          "-af", af.join(","),
          "-frames:v", String(s.frames), "-t", secs(s.frames).toFixed(6),
          "-fps_mode", "cfr", "-video_track_timescale", "90000",
          "-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-crf", "23",
          "-maxrate", "6M", "-bufsize", "12M",
          "-g", String(gop),
          "-keyint_min", String(gop),
          "-sc_threshold", "0",
          "-c:a", "pcm_s16le",
        ];
        let reused = !!cache;
        if (cache) {
          const inputs = args.filter((_, k) => args[k - 1] === "-i" && args[k - 2] !== "lavfi");
          // Temporary text paths vary on every invocation. Hash the words and the font instead.
          const key = texts.length ? [...args.map(arg => arg.replaceAll(filterEscape(parts), "{parts}")),
            JSON.stringify(texts.map(x => x.text)), font!] : args;
          if (font) inputs.push(font);
          seg = await cachedSegment(cache, key, inputs, seen, async file => {
            reused = false;
            await ffmpeg([...args, "-f", "mov", file]);
          }, version);
        } else await ffmpeg([...args, seg]);
        window?.segments.push({ start: s.at, end: s.at + s.frames, reused });
        if (multiDissolve) {
          shotSegs.push({ file: seg, frames: s.frames });
        } else if (dissolveIn && prevSeg) {
          const dissolved = path.join(parts, `${String(segSeq++).padStart(4, "0")}-xfade.mov`);
          const tailSeek = Math.max(0, secs(Math.max(0, prevSeg.frames - 3))).toFixed(6);
          await ffmpeg([
            "-ss", tailSeek, "-i", prevSeg.file,
            "-i", seg,
            "-filter_complex", dissolveIn.filter,
            "-map", "[v]", "-map", "[a]",
            "-frames:v", String(s.frames), "-t", secs(s.frames).toFixed(6),
            "-fps_mode", "cfr", "-video_track_timescale", "90000",
            "-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-crf", "23",
            "-maxrate", "6M", "-bufsize", "12M",
            "-g", String(gop),
            "-keyint_min", String(gop),
            "-sc_threshold", "0",
            "-c:a", "pcm_s16le",
            dissolved,
          ]);
          segs.push({ file: dissolved, frames: s.frames });
        } else {
          segs.push({ file: seg, frames: s.frames });
        }
        total += secs(s.frames);
      }
      if (multiDissolve && shotSegs.length) {
        const shotFrames = shotSegs.reduce((sum, x) => sum + x.frames, 0);
        const shotList = path.join(parts, `${String(segSeq).padStart(4, "0")}-shot.txt`);
        const shotWhole = path.join(parts, `${String(segSeq++).padStart(4, "0")}-shot.mov`);
        await writeFile(shotList, shotSegs.map((x) => `file '${x.file.replace(/'/g, "'\\''")}'`).join("\n"));
        await ffmpeg(["-f", "concat", "-safe", "0", "-i", shotList, "-c", "copy", shotWhole]);
        const prevSeg = segs.length > 0 && segs[segs.length - 1]!.frames >= 1 ? segs[segs.length - 1] : undefined;
        const dissolveIn = prevSeg
          ? dissolveInFilter({
              nextFrames: shotFrames,
              fps: tl.fps,
              dissolveFrames: Math.max(1, Math.min(Math.round(0.3 * tl.fps), Math.floor(shotFrames / 2))),
            })
          : null;
        const dissolved = path.join(parts, `${String(segSeq++).padStart(4, "0")}-xfade.mov`);
        if (dissolveIn && prevSeg) {
          const tailSeek = Math.max(0, secs(Math.max(0, prevSeg.frames - 3))).toFixed(6);
          await ffmpeg([
            "-ss", tailSeek, "-i", prevSeg.file,
            "-i", shotWhole,
            "-filter_complex", dissolveIn.filter,
            "-map", "[v]", "-map", "[a]",
            "-frames:v", String(shotFrames), "-t", secs(shotFrames).toFixed(6),
            "-fps_mode", "cfr", "-video_track_timescale", "90000",
            "-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-crf", "23",
            "-maxrate", "6M", "-bufsize", "12M",
            "-g", String(gop),
            "-keyint_min", String(gop),
            "-sc_threshold", "0",
            "-c:a", "pcm_s16le",
            dissolved,
          ]);
          segs.push({ file: dissolved, frames: shotFrames });
        } else {
          const fadeDur = n4(Math.min(0.3, shotFrames / tl.fps / 2));
          await ffmpeg([
            "-i", shotWhole,
            "-vf", `fade=t=in:st=0:d=${fadeDur},${TAIL}`,
            "-frames:v", String(shotFrames), "-t", secs(shotFrames).toFixed(6),
            "-fps_mode", "cfr", "-video_track_timescale", "90000",
            "-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-crf", "23",
            "-maxrate", "6M", "-bufsize", "12M",
            "-g", String(gop),
            "-keyint_min", String(gop),
            "-sc_threshold", "0",
            "-c:a", "copy",
            dissolved,
          ]);
          segs.push({ file: dissolved, frames: shotFrames });
        }
      }
    }
    if (!segs.length) throw new Error("The plan has no shots");
    const listFile = path.join(parts, "list.txt");
    await writeFile(listFile, segs.map((x) => `file '${x.file.replace(/'/g, "'\\''")}'`).join("\n"));
    if (window) {
      const skip = window.start - shots[0]!.stretches[0]!.at;
      const count = window.end - window.start;
      if (skip || count !== Math.round(total * den / num)) {
        const slice = path.join(parts, "slice.mov");
        await ffmpeg(["-f", "concat", "-safe", "0", "-i", listFile,
          "-vf", `trim=start_frame=${skip}:end_frame=${skip + count},setpts=PTS-STARTPTS`,
          "-af", `atrim=start=${secs(skip)}:end=${secs(skip + count)},asetpts=PTS-STARTPTS`,
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-bf", "0", "-video_track_timescale", "90000",
          "-c:a", "pcm_s16le", slice]);
        await writeFile(listFile, "file 'slice.mov'\n");
      }
      total = secs(count);
    }
    const a2Tl: Timeline = {
      ...tl,
      tracks: {
        ...tl.tracks,
        A2: {
          ...tl.tracks.A2,
          items: tl.tracks.A2.items.map((it) => {
            if (it.fade_out !== undefined || it.rec >= totalFrames || it.rec + it.len < totalFrames) return it;
            const len = Math.max(1, Math.min(it.len, totalFrames - it.rec));
            const maxFadeOut = Math.max(0, len - (it.fade_in ?? 0));
            const fadeOut = Math.min(maxFadeOut, Math.round(0.6 * tl.fps));
            return fadeOut > 0 ? { ...it, len, fade_out: fadeOut } : { ...it, len };
          }),
        },
      },
    };
    // Calibrate the full A1 voice bus (both linked A1 in listFile and any unlinked A1 clips) to -16 LUFS BEFORE mixing A2..A9.
    const looseA1 = await looseVoices(voices.filter((x) => !usedVoices.has(x) && overlaps(x) && !!tl.sources[x.src] && !!files[x.src]), fromFrame);
    const hasVoice = heard || looseA1.size > 0;
    let voiceBusWav: string | null = null;
    if (looseA1.size > 0) {
      const a1Mix = await renderChunkedSfxMix(
        a2Tl,
        files,
        1,
        "[0:a]",
        ["A1"],
        (it) => looseA1.has(it),
        { tempDir: parts, durationS: total, signal, fromFrame },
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
    const audioOverlays = trackIdsOf(a2Tl.tracks, "A", true);
    const sfx = await renderChunkedSfxMix(
      a2Tl,
      files,
      voiceBusWav ? 2 : 1,
      bed,
      audioOverlays,
      (it) => overlaps(it) && !!tl.sources[it.src] && !!files[it.src] && !silent.has(it.src),
      { tempDir: parts, durationS: total, signal, fromFrame },
    );
    const postMixGainDb = !hasVoice && sfx && hasActiveMusicBed(a2Tl) ? voiceBusGainDb(await measureMixedLufs(listFile, sfx, signal)) : 0;
    const mix = `${masterAudioChain({ heard: hasVoice, voicePre, sfxFilter: sfx?.filter ?? null, postMixGainDb, voiceInput }).filter};[a]asetpts=PTS-STARTPTS,apad=whole_dur=${total.toFixed(6)},atrim=0:${total.toFixed(6)},asetpts=PTS-STARTPTS[a_out]`;
    // the B-roll's inputs come after the joined shots (0), optional voiceBusWav, and the mixed sound (A2 + A3)
    const v2First = (voiceBusWav ? 2 : 1) + (sfx ? sfx.inputs.filter((x) => x === "-i").length : 0);
    const v2 = v2OverlayFilter(tl, files, v2First, fromFrame, until);
    await ffmpegTo(out, [
      "-f", "concat", "-safe", "0", "-i", listFile,
      ...(voiceBusWav ? ["-i", voiceBusWav] : []),
      ...(sfx?.inputs ?? []),
      ...(v2?.inputs ?? []),
      "-filter_complex", v2 ? `${mix};${v2.filter}` : mix,
      "-map", v2 ? "[v]" : "0:v", "-map", "[a_out]",
      ...(v2
        ? [
            "-fps_mode", "cfr", "-video_track_timescale", "90000",
            "-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-crf", "23",
            "-maxrate", "6M", "-bufsize", "12M",
            "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0",
          ]
        : ["-c:v", "copy"]),
      "-ar", "48000", "-c:a", "aac", "-b:a", "192k",
      "-movflags", "+faststart",
    ]);
    if (cache) await trimSegments(cache).catch(e => console.warn(`[editor] segment cache: ${e}`));
  } finally {
    await rm(parts, { recursive: true, force: true });
  }
}
