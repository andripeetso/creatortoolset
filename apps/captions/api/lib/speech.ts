import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { env } from "./env";
import { keyFor } from "../my-keys";
import { ModelNotReady, deviceTranscribes } from "./device-transcribe";
import { ComputerBusy, ComputerOff, isMac, servesSoon, speechComputers } from "./computer-transcribe";
import { isOnline } from "./devices";
import { isOutOfCredits } from "../credits";
import { checkSpeechWords } from "./speech-words";
import type { Device } from "../../contracts/providers";
import {
  DEFAULT_VOICE_PREFS, EDITOR_COMPUTER_MODEL, SPEECH_USES, STT_ENGINES, STT_MODELS, isLanguage, speechReasonLine,
  type SpeechReason, type SpeechUse, type SttChoice, type SttEngine, type SttResolved, type VoicePrefs,
} from "../../contracts/voice";

/** A speech call that failed for a reason the person can act on (422 SPEECH, api/transcribe.ts). Its message is the sentence. */
export class SpeechFailure extends Error {
  constructor(readonly reason: SpeechReason, readonly engine?: string) {
    super(speechReasonLine(reason, engine));
  }
}

/** A key service's answer to a failed call, as a reason: out of credit or over a limit, a key it refused, a model it lacks. */
export function providerReason(status: number, detail: string): SpeechReason {
  if (isOutOfCredits(status, detail)) return "out-of-credit";
  if (status === 429) return "rate-limit";
  if (status === 401 || status === 403) return "rejected-key";
  if (status === 404 || /model/i.test(detail) && /not (found|available)|does not exist/i.test(detail)) return "model-unavailable";
  return "unavailable";
}

/** Why a local run failed, as a reason: the person's computers off or busy, the server's model missing, else unavailable. */
export function reasonOf(e: unknown): SpeechReason {
  if (e instanceof SpeechFailure) return e.reason;
  if (e instanceof ComputerOff || e instanceof ComputerBusy) return "computer-off";
  if (e instanceof ModelNotReady) return "model-unavailable";
  if (e instanceof Error && /did not transcribe it in/.test(e.message)) return "computer-off";
  return "unavailable";
}

/**
 * The one place that decides which engine turns speech into text, for whom and for what (contracts/voice.ts). Every
 * speech-to-text call asks `speechFor`; nothing else reads the voice prefs.
 */

type Actor = Parameters<typeof keyFor>[0];
type Engine = Exclude<SttEngine, "auto">;

const fileOf = (username: string) => path.join(env.dataDir, "voice-prefs", `${username}.json`);
const userOf = (actor: Actor) => (typeof actor === "string" ? actor : actor?.username) ?? "";

/** The languages `actor`'s speech is heard in: `languages` (a workspace's or an edit's), else their own list (Settings → AI → Voice). */
export const spokenFor = (actor: Actor, languages?: string[]): string[] => (languages?.length ? languages : readVoicePrefs(userOf(actor)).languages);

export function readVoicePrefs(username: string): VoicePrefs {
  try {
    const kept = JSON.parse(readFileSync(fileOf(username), "utf-8")) as Partial<VoicePrefs>;
    return { languages: kept.languages ?? [], stt: { default: kept.stt?.default ?? { engine: "auto" }, per: kept.stt?.per ?? {} }, words: kept.words ?? [] };
  } catch {
    return structuredClone(DEFAULT_VOICE_PREFS);
  }
}

const choiceError = (c: unknown): string | null => {
  const o = c as SttChoice | null;
  if (!o || typeof o !== "object" || !STT_ENGINES.includes(o.engine)) return `engine is one of ${STT_ENGINES.join(", ")}`;
  if (o.model !== undefined && !STT_MODELS.some((m) => m.id === o.model && m.engine === o.engine)) return `${o.model} is not a ${o.engine} model`;
  return null;
};

