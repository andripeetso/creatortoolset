import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CardAudioSignal, CardsDraw } from "../../contracts/devices";
import type { GenSpec } from "../../contracts/edit-plan";
import { resolveFontsDir } from "../export";
import { ffmpegCommand } from "../ffmpeg-runtime";
import { isCloud } from "../lib/env";
import { atomically, ffmpeg, ffmpegSlot, heavyMediaSlot, writeJsonAtomic } from "../library/media/run";
import { normalizeCardCues, type CardCue } from "./cards/state";

/**
 * Generated clips: pictures made from nothing but a style and the sound, for an edit with footage or without. Each
 * style is one ffmpeg graph (its own sources and filters, nothing else to install). With `audio` the picture moves to
 * that sound from `audioStartS`; without it, to a made-up beat, so it still moves. `palette` sets the colours, `seed`
 * makes a clip repeatable, and words that name no style land on the nearest one.
 *
 * Two passes, each one ffmpeg in the server-wide limit (`ffmpegSlot`): the sound is read once into a level per frame
 * (how loud, and how hard the low end hits), written as a tiny video of a few grey pixels a frame; then the picture is
 * drawn with that video as one of its inputs. Both stream, so a clip takes time in step with its length and no song
 * is held in memory. A caller must not hold an ffmpeg slot while it waits here.
 */

export const MIN_VISUAL_SECONDS = 0.2;
export const MAX_VISUAL_SECONDS = 300;

export type AudioEnvelope = CardAudioSignal;

export interface GenerateSpec extends GenSpec {
  /** true: encode WebM VP9 yuva420p with luminance/mask-to-alpha so the visualizer composites cleanly over V1..V9 */
  alpha?: boolean;
}

export interface GenClip {
  path: string;
  w: number;
  h: number;
  fps: number;
  seconds: number;
  alpha?: boolean;
}

/** What one style's graph is built from. Inputs: [0:a] the sound, [1:v] the level video (3×1 grey: L, K, G). */
interface Ctx {
  w: number;
  h: number;
  fps: number;
  /** frames to draw */
  n: number;
  seconds: number;
  rnd: () => number;
  seed: number;
  /** colour stops, from the picture's dark parts to its brightest, as [r,g,b] 0–255 */
  stops: Rgb[];
}

type Rgb = [number, number, number];

interface Style {
  id: string;
  line: string;
  /** words that point at this style */
  words: string[];
  palette: string[];
  /** the graph up to a grey picture `[g]` at w×h, which the palette colours */
  graph: (c: Ctx) => string;
  /** the level pulses the picture's brightness (styles drawn from the sound itself already move with it) */
  pulse: boolean;
}

// ——— pieces shared by the styles ———

const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
const f = (v: number) => (Math.round(v * 1e4) / 1e4).toString();

/** The level video at a working size, each third of it one value: L (loudness) at x=0, K (the hit) at the middle. */
const level = (w: number, h: number, label: string) => `[1:v]scale=${w}:${h}:flags=neighbor,format=gray[${label}]`;
/** In a geq over the level video: L and K as 0–1. */
const L = "(p(0,0)/255)";
const K = "(p(W/2,0)/255)";

/** A grey field from a geq expression drawn at a third of the size (smooth fields lose nothing), then scaled up. */
function field(c: Ctx, expr: string, div = 3): string {
  const sw = even(c.w / div);
  const sh = even(c.h / div);
  return `${level(sw, sh, "lv")};[lv]geq=lum='${expr}',scale=${c.w}:${c.h}:flags=bicubic[g]`;
}

/** Centred coordinates in a geq, in heights: x across, y down, both 0 at the middle. */
const X = "((X-W/2)/H)";
const Y = "((Y-H/2)/H)";

/** The sound as a stereo stream that never runs out (a song shorter than the clip goes quiet, not short). */
const sound = (label: string) => `[0:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,apad[${label}]`;

/** A soft glow round the bright parts: the picture plus a blurred copy of itself. */
const glow = (inp: string, out: string, sigma: number) =>
  `[${inp}]split[${out}a][${out}b];[${out}b]gblur=sigma=${f(sigma)}[${out}c];[${out}a][${out}c]blend=all_mode=screen[${out}]`;

/** Constant-Q spectrum bars (`bars` wide, `h` tall, white on black): one per few notes, so a song fills them evenly. */
const cqt = (inp: string, bars: number, h: number, fps: number) =>
  `[${inp}]showcqt=s=480x${h}:r=${fps}:sono_h=0:bar_h=${h}:axis=0:bar_g=2:bar_v=6:count=1,format=gray,scale=${bars}:${h}:flags=area,lut=y='if(gt(val,30),255,0)'`;

const pick = <T>(c: Ctx, xs: readonly T[]): T => xs[Math.floor(c.rnd() * xs.length)]!;

// Interesting places to zoom into, where the edge keeps detail deep down.
const DEEP: Array<[number, number]> = [
  [-0.7453, 0.1127],
  [-0.77568377, 0.13646737],
  [0.001643721971153, -0.822467633298876],
  [-0.10109636384562, 0.95628651080914],
];

