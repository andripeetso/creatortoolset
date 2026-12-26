import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ffmpegCommand } from "../../ffmpeg-runtime";
import { isThisMachine } from "../../lib/devices";
import { serverKind } from "../../lib/env";
import { ffmpegSlot } from "../../library/media/run";
import { authorizedLocalPath, keep, taskKind, type TaskKind } from "../tasks";

/**
 * Review frames (local-first P3c): the frame a comment is on, its drawing painted in, and the JPEG an AI reads of a
 * comment's reference. A frame is a picture, so processing (D7), even of an uploaded file the server serves for playback:
 * decision 5 keeps only the upload transcode on the server. A computer reads the version's file where it has it (`local`),
 * else downloads the server's copy.
 */
export const REVIEW_FRAME = "review-frame";

export interface Stroke {
  color: string;
  points: [number, number][];
}

export interface FrameInput {
  /** a reference's look (its kind); without it, the frame at `at`, `width` wide, `strokes` painted on */
  look?: "image" | "video";
  at?: number;
  width?: number;
  strokes?: Stroke[];
  /** Report the actual presentation timestamp for source inspections. */
  inspect?: { turn: number };
  /** still image: omit `-ss` seek so ffmpeg decodes the single frame */
  still?: boolean;
  /** server: the file it is cut from (empty for a Mac-local-only clip), and where the JPEG goes */
  src: string;
  out: string;
  /** library clip/version ref for a Mac-local-only clip resolved on a paired computer */
  clipId?: string;
  versionId?: string;
  /** paired computer id holding a Mac-local-only clip */
  device?: string;
  paths?: { src?: string };
  /** the size of the file at `paths.src` (the version's own): another size there is a later render, and the server's plays */
  sizes?: { src?: number };
}

// frames are asked for on public share links: a version keeps this many, the newest
const FRAMES_KEPT = 50;
const FRAME_TIMEOUT_MS = 15_000;
const STILL_EXT = /\.(?:png|jpe?g|webp|heic|bmp|tiff?)$/i;

/** Whether `file` is a still image (by flag or extension) and must be read without `-ss` seeking. */
export function isStillFile(file: string, still?: boolean): boolean {
  return still === true || STILL_EXT.test(path.extname(file));
}

/** A file's length in seconds, 0 when ffprobe cannot say. */
function seconds(file: string, signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) return Promise.resolve(0);
  return new Promise((resolve) => {
    const p = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
    let out = "";
    const kill = setTimeout(() => p.kill("SIGKILL"), 30_000);
    kill.unref?.();
    const onAbort = () => p.kill("SIGKILL");
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = (v: number) => {
      clearTimeout(kill);
      signal?.removeEventListener("abort", onAbort);
      resolve(v);
    };
    p.stdout.on("data", (d) => (out += d.toString()));
    p.on("error", () => done(0));
    p.on("close", () => done(Number(out.trim()) || 0));
  });
}

/** Paint strokes (0–1 points) onto an RGBA frame, about as thick as the page draws them. */
export function paintStrokes(rgba: Buffer, w: number, h: number, strokes: Stroke[]): void {
  const r = Math.max(2, Math.round(w / 200));
  const dot = (cx: number, cy: number, rgb: number[]) => {
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(h - 1, Math.ceil(cy + r)); y++) {
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(w - 1, Math.ceil(cx + r)); x++) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) rgba.set([...rgb, 255], (y * w + x) * 4);
      }
    }
  };
  for (const s of strokes) {
    const rgb = [1, 3, 5].map((i) => parseInt(s.color.slice(i, i + 2), 16));
    const pts = s.points.map(([x, y]) => [x * (w - 1), y * (h - 1)]);
    pts.forEach(([x, y], i) => {
      const [px, py] = pts[i - 1] ?? [x, y];
      const steps = Math.max(1, Math.ceil(Math.hypot(x - px, y - py) / (r / 2)));
      for (let k = 1; k <= steps; k++) dot(px + ((x - px) * k) / steps, py + ((y - py) * k) / steps, rgb);
    });
  }
}

