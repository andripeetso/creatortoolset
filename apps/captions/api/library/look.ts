import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, link, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { IndexShot } from "../../contracts/edit-plan";
import { LOOK_LEVELS, STRETCH_TAGS, STRETCH_TEXT_MAX, type CameraMove, type LookLevel } from "../../contracts/library";
import type { InferenceSession } from "onnxruntime-node";
import { ffmpegCommand } from "../ffmpeg-runtime";
import { cutModel, cutsFromModel, DOVER_FPS, DOVER_IN, doverModel, doverWindows, modelWindows, TH, TW } from "./cuts";
import { parseJsonObject } from "../lib/instagram/vision";
import { ffmpegSlot, ffmpegTo, jobSignal, runMediaTool, trackProcess } from "./media/run";

/**
 * Reading footage's picture so an AI can be shown it without watching it: every frame read small and grey
 * (readPicture), the stretches it falls into (cuts, and long takes split where the picture changes most: shotsOf),
 * contact sheets of those stretches (contactSheet) and the prompt an AI looks at them with (lookPrompt). The Media
 * Library's shot descriptions and the AI Editor's footage index (editor/index.ts) both use these, so the same file
 * gives the same stretches wherever it is read.
 */

/** Frames are read this small and grey: enough to see a cut and how much moves, cheap to compare. */
export const FW = 64;
export const FH = 36;
const MAX_READ_FPS = 30;
/** A cut is read on the frame-to-frame change over the two frames' own contrast (their spread of grey, never under
 * SPREAD_FLOOR), so a dark shot cuts as clearly as a bright one: the change must reach CUT_MIN and be CUT_OVER times
 * its neighbourhood's median plus CUT_PLUS */
const SPREAD_FLOOR = 0.02;
const CUT_MIN = 0.25;
const CUT_OVER = 3;
const CUT_PLUS = 0.08;
/** Two cuts this close (s) are one: a flash frame is not a shot */
const MIN_SHOT_S = 0.3;
/** A take longer than its level's `long` seconds is split, no piece shorter than its `piece` (contracts LOOK_LEVELS) */
const spanOf = (level: LookLevel) => LOOK_LEVELS.find((l) => l.value === level)!;
/** The change over this long (s) says where a long take changes most */
export const LAG_S = 0.5;
/** Movement (mean |Δ| a second) below which a source counts as still, whatever its own most is */
const STILL_PER_S = 0.15;

/**
 * Junk: pictures that are no shot (a world map or a dark crop of a game's skill buttons in a cut is noise). Measured on
 * the FW×FH grey frame (`looks`), set on real game footage (desktop, phone, screen recordings; frames per bin looked
 * at): a black, fade or loading frame has detail under FLAT; real dark-dungeon fights sit at luma 0.06-0.08 with detail
 * 0.04+; a frame whose 4×4 blocks are flat panels (spread under 3 grey levels, not black) for UI_PANELS or more, and
 * whose panels are near grey (chroma under UI_TINT: desktops and menus measured 8-14, a colourful snow fight 35+, test
 * patterns and cartoons far more), is a desktop, web page or menu; a stretch whose change over LAG_S (mean |Δ| in grey
 * levels) has a median under STILL is a map, inventory, menu, character select or someone standing. A shot is junk when
 * JUNK_SHARE of its LAG_S samples are, or it sits still.
 */
export const DARK = 0.06;
export const FLAT = 0.03;
export const UI_PANELS = 0.3;
export const UI_TINT = 20;
export const STILL = 0.6;
const JUNK_SHARE = 0.2;
/** HUD: a 16×9 cell that changes under 2 grey levels over LAG_S in STEADY of the frames where the rest moves (a game's
 * bottom bars measured 0.8-0.9, its world under 0.3). A crop window more than HUD_MAX of it never fills the frame. */
const STEADY = 0.6;
export const HUD_MAX = 0.5;
/** The grid a frame's change is kept on (PictureRead.maps): CX across, CY down */
export const CX = 16;
export const CY = 9;

export interface PictureRead {
  /** frames read a second */
  fps: number;
  /** change from the frame before (mean |Δ| of grey 0..1; index 0: 0) */
  step: Float32Array;
  /** the same over the two frames' contrast: what a cut is read on */
  cut: Float32Array;
  /** change from LAG_S before (0 until then) */
  lag: Float32Array;
  /** each frame's junk ("" when it is a picture), from `looks`: only "dark" or "flat" blackout/obstructed frames */
  junk?: string[];
  /** each frame's neutral screen/UI detection (desktop, slide, web page, app interface) */
  ui?: boolean[];
  /** where each frame changed from LAG_S before: CX×CY cells (row by row), mean |Δ| × 4, frames one after another */
  maps?: Uint8Array;
  /** how the picture is taken (qualityOf): each frame's bright end (its HI_PCT grey, 0..1), its move from the frame
   * before (across, down: shares of the frame, two a frame), its radial zoom over ZOOM_LAG_S (+ dolly-in, - dolly-out),
   * and its blur SHARP_FPS a second (blurOf; -1 where the frame has too little detail to tell) */
  hi?: Float32Array;
  shift?: Float32Array;
  zoom?: Float32Array;
  blur?: Float32Array;
  /** DOVER-Mobile perceptual video-quality scores (0..1) at DOVER_FPS a second, when the ONNX model is installed */
  dover?: Float32Array;
  /** the frames where a new shot starts, when the cut model found them (cuts.ts); else cutsOf finds them */
  cuts?: number[];
  /** the cut model's odds of each frame (cuts.ts), with `cuts`: what a computer sends as PictureSignal one and many */
  odds?: { one: number[]; many: number[] };
}

/** Which CX×CY cells of a FW×FH grey frame are flat (their 4×4 pixels spread under 3 grey levels): 1 = flat. */
function flatCells(f: Uint8Array): Uint8Array {
  const out = new Uint8Array(CX * CY);
  for (let cy = 0; cy < CY; cy++)
    for (let cx = 0; cx < CX; cx++) {
      let s = 0;
      let q = 0;
      for (let y = cy * 4; y < cy * 4 + 4; y++) for (let x = cx * 4; x < cx * 4 + 4; x++) (s += f[y * FW + x]!), (q += f[y * FW + x]! ** 2);
      out[cy * CX + cx] = Math.sqrt(Math.max(0, q / 16 - (s / 16) ** 2)) < 3 ? 1 : 0;
    }
  return out;
}

/** An RGB picture as grey (BT.601 luma, 0..255) and each pixel's chroma (its distance from grey, as YCbCr's Cb, Cr). */
export function grey(rgb: Uint8Array): [Buffer, Float32Array] {
  const n = rgb.length / 3;
  const g = Buffer.alloc(n);
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const [r, gr, b] = [rgb[3 * i]!, rgb[3 * i + 1]!, rgb[3 * i + 2]!];
    g[i] = Math.round(0.299 * r + 0.587 * gr + 0.114 * b);
    c[i] = Math.hypot(-0.1687 * r - 0.3313 * gr + 0.5 * b, 0.5 * r - 0.4187 * gr - 0.0813 * b);
  }
  return [g, c];
}

/** (luma 0..1, detail: mean |step| between neighbours 0..1, the share of 4×4 blocks that are flat panels, those panels'
 * mean chroma when `chroma` is given) of a grey picture `w`×`h` at the index's scale (FW×FH for a whole frame). */
export function looks(g: ArrayLike<number>, w: number, h: number, chroma?: ArrayLike<number>): { luma: number; detail: number; panels: number; tint: number } {
  let sum = 0;
  let dx = 0;
  let dy = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const v = g[y * w + x]!;
      sum += v;
      if (x) dx += Math.abs(v - g[y * w + x - 1]!);
      if (y) dy += Math.abs(v - g[(y - 1) * w + x]!);
    }
  let flat = 0;
  let tint = 0;
  const bw = Math.floor(w / 4);
  const bh = Math.floor(h / 4);
  for (let by = 0; by < bh; by++)
    for (let bx = 0; bx < bw; bx++) {
      let s = 0;
      let q = 0;
      for (let y = by * 4; y < by * 4 + 4; y++)
        for (let x = bx * 4; x < bx * 4 + 4; x++) (s += g[y * w + x]!), (q += g[y * w + x]! ** 2);
      const mean = s / 16;
      if (Math.sqrt(Math.max(0, q / 16 - mean * mean)) >= 3 || mean <= 25) continue;
      flat++;
      if (chroma) for (let y = by * 4; y < by * 4 + 4; y++) for (let x = bx * 4; x < bx * 4 + 4; x++) tint += chroma[y * w + x]! / 16;
    }
  const detail = w > 1 && h > 1 ? (dx / (h * (w - 1)) + dy / ((h - 1) * w)) / 255 : 0;
  return { luma: sum / (w * h) / 255, detail, panels: bw * bh ? flat / (bw * bh) : 0, tint: flat ? tint / flat : 0 };
}

