import type { DatabaseSync } from "node:sqlite";
import { downloadKind } from "./upload-gate";
import { asTurn } from "./turn";
import { proxySize, type AssetCard, type AssetKind, type Blur, type AssetPage, type LibrarySort, type SearchQuery } from "../../contracts/library";
import { isMacPlaceholderProbe, type ProbeSummary } from "./media/probe";
import { inReview } from "./trash";
import { facetClauses } from "./sources";
import { deviceOf } from "../lib/devices";
import { BLUR_SQL, libraryProxyQuality } from "./db";
import { placeWordOf } from "../../contracts/places";
import { folderStatesFor } from "./places";
import { GONE_ON_COMPUTER_SQL, ON_COMPUTER_SQL, whereIsMany } from "./whereis";
import { FILE_DATE, FILMED as FILMED_V } from "./shoots";

/**
 * Asset listing for the library (tasks/media-library-plan.md, sections 6 and 8): one SQL statement from a
 * SearchQuery, keyset-paged on (created_at, id), newest first. Full text goes through search_assets (FTS5), where
 * every word is a quoted prefix, so no user text can break the MATCH syntax.
 */

export const DEFAULT_LIMIT = 60;
export const MAX_LIMIT = 200;
export const KINDS: AssetKind[] = ["video", "image", "audio", "doc"];

/**
 * Each order as one SQL key and its direction; the id breaks ties in the same direction, and the cursor carries the key
 * and the id of a page's last row. The same expression orders and pages, so a page never skips or repeats a clip.
 * A clip with no length (a picture, a document, one not read yet) is last both ways; Filmed falls back to the file's own date, then to when it was added.
 * ponytail: Name is SQLite's NOCASE ("clip 10" before "clip 2"); a numeric-aware collation if people number their clips
 */
const LENGTH = "json_extract(v.probe, '$.duration')";
export const SORTS: Record<LibrarySort, { key: string; desc: boolean; text?: true }> = {
  new: { key: "a.created_at", desc: true },
  old: { key: "a.created_at", desc: false },
  name: { key: "a.title COLLATE NOCASE", desc: false, text: true },
  "name-za": { key: "a.title COLLATE NOCASE", desc: true, text: true },
  longest: { key: `COALESCE(NULLIF(${LENGTH}, 0), -1)`, desc: true },
  shortest: { key: `COALESCE(NULLIF(${LENGTH}, 0), 1e15)`, desc: false },
  filmed: { key: FILMED_V, desc: true },
  "filmed-old": { key: FILMED_V, desc: false },
  biggest: { key: "v.bytes", desc: true },
  smallest: { key: "v.bytes", desc: false },
  kind: { key: "a.kind", desc: false, text: true },
  "kind-za": { key: "a.kind", desc: true, text: true },
};

/** FTS5 query: each word quoted as a prefix match, words ANDed. Null when there are no words. */
export function ftsQuery(q: string): string | null {
  const words = q.split(/\s+/).filter(Boolean).slice(0, 12);
  return words.length ? words.map((w) => `"${w.replace(/"/g, '""')}"*`).join(" ") : null;
}

/** Everything written about a version's picture, the person's words first, then the AI's: what search, search by meaning and the AI read. */
export function KNOWN(version: string): string {
  return `(SELECT group_concat(text, char(10)) FROM (SELECT text FROM descriptions dd WHERE dd.version_id = ${version} ORDER BY dd.source = 'user' DESC))`;
}

/** Everything written about one version's picture (KNOWN), read by id. */
export const knownOf = (db: DatabaseSync, versionId: string): string => (db.prepare(`SELECT ${KNOWN("?")} AS text`).get(versionId) as { text: string | null }).text ?? "";

/** The description people see: a human's wins over the AI's, which then follows it. `source || char(31) || text [|| char(31) || the AI's]`, split by toCard. */
function SHOWN(version: string): string {
  return `(SELECT source || char(31) || text || IFNULL(char(31) || (SELECT o.text FROM descriptions o WHERE o.version_id = dd.version_id AND o.source = 'ai' AND dd.source = 'user'), '')
    FROM descriptions dd WHERE dd.version_id = ${version} ORDER BY dd.source = 'user' DESC LIMIT 1)`;
}

/**
 * Finished work, which never has a roll (roll.ts): a file saved as finished (filed_roll 'none': an export, a Review video,
 * review.ts toLibrary) or an asset with a version in a Finals piece. The library's own pages are footage: the listing,
 * search, tag and place counts and folder counts leave it out; Review and Finals show it, and reads by id still find it.
 */
export const FINISHED = `(a.filed_roll IS 'none' OR a.id IN (SELECT id FROM uncertain_outputs)
  OR EXISTS (SELECT 1 FROM piece_items fp JOIN asset_versions fv ON fv.id=fp.version_id WHERE fv.asset_id=a.id
    AND NOT EXISTS (SELECT 1 FROM delivered_originals orig WHERE orig.version=fv.id)))`;
