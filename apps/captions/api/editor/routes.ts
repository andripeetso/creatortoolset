import { checkSummary, insight, recordCheck, renderIdentity, savePreferences } from "./insight";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { defaultTrackName, EDIT_FEEDBACK_TEXT_MAX, EDIT_MODES, EDIT_SLOTS, EDIT_STEPS, TRACKS, hasLocalSources, isLocalSource, isStillSource, isTrackId, mergeEditPolicy, resolveEditPolicy, type AnyTrackId, type EditMode, type EditPolicyPatch, type EditSlot, type EditStep, type EditSummary, type Item, type Renders, type Timeline, type VersionMark, type VersionPlan } from "../../contracts/editor";
import { deviceOf } from "../lib/devices";
import { hasTeam, serverKind } from "../lib/env";
import { serverWeight, serverWorks } from "../work/server-work";
import { claimFirstCreation, recordFirstCreation } from "../lib/setup-store";
import { aiScope } from "../ai-complete";
import { innerCall, jobTurn, type AuthVars } from "../auth";
import { canStartEditTurn, chatBusy, editChat, isAdminHere, picturesInChat, startEditTurn, unattended } from "../assistant";
import { libraryDb } from "../library/db";
import { enqueueJob } from "../library/jobs";
import { wordsOf, type TimedWord } from "../library/transcribe";
import { onUploadDone } from "../library/upload-done";
import { ZipFile } from "yazl";
import { exportGaps, handoverManifest, handoverReadme } from "./carry";
import { toFcp7Xml, toFcpxml } from "./fcpxml";
import { footageTargetFor } from "./ingest";
import { notTyped } from "./own-words";
import { applyPostFiles, clampManifestTtlDays, mediaPaths, safeEditFile } from "./media";
import { otioText, toOtio } from "./otio";
import { qaOf } from "./qa";
import { forgetFinished, finishedOf, removeFinished } from "./finished";
import { addFeedback, AI_NOTE, animationOf, cleanVoice, cutByHand, DRAFT, draftRev, editWorkspacePerms, enrichPreview, filedAs, findEditByReviewAsset, HAND_NOTE, handCut, listDraftHistoryPage, markDraft, MAX_SOURCES, newestDraft, parseHistoryCursor, purgeEdit, redactLocalPaths, restoreFiledVersion, restoreRevision, serialFor, stripSourceCachePaths, queueVersion, allEdits, byToolAfter, cleanBrief, createEdit, initialSources, uploadFinished, draftNames, editDir, editorDefaults, editRole, editSources, missingClips, gradeOf, mayRename, NoCollection, NoStyle, ownerOf, readDraft, readEdit, POST_UNFINISHED, postFiles, postUnfinished, readStep, saveEdit, saveStep, setChosenDefault, styleFields, summaryOf, VersionConflictError, viewOf, type DraftFile, type EditMeta, jobsOf, readFiled, saveDraft, seesEdit } from "./store";
import { forgetFailed, stemKey, voiceGroups } from "./voice-mix";
import { cleanSteps } from "./steps";
import { fileIntoProjects } from "./projects";
import { emptyTracks, NATURAL_CUT, sourceOf } from "./timeline";
import { lineTakes } from "./takes";
import { mayHaveAudio, checkRender, probe as probeMedia, type ProbeSummary } from "../library/media/probe";
import { ensureLibrary, homeOf, mainSourceFor } from "../library/access";
import { buildAssetQuery, knownOf } from "../library/query";
import { stretchesOf } from "../library/stretches";
import { readerOf } from "../library/reader";
import { assetRef, canSee } from "../library/sources";
import { ensureLibraryProxies } from "../library/places";
import { PLACES_MAX } from "../../contracts/places";
import { isId } from "../lib/ids";
import { createReadStream, existsSync, statSync } from "node:fs";
import { copyFile, link, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { PROPOSAL_STILLS } from "../../contracts/editor-styles";
import path from "node:path";
import { describeEdits } from "../../contracts/edit-summary";
import { cleanEdits, isSymbolicUnmaterialized, resolveClipKeys } from "../../contracts/edit-timeline";
import type { ClosedGenerator, ClosedSymbol, SymbolicMeta } from "../../contracts/closed-manifest";
import type { FramingMode } from "../../contracts/editor-policy";
import { trackIdsOf, type TimelineSource } from "../../contracts/editor";
import { applyEdits, clampFades, draftView, EditRefused, sanitizeItemEdits } from "./edits";
import { decodeLoudnessBlocks, fetchSoundMap, gatedLufs, readCachedSourceLufs } from "./audio-view";
import { isSpeechTrack } from "./bed";
import { soundOf } from "./sound";
import {
  AUDIO_MIX_PRESETS,
  FRAMING_MODES,
  arrangeTimelineSections,
  mixTimelineAudio,
  reframeTimeline,
  type AudioMixPreset,
} from "./intent";
import { branchTimeline, type BranchRange, type BranchReframeMode } from "./branch";
import { applyCommentEdits, AUTHOR, canonicalReviseHash, compileSymbolicDeltas, formatSymbolicDeltasPrompt, mergeEditLists, openComments, openHandEdits, readReviewTimelineView, remapPendingComments, reviseComment, reviseImages, reviseReqPath, symbolicRevisePrompt, wordsFor, type SymbolicCommentInput, type SymbolicReviseRequest } from "./revise";
import { writeJsonAtomic } from "../lib/write-json";
import { lookAt, LOOK_MAX, currentPreview } from "./look";
import { soundSeconds } from "../../contracts/sfx";
import { makeSfx, SfxError } from "./sfx-make";
import { soundSql } from "./sfx";
import { BROLL_POOL_MAX, brollRows, buildBrollRanker, filterVisible, loadBrollCandidates, loadBrollQuality, rowsWorkspace } from "./broll";
import { edlTracks, toEdl } from "./edl";
import { formatOf, fromSentBack, SentBackRefused, sentBackSummary } from "./sent-back";
import { importTimeline, MAX_TIMELINE_BYTES, TimelineError, timelineSources } from "../../contracts/timeline-import";
import { handCheck, refusal } from "../../src/lib/nle/check";
import { restorePause } from "./restore-pause";
import { fromNle, toNle } from "../../src/lib/nle/draft";
import type { NleItem, NleTimeline } from "../../src/lib/nle/model";
import { critiqueVideoFile } from "./critique";
import { BACKGROUND_KINDS } from "./ended";
import { enqueueMaterialize, getMaterializeStatus } from "./materialize";
import { facesOf, fileInReview, keepUpright, previewFile, previewSize, rendersOf } from "./preview";
import { buildEditPack, checkPictures, packContent, runRenderCheck, timelineSpeechInfo } from "./pack";
import { wordSrt, validStyle } from "./word-captions";
import { deliveryBundle } from "./film-credits";
import { evaluateRender } from "./evaluator";
import { rhythmReport } from "./rhythm";
import { animationApp } from "./animation-styles";
import { voiceApp } from "./voice";
import { editorChatApp, revisePrompt } from "./chat";
import { cardsApp, withVersionLock } from "./cards/routes";
import { nativeSessionApp } from "./native-session";
import { editorCleanupApp } from "./cleanup";
import { clearCards, MAX_SHEET_NOTES, readCards, saveCards, sheetFile } from "./cards/state";
import { cardsKeepNotes, resetCardsForReplan, syncCardsAfterCut } from "./cards/step";
import { heldPasses, markRead, readKeys, sheetOf, todoFor, waitsGo, workerOf } from "./todo";
import { approvePass, markPasses, nextPass, PASS_WORD, type Pass } from "./passes";
import { createStyle, deleteStyle, findStyle, markAsked, removeLearned, setDefault, stylesView, updateStyle } from "./styles";
import { dismiss, finishedText, keep, propose, stillFile, videoStills } from "./style-proposals";
import { buildClosedManifest, draftManifestPath, fileSymbolicReviewMap, readClosedManifest, writeClosedManifest } from "./symbolic";
import { cancelPendingMaterialize, markRead as markFeedbackRead, stopEdit, wakeEditorWorkers } from "./worker";
import { emitEvent, onEvent } from "../lib/events";
import { answerComments, readComments, readMeta, setApproval } from "../review";
import { inProjectOf, loadSharedWorkspaceAccess, projectOf } from "../lib/project-of";
import { MEDIA_EXT } from "../work/tasks";
import { sharedHere } from "../lib/workshop/workspace";
import { currentWorkspaceId, listWorkspaceId } from "../lib/workspace-scope";
import { workspaceOf, workspacePermissionsOf } from "../lib/workspaces";
import { findUser, mayChange, mayUse, type SessionUser } from "../users";
import { getWorkspace, resolveProjectId } from "../lib/workshop/workspace";

/**
 * AI Editor routes (contracts/editor.ts), mounted at /api/editor behind the `editor` tool gate (boot.ts). Edits are
 * shared in their workspace (store.ts editRole): one the caller doesn't see is 404, as one that does not exist. Anyone
 * with Read & write on the AI Editor there (boot.ts WRITE_GATES) runs, retries and makes the next version of any of
 * them; each step they ask for runs as them (the job's actor), on their own keys and AI. Renaming and the trash are the
 * maker's and the workspace owner's (store.ts mayRename).
 */

export const editorApp = new Hono<{ Variables: AuthVars }>();

/** Full unified V1..V9 / A1..A9 capability set for direct timeline composition (`compose: true`). */
const COMPOSE_VIDEO_FIELDS = ["zoom", "pan", "tilt", "rot", "opacity", "speed", "fade_in", "fade_out", "enabled", "flip", "crop", "freeze", "hidden"];
const COMPOSE_AUDIO_FIELDS = ["gain_db", "speed", "fade_in", "fade_out", "enabled", "mute"];
const COMPOSE_RENDERS: Renders = {
  edj_version: 2,
  tracks: {
    ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`V${i + 1}`, COMPOSE_VIDEO_FIELDS])),
    ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`A${i + 1}`, COMPOSE_AUDIO_FIELDS])),
  },
};

const parseMode = (raw: unknown): EditMode | undefined =>
  typeof raw === "string" && (EDIT_MODES as readonly string[]).includes(raw) ? (raw as EditMode) : undefined;

const parsePolicyPatch = (raw: unknown): EditPolicyPatch | undefined =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as EditPolicyPatch) : undefined;

const isProbeReady = (row: { kind?: string | null } | undefined, probe: ProbeSummary | null): boolean =>
  !!row && !!probe && (probe.duration > 0 || (probe.width > 0 && probe.height > 0 && (row.kind === "image" || !probe.acodec)));

/**
 * Normalizes a `compose: true` timeline payload (accepting either full `NleTimeline` or shorthand
 * `{ width?, height?, fps?, name?, sources?, tracks, markers? }` where each track is an item array or `{ name?, items }`)
 * into an `NleTimeline` ready for source resolution and deterministic repair.
 */
function normalizeComposeInput(raw: unknown, prev: Timeline): NleTimeline | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!obj.tracks || typeof obj.tracks !== "object" || Array.isArray(obj.tracks)) return null;
  const hdr = obj.timeline && typeof obj.timeline === "object" && !Array.isArray(obj.timeline) ? (obj.timeline as Record<string, unknown>) : obj;
  const rawFps = Number(hdr.fps ?? prev.fps);
  const fps = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : prev.fps || 25;
  const rawW = Number(hdr.width ?? prev.width);
  const rawH = Number(hdr.height ?? prev.height);
  const width = Number.isFinite(rawW) && rawW >= 2 ? Math.round(rawW) : prev.width || 1080;
  const height = Number.isFinite(rawH) && rawH >= 2 ? Math.round(rawH) : prev.height || 1920;
  const name = typeof hdr.name === "string" && hdr.name.trim() ? hdr.name.trim() : prev.name;

  const rawSources = obj.sources && typeof obj.sources === "object" && !Array.isArray(obj.sources) ? (obj.sources as NleTimeline["sources"]) : {};
  const sources: NleTimeline["sources"] = { ...rawSources };
  const tracks: NleTimeline["tracks"] = {};

  for (const [id, rawTr] of Object.entries(obj.tracks as Record<string, unknown>)) {
    const arr = Array.isArray(rawTr)
      ? rawTr
      : rawTr && typeof rawTr === "object" && Array.isArray((rawTr as { items?: unknown }).items)
        ? (rawTr as { items: unknown[] }).items
        : null;
    if (!arr) {
      tracks[id] = rawTr as NleTimeline["tracks"][string];
      continue;
    }
    const trObj = !Array.isArray(rawTr) && rawTr && typeof rawTr === "object" ? (rawTr as Record<string, unknown>) : {};
    const trackName = typeof trObj.name === "string" && trObj.name.trim() ? trObj.name.trim() : isTrackId(id) ? defaultTrackName(id as AnyTrackId) : id;
    const items: NleItem[] = [];
    for (const rawIt of arr) {
      if (!rawIt || typeof rawIt !== "object" || Array.isArray(rawIt)) continue;
      const it = { ...(rawIt as Record<string, unknown>) } as NleItem & Record<string, unknown>;
      // Map camelCase aliases to NLE snake_case fields
      if (it.gainDb !== undefined && it.gain_db === undefined) {
        it.gain_db = it.gainDb as number;
        delete it.gainDb;
      }
      if (it.fadeIn !== undefined && it.fade_in === undefined) {
        it.fade_in = it.fadeIn as number;
        delete it.fadeIn;
      }
      if (it.fadeOut !== undefined && it.fade_out === undefined) {
        it.fade_out = it.fadeOut as number;
        delete it.fadeOut;
      }
      if (typeof it.src === "string" && it.src && !sources[it.src]) {
        const existing = prev.sources[it.src];
        sources[it.src] = existing
          ? ({ ...existing } as NleTimeline["sources"][string])
          : ({ versionId: it.src } as unknown as NleTimeline["sources"][string]);
      }
      items.push(it);
    }
    tracks[id] = {
      ...(trObj as Record<string, unknown>),
      name: trackName,
      items,
    } as NleTimeline["tracks"][string];
  }

  const markers = Array.isArray(obj.markers) ? (obj.markers as NleTimeline["markers"]) : [];
  return {
    ...(typeof obj.edj_version === "number" ? { edj_version: obj.edj_version } : {}),
    timeline: { name, fps, width, height },
    sources,
    tracks,
    markers,
  };
}

/**
 * Deterministic repair pass for `compose: true` timelines after authoritative library metadata is loaded:
 * fills missing track names, sorts items by `rec`, resolves missing `in`/`rec`/`len` defaults (4s for stills),
 * clamps `len` to real clip durations, prevents same-track overlaps, and clamps fades/opacity/gain. Answers the clips
 * that start past the end of their file (the save is refused), and takes a start in seconds as `in_s`.
 */
function repairComposeTimeline(nle: NleTimeline, sources: NleTimeline["sources"]): string[] {
  const past: string[] = [];
  const tlFps = Number.isFinite(nle.timeline?.fps) && nle.timeline.fps > 0 ? nle.timeline.fps : 25;
  const rawW = nle.timeline?.width;
  const rawH = nle.timeline?.height;
  nle.timeline = {
    name: typeof nle.timeline?.name === "string" && nle.timeline.name.trim() ? nle.timeline.name.trim() : "Timeline",
    fps: tlFps,
    width: typeof rawW === "number" && Number.isFinite(rawW) && rawW >= 2 ? Math.round(rawW) : 1080,
    height: typeof rawH === "number" && Number.isFinite(rawH) && rawH >= 2 ? Math.round(rawH) : 1920,
  };
  for (const [id, tr] of Object.entries(nle.tracks)) {
    if (!tr || !Array.isArray(tr.items)) continue;
    if ((!tr.name || typeof tr.name !== "string") && isTrackId(id)) tr.name = defaultTrackName(id as AnyTrackId);
    // Preserve input order on equal or missing `rec`
    const indexed = tr.items.map((it, idx) => ({ it, idx }));
    indexed.sort((a, b) => {
      const ra = typeof a.it.rec === "number" && Number.isFinite(a.it.rec) ? a.it.rec : Number.POSITIVE_INFINITY;
      const rb = typeof b.it.rec === "number" && Number.isFinite(b.it.rec) ? b.it.rec : Number.POSITIVE_INFINITY;
      return ra === rb ? a.idx - b.idx : ra - rb;
    });
    let cursor = 0;
    const repaired: NleItem[] = [];
    for (const { it } of indexed) {
      const rec = typeof it.rec === "number" && Number.isFinite(it.rec) ? Math.max(cursor, Math.round(it.rec)) : cursor;
      it.rec = rec;
      if (it.speed !== undefined && typeof it.speed === "number" && Number.isFinite(it.speed)) {
        it.speed = Math.max(0.25, Math.min(4, it.speed));
      }
      const src = sources[it.src];
      const still = !!src && (isStillSource(src) || (typeof src.dur === "number" && src.dur === 0));
      // in_s: the start in the file in seconds, for a caller that can't know the file's own frame rate (a sound file's is made up)
      const { in_s: inS } = it as { in_s?: unknown };
      delete (it as { in_s?: unknown }).in_s;
      if (typeof inS === "number" && Number.isFinite(inS) && src?.fps && src.fps > 0) it.in = inS * src.fps;
      let srcIn = typeof it.in === "number" && Number.isFinite(it.in) ? Math.max(0, Math.round(it.in)) : 0;
      let len = typeof it.len === "number" && Number.isFinite(it.len) ? Math.max(1, Math.round(it.len)) : 0;
      if (src) {
        if (still || it.freeze) {
          srcIn = still ? 0 : Math.min(srcIn, Math.max(0, (src.dur || 1) - 1));
          if (!len) len = Math.max(1, Math.round(tlFps * 4));
        } else if (typeof src.dur === "number" && Number.isFinite(src.dur) && src.dur > 0) {
          const srcFps = typeof src.fps === "number" && Number.isFinite(src.fps) && src.fps > 0 ? src.fps : tlFps;
          // a start past the end of the file is a wrong number (one counted at another file's frame rate), never a clip to
          // shorten: shortened, it saves as a sliver and the cut renders silent there
          if (srcIn >= src.dur) {
            past.push(`The ${id} clip at ${(rec / tlFps).toFixed(2)} s starts ${(srcIn / srcFps).toFixed(2)} s into ${src.name}, which is ${(src.dur / srcFps).toFixed(2)} s long. "in" counts that file's own frames (${srcFps} a second); in_s takes seconds`);
          }
          srcIn = Math.min(srcIn, Math.max(0, src.dur - 1));
          const spd = typeof it.speed === "number" && it.speed > 0 ? it.speed : 1;
          const rate = (srcFps / tlFps) * spd;
          let maxAvail = Math.max(1, Math.floor((src.dur - srcIn) / rate));
          while (maxAvail > 1 && srcIn + Math.ceil(maxAvail * rate - 1e-6) > src.dur) maxAvail--;
          if (!len || len > maxAvail) len = maxAvail;
        } else if (!len) {
          len = Math.max(1, Math.round(tlFps * 4));
        }
      } else if (!len) {
        len = Math.max(1, Math.round(tlFps * 4));
      }
      it.in = srcIn;
      it.len = len;
      if (typeof it.opacity === "number" && Number.isFinite(it.opacity)) it.opacity = Math.max(0, Math.min(1, it.opacity));
      if (typeof it.gain_db === "number" && Number.isFinite(it.gain_db)) it.gain_db = Math.max(-60, Math.min(30, it.gain_db));
      if (it.keys !== undefined && (id.startsWith("V") || id.startsWith("A"))) {
        const srcFps = typeof src?.fps === "number" && Number.isFinite(src.fps) && src.fps > 0 ? src.fps : tlFps;
        const resolved = resolveClipKeys(it.keys as Record<string, unknown> | null, {
          srcIn: it.in,
          lenFrames: it.len,
          tlFps,
          srcFps,
          speed: typeof it.speed === "number" ? it.speed : undefined,
          trackKind: id.startsWith("V") ? "V" : "A",
        });
        if (resolved) it.keys = resolved;
        else if (it.keys === null) delete it.keys;
      }
      if (it.fade_in !== undefined || it.fade_out !== undefined) {
        if (typeof it.fade_in === "number" && Number.isFinite(it.fade_in)) it.fade_in = Math.max(0, Math.round(it.fade_in));
        else delete it.fade_in;
        if (typeof it.fade_out === "number" && Number.isFinite(it.fade_out)) it.fade_out = Math.max(0, Math.round(it.fade_out));
        else delete it.fade_out;
        clampFades(it as unknown as Item, it.len);
      }
      repaired.push(it);
      cursor = it.rec + it.len;
    }
    tr.items = repaired;
  }
  return past;
}

type C = Context<{ Variables: AuthVars }>;
const notFound = (c: C) => c.json({ error: "Not found", code: "not_found" }, 404);
/** What to say of clips an edit was refused: the ids that are no clip of this account's, so one mistyped id of many is found at once (null: all are clips). */
const noClip = async (user: string, ids: string[]): Promise<string | null> => {
  const missing = await missingClips(user, ids);
  return missing.length ? `Not found, or not this account's: ${missing.join(", ")}. media_search gives each clip's versionId.` : null;
};
const clipsNotFound = async (c: C, user: string, ids: string[]) => {
  const said = await noClip(user, ids);
  return said ? c.json({ error: said, code: "no_clip" }, 404) : notFound(c);
};
const body = async (c: C): Promise<Record<string, unknown>> => {
  const b = (await c.req.json().catch(() => null)) as unknown;
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
};

/** Parses an optimistic-concurrency revision from `body.baseRev` or `If-Match` (`"rev-N"`, `W/"rev-N"`, or `N`). */
function parseExpectedRev(c: C, b?: Record<string, unknown>): { rev?: number; invalid?: boolean } {
  const rawBody = b?.baseRev;
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof rawBody === "number" && Number.isInteger(rawBody) && rawBody >= 0) return { rev: rawBody };
    return { invalid: true };
  }
  const ifMatch = c.req.header("if-match")?.trim();
  if (!ifMatch || ifMatch === "*") return {};
  const m = /^(?:W\/)?"?(?:rev-)?(\d+)"?$/i.exec(ifMatch);
  if (!m) return { invalid: true };
  const parsed = Number(m[1]);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? { rev: parsed } : { invalid: true };
}

const versionConflict = (c: C, err: VersionConflictError) =>
  c.json({ error: err.message, code: "version_conflict", currentRev: err.currentRev }, 409);

/** A request an AI makes (one of its tools' own calls, or one with an AI key), not the person at their own screen. */
const viaTool = (c: C) => !!innerCall.getStore() || (!!c.req.header("authorization") && !c.get("clientSession"));

const safeUser = (u: SessionUser): SessionUser => (Array.isArray(u.off) ? u : { ...u, off: [] });
const TOOL_OFF = { error: "This app isn't switched on for your account", code: "TOOL_ACCESS" } as const;
const READ_ONLY_ERR = { error: "AI Editor is read-only for your account", code: "READ_ONLY" } as const;

/**
 * The edit, when the caller sees it, with who they are to it and their authoritative workspace permissions on that edit;
 * null (answer 404) when missing/invisible, or throws 403 when the edit's workspace switches off or restricts AI Editor.
 * `use`: they change it, run it or take its footage, so a teammate must also see every clip it uses (store.ts seesEdit).
 */
async function load(c: C, use = false, write = c.req.method !== "GET" && c.req.method !== "HEAD") {
  const userObj = safeUser(c.get("user"));
  const user = userObj.username;
  const e = readEdit(c.req.param("id") ?? "");
  const role = await editRole(user, e);
  if (!e || !role || (use && !(await seesEdit(user, e)))) return null;
  const { wsId, perms } = await editWorkspacePerms(user, e);
  if (!mayUse(userObj, "editor", perms)) {
    throw new HTTPException(403, { res: c.json(TOOL_OFF, 403) });
  }
  if (write && !mayChange(userObj, "editor", perms)) {
    throw new HTTPException(403, { res: c.json(READ_ONLY_ERR, 403) });
  }
  return { e, role, user, wsId, perms };
}
type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;

/** The edit's view for the caller: `locked` when its name and the trash are not theirs. */
const viewFor = (r: Loaded, e: EditMeta = r.e) => ({ ...viewOf(e, r.user), ...(mayRename(r.user, e, r.role) ? {} : { locked: true as const }) });
const NOT_YOURS = { error: "Only the edit's maker or the workspace's owner renames it or moves it to the trash", code: "forbidden" } as const;

/** Whose editor settings and styles the caller works with: the team owner's in a workspace given to them, else their own. */
const settingsOf = async (c: C) => (await sharedHere(c.get("user")))?.owner ?? c.get("user").username;

// an edit made from clips still uploading (a phone's New edit) starts once the last one is in
onUploadDone.push((id, version) => void uploadFinished(id, version));

/**
 * A Review video an edit made: every comment written on it becomes one of the edit's notes, each once, as it is written
 * (and all of them again when the video is set to Changes, which brings in the ones from before this was kept). On any
 * of its versions, done or not: a later version made from the script reads them all. With the hand timeline edits a
 * comment carries, in words. Never a comment an AI's tool wrote.
 */
async function keepComments(asset: string, owner: string): Promise<void> {
  const hit = findEditByReviewAsset(asset, owner);
  if (!hit) return;
  const { edit: e, variant } = hit;
  const fpsOf = new Map(((await readMeta(asset))?.versions ?? []).map((v) => [v.n, v.fps]));
  const said = (await readComments(asset)).flatMap((x) => {
    if (x.parentId || x.ai) return [];
    const hand = cleanEdits((x.plugins?.["timeline-edits"] as { edits?: unknown } | undefined)?.edits);
    const text = [x.text.trim(), hand.length ? `[their own timeline edits: ${describeEdits(hand, fpsOf.get(x.version) || 25)}]` : ""].filter(Boolean).join(" ");
    return text ? [{ at: x.createdAt, from: "review" as const, variant, n: x.version, ...(x.t !== undefined ? { t: x.t } : {}), text, by: x.user ?? x.author }] : [];
  });
  if (!said.length) return;
  await serialFor(e.id, async () => {
    const cur = readEdit(e.id);
    if (!cur || cur.trashedAt) return;
    await addFeedback(e.id, said);
  });
}
onEvent("review.changes", ({ asset, owner }) => keepComments(asset, owner));
onEvent("review.comments", ({ asset, owner }) => keepComments(asset, owner));

/**
 * A cut an edit in passes filed was approved in Review: that is the go for its next pass (approvePass). Only the newest
 * cut of the version, and only from someone who may work on the edit (a guest on a share link approves, nothing starts).
 */
