import { Hono, type Context } from "hono";
import { DOWNLOAD_KEYS_SQL } from "./availability";
import { downloadKind } from "./upload-gate";
import { turnVersion } from "./turn";
import { emitEvent } from "../lib/events";
import { learnSoon } from "./learn";
import { workspaceOf } from "./describe";
import { fileSmart } from "./smart";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AuthVars } from "../auth";
import type { AssetDetail, SearchHit, SearchQuery, StretchLines } from "../../contracts/library";
import { deviceOf } from "../lib/devices";
import { OWN } from "./places";
import { deviceEmbedStatus } from "../lib/device-embed";
import { env, serverKind } from "../lib/env";
import type { SessionUser } from "../users";
import { keyParts } from "./storage/types";
import { deviceStatus } from "../lib/device-transcribe";
import { libraryRole, mayWrite, versionSource } from "./access";
import { libraryDb, librarySetting } from "./db";
import { refreshDescription } from "./describe";
import { canEmbed, hitKey, meaningGettingReady, rrf, semanticHits, whyNoMeaning } from "./embed";
import { pictureHits } from "./pictures";
import { enqueueJob, prepareFirst } from "./jobs";
import { CARD, FINISHED, ftsQuery, indexAsset, markHere, parseSearch, rollClause, toCard, type CardRow } from "./query";
import { filterClauses } from "./query";
import { readerOf, viewerOf, visibleCards } from "./routes";
import { assetRef, canSee, facetClauses, libraryGatedByPlugin } from "./sources";
import { segmentsOf } from "./transcribe";
import { ratedLine } from "./look";
import { lookable } from "./shots";
import { analysedVersion, ON_ORIGINAL, originalOf } from "./blur-mirror";
import { askedWatch, canWatch, NEEDS_WATCHER, seenOnly, timelineOf } from "./timeline";
import { MAX_SIGNAL_FRAMES, parseSignal, setUserLine, storeLines, stretchesOf, takeSignal, type StretchLine } from "./stretches";

/**
 * Search, one asset in full, re-running jobs, and opening a clip in Caption Studio (tasks/media-library-plan.md,
 * sections 6, 7 and 10). Mounted at /api/library next to routes.ts. Search reads titles, tags and descriptions
 * (search_assets), what is said in the clips (search_segments) and their shot descriptions (search_stretches): a
 * segment or shot hit carries its second, so the preview opens there. Only the current version of assets out of the trash is searched. Outsiders get 404 everywhere.
 */

export const searchApp = new Hono<{ Variables: AuthVars }>();
type Ctx = Context<{ Variables: AuthVars }>;

const db = () => libraryDb();
const notFound = (c: Ctx) => c.json({ error: "Not found", code: "not_found" }, 404);
const LIMIT = 50;

type Clause = { sql: string; params: (string | number)[] };

/** What narrows a search, as the asset list narrows its page: a folder, kinds, and the plug-in facets (sources.ts). */
export function searchClauses(query: SearchQuery): Clause[] {
  return [
    ...(query.collectionId ? [{ sql: "a.id IN (SELECT asset_id FROM collection_items WHERE collection_id = ?)", params: [query.collectionId] }] : []),
    ...(query.kind?.length ? [{ sql: `a.kind IN (${query.kind.map(() => "?").join(",")})`, params: query.kind }] : []),
    ...facetClauses(query.facets ?? {}),
    ...filterClauses(query),
  ];
}

