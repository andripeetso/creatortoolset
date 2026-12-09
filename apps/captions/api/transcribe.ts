import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Hono, type Context } from "hono";
import type { AuthVars } from "./auth";
import type { SessionUser } from "./users";
import { bumpUsage } from "./users";
import { creditBack, creditOut, isOutOfCredits } from "./credits";
import { recordService } from "./lib/service-usage";
import { hasKey, keyFor } from "./my-keys";
import { env } from "./lib/env";
import { SpeechFailure, pickedChoice, providerReason, readVoicePrefs, reasonOf, speechFor } from "./lib/speech";
import { deviceTranscribes } from "./lib/device-transcribe";
import { speechCorrector, termsOf } from "./lib/speech-words";
import { videoLanguages } from "./lib/video-languages";
import { currentWorkspaceId } from "./lib/workspace-scope";
import { NeedsKey, transcribeFile, transcribeRoute, type Route } from "./library/transcribe";
import { CAPTION_LIMITS, ComputerBusy, ComputerOff, EDITOR_LIMITS, speechComputers, transcribeOnComputer } from "./lib/computer-transcribe";
import { SPEECH_CODE, STT_MODELS, isLanguage, speechReasonLine, type SpeechReason, type SttChoice } from "../contracts/voice";
import type { TranscribeResult } from "../contracts/devices";
import { captioning } from "./projects";

/**
 * Optional cloud transcription via Deepgram nova-3, on the key that serves the caller (my-keys.ts keyFor: their own
 * key from Settings → API keys, or the server's for the platform admin). The client then offers a "Cloud" engine in the model picker (better
 * accuracy + native word timestamps, no model download); without a key it says which one to add. On-device Whisper
 * remains available either way. When the person's captions run on their own computers (Settings → AI → Voice), the same
 * route asks those first (captionsComputer).
 */
export const transcribeApp = new Hono<{ Variables: AuthVars }>();

export const userMayCloudTranscribe = (u: AuthVars["user"]) =>
  u.role === "admin" || u.cloud;

const mayUseCloud = userMayCloudTranscribe;

/** A speech failure as the contract sends it (contracts/voice.ts SPEECH_REASONS): 422 `{ error, code: "SPEECH", reason, engine? }`. */
const speechFail = (c: Context, reason: SpeechReason, engine?: string) =>
  c.json({ error: speechReasonLine(reason, engine), code: SPEECH_CODE, reason, ...(engine ? { engine } : {}) }, 422);

/** Why `user` can't transcribe in the cloud right now (locked, or no key serves them), or null. `key`: the service asked (Deepgram unless a run picked OpenAI). */
export function cloudTranscribeBlock(user: AuthVars["user"], key: "DEEPGRAM_API_KEY" | "OPENAI_API_KEY" = "DEEPGRAM_API_KEY"): string | null {
  if (!mayUseCloud(user)) return "Transcription is locked for this account";
  return keyFor(user, key).missing ?? null;
}

/**
 * The model on the person's own computers their captions run on (Settings → AI → Voice, speechFor "captions"), or null:
 * the engines captions used before (their Deepgram key, else the browser's model). `languages`: the workspace's
 * (hereLanguages); none: the person's own list. `pick`: the engine one run asked for instead (POST / `engine`).
 */
export function captionsComputer(user: AuthVars["user"], languages?: string[], use: "captions" | "transcripts" = "captions", pick?: SttChoice): { model: string; languages: string[] } | null {
  if (!mayUseCloud(user)) return null;
  const s = speechFor(user, use, languages, pick);
  return !("needs" in s) && s.engine === "local" && s.on === "computers" ? { model: s.model, languages: s.languages } : null;
}

/**
 * Why nothing writes `user`'s Video Notes and Content Analyzer transcripts, or null: a key of theirs does (Deepgram or
 * OpenAI), or a speech model on their own computers that hears `languages` (transcribeAsSet takes the road Settings →
 * AI → Voice gives transcripts). A lock stays a lock.
 */
export const wavBlock = (user: AuthVars["user"], languages?: string[]): string | null => {
  const block = cloudTranscribeBlock(user);
  if (!block || !mayUseCloud(user)) return block;
  if (captionsComputer(user, languages, "transcripts") || !keyFor(user, "OPENAI_API_KEY").missing) return null;
  // a Deepgram key that is there but spent says so itself; with none, both roads are named, the free one first
  return hasKey(user, "DEEPGRAM_API_KEY") ? block : NO_TRANSCRIPTS;
};
/** What a person with no speech engine for transcripts reads after "Transcripts skipped: " (a Content Analyzer post's warning; its page links Settings → AI → Voice from it). */
export const NO_TRANSCRIPTS = "needs a speech model on one of your computers, or a Deepgram or OpenAI key";

/** What `owner`'s words are rewritten to, in what an engine wrote (speechCorrector): once, where its answer comes back. */
const fixWords = <T extends TranscribeResult>(r: T, owner: string): T => {
  const fix = speechCorrector(readVoicePrefs(owner).words);
  return { ...r, words: r.words.map((w) => ({ ...w, text: fix(w.text) })) };
};

/** Why the person's computers did not write it, in a few words (the note a page shows). */
const computersWhy = (e: unknown) =>
  e instanceof ComputerOff ? "Your computers are off" : e instanceof ComputerBusy ? "Your computers are busy" : "Your computers could not do it";

/**
 * The words from `owner`'s own computers (lib/computer-transcribe.ts, the road Media Library transcripts take), or
 * why not in a few words for the note the page shows when another engine wrote them.
 */
async function wordsFromComputer(
  owner: string, pc: { model: string; languages: string[] }, audio: ArrayBuffer | Uint8Array,
  what: "captions" | "editor" | "transcripts" = "captions",
): Promise<TranscribeResult | { why: string }> {
  const scratch = path.join(env.dataDir, "library", "scratch");
  await mkdir(scratch, { recursive: true });
  const file = path.join(scratch, `${what}-${randomUUID()}.wav`);
  await writeFile(file, new Uint8Array(audio));
  try {
    const r = await transcribeOnComputer(owner, pc.model, pc.languages, file, // a transcript nobody watches being made has no time limit; with none of their computers on it fails at once (ComputerOff)
      what === "editor" ? EDITOR_LIMITS : what === "captions" ? CAPTION_LIMITS : {}, termsOf(readVoicePrefs(owner).words));
    return fixWords(r, owner);
  } catch (e) {
    console.warn(`[transcribe] ${what} for ${owner} not from their computers: ${e instanceof Error ? e.message : e}`);
    return { why: computersWhy(e) };
  } finally {
    await rm(file, { force: true });
  }
}