/** One run's engine as a page names it ("deepgram/nova-3", "local/parakeet-tdt-0.6b-v3"), or null: not a model of that engine. */
export function pickedChoice(named: string | undefined): SttChoice | null {
  const [engine, model] = (named ?? "").split("/");
  const c = { engine, model } as SttChoice;
  return model && engine !== "auto" && !choiceError(c) ? c : null;
}

/** Apply a change; an unknown value is an error, a missing one keeps what was there. `per.<use>: null` clears a use. */
export function writeVoicePrefs(username: string, b: Record<string, unknown>): VoicePrefs | string {
  const next = readVoicePrefs(username);
  if (b.languages !== undefined) {
    if (!Array.isArray(b.languages) || !b.languages.every(isLanguage)) return "languages is a list of two-letter codes (empty: detect it)";
    next.languages = [...new Set(b.languages as string[])];
  }
  if (b.words !== undefined) {
    const words = checkSpeechWords(b.words);
    if (typeof words === "string") return words;
    next.words = words;
  }
  const stt = b.stt as { default?: unknown; per?: Record<string, unknown> } | undefined;
  if (stt?.default !== undefined) {
    const e = choiceError(stt.default);
    if (e) return e;
    next.stt.default = stt.default as SttChoice;
  }
  for (const [use, c] of Object.entries(stt?.per ?? {})) {
    if (!SPEECH_USES.includes(use as SpeechUse)) return `${use} is not one of ${SPEECH_USES.join(", ")}`;
    if (c === null) {
      delete next.stt.per[use as SpeechUse];
      continue;
    }
    const e = choiceError(c);
    if (e) return e;
    next.stt.per[use as SpeechUse] = c as SttChoice;
  }
  const file = fileOf(username);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(next));
  renameSync(`${file}.tmp`, file);
  return next;
}

/** The account's computers that `use` may run on: for the AI Editor only the ones, not Macs (isMac), that have EDITOR_COMPUTER_MODEL. */
function computersFor(actor: Actor, use: SpeechUse | undefined) {
  if (!use) return [];
  const mine = speechComputers(userOf(actor));
  return use === "editor" ? mine.filter((d) => d.stt?.held.includes(EDITOR_COMPUTER_MODEL) && !isMac(d)) : mine;
}

/** The models a computer offers `use`: the mic only the ones it hears at once (a Mac's loaded one: servesSoon). */
const heldFor = (d: Device, use: SpeechUse | undefined) => (d.stt?.held ?? []).filter((m) => use !== "mic" || servesSoon(d, m));

/**
 * Engines that can serve `use` for this account now: a key it has, the server itself (not the AI Editor), or a computer
 * of its own with a speech model (computersFor). No use: the ones every use can run.
 */
export function availableEngines(actor: Actor, use?: SpeechUse): Engine[] {
  const out: Engine[] = [];
  if (!keyFor(actor, "DEEPGRAM_API_KEY").missing) out.push("deepgram");
  if (!keyFor(actor, "OPENAI_API_KEY").missing) out.push("openai");
  if ((use !== "editor" && deviceTranscribes()) || computersFor(actor, use).some((d) => heldFor(d, use).length)) out.push("local");
  return out;
}

/** availableEngines for each use, for the Voice page's per-use rows. */
export const availableFor = (actor: Actor): Record<SpeechUse, Engine[]> =>
  Object.fromEntries(SPEECH_USES.map((use) => [use, availableEngines(actor, use)])) as Record<SpeechUse, Engine[]>;

const NEEDS: Record<Engine, string> = {
  deepgram: "Needs a Deepgram key",
  openai: "Needs an OpenAI key",
  local: "Needs a speech model on one of your computers",
};
const KEY: Partial<Record<Engine, "DEEPGRAM_API_KEY" | "OPENAI_API_KEY">> = { deepgram: "DEEPGRAM_API_KEY", openai: "OPENAI_API_KEY" };
/** Why the AI Editor, set to run on the person's computers, runs on Deepgram (the row's quiet line). */
const EDITOR_ENGLISH_ONLY = "Runs on Deepgram: your computers are used for edits in English only.";
const EDITOR_MODEL_ONLY = "Runs on Deepgram: your computers are used with Parakeet only.";
const EDITOR_ROW_ONLY = "Runs on Deepgram: your computers are used only when chosen on this row.";
const englishOnly = (langs: string[]) => langs.length === 1 && langs[0] === "en";

