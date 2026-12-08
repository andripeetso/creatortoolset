import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { InferenceSession } from "onnxruntime-node";
import { ffmpegCommand } from "../ffmpeg-runtime";
import { hfApp, OWN_COPY } from "../hfproxy";
import { deviceTranscribes, modelsDir } from "../lib/device-transcribe";
import { env } from "../lib/env";
import { ffmpegSlot } from "../library/media/run";

/**
 * The speaker's eye line, found on this computer: a small face model (YuNet, MIT, 232 KB) looks at a few frames of a
 * source and gives the height of the eyes as a fraction of the picture's. Only where the server transcribes by itself
 * (deviceTranscribes: one person's own computer, never a hosted server); nothing is sent anywhere. Found once per
 * source version and kept. A line the person set wins over it, and a source with none found keeps DEFAULT_EYELINE.
 */

export const YUNET = {
  url: "/opencv/face_detection_yunet/resolve/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310/face_detection_yunet_2023mar.onnx",
  sha256: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
};
export const SIZE = 640;
const STRIDES = [8, 16, 32];
const MIN_SCORE = 0.6;
/** Where along the clip the frames are taken. */
const AT = [0.2, 0.5, 0.8];
/** A found line outside this band is not a speaker's eyes in a talking-head shot: the default stays. */
export const SANE: [number, number] = [0.15, 0.6];

export const saneEyeline = (y: number | null | undefined): number | null => (typeof y === "number" && y >= SANE[0] && y <= SANE[1] ? y : null);

/** A face YuNet found, in canvas px: its box (corner, size), score and five points: right eye, left eye, nose, mouth's right and left corners. */
export interface FoundFace {
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
  /** [x, y] × 5 */
  kps: number[];
}

/**
 * Every face in one frame, in canvas px, from YuNet's outputs (OpenCV's FaceDetectorYN decode): per stride, a score
 * sqrt(cls × obj), a box and five points, the eyes first. Overlapping finds of one face are kept once (the best).
 */
export function facesOf(out: Record<string, { data: unknown }>): FoundFace[] {
  const all: FoundFace[] = [];
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  for (const s of STRIDES) {
    const cols = SIZE / s;
    const cls = out[`cls_${s}`]!.data as Float32Array;
    const obj = out[`obj_${s}`]!.data as Float32Array;
    const box = out[`bbox_${s}`]!.data as Float32Array;
    const kps = out[`kps_${s}`]!.data as Float32Array;
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(clamp(cls[i]!) * clamp(obj[i]!));
      if (score < MIN_SCORE) continue;
      const [c, r] = [i % cols, Math.floor(i / cols)];
      const [cx, cy] = [(c + box[i * 4]!) * s, (r + box[i * 4 + 1]!) * s];
      const [w, h] = [Math.exp(box[i * 4 + 2]!) * s, Math.exp(box[i * 4 + 3]!) * s];
      const pts: number[] = [];
      for (let k = 0; k < 5; k++) pts.push((kps[i * 10 + 2 * k]! + c) * s, (kps[i * 10 + 2 * k + 1]! + r) * s);
      all.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, kps: pts });
    }
  }
  const iou = (a: FoundFace, b: FoundFace) => {
    const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    return (ix * iy) / (a.w * a.h + b.w * b.h - ix * iy);
  };
  const kept: FoundFace[] = [];
  for (const f of all.sort((a, b) => b.score - a.score)) if (kept.every((k) => iou(k, f) < 0.3)) kept.push(f);
  return kept;
}

/** The eyes' height in the biggest face of one frame, in canvas px. */
export function eyesOf(out: Record<string, { data: unknown }>): number | null {
  const big = facesOf(out).sort((a, b) => b.w * b.h - a.w * a.h)[0];
  return big ? (big.kps[1]! + big.kps[3]!) / 2 : null;
}

/**
 * The face model that tells people apart (SFace, OpenCV's, Apache-2.0, 37 MB): 128 numbers per face, two faces of one
 * person close together (speakers.ts keeps one person's number across camera cuts with it).
 */
export const SFACE = {
  url: "/opencv/face_recognition_sface/resolve/3d7082438a6e4551e840c9b2bb60b71e8da4b524/face_recognition_sface_2021dec.onnx",
  sha256: "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
};
type ModelSpec = typeof YUNET;

