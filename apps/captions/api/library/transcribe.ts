import { creditBack, creditOut, isOutOfCredits } from "../credits";
import { SpeechFailure, providerReason, readVoicePrefs, speechFor, spokenFor } from "../lib/speech";
import { promptOf, speechCorrector, termsOf } from "../lib/speech-words";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { env } from "../lib/env";
import { recordService } from "../lib/service-usage";
import { transcribeWavFile } from "../transcribe";
import { DEVICE_AUDIO, transcribeOnDevice } from "../lib/device-transcribe";
import { MIC_LIMITS, needComputerOn, transcribeOnComputer, type OwnSound } from "../lib/computer-transcribe";
import { isThisMachine } from "../lib/devices";
import { videoLanguages } from "../lib/video-languages";
import type { SpeechUse, SttChoice } from "../../contracts/voice";
import { isAdminActor, keyFor } from "../my-keys";
import { findUser } from "../users";
import { accountOf } from "./access";
import { libraryDb } from "./db";
import { indexAsset } from "./query";
import { audioMixArgs, decodableAudioStreams, ffprobe, firstDecodableAudioMap } from "./media/probe";
import { ffmpeg, ffmpegTo, NO_DECODER } from "./media/run";
import { libraryWorkspace, serverWeight, serverWorks } from "../work/server-work";

/**
 * The library's `transcribe` job (tasks/media-library-plan.md, sections 5, 6 and 11). It runs as the job's actor, on the
 * key that serves them (my-keys.ts keyFor): their own Deepgram or OpenAI key, else the server's for a platform admin.
 * Without one, a server on its owner's computer transcribes by itself (lib/device-transcribe.ts: slower, free);
 * any other server parks the job as `needs_key` with the key to add: never
 * failed, and never on another person's account.
 * Deepgram first (the request Caption Studio sends, api/transcribe.ts), else an
 * OpenAI-compatible /audio/transcriptions endpoint, else this computer.
 */

export interface Segment {
  start: number;
  end: number;
  text: string;
}

/** One spoken word, fillers and false starts kept: text, start and end in seconds, confidence 0-1 when the provider gives it. */
export interface TimedWord {
  w: string;
  /** The preceding word ended without a space in the supplied text. */
  joined?: boolean;
  s: number;
  e: number;
  c?: number;
}

/** The job can't run for this actor yet: the worker parks it as needs_key with this message. */
export class NeedsKey extends Error {}

/** The key for `actor`, or NeedsKey with what to add. */
export function needKey(actor: string | null, name: Parameters<typeof keyFor>[1]): { key: string } {
  const r = keyFor(actor, name);
  if (r.missing) throw new NeedsKey(r.missing);
  return r;
}

export type Route = { provider: "deepgram" | "openai"; key: string } | { provider: "device" } | { provider: "computer"; model: string; languages: string[] };

/**
 * What transcribes `use` for `actor` (lib/speech.ts speechFor): their key, this computer when the server is on it, or a
 * model on one of their own computers. Throws NeedsKey when there is none.
 */
export function transcribeRoute(actor: string | null, use: SpeechUse = "transcripts", languages?: string[], pick?: SttChoice): Route {
  const s = speechFor(actor, use, languages, pick);
  if ("needs" in s) throw new NeedsKey(s.needs);
  if (s.engine !== "local") return { provider: s.engine, key: s.key };
  return s.on === "server" ? { provider: "device" } : { provider: "computer", model: s.model, languages: s.languages };
}

/** Words into segments: one per utterance when Deepgram marks them, else a new one after a pause or 30 words. */
export function wordsToSegments(words: { text: string; start: number; end: number; utterance?: number; joined?: boolean }[]): Segment[] {
  const out: (Segment & { n: number; u?: number })[] = [];
  for (const w of words) {
    const last = out[out.length - 1];
    const split = !last || (w.utterance !== undefined ? w.utterance !== last.u : w.start - last.end > 1 || last.n >= 30);
    if (split) out.push({ start: w.start, end: w.end, text: w.text, n: 1, u: w.utterance });
    else Object.assign(last, { end: w.end, text: last.text + (w.joined ? "" : " ") + w.text, n: last.n + 1 });
  }
  return out.map(({ start, end, text }) => ({ start, end, text }));
}

/**
 * Stores a version's transcript (and its words, when given; `model`: the speech model of a computer's) and rewrites its
 * search rows (FTS5 has no upsert), in one transaction.
 */