/**
 * One window of an AI Editor edit's sound (a WAV, 16 kHz mono 16-bit) heard on the computers of `owner`, the account
 * that started the edit, as its Voice settings say for the edit's `languages` (speechFor "editor": Parakeet, English
 * alone). Never anyone else's computers: the caller passes the owner it read from the stored edit, not a name it was
 * sent. `{ why }` when they can't: the worker has Deepgram write that window.
 */
export async function editorWordsFromComputer(owner: string, languages: string[] | undefined, audio: ArrayBuffer | Uint8Array): Promise<TranscribeResult | { why: string }> {
  const s = speechFor(owner, "editor", languages);
  if ("needs" in s || s.engine !== "local" || s.on !== "computers") return { why: "Not set to run on your computers" };
  return wordsFromComputer(owner, s, audio, "editor");
}

/** The languages of the videos of the workspace this request works in; undefined: the person's own list (lib/video-languages.ts). */
const hereLanguages = async (user: AuthVars["user"]) => videoLanguages(user.username, await currentWorkspaceId(user));

const KEY_OF = { deepgram: "DEEPGRAM_API_KEY", openai: "OPENAI_API_KEY" } as const;

/**
 * The key's service that writes `user`'s captions when no computer of theirs does: the one a run picked, else the one
 * Settings → AI → Voice resolves captions to (speechFor: OpenAI when chosen there, or the only key they have). Behind
 * a computer's model, or with nothing resolved, a key they have, Deepgram first as before.
 */
export function captionsKeyService(user: AuthVars["user"], languages?: string[], pick?: SttChoice): "deepgram" | "openai" {
  const s = speechFor(user, "captions", languages, pick);
  const engine = "needs" in s ? pick?.engine : s.engine;
  if (engine === "deepgram" || engine === "openai") return engine;
  return keyFor(user, "DEEPGRAM_API_KEY").missing && !keyFor(user, "OPENAI_API_KEY").missing ? "openai" : "deepgram";
}

/**
 * Every engine that can write `user`'s captions now, as `engine/model` (what a run sends back: POST / `engine`): each
 * key they have, then each speech model their own computers hold.
 */
function captionEngines(user: AuthVars["user"]): string[] {
  if (!mayUseCloud(user)) return [];
  const held = new Set(speechComputers(user.username).flatMap((d) => d.stt?.held ?? []));
  return STT_MODELS.filter((m) => (m.engine === "local" ? held.has(m.id) : !keyFor(user, KEY_OF[m.engine]).missing))
    .map((m) => `${m.engine}/${m.id}`);
}

/**
 * `engine`: what writes the captions with no pick, as `engine/model`: a model on the person's own computers
 * (`computers`: its name, for an older page), else the key's service Settings → AI → Voice resolves them to.
 * `engines`: the others a run can pick instead (captionEngines), for the page's engine picker.
 * `languages`: the ones spoken in this workspace's videos (its own, else the person's), for the page's own models.
 */
transcribeApp.get("/available", async (c) => {
  const user = c.get("user");
  const here = await hereLanguages(user);
  const languages = here?.length ? here : readVoicePrefs(user.username).languages;
  const pc = captionsComputer(user, here);
  const by = captionsKeyService(user, here);
  const missing = keyFor(user, KEY_OF[by]).missing;
  const computers = pc && (STT_MODELS.find((m) => m.id === pc.model)?.name ?? pc.model);
  const engine = pc ? `local/${pc.model}` : `${by}/${STT_MODELS.find((m) => m.engine === by)!.id}`;
  const engines = captionEngines(user).filter((e) => e !== engine);
  return c.json({ available: !missing || !!pc, allowed: mayUseCloud(user), engine, ...(computers ? { computers } : missing ? { why: missing } : {}), ...(engines.length ? { engines } : {}), ...(languages.length ? { languages } : {}) });
});

interface DgWord {
  word: string;
  punctuated_word?: string;
  start: number;
  end: number;
  confidence?: number;
  speaker?: number;
}

interface DgUtterance {
  start: number;
  end: number;
}

/**
 * Long-file reliability: nova-3's VAD intermittently drops whole regions
 * (most often the intro) on multi-minute files, while short slices of
 * the same audio transcribe perfectly every time. So long audio goes
 * through as overlapping 45s windows — each request behaves like the
 * reliable "section" pass — and the overlaps are merged at the midpoint.
 */
const CHUNK_S = 45;
const OVERLAP_S = 2;
export const DEEPGRAM_CONCURRENCY = 6;
export const DEEPGRAM_MAX_ATTEMPTS = 3;
const DEEPGRAM_RETRY_BASE_MS = 500;

export interface WavHeader {
  sampleRate: number;
  numChannels: number;
  bitsPerSample: number;
  audioFormat: number;
  blockAlign: number;
  bytesPerSec: number;
  dataOffset: number;
  dataSize: number;
}

export interface ParsedWav extends WavHeader {
  pcm: Uint8Array;
}

/** Parses RIFF/WAVE header fields (`fmt ` + `data` offsets) from a buffer prefix or full WAV. */
export function parseWavHeader(buf: Uint8Array, totalBytes = buf.length): WavHeader | null {
  if (buf.length < 44) return null;
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (v.getUint32(0, false) !== 0x52494646) return null; // "RIFF"
  if (v.getUint32(8, false) !== 0x57415645) return null; // "WAVE"
  let off = 12;
  let fmtSeen = false;
  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  while (off + 8 <= buf.length) {
    const id = v.getUint32(off, false);
    const size = v.getUint32(off + 4, true);
    if (id === 0x666d7420 && size >= 16) {
      // "fmt "
      if (off + 24 > buf.length) return null;
      const fmt = v.getUint16(off + 8, true);
      const ch = v.getUint16(off + 10, true);
      const sr = v.getUint32(off + 12, true);
      const bps = v.getUint16(off + 22, true);
      if (ch < 1 || ch > 16) return null;
      if (sr < 4000 || sr > 192000) return null;
      if (bps !== 8 && bps !== 16 && bps !== 24 && bps !== 32) return null;
      audioFormat = fmt;
      numChannels = ch;
      sampleRate = sr;
      bitsPerSample = bps;
      fmtSeen = true;
    }
    if (id === 0x64617461) {
      // "data"
      if (!fmtSeen) return null;
      const dataOffset = off + 8;
      const blockAlign = numChannels * (bitsPerSample / 8);
      const bytesPerSec = sampleRate * blockAlign;
      const avail = Math.max(0, totalBytes - dataOffset);
      // Streaming/large WAVs may write 0 or 0xffffffff as data chunk size
      const dataSize = size === 0 || size === 0xffffffff ? avail : Math.min(size, avail);
      return {
        sampleRate,
        numChannels,
        bitsPerSample,
        audioFormat,
        blockAlign,
        bytesPerSec,
        dataOffset,
        dataSize,
      };
    }
    off += 8 + size + (size % 2);
  }
  return null;
}

