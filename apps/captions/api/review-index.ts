import { latestDecision, type Decisions } from "./review-decisions";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { env } from "./lib/env";

/**
 * Standalone SQLite metadata index for Review assets (`$DATA_DIR/review/review-index.db`)
 * plus a bounded FIFO concurrency pool for background media preparation.
 *
 * Replaces O(N) directory scans + `meta.json` reads with indexed SQLite queries, including
 * O(1) share-token resolution via a unique partial index, while staying decoupled from
 * `api/review.ts`.
 */

export interface IndexedReviewMeta {
  id: string;
  owner: string;
  projectId?: string | null;
  /** `review.ts` stores `workspace`; callers may also pass `workspaceId`. */
  workspace?: string | null;
  workspaceId?: string | null;
  share?: { token: string; enabled?: boolean; download?: boolean } | null;
  shareToken?: string | null;
  versions?: Decisions["versions"];
  approvals?: Decisions["approvals"];
  approval?: { status: string; by?: string; at?: number; of?: number } | null;
  status?: string | null;
  /** `review.ts` stores `deletedAt`; callers may also pass `trashedAt`. */
  deletedAt?: number | null;
  trashedAt?: number | null;
  updatedAt: number;
  [key: string]: unknown;
}

export interface ListReviewIndexOptions {
  owner?: string;
  /** Pass `null` to filter top-level (unfiled) assets, or a string to filter by folder. */
  projectId?: string | null;
  workspaceId?: string;
  status?: string;
  includeTrashed?: boolean;
  trashedOnly?: boolean;
  limit?: number;
  offset?: number;
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS review_assets_index (
    id           TEXT PRIMARY KEY,
    owner        TEXT NOT NULL,
    project_id   TEXT,
    workspace_id TEXT,
    share_token  TEXT,
    status       TEXT,
    trashed_at   INTEGER,
    updated_at   INTEGER NOT NULL,
    meta_json    TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_review_assets_owner_trashed_updated
    ON review_assets_index(owner, trashed_at, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_review_assets_project_trashed_updated
    ON review_assets_index(project_id, trashed_at, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_review_assets_workspace_trashed_updated
    ON review_assets_index(workspace_id, trashed_at, updated_at DESC);

  CREATE UNIQUE INDEX IF NOT EXISTS idx_review_assets_share_token
    ON review_assets_index(share_token) WHERE share_token IS NOT NULL;

  CREATE TABLE IF NOT EXISTS review_index_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

const dbReviewRoots = new WeakMap<DatabaseSync, string>();

export function openReviewIndexDb(dbPath = path.join(env.dataDir, "review", "review-index.db")): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    dbReviewRoots.set(db, path.dirname(dbPath));
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      /* ignore on filesystems without POSIX permissions */
    }
  }
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA_SQL);
  return db;
}

let cachedDb: DatabaseSync | null = null;
let cachedPath: string | null = null;

export function reviewIndexDb(): DatabaseSync {
  const target = path.join(env.dataDir, "review", "review-index.db");
  if (!cachedDb || cachedPath !== target) {
    closeReviewIndexDb();
    cachedDb = openReviewIndexDb(target);
    cachedPath = target;
  }
  return cachedDb;
}

export function closeReviewIndexDb(): void {
  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {
      /* already closed */
    }
    cachedDb = null;
    cachedPath = null;
  }
}

function normalizeReviewRow(meta: IndexedReviewMeta) {
  const projectId = typeof meta.projectId === "string" && meta.projectId.length > 0
    ? meta.projectId
    : null;
  const workspaceId = typeof meta.workspace === "string" && meta.workspace.length > 0
    ? meta.workspace
    : typeof meta.workspaceId === "string" && meta.workspaceId.length > 0
      ? meta.workspaceId
      : null;
  const shareToken = typeof meta.share?.token === "string" && meta.share.token.length > 0
    ? meta.share.token
    : typeof meta.shareToken === "string" && meta.shareToken.length > 0
      ? meta.shareToken
      : null;
  const status = meta.versions
    ? latestDecision({ versions: meta.versions, approvals: meta.approvals, approval: meta.approval ?? undefined })?.status ?? "none"
    : meta.approval?.status || meta.status || null;
  const trashedAt = typeof meta.deletedAt === "number" && Number.isFinite(meta.deletedAt)
    ? meta.deletedAt
    : typeof meta.trashedAt === "number" && Number.isFinite(meta.trashedAt)
      ? meta.trashedAt
      : null;
  const updatedAt = typeof meta.updatedAt === "number" && Number.isFinite(meta.updatedAt)
    ? meta.updatedAt
    : Date.now();

  return {
    id: meta.id,
    owner: meta.owner,
    projectId,
    workspaceId,
    shareToken,
    status,
    trashedAt,
    updatedAt,
    metaJson: JSON.stringify(meta),
  };
}

