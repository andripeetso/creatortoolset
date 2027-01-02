import { MAX_SCRIPT_CHARS } from "../../contracts/voice-direction";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { copyFile, link, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { isLanguage } from "../../contracts/voice";
import { BUILT_IN_BUNDLE, EDIT_FEEDBACK_MAX, EDIT_FEEDBACK_TEXT_MAX, EDIT_SLOTS, MAX_MOMENTS, MAX_VERSIONS, MOMENT_SHAPES, PIP_CORNERS, type DraftHistoryEntry, type MomentShape, type PipCorner, type EditIntro, type Edit, type EditBundle, type EditItem, type EditorDefaults, type EditSlot, type Timeline, type EditBrief, type EditVoice, type EditFeedback, type EditFlag, type EditJob, type EditSummary, type Line, type ReviewPreview, type Sentence, type VersionMark, type VersionPlan } from "../../contracts/editor";
import { env } from "../lib/env";
import { listInstalled, packOn } from "../lib/packs";
import { pluginEditFlags } from "../lib/plugin";
import type { EditStepChoice } from "../../contracts/editor-steps";
import type { EditStyleCopy, WorkingSize } from "../../contracts/editor-styles";
import type { Coverage, Critique, EditPlan } from "../../contracts/edit-plan";
import type { SymbolicMeta } from "../../contracts/closed-manifest";
import { cardsView, readCards } from "./cards/state";
import { downloadsAsk, stepFootage, waitLine } from "./reach";
import { passesView } from "./passes";
import { availableSteps, chosenSteps, cleanSteps } from "./steps";
import { lineOf } from "./progress";
import { progressOf } from "../work/place";
import { deviceName } from "../lib/devices";
import { findStyle, read as readStyles, rememberStyle, styleCopy } from "./styles";
import { findAnimation } from "./animation-styles";
import type { Cdl } from "./grade";
import { accountOf, canReferenceLibraryFromWorkspace, givenLibrary, homeOf, libraryRole } from "../library/access";
import {
  deleteEditIndex,
  deleteReviewVideoIndex,
  editsIndexDb,
  findReviewVideoIndexEntries,
  listEditsFromIndex,
  rebuildEditsIndexIfEmpty,
  rebuildReviewVideoIndex,
  rebuildReviewVideoIndexIfEmpty,
  replaceReviewVideoIndex,
  upsertEditIndex,
  type ReviewVideoIndexEntry,
} from "./store-index";
import { readerOf } from "../library/reader";
import { assetRef, canSee } from "../library/sources";
import { projectOf, sharedTo, type SharedWorkspaceAccess } from "../lib/project-of";
import { ownedProjects, sharedProjects } from "../lib/workshop/workspace";
import { ownedTeamWithMembers, workspacePermissionsOf, workspacesOf } from "../lib/workspaces";
import { libraryDb } from "../library/db";
import { enqueueJob } from "../library/jobs";
import { writeJsonAtomic } from "../library/media/run";
import { libraryHasSounds } from "../library/sfx";
import { pluginsOffIn } from "../lib/plugin-workspaces";
import { currentWorkspaceId } from "../lib/workspace-scope";
import { readMetaSync } from "../review";
import { findUser, pictureOf, shownName, type SessionUser, type WorkspacePermissions } from "../users";
import { tallyInto, type Tally } from "../lib/mac-claude";
import type { Selection } from "../../contracts/providers";
import { aiScope } from "../ai-complete";
import { PAIRS_VERSION, type PairMatch, type Roll } from "./sync";

/**
 * The AI Editor's edits: $DATA_DIR/editor/<id>/edit.json (what the user asked for), and its steps in the library
 * database's `edit_jobs` (version_id "<id>:<variant>"). An edit is in the workspace of the library its footage is in
 * and shared there (editRole): everyone given that workspace sees it, and makes its next version with their own AI.
 */

export interface EditMeta extends EditBrief {
  id: string;
  workspaceId: string;
  /** the project (the brand) it was made in; one made before edits had one is the first brand's (lib/project-of.ts) */
  projectId?: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  sources: string[];
  /** clips still uploading from a phone, in the order picked; when the last is in they become `sources` and the edit starts */
  uploads?: { id: string; version?: string }[];
  /** per source version, set on the edit page (PUT eyeline) */
  eyeline?: Record<string, number>;
  /** the items the edit was made with, recorded by createEdit and never changed by a later default */
  bundle: EditBundle;
  /** the post-processing steps it was made with (Settings → AI Editor at the time), run by post.ts */
  steps?: EditStepChoice[];
  /** the editing style it was made with, as it was then (styles.ts); an edit made with none has no such key */
  style?: EditStyleCopy;
  /** the working size its style named (timeline.ts); absent or null = the footage's own */
  size?: WorkingSize | null;
  /** which of the name and the brief came through an AI's tool, not from the person at their own screen (routes.ts): finished.ts keeps neither */
  byTool?: ("name" | "brief")[];
  /** what the person said about its versions, word for word, oldest first (contracts/editor.ts EditFeedback) */
  feedback?: EditFeedback[];
  /** the person said to cut now (editor_run now): the plan takes the files the Media Library has ready and names the rest */
  now?: boolean;
  /** the chat's picked AI model when the edit was created or last run from chat mode */
  ai?: Selection;
  /** by version name: the name the person gave it and when it was deleted on the project page (PATCH versions/:name) */
  marks?: Record<string, VersionMark>;
  trashedAt?: number;
  /** the director's pass was started for this edit (chat.ts directorDue): once per edit */
  directed?: boolean;
  /** set ONLY when a new edit is created from an in-app chat, never retroactively set on pre-deploy edits in readEdit() */
  directorPending?: true;
  /** monotonic revision incremented on every saveEdit() for optimistic concurrency; legacy files default to 0 */
  rev?: number;
}

/** Thrown when saveEdit/saveDraft is called with a stale expectedRev (HTTP 409 version_conflict). */
export class VersionConflictError extends Error {
  readonly code = "version_conflict" as const;
  readonly currentRev: number;
  constructor(currentRev: number, message = `Version conflict: current rev is ${currentRev}`) {
    super(message);
    this.name = "VersionConflictError";
    this.currentRev = currentRev;
  }
}

function rawFileRev(filePath: string): number {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { rev?: unknown };
    return typeof parsed.rev === "number" && Number.isInteger(parsed.rev) && parsed.rev >= 0 ? parsed.rev : 0;
  } catch {
    return 0;
  }
}

/** The per-edit flags the app has itself: director = the first cut's check against the brief (chat.ts directorDue), on by default. */
export const BUILT_IN_FLAGS: EditFlag[] = [{ id: "director", label: "Director's pass", default: true }];
export const allFlags = (): EditFlag[] => [...BUILT_IN_FLAGS, ...pluginEditFlags()];

/** Each per-edit flag (built-in or a loaded plug-in's) at its default (off when it has none). */
export const defaultFlags = (): Record<string, boolean> => Object.fromEntries(allFlags().map((f) => [f.id, f.default === true]));

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const root = () => path.join(env.dataDir, "editor");
export const editPreferencesDir = () => path.join(env.dataDir, "editor-preferences");
export const editDir = (id: string) => path.join(root(), id);
const fileOf = (id: string) => path.join(editDir(id), "edit.json");
export const MAX_SOURCES = 500;

/** The edit, trashed or not; null for an id that is no edit. */
/** The name of an edit nobody named: the script step gives it the video's first line (script.ts). */
export const UNNAMED = "Untitled edit";

export function readEdit(id: string): EditMeta | null {
  if (!ID.test(id)) return null;
  try {
    const e = JSON.parse(readFileSync(fileOf(id), "utf8")) as EditMeta;
    const rev = typeof e.rev === "number" && Number.isInteger(e.rev) && e.rev >= 0 ? e.rev : 0;
    // edits saved before the recorded set or the flags read as built-in, and with each flag at its default
    return { ...e, rev, bundle: { ...BUILT_IN_BUNDLE, ...e.bundle }, flags: { ...defaultFlags(), ...e.flags } };
  } catch {
    return null;
  }
}

export const editRev = (id: string): number => (ID.test(id) ? rawFileRev(fileOf(id)) : 0);

let editsIndexDirty = false;

export function markEditsIndexDirty(): void {
  editsIndexDirty = true;
  try {
    editsIndexDb()
      .prepare("INSERT INTO edits_index_meta (key, value) VALUES ('dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'")
      .run();
  } catch {
    /* SQLite still locked/unavailable; in-memory editsIndexDirty triggers rebuild once accessible */
  }
}

export async function saveEdit(e: EditMeta, opts?: { expectedRev?: number }): Promise<void> {
  const file = fileOf(e.id);
  const currentRev = rawFileRev(file);
  if (opts?.expectedRev !== undefined && currentRev !== opts.expectedRev) {
    throw new VersionConflictError(currentRev);
  }
  const next: EditMeta = { ...e, rev: currentRev + 1, updatedAt: Date.now() };
  await writeJsonAtomic(file, next);
  try {
    upsertEditIndex(next as unknown as Parameters<typeof upsertEditIndex>[0]);
  } catch {
    /* index is an acceleration layer; disk JSON remains authoritative and next allEdits() repairs index */
    markEditsIndexDirty();
  }
}

export const saveMeta = saveEdit;

/**
 * Adds what the person said to the edit's notes, word for word (cut only at EDIT_FEEDBACK_TEXT_MAX), oldest first. A
 * note it holds already (same words, place, version, author, and rebuild flag) is not added twice; past EDIT_FEEDBACK_MAX the oldest
 * go. Returns how many were added.
 */
export async function addFeedback(id: string, notes: EditFeedback[]): Promise<number> {
  const e = readEdit(id);
  if (!e) return 0;
  const had = e.feedback ?? [];
  const same = (a: EditFeedback, b: EditFeedback) =>
    a.from === b.from && a.text === b.text && a.t === b.t && a.variant === b.variant && a.by === b.by && a.rebuild === b.rebuild;
  const add: EditFeedback[] = [];
  for (const n of notes) {
    const note: EditFeedback = { ...n, text: n.text.slice(0, EDIT_FEEDBACK_TEXT_MAX) };
    if (note.text.trim() && ![...had, ...add].some((x) => same(x, note))) add.push(note);
  }
  // by when each was said, so an older Review comment that arrives late is not read as the newest word
  const next = [...had, ...add].sort((a, b) => a.at - b.at).slice(-EDIT_FEEDBACK_MAX);
  const kept = add.filter((n) => next.includes(n)).length;
  if (kept) await saveEdit({ ...e, feedback: next });
  return kept;
}

/**
 * Whether an edit's cached analysis.json is stale and must re-run analyze: missing, pre-sources legacy analysis (which
 * may have dropped Mac placeholders or missed added sources), holds audio-sync pairs from an older sync schema, or was
 * built for a different source list.
 */
export function analysisStale(e: Pick<EditMeta, "sources">, a: StepFiles["analysis"] | null): boolean {
  if (!a || !a.sources) return true;
  if (a.pairs && Object.keys(a.pairs).length > 0 && a.pairsV !== PAIRS_VERSION) return true;
  if (a.sources.length !== e.sources.length || e.sources.some((s, i) => a.sources![i] !== s)) return true;
  return false;
}