/** SQL: job `table`'s asset is footage, not finished Review/Finals work (hidden from the Media Library). */
export const notFinished = (table = "j"): string =>
  `NOT EXISTS (SELECT 1 FROM asset_versions fv JOIN assets a ON a.id = fv.asset_id WHERE fv.id = ${table}.version_id AND ${FINISHED})`;
export const NOT_FINISHED_JOB = notFinished();

/** In no folder: a folder is a plain collection (Finals, finals.ts, and a saved search's old item rows are not), and not
 * listed by the A-roll or B-roll folder either (filed there, the top level would show it twice). */
const UNFILED = `(a.id NOT IN (SELECT fi.asset_id FROM collection_items fi JOIN collections fc ON fc.id = fi.collection_id
      WHERE fc.kind = 'manual' AND NOT (fc.parent_id IS NULL AND fc.name = 'Finals'))
    AND NOT (a.roll IS NOT NULL AND EXISTS (SELECT 1 FROM collections rc WHERE rc.library_id = a.library_id AND rc.kind = 'smart'
      AND json_extract(rc.query, '$.roll') = a.roll AND (SELECT COUNT(*) FROM json_each(rc.query)) = 1)))`;

/** Rewrites an asset's search row (FTS5 has no upsert): its title, tags and the shown description of its current version. */
export function indexAsset(db: DatabaseSync, assetId: string, mode: "new" | "replace" = "replace"): void {
  const a = db.prepare(`SELECT library_id, title, ${KNOWN("assets.current_version_id")} AS description FROM assets WHERE id = ?`).get(assetId) as
    | { library_id: string; title: string; description: string | null }
    | undefined;
  if (!a) return;
  const tags = (db.prepare("SELECT tag FROM asset_tags WHERE asset_id = ?").all(assetId) as { tag: string }[])
    .map((r) => r.tag)
    .join(" ");
  // FTS5 leaves asset_id unindexed. Only a newly generated ID can skip this full scan.
  if (mode !== "new") db.prepare("DELETE FROM search_assets WHERE asset_id = ?").run(assetId);
  db.prepare("INSERT INTO search_assets (asset_id, library_id, title, tags, description) VALUES (?, ?, ?, ?, ?)").run(
    assetId,
    a.library_id,
    a.title,
    tags,
    a.description ?? "",
  );
}

/**
 * Reads the query string of GET /assets. Unknown kinds are dropped; limit is clamped to 1..200. A computer is kept only
 * when it is `username`'s own.
 */
export function parseSearch(p: Record<string, string | undefined>, username?: string): SearchQuery & { phoneBy?: string } {
  const device = p.device && username && deviceOf(p.device)?.owner === username ? p.device : undefined;
  const num = (v: string | undefined) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);
  const kind = (p.kind ?? "").split(",").filter((k): k is AssetKind => KINDS.includes(k as AssetKind));
  const limit = num(p.limit);
  // plug-in facets: f.<key>=a,b (values only ever compared by the facet's own SQL)
  const picked = Object.fromEntries(
    Object.entries(p)
      .filter(([k]) => k.startsWith("f."))
      .map(([k, v]) => [k.slice(2, 80), (v ?? "").split(",").map((s) => s.slice(0, 80)).filter(Boolean).slice(0, 20)] as const)
      .filter(([, vs]) => vs.length),
  );
  return {
    ...(p.q?.trim() ? { q: p.q.trim().slice(0, 200) } : {}),
    ...(kind.length ? { kind } : {}),
    ...(p.tag ? { tags: [...new Set(p.tag.split(",").map((t) => t.trim().slice(0, 80)).filter(Boolean))].slice(0, 20) } : {}),
    ...(num(p.filmedFrom) !== undefined ? { filmedFrom: num(p.filmedFrom) } : {}),
    ...(num(p.filmedTo) !== undefined ? { filmedTo: num(p.filmedTo) } : {}),
    ...(p.place && /^[A-Z]{2}$/.test(p.place) ? { place: p.place } : {}),
    ...(p.orientation === "vertical" || p.orientation === "horizontal" ? { orientation: p.orientation } : {}),
    ...(p.location === "server" || p.location === "server-only" || p.location === "here" || p.location === "here-only"
      ? { location: p.location }
      : p.here === "1"
        ? { location: "here" as const }
        : {}),
    ...(p.phone === "mine" && username ? { phoneBy: username } : {}),
    ...(device ? { device, ...(p.missing === "1" ? { missing: true as const } : {}) } : {}),
    ...(num(p.from) !== undefined ? { from: num(p.from) } : {}),
    ...(num(p.to) !== undefined ? { to: num(p.to) } : {}),
    ...(p.cursor ? { cursor: p.cursor } : {}),
    ...(p.collectionId ? { collectionId: p.collectionId.slice(0, 64) } : {}),
    ...(p.trashed === "1" ? { trashed: true } : {}),
    ...(p.unfiled === "1" ? { unfiled: true } : {}),
    ...(p.roll === "a" || p.roll === "b" ? { roll: p.roll } : {}),
    ...(p.versions ? { versions: p.versions.split(",").filter(Boolean).slice(0, MAX_LIMIT) } : {}),
    ...(Object.keys(picked).length ? { facets: picked } : {}),
    ...(p.sort && p.sort in SORTS ? { sort: p.sort as LibrarySort } : {}),
    limit: Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT))),
  };
}