const STYLES: Style[] = [
  {
    id: "spectrum",
    line: "Glowing spectrum bars, bass in the middle and treble out to the sides, jumping with the song",
    words: ["spectrum", "bars", "bar", "equalizer", "equaliser", "eq", "frequency", "frequencies", "analyzer", "analyser", "visualizer", "visualiser", "visualization", "visualisation", "audio", "music", "bass", "meter"],
    palette: ["#1b0b3a", "#6a1bd6", "#ff3d9a", "#ffd166"],
    pulse: false,
    graph: (c) => {
      // a constant-Q spectrum (one bar per few notes), mirrored so the bass sits in the middle
      const half = 16;
      const bw = Math.max(2, Math.floor(c.w / (half * 2)));
      const bh = even(c.h * 0.55);
      return [
        sound("a"),
        `${cqt("a", half, bh, c.fps)},scale=${half * bw}:${bh}:flags=neighbor,` +
          `geq=lum='if(lt(mod(X,${bw}),${Math.max(1, Math.round(bw * 0.25))}),0,p(X,Y)*(0.35+0.65*Y/H))',split[r][l];[l]hflip[lf];[lf][r]hstack,` +
          `pad=${c.w}:${c.h}:(ow-iw)/2:oh-ih-${even(c.h * 0.15)},lagfun=decay=0.86[b0]`,
        glow("b0", "g", c.w / 40),
      ].join(";");
    },
  },
  {
    id: "radial",
    line: "A ring of the song's frequencies round the middle, bursting outward on the beat",
    words: ["radial", "circle", "circular", "ring", "round", "orb", "sun", "halo", "burst"],
    palette: ["#02101f", "#0a6cff", "#3de0ff", "#f4fbff"],
    pulse: false,
    graph: (c) => {
      // spectrum bars bent round the centre (polar remap; the maps are drawn once and repeated), bass at the top
      const bars = 36;
      const sh = 256;
      const r0 = 0.2 * Math.min(c.w, c.h);
      const r1 = 0.47 * Math.min(c.w, c.h);
      const still = (fmt: string, e: string) =>
        `nullsrc=s=${c.w}x${c.h}:d=1:r=1,format=${fmt},geq=lum='${e}',loop=loop=-1:size=1,fps=${c.fps}`;
      const map = (e: string) => still("gray16le", e);
      const ang = `abs(atan2(X-W/2,H/2-Y))/PI`;
      const rad = `hypot(X-W/2,Y-H/2)`;
      return [
        sound("a"),
        `${cqt("a", bars, sh, c.fps)},scale=${bars * 8}:${sh}:flags=neighbor,geq=lum='if(lt(mod(X,8),3),0,p(X,Y))',format=gray16le[band]`,
        `${map(`min(${ang}*${bars * 8},${bars * 8 - 1})`)}[xm]`,
        `${map(`if(between(${rad},${f(r0)},${f(r1)}),${sh - 1}-(${rad}-${f(r0)})/${f(r1 - r0)}*${sh - 1},${sh * 4})`)}[ym]`,
        // a thin ring under the bars keeps the shape when the song is quiet
        `${still("gray", `140*exp(-pow((${rad}-${f(r0 - 4)})/${f(Math.max(1, c.w / 400))},2))`)}[ring]`,
        `[band][xm][ym]remap=fill=black,format=gray,lagfun=decay=0.85[bars];[bars][ring]blend=all_mode=lighten[r0]`,
        glow("r0", "g", c.w / 35),
      ].join(";");
    },
  },
  {
    id: "waves",
    line: "Three glowing waveform ribbons, low, mid and high, flowing across the frame",
    words: ["wave", "waves", "waveform", "ribbon", "ribbons", "line", "lines", "flowing", "sound", "voice", "podcast"],
    palette: ["#05060f", "#00b3a4", "#7cf2c8", "#fff4c2"],
    pulse: false,
    graph: (c) => {
      const bh = even(c.h * 0.2);
      // each band its own brightness, so each takes its own colour from the palette
      const one = (inp: string, out: string, af: string, lift: number) =>
        `[${inp}]${af},showwaves=s=${c.w}x${bh}:mode=p2p:rate=${c.fps}:scale=sqrt:draw=full:colors=white,format=gray,dilation,lut=y='val*${f(lift)}'[${out}]`;
      return [
        sound("a"),
        `[a]asplit=3[a1][a2][a3]`,
        one("a1", "w1", "lowpass=f=200", 1),
        one("a2", "w2", "bandpass=f=1000:width_type=o:w=2,volume=2", 0.75),
        one("a3", "w3", "highpass=f=4000,volume=1.5", 0.55),
        `color=c=black:s=${c.w}x${c.h}:r=${c.fps},format=gray[bg]`,
        `[bg][w1]overlay=y=${even(c.h * 0.17)}[o1];[o1][w2]overlay=y=${even(c.h * 0.4)}[o2];[o2][w3]overlay=y=${even(c.h * 0.63)},lagfun=decay=0.85[r0]`,
        glow("r0", "g", c.w / 45),
      ].join(";");
    },
  },
  {
    id: "scope",
    line: "A laser-like vectorscope: the left and right channels drawn against each other as glowing loops",
    words: ["scope", "vectorscope", "oscilloscope", "lissajous", "laser", "vector", "loops", "neon"],
    palette: ["#000000", "#13ff8a", "#b6ffd9", "#ffffff"],
    pulse: false,
    graph: (c) => {
      const s = even(Math.min(c.w, c.h) * 0.95);
      return [
        sound("a"),
        // a few milliseconds between the channels opens a mono song into loops
        `[a]adelay=delays=0|${(2 + Math.floor(c.rnd() * 4)).toString()},avectorscope=s=${s}x${s}:r=${c.fps}:mode=lissajous:draw=line:scale=sqrt:zoom=1.1:rc=255:gc=255:bc=255:rf=30:gf=30:bf=30,` +
          `format=gray,lagfun=decay=0.7,pad=${c.w}:${c.h}:(ow-iw)/2:(oh-ih)/2[r0]`,
        glow("r0", "g", c.w / 60),
      ].join(";");
    },
  },
  {
    id: "plasma",
    line: "Liquid plasma: soft colour bands that melt into each other and shift on the beat",
    words: ["plasma", "liquid", "lava", "psychedelic", "trippy", "abstract", "melt", "fluid", "acid", "retro", "dream"],
    palette: ["#1a0536", "#ff2e88", "#ffb000", "#2de2e6"],
    pulse: true,
    graph: (c) => {
      const [a, b, d, e] = [0, 1, 2, 3].map(() => f(c.rnd() * 6.283));
      const [k1, k2, k3, k4] = [7, 6, 5, 11].map((k) => f(k * (0.8 + 0.4 * c.rnd())));
      const v =
        `sin(${X}*${k1}+T*0.6+${a})+sin(${Y}*${k2}-T*0.45+${b})+sin((${X}*cos(T*0.1)+${Y}*sin(T*0.13))*${k3}+${d})` +
        `+sin(hypot(${X}-0.15*sin(T*0.35+${e}),${Y}-0.3*cos(T*0.27+${a}))*${k4}-T*0.9)`;
      return field(c, `127.5+127.5*sin((${v})*1.2+3*${L})`);
    },
  },
  {
    id: "tunnel",
    line: "Flying down an endless tunnel of lights that surges forward with the music",
    words: ["tunnel", "warp", "hyperspace", "vortex", "wormhole", "portal", "speed", "travel", "infinite"],
    palette: ["#000000", "#3a0ca3", "#f72585", "#fefae0"],
    pulse: true,
    graph: (c) => {
      const n = pick(c, [6, 8, 10, 12]);
      const tw = f((c.rnd() - 0.5) * 2);
      const r = `(hypot(${X},${Y})+0.002)`;
      const z = `(0.3/${r}+T*0.9+1.4*${L})`;
      const s = `sin(${z}*2*PI)*sin(atan2(${Y},${X})*${n}+${z}*${tw}+T*0.4)`;
      return field(c, `255*min(1,${r}*5)*pow(0.5+0.5*${s},1.6)`, 2);
    },
  },
  {
    id: "shapes",
    line: "Strobing geometric shapes: nested squares, hexagons or triangles turning against each other, flashing on hits",
    words: ["shapes", "glitch", "geometric", "geometry", "strobe", "strobing", "square", "squares", "triangle", "hexagon", "kaleidoscope", "festival", "rave", "techno", "club", "stage", "edm"],
    palette: ["#050505", "#ff0054", "#ffbd00", "#ffffff"],
    pulse: true,
    graph: (c) => {
      const rings = f(6 + c.rnd() * 6);
      const dist = (u: string, v: string) =>
        pick(c, [
          `max(abs(${u}),abs(${v}))`,
          `max(abs(${u})*0.866+abs(${v})*0.5,abs(${v}))`,
          `max(abs(${u})*0.866+${v}*0.5,-${v})`,
        ]);
      const layer = (spin: number) => {
        const th = `(T*${f(spin)})`;
        const u = `(${X}*cos(${th})-${Y}*sin(${th}))`;
        const v = `(${X}*sin(${th})+${Y}*cos(${th}))`;
        const q = `(${dist(u, v)}*${rings}-T*0.7-1.2*${L})`;
        return `lt(${q}-floor(${q}),0.5)`;
      };
      // two layers turning against each other, each its own brightness: where they cross takes a third colour
      const bands = `(0.6*${layer(0.25 + c.rnd() * 0.2)}+0.4*${layer(-(0.15 + c.rnd() * 0.2))})`;
      // the strobe: a hard hit turns the picture inside out for a frame or two
      return field(c, `255*if(gt(${K},0.7),1-${bands},${bands})`, 2);
    },
  },
  {
    id: "fractal",
    line: "A slow dive into a Mandelbrot fractal, its edge unfolding into ever finer detail",
    words: ["fractal", "mandelbrot", "zoom", "dive", "infinite", "math", "cosmic", "space"],
    palette: ["#03071e", "#6a040f", "#e85d04", "#ffba08", "#fffbe6"],
    pulse: true,
    graph: (c) => {
      const [x, y] = pick(c, DEEP);
      // starts close on the edge and halves the view every 1.5 s; a long clip dives slower, as past 13 halvings the
      // edge turns black at this many iterations
      const end = 0.02 * 2 ** -Math.min(c.seconds / 1.5, 13);
      const sw = even(c.w / 2);
      const sh = even(c.h / 2);
      return (
        `mandelbrot=s=${sw}x${sh}:rate=${c.fps}:start_x=${x}:start_y=${y}:start_scale=0.02:end_scale=${end}:end_pts=${c.n}:maxiter=400:` +
        `outer=normalized_iteration_count:inner=black,format=gray,scale=${c.w}:${c.h}:flags=bicubic[g]`
      );
    },
  },
  {
    id: "automata",
    line: "Cellular automata: rule-made pixel patterns of triangles and lace that keep growing down the screen",
    words: ["automata", "automaton", "cellular", "cells", "pixel", "pixels", "8bit", "8-bit", "lace", "pattern", "generative", "code"],
    palette: ["#0b0c10", "#1f6feb", "#58f5c0", "#f0f6fc"],
    pulse: true,
    graph: (c) => {
      const cell = Math.max(2, Math.round(c.w / 160));
      const cw = Math.ceil(c.w / cell);
      const rule = pick(c, [18, 22, 90, 150]); // the rules that grow lace from a few cells (an odd one flips every empty row)
      return [
        `cellauto=s=${cw}x${Math.ceil(c.h / cell)}:rate=${c.fps}:rule=${rule}:seed=${c.seed}:ratio=0.03:scroll=1:full=1:stitch=1,format=gray,` +
          `scale=${cw * cell}:${Math.ceil(c.h / cell) * cell}:flags=neighbor,crop=${c.w}:${c.h}:0:0[r0]`,
        glow("r0", "g", c.w / 120),
      ].join(";");
    },
  },
  {
    id: "life",
    line: "The Game of Life: colonies of cells that are born, spread and fade, leaving glowing trails",
    words: ["life", "conway", "colony", "colonies", "organic", "bacteria", "growth", "grow", "cells"],
    palette: ["#07020f", "#3b0f70", "#f72585", "#ffd6ff"],
    pulse: true,
    graph: (c) => {
      const cell = Math.max(2, Math.round(c.w / 135));
      const cw = Math.ceil(c.w / cell);
      const ch = Math.ceil(c.h / cell);
      const rule = pick(c, ["B3/S23", "B36/S23", "B3678/S34678", "B368/S245"]);
      return [
        `life=s=${cw}x${ch}:rate=${c.fps}:rule=${rule}:seed=${c.seed}:ratio=0.35:mold=8:stitch=1:life_color=white:death_color=black:mold_color=#404040,format=gray,` +
          `scale=${cw * cell}:${ch * cell}:flags=neighbor,crop=${c.w}:${c.h}:0:0[r0]`,
        glow("r0", "g", c.w / 90),
      ].join(";");
    },
  },
  {
    id: "aurora",
    line: "Aurora: soft curtains of light waving across a dark sky, rays hanging down, calm under any sound",
    words: ["aurora", "flow", "gradient", "gradients", "soft", "calm", "chill", "ambient", "sky", "northern", "curtain", "mood", "minimal", "dreamy", "lofi"],
    palette: ["#020617", "#0e7490", "#34d399", "#e0f2fe"],
    pulse: true,
    graph: (c) => {
      // curtains of light: a bright edge that waves across, rays hanging down from it, two layers drifting apart
      const curtain = (k: number) => {
        const [a, b, r] = [0, 1, 2].map(() => f(c.rnd() * 6.283));
        const y0 = f(0.3 + 0.25 * k);
        const edge = `(${y0}+0.1*sin(X/W*3+T*0.35+${a})+0.05*sin(X/W*8-T*0.6+${b})-0.04*${L})`;
        const d = `(Y/H-${edge})`;
        const rays = `(0.55+0.45*sin(X/W*40+T*1.5+3*sin(X/W*6+T*0.2+${r})))`;
        return `if(gt(${d},0),exp(-${d}*${f(7 - 2 * k)})*${rays},exp(-pow(${d}*25,2)))`;
      };
      return field(c, `255*min(1,(0.75*${curtain(0)}+0.6*${curtain(1)})*(0.7+0.3*${L}))`, 2);
    },
  },
];