/** Asset hits first (title weighs most), then the lines said in clips, then the moments of their timelines, then the shots seen in them, each with the second it starts at. */
export function searchLibrary(libraryId: string, q: string, limit = LIMIT, fx: Clause[] = []): SearchHit[] {
  const fts = ftsQuery(q);
  if (!fts) return [];
  const fsql = fx.map((f) => ` AND ${f.sql}`).join("");
  const fparams = fx.flatMap((f) => f.params);
  const assets = db()
    .prepare(
      `SELECT ${CARD} FROM search_assets s JOIN assets a ON a.id = s.asset_id JOIN asset_versions v ON v.id = a.current_version_id
       WHERE search_assets MATCH ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL${fsql}
       ORDER BY bm25(search_assets, 0, 0, 5, 2, 1) LIMIT ?`,
    )
    .all(fts, libraryId, ...fparams, limit) as unknown as CardRow[];
  const said = db()
    .prepare(
      `SELECT ${CARD}, s.seg AS seg, snippet(search_segments, 2, '', '', '…', 16) AS snippet
       FROM search_segments s JOIN asset_versions v ON v.id = s.version_id JOIN assets a ON a.current_version_id = v.id
       WHERE search_segments MATCH ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL${fsql}
       ORDER BY bm25(search_segments) LIMIT ?`,
    )
    .all(fts, libraryId, ...fparams, limit) as unknown as (CardRow & { seg: number; snippet: string })[];
  const segs = new Map<string, ReturnType<typeof segmentsOf>>();
  const startOf = (versionId: string, seg: number) => {
    if (!segs.has(versionId)) segs.set(versionId, segmentsOf(db(), versionId));
    return segs.get(versionId)![seg]?.start ?? 0;
  };
  const seen = db()
    .prepare(
      `SELECT ${CARD}, (SELECT st.a FROM stretches st WHERE st.version_id = s.version_id AND st.seg = s.seg LIMIT 1) AS at,
         snippet(search_stretches, 2, '', '', '…', 16) AS snippet
       FROM search_stretches s JOIN asset_versions v ON v.id = s.version_id JOIN assets a ON a.current_version_id = v.id
       WHERE search_stretches MATCH ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL${fsql}
       ORDER BY bm25(search_stretches) LIMIT ?`,
    )
    .all(fts, libraryId, ...fparams, limit) as unknown as (CardRow & { at: number | null; snippet: string })[];
  // the timelines' events (timeline.ts): what happens and what is heard, each with its start
  const timed = db()
    .prepare(
      `SELECT ${CARD}, s.a AS at, snippet(search_timeline, 2, '', '', '…', 16) AS snippet
       FROM search_timeline s JOIN asset_versions v ON v.id = s.version_id JOIN assets a ON a.current_version_id = v.id
       WHERE search_timeline MATCH ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL${fsql}
       ORDER BY bm25(search_timeline) LIMIT ?`,
    )
    .all(fts, libraryId, ...fparams, limit) as unknown as (CardRow & { at: number | null; snippet: string })[];
  return [
    ...assets.map((r) => ({ asset: toCard(r) })),
    ...said.map((r) => ({ asset: toCard(r), seconds: startOf(r.version_id, r.seg), snippet: r.snippet })),
    ...timed.map((r) => ({ asset: toCard(r), seconds: Number(r.at) || 0, snippet: r.snippet })),
    ...seen.map((r) => ({ asset: toCard(r), seconds: r.at ?? 0, snippet: r.snippet })),
  ];
}

/**
 * Where the clip's file is on this computer, for its Copy path and Show in Finder. The asker's own computer's place
 * (`device`, checked as theirs by the route) for anyone who can read the clip; every other path for the admin only. A clip read in place
 * from a footage folder: that file. A clip kept on this server's own disk: the stored copy, only when the server is the
 * Mac app's own on this Mac (CT_LOCAL=1, never hosted), so a path is never given for a disk the viewer can't open.
 * Else a clip sent from a Mac keeps the place it was sent from (from_path; its upload drops mac_path), which the Mac
 * app shows only when the file is still there.
 */
export function sourcePathFor(libraryId: string, versionId: string, user: Pick<SessionUser, "role"> | undefined, device?: string): string | undefined {
  // the asker's own computer's place (whereis.ts), or its origin path if added from this computer before version_places recorded it (and not marked gone here)
  const own = device
    ? (
        db()
          .prepare(
            `SELECT COALESCE(${OWN},
               CASE WHEN NOT EXISTS (SELECT 1 FROM version_places gp WHERE gp.version_id = v.id AND gp.device = ? AND gp.kind = 'original' AND gp.state = 'gone')
                 THEN CASE WHEN v.mac_device = ? AND v.mac_path IS NOT NULL THEN v.mac_path WHEN v.from_device = ? THEN v.from_path END END) AS path
             FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.library_id = ?`,
          )
          .get(device, device, device, device, versionId, libraryId) as { path: string | null } | undefined
      )?.path
    : null;
  if (own) return own;
  if (user?.role !== "admin") return undefined;
  const v = db()
    .prepare("SELECT v.source_key, v.source_path, v.mac_path, v.from_path, l.storage_kind FROM asset_versions v JOIN assets a ON a.id = v.asset_id JOIN libraries l ON l.id = a.library_id WHERE v.id = ? AND a.library_id = ?")
    .get(versionId, libraryId) as { source_key: string; source_path: string | null; mac_path: string | null; from_path: string | null; storage_kind: string } | undefined;
  if (!v) return undefined;
  // a computer asking: another computer's path (mac_path, source_path) or a stale from_path is never handed over; only this server's own stored copy
  if (device) return storedCopyPath(v);
  // a file indexed on a Mac: its path there (Show in Finder finds it on that Mac)
  if (v.source_path || v.mac_path) return v.source_path ?? v.mac_path!;
  return storedCopyPath(v) ?? v.from_path ?? undefined;
}