export const CARD = `a.id AS id, a.library_id AS library_id, a.kind AS kind, a.title AS title, a.created_at AS created_at, ${FILE_DATE} AS filmed_at, v.bytes AS bytes,
  a.trashed_at AS trashed_at, v.id AS version_id, v.n AS version_n, v.state AS state, v.probe AS probe,
  ${BLUR_SQL} AS blur, a.blur_note AS blur_note, (v.blurred_of IS NULL AND ${BLUR_SQL} = 'yes') AS not_blurred, (v.held = 1 AND v.mac_path IS NULL) AS held,
  EXISTS (SELECT 1 FROM derivatives d WHERE d.version_id = v.id AND d.kind = 'thumb') AS has_thumb,
  EXISTS (SELECT 1 FROM derivatives d WHERE d.version_id = v.id AND d.kind = 'sprite') AS has_sprite,
  (SELECT d.bytes FROM derivatives d WHERE d.version_id = v.id AND d.kind = 'thumb') AS thumb_v,
  (SELECT d.bytes FROM derivatives d WHERE d.version_id = v.id AND d.kind = 'sprite') AS sprite_v,
  (SELECT d.cell_w || 'x' || d.cell_h FROM derivatives d WHERE d.version_id = v.id AND d.kind = 'sprite') AS sprite_cell,
  (SELECT group_concat(tag, char(31)) FROM asset_tags t WHERE t.asset_id = a.id) AS tags,
  (SELECT group_concat(tag, char(31)) FROM asset_tags t WHERE t.asset_id = a.id AND t.source = 'ai') AS ai_tags,
  ${SHOWN("v.id")} AS description, CASE WHEN ${FINISHED} THEN NULL ELSE a.roll END AS roll, ${FINISHED} AS finished, a.has_review AS has_review, COALESCE(v.source_path, v.mac_path, v.from_path) IS NOT NULL AS in_place, v.mac_path AS mac_path, v.mac_device AS mac_device,
  (SELECT j.kind || char(31) || j.state FROM jobs j WHERE j.version_id = v.id AND j.state IN ('queued', 'running')
    ORDER BY j.state = 'running' DESC, instr('send probe thumb wave proxy sprite fingerprint transcribe describe look embed', j.kind) LIMIT 1) AS preparing,
  (SELECT j.kind || char(31) || IFNULL(j.error, '') FROM jobs j WHERE j.version_id = v.id AND j.state = 'failed'
    AND (j.kind = 'send' OR (v.state = 'failed' AND j.kind IN ('probe', 'thumb', 'wave', 'proxy'))) ORDER BY j.id DESC LIMIT 1) AS failed`;

export interface CardRow {
  id: string;
  library_id: string;
  /** Blur faces is on and this version is not a blurred render */
  not_blurred?: number;
  /** its file is on the server, held until the main computer has it (held.ts) */
  held?: number;
  blur_note?: string | null;
  blur?: Blur;
  kind: AssetKind;
  title: string;
  created_at: number;
  /** the file's own date (shoots.ts FILE_DATE), null when it has none */
  filmed_at?: number | null;
  bytes?: number | null;
  trashed_at: number | null;
  version_id: string;
  version_n: number;
  state: AssetCard["state"];
  probe: string | null;
  has_thumb: number;
  has_sprite?: number;
  /** the picture's and the strip's size in bytes: their address's version, so a browser keeps each until it is made again */
  thumb_v?: number | null;
  sprite_v?: number | null;
  /** the strip's frame size as "WxH" (media/sprite.ts noteStrip), null for an old strip */
  sprite_cell?: string | null;
  tags: string | null;
  ai_tags: string | null;
  description: string | null;
  preparing?: string | null;
  failed?: string | null;
  roll: AssetCard["roll"] | null;
  finished: number;
  /** Indexed review membership (0/1); NULL or omitted falls back to inReview(id). */
  has_review?: number | null;
  in_place: number;
  mac_path?: string | null;
  mac_device?: string | null;
  /** the row's value in the listing's order (buildAssetQuery), for the next page's cursor */
  sort_key?: string | number | null;
}

