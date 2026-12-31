import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { InferenceSession } from "onnxruntime-node";
import { modelBytes } from "../editor/eyeline";
import { modelsDir } from "../lib/device-transcribe";

/**
 * Cuts found by a shot boundary model (TransNetV2, MIT) on a computer whose graphics card runs it, read in the same
 * decode as look.ts readPicture. Measured on 2026-11-16 (docs: TransNetV2 on a graphics card): on labelled clips it finds
 * 90% of real hard cuts where cutsOf finds 53%, and on game footage none of cutsOf's false cuts (muzzle flashes, fast
 * turns, menus). On an RTX 4080 Super it costs 0.2 min per hour of footage and 0.6 GB of the card; on a processor 8-60
 * min, so everywhere else cutsOf stays. A Mac server never runs it here: onnxruntime's CoreML provider runs under half the
 * net and stops the process on the Mac's GPU. The Mac app runs its own Core ML conversion on the Mac's GPU (0.56 min an
 * hour; CutModel.swift) for the files it reads and sends each frame's odds (stretches.ts takeSignal), found here into
 * cuts by cutsFromModel as the server's own.
 * Which way a file's cuts were found is kept with its stretches (asset_versions.cuts_by); a file is read again only
 * when someone asks for its shots again.
 */

/** The ONNX export of TransNetV2 on Hugging Face (MIT), 31 MB, fetched once into the models folder. */
export const TRANSNET = {
  url: "/elya5/transnetv2/resolve/e1cfcb717af91e41ffb84b5fd851505682c576ee/transnetv2.onnx",
  sha256: "c4d54a682bace32f25136ef83ca2c9d403e8f8193775efeb995172a0d95a8e0c",
};
/** What a file's cuts were found by when the model found them (asset_versions.cuts_by; NULL: cutsOf). */
export const CUTS_BY_MODEL = "transnetv2";
/** The model's frames: this small, RGB (ffmpeg's default scale, as upstream reads them) */
export const TW = 48;
export const TH = 27;
const FRAME = TW * TH * 3;
/** It looks at WIN frames at once and answers for the middle NEW (upstream's windowing: PAD on each side) */
const WIN = 100;
const NEW = 50;
const PAD = 25;
/** A frame is in a transition when either of its two outputs (one frame / all frames of a transition) passes this */
const AT = 0.5;
/** Two cuts this close (s) are one, and none this near either end: as look.ts cutsOf */
const MIN_SHOT_S = 0.3;

/**
 * The model on this computer's graphics card for one read, or null where it can't run there fast: only Linux with an
 * NVIDIA card and the CUDA 12 and cuDNN 9 libraries onnxruntime loads. Opened per read and released after it, so the
 * card is free between files (and a process never ends holding it: onnxruntime-node crashes on exit then). A card
 * that can't open it is not asked again until the app restarts. CT_CUT_MODEL=0 keeps cutsOf everywhere.
 */
