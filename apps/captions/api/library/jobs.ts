import { SERVER_PROXY_SQL } from "./availability";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { move, type Moves } from "../../contracts/transition";
import { BUDGET_STOP } from "../../contracts/service-usage";
import { emitEvent } from "../lib/events";
import { mirrorFromOriginal, mirrorTo, ON_ORIGINAL, originalOf } from "./blur-mirror";

/**
 * The library's job queue (tasks/media-library-plan.md, section 5): one row per (version, kind) in `jobs`.
 * Claim takes a lease; an expired lease goes back to the queue; a failure waits 60 s × attempts; three
 * failures mark the job failed (shown on the card with Retry). Every function takes `now` so tests need no clock.
 * The AI Editor's queue is the same shape in `edit_jobs` (schema.ts migration 4): each function takes the table last.
 */

export const MAX_ATTEMPTS = 3;

/** What a job left by the switch says while it waits: one a computer takes, or one only a server with video work on runs (worker.ts leftToComputers). */
export const WAITS_FOR_COMPUTER = "Waits for one of your computers. Open Creator Toolset on your Mac";
export const WAITS_FOR_SERVER = "Video work is off on this server";

/** Whether a queued job's error line is an intentional computer/server wait rather than a failure error. */
export const isAwayLine = (error: string | null | undefined): boolean =>
  error === WAITS_FOR_COMPUTER || error === WAITS_FOR_SERVER || /^(Only .+ can read |No computer can read )/.test(error ?? "");

/** SQL: job `j`'s clip is out of the trash and not hidden while it waits on Folders left out (report.ts). Such a clip's
 *  jobs wait queued, for this server and every computer (no AI spent on it), and run again if it is restored or shown.
 *  Its own `v` and `a` aliases stay inside the subquery. */
export const notTrashed = (table = "j"): string =>
  `NOT EXISTS (SELECT 1 FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ${table}.version_id AND (a.trashed_at IS NOT NULL OR a.left_hidden_at IS NOT NULL))`;
export const NOT_TRASHED = notTrashed();
const BACKOFF_MS = 60_000;

/** The tables these functions run on: interpolated into SQL, so never a free string. */
export type JobTable = "jobs" | "edit_jobs";

export type JobState = "queued" | "running" | "done" | "failed" | "needs_key" | "stopped";

/** The moves between job states, for both tables. Each UPDATE names the state it expects in its WHERE, and a JS-chosen state is checked here. */
export const JOB_MOVES: Moves<JobState> = {
  queued: ["running", "failed", "stopped", "done"], // claimed; failed (stopEdit, failUnseen); the library's Stop (made.ts stopQueued), done for a look that waited to run again for its timeline
  running: ["done", "queued", "failed", "needs_key"], // finished, tried again, lease ran out, parked, failed for good
  done: ["queued"], // queued again (enqueueJob's `again`)
  failed: ["queued", "done"], // Retry; done when the output is there already (enqueueJob)
  needs_key: ["queued", "done", "failed", "running", "stopped"], // also cancelled while waiting for a computer to read a clip
  stopped: ["queued", "done"], // Retry or asked by name (enqueueJob's `again`); done when the output is there already
};

export interface JobRow {
  id: number;
  library_id: string;
  version_id: string | null;
  kind: string;
  state: JobState;
  attempts: number;
  last_failed_device?: string | null;
  run_after: number;
  lease_until: number | null;
  /** the computer that holds it and its claim (library jobs only, work/library-package.ts); stale once not running */
  held_by?: string | null;
  claim_id?: string | null;
  actor: string | null;
  error: string | null;
  started_at?: number | null;
  done_at?: number | null;
}

/** SQL (one `?`: the version): the version has what job `kind` makes. Only kinds whose output is whole once there. */
const HAVE: Record<string, string> = {
  ...Object.fromEntries(["thumb", "sprite", "wave", "fingerprint"].map((k) => [k, `SELECT 1 FROM derivatives WHERE version_id = ? AND kind = '${k}'`])),
  proxy: `SELECT 1 FROM asset_versions v WHERE v.id = ? AND ${SERVER_PROXY_SQL}`,
  transcribe: "SELECT 1 FROM transcripts WHERE version_id = ?",
  describe: "SELECT 1 FROM descriptions WHERE version_id = ?",
};

/**
 * Queues a job. A job already queued, running or done stays as it is; a failed or needs_key one is queued again from
 * zero. A version that has what the job makes (HAVE) gets it marked done instead. `again` queues a done one too: its input changed (a new transcript to embed, a describe someone asked for again).
 */
