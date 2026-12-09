import { STT_MODELS } from "@contracts/voice";
import type { Word } from "./types";

/** Server-proxied Deepgram engine, on the account's own key (Settings → API keys) or the server's when it serves them. */
export const CLOUD_MODEL_ID = "cloud/deepgram";
/**
 * A server engine: the one Settings → AI → Voice gives captions (CLOUD_MODEL_ID), or one picked here for this browser,
 * "cloud/<engine>/<model>" (CloudStatus.engines): a key's service, or a speech model on the person's own computers.
 */
export const isCloud = (model: string): boolean => model.startsWith("cloud/");
/** The engine a picked one names to the server (`engine/model`); none for the Settings one. */
const pickOf = (model: string): string => (model === CLOUD_MODEL_ID ? "" : model.slice("cloud/".length));
export const CLOUD_MODEL = {
  id: CLOUD_MODEL_ID,
  label: "Deepgram Nova-3",
  webgpuOnly: false,
};

export interface CloudStatus {
  available: boolean; // a Deepgram key serves this account, or its own computers do (`computers`)
  allowed: boolean; // this account may use it (admin, or unlocked by admin)
  why?: string; // when not available: the key to add
  /** the server's engine is a model on the person's own computers (Settings → AI → Voice): its name */
  computers?: string;
  /** the server's engine as `engine/model` ("openai/whisper-1", "local/<a model>"); missing from an older server */
  engine?: string;
  /** the other engines that can write this account's captions now, as `engine/model`: each key, each model on their computers */
  engines: string[];
  /** the languages spoken in this workspace's videos (its own, else the person's): the page's own models choose among them */
  languages: string[];
}

let cloudCache: CloudStatus | null = null;
let stale = false;
/** What was added in Settings since (a key, a speech model on a computer) is asked for again; the last answer stays till then. */
export const forgetCloudStatus = (): void => {
  stale = true;
};
let asking: Promise<CloudStatus> | null = null;
export function cloudStatus(): Promise<CloudStatus> {
  if (cloudCache !== null && !stale) return Promise.resolve(cloudCache);
  // one request for every picker on the page that asks at once
  return (asking ??= askCloud().finally(() => (asking = null)));
}
async function askCloud(): Promise<CloudStatus> {
  let got: CloudStatus;
  try {
    const r = await fetch("/api/transcribe/available");
    const d = await r.json();
    got = {
      available: d.available === true,
      allowed: d.allowed === true,
      ...(typeof d.why === "string" ? { why: d.why } : {}),
      ...(typeof d.computers === "string" ? { computers: d.computers } : {}),
      ...(typeof d.engine === "string" ? { engine: d.engine } : {}),
      engines: Array.isArray(d.engines) ? d.engines.filter((e: unknown) => typeof e === "string") : [],
      languages: Array.isArray(d.languages) ? d.languages.filter((e: unknown) => typeof e === "string") : [],
    };
  } catch {
    got = { available: false, allowed: false, engines: [], languages: [] };
  }
  stale = false;
  return (cloudCache = got);
}

/** The languages spoken in this workspace's videos, once cloudStatus has answered; none before, and the page's model detects. Asks nothing itself: a first job needs no network. */
export const spokenHere = (): string[] => cloudCache?.languages ?? [];

/** A server engine's name in the pickers: a picked one's own; the Settings one's is what cloudStatus said it resolves to (a key's service, or a model on the person's computers). */
export const cloudLabel = (model: string = CLOUD_MODEL_ID): string => {
  const named = pickOf(model) || cloudCache?.engine;
  const m = STT_MODELS.find((x) => named === `${x.engine}/${x.id}`);
  if (m) return m.engine === "local" ? `Your computers · ${m.name}` : m.name;
  return cloudCache?.computers ? `Your computers · ${cloudCache.computers}` : CLOUD_MODEL.label;
};

/** Whether a server engine runs on the person's own computers (for the Settings one, cloudStatus has answered). */
export const onComputers = (model: string = CLOUD_MODEL_ID): boolean =>
  model === CLOUD_MODEL_ID ? !!cloudCache?.computers : model.startsWith("cloud/local/");

/**
 * The server could not write it on the person's computers and has nothing else for them (no key), or their computers'
 * run did not come back: the page writes it with its own model. The message is the quiet note it shows.
 */
export class UseBrowser extends Error {
  readonly why: string;
  constructor(why: string) {
    super(`${why}: written in this browser`);
    this.why = why;
  }
}

