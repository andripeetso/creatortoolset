import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CARDS_ALPHA_KIND, CARDS_DRAW_KIND } from "../../../contracts/devices";
import { trackIdsOf, type Timeline, type VideoOverlayTrackId } from "../../../contracts/editor";
import { resolveEditPolicy } from "../../../contracts/editor-policy";
import type { AnimationStyle } from "../../../contracts/editor-styles";
import { aiFor, completeWithFallback } from "../../ai-complete";
import { completeVisionWithFallback, type VisionImage } from "../../ai-vision";
import { isOnline, listDevices } from "../../lib/devices";
import { isCloud } from "../../lib/env";
import { MacClaudeError } from "../../lib/mac-claude";
import { packInstructions } from "../../lib/packs";
import { libraryRole } from "../../library/access";
import { libraryDb, playOf } from "../../library/db";
import { whoFor } from "../../library/describe";
import { enqueueJob } from "../../library/jobs";
import { probe } from "../../library/media/probe";
import { Waiting } from "../analyze";
import { findAnimation, fitJpeg, pictureFile, saveStylePreview, tilePictures } from "../animation-styles";
import { registerDeviceKinds } from "../device-kinds";
import type { StepContext } from "../engine";
import { extractAudioEnvelope, renderCardsOnServer, tileAndFitLookSheet } from "../generate";
import { measurable, safeEditFile } from "../media";
import { notesPrompt, workspaceSetup } from "../plan";
import { previewSize } from "../preview";
import { AI_NOTE, animationOf, ownerOf, plainWhy, readDraft, readEdit, readStep, saveDraft, type DraftFile } from "../store";
import { buildPlanClosedManifest, draftManifestPath, writeClosedManifest } from "../symbolic";
import { sourceOf } from "../timeline";
import { buildCardsDraw, macRejectedLongCard, scriptThrew } from "./device";
import { anchorOf, cardWindow, clipSpeed, isCardSource, placeAt, placeCards, type CardClip } from "./place";
import { fixPrompt, lookPrompt, makePrompt, parseLook, parsePlan, parseScript, planPrompt, type FrameInput, type PlanLine } from "./prompts";
import {
  cardAudioFile,
  cardClipFile,
  cardCuesFile,
  cardExtOf,
  cardFile,
  cardsDir,
  cardsFolder,
  cardScriptFile,
  cardTrackOf,
  clearCards,
  emptyCards,
  MAX_CALLS,
  MAX_CARD_SECONDS,
  MAX_CARDS,
  MAX_DRAWS,
  MIN_CARD_SECONDS,
  notesKeyOf,
  readCards,
  saveCards,
  scriptFile,
  sheetFile,
  STILLS,
  type CardsState,
  type PlannedCard,
} from "./state";

registerDeviceKinds([CARDS_ALPHA_KIND]);

/**
 * The AI Editor's card step, for one version of an edit whose style names an animation style or has staged custom
 * cards (engine.ts queues it after B-roll or on direct card requests). The person's AI plans cards from the lines
 * (one text call), writes a script that paints them from the style's brief and pictures (one call), and either a
 * paired Mac draws them (preferred when online) or the headless server renderer draws them as a fallback when no Mac
 * is online. Before drawing, active timeline audio is analyzed into a per-frame envelope (`card.audio`) so scripts can
 * drive audio-reactive motion graphics.
 *
 * Cards never hold an edit up. A draw that failed for good or that nobody took, or an AI that could not answer: the
 * version gets a note and goes on to its preview without them. What was made is kept, so a version cut again places
 * its cards with no AI call.
 */

/** A draw nobody has taken after this long is taken back. */
export const UNTAKEN_MS = 10 * 60_000;
/** A draw not finished after this long is taken back, whoever holds it. */
export const DRAW_MS = 20 * 60_000;
/** While a draw is out the step looks again this often. */
const WAKE_S = 10;
/** Pictures of the style a make call carries at most, and a look call (beside its sheet). */
export const MAKE_PICTURES = 8;
export const LOOK_PICTURES = 4;
/** The sheet of stills the look call gets: a JPEG no longer than this on its long side, no bigger than this. */
export const SHEET_MAX_SIDE = 2048;
export const SHEET_MAX_BYTES = 600_000;
/** Cards are drawn at the preview's size, and at the cut's frame rate up to this. */
export const MAX_FPS = 60;
const LABEL = "Editor cards";
const NO_MAC = "no Mac with the Mac app is online";
const NEEDS_UPDATE = "Update Creator Toolset on your Mac to draw transparent overlays or custom card scripts";

/** The time, for the two limits above. A test moves it. */
export const clock = { now: () => Date.now() };

/** Headless server fallback for rendering cards when no paired Mac is online. A test can toggle or stub this. */
export const serverDraw = {
  enabled: process.env.CT_SERVER_CARDS !== "0" && !isCloud(),
  render: renderCardsOnServer,
};

const draw = (db: DatabaseSync, vid: string) =>
  db.prepare("SELECT state, error FROM edit_jobs WHERE version_id = ? AND kind = ?").get(vid, CARDS_DRAW_KIND) as { state: string; error: string | null } | undefined;
/** Takes a draw back: its row goes, so no Mac can claim it or send for it, and the edit page offers no Retry for it. */
export const withdraw = (db: DatabaseSync, vid: string) => void db.prepare("DELETE FROM edit_jobs WHERE version_id = ? AND kind = ?").run(vid, CARDS_DRAW_KIND);

/** Whether the account has an online Mac that can draw these cards (`CARDS_ALPHA_KIND` for overlays or custom scripts). */
export function macStatus(actor: string, needsAlpha = false): "ok" | "needs_update" | "offline" {
  const online = listDevices((d) => d.owner === actor && isOnline(d.id));
  if (needsAlpha) {
    if (online.some((d) => d.kinds?.includes(CARDS_ALPHA_KIND))) return "ok";
    if (online.some((d) => d.kinds?.includes(CARDS_DRAW_KIND))) return "needs_update";
    return "offline";
  }
  return online.some((d) => d.kinds?.includes(CARDS_DRAW_KIND)) ? "ok" : "offline";
}

/** A Mac of the account that draws cards (it said so when it last asked for work) and is on. */
export const macOn = (actor: string, needsAlpha = false) => macStatus(actor, needsAlpha) === "ok";

export interface ResolvedTimelineAudio {
  file: string;
  startS: number;
  sourceLabel: string;
}

/**
 * Resolves an audio file and source offset (`startS`) for `[fromS, toS]` on `tl`.
 * `audioSource` may be a track id (`A1`..`A9`, `V1`..`V9`), a source key in `tl.sources`, or a Media Library
 * version id accessible to `user`. When omitted, picks the active audio track (`A1`, `A2`, `A3`..`A9`, then `V1`).
 */