/**
 * Queues the edit's next version from its notes: the script again, or analyze first when no fresh analysis exists.
 * It runs as `actor`: whoever asked for it (in a shared workspace, the teammate whose note it is).
 */
export const queueVersion = (e: EditMeta, actor: string | null = e.createdBy) =>
  enqueueJob(libraryDb(), e.workspaceId, `${e.id}:`, analysisStale(e, readStep(e.id, "analysis")) ? "analyze" : "script", actor, true, "edit_jobs");

/**
 * Whose note from chat no script or plan step was given: the author of the newest rebuild-eligible one sent while the
 * edit was being made, after that run's script had started. Notes saved with `rebuild: false` do not trigger a rogue
 * rebuild. Undefined with none, and for an edit whose script never ran with this record (StepFiles.read).
 */
export function unreadNote(id: string): string | undefined {
  const read = readStep(id, "read");
  return read ? (readEdit(id)?.feedback ?? []).filter((n) => n.from === "chat" && n.rebuild !== false && n.at > read.at).at(-1)?.by : undefined;
}

/** The version made last (its draft written most recently): what a note in chat is about, and of `names` the one the list's Open timeline opens. */
export function newestDraft(id: string, names = draftNames(id).filter((n) => n.startsWith("v"))): string | undefined {
  const at = new Map(
    names.map((n) => {
      try {
        return [n, statSync(path.join(editDir(id), "drafts", `${n}.json`)).mtimeMs] as const;
      } catch {
        // saveDraft moves <name>.json aside before writing its replacement
        return [n, 0] as const;
      }
    }),
  );
  // written in the same instant: the later name, the first card of its page
  return [...names].reverse().sort((a, b) => at.get(b)! - at.get(a)!)[0];
}

/** Millisecond timestamp of the most recently written draft cut for this edit (undefined when it has no drafts). */
export function lastCutCompletedAt(id: string, names = draftNames(id)): number | undefined {
  let latest = 0;
  for (const n of names) {
    try {
      const mtime = statSync(path.join(editDir(id), "drafts", `${n}.json`)).mtimeMs;
      if (mtime > latest) latest = mtime;
    } catch {
      /* saveDraft moves <name>.json aside before writing its replacement */
    }
  }
  return latest > 0 ? Math.round(latest) : undefined;
}

/** What the steps found, each in its own file beside edit.json, so a step never overwrites a change the user made meanwhile. */
export interface StepFiles {
  /** `eyeline`: per source version, the eye line found on this computer (eyeline.ts) */
  /** `rolls`: per camera take, its separate mic and second cameras, found by their sound (sync.ts rollsOf) */
  /** `pairs`: each pair compared by sound, "a~b" → where a's 0 s is in b, or null for no match; `pairsV`: sync schema version; `sources`: source ids analyzed */
  analysis: { sentences: Sentence[]; notes: string[]; narration?: true; repeatedNarration?: true; eyeline?: Record<string, number>; rolls?: Record<string, Roll>; pairs?: Record<string, PairMatch | null>; pairsV?: number; sources?: string[] };
  /** `at`: when it was made; `coverage`: what footage a planned edit's cut was made from (plan.ts); `heard`: the
   *  sentences its takes are numbered by (script.ts heardOf), so a revise keeps no take of sentences analyzed again since */
  plan: { lines: Line[]; plans: VersionPlan[]; notes: string[]; at?: number; coverage?: Coverage; heard?: string; wholeNarration?: true };
  /** each version's preview in Review (preview.ts) */
  review: Record<string, ReviewPreview>;
  /** each version's post-processing (post.ts): the copies its steps made, by source version id, and their notes */
  post: Record<string, { files: Record<string, string>; notes: string[] }>;
  /** each version's lines and takes as the script step first planned them, before the person changed any (finished.ts: what they took out) */
  first: { plans: Pick<VersionPlan, "name" | "lines">[] };
  /** the person took this edit off its style's finished list: it is never kept for a style again (finished.ts) */
  finished: { removed: boolean };
  /** the passes Carry on queued for each version, in order (passes.ts) */
  passes: Record<string, string[]>;
  /** each planned version's plan as checked and repaired, and what was changed (plan.ts) */
  shots: Record<string, PlannedVersion>;
  /** the newest note from chat the last script or plan step was given (its `at`, 0 with none): a later one is unread (worker.ts) */
  read: { at: number };
  /** the Audio Enhancer sessions of its recordings' voices, by source version id, then enhancer (voice-mix.ts) */
  voice: Record<string, Record<string, string>>;
  /** what each step's AI calls spent, by job id, every run of it added up (spending) */
  usage: Record<string, Tally>;
}

/** A planned version's plan (plan.ts). */
export interface PlannedVersion {
  plan: EditPlan;
  notes: string[];
  /** set to 2 after the one silent pre-Review self-fix (critique.ts), so draftPlan marks due: 2 instead of looping */
  round?: 2;
}

export function readStep<K extends keyof StepFiles>(id: string, name: K): StepFiles[K] | null {
  try {
    return JSON.parse(readFileSync(path.join(root(), id, `${name}.json`), "utf8")) as StepFiles[K];
  } catch {
    return null;
  }
}

/** The copies the post step made for a version, by source version id: the preview and the export play these (none: the sources' own files). */
export const postFiles = (editId: string, variant: string): Record<string, string> => readStep(editId, "post")?.[variant]?.files ?? {};

/** Said when a version's newest post step did not finish (failed, stopped, or not done yet). */
export const POST_UNFINISHED = "Post-processing did not finish on this version: run it again before exporting";

/**
 * True when a version's newest post step is not done: its copies (post.json) are an older run's, which may carry faces
 * unblurred or a look the cut no longer has, so neither the export nor a preview may play them. A version that never
 * had a post step (edits from before it) is not held.
 */
export function postUnfinished(editId: string, variant: string): boolean {
  const row = libraryDb().prepare("SELECT state FROM edit_jobs WHERE edit_id = ? AND version_id = ? AND kind = 'post' ORDER BY id DESC LIMIT 1").get(editId, `${editId}:${variant}`) as { state: string } | undefined;
  return !!row && row.state !== "done";
}

let reviewIndexDirty = false;

export async function saveStep<K extends keyof StepFiles>(id: string, name: K, value: StepFiles[K]): Promise<void> {
  await writeJsonAtomic(path.join(root(), id, `${name}.json`), value);
  if (name === "review") {
    try {
      replaceReviewVideoIndex(id, value as StepFiles["review"]);
    } catch {
      reviewIndexDirty = true;
    }
  }
}

/** A version's draft as the draft step saved it: drafts/<name>.json. */
export interface DraftFile {
  timeline: Timeline;
  notes: string[];
  /** a planned version's cut as the AI made it: 1 awaits the look (and one silent fix if needed) before Review; 2 awaits the final look after that fix (critique.ts) */
  due?: 1 | 2;
  /** on-demand critique (POST /:id/drafts/:name/critique): runs critiqueStep without re-filing a duplicate Review version */
  critiqueOnly?: true;
  /** one-shot guard set when pre-file audio QC auto-fix re-queues soundStep so clipping cannot loop preview -> sound -> preview */
  audioQcRetried?: true;
  /** the look at this cut before Review: the shots that don't hold up */
  critique?: Critique;
  /** the look, or the fix after it, could not be made (a usage limit, no AI connected, a failure): the cut went to
   *  Review as it was, and this line says so on its Review version (critique.ts) */
  unchecked?: string;
  /** closed-first symbolic metadata when the draft is backed by a closed manifest before materialization */
  symbolic?: SymbolicMeta;
  /** monotonic revision incremented on every saveDraft() for optimistic concurrency; legacy files default to 0 */
  rev?: number;
}

/** A draft's name: a version (v1…v99), a moment (m1…m99), or a short/branch (s1…s99). Nothing else is a file name here. */
export const DRAFT = /^([vms][1-9]\d?)$/;

export const draftRev = (id: string, name: string): number => (DRAFT.test(name) ? rawFileRev(path.join(editDir(id), "drafts", `${name}.json`)) : 0);

export function readDraft(id: string, name: string): DraftFile | null {
  if (!DRAFT.test(name)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path.join(editDir(id), "drafts", `${name}.json`), "utf8")) as DraftFile;
    const rev = typeof parsed.rev === "number" && Number.isInteger(parsed.rev) && parsed.rev >= 0 ? parsed.rev : 0;
    // Keep `rev` readable via `draft.rev` without perturbing enumerable own keys for callers comparing { timeline, notes }
    delete parsed.rev;
    Object.defineProperty(parsed, "rev", { value: rev, enumerable: false, configurable: true, writable: true });
    return parsed;
  } catch {
    return null;
  }
}

/** Default page sizes for draft revision and Review-snapshot history queries. */
export const MAX_HISTORY_REVS = 40;
export const MAX_HISTORY_FILED = 20;

/**
 * Saves a version's draft. A draft already there is kept, not overwritten: it moves to the next revision (`<name>.r<n>.json`,
 * which draftNames and readDraft do not list), so a re-run's result is a new revision and the one it replaced survives.
 * When `opts.expectedRev` is provided, throws `VersionConflictError(currentRev)` if the draft on disk has moved on.
 */
