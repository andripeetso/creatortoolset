import { existsSync } from "node:fs";
import path from "node:path";
import { ffmpegSlot } from "../library/media/run";
import { isCloud } from "./env";
import { beforeSpeechModel, modelLibrary, modelsDir, speechModelInUse } from "./device-transcribe";

/**
 * Search by meaning without a key: a small sentence model run by the server itself, on a person's own server (This Mac,
 * A Server; deviceEmbeds). It reads text only (titles, descriptions, transcripts), never video or sound, costs nothing
 * and sends no text anywhere, so there it goes first; Creator Toolset Cloud, one server for many, keeps asking for an
 * OpenAI key (library/embed.ts embedRoute). It was trained on 50 languages, Estonian among them, and a query in one
 * language finds a clip described in another.
 */

export const DEVICE_EMBED_MODEL = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
/** Whether this server makes search by meaning with its own model: a person's own server, not the one shared by many. */
export const deviceEmbeds = (): boolean => !isCloud();
const MODEL_MB = 136;
export const GETTING_SEARCH_MODEL = `Getting the search model ready (${MODEL_MB} MB, only the first time)`;
/** Texts per run: a long transcript goes in parts, so a run never holds hundreds of them at once. */
const BATCH = 16;
/** Loaded, the model holds about 0.6 GB (measured): given back after this long without a run, or before a transcript. */
const IDLE_MS = 2 * 60_000;

/** The loaded model, as the library gives it: called with texts, closed when it is given back. */
type Extractor = ((texts: string[], options: { pooling: "mean"; normalize: boolean }) => Promise<{ data: Float32Array; dims: number[] }>) & {
  dispose(): Promise<unknown>;
};

let model: Promise<Extractor> | null = null;
// runs one after another, so the model is never given back in the middle of one
let line: Promise<unknown> = Promise.resolve();
let idle: NodeJS.Timeout | undefined;
let current: { key: string; text: string } | null = null;
let running = false;
/** Whether a run has the search model open now (loading, fetching or reading texts). */
export const searchModelInUse = (): boolean => running;

/** What the run for `key` (a library version) is doing, in words for its owner, while the model is fetched; else undefined. */
export const deviceEmbedStatus = (key: string): string | undefined => (current?.key === key ? current.text : undefined);

/** Whether the model is on this computer (fetched once, kept with the person's data). */
export const deviceEmbedModelKept = (): boolean => existsSync(path.join(modelsDir(), DEVICE_EMBED_MODEL, "onnx", "model_quantized.onnx"));

async function loadModel(say: (text: string) => void): Promise<Extractor> {
  const { pipeline } = await modelLibrary();
  const kept = deviceEmbedModelKept();
  if (!kept) say(GETTING_SEARCH_MODEL);
  let shown = 0;
  const m = await pipeline("feature-extraction", DEVICE_EMBED_MODEL, {
    dtype: "q8",
    progress_callback: (p: { status: string; progress?: number }) => {
      const pct = p.status === "progress_total" ? Math.floor(p.progress ?? 0) : 0;
      if (!kept && pct >= shown + 5 && pct < 100) say(`${GETTING_SEARCH_MODEL} · ${(shown = pct)}%`);
    },
  });
  return m as unknown as Extractor;
}

/** Gives the model back once the runs already in line are over. */
function giveBack(): Promise<void> {
  clearTimeout(idle);
  const done = line.then(async () => {
    const m = model;
    model = null;
    await m?.then((x) => x.dispose()).catch(() => {});
  });
  line = done;
  return done;
}
beforeSpeechModel(giveBack);

function run(texts: string[], key: string, load: typeof loadModel, search: boolean): Promise<Float32Array[]> {
  const r = line.then(async () => {
    // a search never loads this model beside the speech model: the caller then searches by words alone
    if (search && speechModelInUse()) throw new Error("This computer is making a transcript");
    clearTimeout(idle);
    running = true;
    try {
      model ??= load((text) => void (current = { key, text }));
      const m = await model.catch(async (e) => {
        model = null;
        // its files are left as they are: the library writes each under a temporary name first, and deleting the folder
        // while its other files are still being written ends the server (measured)
        console.warn("[search] the search model did not load:", e);
        throw new Error(`Search by meaning could not get its model ready. It downloads once (${MODEL_MB} MB): check the internet connection, then try again.`);
      });
      const out: Float32Array[] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const t = await m(texts.slice(i, i + BATCH), { pooling: "mean", normalize: true });
        const d = t.dims[1]!;
        for (let k = 0; k * d < t.data.length; k++) out.push(t.data.slice(k * d, (k + 1) * d));
      }
      return out;
    } finally {
      current = null;
      running = false;
      idle = setTimeout(() => void giveBack(), IDLE_MS);
      idle.unref();
    }
  });
  line = r.catch(() => {});
  return r;
}

/**
 * Vectors for `texts`, in order, made on this computer, one run at a time. A clip's (`job`; its key names the run for
 * deviceEmbedStatus) waits its turn in the line every ffmpeg and transcript runs in (ffmpegSlot), so it is one heavy
 * job at a time; a search's runs at once, and throws while a transcript is being made.
 */
export function embedOnDevice(texts: string[], job?: { key: string }, load = loadModel): Promise<Float32Array[]> {
  return job ? ffmpegSlot(() => run(texts, job.key, load, false)) : run(texts, "", load, true);
}