export async function cutModel(): Promise<InferenceSession | null> {
  if (cannot || process.env.CT_CUT_MODEL === "0" || process.platform !== "linux" || !existsSync("/proc/driver/nvidia/version")) return null;
  try {
    const ort = await import("onnxruntime-node");
    return await ort.InferenceSession.create(await modelBytes(TRANSNET), { executionProviders: ["cuda"] });
  } catch (e) {
    cannot = true;
    console.warn(`[library] the graphics card can't run the cut model, cuts are measured: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}
let cannot = false;

/** The frames where a new shot starts, from the model's per-frame probabilities: one per transition, the frame after
 * its most likely one (a hard cut marks the old shot's last frame). */
export function cutsFromModel(one: ArrayLike<number>, many: ArrayLike<number>, fps: number): number[] {
  const n = one.length;
  const p = (i: number) => Math.max(one[i]!, many[i]!);
  const cuts: number[] = [];
  for (let i = 0; i < n; i++) {
    if (p(i) <= AT) continue;
    let top = i;
    for (; i + 1 < n && p(i + 1) > AT; i++) if (p(i + 1) > p(top)) top = i + 1;
    const at = top + 1;
    if (at < MIN_SHOT_S * fps || n - at < MIN_SHOT_S * fps) continue;
    const last = cuts[cuts.length - 1];
    if (last !== undefined && at - last < MIN_SHOT_S * fps) continue;
    cuts.push(at);
  }
  return cuts;
}

/**
 * Feeds TW×TH RGB frames as they are decoded through the model, a window each NEW frames, one window at a time;
 * `end` pads the last window and gives every frame's two probabilities.
 */
export function modelWindows(session: InferenceSession) {
  const frames: Buffer[] = []; // the frames from `base` on, as many as the next window needs
  let base = 0;
  let n = 0;
  let next = 0; // the next window: its first frame is next*NEW - PAD
  let first: Buffer | undefined;
  const one: number[] = [];
  const many: number[] = [];
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;
  const at = (i: number) => (i < 0 ? first! : frames[Math.min(i, n - 1) - base]!);
  const run = (k: number) => {
    const x = new Float32Array(WIN * FRAME);
    for (let j = 0; j < WIN; j++) {
      const f = at(k * NEW - PAD + j);
      for (let b = 0; b < FRAME; b++) x[j * FRAME + b] = f[b]!;
    }
    chain = chain.then(async () => {
      if (stopped) return;
      const ort = await import("onnxruntime-node");
      if (stopped) return;
      const out = await session.run({ [session.inputNames[0]!]: new ort.Tensor("float32", x, [1, WIN, TH, TW, 3]) });
      if (stopped) return;
      const [a, b] = session.outputNames.map((o) => out[o]!.data as Float32Array);
      for (let j = PAD; j < PAD + NEW; j++) one.push(a![j]!), many.push(b![j]!);
    });
    chain.catch(() => {}); // a failed run is thrown by `end`, never left unhandled until then
  };
  return {
    push(f: Buffer) {
      if (stopped) return;
      first ??= f;
      frames.push(f);
      n++;
      while (n >= next * NEW + WIN - PAD) {
        run(next++);
        const keep = next * NEW - PAD; // the first frame the next window looks at
        if (keep > base) frames.splice(0, keep - base), (base = keep);
      }
    },
    async end(): Promise<{ one: number[]; many: number[] }> {
      while (!stopped && next * NEW < n) run(next++);
      await chain;
      return { one: one.slice(0, n), many: many.slice(0, n) };
    },
    async drain(): Promise<void> {
      stopped = true;
      frames.length = 0;
      await chain.catch(() => {});
    },
  };
}

/**
 * DOVER-Mobile (VQAssessment/DOVER v0.5.0, conv_femto dual-branch ONNX export; scripts/export-dover.py): scores each
 * window's technical (7×7 native-scale 32×32 patches) and aesthetic (224×224 whole frame) quality in 0..1. Runs when
 * dover-mobile.onnx is present in DOVER_MODEL_PATH, $DATA_DIR/models/dover/, or runtime/dover/ (CT_DOVER_MODEL=0 turns it off).
 */
export const DOVER_MOBILE_SHA256 = "e938f7a0c9d67ec217c5b9360cc79a8cc56bc784993a60ab88a70c6103d24bcf";
export const DOVER_IN = 448;
export const DW = 224;
export const DH = 224;
export const DOVER_CLIP = 32;
export const DOVER_FPS = 4;
const DOVER_MEAN = [123.675, 116.28, 103.53] as const;
const DOVER_STD = [58.395, 57.12, 57.375] as const;

let doverCannot = false;
let verifiedDoverPath: string | null = null;

function findDoverPath(): string | null {
  const candidates = [
    process.env.DOVER_MODEL_PATH,
    path.join(modelsDir(), "dover", "dover-mobile.onnx"),
    path.resolve("runtime/dover/dover-mobile.onnx"),
  ].filter((p): p is string => !!p);
  return candidates.find((p) => existsSync(p)) ?? null;
}

/** DOVER's official ITU 4-parameter sigmoid fusion of its technical (fragments) and aesthetic (resize) logits into 0..1. */
export function doverScoreFrom(aesthetic: number, technical: number): number {
  const x = ((aesthetic - 0.1107) / 0.07355) * 0.3896 + ((technical + 0.08285) / 0.03774) * 0.6104;
  return 1 / (1 + Math.exp(-x));
}

export async function doverModel(): Promise<InferenceSession | null> {
  if (doverCannot || process.env.CT_DOVER_MODEL === "0") return null;
  const file = findDoverPath();
  if (!file) return null;
  try {
    const bytes = await readFile(file);
    if (verifiedDoverPath !== file) {
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== DOVER_MOBILE_SHA256) throw new Error(`DOVER-Mobile checksum mismatch (${digest})`);
      verifiedDoverPath = file;
    }
    const ort = await import("onnxruntime-node");
    const providers = process.platform === "linux" && existsSync("/proc/driver/nvidia/version") ? ["cuda", "cpu"] : ["cpu"];
    return await ort.InferenceSession.create(bytes, {
      executionProviders: providers,
      intraOpNumThreads: 2,
      interOpNumThreads: 1,
    });
  } catch (e) {
    doverCannot = true;
    console.warn(`[library] DOVER quality model unavailable, using measured quality only: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/** Extracts the 224×224 resized aesthetic view and 7×7×32×32 native-patch technical view from a 448×448 RGB24 frame. */
function splitDoverViews(rgb448: Buffer): { aes: Uint8Array; tech: Uint8Array } {
  const aes = new Uint8Array(DW * DH * 3);
  for (let y = 0; y < DH; y++) {
    const r0 = y * 2 * DOVER_IN * 3;
    const r1 = (y * 2 + 1) * DOVER_IN * 3;
    for (let x = 0; x < DW; x++) {
      const c0 = x * 2 * 3;
      const out = (y * DW + x) * 3;
      for (let c = 0; c < 3; c++) {
        aes[out + c] = (rgb448[r0 + c0 + c]! + rgb448[r0 + c0 + 3 + c]! + rgb448[r1 + c0 + c]! + rgb448[r1 + c0 + 3 + c]! + 2) >> 2;
      }
    }
  }
  const tech = new Uint8Array(DW * DH * 3);
  for (let gy = 0; gy < 7; gy++) {
    const y0 = Math.max(0, Math.min(DOVER_IN - 32, Math.floor(((gy + 0.5) * DOVER_IN) / 7 - 16)));
    for (let gx = 0; gx < 7; gx++) {
      const x0 = Math.max(0, Math.min(DOVER_IN - 32, Math.floor(((gx + 0.5) * DOVER_IN) / 7 - 16)));
      for (let py = 0; py < 32; py++) {
        const srcRow = ((y0 + py) * DOVER_IN + x0) * 3;
        const dstRow = ((gy * 32 + py) * DW + gx * 32) * 3;
        tech.set(rgb448.subarray(srcRow, srcRow + 32 * 3), dstRow);
      }
    }
  }
  return { aes, tech };
}

/** Streams 448×448 RGB24 frames at DOVER_FPS through DOVER-Mobile in 32-frame windows and returns per-frame scores (0..1). */
export function doverWindows(session: InferenceSession) {
  const aesFrames: Uint8Array[] = [];
  const techFrames: Uint8Array[] = [];
  const scores: number[] = [];
  let total = 0;
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;

  const enqueueWindow = (batchAes: Uint8Array[], batchTech: Uint8Array[], count: number) => {
    const pixels = DW * DH;
    const plane = DOVER_CLIP * pixels;
    const aesTensor = new Float32Array(3 * plane);
    const techTensor = new Float32Array(3 * plane);
    for (let t = 0; t < DOVER_CLIP; t++) {
      const af = batchAes[t % batchAes.length]!;
      const tf = batchTech[t % batchTech.length]!;
      const tOff = t * pixels;
      for (let p = 0; p < pixels; p++) {
        const p3 = p * 3;
        for (let c = 0; c < 3; c++) {
          const idx = c * plane + tOff + p;
          aesTensor[idx] = (af[p3 + c]! - DOVER_MEAN[c]!) / DOVER_STD[c]!;
          techTensor[idx] = (tf[p3 + c]! - DOVER_MEAN[c]!) / DOVER_STD[c]!;
        }
      }
    }
    chain = chain.then(async () => {
      if (stopped) return;
      const ort = await import("onnxruntime-node");
      if (stopped) return;
      const out = await session.run({
        aes_view: new ort.Tensor("float32", aesTensor, [1, 3, DOVER_CLIP, DH, DW]),
        tech_view: new ort.Tensor("float32", techTensor, [1, 3, DOVER_CLIP, DH, DW]),
      });
      if (stopped) return;
      const aesVal = Number((out.aesthetic?.data as Float32Array | undefined)?.[0] ?? 0);
      const techVal = Number((out.technical?.data as Float32Array | undefined)?.[0] ?? 0);
      const s = doverScoreFrom(aesVal, techVal);
      for (let i = 0; i < count; i++) scores.push(s);
    });
    chain.catch(() => {});
  };

  return {
    push(rgb448: Buffer) {
      if (stopped) return;
      const { aes, tech } = splitDoverViews(rgb448);
      aesFrames.push(aes);
      techFrames.push(tech);
      total++;
      if (aesFrames.length === DOVER_CLIP) {
        enqueueWindow(aesFrames.splice(0, DOVER_CLIP), techFrames.splice(0, DOVER_CLIP), DOVER_CLIP);
      }
    },
    async end(): Promise<Float32Array> {
      if (!stopped && aesFrames.length > 0) {
        const rem = aesFrames.length;
        enqueueWindow(aesFrames.splice(0, rem), techFrames.splice(0, rem), rem);
      }
      await chain;
      return Float32Array.from(scores.slice(0, total));
    },
    async drain(): Promise<void> {
      stopped = true;
      aesFrames.length = 0;
      techFrames.length = 0;
      await chain.catch(() => {});
    },
  };
}