/** When a clip was filmed (shoots.ts FILMED), through `a` only: search by meaning has no `v`. */
const FILMED = `(SELECT ${FILMED_V} FROM asset_versions v WHERE v.id = a.current_version_id)`;

/** Filmed in this country: the current version's probe (media/probe.ts countryOf). */
const PLACE = "(SELECT json_extract(pv.probe, '$.country') FROM asset_versions pv WHERE pv.id = a.current_version_id) = ?";

/** Height minus width as shown: the current version's probe, its sides swapped when the file's rotation and the library's turn stand it on its side. NULL when not probed yet. */
const TALLER = `(SELECT CASE WHEN (COALESCE(json_extract(ov.probe, '$.rotation'), 0) + COALESCE(json_extract(ov.probe, '$.turn'), 0)) % 180 = 90
  THEN json_extract(ov.probe, '$.width') - json_extract(ov.probe, '$.height') ELSE json_extract(ov.probe, '$.height') - json_extract(ov.probe, '$.width') END
  FROM asset_versions ov WHERE ov.id = a.current_version_id)`;

/** Where the current version is, from the place rows only (whereis.ts): `v.id` read as `a.current_version_id`, since search by meaning has no `v`. */
const atCurrent = (sql: string) => sql.replaceAll("= v.id", "= a.current_version_id");

/** On this computer: its proxy in the computer's cache (a 'proxy' place row, from its work claims), or its original verified or found there. */
const HERE = `(EXISTS (SELECT 1 FROM version_places xp WHERE xp.version_id = a.current_version_id AND xp.device = ? AND xp.kind = 'proxy' AND xp.state IN ('verified','found'))
  OR ${atCurrent(ON_COMPUTER_SQL)})`;

/** On the server: the current version's source is held by the server (through `a` only, since semantic/picture search has no `v`). */
const ON_SERVER = "EXISTS (SELECT 1 FROM asset_versions sv WHERE sv.id = a.current_version_id AND sv.source_key NOT LIKE 'mac:%')";

/** Missing there: that computer listed the file's folder whole and the file was not in it. A row not checked yet (a drive
 *  away, a folder not found, a row from before) or no row at all is "Not checked yet", never missing. */
const MISSING = atCurrent(GONE_ON_COMPUTER_SQL);

/** The library's own filters as SQL on `a`, for the list and for search (search.ts): every tag picked, when it was filmed. */
export function filterClauses(query: SearchQuery & { phoneBy?: string }): { sql: string; params: (string | number)[] }[] {
  const kept = query.versions ?? [];
  const keptIn = kept.length ? `a.current_version_id IN (${kept.map(() => "?").join(",")})` : "";
  const hereSql = query.device ? `(${HERE}${keptIn ? ` OR ${keptIn}` : ""})` : keptIn || "0";
  const hereParams = query.device ? [query.device, query.device, ...kept] : [...kept];
  return [
    ...(query.phoneBy ? [{ sql: "EXISTS (SELECT 1 FROM asset_versions pv WHERE pv.id = a.current_version_id AND pv.origin = 'phone' AND pv.created_by = ?)", params: [query.phoneBy] }] : []),
    ...(query.location === "here" && query.device ? [{ sql: hereSql, params: hereParams }] : []),
    ...(query.location === "here-only" ? [{ sql: `(${hereSql} AND NOT ${ON_SERVER})`, params: hereParams }] : []),
    ...(query.location === "server" ? [{ sql: ON_SERVER, params: [] }] : []),
    ...(query.location === "server-only" ? [{ sql: `(${ON_SERVER} AND NOT (${hereSql}))`, params: hereParams }] : []),
    ...(query.missing && query.device ? [{ sql: MISSING, params: [query.device, query.device] }] : []),
    ...(query.tags ?? []).map((t) => ({ sql: "a.id IN (SELECT asset_id FROM asset_tags WHERE tag = ?)", params: [t] })),
    ...(query.filmedFrom !== undefined ? [{ sql: `${FILMED} >= ?`, params: [query.filmedFrom] }] : []),
    ...(query.filmedTo !== undefined ? [{ sql: `${FILMED} < ?`, params: [query.filmedTo] }] : []),
    ...(query.place ? [{ sql: PLACE, params: [query.place] }] : []),
    ...(query.orientation ? [{ sql: `${TALLER} ${query.orientation === "vertical" ? ">" : "<"} 0`, params: [] }] : []),
  ];
}

/** Recursive SQL giving the id of a library's smart A-roll or B-roll folder and every subfolder inside it. Params: (libraryId, roll). */
export const ROLL_SUBTREE =
  `(WITH RECURSIVE sub(id) AS (` +
  `SELECT id FROM collections WHERE library_id = ? AND kind = 'smart' AND json_extract(query, '$.roll') = ? AND (SELECT COUNT(*) FROM json_each(query)) = 1 ` +
  `UNION SELECT k.id FROM collections k JOIN sub ON k.parent_id = sub.id) SELECT id FROM sub)`;