export function saveTranscript(db: DatabaseSync, versionId: string, provider: string, language: string | null, segments: Segment[], words?: TimedWord[], model?: string): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const text = segments.map((s) => s.text).join(" ");
    db.prepare("INSERT OR REPLACE INTO transcripts (version_id, provider, language, text, segments, created_at, words, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      versionId,
      provider,
      language,
      text,
      JSON.stringify(segments),
      Date.now(),
      words ? JSON.stringify(words) : null,
      model ?? null,
    );
    db.prepare("DELETE FROM search_segments WHERE version_id = ?").run(versionId);
    const add = db.prepare("INSERT INTO search_segments (version_id, seg, text) VALUES (?, ?, ?)");
    segments.forEach((s, i) => add.run(versionId, i, s.text));
    // A voiceover ingested before transcription (or indexed on a Mac without Gemini listen) may have been auto-tagged
    // "music" by length alone. Once real speech is transcribed, clear any AI-added music tag (never touching user tags).
    let reindexAsset: string | null = null;
    if (text.trim().split(/\s+/).filter(Boolean).length >= 5) {
      const audio = db
        .prepare("SELECT a.id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.kind = 'audio'")
        .get(versionId) as { id: string } | undefined;
      if (audio) {
        const res = db.prepare("DELETE FROM asset_tags WHERE asset_id = ? AND tag = 'music' AND source = 'ai'").run(audio.id);
        if (res.changes > 0) reindexAsset = audio.id;
      }
    }
    db.exec("COMMIT");
    if (reindexAsset) indexAsset(db, reindexAsset);
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** A version's segments, or [] when it has no transcript. */
export function segmentsOf(db: DatabaseSync, versionId: string): Segment[] {
  const row = db.prepare("SELECT segments FROM transcripts WHERE version_id = ?").get(versionId) as { segments: string } | undefined;
  return row ? (JSON.parse(row.segments) as Segment[]) : [];
}

/** A version's words, or null when its transcript has none (none yet, or made before words were kept). */
export function wordsOf(db: DatabaseSync, versionId: string): TimedWord[] | null {
  const row = db.prepare("SELECT words FROM transcripts WHERE version_id = ?").get(versionId) as { words: string | null } | undefined;
  return row?.words ? (JSON.parse(row.words) as TimedWord[]) : null;
}

export type Transcribed = { segments: Segment[]; words: TimedWord[]; language: string | null };

async function deepgram(file: string, actor: string, fillers: boolean, languages?: string[]): Promise<Transcribed> {
  const role = isAdminActor(actor) ? "admin" : (findUser(actor)?.role ?? "user");
  const r = await transcribeWavFile(file, { username: actor, role, cloud: true, off: [] }, { fillers, languages, label: "Media Library: transcripts" });
  if ("error" in r) throw new SpeechFailure(r.reason, "deepgram");
  const words = r.words.map((w) => ({ w: w.text, s: w.start, e: w.end, ...(w.confidence !== undefined ? { c: w.confidence } : {}) }));
  return fixed({ segments: wordsToSegments(r.words), words, language: r.language }, actor);
}

/** The person's words written as they are said (speechCorrector), once, where a provider's answer comes back. */
const fixed = (t: Transcribed, actor: string | null | undefined): Transcribed => {
  const fix = speechCorrector(actor ? readVoicePrefs(actor).words : undefined);
  return { ...t, segments: t.segments.map((s) => ({ ...s, text: fix(s.text) })), words: t.words.map((w) => ({ ...w, w: fix(w.w) })) };
};

/** Max single-request upload size for OpenAI's `/audio/transcriptions` (25 MB hard API cap; chunk cleanly above 20 MB). */
export const OPENAI_CHUNK_MAX_BYTES = 20 * 1024 * 1024;

type OpenAiResponse = {
  duration?: number;
  language?: string;
  segments?: { start: number; end: number; text: string }[];
  words?: { word: string; start: number; end: number }[];
};

