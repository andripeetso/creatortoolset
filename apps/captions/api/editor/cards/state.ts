import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { EditCards, VideoOverlayTrackId } from "../../../contracts/editor";
import { writeJsonAtomic } from "../../library/media/run";
import { editDir } from "../store";

/**
 * What the card step keeps for one version, beside the edit's drafts:
 *   cards/<variant>.json            this state
 *   cards/<variant>/script.txt      the shared script the AI wrote. It is text here: nothing on the server and no page of the
 *                                   app runs it. It goes to a Mac through the device contract and runs in its sandbox.
 *   cards/<variant>/scripts/<id>.js optional per-card script (inert text here; runs only inside the Mac sandbox)
 *   cards/<variant>/<id>.(mp4|webm) a card's clip, with <id>.first.png, <id>.middle.png and <id>.last.png
 *   cards/<variant>/draw/…          what a Mac has sent of the draw that is out; taken up when the draw ends
 * Every number here is a cap in code.
 */

/** Cards a version gets at most (c1..c24; matches Mac CardSheet.maxCards). */
export const MAX_CARDS = 24;
/** Cards an automatic plan call picks at most (keeps auto-planned edits restrained while explicit card_make gets full MAX_CARDS headroom). */
export const PLAN_MAX_CARDS = 12;
/** Characters on a card at most. */
export const CARD_TEXT_MAX = 160;
/** Characters in a card's per-card creative direction note at most. */
export const CARD_NOTE_MAX = 1000;
/** Shortest card duration in seconds (supports snappy meme squiggles, reaction pop-ups, stingers). */
export const MIN_CARD_SECONDS = 0.2;
/** Seconds a card lasts at most (supports long continuous overlays, lower-thirds, and visualizers). */
export const MAX_CARD_SECONDS = 300;
/** The longest script taken from the AI, in characters. A longer answer is refused, never cut. */
export const SCRIPT_MAX = 60_000;
/** A version's cards are sent to be drawn at most this many times: the script as made, its fix when it threw on the Mac, and once more when the look at the stills corrects it. */
export const MAX_DRAWS = 3;
/** AI calls a version's cards take at most: plan, make, fix, look. The fourth only for a version whose script threw and was fixed. */
export const MAX_CALLS = 4;
/** The Mac's words about a script that threw, in characters, that the fix call carries at most. */
export const ERROR_MAX = 500;
/** Notes this step writes start with this. */
export const CARDS_NOTE = "Cards: ";

export const STILLS = ["first", "middle", "last"] as const;

export type CardMode = "cutaway" | "overlay";
export type CardExt = "mp4" | "webm";

/** Visual impact cue emitted by a card script (`card.cue?.(atSeconds, kind, label)`) for exact SFX placement. */
export interface CardCue {
  /** Seconds from the card's start (`0 <= at <= card.seconds`). */
  at: number;
  /** Cue kind (e.g. "pop", "whoosh", "tear", "impact", "chime"). */
  kind: string;
  /** Optional human-readable description of the visual moment (e.g. "gift lands"). */
  label?: string;
}

/** Maximum number of cues retained per card. */
export const MAX_CARD_CUES = 100;
/** Deduplication window in seconds for cues of the same kind. */
export const CARD_CUE_DEDUPE_S = 0.04;

export interface PlannedCard {
  /** c1..c24 */
  id: string;
  text: string;
  /** the take of the line it sits on (its first and last sentence): a script run again gives lines new ids, never new takes */
  first?: number;
  last?: number;
  /** the words that take speaks; absent for a card placed by `at` */
  line?: string;
  /** how long it shows */
  seconds: number;
  /** a person's note asked for it over the whole line (the last one too): it covers the line's whole shot */
  whole?: true;
  /** placed over these seconds of the cut (a request, routes.ts), not over a line */
  at?: { from: number; to: number };
  /** the source frame `at` started on when it was asked for (place.ts anchorOf): a later cut places it on that footage */
  anchor?: { src: string; in: number };
  /** "overlay": transparent WebM VP9+alpha composited over footage (default V3); "cutaway" (default): opaque H.264 on V2 */
  mode?: CardMode;
  /** target video overlay track V2..V9 (defaults to V3 for overlay, V2 for cutaway) */
  track?: VideoOverlayTrackId;
  /** optional creative direction for this specific card */
  note?: string;
  /** true when this card's script was provided directly (stored in cardScriptFile), bypassing server AI script generation */
  customScript?: true;
  /** incremented each time this card's clip is redrawn, used to bust FilmCraft & Web NLE media caches */
  rev?: number;
}

