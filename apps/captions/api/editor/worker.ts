import { rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { CARDS_DRAW_KIND, type DeviceJob } from "../../contracts/devices";
import { isLimitLine, limitLine } from "../../contracts/plans";
import { AiProviderError, aiScope } from "../ai-complete";
import { MacClaudeError, usageIn } from "../lib/mac-claude";
import { canClaimFor, deviceOf, isOnline, isSharedDevice, listDevices, ownerHasSharedDevice } from "../lib/devices";
import { projectOf } from "../lib/project-of";
import { announce } from "../lib/sync";
import { libraryDb } from "../library/db";
import { defer, enqueueJob, extendLease, finishJob, heldBy, type JobRow, parkJob, requeueExpired } from "../library/jobs";
import { NEEDS_DISK } from "../work/cache";
import { NeedsKey } from "../library/transcribe";
import type { SessionUser } from "../users";
import { animatorExists, failAnimatorDraw, finishAnimatorDraw, isAnimatorVersion } from "../animator-store";
import { Waiting } from "./analyze";
import { macRejectedLongCard, scriptThrew } from "./cards/device";
import { readCards } from "./cards/state";
import { editStopped, runEnded } from "./ended";
import { backgroundSteps, claimableBy, claimStep, coreKinds, coreSteps, nextFor, nextKinds, releaseQuietDevices, type StepRun } from "./engine";
import { jobFiles } from "./reach";
import { computerCanTake, fitsWork, gates, serverMayTake } from "../work/place";
import { stepWorkspaceIds } from "../work/server-work";
import type { Device } from "../../contracts/providers";
import { passesDone } from "./passes";
import { syncReviewMaterializingFlag } from "./materialize";
import { editLeaves, markStart } from "./preview";
import { reviseReqPath } from "./revise";
import { draining } from "../server-update";
import { DRAFT, draftNames, editRole, editSources, markDraftSync, ownerOf, purgeEdits, queueVersion, readDraft, readEdit, saveStep, sourcesWorkspace, spending, unreadNote, type EditMeta, seesEdit } from "./store";

export type { StepContext } from "./engine";

/**
 * The AI Editor's worker: bounded parallel loops over `edit_jobs` (CT_EDITOR_WORKERS, default 4, min 2) so a
 * minutes-long AI step on one edit never blocks other edits or independent variants of the same edit. Whole-edit steps
 * (`analyze`, `script`, whole-edit `draft`) serialize with their own edit's variant steps, while different edits and
 * distinct variants (`v1`, `v2`) run concurrently. Every step runs as the job's actor (the edit's creator), on their
 * keys and AI; no actor = parked, never the server's. A running step renews its lease every minute; Stop aborts it.
 */

const T = "edit_jobs";
const LEASE_S = 300;
const BEAT_MS = 60_000;
const IDLE_MS = 2000;
const WAITS_PAGE = 200;

/** Maximum concurrent editor steps run on this server (CT_EDITOR_WORKERS, default 4, min 2). */
export const editorWorkerCount = (): number => Math.max(2, Number(process.env.CT_EDITOR_WORKERS) || 4);
export const EDITOR_WORKERS = editorWorkerCount();

/** The server's handler per core kind, from the step registry (engine.ts). */
export const STEPS: Record<string, StepRun> = coreSteps();

/** Pass-2 background step handlers (run on server without participating in Pass-1 completion gates). */
export const BACKGROUND_STEPS: Record<string, StepRun> = backgroundSteps();

/** What a finished step queues next, for the same edit and variant (a whole-edit draft queues one per version itself). */
export const NEXT: Record<string, string[]> = nextKinds();

const running = new Map<number, { edit: string; variant: string; kind: string; ctl: AbortController }>();
/** Steps this server is running: an update waits for them (/api/health, server-update.ts draining). */
export const editorStepsAtRisk = (): number => running.size;

const sleepers = new Set<() => void>();
/** Wakes idle editor worker slots immediately (e.g. when a step finishes and fans out variant jobs). */
export function wakeEditorWorkers(): void {
  for (const wake of [...sleepers]) wake();
}

/** A step moved (claimed, done, failed, parked): the account's open AI Editor (or Animator) pages and Home's to-do refetch (api/lib/sync.ts), and a run that ended is said in the chat that started it (ended.ts). */
const moved = (job: JobRow) => void (job.actor && (isAnimatorVersion(job.version_id) ? announce(job.actor, "animator") : (announce(job.actor, "editor"), runEnded(job))));

const fail = (db: DatabaseSync, job: JobRow, why: string) => {
  db.prepare(`UPDATE ${T} SET state = 'failed', lease_until = NULL, error = ? WHERE id = ?`).run(why, job.id);
  moved(job);
};

/**
 * Cancels any queued or running background Pass-2 `materialize` job for an edit (or a single variant),
 * aborting an in-flight controller and clearing `draft.symbolic.materializing` so new edits/revises never race stale materialization.
 */
export function cancelPendingMaterialize(editId: string, variant?: string): void {
  const db = libraryDb();
  if (variant) {
    db.prepare(`UPDATE ${T} SET state = 'failed', lease_until = NULL, error = 'Stopped' WHERE edit_id = ? AND version_id = ? AND kind = 'materialize' AND state IN ('queued', 'running')`).run(editId, `${editId}:${variant}`);
  } else {
    db.prepare(`UPDATE ${T} SET state = 'failed', lease_until = NULL, error = 'Stopped' WHERE edit_id = ? AND kind = 'materialize' AND state IN ('queued', 'running')`).run(editId);
  }
  for (const r of running.values()) {
    if (r.edit === editId && r.kind === "materialize" && (!variant || r.variant === variant)) r.ctl.abort();
  }
  const names = variant ? [variant] : draftNames(editId);
  for (const name of names) {
    if (!DRAFT.test(name)) continue;
    const d = readDraft(editId, name);
    if (d?.symbolic && !d.symbolic.materialized && d.symbolic.materializing) {
      markDraftSync(editId, name, { ...d, symbolic: { ...d.symbolic, materializing: false } });
      void syncReviewMaterializingFlag(editId, name, false).catch(() => {});
    }
  }
}

/** Stops an edit: its queued and running steps fail as "Stopped" (Retry or Run queues them again); a running one is aborted. */
export function stopEdit(editId: string): void {
  cancelPendingMaterialize(editId);
  libraryDb().prepare(`UPDATE ${T} SET state = 'failed', lease_until = NULL, error = 'Stopped' WHERE edit_id = ? AND state IN ('queued', 'running')`).run(editId);
  for (const r of running.values()) if (r.edit === editId) r.ctl.abort();
  for (const name of draftNames(editId)) {
    if (!DRAFT.test(name)) continue;
    rmSync(reviseReqPath(editId, name), { force: true });
    const d = readDraft(editId, name);
    if (!d) continue;
    const hasPendingRev = Boolean(d.symbolic?.pendingRevision);
    if (d.critiqueOnly || d.due || d.audioQcRetried || hasPendingRev) {
      const { critiqueOnly: _co, due: _due, audioQcRetried: _aqr, ...rest } = d;
      if (hasPendingRev && rest.symbolic) {
        const { pendingRevision: _pr, ...cleanSymbolic } = rest.symbolic;
        rest.symbolic = cleanSymbolic;
      }
      markDraftSync(editId, name, rest);
    }
  }
  editStopped(editId);
}

/** The app is stopping (an update, Quit): this server's running steps go back in the queue at once, the try not counted. */
export function releaseRunningSteps(now = Date.now()): void {
  for (const id of running.keys()) defer(libraryDb(), id, 0, now, T);
}

/**
 * The notes a script was written with are the ones the edit held when the step began: a note from chat sent since is
 * unread, and makes the next version when the run ends (queueNext). Also for a script a computer ran (work/computer.ts).
 */
export const markRead = (edit: EditMeta) => saveStep(edit.id, "read", { at: Math.max(0, ...(edit.feedback ?? []).filter((n) => n.from === "chat").map((n) => n.at)) });

/**
 * Queues what a finished step queues next (a whole-edit draft has queued one per version itself, so only those queue
 * previews). When that leaves nothing of the edit queued or running, the run is over: a note from chat that no script
 * or plan step read (sent while this run was being made) then makes the next version, as a note sent to an idle edit
 * does (routes.ts). That version's script reads it, so it is asked for once.
 */
function queueNext(db: DatabaseSync, job: JobRow, edit: EditMeta, variant: string): void {
  if (
    job.kind === "preview" &&
    variant &&
    db.prepare(`SELECT 1 FROM ${T} WHERE version_id = ? AND kind = 'sound' AND state IN ('queued', 'running') LIMIT 1`).get(`${edit.id}:${variant}`)
  ) {
    return;
  }
  const draft = job.kind === "preview" || job.kind === "file" ? readDraft(edit.id, variant) : null;
  const due = job.kind === "preview" && !!(draft?.due || draft?.critiqueOnly);
  const hasCards = job.kind === "broll" && !!variant && !!readCards(edit.id, variant)?.cards?.length;
  const actor = job.actor || edit.createdBy;
  if (variant || job.kind !== "draft") {
    for (const kind of nextFor(job.kind, edit, NEXT, passesDone(edit.id, variant), due, hasCards, { actor, draft })) {
      if (kind === "materialize") {
        if (!DRAFT.test(variant)) continue;
        const versionId = job.version_id ?? `${edit.id}:${variant}`;
        const existingMat = db
          .prepare(`SELECT 1 FROM ${T} WHERE version_id = ? AND kind = 'materialize' AND state IN ('queued', 'running') LIMIT 1`)
          .get(versionId);
        if (existingMat) continue;
        const fresh = readDraft(edit.id, variant);
        if (!fresh?.symbolic || fresh.symbolic.materialized) continue;
        const markedHere = !fresh.symbolic.materializing;
        if (markedHere) {
          markDraftSync(edit.id, variant, { ...fresh, symbolic: { ...fresh.symbolic, materializing: true } });
        }
        try {
          enqueueJob(db, edit.workspaceId, versionId, kind, job.actor, true, T);
        } catch (err) {
          if (markedHere) {
            const cur = readDraft(edit.id, variant);
            if (cur?.symbolic && !cur.symbolic.materialized && cur.symbolic.materializing) {
              markDraftSync(edit.id, variant, { ...cur, symbolic: { ...cur.symbolic, materializing: false } });
            }
          }
          throw err;
        }
        void syncReviewMaterializingFlag(edit.id, variant, true).catch(() => {});
      } else {
        enqueueJob(db, edit.workspaceId, job.version_id ?? "", kind, job.actor, true, T);
      }
    }
  }
  const by = unreadNote(edit.id);
  if (by && !db.prepare(`SELECT 1 FROM ${T} WHERE edit_id = ? AND kind != 'materialize' AND state IN ('queued', 'running')`).get(edit.id)) {
    cancelPendingMaterialize(edit.id);
    queueVersion(edit, by);
  }
}

/** "<editId>:<variant>" split: the variant is "" for a whole-edit step. */
function splitVersion(job: JobRow): { editId: string; variant: string } {
  const vid = job.version_id ?? "";
  const cut = vid.indexOf(":");
  return { editId: vid.slice(0, cut), variant: vid.slice(cut + 1) };
}

/** A limit with no reset time given waits this long (seconds). */
export const LIMIT_WAIT_S = 15 * 60;

/**
 * A usage limit or rate limit anywhere in the error's causes: how long until it opens again (its reset time, else
 * LIMIT_WAIT_S) and the line said beside the step. Null for any other error.
 */
export function limitWait(e: unknown, now = Date.now()): { seconds: number; line: string } | null {
  for (let x: unknown = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) {
    const until = (x as { limited?: { until: number | null } }).limited?.until;
    const limit = (x as { limited?: unknown }).limited || (x instanceof MacClaudeError && x.kind === "limit") || (x instanceof AiProviderError && x.code === "RATE_LIMIT");
    if (!limit) continue;
    const message = x instanceof Error ? x.message : "";
    return { seconds: until && until > now ? Math.ceil((until - now) / 1000) : LIMIT_WAIT_S, line: isLimitLine(message) ? limitLine(message) : "The AI provider is at its usage limit: the edit continues at the reset" };
  }
  return null;
}

/**
 * A timeout from a Mac AI provider (already tried step-down and fallback inside streamMac) is terminal:
 * re-queuing the outer job 3× would burn another hour on the same stuck prompt.
 */
export function isTerminalTimeout(e: unknown): boolean {
  for (let x: unknown = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) {
    if (x instanceof MacClaudeError && x.kind === "timeout") return true;
  }
  return false;
}

const expired = (job: JobRow) =>
  isAnimatorVersion(job.version_id) ? failAnimatorDraw(job.version_id!, job.error ?? "The draw failed") : moved(job);

/**
 * Concurrency guard for parallel editor workers:
 * - Different edits never conflict (multi-tenant / multi-edit work always runs in parallel).
 * - Independent variants (`v1`, `v2`) of the same edit never conflict once whole-edit steps finish.
 * - Whole-edit steps (`variant === ""`: analyze, script, whole-edit draft) serialize with every step of that edit.
 * - Two steps for the same `(edit, variant)` serialize.
 */
function conflictsWithActive(job: JobRow, active: ReadonlyArray<{ edit: string; variant: string }>): boolean {
  const { editId, variant } = splitVersion(job);
  for (const r of active) {
    if (r.edit !== editId) continue;
    if (!variant || !r.variant || r.variant === variant) return true;
  }
  return false;
}

function activeScopes(db: DatabaseSync): { edit: string; variant: string }[] {
  const scopes: { edit: string; variant: string }[] = [];
  for (const r of running.values()) scopes.push({ edit: r.edit, variant: r.variant });
  const serverKinds = [...coreKinds(), ...Object.keys(BACKGROUND_STEPS)];
  if (serverKinds.length) {
    const dbRunning = db
      .prepare(`SELECT id, version_id FROM ${T} WHERE state = 'running' AND kind IN (${serverKinds.map(() => "?").join(", ")})`)
      .all(...serverKinds) as { id: number; version_id: string | null }[];
    for (const row of dbRunning) {
      if (running.has(row.id) || !row.version_id) continue;
      const cut = row.version_id.indexOf(":");
      if (cut > 0) scopes.push({ edit: row.version_id.slice(0, cut), variant: row.version_id.slice(cut + 1) });
    }
  }
  return scopes;
}

/** Runs one eligible queued step, if there is one. Returns false when no non-conflicting step is claimable. */
export async function tick(now = Date.now()): Promise<boolean> {
  const db = libraryDb();
  requeueExpired(db, now, T, expired);
  releaseQuietDevices(db, isOnline, expired);
  const active = activeScopes(db);
  // a step that reads video or sound is left to one of the asker's computers while one that can take it is online (work/place.ts)
  const job = claimStep(db, "server", LEASE_S, now, T, undefined, (candidate) => !conflictsWithActive(candidate, active) && serverMayTake(candidate));
  if (!job) return false;
  const { editId, variant } = splitVersion(job);
  const ctl = new AbortController();
  // Register synchronously before any await so concurrent worker slots see this (edit, variant) immediately.
  running.set(job.id, { edit: editId, variant, kind: job.kind, ctl });
  try {
    moved(job);
    if (ctl.signal.aborted) return true;
    return await runStep(db, job, now, ctl);
  } finally {
    running.delete(job.id);
    moved(job);
    wakeEditorWorkers();
  }
}

/**
 * The edit's footage is all still in its workspace, and `actor` (who asked for the step) still sees the edit there
 * (store.ts editRole) and every clip it uses (store.ts seesEdit: a teammate refused one by a library policy is stopped).
 */
const stillReadable = async (actor: string, edit: EditMeta, variant?: string) => {
  if (edit.sources.length && sourcesWorkspace(ownerOf(edit), edit.sources) !== edit.workspaceId) return false;
  if (!(await editRole(actor, edit)) || !(await seesEdit(actor, edit))) return false;
  if (variant && DRAFT.test(variant)) {
    const draft = readDraft(edit.id, variant);
    const draftClips = draft
      ? [
          ...new Set(
            Object.values(draft.timeline?.sources ?? {})
              .filter((s) => s.versionId && !s.file && !s.local)
              .map((s) => s.versionId),
          ),
        ]
      : [];
    if (draftClips.length) {
      const allClips = [...new Set([...edit.sources, ...draftClips])];
      if ((await editSources(ownerOf(edit), allClips)) !== edit.workspaceId) return false;
    }
  }
  return true;
};

async function runStep(db: DatabaseSync, job: JobRow, now: number, ctl: AbortController): Promise<boolean> {
  const started = Date.now();
  const vid = job.version_id ?? "";
  const cut = vid.indexOf(":");
  const edit = readEdit(vid.slice(0, cut));
  const variant = vid.slice(cut + 1);
  if (!job.actor) {
    parkJob(db, job.id, "This edit names no account to run as", T);
    return true;
  }
  if (!edit || edit.trashedAt) return fail(db, job, "Edit not found"), true;
  // read again at every step: footage trashed since the edit was made, or the asker no longer in its workspace
  if (!(await stillReadable(job.actor, edit, variant || undefined))) return fail(db, job, "Some footage was deleted or cannot be read by this account"), true;
  if (ctl.signal.aborted) return true;
  const step = STEPS[job.kind] ?? BACKGROUND_STEPS[job.kind];
  if (!step) return fail(db, job, `No ${job.kind} step yet`), true;
  // what this version's pictures are made of as the step starts (editor/preview.ts markStart: the cut's honest mark)
  markStart(edit.id, variant, editLeaves(edit.id, variant).mark);

  const beat = setInterval(() => extendLease(db, job.id, LEASE_S, Date.now(), T), BEAT_MS);
  beat.unref();
  try {
    // a step runs in no request: its AI calls count under the edit's workspace (Settings → Usage) and use its picked chat AI when set
    const workspace = (await projectOf({ username: ownerOf(edit) } as SessionUser).catch(() => null))?.(edit.projectId);
    const run = () => usageIn(workspace, () => spending(job, () => step({ edit, job, variant, signal: ctl.signal })));
    await (edit.ai ? aiScope.run(edit.ai, run) : run());
    if (ctl.signal.aborted) return true; // stopped: stopEdit already marked it
    if (job.kind === "script") await markRead(edit);
    // stopped while the note was saved: stopEdit already marked the row failed, so it is not finished or queued on
    if (ctl.signal.aborted) return true;
    finishJob(db, job.id, true, undefined, Date.now(), T);
    queueNext(db, job, edit, variant);
  } catch (e) {
    if (ctl.signal.aborted) return true;
    const at = now + Math.max(0, Date.now() - started);
    if (e instanceof Waiting) {
      // still going: it runs again in e.seconds, its line beside the step says what it waits for
      if (e.line) db.prepare(`UPDATE ${T} SET error = ? WHERE id = ?`).run(e.line, job.id);
      return defer(db, job.id, e.seconds, at, T), true;
    }
    const hold = limitWait(e, at);
    if (hold) {
      // a usage limit is a wait, not a failed try: it runs again when the limit opens (PLAN.md 3.3)
      db.prepare(`UPDATE ${T} SET error = ? WHERE id = ?`).run(hold.line, job.id);
      return defer(db, job.id, hold.seconds, at, T), true;
    }
    if (e instanceof NeedsKey) parkJob(db, job.id, e.message, T);
    else finishJob(db, job.id, false, e instanceof Error ? e.message : String(e), Date.now(), T, undefined, isTerminalTimeout(e) || (e instanceof Error && (e as { terminal?: boolean }).terminal === true));
  } finally {
    clearInterval(beat);
  }
  return true;
}

function editJobClaim(job: JobRow): { actor: string | null; workspaceIds: string[] } {
  const raw = job as JobRow & { workspace_id?: string | null };
  return {
    actor: job.actor ?? null,
    workspaceIds: [...new Set([raw.workspace_id, ...stepWorkspaceIds(job.version_id)].filter((x): x is string => typeof x === "string" && x.length > 0))],
  };
}

/**
 * A device's claim (POST /api/devices/relay/editor/claim): the oldest queued step of the kinds it can run, for an edit
 * authorized by `canClaimFor` (its own account for personal devices, or workspace/org members for shared devices),
 * and only while that account can still read the footage. A step whose edit is gone or no longer
 * readable fails here, as tick fails it. Null when there is nothing for this device. `fits`: the steps it may take (reach.ts fitsFor).
 */
export async function claimForDevice(
  device: Pick<Device, "id" | "owner"> & Partial<Pick<Device, "scope" | "workspaceIds">>,
  kinds: string[],
  now = Date.now(),
  fits?: (job: JobRow) => boolean,
): Promise<DeviceJob | null> {
  const db = libraryDb();
  releaseQuietDevices(db, isOnline, moved);
  const full = deviceOf(device.id) ?? device;
  const claimKinds = claimableBy(kinds);
  const shared = isSharedDevice(full);
  const active = activeScopes(db);
  const job = claimStep(
    db,
    claimKinds,
    LEASE_S,
    now,
    T,
    shared ? { device: full.id } : { actor: full.owner, device: full.id },
    (candidate) => !conflictsWithActive(candidate, active) && (!shared || canClaimFor(full, editJobClaim(candidate))) && (!fits || fits(candidate)),
  );
  if (!job) return null;
  moved(job);
  if (job.kind === CARDS_DRAW_KIND && isAnimatorVersion(job.version_id)) {
    if (!animatorExists(job.version_id!)) return fail(db, job, "Animation not found"), null;
    return { id: job.id, kind: job.kind, editId: "animator", variant: job.version_id! };
  }
  const { editId, variant } = splitVersion(job);
  const edit = readEdit(editId);
  if (!edit || edit.trashedAt) return fail(db, job, "Edit not found"), null;
  if (!(await stillReadable(job.actor ?? "", edit, variant || undefined))) return fail(db, job, "Some footage was deleted or cannot be read by this account"), null;
  return { id: job.id, kind: job.kind, editId, variant };
}

/**
 * A computer's work claim (POST /api/devices/relay/work/claim, api/work/routes.ts): a core step authorized by
 * `canClaimFor` placed on a computer (work/place.ts fitsWork), up to 5 candidates. Each is checked as claimForDevice checks a step (a gone or
 * unreadable edit fails it, as do files of another workspace), then its kind's gate runs here: a Waiting puts it back
 * with its line, as runStep does, and the next is tried. Returns the step and the gate's output, or null.
 */
export async function claimForComputer(d: Device, now = Date.now()): Promise<{ job: JobRow; gate?: unknown } | null> {
  const db = libraryDb();
  releaseQuietDevices(db, isOnline, moved);
  const full = deviceOf(d.id) ?? d;
  const fits = await fitsWork(full, now);
  const shared = isSharedDevice(full);
  for (let i = 0; i < 5; i++) {
    const active = activeScopes(db);
    const job = claimStep(
      db,
      coreKinds(),
      LEASE_S,
      now,
      T,
      shared ? { device: full.id } : { actor: full.owner, device: full.id },
      (candidate) => !conflictsWithActive(candidate, active) && (!shared || canClaimFor(full, editJobClaim(candidate))) && fits(candidate),
    );
    if (!job) return null;
    moved(job);
    const { editId, variant } = splitVersion(job);
    const edit = readEdit(editId);
    if (!edit || edit.trashedAt) {
      fail(db, job, "Edit not found");
      continue;
    }
    // only the files the step names, and every one still in the edit's workspace (the draft's B-roll too)
    // (an edit with no footage yet, an empty timeline, has none to check)
    const files = jobFiles(job).map((f) => f.id);
    if (!(await stillReadable(job.actor ?? "", edit, variant || undefined)) || (files.length > 0 && sourcesWorkspace(ownerOf(edit), files) !== edit.workspaceId)) {
      fail(db, job, "Some footage was deleted or cannot be read by this account");
      continue;
    }
    const gate = gates[job.kind];
    if (!gate) return { job };
    const started = Date.now();
    try {
      return { job, gate: await gate({ edit, job, variant, signal: new AbortController().signal }) };
    } catch (e) {
      // Only mutate if this device still owns the running claim (another worker may have reclaimed after lease expiry)
      const owned = db.prepare(`UPDATE ${T} SET device = NULL WHERE id = ? AND state = 'running' AND device = ?`).run(job.id, d.id).changes;
      if (!owned) continue;
      const at = now + Math.max(0, Date.now() - started);
      const hold = e instanceof Waiting ? { seconds: e.seconds, line: e.line } : limitWait(e, at);
      if (hold) {
        if (hold.line) db.prepare(`UPDATE ${T} SET error = ? WHERE id = ? AND state = 'running' AND device IS NULL`).run(hold.line, job.id);
        defer(db, job.id, hold.seconds, at, T);
      } else if (e instanceof NeedsKey) parkJob(db, job.id, e.message, T);
      else finishJob(db, job.id, false, e instanceof Error ? e.message : String(e), Date.now(), T, undefined, isTerminalTimeout(e));
      moved(job);
    }
  }
  return null;
}

/** Whether a claim by a device of `owner` (or a specific `Device`) with these kinds would be handed a step right now: what its long poll is told (devices.ts). */
export function waitsForDevice(ownerOrDevice: string | Device, kinds: string[], now = Date.now(), fits: (job: JobRow) => boolean = () => true): boolean {
  const k = claimableBy(kinds);
  if (!k.length) return false;
  const db = libraryDb();
  const dev = typeof ownerOrDevice === "string" ? null : (deviceOf(ownerOrDevice.id) ?? ownerOrDevice);
  const shared = dev ? isSharedDevice(dev) : ownerHasSharedDevice(ownerOrDevice as string);
  if (!shared) {
    const owner = dev ? dev.owner : (ownerOrDevice as string);
    const stmt = db.prepare(
      `WITH ranked AS (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY edit_id ORDER BY id) AS edit_rn
         FROM ${T}
         WHERE state = 'queued' AND run_after <= ? AND actor = ? AND kind IN (${k.map(() => "?").join(", ")})
       )
       SELECT * FROM ranked ORDER BY edit_rn, id LIMIT ${WAITS_PAGE} OFFSET ?`,
    );
    for (let offset = 0; ; offset += WAITS_PAGE) {
      const batch = stmt.all(now, owner, ...k, offset) as unknown as JobRow[];
      if (batch.some(fits)) return true;
      if (batch.length < WAITS_PAGE) return false;
    }
  }
  const sharedList = dev ? [dev] : listDevices((x) => x.owner === ownerOrDevice && isSharedDevice(x));
  const owner = dev ? dev.owner : (ownerOrDevice as string);
  const stmt = db.prepare(
    `WITH ranked AS (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY edit_id ORDER BY id) AS edit_rn
       FROM ${T}
       WHERE state = 'queued' AND run_after <= ? AND kind IN (${k.map(() => "?").join(", ")})
     )
     SELECT * FROM ranked ORDER BY edit_rn, id LIMIT ${WAITS_PAGE} OFFSET ?`,
  );
  for (let offset = 0; ; offset += WAITS_PAGE) {
    const batch = stmt.all(now, ...k, offset) as unknown as JobRow[];
    if (
      batch.some((job) => {
        const claim = editJobClaim(job);
        const ok = dev ? canClaimFor(dev, claim) : job.actor === owner || sharedList.some((d) => canClaimFor(d, claim));
        return ok && fits(job);
      })
    ) {
      return true;
    }
    if (batch.length < WAITS_PAGE) return false;
  }
}

/** A device's heartbeat for a step it runs: renews the lease. False when it does not hold the step. */
export function beatForDevice(device: string, id: number, now = Date.now()): boolean {
  const db = libraryDb();
  if (!heldBy(db, id, device)) return false;
  extendLease(db, id, LEASE_S, now, T);
  return true;
}

/** The device finished its step: done, and the next steps queue as tick would. False when it does not hold the step. */
export function doneForDevice(device: string, id: number): boolean {
  const db = libraryDb();
  const job = heldBy(db, id, device);
  if (!job) return false;
  db.prepare("UPDATE edit_jobs SET device = NULL WHERE id = ?").run(id);
  finishJob(db, id, true, undefined, Date.now(), T);
  if (isAnimatorVersion(job.version_id)) {
    finishAnimatorDraw(job.version_id!);
    return true;
  }
  const { editId, variant } = splitVersion(job);
  const edit = readEdit(editId);
  if (edit) queueNext(db, job, edit, variant);
  moved(job); // after the next steps are queued, so the refetch shows them
  wakeEditorWorkers();
  return true;
}

/** The device could not run its step: retried after a backoff, or failed after MAX_ATTEMPTS (a card script that threw, or a terminal failure: at once). False when it does not hold the step. */
export function failForDevice(device: string, id: number, why: string, terminal = false): boolean {
  const db = libraryDb();
  const job = heldBy(db, id, device);
  if (!job) return false;
  db.prepare("UPDATE edit_jobs SET last_failed_device = device, device = NULL WHERE id = ? AND state = 'running' AND device = ?").run(id, device);
  // a card script that threw or an older Mac's >30 s card rejection would fail identically on retry (cards/step.ts fixes or falls back to server draw)
  if (job.kind === CARDS_DRAW_KIND && (scriptThrew(why) || macRejectedLongCard(why))) {
    fail(db, job, why.slice(0, 500));
    if (isAnimatorVersion(job.version_id)) failAnimatorDraw(job.version_id!, why);
    wakeEditorWorkers();
    return true;
  }
  // A disconnected download disk costs no attempt. Try another computer once
  // before waiting, so two disconnected disks cannot bounce a job back and forth.
  if (why.includes(NEEDS_DISK)) {
    defer(db, id, !job.last_failed_device && computerCanTake(job, undefined, device) ? 0 : 600, Date.now(), T);
    moved(job);
    return true;
  }
  finishJob(db, id, false, why.slice(0, 500), Date.now(), T, undefined, terminal);
  if (isAnimatorVersion(job.version_id)) {
    const row = db.prepare(`SELECT state FROM ${T} WHERE id = ?`).get(id) as { state?: string } | undefined;
    if (row?.state === "failed") failAnimatorDraw(job.version_id!, why);
    else moved(job);
    return true;
  }
  moved(job);
  wakeEditorWorkers();
  return true;
}

/** Days an edit stays in the trash (LIBRARY_TRASH_DAYS, default 14). Read per call (AGENTS: process.env at the point of use). */
export function trashDays(): number {
  const raw = process.env.LIBRARY_TRASH_DAYS;
  const v = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : 14;
}

/** Starts bounded parallel editor workers (CT_EDITOR_WORKERS, default 4, min 2) and the hourly trash purge; the returned function stops them cleanly. */
export function startEditorWorker(): () => void {
  const purge = () => void purgeEdits(Date.now() - trashDays() * 86_400_000).catch((e) => console.error("[editor] purge:", e));
  purge();
  const purgeTimer = setInterval(purge, 3_600_000);
  purgeTimer.unref();
  let stopped = false;
  const localWake = new Set<() => void>();
  const workers = editorWorkerCount();
  const runWorker = async () => {
    while (!stopped) {
      let busy = false;
      try {
        // an update waits for the steps running here: no new one starts until it is done (server-update.ts)
        busy = draining() ? false : await tick();
      } catch (e) {
        console.error("[editor] worker:", e);
      }
      if (stopped) break;
      if (!busy) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            sleepers.delete(wake);
            localWake.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, IDLE_MS);
          timer.unref();
          sleepers.add(wake);
          localWake.add(wake);
        });
      }
    }
  };
  for (let i = 0; i < workers; i++) void runWorker();
  return () => {
    stopped = true;
    clearInterval(purgeTimer);
    for (const wake of [...localWake]) wake();
  };
}