export async function saveDraft(id: string, name: string, d: DraftFile, opts?: { expectedRev?: number }): Promise<void> {
  if (!DRAFT.test(name)) throw new Error(`Invalid draft name: ${name}`);
  const dir = path.join(editDir(id), "drafts");
  await mkdir(dir, { recursive: true });
  const cur = path.join(dir, `${name}.json`);
  const currentRev = rawFileRev(cur);
  if (opts?.expectedRev !== undefined && currentRev !== opts.expectedRev) {
    throw new VersionConflictError(currentRev);
  }
  let backup: string | null = null;
  if (existsSync(cur)) {
    const revRe = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.r(\\d+)\\.json$`);
    let maxRev = 0;
    for (const f of readdirSync(dir)) {
      const m = revRe.exec(f);
      if (!m) continue;
      const r = Number(m[1]);
      if (Number.isInteger(r) && r > maxRev) maxRev = r;
    }
    backup = path.join(dir, `${name}.r${maxRev + 1}.json`);
    try {
      await link(cur, backup);
    } catch {
      await copyFile(cur, backup);
    }
  }
  try {
    await writeJsonAtomic(cur, { ...d, rev: currentRev + 1 });
  } catch (err) {
    if (backup) await rm(backup, { force: true }).catch(() => {});
    throw err;
  }
}

/** A cut's note starts with one of these (routes.ts saveCutDraft, revise.ts): the person made the cut by hand, or an AI did. */
export const HAND_NOTE = "Cut by hand";
export const AI_NOTE = "Cut by the AI";
/** Whether a draft's newest cut is the person's own: saved by hand, with no run, revise or AI cut since. */
export const cutByHand = (d: Pick<DraftFile, "notes"> | null): boolean =>
  !!d?.notes.filter((n) => n.startsWith(HAND_NOTE) || n.startsWith(AI_NOTE)).at(-1)?.startsWith(HAND_NOTE);

function readRevision(id: string, name: string, n: number): DraftFile | null {
  try {
    return JSON.parse(readFileSync(path.join(editDir(id), "drafts", `${name}.r${n}.json`), "utf8")) as DraftFile;
  } catch {
    return null;
  }
}

export interface ListRevsOptions {
  /** Max revisions to return in this page (default `MAX_HISTORY_REVS`). */
  limit?: number;
  /** Exclusive upper bound: return revisions strictly older than `cursor` (`rev < cursor`). */
  cursor?: number;
}

export interface ListRevsPage {
  revisions: number[];
  nextCursor: number | null;
}

/** Lists archived revision numbers for `variant` newest first (`rev` descending), paginated by cursor. */
export function listRevs(id: string, variant: string, opts: ListRevsOptions = {}): ListRevsPage {
  if (!DRAFT.test(variant)) return { revisions: [], nextCursor: null };
  const rawLimit = opts.limit ?? MAX_HISTORY_REVS;
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : MAX_HISTORY_REVS;
  const cursor = typeof opts.cursor === "number" && Number.isInteger(opts.cursor) && opts.cursor > 0 ? opts.cursor : null;
  const draftsDir = path.join(editDir(id), "drafts");
  const revRe = new RegExp(`^${variant}\\.r(\\d+)\\.json$`);
  let all: number[];
  try {
    all = readdirSync(draftsDir)
      .flatMap((f) => {
        const m = revRe.exec(f);
        const rev = m ? Number(m[1]) : 0;
        return Number.isInteger(rev) && rev >= 1 ? [rev] : [];
      })
      .sort((a, b) => b - a);
  } catch {
    return { revisions: [], nextCursor: null };
  }
  const filtered = cursor !== null ? all.filter((rev) => rev < cursor) : all;
  const revisions = filtered.slice(0, limit);
  const nextCursor = filtered.length > limit ? revisions[revisions.length - 1]! : null;
  return { revisions, nextCursor };
}

/**
 * The revision that holds the person's newest cut by hand of a version, when a cut not their own took its place (a run,
 * a revise, the AI's cut): what the version's card restores. Null while the draft `d` is their own cut, or they made none.
 * Walks revisions newest-first in `MAX_HISTORY_REVS` pages so older hand cuts beyond the first page are still found.
 */
export function handCut(id: string, name: string, d: DraftFile): number | null {
  if (!DRAFT.test(name) || cutByHand(d)) return null;
  let cursor: number | undefined;
  for (;;) {
    const page = listRevs(id, name, { limit: MAX_HISTORY_REVS, cursor });
    const found = page.revisions.find((n) => cutByHand(readRevision(id, name, n)));
    if (found !== undefined) return found;
    if (page.nextCursor === null) return null;
    cursor = page.nextCursor;
  }
}

/**
 * Puts any revision `n` (AI-made or hand-made) back as the version's draft; the cut it replaces is kept as a revision
 * (saveDraft). Transient pipeline flags (`due`, `critiqueOnly`) are stripped so restoring a pre-critique revision does
 * not silently trigger a critique/self-fix loop. False: no such revision.
 */
export async function restoreRevision(id: string, name: string, n: number, opts?: { expectedRev?: number }): Promise<boolean> {
  const d = DRAFT.test(name) && Number.isInteger(n) && n > 0 ? readRevision(id, name, n) : null;
  if (!d) return false;
  const { due: _due, critiqueOnly: _critiqueOnly, rev: _rev, ...rest } = d;
  await saveDraft(id, name, rest, opts);
  return true;
}

/** Writes what a step learned about a draft into it, with no new revision: the cut is the same (critique.ts). */
export const markDraft = async (id: string, name: string, d: DraftFile) => {
  if (!DRAFT.test(name)) throw new Error(`Invalid draft name: ${name}`);
  const cur = path.join(editDir(id), "drafts", `${name}.json`);
  const currentRev = rawFileRev(cur);
  await writeJsonAtomic(cur, { ...d, rev: currentRev });
};

/** Synchronous atomic `markDraft` for non-async callers (e.g. `cancelPendingMaterialize`, `stopEdit`) to prevent blind async overwrite races. */
export function markDraftSync(id: string, name: string, d: DraftFile): void {
  if (!DRAFT.test(name)) throw new Error(`Invalid draft name: ${name}`);
  const cur = path.join(editDir(id), "drafts", `${name}.json`);
  const currentRev = rawFileRev(cur);
  mkdirSync(path.dirname(cur), { recursive: true });
  const tmp = `${cur}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify({ ...d, rev: currentRev }));
    renameSync(tmp, cur);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw e;
  }
}

/**
 * The timeline a Review version was rendered from (filed/<video>.<n>.json): what that version's timeline in Review
 * names with its keys, so edits made there are cut into this timeline and no later one.
 */
export interface FiledCut {
  variant: string;
  timeline: Timeline;
  notes?: string[];
}
const filedPath = (id: string, assetId: string, n: number) => path.join(editDir(id), "filed", `${assetId}.${n}.json`);
const FILED_ASSET = /^[\w-]{1,64}$/;

export async function saveFiled(id: string, assetId: string, n: number, cut: FiledCut): Promise<void> {
  await mkdir(path.dirname(filedPath(id, assetId, n)), { recursive: true });
  await writeJsonAtomic(filedPath(id, assetId, n), cut);
}

export function readFiled(id: string, assetId: string, n: number): FiledCut | null {
  if (!FILED_ASSET.test(assetId) || !Number.isInteger(n) || n < 1) return null;
  try {
    return JSON.parse(readFileSync(filedPath(id, assetId, n), "utf8")) as FiledCut;
  } catch {
    return null;
  }
}

const FILED_FILE = /^([\w-]{1,64})\.(\d+)\.json$/;

/** Timeline duration in seconds (rounded to 0.01 s) across all enabled items on all tracks. */
function timelineDurationS(tl: Timeline | undefined): number {
  if (!tl?.fps || tl.fps <= 0 || !tl.tracks) return 0;
  let end = 0;
  for (const track of Object.values(tl.tracks)) {
    for (const it of track?.items ?? []) {
      if (it.enabled !== false && it.rec + it.len > end) end = it.rec + it.len;
    }
  }
  return Math.round((end / tl.fps) * 100) / 100;
}

export interface DraftHistoryCursor {
  /** Entry timestamp (`mtimeMs`, rounded integer). */
  at: number;
  /** Stream kind: `"r"` for archived draft revision, `"f"` for Review-filed snapshot. */
  k: "r" | "f";
  /** Revision number (`"<rev>"`) when `k === "r"`, or `"<assetId>.<reviewVersion>"` when `k === "f"`. */
  id: string;
}

export interface DraftHistoryPageOptions {
  cursor?: string;
  limit?: number;
}

export interface DraftHistoryPage {
  entries: DraftHistoryEntry[];
  nextCursor: string | null;
  hasMore: boolean;
}

function encodeHistoryCursor(cursor: DraftHistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

const REV_CURSOR_ID = /^[1-9]\d*$/;
const FILED_CURSOR_ID = /^([\w-]{1,64})\.([1-9]\d*)$/;

/** Validates and decodes an opaque cursor returned by `listDraftHistoryPage`. Returns null if malformed. */
export function parseHistoryCursor(raw: string): DraftHistoryCursor | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (Object.keys(parsed).some((key) => key !== "at" && key !== "k" && key !== "id")) return null;
    if (typeof parsed.at !== "number" || !Number.isInteger(parsed.at) || parsed.at < 0) return null;
    if (typeof parsed.id !== "string") return null;
    if (parsed.k === "r") {
      if (!REV_CURSOR_ID.test(parsed.id) || !Number.isSafeInteger(Number(parsed.id))) return null;
      return { at: parsed.at, k: "r", id: parsed.id };
    }
    if (parsed.k === "f") {
      const m = FILED_CURSOR_ID.exec(parsed.id);
      if (!m || !FILED_ASSET.test(m[1]!) || !Number.isSafeInteger(Number(m[2]))) return null;
      return { at: parsed.at, k: "f", id: parsed.id };
    }
    return null;
  } catch {
    return null;
  }
}

interface HistorySortKey {
  at: number;
  kind: "revision" | "review";
  rev?: number;
  reviewVersion?: number;
  assetId?: string;
}

function compareHistoryKeys(a: HistorySortKey, b: HistorySortKey): number {
  if (a.at !== b.at) return b.at - a.at;
  const ak = a.kind === "revision" ? 1 : 0;
  const bk = b.kind === "revision" ? 1 : 0;
  if (ak !== bk) return bk - ak;
  if (a.kind === "revision") return (b.rev ?? 0) - (a.rev ?? 0);
  if ((a.reviewVersion ?? 0) !== (b.reviewVersion ?? 0)) return (b.reviewVersion ?? 0) - (a.reviewVersion ?? 0);
  const aa = a.assetId ?? "";
  const ba = b.assetId ?? "";
  return aa < ba ? -1 : aa > ba ? 1 : 0;
}

function cursorSortKey(cur: DraftHistoryCursor): HistorySortKey {
  if (cur.k === "r") return { at: cur.at, kind: "revision", rev: Number(cur.id) };
  const dot = cur.id.lastIndexOf(".");
  return {
    at: cur.at,
    kind: "review",
    assetId: cur.id.slice(0, dot),
    reviewVersion: Number(cur.id.slice(dot + 1)),
  };
}

function cursorFromEntry(e: DraftHistoryEntry): DraftHistoryCursor {
  return e.kind === "revision"
    ? { at: e.at, k: "r", id: String(e.rev!) }
    : { at: e.at, k: "f", id: `${e.assetId!}.${e.reviewVersion!}` };
}

/** A history point as listed from its file name and mtime; the JSON is only read for the entries a page returns. */
type DraftHistoryRef = HistorySortKey & { file: string };

/** Lists every archived revision (newest rev first) and Review-filed snapshot (current asset first, then newest) without reading them. */
function draftHistoryRefs(id: string, variant: string): { revs: DraftHistoryRef[]; filed: DraftHistoryRef[] } {
  const revs: DraftHistoryRef[] = [];
  const draftsDir = path.join(editDir(id), "drafts");
  const revRe = new RegExp(`^${variant}\\.r(\\d+)\\.json$`);
  try {
    const revFiles = readdirSync(draftsDir)
      .flatMap((f) => {
        const m = revRe.exec(f);
        const rev = m ? Number(m[1]) : 0;
        return Number.isInteger(rev) && rev >= 1 ? [{ f, rev }] : [];
      })
      .sort((a, b) => b.rev - a.rev);
    for (const { f, rev } of revFiles) {
      const file = path.join(draftsDir, f);
      try {
        revs.push({ kind: "revision", rev, at: Math.round(statSync(file).mtimeMs), file });
      } catch {
        /* vanished mid-list */
      }
    }
  } catch {
    /* no drafts directory yet */
  }

  const filed: DraftHistoryRef[] = [];
  const filedDir = path.join(editDir(id), "filed");
  const currentAssetId = readStep(id, "review")?.[variant]?.assetId;
  try {
    const filedFiles = readdirSync(filedDir)
      .flatMap((f) => {
        const m = FILED_FILE.exec(f);
        const n = m ? Number(m[2]) : 0;
        if (!m || !Number.isInteger(n) || n < 1) return [];
        const assetId = m[1]!;
        const isCurrent: 0 | 1 = assetId === currentAssetId ? 1 : 0;
        return [{ f, assetId, n, isCurrent }];
      })
      .sort((a, b) => b.isCurrent - a.isCurrent || b.n - a.n || (a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0));
    for (const { f, assetId, n } of filedFiles) {
      const file = path.join(filedDir, f);
      try {
        filed.push({ kind: "review", assetId, reviewVersion: n, at: Math.round(statSync(file).mtimeMs), file });
      } catch {
        /* vanished mid-list */
      }
    }
  } catch {
    /* no filed directory yet */
  }

  return { revs, filed };
}