/** SQL filter for `roll` ('a' or 'b'): excludes finished work and clips sitting inside any subfolder of the opposite roll. */
export function rollClause(libraryId: string, roll: "a" | "b"): { sql: string; params: (string | number)[] } {
  const other = roll === "a" ? "b" : "a";
  return {
    sql: `a.roll = ? AND NOT ${FINISHED} AND a.id NOT IN (SELECT asset_id FROM collection_items WHERE collection_id IN ${ROLL_SUBTREE})`,
    params: [roll, libraryId, other],
  };
}

/** The SQL for one page of a library's assets, with `limit + 1` rows so the caller knows there is a next page. */
export function buildAssetQuery(
  libraryId: string,
  query: SearchQuery = {},
  opts?: { select?: string; maxLimit?: number; versionId?: string },
): { sql: string; params: (string | number)[]; limit: number } {
  const where = ["a.library_id = ?", query.trashed ? "a.trashed_at IS NOT NULL" : "a.trashed_at IS NULL AND a.left_hidden_at IS NULL"];
  const params: (string | number)[] = [libraryId];
  const fts = query.q ? ftsQuery(query.q) : null;
  if (fts) {
    where.push("a.id IN (SELECT asset_id FROM search_assets WHERE search_assets MATCH ?)");
    params.push(fts);
  }
  if (query.kind?.length) {
    where.push(`a.kind IN (${query.kind.map(() => "?").join(",")})`);
    params.push(...query.kind);
  }
  if (query.tag) {
    where.push("a.id IN (SELECT asset_id FROM asset_tags WHERE tag = ?)");
    params.push(query.tag);
  }
  if (query.from !== undefined) {
    where.push("a.created_at >= ?");
    params.push(query.from);
  }
  if (query.to !== undefined) {
    where.push("a.created_at < ?");
    params.push(query.to);
  }
  if (query.roll) {
    const r = rollClause(libraryId, query.roll);
    where.push(r.sql);
    params.push(...r.params);
  }
  // footage only (owner, 2026-11-15: "the conversions and finals I don't want to appear in the media library"),
  // except a read of named versions (Review, Finals, the AI Editor)
  if (!query.versions?.length || query.location) where.push(`NOT ${FINISHED}`);
  // a location filter that checks this computer takes the offline versions into its own SQL (filterClauses)
  const usesOffline = query.location === "here" || query.location === "here-only" || query.location === "server-only";
  if (query.versions?.length && !usesOffline) {
    where.push(`v.id IN (${query.versions.map(() => "?").join(",")})`);
    params.push(...query.versions);
  }
  if (opts?.versionId) {
    where.push("v.id = ?");
    params.push(opts.versionId);
  }
  if (query.collectionId) {
    where.push("a.id IN (SELECT asset_id FROM collection_items WHERE collection_id = ?)");
    params.push(query.collectionId);
  }
  if (query.unfiled) where.push(UNFILED);
  for (const f of facetClauses(query.facets ?? {})) {
    where.push(f.sql);
    params.push(...f.params);
  }
  for (const f of filterClauses(query)) {
    where.push(f.sql);
    params.push(...f.params);
  }
  const order = SORTS[query.sort ?? "new"] ?? SORTS.new;
  const at = query.cursor ? cursorOf(query.cursor, !!order.text) : null;
  if (at) {
    const cmp = order.desc ? "<" : ">";
    where.push(`((${order.key}) ${cmp} ? OR ((${order.key}) = ? AND a.id ${cmp} ?))`);
    params.push(at.key, at.key, at.id);
  }
  const limit = Math.min(opts?.maxLimit ?? MAX_LIMIT, Math.max(1, Math.floor(query.limit ?? DEFAULT_LIMIT)));
  params.push(limit + 1);
  const dir = order.desc ? "DESC" : "ASC";
  const named = query.versions?.length && !usesOffline;
  const sql = `SELECT ${opts?.select ?? CARD}, ${order.key} AS sort_key FROM ${named ? "delivery_items" : "assets"} a JOIN ${named ? "delivery_versions" : "asset_versions"} v ON ${named ? "v.asset_id = a.id" : "v.id = a.current_version_id"}
    WHERE ${where.join(" AND ")} ORDER BY ${order.key} ${dir}, a.id ${dir} LIMIT ?`;
  return { sql, params, limit };
}

/** Cursor = "<sort value>:<id>" of the last row on a page (the value is created_at when newest first). Ids never contain a
 *  colon, so the last colon splits it: a name may have one. */