/** The server's own stored copy, on the Mac app's own server on this Mac (CT_LOCAL=1, never hosted), when it is on disk. */
function storedCopyPath(v: { source_key: string; storage_kind: string }): string | undefined {
  if (v.storage_kind !== "local" || serverKind() !== "mac" || process.platform !== "darwin") return undefined;
  const file = path.join(env.dataDir, "library", "blobs", ...keyParts(v.source_key)); // the local store's layout (storage/local.ts)
  return existsSync(file) ? file : undefined;
}

/** One asset as a member of its library sees it: versions, transcript, folders, and its current version's jobs. `user`: the admin also gets sourcePath. */
export function assetDetail(libraryId: string, assetId: string, user?: Pick<SessionUser, "role">, device?: string): AssetDetail | null {
  const row = db()
    // a clip hidden while it waits on Folders left out is no clip to see (report.ts); a trashed one is (the trash view)
    .prepare(`SELECT ${CARD} FROM assets a JOIN asset_versions v ON v.id = a.current_version_id WHERE a.id = ? AND a.library_id = ? AND a.left_hidden_at IS NULL`)
    .get(assetId, libraryId) as CardRow | undefined;
  if (!row) return null;
  const rows = db()
    .prepare(`SELECT id, n, bytes, created_at AS createdAt, created_by AS createdBy, state, blurred_of, sha256, full_sha256,
      ${DOWNLOAD_KEYS_SQL} FROM asset_versions v WHERE asset_id = ? ORDER BY n DESC`)
    .all(assetId) as unknown as (AssetDetail["versions"][number] & { blurred_of: string | null; sha256: string; full_sha256: string | null; originalKey: string | null; proxyKey: string | null })[];
  const versions = rows.map<AssetDetail["versions"][number]>(({ blurred_of, sha256: _s, full_sha256: _f, originalKey, proxyKey, ...v }) => {
    const download = downloadKind({ id: libraryId, versionId: v.id }, !!originalKey, !!proxyKey);
    const path = sourcePathFor(libraryId, v.id, user, device);
    // a blurred render names its original by SHA-256 (the computer that made it said so): that version, when it is in this clip
    const of = blurred_of ? rows.find((o) => !o.blurred_of && (o.full_sha256 === blurred_of || o.sha256 === blurred_of))?.id : undefined;
    return { ...v, download, ...(blurred_of ? { blurred: true as const } : {}), ...(of ? { of } : {}), ...(path ? { path } : {}) };
  });
  const collections = db()
    .prepare("SELECT c.id, c.name FROM collection_items i JOIN collections c ON c.id = i.collection_id WHERE i.asset_id = ? ORDER BY c.name")
    .all(assetId) as { id: string; name: string }[];
  // a blurred copy's analysis runs on its original (blur-mirror.ts): that job is the clip's, with its state and why it failed
  const original = originalOf(db(), row.version_id);
  const jobRows = db().prepare("SELECT kind, state, error, version_id FROM jobs WHERE version_id IN (?, ?) ORDER BY id").all(row.version_id, original ?? row.version_id) as {
    kind: string;
    state: AssetDetail["jobs"][number]["state"];
    error: string | null;
    version_id: string;
  }[];
  const onOriginal = new Set(jobRows.filter((j) => j.version_id === original && ON_ORIGINAL.has(j.kind)).map((j) => j.kind));
  const jobs = jobRows.filter((j) => (onOriginal.has(j.kind) ? j.version_id === original : j.version_id === row.version_id)).map((j) => {
    // a transcript or a search entry being made on this computer says what it is doing (a model's first download, listening)
    const status = j.kind === "transcribe" ? deviceStatus : j.kind === "embed" ? deviceEmbedStatus : null;
    const error = status && j.state === "running" ? status(j.version_id) : j.error;
    return { kind: j.kind, state: j.state, ...(error ? { error } : {}) };
  });
  const t = db().prepare("SELECT provider FROM transcripts WHERE version_id = ?").get(row.version_id) as { provider: string } | undefined;
  const shots = stretchesOf(db(), row.version_id)
    .filter((s) => s.text)
    .map((s) => ({ seg: s.seg, a: s.a, b: s.b, text: s.text, source: s.source, ...(s.flaws.length ? { flaws: s.flaws } : {}) }));
  const timeline = timelineOf(db(), row.version_id);
  return {
    ...toCard(row),
    ...(versions.find((v) => v.id === row.version_id)?.download === "proxy" ? { proxyOnly: true } : {}),
    versions,
    collections,
    jobs,
    ...(t ? { transcript: { provider: t.provider, segments: segmentsOf(db(), row.version_id) } } : {}),
    ...(shots.length ? { shots } : {}),
    ...(timeline.length ? { timeline, ...(seenOnly(db(), row.version_id, libraryId) ? { timelineSeenOnly: true as const } : {}) } : {}),
    ...((p) => (p ? { sourcePath: p } : {}))(sourcePathFor(libraryId, row.version_id, user, device)),
  };
}