export interface CardsState {
  /** the animation style the cards are made in */
  style: string;
  /** AI calls made so far */
  calls: number;
  /** what the plan call gave; absent until it has run */
  cards?: PlannedCard[];
  /** how many of the edit's notes (EditMeta.feedback) the plan was made with: a newer note plans the cards again */
  notes?: number;
  /** fingerprint of EditMeta.feedback when these cards were planned: detects new notes even past EDIT_FEEDBACK_MAX (60) */
  notesKey?: string;
  /** the size and rate the Mac draws at */
  width?: number;
  height?: number;
  fps?: number;
  /** how many times a Mac was asked to draw */
  draws: number;
  /** a draw is out since then */
  askedAt?: number;
  /** the stills were looked at (or there was no reason to) */
  looked?: boolean;
  /** the Mac's words when the script as made threw on it, until the fix is sent to be drawn */
  threw?: string;
  /** the fix was asked for (once a version) */
  fixed?: boolean;
  /** the cards that have a clip */
  drawn: string[];
  /** cards kept from before a request (routes.ts): their clips stay, and the script and draw leave them out */
  kept?: string[];
  /** cards currently placed on V2..V9 by the last place() run */
  placed?: string[];
  /** line-based cards are being re-planned after a new note while drawn `at` cards stay kept */
  replan?: true;
  /** the cards whose still the person put in the style's Made & liked */
  liked: string[];
  /** why the version has no cards, or not all of them */
  note?: string;
  /** the cards the cut as it is now has no room for, each with why */
  left?: string[];
  /** nothing more to make: a later cut places what is here, with no AI call */
  done?: boolean;
  /** an edit in passes: the look sheet of the drawn cards was made then (sheetFile) and waits for the person's go or note */
  sheet?: { at: number };
  /** the person's go on the look sheet: the cards are laid on the cut */
  go?: true;
  /** the person's note on the last look sheet: the cards are made again with it */
  sheetNote?: string;
  /** how many notes these cards were made again for (each a new plan, script and draw): MAX_SHEET_NOTES at most */
  sheetNotes?: number;
}

/** Fingerprint of an edit's feedback list: changes whenever a new note arrives, even once length hits EDIT_FEEDBACK_MAX. */
export function notesKeyOf(feedback?: readonly { at: number; text: string }[]): string {
  const list = feedback ?? [];
  const last = list.at(-1);
  return `${list.length}:${last?.at ?? 0}:${last?.text.slice(0, 64) ?? ""}`;
}

/** A version's card state before anything is made for it. */
export const emptyCards = (style: string): CardsState => ({ style, calls: 0, draws: 0, drawn: [], liked: [] });

const VARIANT = /^(v[1-9]|m[1-9]\d?)$/; // a draft's name, as store.ts has it
export const CARD_ID_RE = /^c(?:[1-9]|1\d|2[0-4])$/;

export const cardExtOf = (card: Pick<PlannedCard, "mode"> | undefined): CardExt =>
  card?.mode === "overlay" ? "webm" : "mp4";

export const cardTrackOf = (card: Pick<PlannedCard, "mode" | "track"> | undefined): VideoOverlayTrackId =>
  card?.track ?? (card?.mode === "overlay" ? "V3" : "V2");