export const cursorFor = (r: { created_at: number; id: string; sort_key?: string | number | null }) => `${r.sort_key ?? r.created_at}:${r.id}`;
function cursorOf(c: string, text: boolean): { key: string | number; id: string } | null {
  const i = c.lastIndexOf(":");
  if (i < 0) return null;
  const key = text ? c.slice(0, i) : Number(c.slice(0, i));
  return text || (i > 0 && Number.isFinite(key)) ? { key, id: c.slice(i + 1) } : null;
}

/** Where a Mac-held file is, for its card: the drive's name for one under /Volumes, else the Mac's name. */
export function macPlace(macPath: string, device: string | null): string {
  const m = /^\/Volumes\/([^/]+)\//.exec(macPath);
  if (m) return m[1]!;
  return (device && deviceOf(device)?.name) || "Mac";
}

const query = (q: Record<string, string | number | undefined>) => {
  const s = Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).join("&");
  return s ? `?${s}` : "";
};

/** Folder covers and clip cards share one cached picture, including after a turn or a rebuild. */
export const thumbnailUrl = (version: string, turn: number, bytes?: number | null) =>
  `/api/library/media/${version}/thumb${query({ t: turn || undefined, v: bytes || undefined })}`;

/** A row as the browser sees it. The probe is read field by field: GPS and other tags never leave the server. */
export function toCard(r: CardRow): AssetCard {
  const p = (r.probe ? JSON.parse(r.probe) : {}) as Partial<ProbeSummary>;
  const split = (s: string | null) => (s ? s.split("\x1f") : []);
  const review = r.has_review != null ? !!r.has_review : inReview(r.id);
  const turn = asTurn(p.turn);
  // the shape as it is watched: the file's own rotation tag (a phone filmed or recorded on its side), then the turn
  const side = (((p.rotation ?? 0) + turn) / 90) % 2 === 1;
  // Blur faces: a clip with no blurred render still shows its card picture and strip (owner, 2026-11-24); it never plays off its computer
  const notBlurred = !!r.not_blurred;
  return {
    id: r.id,
    libraryId: r.library_id,
    kind: r.kind,
    title: r.title,
    versionId: r.version_id,
    versionN: r.version_n,
    ...(p.duration ? { durationS: p.duration } : {}),
    ...(p.fps ? { fps: p.fps } : {}),
    ...(p.width ? (side ? { width: p.height, height: p.width } : { width: p.width, height: p.height }) : {}),
    ...(turn ? { turn } : {}),
    // a turned clip's pictures were made again: a new address, so no window shows the one it kept
    ...(notBlurred ? { notBlurred: true as const } : {}),
    ...(r.held ? { held: true as const } : {}),
    ...(r.blur ? { blur: r.blur } : {}),
    ...(r.blur === "no" && (r.blur_note === "none" || r.blur_note === "skipped") ? { blurNote: r.blur_note } : {}),
    ...(r.has_thumb ? { thumbUrl: thumbnailUrl(r.version_id, turn, r.thumb_v) } : {}),
    // a strip made again in the clip's shape has a new address too (its frame size), so no window keeps the old one
    ...(r.has_sprite ? { spriteUrl: `/api/library/media/${r.version_id}/sprite${query({ t: turn || undefined, s: r.sprite_cell ?? undefined, v: r.sprite_v || undefined })}` } : {}),
    tags: split(r.tags),
    aiTags: split(r.ai_tags),
    ...(r.description ? { description: describedAs(r.description) } : {}),
    state: r.state,
    ...(r.filmed_at ? { capturedAt: r.filmed_at } : {}),
    ...(r.created_at ? { addedAt: r.created_at } : {}),
    ...(r.bytes ? { bytes: r.bytes } : {}),
    ...(p.country ? { place: p.country } : {}),
    ...(r.trashed_at ? { trashedAt: r.trashed_at } : {}),
    ...(r.roll && !review ? { roll: r.roll } : {}),
    ...(r.finished || review ? { finished: true as const } : {}),
    ...(r.in_place ? { onComputer: true as const } : {}),
    ...(r.mac_path ? { onMac: macPlace(r.mac_path, r.mac_device ?? null) } : {}),
    ...(review ? { review: true as const } : {}),
    ...(r.preparing ? { preparing: { step: r.preparing.split("\x1f")[0] as NonNullable<AssetCard["preparing"]>["step"], running: r.preparing.endsWith("running") } } : {}),
    ...(r.failed ? { failed: { step: r.failed.split("\x1f")[0] as NonNullable<AssetCard["failed"]>["step"], error: r.failed.split("\x1f")[1] ?? "" } } : {}),
  };
}

const describedAs = (s: string): NonNullable<AssetCard["description"]> => {
  const [source, text = "", ai] = s.split("\x1f");
  return { source: source === "user" ? "user" : "ai", text, ...(ai ? { ai } : {}) };
};

/**
 * Marks the cards with where they are (whereis.ts, the one reader): `placeWord` seen from `device` (the asker's own
 * computer, parseSearch; none: any of the person's), for a clip some computer has a place row for; and `here` when it is
 * on that computer (its proxy cached there, or its original verified or found there).
 */