// GET /api/library/:id/search?q&collectionId&kind&f.<key> → SearchHit[], best first: full text, fused with the chunks
// close in meaning when semantic search is on, and the shots whose picture matches when search by picture is (pictures.ts,
// each opening at its shot; a search not in English matches pictures by its English line). Hits the viewer may not see
// are left out. While search by meaning is still getting ready (its model fetched the first time), the hits are by words
// and X-Search-Meaning says getting-ready (failed, with X-Search-Meaning-Why, when its service refused the search;
// needs-key when no key makes its vectors for this person, needs-key-ask where the library is not theirs);
// X-Search-Pictures says pending while the English line is being written.
searchApp.get("/:id/search", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const viewer = await readerOf(user.username, libraryId);
  if (!viewer) return notFound(c);
  const q = (c.req.query("q") ?? "").trim().slice(0, 200);
  if (!q) return c.json({ error: "Type something to search for", code: "invalid" }, 400);
  const query = parseSearch(c.req.query(), user.username);
  const { roll } = query;
  // footage only, by text and by meaning (query.ts FINISHED); narrow roll in SQL so the other roll never crowds out top hits
  const where = [...searchClauses(query), ...(roll ? [rollClause(libraryId, roll)] : [{ sql: `NOT ${FINISHED}`, params: [] }])];
  const text = searchLibrary(libraryId, q, LIMIT, where);
  let failed: string | undefined;
  const [meaning, pictured] = await Promise.all([
    semanticHits(libraryId, q, user.username, where).catch((e) => ((failed = whyNoMeaning(e)), null)),
    pictureHits(libraryId, q, user.username, where).catch(() => ({ hits: null, pending: undefined })),
  ]);
  const more = [meaning, pictured.hits].filter((h): h is SearchHit[] => !!h);
  const hits = more.length ? rrf([text, ...more], hitKey).slice(0, 2 * LIMIT) : text;
  if (!meaning && meaningGettingReady(libraryId, user.username)) c.header("X-Search-Meaning", "getting-ready");
  // its service refused or did not answer: the hits are by words and pictures, and the asker is told why (URL-encoded)
  else if (failed !== undefined) (c.header("X-Search-Meaning", "failed"), c.header("X-Search-Meaning-Why", encodeURIComponent(failed)));
  // on, and no key makes its vectors for this person (Creator Toolset Cloud: embedRoute): said, never by words in silence.
  // `add`: the library is theirs, so the key is theirs to add; anyone else asks for it
  else if (!meaning && librarySetting(libraryId, "embed") && !canEmbed(user.username)) c.header("X-Search-Meaning", viewer.role === "owner" ? "needs-key" : "needs-key-ask");
  // a search not in English: its English line for the pictures is being written, so the page asks again soon
  if (pictured.pending) c.header("X-Search-Pictures", "pending");
  const seen = await markHere(db(), await visibleCards(viewer, libraryId, hits.map((h) => h.asset)), query.device);
  const shown = new Map(seen.map((a) => [a.id, a]));
  return c.json(hits.filter((h) => shown.has(h.asset.id) && (!roll || h.asset.roll === roll)).map((h) => ({ ...h, asset: shown.get(h.asset.id)! })));
});

// GET /api/library/:id/tags → { tags: [{ tag, count }] }: every tag on a clip in the library (not in the trash), most used
// first, for the tag filter and the clip window's suggestions.
searchApp.get("/:id/tags", async (c) => {
  const libraryId = c.req.param("id");
  const viewer = await readerOf(c.get("user").username, libraryId);
  if (!viewer) return notFound(c);
  if ((viewer.role === "owner" || viewer.given === true) && !libraryGatedByPlugin()) {
    const tags = db()
      .prepare(
        `SELECT t.tag, COUNT(*) AS count FROM asset_tags t JOIN assets a ON a.id = t.asset_id
         WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND NOT ${FINISHED} GROUP BY t.tag ORDER BY count DESC, t.tag LIMIT 500`,
      )
      .all(libraryId) as { tag: string; count: number }[];
    return c.json({ tags });
  }
  const rows = db()
    .prepare(
      `SELECT a.id, a.current_version_id AS version_id, t.tag FROM asset_tags t JOIN assets a ON a.id = t.asset_id
       WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND NOT ${FINISHED}`,
    )
    .all(libraryId) as { id: string; version_id: string | null; tag: string }[];
  const visible = new Map<string, boolean>();
  const counts = new Map<string, number>();
  for (const r of rows) {
    let ok = visible.get(r.id);
    if (ok === undefined) {
      ok = await canSee(viewer, assetRef(libraryId, r.id, r.version_id ?? ""));
      visible.set(r.id, ok);
    }
    if (ok) counts.set(r.tag, (counts.get(r.tag) ?? 0) + 1);
  }
  const tags = [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))
    .slice(0, 500);
  return c.json({ tags });
});