onEvent("review.approved", async ({ asset, owner, by, n }) => {
  const hit = findEditByReviewAsset(asset, owner);
  if (!hit) return;
  const { edit: e, variant, preview: p } = hit;
  // as Carry on: the AI Editor on and not read-only for them in the edit's own workspace, and the edit theirs to work on (load)
  const u = by ? findUser(by) : null;
  if (p.n !== n || !u || !by || !(await editRole(by, e)) || !(await seesEdit(by, e))) return;
  const { perms } = await editWorkspacePerms(by, e);
  if (!mayUse(u, "editor", perms) || !mayChange(u, "editor", perms)) return;
  const next = (await readMeta(asset))?.versions.find((v) => v.n === n)?.next;
  await approvePass(e, variant, next, by);
});

async function targetCreatePerms(userObj: SessionUser, projectId: string | undefined) {
  const targetWsId = projectId ?? (await currentWorkspaceId(userObj)) ?? (hasTeam() ? workspaceOf(userObj.username)?.id : undefined);
  return targetWsId ? workspacePermissionsOf(userObj.username, targetWsId) : null;
}

editorApp.post("/", async (c) => {
  const userObj = safeUser(c.get("user"));
  const user = userObj.username;
  try {
    const b = await body(c);
    const rawSources = initialSources(b);
    const rawUploads = Array.isArray(b.uploads) ? [...new Set(b.uploads.filter((s): s is string => typeof s === "string"))] : [];
    if (rawSources.length > MAX_SOURCES || rawUploads.length > MAX_SOURCES) {
      return c.json({ error: `An edit takes up to ${MAX_SOURCES} clips`, code: "invalid" }, 400);
    }
    const mode = parseMode(b.mode);
    const policyPatch = parsePolicyPatch(b.policy);
    // made in the project asked for, if it is the person's, else the one they are in
    const projectId = await resolveProjectId(userObj, typeof b.projectId === "string" ? b.projectId : null);
    const targetPerms = await targetCreatePerms(userObj, projectId);
    if (!mayUse(userObj, "editor", targetPerms)) return c.json(TOOL_OFF, 403);
    if (!mayChange(userObj, "editor", targetPerms)) return c.json(READ_ONLY_ERR, 403);
    let e: EditMeta | null;
    if (mode === "direct" && !rawSources.length && !rawUploads.length) {
      const owner = (projectId && (await getWorkspace(userObj)).projects.find((p) => p.id === projectId)?.owner) || user;
      e = await createEdit(user, b, viaTool(c), projectId, homeOf(owner));
    } else {
      e = await createEdit(user, b, viaTool(c), projectId);
    }
    if (!e) return clipsNotFound(c, user, rawSources);
    const { perms: createdPerms } = await editWorkspacePerms(user, e);
    if (!mayUse(userObj, "editor", createdPerms)) {
      stopEdit(e.id);
      await purgeEdit(e.id);
      return c.json(TOOL_OFF, 403);
    }
    if (!mayChange(userObj, "editor", createdPerms)) {
      stopEdit(e.id);
      await purgeEdit(e.id);
      return c.json(READ_ONLY_ERR, 403);
    }
    const turn = jobTurn(c.req.header("authorization"));
    const nextMeta: EditMeta = {
      ...e,
      ...(mode ? { mode } : {}),
      ...(policyPatch ? { policy: resolveEditPolicy({ ...e, policy: policyPatch }) } : {}),
      ...(b.directorPending === true && turn && !unattended(user, turn) ? { directorPending: true as const } : {}),
    };
    if (nextMeta !== e && (mode || policyPatch || nextMeta.directorPending)) {
      await saveEdit(nextMeta);
      e = nextMeta;
    }
    if (mode === "direct") {
      const built = rawSources.length ? clipsTimeline(`${e.name} v1`, rawSources, e.size) : null;
      const timeline: Timeline =
        built && built.placed > 0
          ? built.timeline
          : { name: `${e.name} v1`, fps: 25, width: e.size?.w ?? 1080, height: e.size?.h ?? 1920, sources: {}, tracks: emptyTracks(), markers: [] };
      await saveDraft(e.id, "v1", { timeline, notes: [] });
    }
    await fileIntoProjects(user, () => listFor(userObj));
    return c.json({ id: e.id });
  } catch (e) {
    if (e instanceof NoCollection) return notFound(c);
    if (e instanceof NoStyle) return c.json({ error: e.message, code: "not_found" }, 404);
    throw e;
  }
});

/**
 * The edits the person sees (their own, and every one in a workspace given to them), newest first, each with the
 * project it is in as its workspace's owner files it (lib/project-of.ts: an old one is the first brand's);
 * ?projectId= only those of that project of theirs; none asked: the workspace the request works in (the app's header,
 * a chat's tools), so a chat never lists another workspace's edits.
 */
editorApp.get("/", async (c) => {
  const user = safeUser(c.get("user"));
  const want = await listWorkspaceId(user, c.req.query("projectId"));
  const only = want && (await inProjectOf(user, want)) ? want : undefined;
  const scopeWsId = only ?? want ?? (hasTeam() ? workspaceOf(user.username)?.id : undefined);
  if (scopeWsId && !mayUse(user, "editor", workspacePermissionsOf(user.username, scopeWsId))) {
    return c.json(TOOL_OFF, 403);
  }
  const all = await listFor(user);
  // the edits there before projects were filed go into their videos' folders once (projects.ts); the folders' change stream refreshes the list
  void fileIntoProjects(user.username, () => all, true);
  return c.json(only ? all.filter((e) => e.projectId === only) : all);
});

/** Every edit `user` sees, newest first, with the project it is in, how many versions it has and its newest one's Review still. */
async function listFor(user: SessionUser): Promise<EditSummary[]> {
  return (await seenBy(user)).map(({ e, projectId }) => {
    const drafts = draftNames(e.id);
    const names = drafts.filter((n) => !e.marks?.[n]?.trashedAt);
    const still = newestStill(e.id, names);
    return { ...summaryOf(e, drafts), ...(projectId ? { projectId } : {}), versionCount: names.length, ...(names.length ? { newest: newestDraft(e.id, names)! } : {}), ...(still ? { still } : {}), ...(waitsGo(e) ? { waits: "go" as const } : {}) };
  }).sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Every edit `user` sees, not in the trash, with the project it is in (as its workspace's owner files it). */
async function seenBy(rawUser: SessionUser): Promise<{ e: EditMeta; projectId?: string }[]> {
  const user = safeUser(rawUser);
  const sharedAccess = await loadSharedWorkspaceAccess(user.username);
  const preloaded = { sharedAccess, home: homeOf(user.username) };
  const out: { e: EditMeta; projectId?: string }[] = [];
  for (const e of allEdits()) {
    if (e.trashedAt || !(await editRole(user.username, e, preloaded))) continue;
    const owner = ownerOf(e);
    const of = await sharedAccess.projectOf(owner);
    const resolvedProjectId = of?.(e.projectId);
    const perms = resolvedProjectId
      ? workspacePermissionsOf(user.username, resolvedProjectId) ?? (await editWorkspacePerms(user.username, e)).perms
      : (await editWorkspacePerms(user.username, e)).perms;
    if (!mayUse(user, "editor", perms)) continue;
    out.push({ e, projectId: resolvedProjectId });
  }
  return out;
}

/** The Review version filed last among `names`: its asset and number (the filed cut's file time says which is newest). */
function newestStill(id: string, names: string[]): { asset: string; n: number } | undefined {
  const filed = readStep(id, "review") ?? {};
  let best: { asset: string; n: number; at: number } | undefined;
  for (const n of names) {
    const p = filed[n];
    if (!p) continue;
    let at = 0;
    try {
      at = statSync(path.join(editDir(id), "filed", `${p.assetId}.${p.n}.json`)).mtimeMs;
    } catch {
      /* filed before cuts were kept: oldest */
    }
    if (!best || at > best.at) best = { asset: p.assetId, n: p.n, at };
  }
  return best && { asset: best.asset, n: best.n };
}

/** The frame a quick timeline can be asked for by name; left out, its first picture's own shape (tall when it has none). */
const TIMELINE_SHAPES = { wide: { w: 1920, h: 1080 }, tall: { w: 1080, h: 1920 }, square: { w: 1080, h: 1080 } } as const;

/** A timeline with `ids` laid end to end in order: video and still images (4s default) on V1 (with linked A1 when
 *  video has sound), audio-only clips on A1. `unread`: how many of the skipped the Media Library has not read yet. */
function clipsTimeline(name: string, ids: string[], size?: { w: number; h: number } | null): { timeline: Timeline; placed: number; skipped: number; unread: number } {
  const rowOf = libraryDb().prepare("SELECT a.title, a.kind, v.probe FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?");
  const ready: { id: string; src: ReturnType<typeof sourceOf>; sound: boolean; still: boolean }[] = [];
  let unread = 0;
  for (const id of ids) {
    const row = rowOf.get(id) as { title: string; kind?: string | null; probe: string | null } | undefined;
    const probe = row?.probe ? (JSON.parse(row.probe) as ProbeSummary) : null;
    if (!probe) unread++;
    if (!isProbeReady(row, probe)) continue;
    const src = sourceOf(id, row!.title, probe!, row!.kind ?? undefined);
    const still = isStillSource(src);
    ready.push({ id, src, sound: !still && mayHaveAudio(probe!), still });
  }
  const lead = ready.find((r) => r.src.w > 0)?.src ?? ready[0]?.src;
  const fps = lead?.fps || 25;
  const width = size?.w || lead?.w || 1080;
  const height = size?.h || lead?.h || 1920;
  const timeline: Timeline = { name, fps, width, height, sources: {}, tracks: emptyTracks(), markers: [] };
  let rec = 0;
  let placed = 0;
  for (const { id, src, sound, still } of ready) {
    if (!(src.w > 0 || sound)) continue;
    const len = still ? Math.max(1, Math.round(fps * 4)) : Math.floor((src.dur * fps) / src.fps);
    if (len < 1) continue;
    timeline.sources[id] = src;
    placed++;
    const link = `c${placed}`;
    if (src.w > 0) {
      timeline.tracks.V1.items.push({ src: id, in: 0, len, rec, ...(sound ? { link } : {}) });
      if (sound) timeline.tracks.A1.items.push({ src: id, in: 0, len, rec, link });
    } else {
      timeline.tracks.A1.items.push({ src: id, in: 0, len, rec });
    }
    rec += len;
  }
  return { timeline, placed, skipped: ids.length - placed, unread };
}

/**
 * An edit with one timeline (v1) in the workspace the person works in, for editing by hand. With no `sources`, v1 is
 * empty (default style's size, else 1080 × 1920; 25 fps). With `sources` (library version ids in the same workspace),
 * those clips (video, still images, or audio) are laid end to end on v1 so the timeline opens with all of them ready.
 */
editorApp.post("/empty", async (c) => {
  const user = safeUser(c.get("user"));
  const b = await body(c);
  const projectId = await resolveProjectId(user, typeof b.projectId === "string" ? b.projectId : null);
  const targetPerms = await targetCreatePerms(user, projectId);
  if (!mayUse(user, "editor", targetPerms)) return c.json(TOOL_OFF, 403);
  if (!mayChange(user, "editor", targetPerms)) return c.json(READ_ONLY_ERR, 403);
  const owner = (projectId && (await getWorkspace(user)).projects.find((p) => p.id === projectId)?.owner) || user.username;
  const sources = Array.isArray(b.sources) ? [...new Set(b.sources.filter((s): s is string => typeof s === "string"))] : [];
  if (sources.length > MAX_SOURCES) return c.json({ error: `An edit takes up to ${MAX_SOURCES} clips`, code: "invalid" }, 400);
  const mode = parseMode(b.mode);
  const policyPatch = parsePolicyPatch(b.policy);
  const shape = b.shape === undefined ? null : TIMELINE_SHAPES[String(b.shape) as keyof typeof TIMELINE_SHAPES];
  if (shape === undefined) return c.json({ error: "shape is wide, tall or square", code: "invalid" }, 400);
  let built: ReturnType<typeof clipsTimeline> | null = null;
  if (sources.length) {
    const names = Array.isArray(b.sourceNames) ? b.sourceNames : [];
    const label = (id: string) => {
      const index = sources.indexOf(id);
      const title = names[index];
      return typeof title === "string" && title.trim() ? title : "Clip " + (index + 1);
    };
    if (!(await editSources(user.username, sources))) {
      if (!b.complete) return clipsNotFound(c, user.username, sources);
      const missing = await missingClips(user.username, sources);
      return c.json({ error: "Check access to " + (missing.length ? missing : sources).map(label).join(", ") + ".", code: "no_clip" }, 404);
    }
    built = clipsTimeline("", sources);
    // not read yet: a moment later it works; read, with nothing to lay (a broken/empty file): it never will
    if (b.complete === true && built.skipped) {
      const skipped = sources.filter((id) => !Object.hasOwn(built!.timeline.sources, id)).map(label).join(", ");
      const error = built.unread ? "The Media Library is still reading " + skipped + ". Try again in a moment." : "Check " + skipped + ". The video couldn’t be read.";
      return c.json({ error, code: "conflict" }, 409);
    }
    if (!built.placed)
      return built.unread
        ? c.json({ error: "These clips are still being read by the Media Library — try again in a moment", code: "conflict" }, 409)
        : c.json({ error: "These clips have no video, image, or sound", code: "invalid" }, 400);
  }
  const claim = claimFirstCreation(user.username, projectId, b.firstAttempt);
  if (claim.kind === "busy") return c.json({ error: "This project is still opening. Try again shortly." }, 409);
  if (claim.kind === "stale") return c.json({ error: "This choice changed. Reopen Home." }, 409);
  if (claim.kind === "saved") {
    if (claim.task?.kind !== "edit") return c.json({ error: "Reopen the project from Home." }, 409);
    return c.json({ id: claim.task.id, draft: claim.task.draft });
  }
  try {
    const name = typeof b.name === "string" && b.name.trim() ? { name: b.name } : {};
    const placedSources = built ? Object.keys(built.timeline.sources) : [];
    let e = placedSources.length
      ? await createEdit(user.username, { ...name, sources: placedSources }, viaTool(c), projectId)
      : await createEdit(user.username, name, viaTool(c), projectId, homeOf(owner));
    if (!e) return notFound(c);
    const { perms: createdPerms } = await editWorkspacePerms(user.username, e);
    if (!mayUse(user, "editor", createdPerms)) {
      stopEdit(e.id);
      await purgeEdit(e.id);
      return c.json(TOOL_OFF, 403);
    }
    if (!mayChange(user, "editor", createdPerms)) {
      stopEdit(e.id);
      await purgeEdit(e.id);
      return c.json(READ_ONLY_ERR, 403);
    }
    if (mode || policyPatch) {
      e = {
        ...e,
        ...(mode ? { mode } : {}),
        ...(policyPatch ? { policy: resolveEditPolicy({ ...e, policy: policyPatch }) } : {}),
      };
      await saveEdit(e);
    }
    const size = shape ?? e.size;
    if (built) {
      built.timeline.name = `${e.name} v1`;
      if (size?.w) built.timeline.width = size.w;
      if (size?.h) built.timeline.height = size.h;
    }
    const timeline: Timeline = built?.timeline ?? { name: `${e.name} v1`, fps: 25, width: size?.w ?? 1080, height: size?.h ?? 1920, sources: {}, tracks: emptyTracks(), markers: [] };
    await saveDraft(e.id, "v1", { timeline, notes: [] });
    recordFirstCreation(user.username, projectId, b.firstAttempt, { kind: "edit", id: e.id, draft: "v1" });
    await fileIntoProjects(user.username, () => listFor(user));
    return c.json({ id: e.id, draft: "v1", ...(built ? { placed: built.placed, ...(built.skipped ? { skipped: built.skipped } : {}) } : {}) }, 201);
  } finally {
    if (claim.kind === "reserved") claim.release();
  }
});

// where footage picked from this computer is filed (api/editor/ingest.ts); registered before /:id
editorApp.get("/footage-target", async (c) => {
  const t = await footageTargetFor(c.get("user").username);
  return t ? c.json(t) : notFound(c);
});

// the to-do (todo.ts) and whether a computer of the person's is on; registered before /:id
/** What waits on the person across the edits they see (?projectId= only that project's, as the list). */
editorApp.get("/todo", async (c) => {
  const user = c.get("user");
  const want = await listWorkspaceId(user, c.req.query("projectId"));
  const only = want && (await inProjectOf(user, want)) ? want : undefined;
  const edits = (await seenBy(user)).filter((x) => !only || x.projectId === only).map((x) => x.e);
  return c.json(await todoFor(user.username, edits, await readKeys(user.username)));
});

/** ✓ on a to-do row, or Mark all read: `keys`, the rows' own. */
editorApp.post("/todo/read", async (c) => {
  const keys = (await body(c)).keys;
  if (!Array.isArray(keys)) return c.json({ error: "keys: the to-do rows' keys", code: "invalid" }, 400);
  await markRead(c.get("user").username, keys.filter((k): k is string => typeof k === "string" && k.length < 200).slice(0, 500));
  return c.json({ ok: true });
});

editorApp.get("/worker", (c) => c.json(workerOf(c.get("user").username)));

// the defaults are registered before /:id, so "defaults" is never read as an edit id
// the defaults of the workspace the request works in (the window's, or the one picked in Settings: X-CT-Workspace);
// in a workspace given to the person, the workspace's own (its owner's): what a new edit there is made with
editorApp.get("/defaults", async (c) => c.json(await editorDefaults(await settingsOf(c), await currentWorkspaceId(c.get("user")))));

/** One slot's default in that workspace: an item id the person can choose from, or null for back to the pack's or the built-in one. */
editorApp.put("/defaults/:slot", async (c) => {
  const user = c.get("user").username;
  const slot = c.req.param("slot") as EditSlot;
  if (!EDIT_SLOTS.includes(slot)) return c.json({ error: "Unknown slot", code: "invalid" }, 400);
  const id = (await body(c)).id ?? null;
  const ws = await currentWorkspaceId(c.get("user"));
  const defaults = await editorDefaults(user, ws);
  if (id !== null && (typeof id !== "string" || !defaults.items[slot].some((i) => i.id === id))) return c.json({ error: "No such item for this slot", code: "invalid" }, 400);
  await setChosenDefault(user, slot, id, ws);
  return c.json(await editorDefaults(user, ws));
});

// the person's editing styles (contracts/editor-styles.ts), the workspace's in one given to them; registered before /:id, as the defaults are
// listed for the workspace a request works in (a phone or an API key with none: every style); the default is the app's current workspace's
editorApp.get("/styles", async (c) => c.json(stylesView(await settingsOf(c), await listWorkspaceId(c.get("user")), c.get("user").username, (await currentWorkspaceId(c.get("user"))) ?? "")));

const NOT_TYPED = "Not saved: the notes are not the user's own words in this chat. Send a whole phrase they typed themselves, or a passage of a long text they pasted with this message, word for word, or leave notes out: they write them on the style's sheet (Editor, Editing styles). Use playbook for AI-written editing guidance.";

/** An editing style's notes are the person's own words, also when the assistant saves them (own-words.ts). True when the save is refused. */
const notesNotTyped = (c: C, b: Record<string, unknown>): boolean => notTyped(c, b, ["notes", "addNotes"]);

const THEIR_PLAYBOOK = "Not saved: the user changed this style's playbook themselves, so it is theirs. Leave it as it is; they change it on the style's sheet.";

/**
 * A playbook sent is marked with who sent it: an AI's tool or key writes the researched one (`ai`), the person's own
 * screen makes it theirs (`person`), and one of theirs is never replaced or taken off by an AI. A string: refused.
 */
function playbookBy(c: C, b: Record<string, unknown>, had: ReturnType<typeof findStyle>): string | null {
  if (b.playbook === undefined) return null;
  const ai = viaTool(c);
  if (ai && had?.playbook?.by === "person") return THEIR_PLAYBOOK;
  if (b.playbook && typeof b.playbook === "object") b.playbook = { ...(b.playbook as object), by: ai ? "ai" : "person" };
  return null;
}

/** A new style from the fields sent, or with `fromEdit` from an edit of the caller's own (its choices, never its brief, script or footage). */
editorApp.post("/styles", async (c) => {
  const user = c.get("user").username;
  const b = await body(c);
  if (notesNotTyped(c, b)) return c.json({ error: NOT_TYPED, code: "not_typed" }, 409);
  playbookBy(c, b, null);
  const from = b.fromEdit === undefined ? undefined : readEdit(String(b.fromEdit));
  if (b.fromEdit !== undefined && !(await editRole(user, from ?? null))) return notFound(c);
  const made = createStyle(user, b, from ?? undefined, b.first === true, await currentWorkspaceId(c.get("user")));
  return typeof made === "string" ? c.json({ error: made, code: "invalid" }, 400) : c.json(made);
});

/** New edit's "How do you like to work?" put off (Not now): it is not shown again. */
editorApp.post("/styles/asked", (c) => {
  markAsked(c.get("user").username);
  return c.json({ ok: true });
});

/** The style New edit opens on in this workspace (one listed here), or `id: null` for none set: the last one used then. */
editorApp.put("/styles/default", async (c) => {
  const b = await body(c);
  const ws = await currentWorkspaceId(c.get("user"));
  if (b.id !== null && !(typeof b.id === "string" && stylesView(await settingsOf(c), ws).styles.some((s) => s.id === b.id))) return notFound(c);
  setDefault(c.get("user").username, ws ?? "", b.id);
  return c.json({ ok: true });
});

/**
 * The AI reads a reference and proposes a style (style-proposals.ts): `clip`, a library video's version id (its stills;
 * 202 with `waiting` while a computer makes them), stills sent as `file`, `finished: true` (the caller's finished
 * edits), or `chat: n`, the newest n pictures sent in the assistant's chat a reply is written in (found by that reply's
 * token, never by a path). Only a proposal: nothing uses it until the person keeps it.
 */
/** Styles of a workspace shared with the caller are its owner's: a suggestion kept there would be a style nobody lists. */
const SHARED_STYLES = { error: "This workspace's styles are its owner's to add", code: "forbidden" } as const;

editorApp.post("/styles/propose", async (c) => {
  const user = c.get("user").username;
  if ((await settingsOf(c)) !== user) return c.json(SHARED_STYLES, 403);
  const ws = await currentWorkspaceId(c.get("user"));
  const multipart = (c.req.header("content-type") ?? "").startsWith("multipart/");
  let made: Awaited<ReturnType<typeof propose>>;
  if (multipart) {
    const form = await c.req.parseBody({ all: true }).catch(() => ({}) as Record<string, unknown>);
    const files = [form.file].flat().filter((f): f is File => f instanceof File);
    if (!files.length) return c.json({ error: "Send the pictures as file", code: "invalid" }, 400);
    if (files.some((f) => f.size > 20 * 1024 * 1024)) return c.json({ error: "A picture is at most 20 MB", code: "invalid" }, 400);
    const stills = await Promise.all(files.slice(0, PROPOSAL_STILLS).map(async (f) => Buffer.from(await f.arrayBuffer())));
    made = await propose(user, { from: "pictures", label: `${stills.length} ${stills.length === 1 ? "picture" : "pictures"}`, stills }, ws);
  } else {
    const b = await body(c);
    if (typeof b.clip === "string" && b.clip) {
      const v = await videoStills(user, b.clip);
      if ("waiting" in v) return c.json({ waiting: v.waiting }, 202);
      if ("error" in v) return c.json({ error: v.error, code: v.status === 404 ? "not_found" : v.status === 409 ? "conflict" : "invalid" }, v.status);
      made = await propose(user, { from: "video", label: v.title || "A video", stills: v.frames }, ws);
    } else if (b.finished === true) {
      const t = finishedText(user, ws);
      if (typeof t === "string") return c.json({ error: t, code: "conflict" }, 409);
      made = await propose(user, { from: "finished", label: `${t.count} finished ${t.count === 1 ? "edit" : "edits"}`, stills: [], text: t.text }, ws);
    } else if (b.chat !== undefined) {
      const auth = c.req.header("authorization");
      const sent = /^Bearer ctj_/.test(auth ?? "") ? picturesInChat(user, jobTurn(auth) ?? "") : null;
      if (!sent) return c.json({ error: "Pictures come from the app's own chat. Outside it the user adds them on the Editing styles tab (Propose a style).", code: "invalid" }, 400);
      const n = Number(b.chat);
      if (!Number.isInteger(n) || n < 1) return c.json({ error: "Give chat: how many of the newest pictures the user sent in this chat to read", code: "invalid" }, 400);
      const pics = (await Promise.all(sent.slice(-Math.min(n, PROPOSAL_STILLS)).map((p) => readFile(p.file).catch(() => null)))).filter((x) => x !== null);
      if (!pics.length) return c.json({ error: "The user sent no picture in this chat that could be read", code: "invalid" }, 400);
      made = await propose(user, { from: "pictures", label: `${pics.length} ${pics.length === 1 ? "picture" : "pictures"} from the chat`, stills: pics }, ws);
    } else return c.json({ error: "Give clip (a library video's version id), pictures as file, finished: true, or chat: n", code: "invalid" }, 400);
  }
  return typeof made === "string" ? c.json({ error: made, code: "failed" }, 422) : c.json(made);
});

editorApp.get("/styles/proposals/:id/stills/:n", async (c) => {
  const file = stillFile(c.get("user").username, c.req.param("id"), Number(c.req.param("n")));
  const bytes = file && (await readFile(file).catch(() => null));
  return bytes ? new Response(bytes, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=31536000, immutable" } }) : notFound(c);
});

/** Keep: the person's own press on the proposal's sheet, never an AI's tool, so what the AI proposed is never applied by itself. */
editorApp.post("/styles/proposals/:id/keep", async (c) => {
  if (viaTool(c)) return c.json({ error: "Only the user keeps a proposal, on its sheet (Editor, Editing styles).", code: "forbidden" }, 403);
  if ((await settingsOf(c)) !== c.get("user").username) return c.json(SHARED_STYLES, 403);
  const kept = await keep(c.get("user").username, c.req.param("id"), await body(c));
  if (!kept) return notFound(c);
  return typeof kept === "string" ? c.json({ error: kept, code: "invalid" }, 400) : c.json(kept);
});

editorApp.delete("/styles/proposals/:id", async (c) => ((await dismiss(c.get("user").username, c.req.param("id"))) ? c.json({ ok: true }) : notFound(c)));

/** Changes the fields sent. `addNotes` adds a line under the notes the style has (one it already holds is not added twice). */
editorApp.put("/styles/:id", async (c) => {
  const user = c.get("user").username;
  const ws = (await currentWorkspaceId(c.get("user"))) ?? undefined;
  const b = await body(c);
  if (notesNotTyped(c, b)) return c.json({ error: NOT_TYPED, code: "not_typed" }, 409);
  const theirs = playbookBy(c, b, findStyle(user, c.req.param("id"), ws));
  if (theirs) return c.json({ error: theirs, code: "theirs" }, 409);
  if (typeof b.addNotes === "string" && b.addNotes.trim()) {
    const had = findStyle(user, c.req.param("id"), ws)?.notes ?? "";
    const add = b.addNotes.trim();
    b.notes = had.toLowerCase().includes(add.toLowerCase()) ? had : [had, add].filter(Boolean).join("\n");
  }
  const changed = updateStyle(user, c.req.param("id"), b, ws);
  if (!changed) return notFound(c);
  return typeof changed === "string" ? c.json({ error: changed, code: "invalid" }, 400) : c.json(changed);
});

// a deleted style takes the edits finished with it along (finished.ts)
editorApp.delete("/styles/:id", async (c) => {
  const user = c.get("user").username;
  const ws = (await currentWorkspaceId(c.get("user"))) ?? undefined;
  if (!deleteStyle(user, c.req.param("id"), ws)) return notFound(c);
  forgetFinished(user, c.req.param("id"));
  return c.json({ ok: true });
});

// the edits the person finished in a style, newest first, and × on one: it never counts for a style again
editorApp.get("/styles/:id/finished", async (c) => {
  const user = c.get("user").username;
  const ws = (await currentWorkspaceId(c.get("user"))) ?? undefined;
  return findStyle(user, c.req.param("id"), ws) ? c.json(finishedOf(user, c.req.param("id"))) : notFound(c);
});

editorApp.delete("/styles/:id/finished/:editId", async (c) =>
  (await removeFinished(c.get("user").username, c.req.param("id"), c.req.param("editId"))) ? c.json({ ok: true }) : notFound(c));

// × on what an approved edit taught the style (styles.ts removeLearned)
editorApp.delete("/styles/:id/learned/:editId", async (c) => {
  const ws = (await currentWorkspaceId(c.get("user"))) ?? undefined;
  return removeLearned(c.get("user").username, c.req.param("id"), c.req.param("editId"), ws) ? c.json({ ok: true }) : notFound(c);
});

// the person's animation styles and their pictures (animation-styles.ts); before /:id, as the styles are
editorApp.route("/animation-styles", animationApp);
// a voice made from text, saved in the Media Library as a take (voice.ts); before /:id too
editorApp.route("/voice", voiceApp);
// the AI Editor's chat (the assistant's chat about one edit), before /:id would read "chat" as an edit
editorApp.route("/chat", editorChatApp);
// a version's cards on the edit page: a still, the 👍, Make cards again (cards/routes.ts)
editorApp.route("/", cardsApp);
// native Metal editor single round-trip hydration bundle (native-session.ts)
editorApp.route("/", nativeSessionApp);
editorApp.route("/", editorCleanupApp);

/** Carry on, for an edit in passes: every drafted version's next pass is queued (and recorded as done); 409 while it is being made, or when no pass is left. */
editorApp.post("/:id/pass", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const db = libraryDb();
  if (db.prepare("SELECT 1 FROM edit_jobs WHERE edit_id = ? AND state IN ('queued', 'running')").get(r.e.id)) return c.json({ error: "This edit is still being made", code: "conflict" }, 409);
  const queued = Object.fromEntries(draftNames(r.e.id).flatMap((n) => { const p = nextPass(r.e, n); return p ? [[n, p]] : []; }));
  if (!Object.keys(queued).length) return c.json({ error: "Nothing left to do", code: "conflict" }, 409);
  await markPasses(r.e.id, queued);
  for (const [n, p] of Object.entries(queued)) enqueueJob(db, r.e.workspaceId, `${r.e.id}:${n}`, p, r.user, true, "edit_jobs");
  return c.json(viewFor(r));
});

/**
 * An opened edit's proxies. POST queues one for each of its clips that plays slowly as it is and has none: a heavy one
 * or one the page can't play (4K, HEVC, 10-bit, an .mkv), and one whose keyframes are far apart (a screen recording:
 * library/places.ts ensureLibraryProxies). With `versions`, those version ids (capped at PLACES_MAX); else every
 * library clip of the edit and its draft(s). `check: true` queues nothing; GET is that check for someone who may only
 * read the edit (?draft=). Answers `pending` (on its way), `light` (those of them whose original plays meanwhile),
 * `proxied` (the play route gives its proxy) and, from a check, `failed`.
 */
async function proxies(c: C, b: Record<string, unknown>, checkOnly: boolean) {
  const r = await load(c, !checkOnly);
  if (!r) return notFound(c);
  const canQueue = !checkOnly && mayChange(safeUser(c.get("user")), "media", r.perms);
  let ids: string[];
  if (Array.isArray(b.versions)) {
    ids = [...new Set(b.versions.filter(isId))];
    if (ids.length > PLACES_MAX) return c.json({ error: `At most ${PLACES_MAX} versions`, code: "invalid" }, 400);
  } else {
    const set = new Set<string>();
    const drafts = typeof b.draft === "string" ? [b.draft] : draftNames(r.e.id);
    for (const n of drafts) {
      const tl = readDraft(r.e.id, n)?.timeline;
      if (!tl) continue;
      for (const [k, s] of Object.entries(tl.sources)) if (!s.file && !isLocalSource(s)) set.add(String(s.versionId ?? k));
    }
    for (const s of r.e.sources) set.add(s);
    ids = [...set].filter(isId).slice(0, PLACES_MAX);
  }
  const out = { queued: [] as string[], pending: [] as string[], light: [] as string[], failed: [] as string[], proxied: [] as string[], playable: [] as string[] };
  if (!ids.length) return c.json(out);
  const rows = libraryDb()
    .prepare(
      `SELECT v.id, a.library_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id JOIN libraries l ON l.id = a.library_id
       WHERE l.workspace_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND v.id IN (SELECT value FROM json_each(?))`,
    )
    .all(r.e.workspaceId, JSON.stringify(ids)) as { id: string; library_id: string }[];
  const byLib = new Map<string, string[]>();
  for (const row of rows) {
    const list = byLib.get(row.library_id) ?? [];
    list.push(row.id);
    byLib.set(row.library_id, list);
  }
  for (const [libId, libIds] of byLib) {
    const res = await ensureLibraryProxies(r.user, libId, libIds, { check: !canQueue, retry: canQueue && b.retry === true, prioritize: true, edit: true });
    if (res) for (const k of ["queued", "pending", "light", "failed", "proxied", "playable"] as const) out[k].push(...res[k]);
  }
  return c.json(out);
}
editorApp.post("/:id/proxies", async (c) => {
  const b = await body(c);
  return proxies(c, b, b.check === true);
});
editorApp.get("/:id/proxies", (c) => proxies(c, { draft: c.req.query("draft") }, true));

editorApp.get("/:id", async (c) => {
  const r = await load(c);
  if (!r) return notFound(c);
  c.header("ETag", `"rev-${r.e.rev ?? 0}"`);
  return c.json(viewFor(r));
});

editorApp.patch("/:id", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  let patch;
  let styled: Partial<EditMeta> = {};
  const b = await body(c);
  const expected = parseExpectedRev(c, b);
  if (expected.invalid) return c.json({ error: "baseRev / If-Match must be a non-negative revision", code: "invalid" }, 400);
  try {
    patch = await cleanBrief(b, r.user, r.e.workspaceId, ownerOf(r.e));
    // `style` puts an editing style's choices on the edit, under what this patch sets itself; null takes the style off
    if (typeof b.style === "string") styled = await styleFields(ownerOf(r.e), r.e.workspaceId, b.style, r.e);
  } catch (e) {
    if (e instanceof NoCollection) return notFound(c);
    if (e instanceof NoStyle) return c.json({ error: e.message, code: "not_found" }, 404);
    throw e;
  }
  if (patch.name !== undefined && !mayRename(r.user, r.e, r.role)) return c.json(NOT_YOURS, 403);
  // addSources: more footage for this edit (version ids), checked as a new edit's sources are (createEdit)
  const add = Array.isArray(b.addSources) ? [...new Set(b.addSources.filter((s): s is string => typeof s === "string"))].filter((s) => !r.e.sources.includes(s)) : [];
  if (add.length && r.e.sources.length + (r.e.uploads?.length ?? 0) + add.length > MAX_SOURCES) return c.json({ error: `An edit takes up to ${MAX_SOURCES} clips`, code: "invalid" }, 400);
  if (add.length && (await editSources(r.user, add)) !== r.e.workspaceId) return c.json({ error: (await noClip(r.user, add)) ?? "A clip isn't in this edit's workspace's Media Library", code: "invalid" }, 400);
  const removeSteps = new Set(
    Array.isArray(b.removeSteps)
      ? b.removeSteps.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim().toLowerCase())
      : [],
  );
  const addSteps: Array<{ id: string; values: Record<string, string>; hasValues: boolean }> = [];
  if (Array.isArray(b.addSteps)) {
    for (const raw of b.addSteps as unknown[]) {
      const id =
        typeof raw === "string"
          ? raw.trim()
          : raw && typeof raw === "object" && !Array.isArray(raw) && typeof (raw as { id?: unknown }).id === "string"
            ? String((raw as { id: string }).id).trim()
            : "";
      if (!id) continue;
      const rawVals = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { values?: unknown }).values : undefined;
      const hasValues = !!rawVals && typeof rawVals === "object" && !Array.isArray(rawVals);
      const values = hasValues
        ? (Object.fromEntries(Object.entries(rawVals as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>)
        : {};
      addSteps.push({ id, values, hasValues });
    }
  }
  const mode = parseMode(b.mode);
  const policyPatch = parsePolicyPatch(b.policy);
  const hasStepDelta = patch.steps === undefined && (addSteps.length > 0 || removeSteps.size > 0);
  delete patch.framing; // set per source in a later step
  // written on this edit's chain from the edit as it is then: an upload finishing meanwhile keeps its clip (uploadFinished)
  let e: EditMeta | null;
  try {
    e = await serialFor(r.e.id, async () => {
      const now = readEdit(r.e.id);
      if (!now) return null;
      let nextSteps = patch.steps;
      if (hasStepDelta) {
        const merged = (now.steps ?? [])
          .filter((s) => !removeSteps.has(s.id.toLowerCase()))
          .map((s) => ({ id: s.id, values: { ...s.values } }));
        for (const add of addSteps) {
          const idx = merged.findIndex((s) => s.id.toLowerCase() === add.id.toLowerCase());
          if (idx >= 0) {
            if (add.hasValues) merged[idx] = { id: merged[idx]!.id, values: { ...merged[idx]!.values, ...add.values } };
          } else {
            merged.push({ id: add.id, values: add.values });
          }
        }
        const cleaned = cleanSteps(merged);
        if (typeof cleaned !== "string") nextSteps = cleaned;
      }
      // a flag the patch leaves out keeps its state
      const e: EditMeta = {
        ...now,
        ...styled,
        ...patch,
        ...(mode !== undefined ? { mode } : {}),
        ...(nextSteps !== undefined ? { steps: nextSteps } : {}),
        flags: { ...now.flags, ...patch.flags },
        sources: [...new Set([...now.sources, ...add])],
      };
      if (b.policy === null) {
        delete e.policy;
      } else if (policyPatch !== undefined) {
        e.policy = now.policy ? mergeEditPolicy(now.policy, policyPatch) : resolveEditPolicy({ ...e, policy: policyPatch });
      }
      if (b.style === null) {
        delete e.style;
        delete e.size; // an edit with no style is cut at the footage's size, as before
      } else if (styled.style?.animation && patch.animation === undefined && now.animation === null) {
        delete e.animation;
      }
      if (e.animation === null && !e.style?.animation) delete e.animation;
      // whose words the name and the brief are now: an AI's tool's, or the person's own (finished.ts keeps only theirs)
      const byTool = byToolAfter(now.byTool, patch, viaTool(c)).byTool;
      if (byTool) e.byTool = byTool;
      else delete e.byTool;
      await saveEdit(e, expected.rev !== undefined ? { expectedRev: expected.rev } : undefined);
      // another spoken language on an edit that was already analyzed: stop any active run and read its footage again in that language
      let reanalyzed = false;
      if (patch.languages !== undefined && JSON.stringify(patch.languages) !== JSON.stringify(now.languages ?? [])) {
        const jobs = jobsOf(e.id);
        if (jobs.some((j) => j.kind === "analyze")) {
          if (jobs.some((j) => j.state === "running")) stopEdit(e.id);
          enqueueJob(libraryDb(), e.workspaceId, `${e.id}:`, "analyze", r.user, true, "edit_jobs");
          reanalyzed = true;
        }
      }
      const liveDrafts = draftNames(e.id).filter((n) => !e.marks?.[n]?.trashedAt);
      const render = b.render !== false;
      const recutsCut =
        reanalyzed ||
        add.length > 0 ||
        (["brief", "script", "versions", "targetS", "brollCollectionId", "intro"] as const).some((k) => patch[k] !== undefined && JSON.stringify(patch[k]) !== JSON.stringify(now[k]));
      const stepsChanged = (patch.steps !== undefined || hasStepDelta) && JSON.stringify(e.steps ?? []) !== JSON.stringify(now.steps ?? []);
      const voiceChanged = !!patch.voice && JSON.stringify(patch.voice) !== JSON.stringify(now.voice ?? null);
      const animChanged = (patch.animation !== undefined || b.style !== undefined) && animationOf(e) !== animationOf(now);
      // another animation style on an edit with drafts: queue cards first (which chains post, sound, preview and Review)
      if (render && !recutsCut && animChanged) {
        if (voiceChanged) await forgetFailed(e.id);
        await recutCards(e, liveDrafts, r.user);
      }
      // another set of post-processing steps: re-run post (or cards if staged cards await drawing), keeping the cut as it is
      else if (render && !recutsCut && stepsChanged) {
        if (voiceChanged) await forgetFailed(e.id);
        await recutPost(e, liveDrafts, r.user);
      }
      // another voice: every version's sound is made again with it, the same cut (voice-mix.ts), as the next Review version
      else if (render && !recutsCut && voiceChanged) await recutSound(e, liveDrafts, r.user);
      return e;
    });
  } catch (err) {
    if (err instanceof VersionConflictError) return versionConflict(c, err);
    throw err;
  }
  if (!e) return notFound(c);
  const fresh = readEdit(e.id)!;
  c.header("ETag", `"rev-${fresh.rev ?? 0}"`);
  return c.json(viewFor(r, fresh));
});

/** Clears any stranded on-demand `critiqueOnly` flag on a draft before queueing a normal render/filing pipeline. */
async function clearCritiqueOnly(editId: string, name: string): Promise<void> {
  const d = readDraft(editId, name);
  if (!d?.critiqueOnly) return;
  const { critiqueOnly: _co, ...rest } = d;
  await markDraft(editId, name, rest);
}

/**
 * Prepares a draft before queueing a render: when `stage` is true (AI-initiated round-1 staging), sets `due: 1`
 * so `previewStep` pauses before `fileInReview` and `worker.ts` queues `critique` for round-1 self-fix; when
 * `stage` is `undefined` (AI tool render without explicit `stage`), preserves an already-set `due` while clearing
 * any stranded `critiqueOnly`; when `stage` is `false` (explicit unstage, manual human render, or stopEdit), clears
 * both `critiqueOnly` and `due` so manual renders file directly to Review after deterministic QC.
 */
async function prepareRenderStaging(editId: string, name: string, stage: boolean | undefined, byTool = false): Promise<boolean> {
  if (byTool) await cardsKeepNotes(editId, name);
  const d = readDraft(editId, name);
  if (!d) return false;
  const due = stage === undefined ? d.due : stage ? 1 : undefined;
  if (due !== d.due || d.critiqueOnly || d.audioQcRetried) {
    const { critiqueOnly: _co, due: _due, audioQcRetried: _aqr, ...rest } = d;
    await markDraft(editId, name, due ? { ...rest, due } : rest);
  }
  return !!due;
}

/** Each named version's cards run again (cards → post → sound/preview → Review), keeping V1 and V2 as they are. */
async function recutCards(e: EditMeta, names: string[], user: string) {
  for (const n of names) {
    if (hasLocalSources(readDraft(e.id, n)?.timeline)) continue;
    await clearCritiqueOnly(e.id, n);
    enqueueJob(libraryDb(), e.workspaceId, `${e.id}:${n}`, "cards", user, true, "edit_jobs");
  }
}

/** Each named version's post-processing run again (cards if undrawn cards are staged, else post → sound/preview → Review), its cut as it is. */
async function recutPost(e: EditMeta, names: string[], user: string) {
  for (const n of names) {
    if (hasLocalSources(readDraft(e.id, n)?.timeline)) continue;
    await clearCritiqueOnly(e.id, n);
    await queueRender(libraryDb(), e.workspaceId, e.id, n, user);
  }
}

/** Each named version's sound made again (the sound step, then its preview and Review), its cut as it is; a voice that failed is tried anew. */
async function recutSound(e: EditMeta, names: string[], user: string) {
  await forgetFailed(e.id);
  for (const n of names) {
    if (hasLocalSources(readDraft(e.id, n)?.timeline)) continue;
    await clearCritiqueOnly(e.id, n);
    enqueueJob(libraryDb(), e.workspaceId, `${e.id}:${n}`, "sound", user, true, "edit_jobs");
  }
}

/**
 * Review's voice controls kept for the edit: the enhancer every recording plays ("off" = as recorded) and each voice
 * group's share of it (`mix`, by the stem group's key), then this version cut again with them, only its sound.
 */
editorApp.post("/:id/drafts/:name/voice", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  const b = await body(c);
  return withVersionLock(`${r.e.id}:${name}`, async () => {
    const d = readDraft(r.e.id, name);
    if (!d) return notFound(c);
    if (isSymbolicUnmaterialized(d.symbolic)) {
      return c.json({ error: "This version is a symbolic cut — materialize it into tracks first before updating voice", code: "SYMBOLIC_DRAFT" }, 409);
    }
    if (hasLocalSources(d.timeline)) return c.json({ error: "Process and ingest local clips to Media Library before updating voice", code: "local_unprocessed" }, 409);
    if (jobsOf(r.e.id).some((j) => !BACKGROUND_KINDS.has(j.kind) && (j.variant === name || j.variant === "") && (j.state === "running" || (j.state === "queued" && j.kind !== "sound")))) {
      return c.json({ error: "This version is still being made", code: "conflict" }, 409);
    }
    const keys = Object.fromEntries(voiceGroups(d.timeline).map((src) => [stemKey(src), src]));
    const given = Object.entries((b.mix ?? {}) as Record<string, unknown>).filter(([k]) => keys[k]);
    if (b.voice !== undefined && !cleanVoice({ fx: b.voice })) return c.json({ error: "voice is off or an enhancer's id", code: "invalid" }, 400);
    if (b.voice === undefined && !given.length) return c.json({ error: "No voice of this cut in that mix", code: "invalid" }, 400);
    const e = await serialFor(r.e.id, async () => {
      const now = readEdit(r.e.id);
      if (!now) return null;
      const voice = cleanVoice({
        ...now.voice,
        fx: typeof b.voice === "string" ? b.voice : (now.voice?.fx ?? "off"),
        mix: { ...now.voice?.mix, ...Object.fromEntries(given.map(([k, v]) => [keys[k], v])) },
      })!;
      await saveEdit({ ...now, voice });
      return { ...now, voice };
    });
    if (!e) return notFound(c);
    await recutSound(e, [name], r.user);
    return c.json({ voice: e.voice }, 201);
  });
});