/** `on`: a local model runs on the server itself (lib/device-transcribe.ts) or on the person's computers (lib/computer-transcribe.ts). */
export type Speech =
  | { engine: "deepgram" | "openai"; model: string; key: string; languages: string[]; note?: string }
  | { engine: "local"; model: string; languages: string[]; on: "server" | "computers" };

/**
 * A local model for this account. A chosen one runs where it can: the server's own on the server (where it runs on its
 * owner's computer), a downloaded one on the person's computers, waiting for one that is off. None chosen: the first in
 * STT_MODELS that hears these languages (none: one that hears every language) on a computer that is on; else the
 * server's own; else one on a computer that is off.
 */
function localFor(actor: Actor, use: SpeechUse, chosen: string | undefined, langs: string[]): { model: string; on: "server" | "computers" } | { needs: string } {
  const mine = computersFor(actor, use);
  const kept = (id: string) => mine.filter((d) => heldFor(d, use).includes(id));
  if (chosen) {
    const m = STT_MODELS.find((x) => x.id === chosen)!;
    if (!m.computer) return deviceTranscribes() ? { model: chosen, on: "server" } : { needs: NEEDS.local };
    if (kept(chosen).length) return { model: chosen, on: "computers" };
    // the mic on a Mac that has it but not loaded (its dictation off, or on another model or engine): says why
    const notLoaded = use === "mic" && mine.some((d) => d.stt?.held.includes(chosen));
    return { needs: notLoaded ? `Needs dictation on with ${m.name} on your Mac` : `Needs ${m.name} on one of your computers` };
  }
  const hears = (m: (typeof STT_MODELS)[number]) => m.languages === "many" || (langs.length > 0 && langs.every((l) => m.languages.includes(l)));
  const fit = STT_MODELS.filter((m) => m.computer && hears(m) && kept(m.id).length);
  const on = fit.find((m) => kept(m.id).some((d) => isOnline(d.id))) ?? (deviceTranscribes() ? undefined : fit[0]);
  if (on) return { model: on.id, on: "computers" };
  return deviceTranscribes() ? { model: "whisper-base", on: "server" } : { needs: NEEDS.local };
}

/** The AI Editor on Deepgram, with why (`note`), when its computers can't hear this edit. */
function onDeepgram(actor: Actor, languages: string[], note: string): Speech | { needs: string; key: "DEEPGRAM_API_KEY" } {
  const k = keyFor(actor, "DEEPGRAM_API_KEY");
  return k.missing ? { needs: NEEDS.deepgram, key: "DEEPGRAM_API_KEY" } : { engine: "deepgram", model: "nova-3", key: k.key, languages, note };
}

/**
 * `auto` order, the same for every use: a speech model on the person's own computers first (no key, no bill), then a
 * key, then This Mac's built-in model (speechFor). A key's service goes ahead of their own model only where the person
 * picked its engine on the row (Settings → Voice). The editor's rules for the computers (its own row, English) stay.
 */
const AUTO_ORDER: Engine[] = ["local", "deepgram", "openai"];

/**
 * What `use` runs on for `actor`: their choice for that use, else their default; `auto` is the first that serves them
 * (a model on their own computers or This Mac, then Deepgram, then OpenAI: localFor).`languages` (a workspace's or an edit's:
 * lib/video-languages.ts) win over the person's own list. Null + why when nothing can serve them.
 * The AI Editor runs on their computers only when they picked it on its own row (never on `auto` or the Default), with
 * EDITOR_COMPUTER_MODEL, for an edit in English alone; anything else is Deepgram, as the editor ran before (onDeepgram).
 * `pick`: this choice instead of theirs, for one run (Caption Studio's engine picker: pickedChoice).
 */