// GET /api/library/:id/countries → { places: [{ place, count }] }: the countries clips were filmed in, most clips first,
// for the Where filter (…/places is where originals are, places.ts).
searchApp.get("/:id/countries", async (c) => {
  const libraryId = c.req.param("id");
  const viewer = await readerOf(c.get("user").username, libraryId);
  if (!viewer) return notFound(c);
  if ((viewer.role === "owner" || viewer.given === true) && !libraryGatedByPlugin()) {
    const places = db()
      .prepare(
        `SELECT json_extract(v.probe, '$.country') AS place, COUNT(*) AS count FROM assets a JOIN asset_versions v ON v.id = a.current_version_id
         WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND NOT ${FINISHED} AND place != '' GROUP BY place ORDER BY count DESC, place`,
      )
      .all(libraryId) as { place: string; count: number }[];
    return c.json({ places });
  }
  const rows = db()
    .prepare(
      `SELECT a.id, a.current_version_id AS version_id, json_extract(v.probe, '$.country') AS place
       FROM assets a JOIN asset_versions v ON v.id = a.current_version_id
       WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND NOT ${FINISHED} AND place != ''`,
    )
    .all(libraryId) as { id: string; version_id: string | null; place: string }[];
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (await canSee(viewer, assetRef(libraryId, r.id, r.version_id ?? ""))) {
      counts.set(r.place, (counts.get(r.place) ?? 0) + 1);
    }
  }
  const places = [...counts.entries()]
    .map(([place, count]) => ({ place, count }))
    .sort((a, b) => b.count - a.count || (a.place < b.place ? -1 : a.place > b.place ? 1 : 0));
  return c.json({ places });
});

// GET /api/library/:id/assets/:assetId → AssetDetail (404 for a viewer the policies refuse)
searchApp.get("/:id/assets/:assetId", async (c) => {
  const libraryId = c.req.param("id");
  const viewer = await readerOf(c.get("user").username, libraryId);
  if (!viewer) return notFound(c);
  const asker = c.req.query("device");
  const device = asker && deviceOf(asker)?.owner === c.get("user").username ? asker : undefined;
  const found = assetDetail(libraryId, c.req.param("assetId"), c.get("user"), device);
  if (!found || !(await canSee(viewer, assetRef(libraryId, found.id, found.versionId)))) return notFound(c);
  // where it is, as its card says it (the place rows, whereis.ts), seen from the asker's computer
  const detail = { ...found, ...(await markHere(db(), [found], device))[0] } as AssetDetail;
  if (detail.state === "processing") prepareFirst(detail.versionId); // opened while it is prepared: it goes first (worker.ts)
  // opened by someone who may change it: a description written under another workspace context is written again
  else if (await mayWrite(c.get("user").username, libraryId, detail.id, detail.versionId)) void refreshDescription(db(), detail.versionId, c.get("user").username).catch(() => {});
  return c.json(detail);
});

// a look on one clip, asked for by name: never a whole library's (bulk.ts has no look). `timeline` is no job of its own:
// the look runs again (its lines kept) and the watch after it makes the clip's timeline, Timelines on or off (askedWatch)
const RERUN = new Set(["transcribe", "describe", "look", "fingerprint", "embed", "timeline"]);

// POST /api/library/:id/assets/:assetId/jobs { kinds } → queued again, with the caller as the actor (their key)
searchApp.post("/:id/assets/:assetId/jobs", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const role = libraryRole(user.username, libraryId);
  const a = role
    ? (db().prepare("SELECT created_by, current_version_id FROM assets WHERE id = ? AND library_id = ? AND trashed_at IS NULL AND left_hidden_at IS NULL").get(c.req.param("assetId"), libraryId) as
        | { created_by: string; current_version_id: string | null }
        | undefined)
    : undefined;
  if (!a?.current_version_id || !(await mayWrite(user.username, libraryId, c.req.param("assetId"), a.current_version_id))) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as { kinds?: unknown } | null;
  const kinds = Array.isArray(body?.kinds) ? body.kinds.filter((k): k is string => typeof k === "string" && RERUN.has(k)) : [];
  if (!kinds.length) return c.json({ error: `Nothing to run: kinds may be ${[...RERUN].join(", ")}`, code: "invalid" }, 400);
  if (kinds.includes("timeline")) {
    if (!canWatch(db(), libraryId, user.username)) return c.json({ error: NEEDS_WATCHER, code: "needs_key" }, 409);
    if (!lookable(db(), a.current_version_id)) return c.json({ error: "Only a B-roll video with shot descriptions gets a timeline", code: "invalid" }, 400);
    askedWatch.add(originalOf(db(), a.current_version_id) ?? a.current_version_id); // a blurred copy's watch runs on its original (blur-mirror.ts)
  }
  // asked for by name: a done job runs again too (a fresh description, new vectors)
  for (const k of new Set(kinds.map((k) => (k === "timeline" ? "look" : k)))) enqueueJob(db(), libraryId, a.current_version_id, k, user.username, true);
  return c.json({ ok: true });
});