async function openaiOne(file: string, key: string, languages?: string[], actor?: string | null): Promise<{ segments: Segment[]; words: TimedWord[]; language: string | null; duration: number }> {
  const form = new FormData();
  form.set("file", new Blob([await readFile(file)], { type: "audio/mp4" }), "audio.m4a");
  form.set("model", process.env.OPENAI_TRANSCRIBE_MODEL || "whisper-1");
  if (languages?.length === 1) form.set("language", languages[0]!);
  const terms = termsOf(actor ? readVoicePrefs(actor).words : undefined);
  if (terms.length) form.set("prompt", promptOf(terms));
  form.set("response_format", "verbose_json");
  // both, or the answer has words and no segments; this model drops most false starts
  form.append("timestamp_granularities[]", "segment");
  form.append("timestamp_granularities[]", "word");
  const base = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const r = await fetch(`${base}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    const said = body.slice(0, 200);
    // the whole answer: OpenAI's "insufficient_quota" comes after the first 200 characters
    if (isOutOfCredits(r.status, body)) creditOut("OPENAI_API_KEY", key, "Media Library transcripts");
    console.warn(`[transcribe] OpenAI ${r.status}: ${said}`);
    throw new SpeechFailure(providerReason(r.status, said), "openai");
  }
  creditBack("OPENAI_API_KEY", key);
  const data = (await r.json()) as OpenAiResponse;
  const segments = (data.segments ?? []).map((s) => ({ start: s.start, end: s.end, text: s.text.trim() })).filter((s) => s.text);
  const words = (data.words ?? []).map((w) => ({ w: w.word.trim(), s: w.start, e: w.end })).filter((w) => w.w);
  const duration = Number(data.duration) || 0;
  return { segments, words, language: data.language ?? null, duration };
}

/**
 * Transcribes an `.m4a` file via OpenAI's `/audio/transcriptions`. Files exceeding `maxBytes` (20 MB default, well under
 * OpenAI's 25 MB limit) are split into sequential segments via ffmpeg and stitched back with accumulated offsets.
 */
export async function openaiTranscribe(file: string, key: string, languages?: string[], actor?: string | null, maxBytes = OPENAI_CHUNK_MAX_BYTES): Promise<Transcribed> {
  const bytes = (await stat(file)).size;
  if (bytes <= maxBytes) {
    const res = await openaiOne(file, key, languages, actor);
    void recordService({ service: "OPENAI_API_KEY", key, actor, label: "Media Library: transcripts", units: res.duration / 60, unit: "audio minutes" });
    return fixed({ segments: res.segments, words: res.words, language: res.language }, actor);
  }
  const chunkDir = `${file}.chunks-${randomUUID()}`;
  await mkdir(chunkDir, { recursive: true });
  try {
    const totalDur = await ffprobe(file, ["-show_entries", "format=duration"])
      .then((j) => Number(j.format?.duration) || 0)
      .catch(() => 0);
    const parts = Math.max(2, Math.ceil((bytes * 1.25) / maxBytes));
    const segSeconds = totalDur > 0 ? Math.max(1, Math.floor(totalDur / parts)) : 600;
    const pattern = path.join(chunkDir, "part-%03d.m4a");
    try {
      await ffmpeg(["-i", file, "-f", "segment", "-segment_time", String(segSeconds), "-reset_timestamps", "1", "-c", "copy", pattern]);
    } catch {
      // Clear any partial chunks written before `-c copy` failed so they aren't mixed into the re-encoded split.
      await rm(chunkDir, { recursive: true, force: true });
      await mkdir(chunkDir, { recursive: true });
      await ffmpeg(["-i", file, "-f", "segment", "-segment_time", String(segSeconds), "-reset_timestamps", "1", "-c:a", "aac", "-b:a", "32k", pattern]);
    }
    const files = (await readdir(chunkDir))
      .filter((n) => n.endsWith(".m4a"))
      .sort()
      .map((n) => path.join(chunkDir, n));
    if (!files.length) throw new Error("Failed to split audio for OpenAI transcription");
    const allSegments: Segment[] = [];
    const allWords: TimedWord[] = [];
    let language: string | null = null;
    let offset = 0;
    const r3 = (x: number) => Math.round(x * 1000) / 1000;
    for (const part of files) {
      const res = await openaiOne(part, key, languages, actor);
      if (!language && res.language) language = res.language;
      for (const s of res.segments) allSegments.push({ start: r3(s.start + offset), end: r3(s.end + offset), text: s.text });
      for (const w of res.words) allWords.push({ w: w.w, s: r3(w.s + offset), e: r3(w.e + offset) });
      const probedDur =
        res.duration > 0
          ? res.duration
          : await ffprobe(part, ["-show_entries", "format=duration"])
              .then((j) => Number(j.format?.duration) || 0)
              .catch(() => 0);
      const lastEnd = Math.max(res.segments.at(-1)?.end ?? 0, res.words.at(-1)?.e ?? 0);
      const partDur = probedDur > 0 ? probedDur : Math.max(lastEnd, segSeconds);
      if (!(partDur > 0)) break;
      offset += partDur;
    }
    void recordService({ service: "OPENAI_API_KEY", key, actor, label: "Media Library: transcripts", units: offset / 60, unit: "audio minutes" });
    return fixed({ segments: allSegments, words: allWords, language }, actor);
  } finally {
    await rm(chunkDir, { recursive: true, force: true });
  }
}

const openai = (file: string, key: string, languages?: string[], actor?: string | null): Promise<Transcribed> =>
  openaiTranscribe(file, key, languages, actor);

/** On this computer: `status` names the run for whoever shows what it is doing (deviceStatus). */
async function device(file: string, status: string, actor: string | null, languages?: string[]): Promise<Transcribed> {
  const { words, language } = await transcribeOnDevice(file, status, undefined, spokenFor(actor, languages));
  return fixed({ segments: wordsToSegments(words), words: words.map((w) => ({ w: w.text, s: w.start, e: w.end })), language }, actor);
}

/** On one of the person's own computers (lib/computer-transcribe.ts): `file` is the WAV it fetches, or the library file it cuts the sound from itself; `soon`: the mic's limits. */
async function computer(file: string | OwnSound, actor: string, model: string, languages: string[], soon: boolean, editor: boolean): Promise<Transcribed> {
  // the editor's never go to a Mac (computer-transcribe.ts isMac)
  const { words, language } = await transcribeOnComputer(actor, model, languages, file, soon ? MIC_LIMITS : { noMac: editor }, termsOf(readVoicePrefs(actor).words));
  return fixed({ segments: wordsToSegments(words), words: words.map((w) => ({ w: w.text, s: w.start, e: w.end })), language }, actor);
}

/**
 * The sound every transcript is heard from, after `-i <file>`: 16 kHz mono, as a WAV (Deepgram, a computer's model) or
 * 32 kbps AAC in an .m4a (OpenAI's endpoint). No -map: ffmpeg's own pick of the sound tracks, the same from a proxy (it
 * keeps every track) as from the original. A computer that cuts the sound itself runs the same (work/library.ts, the
 * Mac app's TranscribeJob.swift).
 */
export const soundArgs = (wav: boolean): string[] => ["-vn", "-ac", "1", "-ar", "16000", ...(wav ? ["-c:a", "pcm_s16le"] : ["-c:a", "aac", "-b:a", "32k"])];

/**
 * Extracts the sound for transcription. Multi-track recordings (e.g. mic + desktop/guest tracks) mix all decodable
 * audio streams via `amix` so no speaker track is silently dropped. Retries with the first decodable audio stream when
 * ffmpeg hits an undecodable spatial track (iPhone `apac`).
 */
export async function cutSound(out: string, src: string, args: string[], soon?: boolean): Promise<void> {
  const streams = await decodableAudioStreams(src);
  const mix = audioMixArgs(streams);
  try {
    await ffmpegTo(out, ["-i", src, ...mix, ...args], soon);
  } catch (err) {
    if (!NO_DECODER.test(String(err))) throw err;
    await ffmpegTo(out, ["-i", src, ...firstDecodableAudioMap(streams), ...args], soon);
  }
}

/**
 * A file's transcript as its actor's key gives it, or this computer: the route first (no audio is cut without one),
 * then the provider. Throws NeedsKey without a route. `status` names an on-device run (a version's id) for deviceStatus.
 * `use` picks the engine (Settings → AI → Voice); `fillers` keeps "um" and "uh" (the AI Editor cuts at them); `soon`: a
 * person is waiting for it (the mic), so its audio is cut before the queued long runs and a computer must take it at
 * once (MIC_LIMITS). `route`: this engine instead of the one `use` picks (the mic's fallback when its computers can't).
 * `own`: a library file a computer cuts the sound from itself (ownSound): on a computer's model nothing is cut here,
 * and `src` is read only if that computer asks for the audio after all (an older app).
 */
export async function transcribeFile(
  src: string | (() => Promise<string>),
  actor: string | null,
  scratch: string,
  status: string = typeof src === "string" ? src : "",
  { use = "transcripts", fillers = true, soon = false, languages, route = transcribeRoute(actor, use, languages), own }: { use?: SpeechUse; fillers?: boolean; soon?: boolean; languages?: string[]; route?: Route; own?: Own } = {}
): Promise<Transcribed & { provider: Route["provider"]; model?: string }> {
  // no audio is cut for a computer that is off: the job waits a minute and asks again (worker.ts)
  if (route.provider === "computer") needComputerOn(actor ?? "", route.model);
  await mkdir(scratch, { recursive: true });
  const wav = route.provider === "deepgram" || route.provider === "computer";
  const out = path.join(scratch, `transcribe-${randomUUID()}.${wav ? "wav" : route.provider === "openai" ? "m4a" : "f32"}`);
  const file = async () => (typeof src === "string" ? src : src());
  let cutting: Promise<unknown> | undefined;
  const cut = async () => {
    await (cutting = (async () => cutSound(out, await file(), route.provider === "device" ? DEVICE_AUDIO : soundArgs(wav), soon))());
    return out;
  };
  // a library file's own rule: where this server does no video work, it cuts nothing for it (ownSound)
  const cutHere = own?.cut ?? cut;
  try {
    if (!(route.provider === "computer" && own)) await cutHere();
    const t =
      route.provider === "device" ? await device(out, status, actor, languages)
      : route.provider === "computer" ? await computer(own ? { ...own, cut: cutHere } : out, actor ?? "", route.model, languages?.length ? languages : route.languages, soon, use === "editor")
      : route.provider === "deepgram" ? await deepgram(out, actor ?? "", fillers, languages)
      : await openai(out, route.key, languages, actor);
    return { ...t, provider: route.provider, ...(route.provider === "computer" ? { model: route.model } : {}) };
  } finally {
    await cutting?.catch(() => {}); // a cut a computer asked for that is still running writes nothing after this
    await rm(out, { force: true });
  }
}

/**
 * What a computer of `actor`'s needs to cut a library version's sound from its own copy (design 6.1): where the file is
 * on it (the index's path for it, or a storage folder it reaches; with the size to check), else the server's proxy to
 * download into its proxy cache. Never the original: a file it has neither of is cut here when it asks for the audio,
 * and only where this server's video work is on (`cut` refuses otherwise: a computer with a copy cuts it, a PC helper too).
 */
export function ownSound(versionId: string, actor: string | null): Own | undefined {
  const r = libraryDb()
    .prepare(
      `SELECT v.id, v.source_key, v.source_path, v.mac_path, v.mac_device, v.from_path, v.from_device, v.probe, v.bytes,
         d.storage_key AS proxy, d.bytes AS proxy_bytes, a.library_id
       FROM asset_versions v JOIN assets a ON a.id = v.asset_id LEFT JOIN derivatives d ON d.version_id = v.id AND d.kind = 'proxy' WHERE v.id = ?`,
    )
    .get(versionId) as
    | { id: string; source_key: string; source_path: string | null; mac_path: string | null; mac_device: string | null; from_path: string | null; from_device: string | null; probe: string | null; bytes: number; proxy: string | null; proxy_bytes: number | null; library_id: string }
    | undefined;
  if (!r || !actor) return undefined;
  // an original uploaded from a computer is still on that computer, where it was sent from (work/library-package.ts)
  const row = r.mac_path || !r.from_path ? r : { ...r, mac_path: r.from_path, mac_device: r.from_device };
  const seconds = Number((JSON.parse(r.probe ?? "{}") as { duration?: number }).duration) || 0;
  return {
    seconds,
    proxy: r.proxy,
    ...(serverWorks(libraryWorkspace(r.library_id), actor) && serverWeight(actor) > 0 ? {} : { cut: () => Promise.reject(new Error(NO_CUT)) }),
    options: (device) => {
      const at = reach?.fileFor(row, device, reach.foldersOf(actor), isThisMachine);
      return {
        version: r.id,
        ...(at && "path" in at ? { path: at.path, bytes: String(r.bytes) } : {}),
        ...(r.proxy ? { proxy: String(r.proxy_bytes ?? 0) } : {}),
      };
    },
  };
}
/** A library file's sound, cut on a computer: `cut` set only where this server may not cut it itself. */
type Own = Omit<OwnSound, "cut"> & { cut?: OwnSound["cut"] };
const NO_CUT = "This server does no video work: the sound is cut on a computer that has the file";

// editor/reach.ts, loaded once a transcript asks (a static import would close a loop: reach → work → library worker → here)
let reach: typeof import("../editor/reach") | undefined;

export type VersionAsk = { by: string; languages?: string[] };
const MAX_HEARD_ENTRIES = 2_000;
const askStateFile = () => path.join(env.dataDir, "library", "transcribe-asks.json");
let stateLoaded = false;

function hydrateTranscribeState(): void {
  if (stateLoaded) return;
  stateLoaded = true;
  if (process.env.VITEST && !process.env.DATA_DIR) return;
  try {
    const raw = JSON.parse(readFileSync(askStateFile(), "utf8")) as { asks?: Record<string, unknown>; heard?: unknown };
    if (raw?.asks && typeof raw.asks === "object" && !Array.isArray(raw.asks)) {
      for (const [k, v] of Object.entries(raw.asks)) {
        if (!v || typeof v !== "object") continue;
        const a = v as { by?: unknown; languages?: unknown };
        if (typeof a.by !== "string") continue;
        const langs = Array.isArray(a.languages) ? a.languages.filter((x): x is string => typeof x === "string") : undefined;
        Map.prototype.set.call(askVersionIn, k, { by: a.by, ...(langs?.length ? { languages: langs } : {}) });
      }
    }
    if (Array.isArray(raw?.heard)) {
      for (const item of raw.heard.slice(-MAX_HEARD_ENTRIES)) {
        if (typeof item === "string") Set.prototype.add.call(heardForEditor, item);
      }
    }
  } catch {
    /* first run or unreadable state file */
  }
}

function persistTranscribeState(): void {
  if (process.env.VITEST && !process.env.DATA_DIR) return;
  const file = askStateFile();
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  const asks: Record<string, VersionAsk> = {};
  for (const [k, v] of Map.prototype.entries.call(askVersionIn) as IterableIterator<[string, VersionAsk]>) asks[k] = v;
  const heard = [...(Set.prototype.values.call(heardForEditor) as IterableIterator<string>)].slice(-MAX_HEARD_ENTRIES);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify({ asks, heard }));
    renameSync(tmp, file);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

class PersistedAskMap extends Map<string, VersionAsk> {
  override get(key: string): VersionAsk | undefined {
    hydrateTranscribeState();
    return super.get(key);
  }
  override has(key: string): boolean {
    hydrateTranscribeState();
    return super.has(key);
  }
  override get size(): number {
    hydrateTranscribeState();
    return super.size;
  }
  override set(key: string, value: VersionAsk): this {
    hydrateTranscribeState();
    super.set(key, value);
    persistTranscribeState();
    return this;
  }
  override delete(key: string): boolean {
    hydrateTranscribeState();
    const deleted = super.delete(key);
    if (deleted) persistTranscribeState();
    return deleted;
  }
  override clear(): void {
    stateLoaded = true;
    super.clear();
    persistTranscribeState();
  }
  override entries(): MapIterator<[string, VersionAsk]> {
    hydrateTranscribeState();
    return super.entries();
  }
  override keys(): MapIterator<string> {
    hydrateTranscribeState();
    return super.keys();
  }
  override values(): MapIterator<VersionAsk> {
    hydrateTranscribeState();
    return super.values();
  }
  override forEach(cb: (value: VersionAsk, key: string, map: Map<string, VersionAsk>) => void, thisArg?: unknown): void {
    hydrateTranscribeState();
    super.forEach(cb, thisArg);
  }
  override [Symbol.iterator](): MapIterator<[string, VersionAsk]> {
    hydrateTranscribeState();
    return super[Symbol.iterator]();
  }
}

class PersistedHeardSet extends Set<string> {
  override has(value: string): boolean {
    hydrateTranscribeState();
    return super.has(value);
  }
  override get size(): number {
    hydrateTranscribeState();
    return super.size;
  }
  override add(value: string): this {
    hydrateTranscribeState();
    const had = super.has(value);
    super.add(value);
    if (super.size > MAX_HEARD_ENTRIES) {
      const oldest = super.values().next().value;
      if (oldest !== undefined) super.delete(oldest);
    }
    if (!had) persistTranscribeState();
    return this;
  }
  override delete(value: string): boolean {
    hydrateTranscribeState();
    const deleted = super.delete(value);
    if (deleted) persistTranscribeState();
    return deleted;
  }
  override clear(): void {
    stateLoaded = true;
    super.clear();
    persistTranscribeState();
  }
  override values(): SetIterator<string> {
    hydrateTranscribeState();
    return super.values();
  }
  override [Symbol.iterator](): SetIterator<string> {
    hydrateTranscribeState();
    return super[Symbol.iterator]();
  }
}

/**
 * An AI Editor edit's ask for a version's transcript, set by analyze before it queues the transcript and cleared once
 * it is made: `by`, the account that started the edit; `languages`, the edit's or its workspace's (a version with none
 * is heard in its own library's workspace's: libraryLanguages). Persisted to disk so restarts keep in-flight asks.
 */
export const askVersionIn: Map<string, VersionAsk> = new PersistedAskMap();

/** Drops persisted transcribe asks whose versions no longer exist (run once on worker startup). */
export function reconcileTranscribeAsks(db: DatabaseSync): number {
  hydrateTranscribeState();
  let removed = 0;
  const check = db.prepare("SELECT 1 FROM asset_versions WHERE id = ?");
  for (const versionId of [...askVersionIn.keys()]) {
    if (!check.get(versionId)) {
      Map.prototype.delete.call(askVersionIn, versionId);
      removed++;
    }
  }
  if (removed) persistTranscribeState();
  return removed;
}

/** Tests: clear in-memory cache and re-read transcribe asks/heard state from disk (simulates a restart). */
export function reloadTranscribeAsks(): void {
  Map.prototype.clear.call(askVersionIn);
  Set.prototype.clear.call(heardForEditor);
  stateLoaded = false;
  hydrateTranscribeState();
}

/**
 * A key of `actor`'s for an edit's takes, while their transcripts are on Automatic: Deepgram, then OpenAI. A key keeps
 * "um" and restarts, which the editor cuts at, and it is what an edit ran on before the library's own transcripts went
 * to the person's computers first (lib/speech.ts). Null with no key, or where they picked what writes their transcripts:
 * the library's engine then.
 */
function editKey(actor: string | null): Route | null {
  const stt = actor ? readVoicePrefs(actor).stt : undefined;
  if (!stt || (stt.per.transcripts ?? stt.default).engine !== "auto") return null;
  for (const [provider, name] of [["deepgram", "DEEPGRAM_API_KEY"], ["openai", "OPENAI_API_KEY"]] as const) {
    const k = keyFor(actor, name);
    if (!k.missing) return { provider, key: k.key };
  }
  return null;
}

/**
 * Where the AI Editor row (Settings → AI → Voice) sends an edit's transcript. The row's own choice first, resolved by
 * speechFor "editor" for the edit's languages: a key of `actor`'s, or Parakeet on `actor`'s own computers for an edit in
 * English alone. A row with no choice of its own (Automatic, "Same as default"), or one that can't serve this edit (a
 * need, or the row's note that it runs elsewhere): a key of theirs (editKey). Null when neither decides: the library's
 * engine then.
 */
export function editorRoute(actor: string | null, languages?: string[]): Route | null {
  const own = actor ? readVoicePrefs(actor).stt.per.editor : undefined;
  if (own && own.engine !== "auto") {
    const s = speechFor(actor, "editor", languages);
    if (!("needs" in s) && s.engine !== "local" && !s.note) return { provider: s.engine, key: s.key };
    if (!("needs" in s) && s.engine === "local" && s.on === "computers") return { provider: "computer", model: s.model, languages: s.languages };
  }
  return editKey(actor);
}

/** What a version's transcript runs on for its job's `actor`: the AI Editor row's route when an edit `actor` started asked for it, else the library's. */
export function versionRoute(actor: string | null, versionId: string): Route {
  const ask = askVersionIn.get(versionId);
  return (ask?.by === actor && editorRoute(actor, ask.languages)) || transcribeRoute(actor, "transcripts", ask?.languages);
}

/**
 * The languages of the videos of the workspace a version's library is in (its settings.projectId, read as its
 * account's); undefined for one with none set: the actor's own list then.
 */
async function libraryLanguages(db: DatabaseSync, versionId: string, actor: string | null): Promise<string[] | undefined> {
  const row = db
    .prepare("SELECT l.workspace_id AS home, json_extract(l.settings, '$.projectId') AS ws FROM asset_versions v JOIN assets a ON a.id = v.asset_id JOIN libraries l ON l.id = a.library_id WHERE v.id = ?")
    .get(versionId) as { home: string; ws: string | null } | undefined;
  return row ? videoLanguages(accountOf(row.home) ?? actor, row.ws) : undefined;
}

/** Versions an edit had heard on the AI Editor row's route ("<version>|<provider>:<model>"): heard again for it once at most (analyze.ts). */
export const heardForEditor: Set<string> = new PersistedHeardSet();
export const editorKey = (versionId: string, r: Route) => `${versionId}|${r.provider}:${r.provider === "computer" ? r.model : ""}`;

/**
 * Transcribes one version's audio as its job's actor, and stores it. Asked by an AI Editor edit its actor started, it
 * runs where the editor row says (editorRoute); what the person's computers can't do is made on the library's engine,
 * and the transcript is made all the same, unless the clip already has one with words: that one is kept. The library keeps one transcript a clip (Finals, search): the one the
 * editor's choice made is that clip's library transcript too, with the provider and model that made it.
 */
export async function transcribeVersion(db: DatabaseSync, versionId: string, src: string | (() => Promise<string>), actor: string | null, scratch: string): Promise<void> {
  const ask = askVersionIn.get(versionId);
  const languages = ask?.languages ?? (await libraryLanguages(db, versionId, actor));
  const editor = ask?.by === actor ? editorRoute(actor, languages) : null;
  reach ??= await import("../editor/reach");
  const own = ownSound(versionId, actor);
  const make = (route?: Route) => transcribeFile(src, actor, scratch, versionId, { languages, own, ...(route ? { use: "editor" as const, route } : {}) });
  let t: Awaited<ReturnType<typeof make>>;
  try {
    t = await make(editor ?? undefined);
  } catch (e) {
    if (editor?.provider !== "computer") throw e;
    console.warn(`[transcribe] ${versionId} for ${actor}'s edit not on their computers: ${e instanceof Error ? e.message : e}`);
    // a clip that already has a transcript with words keeps it: the library's engine would only buy the same words again
    if (wordsOf(db, versionId)?.length) {
      heardForEditor.add(editorKey(versionId, editor));
      if (askVersionIn.get(versionId) === ask) askVersionIn.delete(versionId);
      return;
    }
    // their computers could not: a key of theirs, as the row's own note says, else the library's engine
    t = await make(editKey(actor) ?? undefined);
  }
  if (editor) heardForEditor.add(editorKey(versionId, editor));
  saveTranscript(db, versionId, t.provider, t.language, t.segments, t.words, t.model);
  if (askVersionIn.get(versionId) === ask) askVersionIn.delete(versionId);
}