export async function markHere(db: DatabaseSync, cards: AssetCard[], device?: string): Promise<AssetCard[]> {
  if (!cards.length) return cards;
  const ids = cards.map((c) => c.versionId);
  const where = whereIsMany(ids, await folderStatesFor(ids));
  const here = device
    ? new Set(
        (db.prepare(`SELECT a.current_version_id AS id FROM assets a WHERE a.current_version_id IN (SELECT value FROM json_each(?)) AND ${HERE}`)
          .all(JSON.stringify(ids), device, device) as { id: string }[]).map((r) => r.id),
      )
    : new Set<string>();
  const proxies = proxiesOf(db, ids, device);
  return cards.map((c) => {
    const w = where.get(c.versionId);
    const placed = w?.computers.some((x) => x.original) ? { placeWord: placeWordOf(w, device) } : {};
    // The Mac can open a photo from the grid even while the full clip and location requests are still in flight.
    const local = device && c.kind === "image" ? w?.computers.find((x) => x.device === device)?.original : undefined;
    const photoPath = local?.state === "verified" || local?.state === "found" ? local.path : undefined;
    const proxy = proxies.get(c.versionId);
    const proxyOnly = w?.server.proxy && downloadKind({ id: c.libraryId, versionId: c.versionId }, w.server.original && !c.onMac, true) === "proxy";
    return { ...c, ...placed, ...(proxyOnly ? { proxyOnly: true as const } : {}), ...(photoPath ? { photoPath } : {}), ...(here.has(c.versionId) ? { here: true as const } : {}), ...(proxy ? { proxy } : {}) };
  });
}

/**
 * The videos' proxies that can play (AssetCard.proxy): one the server stores, one in computer `device`'s cache (its
 * 'proxy' place row, from its work claims). The size from the upright source and the library's Proxy quality.
 * shortcut: the quality now, not the one it was made at; keep the proxy's own probe if a change of quality shows wrong sizes.
 */
function proxiesOf(db: DatabaseSync, ids: string[], device?: string): Map<string, NonNullable<AssetCard["proxy"]>> {
  const rows = db
    .prepare(
      `SELECT v.id, v.probe, a.library_id,
         EXISTS (SELECT 1 FROM derivatives x WHERE x.version_id = v.id AND x.kind = 'proxy' AND x.storage_key IS NOT NULL) AS server,
         EXISTS (SELECT 1 FROM version_places p WHERE p.version_id = v.id AND p.kind = 'proxy' AND p.device = ? AND p.state IN ('verified','found')) AS cached
       FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id IN (SELECT value FROM json_each(?)) AND a.kind = 'video'`,
    )
    .all(device ?? "", JSON.stringify(ids)) as { id: string; probe: string | null; library_id: string; server: number; cached: number }[];
  const out = new Map<string, NonNullable<AssetCard["proxy"]>>();
  for (const r of rows) {
    const p = (r.probe ? JSON.parse(r.probe) : {}) as Partial<ProbeSummary>;
    if ((!r.server && !r.cached) || !p.width || !p.height) continue;
    // the proxy is drawn upright by the file's own rotation (turned when it is made); the library's turn is the player's
    const [w, h] = (p.rotation ?? 0) % 180 ? [p.height, p.width] : [p.width, p.height];
    out.set(r.id, { ...proxySize(w, h, libraryProxyQuality(r.library_id)), ...(r.server ? { server: true as const } : {}), ...(r.cached ? { cached: true as const } : {}) });
  }
  return out;
}

/** One page: items, plus the cursor when more follow. */
export function pageOf(rows: CardRow[], limit: number): AssetPage {
  const items = rows.slice(0, limit).map(toCard);
  const last = rows[limit - 1];
  return rows.length > limit && last ? { items, next: cursorFor(last) } : { items };
}

/** Technical probe metadata exposed to MCP media tools (read field-by-field; GPS, paths and raw tags never leave the server). */
export interface ProbeMeta {
  width?: number;
  height?: number;
  orientation?: "portrait" | "landscape" | "square";
  fps?: number;
  durationS?: number;
  hasVideo?: boolean;
  hasAudio?: boolean;
  audioChannels?: number;
  vcodec?: string;
  acodec?: string;
  colorTransfer?: string;
  isHdr?: boolean;
  fileSizeBytes?: number;
}

const HDR_TRANSFERS = /^(smpte2084|arib-std-b67|pq|hlg)$/i;

