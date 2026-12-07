import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { CARDS_DRAW_KIND, type CardAudioSignal, type CardsDraw } from "../../../contracts/devices";
import type { Timeline } from "../../../contracts/editor";
import { animatorCardsDraw, animatorUploadMode, isAnimatorVersion, saveAnimatorCard } from "../../animator-store";
import { libraryDb } from "../../library/db";
import { wordsFor } from "../revise";
import { timelineWords, type TimelineWord } from "../rhythm";
import { readDraft, readStep } from "../store";
import { cardWindow, placeAt } from "./place";
import { cardAudioFile, cardClipFile, cardFile, cardScriptFile, MAX_CARD_SECONDS, MIN_CARD_SECONDS, readCards, scriptFile, STILLS, type CardsState, type PlannedCard } from "./state";

/**
 * The server's side of a `cards-draw` step (contracts/devices.ts): what the Mac that holds the step is to draw, and
 * what it sends back. Both ask for the step by its job id and answer only the device that claimed it and still holds
 * it, so a draw taken back takes nothing more. What a Mac sends lands beside the cards as the draw that is out; the
 * card step takes it up when the draw ends (step.ts).
 */

/** A clip is a few megabytes for short cards, up to ~200 MB for a full 300 s visualizer/motion graphic. */
const CLIP_MAX = 200 * 1024 * 1024;
const STILL_MAX = 5 * 1024 * 1024;
const CARD_WORDS_MAX = 200;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

/** Whether a draw failed because a card exceeded its Mac rendering time limit (CardJobs.swift `cardFailure`). */
export const scriptTimedOut = (why: string | null | undefined) => /\bCard \d+ of \d+ took longer than \d+ seconds to draw\./.test(why ?? "");

/**
 * Whether a draw failed because the script threw or timed out on a card: the Mac's sentence says so in its own words
 * (CardJobs.swift `cardFailure`). Drawn again unchanged, the same script throws or times out the same way, so the card
 * step asks the AI to fix or simplify it instead of retrying 3x.
 */