editorApp.post("/:id/run", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const b = await body(c);
  const from = b.from ?? "analyze";
  if (!EDIT_STEPS.includes(from as EditStep)) return c.json({ error: "Unknown step", code: "invalid" }, 400);
  if (r.e.mode === "direct" && (from === "analyze" || from === "script" || from === "draft")) {
    return c.json({ error: "Direct-mode edits are composed on the timeline directly instead of running the speech pipeline", code: "conflict" }, 409);
  }
  const turnAi = aiScope.getStore();
  // now: cut from the footage the Media Library has ready and name the rest (plan.ts), for this run and until a run without it
  const missing = await serialFor(r.e.id, async () => {
    const cur = readEdit(r.e.id);
    if (!cur || cur.trashedAt) return true;
    if (!!b.now !== !!cur.now || (turnAi && JSON.stringify(turnAi) !== JSON.stringify(cur.ai))) {
      const { now: _, ...rest } = cur;
      await saveEdit({ ...(b.now === true ? { ...rest, now: true } : rest), ...(turnAi ? { ai: turnAi } : {}) });
    }
    return false;
  });
  if (missing) return notFound(c);
  const db = libraryDb();
  cancelPendingMaterialize(r.e.id, typeof b.draft === "string" ? b.draft : undefined);
  if (from === "broll" || from === "cards") {
    const cur = readEdit(r.e.id) ?? r.e;
    const allLive = draftNames(r.e.id).filter((n) => !cur.marks?.[n]?.trashedAt);
    if (typeof b.draft === "string" && !allLive.includes(b.draft)) return notFound(c);
    const targets = typeof b.draft === "string" ? [b.draft] : allLive;
    const ready = targets.filter((n) => !hasLocalSources(readDraft(r.e.id, n)?.timeline));
    if (targets.length && !ready.length) {
      return c.json({ error: "Process and ingest local clips to Media Library before running this step", code: "local_unprocessed" }, 409);
    }
    if (ready.length) {
      for (const n of ready) {
        await clearCritiqueOnly(r.e.id, n);
        if (from === "cards") await resetStaleCards(r.e.id, n);
        enqueueJob(db, r.e.workspaceId, `${r.e.id}:${n}`, from, r.user, true, "edit_jobs");
      }
    } else {
      enqueueJob(db, r.e.workspaceId, `${r.e.id}:`, from, r.user, true, "edit_jobs");
    }
  } else {
    enqueueJob(db, r.e.workspaceId, `${r.e.id}:`, from as string, r.user, true, "edit_jobs");
  }
  return c.json(viewFor(r, readEdit(r.e.id)!));
});

/**
 * What the person said about the edit's cut, word for word ({text}), kept with the edit for every later version
 * (contracts/editor.ts EditFeedback), and when `rebuild !== false` the next version queued from the last one
 * (409 while a run is going). A note past EDIT_FEEDBACK_TEXT_MAX characters is refused with the reason, never cut.
 */
editorApp.post("/:id/feedback", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const b = await body(c);
  const text = b.text;
  if (typeof text !== "string" || !text.trim()) return c.json({ error: "text is what the person said about the cut", code: "invalid" }, 400);
  if (text.length > EDIT_FEEDBACK_TEXT_MAX) return c.json({ error: `A note is ${EDIT_FEEDBACK_TEXT_MAX.toLocaleString("en-US")} characters at most`, code: "invalid" }, 400);
  const db = libraryDb();
  const rebuild = b.rebuild !== false;
  const turnAi = aiScope.getStore();
  const result = await serialFor(r.e.id, async () => {
    if (rebuild) cancelPendingMaterialize(r.e.id);
    const busy = !!db.prepare("SELECT 1 FROM edit_jobs WHERE edit_id = ? AND kind != 'materialize' AND state IN ('queued', 'running')").get(r.e.id);
    // a start over (the chat's editor_rebuild, or any rebuild-eligible feedback) while a run is going is refused before the note is kept
    if (rebuild && busy) return { conflict: true as const };
    const variant = newestDraft(r.e.id);
    await addFeedback(r.e.id, [{ at: Date.now(), from: "chat", by: c.get("user").username, ...(variant ? { variant } : {}), ...(rebuild ? {} : { rebuild: false as const }), text }]);
    if (turnAi) {
      const cur = readEdit(r.e.id);
      if (cur && JSON.stringify(turnAi) !== JSON.stringify(cur.ai)) await saveEdit({ ...cur, ai: turnAi });
    }
    // the note is kept; a new version is queued only when `rebuild` is not false (the start-over path; the tool sends false)
    if (rebuild && !busy) {
      queueVersion(readEdit(r.e.id) ?? r.e, r.user);
      const updated = readEdit(r.e.id);
      if (updated) await markFeedbackRead(updated);
    }
    return { conflict: false as const, queued: rebuild && !busy };
  });
  if (result.conflict) return c.json({ error: "Wait for the run to finish, then call editor_rebuild again", code: "conflict" }, 409);
  // the next version is made from the script or the shot list, never from a timeline: the planned versions the person
  // cut by hand since their last run are named, so whoever sent the note can say that cut is replaced (and kept: /restore)
  const planned = new Set([
    ...(readStep(r.e.id, "plan")?.plans.map((p) => p.name) ?? []),
    ...Array.from({ length: r.e.versions }, (_, i) => `v${i + 1}`),
  ]);
  const byHand = draftNames(r.e.id).filter((n) => planned.has(n) && cutByHand(readDraft(r.e.id, n)));
  return c.json({ ...viewFor(r, readEdit(r.e.id)!), queued: result.queued, ...(byHand.length ? { byHand } : {}) });
});

editorApp.post("/:id/jobs/:jobId/retry", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const job = libraryDb().prepare("SELECT version_id, kind, state FROM edit_jobs WHERE id = ? AND edit_id = ?").get(Number(c.req.param("jobId")), r.e.id) as
    | { version_id: string; kind: string; state: string }
    | undefined;
  if (!job) return notFound(c);
  const turnAi = aiScope.getStore();
  if (turnAi) {
    const missing = await serialFor(r.e.id, async () => {
      const cur = readEdit(r.e.id);
      if (!cur || cur.trashedAt) return true;
      if (JSON.stringify(turnAi) !== JSON.stringify(cur.ai)) await saveEdit({ ...cur, ai: turnAi });
      return false;
    });
    if (missing) return notFound(c);
  }
  if (job.kind === "cards" && (job.state === "failed" || job.state === "needs_key")) {
    const cut = job.version_id.indexOf(":");
    const variant = cut >= 0 ? job.version_id.slice(cut + 1) : "";
    if (variant) await resetStaleCards(r.e.id, variant);
  }
  // a failed or needs_key step starts again from zero; a queued, running or done one stays as it is
  enqueueJob(libraryDb(), r.e.workspaceId, job.version_id, job.kind, r.user, false, "edit_jobs");
  return c.json(viewFor(r, readEdit(r.e.id) ?? r.e));
});