/**
 * Why a picture is unusable footage: strictly "dark" (lens cap, pocket, dark blackout) or "flat" (solid-color blackout,
 * fade-to-black, blank frame); "" otherwise. Screen recordings, slides, and UI panels are NEVER classified as junk.
 */
export const junkOf = ({ luma, detail }: { luma: number; detail: number; panels?: number; tint?: number }) =>
  luma < DARK ? "dark" : detail < FLAT ? "flat" : "";

/** Neutral detector for clean screen/UI frames (desktop, slides, app interface, web page) — never treated as junk. */
export const isScreenUi = ({ luma, detail, panels, tint = 0 }: { luma: number; detail: number; panels: number; tint?: number }): boolean =>
  luma >= DARK && detail >= FLAT && panels >= UI_PANELS && tint < UI_TINT;

/**
 * Every frame of `src` (or of its stretch a..b s) at up to MAX_READ_FPS, FW×FH grey, compared with the one before and
 * the one LAG_S before; from the same decode, each frame SW×SH grey for its move (shiftOf) and SHARP_FPS frames a second
 * SHARP_W across for blur; where this computer's graphics card runs the cut model (cuts.ts), each frame TW×TH for it too.
 */
export async function readPicture(src: string, fps: number, signal?: AbortSignal, span?: { a: number; b: number }): Promise<PictureRead> {
  const sig = signal ?? jobSignal();
  sig?.throwIfAborted();
  const rate = fps > 0 ? Math.min(fps, MAX_READ_FPS) : 25;
  const L = Math.max(1, Math.round(LAG_S * rate));
  const size = FW * FH;
  return ffmpegSlot(
    async () => {
      sig?.throwIfAborted();
      const [model, dover] = await Promise.all([cutModel(), doverModel()]);
      try {
        return await readFrames(src, rate, L, size, model, dover, sig, span);
      } finally {
        await Promise.all([model?.release(), dover?.release()]);
      }
    },
    false,
    sig,
  );
}

function readFrames(
  src: string,
  rate: number,
  L: number,
  size: number,
  model: InferenceSession | null,
  dover: InferenceSession | null,
  signal?: AbortSignal,
  span?: { a: number; b: number },
): Promise<PictureRead> {
  const abortReason = () => signal?.reason ?? Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  if (signal?.aborted) {
    return Promise.reject(abortReason());
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason());
      return;
    }
    const sharp = `scale='if(gte(iw,ih),${SHARP_W},-2)':'if(gte(iw,ih),-2,${SHARP_W})':flags=area,format=gray`;
    const splits = ["[a]", "[b]", "[c]", ...(model ? ["[d]"] : []), ...(dover ? ["[e]"] : [])];
    const toModel = model ? `;[d]scale=${TW}:${TH},format=rgb24[o4]` : "";
    const toDover = dover ? `;[e]fps=${DOVER_FPS},scale=${DOVER_IN}:${DOVER_IN}:flags=bicubic,format=rgb24[o5]` : "";
    const extraMaps = [
      ...(model ? ["-map", "[o4]", "-f", "rawvideo", "pipe:5"] : []),
      ...(dover ? ["-map", "[o5]", "-f", "rawvideo", `pipe:${model ? 6 : 5}`] : []),
    ];
    const extraStdio = [...(model ? (["pipe"] as const) : []), ...(dover ? (["pipe"] as const) : [])];
    const p = trackProcess(
      spawn(
        ffmpegCommand(),
        [
          ...["-hide_banner", "-loglevel", "error", "-nostdin", ...(span ? ["-ss", String(span.a), "-t", String(Math.max(0.1, span.b - span.a))] : []), "-i", src, "-an", "-sn"],
          ...["-filter_complex", `[0:v]fps=${rate},split=${splits.length}${splits.join("")};[a]scale=${FW}:${FH}:flags=area,format=rgb24[o1];[b]scale=${SW}:${SH}:flags=area,format=gray[o2];[c]fps=${SHARP_FPS},${sharp}[o3]${toModel}${toDover}`],
          ...["-map", "[o1]", "-f", "rawvideo", "pipe:1", "-map", "[o2]", "-f", "rawvideo", "pipe:3", "-map", "[o3]", "-c:v", "pgm", "-f", "image2pipe", "pipe:4"],
          ...extraMaps,
        ],
        { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", ...extraStdio] },
      ),
    );
    // the cut model's frames, run as they come (a window each 50 frames)
    const windows = model ? modelWindows(model) : null;
    const doverWin = dover ? doverWindows(dover) : null;
    let settled = false;
    let stopping = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      aborted = true;
      stopping = true;
      if (killTimer) return;
      try {
        p.kill("SIGTERM");
      } catch {
        /* already exited */
      }
      killTimer = setTimeout(() => {
        if (p.exitCode === null && p.signalCode === null) {
          try {
            p.kill("SIGKILL");
          } catch {
            /* already exited */
          }
        }
      }, 2000);
      killTimer.unref();
    };
    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let tiny: Buffer = Buffer.alloc(0);
    if (windows)
      ((p.stdio as readonly unknown[])[5] as NodeJS.ReadableStream).on("data", (d: Buffer) => {
        if (stopping) return;
        tiny = tiny.length ? Buffer.concat([tiny, d]) : d;
        const F = TW * TH * 3;
        for (; tiny.length >= F; tiny = tiny.subarray(F)) windows.push(Buffer.from(tiny.subarray(0, F)));
        tiny = Buffer.from(tiny);
      });
    let doverBuf: Buffer = Buffer.alloc(0);
    if (doverWin)
      ((p.stdio as readonly unknown[])[model ? 6 : 5] as NodeJS.ReadableStream).on("data", (d: Buffer) => {
        if (stopping) return;
        doverBuf = doverBuf.length ? Buffer.concat([doverBuf, d]) : d;
        const DF = DOVER_IN * DOVER_IN * 3;
        for (; doverBuf.length >= DF; doverBuf = doverBuf.subarray(DF)) doverWin.push(Buffer.from(doverBuf.subarray(0, DF)));
        doverBuf = Buffer.from(doverBuf);
      });
    // the move, radial zoom and blur, read as they come
    const hi: number[] = [];
    const shift: number[] = [];
    const zoom: number[] = [];
    const blur: number[] = [];
    const zLag = Math.max(1, Math.round(ZOOM_LAG_S * rate));
    const projRing: { cols: Float64Array; rows: Float64Array; cx: number; cy: number }[] = [];
    let cumX = 0;
    let cumY = 0;
    let small: Buffer = Buffer.alloc(0);
    (p.stdio[3] as NodeJS.ReadableStream).on("data", (d: Buffer) => {
      small = small.length ? Buffer.concat([small, d]) : d;
      while (small.length >= SW * SH) {
        const f = small.subarray(0, SW * SH);
        const [cols, rows] = projOf(f, SW, SH);
        const prev = projRing.at(-1);
        const [x, y] = prev ? shiftProj(prev.cols, prev.rows, cols, rows) : [0, 0];
        shift.push(x, y);
        cumX += x;
        cumY += y;
        const back = projRing.length >= zLag ? projRing[projRing.length - zLag]! : undefined;
        zoom.push(back ? zoomOf(back.cols, back.rows, cols, rows, Math.round((cumX - back.cx) * SW), Math.round((cumY - back.cy) * SH)) : 0);
        projRing.push({ cols, rows, cx: cumX, cy: cumY });
        if (projRing.length > zLag + 1) projRing.shift();
        small = small.subarray(SW * SH);
      }
      small = Buffer.from(small);
    });
    let pgm: Buffer = Buffer.alloc(0);
    (p.stdio[4] as NodeJS.ReadableStream).on("data", (d: Buffer) => {
      pgm = pgm.length ? Buffer.concat([pgm, d]) : d;
      for (let f = pgmFrame(pgm); f; f = pgmFrame(pgm)) {
        blur.push(blurOf(f.g, f.w, f.h));
        pgm = pgm.subarray(f.end);
      }
      pgm = Buffer.from(pgm);
    });
    const ring: Buffer[] = []; // the last L+1 frames
    const flats: Uint8Array[] = []; // and which of their cells are flat
    const step: number[] = [];
    const cut: number[] = [];
    let spreadBefore = 0;
    const spread = (x: Buffer) => {
      let s = 0;
      let q = 0;
      for (let i = 0; i < size; i++) (s += x[i]!), (q += x[i]! * x[i]!);
      return Math.sqrt(Math.max(0, q / size - (s / size) ** 2)) / 255;
    };
    const lag: number[] = [];
    const junk: string[] = [];
    const ui: boolean[] = [];
    const maps: Uint8Array[] = [];
    const diff = (x: Buffer, y: Buffer) => {
      let s = 0;
      for (let i = 0; i < size; i++) s += Math.abs(x[i]! - y[i]!);
      return s / size / 255;
    };
    let carry = Buffer.alloc(0);
    let err = "";
    p.stdout!.on("data", (d: Buffer) => {
      let buf = carry.length ? Buffer.concat([carry, d]) : d;
      while (buf.length >= 3 * size) {
        const [f, tint] = grey(buf.subarray(0, 3 * size));
        buf = buf.subarray(3 * size);
        const prev = ring[ring.length - 1];
        const d = prev ? diff(f, prev) : 0;
        const sp = spread(f);
        step.push(d);
        cut.push(prev ? d / Math.max(SPREAD_FLOOR, (sp + spreadBefore) / 2) : 0);
        spreadBefore = sp;
        const back = ring.length > L ? ring[ring.length - 1 - L]! : undefined;
        lag.push(back ? diff(f, back) : 0);
        const stats = looks(f, FW, FH, tint);
        junk.push(junkOf(stats));
        ui.push(isScreenUi(stats));
        hi.push(brightEnd(f));
        // where it moves: change in a cell with texture (a flat panel flipping from white to black is no action)
        const flat = flatCells(f);
        const backFlat = ring.length > L ? flats[flats.length - 1 - L]! : undefined;
        const cells = new Uint8Array(CX * CY);
        if (back)
          for (let cy = 0; cy < CY; cy++)
            for (let cx = 0; cx < CX; cx++) {
              if (flat[cy * CX + cx] && backFlat![cy * CX + cx]) continue;
              let s = 0;
              for (let y = cy * 4; y < cy * 4 + 4; y++) for (let x = cx * 4; x < cx * 4 + 4; x++) s += Math.abs(f[y * FW + x]! - back[y * FW + x]!);
              cells[cy * CX + cx] = Math.min(255, Math.round((s / 16) * 4));
            }
        maps.push(cells);
        ring.push(f);
        flats.push(flat);
        if (ring.length > L + 1) ring.shift(), flats.shift();
      }
      carry = Buffer.from(buf);
    });
    p.stderr!.on("data", (d) => (err = (err + d.toString()).slice(-2000)));
    p.on("error", async (e) => {
      if (p.pid || settled) return;
      settled = true;
      stopping = true;
      cleanup();
      await Promise.all([windows?.drain().catch(() => {}), doverWin?.drain().catch(() => {})]);
      reject(aborted ? abortReason() : e);
    });
    p.on("close", async (code) => {
      if (settled) return;
      settled = true;
      stopping = true;
      cleanup();
      if (aborted || signal?.aborted) {
        await Promise.all([windows?.drain().catch(() => {}), doverWin?.drain().catch(() => {})]);
        return reject(abortReason());
      }
      if (code !== 0) {
        // drain any in-flight inference so model.release() never runs mid-session.run()
        await Promise.all([windows?.drain().catch(() => {}), doverWin?.drain().catch(() => {})]);
        return reject(new Error(err.trim() || `ffmpeg exited ${code}`));
      }
      // the model's cuts, or cutsOf's when it failed on this file (the card's memory taken by another program)
      const [odds, doverScores] = await Promise.all([
        windows
          ?.end()
          .then((o) => (o.one.length === step.length ? o : undefined))
          .catch((e: unknown) => void console.warn("[library] cut model:", e instanceof Error ? e.message : e)),
        doverWin?.end().catch((e: unknown) => void console.warn("[library] dover model:", e instanceof Error ? e.message : e)),
      ]);
      const cuts = odds && cutsFromModel(odds.one, odds.many, rate);
      const all = new Uint8Array(maps.length * CX * CY);
      maps.forEach((m, i) => all.set(m, i * CX * CY));
      resolve({
        ...(cuts && odds ? { cuts, odds } : {}),
        ...(doverScores?.length ? { dover: doverScores } : {}),
        fps: rate,
        step: Float32Array.from(step),
        cut: Float32Array.from(cut),
        lag: Float32Array.from(lag),
        junk,
        ui,
        maps: all,
        hi: Float32Array.from(hi),
        shift: Float32Array.from(shift),
        zoom: Float32Array.from(zoom),
        blur: Float32Array.from(blur),
      });
    });
  });
}