/** ffmpeg with an optional stdin, its stdout as one buffer; bounded by ffmpegSlot, timeout, and AbortSignal. */
function ffmpegPipe(args: string[], input?: Buffer, signal?: AbortSignal, timeoutMs = FRAME_TIMEOUT_MS, stamp?: (seconds: number) => void): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted"));
  return ffmpegSlot(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Aborted"));
          return;
        }
        const p = spawn(ffmpegCommand(), ["-hide_banner", "-loglevel", stamp ? "info" : "error", ...args]);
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
          finish(() => reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`)));
        }, timeoutMs);
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
        p.stdout.on("data", (d: Buffer) => out.push(d));
        p.stderr.on("data", (d) => {
          err = (err + d.toString()).slice(-4000);
          if (stamp) {
            const at = /showinfo[^\n]*\bn:\s*0\s+pts:\s*(-?\d+)\s/.exec(err);
            if (at) {
              stamp(Number(at[1]) / 1_000_000);
              stamp = undefined;
            }
          }
        });
        p.on("error", (e) => finish(() => reject(e)));
        p.on("close", (code) => finish(() => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(err || `ffmpeg ${code}`)))));
        p.stdin.on("error", () => {}); // ffmpeg may exit before reading it all
        p.stdin.end(input);
      }),
    true,
  );
}

// Keep stream timestamps through seeking. A requested time between frames returns the following frame's PTS.
export async function inspectFrame(src: string, opts: { atS?: number; still?: boolean; turn?: number; signal?: AbortSignal; timeoutMs?: number }) {
  const turn = opts.turn;
  const rotation = turn === 90 ? "transpose=1," : turn === 180 ? "hflip,vflip," : turn === 270 ? "transpose=2," : "";
  let at: number | undefined;
  const jpeg = await ffmpegPipe(
    [
      "-copyts",
      "-start_at_zero",
      ...(opts.still ? [] : ["-ss", String(opts.atS ?? 0)]),
      "-i",
      src,
      "-frames:v",
      "1",
      "-vf",
      rotation + "scale=w='min(768,iw)':h='min(768,ih)':force_original_aspect_ratio=decrease,settb=AVTB,showinfo",
      "-q:v",
      "3",
      "-f",
      "image2pipe",
      "-c:v",
      "mjpeg",
      "pipe:1",
    ],
    undefined,
    opts.signal,
    opts.timeoutMs ?? FRAME_TIMEOUT_MS,
    (s) => {
      at = s;
    },
  );
  if (jpeg[0] !== 255 || jpeg[1] !== 216 || at === undefined) throw new Error("No source frame at this time");
  return { jpeg, at };
}

/** The frame at t as a JPEG `width` wide, with a comment's drawing painted on it. */
async function frameJpeg(
  file: string,
  t: number,
  width: number,
  strokes?: Stroke[],
  opts: { still?: boolean; signal?: AbortSignal } = {},
): Promise<Buffer> {
  const still = isStillFile(file, opts.still);
  // decoded (so rotated like the player) and scaled; its height follows from the bytes
  const rgba = await ffmpegPipe(
    [
      ...(still ? [] : ["-ss", String(t)]),
      "-i", file, "-frames:v", "1",
      "-vf", `scale=${width}:-2`, "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
    ],
    undefined,
    opts.signal,
  );
  const height = rgba.length / (width * 4);
  if (!Number.isInteger(height) || height < 1) throw new Error("No frame there");
  if (strokes) paintStrokes(rgba, width, height, strokes);
  return ffmpegPipe(
    [
      "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${width}x${height}`, "-i", "pipe:0",
      "-frames:v", "1", "-q:v", "3", "-f", "image2", "-c:v", "mjpeg", "pipe:1",
    ],
    rgba,
    opts.signal,
  );
}

/** What an AI reads of a reference: a still at most 1568 px, or one that
 *  moves as 9 frames spread across it in a 3×3 sheet. */
async function refLook(file: string, kind: "image" | "video", signal?: AbortSignal): Promise<Buffer> {
  const fit = (px: number) => `scale=w='min(${px},iw)':h='min(${px},ih)':force_original_aspect_ratio=decrease`;
  const duration = kind === "video" ? await seconds(file, signal) : 0;
  const vf = kind === "image" ? fit(1568) : `fps=${duration > 0 ? 9 / duration : 1},${fit(512)},tile=3x3`;
  return ffmpegPipe(["-i", file, "-vf", vf, "-frames:v", "1", "-q:v", "3", "-c:v", "mjpeg", "-f", "image2", "pipe:1"], undefined, signal);
}