export const scriptThrew = (why: string | null | undefined) => /\bCard \d+ of \d+ has a script that failed \(/.test(why ?? "") || scriptTimedOut(why);

/** Whether an older Mac app rejected a >30 s card sheet (CardJobs.swift old maxSeconds = 30). */
export const macRejectedLongCard = (why: string | null | undefined) => /a card's length must be up to \d+ seconds/i.test(why ?? "");

/** The cards-draw step this device holds, as its raw version_id; null when it holds no such step. */
function heldVersion(device: string, job: number): string | null {
  const row = libraryDb().prepare("SELECT version_id FROM edit_jobs WHERE id = ? AND device = ? AND state = 'running' AND kind = ?").get(job, device, CARDS_DRAW_KIND) as
    | { version_id: string }
    | undefined;
  return row?.version_id ?? null;
}

/** The cards-draw step this device holds, as its edit and version; null when it holds no such step. */
function held(device: string, job: number): { editId: string; variant: string } | null {
  const vid = heldVersion(device, job);
  if (!vid || isAnimatorVersion(vid)) return null;
  const cut = vid.indexOf(":");
  return { editId: vid.slice(0, cut), variant: vid.slice(cut + 1) };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Spoken words overlapping [startS, endS] on the timeline, shifted relative to the card's start (0..cardSeconds). */
function cardWordsIn(allWords: TimelineWord[], startS: number, endS: number, cardSeconds: number): { w: string; at: number; end: number }[] {
  if (!allWords.length || !(endS > startS)) return [];
  const out: { w: string; at: number; end: number }[] = [];
  for (const word of allWords) {
    if (word.end <= startS) continue;
    if (word.at >= endS) break;
    const at = Math.max(0, round3(word.at - startS));
    const end = Math.min(cardSeconds, round3(word.end - startS));
    if (end > at) {
      out.push({ w: word.w, at, end });
      if (out.length >= CARD_WORDS_MAX) break;
    }
  }
  return out;
}

/** Synchronously reads a card's precomputed audio envelope sidecar (`cards/<variant>/audio/<id>.json`), or undefined. */
function readCardAudio(editId: string, variant: string, cardId: string): CardAudioSignal | undefined {
  const file = cardAudioFile(editId, variant, cardId);
  if (!file) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<CardAudioSignal> | null;
    if (
      raw &&
      Array.isArray(raw.rms) &&
      raw.rms.length > 0 &&
      Array.isArray(raw.bass) &&
      Array.isArray(raw.beats) &&
      typeof raw.fps === "number" &&
      Number.isFinite(raw.fps) &&
      raw.fps > 0
    ) {
      return { rms: raw.rms, bass: raw.bass, beats: raw.beats, fps: raw.fps };
    }
  } catch {
    /* missing or unreadable audio sidecar */
  }
  return undefined;
}

/** Builds a `CardsDraw` payload for the pending cards of an edit version (shared by Mac `cardsDraw` and server fallback). */
export function buildCardsDraw(editId: string, variant: string, st: CardsState, tlOverride?: Timeline): CardsDraw | null {
  const todo = (st.cards?.filter((c) => !st.kept?.includes(c.id))) || [];
  if (!todo.length || !st.width || !st.height || !st.fps) return null;
  let script = "";
  try {
    script = readFileSync(scriptFile(editId, variant), "utf8");
  } catch {
    /* missing shared script is allowed when every pending card has its own per-card script */
  }
  const hasShared = script.trim().length > 0;
  const tl = tlOverride ?? readDraft(editId, variant)?.timeline;
  const allWords = tl ? timelineWords(tl, wordsFor(tl)) : [];
  const planLines = tl && todo.some((c) => !c.at) ? (readStep(editId, "plan")?.plans.find((p) => p.name === variant)?.lines ?? []) : [];
  const windowOf = (c: PlannedCard): { from: number; to: number } | null => {
    if (!tl) return null;
    if (c.at) return placeAt(tl, c.at, c.anchor);
    const line = planLines.find((l) => l.take.first === c.first && l.take.last === c.last)?.line;
    const w = line ? cardWindow(tl, line, c.whole) : null;
    return w ? { from: w.rec / tl.fps, to: (w.rec + w.len) / tl.fps } : null;
  };
  const cards: CardsDraw["cards"] = [];
  for (const c of todo) {
    let cardScript: string | undefined;
    if (c.customScript === true) {
      const sf = cardScriptFile(editId, variant, c.id);
      if (sf) {
        try {
          const text = readFileSync(sf, "utf8");
          if (text.trim().length > 0) cardScript = text;
        } catch {
          /* missing per-card script */
        }
      }
      if (!cardScript) return null;
    } else if (!hasShared) {
      return null;
    }
    const cardSeconds = Math.min(MAX_CARD_SECONDS, Math.max(MIN_CARD_SECONDS, c.seconds));
    const win = windowOf(c);
    const words = win ? cardWordsIn(allWords, win.from, win.to, cardSeconds) : [];
    const audio = readCardAudio(editId, variant, c.id);
    cards.push({
      id: c.id,
      seconds: cardSeconds,
      ...(c.mode === "overlay" ? { transparent: true } : {}),
      ...(cardScript ? { script: cardScript } : {}),
      content: {
        id: c.id,
        text: c.text,
        line: c.line ?? "",
        seconds: cardSeconds,
        width: st.width,
        height: st.height,
        fps: st.fps,
        words,
        ...(audio ? { audio } : {}),
        ...(c.mode ? { mode: c.mode } : {}),
        ...(c.note ? { note: c.note } : {}),
      },
    });
  }
  return {
    width: st.width,
    height: st.height,
    fps: st.fps,
    script,
    cards,
  };
}

/** GET …/job/:id/cards: the shared/per-card scripts and the cards to draw. */
export function cardsDraw(device: string, job: number): CardsDraw | null {
  const vid = heldVersion(device, job);
  if (isAnimatorVersion(vid)) return animatorCardsDraw(vid!);
  const at = held(device, job);
  const st = at && readCards(at.editId, at.variant);
  if (!at || !st) return null;
  return buildCardsDraw(at.editId, at.variant, st);
}

/** Validates clip + 3 PNG still uploads shared by Editor cards and standalone Animator jobs. */
async function parseCardUpload(clip: unknown, stills: unknown, overlay: boolean): Promise<{ film: Buffer; pictures: Buffer[] } | string> {
  const three = [stills].flat();
  if (!(clip instanceof File) || three.length !== STILLS.length || !three.every((s): s is File => s instanceof File)) return "Send clip, and still three times";
  if (!clip.size || clip.size > CLIP_MAX || three.some((s) => !s.size || s.size > STILL_MAX)) return "A file is empty or too big";
  const film = Buffer.from(await clip.arrayBuffer());
  const pictures = await Promise.all(three.map(async (s) => Buffer.from(await s.arrayBuffer())));
  if (overlay) {
    if (!film.subarray(0, 4).equals(WEBM)) return "clip is not a webm";
  } else {
    if (film.subarray(4, 8).toString("latin1") !== "ftyp") return "clip is not an mp4";
  }
  if (!pictures.every((p) => p.subarray(0, 4).equals(PNG))) return "A still is not a PNG";
  return { film, pictures };
}

/**
 * POST …/job/:id/cards/:cardId: one card's clip and its three stills (first, middle, last). The id must be a card of
 * the plan: it names the files, and nothing else of the request does. A card sent again (a draw tried again draws
 * every card again) replaces the one before.
 * Returns what is wrong, or null when it was kept; "Not found" when the device holds no such step or card.
 */
export async function saveCard(device: string, job: number, cardId: string, clip: unknown, stills: unknown): Promise<string | null> {
  const vid = heldVersion(device, job);
  if (isAnimatorVersion(vid)) {
    const mode = animatorUploadMode(vid!, cardId);
    if (!mode) return "Not found";
    const parsed = await parseCardUpload(clip, stills, mode === "overlay");
    if (typeof parsed === "string") return parsed;
    return saveAnimatorCard(vid!, mode, parsed.film, parsed.pictures);
  }
  const at = held(device, job);
  const card = at && readCards(at.editId, at.variant)?.cards?.find((c) => c.id === cardId);
  if (!at || !card) return "Not found";
  const parsed = await parseCardUpload(clip, stills, card.mode === "overlay");
  if (typeof parsed === "string") return parsed;
  const file = cardClipFile(at.editId, at.variant, card, true)!;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, parsed.film);
  for (const [k, s] of STILLS.entries()) await writeFile(cardFile(at.editId, at.variant, card.id, s, true)!, parsed.pictures[k]!);
  return null;
}