/** The folder a version's script and clips are in, relative to the edit's folder (a timeline source's `file` starts with it). */
export const cardsFolder = (variant: string) => `cards/${variant}`;
const stateFile = (editId: string, variant: string) => path.join(editDir(editId), "cards", `${variant}.json`);
export const cardsDir = (editId: string, variant: string) => path.join(editDir(editId), cardsFolder(variant));
export const scriptFile = (editId: string, variant: string) => path.join(cardsDir(editId, variant), "script.txt");
/** Optional per-card script file (inert text on server; runs only inside the Mac/server sandbox). */
export function cardScriptFile(editId: string, variant: string, id: string): string | null {
  if (!VARIANT.test(variant) || !CARD_ID_RE.test(id)) return null;
  return path.join(cardsDir(editId, variant), "scripts", `${id}.js`);
}
/** Optional precomputed per-card audio envelope JSON ({ rms, bass, beats, fps }). */
export function cardAudioFile(editId: string, variant: string, id: string): string | null {
  if (!VARIANT.test(variant) || !CARD_ID_RE.test(id)) return null;
  return path.join(cardsDir(editId, variant), "audio", `${id}.json`);
}
/** Optional per-card visual impact cues sidecar (`cards/<variant>/<cardId>.cues.json`, or under `draw/` while staging). */
export function cardCuesFile(editId: string, variant: string, cardId: string, createDir = false, draw = false): string | null {
  if (!VARIANT.test(variant) || !CARD_ID_RE.test(cardId)) return null;
  const dir = draw ? path.join(cardsDir(editId, variant), "draw") : cardsDir(editId, variant);
  if (createDir) mkdirSync(dir, { recursive: true });
  return path.join(dir, `${cardId}.cues.json`);
}

/**
 * Validates and normalizes raw card cues:
 * - keeps finite `0 <= at <= maxSeconds` with non-empty `kind`
 * - sorts by `at` ascending (tie-breaking by `kind`)
 * - deduplicates cues of the same `kind` within `CARD_CUE_DEDUPE_S` (0.04 s)
 * - caps at `MAX_CARD_CUES` (100)
 */
export function normalizeCardCues(raw: unknown, maxSeconds: number): CardCue[] {
  if (!Number.isFinite(maxSeconds) || maxSeconds < 0) return [];
  const capSeconds = Math.min(MAX_CARD_SECONDS, maxSeconds);
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { cues?: unknown }).cues)
      ? (raw as { cues: unknown[] }).cues
      : [];
  const parsed: CardCue[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { at?: unknown; kind?: unknown; label?: unknown };
    if (typeof rec.at !== "number" || !Number.isFinite(rec.at)) continue;
    if (rec.at < 0 || rec.at > capSeconds) continue;
    const kind = typeof rec.kind === "string" ? rec.kind.trim().toLowerCase().slice(0, 40) : "";
    if (!kind) continue;
    const at = Math.round(rec.at * 1000) / 1000;
    const label = typeof rec.label === "string" ? rec.label.replace(/\s+/g, " ").trim().slice(0, 120) : "";
    parsed.push(label ? { at, kind, label } : { at, kind });
  }
  parsed.sort((a, b) => a.at - b.at || a.kind.localeCompare(b.kind));
  const out: CardCue[] = [];
  const lastByKind = new Map<string, number>();
  for (const cue of parsed) {
    const prevAt = lastByKind.get(cue.kind);
    if (prevAt !== undefined && cue.at - prevAt <= CARD_CUE_DEDUPE_S + 1e-9) continue;
    lastByKind.set(cue.kind, cue.at);
    out.push(cue);
    if (out.length >= MAX_CARD_CUES) break;
  }
  return out;
}

/** Reads and normalizes persisted cues for one card (`cards/<variant>/<cardId>.cues.json`); returns `[]` when absent or unreadable. */
export function readCardCues(editId: string, variant: string, cardId: string, maxSeconds = MAX_CARD_SECONDS, draw = false): CardCue[] {
  const file = cardCuesFile(editId, variant, cardId, false, draw);
  if (!file) return [];
  try {
    return normalizeCardCues(JSON.parse(readFileSync(file, "utf8")), maxSeconds);
  } catch {
    return [];
  }
}