export async function resolveTimelineAudio(
  tl: Timeline,
  editId: string,
  fromS: number,
  toS: number,
  audioSource?: string,
  user?: string,
): Promise<ResolvedTimelineAudio | null> {
  const fromF = Math.max(0, Math.round(fromS * tl.fps));
  const toF = Math.max(fromF + 1, Math.round(toS * tl.fps));

  const fileForSource = async (srcKey: string, enforceAccess: boolean): Promise<{ file: string; label: string } | null> => {
    const src = tl.sources[srcKey];
    if (src?.file) {
      try {
        const at = safeEditFile(editId, src.file);
        if (existsSync(at)) return { file: at, label: src.name || srcKey };
      } catch {
        return null;
      }
      return null;
    }
    const vid = playOf(src?.versionId || srcKey);
    const row = libraryDb()
      .prepare("SELECT v.id, v.source_key, a.library_id, a.title FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?")
      .get(vid) as { id: string; source_key: string; library_id: string; title: string } | undefined;
    if (!row?.source_key) return null;
    if (enforceAccess && user) {
      const role = await libraryRole(user, row.library_id);
      if (!role) return null;
    }
    try {
      const file = await measurable(row.id, row.source_key);
      if (!existsSync(file)) return null;
      return { file, label: src?.name || row.title || srcKey };
    } catch {
      return null;
    }
  };

  const resolveTrack = async (trackId: string, allowMuted = false): Promise<ResolvedTimelineAudio | null> => {
    const tr = (tl.tracks as Record<string, Timeline["tracks"]["V1"] | undefined>)[trackId];
    if (!tr || (!allowMuted && tr.mute)) return null;
    const overlapping = tr.items
      .filter((it) => it.enabled !== false && it.rec < toF && it.rec + it.len > fromF && tl.sources[it.src]?.sound !== false)
      .sort((a, b) => {
        const oa = Math.min(toF, a.rec + a.len) - Math.max(fromF, a.rec);
        const ob = Math.min(toF, b.rec + b.len) - Math.max(fromF, b.rec);
        return ob - oa || a.rec - b.rec;
      });
    for (const item of overlapping) {
      const got = await fileForSource(item.src, false);
      if (!got) continue;
      const sfps = tl.sources[item.src]?.fps || tl.fps;
      const spd = clipSpeed(item);
      const startFrame = Math.max(fromF, item.rec);
      const srcFrame = item.in + ((startFrame - item.rec) * sfps * spd) / tl.fps;
      return { file: got.file, startS: Math.max(0, srcFrame / sfps), sourceLabel: got.label };
    }
    return null;
  };

  const explicit = audioSource?.trim();
  if (explicit) {
    if (/^[AV][1-9]$/.test(explicit)) {
      return resolveTrack(explicit, true);
    }
    if (explicit in tl.sources) {
      // If this source is placed on an active track during [fromF, toF], use its exact source offset
      const tracks = [...trackIdsOf(tl.tracks, "A"), ...trackIdsOf(tl.tracks, "V")];
      for (const tid of tracks) {
        const item = (tl.tracks[tid]?.items ?? []).find((it) => it.src === explicit && it.rec < toF && it.rec + it.len > fromF);
        if (item) {
          const got = await fileForSource(explicit, false);
          if (!got) return null;
          const sfps = tl.sources[explicit]?.fps || tl.fps;
          const spd = clipSpeed(item);
          const startFrame = Math.max(fromF, item.rec);
          const srcFrame = item.in + ((startFrame - item.rec) * sfps * spd) / tl.fps;
          return { file: got.file, startS: Math.max(0, srcFrame / sfps), sourceLabel: got.label };
        }
      }
      const got = await fileForSource(explicit, false);
      return got ? { file: got.file, startS: Math.max(0, fromS), sourceLabel: got.label } : null;
    }
    const got = await fileForSource(explicit, true);
    return got ? { file: got.file, startS: Math.max(0, fromS), sourceLabel: got.label } : null;
  }

  const audioTracks = trackIdsOf(tl.tracks, "A");
  const candidates = [...audioTracks, "V1"];
  for (const tid of candidates) {
    const resolved = await resolveTrack(tid, false);
    if (resolved) return resolved;
  }
  return null;
}

/**
 * Precomputes per-frame audio envelopes (`{ rms, bass, beats, fps }`) for pending cards from active timeline audio
 * and writes them to `cards/<variant>/audio/<id>.json` so both Mac `cardsDraw` and server rendering receive `card.audio`.
 */
export async function prepareCardAudio(
  editId: string,
  variant: string,
  tl: Timeline,
  cards: PlannedCard[],
  fps: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!cards.length) return;
  const planLines = cards.some((c) => !c.at) ? (readStep(editId, "plan")?.plans.find((p) => p.name === variant)?.lines ?? []) : [];
  for (const c of cards) {
    if (signal?.aborted) return;
    const outFile = cardAudioFile(editId, variant, c.id);
    if (!outFile) continue;
    let win: { from: number; to: number } | null = null;
    if (c.at) {
      win = placeAt(tl, c.at, c.anchor);
    } else {
      const line = planLines.find((l) => l.take.first === c.first && l.take.last === c.last)?.line;
      const w = line ? cardWindow(tl, line, c.whole) : null;
      if (w) win = { from: w.rec / tl.fps, to: (w.rec + w.len) / tl.fps };
    }
    if (!win || !(win.to > win.from)) {
      await rm(outFile, { force: true }).catch(() => {});
      continue;
    }
    const durS = Math.min(MAX_CARD_SECONDS, Math.max(MIN_CARD_SECONDS, c.seconds || win.to - win.from));
    try {
      const resolved = await resolveTimelineAudio(tl, editId, win.from, win.to);
      if (!resolved) {
        await rm(outFile, { force: true }).catch(() => {});
        continue;
      }
      const env = await extractAudioEnvelope(resolved.file, fps, resolved.startS, durS, signal);
      await mkdir(path.dirname(outFile), { recursive: true });
      await writeFile(outFile, JSON.stringify(env));
    } catch {
      await rm(outFile, { force: true }).catch(() => {});
    }
  }
}

const isTimeoutError = (e: unknown): boolean => {
  for (let x: unknown = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) {
    if (x instanceof MacClaudeError && x.kind === "timeout") return true;
    if (x instanceof Error && (x.name === "TimeoutError" || /timed?\s*out|\bETIMEDOUT\b|took over \d+ minute/i.test(x.message))) return true;
  }
  return false;
};

const reason = (e: unknown) =>
  isTimeoutError(e)
    ? "timed out making animation cards"
    : plainWhy(e instanceof Error ? e.message : String(e))?.replace(/\s+/g, " ").trim().slice(0, 200) ?? "the cards could not be made";
/** Why a draw ended without `done`, in words for the person: the Mac's own sentence, or what the queue recorded. */
const drawFailure = (error: string | null | undefined) =>
  !error ? "the draw failed" : error === "Stopped" ? "the draw was stopped" : /^(device went quiet|lease expired)$/.test(error) ? "the Mac went offline while drawing" : error;

/**
 * One answer from the person's AI, and nothing but an answer: the route is the editor's own (aiFor), with no tool, no
 * web and no session asked for. With pictures they are the whole of what the call carries besides its text.
 */
export async function answer<T>(actor: string, prompt: { system: string; user: string }, images: VisionImage[], parse: (text: string) => T, signal?: AbortSignal): Promise<T> {
  const who = whoFor(actor);
  if (images.length) return (await completeVisionWithFallback(prompt.system, prompt.user, images, signal, parse, who, { label: LABEL, job: "editor" })).value;
  const route = aiFor(who, "editor", LABEL);
  if (route.off) throw new Error(route.off);
  // one request for one call: an answer that cannot be read is not asked for again
  return completeWithFallback(prompt.system, prompt.user, signal, parse, { ...route, retries: 0 });
}

/**
 * The installed packs' text for the cards (the `editor.cards` slot), for the plan call and no other. Every installed
 * pack's on the account's own key or a model it runs itself, where a call can only answer. On a Mac only the app's own
 * shipped packs': some kinds of AI there keep tools even for a call in words alone (answer-only.test.ts), and a call
 * that meets a usage limit moves to another AI of the account, so text other people wrote does not go there.
 */
export async function planPackText(actor: string): Promise<string> {
  const ai = aiFor(whoFor(actor), "editor", LABEL);
  // stricter than runsWithoutTools on purpose: answer-only.test.ts found tools left on some Mac programs it lists
  return packInstructions(actor, "editor.cards", null, { ai, tools: !!ai.only?.includes("mac") });
}