export const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1]!;
};

/** How a picture is taken is read on frames this size: SW×SH grey for its move, SHARP_W on the long side for blur
 * (about what a phone shows), SHARP_FPS of them a second. */
export const SW = 160;
export const SH = 90;
export const SHARP_W = 960;
export const SHARP_FPS = 2;
/** A frame's bright end: the grey this share of it is darker than */
const HI_PCT = 0.95;
/** The farthest a frame's move is looked for between two frames, in SW×SH pixels (a fast pan moves further: it is no shake) */
const SHIFT_MAX = 8;

/** The grey HI_PCT of a grey frame (0..255 values) is darker than, 0..1. */
export function brightEnd(g: ArrayLike<number>): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < g.length; i++) hist[g[i]!]!++;
  let n = 0;
  for (let v = 0; v < 256; v++) if ((n += hist[v]!) >= HI_PCT * g.length) return v / 255;
  return 1;
}

/** One PGM frame (binary, 8-bit) at the start of `buf`: its grey, size and where the next starts; null until whole. */
export function pgmFrame(buf: Buffer): { g: Buffer; w: number; h: number; end: number } | null {
  const m = /^P5\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(buf.subarray(0, 40).toString("latin1"));
  if (!m) return null;
  const [w, h] = [Number(m[1]), Number(m[2])];
  const end = m[0].length + w * h;
  return buf.length < end ? null : { g: buf.subarray(m[0].length, end), w, h, end };
}

/** Time gap (s) over which radial zoom (dolly-in / dolly-out) is measured so gentle phone camera moves resolve cleanly. */
export const ZOOM_LAG_S = 0.25;
const ZOOM_MAX = 8;

/** Column and row mean profiles of a w×h grey frame. */
export function projOf(f: ArrayLike<number>, w: number, h: number): [Float64Array, Float64Array] {
  const cols = new Float64Array(w);
  const rows = new Float64Array(h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) (cols[x] += f[y * w + x]! / h), (rows[y] += f[y * w + x]! / w);
  return [cols, rows];
}

function shift1d(p: Float64Array, q: Float64Array): number {
  const n = p.length;
  const cost = (d: number) => {
    let s = 0;
    for (let i = SHIFT_MAX; i < n - SHIFT_MAX; i++) s += Math.abs(p[i]! - q[i + d]!);
    return s;
  };
  const cs = Array.from({ length: 2 * SHIFT_MAX + 1 }, (_, k) => cost(k - SHIFT_MAX));
  // from no move outwards: a picture with nothing to line up (a plain sky, all ties) has not moved
  let k = SHIFT_MAX;
  for (let r = 1; r <= SHIFT_MAX; r++) for (const j of [SHIFT_MAX - r, SHIFT_MAX + r]) if (cs[j]! < cs[k]!) k = j;
  // the parabola through the best and its neighbours: the move between pixels
  const [l, c, r] = [cs[k - 1], cs[k]!, cs[k + 1]];
  const sub = l !== undefined && r !== undefined && l + r - 2 * c > 0 ? (0.5 * (l - r)) / (l + r - 2 * c) : 0;
  return (k - SHIFT_MAX + sub) / n;
}

function shiftProj(ca: Float64Array, ra: Float64Array, cb: Float64Array, rb: Float64Array): [number, number] {
  return [shift1d(ca, cb), shift1d(ra, rb)];
}

/**
 * How much the picture moved between two SW×SH grey frames, across and down as shares of the frame: the offset that
 * best lines up their column and row means (a frame's projections), to a tenth of a pixel. The whole picture moving
 * reads as a move; one thing moving in a still frame barely does.
 */
export function shiftOf(a: ArrayLike<number>, b: ArrayLike<number>, w: number, h: number): [number, number] {
  const [ca, ra] = projOf(a, w, h);
  const [cb, rb] = projOf(b, w, h);
  return shiftProj(ca, ra, cb, rb);
}