// PATCH /api/library/:id/assets/:assetId { title?, tags?, description?, turn? }: the uploader or the owner.
// `turn`: clockwise degrees to show the clip upright (0, 90, 180, 270; turn.ts), set on its current version.
// `tags` is the whole list people see: a tag left out goes (the AI's too), a new one is theirs. `description` is the
// human one, shown over the AI's; empty removes it and the AI's shows again.
searchApp.patch("/:id/assets/:assetId", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const role = libraryRole(user.username, libraryId);
  const assetId = c.req.param("assetId");
  const a = role
    ? (db().prepare("SELECT created_by, current_version_id, kind FROM assets WHERE id = ? AND library_id = ? AND trashed_at IS NULL AND left_hidden_at IS NULL").get(assetId, libraryId) as
        | { created_by: string; current_version_id: string | null; kind: string }
        | undefined)
    : undefined;
  if (!a?.current_version_id || !(await mayWrite(user.username, libraryId, assetId, a.current_version_id))) return notFound(c);
  const b = (await c.req.json().catch(() => null)) as { title?: unknown; tags?: unknown; aiTags?: unknown; description?: unknown; turn?: unknown } | null;
  const title = typeof b?.title === "string" ? b.title.trim().slice(0, 160) : undefined;
  const tags = Array.isArray(b?.tags)
    ? [...new Set(b.tags.filter((t): t is string => typeof t === "string").map((t) => t.trim().slice(0, 80)).filter(Boolean))].slice(0, 50)
    : undefined;
  // a tag the AI gave, put back by an undo, stays the AI's
  const aiTags = new Set(Array.isArray(b?.aiTags) ? b.aiTags.filter((t): t is string => typeof t === "string") : []);
  const description = typeof b?.description === "string" ? b.description.trim().slice(0, 4000) : undefined;
  const turn = typeof b?.turn === "number" && Number.isFinite(b.turn) ? b.turn : undefined;
  if (title === "" || (title === undefined && tags === undefined && description === undefined && turn === undefined))
    return c.json({ error: "Send a title, tags, a description or a turn", code: "invalid" }, 400);
  const d = db();
  if (turn !== undefined) await turnVersion(d, a.current_version_id, turn);
  // the tags as they were: what the person took off and gave is what the AI learns from (learn.ts)
  const was = tags ? (d.prepare("SELECT tag, source FROM asset_tags WHERE asset_id = ?").all(assetId) as { tag: string; source: string }[]) : [];
  d.exec("BEGIN");
  try {
    if (title) d.prepare("UPDATE assets SET title = ? WHERE id = ?").run(title, assetId);
    if (tags) {
      d.prepare(`DELETE FROM asset_tags WHERE asset_id = ? AND tag NOT IN (SELECT value FROM json_each(?))`).run(assetId, JSON.stringify(tags));
      const add = d.prepare("INSERT OR IGNORE INTO asset_tags (asset_id, tag, source) VALUES (?, ?, ?)");
      for (const t of tags) add.run(assetId, t, aiTags.has(t) ? "ai" : "user");
      // an AI tag taken off is never given to this clip again; one put back (by the person or an undo) may be
      const reject = d.prepare("INSERT OR IGNORE INTO tag_rejections (asset_id, tag) VALUES (?, ?)");
      for (const w of was) if (w.source === "ai" && !tags.includes(w.tag)) reject.run(assetId, w.tag);
      const back = d.prepare("DELETE FROM tag_rejections WHERE asset_id = ? AND lower(tag) = lower(?)");
      for (const t of tags) back.run(assetId, t);
    }
    if (description) {
      d.prepare("INSERT OR REPLACE INTO descriptions (version_id, source, text, provider, created_at) VALUES (?, 'user', ?, NULL, ?)").run(
        a.current_version_id,
        description,
        Date.now(),
      );
    } else if (description === "") {
      // A manual caption travels with a photo through blur corrections. Clearing it must
      // also clear the copies, or choosing a previous blur would bring the caption back.
      if (a.kind === "image") {
        const original = originalOf(d, a.current_version_id) ?? a.current_version_id;
        d.prepare(`DELETE FROM descriptions WHERE source = 'user' AND version_id IN (
          SELECT v.id FROM asset_versions v WHERE v.asset_id = ? AND ${analysedVersion()} = ?)`).run(assetId, original);
      } else d.prepare("DELETE FROM descriptions WHERE version_id = ? AND source = 'user'").run(a.current_version_id);
    }
    indexAsset(d, assetId);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  if (description !== undefined && librarySetting(libraryId, "embed") && canEmbed(user.username)) {
    enqueueJob(d, libraryId, a.current_version_id, "embed", user.username, true);
  }
  // the person's own tags given or taken off on a visual clip: the AI learns those tags again, in the background
  if (tags && (a.kind === "video" || a.kind === "image")) {
    const mine = (t: string) => !aiTags.has(t);
    const changed = [
      ...tags.filter((t) => mine(t) && !was.some((w) => w.tag === t && w.source === "user")),
      ...was.filter((w) => w.source === "user" && !tags.includes(w.tag)).map((w) => w.tag),
    ];
    if (changed.length) learnSoon(libraryId, changed, user.username);
  }
  // what the smart folders judge it by changed: judged again, in the background (smart.ts)
  const version = a.current_version_id;
  void workspaceOf(d, version)
    .then((ws) => fileSmart(d, version, user, ws))
    .then((n) => n !== null && emitEvent("library.changed", {}))
    .catch(() => {});
  return c.json(assetDetail(libraryId, assetId, user));
});