/** Each style with one plain line the AI reads to choose. */
export function styles(): Array<{ id: string; line: string }> {
  return STYLES.map(({ id, line }) => ({ id, line }));
}

/** The style a word or a few free words name: an id, then the words each style answers to, then the first style. */
export function styleFor(words: string): Style {
  const low = words.toLowerCase();
  const exact = STYLES.find((s) => s.id === low.trim());
  if (exact) return exact;
  const tokens = low.split(/[^a-z0-9-]+/).filter((t) => t.length > 1);
  let best = STYLES[0]!;
  let score = 0;
  for (const s of STYLES) {
    let n = 0;
    for (const t of tokens) {
      if (t === s.id) n += 3;
      else if (s.words.includes(t)) n += 2;
      else if (t.length >= 4 && s.words.some((w) => w.length >= 4 && (t.startsWith(w) || w.startsWith(t)))) n += 1;
    }
    if (n > score) [best, score] = [s, n];
  }
  return best;
}

const parseHex = (s: string): Rgb | null => {
  const m = /^#?([0-9a-f]{6})$/i.exec(s.trim());
  if (!m) return null;
  const v = parseInt(m[1]!, 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
};
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map((i) => Math.round(a[i]! + (b[i]! - a[i]!) * t)) as Rgb;
const luma = (c: Rgb) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/**
 * Stops for a grey picture, in the palette's order: the first colour for the dark parts, the last for the brightest.
 * A first colour that is not dark gets a near-black of itself before it, so the picture keeps its depth; one colour
 * runs from its near-black through it to a light tint.
 */
function stopsOf(colours: Rgb[]): Rgb[] {
  const [first] = colours;
  if (colours.length === 1) return [mix(first!, [0, 0, 0], 0.9), first!, mix(first!, [255, 255, 255], 0.7)];
  return luma(first!) < 40 ? colours : [mix(first!, [0, 0, 0], 0.85), ...colours];
}

/** lutrgb expressions mapping grey 0–255 along the stops, one per channel. */
function paletteLut(stops: Rgb[]): string {
  const step = 255 / (stops.length - 1);
  const ch = (i: number) => {
    let e = f(stops[stops.length - 1]![i]!);
    for (let k = stops.length - 2; k >= 0; k--) {
      const a = stops[k]![i]!;
      const b = stops[k + 1]![i]!;
      e = `if(lt(val,${f(step * (k + 1))}),${f(a)}+${f((b - a) / step)}*(val-${f(step * k)}),${e})`;
    }
    return `'${e}'`;
  };
  return `lutrgb=r=${ch(0)}:g=${ch(1)}:b=${ch(2)}`;
}

/** A small seeded generator (mulberry32): the same seed, the same clip. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const num = (v: unknown, lo: number, hi: number, dflt: number) => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/** The made-up beat a clip moves to when it has no sound: a kick, a clap, a bass line and a pad, from the seed. */
function madeUpBeat(seed: number, seconds: number): string {
  const r = rng(seed ^ 0x5eed);
  const p = 60 / (100 + Math.floor(r() * 28));
  const root = f(41 + r() * 25);
  const P = f(p);
  const expr =
    `0.9*sin(2*PI*(45+90*exp(-30*mod(t,${P})))*mod(t,${P}))*exp(-7*mod(t,${P}))` +
    `+0.25*(2*random(0)-1)*exp(-20*mod(t+${f(p / 2)},${f(p * 2)}))` +
    `+0.3*sin(2*PI*${root}*2*t)*exp(-3*mod(t+${f(p / 2)},${P}))` +
    `+0.15*sin(2*PI*${root}*4*t+2*sin(2*PI*0.25*t))*(0.5+0.5*sin(2*PI*t/${f(p * 16)}))`;
  return `aevalsrc=exprs='${expr}':s=44100:d=${f(seconds + 1)}`;
}

/** Runs ffmpeg in the server-wide limit; abort kills it. stdout goes to `onData` when given. */
function run(args: string[], signal?: AbortSignal, onData?: (b: Buffer) => void): Promise<void> {
  return ffmpegSlot(
    () =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
        const p = spawn(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], {
          signal,
          stdio: ["ignore", onData ? "pipe" : "ignore", "pipe"],
        });
        let err = "";
        p.stderr!.on("data", (d) => (err = (err + d.toString()).slice(-2000)));
        if (onData) p.stdout!.on("data", onData);
        p.on("error", reject);
        p.on("close", (code) => {
          if (signal?.aborted) reject(signal.reason ?? new Error("aborted"));
          else if (code === 0) resolve();
          else reject(new Error(err.trim() || `ffmpeg exited ${code}`));
        });
      }),
  );
}

const SR = 11025;

interface RawEnvelope {
  rms: Float32Array;
  bass: Float32Array;
  beats: Float32Array;
}

/**
 * Streaming per-frame audio envelope analyzer: reads mono + 150 Hz low-passed f32le samples from ffmpeg in one pass
 * and computes normalized 0..1 rms (smoothed loudness), bass (smoothed low end), and beats (fast-decaying onset flux).
 */
async function measureEnvelope(input: string[], seconds: number, n: number, fps: number, signal?: AbortSignal): Promise<RawEnvelope> {
  const rms = new Float32Array(n);
  const low = new Float32Array(n);
  let i = 0; // sample index
  let frame = 0;
  let end = Math.floor(SR / fps);
  let sum = 0;
  let sumLo = 0;
  let count = 0;
  let rest = Buffer.alloc(0);
  const close = () => {
    if (frame < n && count) {
      rms[frame] = Math.sqrt(sum / count);
      low[frame] = Math.sqrt(sumLo / count);
    }
    frame++;
    end = Math.floor(((frame + 1) * SR) / fps);
    sum = sumLo = count = 0;
  };
  await run(
    [
      ...input,
      "-filter_complex",
      `[0:a]aformat=sample_fmts=flt:sample_rates=${SR}:channel_layouts=mono,apad,asplit[x][y];[y]lowpass=f=150,lowpass=f=150[lo];[x][lo]amerge=inputs=2[o]`,
      "-map", "[o]", "-t", f(seconds), "-f", "f32le", "pipe:1",
    ],
    signal,
    (chunk) => {
      const b = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const whole = b.length - (b.length % 8);
      for (let o = 0; o < whole; o += 8) {
        const s = b.readFloatLE(o);
        const lo = b.readFloatLE(o + 4);
        sum += s * s;
        sumLo += lo * lo;
        count++;
        if (++i >= end) close();
      }
      rest = Buffer.from(b.subarray(whole));
    },
  );
  if (count) close();

  const ref = (a: Float32Array, q: number) => {
    const s = Float32Array.from(a).sort();
    return Math.max(s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0, 1e-4);
  };
  const flux = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    let avg = 0;
    for (let j = Math.max(0, k - 6); j < k; j++) avg += low[j]!;
    avg /= Math.max(1, Math.min(6, k));
    flux[k] = Math.max(0, low[k]! - avg);
  }
  // against the clip's own loud parts, but never below a floor (about -26 dBFS): a shot from a quiet stretch of a
  // song stays calm instead of pulsing as hard as the drop
  const rRef = Math.max(ref(rms, 0.95), 0.05);
  const bRef = Math.max(ref(low, 0.95), 0.05);
  const fRef = Math.max(ref(flux, 0.97), 0.05);
  const release = 0.85 ** (30 / fps);
  const hitDecay = 0.65 ** (30 / fps);
  const rmsOut = new Float32Array(n);
  const bassOut = new Float32Array(n);
  const beatsOut = new Float32Array(n);
  let l = 0;
  let b = 0;
  let h = 0;
  for (let k = 0; k < n; k++) {
    l = Math.max(Math.min(1, rms[k]! / rRef) ** 0.8, l * release);
    b = Math.max(Math.min(1, low[k]! / bRef) ** 0.8, b * release);
    h = Math.max(Math.min(1, flux[k]! / fRef), h * hitDecay);
    rmsOut[k] = l;
    bassOut[k] = b;
    beatsOut[k] = h;
  }
  return { rms: rmsOut, bass: bassOut, beats: beatsOut };
}

