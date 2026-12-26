import { blobs, libraryDb, rememberObject } from "./db";

/** A source can be a reference or stand in for a proxy. A missing observation overrides both, but
 * an old, unchecked key can still be opened and verified by the reader. Never infer quality from the
 * name: in particular the phone's proxy and source have the same key, often ending in /source. */
export const PROXY_SOURCE_SQL = "EXISTS (SELECT 1 FROM derivatives dx WHERE dx.version_id = v.id AND dx.kind = 'proxy' AND dx.storage_key = v.source_key)";
export const STORED_ORIGINAL_SQL = `(v.source_key NOT LIKE 'mac:%' AND NOT ${PROXY_SOURCE_SQL}
  AND (v.source_path IS NULL OR v.state <> 'missing')
  AND NOT EXISTS (SELECT 1 FROM library_object_checks oc WHERE oc.storage_key = v.source_key AND oc.bytes IS NULL))`;
const SERVER_PROXY_KEY_SQL = `(SELECT dp.storage_key FROM derivatives dp WHERE dp.version_id = v.id AND dp.kind = 'proxy'
  AND NOT EXISTS (SELECT 1 FROM library_object_checks oc WHERE oc.storage_key = dp.storage_key AND oc.bytes IS NULL))`;
export const SERVER_PROXY_SQL = `(${SERVER_PROXY_KEY_SQL} IS NOT NULL)`;

/** Candidate download keys for one version. The caller still checks the library's serving policy. */
export const DOWNLOAD_KEYS_SQL = `CASE WHEN v.mac_path IS NULL AND ${STORED_ORIGINAL_SQL}
    AND NOT EXISTS (SELECT 1 FROM phone_receipts r WHERE r.version_id = v.id AND r.source_key = v.source_key AND r.removed_at IS NULL)
    THEN v.source_key END AS originalKey,
  ${SERVER_PROXY_KEY_SQL} AS proxyKey`;

export function storedOriginal(versionId: string): boolean {
  return !!libraryDb().prepare(`SELECT 1 FROM asset_versions v WHERE v.id = ? AND ${STORED_ORIGINAL_SQL}`).get(versionId);
}

export function serverProxy(versionId: string): boolean {
  return !!libraryDb().prepare(`SELECT 1 FROM asset_versions v WHERE v.id = ? AND ${SERVER_PROXY_SQL}`).get(versionId);
}

/** Only physical objects for current media. A key is routed to exactly one store (storeOf).
 * A proxy used as the source appears once. Reference links have no extra stored original bytes. */
export const OBJECTS_SQL = `WITH current AS (
  SELECT v.*, a.kind AS media_kind FROM assets a JOIN asset_versions v ON v.id = a.current_version_id
  WHERE a.library_id = ? AND (? IS NULL OR v.id IN (SELECT value FROM json_each(?))) AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
), objects AS (
  SELECT v.source_key AS key, 'original' AS kind, v.media_kind FROM current v
    WHERE v.source_path IS NULL AND v.source_key NOT LIKE 'mac:%'
    AND NOT EXISTS (SELECT 1 FROM phone_receipts pr WHERE pr.version_id = v.id AND pr.removed_at IS NULL AND pr.source_key = v.source_key) AND NOT ${PROXY_SOURCE_SQL}
  UNION
  SELECT d.storage_key, d.kind, v.media_kind FROM current v JOIN derivatives d ON d.version_id = v.id
    WHERE d.kind = 'proxy' AND d.storage_key IS NOT NULL
)`;

export type StoredObjects = { files: number; bytes: number; unknown: number; missing: number };
export function storedObjects(libraryId: string, kind: "original" | "proxy", video = false, visible: string | null = null): StoredObjects {
  return libraryDb().prepare(`${OBJECTS_SQL}
    SELECT COUNT(c.bytes) AS files, COALESCE(SUM(c.bytes), 0) AS bytes,
      COUNT(*) - COUNT(c.storage_key) AS unknown, COUNT(c.storage_key) - COUNT(c.bytes) AS missing
    FROM (SELECT DISTINCT key FROM objects WHERE kind = ? ${video ? "AND media_kind = 'video'" : ""}) o
    LEFT JOIN library_object_checks c ON c.storage_key = o.key`).get(libraryId, visible, visible, kind) as StoredObjects;
}

/** Explicit owner action, bounded store round trips outside inventory reads. Never let a delayed
 * HEAD replace a newer PUT/DELETE. A provider error is not evidence an object disappeared. */
export async function checkObjects(libraryId: string, after: string, visible: string | null = null) {
  const db = libraryDb();
  const keys = db.prepare(`${OBJECTS_SQL}
    SELECT DISTINCT key, c.checked_at FROM objects o LEFT JOIN library_object_checks c ON c.storage_key = o.key
    WHERE key > ? ORDER BY key LIMIT 41`).all(libraryId, visible, visible, after) as { key: string; checked_at: number | null }[];
  const { hosting_revision } = db.prepare("SELECT hosting_revision FROM libraries WHERE id = ?").get(libraryId) as { hosting_revision: number };
  let errors = 0;
  const page = keys.slice(0, 40);
  for (let at = 0; at < page.length; at += 5) {
    await Promise.all(page.slice(at, at + 5).map(async ({ key, checked_at }) => {
      try {
        const result = await blobs.stat(key);
        if (db.prepare(`SELECT 1 FROM libraries WHERE id = ? AND hosting_revision = ?
          AND (SELECT checked_at FROM library_object_checks WHERE storage_key = ?) IS ?`).get(libraryId, hosting_revision, key, checked_at))
          rememberObject(key, result?.bytes ?? null);
      } catch {
        errors++;
      }
    }));
  }
  return { checked: page.length, errors, next: keys.length > page.length ? page.at(-1)!.key : null };
}