/** Normalizes and atomically writes cues for one card (`cards/<variant>/<cardId>.cues.json`, or `draw/` when staging). */
export async function writeCardCues(
  editId: string,
  variant: string,
  cardId: string,
  cues: unknown,
  maxSeconds = MAX_CARD_SECONDS,
  draw = false,
): Promise<CardCue[]> {
  const file = cardCuesFile(editId, variant, cardId, false, draw);
  if (!file) return [];
  const normalized = normalizeCardCues(cues, maxSeconds);
  await mkdir(path.dirname(file), { recursive: true });
  await writeJsonAtomic(file, normalized);
  return normalized;
}
/** The notes on one version's look sheets that make the cards again; then the go, or Make cards again. */
export const MAX_SHEET_NOTES = 5;
/** The look sheet the person is shown (an edit in passes): every drawn card's three stills on one JPEG. */
export const sheetFile = (editId: string, variant: string) => path.join(cardsDir(editId, variant), "sheet.jpg");
/** A card's clip (`still` absent) or one of its stills; `draw`: of the draw that is out. Null for a name that is no card. */
export function cardFile(
  editId: string,
  variant: string,
  id: string,
  still?: (typeof STILLS)[number],
  draw = false,
  ext: CardExt = "mp4",
): string | null {
  if (!VARIANT.test(variant) || !CARD_ID_RE.test(id)) return null;
  return path.join(cardsDir(editId, variant), draw ? "draw" : "", still ? `${id}.${still}.png` : `${id}.${ext}`);
}

/** A card's clip path using its mode's container extension (`.webm` for overlay, `.mp4` for cutaway). */
export function cardClipFile(
  editId: string,
  variant: string,
  card: Pick<PlannedCard, "id" | "mode">,
  draw = false,
): string | null {
  return cardFile(editId, variant, card.id, undefined, draw, cardExtOf(card));
}

export function readCards(editId: string, variant: string): CardsState | null {
  if (!VARIANT.test(variant)) return null;
  try {
    return JSON.parse(readFileSync(stateFile(editId, variant), "utf8")) as CardsState;
  } catch {
    return null;
  }
}

export async function saveCards(editId: string, variant: string, state: CardsState): Promise<void> {
  await mkdir(cardsDir(editId, variant), { recursive: true });
  await writeJsonAtomic(stateFile(editId, variant), state);
}

/** A version's cards go: the state, the script and every clip. */
export async function clearCards(editId: string, variant: string): Promise<void> {
  if (!VARIANT.test(variant)) return;
  await rm(stateFile(editId, variant), { force: true });
  await rm(cardsDir(editId, variant), { recursive: true, force: true });
}

/** A note as the page shows it: under "Cards: ", unless the words (a Mac's own sentence) already start with it. */
const noteOf = (why: string) => (/^Cards\b/.test(why) ? why : `${CARDS_NOTE}${why}`);

/** The edit page's view of each version's cards (Edit.cards); undefined when no version has any state. */
export function cardsView(editId: string, variants: string[]): Record<string, EditCards> | undefined {
  if (!existsSync(path.join(editDir(editId), "cards"))) return undefined;
  const out: Record<string, EditCards> = {};
  for (const v of variants) {
    const st = readCards(editId, v);
    if (!st) continue;
    const staged = !st.done
      ? (st.cards ?? [])
          .filter((c) => !st.drawn.includes(c.id))
          .map((c) => ({
            id: c.id,
            text: c.text,
            ...(c.mode ? { mode: c.mode } : {}),
            ...(c.track || c.mode ? { track: cardTrackOf(c) } : {}),
            ...(c.at ? { from: c.at.from, to: c.at.to } : {}),
          }))
      : [];
    out[v] = {
      cards: (st.cards ?? [])
        .filter((c) => st.drawn.includes(c.id))
        .map((c) => ({
          id: c.id,
          text: c.text,
          liked: st.liked.includes(c.id),
          ...(c.mode ? { mode: c.mode } : {}),
          ...(c.track || c.mode ? { track: cardTrackOf(c) } : {}),
          ...(c.at ? { from: c.at.from, to: c.at.to } : {}),
          // drawn, and the cut as it is has no room for it (the note says which and why)
          ...(st.placed && !st.placed.includes(c.id) ? { off: true as const } : {}),
        })),
      ...(staged.length ? { staged } : {}),
      ...(st.note || st.left?.length ? { note: noteOf([st.note, ...(st.left ?? [])].filter(Boolean).join("; ")) } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}