/** Parses `asset_versions.probe` (JSON string or object) into clean technical metadata, omitting null/unknown fields. */
export function parseProbeMeta(
  rawProbe: string | Record<string, unknown> | null | undefined,
  opts?: { kind?: AssetKind | string; fileSizeBytes?: number | null },
): ProbeMeta | undefined {
  let p: Record<string, unknown> | null = null;
  if (typeof rawProbe === "string") {
    try {
      const parsed = JSON.parse(rawProbe) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) p = parsed as Record<string, unknown>;
    } catch {
      p = null;
    }
  } else if (rawProbe && typeof rawProbe === "object" && !Array.isArray(rawProbe)) {
    p = rawProbe;
  }

  const posNum = (v: unknown): number | undefined => {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const out: ProbeMeta = {};
  const kind = opts?.kind;

  if (p) {
    const turn = asTurn(p.turn);
    const rot = typeof p.rotation === "number" && Number.isFinite(p.rotation) ? p.rotation : 0;
    const quarter = Math.round((rot + turn) / 90);
    const side = ((quarter % 2) + 2) % 2 === 1;
    const rawW = posNum(p.width);
    const rawH = posNum(p.height);
    const width = side ? rawH : rawW;
    const height = side ? rawW : rawH;
    if (width && height) {
      out.width = width;
      out.height = height;
      out.orientation = height > width ? "portrait" : width > height ? "landscape" : "square";
    } else if (width) {
      out.width = width;
    } else if (height) {
      out.height = height;
    }

    const fps = posNum(p.fps);
    if (fps !== undefined) out.fps = fps;
    const durationS = posNum(p.duration ?? p.durationS);
    if (durationS !== undefined) out.durationS = durationS;

    const rawVcodec = typeof p.vcodec === "string" ? p.vcodec.trim() : "";
    const rawAcodec = typeof p.acodec === "string" ? p.acodec.trim() : "";
    const rawFormat = typeof p.format === "string" ? p.format.trim() : "";
    const placeholder = isMacPlaceholderProbe({ vcodec: rawVcodec, acodec: rawAcodec, format: rawFormat });
    const vcodec = rawVcodec && rawVcodec !== "mac" ? rawVcodec : undefined;
    const acodec = rawAcodec || undefined;
    const rawCh = posNum(p.audioChannels ?? p.channels);
    const audioChannels = rawCh !== undefined ? Math.round(rawCh) : undefined;
    const hasProbeSignal = !placeholder && (Boolean(rawFormat) || Boolean(vcodec) || Boolean(acodec) || p.vcodec === "" || p.acodec === "" || p.cover === true);

    if (typeof p.hasVideo === "boolean") out.hasVideo = p.hasVideo;
    else if (kind === "image" || p.cover === true) out.hasVideo = false;
    else if (vcodec || (kind === "video" && width && height)) out.hasVideo = true;
    else if (kind === "audio" && !placeholder) out.hasVideo = false;
    else if (hasProbeSignal) out.hasVideo = false;

    if (typeof p.hasAudio === "boolean" && (!placeholder || p.hasAudio)) out.hasAudio = p.hasAudio;
    else if (acodec || audioChannels !== undefined) out.hasAudio = true;
    else if (kind === "image") out.hasAudio = false;
    else if (hasProbeSignal) out.hasAudio = false;

    if (audioChannels !== undefined) out.audioChannels = audioChannels;
    if (vcodec) out.vcodec = vcodec;
    if (acodec) out.acodec = acodec;

    const ct = typeof p.colorTransfer === "string" ? p.colorTransfer.trim() : typeof p.color_transfer === "string" ? p.color_transfer.trim() : "";
    if (ct) out.colorTransfer = ct;

    if (typeof p.isHdr === "boolean") out.isHdr = p.isHdr;
    else if (ct) out.isHdr = HDR_TRANSFERS.test(ct);
  }

  const fileSizeBytes = posNum(opts?.fileSizeBytes);
  if (fileSizeBytes !== undefined) out.fileSizeBytes = Math.round(fileSizeBytes);

  return Object.keys(out).length ? out : undefined;
}

/** Batch-reads technical probe metadata for a set of version ids (optionally scoped to one library). */
export function probeMetaForVersions(db: DatabaseSync, versionIds: string[], libraryId?: string): Map<string, ProbeMeta> {
  const unique = [...new Set(versionIds.filter(Boolean))];
  const out = new Map<string, ProbeMeta>();
  if (!unique.length) return out;
  const sql = `SELECT v.id, v.probe, v.bytes, a.kind FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id IN (SELECT value FROM json_each(?))${libraryId ? " AND a.library_id = ?" : ""}`;
  const rows = (libraryId ? db.prepare(sql).all(JSON.stringify(unique), libraryId) : db.prepare(sql).all(JSON.stringify(unique))) as {
    id: string;
    probe: string | null;
    bytes: number | null;
    kind: AssetKind;
  }[];
  for (const r of rows) {
    const meta = parseProbeMeta(r.probe, { kind: r.kind, fileSizeBytes: r.bytes });
    if (meta) out.set(r.id, meta);
  }
  return out;
}