/** Encode 16 kHz mono float PCM as a 16-bit WAV blob. */
export function pcmToWav(pcm: Float32Array, sampleRate = 16000): Blob {
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + pcm.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

/**
 * `name` (the video's file name) labels guest runs in Admin → Guests. `project`: the Caption Studio project it is
 * for, so the server can refuse a run for one it is captioning by itself. `model`: the server engine picked (isCloud).
 */
export async function transcribeCloud(pcm: Float32Array, name = "", project = "", model: string = CLOUD_MODEL_ID): Promise<{ words: Word[]; note?: string }> {
  const browser = (why = "Your computers could not be reached") => new UseBrowser(why);
  const pc = onComputers(model);
  const query = [project && `project=${encodeURIComponent(project)}`, pickOf(model) && `engine=${encodeURIComponent(pickOf(model))}`].filter(Boolean).join("&");
  const res = await fetch(`/api/transcribe${query ? `?${query}` : ""}`, {
    method: "POST",
    headers: { "Content-Type": "audio/wav", "X-File-Name": encodeURIComponent(name) },
    body: pcmToWav(pcm),
  }).catch((e: unknown) => {
    // a run on the person's computers that never came back (the connection dropped): the page's own model writes it
    throw pc ? browser() : e;
  });
  if (!res.ok) {
    const e = await res.json().catch(() => ({ error: "" }));
    if (e.code === "USE_BROWSER" || (pc && e.code !== "CAPTIONING")) throw browser(e.why);
    throw new Error(e.error || "Could not transcribe");
  }
  const { words, note } = (await res.json()) as {
    note?: string;
    words: {
      text: string;
      start: number;
      end: number;
      confidence?: number;
      utterance?: number;
    }[];
  };
  return {
    words: words.map((w, i) => ({
      id: i,
      text: w.text,
      start: w.start,
      end: w.end,
      timing: "aligned" as const,
      ...(typeof w.confidence === "number" ? { confidence: w.confidence } : {}),
      ...(typeof w.utterance === "number" ? { utterance: w.utterance } : {}),
    })),
    ...(note ? { note } : {}),
  };
}

/**
 * The on-device models. `mb` is what the browser really downloads the first time: the encoder and the merged decoder
 * at full precision (the worker's dtype), summed from the published file sizes.
 */
const local = (id: string, name: string, mb: number, webgpuOnly = false) => ({
  id,
  label: `This computer · ${name} (${mb} MB)`,
  mb,
  webgpuOnly,
});
export const MODELS = [
  // first = the default with no saved choice and no cloud: it hears every language, and it is the first job's model,
  // so a second job downloads nothing more
  local("Xenova/whisper-base", "Base · Any language", 291),
  local("Xenova/whisper-base.en", "Base · English", 291),
  local("Xenova/whisper-tiny.en", "Tiny · English (fastest)", 152),
  local("Xenova/whisper-small.en", "Small · English", 968, true),
];

/** A first job's model (`captionThisVideo`): nothing says which language she speaks, so the one that hears them all. */
export const FIRST_JOB_MODEL = MODELS[0].id;

/**
 * The user's engine choice, persisted across reloads and new projects.
 * Absent until they explicitly pick one — the app then defaults to cloud
 * when the account may use it (see Player), else the first local model.
 */
const ENGINE_KEY = "cap-engine";

export function storedEngine(): string | null {
  try {
    const saved = localStorage.getItem(ENGINE_KEY);
    // a picked server engine is checked against what the account has once cloudStatus answers (EnginePicker)
    return saved && (isCloud(saved) || MODELS.some((m) => m.id === saved)) ? saved : null;
  } catch {
    return null; // storage unavailable (privacy mode)
  }
}

export function persistEngine(m: string): void {
  try {
    localStorage.setItem(ENGINE_KEY, m);
  } catch {
    // storage unavailable — the choice still applies for this session
  }
}

export async function detectDevice(): Promise<"webgpu" | "wasm"> {
  try {
    if (typeof navigator === "undefined" || !("gpu" in navigator))
      return "wasm";
    const gpu = (
      navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }
    ).gpu;
    if (!gpu) return "wasm";
    const adapter = await Promise.race([
      gpu.requestAdapter(),
      new Promise<null>((r) => setTimeout(() => r(null), 3000)),
    ]);
    return adapter ? "webgpu" : "wasm";
  } catch {
    return "wasm";
  }
}

export interface TranscribeCallbacks {
  onLoadProgress?: (progress: number) => void;
  onTranscribeStart?: () => void;
}

/**
 * A graphics-card run that has started and then says nothing for this long has stalled: seen in WebKit, where such a
 * run sometimes never returns. It is stopped and fails, and the caller runs it again on the processor.
 */
export const STALL_MS = 60_000;

export const newTranscribeWorker = () =>
  new Worker(new URL("../workers/transcribe.worker.ts", import.meta.url), { type: "module" });

export function transcribeAudio(
  pcm: Float32Array,
  model: string,
  /** one language, or the ones the person speaks for the model to choose among; null: it detects */
  language: string | string[] | null,
  device: "webgpu" | "wasm",
  cb: TranscribeCallbacks,
  /** A worker the caller keeps for several runs (it keeps its model loaded); the caller ends it. Cancel still ends it. */
  shared?: Worker,
): { promise: Promise<Word[]>; cancel: () => void } {
  const worker = shared ?? newTranscribeWorker();
  const done = () => (shared ? (worker.onmessage = worker.onerror = null) : worker.terminate());

  let quiet: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<Word[]>((resolve, reject) => {
    worker.onmessage = (ev) => {
      const m = ev.data;
      clearTimeout(quiet);
      // the worker reports each word it writes ("alive"), so silence after the start is a stall, not a long video
      if (device === "webgpu" && (m.type === "transcribe-start" || m.type === "alive")) {
        quiet = setTimeout(() => {
          worker.terminate();
          reject(new Error("The graphics card stopped responding"));
        }, STALL_MS);
      }
      if (m.type === "load-progress") {
        cb.onLoadProgress?.(m.progress);
      } else if (m.type === "transcribe-start") {
        cb.onTranscribeStart?.();
      } else if (m.type === "done") {
        done();
        const words: Word[] = m.words.map(
          (w: { text: string; start: number; end: number }, i: number) => ({
            id: i,
            text: w.text,
            start: w.start,
            end: w.end,
            timing: "approximate" as const,
          }),
        );
        resolve(words);
      } else if (m.type === "error") {
        done();
        reject(new Error(m.message));
      }
    };
    worker.onerror = (e) => {
      done();
      reject(new Error(e.message || "Could not transcribe on this computer"));
    };
  });

  const pcmCopy = pcm.slice();
  worker.postMessage(
    { type: "transcribe", pcm: pcmCopy, model, language, device },
    [pcmCopy.buffer],
  );

  return {
    promise,
    cancel: () => {
      clearTimeout(quiet);
      worker.terminate();
    },
  };
}
