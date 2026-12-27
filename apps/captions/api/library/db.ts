import { chmodSync, existsSync, mkdirSync, readdirSync, type Dirent } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { env } from "../lib/env";
import { timeQueries } from "../lib/stalls";
import { MIGRATIONS } from "./schema";
import { bunnyBlobs, type BunnyPlace } from "./storage/bunny";
import { localBlobs } from "./storage/local";
import { s3Blobs, s3Client, type S3Place } from "./storage/s3";
import type { BlobStore } from "./storage/types";
import { hostsOriginals, hostsProxies, LIBRARY_UPLOADS, lookLevelOf, proxyQualityOf, type Blur, type LibraryUpload, type LookLevel, type ProxyQuality } from "../../contracts/library";

/**
 * The library database uses Node's built-in `node:sqlite`: no native dependency. It needs Node 22.13+ (the
 * Docker image is node:22; the dev machine runs 22.18). Node prints a one-line experimental warning on first use.
 */

function reviewIdsOnDisk(dataDir: string): Set<string> {
  const ids = new Set<string>();
  for (const dir of [path.join(dataDir, "review"), path.join(dataDir, "review", "trash")]) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "trash") continue;
      if (existsSync(path.join(dir, e.name, "meta.json"))) ids.add(e.name);
    }
  }
  return ids;
}

/**
 * Backfills `assets.has_review` from `$DATA_DIR/review` and `$DATA_DIR/review/trash` in one scan.
 * Called on startup (openLibraryDb).
 */
export function backfillHasReview(db: DatabaseSync, dataDir = env.dataDir): void {
  const ids = [...reviewIdsOnDisk(dataDir)];
  db.exec("SAVEPOINT backfill_has_review");
  try {
    if (ids.length) {
      const jsonIds = JSON.stringify(ids);
      db.prepare("UPDATE assets SET has_review = 1 WHERE (has_review IS NULL OR has_review = 0) AND id IN (SELECT value FROM json_each(?))").run(jsonIds);
      db.prepare("UPDATE assets SET has_review = 0 WHERE (has_review IS NULL OR has_review = 1) AND id NOT IN (SELECT value FROM json_each(?))").run(jsonIds);
    } else {
      db.prepare("UPDATE assets SET has_review = 0 WHERE has_review IS NULL OR has_review = 1").run();
    }
    db.exec("RELEASE SAVEPOINT backfill_has_review");
  } catch (e) {
    db.exec("ROLLBACK TO SAVEPOINT backfill_has_review");
    db.exec("RELEASE SAVEPOINT backfill_has_review");
    throw e;
  }
}

/** Updates `assets.has_review` directly for one asset (called when review membership changes or is observed). */
export function setHasReview(assetId: string, hasReview: boolean, db: DatabaseSync = libraryDb()): void {
  db.prepare("UPDATE assets SET has_review = ? WHERE id = ?").run(hasReview ? 1 : 0, assetId);
}

/**
 * Ensures hot lookup indexes exist on the library SQLite database. Idempotent (`IF NOT EXISTS`),
 * safe to call on any already-migrated DB without altering `PRAGMA user_version`.
 */