/** Steps the person starts by hand (POST /:id/jobs): the whole edit's, or one version's. The others follow the step before them (engine.ts). */
const WHOLE_STEPS = ["analyze", "script"];
const VERSION_STEPS = ["draft", "broll", "cards", "post", "sound", "preview"];

/** One step queued ({kind, variant} or the phone's {kind, draft}): 201 with the job, 409 while any step of the edit is queued or running. */
editorApp.post("/:id/jobs", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const b = await body(c);
  const kind = typeof b.kind === "string" ? b.kind : "";
  const whole = WHOLE_STEPS.includes(kind);
  if (!whole && !VERSION_STEPS.includes(kind)) return c.json({ error: "Unknown step", code: "invalid" }, 400);
  const variant = whole ? "" : typeof b.variant === "string" ? b.variant : typeof b.draft === "string" ? b.draft : "";
  // a version's cut is made from its plan; every other step works on a cut it has
  const known = kind === "draft" ? !!readStep(r.e.id, "plan")?.plans.some((p) => p.name === variant) : draftNames(r.e.id).includes(variant);
  if (!whole && !known) return c.json({ error: "Unknown version", code: "invalid" }, 400);
  if (!whole && kind !== "draft") {
    const targetDraft = readDraft(r.e.id, variant);
    if (isSymbolicUnmaterialized(targetDraft?.symbolic)) {
      return c.json({ error: "This version is a symbolic cut — materialize it into tracks first before running this step", code: "SYMBOLIC_DRAFT" }, 409);
    }
    if (hasLocalSources(targetDraft?.timeline)) {
      return c.json({ error: "Process and ingest local clips to Media Library before running this step", code: "local_unprocessed" }, 409);
    }
  }
  const db = libraryDb();
  const vid = `${r.e.id}:${variant}`;
  const turnAi = aiScope.getStore();
  const outcome = await serialFor(r.e.id, async () => {
    const cur = readEdit(r.e.id);
    if (!cur || cur.trashedAt) return "missing" as const;
    cancelPendingMaterialize(r.e.id, whole ? undefined : variant);
    // one step of an edit at a time, as Carry on and feedback wait: a preview of a cut still being drafted would be half of it
    if (db.prepare("SELECT 1 FROM edit_jobs WHERE edit_id = ? AND kind != 'materialize' AND state IN ('queued', 'running')").get(r.e.id)) return "conflict" as const;
    if (turnAi && JSON.stringify(turnAi) !== JSON.stringify(cur.ai)) await saveEdit({ ...cur, ai: turnAi });
    // an edit in passes: a pass started here is recorded as the go would record it, so it is not offered again
    if (nextPass(cur, variant) === kind) await markPasses(r.e.id, { [variant]: kind as Pass });
    if (!whole) await clearCritiqueOnly(r.e.id, variant);
    if (kind === "cards" && variant) await resetStaleCards(r.e.id, variant);
    enqueueJob(db, cur.workspaceId, vid, kind, r.user, true, "edit_jobs");
    return "ok" as const;
  });
  if (outcome === "missing") return notFound(c);
  if (outcome === "conflict") return c.json({ error: "This edit is still being made", code: "conflict" }, 409);
  return c.json(jobsOf(r.e.id).find((j) => j.kind === kind && j.variant === variant), 201);
});

/**
 * The person's go on what waits for it (todo.ts): a look sheet's cards are laid on the cut, or with `note` made again
 * answering it (a new sheet); a held pass of an edit in passes is queued, as Approve in Review queues it (passes.ts).
 */
editorApp.post("/:id/jobs/:job/go", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const db = libraryDb();
  const row = db.prepare("SELECT id, version_id, kind, state FROM edit_jobs WHERE id = ? AND edit_id = ?").get(Number(c.req.param("job")), r.e.id) as
    | { id: number; version_id: string; kind: string; state: string }
    | undefined;
  if (!row) return notFound(c);
  const variant = row.version_id.slice(r.e.id.length + 1);
  const b = await body(c);
  const note = typeof b.note === "string" ? b.note.trim() : "";
  if (note.length > EDIT_FEEDBACK_TEXT_MAX) return c.json({ error: `A note is ${EDIT_FEEDBACK_TEXT_MAX.toLocaleString("en-US")} characters at most`, code: "invalid" }, 400);
  // running too: the step re-reads its state as it goes back to waiting (cards/step.ts lookSheetWait)
  const st = row.kind === "cards" && (row.state === "queued" || row.state === "running") && sheetOf(r.e.id, variant) ? readCards(r.e.id, variant) : null;
  if (st) {
    if (note) {
      const notes = (st.sheetNotes ?? 0) + 1;
      if (notes > MAX_SHEET_NOTES) return c.json({ error: `That is ${MAX_SHEET_NOTES} notes on these cards: give the go, or Make cards again`, code: "conflict" }, 409);
      const keepAt = (st.cards ?? []).filter((x) => x.at);
      if (keepAt.length) {
        await resetCardsForReplan(r.e.id, variant, st, { sheetNote: note, sheetNotes: notes });
      } else {
        // made again from nothing with the note: a new plan, script and draw, then a new sheet
        await clearCards(r.e.id, variant);
        await saveCards(r.e.id, variant, { style: st.style, calls: 0, draws: 0, drawn: [], liked: [], sheetNote: note, sheetNotes: notes });
      }
    } else await saveCards(r.e.id, variant, { ...st, go: true });
    db.prepare("UPDATE edit_jobs SET run_after = 0 WHERE id = ? AND state = 'queued'").run(row.id);
    return c.json(viewFor(r, readEdit(r.e.id)!));
  }
  if (heldPasses(r.e).some((h) => h.job === row.id)) {
    if (note) return c.json({ error: "A note on the cut goes in Review or the chat; the go starts the next pass", code: "invalid" }, 400);
    // as Approve in Review gives it (passes.ts), one press at a time: a second quick press finds the pass recorded
    const p = nextPass(r.e, variant);
    if (p && (await serialFor(r.e.id, () => approvePass(readEdit(r.e.id)!, variant, PASS_WORD[p], r.user)))) return c.json(viewFor(r, readEdit(r.e.id)!));
  }
  return c.json({ error: "Nothing here waits for a go", code: "conflict" }, 409);
});

/** A waiting look sheet's picture (EditJob.sheet). */
editorApp.get("/:id/jobs/:job/sheet.jpg", async (c) => {
  const r = await load(c, true);
  const row = r && (libraryDb().prepare("SELECT version_id FROM edit_jobs WHERE id = ? AND edit_id = ? AND kind = 'cards'").get(Number(c.req.param("job")), r.e.id) as { version_id: string } | undefined);
  const bytes = row && (await readFile(sheetFile(r.e.id, row.version_id.slice(r.e.id.length + 1))).catch(() => null));
  return bytes ? new Response(bytes, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" } }) : notFound(c);
});

editorApp.post("/:id/stop", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  stopEdit(r.e.id);
  await Promise.all(draftNames(r.e.id).map((name) => prepareRenderStaging(r.e.id, name, false)));
  return c.json(viewFor(r));
});

editorApp.put("/:id/eyeline/:versionId", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const v = c.req.param("versionId");
  const y = (await body(c)).y;
  if (!r.e.sources.includes(v)) return notFound(c);
  if (typeof y !== "number" || !Number.isFinite(y) || y < 0 || y > 1) return c.json({ error: "y is a fraction of the picture's height, 0 to 1", code: "invalid" }, 400);
  const updated = await serialFor(r.e.id, async () => {
    const cur = readEdit(r.e.id);
    if (!cur || cur.trashedAt) return null;
    const next = { ...cur, eyeline: { ...cur.eyeline, [v]: y } };
    await saveEdit(next);
    return next;
  });
  if (!updated) return notFound(c);
  return c.json(viewFor(r, updated));
});

/** What analyze found, so the page can play a take from its seconds. */
editorApp.get("/:id/sentences", async (c) => {
  const r = await load(c);
  return r ? c.json(readStep(r.e.id, "analysis")?.sentences ?? []) : notFound(c);
});

/** The take picker's takes of one line (contracts LineTakes), cut as the draft step cuts them; nothing is decoded. */
editorApp.get("/:id/takes/:line", async (c) => {
  const r = await load(c, true);
  const line = r && readStep(r.e.id, "plan")?.lines.find((l) => l.id === c.req.param("line"));
  if (!r || !line) return notFound(c);
  return c.json(await lineTakes(line, readStep(r.e.id, "analysis")?.sentences ?? [], r.e.style?.pace === "natural" ? NATURAL_CUT : undefined));
});

/**
 * The script table's changes (PlansPatch): each version named gets the line order and takes sent, every take one the
 * line has. Only those versions are drafted again, with no AI.
 */
editorApp.put("/:id/lines", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const plan = readStep(r.e.id, "plan");
  if (!plan) return c.json({ error: "There is no script yet", code: "conflict" }, 409);
  const sent = (await body(c)).plans;
  const bad = (why: string) => c.json({ error: why, code: "invalid" }, 400);
  if (!Array.isArray(sent) || !sent.length) return bad("plans is a list of versions");
  const next = new Map(plan.plans.map((p) => [p.name, p]));
  for (const p of sent as { name?: unknown; lines?: unknown }[]) {
    const old = next.get(String(p?.name));
    if (!old || !Array.isArray(p.lines) || !p.lines.length) return bad(`No version ${String(p?.name)} in the script`);
    const lines: VersionPlan["lines"] = [];
    for (const l of p.lines as { line?: unknown; take?: { first?: unknown; last?: unknown } }[]) {
      const take = plan.lines.find((x) => x.id === l?.line)?.takes.find((t) => t.first === l.take?.first && t.last === l.take?.last);
      if (!take) return bad(`Line ${String(l?.line)} has no such take`);
      lines.push({ line: String(l.line), take });
    }
    next.set(old.name, { ...old, lines });
  }
  await saveStep(r.e.id, "plan", { ...plan, plans: plan.plans.map((p) => next.get(p.name)!) });
  const names = new Set((sent as { name: string }[]).map((p) => p.name));
  for (const n of names) enqueueJob(libraryDb(), r.e.workspaceId, `${r.e.id}:${n}`, "draft", r.user, true, "edit_jobs");
  return c.json(viewFor(r));
});

/** Renders the draft's preview again and files it in Review as the next version (the chain does this after a draft). */
/** True when a non-background job is queued or running for `name` (or edit-wide `""`). */
function hasBlockingJob(editId: string, name: string): boolean {
  return jobsOf(editId).some(
    (j) => !BACKGROUND_KINDS.has(j.kind) && (j.variant === name || j.variant === "") && (j.state === "queued" || j.state === "running"),
  );
}

editorApp.post("/:id/drafts/:name/review", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  return withVersionLock(`${r.e.id}:${name}`, async () => {
    const d = readDraft(r.e.id, name);
    if (!d) return notFound(c);
    if (isSymbolicUnmaterialized(d.symbolic)) {
      return c.json({ error: "This version is a symbolic cut — materialize it into tracks first before re-rendering to Review", code: "SYMBOLIC_DRAFT" }, 409);
    }
    if (hasLocalSources(d.timeline)) return c.json({ error: "Process and ingest local clips to Media Library before sending to Review", code: "local_unprocessed" }, 409);
    if (hasBlockingJob(r.e.id, name)) {
      return c.json({ error: "This version is still being made", code: "conflict" }, 409);
    }
    await clearCritiqueOnly(r.e.id, name);
    enqueueJob(libraryDb(), r.e.workspaceId, `${r.e.id}:${name}`, "preview", r.user, true, "edit_jobs");
    return c.json(viewFor(r));
  });
});

/**
 * Revise the draft from its Review comments (revise.ts): the open comments on its newest Review version, each answered,
 * the cut changed only where they ask, as the draft's next version. 409 while the version is being made; 400 with no
 * open comments or no version in Review.
 */
editorApp.post("/:id/drafts/:name/revise", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  if (!mayChange(c.get("user"), "review")) return c.json({ error: "Review is read-only for your account", code: "READ_ONLY" }, 403);
  const b = await body(c);
  return withVersionLock(`${r.e.id}:${name}`, async () => {
    const d = readDraft(r.e.id, name);
    if (!d) return notFound(c);
    cancelPendingMaterialize(r.e.id, name);
    if (hasBlockingJob(r.e.id, name)) return c.json({ error: "This version is still being made", code: "conflict" }, 409);
    if (isSymbolicUnmaterialized(d.symbolic)) {
      const chat = editChat(r.user, r.e.id);
      if (chat && chatBusy(r.user, chat.id)) return c.json({ error: "The AI Editor's chat is answering: try again when it is done", code: "busy" }, 409);
      const directEdits = cleanEdits(b.edits);
      const note = typeof b.note === "string" ? b.note.trim().slice(0, EDIT_FEEDBACK_TEXT_MAX) : "";
      const reviewAt = readStep(r.e.id, "review")?.[name];
      if (typeof b.asset === "string" && b.asset && (!reviewAt || b.asset !== reviewAt.assetId)) {
        return c.json({ error: "Review asset does not belong to this draft", code: "forbidden" }, 403);
      }
      const targetAsset = reviewAt?.assetId;
      const targetN = typeof b.n === "number" && Number.isInteger(b.n) ? b.n : reviewAt?.n;
      const allReview = targetAsset ? await readComments(targetAsset).catch(() => []) : [];
      const openReview =
        targetAsset && targetN !== undefined
          ? allReview
              .filter((x) => x.version === targetN && !x.parentId && !x.resolved && !x.ai)
              .sort((a, b2) => a.createdAt - b2.createdAt)
          : [];
      const parsedComments = openReview.map((x) => reviseComment(x, allReview));
      const combinedEdits = mergeEditLists(
        parsedComments.flatMap((x) => x.edits),
        directEdits,
      );
      const commentInputs: SymbolicCommentInput[] = [
        ...parsedComments.map((parsed) => ({
          id: parsed.id,
          t: parsed.t,
          tEnd: parsed.tEnd,
          text: parsed.text,
          anchors: parsed.anchors,
          ...(parsed.hole ? { hole: parsed.hole } : {}),
        })),
        ...(note ? [{ text: note }] : []),
      ];
      const filedView = targetAsset && targetN !== undefined ? await readReviewTimelineView(targetAsset, targetN) : null;
      const view = filedView ?? {
        ...draftView(d.timeline, wordsFor(d.timeline)),
        ...(d.symbolic ? { symbolic: d.symbolic } : {}),
      };
      const deltas = compileSymbolicDeltas(view, combinedEdits, commentInputs);
      if (!deltas.length) {
        return c.json({ error: "There are no timeline edits or open comments to revise", code: "invalid" }, 400);
      }
      const manifestRef = d.symbolic?.manifestRef ?? view.symbolic?.manifestRef;
      const promptBlock = formatSymbolicDeltasPrompt(deltas, manifestRef);
      const openCommentIds = openReview.map((cm) => cm.id);
      const manifest = readClosedManifest(draftManifestPath(r.e.id, name));
      const generator = manifest?.generator ?? d.symbolic?.generator;
      const hasDedicatedRegenerator =
        generator === "plan_render" ||
        generator === "animator" ||
        generator === "render_sandbox" ||
        generator === "unified_canvas" ||
        generator === "closed_pipeline";
      const admin = isAdminHere(r.user);
      if (!hasDedicatedRegenerator && canStartEditTurn(r.user, r.e.id, admin)) {
        const attachments =
          targetAsset && targetN !== undefined && openReview.length
            ? await reviseImages({ assetId: targetAsset, n: targetN }, openReview, r.user)
            : { images: [], shown: [] };
        const prompt = symbolicRevisePrompt(r.e.name, name, deltas, manifestRef, attachments.shown, openCommentIds);
        const chatId = startEditTurn(
          r.user,
          r.e,
          prompt,
          admin,
          { variant: name, images: attachments.images },
        );
        if (chatId) {
          await serialFor(r.e.id, () =>
            addFeedback(r.e.id, [{ at: Date.now(), from: "review", variant: name, text: promptBlock, by: r.user }]),
          );
          const updatedEdit = readEdit(r.e.id) ?? r.e;
          return c.json({ ...viewFor(r, updatedEdit), chatId, revisedBy: "chat" as const, deltas });
        }
      }
      // Worker path: persist direct Map-view edits/note so reviseStep merges them with open Review comments.
      if (directEdits.length > 0 || note.length > 0) {
        const reqPayload: SymbolicReviseRequest = {
          ...(directEdits.length > 0 ? { edits: directEdits } : {}),
          ...(note.length > 0 ? { note } : {}),
          at: Date.now(),
          by: r.user,
        };
        await writeJsonAtomic(reviseReqPath(r.e.id, name), reqPayload);
      }
      if (openReview.length === 0) {
        await serialFor(r.e.id, () =>
          addFeedback(r.e.id, [{ at: Date.now(), from: "review", variant: name, text: promptBlock, by: r.user }]),
        );
      }
      const updatedEdit = readEdit(r.e.id) ?? r.e;
      await clearCritiqueOnly(r.e.id, name);
      enqueueJob(libraryDb(), r.e.workspaceId, `${r.e.id}:${name}`, "revise", r.user, true, "edit_jobs");
      return c.json({ ...viewFor(r, updatedEdit), revisedBy: "step" as const, deltas });
    }
    const got = await openComments(r.e.id, name, d.timeline);
    if (typeof got === "string") return c.json({ error: got, code: "invalid" }, 400);
    // a reply already being written in the edit's chat takes the turn: refused, not a second writer on the cut
    const chat = editChat(r.user, r.e.id);
    if (chat && chatBusy(r.user, chat.id)) return c.json({ error: "The AI Editor's chat is answering: try again when it is done", code: "busy" }, 409);
    // an AI chat that can take the turn (the one a chat message needs) revises the cut with the editor's tools and answers
    // each comment (chat.ts revisePrompt); else the revise step does it
    const comments = [...got.open].sort((a, b) => a.createdAt - b.createdAt).map((x) => reviseComment(x, got.all));
    const applied = applyCommentEdits(got.tl, comments);
    const needsSave = applied.changed && !got.handAlreadyApplied && canonicalReviseHash(d.timeline) !== canonicalReviseHash(applied.timeline);
    if (applied.changed && !comments.some((cm) => cm.text || cm.drawn || cm.refs > 0 || cm.replies.length)) {
      const count = `${applied.appliedCount} timeline edit${applied.appliedCount === 1 ? "" : "s"}`;
      if (needsSave) {
        await saveCutDraft(c, r, name, d, applied.timeline, `in Review: ${count} on version ${got.at.n} (${describeEdits(applied.edits, got.tl.fps)})`);
        await syncCardsAfterCut(r.e.id, name, applied.timeline);
      }
      const replies = [
        ...applied.appliedComments.map((id) => ({ id, reply: "Made your timeline edits. In the next version.", resolve: true })),
        ...applied.unapplied.map((u) => ({ id: u.comment, reply: `Not done: ${u.error}. This stays open.`, resolve: false })),
      ];
      await answerComments(got.at.assetId, got.at.n, AUTHOR, replies);
      await clearCritiqueOnly(r.e.id, name);
      await queueRender(libraryDb(), r.e.workspaceId, r.e.id, name, r.user);
      return c.json({ ...viewFor(r), revisedBy: "step" as const });
    }
    const admin = isAdminHere(r.user);
    if (canStartEditTurn(r.user, r.e.id, admin)) {
      const unappliedIds = new Set(applied.unapplied.map((u) => u.comment));
      const remapped = remapPendingComments(comments, applied.remap);
      const promptComments = unappliedIds.size ? remapped.map((cm) => (unappliedIds.has(cm.id) ? { ...cm, edits: [] } : cm)) : remapped;
      const view = draftView(applied.timeline, wordsFor(applied.timeline));
      const attachments = await reviseImages(got.at, got.open, r.user);
      const shown = [
        ...attachments.shown,
        ...applied.unapplied.map(
          (u) => `Note: reviewer's timeline edits on comment ${u.comment} could not be applied (${JSON.stringify(u.error.replace(/[\r\n]+/g, " ").trim())}); leave it open or explain in your reply.`,
        ),
      ];
      const prompt = revisePrompt(r.e.name, name, view, promptComments, shown, { hadAppliedEdits: applied.changed });
      const prevCards = needsSave ? readCards(r.e.id, name) : null;
      if (needsSave) {
        const count = `${applied.appliedCount} timeline edit${applied.appliedCount === 1 ? "" : "s"}`;
        await saveCutDraft(c, r, name, d, applied.timeline, `in Review: ${count} on version ${got.at.n} (${describeEdits(applied.edits, got.tl.fps)})`);
        await syncCardsAfterCut(r.e.id, name, applied.timeline);
      }
      const chatId = startEditTurn(r.user, r.e, prompt, admin, { variant: name, images: attachments.images });
      if (chatId) return c.json({ ...viewFor(r), chatId, revisedBy: "chat" as const });
      if (needsSave) {
        await markDraft(r.e.id, name, d);
        if (prevCards) await saveCards(r.e.id, name, prevCards);
      }
    }
    await clearCritiqueOnly(r.e.id, name);
    enqueueJob(libraryDb(), r.e.workspaceId, `${r.e.id}:${name}`, "revise", r.user, true, "edit_jobs");
    return c.json(viewFor(r));
  });
});

/** Clears stale `cards.done` when cards failed or left undrawn cards, so a retried/re-queued `cards` step draws them. */
async function resetStaleCards(editId: string, name: string, existing?: ReturnType<typeof readCards>): Promise<void> {
  const st = existing === undefined ? readCards(editId, name) : existing;
  if (!st?.done) return;
  const hasUndrawn = !!st.cards?.some((x) => !st.drawn.includes(x.id));
  if (!hasUndrawn && !st.note) return;
  await saveCards(editId, name, {
    ...st,
    done: false,
    note: undefined,
    askedAt: undefined,
    threw: undefined,
    calls: 0,
    draws: 0,
  });
}

/** Resets stale `cards.done` when undrawn cards await drawing, then queues `cards` or `post`. */
async function queueRender(
  db: ReturnType<typeof libraryDb>,
  workspaceId: string,
  editId: string,
  name: string,
  user: string,
): Promise<"cards" | "post"> {
  const st = readCards(editId, name);
  const kind: "cards" | "post" = st?.cards?.some((x) => !st.drawn.includes(x.id)) ? "cards" : "post";
  if (kind === "cards") await resetStaleCards(editId, name, st);
  enqueueJob(db, workspaceId, `${editId}:${name}`, kind, user, true, "edit_jobs");
  return kind;
}

/**
 * Timeline edits cut into the draft with no AI: the edits as made, or none of them (edits.ts). With `asset` and `n`: made
 * in Review on that version of the draft's video, which must be the newest. Without: made on the draft as it is now (its
 * `view`, the editor's timeline page); `edits` may be empty then when the draft is not what Review has (clips were put on
 * it): it is rendered as it is. The draft it replaces is kept as a revision. The cut then goes through post-processing
 * again (a longer shot shows frames the old copies never covered), is rendered and is filed in Review as the next version
 * (unless `render: false` stages the cut for a later `/render`).
 */