/**
 * Fast streaming audio envelope extractor shared by `generate.ts` and `cards/*`.
 * Returns normalized 0..1 per-frame `{ rms, bass, beats, fps }` over `[fromS, fromS + durS]`.
 */
export async function extractAudioEnvelope(
  filePath: string,
  fps: number,
  fromS = 0,
  durS = 5,
  signal?: AbortSignal,
): Promise<AudioEnvelope> {
  const file = path.resolve(filePath);
  const st = await stat(file).catch(() => null);
  if (!st?.isFile()) throw new Error(`extractAudioEnvelope: the sound is not a file on this server: ${filePath}`);
  const cleanFps = Math.round(num(fps, 1, 60, 30));
  const start = num(fromS, 0, 1e6, 0);
  const seconds = num(durS, 0.05, 3600, 5);
  const n = Math.max(1, Math.round(seconds * cleanFps));
  const input = ["-ss", f(start), "-t", f(seconds), "-i", file];
  const env = await measureEnvelope(input, n / cleanFps, n, cleanFps, signal);
  const round3 = (a: Float32Array): number[] => {
    const out = new Array<number>(a.length);
    for (let k = 0; k < a.length; k++) out[k] = Math.round(a[k]! * 1000) / 1000;
    return out;
  };
  return {
    rms: round3(env.rms),
    bass: round3(env.bass),
    beats: round3(env.beats),
    fps: cleanFps,
  };
}

/**
 * The sound's level for each frame, as bytes for a 3×1 grey video: L how loud (smoothed), K how hard the low end just
 * hit (decays fast), G the brightness a pulsing style takes from both.
 */
async function levels(input: string[], seconds: number, n: number, fps: number, signal?: AbortSignal): Promise<Buffer> {
  const env = await measureEnvelope(input, seconds, n, fps, signal);
  const out = Buffer.alloc(n * 3);
  for (let k = 0; k < n; k++) {
    const l = env.rms[k]!;
    const h = env.beats[k]!;
    out[k * 3] = Math.round(l * 255);
    out[k * 3 + 1] = Math.round(h * 255);
    out[k * 3 + 2] = Math.round(Math.min(1, 0.45 + 0.4 * l + 0.3 * h) * 255);
  }
  return out;
}

/**
 * Draws one clip as an H.264 `.mp4` (default) or transparent WebM VP9 `yuva420p` `.webm` (`alpha: true`) in `outDir`.
 * w, h and fps come from `params` (default 1080×1920 at 30). `audio` is a sound file on this server (the caller turns
 * a source id into its file); anything else throws. Supports 0.2 s up to 300 s+ via streaming two-pass encoding.
 */
export async function generateClip(spec: GenerateSpec, outDir: string, signal?: AbortSignal): Promise<GenClip> {
  const p = spec.params ?? {};
  const w = even(num(p.w ?? p.width, 64, 3840, 1080));
  const h = even(num(p.h ?? p.height, 64, 3840, 1920));
  const fps = Math.round(num(p.fps, 1, 60, 30));
  const n = Math.max(1, Math.round(num(spec.seconds, MIN_VISUAL_SECONDS, 3600, 5) * fps));
  const seconds = n / fps;
  const seed = Math.floor(num(spec.seed, 0, 2 ** 31 - 1, 1));
  const alpha = spec.alpha === true || p.alpha === "1" || p.alpha === "true" || p.alpha === 1;
  const style = styleFor(String(spec.style ?? ""));
  const colours = (spec.palette ?? []).map((c) => parseHex(String(c))).filter((c): c is Rgb => !!c);
  const own = style.palette.map((c) => parseHex(c)!);
  const ctx: Ctx = {
    w, h, fps, n, seconds, seed,
    rnd: rng(seed),
    stops: stopsOf(colours.length ? colours : own),
  };

  let input: string[];
  if (spec.audio) {
    const file = path.resolve(spec.audio);
    const st = await stat(file).catch(() => null);
    if (!st?.isFile()) throw new Error(`generateClip: the sound is not a file on this server: ${spec.audio}`);
    input = ["-ss", f(num(spec.audioStartS, 0, 1e6, 0)), "-t", f(seconds), "-i", file];
  } else input = ["-f", "lavfi", "-i", madeUpBeat(seed, seconds)];

  const ext = alpha ? "webm" : "mp4";
  const out = path.join(outDir, `gen-${style.id}-${randomUUID().slice(0, 8)}.${ext}`);
  const lvl = `${out}.lvl`;
  await mkdir(outDir, { recursive: true });
  try {
    await writeFile(lvl, await levels(input, seconds, n, fps, signal));
    const body = style.graph(ctx);
    let colour: string;
    let tail: string;
    let codecArgs: string[];
    if (alpha) {
      // Derive alpha directly from the pre-palette grayscale luminance [g] so dark background pixels become fully
      // transparent (alpha = 0), soft glows remain semi-transparent, and active visualizer elements stay crisp/opaque.
      colour = `;[g]split[gc][ga];[gc]format=rgb24,${paletteLut(ctx.stops)}[pc];[ga]lut=y='if(lt(val,6),0,min(255,(val-6)*255/160))'[am]`;
      tail = style.pulse
        ? `[1:v]crop=1:1:2:0,scale=${w}:${h}:flags=neighbor,format=gbrp[gn];[pc]format=gbrp[pg];[pg][gn]lut2=c0='x*y/255':c1='x*y/255':c2='x*y/255',format=rgba[rgba];[rgba][am]alphamerge,format=yuva420p[v]`
        : `[pc]format=rgba[rgba];[rgba][am]alphamerge,format=yuva420p[v]`;
      codecArgs = ["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", "-b:v", "0", "-crf", "30", "-deadline", "realtime", "-cpu-used", "6"];
    } else {
      colour = `;[g]format=rgb24,${paletteLut(ctx.stops)}[pc]`;
      tail = style.pulse
        ? `[1:v]crop=1:1:2:0,scale=${w}:${h}:flags=neighbor,format=gbrp[gn];[pc]format=gbrp[pg];[pg][gn]lut2=c0='x*y/255':c1='x*y/255':c2='x*y/255',format=yuv420p[v]`
        : `[pc]format=yuv420p[v]`;
      codecArgs = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart"];
    }
    await atomically(out, (tmp) =>
      run(
        [
          ...input,
          "-f", "rawvideo", "-pix_fmt", "gray", "-s", "3x1", "-framerate", String(fps), "-i", lvl,
          "-filter_complex", `${body}${colour};${tail}`,
          "-map", "[v]", "-frames:v", String(n), "-r", String(fps), "-an",
          ...codecArgs,
          tmp,
        ],
        signal,
      ),
    );
  } finally {
    await rm(lvl, { force: true });
  }
  return { path: out, w, h, fps, seconds, ...(alpha ? { alpha: true } : {}) };
}

// ——— Headless server card renderer (Playwright Chromium with @napi-rs/canvas + ffmpeg fallback) ———

export interface ServerCardRenderResult {
  arrived: string[];
  engine: "playwright" | "canvas-fallback";
  error?: string;
  cues?: Record<string, CardCue[]>;
}

export interface ServerCardRenderOptions {
  /** Skip Playwright launch and force the pure Node Canvas + ffmpeg fallback (useful for tests/minimal servers). */
  forceFallback?: boolean;
  /** Per-frame script/screenshot timeout in ms (defaults to 5000). */
  frameTimeoutMs?: number;
  /** Total per-card timeout in ms (defaults to 120000). */
  cardTimeoutMs?: number;
}

/** Error thrown when a card script paints nothing beyond the empty stage (solid black or fully transparent). */
class BlankCardError extends Error {
  constructor() {
    super("drew nothing");
  }
}