export function parseWav(buf: Uint8Array): ParsedWav | null {
  const hdr = parseWavHeader(buf, buf.length);
  if (!hdr) return null;
  return {
    ...hdr,
    pcm: buf.subarray(hdr.dataOffset, hdr.dataOffset + hdr.dataSize),
  };
}

export function wavWrap(
  pcm: Uint8Array,
  sampleRate: number,
  numChannels = 1,
  bitsPerSample = 16,
  audioFormat = 1,
): Uint8Array {
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const out = new Uint8Array(44 + pcm.length);
  const v = new DataView(out.buffer);
  const wstr = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  wstr(0, "RIFF");
  v.setUint32(4, 36 + pcm.length, true);
  wstr(8, "WAVE");
  wstr(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, audioFormat, true);
  v.setUint16(22, numChannels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, byteRate, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, bitsPerSample, true);
  wstr(36, "data");
  v.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

/** Detects audio MIME type from an explicit Content-Type header or file magic bytes. */
export function detectAudioContentType(buf: Uint8Array, hint?: string): string {
  const cleaned = hint?.split(";")[0]?.trim().toLowerCase();
  if (cleaned && cleaned.startsWith("audio/") && cleaned !== "audio/octet-stream") return cleaned;
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45) return "audio/wav";
  if (buf.length >= 8 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) return "audio/mp4";
  if (buf.length >= 4 && buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) return "audio/ogg";
  if (buf.length >= 4 && buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) return "audio/flac";
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "audio/webm";
  if ((buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) || (buf.length >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)) return "audio/mpeg";
  return "audio/wav";
}

/**
 * punctuate, not smart_format: smart_format's number formatting sometimes
 * swallows the word after a number — on a real reel "these eighteen
 * months" came back as "these 18," with "months" gone. punctuate gives
 * the same words, punctuation and capitals, with numbers spelled out.
 */
const DG_URL = "https://api.deepgram.com/v1/listen?model=nova-3&punctuate=true&utterances=true";

/**
 * Asked first in the person's language (Settings → AI → Voice: their one language, `multi` when multiple languages are
 * listed so mixed-language speech like ["et", "en"] is heard natively, else English when none is set); a window that
 * ask hears next to nothing of (under `SPARSE_WPS` words a second) is asked again with language detection, and keeps
 * whichever heard more.
 */
export const SPARSE_WPS = 0.5;

/** `error`: what the provider said (logged, never shown); `reason`: what the person is told (speech.ts). */
type Heard = { words: Word[]; language: string } | { error: string; reason: SpeechReason };

/** The first ask for these languages: a code, "multi" for mixed/multi-language lists, or "en" when unset. */
export const firstAsk = (languages: string[]): string =>
  languages.length > 1 ? "multi" : languages.length === 1 ? languages[0]! : "en";

/** Deepgram nova-3 keyterm prompting is only compatible with English language asks (not detect_language, multi, or non-English). */
export const supportsKeyterm = (ask: string): boolean => /^en(?:-|$)/i.test(ask);

/** Bounded concurrency pool preserving input order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const idx = next++;
        if (idx >= items.length) return;
        out[idx] = await fn(items[idx]!, idx);
      }
    }),
  );
  return out;
}

interface DeepgramAskOptions {
  diarize?: boolean;
  contentType?: string;
  retryBaseMs?: number;
  /** the languages chosen, for a `multi` ask: the service leans to them (language_hint) */
  hints?: string[];
}

/**
 * The languages Deepgram's multilingual ask takes as a hint (its Supported Languages table, read 2026-12-09), two-letter
 * codes only: a hint outside it fails the whole request (400), so any other chosen language is left unhinted.
 */
const DG_HINTS = new Set(
  "af ar be bn bs bg ca zh hr cs da nl en et fi fr gl de el gu he hi hu id it ja kn ko lv lt mk ms mr no fa pl pt ro ru sr sk sl es sv tl ta te th tr uk vi xh zu".split(" "),
);

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());

/** `fillers`: keep "um", "uh". The language is the one heard. `terms`: the person's words, listened for (keyterm). */
async function deepgramWords(
  key: string,
  audio: Uint8Array | ArrayBuffer,
  fillers = false,
  languages: string[] = [],
  terms: string[] = [],
  opts: DeepgramAskOptions = {},
): Promise<Heard> {
  const ask = firstAsk(languages);
  // several chosen languages have a say in which one is heard: the multilingual ask is told to lean to them
  const hints = ask === "multi" ? languages.filter((l) => DG_HINTS.has(l)) : [];
  let first = await deepgramAsk(key, audio, fillers, ask, terms, { ...opts, hints });
  // hints the service would not take (its 400) must not cost the transcript: asked again without them
  if ("error" in first && first.error.startsWith("Deepgram 400") && hints.length) first = await deepgramAsk(key, audio, fillers, ask, terms, opts);
  if ("error" in first || ask === "detect") return first;
  const bytes = audio instanceof Uint8Array ? audio : new Uint8Array(audio);
  const wav = parseWav(bytes);
  const seconds = wav ? wav.pcm.length / wav.bytesPerSec : Math.max(0, bytes.byteLength - 44) / 32000;
  if (first.words.length >= seconds * SPARSE_WPS) return first;
  const other = await deepgramAsk(key, audio, fillers, "detect", terms, opts);
  return "error" in other || other.words.length <= first.words.length ? first : other;
}