editorApp.post("/:id/drafts/:name/cut", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  const b = await body(c);
  const expected = parseExpectedRev(c, b);
  if (expected.invalid) return c.json({ error: "baseRev / If-Match must be a non-negative revision", code: "invalid" }, 400);
  const render = b.render !== false;
  const bad = (error: string, code: "invalid" | "conflict") => c.json({ error, code }, code === "invalid" ? 400 : 409);
  return withVersionLock(`${r.e.id}:${name}`, async () => {
    const d = readDraft(r.e.id, name);
    if (!d) return notFound(c);
    if (isSymbolicUnmaterialized(d.symbolic)) {
      return c.json(
        {
          error: "This version is in Map view. Apply edits with AI Revise, or click Open in Editor to split into editable tracks first.",
          code: "SYMBOLIC_DRAFT",
        },
        409,
      );
    }
    if (hasLocalSources(d.timeline)) return c.json({ error: "Process and ingest local clips to Media Library before cutting", code: "local_unprocessed" }, 409);
    const inReview = b.asset !== undefined || b.n !== undefined;
    let base = d.timeline;
    let on = "";
    let filedAt: { assetId: string; n: number } | null = null;
    if (inReview) {
      const at = readStep(r.e.id, "review")?.[name];
      if (!at || at.assetId !== b.asset || at.n !== b.n) return bad("A newer version of this cut is in Review: make your edits on that one", "conflict");
      const filed = readFiled(r.e.id, at.assetId, at.n);
      if (!filed || filed.variant !== name) return bad("This version was filed before its timeline could be edited: file the cut in Review again first", "conflict");
      base = filed.timeline;
      on = ` on version ${at.n}`;
      filedAt = at;
    }
    cancelPendingMaterialize(r.e.id, name);
    if (hasBlockingJob(r.e.id, name)) return bad("This version is still being made", "conflict");
    // changed since it was filed (a save whose render failed or was stopped): a cut into the filed one would drop that change (revise.ts openComments)
    if (inReview && JSON.stringify(base) !== JSON.stringify(d.timeline)) return bad("This version changed since it was filed in Review: file it in Review again first", "conflict");
    const edits = cleanEdits(b.edits);
    // the person's own hand edits, left on this version's open Review comments: an AI tool's cut of it makes them with
    // its own (both are made on the filed cut), as Revise does. Without this the next version loses them
    const hand = filedAt && viaTool(c) ? await openHandEdits(filedAt) : [];
    if (!edits.length && !hand.length && (!render || inReview || filedAs(r.e.id, name, d.timeline))) return bad("There are no timeline edits to make", "invalid");
    const added = await libraryClips(r.user, r.e.workspaceId, b.sources);
    if (typeof added === "string") return bad(added, "invalid");
    if (expected.rev !== undefined && !edits.length) {
      const curRev = draftRev(r.e.id, name);
      if (curRev !== expected.rev) return versionConflict(c, new VersionConflictError(curRev));
    }
    let sanitizeNotes: string[] = [];
    let handNotes: string[] = [];
    if (edits.length || hand.length) {
      const baseWithAdded = { ...base, sources: { ...base.sources, ...added } };
      let effectiveEdits = edits;
      if (viaTool(c)) {
        const sanitized = sanitizeItemEdits(baseWithAdded, edits);
        effectiveEdits = sanitized.edits;
        sanitizeNotes = sanitized.notes;
      }
      // each comment's hand edits whole or left out whole, the ones left out said so
      const kept = hand.length ? applyCommentEdits(baseWithAdded, hand) : null;
      const theirs = kept?.changed ? kept.edits : [];
      const theirOwn = theirs.length ? describeEdits(theirs, base.fps) : "";
      if (!effectiveEdits.length && !theirs.length) return bad(`The user's own timeline edits could not be made: ${kept?.unapplied.map((u) => u.error).join(". ") || "none are left"}`, "invalid");
      let timeline;
      try {
        timeline = applyEdits(baseWithAdded, theirs.length ? mergeEditLists(theirs, effectiveEdits) : effectiveEdits);
      } catch (e) {
        if (e instanceof EditRefused) return bad(theirs.length ? `${e.message} (this cut also makes the user's own timeline edits from Review: ${theirOwn})` : e.message, "invalid");
        throw e;
      }
      const count = `${effectiveEdits.length} timeline edit${effectiveEdits.length === 1 ? "" : "s"}`;
      const mine = effectiveEdits.length ? `${count}${on} (${describeEdits(effectiveEdits, base.fps)})` : "";
      const their = theirs.length ? `the user's own ${theirs.length} from Review${effectiveEdits.length ? "" : on}, as they made them (${theirOwn})` : "";
      try {
        await saveCutDraft(c, r, name, d, timeline, `${inReview ? "in Review" : "on the timeline"}: ${[mine, their].filter(Boolean).join(", with ")}`, expected.rev);
      } catch (err) {
        if (err instanceof VersionConflictError) return versionConflict(c, err);
        throw err;
      }
      await syncCardsAfterCut(r.e.id, name, timeline);
      if (kept && filedAt) {
        // a comment that was only its edits is done; one with words too stays open for its answer
        const onlyEdits = (id: string) => hand.some((h) => h.id === id && !(h.text || h.drawn || h.refs > 0 || h.replies.length));
        await answerComments(filedAt.assetId, filedAt.n, AUTHOR, [
          ...kept.appliedComments.map((id) => ({ id, reply: "Made your timeline edits. In the next version.", resolve: onlyEdits(id) })),
          ...kept.unapplied.map((u) => ({ id: u.comment, reply: `Not done: ${u.error}. This stays open.`, resolve: false })),
        ]);
        handNotes = [
          ...(theirs.length ? [`Made with this cut, as the user made them by hand in Review: ${theirOwn}. Do not make them again.`] : []),
          ...kept.unapplied.map((u) => `The user's timeline edits on comment ${u.comment} could not be made (${u.error.replace(/[\r\n]+/g, " ").trim()}): it stays open.`),
        ];
      }
      const addedIds = Object.keys(added);
      if (addedIds.length) {
        const updated = await serialFor(r.e.id, async () => {
          const now = readEdit(r.e.id);
          if (!now) return null;
          const next = { ...now, sources: [...new Set([...now.sources, ...addedIds])] };
          await saveEdit(next);
          return next;
        });
        if (updated) r.e = updated;
      }
    }
    const stageArg: boolean | undefined = typeof b.stage === "boolean" ? b.stage : viaTool(c) ? undefined : false;
    const stage = render && await prepareRenderStaging(r.e.id, name, stageArg, viaTool(c));
    if (render) {
      await queueRender(libraryDb(), r.e.workspaceId, r.e.id, name, r.user);
    }
    const rev = draftRev(r.e.id, name);
    c.header("ETag", `"rev-${rev}"`);
    const view = viewFor(r);
    return c.json({
      ...view,
      rev,
      ...(render ? {} : { staged: true }),
      ...(stage ? { stage: true } : {}),
      ...(sanitizeNotes.length || handNotes.length ? { notes: [...view.notes, ...sanitizeNotes, ...handNotes] } : {}),
      ...(sanitizeNotes.length ? { sanitizeNotes } : {}),
      ...(handNotes.length ? { handNotes } : {}),
    });
  });
});

/** Excerpt of the current cut. A separate endpoint keeps bad range requests out of the filing queue. */
editorApp.post("/:id/drafts/:name/range-preview", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const name = c.req.param("name");
  const d = readDraft(r.e.id, name);
  if (!d) return notFound(c);
  if (isSymbolicUnmaterialized(d.symbolic)) return c.json({ error: "Materialize this cut into tracks first.", code: "SYMBOLIC_DRAFT" }, 409);
  try {
    const { requestRange } = await import("./range-preview");
    const result = await requestRange(r.user, r.e, name, d, await body(c), c.req.raw.signal);
    return c.json(result, result?.queued ? 202 : 200);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err), code: "invalid" }, 400);
  }
});

editorApp.on(["GET", "DELETE"], "/:id/drafts/:name/range-preview/:artifact", async c => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const { rangeStatus } = await import("./range-preview");
  const info = await rangeStatus(r.e.id, c.req.param("name"), c.req.param("artifact"), c.req.method === "DELETE");
  return info ? c.json(info) : notFound(c);
});

editorApp.get("/:id/drafts/:name/range-preview/:artifact/video", async c => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const { rangeStatus, rangeFile } = await import("./range-preview");
  const info = await rangeStatus(r.e.id, c.req.param("name"), c.req.param("artifact"));
  if (!info || !("coverage" in info)) return notFound(c);
  return serveEditMedia(c, rangeFile(r.e.id, info.artifact), "video/mp4");
});

/** Renders a staged version (after `render: false` on /cut, /cards or /restore): queues `cards` if undrawn cards await drawing, else `post`. */
editorApp.post("/:id/drafts/:name/render", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  const b = await body(c).catch(() => ({} as Record<string, unknown>));
  const stageArg: boolean | undefined = typeof b.stage === "boolean" ? b.stage : viaTool(c) ? undefined : false;
  return withVersionLock(`${r.e.id}:${name}`, async () => {
    const d = readDraft(r.e.id, name);
    if (!d) return notFound(c);
    if (isSymbolicUnmaterialized(d.symbolic)) {
      return c.json({ error: "This version is a symbolic cut — materialize it into tracks first before rendering", code: "SYMBOLIC_DRAFT" }, 409);
    }
    if (hasLocalSources(d.timeline)) return c.json({ error: "Process and ingest local clips to Media Library before rendering", code: "local_unprocessed" }, 409);
    cancelPendingMaterialize(r.e.id, name);
    if (hasBlockingJob(r.e.id, name)) return c.json({ error: "This version is still being made", code: "conflict" }, 409);
    const stage = await prepareRenderStaging(r.e.id, name, stageArg, viaTool(c));
    const kind = await queueRender(libraryDb(), r.e.workspaceId, r.e.id, name, r.user);
    return c.json({ ...viewFor(r), step: kind, ...(stage ? { stage: true } : {}) });
  });
});

/** Shared transactional runner for high-level intent endpoints (`/intent/reframe`, `/intent/audio-mix`, `/intent/arrange`). */
async function runIntentDraft(
  c: C,
  run: (
    d: NonNullable<ReturnType<typeof readDraft>>,
    r: Loaded,
    b: Record<string, unknown>,
  ) =>
    | { timeline: Timeline; summary: string; extra: Record<string, unknown> }
    | { error: string }
    | Promise<{ timeline: Timeline; summary: string; extra: Record<string, unknown> } | { error: string }>,
) {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r || !name) return notFound(c);
  const b = await body(c);
  const expected = parseExpectedRev(c, b);
  if (expected.invalid) return c.json({ error: "baseRev / If-Match must be a non-negative revision", code: "invalid" }, 400);
  const render = b.render !== false;
  const stageArg: boolean | undefined = typeof b.stage === "boolean" ? b.stage : viaTool(c) ? undefined : false;
  return withVersionLock(`${r.e.id}:${name}`, async () => {
    const d = readDraft(r.e.id, name);
    if (!d) return notFound(c);
    if (isSymbolicUnmaterialized(d.symbolic)) {
      return c.json(
        {
          error: "This version is in Map view. Apply edits with AI Revise, or click Open in Editor to split into editable tracks first.",
          code: "SYMBOLIC_DRAFT",
        },
        409,
      );
    }
    if (hasBlockingJob(r.e.id, name)) {
      return c.json({ error: "This version is still being made", code: "conflict" }, 409);
    }
    let result: { timeline: Timeline; summary: string; extra: Record<string, unknown> } | { error: string };
    try {
      result = await run(d, r, b);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err), code: "invalid" }, 400);
    }
    if ("error" in result) return c.json({ error: result.error, code: "invalid" }, 400);
    try {
      await saveCutDraft(c, r, name, d, result.timeline, result.summary, expected.rev);
    } catch (err) {
      if (err instanceof VersionConflictError) return versionConflict(c, err);
      throw err;
    }
    await syncCardsAfterCut(r.e.id, name, result.timeline);
    const shouldRender = render && !hasLocalSources(result.timeline);
    const stage = shouldRender && await prepareRenderStaging(r.e.id, name, stageArg, viaTool(c));
    if (shouldRender) {
      await queueRender(libraryDb(), r.e.workspaceId, r.e.id, name, r.user);
    }
    const rev = draftRev(r.e.id, name);
    c.header("ETag", `"rev-${rev}"`);
    return c.json({
      ...viewFor(r),
      rev,
      ...result.extra,
      summary: result.summary,
      ...(shouldRender ? {} : { staged: true }),
      ...(stage ? { stage: true } : {}),
    });
  });
}

/** High-level intent: reframes all clips on selected video tracks (default V1) in one atomic pass. */
editorApp.post("/:id/drafts/:name/intent/reframe", (c) =>
  runIntentDraft(c, (d, r, b) => {
    const mode = typeof b.mode === "string" ? b.mode : "";
    if (!(FRAMING_MODES as readonly string[]).includes(mode)) {
      return { error: `mode must be one of ${FRAMING_MODES.join(", ")}` };
    }
    const tracks = Array.isArray(b.tracks) ? b.tracks.filter((t): t is string => typeof t === "string") : undefined;
    const faceTrack = typeof b.faceTrack === "boolean" ? b.faceTrack : undefined;
    const eyeline =
      b.eyeline && typeof b.eyeline === "object" && !Array.isArray(b.eyeline)
        ? (b.eyeline as Record<string, number>)
        : readStep(r.e.id, "analysis")?.eyeline;
    const res = reframeTimeline(d.timeline, {
      mode: mode as FramingMode,
      ...(tracks?.length ? { tracks } : {}),
      ...(faceTrack !== undefined ? { faceTrack } : {}),
      ...(eyeline ? { eyeline } : {}),
    });
    return { timeline: res.timeline, summary: res.summary, extra: { updated: res.updated, skipped: res.skipped } };
  }),
);

/** High-level intent: cleans A2/A3..A9 track hygiene, normalizes levels by preset (using measured LUFS when available), anti-stacks SFX, and ducks music under speech. */
editorApp.post("/:id/drafts/:name/intent/audio-mix", (c) =>
  runIntentDraft(c, async (d, r, b) => {
    const presetRaw = b.preset;
    if (presetRaw !== undefined && (typeof presetRaw !== "string" || !(AUDIO_MIX_PRESETS as readonly string[]).includes(presetRaw))) {
      return { error: `preset must be one of ${AUDIO_MIX_PRESETS.join(", ")}` };
    }
    const willNormalize = b.normalize !== false;
    const measuredLufs = willNormalize ? await readCachedSourceLufs(d.timeline) : {};
    const nonVoiceIds = new Set<string>();
    if (willNormalize) {
      for (const tid of trackIdsOf(d.timeline.tracks, "A", true)) {
        const tr = d.timeline.tracks[tid];
        if (!tr || tr.mute || isSpeechTrack(tid, tr as typeof tr & { role?: string; speech?: boolean; tags?: string[] })) continue;
        for (const it of tr.items) {
          if (it.enabled !== false && it.src && !it.src.startsWith("local_")) nonVoiceIds.add(it.src);
        }
      }
      const missing = [...nonVoiceIds].filter((id) => measuredLufs[id] === undefined);
      if (missing.length) {
        // Kick off measurement on any cold-cache source and wait briefly so fast local files calibrate on the first call.
        const fresh = await fetchSoundMap((batch) => soundOf(r.user, batch), missing, 2000).catch(() => ({}));
        for (const [id, info] of Object.entries(fresh)) {
          if (typeof info?.blocks === "string" && info.blocks.length > 0) {
            const l = gatedLufs(decodeLoudnessBlocks(info.blocks));
            if (Number.isFinite(l)) measuredLufs[id] = Math.round(l * 10) / 10;
          } else if (typeof info?.shortLufs === "number" && Number.isFinite(info.shortLufs)) {
            measuredLufs[id] = Math.round(info.shortLufs * 10) / 10;
          }
        }
      }
    }
    const stillUnmeasured = willNormalize ? [...nonVoiceIds].filter((id) => measuredLufs[id] === undefined).length : 0;
    const { words: speechWords } = timelineSpeechInfo(d.timeline);
    const res = mixTimelineAudio(d.timeline, {
      ...(typeof presetRaw === "string" ? { preset: presetRaw as AudioMixPreset } : {}),
      ...(typeof b.normalize === "boolean" ? { normalize: b.normalize } : {}),
      ...(typeof b.duckMusic === "boolean" ? { duckMusic: b.duckMusic } : {}),
      ...(typeof b.cleanTracks === "boolean" ? { cleanTracks: b.cleanTracks } : {}),
      ...(Object.keys(measuredLufs).length ? { measuredLufs } : {}),
      ...(speechWords.length ? { words: speechWords } : {}),
    });
    const summary =
      stillUnmeasured > 0
        ? `${res.summary} (${stillUnmeasured} audio source${stillUnmeasured === 1 ? "" : "s"} had no measured LUFS yet and used preset dB defaults; measuring started — re-run shortly to refine.)`
        : res.summary;
    return {
      timeline: res.timeline,
      summary,
      extra: {
        sfxNormalized: res.sfxNormalized,
        sfxRerouted: res.sfxRerouted,
        duckPoints: res.duckPoints,
        ...(res.lufsCalibrated ? { lufsCalibrated: res.lufsCalibrated } : {}),
        ...(stillUnmeasured > 0 ? { unmeasuredSources: stillUnmeasured } : {}),
      },
    };
  }),
);

/** Direct delivery artifacts for a draft: exact-timing `.srt` (zero retranscription), YouTube `chapters.txt`, and RFC-4180 `credits.csv`. */
editorApp.get("/:id/drafts/:name/delivery", async (c) => {
  const r = await load(c);
  if (!r) return notFound(c);
  const name = c.req.param("name");
  const d = readDraft(r.e.id, name);
  if (!d) return notFound(c);
  const bundle = deliveryBundle(libraryDb(), ownerOf(r.e), r.e.projectId ?? "", r.e.id, d.timeline, name);
  const fmt = (c.req.query("format") ?? "json").toLowerCase();
  if (fmt === "srt") return c.text(bundle.srt, 200, { "content-type": "application/x-subrip; charset=utf-8" });
  if (fmt === "chapters") return c.text(bundle.chaptersTxt, 200, { "content-type": "text/plain; charset=utf-8" });
  if (fmt === "credits") return c.text(bundle.creditsCsv, 200, { "content-type": "text/csv; charset=utf-8" });
  if (fmt !== "json" && fmt !== "all") {
    return c.json({ error: "format must be json, all, srt, chapters, or credits", code: "invalid" }, 400);
  }
  return c.json({
    edit: r.e.id,
    name: r.e.name,
    version: name,
    wordCount: bundle.wordCount,
    chapterCount: bundle.chapterCount,
    creditCount: bundle.creditCount,
    srt: bundle.srt,
    chaptersTxt: bundle.chaptersTxt,
    creditsCsv: bundle.creditsCsv,
    chapters: bundle.report.chapters,
    usage: bundle.report.usage,
    reuse: { ...bundle.report.reuse, compared: bundle.report.compared, within: bundle.report.within },
    issues: bundle.report.issues,
  });
});

/** High-level intent: reorders marker-delimited sections in lockstep across video, voice, overlays, SFX, and markers. */
editorApp.post("/:id/drafts/:name/intent/arrange", (c) =>
  runIntentDraft(c, (d, _r, b) => {
    const sections = Array.isArray(b.sections) ? b.sections.filter((s): s is string => typeof s === "string" && !!s.trim()) : [];
    if (!sections.length) {
      return { error: "sections must be a non-empty array of marker/section names" };
    }
    const res = arrangeTimelineSections(d.timeline, sections);
    return {
      timeline: res.timeline,
      summary: res.summary,
      extra: { sectionsMoved: res.sectionsMoved, durationS: res.durationS },
    };
  }),
);

/**
 * Media Library clips named by version id, as the timeline holds them (`sources` of /cut, an `add` edit's src): in this
 * edit's workspace and probed. A string names what is wrong with them.
 */
async function libraryClips(user: string, workspaceId: string, raw: unknown): Promise<Record<string, TimelineSource> | string> {
  const ids = Array.isArray(raw) ? raw.map(String) : [];
  if (!ids.length) return {};
  if (ids.length > 20) return "A cut takes up to 20 new clips at once";
  if ((await editSources(user, ids)) !== workspaceId) return (await noClip(user, ids)) ?? "A clip isn't in this edit's workspace's Media Library";
  const db = libraryDb();
  const out: Record<string, TimelineSource> = {};
  for (const id of ids) {
    const row = db
      .prepare(
        `SELECT a.title, a.kind, v.probe,
                ${soundSql("music")} AS is_music,
                ${soundSql("effect")} AS is_effect
         FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?`,
      )
      .get(id) as { title: string; kind: string; probe: string | null; is_music: number; is_effect: number } | undefined;
    const probe = row?.probe ? (JSON.parse(row.probe) as ProbeSummary) : null;
    if (!isProbeReady(row, probe)) return `${row?.title ?? "A clip"} is not ready yet`;
    const src = sourceOf(id, row!.title, probe!, row!.kind);
    if (row!.is_music) src.soundKind = "music";
    else if (row!.is_effect) src.soundKind = "effect";
    out[id] = src;
  }
  return out;
}

/** A sound effect for the edit's timeline (sfx-make.ts: the library's own sound for its words, else a free one the app ships, else a new one); a sound that waits for a computer says so. */
editorApp.post("/:id/sfx", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  // the sound is saved in the Media Library: a read-only account does not make one
  if (!mayChange(safeUser(c.get("user")), "media", r.perms)) return c.json({ error: "Media Library is read-only for your account", code: "READ_ONLY" }, 403);
  const b = await body(c);
  if (typeof b.prompt !== "string" || !b.prompt.trim()) return c.json({ error: "Describe the sound effect.", code: "invalid" }, 400);
  if (b.provider !== undefined && b.provider !== "chatgpt") return c.json({ error: "Unknown sound provider.", code: "invalid" }, 400);
  // timeout_ms: the caller's time left (sfx_add runs its sounds under the tool's limit); past it the sound is not waited for
  const ms = typeof b.timeout_ms === "number" && b.timeout_ms > 0 ? Math.min(b.timeout_ms, 5 * 60_000) : undefined;
  try {
    if (b.provider === "chatgpt") {
      const { chatGptSfx } = await import("./chatgpt-sfx");
      const seconds = soundSeconds(b.seconds);
      if (seconds === null) throw new SfxError("ChatGPT Sound takes 0.1 to 180 seconds in tenths of a second.");
      const user = c.get("user");
      const lib = await ensureLibrary(user.username, r.e.projectId);
      if (!lib || await mainSourceFor(user.username, r.e.projectId)) throw new SfxError("Needs a Media Library this account can add to");
      return c.json(await chatGptSfx(user, { lib, prompt: b.prompt.trim(), seconds }, ms ?? 40_000));
    }
    return c.json(await makeSfx(c.get("user"), { prompt: b.prompt, ...(typeof b.seconds === "number" ? { seconds: b.seconds } : {}), ...(r.e.projectId ? { projectId: r.e.projectId } : {}), ...(ms ? { signal: AbortSignal.timeout(ms) } : {}) }));
  } catch (e) {
    if (e instanceof SfxError) return c.json({ error: e.message, code: "invalid" }, e.status);
    throw e;
  }
});

/** The look at a version's cut (critique.ts): queued; its verdict is filed on the version in Review when it ends. */
editorApp.post("/:id/drafts/:name/critique", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  return withVersionLock(`${r.e.id}:${name}`, async () => {
    const d = readDraft(r.e.id, name);
    if (!d) return notFound(c);
    if (hasLocalSources(d.timeline)) return c.json({ error: "Process and ingest local clips to Media Library before critiquing", code: "local_unprocessed" }, 409);
    if (d.due) return c.json({ error: "This version is still awaiting its initial Review filing", code: "conflict" }, 409);
    if (hasBlockingJob(r.e.id, name)) return c.json({ error: "This version is still being made", code: "conflict" }, 409);
    const prev = previewFile(r.e.id, name);
    if (!existsSync(prev)) {
      const filedMp4 = critiqueVideoFile(r.e.id, name, true);
      if (filedMp4 && path.resolve(filedMp4) !== path.resolve(prev)) {
        await mkdir(path.dirname(prev), { recursive: true });
        await link(filedMp4, prev).catch(() => copyFile(filedMp4, prev));
      }
    }
    await markDraft(r.e.id, name, { ...d, critiqueOnly: true });
    enqueueJob(libraryDb(), r.e.workspaceId, `${r.e.id}:${name}`, "critique", r.user, true, "edit_jobs");
    return c.json(viewFor(r));
  });
});

/**
 * Contact sheets of a version's cut as its timeline plays (look.ts), made from the sources: no render. A GET, so a read-only
 * Editor access may look; `times` is a comma list of seconds. A teammate must see every clip the cut uses (`use`).
 */
editorApp.get("/:id/drafts/:name/look", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  const d = r && readDraft(r.e.id, name);
  if (!r || !d) return notFound(c);
  const times = (c.req.query("times") ?? "").split(",").filter((s) => s.trim()).map(Number).filter(Number.isFinite);
  const gridQ = (c.req.query("grid") ?? "").trim().toLowerCase();
  const renderedQ = (c.req.query("rendered") ?? "").trim().toLowerCase();
  const grid = gridQ === "1" || gridQ === "true";
  const rendered = renderedQ === "1" || renderedQ === "true";
  const fw = Number(c.req.query("frameWidth"));
  const frameWidth = Number.isFinite(fw) && fw >= 256 ? fw : undefined;
  const look = await lookAt(r.e.id, name, {
    actor: r.user,
    ...(times.length ? { times } : {}),
    ...(grid ? { grid: true } : {}),
    ...(rendered ? { rendered: true } : {}),
    ...(frameWidth !== undefined ? { frameWidth } : {}),
  });
  // each tile's contact sheet (or 1-based frame index when `individual: true`), in order
  return c.json({
    ...look,
    tiles: look.tiles.map((t, i) => ({ ...t, sheet: look.individual ? i + 1 : Math.floor(i / LOOK_MAX) + 1 })),
  });
});

/** B-roll for a phrase, best first (broll.ts): each hit's seconds, frame size and clean stretches (seconds). */
editorApp.get("/:id/broll/search", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const q = (c.req.query("q") ?? "").trim();
  if (!q) return c.json({ error: "Give q: the phrase to find B-roll for", code: "invalid" }, 400);
  const n = Math.min(20, Math.max(1, Number(c.req.query("n")) || 5));
  const rawKind = (c.req.query("kind") ?? "").trim().toLowerCase();
  if (rawKind && rawKind !== "video" && rawKind !== "image" && rawKind !== "audio") {
    return c.json({ error: "kind must be video, image or audio", code: "invalid" }, 400);
  }
  const kind: "video" | "image" | "audio" = rawKind === "image" || rawKind === "audio" ? rawKind : "video";
  let rows: Awaited<ReturnType<typeof loadBrollCandidates>>["rows"] = [];
  if (kind === "video") {
    ({ rows } = await loadBrollCandidates(r.e, r.user, true));
    if (rows.length && rowsWorkspace(ownerOf(r.e), rows) !== r.e.workspaceId) rows = [];
  } else if (r.e.brollCollectionId) {
    const raw = brollRows(r.e.brollCollectionId, kind).filter((row) => !r.e.sources.includes(row.id));
    const visible = await filterVisible(r.user, raw);
    if (visible.length && rowsWorkspace(ownerOf(r.e), visible) === r.e.workspaceId) rows = visible;
  }
  if (!rows.length && (kind !== "video" || (!r.e.brollCollectionId && !r.e.sources.length))) {
    const libId = await ensureLibrary(r.user, r.e.projectId);
    const libWs = libId ? (libraryDb().prepare("SELECT workspace_id FROM libraries WHERE id = ?").get(libId) as { workspace_id: string } | undefined)?.workspace_id : undefined;
    if (libId && libWs === r.e.workspaceId) {
      const filter = kind === "video" ? { roll: "b" as const, kind: [kind], limit: BROLL_POOL_MAX } : { kind: [kind], limit: BROLL_POOL_MAX };
      const built = buildAssetQuery(libId, filter, { select: "v.id, a.id AS asset_id, a.library_id, a.title, v.probe, a.filed_roll", maxLimit: BROLL_POOL_MAX });
      const raw = (libraryDb().prepare(built.sql).all(...built.params) as unknown as typeof rows).slice(0, built.limit).filter((row) => !r.e.sources.includes(row.id));
      const visible = await filterVisible(r.user, raw);
      if (visible.length && rowsWorkspace(ownerOf(r.e), visible) === r.e.workspaceId) rows = visible;
    }
  }
  const { rank, startAt, note } = await buildBrollRanker(rows, r.user, [q]);
  const quality = kind === "video" ? loadBrollQuality(rows) : new Map<string, { good?: [number, number][] }>();
  const byId = new Map(rows.map((x) => [x.id, x]));
  const hits = rank(q).slice(0, n).flatMap((id) => {
    const row = byId.get(id);
    if (!row) return [];
    const p = row.probe ? (JSON.parse(row.probe) as ProbeSummary) : null;
    // what the library knows of the clip, so it is chosen for what it shows, not for its name: its descriptions, the
    // day it was shot, the second the phrase matched at, and its shots each with its line
    const shows = knownOf(libraryDb(), id);
    const at = startAt(q, id);
    const shots = stretchesOf(libraryDb(), id).filter((s) => s.text).map((s) => [Number(s.a.toFixed(2)), Number(s.b.toFixed(2)), s.text] as const);
    return [
      {
        id,
        title: row.title,
        kind,
        seconds: p ? Number((p.duration || 0).toFixed(2)) : 0,
        size: p && p.width && p.height ? `${p.width}x${p.height}` : "",
        fps: p?.fps || 0,
        clean: quality.get(id)?.good ?? [],
        ...(shows ? { shows } : {}),
        ...(p?.capturedAt ? { shot: new Date(p.capturedAt).toISOString().slice(0, 10) } : {}),
        ...(at !== undefined ? { at } : {}),
        ...(shots.length ? { shots } : {}),
      },
    ];
  });
  return c.json({ hits, ...(note ? { note } : {}) });
});