export function ensureLibraryIndexes(db: DatabaseSync): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_versions_asset_n;
    DROP INDEX IF EXISTS idx_jobs_version;
    CREATE INDEX IF NOT EXISTS idx_assets_lib_trashed_created ON assets(library_id, trashed_at, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_assets_lib_kind_trashed ON assets(library_id, kind, trashed_at);
    -- Match both parts of the page cursor so SQLite can stop at the page limit, even within a single kind.
    CREATE INDEX IF NOT EXISTS idx_assets_live_kind ON assets(library_id, kind, id)
      WHERE trashed_at IS NULL AND left_hidden_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_assets_live_title ON assets(library_id, title COLLATE NOCASE, id)
      WHERE trashed_at IS NULL AND left_hidden_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_assets_current_version ON assets(current_version_id);
    -- Both recommendation searches join each vector to its current asset. A library-only
    -- lookup here can revisit every live asset for every vector, blocking other requests.
    CREATE INDEX IF NOT EXISTS idx_assets_live_version ON assets(library_id, current_version_id)
      WHERE trashed_at IS NULL AND left_hidden_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_assets_has_review ON assets(library_id, has_review) WHERE has_review = 1;
    CREATE INDEX IF NOT EXISTS idx_versions_state ON asset_versions(state);
    CREATE INDEX IF NOT EXISTS idx_versions_full_sha ON asset_versions(full_sha256) WHERE full_sha256 IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_versions_unrooted ON asset_versions(root_tried_report, mac_device, from_device, created_by) WHERE root IS NULL;
    CREATE INDEX IF NOT EXISTS idx_versions_root_created_id ON asset_versions(root, created_at DESC, id DESC) WHERE root IS NOT NULL;
    -- The timeline sweep checks for versions covered by its -1 fallback even when no library requested a watch.
    CREATE INDEX IF NOT EXISTS idx_versions_pre_epoch ON asset_versions(created_at) WHERE created_at <= -1;
    CREATE INDEX IF NOT EXISTS idx_jobs_state_kind_run ON jobs(state, kind, run_after);
    CREATE INDEX IF NOT EXISTS idx_jobs_library_state ON jobs(library_id, state);
    CREATE INDEX IF NOT EXISTS idx_embeddings_model_version ON embeddings(model, version_id);
    CREATE INDEX IF NOT EXISTS idx_pictures_model_version ON pictures(model, version_id);
    CREATE INDEX IF NOT EXISTS idx_collections_lib_parent ON collections(library_id, parent_id);
    CREATE INDEX IF NOT EXISTS idx_uploads_lib_state_exp ON uploads(library_id, state, expires_at);
    CREATE INDEX IF NOT EXISTS idx_watch_seen_lib_ver ON watch_seen(library_id, version_id);
    CREATE INDEX IF NOT EXISTS idx_piece_items_piece_pos ON piece_items(piece_id, position);
    CREATE INDEX IF NOT EXISTS idx_pieces_lib_col_trashed ON pieces(library_id, collection_id, trashed_at);
  `);
}

/** Opens a library database file and runs the migrations it is missing. */
export function openLibraryDb(file: string): DatabaseSync {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (file !== ":memory:") chmodSync(file, 0o600); // it holds libraries' own bucket keys (storage_config); the -wal and -shm files follow its mode
  // foreign keys (node:sqlite's default is on) are off while migrations run: a table rebuild (migration 3) drops a parent table
  // synchronous NORMAL: a commit no longer waits for the disk. node:sqlite stops every request while a statement runs, and
  // a flush a write (FULL, the default) made 600 one-row writes a 7 s stop of the whole server. The file stays whole
  // either way; what a power cut can lose is the last moments of writes, never a stop or a restart of the app
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;");
  const done = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  for (let i = done; i < MIGRATIONS.length; i++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[i]!);
      if (db.prepare("PRAGMA foreign_key_check").all().length) throw new Error(`Library migration ${i + 1} broke a foreign key`);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  ensureLibraryIndexes(db);
  db.exec("PRAGMA foreign_keys = ON");
  if (file !== ":memory:") backfillHasReview(db);
  return db;
}

let shared: DatabaseSync | null = null;

/** The server's library database, $DATA_DIR/library/library.db, opened on first use. */
export const libraryDb = (): DatabaseSync => (shared ??= timeQueries(openLibraryDb(path.join(env.dataDir, "library", "library.db"))));

const local = localBlobs(path.join(env.dataDir, "library", "blobs"));
const remotes = new Map<string, BlobStore>();

/** Where an S3 library's bucket is: the server's (LIBRARY_S3_*, keys may come from Settings → API keys) or its own. */
export interface StorageConfig {
  mode: "server" | "own";
  endpoint?: string;
  region?: string;
  bucket?: string;
  pathStyle?: boolean;
  accessKey?: string;
  secretKey?: string;
}

/** The server's bucket for libraries, read at each use (a key saved in Settings lands in process.env). Null: not set up. */
export function serverBucket(): S3Place | null {
  const e = process.env;
  const bucket = e.LIBRARY_S3_BUCKET?.trim();
  const accessKey = e.LIBRARY_S3_ACCESS_KEY?.trim();
  const secretKey = e.LIBRARY_S3_SECRET_KEY?.trim();
  if (!bucket || !accessKey || !secretKey) return null;
  const endpoint = e.LIBRARY_S3_ENDPOINT?.trim() ?? "";
  return { endpoint, region: e.LIBRARY_S3_REGION?.trim() ?? "", bucket, pathStyle: e.LIBRARY_S3_FORCE_PATH_STYLE === "true", accessKey, secretKey };
}

/** The bucket a stored config names: own keys go only with the library's own endpoint and bucket, never the server's. */
export function placeOf(c: StorageConfig): S3Place | null {
  if (c.mode === "server") return serverBucket();
  if (!c.bucket || !c.accessKey || !c.secretKey) return null;
  return { endpoint: c.endpoint ?? "", region: c.region ?? "", bucket: c.bucket, pathStyle: !!c.pathStyle, accessKey: c.accessKey, secretKey: c.secretKey };
}

/** A Bunny library's zone, as its saved config names it (the same shape as BunnyPlace without the test origin). */
export type BunnyConfig = Omit<BunnyPlace, "origin">;

/** The store a library keeps its files in: local unless its owner chose a bucket. */
export function libraryStore(libraryId: string): BlobStore {
  const r = libraryDb().prepare("SELECT storage_kind, storage_config FROM libraries WHERE id = ?").get(libraryId) as
    | { storage_kind: "local" | "s3" | "bunny"; storage_config: string | null }
    | undefined;
  if (!r || r.storage_kind === "local") return local;
  return remoteStore(r.storage_kind, JSON.parse(r.storage_config ?? "{}") as StorageConfig & BunnyConfig);
}

/**
 * Where a library whose originals stay on this disk keeps its proxies instead: a bucket or a Bunny zone (Library
 * settings → Storage, "Proxies only"), saved as `{ proxies }` in storage_config. Null: next to the originals.
 */
export type ProxyPlace = ({ kind: "s3" } & StorageConfig) | ({ kind: "bunny" } & BunnyConfig);

export function proxyPlace(libraryId: string): ProxyPlace | null {
  const r = libraryDb().prepare("SELECT storage_kind, storage_config FROM libraries WHERE id = ?").get(libraryId) as
    | { storage_kind: string; storage_config: string | null }
    | undefined;
  if (r?.storage_kind !== "local" || !r.storage_config) return null;
  return (JSON.parse(r.storage_config) as { proxies?: ProxyPlace }).proxies ?? null;
}

/** Whether the library's proxies go to the cloud while its originals stay here: then every video gets one. */
export const proxiesInCloud = (libraryId: string): boolean => !!proxyPlace(libraryId);

/** A bucket or Bunny zone as a store, one per place, shared by every library that uses it. */
function remoteStore(kind: "s3" | "bunny", config: StorageConfig & BunnyConfig): BlobStore {
  if (kind === "s3") {
    const place = placeOf(config);
    if (!place) throw new Error("This library's bucket is not set up");
    return s3For(place);
  }
  const zone = { ...config } as BunnyConfig & { kind?: string };
  delete zone.kind;
  if (!zone.zone || !zone.accessKey) throw new Error("This library's bucket is not set up");
  const id = JSON.stringify(["bunny", zone]);
  let store = remotes.get(id);
  if (!store) {
    store = bunnyBlobs(zone, path.join(env.dataDir, "library", "cache"), { cacheBytes: cacheBytes() });
    remotes.set(id, store);
  }
  return store;
}

const cacheBytes = () => {
  const gb = Number(process.env.LIBRARY_CACHE_GB?.trim() || 20);
  return (Number.isFinite(gb) && gb > 0 ? gb : 20) * 1024 ** 3;
};

/** The server's own bucket as a store (the upload relay's hop), or null when LIBRARY_S3_* is not set up. */
export function serverStore(): BlobStore | null {
  const place = serverBucket();
  return place ? s3For(place) : null;
}

/** One store per bucket, shared by every library that uses it. */
function s3For(place: S3Place): BlobStore {
  const id = JSON.stringify(place);
  let store = remotes.get(id);
  if (!store) {
    store = s3Blobs(s3Client(place), place.bucket, path.join(env.dataDir, "library", "cache"), { cacheBytes: cacheBytes() });
    remotes.set(id, store);
  }
  return store;
}

/** A change in a library's stored bytes, on today's usage_daily row (UTC), which starts from the latest earlier row. */
export function meter(libraryId: string, delta: number): void {
  if (!delta) return;
  libraryDb()
    .prepare(
      `INSERT INTO usage_daily (library_id, day, stored_bytes)
       VALUES ($lib, $day, COALESCE((SELECT stored_bytes FROM usage_daily WHERE library_id = $lib ORDER BY day DESC LIMIT 1), 0) + $delta)
       ON CONFLICT (library_id, day) DO UPDATE SET stored_bytes = excluded.stored_bytes`,
    )
    .run({ lib: libraryId, day: new Date().toISOString().slice(0, 10), delta });
}

const libraryOf = (key: string) => /^libraries\/([^/]+)\//.exec(key)?.[1] ?? "";

/** The store a key is in: a proxy goes to the library's proxy place when it has one, everything else to its own store. */
export const storeOf = (key: string): BlobStore => {
  const lib = libraryOf(key);
  const proxies = key.endsWith("/proxy.mp4") ? proxyPlace(lib) : null;
  return proxies ? remoteStore(proxies.kind, proxies as unknown as StorageConfig & BunnyConfig) : libraryStore(lib);
};

/**
 * The library's files by key, in the store of the library the key names (every key starts libraries/<libraryId>/), or
 * its proxy place for a proxy. Shared by the routes and the worker. Whatever is in a bucket is metered: each put and
 * delete moves usage_daily by its bytes (a put over an existing key by the difference). This disk writes no usage.
 */
export function rememberObject(key: string, bytes: number | null): void {
  libraryDb().prepare("INSERT OR REPLACE INTO library_object_checks (storage_key, bytes, checked_at) VALUES (?, ?, ?)").run(key, bytes, Date.now());
}

export const blobs: Omit<BlobStore, "kind" | "caps"> = {
  async put(key, file, opts) {
    const store = storeOf(key);
    const before = store.kind === "local" ? 0 : (await store.stat(key))?.bytes ?? 0;
    const r = await store.put(key, file, opts);
    if (storeOf(key) === store) rememberObject(key, r.bytes);
    if (store.kind !== "local") meter(libraryOf(key), r.bytes - before);
    return r;
  },
  async delete(key) {
    const store = storeOf(key);
    const before = store.kind === "local" ? 0 : (await store.stat(key))?.bytes ?? 0;
    await store.delete(key);
    if (storeOf(key) === store) rememberObject(key, null);
    if (store.kind !== "local") meter(libraryOf(key), -before);
  },
  stat: (key) => storeOf(key).stat(key),
  localCopy: (key) => storeOf(key).localCopy(key),
  locate: (key, ttl, opts) => storeOf(key).locate(key, ttl, opts),
};

/** A library's on/off setting. describe and embed spend AI on every upload, so they are off until its owner turns them on. */
/**
 * All start on: describing and shot descriptions run on the uploader's own AI (or park until they connect one), and a
 * big upload says first what it will take (estimate.ts); search by meaning runs on this server's own model, or on an OpenAI key on Creator Toolset Cloud (embed.ts),
 * search by picture where this server makes picture vectors (pictures.ts).
 */
// proxy: off until its owner turns it on (setup asks; owner, 2026-11-25). A library from before that default stores true (schema.ts)
export const SETTING_DEFAULTS = { describe: true, look: true, timeline: true, embed: true, proxy: false, pictures: true, transcribe: true, transcribeBroll: true } as const;
/**
 * The settings key holding when each background catch-up's switch went on (ms): the catch-up fills only files added since,
 * so turning a switch on never fills the files already there (those take "Make for the missing", made.ts). Absent: every file.
 */
export const SINCE = { look: "lookSince", lookTalking: "lookTalkingSince", timeline: "timelineSince", embed: "embedSince", pictures: "picturesSince", proxy: "proxySince" } as const;
/** SQL on the library `l` and the version `v`: the catch-up of `key` may fill `v`. */
export const sinceSql = (key: keyof typeof SINCE): string => `v.created_at >= IFNULL(json_extract(l.settings, '$.${SINCE[key]}'), 0)`;
/** SQL on the library `l`, the asset `a` and the version `v`: `v` gets shot descriptions unasked (a talking take: since Max went on too). */
export const LOOK_SINCE = `${sinceSql("look")} AND (IFNULL(a.roll, '') != 'a' OR ${sinceSql("lookTalking")})`;
/**
 * A new library's stored settings (UNIFIED-PRD §2 M4, M9): Smart folders, no monthly limit. Existing libraries keep
 * what they store (none of these is written to them).
 */
export const newLibrarySettings = (extra: Record<string, unknown> = {}): string => JSON.stringify({ organize: "ai", ...extra });

/** What a file added from a computer the server is not on sends here (contracts LibrarySettings.upload); old true/false read as all/none. */
export const uploadOf = (v: unknown): LibraryUpload => (v === true || v === 1 ? "all" : LIBRARY_UPLOADS.includes(v as LibraryUpload) ? (v as LibraryUpload) : "none");
export const libraryUpload = (libraryId: string): LibraryUpload =>
  uploadOf((libraryDb().prepare("SELECT json_extract(settings, '$.upload') AS v FROM libraries WHERE id = ?").get(libraryId) as { v: unknown } | undefined)?.v);
/** What a final sends from a computer (contracts LibrarySettings.finalsUpload): "all" when it was never set. */
export const finalsUpload = (libraryId: string): LibraryUpload => {
  const v = (libraryDb().prepare("SELECT json_extract(settings, '$.finalsUpload') AS v FROM libraries WHERE id = ?").get(libraryId) as { v: unknown } | undefined)?.v;
  return v === null || v === undefined ? "all" : uploadOf(v);
};
/**
 * Blur faces (contracts LibrarySettings.blurFaces): whether Face Blur automatically covers new clips on the Mac.
 */
export const blursFaces = (libraryId: string): boolean =>
  (libraryDb().prepare("SELECT json_extract(settings, '$.blurFaces') AS v FROM libraries WHERE id = ?").get(libraryId) as { v: unknown } | undefined)?.v === 1;
/**
 * Asset `a` is a sound with no picture: filed as audio (by its name) and every version of it read with no video stream
 * (a probe with no video codec and no width). A file named like a sound that holds a picture, or one not read yet, is not.
 */
export const SOUND_ONLY_SQL = `(a.kind = 'audio' AND NOT EXISTS (SELECT 1 FROM asset_versions pv WHERE pv.asset_id = a.id
  AND (pv.probe IS NULL OR COALESCE(json_extract(pv.probe, '$.vcodec'), '') <> '' OR COALESCE(json_extract(pv.probe, '$.width'), 0) <> 0)))`;
/**
 * Asset `a`'s blur answer (assets.blur, contracts Blur): a file nobody answered for (null) reads its library's Blur faces;
 * a sound with no picture is no (a song never gets a blurred render, and never waits for one).
 */
// the file's own answer, else a folder it is in (or any ancestor folder) kept as filmed, else its library's Blur faces
export const BLUR_SQL = `CASE WHEN ${SOUND_ONLY_SQL} THEN 'no' ELSE COALESCE(a.blur, (WITH RECURSIVE anc(id, parent_id, blur, path) AS (SELECT fc.id, fc.parent_id, fc.blur, ',' || fc.id || ',' FROM collection_items fi JOIN collections fc ON fc.id = fi.collection_id WHERE fi.asset_id = a.id UNION ALL SELECT p.id, p.parent_id, p.blur, anc.path || p.id || ',' FROM anc JOIN collections p ON p.id = anc.parent_id WHERE anc.parent_id IS NOT NULL AND instr(anc.path, ',' || p.id || ',') = 0) SELECT 'no' FROM anc WHERE blur = 'no' LIMIT 1), CASE WHEN (SELECT json_extract(settings, '$.blurFaces') FROM libraries WHERE id = a.library_id) IS 1 THEN 'yes' ELSE 'no' END) END`;
/** A file's proxy answer from its add (assets.proxy): yes or no where the person chose; null follows the library's Generate proxies. */
export type ProxyAnswer = "yes" | "no";
export const proxyAsked = (v: unknown): ProxyAnswer | null => (v === "yes" || v === "no" ? v : null);
export const fileProxy = (versionId: string): ProxyAnswer | null =>
  proxyAsked((libraryDb().prepare("SELECT a.proxy FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(versionId) as { proxy: unknown } | undefined)?.proxy);
/**
 * One version's blur answer and the render that plays in its place. Prefer the selected correction, then
 * the one kept for Undo, then the newest made from these bytes. The AI Editor reads it per source.
 */
export function fileBlur(versionId: string): { blur: Blur; blurredVersionId: string | null } | undefined {
  return libraryDb()
    .prepare(
      `SELECT ${BLUR_SQL} AS blur, CASE WHEN v.blurred_of IS NOT NULL THEN v.id ELSE (
         SELECT b.id FROM asset_versions b JOIN assets owner ON owner.id = b.asset_id
         WHERE b.asset_id = a.id AND b.blurred_of IN (v.sha256, v.full_sha256)
         ORDER BY b.id = owner.current_version_id DESC, b.id = owner.kept_blur_id DESC, b.n DESC LIMIT 1) END AS blurredVersionId
       FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?`,
    )
    .get(versionId) as { blur: Blur; blurredVersionId: string | null } | undefined;
}
/** The version the AI Editor reads for `versionId`: a file marked yes plays as its blurred render when one exists, else as filmed. */
export function playOf(versionId: string): string {
  const f = fileBlur(versionId);
  return f?.blur === "yes" && f.blurredVersionId ? f.blurredVersionId : versionId;
}
/** A version is a blurred render (asset_versions.blurred_of: the full SHA-256 of the original it was made from). */
export const isBlurred = (versionId: string): boolean =>
  !!(libraryDb().prepare("SELECT blurred_of FROM asset_versions WHERE id = ?").get(versionId) as { blurred_of: string | null } | undefined)?.blurred_of;
/** Whether a collection is its library's Finals (finals.ts finalsCollectionId). */
export const isFinalsCollection = (collectionId: string): boolean =>
  !!libraryDb().prepare("SELECT 1 FROM collections WHERE id = ? AND parent_id IS NULL AND kind = 'manual' AND name = 'Finals'").get(collectionId);
/** The upload setting one version follows: a final's when its asset is in Finals, else the library's. */
export function versionUpload(versionId: string): LibraryUpload {
  const r = libraryDb()
    .prepare(
      `SELECT a.library_id AS lib, a.upload, EXISTS (SELECT 1 FROM collection_items ci JOIN collections c ON c.id = ci.collection_id
         WHERE ci.asset_id = a.id AND c.parent_id IS NULL AND c.kind = 'manual' AND c.name = 'Finals') AS fin
       FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?`,
    )
    .get(versionId) as { lib: string; upload: string | null; fin: number } | undefined;
  // kept on its computer at its add: nothing of it goes to the server
  if (r?.upload === "no") return "none";
  return !r ? "none" : r.fin ? finalsUpload(r.lib) : libraryUpload(r.lib);
}

/** Explicitly sending an original for a link authorizes that version only. A new current version needs its own
 * decision. The sender checks for any such link, the viewer must have the particular link that requested it. */
export function linkOriginal(versionId: string, hash?: string): boolean {
  const live = libraryDb().prepare(
    `SELECT 1 FROM shares s JOIN asset_versions v ON v.id = s.original_version JOIN assets a ON a.id = v.asset_id
     WHERE s.original_version = ? AND s.scope = 'download' AND s.expires_at > ? AND (? IS NULL OR s.token_hash = ?)
       AND a.library_id = s.library_id AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
       AND ((s.target_kind = 'asset' AND s.target_id = a.id AND a.current_version_id = v.id)
         OR (s.target_kind = 'version' AND s.target_id = v.id)) LIMIT 1`,
  ).get(versionId, Date.now(), hash ?? null, hash ?? null);
  return !!live && (fileBlur(versionId)?.blur === "no" || isBlurred(versionId));
}

/** Only the job sending the file and the decision to keep it need this exception. Library access stays unchanged. */
export function sendUpload(versionId: string): LibraryUpload {
  const mode = versionUpload(versionId);
  if (hostsOriginals(mode) || !linkOriginal(versionId)) return mode;
  return hostsProxies(mode) ? "all" : "originals";
}

/** Originals only: the server keeps no proxy of a library's clips (UNIFIED-PRD §4.2); a computer's proxy is refused there. */
export const keepsOnlyOriginals = (libraryId: string): boolean => {
  const u = libraryUpload(libraryId);
  return hostsOriginals(u) && !hostsProxies(u);
};

export const libraryProxyQuality = (libraryId: string): ProxyQuality =>
  proxyQualityOf((libraryDb().prepare("SELECT json_extract(settings, '$.proxyQuality') AS q FROM libraries WHERE id = ?").get(libraryId) as { q: unknown } | undefined)?.q);

export const librarySetting = (libraryId: string, key: keyof typeof SETTING_DEFAULTS): boolean => {
  const on = (libraryDb().prepare(`SELECT json_extract(settings, '$.${key}') AS on_ FROM libraries WHERE id = ?`).get(libraryId) as { on_: number | null } | undefined)?.on_;
  return on === null || on === undefined ? SETTING_DEFAULTS[key] : !!on;
};

/**
 * Generate proxies makes `versionId`'s proxy unasked: the switch is on and the file was added since it went on (SINCE).
 * A file from before takes What's made → Make for the missing, a clip's own ask, or the add's answer; never a probe that
 * runs again (a disk back after being away would queue every old clip's proxy).
 */
export const makesProxyOf = (libraryId: string, versionId: string): boolean =>
  librarySetting(libraryId, "proxy") &&
  !!libraryDb().prepare(`SELECT 1 FROM asset_versions v JOIN libraries l ON l.id = ? WHERE v.id = ? AND ${sinceSql("proxy")}`).get(libraryId, versionId);

/** How densely the library describes shots (contracts LOOK_LEVELS). */
export const libraryLookLevel = (libraryId: string): LookLevel =>
  lookLevelOf((libraryDb().prepare("SELECT json_extract(settings, '$.lookLevel') AS v FROM libraries WHERE id = ?").get(libraryId) as { v: unknown } | undefined)?.v);
