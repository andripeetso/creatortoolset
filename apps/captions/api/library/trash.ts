import { existsSync } from "node:fs";
import { readdir, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { env } from "../lib/env";
import { blobs, backfillHasReview, libraryDb, setHasReview, syncHasReview } from "./db";
import { sweepPlayCopies } from "../lib/play-copies";
import { dropMacFrames } from "./on-mac";
import { assetsCopiesLack, copiesNotice } from "./copies";
import { dropPulls } from "./held";
import { dropMacLook } from "./mac-look";
import { invalidateVectors } from "./vector-store";

export { backfillHasReview, setHasReview, syncHasReview };

/**
 * The library's trash: an asset stays in it until the library's owner empties it (Empty trash), never for its age
 * (users manage their own storage). Emptying deletes it for good, with every version, derivative and file. Rows go first
 * in one transaction, then the files: a restore that lands in between finds nothing to restore, never a row whose file
 * is gone.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Finals pieces stay in the trash this long (owner default, 2026-11-08). */
const PIECE_TRASH_DAYS = 5;
const BATCH = 500;

/**
 * A Review video (api/review.ts toLibrary: same id), live or in Review's trash. Review owns its versions and its trash
 * (TRASH_DAYS there), so the library neither changes nor purges it: Review's own purge removes it from the library.
 */
export const inReview = (assetId: string) =>
  [path.join(env.dataDir, "review", assetId), path.join(env.dataDir, "review", "trash", assetId)].some((d) => existsSync(path.join(d, "meta.json")));

/** Why an asset must not leave the library by a scan (a file it no longer matches): in Review, or behind a live share
 *  link (an asset, one of its versions, or a collection it is in). Null: it may go. */
export function trashHeld(assetId: string, now = Date.now()): string | null {
  if (inReview(assetId)) return "in Review";
  const shared = libraryDb()
    .prepare(
      `SELECT 1 FROM shares s WHERE s.expires_at > ? AND ((s.target_kind = 'asset' AND s.target_id = ?)
         OR (s.target_kind = 'version' AND s.target_id IN (SELECT id FROM asset_versions WHERE asset_id = ?))
         OR (s.target_kind = 'collection' AND s.target_id IN (SELECT collection_id FROM collection_items WHERE asset_id = ?))) LIMIT 1`,
    )
    .get(now, assetId, assetId, assetId);
  return shared ? "behind a share link" : null;
}

/** SQL predicate for a trashed version that failed or never finished uploading/processing (never usable via Restore). */
export const UNUSABLE_TRASH_SQL = "(a.trashed_at IS NOT NULL AND (v.state = 'failed' OR (v.source_key LIKE 'mac:%' AND v.state <> 'ready')))";

/** A clip found again outside a folder left out (the same file added, uploaded or read where it is): shown again where it
 *  was hidden while it waited (report.ts hideLeft). */
export const showHidden = (assetId: string) =>
  libraryDb().prepare("UPDATE assets SET left_hidden_at = NULL, left_hidden_on = NULL WHERE id = ? AND left_hidden_at IS NOT NULL").run(assetId);

/** Moves an asset into the library's trash (`at` a time) or back out (null): the one writer of assets.trashed_at
 *  besides Empty trash. */
export function setTrashedAt(assetId: string, at: number | null): void {
  // into the trash or back out: no longer only hidden (report.ts, Folders left out)
  libraryDb().prepare("UPDATE assets SET trashed_at = ?, left_hidden_at = NULL, left_hidden_on = NULL, left_trashed_from = NULL WHERE id = ?").run(at, assetId);
  // a trashed Final's playback copy, pending stored-original blur pull, and Mac look cache go at once
  if (at !== null) {
    const versionIds = (libraryDb().prepare("SELECT id FROM asset_versions WHERE asset_id = ?").all(assetId) as { id: string }[]).map((v) => v.id);
    dropPulls(versionIds);
    dropMacLook(versionIds);
    void sweepPlayCopies(versionIds.map((id) => `library/${id}/`)).catch((e) => console.error("[library] playback copies:", e));
  }
}

const inList = (n: number) => Array(n).fill("?").join(", ");

/** Empty trash: deletes every asset in library `libraryId`'s trash that may go now. Returns how many went. */
export async function emptyTrash(libraryId: string): Promise<number> {
  const d = libraryDb();
  let lacking: Set<string> | undefined;
  // an asset with a job running stays: the worker may be writing a derivative for it
  const assets = (
    d
      .prepare(
        `SELECT id FROM assets a WHERE library_id = ? AND trashed_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM jobs j JOIN asset_versions v ON v.id = j.version_id WHERE v.asset_id = a.id AND j.state = 'running')`,
      )
      .all(libraryId) as { id: string }[]
  )
    .map((a) => a.id)
    .filter((id) => !inReview(id))
    // an original a copy still lacks stays until it has it (copies.ts); Stop copying lets it go
    .filter((id, _, all) => !(lacking ??= assetsCopiesLack(all)).has(id));
  await deleteAssets(assets);
  return assets.length;
}

/** Finals pieces in the trash longer than PIECE_TRASH_DAYS go for good: the piece, its items and postings (the versions
 *  stay in the library) and its cover file. Returns how many went. */
export async function purgeTrashedPieces(now = Date.now()): Promise<number> {
  const d = libraryDb();
  const pieces = d
    .prepare("SELECT id, cover_key FROM pieces WHERE trashed_at IS NOT NULL AND trashed_at < ? LIMIT 500")
    .all(now - PIECE_TRASH_DAYS * DAY) as { id: string; cover_key: string | null }[];
  if (!pieces.length) return 0;
  // Note: one DELETE per piece id; a piece in the trash is rare, so no batching
  for (const p of pieces) d.prepare("DELETE FROM pieces WHERE id = ?").run(p.id);
  for (const p of pieces) if (p.cover_key) await blobs.delete(p.cover_key).catch((e) => console.error("[library] piece purge:", p.cover_key, e));
  await sweepPlayCopies(["library/"]).catch((e) => console.error("[library] playback copies:", e));
  return pieces.length;
}

/** The tables that hold a version's own rows, by version_id. */
const VERSION_TABLES = ["derivatives", "descriptions", "transcripts", "embeddings", "pictures", "search_segments", "stretches", "search_stretches", "stretch_notes", "timelines", "search_timeline", "jobs", "version_places", "copy_sends", "copy_files"];

function collectVersionKeys(d: ReturnType<typeof libraryDb>, versions: string[]): string[] {
  const keys: string[] = [];
  for (let i = 0; i < versions.length; i += BATCH) {
    const chunk = versions.slice(i, i + BATCH);
    const V = inList(chunk.length);
    for (const r of d.prepare(`SELECT source_key AS k FROM asset_versions WHERE id IN (${V})`).all(...chunk) as { k: string }[]) keys.push(r.k);
    for (const r of d.prepare(`SELECT storage_key AS k FROM derivatives WHERE storage_key IS NOT NULL AND version_id IN (${V})`).all(...chunk) as { k: string }[]) keys.push(r.k);
    // an original a computer sent for the copies (copies.ts)
    for (const r of d.prepare(`SELECT storage_key AS k FROM copy_sends WHERE storage_key IS NOT NULL AND version_id IN (${V})`).all(...chunk) as { k: string }[]) keys.push(r.k);
  }
  return keys;
}

function deleteVersionDependents(d: ReturnType<typeof libraryDb>, versions: string[]): void {
  for (let i = 0; i < versions.length; i += BATCH) {
    const chunk = versions.slice(i, i + BATCH);
    const V = inList(chunk.length);
    for (const t of VERSION_TABLES) d.prepare(`DELETE FROM ${t} WHERE version_id IN (${V})`).run(...chunk);
    d.prepare(`DELETE FROM derived_from WHERE version_id IN (${V}) OR source_version_id IN (${V})`).run(...chunk, ...chunk);
    d.prepare(`DELETE FROM shares WHERE target_kind = 'version' AND target_id IN (${V})`).run(...chunk);
    for (const vid of chunk) invalidateVectors(d, undefined, vid);
  }
}

const blobsRoot = () => path.join(env.dataDir, "library", "blobs");

async function pruneEmptyVersionDirs(keys: string[]): Promise<void> {
  const dirs = new Set<string>();
  const root = blobsRoot();
  for (const k of keys) {
    const m = /^libraries\/([^/]+)\/v\/([^/]+)\//.exec(k);
    if (m) dirs.add(path.join(root, "libraries", m[1]!, "v", m[2]!));
  }
  for (const dir of dirs) await rmdir(dir).catch(() => {});
}

async function cleanupVersionFiles(versions: string[], keys: string[]): Promise<void> {
  // a file indexed on a Mac (on-mac.ts) has no blob here: "mac:<id>" names nothing to delete, and its stills go
  for (const k of keys) if (!k.startsWith("mac:")) await blobs.delete(k).catch((e) => console.error("[library] purge:", k, e));
  await pruneEmptyVersionDirs(keys);
  for (const k of keys) if (k.startsWith("mac:")) await dropMacFrames(k.slice(4));
  dropMacLook(versions);
  await (await import("./held")).dropHeld(versions); // a file held for its blur goes with its clip
  await (await import("../editor/analyze")).dropVersionAnalysis(versions).catch((e) => console.error("[library] editor analysis purge:", e));
  await sweepPlayCopies(versions.map((v) => `library/${v}/`)).catch((e) => console.error("[library] playback copies:", e));
}

export interface SweepBlobsResult {
  /** Unreferenced local blob keys (found in dry-run, or deleted otherwise). */
  keys: string[];
  /** Empty version/piece folders under local blobs (found in dry-run, or deleted otherwise). */
  dirs: string[];
  dryRun: boolean;
}

/**
 * Explicit, non-age-based sweep of local blob files and empty `v/<id>/` (or `pieces/<id>/`) folders under
 * `$DATA_DIR/library/blobs/libraries` that are not referenced by any library database row.
 * Versions with a running job or held for blur are skipped so in-flight writes are never touched.
 */
export async function sweepUnreferencedBlobs(opts: { dryRun?: boolean } = {}): Promise<SweepBlobsResult> {
  const dryRun = !!opts.dryRun;
  const d = libraryDb();
  const referenced = new Set<string>();
  for (const r of d.prepare("SELECT source_key AS k FROM asset_versions WHERE source_key NOT LIKE 'mac:%'").all() as { k: string }[]) referenced.add(r.k);
  for (const r of d.prepare("SELECT storage_key AS k FROM derivatives WHERE storage_key IS NOT NULL").all() as { k: string }[]) referenced.add(r.k);
  for (const r of d.prepare("SELECT storage_key AS k FROM copy_sends WHERE storage_key IS NOT NULL").all() as { k: string }[]) referenced.add(r.k);
  for (const r of d.prepare("SELECT cover_key AS k FROM pieces WHERE cover_key IS NOT NULL").all() as { k: string }[]) referenced.add(r.k);

  const protectedVersions = new Set<string>();
  for (const r of d.prepare("SELECT id FROM asset_versions WHERE held = 1").all() as { id: string }[]) protectedVersions.add(r.id);
  for (const r of d.prepare("SELECT DISTINCT version_id AS id FROM jobs WHERE state = 'running'").all() as { id: string }[]) protectedVersions.add(r.id);

  const libsDir = path.join(blobsRoot(), "libraries");
  const keys: string[] = [];
  const dirs: string[] = [];

  for (const lib of await readdir(libsDir, { withFileTypes: true }).catch(() => [])) {
    if (!lib.isDirectory()) continue;
    for (const bucket of ["v", "pieces"] as const) {
      const bucketDir = path.join(libsDir, lib.name, bucket);
      for (const entry of await readdir(bucketDir, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory()) continue;
        if (bucket === "v" && protectedVersions.has(entry.name)) continue;
        const folder = path.join(bucketDir, entry.name);
        const relDir = `libraries/${lib.name}/${bucket}/${entry.name}`;
        const children = await readdir(folder, { withFileTypes: true }).catch(() => []);
        let remaining = 0;
        for (const child of children) {
          if (child.name.startsWith(".") || (!child.isFile() && !child.isSymbolicLink())) {
            remaining++;
            continue;
          }
          const key = `${relDir}/${child.name}`;
          if (referenced.has(key)) {
            remaining++;
            continue;
          }
          keys.push(key);
          if (!dryRun) await rm(path.join(folder, child.name), { force: true }).catch(() => {});
        }
        if (remaining === 0) {
          dirs.push(relDir);
          if (!dryRun) await rmdir(folder).catch(() => {});
        }
      }
    }
  }
  return { keys, dirs, dryRun };
}

/**
 * Deletes versions for good, their clips kept: each version's rows and what the server keeps of it. A file on a Mac stays
 * where it is ("mac:<id>" names no blob here). The caller points its clip's current version elsewhere first.
 */
export async function deleteVersions(versions: string[]): Promise<void> {
  if (!versions.length) return;
  const d = libraryDb();
  const keys = collectVersionKeys(d, versions);
  d.exec("BEGIN IMMEDIATE");
  try {
    deleteVersionDependents(d, versions);
    for (let i = 0; i < versions.length; i += BATCH) {
      const chunk = versions.slice(i, i + BATCH);
      d.prepare(`DELETE FROM asset_versions WHERE id IN (${inList(chunk.length)})`).run(...chunk);
    }
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  await cleanupVersionFiles(versions, keys);
}

/** Deletes assets for good: every version, derivative, share and file. Review uses it when one of its videos is gone. */
export async function deleteAssets(assets: string[]): Promise<void> {
  if (!assets.length) return;
  const d = libraryDb();
  for (let i = 0; i < assets.length; i += BATCH) {
    const chunk = assets.slice(i, i + BATCH);
    const A = inList(chunk.length);
    const versions = (d.prepare(`SELECT id FROM asset_versions WHERE asset_id IN (${A})`).all(...chunk) as { id: string }[]).map((v) => v.id);
    const keys = versions.length ? collectVersionKeys(d, versions) : [];
    d.exec("BEGIN IMMEDIATE");
    try {
      if (versions.length) deleteVersionDependents(d, versions);
      for (const t of ["collection_items", "asset_tags", "asset_sources", "tag_rejections", "search_assets"]) {
        d.prepare(`DELETE FROM ${t} WHERE asset_id IN (${A})`).run(...chunk);
      }
      d.prepare(`DELETE FROM shares WHERE target_kind = 'asset' AND target_id IN (${A})`).run(...chunk);
      d.prepare(`DELETE FROM asset_versions WHERE asset_id IN (${A})`).run(...chunk);
      d.prepare(`DELETE FROM assets WHERE id IN (${A})`).run(...chunk);
      d.exec("COMMIT");
    } catch (e) {
      d.exec("ROLLBACK");
      throw e;
    }
    await cleanupVersionFiles(versions, keys);
  }
}

/**
 * Deletes a library for good (its workspace is being deleted, lib/workspace-delete.ts): every asset as deleteAssets does,
 * its Finals, folders, shares and uploads, then the library. A file indexed in place stays where it is: the library
 * holds only a link to it, and the link goes.
 */
export async function deleteLibrary(id: string): Promise<void> {
  const d = libraryDb();
  await deleteAssets((d.prepare("SELECT id FROM assets WHERE library_id = ?").all(id) as { id: string }[]).map((a) => a.id));
  const covers = (d.prepare("SELECT cover_key AS k FROM pieces WHERE library_id = ? AND cover_key IS NOT NULL").all(id) as { k: string }[]).map((r) => r.k);
  // Delete remote cover blobs before removing the library row (remote storage backends resolve credentials/config from libraries)
  for (const k of covers) await blobs.delete(k).catch((e) => console.error("[library] library delete:", k, e));
  const folders = "SELECT id FROM collections WHERE library_id = ?";
  d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare("DELETE FROM pieces WHERE library_id = ?").run(id); // their items and postings cascade
    for (const t of ["folder_out", "collection_items", "library_grants"]) d.prepare(`DELETE FROM ${t} WHERE collection_id IN (${folders})`).run(id);
    d.prepare("UPDATE collections SET parent_id = NULL WHERE library_id = ?").run(id);
    d.prepare("DELETE FROM copy_files WHERE copy_id IN (SELECT id FROM library_copies WHERE library_id = ?)").run(id);
    for (const t of ["collections", "shares", "uploads", "jobs", "watch_seen", "usage_daily", "library_copies", "library_moves", "tag_notes"]) {
      d.prepare(`DELETE FROM ${t} WHERE library_id = ?`).run(id);
    }
    d.prepare("DELETE FROM libraries WHERE id = ?").run(id);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  // what is left of its files on this server (empty folders, stills); fs.rm unlinks a link, never what it points to
  await rm(path.join(env.dataDir, "library", "blobs", "libraries", id), { recursive: true, force: true });
}

/** Runs the Finals pieces' purge and the copies' notice now and every hour. */
export function startTrashPurge(): void {
  const run = () => {
    void purgeTrashedPieces().catch((e) => console.error("[library] pieces purge:", e));
    void copiesNotice().catch((e) => console.error("[library] copies notice:", e));
  };
  run();
  setInterval(run, HOUR).unref();
}