/** The AI's answers to Review's comments on a version (review.ts answerComments; the chat's revise turn). */
editorApp.post("/:id/drafts/:name/answers", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  // Review's comments are answered in Review: a read-only Review access does not reply
  if (!mayChange(safeUser(c.get("user")), "review", r.perms)) return c.json({ error: "Review is read-only for your account", code: "READ_ONLY" }, 403);
  const at = readStep(r.e.id, "review")?.[name];
  if (!at) return c.json({ error: "This version is not in Review: nothing to answer", code: "invalid" }, 400);
  const b = await body(c);
  if (Array.isArray(b.answers) && b.answers.length > 100) return c.json({ error: "At most 100 answers at once", code: "invalid" }, 400);
  const replies = (Array.isArray(b.answers) ? b.answers : []).flatMap((x: Record<string, unknown>) =>
    typeof x?.id === "string" && typeof x.reply === "string" && x.reply.trim() ? [{ id: x.id, reply: x.reply.slice(0, 2000), resolve: x.resolve === true }] : [],
  );
  if (!replies.length) return c.json({ error: "answers is a list of {id, reply, resolve?}", code: "invalid" }, 400);
  await answerComments(at.assetId, at.n, AUTHOR, replies);
  return c.json({ answered: replies.length });
});

/** A cut kept as the draft (the one it replaces kept as a revision), with a note of what changed, so a later chat turn knows. */
async function saveCutDraft(c: C, r: Loaded, name: string, d: NonNullable<ReturnType<typeof readDraft>>, timeline: Timeline, what: string, expectedRev?: number) {
  // an AI tool or key's cut (a chat's editor_cut) is not the person's own; a paired device's session is
  const by = viaTool(c) ? AI_NOTE : HAND_NOTE;
  // the earlier cuts stay with it, the last five in all, so the chat knows every change, not only the newest
  const isCut = (n: string) => n.startsWith(HAND_NOTE) || n.startsWith(AI_NOTE);
  let older = d.notes.filter(isCut).length - 4;
  await saveDraft(
    r.e.id,
    name,
    {
      timeline,
      notes: [...d.notes.filter((n) => !isCut(n) || --older < 0), `${by} ${what}`],
      ...(d.due !== undefined ? { due: d.due } : {}),
      ...(d.symbolic ? { symbolic: d.symbolic } : {}),
    },
    expectedRev !== undefined ? { expectedRev } : undefined,
  );
  // an approved video whose cut changes is no longer the cut that was approved: Review says so at once, not when the
  // next draft lands (one stayed Approved for an hour while its next draft was being made)
  const at = readStep(r.e.id, "review")?.[name];
  if (at) await setApproval(at.assetId, "changes", r.user, "approved");
}

/**
 * The editor's whole timeline (src/lib/nle, as it saves it) kept as the draft and rendered, with no AI: judged first
 * (lib/nle/check.ts; a version this server doesn't render is refused, never saved down), every field it doesn't know
 * kept. A clip new to the draft must be a Media Library clip in the edit's workspace that the caller sees; its frame
 * rate, length and size come from the library. Then post-processing, its render, and Review, as /cut.
 */
editorApp.put("/:id/drafts/:name/timeline", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  const b = await body(c);
  const expected = parseExpectedRev(c, b);
  if (expected.invalid) return c.json({ error: "baseRev / If-Match must be a non-negative revision", code: "invalid" }, 400);
  const compose = b.compose === true;
  const restoring = b.restorePause !== undefined;
  const styling = b.captionStyle !== undefined;
  const replacing = b.replacements !== undefined;
  const render = b.render !== false;
  const bad = (error: string, code: "invalid" | "conflict" = "invalid") => c.json({ error, code }, code === "invalid" ? 400 : 409);
  const rawTl = b.timeline as NleTimeline | undefined;
  if (replacing && (!Array.isArray(b.replacements) || !b.replacements.length || rawTl || compose))
    return bad("Give replacements alone or a whole timeline.");
  if (restoring && (replacing || rawTl || compose)) return bad("Give restorePause alone.");
  if (styling && (restoring || replacing || rawTl || compose || !validStyle(b.captionStyle))) return bad("Give a valid captionStyle alone.");
  if (!styling && !restoring && !replacing && !compose && (!rawTl || typeof rawTl !== "object" || typeof rawTl.tracks !== "object" || typeof rawTl.sources !== "object" || typeof rawTl.timeline !== "object")) {
    return bad("timeline is the editor's whole timeline");
  }
  return withVersionLock(`${r.e.id}:${name}`, async () => {
    const d = readDraft(r.e.id, name);
    if (!d) return notFound(c);
    if (isSymbolicUnmaterialized(d.symbolic)) {
      return c.json(
        {
          error: "This version is in Map view. Apply edits with AI Revise, or click Open in Editor to split into editable tracks first.",
          code: "SYMBOLIC_DRAFT",
        },
        409,
      );
    }
    cancelPendingMaterialize(r.e.id, name);
    if (hasBlockingJob(r.e.id, name)) return bad("This version is still being made", "conflict");
    let restoreError = "No matching source gap could be restored. Check the join and locked tracks.";
    const nle = restoring ? restorePause(toNle(d.timeline), b.restorePause, message => { restoreError = message; }) : replacing || styling ? toNle(d.timeline) : compose ? normalizeComposeInput(b.timeline, d.timeline) : rawTl;
    if (restoring && !nle) return bad(restoreError, "conflict");
    if (!nle) return bad("timeline must be an object with tracks");
    const captioned = nle.tracks?.A1?.items?.filter(i => Array.isArray(i?.captionWords) && i.captionWords.length) ?? [];
    if (styling && !captioned.length) return bad("No timed captions on this draft.");
    for (const item of captioned) {
      if (styling) item.captionStyle = { ...(item.captionStyle as object), ...(b.captionStyle as object) };
      if (item.captionStyle !== undefined && !validStyle(item.captionStyle)) return bad("Invalid caption style.");
    }
    const swaps = new Map<NleItem, { src: string; start: number }>();
    if (replacing) {
      // Edit the locked draft, retaining the original timing, processing and all other layers.
      // Use the normal library resolution below. A shorter insert must not ripple the voice or its neighbors.
      nle.sources = Object.assign(Object.create(null), nle.sources);
      for (const swap of b.replacements as Record<string, unknown>[]) {
        if (!swap || typeof swap.track !== "string" || !isTrackId(swap.track) || !Number.isInteger(swap.rec) ||
            typeof swap.src !== "string" || !swap.src.trim() || typeof swap.expected_src !== "string" ||
            (swap.in !== undefined && (typeof swap.in !== "number" || !Number.isInteger(swap.in) || swap.in < 0)))
          return bad("Give track, start frame rec, expected_src, new src and an optional source frame in.");
        const track = nle.tracks[swap.track];
        if (track?.locked) return bad(`${swap.track} is locked`, "conflict");
        const clips = track?.items.filter(it => it.rec === swap.rec && it.src === swap.expected_src);
        const clip = clips?.[0];
        if (!clip || clips.length !== 1 || swaps.has(clip)) return bad("Read the current cut and identify one matching clip per replacement.", "conflict");
        swaps.set(clip, { src: clip.src, start: clip.in });
        clip.src = swap.src;
        clip.in = typeof swap.in === "number" ? swap.in : 0;
        nle.sources[clip.src] ??= { versionId: clip.src } as NleTimeline["sources"][string];
      }
    }
    // Library sources added (or previously local and now relinked) must pass editSources + SQLite probe;
    // local sources stay draft-local until ingested via the editor's Process & ingest funnel.
    // Never accept `file`, `alpha`, or `rev` from the client: only server-owned card sources already in `d.timeline.sources` may carry them.
    const sourceKeys = Object.keys(nle.sources);
    const addedLib = sourceKeys.filter((k) => {
      const s = nle.sources[k];
      if (!s || isLocalSource(s)) return false;
      const prev = d.timeline.sources[k];
      if (prev?.file) return false;
      return !prev || isLocalSource(prev);
    });
    const localKeys = sourceKeys.filter((k) => isLocalSource(nle.sources[k]));
    if (addedLib.length && (await editSources(r.user, addedLib)) !== r.e.workspaceId) return bad((await noClip(r.user, addedLib)) ?? "A clip on the timeline isn't in this edit's workspace's Media Library");
    const db = libraryDb();
    const sources: NleTimeline["sources"] = {};
    for (const k of sourceKeys) {
      const raw = nle.sources[k];
      if (!raw) continue;
      const prev = d.timeline.sources[k];
      const { file: _droppedFile, localPath: _droppedLocalPath, alpha: _droppedAlpha, rev: _droppedRev, ...rest } = stripSourceCachePaths(raw);
      sources[k] = !isLocalSource(raw) && prev?.file
        ? {
            ...rest,
            file: prev.file,
            ...(prev.alpha ? { alpha: prev.alpha } : {}),
            ...(typeof prev.rev === "number" || typeof prev.rev === "string" ? { rev: prev.rev } : {}),
          }
        : rest;
    }
    for (const k of addedLib) {
      const row = db.prepare("SELECT a.title, a.kind, v.probe FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(k) as { title: string; kind: string; probe: string | null } | undefined;
      const probe = row?.probe ? (JSON.parse(row.probe) as ProbeSummary) : null;
      if (!isProbeReady(row, probe)) return bad(`${row?.title ?? "A clip"} is not ready yet`, "conflict");
      const { file: _ignoredFile, local: _l, localPath: _lp, localSize: _ls, mediaKind: _mk, ...rest } = sources[k]!;
      sources[k] = { ...rest, ...sourceOf(k, row!.title, probe!, row!.kind) };
    }
    // EDJ keys live in source frames. Keep their offset in seconds from the clip's start.
    for (const [clip, original] of swaps) {
      const scale = (sources[clip.src]?.fps || d.timeline.fps) / (sources[original.src]?.fps || d.timeline.fps);
      if (!clip.keys) continue;
      clip.keys = structuredClone(clip.keys);
      for (const keys of Object.values(clip.keys)) {
        if (!keys) continue;
        // Offscreen and fractional keys still shape interpolation inside the shot.
        for (const k of keys) k[0] = clip.in + (k[0] - original.start) * scale;
      }
    }
    const isOwner = r.user === ownerOf(r.e);
    const libPathRow = db.prepare(
      "SELECT v.mac_path, v.source_path FROM asset_versions v JOIN assets a ON a.id = v.asset_id JOIN libraries l ON l.id = a.library_id WHERE v.id = ? AND l.workspace_id = ?",
    );
    const validateLocalPath = (k: string, versionId: string | undefined, rawPath: unknown): string | undefined => {
      const prevSrc = d.timeline.sources[k];
      const prevPath = prevSrc && isLocalSource(prevSrc) && typeof prevSrc.localPath === "string" && prevSrc.localPath ? prevSrc.localPath : undefined;
      if (!isOwner) return prevPath;
      if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
      if (rawPath.length > 1024 || rawPath.includes("\0")) return undefined;
      const candidate = rawPath.trim();
      if (prevPath && candidate === prevPath) return prevPath;
      for (const id of new Set([k, ...(versionId ? [versionId] : [])])) {
        const row = libPathRow.get(id, r.e.workspaceId) as { mac_path: string | null; source_path: string | null } | undefined;
        if (!row) continue;
        if (row.mac_path && (candidate === row.mac_path || (path.isAbsolute(candidate) && path.isAbsolute(row.mac_path) && path.resolve(candidate) === path.resolve(row.mac_path)))) {
          return row.mac_path;
        }
        if (row.source_path && (candidate === row.source_path || (path.isAbsolute(candidate) && path.isAbsolute(row.source_path) && path.resolve(candidate) === path.resolve(row.source_path)))) {
          return row.source_path;
        }
      }
      if (!path.isAbsolute(candidate) || candidate.split(/[\\/]/).includes("..")) return undefined;
      const resolved = path.resolve(candidate);
      if (!MEDIA_EXT.test(resolved)) return undefined;
      // Owner's native NLE may reference local media clips outside configured Storage folders (e.g. ~/Movies, ~/Desktop)
      // before upload; server/paired-Mac reads (look.ts, work/tasks.ts) still strictly enforce authorizedLocalPath.
      return resolved;
    };
    for (const k of localKeys) {
      const s = sources[k] ?? {};
      const raw = nle.sources[k];
      const fps = Number(s.fps);
      const dur = Number(s.dur ?? 0);
      const w = Number(s.w ?? 0);
      const h = Number(s.h ?? 0);
      const nameStr = typeof s.name === "string" && s.name.trim() ? s.name.trim().slice(0, 300) : typeof s.path === "string" && s.path.trim() ? s.path.trim().slice(0, 300) : "";
      if (!nameStr || !Number.isFinite(fps) || fps <= 0 || !Number.isFinite(dur) || dur < 0 || !Number.isFinite(w) || w < 0 || !Number.isFinite(h) || h < 0) {
        return bad("A local clip on the timeline has missing or invalid metadata");
      }
      const kind = s.mediaKind === "video" || s.mediaKind === "audio" || s.mediaKind === "image" ? s.mediaKind : undefined;
      const safeLocalPath = validateLocalPath(k, typeof raw?.versionId === "string" ? raw.versionId : undefined, raw?.localPath);
      const { file: _ignoredFile, localPath: _ignoredLocalPath, ...clean } = s;
      sources[k] = {
        ...clean,
        versionId: k,
        name: nameStr,
        path: typeof s.path === "string" && s.path ? s.path.slice(0, 500) : nameStr,
        fps,
        tc: Number.isFinite(Number(s.tc)) ? Number(s.tc) : 0,
        dur: Math.round(dur),
        w: Math.round(w),
        h: Math.round(h),
        local: true,
        ...(safeLocalPath ? { localPath: safeLocalPath } : {}),
        ...(typeof s.localSize === "number" && Number.isFinite(s.localSize) && s.localSize >= 0 ? { localSize: Math.round(s.localSize) } : {}),
        ...(kind ? { mediaKind: kind } : {}),
      };
    }
    if (compose) {
      const past = repairComposeTimeline(nle, sources);
      if (past.length) return bad(past.join(". "));
    } else if (!replacing) {
      // older editors left a clip's start, source in or length at a fraction of a frame: snap them, never refuse the save.
      // The start and end snap on their own, so clips that touched still touch.
      const tlFps = Number.isFinite(nle.timeline?.fps) && nle.timeline.fps > 0 ? nle.timeline.fps : 0;
      for (const tr of Object.values(nle.tracks)) for (const it of Array.isArray(tr?.items) ? tr.items : []) {
        if (!it || ![it.rec, it.in, it.len].every(Number.isFinite) || [it.rec, it.in, it.len].every(Number.isInteger)) continue;
        if (it.rec < 0 || it.in < 0 || it.len < 1) continue;
        const origIn = it.in;
        const origLen = it.len;
        const end = Math.round(it.rec + origLen);
        it.rec = Math.round(it.rec);
        it.len = end - it.rec;
        it.in = Math.round(origIn);
        const src = sources[it.src];
        const dur = typeof src?.dur === "number" && Number.isFinite(src.dur) ? src.dur : 0;
        if (tlFps && src && dur > 0 && src.mediaKind !== "image" && !it.freeze) {
          const srcFps = typeof src.fps === "number" && Number.isFinite(src.fps) && src.fps > 0 ? src.fps : tlFps;
          const spd = typeof it.speed === "number" && Number.isFinite(it.speed) && it.speed > 0 ? it.speed : 1;
          const rate = (srcFps / tlFps) * spd;
          if (origIn + origLen * rate <= dur + 1e-3) {
            const need = (l: number) => Math.ceil(l * rate - 1e-6);
            if (it.in + need(it.len) > dur) it.in = Math.floor(origIn);
            if (it.in + need(it.len) > dur && it.len > Math.floor(origLen)) it.len--;
          }
        }
      }
    }
    // what the draft already had that the renders don't draw (a planned edit's speeds) stays; nothing new is added
    const problems = compose
      ? handCheck({ ...nle, sources }, COMPOSE_RENDERS)
      : handCheck({ ...nle, sources }, rendersOf(d.timeline), toNle(d.timeline));
    if (problems.length) return bad(refusal(problems));
    const timeline = fromNle({ ...nle, sources });
    if (replacing && localKeys.length) {
      // A replaced local placeholder can leave the draft without ingesting it. Keep shared and split-screen uses.
      const used = new Set(Object.values(timeline.tracks).flatMap(t =>
        t?.items.flatMap(i => [i.src, ...(i.split ?? []).map(p => p.src)]) ?? []));
      for (const { src } of swaps.values()) if (isLocalSource(timeline.sources[src]) && !used.has(src)) delete timeline.sources[src];
    }
    // a draft keeps its five base tracks, whatever the editor sent
    for (const t of TRACKS) timeline.tracks[t] ??= { name: compose ? defaultTrackName(t) : t, items: [] };
    try {
      await saveCutDraft(c, r, name, d, timeline, styling ? "on the timeline: styled captions" : restoring ? "on the timeline: restored a pause" : replacing ? "on the timeline: replaced clip sources" : compose ? "on the timeline: composed timeline" : "on the timeline: the whole timeline saved", expected.rev);
    } catch (err) {
      if (err instanceof VersionConflictError) return versionConflict(c, err);
      throw err;
    }
    await syncCardsAfterCut(r.e.id, name, timeline);
    if (addedLib.length) {
      const updated = await serialFor(r.e.id, async () => {
        const now = readEdit(r.e.id);
        if (!now) return null;
        const next = { ...now, sources: [...new Set([...now.sources, ...addedLib])] };
        await saveEdit(next);
        return next;
      });
      if (updated) r.e = updated;
    }
    const stageArg: boolean | undefined = typeof b.stage === "boolean" ? b.stage : viaTool(c) ? undefined : false;
    const local = hasLocalSources(timeline);
    const queued = render && !local;
    const stage = queued && await prepareRenderStaging(r.e.id, name, stageArg, viaTool(c));
    if (queued) {
      await queueRender(db, r.e.workspaceId, r.e.id, name, r.user);
    }
    const rev = draftRev(r.e.id, name);
    c.header("ETag", `"rev-${rev}"`);
    return c.json({ ...viewFor(r), rev, queued, ...(!queued ? { staged: true } : {}),
      ...(local ? { local_unprocessed: true } : {}), ...(stage ? { stage: true } : {}) });
  });
});

/** Lists restorable draft revisions and Review-filed snapshots for this version, newest first, with optional cursor pagination. */
editorApp.get("/:id/drafts/:name/history", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  const d = r && readDraft(r.e.id, name);
  if (!r || !d) return notFound(c);
  const rawCursor = c.req.query("cursor");
  if (rawCursor !== undefined && !parseHistoryCursor(rawCursor)) {
    return c.json({ error: "Invalid history cursor", code: "invalid" }, 400);
  }
  const parsePositiveInt = (raw: string | undefined): number | undefined | "invalid" => {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 ? n : "invalid";
  };
  const limit = parsePositiveInt(c.req.query("limit"));
  if (limit === "invalid") {
    return c.json({ error: "limit must be a positive integer", code: "invalid" }, 400);
  }
  const paginated = rawCursor !== undefined || limit !== undefined;
  const page = listDraftHistoryPage(r.e.id, name, {
    ...(rawCursor !== undefined ? { cursor: rawCursor } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  return c.json({
    history: page.entries,
    ...(paginated || page.hasMore ? { nextCursor: page.nextCursor, hasMore: page.hasMore } : {}),
  });
});

/**
 * Restores a draft revision (`{ rev }`), a Review-filed snapshot (`{ reviewVersion, assetId? }`), or with an empty body
 * the person's newest cut by hand (`handCut`). The cut it replaces is kept as a revision so the restore is undoable.
 * Then post-processing, its render, and Review, unless `render: false` stages the restore for a later `/render`.
 */
editorApp.post("/:id/drafts/:name/restore", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  const b = await body(c).catch(() => ({} as Record<string, unknown>));
  const expected = parseExpectedRev(c, b);
  if (expected.invalid) return c.json({ error: "baseRev / If-Match must be a non-negative revision", code: "invalid" }, 400);
  const render = b.render !== false;
  if (b.rev !== undefined && b.reviewVersion !== undefined) {
    return c.json({ error: "Specify either rev or reviewVersion, not both", code: "invalid" }, 400);
  }
  if (b.reviewVersion !== undefined && (typeof b.reviewVersion !== "number" || !Number.isSafeInteger(b.reviewVersion) || b.reviewVersion < 1)) {
    return c.json({ error: "reviewVersion must be a positive integer", code: "invalid" }, 400);
  }
  if (b.rev !== undefined && (typeof b.rev !== "number" || !Number.isSafeInteger(b.rev) || b.rev < 1)) {
    return c.json({ error: "rev must be a positive integer", code: "invalid" }, 400);
  }
  return withVersionLock(`${r.e.id}:${name}`, async () => {
    const d = readDraft(r.e.id, name);
    if (!d) return notFound(c);
    if (isSymbolicUnmaterialized(d.symbolic)) {
      return c.json({ error: "This version is a symbolic cut — materialize it into tracks first before restoring", code: "SYMBOLIC_DRAFT" }, 409);
    }
    const priorDue = d.due;
    cancelPendingMaterialize(r.e.id, name);
    if (hasBlockingJob(r.e.id, name)) return c.json({ error: "This version is still being made", code: "conflict" }, 409);
    let restoredRev: number | undefined;
    let restoredReviewVersion: number | undefined;
    const revOpts = expected.rev !== undefined ? { expectedRev: expected.rev } : undefined;
    try {
      if (b.reviewVersion !== undefined) {
        const reviewVersion = b.reviewVersion as number;
        const assetId = typeof b.assetId === "string" && b.assetId.trim() ? b.assetId.trim() : readStep(r.e.id, "review")?.[name]?.assetId;
        const target = assetId ? readFiled(r.e.id, assetId, reviewVersion) : null;
        if (!target || target.variant !== name) return notFound(c);
        const targetHasItems = Object.values(target.timeline.tracks).some((tr) => (tr?.items.length ?? 0) > 0);
        if (!targetHasItems && (d.symbolic || existsSync(draftManifestPath(r.e.id, name)))) {
          return c.json({ error: "This Review version is a symbolic cut — materialize it into tracks first before restoring", code: "SYMBOLIC_DRAFT" }, 409);
        }
        if (render && hasLocalSources(target.timeline)) {
          return c.json({ error: "Process and ingest local clips to Media Library before rendering", code: "local_unprocessed" }, 409);
        }
        if (!(await restoreFiledVersion(r.e.id, name, assetId!, reviewVersion, revOpts))) return notFound(c);
        restoredReviewVersion = reviewVersion;
      } else {
        const rev = b.rev !== undefined ? (b.rev as number) : handCut(r.e.id, name, d);
        if (rev === null) return notFound(c);
        const peeked = await readFile(path.join(editDir(r.e.id), "drafts", `${name}.r${rev}.json`), "utf8").then((s) => JSON.parse(s) as Partial<DraftFile>, () => null);
        if (!peeked) return notFound(c);
        if (isSymbolicUnmaterialized(peeked.symbolic)) {
          return c.json({ error: "This revision is a symbolic cut — materialize it into tracks first before restoring", code: "SYMBOLIC_DRAFT" }, 409);
        }
        if (render && hasLocalSources(peeked.timeline)) {
          return c.json({ error: "Process and ingest local clips to Media Library before rendering", code: "local_unprocessed" }, 409);
        }
        if (!(await restoreRevision(r.e.id, name, rev, revOpts))) return notFound(c);
        restoredRev = rev;
      }
    } catch (err) {
      if (err instanceof VersionConflictError) return versionConflict(c, err);
      throw err;
    }
    let restored = readDraft(r.e.id, name);
    if (restored?.timeline) {
      const missing = new Set(
        Object.entries(restored.timeline.sources)
          .filter(([, src]) => {
            if (!src.file) return false;
            const file = safeEditFile(r.e.id, src.file);
            return !file || !existsSync(file);
          })
          .map(([id]) => id),
      );
      if (missing.size) {
        const sources = Object.fromEntries(Object.entries(restored.timeline.sources).filter(([id]) => !missing.has(id)));
        const tracks = Object.fromEntries(
          Object.entries(restored.timeline.tracks)
            .filter(([, tr]) => !!tr)
            .map(([k, tr]) => [k, { ...tr!, items: tr!.items.filter((it) => !missing.has(it.src)) }]),
        ) as Timeline["tracks"];
        const scrubbed = { ...restored, timeline: { ...restored.timeline, sources, tracks } };
        await markDraft(r.e.id, name, scrubbed);
        restored = scrubbed;
      }
      await syncCardsAfterCut(r.e.id, name, restored.timeline, { dropUndrawn: true, reattachFromTimeline: true });
    }
    if (restored && viaTool(c) && b.stage === undefined && restored.due !== priorDue) {
      const { due: _d, ...restWithoutDue } = restored;
      restored = priorDue ? { ...restWithoutDue, due: priorDue } : restWithoutDue;
      await markDraft(r.e.id, name, restored);
    }
    const stageArg: boolean | undefined = typeof b.stage === "boolean" ? b.stage : viaTool(c) ? undefined : false;
    await prepareRenderStaging(r.e.id, name, stageArg, viaTool(c));
    const queued = render && !hasLocalSources(restored?.timeline);
    if (queued) {
      await queueRender(libraryDb(), r.e.workspaceId, r.e.id, name, r.user);
    }
    const newRev = draftRev(r.e.id, name);
    c.header("ETag", `"rev-${newRev}"`);
    return c.json({
      ...viewFor(r),
      restored: true,
      rev: newRev,
      ...(restoredRev !== undefined ? { restoredFromRev: restoredRev } : {}),
      ...(restoredReviewVersion !== undefined ? { reviewVersion: restoredReviewVersion } : {}),
      queued,
      ...(render ? {} : { staged: true }),
    });
  });
});

/**
 * The draft as a new version of the edit (the next free v1…v9), with no AI: its timeline and notes, named "<its name>
 * copy". Post-processing and its preview are made for it, which files it in Review as a video of its own.
 */
editorApp.post("/:id/drafts/:name/duplicate", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  const outcome = await serialFor(r.e.id, async () => {
    const cur = readEdit(r.e.id);
    const d = cur && !cur.trashedAt ? readDraft(cur.id, name) : null;
    if (!cur || !d) return { kind: "missing" as const };
    if (isSymbolicUnmaterialized(d.symbolic)) return { kind: "symbolic" as const };
    const taken = new Set(draftNames(cur.id));
    const to = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `v${n}`).find((n) => !taken.has(n));
    if (!to) return { kind: "conflict" as const };
    const title = cur.marks?.[name]?.label ?? readStep(cur.id, "plan")?.plans.find((p) => p.name === name)?.title ?? name;
    const tl = d.timeline;
    let copiedSymbolic: SymbolicMeta | undefined;
    if (d.symbolic) {
      const srcManifest = draftManifestPath(cur.id, name);
      const dstManifest = draftManifestPath(cur.id, to);
      if (existsSync(srcManifest)) {
        await copyFile(srcManifest, dstManifest);
      }
      copiedSymbolic = {
        ...d.symbolic,
        editId: cur.id,
        variant: to,
        manifestRef: `drafts/${to}.manifest.json`,
        materializing: false,
      };
    }
    await saveDraft(cur.id, to, {
      timeline: { ...tl, name: tl.name?.endsWith(name) ? `${tl.name.slice(0, -name.length)}${to}` : tl.name },
      notes: d.notes,
      ...(copiedSymbolic ? { symbolic: copiedSymbolic } : {}),
    });
    await saveEdit({ ...cur, marks: { ...cur.marks, [to]: { label: `${title} copy`.slice(0, 120) } } });
    if (!hasLocalSources(tl) && !isSymbolicUnmaterialized(copiedSymbolic)) {
      enqueueJob(libraryDb(), cur.workspaceId, `${cur.id}:${to}`, "post", r.user, true, "edit_jobs");
    }
    return { kind: "ok" as const, to };
  });
  if (outcome.kind === "missing") return notFound(c);
  if (outcome.kind === "symbolic") {
    return c.json({ error: "This version is a symbolic cut — materialize it into tracks first before duplicating", code: "SYMBOLIC_DRAFT" }, 409);
  }
  if (outcome.kind === "conflict") return c.json({ error: "An edit has nine versions at most: delete one for good first", code: "conflict" }, 409);
  return c.json({ name: outcome.to }, 201);
});