/** Zero-mean L1 shift (px) of p[lo..hi) in q shifted by `off`; null when flat or overlap is too narrow. */
function halfShift(p: Float64Array, q: Float64Array, lo: number, hi: number, off: number): number | null {
  const a = Math.max(lo, ZOOM_MAX - off);
  const b = Math.min(hi, q.length - ZOOM_MAX - off);
  const len = b - a;
  if (len < 10) return null;
  let mp = 0;
  for (let i = a; i < b; i++) mp += p[i]!;
  mp /= len;
  let tex = 0;
  for (let i = a; i < b; i++) tex += Math.abs(p[i]! - mp);
  if (tex / len < 1.5) return null;
  const cs = new Float64Array(2 * ZOOM_MAX + 1);
  for (let k = 0; k <= 2 * ZOOM_MAX; k++) {
    const d = k - ZOOM_MAX + off;
    let mq = 0;
    for (let i = a; i < b; i++) mq += q[i + d]!;
    mq /= len;
    let s = 0;
    for (let i = a; i < b; i++) s += Math.abs(p[i]! - mp - (q[i + d]! - mq));
    cs[k] = s;
  }
  let k = ZOOM_MAX;
  for (let r = 1; r <= ZOOM_MAX; r++) for (const j of [ZOOM_MAX - r, ZOOM_MAX + r]) if (cs[j]! < cs[k]!) k = j;
  const [l, c, r] = [cs[k - 1], cs[k]!, cs[k + 1]];
  const sub = l !== undefined && r !== undefined && l + r - 2 * c > 0 ? (0.5 * (l - r)) / (l + r - 2 * c) : 0;
  return k - ZOOM_MAX + sub;
}

/**
 * Fractional radial scale change between two frame projections (+ = dolly/zoom in, - = dolly/zoom out), pan-compensated
 * by `(offX, offY)` px. Requires both axes to agree in sign (or opposite half-shifts if one axis is flat sky/wall) so
 * pans and 1D subject motion do not read as a camera dolly.
 */
export function zoomOf(ca: Float64Array, ra: Float64Array, cb: Float64Array, rb: Float64Array, offX = 0, offY = 0): number {
  const axis = (p: Float64Array, q: Float64Array, off: number): { s: number; opp: boolean } | null => {
    const mid = Math.floor(p.length / 2);
    const a1 = Math.max(0, ZOOM_MAX - off);
    const b1 = Math.min(mid, q.length - ZOOM_MAX - off);
    const a2 = Math.max(mid, ZOOM_MAX - off);
    const b2 = Math.min(p.length, q.length - ZOOM_MAX - off);
    const d1 = halfShift(p, q, a1, b1, off);
    const d2 = halfShift(p, q, a2, b2, off);
    if (d1 === null || d2 === null) return null;
    const span = (a2 + b2 - 1) / 2 - (a1 + b1 - 1) / 2;
    if (span <= 0) return null;
    return { s: (d2 - d1) / span, opp: d1 * d2 < 0 };
  };
  const x = axis(ca, cb, offX);
  const y = axis(ra, rb, offY);
  if (x && y) return x.s * y.s > 0 ? Math.sign(x.s) * Math.min(Math.abs(x.s), Math.abs(y.s)) : 0;
  const one = x ?? y;
  return one && one.opp ? one.s * 0.7 : 0;
}

/** A frame's blur is read in BLUR_GX×BLUR_GY blocks; a block whose mean step between neighbours (0..255) is under
 * BLUR_DETAIL has too little detail to tell. The frame's blur is its sharp end: the BLUR_PCT share of its blocks with
 * detail is sharper (a sharp subject on a soft background is a sharp picture). */
const BLUR_GX = 8;
const BLUR_GY = 6;
const BLUR_DETAIL = 1;
const BLUR_PCT = 0.1;

/**
 * How blurry a grey frame is, 0 sharp … 1 a smear, or -1 when under three of its blocks have detail enough to tell (a
 * flat picture; a sharp face or sky on its own measured as a smear when that frame counted as one).
 * Each block's: how little blurring it again (a 9-pixel box) takes away from the steps between neighbours, the blurrier
 * of across and down (a sharp picture loses most of its steps, a blurry one little).
 */
export function blurOf(g: ArrayLike<number>, w: number, h: number): number {
  const nb = BLUR_GX * BLUR_GY;
  // per block: the steps between neighbours, and what blurring again (a 9-pixel box) leaves of them, across and down
  const [fx, vx, fy, vy] = [new Float64Array(nb), new Float64Array(nb), new Float64Array(nb), new Float64Array(nb)];
  const bx = Uint8Array.from({ length: w }, (_, x) => Math.min(BLUR_GX - 1, Math.floor((x * BLUR_GX) / w)));
  const by = Uint8Array.from({ length: h }, (_, y) => Math.min(BLUR_GY - 1, Math.floor((y * BLUR_GY) / h)));
  const P = new Float64Array(Math.max(w, h) + 1);
  // one line of n pixels from `start`, `stride` apart; `block(i)`: the block pixel i is in
  const line = (start: number, stride: number, n: number, F: Float64Array, V: Float64Array, row: number, across: boolean) => {
    for (let i = 0; i < n; i++) P[i + 1] = P[i]! + g[start + i * stride]!;
    let bPrev = (P[Math.min(n - 1, 4) + 1]! - P[0]!) / (Math.min(n - 1, 4) + 1);
    for (let i = 1; i < n; i++) {
      const lo = i > 4 ? i - 4 : 0;
      const hi = i + 4 < n ? i + 4 : n - 1;
      const box = (P[hi + 1]! - P[lo]!) / (hi - lo + 1);
      const dF = Math.abs(g[start + i * stride]! - g[start + (i - 1) * stride]!);
      const dB = Math.abs(box - bPrev);
      bPrev = box;
      const k = across ? by[row]! * BLUR_GX + bx[i]! : by[i]! * BLUR_GX + bx[row]!;
      F[k] += dF;
      if (dF > dB) V[k] += dF - dB;
    }
  };
  for (let y = 0; y < h; y++) line(y * w, 1, w, fx, vx, y, true);
  for (let x = 0; x < w; x++) line(x, w, h, fy, vy, x, false);
  const blocks: number[] = [];
  const area = (w / BLUR_GX) * (h / BLUR_GY);
  for (let k = 0; k < nb; k++) if (Math.min(fx[k]!, fy[k]!) / area >= BLUR_DETAIL) blocks.push(Math.max((fx[k]! - vx[k]!) / fx[k]!, (fy[k]! - vy[k]!) / fy[k]!));
  if (blocks.length < 3) return -1;
  blocks.sort((p, q) => p - q);
  // the BLUR_PCT point, between blocks as a percentile is
  const at = BLUR_PCT * (blocks.length - 1);
  const lo = Math.floor(at);
  return blocks[lo]! + (blocks[Math.min(lo + 1, blocks.length - 1)]! - blocks[lo]!) * (at - lo);
}

/** The frames where a new shot starts (hard cuts), from `read`. */
export function cutsOf({ fps, cut: step }: PictureRead): number[] {
  const W = Math.round(fps);
  const cuts: number[] = [];
  for (let i = 1; i < step.length; i++) {
    const d = step[i]!;
    if (d < CUT_MIN) continue;
    let peak = true;
    for (let j = Math.max(1, i - 2); j <= Math.min(step.length - 1, i + 2); j++) if (j !== i && step[j]! > d) peak = false;
    if (!peak) continue;
    const around: number[] = [];
    for (let j = Math.max(1, i - W); j <= Math.min(step.length - 1, i + W); j++) if (Math.abs(j - i) > 1) around.push(step[j]!);
    if (d < CUT_OVER * median(around) + CUT_PLUS) continue;
    const last = cuts[cuts.length - 1];
    if (last !== undefined && i - last < MIN_SHOT_S * fps) {
      if (d > step[last]!) cuts[cuts.length - 1] = i;
      continue;
    }
    if (i < MIN_SHOT_S * fps || step.length - i < MIN_SHOT_S * fps) continue;
    cuts.push(i);
  }
  return cuts;
}

/** Splits frames [a, b) into pieces of the level's piece..long seconds where the picture changes most (the lag change's peak). */
export function splitLong(a: number, b: number, read: PictureRead, level: LookLevel = "standard"): number[] {
  const { fps, lag } = read;
  const { long: LONG_S, piece: PIECE_S } = spanOf(level);
  if (b - a <= LONG_S * fps) return [];
  const half = Math.round((LAG_S * fps) / 2);
  let best = -1;
  let at = Math.round((a + b) / 2);
  for (let i = Math.ceil(a + PIECE_S * fps); i <= Math.floor(b - PIECE_S * fps); i++) {
    const v = lag[Math.min(lag.length - 1, i + half)] ?? 0; // the change over LAG_S, centred on i
    if (v > best) [best, at] = [v, i];
  }
  return [...splitLong(a, at, read, level), at, ...splitLong(at, b, read, level)];
}