/** Reads one listed point; undefined when the file is unreadable, mid-write or a Review snapshot of another variant. */
function readDraftHistoryEntry(ref: DraftHistoryRef, variant: string): DraftHistoryEntry | undefined {
  try {
    if (ref.kind === "revision") {
      const d = JSON.parse(readFileSync(ref.file, "utf8")) as DraftFile;
      return {
        kind: "revision",
        rev: ref.rev,
        at: ref.at,
        durationS: timelineDurationS(d.timeline),
        notes: Array.isArray(d.notes) ? d.notes : [],
        handCut: cutByHand(d),
      };
    }
    const cut = JSON.parse(readFileSync(ref.file, "utf8")) as FiledCut;
    if (cut.variant !== variant) return undefined;
    return {
      kind: "review",
      assetId: ref.assetId,
      reviewVersion: ref.reviewVersion,
      at: ref.at,
      durationS: timelineDurationS(cut.timeline),
      notes: Array.isArray(cut.notes) ? cut.notes : [],
    };
  } catch {
    return undefined;
  }
}

/** Reads refs in order until `cap` readable entries are found; refs past that point are never opened. */
function readDraftHistoryEntries(refs: DraftHistoryRef[], cap: number, variant: string): DraftHistoryEntry[] {
  const entries: DraftHistoryEntry[] = [];
  for (const ref of refs) {
    if (entries.length >= cap) break;
    const entry = readDraftHistoryEntry(ref, variant);
    if (entry) entries.push(entry);
  }
  return entries;
}

/**
 * Lists one page of restorable historical points for `variant`: archived draft revisions (`drafts/<variant>.r<k>.json`)
 * and Review-filed timeline snapshots (`filed/<assetId>.<n>.json` for `variant`), merged into a single total chronological
 * order (`at DESC` with deterministic tie-breakers) and sliced after a single merged cursor (`{ at, k, id }`).
 */
export function listDraftHistoryPage(id: string, variant: string, opts: DraftHistoryPageOptions = {}): DraftHistoryPage {
  if (!DRAFT.test(variant)) return { entries: [], nextCursor: null, hasMore: false };
  const parsedCursor = opts.cursor !== undefined ? parseHistoryCursor(opts.cursor) : null;
  if (opts.cursor !== undefined && !parsedCursor) {
    return { entries: [], nextCursor: null, hasMore: false };
  }

  const pageLimit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit >= 1 ? Math.floor(opts.limit) : MAX_HISTORY_REVS + MAX_HISTORY_FILED;

  const { revs, filed } = draftHistoryRefs(id, variant);
  const merged = [...revs, ...filed].sort(compareHistoryKeys);
  const curKey = parsedCursor ? cursorSortKey(parsedCursor) : null;
  const afterCursor = curKey ? merged.filter((ref) => compareHistoryKeys(ref, curKey) > 0) : merged;

  // one extra readable entry tells whether there is a next page
  const read = readDraftHistoryEntries(afterCursor, pageLimit + 1, variant);
  const hasMore = read.length > pageLimit;
  const entries = read.slice(0, pageLimit);
  const nextCursor = hasMore && entries.length > 0 ? encodeHistoryCursor(cursorFromEntry(entries[entries.length - 1]!)) : null;
  return { entries, nextCursor, hasMore };
}

/**
 * Lists restorable historical points for `variant`: newest archived draft revisions (`drafts/<variant>.r<k>.json`)
 * and Review-filed timeline snapshots (`filed/<assetId>.<n>.json` for `variant`), sorted newest first (`b.at - a.at`).
 * Unpaginated, it keeps the newest `MAX_HISTORY_REVS` revisions and `MAX_HISTORY_FILED` snapshots; with `cursor` or `limit` it pages.
 */
export function listDraftHistory(id: string, variant: string, opts?: DraftHistoryPageOptions): DraftHistoryEntry[] {
  if (!DRAFT.test(variant)) return [];
  if (opts?.cursor !== undefined || opts?.limit !== undefined) {
    return listDraftHistoryPage(id, variant, opts).entries;
  }
  const { revs, filed } = draftHistoryRefs(id, variant);
  return [...readDraftHistoryEntries(revs, MAX_HISTORY_REVS, variant), ...readDraftHistoryEntries(filed, MAX_HISTORY_FILED, variant)].sort(compareHistoryKeys);
}

/**
 * Restores a Review-filed timeline (`filed/<assetId>.<n>.json`) as the current draft for `variant`.
 * Saves via `saveDraft`, which archives the current draft as a new `.r<k>.json` revision so the restore is undoable.
 * Returns `false` if the filed version does not exist or belongs to a different variant.
 */
export async function restoreFiledVersion(id: string, variant: string, assetId: string, n: number, opts?: { expectedRev?: number }): Promise<boolean> {
  if (!DRAFT.test(variant)) return false;
  const filed = readFiled(id, assetId, n);
  if (!filed || filed.variant !== variant) return false;
  await saveDraft(id, variant, { timeline: filed.timeline, notes: [`Restored from Review version ${n}`] }, opts);
  return true;
}

/** The Review version whose cut is exactly `tl`; null when the draft changed since, or was never filed. */
export function filedAs(id: string, name: string, tl: Timeline, reviewStep: Record<string, ReviewPreview> | null = readStep(id, "review")): ReviewPreview | null {
  const at = reviewStep?.[name];
  const filed = at && readFiled(id, at.assetId, at.n);
  return at && filed && filed.variant === name && JSON.stringify(filed.timeline) === JSON.stringify(tl) ? at : null;
}

const LOCAL_CACHE_PATH_KEYS = ["file_path", "filePath", "proxy_path", "proxyPath", "thumb_path", "thumbPath"] as const;

/** Strips transient Mac-local cache paths from a timeline source (used on both save and read). */
export function stripSourceCachePaths<T extends Record<string, unknown>>(s: T): T {
  let dirty = false;
  for (const key of LOCAL_CACHE_PATH_KEYS) {
    if (key in s) {
      dirty = true;
      break;
    }
  }
  if (!dirty) return s;
  const out = { ...s };
  for (const key of LOCAL_CACHE_PATH_KEYS) delete out[key];
  return out;
}

/**
 * Sanitizes timeline sources on read: ALWAYS strips transient Mac-local cache paths (`file_path`, `filePath`,
 * `proxy_path`, `proxyPath`, `thumb_path`, `thumbPath`) from every source, and strips `localPath` when another
 * workspace member (`!isOwner`) opens the draft.
 */
export function redactLocalPaths(tl: Timeline, isOwner: boolean): Timeline {
  let changed = false;
  const nextSources: Timeline["sources"] = {};
  for (const [k, s] of Object.entries(tl.sources)) {
    const raw = s as unknown as Record<string, unknown>;
    let clean = stripSourceCachePaths(raw);
    if (!isOwner && "localPath" in clean) {
      const { localPath: _, ...rest } = clean;
      clean = rest;
    }
    if (clean !== raw) changed = true;
    nextSources[k] = clean as unknown as Timeline["sources"][string];
  }
  return changed ? { ...tl, sources: nextSources } : tl;
}


/** The names of the edit's drafts, in order. */
export function draftNames(id: string): string[] {
  try {
    return readdirSync(path.join(editDir(id), "drafts"))
      .map((f) => f.replace(/\.json$/, ""))
      .filter((n) => DRAFT.test(n))
      // by number, so m2 comes before m10
      .sort((a, b) => a[0]!.localeCompare(b[0]!) || Number(a.slice(1)) - Number(b.slice(1)));
  } catch {
    return [];
  }
}

function normalizeEditMeta(e: EditMeta): EditMeta {
  const rev = typeof e.rev === "number" && Number.isInteger(e.rev) && e.rev >= 0 ? e.rev : 0;
  return { ...e, rev, bundle: { ...BUILT_IN_BUNDLE, ...e.bundle }, flags: { ...defaultFlags(), ...e.flags } };
}

function scanEditsFromDisk(): EditMeta[] {
  let ids: string[] = [];
  try {
    ids = readdirSync(root());
  } catch {
    /* no edit yet */
  }
  return ids.map(readEdit).filter((e): e is EditMeta => !!e);
}