export function enqueueJob(db: DatabaseSync, libraryId: string, versionId: string, kind: string, actor: string | null, again = false, table: JobTable = "jobs"): void {
  // a blurred copy is its original's footage: the analysis runs on the original and the copy takes the result (blur-mirror.ts)
  const original = table === "jobs" && ON_ORIGINAL.has(kind) ? originalOf(db, versionId) : undefined;
  if (original) {
    enqueueJob(db, libraryId, original, kind, actor, again, table);
    mirrorTo(db, original, versionId);
    return;
  }
  // a file that has it already (made before, or brought in with it: an archive's transcripts and descriptions) is never
  // made again unasked, whatever the switches say: its job reads done. `again` is an ask by name or a changed input.
  const have = table === "jobs" && !again ? HAVE[kind] : undefined;
  if (have && db.prepare(have).get(versionId)) {
    db.prepare(
      `INSERT INTO jobs (library_id, version_id, kind, state, actor, done_at) VALUES (?, ?, ?, 'done', ?, ?)
       ON CONFLICT (version_id, kind) DO UPDATE SET state = 'done', lease_until = NULL, error = NULL WHERE jobs.state IN ('failed', 'needs_key', 'stopped')`,
    ).run(libraryId, versionId, kind, actor, Date.now());
    return;
  }
  db.prepare(
    `INSERT INTO ${table} (library_id, version_id, kind, state, actor) VALUES (?, ?, ?, 'queued', ?)
     ON CONFLICT (version_id, kind) DO UPDATE SET state = 'queued', attempts = 0, run_after = 0,
       lease_until = NULL, error = NULL, actor = excluded.actor${table === "edit_jobs" ? ", last_failed_device = NULL" : ""}
     WHERE ${table}.state IN ('failed', 'needs_key'${again ? ", 'done', 'stopped'" : ""})`,
  ).run(libraryId, versionId, kind, actor);
  if (table === "edit_jobs") {
    const cut = versionId.indexOf(":");
    const edit = cut > 0 ? versionId.slice(0, cut) : versionId;
    if (edit) emitEvent("editor.changed", { edit });
  }
}

/**
 * Takes the oldest queued job that may run now (of `kinds`, when given; job `id`, when given and still queued), leases
 * it, counts the attempt and stamps when it started. Null when there is none.
 */
export function claimJob(db: DatabaseSync, leaseSeconds = 300, now = Date.now(), table: JobTable = "jobs", kinds?: readonly string[], id?: number): JobRow | null {
  const only = kinds?.length ? ` AND kind IN (${kinds.map(() => "?").join(",")})` : "";
  const pick = id === undefined ? `(SELECT id FROM ${table} WHERE state = 'queued' AND run_after <= ?${only} ORDER BY id LIMIT 1)` : "? AND state = 'queued'";
  // each claim has its own id: a writer holding an older claim (a Mac that slept past its lease) changes nothing (ownClaim)
  const jobs = table === "jobs";
  return (
    (db
      .prepare(
        `UPDATE ${table} SET state = 'running', lease_until = ?, attempts = attempts + 1, started_at = ?${jobs ? ", held_by = NULL, claim_id = ?" : ", device = NULL"}
         WHERE id = ${pick}
         RETURNING *`,
      )
      .get(now + leaseSeconds * 1000, now, ...(jobs ? [randomUUID()] : []), ...(id === undefined ? [now, ...(kinds ?? [])] : [id])) as JobRow | undefined) ??
    null
  );
}

/**
 * The write-side guard for a library job's claim: a writer passes the claim_id it was given (JobRow.claim_id), and a
 * claim that has since expired and been taken again matches nothing. edit_jobs has no claim, so it adds nothing.
 */
const ownClaim = (table: JobTable, claim: string | null | undefined): { sql: string; args: (string | null)[] } =>
  table === "jobs" ? { sql: " AND claim_id IS ?", args: [claim ?? null] } : { sql: "", args: [] };

/** Libraries whose watch folders are handing clips over right now (watch.ts): their slower steps wait (worker.ts). */
export const takingClips = new Set<string>();

/** What the last walk of each watch folder found, by `${libraryId}\0${folder}` (watch.ts writes it): its media files and how many are still to be taken in. */
export const folderWalks = new Map<string, { files: number; adding: number; failed?: number; counts?: import("../../contracts/library").ScanCounts }>();