/** Shots covering 0..dur from what was read: cuts, long takes split (at the library's `level`), motion against the source's own most. */
export function shotsOf(read: PictureRead, dur: number, level: LookLevel = "standard"): IndexShot[] {
  const n = read.step.length;
  if (!n) return dur > 0 ? [{ a: 0, b: dur, motion: 0 }] : [];
  const edges = [0, ...(read.cuts ?? cutsOf(read)), n];
  const all: number[] = [0];
  for (let k = 1; k < edges.length; k++) all.push(...splitLong(edges[k - 1]!, edges[k]!, read, level), edges[k]!);
  const per: number[] = [];
  for (let k = 1; k < all.length; k++) {
    let s = 0;
    let c = 0;
    for (let i = all[k - 1]! + 1; i < all[k]!; i++) (s += read.step[i]!), c++;
    per.push(c ? (s / c) * read.fps : 0);
  }
  const most = Math.max(STILL_PER_S, ...per);
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const hud = hudOf(read);
  return per.map((m, k) => ({
    a: r2(all[k]! / read.fps),
    b: k === per.length - 1 ? dur : r2(all[k + 1]! / read.fps),
    motion: r2(Math.min(1, m / most)),
    ...pictureOf(read, all[k]!, all[k + 1]!, hud),
    ...qualityOf(read, all[k]!, all[k + 1]!),
    ...cameraOf(read, all[k]!, all[k + 1]!),
  }));
}

/**
 * How well a shot is taken. Each measure's OK is where the score starts to drop, its BAD where the shot is named for it
 * (a flaw). Set on 2026-11-16 on 60 well-rated 8-second clips of everyday footage (people, pets, nature, sport), each
 * also made mildly and strongly blurred (a Gaussian of 1.2 and 2.5 px at 960 wide), darkened (half and a quarter of the
 * light, with sensor-like noise) and shaken (a hand's 3-9 Hz jitter of 0.6% and 1.5% of the frame):
 * - Blur: the frame's sharp end (blurOf), the shot's median. Of two takes of the same scene the blurred one always
 *   scored worse (60 of 60), but across scenes it only partly tells: at BAD, 3% of good clips, 17% of mildly and 45% of
 *   strongly blurred ones are named blurry. A sharp face or sky with little texture reads softer than it is.
 * - Dark: its bright end (brightEnd), the median. At BAD, no good clip, 75% of half-light and all quarter-light ones.
 * - Shake: the median change of the whole picture's move from one frame to the next (shares of the frame, at 30 frames a
 *   second), so a pan or a walk, which moves evenly, is no shake. At BAD, 3% of good clips (handheld ones), 35% of the
 *   mild and all of the strong jitter.
 * None moves another: blur, dark and shake each separate their own defect only.
 */
export const BLUR_OK = 0.45;
export const BLUR_BAD = 0.55;
export const HI_OK = 0.5;
export const HI_BAD = 0.4;
export const SHAKE_OK = 0.003;
export const SHAKE_BAD = 0.005;
/** Sustained violent shake/camera-drop burst: the worst sliding window of SHAKE_BURST_S seconds (odd frame count, at
 * least 7 frames so a single-frame glitch of 2–3 jolts never shifts the window median). Twice whole-shot shake limits
 * so normal handheld sway passes while a camera-drop or whip-away tail inside an otherwise steady stretch is caught. */
export const SHAKE_BURST_S = 0.5;
export const SHAKE_BURST_OK = 0.006;
export const SHAKE_BURST_BAD = 0.01;
/** What a shot is named for when a measure reaches its BAD, in the words the editor's check gives as its reason */
export const FLAWS = ["blurry", "too dark", "shaky"] as const;
export type Flaw = (typeof FLAWS)[number];

export interface Measures {
  blur: number | null;
  hi: number | null;
  shake: number | null;
  /** Worst sustained SHAKE_BURST_S-second window median jolt; null when the shot is shorter than one burst window. */
  shakeBurst?: number | null;
  /** DOVER-Mobile neural video-quality score (0..1) over [a, b); null when the model is not installed. */
  dover?: number | null;
}

/** A measure's share of the way from fine (0) past BAD (0.5) to twice as far (1). */
const severity = (v: number, ok: number, bad: number) => Math.max(0, Math.min(1, (0.5 * (v - ok)) / (bad - ok)));

/** What frames [a, b) measure (qualityOf): blur, the bright end, shake (shot median plus worst sustained burst
 * window), and DOVER-Mobile when present; null when the read has no measures, a measure null when too short or flat. */
export function measuresOf(read: PictureRead, a: number, b: number): Measures | null {
  const { hi, shift, blur, dover, fps } = read;
  if (!hi?.length || !shift || !blur) return null;
  const end = Math.min(b, hi.length);
  const blurs: number[] = [];
  for (let k = Math.ceil((a / fps) * SHARP_FPS); k < blur.length && (k / SHARP_FPS) * fps < end; k++) if (blur[k]! >= 0) blurs.push(blur[k]!);
  const dovers: number[] = [];
  if (dover?.length) {
    for (let k = Math.floor((a / fps) * DOVER_FPS); k < dover.length && (k / DOVER_FPS) * fps < end; k++) {
      if (Number.isFinite(dover[k])) dovers.push(dover[k]!);
    }
  }
  const jolts: number[] = [];
  for (let i = a + 2; i < Math.min(end, shift.length / 2); i++) jolts.push(Math.hypot(shift[2 * i]! - shift[2 * i - 2]!, shift[2 * i + 1]! - shift[2 * i - 1]!) * (fps / 30) ** 2);
  const burstWin = Math.max(7, Math.round(SHAKE_BURST_S * fps) | 1);
  let shakeBurst: number | null = null;
  if (jolts.length >= burstWin) {
    let peak = 0;
    for (let i = 0; i <= jolts.length - burstWin; i++) {
      const m = median(jolts.slice(i, i + burstWin));
      if (m > peak) peak = m;
    }
    shakeBurst = peak;
  }
  return {
    blur: blurs.length ? median(blurs) : null,
    hi: end > a ? median(Array.from(hi.subarray(a, end))) : null,
    shake: jolts.length >= 3 ? median(jolts) : null,
    shakeBurst,
    ...(dovers.length ? { dover: median(dovers) } : {}),
  };
}

/** The quality of frames [a, b): 1 well taken … 0 far past a flaw, and its flaws; blends DOVER-Mobile when present. */
export function qualityOf(read: PictureRead, a: number, b: number): Pick<IndexShot, "quality" | "flaws"> {
  const m = measuresOf(read, a, b);
  if (!m) return {};
  const shakeSev = Math.max(
    m.shake === null ? 0 : severity(m.shake, SHAKE_OK, SHAKE_BAD),
    m.shakeBurst == null ? 0 : severity(m.shakeBurst, SHAKE_BURST_OK, SHAKE_BURST_BAD),
  );
  const sev = [m.blur === null ? 0 : severity(m.blur, BLUR_OK, BLUR_BAD), m.hi === null ? 0 : severity(m.hi, HI_OK, HI_BAD), shakeSev];
  const worst = Math.max(...sev);
  const flaws = FLAWS.filter((_, k) => sev[k]! >= 0.5);
  const heur = 1 - worst;
  const combined = m.dover == null ? heur : worst >= 0.5 ? Math.min(heur, 0.65 * heur + 0.35 * m.dover) : 0.5 * heur + 0.5 * m.dover;
  return { quality: Math.round(combined * 100) / 100, ...(flaws.length ? { flaws } : {}) };
}

/**
 * Dominant camera movement across frames [a, b) from the measured frame shifts and radial zoom: dolly-in / dolly-out,
 * pan-left / pan-right, tilt-up / tilt-down, static, or handheld. Empty when the read has no shift data or the stretch
 * is shorter than 0.3 s.
 */