const sourceAccess: Pick<TaskKind<FrameInput>, "serve" | "canRunOnServer" | "can"> = {
  serve: (t, name) => {
    if (name !== "src") return undefined;
    const inp = t.input as FrameInput;
    if (inp.src) return inp.src;
    if (serverKind() === "mac" && (!inp.device || isThisMachine(inp.device)) && inp.paths?.src) {
      return authorizedLocalPath(inp.paths.src, t.actor, { requireExists: true });
    }
    return undefined;
  },
  canRunOnServer: (t) =>
    Boolean(t.input.src) ||
    (serverKind() === "mac" &&
      (t.input.device
        ? isThisMachine(t.input.device)
        : !t.input.paths?.src || Boolean(authorizedLocalPath(t.input.paths.src, t.actor, { requireExists: true })))),
  can: (d, t) => !!t.input.src || (t.input.device ? d.id === t.input.device : !!(t.input.paths?.src || t.input.versionId || t.input.clipId)),
};

// Use a distinct kind so a computer running an older worker never substitutes a still for an audition.
export const REVIEW_AUDIO = "review-audio";
export type AuditionInput = FrameInput & { at: number; duration: number };
taskKind<AuditionInput, null>(REVIEW_AUDIO, {
  ...sourceAccess,
  async run(input, ctx) {
    const src = await ctx.file("src");
    const bytes = await ffmpegPipe([
      "-ss", String(input.at), "-i", src, "-t", String(input.duration), "-map", "0:a:0",
      "-ac", "2", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "160k", "-id3v2_version", "0", "-f", "mp3", "pipe:1",
    ], undefined, ctx.signal);
    if (!bytes.length) throw new Error("No audio in this range.");
    await writeFile(path.join(ctx.dir, "out.mp3"), bytes);
    return { result: null, files: ["out.mp3"] };
  },
  async apply(t, _result, files) {
    if (files["out.mp3"]) await keep(files["out.mp3"], t.input.out);
  },
});

taskKind<FrameInput, null | { at: number }>(REVIEW_FRAME, {
  ...sourceAccess,
  async run(input, ctx) {
    const src = await ctx.file("src");
    if (input.inspect) {
      const { jpeg, at } = await inspectFrame(src,{atS:input.at,turn:input.inspect.turn,still:input.still,signal:ctx.signal});
      await writeFile(path.join(ctx.dir, "out.jpg"), jpeg);
      return { result: { at }, files: ["out.jpg"] };
    }
    const jpeg = input.look
      ? await refLook(src, input.look, ctx.signal)
      : await frameJpeg(src, input.at ?? 0, input.width ?? 540, input.strokes, { still: input.still, signal: ctx.signal });
    await writeFile(path.join(ctx.dir, "out.jpg"), jpeg);
    return { result: null, files: ["out.jpg"] };
  },
  async apply(t, _r, files) {
    // its version or reference went meanwhile: nothing to file it beside (Mac-local clips have no server src)
    if ((t.input.src && !existsSync(t.input.src)) || !files["out.jpg"]) return;
    await keep(files["out.jpg"], t.input.out);
    if (t.input.inspect && _r && Number.isFinite(_r.at)) await writeFile(t.input.out + ".time", String(_r.at));
    if (t.input.look) return;
    const dir = path.dirname(t.input.out);
    const all = await readdir(dir);
    if (all.length > FRAMES_KEPT) {
      for (const f of all) if (f !== path.basename(t.input.out)) await rm(path.join(dir, f), { force: true });
    }
  },
});

/** Review upload proxy transcode offloaded to a paired computer when mayRunHere places it there. */
export const REVIEW_TRANSCODE = "review-transcode";

export interface TranscodeInput {
  assetId: string;
  version: number;
  src: string;
  out: string;
  duration: number;
  fps: number;
}

const TRANSCODE_IDLE_TIMEOUT_MS = 5 * 60_000;
const TRANSCODE_HARD_TIMEOUT_MS = 2 * 60 * 60_000;
const TRANSCODE_KILL_GRACE_MS = 1500;

/** Sends SIGTERM and escalates to SIGKILL after `graceMs` unless the child exits first. */
export function terminateChild(
  p: {
    readonly exitCode: number | null;
    readonly signalCode: NodeJS.Signals | null;
    kill(signal?: NodeJS.Signals | number): boolean;
    once(event: "exit" | "close", listener: () => void): unknown;
  },
  graceMs = TRANSCODE_KILL_GRACE_MS,
): void {
  if (p.exitCode !== null || p.signalCode !== null) return;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const clearKill = () => {
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };
  p.once("exit", clearKill);
  p.once("close", clearKill);
  try {
    p.kill("SIGTERM");
    if (p.exitCode === null && p.signalCode === null) {
      killTimer = setTimeout(() => {
        killTimer = null;
        if (p.exitCode === null && p.signalCode === null) {
          try {
            p.kill("SIGKILL");
          } catch {
            /* already exited */
          }
        }
      }, graceMs);
      killTimer.unref?.();
    }
  } catch {
    clearKill();
  }
}