function rebuildDirtyEditsIndex(): void {
  const db = editsIndexDb();
  const persistedDirty =
    (db.prepare("SELECT value FROM edits_index_meta WHERE key = 'dirty'").get() as { value: string } | undefined)?.value === "1";
  if (!editsIndexDirty && !persistedDirty) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    // cleared before the scan: a mark made from here on, in this process, is seen below and keeps the index dirty
    editsIndexDirty = false;
    // scanned inside the transaction: a mark made by another process after the scan would otherwise be cleared at commit
    const items = scanEditsFromDisk() as unknown as Parameters<typeof upsertEditIndex>[0][];
    db.prepare("DELETE FROM edits_index").run();
    for (const item of items) upsertEditIndex(item, db);
    db.prepare(
      "INSERT INTO edits_index_meta (key, value) VALUES ('bootstrapped', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
    ).run();
    if (!editsIndexDirty) db.prepare("DELETE FROM edits_index_meta WHERE key = 'dirty'").run();
    db.exec("COMMIT");
  } catch (err) {
    editsIndexDirty = true;
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** Every edit on the server, trashed ones too (served from SQLite `edits_index` with O(1) lookup). */
export function allEdits(): EditMeta[] {
  try {
    rebuildDirtyEditsIndex();
    rebuildEditsIndexIfEmpty(() => scanEditsFromDisk() as unknown as Parameters<typeof upsertEditIndex>[0][]);
    const rows = listEditsFromIndex({ includeTrashed: true }) as unknown as EditMeta[];
    return rows.map(normalizeEditMeta);
  } catch {
    return scanEditsFromDisk();
  }
}

function scanReviewEntriesFromDisk(): ReviewVideoIndexEntry[] {
  const entries: ReviewVideoIndexEntry[] = [];
  for (const e of scanEditsFromDisk()) {
    const review = readStep(e.id, "review");
    if (!review) continue;
    for (const [variant, preview] of Object.entries(review)) {
      if (!preview || typeof preview.assetId !== "string" || !preview.assetId) continue;
      entries.push({ assetId: preview.assetId, editId: e.id, variant, n: preview.n ?? 1 });
    }
  }
  return entries;
}

function scanEditByReviewAsset(assetId: string, owner?: string): { edit: EditMeta; variant: string; preview: ReviewPreview } | null {
  for (const e of scanEditsFromDisk()) {
    if (e.trashedAt) continue;
    if (owner !== undefined && ownerOf(e) !== owner) continue;
    const review = readStep(e.id, "review") ?? {};
    const hit = Object.entries(review).find(([, p]) => p.assetId === assetId);
    if (!hit) continue;
    try {
      replaceReviewVideoIndex(e.id, review);
    } catch {
      /* ignore best-effort index repair */
    }
    return { edit: e, variant: hit[0], preview: hit[1] };
  }
  return null;
}

/**
 * Finds the active (non-trashed) edit and variant that filed a Review video (`assetId`), optionally scoped to `owner`.
 * Uses the SQLite `review_video_index` (populated by `saveStep(id, "review", ...)` and one-time disk backfill) for O(1)
 * lookups without scanning all edits, with stale-entry repair and graceful disk-scan fallback if the index errors.
 */
export function findEditByReviewAsset(
  assetId: string,
  owner?: string,
): { edit: EditMeta; variant: string; preview: ReviewPreview } | null {
  if (!assetId) return null;
  try {
    if (reviewIndexDirty) {
      rebuildReviewVideoIndex(scanReviewEntriesFromDisk);
      reviewIndexDirty = false;
    } else {
      rebuildReviewVideoIndexIfEmpty(scanReviewEntriesFromDisk);
    }
    const rows = findReviewVideoIndexEntries(assetId);
    let sawStale = false;
    for (const row of rows) {
      const edit = readEdit(row.editId);
      if (!edit) {
        deleteReviewVideoIndex(row.editId);
        continue;
      }
      if (edit.trashedAt) continue;
      if (owner !== undefined && ownerOf(edit) !== owner) continue;
      const review = readStep(edit.id, "review") ?? {};
      const preview = review[row.variant];
      if (preview && preview.assetId === assetId) {
        return { edit, variant: row.variant, preview };
      }
      // Indexed edit's review.json changed externally: repair its index rows and check its other variants.
      replaceReviewVideoIndex(edit.id, review);
      sawStale = true;
      const moved = Object.entries(review).find(([, p]) => p.assetId === assetId);
      if (moved) return { edit, variant: moved[0], preview: moved[1] };
    }
    if (!sawStale) return null;
  } catch {
    /* index unavailable: fall through to disk scan */
  }
  return scanEditByReviewAsset(assetId, owner);
}

export interface EditRolePreloaded {
  sharedAccess?: SharedWorkspaceAccess;
  home?: string;
}

/**
 * Who `username` is to the edit (out of the trash): "owner" when its workspace is theirs, "member" when the team's
 * owner gave them the workspace it is in (Settings → Team → Access, read fresh), else null: they don't see it. Whether
 * they may change it is the AI Editor's Read & write (boot.ts WRITE_GATES); renaming and deleting are mayRename's.
 */
export async function editRole(
  username: string,
  e: EditMeta | null,
  preloaded?: EditRolePreloaded,
): Promise<"owner" | "member" | null> {
  if (!e || e.trashedAt) return null;
  const home = preloaded?.home ?? homeOf(username);
  if (e.workspaceId === home) return "owner";
  const owner = accountOf(e.workspaceId);
  if (!owner) return null;
  if (preloaded?.sharedAccess) {
    return preloaded.sharedAccess.has(owner, e.projectId) ? "member" : null;
  }
  return (await sharedTo({ username } as SessionUser, owner, e.projectId)) ? "member" : null;
}

/** Rename and delete: the edit's maker, or its workspace's owner. */
export const mayRename = (username: string, e: EditMeta, role: Awaited<ReturnType<typeof editRole>>): boolean => role === "owner" || e.createdBy === username;

/**
 * The account the edit's workspace is: its grade, styles, skills, context and Review are that account's, never the
 * maker's own (a member's edit is in the team owner's). An edit with no workspace id (a test's) is its maker's; a
 * workspace id no account has is its own name, as homeOf gives most accounts.
 */
export const ownerOf = (e: Pick<EditMeta, "createdBy"> & { workspaceId?: string }): string =>
  !e.workspaceId || homeOf(e.createdBy) === e.workspaceId ? e.createdBy : (accountOf(e.workspaceId) ?? e.workspaceId);

/**
 * Authoritative per-edit workspace RBAC (`role`, `off`, `read`) for `username` on edit `e`,
 * derived from the edit's own brand (`projectId`) and workspace (`workspaceId`), never from request headers.
 */
export async function editWorkspacePerms(
  username: string,
  e: Pick<EditMeta, "createdBy" | "workspaceId" | "projectId">,
): Promise<{ wsId?: string; perms: WorkspacePermissions | null }> {
  const owner = ownerOf(e);
  const brandId =
    e.workspaceId === homeOf(username)
      ? e.projectId
      : (await projectOf({ username: owner } as SessionUser))?.(e.projectId) || e.projectId;
  if (brandId) {
    const brandPerms = workspacePermissionsOf(username, brandId);
    if (brandPerms) return { wsId: brandId, perms: brandPerms };
  }
  if (e.workspaceId) {
    const wsPerms = workspacePermissionsOf(username, e.workspaceId);
    if (wsPerms) return { wsId: brandId || e.workspaceId, perms: wsPerms };
  }
  const ownerTeam = workspacesOf(username).find((w) => w.members.some((m) => m.username === owner && m.role === "owner"));
  if (ownerTeam) {
    return { wsId: brandId || ownerTeam.id, perms: workspacePermissionsOf(username, ownerTeam.id) };
  }
  return { wsId: brandId || e.workspaceId || undefined, perms: null };
}

/** A version's library, asset and workspace, while its asset is out of the trash. */
const libraryOf = (versionId: string) =>
  libraryDb()
    .prepare(
      `SELECT l.id AS library_id, l.workspace_id, a.id AS asset_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id
       JOIN libraries l ON l.id = a.library_id WHERE v.id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`,
    )
    .get(versionId) as { library_id: string; workspace_id: string; asset_id: string } | undefined;

/**
 * Whether `username` may see the clip as the Media Library's own routes would show it (library/routes.ts
 * libraryMedia): they read its library (readerOf), and for anyone but its owner every policy of its source says yes
 * (sources.ts canSee: a plug-in's gate, say one that shows a member only blurred footage). Its owner is never stopped here.
 */
export async function seesClip(username: string, versionId: string, row = libraryOf(versionId)): Promise<boolean> {
  const viewer = row ? await readerOf(username, row.library_id) : null;
  return !!row && !!viewer && (viewer.role === "owner" || (await canSee(viewer, assetRef(row.library_id, row.asset_id, versionId))));
}

/**
 * The workspace the versions' libraries are in, when they are all `username`'s own (out of the trash, in one
 * workspace). Null otherwise: the caller answers 404, as for a version that does not exist.
 */
export function sourcesWorkspace(username: string, versionIds: string[]): string | null {
  let ws: string | null = null;
  for (const id of versionIds) {
    const row = libraryOf(id);
    if (!row || !libraryRole(username, row.library_id) || (ws && ws !== row.workspace_id)) return null;
    ws = row.workspace_id;
  }
  return ws;
}

/**
 * sourcesWorkspace, also for footage in a workspace the team's owner gave `username` (givenLibrary) and
 * org-shared agency Stock/SFX/Music/Brand Kit libraries (`sharedAcrossOrg`): what an edit is made from.
 */
export async function editSources(username: string, versionIds: string[]): Promise<string | null> {
  const rows: { id: string; row: NonNullable<ReturnType<typeof libraryOf>> }[] = [];
  for (const id of versionIds) {
    const row = libraryOf(id);
    if (!row) return null;
    rows.push({ id, row });
  }
  if (!rows.length) return null;
  const seen = await Promise.all(rows.map(({ id, row }) => seesClip(username, id, row)));
  const candidates = [...new Set(rows.filter((_, idx) => seen[idx]).map(({ row }) => row.workspace_id))];
  const valid = candidates.filter((ws) =>
    rows.every(({ row }, idx) => (row.workspace_id === ws ? seen[idx]! : canReferenceLibraryFromWorkspace(username, row.library_id, ws))),
  );
  if (!valid.length) return null;
  if (valid.length === 1) return valid[0]!;
  const home = homeOf(username);
  if (home && valid.includes(home)) return home;
  return [...valid].sort()[0]!;
}

/** The ids among `versionIds` that are no Media Library clip this account can see: what a refusal of an edit's clips names. */
export async function missingClips(username: string, versionIds: string[]): Promise<string[]> {
  const seen = await Promise.all(
    versionIds.map(async (id) => {
      const row = libraryOf(id);
      return !!row && (await seesClip(username, id, row));
    }),
  );
  return versionIds.filter((_, i) => !seen[i]);
}

/**
 * What a step stopped for its footage says (worker.ts stillReadable). The owner of the edit's workspace is told which
 * clip and what happened to it, so they can put it right; anyone else gets the plain line, never the name of a clip
 * they may not see.
 */
export function footageStop(actor: string, e: EditMeta, variant: string, kind: string): string {
  const plain = "Some footage was deleted or cannot be read by this account";
  if (e.workspaceId !== homeOf(actor)) return plain;
  const { ids } = stepFootage(e, variant, kind);
  const state = libraryDb().prepare("SELECT a.title, a.trashed_at, a.left_hidden_at, l.workspace_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id JOIN libraries l ON l.id = a.library_id WHERE v.id = ?");
  const said = ids.flatMap((id) => {
    const row = state.get(id) as { workspace_id: string; title: string; trashed_at: number | null; left_hidden_at: number | null } | undefined;
    if (!row) return [`“${id}” is not a clip in the Media Library`];
    if (row.workspace_id !== e.workspaceId) return [];
    if (row.trashed_at != null) return [`“${row.title}” is in the trash`];
    return row.left_hidden_at != null ? [`“${row.title}” is hidden. Check which folders are left out in Settings → Folders`] : [];
  });
  return said.length ? `${plain}: ${said.slice(0, 5).join("; ")}`.slice(0, 500) : plain;
}

/** Every library clip the edit uses: its footage, its song, its intro and each draft's B-roll (a timeline's sources except edit-own cards and uningested local clips). */
export function clipsOf(e: EditMeta): string[] {
  const out = new Set([...e.sources, ...(e.song ? [e.song] : []), ...(e.intro ? [e.intro.source, ...(e.intro.reaction ? [e.intro.reaction] : [])] : [])]);
  for (const n of draftNames(e.id)) for (const [id, s] of Object.entries(readDraft(e.id, n)?.timeline.sources ?? {})) if (!s.file && !s.local) out.add(id);
  return [...out];
}

/**
 * Whether `username` may make, change, run or watch the edit: its workspace is theirs, or they may see every clip it
 * uses (seesClip). A teammate refused one clip gets the not-found the library gives for it.
 */
export async function seesEdit(username: string, e: EditMeta): Promise<boolean> {
  if (e.workspaceId === homeOf(username)) return true;
  const ids = clipsOf(e);
  return !ids.length || (await editSources(username, ids)) === e.workspaceId;
}

const BUILT_IN_ITEMS: Record<EditSlot, EditItem[]> = {
  designSystem: [{ id: "plain", title: "Plain", from: null }],
  grade: [{ id: "none", title: "No grade", from: null }],
  voiceMix: [{ id: "level", title: "Level only", from: null }],
  sfxSet: [
    { id: "library", title: "From my library", from: null },
    { id: "none", title: "No sound effects", from: null },
  ],
};

/**
 * One account's default choices, one file: $DATA_DIR/editor-defaults/<username>.json. `by` holds each workspace's own
 * (its id → the slots chosen there). The slots beside it are the ones chosen before the defaults were per workspace:
 * what a request with no workspace still reads and writes (a person with none).
 */
type Chosen = Partial<EditBundle> & { by?: Record<string, Partial<EditBundle>> };
const defaultsFile = (username: string) => path.join(env.dataDir, "editor-defaults", `${username}.json`);
const USER = /^[a-zA-Z0-9._-]{1,64}$/;

function keptDefaults(username: string): Chosen {
  try {
    return JSON.parse(readFileSync(defaultsFile(username), "utf8")) as Chosen;
  } catch {
    return {};
  }
}

/**
 * What the account chose in `workspace`. The first read since the defaults became per workspace gives every workspace
 * the account has then what it had chosen before, so nothing changes until one is changed; a workspace made later has
 * no entry and starts from the app's defaults.
 */
export async function chosenDefaults(username: string, workspace?: string): Promise<Partial<EditBundle>> {
  if (!USER.test(username)) return {};
  const { by, ...before } = keptDefaults(username);
  if (!workspace) return before;
  if (by || !Object.keys(before).length) return { ...by?.[workspace] };
  const have = [...(await ownedProjects(username)), ...(await sharedProjects(username))];
  const seeded = Object.fromEntries(have.map((p) => [p.id, { ...before }]));
  await writeJsonAtomic(defaultsFile(username), { ...before, by: seeded });
  return { ...seeded[workspace] };
}

/** Sets the account's default for one slot in `workspace` to an item, or clears it (null) back to the pack's or the built-in one. */
export async function setChosenDefault(username: string, slot: EditSlot, id: string | null, workspace?: string): Promise<void> {
  if (!USER.test(username)) throw new Error("Bad account name");
  const chosen = await chosenDefaults(username, workspace);
  if (id === null) delete chosen[slot];
  else chosen[slot] = id;
  // read again: the read above may have just given each workspace its starting values
  const { by } = keptDefaults(username);
  await mkdir(path.dirname(defaultsFile(username)), { recursive: true });
  await writeJsonAtomic(defaultsFile(username), workspace ? { ...keptDefaults(username), by: { ...by, [workspace]: chosen } } : { ...chosen, ...(by ? { by } : {}) });
}

/**
 * The installed packs an edit may use: switched on and not delisted. The editor is not per project, so a pack limited
 * to some projects still counts; its project scope is cleared before packOn checks it.
 */
const usablePacks = async (username: string) => (await listInstalled(username)).filter((p) => packOn({ ...p, projectId: undefined, projectIds: undefined }));

/**
 * The editor defaults of one account in `workspace`: the items each slot can take (built-in, then its installed
 * packs'), the choices made in that workspace, and the set a new edit there gets. For each slot that set is the choice,
 * else the first installed pack's default for it, else the built-in item; a choice or default naming an item no longer
 * installed is skipped. No `workspace`: the account's choices from before they were per workspace.
 */
export async function editorDefaults(username: string, workspace?: string): Promise<EditorDefaults> {
  const items = structuredClone(BUILT_IN_ITEMS);
  const packs = await usablePacks(username);
  for (const p of packs) {
    const add = (slot: EditSlot, list?: { name: string; title: string }[]) => {
      for (const i of list ?? []) if (!items[slot].some((x) => x.id === i.name)) items[slot].push({ id: i.name, title: i.title, from: p.name });
    };
    add("grade", p.grades);
    add("voiceMix", p.voiceMixes);
    add("sfxSet", p.sfxSets);
  }
  const chosen = await chosenDefaults(username, workspace);
  const bundle = { ...BUILT_IN_BUNDLE };
  // sound effects: "From my library" is the default once the workspace's library has some; the built-in is "No sound effects"
  const sfxDefault = (await libraryHasSounds(username, workspace)) ? "library" : BUILT_IN_BUNDLE.sfxSet;
  for (const slot of EDIT_SLOTS) {
    const candidates = [chosen[slot], ...packs.map((p) => p.editorDefaults?.[slot])];
    bundle[slot] = candidates.find((id): id is string => !!id && items[slot].some((i) => i.id === id)) ?? (slot === "sfxSet" ? sfxDefault : BUILT_IN_BUNDLE[slot]);
  }
  return { bundle, chosen, items };
}

/**
 * The colour grade an edit was made with, as CDL maths for the preview and the OTIO. The built-in "none" and a grade
 * the creator no longer has installed both give undefined (no grade).
 */
export async function gradeOf(username: string, bundle: EditBundle): Promise<Cdl | undefined> {
  if (bundle.grade === BUILT_IN_BUNDLE.grade) return undefined;
  for (const p of await usablePacks(username)) {
    const g = p.grades?.find((x) => x.name === bundle.grade);
    if (g) return g.cdl;
  }
  return undefined;
}

/** A B-roll collection that is not the user's to read: the routes answer 404. */
export class NoCollection extends Error {}

/** A collection `username` may read in workspace `ws`, for B-roll: their own library's, or one given to them. */
async function collectionOk(username: string, ws: string, id: string): Promise<boolean> {
  const row = libraryDb().prepare("SELECT l.id, l.workspace_id FROM collections c JOIN libraries l ON l.id = c.library_id WHERE c.id = ?").get(id) as
    | { id: string; workspace_id: string }
    | undefined;
  return !!row && row.workspace_id === ws && (!!libraryRole(username, row.id) || (await givenLibrary(username, row.id)));
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : undefined);
const num = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined);

