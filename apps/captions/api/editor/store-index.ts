import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { env } from "../lib/env";

/**
 * Standalone SQLite metadata index for AI Editor edits (`$DATA_DIR/editor/edits-index.db`).
 *
 * Replaces O(N) filesystem directory scans + `edit.json` reads with indexed SQLite queries
 * while remaining decoupled from `api/editor/store.ts` so store callers can opt in cleanly.
 */

export interface IndexedEditMeta {
  id: string;
  /** `EditMeta` stores `name`; callers may also pass `title`. */
  name?: string;
  title?: string;
  /** `EditMeta` stores `createdBy`; callers may also pass `owner`. */
  createdBy?: string;
  owner?: string;
  workspaceId?: string | null;
  trashedAt?: number | null;
  updatedAt: number;
  createdAt: number;
  [key: string]: unknown;
}

export interface ListEditsIndexOptions {
  owner?: string;
  workspaceId?: string;
  includeTrashed?: boolean;
  trashedOnly?: boolean;
  limit?: number;
  offset?: number;
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS edits_index (
    id           TEXT PRIMARY KEY,
    owner        TEXT NOT NULL,
    workspace_id TEXT,
    title        TEXT NOT NULL,
    trashed_at   INTEGER,
    updated_at   INTEGER NOT NULL,
    created_at   INTEGER NOT NULL,
    meta_json    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS edits_index_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_edits_index_owner_trashed_updated
    ON edits_index(owner, trashed_at, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_edits_index_workspace_trashed_updated
    ON edits_index(workspace_id, trashed_at, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_edits_index_updated
    ON edits_index(updated_at DESC);

  CREATE TABLE IF NOT EXISTS review_video_index (
    asset_id TEXT NOT NULL,
    edit_id  TEXT NOT NULL,
    variant  TEXT NOT NULL,
    n        INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (asset_id, edit_id, variant)
  );

  CREATE INDEX IF NOT EXISTS idx_review_video_index_asset
    ON review_video_index(asset_id);

  CREATE INDEX IF NOT EXISTS idx_review_video_index_edit
    ON review_video_index(edit_id);
`;

export function openEditsIndexDb(dbPath = path.join(env.dataDir, "editor", "edits-index.db")): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      /* ignore on filesystems without POSIX permissions */
    }
  }
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec(SCHEMA_SQL);
  return db;
}

let cachedDb: DatabaseSync | null = null;
let cachedPath: string | null = null;

export function editsIndexDb(): DatabaseSync {
  const target = path.join(env.dataDir, "editor", "edits-index.db");
  if (!cachedDb || cachedPath !== target) {
    closeEditsIndexDb();
    cachedDb = openEditsIndexDb(target);
    cachedPath = target;
  }
  return cachedDb;
}

export function closeEditsIndexDb(): void {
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

function normalizeEditRow(meta: IndexedEditMeta) {
  const owner = typeof meta.createdBy === "string" && meta.createdBy.length > 0
    ? meta.createdBy
    : typeof meta.owner === "string"
      ? meta.owner
      : "";
  const title = typeof meta.name === "string"
    ? meta.name
    : typeof meta.title === "string"
      ? meta.title
      : "";
  const workspaceId = typeof meta.workspaceId === "string" && meta.workspaceId.length > 0
    ? meta.workspaceId
    : null;
  const trashedAt = typeof meta.trashedAt === "number" && Number.isFinite(meta.trashedAt)
    ? meta.trashedAt
    : null;
  const updatedAt = typeof meta.updatedAt === "number" && Number.isFinite(meta.updatedAt)
    ? meta.updatedAt
    : Date.now();
  const createdAt = typeof meta.createdAt === "number" && Number.isFinite(meta.createdAt)
    ? meta.createdAt
    : updatedAt;

  return {
    id: meta.id,
    owner,
    workspaceId,
    title,
    trashedAt,
    updatedAt,
    createdAt,
    metaJson: JSON.stringify(meta),
  };
}

export function upsertEditIndex(meta: IndexedEditMeta, db: DatabaseSync = editsIndexDb()): void {
  const row = normalizeEditRow(meta);
  db.prepare(`
    INSERT INTO edits_index (id, owner, workspace_id, title, trashed_at, updated_at, created_at, meta_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner        = excluded.owner,
      workspace_id = excluded.workspace_id,
      title        = excluded.title,
      trashed_at   = excluded.trashed_at,
      updated_at   = excluded.updated_at,
      created_at   = excluded.created_at,
      meta_json    = excluded.meta_json
  `).run(
    row.id,
    row.owner,
    row.workspaceId,
    row.title,
    row.trashedAt,
    row.updatedAt,
    row.createdAt,
    row.metaJson,
  );
}

export function deleteEditIndex(id: string, db: DatabaseSync = editsIndexDb()): void {
  db.prepare("DELETE FROM edits_index WHERE id = ?").run(id);
  db.prepare("DELETE FROM review_video_index WHERE edit_id = ?").run(id);
}

export function getEditFromIndex<T = IndexedEditMeta>(
  id: string,
  db: DatabaseSync = editsIndexDb(),
): T | null {
  const row = db.prepare("SELECT meta_json FROM edits_index WHERE id = ?").get(id) as
    | { meta_json: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.meta_json) as T;
  } catch {
    return null;
  }
}

export function listEditsFromIndex<T = IndexedEditMeta>(
  opts: ListEditsIndexOptions = {},
  db: DatabaseSync = editsIndexDb(),
): T[] {
  const where: string[] = [];
  const params: (string | number)[] = [];

  if (opts.owner !== undefined) {
    where.push("owner = ?");
    params.push(opts.owner);
  }
  if (opts.workspaceId !== undefined) {
    where.push("workspace_id = ?");
    params.push(opts.workspaceId);
  }
  if (opts.trashedOnly) {
    where.push("trashed_at IS NOT NULL");
  } else if (!opts.includeTrashed) {
    where.push("trashed_at IS NULL");
  }

  let sql = "SELECT meta_json FROM edits_index";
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

export function getEditIndexCount(db: DatabaseSync = editsIndexDb()): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM edits_index").get() as { n: number };
  return row.n;
}

/**
 * Populates `edits_index` synchronously inside a single SQLite transaction when not yet bootstrapped.
 * Gated on a dedicated `edits_index_meta` `'bootstrapped' = '1'` flag (not `COUNT(*) > 0`) so saving
 * a single edit before the first `allEdits()` call never hides pre-existing edits on disk.
 */
export function rebuildEditsIndexIfEmpty(
  scanFn: () => Iterable<IndexedEditMeta>,
  db: DatabaseSync = editsIndexDb(),
): number {
  const flag = db
    .prepare("SELECT value FROM edits_index_meta WHERE key = 'bootstrapped'")
    .get() as { value: string } | undefined;
  if (flag?.value === "1") return 0;

  const items = scanFn();
  const stmt = db.prepare(`
    INSERT INTO edits_index (id, owner, workspace_id, title, trashed_at, updated_at, created_at, meta_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner        = excluded.owner,
      workspace_id = excluded.workspace_id,
      title        = excluded.title,
      trashed_at   = excluded.trashed_at,
      updated_at   = excluded.updated_at,
      created_at   = excluded.created_at,
      meta_json    = excluded.meta_json
  `);

  let count = 0;
  db.exec("BEGIN");
  try {
    for (const meta of items) {
      const row = normalizeEditRow(meta);
      stmt.run(
        row.id,
        row.owner,
        row.workspaceId,
        row.title,
        row.trashedAt,
        row.updatedAt,
        row.createdAt,
        row.metaJson,
      );
      count++;
    }
    db.prepare(
      "INSERT INTO edits_index_meta (key, value) VALUES ('bootstrapped', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
    ).run();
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
}

export interface ReviewVideoIndexEntry {
  assetId: string;
  editId: string;
  variant: string;
  n: number;
}

/** Replaces all `review_video_index` rows for one edit atomically (write-through from `saveStep(id, "review", ...)`). */
export function replaceReviewVideoIndex(
  editId: string,
  review: Record<string, { assetId?: string; n?: number } | null | undefined> | null | undefined,
  db: DatabaseSync = editsIndexDb(),
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM review_video_index WHERE edit_id = ?").run(editId);
    if (review) {
      const insert = db.prepare(`
        INSERT INTO review_video_index (asset_id, edit_id, variant, n)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(asset_id, edit_id, variant) DO UPDATE SET n = excluded.n
      `);
      for (const [variant, preview] of Object.entries(review)) {
        if (!preview || typeof preview.assetId !== "string" || !preview.assetId) continue;
        const n = typeof preview.n === "number" && Number.isFinite(preview.n) ? Math.floor(preview.n) : 1;
        insert.run(preview.assetId, editId, variant, n);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export function deleteReviewVideoIndex(editId: string, db: DatabaseSync = editsIndexDb()): void {
  db.prepare("DELETE FROM review_video_index WHERE edit_id = ?").run(editId);
}

export function findReviewVideoIndexEntries(
  assetId: string,
  db: DatabaseSync = editsIndexDb(),
): ReviewVideoIndexEntry[] {
  const rows = db
    .prepare("SELECT asset_id, edit_id, variant, n FROM review_video_index WHERE asset_id = ? ORDER BY edit_id ASC, variant ASC")
    .all(assetId) as { asset_id: string; edit_id: string; variant: string; n: number }[];
  return rows.map((r) => ({ assetId: r.asset_id, editId: r.edit_id, variant: r.variant, n: r.n }));
}

function writeReviewVideoIndexFull(
  items: Iterable<ReviewVideoIndexEntry>,
  clearExisting: boolean,
  db: DatabaseSync,
): number {
  const stmt = db.prepare(`
    INSERT INTO review_video_index (asset_id, edit_id, variant, n)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(asset_id, edit_id, variant) DO UPDATE SET n = excluded.n
  `);
  let count = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (clearExisting) {
      db.exec("DELETE FROM review_video_index");
    }
    for (const item of items) {
      if (!item.assetId || !item.editId || !item.variant) continue;
      const n = typeof item.n === "number" && Number.isFinite(item.n) ? Math.floor(item.n) : 1;
      stmt.run(item.assetId, item.editId, item.variant, n);
      count++;
    }
    db.prepare(
      "INSERT INTO edits_index_meta (key, value) VALUES ('review_bootstrapped', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
    ).run();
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
}

/**
 * One-time backfill of `review_video_index` gated on `edits_index_meta` `'review_bootstrapped' = '1'`.
 * Separate from `'bootstrapped'` so existing `edits-index.db` files automatically backfill Review mappings on upgrade.
 */
export function rebuildReviewVideoIndexIfEmpty(
  scanFn: () => Iterable<ReviewVideoIndexEntry>,
  db: DatabaseSync = editsIndexDb(),
): number {
  const flag = db
    .prepare("SELECT value FROM edits_index_meta WHERE key = 'review_bootstrapped'")
    .get() as { value: string } | undefined;
  if (flag?.value === "1") return 0;
  return writeReviewVideoIndexFull(scanFn(), false, db);
}

/** Forces a full rebuild of `review_video_index` (used to recover after a failed write-through). */
export function rebuildReviewVideoIndex(
  scanFn: () => Iterable<ReviewVideoIndexEntry>,
  db: DatabaseSync = editsIndexDb(),
): number {
  return writeReviewVideoIndexFull(scanFn(), true, db);
}