/** The style's pictures a call carries: the liked stills first, newest first, then the inspirations, `max` in all. */
export async function stylePictures(actor: string, style: AnimationStyle, max: number): Promise<{ images: VisionImage[]; made: number; inspirations: number }> {
  const newest = (kind: "made" | "inspiration") => style.pictures.filter((p) => p.kind === kind).sort((a, b) => b.at - a.at);
  const out = { images: [] as VisionImage[], made: 0, inspirations: 0 };
  for (const p of [...newest("made"), ...newest("inspiration")]) {
    if (out.images.length >= max) break;
    const bytes = await readFile(pictureFile(actor, style.id, p.id) ?? "").catch(() => null);
    if (!bytes) continue;
    out.images.push({ jpegBase64: bytes.toString("base64") });
    if (p.kind === "made") out.made++;
    else out.inspirations++;
  }
  return out;
}

/** The version's lines as spoken, numbered from 1, with whether a card fits over each on this cut. */
function linesOf(editId: string, variant: string, tl: Timeline): (PlanLine & { id: string; first: number; last: number })[] {
  const sentences = readStep(editId, "analysis")?.sentences ?? [];
  const lines = readStep(editId, "plan")?.plans.find((p) => p.name === variant)?.lines ?? [];
  return lines.map((l, k) => {
    const room = cardWindow(tl, l.line);
    const all = cardWindow(tl, l.line, true);
    return {
      n: k + 1,
      text: sentences.filter((s) => s.n >= l.take.first && s.n <= l.take.last).map((s) => s.text).join(" ").slice(0, 600),
      ok: !!room,
      seconds: room ? room.len / tl.fps : 0,
      whole: all ? all.len / tl.fps : 0,
      id: l.line,
      first: l.take.first,
      last: l.take.last,
    };
  });
}