/** The edit's effective animation style id: its own override (`null` explicitly clears it), else its editing style's. */
export const animationOf = (e: Pick<EditMeta, "animation" | "style">): string | undefined =>
  e.animation === null ? undefined : (e.animation || e.style?.animation || undefined);

/** The brief fields of a body, cleaned; a field that is absent or of the wrong type is left out. Throws on a B-roll collection or animation style the user can't read. */
export async function cleanBrief(body: Record<string, unknown>, username: string, ws: string, owner = username): Promise<Partial<EditBrief>> {
  const out: Partial<EditBrief> = {};
  const name = text(body.name, 120);
  if (name) out.name = name;
  const brief = text(body.brief, 20_000);
  if (brief !== undefined) out.brief = brief;
  const script = text(body.script, MAX_SCRIPT_CHARS);
  if (script !== undefined) out.script = script;
  const versions = num(body.versions, 1, MAX_VERSIONS);
  if (versions !== undefined) out.versions = Math.round(versions);
  const targetS = num(body.targetS, 0, 3600);
  if (targetS !== undefined) out.targetS = Math.round(targetS);
  // short videos from a long recording: how many to find. Kept only when asked for, so every other edit is as it was
  const moments = num(body.moments, 0, MAX_MOMENTS);
  if (moments !== undefined && Math.round(moments) >= 1) out.moments = Math.round(moments);
  if (typeof body.shape === "string" && Object.hasOwn(MOMENT_SHAPES, body.shape)) out.shape = body.shape as MomentShape;
  if (body.brollCollectionId === null) out.brollCollectionId = null;
  else if (typeof body.brollCollectionId === "string") {
    if (!(await collectionOk(username, ws, body.brollCollectionId))) throw new NoCollection("B-roll folder not found");
    out.brollCollectionId = body.brollCollectionId;
  }
  if (body.animation === null) out.animation = null;
  else if (typeof body.animation === "string" && body.animation.trim()) {
    const id = body.animation.trim();
    const activeWs = (await currentWorkspaceId({ username } as SessionUser)) ?? undefined;
    const foundAnim =
      (activeWs && findAnimation(owner, id, activeWs)) ||
      findAnimation(owner, id, ws) ||
      readStyles(owner).animation?.some((a) => a.id === id);
    if (!foundAnim) throw new NoStyle("Animation style not found");
    out.animation = id;
  }
  // null or [] = its workspace's language again (none there: the person's own list); anything not a list of codes is ignored
  if (body.languages === null) out.languages = [];
  else if (Array.isArray(body.languages) && body.languages.every(isLanguage)) out.languages = [...new Set(body.languages as string[])].slice(0, 5);
  // planned from the brief, not cut around speech (plan.ts); kept only when asked for, so every other edit is as it was
  if (body.plan === true) out.plan = true;
  else if (body.plan === false) out.plan = false;
  // a song the person may read in this workspace; anything else is left out
  if (body.song === null) out.song = null;
  else if (typeof body.song === "string" && (await editSources(username, [body.song])) === ws) out.song = body.song;
  // an intro whose clips the person may read in this workspace; anything else is left out
  if (body.intro === null) out.intro = null;
  else if (body.intro && typeof body.intro === "object" && typeof (body.intro as EditIntro).source === "string") {
    const b = body.intro as Record<string, unknown>;
    const ids = [b.source as string, ...(typeof b.reaction === "string" ? [b.reaction] : [])];
    if ((await editSources(username, ids)) === ws) {
      const seconds = num(b.seconds, 3, 300);
      out.intro = {
        source: ids[0]!,
        ...(seconds !== undefined ? { seconds: Math.round(seconds) } : {}),
        ...(ids[1] ? { reaction: ids[1] } : {}),
        ...(typeof b.corner === "string" && (PIP_CORNERS as readonly string[]).includes(b.corner) ? { corner: b.corner as PipCorner } : {}),
      };
    }
  }
  const voice = cleanVoice(body.voice);
  if (voice) out.voice = voice;
  const punch = num((body.framing as { punch?: unknown } | undefined)?.punch, 1, 2);
  if (punch !== undefined) out.framing = { punch };
  // only the flags the app or a loaded plug-in declares, each one a boolean; the others are ignored
  if (body.flags && typeof body.flags === "object" && !Array.isArray(body.flags)) {
    const given = body.flags as Record<string, unknown>;
    out.flags = Object.fromEntries(allFlags().flatMap((f) => (typeof given[f.id] === "boolean" ? [[f.id, given[f.id] as boolean]] : [])));
  }
  if (body.steps !== undefined) {
    const steps = cleanSteps(body.steps);
    if (typeof steps !== "string") out.steps = steps;
  }
  return out;
}