export function cameraOf(read: PictureRead, a: number, b: number): Pick<IndexShot, "camera"> {
  const { shift, zoom, fps } = read;
  if (!shift?.length || fps <= 0) return {};
  const end = Math.min(b, Math.floor(shift.length / 2));
  const dur = (end - a) / fps;
  if (end - a < 3 || dur < 0.3) return {};
  // shift[2i], shift[2i+1] are scene motion in image coords: scene moving left (dx < 0) means camera panned right
  let pan = 0;
  let tilt = 0;
  let absX = 0;
  let absY = 0;
  let minX = 0;
  let maxX = 0;
  let minY = 0;
  let maxY = 0;
  for (let i = a + 1; i < end; i++) {
    const dx = shift[2 * i]!;
    const dy = shift[2 * i + 1]!;
    pan -= dx;
    tilt -= dy;
    absX += Math.abs(dx);
    absY += Math.abs(dy);
    if (pan < minX) minX = pan;
    if (pan > maxX) maxX = pan;
    if (tilt < minY) minY = tilt;
    if (tilt > maxY) maxY = tilt;
  }
  let netDolly = 0;
  let isDolly = false;
  if (zoom?.length) {
    const zLag = Math.max(1, Math.round(ZOOM_LAG_S * fps));
    const scale = fps / zLag;
    const rates: number[] = [];
    for (let i = a + zLag; i < Math.min(end, zoom.length); i++) rates.push(zoom[i]! * scale);
    if (rates.length >= 3) {
      const med = median(rates);
      netDolly = med * dur;
      const nz = rates.filter((r) => Math.abs(r) > 0.005);
      const agree = nz.length ? nz.filter((r) => Math.sign(r) === Math.sign(med)).length / nz.length : 0;
      isDolly = Math.abs(netDolly) >= 0.06 && Math.abs(med) >= 0.025 && agree >= 0.6;
    }
  }
  const cohX = absX > 1e-6 ? Math.abs(pan) / absX : 0;
  const cohY = absY > 1e-6 ? Math.abs(tilt) / absY : 0;
  const isPan = cohX >= 0.45 && (Math.abs(pan) >= 0.08 || Math.abs(pan) / dur >= 0.05);
  const isTilt = cohY >= 0.45 && (Math.abs(tilt) >= 0.08 || Math.abs(tilt) / dur >= 0.05);
  const excursion = maxX - minX + (maxY - minY);
  let camera: CameraMove;
  if (isDolly && Math.abs(netDolly) >= 0.6 * Math.max(Math.abs(pan), Math.abs(tilt))) camera = netDolly > 0 ? "dolly-in" : "dolly-out";
  else if (isPan && (!isTilt || Math.abs(pan) >= Math.abs(tilt))) camera = pan > 0 ? "pan-right" : "pan-left";
  else if (isTilt) camera = tilt > 0 ? "tilt-down" : "tilt-up";
  else if (excursion < 0.04) camera = "static";
  else camera = "handheld";
  return { camera };
}

/** The HUD of what was read: the CX×CY cells that change under 2 grey levels over LAG_S in STEADY of the frames whose
 * change is over its median (where the rest moves): a game's bars and buttons. Row by row, 1 = HUD. */
export function hudOf(read: PictureRead): number[] {
  const out = new Array<number>(CX * CY).fill(0);
  const { maps, lag } = read;
  if (!maps?.length) return out;
  const L = Math.max(1, Math.round(LAG_S * read.fps));
  const live = Array.from(lag).slice(L);
  const mid = median(live);
  const act: number[] = [];
  for (let i = L; i < lag.length; i++) if (lag[i]! > mid) act.push(i);
  if (!act.length) return out;
  for (let c = 0; c < CX * CY; c++) {
    let still = 0;
    for (const i of act) if (maps[i * CX * CY + c]! < 8) still++;
    out[c] = still / act.length >= STEADY ? 1 : 0;
  }
  return out;
}

/**
 * A shot's frames [a, b) as a picture: only truly unusable frames ("dark" / "flat" blackout/obstructed frames)
 * become `junk`. Clean screen recordings, slides, and steady/static shots are tagged neutrally (`screen_ui`, `static_shot`)
 * instead of being rejected as junk. Also computes where it moves, the HUD left out.
 */
function pictureOf(read: PictureRead, a: number, b: number, hud: number[]): Pick<IndexShot, "junk" | "moves" | "tags"> {
  if (!read.junk?.length || !read.maps) return {};
  const L = Math.max(1, Math.round(LAG_S * read.fps));
  const codes: string[] = [];
  const uiFlags: boolean[] = [];
  const lags: number[] = [];
  const cols = new Array<number>(CX).fill(0);
  const rows = new Array<number>(CY).fill(0);
  for (let i = a; i < Math.max(a + 1, b) && i < read.junk.length; i += L) {
    codes.push(read.junk[i]!);
    uiFlags.push(!!read.ui?.[i] || read.junk[i] === "ui");
    if (i < L) continue;
    lags.push(read.lag[i]!);
    for (let c = 0; c < CX * CY; c++) {
      if (hud[c]) continue;
      const v = read.maps[i * CX * CY + c]!;
      cols[c % CX] += v;
      rows[Math.floor(c / CX)] += v;
    }
  }
  const bad = codes.filter((c) => c === "dark" || c === "flat");
  const junk = codes.length && bad.length / codes.length >= JUNK_SHARE ? bad.sort((x, y) => bad.filter((z) => z === y).length - bad.filter((z) => z === x).length)[0] : "";
  const tags: string[] = [];
  if (!junk) {
    if (uiFlags.length && uiFlags.filter(Boolean).length / uiFlags.length >= JUNK_SHARE) tags.push("screen_ui");
    if (lags.length && median(lags) < STILL / 255) tags.push("static_shot");
  }
  const tot = cols.reduce((x, y) => x + y, 0);
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return {
    ...(junk ? { junk } : {}),
    ...(tags.length ? { tags } : {}),
    ...(tot > 0 ? { moves: { cols: cols.map((x) => r3(x / tot)), rows: rows.map((x) => r3(x / tot)) } } : {}),
  };
}

/** Tiles a sheet: COLS across, up to ROWS down, one frame (the middle) per shot */
export const COLS = 4;
export const ROWS = 4;

/**
 * The shot descriptions' sheet (stretchSheet), as measured to pass on 2026-11-15 (tasks/flywheel stage 1.0, "format D"):
 * each tile is one stretch as three frames side by side (its start and end STRETCH_INSET_S inside it, so a cut's
 * neighbour never shows, and its middle), each frame FRAME_W × FRAME_H (turned for a portrait source) on an 8 px white
 * border; SHEET_STRETCHES tiles a sheet, STRETCH_COLS across (a landscape sheet is 1584 × 1216, which an AI reads at
 * about its own size). One middle frame a stretch (COLS × ROWS, contactSheet) told fewer dull stretches from action
 * ones: 81% and 84%, where this scored 97% and 95%.
 */
export const STRETCH_FRAMES = 3;
export const STRETCH_INSET_S = 0.25;
export const FRAME_W = 256;
export const FRAME_H = 144;
export const SHEET_STRETCHES = 16;
export const STRETCH_COLS = { landscape: 2, portrait: 3 } as const;

/** The frames a stretch's tile shows: its start and end a little inside it, and its middle; inside 0..duration. */
export function stretchTimes(s: { a: number; b: number }, duration: number): number[] {
  const inset = Math.min(STRETCH_INSET_S, (s.b - s.a) / 4);
  const at = (t: number) => Math.max(0, Math.min(duration > 0.1 ? duration - 0.1 : t, t));
  return [at(s.a + inset), at((s.a + s.b) / 2), at(s.b - inset)];
}

/**
 * A sheet of up to SHEET_STRETCHES stretches of `src` (stretchTimes each, STRETCH_FRAMES side by side a tile), tiles in
 * reading order, written as a JPEG to `out`. Made a row at a time like contactSheet: a few seeks per ffmpeg run, one
 * thread each, the runs short so other work gets the ffmpeg slot in between.
 */