/** One sheet of the cards' stills for the look call: a card in each column when the picture is tall, else in each row. */
export async function lookSheet(
  actor: string,
  editId: string,
  variant: string,
  ids: string[],
  width: number,
  height: number,
  localFallback = false,
): Promise<{ image: VisionImage; columns: boolean }> {
  const dir = path.join(cardsDir(editId, variant), "sheet");
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  try {
    const columns = height > width;
    // in the order the tile filter lays them, row by row
    const order = columns ? STILLS.flatMap((s) => ids.map((id) => [id, s] as const)) : ids.flatMap((id) => STILLS.map((s) => [id, s] as const));
    for (const [n, [id, s]] of order.entries()) await symlink(cardFile(editId, variant, id, s)!, path.join(dir, `${String(n + 1).padStart(3, "0")}.png`));
    const h = Math.round((height * 540) / width / 2) * 2;
    const cols = columns ? ids.length : 3;
    const rows = columns ? 3 : ids.length;
    const sheetPng = path.join(dir, "sheet.png");
    const sheetJpg = path.join(dir, "sheet.jpg");
    const ws = readEdit(editId)?.workspaceId ?? null;
    // Prefer a paired Mac's `picture` task; when rendering cards server-side with no Mac online, tile/fit locally so Vision QA still runs.
    let usedLocal = false;
    for (const made of [
      () => tilePictures(actor, dir, sheetPng, h, cols, rows, ws),
      () => fitJpeg(actor, sheetPng, sheetJpg, SHEET_MAX_SIDE, SHEET_MAX_BYTES, ws),
    ]) {
      const r = await made();
      if (r !== true) {
        if (r === "That picture could not be read") throw new Error(r);
        if (!localFallback || isCloud()) throw new Waiting(60, r);
        usedLocal = true;
        break;
      }
    }
    if (usedLocal) {
      await tileAndFitLookSheet(dir, sheetPng, sheetJpg, h, cols, rows, SHEET_MAX_SIDE, SHEET_MAX_BYTES);
    }
    return { image: { jpegBase64: (await readFile(sheetJpg)).toString("base64") }, columns };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Takes up what the Mac sent of the draw that is out: a card with its clip and all three stills replaces what was there. Returns the ids that arrived. */
async function takeDraw(editId: string, variant: string, cards: PlannedCard[]): Promise<string[]> {
  const arrived: string[] = [];
  for (const c of cards) {
    const drawClip = cardClipFile(editId, variant, c, true)!;
    const finalClip = cardClipFile(editId, variant, c, false)!;
    if (!existsSync(drawClip) || !STILLS.every((s) => existsSync(cardFile(editId, variant, c.id, s, true)!))) continue;
    await rename(drawClip, finalClip);
    for (const s of STILLS) await rename(cardFile(editId, variant, c.id, s, true)!, cardFile(editId, variant, c.id, s)!);
    // Remove any stale clip of the opposite extension so mode switches leave zero orphan files
    const staleExt = c.mode === "overlay" ? "mp4" : "webm";
    await rm(cardFile(editId, variant, c.id, undefined, false, staleExt)!, { force: true });
    // Promote staged cues sidecar atomically, or clear stale live cues if this draw emitted none
    const drawCues = cardCuesFile(editId, variant, c.id, false, true);
    const finalCues = cardCuesFile(editId, variant, c.id, false, false);
    if (drawCues && finalCues) {
      if (existsSync(drawCues)) {
        await rename(drawCues, finalCues);
      } else {
        await rm(finalCues, { force: true });
      }
    }
    arrived.push(c.id);
  }
  await rm(path.join(cardsDir(editId, variant), "draw"), { recursive: true, force: true });
  return arrived;
}

/**
 * A version an AI tool is making (the chat's assistant, with the person's notes and the card tools in hand) keeps its
 * cards as they are: the notes count as read, so this step does not plan the line cards again beside it.
 */
export async function cardsKeepNotes(editId: string, variant: string): Promise<void> {
  const st = readCards(editId, variant);
  const feedback = readEdit(editId)?.feedback;
  if (st?.cards && notesChanged(st, feedback)) await saveCards(editId, variant, { ...st, notes: (feedback ?? []).length, notesKey: notesKeyOf(feedback) });
}

/** Whether edit feedback changed since these cards were planned (works past EDIT_FEEDBACK_MAX via notesKey, with legacy fallback). */
function notesChanged(st: CardsState, feedback?: readonly { at: number; text: string }[]): boolean {
  const list = feedback ?? [];
  if (st.notesKey !== undefined) return st.notesKey !== notesKeyOf(list);
  return (st.notes ?? 0) < list.length;
}

/** Plans, makes, draws and looks, as far as it can get now. Throws Waiting while a draw is out. */
async function make({ edit, job, variant, signal }: StepContext, tl: Timeline, from: CardsState): Promise<CardsState> {
  let st = from;
  const actor = job.actor!;
  const db = libraryDb();
  const vid = `${edit.id}:${variant}`;
  const save = async (next: CardsState) => (await saveCards(edit.id, variant, (st = next)), next);
  /** No more to make. With `why` the version gets that note. Once a call or draw happened the cards are settled; before that, the next cut tries again. */
  const end = (why?: string) => {
    withdraw(db, vid);
    return save({ ...st, askedAt: undefined, note: why, done: st.calls > 0 || st.draws > 0 });
  };
  /** An AI call may be made: at most MAX_CALLS for a version, the last of them only after a fix, counted before the call. */
  const spend = async () => st.calls < MAX_CALLS - (st.fixed ? 0 : 1) && !!(await save({ ...st, calls: st.calls + 1 }));

  // looked for every time the step wakes, and before any AI call
  const todo = (st.cards ?? []).filter((c) => !st.kept?.includes(c.id));
  const needsAlpha = todo.some((c) => c.mode === "overlay" || c.customScript === true);
  const status = macStatus(actor, needsAlpha);
  const on = status === "ok";
  const useServer = status === "offline" && serverDraw.enabled;
  const macWhy = status === "needs_update" ? NEEDS_UPDATE : NO_MAC;
  const { w: previewW, h: previewH } = previewSize(tl);
  const policy = resolveEditPolicy(edit, { portrait: previewH > previewW, plan: !!tl.plan });

  /** Draws pending cards via paired Mac (preferred when online) or headless server renderer fallback when offline or when an older Mac rejects >30 s cards. */
  const runDraw = async (script: string, forceServer = false): Promise<Waiting | null> => {
    await mkdir(cardsDir(edit.id, variant), { recursive: true });
    if (script) await writeFile(scriptFile(edit.id, variant), script);
    const drawDir = path.join(cardsDir(edit.id, variant), "draw");
    await rm(drawDir, { recursive: true, force: true });
    const requested = (st.cards ?? []).filter((c) => !st.kept?.includes(c.id));
    await prepareCardAudio(edit.id, variant, tl, requested, st.fps ?? Math.min(tl.fps, MAX_FPS), signal);
    if (on && !forceServer) {
      withdraw(db, vid);
      enqueueJob(db, edit.workspaceId, vid, CARDS_DRAW_KIND, actor, true, "edit_jobs");
      await save({ ...st, draws: st.draws + 1, askedAt: clock.now(), threw: undefined });
      return new Waiting(WAKE_S);
    }
    withdraw(db, vid);
    await save({ ...st, draws: forceServer ? st.draws : st.draws + 1, askedAt: undefined, threw: undefined });
    const payload = buildCardsDraw(edit.id, variant, st, tl);
    if (!payload) {
      await end("the cards could not be prepared for server rendering");
      return null;
    }
    const res = await serverDraw.render(payload, drawDir, signal);
    const whole = !res.error;
    const arrived = whole || !st.looked ? await takeDraw(edit.id, variant, requested) : [];
    const arrivedSet = new Set(arrived);
    const nextCards = arrivedSet.size
      ? (st.cards ?? []).map((c) => (arrivedSet.has(c.id) ? { ...c, rev: (c.rev ?? 0) + 1 } : c))
      : st.cards;
    const drawnSet = new Set([...st.drawn, ...arrived]);
    const drawn = (nextCards ?? []).filter((c) => drawnSet.has(c.id) && existsSync(cardClipFile(edit.id, variant, c)!)).map((c) => c.id);
    const threw = !whole && st.draws === 1 && scriptThrew(res.error) ? res.error : undefined;
    await save({ ...st, cards: nextCards, askedAt: undefined, drawn, threw });
    if (!whole && !threw) {
      await end(st.looked ? `the corrected cards were not drawn (${res.error})` : res.error);
      return null;
    }
    if (whole && !arrived.length) {
      await end(st.looked ? "the corrected cards were not drawn (the server rendered no card)" : "the server rendered no card");
      return null;
    }
    if (whole) {
      const missing = requested.filter((c) => !arrived.includes(c.id));
      if (missing.length) {
        await end(`the server did not render ${missing.map((c) => `“${c.text || c.id}”`).join(", ")}`);
        return null;
      }
    }
    return null;
  };

  if (st.askedAt) {
    const row = draw(db, vid);
    const waited = clock.now() - st.askedAt;
    const out = row?.state === "queued" || row?.state === "running";
    const untaken = row?.state === "queued" && waited > UNTAKEN_MS;
    if (out && on && !untaken && waited <= DRAW_MS) throw new Waiting(WAKE_S);
    const whole = row?.state === "done";
    const requested = (st.cards ?? []).filter((c) => !st.kept?.includes(c.id));
    // a draw before the look (the script as made, or its fix) that did not finish keeps the cards that did arrive; a
    // corrected one leaves the cards that were looked at in place
    const arrived = whole || !st.looked ? await takeDraw(edit.id, variant, requested) : [];
    const arrivedSet = new Set(arrived);
    const nextCards = arrivedSet.size
      ? (st.cards ?? []).map((c) => (arrivedSet.has(c.id) ? { ...c, rev: (c.rev ?? 0) + 1 } : c))
      : st.cards;
    const drawnSet = new Set([...st.drawn, ...arrived]);
    const drawn = (nextCards ?? []).filter((c) => drawnSet.has(c.id) && existsSync(cardClipFile(edit.id, variant, c)!)).map((c) => c.id);
    // the script as made threw or timed out on the Mac: its words are kept for the fix below, which a Stop or an update does not lose
    const threw = !whole && st.draws === 1 && scriptThrew(row?.error) ? row!.error! : undefined;
    withdraw(db, vid);
    await save({ ...st, cards: nextCards, askedAt: undefined, drawn, threw });
    // the Mac's own words when it said why; else what the wait ran into
    const why = row?.error ? drawFailure(row.error) : !on ? macWhy : untaken ? "no Mac took the draw in 10 minutes" : out ? "the draw took over 20 minutes" : "the draw failed";
    if (!whole && !threw) {
      if (macRejectedLongCard(row?.error) && serverDraw.enabled) {
        await runDraw("", true);
        if (st.done) return st;
      } else {
        return end(st.looked ? `the corrected cards were not drawn (${why})` : why);
      }
    }
    if (whole && !arrived.length) return end(st.looked ? "the corrected cards were not drawn (the Mac sent no card)" : "the Mac sent no card");
    if (whole) {
      const missing = requested.filter((c) => !arrived.includes(c.id));
      if (missing.length) return end(`the Mac did not send ${missing.map((c) => `“${c.text || c.id}”`).join(", ")}`);
    }
  }
  if (!on && !useServer) return end(macWhy);
  const allCustom = !!st.cards && !st.replan && todo.length > 0 && todo.every((c) => c.customScript === true);
  // the animation style is the workspace's (store.ts ownerOf); the AI calls below stay the asker's (actor)
  const owner = ownerOf(edit);
  const style = st.style === "custom" && allCustom ? null : findAnimation(owner, st.style);
  if (!style && !(st.style === "custom" && allCustom)) return end("its animation style was deleted");
  // only a style the person made reaches an AI call (contracts/editor-styles.ts `from`)
  if (style?.from) return end("a style from Community makes no cards");
  // the person's note on the last look sheet goes with the style's brief into every call of this round
  const brief = style ? (st.sheetNote ? `${style.brief}\n\nThe person's note on the last look sheet of these cards (follow it): ${st.sheetNote}` : style.brief) : "";

  try {
    if (!st.cards || st.replan) {
      const keep = st.replan ? (st.cards ?? []).filter((c) => c.at) : [];
      const keepIds = keep.map((c) => c.id);
      const keepDrawn = keep.filter((c) => st.drawn.includes(c.id)).map((c) => c.id);
      const hasUndrawnKeep = keepDrawn.length < keep.length;
      const slots = MAX_CARDS - keep.length;
      const lines = linesOf(edit.id, variant, tl);
      const feedback = edit.feedback ?? [];
      if (slots <= 0 || (!feedback.length && !lines.some((l) => l.ok))) {
        if (keep.length) {
          const { w, h } = previewSize(tl);
          const next = await save({
            ...st,
            cards: keep,
            kept: keepDrawn,
            drawn: keepDrawn,
            notes: feedback.length,
            notesKey: notesKeyOf(feedback),
            replan: undefined,
            width: w,
            height: h,
            fps: Math.min(tl.fps, MAX_FPS),
            ...(!hasUndrawnKeep ? { done: true } : {}),
          });
          if (!hasUndrawnKeep) return next;
        } else {
          return end("no line of this cut has room for one");
        }
      } else {
        if (!(await spend())) return end();
        const packText = [await workspaceSetup(edit, 6000), await planPackText(actor)].filter(Boolean).join("\n\n");
        const picked = (
          await answer(
            actor,
            planPrompt({ lines, brief, packText, policy, width: previewW, height: previewH, ...(feedback.length ? { notes: notesPrompt(feedback) } : {}) }),
            [],
            (t) => parsePlan(t, lines),
            signal,
          )
        ).slice(0, slots);
        const { w, h } = previewSize(tl);
        const free = Array.from({ length: MAX_CARDS }, (_, k) => `c${k + 1}`).filter((id) => !keepIds.includes(id));
        const fresh: PlannedCard[] = picked.map((p, k) => {
          const l = lines[p.line - 1]!;
          const rawSeconds = p.whole ? l.whole : l.seconds;
          return {
            id: free[k]!,
            text: p.text,
            first: l.first,
            last: l.last,
            line: l.text,
            seconds: Math.min(MAX_CARD_SECONDS, Math.max(MIN_CARD_SECONDS, Math.round(rawSeconds * 1000) / 1000)),
            ...(p.whole ? { whole: true as const } : {}),
          };
        });
        for (const c of fresh) {
          const sf = cardScriptFile(edit.id, variant, c.id);
          if (sf) await rm(sf, { force: true });
          const af = cardAudioFile(edit.id, variant, c.id);
          if (af) await rm(af, { force: true });
          const cf = cardCuesFile(edit.id, variant, c.id);
          if (cf) await rm(cf, { force: true });
        }
        const cards = [...keep, ...fresh];
        await save({
          ...st,
          cards,
          ...(keepDrawn.length ? { kept: keepDrawn } : { kept: undefined }),
          drawn: keepDrawn,
          notes: feedback.length,
          notesKey: notesKeyOf(feedback),
          replan: undefined,
          width: w,
          height: h,
          fps: Math.min(tl.fps, MAX_FPS),
        });
        if (!fresh.length && !hasUndrawnKeep) return end(keep.length ? undefined : "the AI found no line that needs one");
      }
    }
    // cards kept from before a request keep their clips: only the new ones are scripted and drawn
    const pending = st.cards!.filter((c) => !st.kept?.includes(c.id));
    const aiCards = pending.filter((c) => !c.customScript);
    const pendingAllCustom = pending.length > 0 && aiCards.length === 0;
    const frame: FrameInput = { brief, width: st.width!, height: st.height!, fps: st.fps!, cards: aiCards.length ? aiCards : pending, policy };
    if (st.draws === 0) {
      // Direct custom scripts fast-path: skip server AI script generation and draw directly
      if (pendingAllCustom) {
        const w = await runDraw("");
        if (w) throw w;
      } else {
        if (!(await spend())) return end();
        const pictures = await stylePictures(owner, style!, MAKE_PICTURES);
        const w = await runDraw(await answer(actor, makePrompt({ ...frame, made: pictures.made, inspirations: pictures.inspirations }), pictures.images, parseScript, signal));
        if (w) throw w;
      }
      if (st.done) return st;
    }
    if (st.threw) {
      // Never overwrite direct custom scripts with a server AI rewrite; surface exact renderer error for surgical repair
      const thrownIdx = /\bCard (\d+) of \d+\b/.exec(st.threw);
      const thrownCard = thrownIdx ? pending[Number(thrownIdx[1]) - 1] : undefined;
      if (pendingAllCustom || thrownCard?.customScript) return end(st.threw);
      // one fix a version, marked before the call: one asked and never drawn (a Stop, an update) is not asked again
      if (st.fixed || !(await spend())) return end(st.threw);
      await save({ ...st, fixed: true });
      const script = await readFile(scriptFile(edit.id, variant), "utf8");
      // in words alone, so a model the person runs themselves can answer it; an answer with no script in it is no fix
      const fixed = await answer(actor, fixPrompt({ ...frame, script, error: st.threw }), [], parseLook, signal);
      if (!fixed || fixed === script) return end(st.threw);
      const w = await runDraw(fixed);
      if (w) throw w;
      if (st.done) return st;
    }
    // Run Vision QA (lookPrompt) over drawn cards (including direct custom scripts and offline server-rendered cards) before placing;
    // review each distinct script group independently so rewriting one custom card never overwrites another.
    const shown = pending.filter((c) => st.drawn.includes(c.id));
    if (shown.length && !st.looked && st.draws < MAX_DRAWS) {
      type LookGroup = { kind: "shared" | "custom"; cards: PlannedCard[]; script: string };
      const groups: LookGroup[] = [];
      const aiShown = shown.filter((c) => !c.customScript);
      const customShown = shown.filter((c) => c.customScript === true);
      if (aiShown.length) {
        const shared = await readFile(scriptFile(edit.id, variant), "utf8").catch(() => "");
        if (shared) groups.push({ kind: "shared", cards: aiShown, script: shared });
      }
      const customByScript = new Map<string, PlannedCard[]>();
      for (const c of customShown) {
        const sf = cardScriptFile(edit.id, variant, c.id);
        const text = sf ? await readFile(sf, "utf8").catch(() => "") : "";
        if (!text) continue;
        const bucket = customByScript.get(text);
        if (bucket) bucket.push(c);
        else customByScript.set(text, [c]);
      }
      for (const [text, cards] of customByScript) {
        groups.push({ kind: "custom", cards, script: text });
      }

      const pictures = style ? await stylePictures(owner, style, LOOK_PICTURES) : { images: [], made: 0, inspirations: 0 };
      let nextSharedScript = "";
      const changedIds = new Set<string>();
      for (const group of groups) {
        const sheet = await lookSheet(actor, edit.id, variant, group.cards.map((c) => c.id), frame.width, frame.height, !on).catch((e) => {
          if (e instanceof Waiting && on) throw e;
          return null;
        });
        if (!sheet) continue;
        if (!(await spend())) break;
        if (!st.looked) await save({ ...st, looked: true });
        const fixed = await answer(
          actor,
          lookPrompt({ ...frame, cards: group.cards, script: group.script, columns: sheet.columns, pictures: pictures.images.length }),
          [sheet.image, ...pictures.images],
          parseLook,
          signal,
        );
        if (fixed && fixed !== group.script) {
          if (group.kind === "shared") {
            nextSharedScript = fixed;
          } else {
            for (const c of group.cards) {
              const sf = cardScriptFile(edit.id, variant, c.id);
              if (sf) {
                await mkdir(path.dirname(sf), { recursive: true });
                await writeFile(sf, fixed);
              }
            }
          }
          for (const c of group.cards) changedIds.add(c.id);
        }
      }
      if (changedIds.size > 0) {
        const unchangedIds = shown.filter((c) => !changedIds.has(c.id)).map((c) => c.id);
        if (unchangedIds.length > 0) {
          await save({ ...st, kept: [...new Set([...(st.kept ?? []), ...unchangedIds])] });
        }
        const w = await runDraw(nextSharedScript);
        if (w) throw w;
        if (st.done) return st;
      }
    }
  } catch (e) {
    if (e instanceof Waiting || signal.aborted) throw e;
    return end(reason(e));
  }
  return end();
}

/** Refreshes the closed manifest for a symbolic plan_render draft after cards mutate its timeline. */
async function refreshPlanManifest(editId: string, variant: string, timeline: Timeline, symbolic?: DraftFile["symbolic"]): Promise<void> {
  if (symbolic?.generator !== "plan_render" || symbolic.materialized) return;
  const saved = readStep(editId, "shots")?.[variant];
  if (!saved?.plan) return;
  const manifest = buildPlanClosedManifest(timeline, saved.plan, { variant, recipeRef: "shots.json" });
  await writeClosedManifest(draftManifestPath(editId, variant), manifest);
}

/** Lays the version's cards on its draft as it is now. Nothing to lay and nothing to take off: the draft is not touched. */
async function place(editId: string, variant: string, st: CardsState): Promise<void> {
  const draft = readDraft(editId, variant)!;
  const lines = readStep(editId, "plan")?.plans.find((p) => p.name === variant)?.lines ?? [];
  const clips: CardClip[] = [];
  const left: string[] = [];
  for (const c of (st.cards ?? []).filter((x) => st.drawn.includes(x.id))) {
    const p = await probe(cardClipFile(editId, variant, c)!).catch(() => null);
    if (!p?.width || !p.duration) {
      left.push(`the clip of “${c.text || c.id}” could not be read`);
      continue;
    }
    const key = `card-${c.id}`;
    const line = c.at ? null : (lines.find((l) => l.take.first === c.first && l.take.last === c.last)?.line ?? null);
    clips.push({
      key,
      text: c.text,
      line,
      ...(c.at ? { at: placeAt(draft.timeline, c.at, c.anchor) } : {}),
      ...(c.whole ? { whole: true } : {}),
      ...(c.mode ? { mode: c.mode } : {}),
      track: cardTrackOf(c),
      source: {
        ...sourceOf(key, `Card ${c.id.slice(1)}`, p),
        file: `${cardsFolder(variant)}/${c.id}.${cardExtOf(c)}`,
        ...(c.mode === "overlay" ? { alpha: true as const } : {}),
        ...(c.rev ? { rev: c.rev } : {}),
      },
    });
  }
  const had = Object.entries(draft.timeline?.sources ?? {}).some(([k, s]) => isCardSource(k, s));
  let placed = st.placed;
  if (clips.length || had) {
    const laid = placeCards(draft.timeline, clips);
    left.push(...laid.notes);
    const placedIds: string[] = [];
    for (const tid of trackIdsOf(laid.timeline.tracks, "V", true) as VideoOverlayTrackId[]) {
      for (const item of laid.timeline.tracks[tid]?.items ?? []) {
        if (item.src.startsWith("card-")) {
          const cid = item.src.slice("card-".length);
          if (!placedIds.includes(cid)) placedIds.push(cid);
        }
      }
    }
    placed = placedIds;
    // preserve draft.due (or stamp due: 1 on a pre-Review cut) without triggering unsolicited critique on already-filed variants
    const due = draft.due ?? (readStep(editId, "review")?.[variant] ? undefined : 1);
    const ai = `${AI_NOTE} (cards)`;
    await saveDraft(editId, variant, {
      timeline: laid.timeline,
      notes: [...draft.notes.filter((n) => n !== ai), ai],
      ...(due ? { due } : {}),
      ...(draft.symbolic ? { symbolic: draft.symbolic } : {}),
    });
    await refreshPlanManifest(editId, variant, laid.timeline, draft.symbolic);
  }
  if (left.join("\n") !== (st.left ?? []).join("\n") || (placed ?? []).join(",") !== (st.placed ?? []).join(",")) {
    await saveCards(editId, variant, { ...st, left, ...(placed !== undefined ? { placed } : {}) });
  }
  if (st.style && st.style !== "custom") {
    const firstDrawn = (st.cards ?? []).find((x) => st.drawn.includes(x.id));
    const clipFile = firstDrawn ? cardClipFile(editId, variant, firstDrawn) : null;
    const edit = clipFile ? readEdit(editId) : null;
    if (edit && clipFile) {
      await saveStylePreview(ownerOf(edit), st.style, clipFile, firstDrawn!.mode === "overlay", edit.projectId);
    }
  }
}

/**
 * Syncs `CardsState` after a timeline edit (`POST /cut`, `PUT /timeline`, `POST /sent-back`) or restore (`POST /restore`):
 * updates each `at` card's `at` & `anchor` to match `afterTl`, removes cards whose clip on V2..V9 was explicitly deleted on `afterTl`
 * (leaving `.mp4`/`.webm` files intact for rollback), when `opts.dropUndrawn` is true drops abandoned undrawn staged cards, and
 * when `opts.reattachFromTimeline` is true re-attaches any V2..V9 `card-c<n>` clip whose clip still exists on disk
 * (even if `CardsState` is null) so restored cards stay visible, keep their IDs, and survive future `placeCards` runs.
 */
export async function syncCardsAfterCut(
  editId: string,
  variant: string,
  afterTl: Timeline,
  opts?: { dropUndrawn?: boolean; reattachFromTimeline?: boolean },
): Promise<void> {
  const st = readCards(editId, variant);
  if (!st?.cards?.length && !opts?.reattachFromTimeline) return;
  const overlayTracks = trackIdsOf(afterTl.tracks, "V", true) as VideoOverlayTrackId[];
  const liveCardMap = new Map<string, { track: VideoOverlayTrackId; rec: number; len: number; src: string }>();
  for (const tid of overlayTracks) {
    for (const i of afterTl.tracks[tid]?.items ?? []) {
      // a card cut into pieces (a pause cut out under it) is still one card, from its first piece to its last: read as
      // its first piece alone it is a few frames long, and the next lay finds no room for it and takes it off
      const was = liveCardMap.get(i.src);
      if (!was) liveCardMap.set(i.src, { track: tid, rec: i.rec, len: i.len, src: i.src });
      else if (was.track === tid) {
        const rec = Math.min(was.rec, i.rec);
        liveCardMap.set(i.src, { ...was, rec, len: Math.max(was.rec + was.len, i.rec + i.len) - rec });
      }
    }
  }
  const placedSet = st
    ? st.placed !== undefined
      ? new Set(st.placed)
      : st.done
        ? new Set(st.drawn.filter((id) => {
            const c = st.cards?.find((x) => x.id === id);
            return c && !(st.left ?? []).some((n) => n.includes(`“${c.text || c.id}”`));
          }))
        : new Set<string>()
    : new Set<string>();

  const round3 = (n: number) => Math.round(n * 1000) / 1000;
  const nextCards: PlannedCard[] = [];
  const removed = new Set<string>();
  for (const c of st?.cards ?? []) {
    if (opts?.dropUndrawn && !st!.drawn.includes(c.id)) {
      removed.add(c.id);
      continue;
    }
    const wasPlaced = st!.drawn.includes(c.id) && placedSet.has(c.id);
    const live = liveCardMap.get(`card-${c.id}`);
    if (wasPlaced && !live) {
      removed.add(c.id);
      continue;
    }
    const movedTrack = live && live.track !== cardTrackOf(c) ? live.track : undefined;
    if (c.at) {
      const anchoredAt = placeAt(afterTl, c.at, c.anchor);
      const liveDiffers =
        !!live &&
        (live.rec !== Math.round(anchoredAt.from * afterTl.fps) ||
          live.rec + live.len !== Math.round(anchoredAt.to * afterTl.fps));
      if (live && (opts?.reattachFromTimeline === true || liveDiffers)) {
        const liveFrom = live.rec / afterTl.fps;
        const nextAt = { from: round3(liveFrom), to: round3((live.rec + live.len) / afterTl.fps) };
        const nextSeconds = round3(live.len / afterTl.fps);
        const nextAnchor = anchorOf(afterTl, liveFrom);
        if (opts?.reattachFromTimeline) {
          const src = afterTl.sources[live.src];
          const liveMode = src?.alpha || src?.file?.endsWith(".webm") === true ? ("overlay" as const) : undefined;
          const liveTrack = live.track !== "V2" || liveMode ? live.track : undefined;
          const { mode: _m, track: _t, rev: _r, anchor: _a, ...rest } = c;
          nextCards.push({
            ...rest,
            seconds: nextSeconds > 0 ? nextSeconds : c.seconds,
            at: nextAt,
            ...(nextAnchor ? { anchor: nextAnchor } : {}),
            ...(liveMode ? { mode: liveMode } : {}),
            ...(liveTrack ? { track: liveTrack } : {}),
            ...(typeof src?.rev === "number" ? { rev: src.rev } : {}),
          });
        } else {
          const { anchor: _a, ...rest } = c;
          nextCards.push({
            ...rest,
            ...(movedTrack ? { track: movedTrack } : {}),
            seconds: nextSeconds > 0 ? nextSeconds : c.seconds,
            at: nextAt,
            ...(nextAnchor ? { anchor: nextAnchor } : {}),
          });
        }
      } else {
        const nextAnchor = anchorOf(afterTl, anchoredAt.from) ?? c.anchor;
        const isUndrawn = !st!.drawn.includes(c.id);
        const nextSeconds = isUndrawn ? round3(Math.max(0, anchoredAt.to - anchoredAt.from)) : c.seconds;
        nextCards.push({
          ...c,
          ...(movedTrack ? { track: movedTrack } : {}),
          ...(isUndrawn && nextSeconds > 0 ? { seconds: nextSeconds } : {}),
          at: anchoredAt,
          ...(nextAnchor ? { anchor: nextAnchor } : {}),
        });
      }
    } else if (live && opts?.reattachFromTimeline) {
      const src = afterTl.sources[live.src];
      const liveMode = src?.alpha || src?.file?.endsWith(".webm") === true ? ("overlay" as const) : undefined;
      const liveTrack = live.track !== "V2" || liveMode ? live.track : undefined;
      const { mode: _m, track: _t, rev: _r, ...rest } = c;
      nextCards.push({
        ...rest,
        ...(liveMode ? { mode: liveMode } : {}),
        ...(liveTrack ? { track: liveTrack } : {}),
        ...(typeof src?.rev === "number" ? { rev: src.rev } : {}),
      });
    } else {
      nextCards.push(movedTrack ? { ...c, track: movedTrack } : c);
    }
  }
  const nextDrawn = (st?.drawn ?? []).filter((id) => !removed.has(id));
  const nextKept = st?.kept ? st.kept.filter((id) => !removed.has(id)) : undefined;
  const nextLiked = (st?.liked ?? []).filter((id) => !removed.has(id));
  let nextPlaced = st?.placed?.filter((id) => !removed.has(id));

  let reattached = 0;
  if (opts?.reattachFromTimeline) {
    const seen = new Set(nextCards.map((c) => c.id));
    for (const tid of overlayTracks) {
      for (const item of afterTl.tracks[tid]?.items ?? []) {
        const m = /^card-(c\d+)$/.exec(item.src);
        if (!m) continue;
        const cid = m[1]!;
        const src = afterTl.sources[item.src];
        const prefersWebm = !!src?.alpha || src?.file?.endsWith(".webm") === true;
        const primaryExt = prefersWebm ? "webm" : "mp4";
        const fallbackExt = prefersWebm ? "mp4" : "webm";
        const primaryFile = cardFile(editId, variant, cid, undefined, false, primaryExt);
        const fallbackFile = cardFile(editId, variant, cid, undefined, false, fallbackExt);
        const ext = primaryFile && existsSync(primaryFile) ? primaryExt : fallbackFile && existsSync(fallbackFile) ? fallbackExt : null;
        if (!ext) continue;
        const mode = ext === "webm" || src?.alpha ? ("overlay" as const) : undefined;
        if (!seen.has(cid)) {
          seen.add(cid);
          reattached++;
          const from = Math.round((item.rec / afterTl.fps) * 1000) / 1000;
          const to = Math.round(((item.rec + item.len) / afterTl.fps) * 1000) / 1000;
          const anchor = anchorOf(afterTl, item.rec / afterTl.fps);
          nextCards.push({
            id: cid,
            text: src?.name || cid,
            seconds: Math.round((item.len / afterTl.fps) * 1000) / 1000,
            at: { from, to },
            ...(anchor ? { anchor } : {}),
            ...(mode ? { mode } : {}),
            ...(tid !== "V2" || mode ? { track: tid } : {}),
            ...(typeof src?.rev === "number" ? { rev: src.rev } : {}),
          });
          if (!nextDrawn.includes(cid)) nextDrawn.push(cid);
          if (nextKept && !nextKept.includes(cid)) nextKept.push(cid);
          nextPlaced = nextPlaced ? [...nextPlaced] : [...placedSet].filter((id) => !removed.has(id));
          if (!nextPlaced.includes(cid)) nextPlaced.push(cid);
        } else if (nextDrawn.includes(cid) && nextPlaced && !nextPlaced.includes(cid)) {
          nextPlaced.push(cid);
        }
      }
    }
  }

  if (!st && !reattached) return;
  if (st && !st.cards?.length && !reattached) return;

  const { w, h } = previewSize(afterTl);
  const edit = st ? null : readEdit(editId);
  const base: CardsState = st ?? {
    style: (edit ? animationOf(edit) : undefined) ?? "restored",
    calls: 0,
    draws: 0,
    drawn: [],
    liked: [],
    done: true,
    width: w,
    height: h,
    fps: Math.min(afterTl.fps, MAX_FPS),
  };
  const allDrawn = nextCards.every((c) => nextDrawn.includes(c.id));
  const resolvedKept = opts?.reattachFromTimeline && reattached > 0 && base.draws === 0 && !nextKept ? [...nextDrawn] : nextKept;
  await saveCards(editId, variant, {
    ...base,
    ...(opts?.dropUndrawn && allDrawn ? { done: true } : {}),
    width: base.width ?? w,
    height: base.height ?? h,
    fps: base.fps ?? Math.min(afterTl.fps, MAX_FPS),
    cards: nextCards,
    drawn: nextDrawn,
    ...(resolvedKept !== undefined ? { kept: resolvedKept } : {}),
    liked: nextLiked,
    ...(nextPlaced !== undefined ? { placed: nextPlaced } : {}),
  });
}

/** Resets line-based cards for re-planning while keeping `at` cards (drawn and staged undrawn), their clips, and frame dimensions intact. */
export async function resetCardsForReplan(
  editId: string,
  variant: string,
  st: CardsState,
  opts: { style?: string; sheetNote?: string; sheetNotes?: number; notes?: number; notesKey?: string } = {},
): Promise<CardsState> {
  const keepAt = (st.cards ?? []).filter((c) => c.at);
  const keepIds = keepAt.map((c) => c.id);
  const keepDrawn = keepIds.filter((id) => st.drawn.includes(id));
  for (const c of st.cards ?? []) {
    if (keepIds.includes(c.id)) continue;
    await rm(cardFile(editId, variant, c.id, undefined, false, "mp4")!, { force: true });
    await rm(cardFile(editId, variant, c.id, undefined, false, "webm")!, { force: true });
    for (const s of STILLS) await rm(cardFile(editId, variant, c.id, s)!, { force: true });
    const sf = cardScriptFile(editId, variant, c.id);
    if (sf) await rm(sf, { force: true });
    const af = cardAudioFile(editId, variant, c.id);
    if (af) await rm(af, { force: true });
    const cf = cardCuesFile(editId, variant, c.id);
    if (cf) await rm(cf, { force: true });
  }
  await rm(sheetFile(editId, variant), { force: true });
  const next: CardsState = {
    style: opts.style ?? st.style,
    calls: 0,
    draws: 0,
    cards: keepAt,
    kept: keepDrawn,
    drawn: keepDrawn,
    ...(st.placed
      ? { placed: st.placed.filter((cid) => keepDrawn.includes(cid)) }
      : st.done
        ? { placed: keepDrawn }
        : {}),
    liked: st.liked.filter((id) => keepDrawn.includes(id)),
    ...(st.width !== undefined ? { width: st.width } : {}),
    ...(st.height !== undefined ? { height: st.height } : {}),
    ...(st.fps !== undefined ? { fps: st.fps } : {}),
    ...(opts.notes !== undefined ? { notes: opts.notes } : {}),
    ...(opts.notesKey !== undefined ? { notesKey: opts.notesKey } : {}),
    ...(opts.sheetNote !== undefined ? { sheetNote: opts.sheetNote } : {}),
    ...(opts.sheetNotes !== undefined ? { sheetNotes: opts.sheetNotes } : {}),
    replan: true,
  };
  await saveCards(editId, variant, next);
  return next;
}

/** What the cards step says while its look sheet waits. The go wakes it; it also looks again this seldom, as a fallback. */
export const SHEET_LINE = "Look sheet: waiting for your go";
const SHEET_WAKE_S = 6 * 3600;

/**
 * The look sheet of the drawn cards, made once and kept (sheetFile), then the step waits until the person gives their go
 * or a note. Answers the state to lay the cards from. A sheet that cannot be laid out holds nothing up: the cards are
 * laid as they are. The state is read again before waiting: a go or a note given while this run was out counts now.
 */
async function lookSheetWait(editId: string, variant: string, owner: string, st: CardsState): Promise<CardsState> {
  if (st.go) return st;
  if (!st.sheet) {
    const shown = (st.cards ?? []).filter((c) => st.drawn.includes(c.id)).map((c) => c.id);
    const made = await lookSheet(owner, editId, variant, shown, st.width!, st.height!, serverDraw.enabled).catch((e) => {
      if (e instanceof Waiting) throw e;
      return null;
    });
    if (!made) return st;
    await writeFile(sheetFile(editId, variant), Buffer.from(made.image.jpegBase64, "base64"));
    await saveCards(editId, variant, { ...st, sheet: { at: clock.now() } });
  }
  const now = readCards(editId, variant);
  if (now?.go) return now;
  // no sheet now: a note made the cards start again, so the step runs again at once
  throw now?.sheet ? new Waiting(SHEET_WAKE_S, SHEET_LINE) : new Waiting(1);
}

/** True when the timeline has at least one enabled non-card visual source or plan text so it won't render solid black without cards. */
function hasVisualFootage(tl: Timeline): boolean {
  if (tl.plan?.texts?.length) return true;
  for (const tid of trackIdsOf(tl.tracks, "V")) {
    const tr = tl.tracks[tid];
    if (!tr || (tid !== "V1" && tr.hidden) || tr.mute) continue;
    for (const item of tr.items) {
      if (item.enabled === false) continue;
      const src = tl.sources[item.src];
      if (src && src.w > 0 && src.h > 0 && !isCardSource(item.src, src)) return true;
    }
  }
  return false;
}

export async function cardsStep(ctx: StepContext): Promise<void> {
  const { edit, variant, signal } = ctx;
  if (!variant) return;
  const editAnim = animationOf(edit);
  const existing = readCards(edit.id, variant);
  const editStyle = editAnim ? findAnimation(ownerOf(edit), editAnim) : null;
  const hasCustom = !!existing?.cards?.some((c) => c.customScript === true);
  const validEditAnim = editAnim && editStyle && !editStyle.from ? editAnim : undefined;
  // Preserve direct custom-script cards under "custom" even when the edit has no animation style (or a deleted/community one)
  const styleId = validEditAnim ?? (hasCustom ? "custom" : editAnim);
  const draft = readDraft(edit.id, variant);
  if (!styleId) {
    if (draft && Object.entries(draft.timeline?.sources ?? {}).some(([k, s]) => isCardSource(k, s))) {
      const laid = placeCards(draft.timeline, []);
      const ai = `${AI_NOTE} (cards)`;
      await saveDraft(edit.id, variant, {
        timeline: laid.timeline,
        notes: [...draft.notes.filter((n) => n !== ai), ai],
        ...(draft.due ? { due: draft.due } : {}),
        ...(draft.symbolic ? { symbolic: draft.symbolic } : {}),
      });
      await refreshPlanManifest(edit.id, variant, laid.timeline, draft.symbolic);
      await clearCards(edit.id, variant);
    }
    return;
  }
  if (!draft) throw new Error(`No draft ${variant} to put cards on`);
  try {
    let st = existing;
    // the edit was given another style since: drop non-custom AI cards, preserving any direct customScript cards;
    // a note sent since these cards were planned (chat or Review) plans line cards again with it, while keeping
    // explicitly requested (`at`) cards intact (664793c30)
    if (st && st.style !== styleId) {
      const customCards = (st.cards ?? []).filter((c) => c.customScript === true);
      if (!customCards.length) {
        await clearCards(edit.id, variant);
        st = null;
      } else {
        const customIds = new Set(customCards.map((c) => c.id));
        const dropped = (st.cards ?? []).filter((c) => !customIds.has(c.id));
        for (const c of dropped) {
          await rm(cardFile(edit.id, variant, c.id, undefined, false, "mp4")!, { force: true });
          await rm(cardFile(edit.id, variant, c.id, undefined, false, "webm")!, { force: true });
          for (const s of STILLS) await rm(cardFile(edit.id, variant, c.id, s)!, { force: true });
          const sf = cardScriptFile(edit.id, variant, c.id);
          if (sf) await rm(sf, { force: true });
          const af = cardAudioFile(edit.id, variant, c.id);
          if (af) await rm(af, { force: true });
          const cf = cardCuesFile(edit.id, variant, c.id);
          if (cf) await rm(cf, { force: true });
        }
        if (dropped.length) {
          await rm(scriptFile(edit.id, variant), { force: true });
          await rm(sheetFile(edit.id, variant), { force: true });
        }
        const keepDrawn = st.drawn.filter((id) => customIds.has(id));
        const allCustomDrawn = customCards.every((c) => keepDrawn.includes(c.id));
        const replanLine = styleId !== "custom" && dropped.some((c) => !c.at);
        st = {
          ...st,
          style: styleId,
          cards: customCards,
          kept: keepDrawn,
          drawn: keepDrawn,
          ...(st.placed ? { placed: st.placed.filter((id) => keepDrawn.includes(id)) } : {}),
          liked: st.liked.filter((id) => keepDrawn.includes(id)),
          calls: replanLine ? 0 : st.calls,
          draws: replanLine ? 0 : st.draws,
          askedAt: undefined,
          threw: undefined,
          note: undefined,
          replan: replanLine ? true : undefined,
          done: replanLine ? false : allCustomDrawn,
        };
        await saveCards(edit.id, variant, st);
      }
    } else if (st?.cards && !st.replan && notesChanged(st, edit.feedback)) {
      const hasAt = st.cards.some((c) => c.at);
      const hasLine = st.cards.some((c) => !c.at);
      if (!hasAt) {
        await clearCards(edit.id, variant);
        st = null;
      } else if (hasLine) {
        st = await resetCardsForReplan(edit.id, variant, st, { style: styleId, notes: st.notes, notesKey: st.notesKey });
      }
    }
    if (!st) st = emptyCards(styleId);
    if (!st.done) st = await make(ctx, draft.timeline, st);
    if (signal.aborted) return;
    // Never silently render and file a 100% black video when cards are the only visual on an audio-only timeline and 0 cards drew
    if (!st.drawn.length && st.note && !hasVisualFootage(draft.timeline)) {
      throw Object.assign(new Error(st.note), { terminal: true });
    }
    // an edit in passes: the drawn cards wait on a look sheet for the person's go or note (todo.ts, POST …/jobs/:job/go)
    if (edit.style?.passes && st.drawn.length && !st.go) st = await lookSheetWait(edit.id, variant, ownerOf(edit), st);
    await place(edit.id, variant, st);
  } catch (e) {
    if (e instanceof Waiting || signal.aborted || (e instanceof Error && (e as { terminal?: boolean }).terminal === true)) throw e;
    // whatever went wrong, the version goes on to its preview: cards never hold an edit up (unless there is no other visual footage)
    console.error("[editor] cards:", e);
    const st = readCards(edit.id, variant) ?? emptyCards(styleId);
    withdraw(libraryDb(), `${edit.id}:${variant}`);
    const why = reason(e);
    await saveCards(edit.id, variant, { ...st, askedAt: undefined, note: why, done: st.calls > 0 || st.draws > 0 }).catch(() => {});
    if (!st.drawn.length && !hasVisualFootage(draft.timeline)) {
      throw Object.assign(new Error(why), { terminal: true });
    }
  }
}