const FX = /^(off|[a-z][a-z0-9]{1,20})$/;
/** An EditVoice from a body, or undefined: an enhancer id (checked when the voice is made), recordings' picks and shares. */
export function cleanVoice(v: unknown): EditVoice | undefined {
  const x = v as { fx?: unknown; per?: unknown; mix?: unknown } | null;
  if (!x || typeof x !== "object" || typeof x.fx !== "string" || !FX.test(x.fx)) return undefined;
  const pairs = (o: unknown) => (o && typeof o === "object" && !Array.isArray(o) ? Object.entries(o).slice(0, MAX_SOURCES) : []);
  const per = Object.fromEntries(pairs(x.per).filter(([, f]) => typeof f === "string" && FX.test(f)));
  const mix = Object.fromEntries(pairs(x.mix).flatMap(([k, m]) => (typeof m === "number" && Number.isFinite(m) ? [[k, Math.round(Math.min(1, Math.max(0, m)) * 20) / 20]] : [])));
  return { fx: x.fx, ...(Object.keys(per).length ? { per } : {}), ...(Object.keys(mix).length ? { mix } : {}) };
}

/**
 * EditMeta.byTool once `patch` set the name or the brief: a field an AI's tool wrote (`tool`) is listed, one the person
 * wrote themselves is theirs again. No key when neither is a tool's.
 */
export function byToolAfter(was: EditMeta["byTool"], patch: Partial<EditBrief>, tool: boolean): Pick<EditMeta, "byTool"> {
  const set = (["name", "brief"] as const).filter((k) => patch[k] !== undefined);
  const now = [...(was ?? []).filter((k) => !set.includes(k)), ...(tool ? set : [])];
  return now.length ? { byTool: now } : {};
}

/** An editing style that is not there: the routes answer 404. */
export class NoStyle extends Error {}

/**
 * What an editing style gives an edit in workspace `ws`: its choices, and the copy the edit keeps. `username` is the
 * account the workspace is (ownerOf): the style and grades are its. A B-roll folder the edit cannot read and a grade
 * that account no longer has are left out, not an error. `on` is an edit that already exists (PATCH): where the style
 * names no folder or grade, that edit keeps its own. `workspace`: the one a new edit is made in (its defaults).
 */
export async function styleFields(username: string, ws: string, id: string, on?: Pick<EditMeta, "bundle" | "brollCollectionId">, workspace?: string): Promise<Partial<EditMeta>> {
  const s = findStyle(username, id, workspace);
  if (!s) throw new NoStyle("Editing style not found");
  const d = await editorDefaults(username, workspace);
  return {
    versions: s.versions,
    targetS: s.targetS,
    framing: { punch: s.punch },
    brollCollectionId: s.brollCollectionId && (await collectionOk(username, ws, s.brollCollectionId)) ? s.brollCollectionId : (on?.brollCollectionId ?? null),
    bundle: { ...(on?.bundle ?? d.bundle), ...(s.grade && d.items.grade.some((i) => i.id === s.grade) ? { grade: s.grade } : {}) },
    ...(s.steps ? { steps: s.steps } : {}),
    // always set, so a style that names none takes another style's size off an edit
    size: s.size ?? null,
    style: styleCopy(s),
  };
}

/** The workspace of uploads `username` started and has not finished, all in one; null otherwise. */
async function uploadsWorkspace(username: string, uploadIds: string[]): Promise<string | null> {
  let ws: string | null = null;
  for (const id of uploadIds) {
    const row = libraryDb()
      .prepare("SELECT u.library_id, l.workspace_id FROM uploads u JOIN libraries l ON l.id = u.library_id WHERE u.id = ? AND u.created_by = ? AND u.state IN ('open', 'finishing')")
      .get(id, username) as { library_id: string; workspace_id: string } | undefined;
    if (!row || (ws && ws !== row.workspace_id)) return null;
    if (!libraryRole(username, row.library_id) && !(await givenLibrary(username, row.library_id))) return null;
    ws = row.workspace_id;
  }
  return ws;
}

/** Per-edit serialization chains so concurrent saves to different edits run in parallel while writes to the same edit never race. */
const editChains = new Map<string, Promise<void>>();

/** Runs `fn` serialized per `editId`: concurrent writes on the same edit never cross, while different edits execute in parallel. */
export function serialFor<T>(editId: string, fn: () => Promise<T>): Promise<T> {
  const prev = editChains.get(editId) ?? Promise.resolve();
  const run = prev.then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  editChains.set(editId, tail);
  void tail.then(() => {
    if (editChains.get(editId) === tail) editChains.delete(editId);
  });
  return run;
}

/** Backwards-compatible global serialization helper for callers without a per-edit key. */
export function serial<T>(fn: () => Promise<T>): Promise<T> {
  return serialFor("__global__", fn);
}

/**
 * An upload finished as `versionId`: the edit waiting on it notes that, and once its last clip is in, its clips become
 * its sources and it starts (the phone that picked them need not be open). Edits are found by a scan of all of them.
 */
export function uploadFinished(uploadId: string, versionId: string): Promise<void> {
  const found = allEdits().find((x) => !x.trashedAt && x.uploads?.some((u) => u.id === uploadId));
  if (!found) return Promise.all([...editChains.values()]).then(() => undefined);
  return serialFor(found.id, async () => {
    const e = readEdit(found.id);
    if (!e || e.trashedAt || !e.uploads?.some((u) => u.id === uploadId)) return;
    const uploads = e.uploads.map((u) => (u.id === uploadId ? { ...u, version: versionId } : u));
    if (uploads.some((u) => !u.version)) return void (await saveEdit({ ...e, uploads }));
    const { uploads: _, ...rest } = e;
    // footage added while it waited (PATCH addSources) stays with the uploads'
    await saveEdit({ ...rest, sources: [...new Set([...uploads.map((u) => u.version!), ...e.sources])] });
    enqueueJob(libraryDb(), e.workspaceId, `${e.id}:`, "analyze", e.createdBy, true, "edit_jobs");
  }).catch((err) => console.error("editor: an edit waiting on uploads", err));
}

/** The plug-ins off in the workspace a new edit is made in (its own, else the one the request works in): their steps are left out. `owner`: whose workspace it is. */
async function stepsOffIn(username: string, owner: string, projectId?: string): Promise<string[]> {
  const ws = projectId ?? (await currentWorkspaceId({ username } as SessionUser));
  return ws ? ((await pluginsOffIn([{ id: ws, owner }]))[ws] ?? []) : [];
}

/** Scripted recordings form a sequence. A repeated recording is another occurrence in that sequence. */
export function initialSources(body: Record<string, unknown>): string[] {
  const sources = Array.isArray(body.sources) ? body.sources.filter((s): s is string => typeof s === "string") : [];
  const distinct = [...new Set(sources)];
  if (distinct.length === sources.length || typeof body.script !== "string" || !body.script.trim()) return distinct;
  const audio = libraryDb().prepare(`SELECT COUNT(*) AS n FROM asset_versions v JOIN assets a ON a.id = v.asset_id
    WHERE v.id IN (SELECT value FROM json_each(?)) AND a.kind = 'audio'`).get(JSON.stringify(distinct)) as { n: number };
  return audio.n === distinct.length ? sources : distinct;
}

/**
 * A new edit of `sources` for `username`, or null when a source is not theirs to read. `tool`: an AI's tool made it, so
 * its name and brief are not the person's own words. Footage of a workspace the team's owner gave them makes an edit
 * in that workspace only (`projectId` must be it), with that workspace's defaults, plug-in steps and styles (ownerOf).
 */
export async function createEdit(username: string, body: Record<string, unknown>, tool = false, projectId?: string, emptyIn?: string): Promise<EditMeta | null> {
  const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === "string"))] : []);
  // `emptyIn`: an edit with no footage yet in that workspace (POST /api/editor/empty): clips are put on its timeline by hand
  const sources = emptyIn ? [] : initialSources(body);
  const uploads = sources.length || emptyIn ? [] : ids(body.uploads);
  const count = sources.length || uploads.length;
  if ((!count && !emptyIn) || count > MAX_SOURCES) return null;
  const ws = emptyIn ?? (sources.length ? await editSources(username, sources) : await uploadsWorkspace(username, uploads));
  if (!ws) return null;
  const account = ws === homeOf(username) ? username : accountOf(ws);
  // a member's edit is in the given workspace it was asked in, so it shows there and nowhere else
  if (!account || (account !== username && !(projectId && (await sharedTo({ username } as SessionUser, account, projectId))))) return null;
  const now = Date.now();
  const brief = await cleanBrief(body, username, ws, account);
  // `style` names an editing style: its choices go under the request's own. No `style` key at all: none, as before.
  const styled = typeof body.style === "string" ? await styleFields(account, ws, body.style, undefined, projectId) : {};
  const e: EditMeta = {
    id: randomUUID(),
    workspaceId: ws,
    ...(projectId ? { projectId } : {}),
    createdBy: username,
    createdAt: now,
    updatedAt: now,
    sources,
    ...(uploads.length ? { uploads: uploads.map((id) => ({ id })) } : {}),
    name: UNNAMED,
    brief: "",
    script: "",
    versions: 1,
    targetS: 0,
    brollCollectionId: null,
    framing: { punch: 1.15 },
    bundle: (await editorDefaults(account, projectId)).bundle,
    steps: chosenSteps(account, await stepsOffIn(username, account, projectId)),
    ...styled,
    ...brief,
    flags: { ...defaultFlags(), ...brief.flags },
    ...byToolAfter(undefined, brief, tool),
    ...(aiScope.getStore() ? { ai: aiScope.getStore() } : {}),
  };
  mkdirSync(path.dirname(fileOf(e.id)), { recursive: true });
  await saveEdit(e);
  e.rev = 1;
  // New edit opens on the style used last; an explicit null (None picked there) forgets it
  if (e.style || body.style === null) rememberStyle(username, e.style?.id ?? null);
  return e;
}

/**
 * Runs one step of an edit with its AI calls added to its job's spend (usage.json beside the edit), also when it fails or
 * waits. Written on a per-edit chain: an edit's versions run their steps side by side without blocking other edits.
 */
export async function spending<T>(job: { id: number; version_id: string | null }, fn: () => Promise<T>): Promise<T> {
  const used: Tally = { calls: 0, tokens: 0, costUsd: 0 };
  try {
    return await tallyInto(used, fn);
  } finally {
    const id = (job.version_id ?? "").split(":")[0]!;
    if (used.calls && readEdit(id)) {
      await serialFor(`usage:${id}`, async () => {
        const all = readStep(id, "usage") ?? {};
        const had = all[job.id] ?? { calls: 0, tokens: 0, costUsd: 0 };
        all[job.id] = { calls: had.calls + used.calls, tokens: had.tokens + used.tokens, costUsd: had.costUsd + used.costUsd };
        await saveStep(id, "usage", all);
      }).catch((e) => console.warn(`[editor] usage ${id}: ${e}`));
    }
  }
}

interface JobDbRow {
  id: number;
  version_id: string;
  kind: string;
  state: EditJob["state"];
  attempts: number;
  error: string | null;
}

export type StepErrorKind = "user" | "internal";