/** Whether a rendered card PNG frame shows nothing beyond the empty stage (all-transparent or solid black). */
export async function isPngBlank(png: Buffer, transparent: boolean): Promise<boolean> {
  if (!png.length) return true;
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const img = await loadImage(png);
  const w = img.width || 1;
  const h = img.height || 1;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, w, h).data;
  if (transparent) {
    for (let i = 3; i < data.length; i += 4) {
      if (data[i]! > 8) return false;
    }
    return true;
  }
  for (let i = 0; i < data.length; i += 4) {
    if (data[i]! > 12 || data[i + 1]! > 12 || data[i + 2]! > 12) return false;
  }
  return true;
}

/** Streams `totalFrames` PNG buffers into FFmpeg (`image2pipe`) with backpressure, EPIPE safety, and abort/timeout kill. */
async function pipePngFramesToFfmpeg(opts: {
  outPath: string;
  fps: number;
  totalFrames: number;
  transparent: boolean;
  renderFrame: (frameIdx: number) => Promise<Buffer>;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  onChild?: (child: ReturnType<typeof spawn> | null) => void;
  onKill?: () => void;
  errorPrefix?: string;
}): Promise<void> {
  if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
  const codecArgs = opts.transparent
    ? ["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", "-b:v", "0", "-crf", "30", "-deadline", "realtime", "-cpu-used", "6"]
    : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p", "-movflags", "+faststart"];
  const prefix = opts.errorPrefix ?? "ffmpeg";

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      ffmpegCommand(),
      [
        "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-f", "image2pipe", "-vcodec", "png", "-framerate", String(opts.fps), "-i", "pipe:0",
        "-frames:v", String(opts.totalFrames), "-r", String(opts.fps), "-an",
        ...codecArgs,
        opts.outPath,
      ],
      {
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: opts.env } : {}),
        stdio: ["pipe", "ignore", "pipe"],
      },
    );
    opts.onChild?.(child);
    let stderr = "";
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      opts.onChild?.(null);
      if (err) {
        opts.onKill?.();
        try {
          child.stdin?.destroy();
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        reject(err);
      } else {
        resolve();
      }
    };
    const onAbort = () => done(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error("aborted"));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer =
      opts.timeoutMs !== undefined
        ? setTimeout(() => done(new Error(`${prefix} timed out after ${opts.timeoutMs}ms`)), Math.max(1, opts.timeoutMs))
        : null;

    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 32_000) stderr = stderr.slice(-16_000);
    });
    child.stdin!.on("error", (err) => {
      if (!settled) done(err);
    });
    child.on("error", (err) => done(err));
    child.on("close", (code) => {
      if (opts.signal?.aborted) onAbort();
      else if (code === 0) done();
      else done(new Error(`${prefix} exited ${code}: ${stderr.trim().split(/\r?\n/).slice(-3).join(" | ")}`));
    });

    const writeFrame = (png: Buffer): Promise<void> => {
      if (settled || child.stdin!.destroyed || child.stdin!.writableEnded) {
        return Promise.reject(new Error(`${prefix} closed before all frames were written`));
      }
      if (child.stdin!.write(png)) return Promise.resolve();
      return new Promise<void>((res, rej) => {
        const cleanup = () => {
          child.stdin!.off("drain", onDrain);
          child.stdin!.off("error", onErr);
          child.stdin!.off("close", onClose);
          child.off("close", onClose);
          child.off("error", onErr);
          opts.signal?.removeEventListener("abort", onPipeAbort);
        };
        const onDrain = () => {
          cleanup();
          res();
        };
        const onErr = (err: Error) => {
          cleanup();
          rej(err);
        };
        const onClose = () => {
          cleanup();
          rej(new Error(`${prefix} closed during frame write`));
        };
        const onPipeAbort = () => {
          cleanup();
          rej(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error("aborted"));
        };
        child.stdin!.once("drain", onDrain);
        child.stdin!.once("error", onErr);
        child.stdin!.once("close", onClose);
        child.once("close", onClose);
        child.once("error", onErr);
        opts.signal?.addEventListener("abort", onPipeAbort, { once: true });
      });
    };

    (async () => {
      try {
        for (let i = 0; i < opts.totalFrames; i++) {
          if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
          if (settled) return;
          const png = await opts.renderFrame(i);
          await writeFrame(png);
        }
        if (!settled && !child.stdin!.destroyed) child.stdin!.end();
      } catch (err) {
        done(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}

/** Streams PNG frame buffers generated by `renderFrame(frameIdx)` into ffmpeg (WebM VP9 yuva420p or H.264 MP4) and saves first/middle/last PNG stills. */
async function encodeStreamedPngCard(
  outDir: string,
  cardId: string,
  fps: number,
  totalFrames: number,
  transparent: boolean,
  renderFrame: (frameIdx: number) => Promise<Buffer>,
  signal?: AbortSignal,
  rejectBlank = false,
): Promise<void> {
  const ext = transparent ? "webm" : "mp4";
  const clipPath = path.join(outDir, `${cardId}.${ext}`);
  const midIdx = Math.floor(totalFrames / 2);
  const lastIdx = Math.max(0, totalFrames - 1);
  let firstPng: Buffer | null = null;
  let middlePng: Buffer | null = null;
  let lastPng: Buffer | null = null;

  await atomically(clipPath, (tmp) =>
    ffmpegSlot(() =>
      pipePngFramesToFfmpeg({
        outPath: tmp,
        fps,
        totalFrames,
        transparent,
        signal,
        renderFrame: async (i) => {
          const png = await renderFrame(i);
          if (i === 0) firstPng = png;
          if (i === midIdx) middlePng = png;
          if (i === lastIdx) lastPng = png;
          return png;
        },
      }),
    ),
  );

  const f = firstPng ?? Buffer.alloc(0);
  const m = middlePng ?? f;
  const l = lastPng ?? m;
  if (rejectBlank) {
    if ((await isPngBlank(m, transparent)) && (await isPngBlank(f, transparent)) && (await isPngBlank(l, transparent))) {
      await rm(clipPath, { force: true });
      throw new BlankCardError();
    }
  }

  const scaleStill = async (png: Buffer): Promise<Buffer> => {
    if (!png.length) return png;
    try {
      const { createCanvas, loadImage } = await import("@napi-rs/canvas");
      const img = await loadImage(png);
      if (img.width <= 540) return png;
      const tw = 540;
      const th = Math.max(2, Math.round((img.height * tw) / img.width / 2) * 2);
      const canvas = createCanvas(tw, th);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, tw, th);
      return canvas.toBuffer("image/png");
    } catch {
      return png;
    }
  };

  await writeFile(path.join(outDir, `${cardId}.first.png`), await scaleStill(f));
  await writeFile(path.join(outDir, `${cardId}.middle.png`), await scaleStill(m));
  await writeFile(path.join(outDir, `${cardId}.last.png`), await scaleStill(l));
}

/** Pure Node `@napi-rs/canvas` fallback frame painter when Chromium binary is unavailable on the server. */
async function renderCardsWithCanvasFallback(
  draw: CardsDraw,
  outDir: string,
  signal?: AbortSignal,
): Promise<ServerCardRenderResult> {
  const { createCanvas } = await import("@napi-rs/canvas");
  const arrived: string[] = [];
  const w = even(draw.width);
  const h = even(draw.height);
  const fps = Math.max(1, Math.min(60, Math.round(draw.fps || 30)));
  for (const card of draw.cards) {
    const totalFrames = Math.max(1, Math.round(card.seconds * fps));
    const transparent = Boolean(card.transparent);
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext("2d");
    const audio = card.content.audio;
    const text = (card.content.text ?? "").trim();

    await encodeStreamedPngCard(
      outDir,
      card.id,
      fps,
      totalFrames,
      transparent,
      async (frameIdx) => {
        const t = frameIdx / fps;
        const dur = Math.max(0.05, card.seconds);
        const p = Math.min(1, t / dur);
        const fadeIn = Math.min(1, t / Math.min(0.18, dur * 0.35));
        const fadeOut = Math.min(1, (dur - t) / Math.min(0.18, dur * 0.35));
        const alpha = transparent ? Math.max(0.15, Math.min(fadeIn, fadeOut)) : 1;
        const aIdx = audio ? Math.min(audio.rms.length - 1, Math.max(0, Math.round(t * audio.fps))) : -1;
        const rms = aIdx >= 0 ? (audio!.rms[aIdx] ?? 0) : 0;
        const beat = aIdx >= 0 ? (audio!.beats[aIdx] ?? 0) : 0;

        ctx.clearRect(0, 0, w, h);
        if (!transparent) {
          ctx.fillStyle = "#0e1018";
          ctx.fillRect(0, 0, w, h);
        }

        ctx.save();
        ctx.globalAlpha = alpha;
        const scale = 1 + beat * 0.08;
        ctx.translate(w / 2, h / 2);
        ctx.scale(scale, scale);
        ctx.translate(-w / 2, -h / 2);

        if (audio && audio.rms.length > 0) {
          const bars = 12;
          const barW = Math.max(6, Math.round((w * 0.5) / (bars * 1.6)));
          const gap = Math.round(barW * 0.6);
          const totalW = bars * barW + (bars - 1) * gap;
          const x0 = (w - totalW) / 2;
          const baseY = text ? h * 0.72 : h * 0.58;
          for (let b = 0; b < bars; b++) {
            const phase = Math.sin(t * 7 + b * 0.7) * 0.25 + 0.75;
            const level = Math.max(0.12, Math.min(1, (rms * 0.7 + beat * 0.5) * phase));
            const bh = Math.max(8, level * h * 0.22);
            ctx.fillStyle = b % 2 === 0 ? "#ff3d9a" : "#3de0ff";
            ctx.fillRect(x0 + b * (barW + gap), baseY - bh, barW, bh);
          }
        }

        if (text) {
          const fontSize = Math.max(20, Math.round(Math.min(w, h) * 0.062));
          ctx.font = `700 ${fontSize}px sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          const maxLineW = w * 0.78;
          const words = text.split(/\s+/);
          const lines: string[] = [];
          let cur = "";
          for (const word of words) {
            const test = cur ? `${cur} ${word}` : word;
            if (cur && ctx.measureText(test).width > maxLineW) {
              lines.push(cur);
              cur = word;
            } else {
              cur = test;
            }
          }
          if (cur) lines.push(cur);
          const lineH = Math.round(fontSize * 1.28);
          const blockH = lines.length * lineH;
          const padX = Math.round(fontSize * 0.75);
          const padY = Math.round(fontSize * 0.45);
          const widest = Math.min(maxLineW, Math.max(...lines.map((ln) => ctx.measureText(ln).width)));
          const boxW = widest + padX * 2;
          const boxH = blockH + padY * 2;
          const cx = w / 2;
          const cy = transparent ? h * 0.78 : h * 0.5;
          if (transparent) {
            ctx.fillStyle = "rgba(14, 16, 24, 0.84)";
            ctx.beginPath();
            ctx.roundRect(cx - boxW / 2, cy - boxH / 2, boxW, boxH, Math.round(fontSize * 0.35));
            ctx.fill();
          }
          ctx.fillStyle = "#ffffff";
          lines.forEach((ln, idx) => {
            const y = cy - blockH / 2 + lineH * (idx + 0.5);
            ctx.fillText(ln, cx, y);
          });
        } else if (!audio || !audio.rms.length) {
          // Animated squiggle accent for text-free graphics/overlays
          ctx.strokeStyle = "#ffd166";
          ctx.lineWidth = Math.max(4, Math.round(Math.min(w, h) * 0.014));
          ctx.lineCap = "round";
          ctx.beginPath();
          const steps = 28;
          const spanW = w * 0.5;
          const sx = w * 0.25;
          const sy = h * 0.5;
          const progress = Math.min(1, p * 1.4);
          const drawnSteps = Math.max(2, Math.round(steps * progress));
          for (let s = 0; s <= drawnSteps; s++) {
            const frac = s / steps;
            const x = sx + spanW * frac;
            const y = sy + Math.sin(frac * Math.PI * 5 + t * 10) * (h * 0.045);
            if (s === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
        ctx.restore();
        return canvas.toBuffer("image/png");
      },
      signal,
    );
    arrived.push(card.id);
  }
  return { arrived, engine: "canvas-fallback" };
}

// ——— Shared hardened headless Chromium launch & SIGKILL cleanup helpers ———

function chromiumLaunchEnv(dir: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    TMPDIR: dir,
    HOME: dir,
    LANG: "C.UTF-8",
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || path.join(dir, ".cache"),
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || path.join(dir, ".config"),
    XDG_DATA_HOME: process.env.XDG_DATA_HOME || path.join(dir, ".local"),
  };
}

function chromiumLaunchArgs(extra: string[] = []): string[] {
  const noSandbox =
    process.getuid?.() === 0 ||
    process.env.CT_CHROME_NO_SANDBOX === "1" ||
    existsSync("/.dockerenv");
  return [
    ...(noSandbox ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-component-update",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--host-resolver-rules=MAP * ~NOTFOUND",
    ...extra,
  ];
}

function killBrowser(browser: import("playwright-chromium").Browser | null): void {
  try {
    (browser as { process?: () => { kill: (sig: string) => void } | null } | null)?.process?.()?.kill("SIGKILL");
  } catch {
    /* ignore */
  }
}

async function closeSoon(close: () => Promise<void>, fallback?: () => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      close().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          fallback?.();
          resolve();
        }, 2_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function raceTimeout<T>(
  work: Promise<T>,
  ms: number,
  label: string,
  onTimeout: () => Promise<void> | void,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void onTimeout();
          reject(new Error(`${label} timed out after ${ms}ms`));
        }, Math.max(1, ms));
        if (signal) {
          onAbort = () => {
            void onTimeout();
            reject(signal.reason ?? new Error("aborted"));
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

const SANDBOX_ORIGIN = "http://sandbox.local";
const SANDBOX_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
};

/**
 * Renders a `CardsDraw` batch directly on the server when no paired Mac is online.
 * Uses headless Playwright Chromium (executing `kitFrame(t, card)` in an offline-sandboxed page with
 * streaming PNG-to-ffmpeg encoding so even 300 s cards stay O(1) memory). Never silently substitutes
 * placeholder graphics when Chromium fails to launch.
 */
export async function renderCardsOnServer(
  draw: CardsDraw,
  outDir: string,
  signal?: AbortSignal,
  opts?: ServerCardRenderOptions,
): Promise<ServerCardRenderResult> {
  if (isCloud()) throw new Error("Server card rendering is disabled on Cloud");
  await mkdir(outDir, { recursive: true });
  if (opts?.forceFallback) {
    return renderCardsWithCanvasFallback(draw, outDir, signal);
  }

  const w = even(draw.width);
  const h = even(draw.height);
  const fps = Math.max(1, Math.min(60, Math.round(draw.fps || 30)));

  const frameTimeoutMs = Math.max(100, opts?.frameTimeoutMs ?? 5_000);
  const fixedCardTimeoutMs = opts?.cardTimeoutMs !== undefined ? Math.max(frameTimeoutMs, opts.cardTimeoutMs) : null;

  let browser: import("playwright-chromium").Browser | null = null;
  try {
    const { chromium } = await import("playwright-chromium");
    browser = await chromium.launch({
      headless: true,
      env: chromiumLaunchEnv(outDir),
      args: chromiumLaunchArgs(),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      arrived: [],
      engine: "playwright",
      error: `Headless Chromium failed to launch: ${msg}`,
    };
  }

  const kill = () => killBrowser(browser);
  const arrived: string[] = [];
  const cuesByCard: Record<string, CardCue[]> = {};
  try {
    const context = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
    try {
      for (let idx = 0; idx < draw.cards.length; idx++) {
        if (signal?.aborted) throw signal.reason ?? new Error("aborted");
        const card = draw.cards[idx]!;
        const transparent = Boolean(card.transparent);
        const script = card.script ?? draw.script;
        const totalFrames = Math.max(1, Math.round(card.seconds * fps));
        const bg = transparent ? "transparent" : "#000000";
        const cardTimeoutMs =
          fixedCardTimeoutMs ?? Math.min(transparent ? 1_140_000 : 900_000, Math.max(120_000, totalFrames * (transparent ? 250 : 150) + 15_000));
        const cardDeadline = Date.now() + cardTimeoutMs;

        const page = await context.newPage();
        page.setDefaultTimeout(frameTimeoutMs);
        const killPage = () => closeSoon(() => page.close({ runBeforeUnload: false }), kill);

        try {
          await page.route("**/*", (route) => route.abort());
          await raceTimeout(
            page.setContent(
              `<!doctype html><html><head><meta charset="utf-8"><style>
            html,body{margin:0;padding:0;width:${w}px;height:${h}px;overflow:hidden;background:${bg};}
            #stage{position:relative;width:${w}px;height:${h}px;overflow:hidden;background:${bg};color:#fff;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}
          </style><script>
            globalThis.__ctCues = [];
            globalThis.__ctCueSeen = new Set();
            globalThis.__ctCueFn = function(at, kind, label) {
              var t = typeof at === "number" && isFinite(at) ? Math.round(at * 1000) : NaN;
              var k = typeof kind === "string" ? kind.trim().toLowerCase() : "";
              var l = typeof label === "string" ? label.trim() : "";
              var key = t + "|" + k + "|" + l;
              if (!isNaN(t) && k && !globalThis.__ctCueSeen.has(key) && globalThis.__ctCues.length < 2000) {
                globalThis.__ctCueSeen.add(key);
                globalThis.__ctCues.push({ at: at, kind: kind, label: label });
              }
            };
            globalThis.cue = globalThis.__ctCueFn;
          </script></head><body><div id="stage"></div></body></html>`,
              { waitUntil: "domcontentloaded" },
            ),
            frameTimeoutMs,
            "page setup",
            killPage,
            signal,
          );

          try {
            await raceTimeout(page.addScriptTag({ content: script }), frameTimeoutMs, "script load", killPage, signal);
            const hasFn = await raceTimeout(
              page.evaluate((payload) => {
                const g = globalThis as unknown as {
                  kitFrame?: unknown;
                  __ctCueFn?: (at: number, kind: string, label?: string) => void;
                  cue?: (at: number, kind: string, label?: string) => void;
                  __ctCard?: Record<string, unknown>;
                };
                const cardObj = payload && typeof payload === "object" ? { ...(payload as Record<string, unknown>) } : {};
                cardObj.cue = g.__ctCueFn ?? g.cue;
                g.cue = cardObj.cue as (at: number, kind: string, label?: string) => void;
                g.__ctCard = cardObj;
                return typeof g.kitFrame === "function";
              }, card.content),
              frameTimeoutMs,
              "script check",
              killPage,
              signal,
            );
            if (!hasFn) throw new Error("kitFrame is not defined");
          } catch (err) {
            if (signal?.aborted) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            return {
              arrived,
              engine: "playwright",
              error: `Card ${idx + 1} of ${draw.cards.length} has a script that failed (${msg}).`,
              ...(Object.keys(cuesByCard).length ? { cues: cuesByCard } : {}),
            };
          }

          try {
            await encodeStreamedPngCard(
              outDir,
              card.id,
              fps,
              totalFrames,
              transparent,
              async (frameIdx) => {
                const remaining = cardDeadline - Date.now();
                if (remaining <= 0) {
                  await killPage();
                  throw new Error(`card render timed out after ${cardTimeoutMs}ms`);
                }
                const stepMs = Math.max(100, Math.min(frameTimeoutMs, remaining));
                const t = frameIdx / fps;
                await raceTimeout(
                  page.evaluate((time) => {
                    const g = globalThis as unknown as {
                      kitFrame: (t: number, c: unknown) => void;
                      __ctCard?: Record<string, unknown>;
                    };
                    g.kitFrame(time, g.__ctCard);
                  }, t),
                  stepMs,
                  `frame ${frameIdx} evaluation`,
                  killPage,
                  signal,
                );
                const shotRemaining = cardDeadline - Date.now();
                if (shotRemaining <= 0) {
                  await killPage();
                  throw new Error(`card render timed out after ${cardTimeoutMs}ms`);
                }
                return await raceTimeout(
                  page.screenshot({ type: "png", omitBackground: transparent }),
                  Math.max(100, Math.min(frameTimeoutMs, shotRemaining)),
                  `frame ${frameIdx} screenshot`,
                  killPage,
                  signal,
                );
              },
              signal,
              true,
            );
            const rawCues = await raceTimeout(
              page.evaluate(() => (globalThis as unknown as { __ctCues?: unknown[] }).__ctCues ?? []),
              Math.max(100, Math.min(frameTimeoutMs, Math.max(1000, cardDeadline - Date.now()))),
              "cue read",
              killPage,
              signal,
            ).catch(() => [] as unknown[]);
            const normalizedCues = normalizeCardCues(rawCues, card.seconds);
            await writeJsonAtomic(path.join(outDir, `${card.id}.cues.json`), normalizedCues).catch(() => {});
            if (normalizedCues.length > 0) {
              cuesByCard[card.id] = normalizedCues;
            }
            arrived.push(card.id);
          } catch (err) {
            if (signal?.aborted) throw err;
            if (err instanceof BlankCardError) {
              return {
                arrived,
                engine: "playwright",
                error: `Card ${idx + 1} of ${draw.cards.length} drew nothing.`,
                ...(Object.keys(cuesByCard).length ? { cues: cuesByCard } : {}),
              };
            }
            const msg = err instanceof Error ? err.message : String(err);
            return {
              arrived,
              engine: "playwright",
              error: `Card ${idx + 1} of ${draw.cards.length} has a script that failed (${msg}).`,
              ...(Object.keys(cuesByCard).length ? { cues: cuesByCard } : {}),
            };
          }
        } finally {
          await killPage();
        }
      }
    } finally {
      await closeSoon(() => context.close(), kill);
    }
  } finally {
    await closeSoon(() => browser.close(), kill);
  }
  return { arrived, engine: "playwright", ...(Object.keys(cuesByCard).length ? { cues: cuesByCard } : {}) };
}

/** Maximum file size (bytes) served via a single un-ranged buffered read inside HTML sandbox routes. */
export const SANDBOX_MAX_ASSET_SERVE_BYTES = 64 * 1024 * 1024;
/** Maximum byte slice returned per HTTP Range request inside HTML sandbox routes (supports safe `<video>` seeking). */
export const SANDBOX_MAX_RANGE_CHUNK_BYTES = 8 * 1024 * 1024;

export interface BoundedAssetResponse {
  status: number;
  contentType: string;
  headers?: Record<string, string>;
  body: Buffer | string;
}

/**
 * Reads a mounted sandbox asset with bounded memory: serves HTTP `Range: bytes=start-end` slices (capped at 8 MB per
 * response so `<video>` seeking works on huge camera clips without OOM) and rejects un-ranged full reads over `maxFullBytes`.
 */
export async function readBoundedSandboxAsset(
  target: string,
  rangeHeader?: string | null,
  maxFullBytes = SANDBOX_MAX_ASSET_SERVE_BYTES,
  maxRangeBytes = SANDBOX_MAX_RANGE_CHUNK_BYTES,
): Promise<BoundedAssetResponse> {
  const info = statSync(target);
  const size = info.size;
  const ext = path.extname(target).toLowerCase();
  const contentType = SANDBOX_MIME[ext] ?? "application/octet-stream";

  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!m || (!m[1] && !m[2])) {
      return {
        status: 416,
        contentType: "text/plain",
        headers: { "Content-Range": `bytes */${size}` },
        body: "Invalid Range header",
      };
    }
    let start: number;
    let end: number;
    if (!m[1]) {
      const suffix = Math.min(size, Number(m[2]));
      start = Math.max(0, size - suffix);
      end = Math.max(0, size - 1);
    } else {
      start = Number(m[1]);
      end = m[2] ? Math.min(size - 1, Number(m[2])) : Math.min(size - 1, start + maxRangeBytes - 1);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
      return {
        status: 416,
        contentType: "text/plain",
        headers: { "Content-Range": `bytes */${size}` },
        body: "Requested range not satisfiable",
      };
    }
    end = Math.min(end, start + maxRangeBytes - 1, size - 1);
    const len = end - start + 1;
    const buf = Buffer.allocUnsafe(len);
    const fh = await open(target, "r");
    try {
      const { bytesRead } = await fh.read(buf, 0, len, start);
      const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);
      return {
        status: 206,
        contentType,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${start + slice.length - 1}/${size}`,
          "Content-Length": String(slice.length),
        },
        body: slice,
      };
    } finally {
      await fh.close();
    }
  }

  if (size > maxFullBytes) {
    return {
      status: 413,
      contentType: "text/plain",
      headers: { "Accept-Ranges": "bytes" },
      body: `Asset exceeds ${Math.round(maxFullBytes / (1024 * 1024))} MB buffered limit; use a Range request or hybrid baseVideo.`,
    };
  }

  const body = await readFile(target);
  return {
    status: 200,
    contentType,
    headers: { "Accept-Ranges": "bytes", "Content-Length": String(body.length) },
    body,
  };
}

/**
 * Isolated no-egress headless browser frame renderer for the Universal Render Sandbox (`GAP-15`).
 * Serves the scene and authorized workdir/font assets strictly over a synthetic `http://sandbox.local/`
 * origin with `realpathSync` containment checks (blocking `file://` natively under Same-Origin Policy
 * and aborting all external requests), steps a deterministic virtual clock
 * (`window.__SANDBOX_FRAME__(frameIdx, timeS, durationS, fps)` or Web Animations API), and
 * streams PNG frames directly into FFmpeg stdin for O(1) memory encoding (H.264 MP4 or VP9+alpha WebM).
 */
export async function renderHtmlFramesToVideo(opts: {
  html: string;
  transparent: boolean;
  width: number;
  height: number;
  fps: number;
  durationS: number;
  maxFrames: number;
  outPath: string;
  workdir: string;
  contextPack: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ blockedRequests: string[] }> {
  if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");

  const w = even(opts.width);
  const h = even(opts.height);
  const totalFrames = Math.max(1, Math.min(opts.maxFrames, Math.ceil(opts.durationS * opts.fps)));
  const trimmed = opts.html.trim();
  const baseCss = `<style>html,body{margin:0;padding:0;width:${w}px;height:${h}px;overflow:hidden;${opts.transparent ? "background:transparent !important;" : ""}}</style>`;
  const doc = /<html[\s>]/i.test(trimmed)
    ? /<\/head>/i.test(trimmed)
      ? trimmed.replace(/<\/head>/i, `${baseCss}</head>`)
      : `${baseCss}${trimmed}`
    : `<!doctype html><html><head><meta charset="utf-8">${baseCss}</head><body>${trimmed}</body></html>`;

  const fontsDir = resolveFontsDir();
  const resolvedWorkdir = path.resolve(opts.workdir);
  const realWorkdir = realpathSync(resolvedWorkdir);
  const realFontsDir = fontsDir && existsSync(fontsDir) ? realpathSync(fontsDir) : null;
  const mountedAssetsDir = path.resolve(resolvedWorkdir, "assets");

  const within = (candidate: string, root: string): boolean => {
    const rel = path.relative(root, candidate);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };

  const resolveSandboxFile = (rawPathname: string): string | "blocked" | null => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPathname);
    } catch {
      return "blocked";
    }
    if (decoded.includes("\0") || decoded.includes("\\")) return "blocked";

    // Bundled fonts under /fonts/... or /__fonts__/...
    const fontMatch = /^\/(?:__fonts__|fonts)\/(.+)$/.exec(decoded);
    if (fontMatch) {
      if (!realFontsDir) return null;
      const lexical = path.resolve(realFontsDir, fontMatch[1]!);
      if (!within(lexical, realFontsDir)) return "blocked";
      if (!existsSync(lexical)) return null;
      try {
        const real = realpathSync(lexical);
        if (!within(real, realFontsDir)) return "blocked";
        return statSync(real).isFile() ? real : null;
      } catch {
        return "blocked";
      }
    }

    // Workdir files (including /__sandbox__/... prefix normalization and mounted /assets/* symlinks)
    const stripped = decoded.replace(/^\/__sandbox__\//, "/").replace(/^\/+/, "");
    if (!stripped) return null;
    const lexical = path.resolve(resolvedWorkdir, stripped);
    if (!within(lexical, resolvedWorkdir)) return "blocked";
    if (!existsSync(lexical)) return null;
    try {
      const real = realpathSync(lexical);
      if (within(real, realWorkdir)) {
        return statSync(real).isFile() ? real : null;
      }
      // Allow ONLY direct symlinks created by buildSandboxContext inside <workdir>/assets/
      if (
        path.dirname(lexical) === mountedAssetsDir &&
        lstatSync(lexical).isSymbolicLink() &&
        statSync(real).isFile()
      ) {
        return real;
      }
      return "blocked";
    } catch {
      return "blocked";
    }
  };

  const scrubbedEnv = chromiumLaunchEnv(opts.workdir);
  const blockedRequests: string[] = [];
  const { chromium } = await import("playwright-chromium");

  await heavyMediaSlot(async () => {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
    const deadline = Date.now() + opts.timeoutMs;
    const remainingMs = (): number => {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Sandbox HTML frame render timed out after ${opts.timeoutMs}ms`);
      return left;
    };

    const browser = await chromium.launch({
      headless: true,
      env: scrubbedEnv,
      args: chromiumLaunchArgs(),
    });
    const kill = () => killBrowser(browser);
    let activeChild: ReturnType<typeof spawn> | null = null;
    const onAbort = () => {
      kill();
      try {
        activeChild?.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        throw opts.signal.reason ?? new Error("aborted");
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const context = await browser.newContext({
        viewport: { width: w, height: h },
        deviceScaleFactor: 1,
        offline: true,
      });
      try {
        // Intercept ALL frames, popups, and workers in the context (not just the initial page)
        await context.route("**/*", async (route) => {
          const url = route.request().url();
          if (url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:")) {
            return route.continue();
          }
          if (url.startsWith(`${SANDBOX_ORIGIN}/`)) {
            try {
              const parsed = new URL(url);
              if (parsed.origin === SANDBOX_ORIGIN) {
                if (parsed.pathname === "/" || parsed.pathname === "/index.html" || parsed.pathname === "/__sandbox__/index.html") {
                  return route.fulfill({
                    status: 200,
                    contentType: "text/html; charset=utf-8",
                    body: doc,
                  });
                }
                const target = resolveSandboxFile(parsed.pathname);
                if (target === "blocked") {
                  blockedRequests.push(url);
                  return route.abort("blockedbyclient");
                }
                if (!target) {
                  return route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" });
                }
                const assetRes = await readBoundedSandboxAsset(target, route.request().headers()["range"]);
                return route.fulfill({
                  status: assetRes.status,
                  contentType: assetRes.contentType,
                  ...(assetRes.headers ? { headers: assetRes.headers } : {}),
                  body: assetRes.body,
                });
              }
            } catch {
              /* fall through to block */
            }
          }
          blockedRequests.push(url);
          return route.abort("blockedbyclient");
        });

        const page = await context.newPage();
        page.setDefaultTimeout(Math.min(15_000, opts.timeoutMs));
        await page.addInitScript((ctxPack) => {
          (globalThis as unknown as Record<string, unknown>).__SANDBOX_CONTEXT__ = ctxPack;
        }, opts.contextPack);

        await raceTimeout(
          page.goto(`${SANDBOX_ORIGIN}/index.html`, {
            waitUntil: "domcontentloaded",
            timeout: Math.min(15_000, remainingMs()),
          }),
          Math.min(15_000, remainingMs()),
          "sandbox page load",
          kill,
          opts.signal,
        );
        await raceTimeout(
          page.evaluate(() => {
            const docObj = (globalThis as unknown as { document?: { fonts?: { ready?: Promise<unknown> } } }).document;
            return docObj?.fonts?.ready?.catch(() => {});
          }),
          Math.min(10_000, remainingMs()),
          "sandbox font ready",
          kill,
          opts.signal,
        );

        await pipePngFramesToFfmpeg({
          outPath: opts.outPath,
          fps: opts.fps,
          totalFrames,
          transparent: opts.transparent,
          cwd: opts.workdir,
          env: scrubbedEnv,
          timeoutMs: Math.max(1, deadline - Date.now()),
          signal: opts.signal,
          onChild: (c) => {
            activeChild = c;
          },
          onKill: kill,
          errorPrefix: "Sandbox encoder",
          renderFrame: async (f) => {
            const timeS = f / opts.fps;
            await raceTimeout(
              page.evaluate(
                ({ frameIdx, t, dur, fps }) => {
                  const g = globalThis as unknown as {
                    __SANDBOX_FRAME__?: (i: number, s: number, d: number, r: number) => void;
                    document?: { getAnimations?: () => Array<{ pause: () => void; currentTime: number }> };
                  };
                  if (typeof g.__SANDBOX_FRAME__ === "function") {
                    g.__SANDBOX_FRAME__(frameIdx, t, dur, fps);
                  } else if (typeof g.document?.getAnimations === "function") {
                    for (const anim of g.document.getAnimations()) {
                      anim.pause();
                      anim.currentTime = t * 1000;
                    }
                  }
                },
                { frameIdx: f, t: timeS, dur: opts.durationS, fps: opts.fps },
              ),
              Math.min(10_000, remainingMs()),
              `sandbox frame ${f} evaluation`,
              kill,
              opts.signal,
            );
            return raceTimeout(
              page.screenshot({
                type: "png",
                omitBackground: opts.transparent,
                animations: "allow",
              }),
              Math.min(10_000, remainingMs()),
              `sandbox frame ${f} screenshot`,
              kill,
              opts.signal,
            );
          },
        });
      } finally {
        await closeSoon(() => context.close(), kill);
      }
    } finally {
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      await closeSoon(() => browser.close(), kill);
    }
  });

  return { blockedRequests };
}

/** Tiles numbered PNG card stills in `dir` and fits the resulting look sheet into a size-bounded JPEG. */
export async function tileAndFitLookSheet(
  dir: string,
  sheetPng: string,
  sheetJpg: string,
  h: number,
  cols: number,
  rows: number,
  maxSide: number,
  maxBytes: number,
): Promise<void> {
  if (isCloud()) throw new Error("Local card sheet rendering is disabled on Cloud");
  await ffmpeg(["-y", "-framerate", "1", "-i", path.join(dir, "%03d.png"), "-vf", `scale=540:${h},tile=${cols}x${rows}`, "-frames:v", "1", sheetPng]);
  for (let s = maxSide; s >= 64; s = Math.round(s * 0.7)) {
    for (const q of [3, 6, 10, 16, 24, 31]) {
      await ffmpeg(["-y", "-i", sheetPng, "-frames:v", "1", "-vf", `scale=w='min(${s},iw)':h='min(${s},ih)':force_original_aspect_ratio=decrease`, "-q:v", String(q), "-f", "mjpeg", sheetJpg], true);
      if ((await stat(sheetJpg)).size <= maxBytes) return;
    }
  }
  throw new Error("The picture could not be made small enough");
}