const modelFile = (m: ModelSpec) => {
  const [org, repo] = m.url.split("/").filter(Boolean);
  return path.join(modelsDir(), org!, repo!, path.basename(m.url));
};
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A model's bytes: kept with the person's data, fetched once through the server's model route (its mirror fallback). */
export async function modelBytes(m: ModelSpec): Promise<Uint8Array> {
  const file = modelFile(m);
  const kept = await readFile(file).catch(() => null);
  if (kept && sha(kept) === m.sha256) return kept;
  const r = await hfApp.request(m.url, { headers: { [OWN_COPY]: "1" } });
  if (!r.ok) throw new Error(`The model ${path.basename(m.url)} could not be fetched (${r.status})`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (sha(bytes) !== m.sha256) throw new Error(`The model ${path.basename(m.url)}'s checksum does not match`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.part`, bytes);
  await rename(`${file}.part`, file);
  return bytes;
}

/** Idle window before loaded ONNX face models are released back to memory (10 minutes). */
export const EYELINE_IDLE_MS = 10 * 60 * 1000;

export interface PoolSession {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run(...args: any[]): Promise<any>;
  release(): Promise<void>;
}

interface SessionEntry<T extends PoolSession> {
  promise: Promise<T>;
  session?: T;
  inFlight: number;
  released: boolean;
  disposed: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Caches loaded ONNX sessions by model URL and releases them after `idleMs` of inactivity via an `.unref()` timer.
 * In-flight `run()` calls finish before the underlying session is released, and subsequent calls reload transparently.
 */
export function createModelPool<T extends PoolSession>(
  load: (m: ModelSpec) => Promise<T>,
  idleMs = EYELINE_IDLE_MS,
) {
  const entries = new Map<string, SessionEntry<T>>();

  const dispose = async (entry: SessionEntry<T>): Promise<void> => {
    if (entry.disposed) return;
    entry.disposed = true;
    const raw = entry.session ?? (await entry.promise.catch(() => undefined));
    await Promise.resolve(raw?.release?.()).catch(() => {});
  };

  const arm = (url: string, entry: SessionEntry<T>) => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    if (entry.released || entry.inFlight > 0 || idleMs <= 0) return;
    entry.timer = setTimeout(() => {
      void releaseEntry(url, entry);
    }, idleMs);
    entry.timer.unref?.();
  };

  const releaseEntry = async (url: string, entry: SessionEntry<T>): Promise<void> => {
    if (entries.get(url) === entry) entries.delete(url);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.released = true;
    if (entry.inFlight === 0) await dispose(entry);
  };

  const acquire = async (m: ModelSpec): Promise<{ entry: SessionEntry<T>; raw: T }> => {
    let entry = entries.get(m.url);
    if (!entry) {
      const promise = load(m);
      entry = { promise, inFlight: 0, released: false, disposed: false };
      entries.set(m.url, entry);
      const created = entry;
      promise.then(
        (s) => {
          created.session = s;
        },
        () => {
          if (entries.get(m.url) === created) entries.delete(m.url);
        },
      );
    }
    const raw = await entry.promise;
    if (entry.released) return acquire(m);
    return { entry, raw };
  };

  const wrap = (m: ModelSpec, initialEntry: SessionEntry<T>, initialRaw: T): T => {
    let current = initialEntry;
    let currentRaw = initialRaw;
    return new Proxy(initialRaw, {
      get(_target, prop) {
        if (prop === "run") {
          return async (...args: unknown[]) => {
            if (current.released) {
              const next = await acquire(m);
              current = next.entry;
              currentRaw = next.raw;
            }
            const active = current;
            const raw = currentRaw;
            if (active.timer) clearTimeout(active.timer);
            active.timer = undefined;
            active.inFlight++;
            try {
              return await raw.run(...args);
            } finally {
              active.inFlight--;
              if (active.released && active.inFlight === 0) void dispose(active);
              else if (active.inFlight === 0) arm(m.url, active);
            }
          };
        }
        const value = Reflect.get(currentRaw, prop, currentRaw);
        return typeof value === "function" ? value.bind(currentRaw) : value;
      },
    });
  };

  const get = async (m: ModelSpec): Promise<T> => {
    const { entry, raw } = await acquire(m);
    arm(m.url, entry);
    return wrap(m, entry, raw);
  };

  const release = async (): Promise<void> => {
    const current = [...entries.entries()];
    entries.clear();
    await Promise.all(current.map(([url, entry]) => releaseEntry(url, entry)));
  };

  return { get, release, size: () => entries.size };
}

const modelPool = createModelPool<InferenceSession>(async (m) => {
  const ort = await import("onnxruntime-node");
  return ort.InferenceSession.create(await modelBytes(m), { executionProviders: ["cpu"], intraOpNumThreads: 2, interOpNumThreads: 1 });
});

export const faceModel = () => modelPool.get(YUNET);
export const idModel = () => modelPool.get(SFACE);
/** Releases any currently cached YuNet / SFace ONNX sessions; in-flight calls finish first and future calls reload transparently. */
export const releaseEyelineModels = () => modelPool.release();

/** One frame at `t` seconds, upright, fitted into the top-left of a 640×640 black canvas, as BGR 0..255 planes (the model's input). */
function frameAt(src: string, t: number, signal?: AbortSignal): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const vf = `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease,pad=${SIZE}:${SIZE}:0:0:black`;
    const p = spawn(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-nostdin", "-ss", String(t), "-i", src, "-frames:v", "1", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1"], { signal });
    const parts: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d: Buffer) => parts.push(d));
    p.stderr.on("data", (d) => (err = (err + d.toString()).slice(-2000)));
    p.on("error", reject);
    p.on("close", (code) => {
      const px = Buffer.concat(parts);
      if (code !== 0 || px.length !== SIZE * SIZE * 3) return reject(new Error(err.trim() || `ffmpeg exited ${code}`));
      const n = SIZE * SIZE;
      const planes = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) planes[c * n + i] = px[i * 3 + c]!;
      resolve(planes);
    });
  });
}

/**
 * The eye line of the video at `src` (w×h upright, `duration` seconds): the median of the frames where a face is found,
 * or null when none is. Runs in the server's ffmpeg limit.
 */
export function findEyeline(src: string, dims: { w: number; h: number; duration: number }, signal?: AbortSignal): Promise<number | null> {
  return ffmpegSlot(async () => {
    const model = await faceModel();
    const ort = await import("onnxruntime-node");
    const picH = dims.h >= dims.w ? SIZE : (SIZE * dims.h) / dims.w;
    const found: number[] = [];
    for (const f of AT) {
      signal?.throwIfAborted();
      const input = new ort.Tensor("float32", await frameAt(src, dims.duration * f, signal), [1, 3, SIZE, SIZE]);
      const y = eyesOf(await model.run({ input }));
      if (y !== null) found.push(y / picH);
    }
    found.sort((a, b) => a - b);
    return found.length ? found[found.length >> 1]! : null;
  });
}

export const eyelineFile = (versionId: string) => path.join(env.dataDir, "editor", "cache", `${versionId}.eyeline.json`);

/**
 * A version's found eye line, inside the sane band, or null: from the cache, else looked for once and kept (no face
 * is kept too). Never on a server that does not transcribe by itself. A failure (no model, offline, a bad frame) is
 * not kept, so the next analyze looks again, and never stops the edit.
 */
export async function eyelineOf(
  versionId: string,
  src: () => Promise<string>,
  dims: { w: number; h: number; duration: number },
  signal?: AbortSignal,
  find = findEyeline,
): Promise<number | null> {
  const file = eyelineFile(versionId);
  const kept = JSON.parse(await readFile(file, "utf8").catch(() => "null")) as { model: string; y: number | null } | null;
  if (kept?.model === YUNET.sha256) return saneEyeline(kept.y);
  if (!deviceTranscribes()) return null;
  try {
    const y = await find(await src(), dims, signal);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(`${file}.part`, JSON.stringify({ model: YUNET.sha256, y }));
    await rename(`${file}.part`, file);
    return saneEyeline(y);
  } catch (e) {
    if (!signal?.aborted) console.warn("[editor] eye line not found:", e);
    return null;
  }
}