export function upsertReviewIndex(meta: IndexedReviewMeta, db: DatabaseSync = reviewIndexDb()): void {
  const row = normalizeReviewRow(meta);
  db.prepare(`
    INSERT INTO review_assets_index (
      id, owner, project_id, workspace_id, share_token, status, trashed_at, updated_at, meta_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner        = excluded.owner,
      project_id   = excluded.project_id,
      workspace_id = excluded.workspace_id,
      share_token  = excluded.share_token,
      status       = excluded.status,
      trashed_at   = excluded.trashed_at,
      updated_at   = excluded.updated_at,
      meta_json    = excluded.meta_json
  `).run(
    row.id,
    row.owner,
    row.projectId,
    row.workspaceId,
    row.shareToken,
    row.status,
    row.trashedAt,
    row.updatedAt,
    row.metaJson,
  );
}

export function deleteReviewIndex(id: string, db: DatabaseSync = reviewIndexDb()): void {
  db.prepare("DELETE FROM review_assets_index WHERE id = ?").run(id);
}

export function getReviewFromIndex<T = IndexedReviewMeta>(
  id: string,
  db: DatabaseSync = reviewIndexDb(),
): T | null {
  const row = db.prepare("SELECT meta_json FROM review_assets_index WHERE id = ?").get(id) as
    | { meta_json: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.meta_json) as T;
  } catch {
    return null;
  }
}

/** O(1) lookup by share token via `idx_review_assets_share_token`. */
export function getReviewByShareToken<T = IndexedReviewMeta>(
  token: string,
  db: DatabaseSync = reviewIndexDb(),
): T | null {
  if (!token) return null;
  const row = db
    .prepare("SELECT meta_json FROM review_assets_index WHERE share_token = ? AND trashed_at IS NULL")
    .get(token) as { meta_json: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.meta_json) as T;
  } catch {
    return null;
  }
}

export function listReviewFromIndex<T = IndexedReviewMeta>(
  opts: ListReviewIndexOptions = {},
  db: DatabaseSync = reviewIndexDb(),
): T[] {
  const where: string[] = [];
  const params: (string | number)[] = [];

  if (opts.owner !== undefined) {
    where.push("owner = ?");
    params.push(opts.owner);
  }
  if (opts.projectId === null) {
    where.push("project_id IS NULL");
  } else if (opts.projectId !== undefined) {
    where.push("project_id = ?");
    params.push(opts.projectId);
  }
  if (opts.workspaceId !== undefined) {
    where.push("workspace_id = ?");
    params.push(opts.workspaceId);
  }
  if (opts.status !== undefined) {
    where.push("status = ?");
    params.push(opts.status);
  }
  if (opts.trashedOnly) {
    where.push("trashed_at IS NOT NULL");
  } else if (!opts.includeTrashed) {
    where.push("trashed_at IS NULL");
  }

  let sql = "SELECT meta_json FROM review_assets_index";
  if (where.length > 0) {
    sql += ` WHERE ${where.join(" AND ")}`;
  }
  sql += " ORDER BY updated_at DESC, id ASC";

  if (typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0) {
    sql += " LIMIT ?";
    params.push(Math.floor(opts.limit));
    if (typeof opts.offset === "number" && Number.isFinite(opts.offset) && opts.offset > 0) {
      sql += " OFFSET ?";
      params.push(Math.floor(opts.offset));
    }
  }

  const rows = db.prepare(sql).all(...params) as { meta_json: string }[];
  const out: T[] = [];
  for (const row of rows) {
    try {
      out.push(JSON.parse(row.meta_json) as T);
    } catch {
      /* skip corrupt row */
    }
  }
  return out;
}

export function getReviewIndexCount(db: DatabaseSync = reviewIndexDb()): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM review_assets_index").get() as { n: number };
  return row.n;
}

const inflightRebuilds = new WeakMap<DatabaseSync, Promise<number>>();

function isReviewIndexBootstrapped(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT value FROM review_index_meta WHERE key = 'bootstrapped'").get() as
    | { value: string }
    | undefined;
  return row?.value === "1";
}

export function markReviewIndexBootstrapped(db: DatabaseSync = reviewIndexDb()): void {
  db.prepare("INSERT OR REPLACE INTO review_index_meta (key, value) VALUES ('bootstrapped', '1')").run();
}