export async function stretchSheet(src: string, stretches: { a: number; b: number }[], duration: number, landscape: boolean, out: string): Promise<void> {
  const [w, h] = landscape ? [FRAME_W, FRAME_H] : [FRAME_H, FRAME_W];
  const cols = landscape ? STRETCH_COLS.landscape : STRETCH_COLS.portrait;
  const cell = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w + 8}:${h + 8}:(ow-iw)/2:(oh-ih)/2:white,setsar=1`;
  const across = cols * STRETCH_FRAMES;
  const rows: string[] = [];
  try {
    for (let r = 0; r * cols < stretches.length; r++) {
      const these = stretches.slice(r * cols, (r + 1) * cols).flatMap((s) => stretchTimes(s, duration));
      const args = these.flatMap((t) => ["-threads", "1", "-ss", t.toFixed(3), "-i", src]);
      const blanks = across - these.length;
      const graph =
        these.map((_, j) => `[${j}:v:0]${cell}[f${j}]`).join(";") +
        (blanks ? `;color=white:s=${w + 8}x${h + 8}:d=1,split=${blanks}${Array.from({ length: blanks }, (_, k) => `[b${k}]`).join("")}` : "") +
        ";" +
        [...these.map((_, j) => `[f${j}]`), ...Array.from({ length: blanks }, (_, k) => `[b${k}]`)].join("") +
        `hstack=inputs=${across}`;
      const row = `${out}.${r}.png`;
      await ffmpegTo(row, [...args, "-filter_complex", graph, "-frames:v", "1"]);
      rows.push(row);
    }
    const stack = rows.length > 1 ? ["-filter_complex", `vstack=inputs=${rows.length}`] : [];
    await ffmpegTo(out, [...rows.flatMap((p) => ["-i", p]), ...stack, "-frames:v", "1", "-q:v", "4"]);
  } finally {
    await Promise.all(rows.map((p) => rm(p, { force: true })));
  }
}

export const SEQUENTIAL_MIN_FRAMES = 24;
export const SEQUENTIAL_MAX_GAP_S = 15;

/**
 * True when single-pass sequential decoding beats per-frame seeking:
 * requires at least `SEQUENTIAL_MIN_FRAMES` requested frames and average spacing <= `SEQUENTIAL_MAX_GAP_S` seconds
 * (sparse requests on long recordings keep fast keyframe seeking).
 */
export function shouldUseSequentialDecode(stretchCount: number, duration: number): boolean {
  const totalFrames = stretchCount * STRETCH_FRAMES;
  if (totalFrames < SEQUENTIAL_MIN_FRAMES) return false;
  if (!Number.isFinite(duration) || duration <= 0) return true;
  return duration / totalFrames <= SEQUENTIAL_MAX_GAP_S;
}

function sumBalanced(terms: string[]): string {
  if (!terms.length) return "0";
  let cur = terms;
  while (cur.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < cur.length; i += 2) {
      next.push(i + 1 < cur.length ? `(${cur[i]}+${cur[i + 1]})` : cur[i]!);
    }
    cur = next;
  }
  return cur[0]!;
}

/** Builds a balanced ffmpeg `select` expression selecting the first decoded frame at or after each sorted timestamp. */
function buildSelectExpr(sortedTargets: readonly number[]): string {
  const terms = sortedTargets.map((t) => {
    const s = t.toFixed(3);
    return t <= 0.001 ? "isnan(prev_t)" : `(gte(t,${s})*(isnan(prev_t)+lt(prev_t,${s})))`;
  });
  return sumBalanced(terms);
}

const SEQUENTIAL_DECODE_TIMEOUT_MS = 10 * 60_000;
const SHOWINFO_PTS_RE = /\bpts_time:(-?[0-9]+(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?)\b/i;

/** Extracts `pts_time` (including scientific notation and negative PTS) from an ffmpeg `showinfo` log line. */
export function parseShowinfoPtsLine(line: string): number | null {
  if (!line.includes("showinfo")) return null;
  const m = SHOWINFO_PTS_RE.exec(line);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** Extracts selected frames in a single sequential ffmpeg pass and parses each output frame's PTS from `showinfo`. */
async function decodeSelectedSequential(src: string, filterScript: string, outPattern: string): Promise<number[]> {
  const pts: number[] = [];
  let buf = "";
  const scan = (chunk: string) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const t = parseShowinfoPtsLine(line);
      if (t !== null) pts.push(t);
    }
  };
  const signal = jobSignal();
  const decode = (filterOption: string) => runMediaTool(
    [
      "-hide_banner", "-loglevel", "info", "-nostdin", "-y",
      "-threads", "2",
      "-i", src,
      "-an", "-sn", "-dn",
      "-fps_mode", "vfr",
      filterOption, filterScript,
      outPattern,
    ],
    {
      soon: false,
      timeoutMs: SEQUENTIAL_DECODE_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
      maxStderrBytes: 4000,
      onStderrChunk: scan,
    },
  );
  // FFmpeg 6.1 only takes -filter_script:v, which FFmpeg 9 removed. Retry only a rejected option.
  let res = await decode("-/filter:v");
  if (res.code !== 0 && !res.aborted && !res.timedOut && res.stderr.includes("Unrecognized option '/filter:v'")) {
    buf = "";
    res = await decode("-filter_script:v");
  }
  if (buf) scan("\n");
  if (res.aborted) {
    throw Object.assign(new Error("ffmpeg sequential decode aborted"), {
      name: "AbortError",
      ...(signal?.reason !== undefined ? { cause: signal.reason } : {}),
    });
  }
  if (res.timedOut) throw new Error(`ffmpeg sequential decode timed out after ${SEQUENTIAL_DECODE_TIMEOUT_MS}ms`);
  if (res.code !== 0) throw new Error(res.stderr.trim() || `ffmpeg exited ${res.code}`);
  return pts;
}

export function closestExtractedFrame(extracted: readonly { file: string; pts: number }[], target: number): string {
  let lo = 0;
  let hi = extracted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (extracted[mid]!.pts < target) lo = mid + 1;
    else hi = mid;
  }
  const cand = extracted[lo]!;
  if (lo > 0) {
    const prev = extracted[lo - 1]!;
    if (Math.abs(prev.pts - target) < Math.abs(cand.pts - target)) return prev.file;
  }
  return cand.file;
}

/**
 * Generates all stretch sheets (`outs[k]` for chunk `k` of up to `SHEET_STRETCHES` stretches) in a single sequential
 * decode pass over `src`, matching `stretchSheet`'s exact tile count, cell dimensions, white padding, and JPEG quality.
 */
export async function stretchSheetsSequential(
  src: string,
  stretches: readonly { a: number; b: number }[],
  duration: number,
  landscape: boolean,
  outs: readonly string[],
): Promise<void> {
  if (!stretches.length || !outs.length) return;
  const [w, h] = landscape ? [FRAME_W, FRAME_H] : [FRAME_H, FRAME_W];
  const cols = landscape ? STRETCH_COLS.landscape : STRETCH_COLS.portrait;
  const across = cols * STRETCH_FRAMES;
  const cell = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w + 8}:${h + 8}:(ow-iw)/2:(oh-ih)/2:white,setsar=1`;

  const allTimes = stretches.flatMap((s) => stretchTimes(s, duration));
  const sorted = [...allTimes].sort((a, b) => a - b);
  const targets: number[] = [];
  for (const t of sorted) {
    if (!targets.length || t - targets.at(-1)! >= 0.001) targets.push(t);
  }

  const workDir = path.join(path.dirname(outs[0]!), `.seq-${randomUUID()}`);
  const framesDir = path.join(workDir, "frames");
  const filterFile = path.join(workDir, "filter.txt");
  await mkdir(framesDir, { recursive: true });
  try {
    const selectExpr = buildSelectExpr(targets);
    await writeFile(filterFile, `select='${selectExpr}',${cell},showinfo`);
    const ptsList = await decodeSelectedSequential(src, filterFile, path.join(framesDir, "f_%06d.png"));
    const frameFiles = (await readdir(framesDir))
      .filter((n) => n.endsWith(".png"))
      .sort()
      .map((n) => path.join(framesDir, n));
    if (!frameFiles.length) throw new Error("Sequential decode produced no frames");
    if (ptsList.length !== frameFiles.length) {
      throw new Error(`Sequential decode PTS count mismatch: parsed ${ptsList.length} timestamps for ${frameFiles.length} frames`);
    }

    const extracted = frameFiles.map((file, idx) => ({
      file,
      pts: ptsList[idx]!,
    }));

    for (let s = 0; s < outs.length; s++) {
      const these = stretches.slice(s * SHEET_STRETCHES, (s + 1) * SHEET_STRETCHES);
      if (!these.length) continue;
      const sheetTimes = these.flatMap((st) => stretchTimes(st, duration));
      const sheetRows = Math.ceil(these.length / cols);
      const sheetDir = path.join(workDir, `sheet-${s}`);
      await mkdir(sheetDir, { recursive: true });
      for (let i = 0; i < sheetTimes.length; i++) {
        const picked = closestExtractedFrame(extracted, sheetTimes[i]!);
        const dest = path.join(sheetDir, `t_${String(i + 1).padStart(6, "0")}.png`);
        await link(picked, dest).catch(() => copyFile(picked, dest));
      }
      await ffmpegTo(outs[s]!, [
        "-framerate", "1",
        "-i", path.join(sheetDir, "t_%06d.png"),
        "-vf", `tile=${across}x${sheetRows}:color=white`,
        "-frames:v", "1",
        "-q:v", "4",
      ]);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * A contact sheet of `src` at `times`, COLS across in reading order, written as a JPEG to `out`. Frames are taken a
 * row at a time (a few seeks per ffmpeg run, one thread each), so a 4K source never holds many decoders at once.
 */
export async function contactSheet(src: string, times: number[], landscape: boolean, out: string): Promise<void> {
  const [w, h] = landscape ? [256, 144] : [144, 256];
  const cell = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w + 8}:${h + 8}:(ow-iw)/2:(oh-ih)/2:white,setsar=1`;
  const rows: string[] = [];
  try {
    for (let r = 0; r * COLS < times.length; r++) {
      const these = times.slice(r * COLS, (r + 1) * COLS);
      const args = these.flatMap((t) => ["-threads", "1", "-ss", t.toFixed(3), "-i", src]);
      // a short row is padded with blank cells so every row is as wide
      const blanks = COLS - these.length;
      const graph =
        these.map((_, j) => `[${j}:v:0]${cell}[f${j}]`).join(";") +
        (blanks ? `;color=white:s=${w + 8}x${h + 8}:d=1,split=${blanks}${Array.from({ length: blanks }, (_, k) => `[b${k}]`).join("")}` : "") +
        ";" +
        [...these.map((_, j) => `[f${j}]`), ...Array.from({ length: blanks }, (_, k) => `[b${k}]`)].join("") +
        `hstack=inputs=${COLS}`;
      const row = `${out}.${r}.png`;
      await ffmpegTo(row, [...args, "-filter_complex", graph, "-frames:v", "1"]);
      rows.push(row);
    }
    const stack = rows.length > 1 ? ["-filter_complex", `vstack=inputs=${rows.length}`] : [];
    await ffmpegTo(out, [...rows.flatMap((p) => ["-i", p]), ...stack, "-frames:v", "1", "-q:v", "4"]);
  } finally {
    await Promise.all(rows.map((p) => rm(p, { force: true })));
  }
}

export const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export interface Looked {
  shots: Record<string, string>;
  story?: string;
}

/** The answer: a few words per shot number, and the story when asked. */
export function parseLooked(text: string): Looked {
  const o = parseJsonObject(text);
  const shots: Record<string, string> = {};
  if (o.shots && typeof o.shots === "object")
    for (const [k, v] of Object.entries(o.shots as Record<string, unknown>)) if (typeof v === "string" && v.trim()) shots[String(parseInt(k, 10))] = v.trim().slice(0, 200);
  const story = typeof o.story === "string" && o.story.trim() ? o.story.trim().slice(0, 3000) : undefined;
  if (!Object.keys(shots).length && !story) throw new Error("The AI described no shot");
  return { shots, ...(story ? { story } : {}) };
}

export const RULE = 'Never say who anyone is: no names, no guessed ages, no identities; "a person" or "people" is enough.';

/**
 * The look at contact sheets. `rated` (the Media Library's shot descriptions, shots.ts): each shot also gets how much
 * happens in it, whether its subject is easy to see and a few tags (RATE_RUBRIC), answered as a list. Unrated, the
 * prompt is the AI Editor's as it always was.
 */
export function lookPrompt(lines: string[], story: boolean, workspace = "", rated = false): { system: string; user: string } {
  const shape = rated ? '{"shots": [{"n": 1, "text": "a few words", "action": 0, "clear": true, "tags": ["…"]}, …]}' : '{"shots": {"1": "a few words", "2": "…"}}';
  return {
    system:
      "You look at contact sheets of footage for a video editor, so it can pick shots without watching them. For each numbered " +
      "shot say in a few words what is seen: the subject, the action, the setting and the kind of shot (wide, close, screen, text). " +
      // a rated look's action 0 + clear: false marks unusable frames; the unrated look marks truly unusable frames with "junk:"
      (rated
        ? `${RATE_RUBRIC} `
        : 'Reserve "junk:" strictly for unusable footage — lens cap, pocket, dark blackout, severe unreadable blur, or accidental floor/obstructed-lens frames ("junk: dark", "junk: blur", "junk: floor", "junk: obstructed"). Never mark screen recordings, desktops, slides, code, app UIs, or steady static shots as junk; describe them plainly instead. ') +
      `${RULE} Answer with JSON only.`,
    user: [
      ...(workspace
        ? [`The workspace the footage is for. Use it to name what is seen (the product, the game, its places and features) when the pictures show it; never add what they don't show:\n${workspace}`]
        : []),
      ...lines,
      story
        ? `Answer as ${shape.slice(0, -1)}, "story": "what happens across all of the footage, in order, told from the pictures alone, in a few sentences"}`
        : `Answer as ${shape}`,
    ].join("\n\n"),
  };
}