/**
 * A Media Library clip as the editor lays it on this draft (the bin): its source as the draft would keep it (rate,
 * length, size from the library) and whether it has sound, so a picture with none brings no voice clip. The clip must be
 * in the edit's workspace and seen by the caller; 409 while it isn't probed yet.
 */
editorApp.get("/:id/clips/:clip", async (c) => {
  const r = await load(c, true);
  const clip = c.req.param("clip");
  if (!r || (await editSources(r.user, [clip])) !== r.e.workspaceId) return notFound(c);
  const row = libraryDb().prepare("SELECT a.title, a.kind, v.probe FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(clip) as { title: string; kind: string; probe: string | null } | undefined;
  const probe = row?.probe ? (JSON.parse(row.probe) as ProbeSummary) : null;
  const still = row?.kind === "image" && !!probe && probe.width > 0 && probe.height > 0;
  if (!row || !probe || (!probe.duration && !still)) return c.json({ error: "This clip is not ready yet", code: "conflict" }, 409);
  return c.json({
    source: sourceOf(clip, row.title, probe, row.kind),
    sound: still ? false : mayHaveAudio(probe),
    ...(typeof probe.onsetS === "number" && Number.isFinite(probe.onsetS) ? { onsetS: probe.onsetS } : {}),
    ...(typeof probe.activeRmsDbfs === "number" && Number.isFinite(probe.activeRmsDbfs) ? { activeRmsDbfs: probe.activeRmsDbfs } : {}),
    ...(typeof probe.peakDbfs === "number" && Number.isFinite(probe.peakDbfs) ? { peakDbfs: probe.peakDbfs } : {}),
  });
});

/** Transcript words for library sources in this edit's workspace (used by nle_state and nle_run live word projection). */
editorApp.get("/:id/words", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const raw = (c.req.query("sources") ?? "").split(",").map((s) => s.trim()).filter((s) => s && !s.startsWith("local_"));
  const ids = [...new Set(raw)].slice(0, 50);
  const db = libraryDb();
  const words: Record<string, TimedWord[]> = {};
  for (const id of ids) {
    if ((await editSources(r.user, [id])) !== r.e.workspaceId) continue;
    const found = wordsOf(db, id);
    if (found?.length) words[id] = found;
  }
  return c.json({ words });
});

/** The editor's sources' sound for Normalize and Lower Under Voice (sound.ts): `sources` are library version ids. */
editorApp.post("/sound", async (c) => {
  const b = await body(c);
  const ids = Array.isArray(b.sources) ? b.sources.filter((x): x is string => typeof x === "string" && !x.startsWith("local_")) : [];
  if (!ids.length) return c.json({ error: "sources is a list of clip ids", code: "invalid" }, 400);
  return c.json(await (await import("./sound")).soundOf(c.get("user").username, ids));
});

/** A version's newest preview: its Review version's video (the phone plays this). A deleted version has none. */
editorApp.get("/:id/drafts/:name/preview", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  const p = r && !r.e.marks?.[name]?.trashedAt && readStep(r.e.id, "review")?.[name];
  return p ? c.redirect(`/api/review/assets/${encodeURIComponent(p.assetId)}/v/${p.n}/play`) : notFound(c);
});

/** Idempotently triggers Pass-2 materialization for a symbolic draft: 200 ready when already materialized, 202 running when queued/running. */
editorApp.post("/:id/drafts/:name/materialize", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  const res = await enqueueMaterialize(r.e, name, r.user);
  if (!res) return notFound(c);
  if (res.status === "ready") return c.json(res, 200);
  wakeEditorWorkers();
  return c.json(res, 202);
});

/** Current materialization status for a draft (`unmaterialized` | `running` | `ready` | `failed`). */
editorApp.get("/:id/drafts/:name/materialize/status", async (c) => {
  const r = await load(c);
  const name = c.req.param("name");
  const d = r && readDraft(r.e.id, name);
  if (!r || !d) return notFound(c);
  return c.json(getMaterializeStatus(r.e.id, name));
});

const CLOSED_GENERATORS = new Set<ClosedGenerator>([
  "closed_pipeline",
  "unified_canvas",
  "render_sandbox",
  "animator",
  "plan_render",
  "external_closed",
]);
const SYMBOL_KINDS = new Set<ClosedSymbol["kind"]>([
  "scene",
  "cut",
  "broll",
  "graphic",
  "effect",
  "voice",
  "music",
  "sfx",
]);

/**
 * Emits and persists a lightweight symbolic `ClosedManifest` for a closed-rendered draft,
 * marks `draft.symbolic = { generator, materialized: false, ... }`, and updates Review's symbolic map if filed.
 */
editorApp.post("/:id/drafts/:name/symbolic-map", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  const b = await body(c);
  const rawGen = typeof b.generator === "string" && b.generator.trim() ? b.generator.trim() : "external_closed";
  if (!CLOSED_GENERATORS.has(rawGen as ClosedGenerator)) {
    return c.json({ error: `generator must be one of ${[...CLOSED_GENERATORS].join(", ")}`, code: "invalid" }, 400);
  }
  const generator = rawGen as ClosedGenerator;

  let declaredSymbols: ClosedSymbol[] | undefined;
  if (b.symbols !== undefined) {
    if (!Array.isArray(b.symbols)) return c.json({ error: "symbols must be an array", code: "invalid" }, 400);
    if (b.symbols.length > 500) return c.json({ error: "symbols may contain at most 500 entries", code: "invalid" }, 400);
    declaredSymbols = [];
    for (let i = 0; i < b.symbols.length; i++) {
      const s = b.symbols[i] as Record<string, unknown> | null;
      if (!s || typeof s !== "object") return c.json({ error: `symbols[${i}] must be an object`, code: "invalid" }, 400);
      if (typeof s.kind !== "string" || !SYMBOL_KINDS.has(s.kind as ClosedSymbol["kind"])) {
        return c.json({ error: `symbols[${i}].kind is invalid`, code: "invalid" }, 400);
      }
      if (typeof s.track !== "string" || !s.track.trim()) {
        return c.json({ error: `symbols[${i}].track must be a track id (e.g. V1, V2, A1, A3)`, code: "invalid" }, 400);
      }
      if (typeof s.startFrame !== "number" || !Number.isFinite(s.startFrame) || s.startFrame < 0) {
        return c.json({ error: `symbols[${i}].startFrame must be a non-negative number`, code: "invalid" }, 400);
      }
      if (typeof s.durationFrames !== "number" || !Number.isFinite(s.durationFrames) || s.durationFrames <= 0) {
        return c.json({ error: `symbols[${i}].durationFrames must be a positive number`, code: "invalid" }, 400);
      }
      let cleanMeta: Record<string, unknown> | undefined;
      if (s.meta && typeof s.meta === "object" && !Array.isArray(s.meta)) {
        const rawMeta = { ...(s.meta as Record<string, unknown>) };
        if ("zoom" in rawMeta) {
          if (typeof rawMeta.zoom === "number" && Number.isFinite(rawMeta.zoom) && rawMeta.zoom > 0) {
            rawMeta.zoom = Math.min(20, rawMeta.zoom);
          } else {
            delete rawMeta.zoom;
          }
        }
        if ("pan" in rawMeta && (typeof rawMeta.pan !== "number" || !Number.isFinite(rawMeta.pan))) {
          delete rawMeta.pan;
        }
        if ("tilt" in rawMeta && (typeof rawMeta.tilt !== "number" || !Number.isFinite(rawMeta.tilt))) {
          delete rawMeta.tilt;
        }
        if ("focus" in rawMeta) {
          const f = rawMeta.focus;
          if (
            f &&
            typeof f === "object" &&
            !Array.isArray(f) &&
            typeof (f as Record<string, unknown>).x === "number" &&
            Number.isFinite((f as Record<string, unknown>).x) &&
            typeof (f as Record<string, unknown>).y === "number" &&
            Number.isFinite((f as Record<string, unknown>).y)
          ) {
            rawMeta.focus = {
              x: Math.max(0, Math.min(1, (f as Record<string, unknown>).x as number)),
              y: Math.max(0, Math.min(1, (f as Record<string, unknown>).y as number)),
            };
          } else {
            delete rawMeta.focus;
          }
        }
        cleanMeta = rawMeta;
      }
      declaredSymbols.push({
        id: typeof s.id === "string" ? s.id.trim() : "",
        kind: s.kind as ClosedSymbol["kind"],
        track: s.track.trim(),
        label: typeof s.label === "string" && s.label.trim() ? s.label.trim().slice(0, 200) : s.kind,
        startFrame: Math.round(s.startFrame),
        durationFrames: Math.max(1, Math.round(s.durationFrames)),
        ...(s.requiresBake === true ? { requiresBake: true } : {}),
        ...(typeof s.src === "string" && s.src.trim() ? { src: s.src.trim() } : {}),
        ...(typeof s.inSec === "number" && Number.isFinite(s.inSec) && s.inSec >= 0 ? { inSec: s.inSec } : {}),
        ...(typeof s.gainDb === "number" && Number.isFinite(s.gainDb) ? { gainDb: s.gainDb } : {}),
        ...(cleanMeta ? { meta: cleanMeta } : {}),
      });
    }
  }

  let markers: Array<{ frame: number; label: string; color?: string }> | undefined;
  if (b.markers !== undefined) {
    if (!Array.isArray(b.markers)) return c.json({ error: "markers must be an array", code: "invalid" }, 400);
    markers = b.markers
      .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
      .filter((m) => typeof m.frame === "number" && Number.isFinite(m.frame) && typeof m.label === "string" && m.label.trim().length > 0)
      .map((m) => ({
        frame: Math.max(0, Math.round(m.frame as number)),
        label: (m.label as string).trim().slice(0, 120),
        ...(typeof m.color === "string" && m.color.trim() ? { color: m.color.trim().slice(0, 32) } : {}),
      }));
  }

  return withVersionLock(`${r.e.id}:${name}`, async () => {
    let d = readDraft(r.e.id, name);
    const rawMaster = typeof b.masterPath === "string" ? b.masterPath.trim() : "";
    const wantFileToReview = b.fileToReview === true || b.file_to_review === true;
    if (!d && !rawMaster) return notFound(c);

    if (declaredSymbols?.length) {
      const srcIds = [
        ...new Set(
          declaredSymbols
            .map((s) => s.src)
            .filter((id): id is string => typeof id === "string" && id.length > 0 && !d?.timeline.sources[id]?.file),
        ),
      ];
      if (srcIds.length > 0) {
        const allSrcIds = [...new Set([...r.e.sources, ...srcIds])];
        if ((await editSources(r.user, allSrcIds)) !== r.e.workspaceId) {
          return c.json({ error: "One or more symbol sources do not belong to this workspace", code: "forbidden" }, 403);
        }
      }
    }
    cancelPendingMaterialize(r.e.id, name);

    const endFrames = d ? Math.max(0, ...Object.values(d.timeline.tracks).flatMap((tr) => tr?.items.map((i) => i.rec + i.len) ?? [])) : 0;
    const fps = typeof b.fps === "number" && Number.isFinite(b.fps) && b.fps > 0 ? b.fps : d?.timeline.fps || 30;
    const width = typeof b.width === "number" && Number.isFinite(b.width) && b.width > 0 ? Math.round(b.width) : d?.timeline.width || 1080;
    const height = typeof b.height === "number" && Number.isFinite(b.height) && b.height > 0 ? Math.round(b.height) : d?.timeline.height || 1920;
    const durationFrames =
      typeof b.durationFrames === "number" && Number.isFinite(b.durationFrames) && b.durationFrames > 0
        ? Math.round(b.durationFrames)
        : Math.max(1, endFrames, ...(declaredSymbols ?? []).map((s) => s.startFrame + s.durationFrames));
    const recipeRef =
      typeof b.recipeRef === "string" && b.recipeRef.trim() ? b.recipeRef.trim().slice(0, 260) : `drafts/${name}.json`;

    const dest = previewFile(r.e.id, name);
    const localMaster = serverKind() === "mac" && path.isAbsolute(rawMaster);
    let mp4Path: string | undefined;
    if (rawMaster) {
      try {
        mp4Path = localMaster ? path.resolve(rawMaster) : safeEditFile(r.e.id, rawMaster);
      } catch {
        return c.json({ error: "Invalid masterPath", code: "invalid" }, 400);
      }
      if (!(await stat(mp4Path).catch(() => null))?.isFile())
        return c.json({ error: "masterPath does not exist on disk", code: "invalid" }, 400);
    } else if (existsSync(dest)) mp4Path = dest;

    let probedMaster: ProbeSummary | null = null;
    if (mp4Path) {
      const checkReplays = wantFileToReview && !(typeof b.reviewedReplays === "string" && b.reviewedReplays.trim());
      if (wantFileToReview && !(serverWorks(r.e.workspaceId, r.user) && serverWeight(r.user) > 0)) {
        return c.json({ ok: false, filed: false, note: "Video work runs on your computer. Run render_check there and send the checked master to Review with use_file." });
      }
      probedMaster = await probeMedia(mp4Path).catch(() => null);
      // Review reads the variant's preview. Check the actual file it will receive and keep any previous preview on failure.
      const copy = mp4Path !== dest && (localMaster || wantFileToReview);
      const candidate = copy ? `${dest}.tmp-${process.pid}-${Date.now()}.mp4` : mp4Path;
      try {
        if (copy) {
          await mkdir(path.dirname(dest), { recursive: true });
          await copyFile(mp4Path, candidate);
          await keepUpright(candidate).catch(() => false);
        }
        if (localMaster || wantFileToReview) {
          if (!probedMaster?.vcodec) return c.json({ error: "masterPath is not a readable video file", code: "invalid" }, 400);
          const qc = await checkRender(candidate, {
            duration: Math.max(0.2, probedMaster.duration || 0.2),
            sound: Boolean(probedMaster.acodec),
            ...(probedMaster.width && probedMaster.height ? { width: probedMaster.width, height: probedMaster.height } : {}),
            rejectBlack: true,
          });
          if (!qc.ok) return c.json({ error: `Render check failed: ${qc.why}`, code: "invalid" }, 400);
        }
        if (checkReplays) {
          const pictures = await checkPictures(candidate);
          if (pictures.matches.length) {
            return c.json({ ok: false, filed: false, pictures,
              note: "Possible repeated footage. Compare the listed times with sound. Repair filler or give the reason for intentional repeats in reviewed_replays and file again." });
          }
        }
        if (copy) {
          await rename(candidate, dest);
          mp4Path = dest;
        }
      } finally {
        if (copy) await rm(candidate, { force: true });
      }
    }

    const finalFps = probedMaster?.fps && probedMaster.fps > 0 && typeof b.fps !== "number" ? probedMaster.fps : fps;
    const finalW = probedMaster?.width && typeof b.width !== "number" ? probedMaster.width : width;
    const finalH = probedMaster?.height && typeof b.height !== "number" ? probedMaster.height : height;
    const finalFrames =
      typeof b.durationFrames === "number" && Number.isFinite(b.durationFrames) && b.durationFrames > 0
        ? Math.round(b.durationFrames)
        : probedMaster?.duration && probedMaster.duration > 0
          ? Math.max(1, Math.round(probedMaster.duration * finalFps))
          : durationFrames;

    const draftFile: DraftFile = d ?? {
      timeline: { name: r.e.name, fps: finalFps, width: finalW, height: finalH, sources: {}, tracks: emptyTracks(), markers: [] },
      notes: [],
    };
    if (!d) await saveDraft(r.e.id, name, draftFile);

    const manifest = await buildClosedManifest({
      ...(mp4Path ? { mp4Path } : {}),
      fps: finalFps,
      width: finalW,
      height: finalH,
      durationFrames: finalFrames,
      generator,
      recipeRef,
      ...(declaredSymbols ? { declaredSymbols } : {}),
      ...(markers?.length ? { markers } : {}),
      detectCuts: b.detectCuts !== false,
    });

    await writeClosedManifest(draftManifestPath(r.e.id, name), manifest);
    const symbolic: SymbolicMeta = {
      generator,
      materialized: false,
      manifestRef: `drafts/${name}.manifest.json`,
      editId: r.e.id,
      variant: name,
      materializing: false,
    };
    const updatedTimeline: Timeline = { ...draftFile.timeline, fps: finalFps, width: finalW, height: finalH };
    await markDraft(r.e.id, name, { ...draftFile, timeline: updatedTimeline, symbolic });

    if (wantFileToReview && mp4Path) {
      await fileInReview(r.e, name, updatedTimeline, [], r.user);
    }

    const rev = readStep(r.e.id, "review")?.[name];
    if (rev) {
      const spoken = wordsFor(updatedTimeline);
      const baseView = draftView(updatedTimeline, spoken);
      await fileSymbolicReviewMap({
        assetId: rev.assetId,
        versionN: rev.n,
        manifest,
        editId: r.e.id,
        variant: name,
        materialized: false,
        words: baseView.words,
      });
    }

    return c.json({
      ok: true,
      editId: r.e.id,
      variant: name,
      symbolic,
      manifestRef: symbolic.manifestRef,
      symbolCount: manifest.symbols.length,
      durationFrames: manifest.durationFrames,
      ...(rev ? { review: rev } : {}),
    });
  });
});

/**
 * Atomic multi-track timeline branching: slices one or more ordered (possibly non-contiguous or reordered)
 * ranges from a parent draft across all V1..V9 & A1..A9 tracks, preserves raw uncropped sources and EDJ v2
 * keyframes, optionally reframes to a new canvas size, and saves as a new draft version or standalone edit.
 */
editorApp.post("/:id/branch", async (c) => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const bad = (error: string) => c.json({ error, code: "invalid" }, 400);
  const b = (await c.req.json().catch(() => null)) as {
    version?: unknown;
    from_version?: unknown;
    ranges?: unknown;
    width?: unknown;
    height?: unknown;
    fps?: unknown;
    reframe?: unknown;
    tracks?: unknown;
    target_edit?: unknown;
    target_version?: unknown;
    title?: unknown;
    render?: unknown;
    stage?: unknown;
  } | null;
  if (!b || typeof b !== "object") return bad("Invalid request body");

  const fromVersion =
    (typeof b.version === "string" && b.version.trim()) ||
    (typeof b.from_version === "string" && b.from_version.trim()) ||
    newestDraft(r.e.id, draftNames(r.e.id)) ||
    "v1";
  if (!DRAFT.test(fromVersion)) return bad(`Invalid source version name: ${fromVersion}`);
  const parentDraft = readDraft(r.e.id, fromVersion);
  if (!parentDraft) return c.json({ error: `Draft ${fromVersion} not found`, code: "not_found" }, 404);

  if (!Array.isArray(b.ranges) || !b.ranges.length) {
    return bad("Give ranges: a non-empty array of { start_s, end_s } objects.");
  }
  const ranges: BranchRange[] = [];
  for (let i = 0; i < b.ranges.length; i++) {
    const raw = b.ranges[i] as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") return bad(`Invalid ranges[${i}]`);
    const start_s = Number(raw.start_s ?? raw.startS ?? raw.from ?? raw.from_s);
    const end_s = Number(raw.end_s ?? raw.endS ?? raw.to ?? raw.to_s);
    if (!Number.isFinite(start_s) || !Number.isFinite(end_s) || start_s < 0 || end_s <= start_s) {
      return bad(`Invalid ranges[${i}]: expected 0 <= start_s < end_s`);
    }
    ranges.push({ start_s, end_s });
  }

  const reframeRaw = typeof b.reframe === "string" ? b.reframe.trim() : "";
  if (reframeRaw && reframeRaw !== "keep" && reframeRaw !== "cover") {
    return bad("reframe must be 'keep' or 'cover'");
  }
  const tracks = Array.isArray(b.tracks)
    ? b.tracks.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
    : undefined;
  const title = typeof b.title === "string" ? b.title.trim().slice(0, 120) : undefined;

  let branched: ReturnType<typeof branchTimeline>;
  try {
    branched = branchTimeline(parentDraft.timeline, {
      ranges,
      ...(typeof b.width === "number" && Number.isFinite(b.width) ? { width: b.width } : {}),
      ...(typeof b.height === "number" && Number.isFinite(b.height) ? { height: b.height } : {}),
      ...(typeof b.fps === "number" && Number.isFinite(b.fps) ? { fps: b.fps } : {}),
      ...(reframeRaw ? { reframe: reframeRaw as BranchReframeMode } : {}),
      ...(tracks?.length ? { tracks } : {}),
      ...(title ? { title } : {}),
      ...(r.e.eyeline ? { eyeline: r.e.eyeline } : {}),
    });
  } catch (err) {
    return bad(err instanceof Error ? err.message : String(err));
  }

  const libSources = [
    ...new Set(
      Object.entries(branched.timeline.sources)
        .map(([id, s]) => s.versionId || id)
        .filter((id) => !id.startsWith("local_") && !id.startsWith("sandbox_")),
    ),
  ];

  const targetEditRaw = typeof b.target_edit === "string" ? b.target_edit.trim() : "";
  let targetEdit: EditMeta = r.e;
  let createdNewEdit = false;

  if (targetEditRaw === "new") {
    const newName = title || `${r.e.name} (short)`;
    const created = libSources.length
      ? await createEdit(r.user, { name: newName, brief: r.e.brief, sources: libSources, mode: "direct" }, viaTool(c), r.e.projectId)
      : await createEdit(r.user, { name: newName, brief: r.e.brief, mode: "direct" }, viaTool(c), r.e.projectId, r.e.workspaceId);
    if (!created) return bad("Could not create target edit for branch");
    targetEdit = created;
    createdNewEdit = true;
  } else if (targetEditRaw && targetEditRaw !== r.e.id) {
    const other = readEdit(targetEditRaw);
    const otherRole = await editRole(r.user, other);
    if (!other || !otherRole || !(await seesEdit(r.user, other))) return notFound(c);
    if (other.workspaceId !== r.e.workspaceId || (other.projectId ?? "") !== (r.e.projectId ?? "")) {
      return bad("Target edit must be in the same workspace");
    }
    const { perms } = await editWorkspacePerms(r.user, other);
    const userObj = safeUser(c.get("user"));
    if (!mayUse(userObj, "editor", perms)) return c.json(TOOL_OFF, 403);
    if (!mayChange(userObj, "editor", perms)) return c.json(READ_ONLY_ERR, 403);
    targetEdit = other;
  }

  const targetVersionRaw = typeof b.target_version === "string" ? b.target_version.trim() : "";
  if (targetVersionRaw && !DRAFT.test(targetVersionRaw)) return bad(`Invalid target_version: ${targetVersionRaw}`);

  const render = b.render === true;
  const stageArg: boolean | undefined = typeof b.stage === "boolean" ? b.stage : undefined;

  return serialFor(targetEdit.id, async () => {
    let targetVersion = targetVersionRaw;
    if (!targetVersion) {
      if (createdNewEdit) {
        targetVersion = "v1";
      } else {
        const existing = new Set(draftNames(targetEdit.id));
        for (let n = 1; n <= 99; n++) {
          const candidate = `s${n}`;
          if (!existing.has(candidate)) {
            targetVersion = candidate;
            break;
          }
        }
        if (!targetVersion) return bad("All s1..s99 branch slots are used; specify target_version explicitly.");
      }
    }
    const prev = readDraft(targetEdit.id, targetVersion);
    const by = viaTool(c) ? AI_NOTE : HAND_NOTE;
    const note = `${by} branched from ${r.e.id === targetEdit.id ? fromVersion : `${r.e.id}:${fromVersion}`} (${branched.summary})`;
    await saveDraft(targetEdit.id, targetVersion, {
      timeline: branched.timeline,
      notes: [...(prev?.notes ?? []).slice(-4), note],
    });
    if (libSources.length) {
      const latest = readEdit(targetEdit.id);
      if (latest) {
        const merged = [...new Set([...latest.sources, ...libSources])].slice(0, MAX_SOURCES);
        if (merged.length !== latest.sources.length) {
          await saveEdit({ ...latest, sources: merged });
        }
      }
    }
    const queued = render && !hasLocalSources(branched.timeline);
    const stage = queued && await prepareRenderStaging(targetEdit.id, targetVersion, stageArg, viaTool(c));
    if (queued) {
      await queueRender(libraryDb(), targetEdit.workspaceId, targetEdit.id, targetVersion, r.user);
    }
    const rev = draftRev(targetEdit.id, targetVersion);
    c.header("ETag", `"rev-${rev}"`);
    return c.json({
      ok: true,
      id: targetEdit.id,
      editId: targetEdit.id,
      name: targetEdit.name,
      draft: targetVersion,
      version: targetVersion,
      fromEditId: r.e.id,
      fromVersion,
      createdEdit: createdNewEdit,
      width: branched.timeline.width,
      height: branched.timeline.height,
      fps: branched.timeline.fps,
      durationS: branched.durationS,
      clipCount: branched.clipCount,
      tracks: branched.tracks,
      reframe: branched.reframe,
      summary: branched.summary,
      rev,
      ...(render ? {} : { staged: true }),
      ...(stage ? { stage: true } : {}),
    });
  });
});