export function transcodeProxy(
  src: string,
  out: string,
  duration: number,
  fps: number,
  onProgress?: (f: number) => void,
  signal?: AbortSignal,
  killGraceMs = TRANSCODE_KILL_GRACE_MS,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted"));
  const gop = String(Math.max(12, Math.round((fps || 30) / 2)));
  return ffmpegSlot(
    () =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Aborted"));
          return;
        }
        const p = spawn(ffmpegCommand(), [
          "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
          "-i", src,
          "-map", "0:v:0?", "-map", "0:a:0?",
          "-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-crf", "21",
          "-g", gop, "-keyint_min", gop, "-sc_threshold", "0",
          "-vf", "scale='if(gt(iw,ih),min(1920,iw),-2)':'if(gt(iw,ih),-2,min(1920,ih))',format=yuv420p",
          "-c:a", "aac", "-b:a", "192k",
          "-movflags", "+faststart",
          "-progress", "pipe:1", "-nostats",
          out,
        ]);
        let err = "";
        let settled = false;
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        let hardTimer: ReturnType<typeof setTimeout> | null = null;

        const clearTimers = () => {
          if (idleTimer) clearTimeout(idleTimer);
          if (hardTimer) clearTimeout(hardTimer);
          idleTimer = hardTimer = null;
        };

        const killChild = (reason: Error) => {
          if (settled) return;
          terminateChild(p, killGraceMs);
          finish(() => reject(reason));
        };

        const resetIdle = () => {
          if (settled) return;
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(
            () => killChild(new Error(`ffmpeg transcode stalled for ${TRANSCODE_IDLE_TIMEOUT_MS}ms`)),
            TRANSCODE_IDLE_TIMEOUT_MS,
          );
          idleTimer.unref?.();
        };

        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimers();
          signal?.removeEventListener("abort", onAbort);
          fn();
        };
        const onAbort = () => killChild(new Error("Aborted"));

        resetIdle();
        hardTimer = setTimeout(
          () => killChild(new Error(`ffmpeg transcode timed out after ${TRANSCODE_HARD_TIMEOUT_MS}ms`)),
          TRANSCODE_HARD_TIMEOUT_MS,
        );
        hardTimer.unref?.();

        signal?.addEventListener("abort", onAbort, { once: true });
        p.stderr.on("data", (d) => {
          resetIdle();
          err = (err + d.toString()).slice(-4000);
        });
        p.stdout.on("data", (d) => {
          resetIdle();
          const m = /out_time_us=(\d+)/.exec(d.toString());
          if (m && duration && onProgress) onProgress(Math.min(1, Number(m[1]) / 1e6 / duration));
        });
        p.on("error", (e) => finish(() => reject(e)));
        p.on("close", (code) => finish(() => (code === 0 ? resolve() : reject(new Error(err.trim() || `ffmpeg exited ${code}`)))));
      }),
    false,
  );
}

taskKind<TranscodeInput, null>(REVIEW_TRANSCODE, {
  serve: (t, name) => (name === "src" ? (t.input as TranscodeInput).src : undefined),
  canRunOnServer: (t) => Boolean(t.input.src),
  can: (_d, t) => Boolean(t.input.src),
  async run(input, ctx) {
    const src = await ctx.file("src");
    const out = path.join(ctx.dir, "proxy.mp4");
    let last = 0;
    await transcodeProxy(
      src,
      out,
      input.duration,
      input.fps,
      (f) => {
        if (Date.now() - last < 1500) return;
        last = Date.now();
        ctx.beat(`Transcoding ${Math.round(f * 100)}%`);
      },
      ctx.signal,
    );
    return { result: null, files: ["proxy.mp4"] };
  },
  async apply(t, _r, files) {
    const { finishReviewTranscode } = await import("../../review");
    await finishReviewTranscode(t.input.assetId, t.input.version, files["proxy.mp4"], t.id);
  },
  failed(t, error) {
    void import("../../review")
      .then((m) => m.failReviewTranscode(t.input.assetId, t.input.version, error, t.id))
      .catch((e) => console.error(`[review] transcode task failure handler ${t.input.assetId}/${t.input.version}:`, e));
  },
});