/**
 * Populates `review_assets_index` inside a single SQLite transaction on first bootstrap.
 * Uses an explicit `review_index_meta` flag so empty workspaces do not rescan disk on every call,
 * deduplicates concurrent callers per DB instance, and uses `ON CONFLICT(id) DO NOTHING` so
 * live writes cannot be overwritten by a slower disk scan.
 */
export async function rebuildReviewIndexIfEmpty(
  scanFn: () => Iterable<IndexedReviewMeta> | Promise<Iterable<IndexedReviewMeta>>,
  db: DatabaseSync = reviewIndexDb(),
  opts?: { reviewRoot?: string },
): Promise<number> {
  if (isReviewIndexBootstrapped(db)) return 0;

  const existing = inflightRebuilds.get(db);
  if (existing) return existing;

  const task = (async (): Promise<number> => {
    if (isReviewIndexBootstrapped(db)) return 0;
    const items = await scanFn();
    const root = opts?.reviewRoot ?? dbReviewRoots.get(db);
    const stmt = db.prepare(`
      INSERT INTO review_assets_index (
        id, owner, project_id, workspace_id, share_token, status, trashed_at, updated_at, meta_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `);

    let count = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const meta of items) {
        const row = normalizeReviewRow(meta);
        if (root) {
          const expectedMeta =
            row.trashedAt !== null
              ? path.join(root, "trash", row.id, "meta.json")
              : path.join(root, row.id, "meta.json");
          if (!existsSync(expectedMeta)) continue;
        }
        const res = stmt.run(
          row.id,
          row.owner,
          row.projectId,
          row.workspaceId,
          row.shareToken,
          row.status,
          row.trashedAt,
          row.updatedAt,
          row.metaJson,
        );
        if (Number(res.changes) > 0) count++;
      }
      markReviewIndexBootstrapped(db);
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
    return count;
  })();

  inflightRebuilds.set(db, task);
  try {
    return await task;
  } finally {
    if (inflightRebuilds.get(db) === task) inflightRebuilds.delete(db);
  }
}

/** Default concurrent background proxy/media jobs for Review (`REVIEW_TRANSCODE_CONCURRENCY`, default 2). */
export function reviewTranscodeConcurrency(): number {
  const raw = Number(process.env.REVIEW_TRANSCODE_CONCURRENCY);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 2;
}

export interface BoundedPool {
  readonly limit: number;
  readonly active: number;
  readonly pending: number;
  readonly size: number;
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Deduplicated execution by key: callers sharing a live key await the same promise. */
  enqueue<T>(key: string, fn: () => Promise<T>): Promise<T>;
  has(key: string): boolean;
  drain(): Promise<void>;
}

/**
 * Bounded FIFO worker pool for background Review transcoding / proxy preparation.
 * Limits simultaneous jobs to `concurrency` (default `reviewTranscodeConcurrency()`) so bursts of
 * uploads queue cleanly without saturating CPU or memory, and deduplicates repeat requests by key.
 */
export function createBoundedPool(concurrency = reviewTranscodeConcurrency()): BoundedPool {
  const limit = Math.max(1, Math.floor(concurrency));
  let active = 0;
  const queue: (() => void)[] = [];
  const keyed = new Map<string, Promise<unknown>>();
  const drainWaiters: (() => void)[] = [];

  const notifyDrain = () => {
    if (active === 0 && queue.length === 0 && drainWaiters.length > 0) {
      for (const resolve of drainWaiters.splice(0)) resolve();
    }
  };

  const acquire = (): Promise<void> => {
    if (active < limit) {
      active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      queue.push(() => {
        active++;
        resolve();
      });
    });
  };

  const release = (): void => {
    active--;
    const next = queue.shift();
    if (next) {
      next();
    } else {
      notifyDrain();
    }
  };

  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const enqueue = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const existing = keyed.get(key);
    if (existing) return existing as Promise<T>;

    const task = run(fn).finally(() => {
      if (keyed.get(key) === task) keyed.delete(key);
    });
    keyed.set(key, task);
    return task;
  };

  const drain = (): Promise<void> => {
    if (active === 0 && queue.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      drainWaiters.push(resolve);
    });
  };

  return {
    get limit() {
      return limit;
    },
    get active() {
      return active;
    },
    get pending() {
      return queue.length;
    },
    get size() {
      return active + queue.length;
    },
    run,
    enqueue,
    has(key: string) {
      return keyed.has(key);
    },
    drain,
  };
}