export type StepErrorInput =
  | string
  | Error
  | { message?: string | null; stepErrorKind?: StepErrorKind }
  | null
  | undefined;

/**
 * A step error with an explicit audience:
 * - `"user"`: written for a person to read (always returned by `plainWhy`).
 * - `"internal"`: program/runtime detail kept for logs only (always hidden by `plainWhy`).
 */
export class StepError extends Error {
  readonly stepErrorKind: StepErrorKind;

  constructor(message: string, kind: StepErrorKind = "user", options?: ErrorOptions) {
    super(message, options);
    this.name = "StepError";
    this.stepErrorKind = kind;
  }
}

/** Returns the structured error kind when present on an error object, or null for untyped errors/logs. */
export function stepErrorKind(error: StepErrorInput): StepErrorKind | null {
  if (!error || typeof error !== "object") return null;
  const kind = (error as { stepErrorKind?: unknown }).stepErrorKind;
  return kind === "user" || kind === "internal" ? kind : null;
}

// Legacy fallback for untyped errors and historical job logs: detects program output (multiple lines, file paths,
// system/JS error names, encoder/SQLite diagnostics) rather than a user-facing line.
const PRINTED =
  /\n|(^|[\s'"(:=])(\/|[A-Za-z]:\\)[\w.-]+[/\\]|\bE(NOENT|ACCES|PERM|EXIST|NOSPC|PIPE|CONN\w+|TIMEDOUT|MFILE|BUSY|ISDIR|NOTDIR|IO)\b|\b[A-Z][A-Za-z]*(Error|Exception)\b|SQLITE_|\[[^\]]* @ 0x|^\[|Unexpected (token|end|identifier)|Cannot read propert|is not (a function|iterable|defined|valid JSON)|constraint failed|database is locked|fetch failed|exited( with)?( code)? \d|Invalid (data|argument)|Conversion failed|Error (opening|while|initializing)|Unknown encoder|No such filter|does not contain any stream|Could not write header|Too many packets buffered|Broken pipe|moov atom not found/;

/**
 * Why a step failed, as a person may read it: checks structured `stepErrorKind` first, then falls back to legacy
 * text detection for untyped errors and historical rows. Program output stays in the job's row for the log; the page
 * and chat say only that the step failed.
 */
export function plainWhy(error: StepErrorInput): string | null {
  const kind = stepErrorKind(error);
  const raw = typeof error === "string" ? error : error && typeof error === "object" ? error.message : null;
  const s = raw?.trim();
  if (!s) return null;
  if (kind === "user") return s;
  if (kind === "internal") return null;
  return !PRINTED.test(s) ? s : null;
}

export function jobsOf(id: string): EditJob[] {
  const rows = libraryDb().prepare("SELECT id, version_id, kind, state, attempts, error, actor, device FROM edit_jobs WHERE edit_id = ? ORDER BY id").all(id) as unknown as Array<JobDbRow & { actor: string | null; device: string | null }>;
  const spent = readStep(id, "usage") ?? {};
  return rows.map((r) => {
    // running on a computer: what it last said (work/place.ts), else which computer holds it
    const p = r.state === "running" ? progressOf(r.id) : undefined;
    const progress = p ? { device: p.device, done: p.done, total: p.total, leftS: p.leftS } : r.state === "running" && r.device ? { device: deviceName(r.device) } : undefined;
    // queued: why no computer has taken it, when none that runs it can read its files (reach.ts)
    // queued after a failed try (finishJob keeps its error; a step's own wait gives its try back, jobs.ts defer): says so
    const why = plainWhy(r.error);
    const again = r.state === "queued" && r.attempts > 0 && why ? `Trying again after: ${why}` : undefined;
    const line = r.state === "running" ? (p?.line ?? lineOf(r.id)) : [again, r.state === "queued" && r.actor ? waitLine(r.actor, r) : undefined].filter(Boolean).join(" · ") || undefined;
    // queued with no reader and a server copy to download: the chat asks to turn Downloads on (reach.ts downloadsAsk)
    const downloads = r.state === "queued" && r.actor ? downloadsAsk(r) : undefined;
    const usage = spent[r.id];
    // the cards step of an edit in passes waits on its look sheet for the person's go (cards/step.ts)
    const st = r.kind === "cards" && r.state === "queued" ? readCards(id, r.version_id.slice(id.length + 1)) : null;
    const sheet = st?.sheet && !st.go ? { at: st.sheet.at } : undefined;
    return { id: r.id, kind: r.kind, variant: r.version_id.slice(id.length + 1), state: r.state, attempts: r.attempts, error: why, ...(line ? { line } : {}), ...(progress ? { progress } : {}), ...(downloads ? { downloads } : {}), ...(usage ? { usage } : {}), ...(sheet ? { sheet } : {}) };
  });
}

export function summaryOf(e: EditMeta, drafts?: string[]): EditSummary {
  // a step the person stopped is saved as failed with "Stopped" (worker.ts): `stopped` keeps it off Home's failed list
  // active rows beat higher-id rows from an earlier run because reruns update edit_jobs in place (UNIQUE(version_id, kind))
  const row = libraryDb()
    .prepare("SELECT id, kind, state, error = 'Stopped' AS stopped FROM edit_jobs WHERE edit_id = ? AND kind != 'materialize' ORDER BY CASE state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, id DESC LIMIT 1")
    .get(e.id) as
    { id: number; kind: EditJob["kind"]; state: EditJob["state"]; stopped: number | null } | undefined;
  const last = row ? { id: row.id, kind: row.kind, state: row.state, ...(row.stopped ? { stopped: true as const } : {}) } : null;
  const costUsd = Object.values(readStep(e.id, "usage") ?? {}).reduce((n, u) => n + u.costUsd, 0);
  // every run starts with analyze: a version with none was cut by hand on an empty timeline
  const analyzed = row?.kind === "analyze" || (!!row && !!libraryDb().prepare("SELECT 1 FROM edit_jobs WHERE edit_id = ? AND kind = 'analyze' LIMIT 1").get(e.id));
  const allDrafts = drafts ?? draftNames(e.id);
  const handMade = !analyzed && allDrafts.length > 0;
  const activeDrafts = allDrafts.filter((n) => !e.marks?.[n]?.trashedAt);
  const cutAt = lastCutCompletedAt(e.id, activeDrafts);
  return { id: e.id, name: e.name, createdBy: e.createdBy, ...makerOf(e), createdAt: e.createdAt, updatedAt: e.updatedAt, sources: e.sources, ...(e.uploads ? { uploads: e.uploads } : {}), last, ...(costUsd ? { costUsd } : {}), ...(handMade ? { handMade: true as const } : {}), ...(cutAt !== undefined ? { lastCutCompletedAt: cutAt } : {}) };
}

/** Who made it, by name and picture, where the edit's workspace has a team: one person's own edits carry none. */
function makerOf(e: EditMeta): Pick<EditSummary, "maker"> {
  if (!ownedTeamWithMembers(ownerOf(e))) return {};
  const u = findUser(e.createdBy);
  return { maker: { name: nameOf(e.createdBy), picture: u ? pictureOf(u) : null } };
}

const nameOf = (username: string) => {
  const user = findUser(username);
  return user ? shownName(user) : username;
};

/** Attaches local Review preview path/device/size from Review metadata when `viewer` is the person who filed it. */
export function enrichPreview(p: ReviewPreview, viewer: string, owner: string): ReviewPreview {
  if (viewer !== (p.by ?? owner)) return p;
  const m = readMetaSync(p.assetId);
  const v = m?.versions.find((x) => x.n === p.n);
  if (!v || v.removed || !v.local) return p;
  if (m!.versions.some((x) => x.n > v.n && x.local === v.local && x.localDeviceId === v.localDeviceId)) return p;
  return {
    ...p,
    local: v.local,
    ...(v.localDeviceId ? { localDeviceId: v.localDeviceId } : {}),
    ...(typeof v.bytes === "number" ? { bytes: v.bytes } : {}),
  };
}

export function viewOf(e: EditMeta, viewer = ownerOf(e)): Edit {
  const { trashedAt: _, ...meta } = e;
  delete meta.byTool; // the server's own mark (finished.ts): `meta` is this call's own copy
  const a = readStep(e.id, "analysis");
  const p = readStep(e.id, "plan");
  const drafts = draftNames(e.id);
  const cards = cardsView(e.id, drafts);
  const jobs = jobsOf(e.id);
  const passes = passesView(e, drafts, jobs.some((j) => j.kind !== "materialize" && (j.state === "queued" || j.state === "running")));
  const stepDefs = availableSteps(viewer);
  const owner = ownerOf(e);
  const rawPreviews = readStep(e.id, "review") ?? {};
  const previews = Object.fromEntries(Object.entries(rawPreviews).map(([k, pv]) => [k, enrichPreview(pv, viewer, owner)]));
  return {
    ...meta,
    ...summaryOf(e, drafts),
    jobs,
    eyeline: e.eyeline ?? {},
    ...(a?.eyeline ? { eyelineFound: a.eyeline } : {}),
    drafts,
    sentences: a?.sentences.length ?? 0,
    lines: p?.lines ?? [],
    plans: p?.plans ?? [],
    notes: [...(a?.notes ?? []), ...(p?.notes ?? [])],
    ...(p?.coverage ? { coverage: p.coverage } : {}),
    previews,
    ...askedBy(e),
    flagDefs: allFlags(),
    ...(stepDefs.length ? { stepDefs } : {}),
    ...(cards ? { cards } : {}),
    ...(passes ? { passes } : {}),
  };
}

/** Who asked for each version's newest cut, by name, where the workspace has a team (summaryOf's `maker`). */
function askedBy(e: EditMeta): Pick<Edit, "askedBy"> {
  const filed = Object.entries(readStep(e.id, "review") ?? {}).filter(([, p]) => p.by);
  return filed.length && ownedTeamWithMembers(ownerOf(e)) ? { askedBy: Object.fromEntries(filed.map(([v, p]) => [v, nameOf(p.by!)])) } : {};
}

/** Deletes edits trashed before `before`, with their steps. Returns how many went. */
export async function purgeEdits(before: number): Promise<number> {
  const gone = allEdits().filter((e) => e.trashedAt && e.trashedAt < before);
  for (const e of gone) await purgeEdit(e.id);
  return gone.length;
}

/** Deletes one edit for good, with its steps and files (stop its work first: worker.ts stopEdit). */
export async function purgeEdit(id: string): Promise<void> {
  libraryDb().prepare("DELETE FROM edit_jobs WHERE edit_id = ?").run(id);
  await serialFor(id, async () => {
    // Personal notes are kept outside the shared editing folder. Erase only this edit's notes.
    const dir = editPreferencesDir();
    if (existsSync(dir)) {
      for (const user of await readdir(dir, { withFileTypes: true })) {
        if (user.isDirectory()) await rm(path.join(dir, user.name, id + ".json"), { force: true });
      }
    }
    await rm(path.dirname(fileOf(id)), { recursive: true, force: true });
  });
  try {
    deleteEditIndex(id);
  } catch {
    reviewIndexDirty = true;
    markEditsIndexDirty();
  }
}