async function deepgramAsk(
  key: string,
  audio: Uint8Array | ArrayBuffer,
  fillers: boolean,
  ask: string,
  terms: string[] = [],
  opts: DeepgramAskOptions = {},
): Promise<Heard> {
  const detect = ask === "detect";
  const keyterms = supportsKeyterm(ask) ? terms : [];
  const url =
    DG_URL +
    (detect ? "&detect_language=true" : `&language=${encodeURIComponent(ask)}`) +
    (ask === "multi" ? (opts.hints ?? []).map((h) => `&language_hint=${encodeURIComponent(h)}`).join("") : "") +
    (fillers ? "&filler_words=true" : "") +
    (opts.diarize ? "&diarize=true" : "") +
    keyterms.map((t) => `&keyterm=${encodeURIComponent(t)}`).join("");
  const bytes = audio instanceof Uint8Array ? audio : new Uint8Array(audio);
  const contentType = detectAudioContentType(bytes, opts.contentType);
  const retryBaseMs = opts.retryBaseMs ?? DEEPGRAM_RETRY_BASE_MS;

  let lastErr: { error: string; reason: SpeechReason } = { error: "Deepgram request failed", reason: "unavailable" };
  for (let attempt = 1; attempt <= DEEPGRAM_MAX_ATTEMPTS; attempt++) {
    let resp: Response;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Token ${key}`,
          "Content-Type": contentType,
        },
        body: audio,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastErr = { error: `Deepgram network error: ${msg}`, reason: "unavailable" };
      if (attempt < DEEPGRAM_MAX_ATTEMPTS) {
        await sleep(retryBaseMs * 2 ** (attempt - 1));
        continue;
      }
      return lastErr;
    }

    if (!resp.ok) {
      const detail = await resp.text().catch(() => "");
      const outOfCredit = isOutOfCredits(resp.status, detail);
      if (outOfCredit) creditOut("DEEPGRAM_API_KEY", key, "Captions and transcripts");
      lastErr = { error: `Deepgram ${resp.status}: ${detail.slice(0, 200)}`, reason: providerReason(resp.status, detail) };
      const retryable = !outOfCredit && (resp.status === 429 || resp.status >= 500);
      if (retryable && attempt < DEEPGRAM_MAX_ATTEMPTS) {
        const retryAfterS = Number(resp.headers?.get?.("retry-after"));
        const delayMs =
          retryBaseMs > 0 && Number.isFinite(retryAfterS) && retryAfterS > 0
            ? Math.min(retryAfterS * 1000, 10_000)
            : retryBaseMs * 2 ** (attempt - 1);
        await sleep(delayMs);
        continue;
      }
      return lastErr;
    }

    const data = (await resp.json()) as {
      err_code?: string;
      err_msg?: string;
      results?: {
        channels?: { alternatives?: { words?: DgWord[]; languages?: string[] }[]; detected_language?: string }[];
        utterances?: DgUtterance[];
      };
    };
    // Deepgram can report errors with a 200 status — surface them
    if (data.err_code) {
      const detail = `${data.err_code} ${data.err_msg || ""}`;
      if (isOutOfCredits(200, detail)) creditOut("DEEPGRAM_API_KEY", key, "Captions and transcripts");
      return { error: `Deepgram: ${detail}`, reason: isOutOfCredits(200, detail) ? "rate-limit" : "unavailable" };
    }
    creditBack("DEEPGRAM_API_KEY", key);
    const ch0 = data.results?.channels?.[0];
    const alt0 = ch0?.alternatives?.[0];
    const detectedLang = ch0?.detected_language || alt0?.languages?.[0];
    const language = detect ? detectedLang || "en" : ask === "multi" ? detectedLang || "multi" : ask;
    return {
      words: alignDeepgramWords(alt0?.words ?? [], data.results?.utterances),
      language,
    };
  }
  return lastErr;
}

type Word = {
  text: string;
  start: number;
  end: number;
  confidence?: number;
  utterance?: number;
  speaker?: number;
  timing?: "aligned";
};

type TranscriptionResult = { words: Word[]; language: string } | { error: string; reason: SpeechReason };

/** Deepgram's failure: logged in full, told as its sentence (never the provider's own text). */
const failed = (r: { error: string; reason: SpeechReason }): TranscriptionResult => {
  console.warn(`[transcribe] ${r.error}`);
  return { error: speechReasonLine(r.reason, "deepgram"), reason: r.reason };
};

function fromDg(w: DgWord, start: number, end: number, utterance?: number): Word {
  const out: Word = {
    text: w.punctuated_word ?? w.word,
    start,
    end,
    timing: "aligned",
  };
  if (typeof w.confidence === "number" && Number.isFinite(w.confidence)) {
    out.confidence = w.confidence;
  }
  if (typeof w.speaker === "number" && Number.isFinite(w.speaker)) {
    out.speaker = w.speaker;
  }
  if (typeof utterance === "number") out.utterance = utterance;
  return out;
}

/** Attach each word to the utterance that contains its midpoint. */
export function alignDeepgramWords(
  raw: DgWord[],
  utterances: DgUtterance[] | undefined,
  timeOffset = 0,
  utteranceOffset = 0,
): Word[] {
  const utts = utterances ?? [];
  return raw.map((w) => {
    const mid = (w.start + w.end) / 2;
    let utterance: number | undefined;
    for (let i = 0; i < utts.length; i++) {
      if (mid >= utts[i].start - 0.02 && mid <= utts[i].end + 0.02) {
        utterance = i + utteranceOffset;
        break;
      }
    }
    return fromDg(w, w.start + timeOffset, w.end + timeOffset, utterance);
  });
}

const normWord = (s: string) => s.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
const SEAM_TOL_S = 0.3;

const wordNear = (a: Word, b: Word) => {
  const midA = (a.start + a.end) / 2;
  const midB = (b.start + b.end) / 2;
  const overlaps = Math.min(a.end, b.end) > Math.max(a.start, b.start);
  return overlaps || Math.abs(midA - midB) <= SEAM_TOL_S;
};

/**
 * Join the overlapping 45 s windows into one word list. Each window owns
 * the words whose midpoint `(start + end) / 2` falls between its cut and
 * the next window's cut (the overlap midpoints). Seam dedup prevents a
 * straddling word with slight timestamp drift from doubling, and seam
 * rescue prevents a straddling word whose midpoint drifted to opposite
 * sides of the cut in both windows from being dropped.
 */
export function mergeOverlappingWindows(
  windows: { offsetS: number; words: Word[] }[],
): Word[] {
  const cutAt = (k: number) =>
    k === 0 ? -Infinity : windows[k].offsetS + OVERLAP_S / 2;
  const toAbs = (w: Word, offsetS: number, k: number): Word => ({
    ...w,
    start: w.start + offsetS,
    end: w.end + offsetS,
    ...(typeof w.utterance === "number" ? { utterance: w.utterance + k * 1000 } : {}),
  });

  const out: Word[] = [];
  let prevSkippedAfterCut: Word[] = [];

  for (let k = 0; k < windows.length; k++) {
    const { offsetS, words } = windows[k];
    const from = cutAt(k);
    const to = k + 1 < windows.length ? cutAt(k + 1) : Infinity;

    const abs = words.map((w) => toAbs(w, offsetS, k));
    const skippedBeforeFrom: Word[] = [];
    const kept: Word[] = [];
    const nextSkippedAfterTo: Word[] = [];

    for (const w of abs) {
      const mid = (w.start + w.end) / 2;
      if (mid < from) {
        if (from - mid <= SEAM_TOL_S) skippedBeforeFrom.push(w);
        continue;
      }
      if (mid >= to) {
        if (mid - to <= SEAM_TOL_S) nextSkippedAfterTo.push(w);
        continue;
      }
      kept.push(w);
    }

    // Rescue words straddling the seam `from` that both windows excluded due to midpoint jitter
    if (k > 0 && prevSkippedAfterCut.length && skippedBeforeFrom.length) {
      for (const prevW of prevSkippedAfterCut) {
        const pn = normWord(prevW.text);
        const alreadyKept = kept.some((kw) => wordNear(prevW, kw) && (normWord(kw.text) === pn || Math.min(prevW.end, kw.end) - Math.max(prevW.start, kw.start) > 0.05));
        const inOut = out.some((ow) => wordNear(prevW, ow) && normWord(ow.text) === pn);
        if (alreadyKept || inOut) continue;
        const twin = skippedBeforeFrom.find((sw) => wordNear(prevW, sw) && (normWord(sw.text) === pn || Math.min(prevW.end, sw.end) - Math.max(prevW.start, sw.start) > 0.05));
        if (twin) kept.unshift(prevW);
      }
    }

    // Deduplicate words right at the seam `from` whose midpoints drifted onto opposite sides of the cut
    for (const w of kept) {
      const mid = (w.start + w.end) / 2;
      if (k > 0 && mid - from <= SEAM_TOL_S && out.length) {
        const wn = normWord(w.text);
        const dup = out.slice(-3).some((prev) => wordNear(prev, w) && normWord(prev.text) === wn && wn.length > 0);
        if (dup) continue;
      }
      out.push(w);
    }

    prevSkippedAfterCut = nextSkippedAfterTo;
  }
  return out.sort((a, b) => a.start - b.start);
}

export interface TranscribeWavOptions {
  fillers?: boolean;
  languages?: string[];
  label?: string;
  diarize?: boolean;
  contentType?: string;
  retryBaseMs?: number;
}

const alignBytes = (bytes: number, blockAlign: number) => Math.floor(bytes / blockAlign) * blockAlign;

/** `fillers`: keep filler words (the Media Library, for the AI Editor's cuts); Caption Studio leaves them out. `languages`: the workspace's or the edit's; none: the person's own list. `label`: what it is for, in the key's usage. */
export async function transcribeWav(
  audio: Uint8Array | ArrayBuffer,
  user: SessionUser,
  { fillers = false, languages, label = "Caption Studio: captions", diarize, contentType, retryBaseMs }: TranscribeWavOptions = {},
): Promise<TranscriptionResult> {
  const prefs = readVoicePrefs(user.username);
  const langs = languages?.length ? languages : prefs.languages;
  const terms = termsOf(prefs.words);
  const route = keyFor(user, "DEEPGRAM_API_KEY");
  if (route.missing) return { error: speechReasonLine("missing-key", "deepgram"), reason: "missing-key" };
  const bytes = audio instanceof Uint8Array ? audio : new Uint8Array(audio);
  const wav = parseWav(bytes);
  const bytesPerSec = wav ? wav.bytesPerSec : 32000;
  const durationS = wav ? wav.pcm.length / bytesPerSec : 0;
  const askOpts: DeepgramAskOptions = {
    diarize: diarize ?? (wav ? wav.numChannels > 1 : false),
    contentType: wav ? "audio/wav" : contentType,
    retryBaseMs,
  };

  // long file → overlapping windows (see note above); short → one shot
  let words: Word[] = [];
  let language = "en";
  if (wav && durationS > CHUNK_S + OVERLAP_S) {
    const stepS = CHUNK_S - OVERLAP_S;
    const stepBytes = alignBytes(stepS * bytesPerSec, wav.blockAlign);
    const chunkBytes = alignBytes(Math.ceil(CHUNK_S * bytesPerSec), wav.blockAlign);
    if (stepBytes <= 0 || chunkBytes <= 0) return { error: "Invalid audio format", reason: "unavailable" };
    const chunks: { offsetS: number; pcm: Uint8Array }[] = [];
    for (let off = 0; off < wav.pcm.length; off += stepBytes) {
      chunks.push({
        offsetS: off / bytesPerSec,
        pcm: wav.pcm.subarray(off, Math.min(off + chunkBytes, wav.pcm.length)),
      });
    }
    const results = await mapWithConcurrency(chunks, DEEPGRAM_CONCURRENCY, (ch) =>
      deepgramWords(
        route.key,
        wavWrap(ch.pcm, wav.sampleRate, wav.numChannels, wav.bitsPerSample, wav.audioFormat),
        fillers,
        langs,
        terms,
        askOpts,
      ),
    );
    const heard: { words: Word[]; language: string }[] = [];
    for (const r of results) {
      if ("error" in r) return failed(r);
      heard.push(r);
    }
    words = mergeOverlappingWindows(chunks.map((ch, k) => ({ offsetS: ch.offsetS, words: heard[k].words })));
    // the file's language: the one most of its words were heard in
    const count = new Map<string, number>();
    for (const h of heard) count.set(h.language, (count.get(h.language) ?? 0) + h.words.length);
    language = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "en";
  } else {
    const r = await deepgramWords(route.key, bytes, fillers, langs, terms, askOpts);
    if ("error" in r) return failed(r);
    words = r.words;
    language = r.language;
  }
  const fix = speechCorrector(prefs.words);
  words = words.map((w) => ({ ...w, text: fix(w.text) }));

  // usage: audio length ≈ last word end; fall back to the WAV byte length for silent clips
  const seconds = Math.round(
    words.length
      ? words[words.length - 1].end
      : Math.max(0, bytes.byteLength - 44) / bytesPerSec,
  );
  bumpUsage(user.username, { cloudRuns: 1, cloudSeconds: seconds });
  void recordService({ service: "DEEPGRAM_API_KEY", key: route.key, actor: user.username, label, units: (durationS || seconds) / 60, unit: "audio minutes" });
  return { words, language };
}

/**
 * A Video Note's, a guide's or a Content Analyzer post's sound, written by the engine Settings → AI → Voice gives
 * transcripts (speechFor), as the Media Library's are: a model on the person's own computers, their OpenAI key, else
 * Deepgram (transcribeWav). Computers that cannot write it now leave it to a key the person has.
 */
export async function transcribeAsSet(audio: Uint8Array | ArrayBuffer, user: SessionUser, opts: TranscribeWavOptions = {}): Promise<TranscriptionResult> {
  const s = speechFor(user, "transcripts", opts.languages);
  if ("needs" in s) return transcribeWav(audio, user, opts);
  if (s.engine === "openai") return openaiCaptions(user, opts.languages, audio);
  if (s.engine === "local" && s.on === "computers") {
    const r = await wordsFromComputer(user.username, s, audio, "transcripts");
    if (!("why" in r)) return { words: r.words, language: r.language ?? "en" };
    if (keyFor(user, "DEEPGRAM_API_KEY").missing) return keyFor(user, "OPENAI_API_KEY").missing ? { error: r.why, reason: "unavailable" } : openaiCaptions(user, opts.languages, audio);
  }
  return transcribeWav(audio, user, opts);
}

/**
 * Streams a WAV file on disk into Deepgram in bounded 45s overlapping windows so files > 100 MB (hours of audio)
 * never need to be held wholly in memory. Falls back to `transcribeWav` for short or non-WAV audio files.
 */
export async function transcribeWavFile(
  filePath: string,
  user: SessionUser,
  opts: TranscribeWavOptions = {},
): Promise<TranscriptionResult> {
  const { size } = await stat(filePath);
  const fh = await open(filePath, "r");
  let hdr: WavHeader | null = null;
  try {
    const head = new Uint8Array(Math.min(size, 65536));
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    hdr = parseWavHeader(head.subarray(0, bytesRead), size);
  } catch {
    hdr = null;
  }
  if (!hdr || hdr.dataSize / hdr.bytesPerSec <= CHUNK_S + OVERLAP_S) {
    try {
      const buf = new Uint8Array(size);
      let pos = 0;
      while (pos < size) {
        const { bytesRead } = await fh.read(buf, pos, size - pos, pos);
        if (!bytesRead) break;
        pos += bytesRead;
      }
      return await transcribeWav(buf.subarray(0, pos), user, opts);
    } finally {
      await fh.close();
    }
  }

  try {
    const prefs = readVoicePrefs(user.username);
    const langs = opts.languages?.length ? opts.languages : prefs.languages;
    const terms = termsOf(prefs.words);
    const route = keyFor(user, "DEEPGRAM_API_KEY");
    if (route.missing) return { error: speechReasonLine("missing-key", "deepgram"), reason: "missing-key" };

    const { bytesPerSec, blockAlign, dataOffset, dataSize, sampleRate, numChannels, bitsPerSample, audioFormat } = hdr;
    const durationS = dataSize / bytesPerSec;
    const stepS = CHUNK_S - OVERLAP_S;
    const stepBytes = alignBytes(stepS * bytesPerSec, blockAlign);
    const chunkBytes = alignBytes(Math.ceil(CHUNK_S * bytesPerSec), blockAlign);
    if (stepBytes <= 0 || chunkBytes <= 0) return { error: "Invalid audio format", reason: "unavailable" };

    const slices: { offsetS: number; filePos: number; len: number }[] = [];
    for (let off = 0; off < dataSize; off += stepBytes) {
      slices.push({
        offsetS: off / bytesPerSec,
        filePos: dataOffset + off,
        len: Math.min(chunkBytes, dataSize - off),
      });
    }

    const askOpts: DeepgramAskOptions = {
      diarize: opts.diarize ?? numChannels > 1,
      contentType: "audio/wav",
      retryBaseMs: opts.retryBaseMs,
    };
    const results = await mapWithConcurrency(slices, DEEPGRAM_CONCURRENCY, async (sl) => {
      const pcm = new Uint8Array(sl.len);
      let read = 0;
      while (read < sl.len) {
        const { bytesRead } = await fh.read(pcm, read, sl.len - read, sl.filePos + read);
        if (!bytesRead) break;
        read += bytesRead;
      }
      return deepgramWords(
        route.key,
        wavWrap(pcm.subarray(0, read), sampleRate, numChannels, bitsPerSample, audioFormat),
        opts.fillers ?? false,
        langs,
        terms,
        askOpts,
      );
    });

    const heard: { words: Word[]; language: string }[] = [];
    for (const r of results) {
      if ("error" in r) return failed(r);
      heard.push(r);
    }
    let words = mergeOverlappingWindows(slices.map((sl, k) => ({ offsetS: sl.offsetS, words: heard[k]!.words })));
    const count = new Map<string, number>();
    for (const h of heard) count.set(h.language, (count.get(h.language) ?? 0) + h.words.length);
    const language = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "en";

    const fix = speechCorrector(prefs.words);
    words = words.map((w) => ({ ...w, text: fix(w.text) }));
    const seconds = Math.round(words.length ? words[words.length - 1]!.end : durationS);
    bumpUsage(user.username, { cloudRuns: 1, cloudSeconds: seconds });
    void recordService({
      service: "DEEPGRAM_API_KEY",
      key: route.key,
      actor: user.username,
      label: opts.label ?? "Caption Studio: captions",
      units: (durationS || seconds) / 60,
      unit: "audio minutes",
    });
    return { words, language };
  } finally {
    await fh.close();
  }
}

/** Max audio upload to /api/transcribe (500 MB default: ~4.5 h of 16 kHz mono WAV or many hours of compressed audio). */
const TRANSCRIBE_MAX_BYTES = Math.max(100 * 1024 * 1024, Number(process.env.TRANSCRIBE_MAX_BYTES) || 500 * 1024 * 1024);
/** Bodies above this size stream to a scratch file and chunk off disk instead of buffering in RAM. */
const STREAM_TO_DISK_BYTES = 50 * 1024 * 1024;

/** Reads a request body up to `max` bytes, aborting early on chunked bodies that exceed the cap. */
async function readCapped(c: Context, max: number): Promise<Uint8Array | "too_large"> {
  if (Number(c.req.header("content-length") ?? 0) > max) return "too_large";
  const body = c.req.raw.body;
  if (!body) {
    const buf = new Uint8Array(await c.req.arrayBuffer());
    return buf.byteLength > max ? "too_large" : buf;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return "too_large";
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    out.set(ch, offset);
    offset += ch.byteLength;
  }
  return out;
}

/** Streams a large request body directly to a scratch file up to `max` bytes so > 100 MB uploads stay memory-light. */
export async function streamCappedToFile(c: Context, max: number, dest: string): Promise<{ bytes: number } | "too_large"> {
  if (Number(c.req.header("content-length") ?? 0) > max) return "too_large";
  const body = c.req.raw.body;
  if (!body) {
    const buf = new Uint8Array(await c.req.arrayBuffer());
    if (buf.byteLength > max) return "too_large";
    await writeFile(dest, buf);
    return { bytes: buf.byteLength };
  }
  const reader = body.getReader();
  const ws = createWriteStream(dest);
  let streamErr: Error | null = null;
  let onErrWait: ((err: Error) => void) | null = null;
  const onError = (err: Error) => {
    streamErr = err;
    const rej = onErrWait;
    onErrWait = null;
    rej?.(err);
  };
  ws.on("error", onError);
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        const closed = new Promise<void>((r) => (ws.closed ? r() : ws.once("close", r)));
        ws.destroy();
        await closed;
        await rm(dest, { force: true }).catch(() => {});
        return "too_large";
      }
      if (streamErr) throw streamErr;
      if (!ws.write(value)) {
        await new Promise<void>((res, rej) => {
          if (streamErr) return rej(streamErr);
          const handleDrain = () => {
            onErrWait = null;
            res();
          };
          onErrWait = (err) => {
            ws.off("drain", handleDrain);
            rej(err);
          };
          ws.once("drain", handleDrain);
        });
      }
    }
    if (streamErr) throw streamErr;
    await new Promise<void>((res, rej) => {
      if (streamErr) return rej(streamErr);
      const handleFinish = () => {
        onErrWait = null;
        res();
      };
      onErrWait = (err) => {
        ws.off("finish", handleFinish);
        rej(err);
      };
      ws.once("finish", handleFinish);
      ws.end();
    });
    return { bytes: total };
  } catch (e) {
    await reader.cancel().catch(() => {});
    ws.destroy();
    await rm(dest, { force: true }).catch(() => {});
    throw e;
  } finally {
    if (!ws.destroyed && !ws.writableFinished) ws.destroy();
    reader.releaseLock();
  }
}

/** Captions (a run that picked it) or a transcript (transcribeAsSet) from the person's OpenAI key: the sound (a file, or the bytes sent) is cut small for it first (transcribeFile). */
async function openaiCaptions(user: SessionUser, languages: string[] | undefined, audio: string | ArrayBuffer | Uint8Array): Promise<TranscriptionResult> {
  const scratch = path.join(env.dataDir, "library", "scratch");
  await mkdir(scratch, { recursive: true });
  const file = typeof audio === "string" ? audio : path.join(scratch, `captions-${randomUUID()}.wav`);
  if (typeof audio !== "string") await writeFile(file, new Uint8Array(audio));
  try {
    const t = await transcribeFile(file, user.username, scratch, file, {
      use: "captions", fillers: false, languages: languages?.length ? languages : readVoicePrefs(user.username).languages,
      route: { provider: "openai", key: keyFor(user, "OPENAI_API_KEY").key },
    });
    bumpUsage(user.username, { cloudRuns: 1, cloudSeconds: Math.round(t.words.at(-1)?.e ?? 0) });
    return { words: t.words.map((w) => ({ text: w.w, start: w.s, end: w.e })), language: t.language ?? "en" };
  } catch (e) {
    console.warn(`[transcribe] OpenAI captions for ${user.username}: ${e instanceof Error ? e.message : e}`);
    return { error: speechReasonLine(reasonOf(e), "openai"), reason: reasonOf(e) };
  } finally {
    if (typeof audio !== "string") await rm(file, { force: true });
  }
}

transcribeApp.post("/", async (c) => {
  const user = c.get("user");
  // the page says which project it transcribes for: one the server is captioning by itself (captions-job.ts, whose
  // own request names none) gets no second transcript, paid for a second time
  if (captioning.has(c.req.query("project") ?? "")) {
    return c.json({ error: "This project's captions are already being made", code: "CAPTIONING" }, 409);
  }
  // a workspace's videos are heard in its own language (Settings → Workspace → Details)
  const languages = await hereLanguages(user);
  // the engine this run picked (the page's picker: GET /available `engines`); none: the one Settings → AI → Voice gives captions
  const named = c.req.query("engine");
  const pick = pickedChoice(named) ?? undefined;
  if (named && !pick) return c.json({ error: "That is not one of the speech engines" }, 400);
  const pc = captionsComputer(user, languages, "captions", pick);
  // a picked model none of their computers holds is said, never written by another engine without a word
  if (pick?.engine === "local" && !pc && mayUseCloud(user)) return speechFail(c, "model-unavailable");
  const by = captionsKeyService(user, languages, pick); // the key's service that writes it when no computer does
  const written = `written by ${by === "openai" ? "OpenAI" : "Deepgram"}`;
  const accessError = pc ? null : cloudTranscribeBlock(user, KEY_OF[by]);
  if (accessError) return mayUseCloud(user) ? speechFail(c, "missing-key", by) : c.json({ error: accessError, code: "CLOUD_LOCKED" }, 403);

  const diarizeParam = c.req.query("diarize");
  const diarize = diarizeParam === "true" || diarizeParam === "1" ? true : undefined;
  const contentType = c.req.header("content-type");
  const contentLength = Number(c.req.header("content-length") ?? 0);

  if (contentLength > STREAM_TO_DISK_BYTES) {
    const scratch = path.join(env.dataDir, "library", "scratch");
    await mkdir(scratch, { recursive: true });
    const tmp = path.join(scratch, `upload-${randomUUID()}.audio`);
    try {
      const streamed = await streamCappedToFile(c, TRANSCRIBE_MAX_BYTES, tmp);
      if (streamed === "too_large") return c.json({ error: "That audio is too large" }, 413);
      if (!streamed.bytes) return c.json({ error: "No audio" }, 400);
      let note: string | undefined;
      if (pc) {
        try {
          const r = fixWords(await transcribeOnComputer(user.username, pc.model, pc.languages, tmp, CAPTION_LIMITS, termsOf(readVoicePrefs(user.username).words)), user.username);
          return c.json({ words: r.words, language: r.language ?? pc.languages[0] ?? null });
        } catch (e) {
          const why = computersWhy(e);
          if (cloudTranscribeBlock(user, KEY_OF[by])) return c.json({ error: why, code: "USE_BROWSER", why }, 503);
          note = `${why}: ${written}`;
        }
      }
      const result = by === "openai" ? await openaiCaptions(user, languages, tmp) : await transcribeWavFile(tmp, user, { languages, diarize, contentType });
      if ("error" in result) return speechFail(c, result.reason, by);
      return c.json(note ? { ...result, note } : result);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  const audioBytes = await readCapped(c, TRANSCRIBE_MAX_BYTES);
  if (audioBytes === "too_large") return c.json({ error: "That audio is too large" }, 413);
  if (!audioBytes.byteLength) return c.json({ error: "No audio" }, 400);
  const audio = audioBytes.buffer.slice(audioBytes.byteOffset, audioBytes.byteOffset + audioBytes.byteLength) as ArrayBuffer;
  // on their own computers; when those can't, their Deepgram key, else the page's own model (USE_BROWSER), said quietly
  let note: string | undefined;
  if (pc) {
    const r = await wordsFromComputer(user.username, pc, audio);
    if (!("why" in r)) return c.json({ words: r.words, language: r.language ?? pc.languages[0] ?? null });
    if (cloudTranscribeBlock(user, KEY_OF[by])) return c.json({ error: r.why, code: "USE_BROWSER", why: r.why }, 503);
    note = `${r.why}: ${written}`;
  }
  const result = by === "openai" ? await openaiCaptions(user, languages, audio) : await transcribeWav(audio, user, { languages, diarize, contentType });
  if ("error" in result) return speechFail(c, result.reason, by);
  return c.json(note ? { ...result, note } : result);
});

/**
 * What writes the mic down when the person's own computers can't: This Mac's own model when this server is This Mac
 * (lib/device-transcribe.ts), else the first key the person added (Deepgram, then OpenAI); null when there is none. A
 * server that is not This Mac never writes a recording with its own model.
 */
function micFallback(user: AuthVars["user"]): { route: Route; by: string } | null {
  if (deviceTranscribes()) return { route: { provider: "device" }, by: "written by this server's model" };
  if (!mayUseCloud(user)) return null;
  for (const e of ["deepgram", "openai"] as const) {
    const k = keyFor(user, e === "deepgram" ? "DEEPGRAM_API_KEY" : "OPENAI_API_KEY");
    if (!k.missing) return { route: { provider: e, key: k.key }, by: `written by ${e === "deepgram" ? "Deepgram" : "OpenAI"}` };
  }
  return null;
}

/** Longest recording the mic takes: two minutes are 3.8 MB as the browser's WAV, under 1 MB as the phone's AAC. */
const MIC_MAX_BYTES = 10 * 1024 * 1024;

/** A short recording in the request body into a scratch file (the mic's and the live words'), or the answer refusing it. */
export async function micUpload(c: Context, max: number): Promise<{ src: string; scratch: string } | Response> {
  const audio = await readCapped(c, max);
  if (audio === "too_large") return c.json({ error: "That recording is too long" }, 413);
  if (!audio.byteLength) return c.json({ error: "No audio" }, 400);
  const scratch = path.join(env.dataDir, "library", "scratch");
  await mkdir(scratch, { recursive: true });
  const src = path.join(scratch, `mic-${randomUUID()}`);
  await writeFile(src, audio);
  return { src, scratch };
}

/**
 * Talking to the assistant (the web dock's mic and the phone's): a short recording in any common sound format (WAV, the
 * phone's m4a) → `{ text, language, engine }`, written down by the engine the person chose for `mic` (Settings → AI →
 * Voice, speechFor) in their languages. Auto is their computers or This Mac's model first, then a key they added. On
 * their own computers, when those can't (off, busy, slow, failing: MIC_LIMITS) it is written another way (micFallback)
 * with a `note` saying so. A failure answers 422 SPEECH with its reason (speechFail). The text is never sent anywhere
 * from here: it goes into the message box. A caller may pick for one recording (the Mac app's dictation: Settings →
 * Dictation): `engine`, a key's service or a model as `engine/model`, and `languages`, the codes spoken ("en,et").
 */
transcribeApp.post("/mic", async (c) => {
  const user = c.get("user");
  const named = c.req.query("engine");
  const pick = pickedChoice(named) ?? undefined;
  if (named && !pick) return c.json({ error: "That is not one of the speech engines" }, 400);
  const spoken = (c.req.query("languages") ?? "").split(",").filter(isLanguage);
  const languages = spoken.length ? spoken : undefined;
  const s = speechFor(user, "mic", languages, pick);
  // no engine: the key to add, or a computer with a speech model to turn on
  if ("needs" in s) return "key" in s && s.key ? speechFail(c, "missing-key") : speechFail(c, "computer-off", "local");
  if (s.engine !== "local" && !mayUseCloud(user)) return c.json({ error: "Transcription is locked for this account", code: "CLOUD_LOCKED" }, 403);
  const up = await micUpload(c, MIC_MAX_BYTES);
  if (up instanceof Response) return up;
  const { src, scratch } = up;
  const said = (t: Awaited<ReturnType<typeof transcribeFile>>, note?: string) =>
    c.json({ text: t.segments.map((seg) => seg.text).join(" ").trim(), language: t.language, engine: t.provider, ...(note ? { note } : {}) });
  const how = { use: "mic" as const, fillers: false, soon: true, languages, ...(pick ? { route: transcribeRoute(user.username, "mic", languages, pick) } : {}) };
  try {
    if (s.engine === "local" && s.on === "computers") {
      try {
        return said(await transcribeFile(src, user.username, scratch, src, how));
      } catch (e) {
        console.warn(`[transcribe] mic for ${user.username} not from their computers: ${e instanceof Error ? e.message : e}`);
        const other = micFallback(user);
        if (!other) return speechFail(c, reasonOf(e), "local");
        return said(await transcribeFile(src, user.username, scratch, src, { ...how, route: other.route }), `${computersWhy(e)}: ${other.by}`);
      }
    }
    return said(await transcribeFile(src, user.username, scratch, src, how));
  } catch (e) {
    if (e instanceof NeedsKey) return speechFail(c, "missing-key");
    if (e instanceof SpeechFailure) return speechFail(c, e.reason, e.engine);
    console.warn(`[transcribe] mic for ${user.username} failed: ${e instanceof Error ? e.message : e}`);
    return speechFail(c, reasonOf(e), s.engine);
  } finally {
    await rm(src, { force: true });
  }
});