/** Materializes `<editDir>/pack/` (brief, footage with local paths, full transcripts, Review notes, progress.md, rejected.md). */
editorApp.get("/:id/pack", async (c) => {
  const r = await load(c);
  if (!r) return notFound(c);
  const variant = c.req.query("variant") || undefined;
  const transcript = c.req.query("transcript") || undefined;
  const pack = buildEditPack(r.e.id, variant, { compareDrafts: !transcript });
  if (!pack) return notFound(c);
  if (serverKind() === "mac") return c.json(pack);
  // a server's disk is not the caller's: the pack's content is the answer, not the paths of its files
  const content = packContent(pack, r.user, transcript);
  return content ? c.json(content) : notFound(c);
});

/** Independent fresh-context L2 Evaluator for a rendered cut (preview or local master path). */
editorApp.post("/:id/evaluate", async (c) => {
  const r = await load(c);
  if (!r) return notFound(c);
  const b = (await c.req.json().catch(() => null)) as {
    version?: unknown;
    path?: unknown;
    timestamps?: unknown;
    maxFrames?: unknown;
    maxRounds?: unknown;
  } | null;
  let videoPath = "";
  const rawPath = typeof b?.path === "string" ? b.path.trim() : "";
  if (rawPath) {
    if (serverKind() === "mac" && path.isAbsolute(rawPath)) {
      videoPath = path.resolve(rawPath);
    } else {
      try {
        videoPath = safeEditFile(r.e.id, rawPath);
      } catch {
        return c.json({ error: "Invalid video path", code: "invalid" }, 400);
      }
    }
  } else {
    const variant = typeof b?.version === "string" && b.version.trim() ? b.version.trim() : newestDraft(r.e.id);
    const draft = variant && readDraft(r.e.id, variant);
    if (!variant || !draft) return notFound(c);
    const current = await currentPreview(r.e.id, variant, draft.timeline).catch(() => null);
    if (!current) return c.json({ error: "Render the current draft before evaluating it.", code: "invalid" }, 400);
    videoPath = current;
  }
  if (!existsSync(videoPath)) return c.json({ error: "Rendered video file not found", code: "not_found" }, 404);
  const timestamps = Array.isArray(b?.timestamps) ? b.timestamps.map(Number).filter((n) => Number.isFinite(n) && n >= 0) : undefined;
  const maxFrames = typeof b?.maxFrames === "number" && Number.isFinite(b.maxFrames) ? b.maxFrames : undefined;
  const maxRounds = typeof b?.maxRounds === "number" && Number.isFinite(b.maxRounds) ? b.maxRounds : undefined;
  try {
    const out = await evaluateRender({
      actor: r.user,
      editId: r.e.id,
      videoPath,
      ...(timestamps?.length ? { timestamps } : {}),
      ...(maxFrames !== undefined ? { maxFrames } : {}),
      ...(maxRounds !== undefined ? { maxRounds } : {}),
    });
    return c.json({
      editId: r.e.id,
      pass: out.verdict.pass,
      exit: out.exit,
      round: out.round,
      scores: out.verdict.scores,
      findings: out.verdict.findings,
      summary: out.verdict.summary,
      qc: { ok: out.qc.ok, issues: out.qc.issues, video: out.qc.video, audio: out.qc.audio },
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err), code: "failed" }, 500);
  }
});

/**
 * Deterministic video + audio QC check:
 * - For server-owned edit renders (`edit` + optional `version`), works on any server (Mac or team server) after
 *   authorizing access to the edit, automatically supplying timeline speech spans & words for speech-vs-bed and script coverage.
 * - For raw local file paths (`path`), restricted strictly to This Mac (`serverKind() === "mac"`).
 */
editorApp.post("/render-check", async (c) => {
  const user = c.get("user");
  if (!user || user.role === "visitor" || user.viewOnly) return c.json({ error: "Forbidden", code: "forbidden" }, 403);
  const b = (await c.req.json().catch(() => null)) as {
    path?: unknown;
    edit?: unknown;
    version?: unknown;
    expectAudio?: unknown;
    artifact?: unknown;
    framesOnly?: unknown;
    summaryOnly?: unknown;
    timestamps?: unknown;
    frameWidth?: unknown;
    expectedScript?: unknown;
    blackMinS?: unknown;
    freezeMinS?: unknown;
  } | null;
  const rawPath = typeof b?.path === "string" ? b.path.trim() : "";
  const rawEdit = typeof b?.edit === "string" ? b.edit.trim() : "";
  const timestamps = Array.isArray(b?.timestamps) ? b.timestamps.map(Number).filter((n) => Number.isFinite(n) && n >= 0) : undefined;
  const frameWidth = typeof b?.frameWidth === "number" && Number.isFinite(b.frameWidth) ? b.frameWidth : undefined;
  const blackMinS = typeof b?.blackMinS === "number" && Number.isFinite(b.blackMinS) ? b.blackMinS : undefined;
  const freezeMinS = typeof b?.freezeMinS === "number" && Number.isFinite(b.freezeMinS) ? b.freezeMinS : undefined;
  const expectedScript = typeof b?.expectedScript === "string" && b.expectedScript.trim() ? b.expectedScript.trim() : undefined;

  if (rawEdit && !rawPath) {
    const userObj = safeUser(user);
    const e = readEdit(rawEdit);
    const role = await editRole(userObj.username, e);
    if (!e || !role || !(await seesEdit(userObj.username, e))) return notFound(c);
    const { perms } = await editWorkspacePerms(userObj.username, e);
    if (!mayUse(userObj, "editor", perms)) return c.json(TOOL_OFF, 403);
    const reqVersion = typeof b?.version === "string" ? b.version.trim() : "";
    const variant = reqVersion || newestDraft(e.id);
    const draft = variant ? readDraft(e.id, variant) : null;
    if (!variant || !draft) return c.json({ error: "Draft not found for this edit", code: "not_found" }, 404);
    if (b?.artifact !== undefined) {
      if (typeof b.artifact !== "string" || !mayChange(userObj, "editor", perms)) return notFound(c);
      const { rangeStatus, checkRange } = await import("./range-preview");
      const info = await rangeStatus(e.id, variant, b.artifact);
      if (!info) return notFound(c);
      if (!("coverage" in info)) return c.json({ ...info, checked: false });
      const { in_s, out_s } = info.coverage;
      const speech = !b.framesOnly && info.revision === (draft.rev ?? 0) ? timelineSpeechInfo(draft.timeline) : undefined;
      const result = await checkRange(userObj.username, e, info, {
        version: variant, expectAudio: typeof b.expectAudio === "boolean" ? b.expectAudio : undefined,
        timestamps, frameWidth, blackMinS, freezeMinS, expectedScript,
        actualWords: speech?.words.filter(w => w.at < out_s && w.end > in_s),
        speechSpans: speech?.speechSpans.filter(([a, b]) => a < out_s && b > in_s)
          .map(([a, b]) => [Math.max(0, a - in_s), Math.min(b, out_s) - in_s]),
      }, b.framesOnly === true);
      return c.json(result);
    }
    const resolved = await currentPreview(e.id, variant, draft.timeline).catch(() => null);
    if (!resolved) {
      return c.json({ error: `No matching render for the current draft of ${variant}. Run editor_render first.`, code: "invalid" }, 400);
    }
    const { words, speechSpans, edges } = timelineSpeechInfo(draft.timeline);
    try {
      const identity = await renderIdentity(resolved).catch(() => null);
      const result = await runRenderCheck(resolved, {
        version: variant,
        ...(typeof b?.expectAudio === "boolean" ? { expectAudio: b.expectAudio } : {}),
        ...(timestamps?.length ? { timestamps } : {}),
        ...(frameWidth !== undefined ? { frameWidth } : {}),
        ...(blackMinS !== undefined ? { blackMinS } : {}),
        ...(freezeMinS !== undefined ? { freezeMinS } : {}),
        ...(speechSpans.length ? { speechSpans } : {}),
        ...(expectedScript ? { expectedScript, actualWords: words } : {}),
      });
      const evidence = checkSummary(draft.rev ?? 0, result);
      const saved = !!identity && mayChange(userObj, "editor", perms) &&
        await recordCheck(e.id, variant, resolved, identity, evidence).catch(err => {
          console.warn("[editor] Could not save render checks", err);
          return false;
        });
      if (b?.summaryOnly === true) return c.json({ evidence: { ...evidence, current: saved }, saved });
      if (serverKind() !== "mac") {
        const { path: _path, ...safe } = result;
        return c.json({ ...safe, saved, speechEdges: edges });
      }
      return c.json({ ...result, saved, speechEdges: edges });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err), code: "invalid" }, 400);
    }
  }

  if (serverKind() !== "mac") return c.json({ error: "render_check on local paths is only available on This Mac", code: "forbidden" }, 403);
  if (!rawPath || !path.isAbsolute(rawPath)) return c.json({ error: "Give an absolute local file path (or edit + version)", code: "invalid" }, 400);
  try {
    const result = await runRenderCheck(rawPath, {
      ...(typeof b?.expectAudio === "boolean" ? { expectAudio: b.expectAudio } : {}),
      ...(timestamps?.length ? { timestamps } : {}),
      ...(frameWidth !== undefined ? { frameWidth } : {}),
      ...(blackMinS !== undefined ? { blackMinS } : {}),
      ...(freezeMinS !== undefined ? { freezeMinS } : {}),
    });
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err), code: "invalid" }, 400);
  }
});

/** Authenticated Range-aware serving of materialized baked layer clips (`baked/<variant>/<file>`). */
editorApp.get("/:id/baked/:variant/:file", async (c) => {
  const r = await load(c);
  if (!r) return notFound(c);
  const { variant, file } = c.req.param();
  if (!DRAFT.test(variant) || !/^[a-zA-Z0-9._-]+\.(mp4|webm|wav)$/.test(file)) {
    return notFound(c);
  }
  let absPath: string;
  try {
    absPath = safeEditFile(r.e.id, `baked/${variant}/${file}`);
  } catch {
    return notFound(c);
  }
  const type = file.endsWith(".webm") ? "video/webm" : file.endsWith(".wav") ? "audio/wav" : "video/mp4";
  return serveEditMedia(c, absPath, type);
});

async function serveEditMedia(c: C, absPath: string, contentType: string) {
  const info = await stat(absPath).catch(() => null);
  if (!info?.isFile()) return notFound(c);
  const size = info.size;
  const baseHeaders: Record<string, string> = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };
  const range = c.req.header("range");
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (!m[1] && !m[2]) || size === 0) {
      return new Response(null, { status: 416, headers: { ...baseHeaders, "Content-Range": `bytes */${size}` } });
    }
    let start: number;
    let end: number;
    if (!m[1]) {
      const suffix = parseInt(m[2]!, 10);
      if (!(suffix > 0)) return new Response(null, { status: 416, headers: { ...baseHeaders, "Content-Range": `bytes */${size}` } });
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1;
    }
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { ...baseHeaders, "Content-Range": `bytes */${size}` } });
    }
    const stream = Readable.toWeb(createReadStream(absPath, { start, end })) as unknown as ReadableStream;
    return new Response(stream, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": String(end - start + 1),
      },
    });
  }
  const stream = size === 0 ? new Uint8Array(0) : (Readable.toWeb(createReadStream(absPath)) as unknown as ReadableStream);
  return new Response(stream, {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Length": String(size),
    },
  });
}

/**
 * A version's draft with its checks, run against the edit's other drafts as they are now; `view`, the draft as an editable
 * timeline (what /cut's edits name without a Review version), and `filed`, the Review version that is exactly this draft.
 */
editorApp.get("/:id/drafts/:name/insight", async c => {
  const r = await load(c, true);
  const value = r && await insight(r.e, c.req.param("name"), r.user);
  return value ? c.json(value) : notFound(c);
});

editorApp.put("/:id/editing-preferences", async c => {
  const r = await load(c, true);
  if (!r) return notFound(c);
  const b = await c.req.json().catch(() => null);
  if (typeof b?.text !== "string" || typeof b.before !== "string") return c.json({ error: "Expected editing notes" }, 400);
  const ok = await savePreferences(r.e.id, r.user, b.before, b.text);
  return ok ? c.json({ saved: true }) : c.json({ error: "These notes changed elsewhere. Reopen the panel to see them." }, 409);
});

editorApp.get("/:id/drafts/:name", async (c) => {
  const r = await load(c);
  const name = c.req.param("name");
  const d = r && readDraft(r.e.id, name);
  if (!r || !d) return notFound(c);
  const others = Object.fromEntries(
    draftNames(r.e.id)
      .filter((n) => n !== name)
      .flatMap((n) => {
        const o = readDraft(r.e.id, n);
        return o ? [[n, o.timeline]] : [];
      }),
  );
  // Strip transient Mac cache paths for all users and author localPath for other workspace members.
  const timeline = redactLocalPaths(d.timeline, r.user === ownerOf(r.e));
  const spoken = wordsFor(d.timeline);
  const size = previewSize(d.timeline);
  const endFrames = Math.max(0, ...Object.values(d.timeline.tracks).flatMap((tr) => tr?.items.map((i) => i.rec + i.len) ?? []));
  const policy = resolveEditPolicy(r.e, {
    plan: Boolean(d.timeline.plan),
    portrait: d.timeline.height > d.timeline.width,
    ...(d.timeline.fps > 0 && endFrames > 0 ? { totalSourceDurationS: endFrames / d.timeline.fps } : {}),
  });
  const rhythm = rhythmReport(d.timeline, spoken, policy).summary;
  const rev = d.rev ?? 0;
  c.header("ETag", `"rev-${rev}"`);
  const filedRaw = filedAs(r.e.id, name, d.timeline);
  const filed = filedRaw ? enrichPreview(filedRaw, r.user, ownerOf(r.e)) : null;
  return c.json({ ...d, rev, timeline, size, rhythm, qa: qaOf(d.timeline, others, policy), exportGaps: exportGaps(d.timeline, !!(await gradeOf(ownerOf(r.e), r.e.bundle))), view: draftView(d.timeline, spoken), filed, renders: rendersOf(d.timeline), handCut: handCut(r.e.id, name, d), faces: facesOf(d.timeline) });
});

/**
 * The draft for the user's own editor: OTIO, FCPXML, FCP 7 XML (`xml`, Premiere), CMX3600 EDL (`edl`, the speaker's
 * track), renewable download/path manifest (`manifest`), or all of them in a zip with a README and bundled cards/post clips.
 */
editorApp.get("/:id/drafts/:name/export", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  const d = r && readDraft(r.e.id, name);
  if (!r || !d) return notFound(c);
  if (isSymbolicUnmaterialized(d.symbolic)) {
    return c.json(
      {
        code: "SYMBOLIC_DRAFT",
        error: "Open in Editor to materialize this cut before exporting the timeline.",
      },
      409,
    );
  }
  const format = c.req.query("format") ?? "zip";
  if (!["otio", "fcpxml", "xml", "edl", "srt", "zip", "manifest"].includes(format)) return c.json({ error: "format is otio, fcpxml, xml, edl, srt, manifest or zip", code: "invalid" }, 400);
  const tl = d.timeline;
  if (hasLocalSources(tl)) return c.json({ error: "Process and ingest local clips to Media Library before exporting", code: "local_unprocessed" }, 409);
  // read again, as the worker does: footage trashed or a library left since means no new links or download URLs
  // (a card is the edit's own file, not footage: TimelineSource.file)
  const footage = Object.keys(tl.sources).filter((k) => !tl.sources[k]!.file);
  if (footage.length && (await editSources(r.user, footage)) !== r.e.workspaceId) return notFound(c);
  if (postUnfinished(r.e.id, name)) return c.json({ error: POST_UNFINISHED, code: "post_unfinished" }, 409);
  const base = `${r.e.name} ${name}`.replace(/[^\w .-]+/g, "_").trim() || name;
  const send = (body: string | Buffer | ReadableStream, file: string, type: string) =>
    new Response(body, { headers: { "Content-Type": type, "Content-Disposition": `attachment; filename="${file}"`, "Cache-Control": "no-store" } });
  if (format === "srt") return send(wordSrt(tl), `${base}.srt`, "application/x-subrip; charset=utf-8");
  const asker = c.req.query("device");
  const ttlDays = clampManifestTtlDays(c.req.query("ttlDays"));
  const relative = c.req.query("relative") === "1" || c.req.query("relative") === "true";
  const m = await mediaPaths(
    r.e,
    Object.keys(tl.sources),
    tl.sources,
    format === "zip",
    asker && deviceOf(asker)?.owner === r.user ? asker : undefined,
    { ttlDays, relative },
  );
  if (m.refused && !m.refused.ok) return c.json(m.refused.body, m.refused.status);
  // Bundle post-processing copies under media/post/... in zip/relative exports instead of leaking server-disk paths
  applyPostFiles(m, postFiles(r.e.id, name), { zip: format === "zip", relative });
  const manifest = handoverManifest({
    editId: r.e.id,
    variant: name,
    ttlDays,
    own: m.own,
    downloads: m.downloads,
    relativeMap: m.relativeMap,
  });
  if (format === "manifest") {
    c.header("Cache-Control", "no-store");
    return c.json(manifest);
  }
  const otio = async () => otioText(toOtio(tl, m.files, await gradeOf(ownerOf(r.e), r.e.bundle)));
  if (format === "otio") return send(await otio(), `${base}.otio`, "application/json");
  if (format === "fcpxml") return send(toFcpxml(tl, m.files), `${base}.fcpxml`, "application/xml");
  if (format === "xml") return send(toFcp7Xml(tl, m.files), `${base}.xml`, "application/xml");
  if (format === "edl") return send(toEdl(tl, m.files), `${base}.edl`, "text/plain; charset=utf-8");
  const zip = new ZipFile();
  const at = { mtime: new Date("2000-01-01T00:00:00Z") };
  const subtitles = wordSrt(tl);
  if (subtitles) zip.addBuffer(Buffer.from(subtitles), `${base}/${base}.srt`, at);
  zip.addBuffer(Buffer.from(await otio()), `${base}/${base}.otio`, at);
  zip.addBuffer(Buffer.from(toFcpxml(tl, m.files)), `${base}/${base}.fcpxml`, at);
  zip.addBuffer(Buffer.from(toFcp7Xml(tl, m.files)), `${base}/${base}.xml`, at);
  for (const t of edlTracks(tl)) zip.addBuffer(Buffer.from(toEdl(tl, m.files, t)), `${base}/${base}${t === "V1" ? "" : `.${t}`}.edl`, at);
  zip.addBuffer(Buffer.from(handoverReadme(base, tl, exportGaps(tl, !!(await gradeOf(ownerOf(r.e), r.e.bundle))))), `${base}/README.txt`, at);
  for (const o of m.own) zip.addFile(o.file, `${base}/media/${o.name}`, at);
  zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2)), `${base}/media/manifest.json`, at);
  if (m.downloads.length) {
    const list = [`Download these into the media folder next to the timeline, then open the timeline (manifest TTL: ${ttlDays} days; renew via ${manifest.renewPath}):`, ""];
    for (const x of m.downloads) list.push(x.name, x.url, "");
    zip.addBuffer(Buffer.from(list.join("\n")), `${base}/media/Download media.txt`, at);
  }
  zip.end();
  return send(Readable.toWeb(zip.outputStream as Readable) as unknown as ReadableStream, `${base}.zip`, "application/zip");
});

/**
 * The next round from a timeline sent back ({ file, text }: an OTIO, FCPXML, FCP 7 XML or EDL exported from the person's
 * editing app after they changed the draft there): the file's cuts become the draft, with no AI (sent-back.ts), the one it
 * replaces kept as a revision. Then post-processing, its render, and Review, as /cut. `?device=` as the export's.
 */
editorApp.post("/:id/drafts/:name/sent-back", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r) return notFound(c);
  const b = await body(c);
  const expected = parseExpectedRev(c, b);
  if (expected.invalid) return c.json({ error: "baseRev / If-Match must be a non-negative revision", code: "invalid" }, 400);
  const bad = (error: string, code: "invalid" | "conflict" = "invalid") => c.json({ error, code }, code === "invalid" ? 400 : 409);
  const file = typeof b.file === "string" && b.file.trim() ? b.file.trim().slice(0, 200) : "timeline";
  if (typeof b.text !== "string" || !b.text.trim()) return bad("text is the timeline file's contents");
  const text = b.text;
  if (text.length > MAX_TIMELINE_BYTES) return bad("That timeline file is too big");
  return withVersionLock(`${r.e.id}:${name}`, async () => {
    const d = readDraft(r.e.id, name);
    if (!d) return notFound(c);
    if (isSymbolicUnmaterialized(d.symbolic)) {
      return c.json({ error: "This version is a symbolic cut — materialize it into tracks first before sending a timeline back", code: "SYMBOLIC_DRAFT" }, 409);
    }
    if (hasLocalSources(d.timeline)) return c.json({ error: "Process and ingest local clips to Media Library before sending a timeline back", code: "local_unprocessed" }, 409);
    cancelPendingMaterialize(r.e.id, name);
    if (hasBlockingJob(r.e.id, name)) return bad("This version is still being made", "conflict");
    const asker = c.req.query("device");
    const m = await mediaPaths(r.e, Object.keys(d.timeline.sources), d.timeline.sources, false, asker && deviceOf(asker)?.owner === r.user ? asker : undefined);
    const files = { ...m.files, ...postFiles(r.e.id, name) };
    let timeline: Timeline;
    try {
      const fmt = formatOf(text);
      timeline = fromSentBack(d.timeline, files, importTimeline(file, text, d.timeline.fps), timelineSources(file, text, d.timeline.fps), fmt);
    } catch (e) {
      if (e instanceof SentBackRefused || e instanceof TimelineError) return bad(e.message);
      throw e;
    }
    try {
      await saveCutDraft(c, r, name, d, timeline, `in another editing app: ${file} sent back (${sentBackSummary(d.timeline, timeline)})`, expected.rev);
    } catch (err) {
      if (err instanceof VersionConflictError) return versionConflict(c, err);
      throw err;
    }
    await syncCardsAfterCut(r.e.id, name, timeline);
    await clearCritiqueOnly(r.e.id, name);
    await queueRender(libraryDb(), r.e.workspaceId, r.e.id, name, r.user);
    const rev = draftRev(r.e.id, name);
    c.header("ETag", `"rev-${rev}"`);
    return c.json({ ...viewFor(r), rev });
  });
});

/** Out of the trash again: the Undo of DELETE, for the same people. */
editorApp.post("/:id/restore", async (c) => {
  const userObj = safeUser(c.get("user"));
  const user = userObj.username;
  const id = c.req.param("id");
  const e = readEdit(id);
  const role = e?.trashedAt ? await editRole(user, { ...e, trashedAt: undefined }) : null;
  if (!e || !role) return notFound(c);
  const { perms } = await editWorkspacePerms(user, e);
  if (!mayUse(userObj, "editor", perms)) return c.json(TOOL_OFF, 403);
  if (!mayChange(userObj, "editor", perms)) return c.json(READ_ONLY_ERR, 403);
  if (!mayRename(user, e, role)) return c.json(NOT_YOURS, 403);
  const restored = await serialFor(e.id, async () => {
    const cur = readEdit(e.id);
    if (!cur || !cur.trashedAt) return false;
    const { trashedAt: _, ...rest } = cur;
    await saveEdit(rest);
    return true;
  });
  if (!restored) return notFound(c);
  emitEvent("editor.changed", { edit: e.id });
  return c.json({ ok: true });
});

/** A version renamed ({ label }, "" takes the name off) or deleted ({ trashed: true }; false is its Undo): the project page hides a deleted one, its draft and Review video stay. */
editorApp.patch("/:id/versions/:name", async (c) => {
  const r = await load(c, true);
  const name = c.req.param("name");
  if (!r || !draftNames(r.e.id).includes(name)) return notFound(c);
  const b = await body(c);
  if (b.label !== undefined && typeof b.label !== "string") return c.json({ error: "label is the version's name", code: "invalid" }, 400);
  if (b.trashed !== undefined && typeof b.trashed !== "boolean") return c.json({ error: "trashed is true or false", code: "invalid" }, 400);
  const marks = await serialFor(r.e.id, async () => {
    const cur = readEdit(r.e.id);
    if (!cur || cur.trashedAt) return null;
    const m: VersionMark = { ...cur.marks?.[name] };
    if (b.label !== undefined) {
      const label = (b.label as string).trim().slice(0, 120);
      if (label) m.label = label;
      else delete m.label;
    }
    if (b.trashed !== undefined) {
      if (b.trashed) m.trashedAt = Date.now();
      else delete m.trashedAt;
    }
    const nextMarks = { ...cur.marks };
    if (Object.keys(m).length) nextMarks[name] = m;
    else delete nextMarks[name];
    await saveEdit({ ...cur, marks: nextMarks });
    return nextMarks;
  });
  if (!marks) return notFound(c);
  return c.json(marks);
});

editorApp.delete("/:id", async (c) => {
  const r = await load(c);
  if (!r) return notFound(c);
  if (!mayRename(r.user, r.e, r.role)) return c.json(NOT_YOURS, 403);
  const deleted = await serialFor(r.e.id, async () => {
    const cur = readEdit(r.e.id);
    if (!cur || cur.trashedAt) return false;
    stopEdit(cur.id);
    await saveEdit({ ...cur, trashedAt: Date.now() });
    return true;
  });
  if (!deleted) return notFound(c);
  emitEvent("editor.changed", { edit: r.e.id });
  return c.json({ ok: true });
});