/**
 * The folders each library's watch walks, by library id: its Source media rows on this computer and its Finals folders
 * (watch.ts sets it on every pass). A folder taken off the list is not in it, so it stops counting at once.
 */
export const watchedFolders = new Map<string, Set<string>>();

/** Clips a library's watch folders have found and not yet taken in (estimate.ts counts them among the clips being prepared). */
export function stillToCome(_db: DatabaseSync, libraryId: string): number {
  const listed = watchedFolders.get(libraryId) ?? new Set<string>();
  let n = 0;
  for (const [k, w] of folderWalks) if (k.startsWith(`${libraryId}\0`) && listed.has(k.slice(libraryId.length + 1))) n += w.adding;
  return n;
}

// clips someone waits on (the person opened one, an AI Editor edit needs it), newest last: their steps go first (worker.ts)
const waitedOn = new Map<string, number>();
const WAITED_MS = 10 * 60_000;

/** Someone waits on this clip: for ten minutes its picture goes before the other pictures, and its slow steps before the other slow steps. */
export function prepareFirst(versionId: string, now = Date.now()): void {
  waitedOn.delete(versionId);
  waitedOn.set(versionId, now);
  for (const [v, at] of waitedOn) if (now - at > WAITED_MS || waitedOn.size > 100) waitedOn.delete(v);
}

/** The clips prepareFirst named in the last ten minutes. */
export const firstClips = (now = Date.now()): string[] => [...waitedOn].filter(([, at]) => now - at <= WAITED_MS).map(([v]) => v);

/**
 * Records the outcome of a claimed job: done, back in the queue after a backoff, or failed after MAX_ATTEMPTS (or at
 * once when `terminal` is true, e.g. an AI timeout that already exhausted inner step-down and fallback).
 * A try that did not work, a park and a defer change only a job that is still running: one stopped, removed or taken
 * back while its step was out stays as it is (a late answer never puts a stopped job back in the queue).
 */
export function finishJob(db: DatabaseSync, id: number, ok: boolean, error?: string, now = Date.now(), table: JobTable = "jobs", claim?: string | null, terminal = false): void {
  const own = ownClaim(table, claim);
  if (ok) {
    const done = db.prepare(`UPDATE ${table} SET state = 'done', lease_until = NULL, error = NULL, done_at = ? WHERE id = ? AND state = 'running'${own.sql}`).run(now, id, ...own.args).changes;
    // an original's new result goes to its blurred copies too (blur-mirror.ts)
    const j = done && table === "jobs" ? (db.prepare("SELECT version_id, kind FROM jobs WHERE id = ?").get(id) as { version_id: string | null; kind: string } | undefined) : undefined;
    if (j?.version_id && ON_ORIGINAL.has(j.kind)) mirrorFromOriginal(db, j.version_id);
    return;
  }
  // the next state is chosen here (checked against JOB_MOVES); the read and the write are one synchronous run, so nothing moves the row between them
  const row = db.prepare(`SELECT attempts, run_after FROM ${table} WHERE id = ? AND state = 'running'${own.sql}`).get(id, ...own.args) as
    | Pick<JobRow, "attempts" | "run_after">
    | undefined;
  if (!row) return;
  const to = move(JOB_MOVES, "running", terminal || row.attempts >= MAX_ATTEMPTS ? "failed" : "queued", `${table} job ${id}`);
  db.prepare(`UPDATE ${table} SET state = ?, lease_until = NULL, error = ?, run_after = ? WHERE id = ? AND state = 'running'${own.sql}`).run(
    to,
    error ?? "failed",
    to === "failed" ? row.run_after : now + BACKOFF_MS * row.attempts,
    id,
    ...own.args,
  );
}

/** Puts running jobs whose lease ran out back in the queue (or fails them after MAX_ATTEMPTS). Returns how many. */
export function requeueExpired(db: DatabaseSync, now = Date.now(), table: JobTable = "jobs", onFailed?: (row: JobRow) => void): number {
  const extra = table === "edit_jobs" ? ", last_failed_device = device, device = NULL" : "";
  const rows = db
    .prepare(
      `UPDATE ${table} SET state = CASE WHEN attempts >= ? THEN 'failed' ELSE 'queued' END,
         error = CASE WHEN attempts >= ? THEN 'lease expired' ELSE error END, lease_until = NULL${extra}
       WHERE state = 'running' AND lease_until < ?
       RETURNING *`,
    )
    .all(MAX_ATTEMPTS, MAX_ATTEMPTS, now) as unknown as JobRow[];
  if (onFailed) {
    for (const row of rows) {
      if (row.state === "failed") onFailed(row);
    }
  }
  return rows.length;
}