// PATCH /api/library/:id/assets/:assetId/shots/:seg { text } → AssetDetail: the person's own line for one shot of the
// current version, which wins over the AI's; empty removes it and the AI's shows again. Who may edit the clip may edit it.
searchApp.patch("/:id/assets/:assetId/shots/:seg", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const a = libraryRole(user.username, libraryId)
    ? (db().prepare("SELECT current_version_id FROM assets WHERE id = ? AND library_id = ? AND trashed_at IS NULL AND left_hidden_at IS NULL").get(assetId, libraryId) as { current_version_id: string | null } | undefined)
    : undefined;
  if (!a?.current_version_id || !(await mayWrite(user.username, libraryId, assetId, a.current_version_id))) return notFound(c);
  const seg = Number(c.req.param("seg"));
  const b = (await c.req.json().catch(() => null)) as { text?: unknown } | null;
  if (!Number.isSafeInteger(seg) || seg < 0 || typeof b?.text !== "string") return c.json({ error: "Send the line's text", code: "invalid" }, 400);
  if (!setUserLine(db(), a.current_version_id, seg, b.text)) return notFound(c);
  return c.json(assetDetail(libraryId, assetId, user));
});

/**
 * A version another computer reads (the studio's worker, a Mac with the file), for the two routes below: the caller
 * must be allowed to change the clip. Null: not found for them.
 */
async function writableVersion(c: Ctx): Promise<{ versionId: string; duration: number } | null> {
  const user = c.get("user");
  const libraryId = c.req.param("id") ?? "";
  const versionId = c.req.param("versionId") ?? "";
  const v = libraryRole(user.username, libraryId)
    ? (db()
        .prepare("SELECT a.id AS asset_id, a.kind, v.probe FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL")
        .get(versionId, libraryId) as { asset_id: string; kind: string; probe: string | null } | undefined)
    : undefined;
  if (!v || v.kind !== "video" || !(await mayWrite(user.username, libraryId, v.asset_id, versionId))) return null;
  return { versionId, duration: Number((JSON.parse(v.probe ?? "null") as { duration?: number } | null)?.duration) || 0 };
}

// POST /api/library/:id/versions/:versionId/picture PictureSignal → { stretches: [{ seg, a, b, motion }] }: a video's
// picture read on another computer (look.ts readPicture's numbers). The server finds the stretches the way it does for
// a file it reads itself (shotsOf), stores them with no line yet (the AI's earlier rows go; the person's own lines
// stay) and answers with them, so the other computer makes the sheets and the lines (…/stretches).
searchApp.post("/:id/versions/:versionId/picture", async (c) => {
  const v = await writableVersion(c);
  if (!v) return notFound(c);
  const x = parseSignal(await c.req.json().catch(() => null));
  if (typeof x === "string") return c.json({ error: x, code: "invalid" }, 400);
  return c.json({ stretches: takeSignal(db(), v.versionId, v.duration, x) });
});