/**
 * The sound a computer cuts for a library version's transcript on its actor's key (work/library-package.ts): a WAV for
 * Deepgram, an .m4a for OpenAI's endpoint. Null for every other route: a computer's model takes the file itself
 * (ownSound), this computer's model runs here, and a route that needs a key parks the job as before.
 */
export function keySound(actor: string | null, versionId: string): "wav" | "m4a" | null {
  try {
    const p = versionRoute(actor, versionId).provider;
    return p === "deepgram" ? "wav" : p === "openai" ? "m4a" : null;
  } catch {
    return null;
  }
}

/** The words of `file`, the sound a computer cut from its own copy of a library version (soundArgs), on the actor's key. */
export async function hearSound(versionId: string, actor: string | null, file: string): Promise<Transcribed & { provider: Route["provider"] }> {
  const route = versionRoute(actor, versionId);
  const languages = askVersionIn.get(versionId)?.languages ?? (await libraryLanguages(libraryDb(), versionId, actor));
  if (route.provider === "deepgram") return { ...(await deepgram(file, actor ?? "", true, languages)), provider: "deepgram" };
  if (route.provider === "openai") return { ...(await openai(file, route.key, languages, actor)), provider: "openai" };
  throw new Error("This transcript is not made on a key");
}

/** A transcript a computer's library job brought back (work/library-package.ts), filed as transcribeVersion files its own. */
export function fileTranscript(db: DatabaseSync, versionId: string, actor: string | null, t: Transcribed & { provider: string; model?: string }): void {
  const ask = askVersionIn.get(versionId);
  const editor = ask?.by === actor ? editorRoute(actor, ask.languages) : null;
  if (editor && editor.provider === t.provider) heardForEditor.add(editorKey(versionId, editor));
  saveTranscript(db, versionId, t.provider, t.language, t.segments, t.words, t.model);
  if (askVersionIn.get(versionId) === ask) askVersionIn.delete(versionId);
}