/**
 * At this server's start: each library job a computer holds gets a whole lease from now. The computer kept working
 * while the server was away and its next beat renews the lease, so a restart costs no try; only a real silence of the
 * lease's length puts the job back (requeueExpired). Returns how many.
 */
export function graceHeld(db: DatabaseSync, seconds: number, now = Date.now()): number {
  return Number(db.prepare("UPDATE jobs SET lease_until = MAX(COALESCE(lease_until, 0), ?) WHERE state = 'running' AND held_by IS NOT NULL").run(now + seconds * 1000).changes);
}

/** A claimed job its actor has no key or AI route for: parked as needs_key (not failed) until someone queues it again. */
export function parkJob(db: DatabaseSync, id: number, why: string, table: JobTable = "jobs", claim?: string | null): void {
  const own = ownClaim(table, claim);
  db.prepare(`UPDATE ${table} SET state = 'needs_key', lease_until = NULL, error = ? WHERE id = ? AND state = 'running'${own.sql}`).run(why, id, ...own.args);
}

/**
 * Jobs parked by a key's spent monthly budget (service-usage.ts budgetRefusal) go back in the queue: called when a budget
 * changes and on the first tick of each month (worker.ts). One whose key is still over its budget parks again.
 */
export function wakeBudgetStops(db: DatabaseSync): number {
  return Number(db.prepare("UPDATE jobs SET state = 'queued', error = NULL, run_after = 0 WHERE state = 'needs_key' AND IFNULL(error, '') LIKE ?").run(`%${BUDGET_STOP}%`).changes);
}

/** The keys a transcript runs on (lib/speech.ts KEY). */
const SPEECH_KEYS = new Set(["DEEPGRAM_API_KEY", "OPENAI_API_KEY"]);

/**
 * Transcripts parked for want of a key go back in the queue once speech key `env` is saved: `actor`'s own, or with no
 * actor (the server's key) everyone's. One that still has no key parks again. Nothing else queued them again: a key
 * added after the footage left its clips with no transcript, and so sorted B-roll, for good.
 */
export function wakeKeyStops(db: DatabaseSync, env: string, actor?: string): number {
  if (!SPEECH_KEYS.has(env)) return 0;
  const own = actor === undefined ? { sql: "", args: [] } : { sql: " AND actor = ?", args: [actor] };
  const lib = Number(
    db.prepare(`UPDATE jobs SET state = 'queued', attempts = 0, error = NULL, run_after = 0 WHERE state = 'needs_key' AND kind = 'transcribe'${own.sql}`).run(...own.args).changes,
  );
  // an AI Editor analyze step parked while its footage waited for a speech key wakes with those transcripts
  const edits = Number(
    db.prepare(`UPDATE edit_jobs SET state = 'queued', attempts = 0, error = NULL, run_after = 0 WHERE state = 'needs_key' AND kind = 'analyze'${own.sql}`).run(...own.args).changes,
  );
  return lib + edits;
}

/** The AI Editor's job row (edit_jobs) this device holds (claimed by it and still running), or undefined. */
export const heldBy = (db: DatabaseSync, id: number, device: string): JobRow | undefined =>
  db.prepare("SELECT * FROM edit_jobs WHERE id = ? AND device = ? AND state = 'running'").get(id, device) as JobRow | undefined;

/** A long step's heartbeat: a running job's lease runs `seconds` from now, so requeueExpired leaves it alone. */
export function extendLease(db: DatabaseSync, id: number, seconds: number, now = Date.now(), table: JobTable = "jobs", claim?: string | null): void {
  const own = ownClaim(table, claim);
  db.prepare(`UPDATE ${table} SET lease_until = ? WHERE id = ? AND state = 'running'${own.sql}`).run(now + seconds * 1000, id, ...own.args);
}

/** A claimed job that waits on something else (a transcript): back in the queue after `seconds`, the attempt not counted. */
export function defer(db: DatabaseSync, id: number, seconds: number, now = Date.now(), table: JobTable = "jobs", claim?: string | null): void {
  const own = ownClaim(table, claim);
  db.prepare(`UPDATE ${table} SET state = 'queued', lease_until = NULL, attempts = MAX(attempts - 1, 0), run_after = ? WHERE id = ? AND state = 'running'${own.sql}`).run(
    now + seconds * 1000,
    id,
    ...own.args,
  );
}