export function speechFor(actor: Actor, use: SpeechUse | "default", languages?: string[], pick?: SttChoice): Speech | { needs: string; key?: "DEEPGRAM_API_KEY" | "OPENAI_API_KEY" } {
  const prefs = readVoicePrefs(userOf(actor));
  const choice = pick ?? ((use !== "default" && prefs.stt.per[use]) || prefs.stt.default);
  const langs = languages?.length ? languages : prefs.languages;
  const can = availableEngines(actor, use === "default" ? "transcripts" : use);
  let engine = choice.engine === "auto" ? AUTO_ORDER.find((e) => can.includes(e) && (use !== "editor" || e !== "local")) : choice.engine;
  if (!engine) return { needs: "Add your Deepgram (or OpenAI) key in Settings → API keys", key: "DEEPGRAM_API_KEY" };
  // the default row stands for every use: a local model on it is read as the transcripts'
  const as: SpeechUse = use === "default" ? "transcripts" : use;
  // `auto` puts a model the person downloaded first, not This Mac's built-in one (its smallest) or a computer whose
  // models do not hear these languages: a key they have writes those (the mic keeps its own order, as before)
  if (choice.engine === "auto" && engine === "local" && as !== "mic") {
    const l = localFor(actor, as, undefined, langs);
    const key = AUTO_ORDER.find((e) => e !== "local" && can.includes(e));
    if (key && ("needs" in l || l.on === "server")) engine = key;
  }
  const chosen = (choice.engine === engine && choice.model) || undefined;
  if (engine === "local" && use === "editor") {
    const why = !prefs.stt.per.editor ? EDITOR_ROW_ONLY
      : chosen && chosen !== EDITOR_COMPUTER_MODEL ? EDITOR_MODEL_ONLY
      : englishOnly(langs) ? null : EDITOR_ENGLISH_ONLY;
    if (why) return onDeepgram(actor, langs, why);
    const l = localFor(actor, use, EDITOR_COMPUTER_MODEL, langs);
    return "needs" in l ? l : { engine, ...l, languages: langs };
  }
  // the mic on its own computers says which one it needs (a Mac's model loaded: localFor), not only that one is needed
  if (!can.includes(engine) && !(engine === "local" && as === "mic" && chosen)) return { needs: NEEDS[engine], ...(KEY[engine] ? { key: KEY[engine] } : {}) };
  if (engine === "local") {
    const l = localFor(actor, as, chosen, langs);
    return "needs" in l ? l : { engine, ...l, languages: langs };
  }
  const model = chosen || STT_MODELS.find((m) => m.engine === engine)!.id;
  const name = engine === "deepgram" ? "DEEPGRAM_API_KEY" : "OPENAI_API_KEY";
  return { engine, model, key: keyFor(actor, name).key, languages: langs };
}

/** One use (or the default) as it resolves now, for the Voice page. */
export function resolvedOne(actor: Actor, use: SpeechUse | "default"): SttResolved {
  const s = speechFor(actor, use);
  if ("needs" in s) return { use, ...s };
  return { use, engine: s.engine, model: s.model, ...(s.engine !== "local" && s.note ? { note: s.note } : {}) };
}

/**
 * What a job run on one of the person's own computers is told (the AI Editor's claim): the engine and model `speechFor`
 * picks, never the key (that computer uses its own), and the languages, which go along even when no engine serves
 * this account here.
 */
export function speechJob(actor: Actor, use: SpeechUse, languages?: string[]): { engine?: Engine; model?: string; languages: string[] } {
  const s = speechFor(actor, use, languages);
  if ("needs" in s) return { languages: languages?.length ? languages : readVoicePrefs(userOf(actor)).languages };
  return { engine: s.engine, model: s.model, languages: s.languages };
}

/** Every use as it resolves now, for the Voice page. */
export const resolvedFor = (actor: Actor): SttResolved[] => SPEECH_USES.map((use) => resolvedOne(actor, use));