// POST /api/library/:id/versions/:versionId/stretches StretchLines → { saved }: the lines another computer's look wrote
// for the stretches …/picture answered with, under the context stamp it was given. Each is checked and capped as the
// server's own (look.ts ratedLine); a line for a stretch the version doesn't have is left out.
searchApp.post("/:id/versions/:versionId/stretches", async (c) => {
  const v = await writableVersion(c);
  if (!v) return notFound(c);
  const b = (await c.req.json().catch(() => null)) as Partial<StretchLines> | null;
  if (typeof b?.stamp !== "string" || !/^[\w.-]{1,64}$/.test(b.stamp)) return c.json({ error: "Send the stamp the lines were written under", code: "invalid" }, 400);
  if (!Array.isArray(b.lines) || b.lines.length > MAX_SIGNAL_FRAMES) return c.json({ error: "Send the lines", code: "invalid" }, 400);
  const lines: StretchLine[] = [];
  for (const l of b.lines as unknown[]) {
    const o = (l ?? {}) as Record<string, unknown>;
    const line = ratedLine(o);
    if (!line || !Number.isSafeInteger(o.seg) || (o.seg as number) < 0) continue;
    const ph = typeof o.ph === "string" && /^[0-9a-f]{16}$/i.test(o.ph) ? o.ph.toLowerCase() : undefined;
    lines.push({ seg: o.seg as number, ...line, ...(ph ? { ph } : {}) });
  }
  return c.json({ saved: storeLines(db(), v.versionId, b.stamp, lines) });
});

const opening = new Map<string, Promise<string>>();

async function liveCaptionProject(projectId: string, username: string): Promise<boolean> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) return false;
  try {
    const raw = await readFile(path.join(env.dataDir, "projects", projectId, "meta.json"), "utf-8");
    const meta = JSON.parse(raw) as { owner?: string; deletedAt?: number };
    return !meta.deletedAt && (!meta.owner || meta.owner === username);
  } catch {
    return false;
  }
}

// POST /api/library/:id/assets/:assetId/captions → { projectId }: opens (or reuses) a Caption Studio project on the current version
// Pass { fresh: true } (or ?fresh=1) to force creating a brand-new project instead of reusing the remembered one.
searchApp.post("/:id/assets/:assetId/captions", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const viewer = viewerOf(user.username, libraryId); // the owner's: a Caption Studio project reads the clip's file as its own
  if (!viewer) return notFound(c);
  const row = db()
    .prepare(
      `SELECT a.title, a.kind, a.workspace_id, v.id AS version_id, v.probe FROM assets a JOIN asset_versions v ON v.id = a.current_version_id
       WHERE a.id = ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`,
    )
    .get(c.req.param("assetId"), libraryId) as { title: string; kind: string; workspace_id: string | null; version_id: string; probe: string | null } | undefined;
  if (!row) return notFound(c);
  if (!(await canSee(viewer, assetRef(libraryId, c.req.param("assetId"), row.version_id)))) return notFound(c);
  if (row.kind !== "video") return c.json({ error: "Caption Studio opens videos", code: "conflict" }, 409);
  const qFresh = c.req.query("fresh");
  const body = (await c.req.json().catch(() => null)) as { fresh?: unknown; new?: unknown } | null;
  const fresh = qFresh === "1" || qFresh === "true" || body?.fresh === true || body?.new === true;
  if (!fresh) {
    const remembered = db()
      .prepare("SELECT project_id FROM caption_projects WHERE version_id = ? AND username = ?")
      .get(row.version_id, user.username) as { project_id: string } | undefined;
    if (remembered) {
      if (await liveCaptionProject(remembered.project_id, user.username)) {
        return c.json({ projectId: remembered.project_id });
      }
      db().prepare("DELETE FROM caption_projects WHERE version_id = ? AND username = ?").run(row.version_id, user.username);
    }
  }
  const file = await versionSource(user.username, row.version_id);
  if (!file) return c.json({ error: "The file is not ready", code: "conflict" }, 409);
  const createOne = async () => {
    const [{ createProjectFromFile }, { currentWorkspaceId }] = await Promise.all([import("../projects"), import("../lib/workspace-scope")]);
    const created = await createProjectFromFile({
      owner: user.username,
      name: row.title,
      clipName: row.title,
      file,
      duration: Number((JSON.parse(row.probe ?? "{}") as { duration?: number }).duration) || 0,
      libraryVersionId: row.version_id,
      workspace: row.workspace_id || (await currentWorkspaceId(user)),
    });
    db()
      .prepare("INSERT OR REPLACE INTO caption_projects (version_id, username, project_id, created_at) VALUES (?, ?, ?, ?)")
      .run(row.version_id, user.username, created.projectId, Date.now());
    return created.projectId;
  };
  let job: Promise<string>;
  if (fresh) {
    job = createOne();
  } else {
    const key = `${row.version_id}/${user.username}`;
    let existing = opening.get(key);
    if (!existing) {
      existing = createOne().finally(() => opening.delete(key));
      opening.set(key, existing);
    }
    job = existing;
  }
  try {
    return c.json({ projectId: await job });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e), code: "conflict" }, 500);
  }
});