/**
 * How a rated look scores each shot (lookPrompt `rated`): action 0..5, clear boolean, and up to three tags.
 * Reserves `action: 0, clear: false` strictly for unusable camera-handling / lens-cap / pocket / blackout /
 * severe-blur / floor footage, and describes clean screen recordings, slides, and steady shots neutrally.
 */
export const RATE_RUBRIC =
  "For each shot also give action from 0 to 5: 0 static/minimal movement, 5 a peak of motion; clear: the main subject " +
  "is easy to see; and up to three tags, free words. " +
  "Treat clean screen recordings, desktop UIs, slides, and steady/static shots as valid footage (clear: true, tagged neutrally e.g. screen_ui or static_shot), never as junk. " +
  "Camera handling, putting the camera away, lens cap, pocket, dark blackout, severe unreadable blur, aiming at the floor, ceiling, or an obstructed lens, and accidental " +
  'start-stop frames must be rated action: 0, clear: false and described plainly (e.g. "camera pointed at floor, putting camera away"). ' +
  "Note shot framing/scale (wide, medium, close-up, detail) and any visible camera move or framing flow across the frames (e.g. pulling out, pushing in, panning, close → wide) naturally in the short description or tags.";

export interface RatedLine {
  text: string;
  action: number;
  clear: boolean;
  tags: string[];
}

/**
 * A rated look's answer: each numbered shot's line, cut to the caps (STRETCH_TEXT_MAX, STRETCH_TAGS), from the list the
 * prompt asks for (or an object by number). Throws when no shot has one; `lenient`: none is an empty answer.
 */
export function parseRated(text: string, lenient = false): Record<string, RatedLine> {
  const out: Record<string, RatedLine> = {};
  let o: Record<string, unknown> = {};
  try {
    o = parseJsonObject(text);
  } catch (e) {
    if (!lenient) throw e;
  }
  const entries: [unknown, unknown][] = Array.isArray(o.shots)
    ? o.shots.map((v) => [(v as { n?: unknown } | null)?.n, v])
    : o.shots && typeof o.shots === "object"
      ? Object.entries(o.shots as Record<string, unknown>)
      : [];
  for (const [k, v] of entries) {
    const n = typeof k === "number" ? k : parseInt(String(k), 10);
    const line = ratedLine(v);
    if (line && Number.isSafeInteger(n) && n > 0) out[String(n)] = line;
  }
  if (!lenient && !Object.keys(out).length) throw new Error("The AI described no shot");
  return out;
}

/** One line checked: text trimmed and capped, action a whole 0..5, tags lowercase and capped; null without text. */
export function ratedLine(v: unknown): RatedLine | null {
  const r = (typeof v === "string" ? { text: v } : v) as Record<string, unknown> | null;
  const text = typeof r?.text === "string" ? r.text.trim().replace(/\s+/g, " ").slice(0, STRETCH_TEXT_MAX) : "";
  if (!text) return null;
  const n = Number(r!.action);
  const tags = Array.isArray(r!.tags)
    ? [...new Set(r!.tags.filter((t): t is string => typeof t === "string").map((t) => t.trim().toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, STRETCH_TAGS)
    : [];
  return { text, action: Number.isFinite(n) ? Math.max(0, Math.min(5, Math.round(n))) : 0, clear: r!.clear === true, tags };
}

/**
 * Bits two picture hashes may differ in and still show the same picture (64-bit difference hashes). Measured on real
 * gameplay with a fixed camera: the same standing scene 0-3 bits apart, different moments of one fight 3-14 (mostly
 * 6-11), different files 18-25. At 10 a cut could take only about two stretches of a 25-second fight.
 * ponytail: the hash covers the whole frame, the HUD included, so moments that look alike stay apart only by this
 * threshold; hash the picture without the HUD (look.ts hudOf) if repeats get through.
 */
export const SAME_PICTURE_BITS = 4;

/**
 * Whether two 64-bit picture hashes (16 hex digits, the difference hash of a frame's 9×8 grey: each bit says whether a
 * pixel is brighter than its right-hand neighbour) show the same picture: the one check a cut gets mechanically, that
 * a picture is shown once (tasks/flywheel/PLAN.md D9). An empty or malformed hash is never the same as anything.
 */
export function samePicture(a: string, b: string, maxBits = SAME_PICTURE_BITS): boolean {
  if (!/^[0-9a-f]{16}$/i.test(a) || !/^[0-9a-f]{16}$/i.test(b)) return false;
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let bits = 0;
  while (x) (bits += Number(x & 1n)), (x >>= 1n);
  return bits <= maxBits;
}

/** The difference hash of one 9×8 grey frame (72 bytes, row by row), as 16 hex digits: what samePicture compares. */
export function pictureHash(gray9x8: Uint8Array): string {
  if (gray9x8.length < 72) throw new Error("A picture hash needs a 9×8 grey frame");
  let h = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) h = (h << 1n) | (gray9x8[y * 9 + x]! > gray9x8[y * 9 + x + 1]! ? 1n : 0n);
  return h.toString(16).padStart(16, "0");
}
