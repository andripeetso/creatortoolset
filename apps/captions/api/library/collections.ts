import { POST_LIMIT } from "../../contracts/publish";
import { Hono, type Context } from "hono";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import path from "node:path";
import type { AuthVars } from "../auth";
import type { AssetKind, Collection, Piece, PieceFolder, PieceItem, Posting, SearchQuery } from "../../contracts/library";
import { PIECE_KINDS } from "../../contracts/library";
import type { LibraryViewer } from "../../contracts/library-source";
import { env } from "../lib/env";
import { removeWhenDone, storedZip } from "../lib/workshop/deliveries";
import { NOT_HERE } from "./helpers";
import { emitEvent, notifyLibraryChanges } from "../lib/events";
import { sweepPlayCopies } from "../lib/play-copies";
import { finalsCollectionId, isFinal, joinPieces, pieceFormat } from "./finals";
import { pushFinalCopy, serveBlob } from "./routes";
import { mayChange } from "../users";
import { saveMoment, type Moment } from "./documentary";
import { libraryRole, mayWrite } from "./access";
import { readerOf } from "./reader";
import { mayServe, type Received } from "./upload-gate";
import { blobs, isFinalsCollection, libraryDb, libraryStore } from "./db";
import { withPinnedCache } from "./storage/cache";
import { frameAt, frameWaits, whenFramed, type FrameInput } from "../lib/clip-frame";
import { externalCanSee, externalRefById } from "./refs";
import { FINISHED, KINDS, ROLL_SUBTREE, thumbnailUrl } from "./query";
import { asTurn } from "./turn";
import { assetRef, canSee, libraryGatedByPlugin } from "./sources";
import { ancestorRoll, fileFolderRoll, fileRoll, rollFolder, rollOf, sortRoll, unfileAssetsRoll, unfileFolderRoll } from "./roll";
import { libraryWorkspaceId, workspaceIdOf } from "./describe";
import { readWorkspace, workspaceContext } from "../lib/workshop/context";
import { projectAccount } from "../lib/workshop/workspace";
import { canJudge, isSorting, LABEL as SMART_LABEL, ruleOf, sortFolder, suggestWays } from "./smart";

/**
 * Folders and collections (tasks/media-library-plan.md, sections 2, 7 and 9). One table: a folder is a collection with
 * a parent. A manual collection holds asset ids; a smart one keeps a saved SearchQuery and runs it on every read.
 * Only the library's owner writes: collections, their items and pieces. A grant (grants.ts) lets an account see one
 * collection, not change it. Outsiders and granted accounts get 404.
 * Pieces (migration 6, the bottom of this file) sit beside them: a group of versions with one winner, for Finals.
 */

export const collectionApp = new Hono<{ Variables: AuthVars }>();
collectionApp.use("*", notifyLibraryChanges);
type Ctx = Context<{ Variables: AuthVars }>;

collectionApp.get("/:id/moments", async (c) => {
  const lib = c.req.param("id");
  const user = c.get("user");
  if (!libraryRole(user.username, lib)) return notFound(c);
  const rows = db()
    .prepare(
      "SELECT f.*,c.name FROM film_moments f JOIN collections c ON c.id=f.project AND c.library_id=f.library_id WHERE f.library_id=? ORDER BY c.name,f.beat",
    )
    .all(lib);
  const result = [];
  const { editRole, readEdit, readDraft, newestDraft } = await import("../editor/store");
  const { shots } = await import("../editor/film-credits");
  const uses = new Map<string, ReturnType<typeof shots>>();
  for (const row of rows) {
    const m = JSON.parse(String(row.data)) as Moment;
    const clip =
      m.version &&
      db()
        .prepare("SELECT a.id,a.title FROM assets a JOIN asset_versions v ON v.asset_id=a.id WHERE v.id=? AND a.library_id=? AND a.trashed_at IS NULL")
        .get(m.version, lib);
    if (clip && !(await mayWrite(user.username, lib, String(clip.id), m.version!))) continue;
    if (m.edit && m.version && !uses.has(m.edit)) {
      const meta = readEdit(m.edit);
      const draft = meta && (await editRole(user.username, meta)) && readDraft(m.edit, newestDraft(m.edit) ?? "v1");
      uses.set(m.edit, draft ? shots(db(), draft.timeline, m.edit) : []);
    }
    const placements =
      m.edit && m.version
        ? uses
            .get(m.edit)
            ?.filter((u) => u.version === m.version && (!u.beat || u.beat === row.beat))
            .map((u) => u.at)
        : undefined;
    result.push({
      placements,
      project: row.project,
      name: row.name,
      beat: row.beat,
      candidate: row.candidate,
      revision: row.revision,
      title: clip ? clip.title : null,
      asset: clip ? clip.id : null,
      action: m.action,
      decision: m.version && !clip ? "missing" : m.decision,
      staged: m.staged,
      reason: m.reason,
    });
  }
  return c.json(result);
});

collectionApp.post("/:id/moments", async (c) => {
  const lib = c.req.param("id"),
    user = c.get("user");
  if (!libraryRole(user.username, lib) || !mayChange(user, "media")) return notFound(c);
  const { project, beat, candidate, revision, decision, undo } = await c.req.json().catch(() => ({}));
  if (![project, beat, candidate].every((x) => typeof x === "string") || !Number.isInteger(revision) || (!undo && !["rejected", "pending"].includes(decision)))
    return c.json({ error: "Invalid decision" }, 400);
  const row = db()
    .prepare("SELECT data FROM film_moments WHERE library_id=? AND project=? AND beat=? AND candidate=? AND revision=?")
    .get(lib, project, beat, candidate, revision);
  if (!row) return c.json({ error: "The decision changed" }, 409);
  const m = JSON.parse(String(row.data)) as Moment;
  if (m.version) {
    const v = db().prepare("SELECT asset_id FROM asset_versions WHERE id=?").get(m.version);
    if (!v || !(await mayWrite(user.username, lib, String(v.asset_id), m.version))) return notFound(c);
  }
  try {
    const next = saveMoment(db(), lib, project, beat, candidate, { ...m, decision }, revision, undo === true);
    return c.json({ revision: next });
  } catch {
    return c.json({ error: "Check the current source and decision" }, 409);
  }
});

interface Row {
  id: string;
  library_id: string;
  parent_id: string | null;
  name: string;
  kind: "manual" | "smart";
  query: string | null;
  created_by: string;
  position?: number | null;
  rule?: string | null;
  shoot?: string | null;
  blur?: string | null;
}

const db = () => libraryDb();
const notFound = (c: Ctx) => c.json({ error: "Not found", code: "not_found" }, 404);
const rowIn = (libraryId: string, cid: string) =>
  db().prepare("SELECT * FROM collections WHERE id = ? AND library_id = ?").get(cid, libraryId) as Row | undefined;
const nameOf = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 80) : "");

/** A smart collection's saved query: the search fields only, so no paging, trash or collection inside it. */
export function savedQuery(raw: unknown): SearchQuery {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const kind = Array.isArray(r.kind) ? r.kind.filter((k): k is AssetKind => KINDS.includes(k as AssetKind)) : [];
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const q = typeof r.q === "string" ? r.q.trim().slice(0, 200) : "";
  const tag = typeof r.tag === "string" ? r.tag.slice(0, 80) : "";
  const from = num(r.from);
  const to = num(r.to);
  return {
    ...(q ? { q } : {}),
    ...(kind.length ? { kind } : {}),
    ...(tag ? { tag } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(r.roll === "a" || r.roll === "b" ? { roll: r.roll } : {}),
    ...(Array.isArray(r.tags) ? { tags: r.tags.filter((t): t is string => typeof t === "string").map((t) => t.slice(0, 80)).slice(0, 20) } : {}),
    ...(num(r.filmedFrom) !== undefined ? { filmedFrom: num(r.filmedFrom) } : {}),
    ...(num(r.filmedTo) !== undefined ? { filmedTo: num(r.filmedTo) } : {}),
    ...(typeof r.place === "string" && /^[A-Z]{2}$/.test(r.place) ? { place: r.place } : {}),
    ...(r.orientation === "vertical" || r.orientation === "horizontal" ? { orientation: r.orientation } : {}),
    ...(r.location === "here" || r.location === "here-only" || r.location === "server" || r.location === "server-only"
      ? { location: r.location }
      : r.here === true
        ? { location: "here" as const }
        : {}),
    ...(r.unfiled === true ? { unfiled: true } : {}),
  };
}

/**
 * A listing narrowed to a collection. A manual one filters by membership (buildAssetQuery); a smart one runs its saved
 * query, and filters on the request narrow it. Null: the collection is not in this library.
 */
export function expandCollection(libraryId: string, query: SearchQuery): SearchQuery | null {
  if (!query.collectionId) return query;
  const col = rowIn(libraryId, query.collectionId);
  if (!col) return null;
  return col.kind === "smart" ? { ...savedQuery(JSON.parse(col.query ?? "{}")), ...query, collectionId: undefined } : query;
}

const toCollection = (r: Row, count?: number, covers?: string[], sounds?: string[], kinds?: Collection["kinds"]): Collection => ({
  id: r.id,
  name: r.name,
  parentId: r.parent_id,
  kind: r.kind,
  createdBy: r.created_by,
  ...(r.shoot && !r.parent_id && !r.rule && JSON.parse(r.shoot).name === r.name ? { shoot: true as const } : {}),
  ...(r.kind === "smart" ? { query: savedQuery(JSON.parse(r.query ?? "{}")) } : {}),
  ...(r.rule ? { rule: r.rule, ...(isSorting(r.id) ? { sorting: true } : {}) } : {}),
  ...(r.blur === "no" ? { blur: "no" as const } : {}),
  ...(count !== undefined ? { count } : {}),
  ...(covers?.length ? { covers } : {}),
  ...(sounds?.length ? { sounds } : {}),
  ...(kinds && Object.keys(kinds).length ? { kinds } : {}),
  ...(r.position != null && !r.parent_id ? { tab: true as const } : {}),
});

/** The clips the A-roll or B-roll folder holds: filed/sorted as its roll (never inside the opposite roll's subfolders),
 * or in a folder inside it (owner, 2026-11-22: its count is all of them). Params: (roll, libraryId, otherRoll, libraryId, roll).
 * Evaluated lazily because collections.ts and query.ts participate in a module cycle. */
const inRoll = () =>
  `((a.roll = ? AND a.id NOT IN (SELECT asset_id FROM collection_items WHERE collection_id IN ${ROLL_SUBTREE})) OR a.id IN (SELECT asset_id FROM collection_items WHERE collection_id IN ${ROLL_SUBTREE}))`;

interface CollectionItemSummary {
  collection_id: string;
  asset_id: string;
  position: number;
  current_version_id: string | null;
  kind: string;
  title: string;
  is_finished: number;
  has_thumb: number;
}

// GET /api/library/:id/collections → every folder and collection, flat; the client nests them by parentId. A folder's
// card shows up to four pictures of its clips (the media route checks each viewer, as it does for the grid).
// Batched reads and in-memory subtree traversal. Look up picture revisions only for the chosen covers.
collectionApp.get("/:id/collections", async (c) => {
  const libraryId = c.req.param("id");
  const viewer = await readerOf(c.get("user").username, libraryId);
  if (!viewer) return notFound(c);
  const needsPolicy = !((viewer.role === "owner" || viewer.given === true) && !libraryGatedByPlugin());
  const seenCache = new Map<string, boolean>();
  const maySeeItem = async (assetId: string, versionId: string | null): Promise<boolean> => {
    if (!needsPolicy) return true;
    const key = `${assetId}\0${versionId ?? ""}`;
    const cached = seenCache.get(key);
    if (cached !== undefined) return cached;
    const ok = await canSee(viewer, assetRef(libraryId, assetId, versionId ?? ""));
    seenCache.set(key, ok);
    return ok;
  };

  const rows = db()
    .prepare("SELECT * FROM collections WHERE library_id = ? ORDER BY position IS NULL, position, created_at, id")
    .all(libraryId) as unknown as Row[];

  const childrenOf = new Map<string, string[]>();
  for (const r of rows) {
    if (r.parent_id) {
      const list = childrenOf.get(r.parent_id) ?? [];
      list.push(r.id);
      childrenOf.set(r.parent_id, list);
    }
  }
  const descendantsOf = (rootId: string): string[] => {
    const visited = new Set<string>([rootId]);
    const order = [rootId];
    for (let idx = 0; idx < order.length; idx++) {
      for (const child of childrenOf.get(order[idx]!) ?? []) {
        if (!visited.has(child)) {
          visited.add(child);
          order.push(child);
        }
      }
    }
    return order;
  };

  const itemsByCol = new Map<string, CollectionItemSummary[]>();
  if (rows.some((r) => r.kind === "manual")) {
    const allItems = db()
      .prepare(
        `SELECT i.collection_id, i.asset_id, i.position, a.current_version_id, a.kind, a.title,
                (${FINISHED}) AS is_finished,
                EXISTS (SELECT 1 FROM derivatives d WHERE d.version_id = a.current_version_id AND d.kind = 'thumb') AS has_thumb
         FROM collection_items i
         JOIN collections c ON c.id = i.collection_id
         JOIN assets a ON a.id = i.asset_id
         WHERE c.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
         ORDER BY i.position, i.asset_id`,
      )
      .all(libraryId) as unknown as CollectionItemSummary[];
    for (const item of allItems) {
      if (!(await maySeeItem(item.asset_id, item.current_version_id))) continue;
      const list = itemsByCol.get(item.collection_id) ?? [];
      list.push(item);
      itemsByCol.set(item.collection_id, list);
    }
  }

  // the A-roll and B-roll folders list their roll: their count and pictures are the roll's and their folders'
  const hasSmartRoll = rows.some((r) => r.kind === "smart" && rollOf(r.query));
  const rollSql = hasSmartRoll ? inRoll() : "";
  const rollCount = hasSmartRoll && !needsPolicy
    ? db().prepare(`SELECT COUNT(*) AS n FROM assets a WHERE a.library_id = ? AND ${rollSql} AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND NOT ${FINISHED}`)
    : null;
  const rollPictures = hasSmartRoll && !needsPolicy
    ? db().prepare(
        `SELECT a.current_version_id AS v FROM assets a WHERE a.library_id = ? AND ${rollSql} AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND NOT ${FINISHED}
           AND EXISTS (SELECT 1 FROM derivatives d WHERE d.version_id = a.current_version_id AND d.kind = 'thumb')
         ORDER BY a.created_at DESC, a.id LIMIT 4`,
      )
    : null;
  const rollCandidates = hasSmartRoll && needsPolicy
    ? db().prepare(
        `SELECT a.id AS asset_id, a.current_version_id,
                EXISTS (SELECT 1 FROM derivatives d WHERE d.version_id = a.current_version_id AND d.kind = 'thumb') AS has_thumb
         FROM assets a WHERE a.library_id = ? AND ${rollSql} AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND NOT ${FINISHED}
         ORDER BY a.created_at DESC, a.id`,
      )
    : null;
  const versions = (vs: { v: string }[]) => vs.map((p) => p.v);

  const collections: Collection[] = [];
  for (const r of rows) {
    if (r.kind === "manual") {
      const subIds = descendantsOf(r.id);
      const assetIds = new Set<string>();
      const kinds: NonNullable<Collection["kinds"]> = {};
      const directThumbs: CollectionItemSummary[] = [];
      const subThumbs: CollectionItemSummary[] = [];
      for (const cid of subIds) {
        for (const item of itemsByCol.get(cid) ?? []) {
          if (item.is_finished) continue;
          // each clip once, as the count has it: one in a folder and in a folder inside it is one
          if (!assetIds.has(item.asset_id)) kinds[item.kind as AssetKind] = (kinds[item.kind as AssetKind] ?? 0) + 1;
          assetIds.add(item.asset_id);
          if (item.has_thumb && item.current_version_id) {
            if (cid === r.id) directThumbs.push(item);
            else subThumbs.push(item);
          }
        }
      }
      subThumbs.sort((a, b) => a.position - b.position || (a.asset_id < b.asset_id ? -1 : a.asset_id > b.asset_id ? 1 : 0));
      const seenVers = new Set<string>();
      const coverIds: { v: string }[] = [];
      for (const item of [...directThumbs, ...subThumbs]) {
        const vid = item.current_version_id;
        if (vid && !seenVers.has(vid)) {
          seenVers.add(vid);
          coverIds.push({ v: vid });
          if (coverIds.length >= 4) break;
        }
      }
      const covers = versions(coverIds);
      const sounds = covers.length
        ? undefined
        : (itemsByCol.get(r.id) ?? [])
            .filter((x) => x.kind === "audio")
            .slice(0, 3)
            .map((x) => x.title);
      collections.push(toCollection(r, assetIds.size, covers, sounds, kinds));
      continue;
    }
    const roll = rollOf(r.query);
    if (!roll) {
      collections.push(toCollection(r));
      continue;
    }
    const other = roll === "a" ? "b" : "a";
    if (!needsPolicy) {
      collections.push(
        toCollection(
          r,
          (rollCount!.get(libraryId, roll, libraryId, other, libraryId, roll) as { n: number }).n,
          versions(rollPictures!.all(libraryId, roll, libraryId, other, libraryId, roll) as { v: string }[]),
        ),
      );
      continue;
    }
    const cands = rollCandidates!.all(libraryId, roll, libraryId, other, libraryId, roll) as {
      asset_id: string;
      current_version_id: string | null;
      has_thumb: number;
    }[];
    let count = 0;
    const coverIds: { v: string }[] = [];
    for (const cand of cands) {
      if (!(await maySeeItem(cand.asset_id, cand.current_version_id))) continue;
      count++;
      if (cand.has_thumb && cand.current_version_id && coverIds.length < 4) {
        coverIds.push({ v: cand.current_version_id });
      }
    }
    collections.push(toCollection(r, count, versions(coverIds)));
  }

  // Resolve the visible version ids in a single pass, preserving each folder's cover order.
  const ids = new Set(collections.flatMap((c) => c.covers ?? []));
  if (ids.size) {
    const pictures = db().prepare(
      `SELECT v.id, json_extract(v.probe, '$.turn') AS turn, d.bytes
       FROM asset_versions v JOIN derivatives d ON d.version_id = v.id AND d.kind = 'thumb'
       WHERE v.id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify([...ids])) as { id: string; turn: number | null; bytes: number | null }[];
    const urls = new Map(pictures.map((p) => [p.id, thumbnailUrl(p.id, asTurn(p.turn), p.bytes)]));
    for (const folder of collections) {
      if (folder.covers) folder.covers = folder.covers.flatMap((id) => urls.get(id) ?? []);
    }
  }
  return c.json({ collections });
});

// is `cid` the same as `parent` or somewhere above it? (a folder can't move inside itself)
function isAbove(parent: string | null, cid: string): boolean {
  for (let p = parent; p !== null; ) {
    if (p === cid) return true;
    p = (db().prepare("SELECT parent_id FROM collections WHERE id = ?").get(p) as { parent_id: string | null } | undefined)?.parent_id ?? null;
  }
  return false;
}

/** The context of the workspace the library is in (describe.ts workspaceOf), "" when it has no clip to read it from yet. */
async function libraryWorkspace(libraryId: string): Promise<string> {
  const v = db().prepare("SELECT current_version_id AS v FROM assets WHERE library_id = ? AND current_version_id IS NOT NULL LIMIT 1").get(libraryId) as { v: string } | undefined;
  const ws = v ? await workspaceIdOf(db(), v.v) : undefined;
  return ws ? workspaceContext(ws, 6000) : "";
}

const NO_JUDGE = "Smart folders need an AI to sort with: add one in Settings → Providers, or a TypeSafe Jev key in Settings → API keys";

/** A smart folder's rule was saved: the library is sorted against it in the background, as `user`. */
const startSort = (libraryId: string, folderId: string, user: Parameters<typeof sortFolder>[2]) =>
  void sortFolder(libraryId, folderId, user, libraryWorkspace(libraryId)).catch((e) => console.error(`[library] ${SMART_LABEL}: ${e instanceof Error ? e.message : e}`));

// POST /api/library/:id/collections/suggest → { ways, about }: Reorganize, two or three ways to sort the library into
// smart folders, each folder with its rule and how many clips would go in it (smart.ts). Nothing is made here
collectionApp.post("/:id/collections/suggest", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  if (!libraryRole(user.username, libraryId)) return notFound(c);
  try {
    return c.json(await suggestWays(libraryId, user, await libraryWorkspace(libraryId)));
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e), code: "conflict" }, 409);
  }
});

// POST /api/library/:id/collections { name, parentId?, kind?: manual | smart, query?, rule?, tab? } → 201 Collection (any member)
collectionApp.post("/:id/collections", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  if (!libraryRole(user.username, libraryId)) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const name = nameOf(body?.name);
  if (!name) return c.json({ error: "A name is needed", code: "invalid" }, 400);
  const parent = typeof body?.parentId === "string" ? body.parentId : null;
  if (parent && !rowIn(libraryId, parent)) return notFound(c);
  const kind = body?.kind === "smart" ? "smart" : "manual";
  const query = kind === "smart" ? JSON.stringify(savedQuery(body?.query)) : null;
  // a rule (smart.ts) is a plain folder's: a saved search fills itself
  const rule = kind === "manual" ? ruleOf(body?.rule) : null;
  if (rule && !canJudge(user)) return c.json({ error: NO_JUDGE, code: "needs_key" }, 409);
  const id = `col_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  // New tab is one write. Append it without replacing a row another computer just changed.
  // A pure roll already has its own tab, independent of the pinned folders.
  const pin = body?.tab === true && !parent && !rollOf(query);
  const { position } = db()
    .prepare(`INSERT INTO collections (id, library_id, parent_id, name, kind, query, created_at, created_by, rule, position)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? THEN
        (SELECT COALESCE(MAX(position), -1) + 1 FROM collections WHERE library_id = ?) END)
      RETURNING position`)
    .get(id, libraryId, parent, name, kind, query, Date.now(), user.username, rule, Number(pin), libraryId) as { position: number | null };
  if (rule) startSort(libraryId, id, user);
  return c.json(toCollection({ id, library_id: libraryId, parent_id: parent, name, kind, query, created_by: user.username, rule, position }, kind === "manual" ? 0 : undefined), 201);
});

// PATCH /api/library/:id/collections/:cid { name?, parentId?, rule? } → rename, move, or a plain folder's rule (smart.ts:
// a string sorts the library into it again; null stops, and the clips the AI filed there leave it)
collectionApp.patch("/:id/collections/:cid", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const role = libraryRole(user.username, libraryId);
  const row = role ? rowIn(libraryId, c.req.param("cid")) : undefined;
  if (!role || !row) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const name = body?.name === undefined ? row.name : nameOf(body.name);
  if (!name) return c.json({ error: "A name is needed", code: "invalid" }, 400);
  let parent = row.parent_id;
  if (body?.parentId !== undefined) {
    parent = typeof body.parentId === "string" ? body.parentId : null;
    if (parent && !rowIn(libraryId, parent)) return notFound(c);
    if (isAbove(parent, row.id)) return c.json({ error: "A folder can't go inside itself", code: "conflict" }, 409);
  }
  let rule = row.rule ?? null;
  if (body?.rule !== undefined) {
    if (row.kind !== "manual" || rollFolder(db(), libraryId, row.id)) return c.json({ error: "Only a plain folder can have a rule", code: "conflict" }, 409);
    rule = ruleOf(body.rule);
    if (rule && !canJudge(user)) return c.json({ error: NO_JUDGE, code: "needs_key" }, 409);
  }
  let blur = row.blur ?? null;
  if (body?.blur !== undefined) {
    if (body.blur !== "no" && body.blur !== null) return c.json({ error: "blur is no or null", code: "invalid" }, 400);
    blur = body.blur;
  }
  const oldRoll = parent !== row.parent_id && row.parent_id ? ancestorRoll(db(), libraryId, row.parent_id) : null;
  db().prepare("UPDATE collections SET name = ?, parent_id = ?, rule = ?, blur = ? WHERE id = ?").run(name, parent, rule, blur, row.id);
  if (parent !== row.parent_id) {
    const newRoll = parent ? ancestorRoll(db(), libraryId, parent) : null;
    if (newRoll && newRoll !== oldRoll) fileFolderRoll(db(), libraryId, row.id, newRoll);
    else if (oldRoll && !newRoll) unfileFolderRoll(db(), libraryId, row.id, oldRoll);
  }
  if (body?.rule !== undefined && rule !== (row.rule ?? null)) startSort(libraryId, row.id, user);
  return c.json(toCollection({ ...row, name, parent_id: parent, rule, blur }));
});

// PUT /api/library/:id/collections/tabs { ids } → the Gallery's tab row: these folders, in this order (New tab, a tab
// dragged into place, Hide tab; owner only). A folder not named is no tab: it is a card under the tabs. Ids from another
// library are left out. Not the older /collections/order, which only ordered: a page from before the tabs were chosen
// sends every top-level folder there, and here that would make each of them a tab
collectionApp.put("/:id/collections/tabs", async (c) => {
  const libraryId = c.req.param("id");
  if (!libraryRole(c.get("user").username, libraryId)) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null;
  if (!Array.isArray(body?.ids) || !body.ids.every((x) => typeof x === "string")) return c.json({ error: "ids are needed", code: "invalid" }, 400);
  const set = db().prepare("UPDATE collections SET position = ? WHERE id = ? AND library_id = ?");
  inTx(() => {
    db().prepare("UPDATE collections SET position = NULL WHERE library_id = ?").run(libraryId);
    (body.ids as string[]).forEach((id, i) => set.run(i, id, libraryId));
  });
  return c.json({ ok: true });
});

// DELETE /api/library/:id/collections/:cid → gone, its items kept in the library, its folders move up one level. What it
// was is kept a little while for POST .../restore (the page's Undo).
collectionApp.delete("/:id/collections/:cid", (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const role = libraryRole(user.username, libraryId);
  const row = role ? rowIn(libraryId, c.req.param("cid")) : undefined;
  if (!role || !row) return notFound(c);
  // Finals is the library's own folder (finalsCollectionId makes it again), so deleting it would only empty it
  if (isFinalsCollection(row.id)) return c.json({ error: "Finals cannot be deleted: trash its pieces instead", code: "conflict" }, 409);
  const d = db();
  const oldRoll = ancestorRoll(d, libraryId, row.id);
  let kept: Deleted;
  d.exec("BEGIN");
  try {
    kept = {
      row: d.prepare("SELECT * FROM collections WHERE id = ?").get(row.id) as Record<string, string | number | null>,
      items: d.prepare("SELECT * FROM collection_items WHERE collection_id = ?").all(row.id) as Record<string, string | number | null>[],
      grants: d.prepare("SELECT * FROM library_grants WHERE collection_id = ?").all(row.id) as Record<string, string | number | null>[],
      children: (d.prepare("SELECT id FROM collections WHERE parent_id = ?").all(row.id) as { id: string }[]).map((r) => r.id),
      pieces: (d.prepare("SELECT id FROM pieces WHERE collection_id = ?").all(row.id) as { id: string }[]).map((r) => r.id),
      at: Date.now(),
    };
    d.prepare("UPDATE collections SET parent_id = ? WHERE parent_id = ?").run(row.parent_id, row.id);
    d.prepare("DELETE FROM collection_items WHERE collection_id = ?").run(row.id);
    d.prepare("DELETE FROM collections WHERE id = ?").run(row.id);
    d.exec("COMMIT");
    for (const [id, k] of deleted) if (Date.now() - k.at > RESTORE_MS) deleted.delete(id);
    deleted.set(row.id, kept);
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  if (oldRoll) {
    if (kept.items.length) unfileAssetsRoll(d, libraryId, kept.items.map((i) => String(i.asset_id)), oldRoll);
    if (row.kind === "smart" && rollOf(row.query)) {
      for (const childId of kept.children) unfileFolderRoll(d, libraryId, childId, oldRoll);
    }
  }
  return c.json({ ok: true });
});

/** A folder deleted moments ago, as it was: put back by POST .../restore. */
interface Deleted {
  row: Record<string, string | number | null>;
  items: Record<string, string | number | null>[];
  grants: Record<string, string | number | null>[];
  children: string[];
  pieces: string[];
  at: number;
}
// Note: in memory, so a restart forgets them; the Undo that reads it lasts seconds
const deleted = new Map<string, Deleted>();
const RESTORE_MS = 10 * 60_000;

const insertRow = (d: ReturnType<typeof db>, table: string, r: Record<string, string | number | null>) => {
  const cols = Object.keys(r);
  d.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...Object.values(r));
};

// POST /api/library/:id/collections/:cid/restore → the folder deleted moments ago back as it was: its id (links and
// shares to it work again), its clips still in the library, its folders that have not moved since, its grants
collectionApp.post("/:id/collections/:cid/restore", (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const kept = deleted.get(c.req.param("cid"));
  if (!libraryRole(user.username, libraryId) || !kept || kept.row.library_id !== libraryId || Date.now() - kept.at > RESTORE_MS) return notFound(c);
  const d = db();
  // a parent deleted since then: it comes back at the top
  const parent = kept.row.parent_id && rowIn(libraryId, String(kept.row.parent_id)) ? kept.row.parent_id : null;
  d.exec("BEGIN");
  try {
    insertRow(d, "collections", { ...kept.row, parent_id: parent });
    const live = d.prepare("SELECT 1 FROM assets WHERE id = ? AND library_id = ?");
    for (const i of kept.items) if (live.get(i.asset_id, libraryId)) insertRow(d, "collection_items", i);
    for (const g of kept.grants) insertRow(d, "library_grants", g);
    const back = d.prepare("UPDATE collections SET parent_id = ? WHERE id = ? AND library_id = ? AND parent_id IS ?");
    for (const id of kept.children) back.run(kept.row.id, id, libraryId, parent);
    const piece = d.prepare("UPDATE pieces SET collection_id = ? WHERE id = ? AND collection_id IS NULL");
    for (const id of kept.pieces) piece.run(kept.row.id, id);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  const restoredRoll = ancestorRoll(d, libraryId, String(kept.row.id));
  if (restoredRoll) fileFolderRoll(d, libraryId, String(kept.row.id), restoredRoll);
  deleted.delete(String(kept.row.id));
  return c.json(toCollection(rowIn(libraryId, String(kept.row.id))!));
});

// GET /api/library/:id/counts → { a, b, image, video, audio }: the clips sorted A-roll and B-roll, the photos, the videos and the sounds, for the tabs.
collectionApp.get("/:id/counts", async (c) => {
  const libraryId = c.req.param("id");
  const viewer = await readerOf(c.get("user").username, libraryId);
  if (!viewer) return notFound(c);
  const rollSql = inRoll();
  if ((viewer.role === "owner" || viewer.given === true) && !libraryGatedByPlugin()) {
    const r = db()
      .prepare(
        `SELECT SUM(${rollSql} AND NOT ${FINISHED}) AS a, SUM(${rollSql} AND NOT ${FINISHED}) AS b, SUM(a.kind = 'image' AND NOT ${FINISHED}) AS image,
                SUM(a.kind = 'video' AND NOT ${FINISHED}) AS video, SUM(a.kind = 'audio' AND NOT ${FINISHED}) AS audio
         FROM assets a WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`,
      )
      .get("a", libraryId, "b", libraryId, "a", "b", libraryId, "a", libraryId, "b", libraryId) as Record<"a" | "b" | "image" | "video" | "audio", number | null>;
    return c.json({ a: r.a ?? 0, b: r.b ?? 0, image: r.image ?? 0, video: r.video ?? 0, audio: r.audio ?? 0 });
  }
  const rows = db()
    .prepare(
      `SELECT a.id, a.current_version_id AS version_id, a.kind,
              (${rollSql}) AS is_a, (${rollSql}) AS is_b
       FROM assets a
       WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND NOT ${FINISHED}`,
    )
    .all("a", libraryId, "b", libraryId, "a", "b", libraryId, "a", libraryId, "b", libraryId) as {
    id: string;
    version_id: string | null;
    kind: string;
    is_a: number;
    is_b: number;
  }[];
  let a = 0;
  let b = 0;
  let image = 0;
  let video = 0;
  let audio = 0;
  for (const row of rows) {
    if (!(await canSee(viewer, assetRef(libraryId, row.id, row.version_id ?? "")))) continue;
    if (row.is_a) a++;
    if (row.is_b) b++;
    if (row.kind === "image") image++;
    else if (row.kind === "video") video++;
    else if (row.kind === "audio") audio++;
  }
  return c.json({ a, b, image, video, audio });
});

// POST / DELETE /api/library/:id/collections/:cid/items { assetIds } → add or remove (manual collections; on an A-roll or
// B-roll folder: filed as that roll, or filed as nothing again)
collectionApp.post("/:id/collections/:cid/items", (c) => changeItems(c, true));
collectionApp.delete("/:id/collections/:cid/items", (c) => changeItems(c, false));

/** The most clips one request puts in a folder or takes out. */
export const FOLDER_ITEMS_MAX = 5000;

// A Gallery move changes both memberships in one transaction. A roll is a clip property,
// including when the library has no saved search for that roll.
collectionApp.post("/:id/filing", (c) => changeItems(c));

type Member = { position: number; added_by: string; by_ai: number };
type RollState = { filed_roll: string | null; roll: string | null };
type Filing = {
  libraryId: string;
  username: string;
  items: { folder: string; id: string; before?: Member; changedExclusion: boolean }[];
  rolls: { id: string; before: RollState; after: RollState }[];
};

// Like deleted folders, keep Undo on the server for the short life of the notice. The
// page never supplies ownership, automatic filing flags or another clip's prior roll.
const filings = new Map<string, Filing>();

async function changeItems(c: Ctx, add?: boolean) {
  const { username } = c.get("user");
  const libraryId = c.req.param("id") ?? "";
  if (!libraryRole(username, libraryId)) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const asked = Array.isArray(body?.assetIds) ? body.assetIds.filter((x): x is string => typeof x === "string") : [];
  if (!asked.length) return c.json({ error: "No assets given", code: "invalid" }, 400);
  if (asked.length > FOLDER_ITEMS_MAX) return c.json({ error: `At most ${FOLDER_ITEMS_MAX} clips at a time`, code: "invalid" }, 400);
  const gallery = add === undefined;
  const to = gallery ? body?.add : add ? c.req.param("cid") : undefined;
  const from = gallery ? body?.remove : add ? undefined : c.req.param("cid");
  const direct = gallery ? body?.roll : undefined;
  const validMove = to !== from && (to === undefined || typeof to === "string") && (from === undefined || typeof from === "string");
  const validRoll = (direct === "a" || direct === "b") && to === undefined && from === undefined;
  if (direct === undefined ? !validMove : !validRoll) {
    return c.json({ error: "Choose a folder or roll", code: "invalid" }, 400);
  }
  const ids = await writableAssets(username, libraryId, [...new Set(asked)]);
  const dest = typeof to === "string" ? rowIn(libraryId, to) : undefined;
  const source = typeof from === "string" ? rowIn(libraryId, from) : undefined;
  if ((to !== undefined && !dest) || (from !== undefined && !source)) return notFound(c);
  const d = db();
  const roll = direct === "a" || direct === "b" ? direct : !gallery ? rollOf((dest ?? source)?.query) : null;
  if (!roll && [dest, source].some((f) => f && f.kind !== "manual")) return c.json({ error: "Clips cannot be moved into a saved search", code: "conflict" }, 409);
  const undo: Filing = { libraryId, username, items: [], rolls: [] };
  let added = 0;
  const removed: string[] = [];
  const intoRoll = dest && !roll ? ancestorRoll(d, libraryId, dest.id) : null;
  const outOfRoll = source && !roll ? ancestorRoll(d, libraryId, source.id) : null;
  const asset = d.prepare(`SELECT kind, current_version_id, filed_roll, roll FROM assets
    WHERE id = ? AND library_id = ? AND trashed_at IS NULL AND left_hidden_at IS NULL`);
  const prior = new Map<string, RollState>();
  inTx(() => {
    const ins = d.prepare("INSERT OR IGNORE INTO collection_items (collection_id, asset_id, position, added_by) VALUES (?, ?, ?, ?)");
    const del = d.prepare("DELETE FROM collection_items WHERE collection_id = ? AND asset_id = ? RETURNING position, added_by, by_ai");
    const exclude = d.prepare("INSERT OR IGNORE INTO folder_out (collection_id, asset_id) VALUES (?, ?)");
    const include = d.prepare("DELETE FROM folder_out WHERE collection_id = ? AND asset_id = ?");
    let pos = dest ? (d.prepare("SELECT COALESCE(MAX(position), 0) AS p FROM collection_items WHERE collection_id = ?").get(dest.id) as { p: number }).p : 0;
    for (const id of ids) {
      const a = asset.get(id, libraryId) as (RollState & { kind: string; current_version_id: string }) | undefined;
      if (!a) continue;
      if (gallery && (roll || intoRoll || outOfRoll)) prior.set(id, { filed_roll: a.filed_roll, roll: a.roll });
      if (roll) {
        if (a.kind !== "video") continue;
        if (add === false) {
          if (a.filed_roll !== roll) continue;
          d.prepare("UPDATE assets SET filed_roll = NULL, roll = NULL WHERE id = ?").run(id);
          sortRoll(d, a.current_version_id);
          removed.push(id);
        } else {
          fileRoll(d, id, roll);
          if (asset.get(id, libraryId)?.filed_roll === roll) added++;
        }
        continue;
      }
      // A duplicate drop must not take an existing membership away from the automatic sorter.
      if (dest && ins.run(dest.id, id, ++pos, username).changes) {
        added++;
        const changedExclusion = !!include.run(dest.id, id).changes;
        if (gallery) undo.items.push({ folder: dest.id, id, changedExclusion });
        if (intoRoll) fileRoll(d, id, intoRoll, dest.id);
      }
      if (source) {
        const before = del.get(source.id, id) as Member | undefined;
        if (!before) continue;
        removed.push(id);
        const changedExclusion = !!exclude.run(source.id, id).changes;
        if (gallery) undo.items.push({ folder: source.id, id, before, changedExclusion });
      }
    }
    if (outOfRoll) unfileAssetsRoll(d, libraryId, removed, outOfRoll);
    for (const [id, before] of prior) {
      const { filed_roll, roll } = asset.get(id, libraryId) as RollState;
      if (before.filed_roll !== filed_roll || before.roll !== roll) undo.rolls.push({ id, before, after: { filed_roll, roll } });
    }
  });
  if (add === false) return c.json({ removed: removed.length });
  if (!gallery) return c.json({ added });
  const changed = new Set([...undo.items, ...undo.rolls].map((x) => x.id)).size;
  if (!changed) return c.json({ changed });
  const token = randomUUID();
  filings.set(token, undo);
  setTimeout(() => filings.delete(token), RESTORE_MS).unref();
  return c.json({ changed, undo: token });
}

collectionApp.post("/:id/filing/:token/undo", async (c) => {
  const { id: libraryId, token } = c.req.param();
  const { username } = c.get("user");
  const undo = filings.get(token);
  if (!undo || undo.libraryId !== libraryId || undo.username !== username || !libraryRole(username, libraryId)) return notFound(c);
  const ids = [...new Set([...undo.items, ...undo.rolls].map((x) => x.id))];
  const writable = await writableAssets(username, libraryId, ids);
  if (filings.get(token) !== undo || writable.length !== ids.length) return notFound(c);
  for (const folder of new Set(undo.items.map((i) => i.folder))) if (!rowIn(libraryId, folder)) return notFound(c);
  const d = db();
  const remove = d.prepare("DELETE FROM collection_items WHERE collection_id = ? AND asset_id = ? AND by_ai = 0 AND added_by = ?");
  const restore = d.prepare("INSERT OR IGNORE INTO collection_items (collection_id, asset_id, position, added_by, by_ai) VALUES (?, ?, ?, ?, ?)");
  const include = d.prepare("DELETE FROM folder_out WHERE collection_id = ? AND asset_id = ?");
  const exclude = d.prepare("INSERT OR IGNORE INTO folder_out (collection_id, asset_id) VALUES (?, ?)");
  const roll = d.prepare("UPDATE assets SET filed_roll = ?, roll = ? WHERE id = ? AND library_id = ? AND filed_roll IS ? AND roll IS ?");
  inTx(() => {
    for (const { folder, id, before, changedExclusion } of undo.items) {
      if (before) {
        if (restore.run(folder, id, before.position, before.added_by, before.by_ai).changes && changedExclusion) include.run(folder, id);
      } else if (remove.run(folder, id, username).changes && changedExclusion) exclude.run(folder, id);
    }
    for (const { id, before, after } of undo.rolls) roll.run(before.filed_roll, before.roll, id, libraryId, after.filed_roll, after.roll);
  });
  filings.delete(token);
  return c.json({ ok: true });
});

/*
 * Pieces (schema migration 6). A piece's items are versions of this library (a trashed one is left out of the read);
 * an item with an external ref has no version and is only written by its source. Postings and the post description
 * belong to the item. Access is the same as for folders: any account the library is its own.
 */

interface PieceRow {
  id: string;
  library_id: string;
  collection_id: string | null;
  label: string;
  created_by: string;
  cover_key: string | null;
  cover_version_id: string | null;
  cover_at: number | null;
  trashed_at?: number | null;
  /** merged into another piece: JSON { into, items } for Undo (unmerge) */
  merged?: string | null;
  kind?: string | null;
  folder_id?: string | null;
  workshop_session?: string | null;
  workshop_doc?: string | null;
}
interface ItemRow {
  id: string;
  piece_id: string;
  version_id: string | null;
  external_ref: string | null;
  label: string | null;
  position: number;
  winner: number;
  post_description: string | null;
}
interface PostingRow {
  id: number;
  platform: string;
  url: string | null;
  posted_at: number;
  created_by: string;
}

export { POST_LIMIT };
const pieceIn = (libraryId: string, pid: string) =>
  db().prepare("SELECT * FROM pieces WHERE id = ? AND library_id = ?").get(pid, libraryId) as PieceRow | undefined;
export const itemIn = (pieceId: string, iid: string) =>
  db().prepare("SELECT * FROM piece_items WHERE id = ? AND piece_id = ?").get(iid, pieceId) as ItemRow | undefined;
const itemLabel = (v: unknown) => nameOf(v) || null;

/**
 * A piece the account may change: its library role, and the policies let it see every item (an item it may not see,
 * or an item with no version to check, refuses the whole piece). Every piece write goes through here.
 */
export async function writablePiece(username: string, libraryId: string, pid: string): Promise<PieceRow | undefined> {
  if (!libraryRole(username, libraryId)) return undefined;
  const piece = pieceIn(libraryId, pid);
  if (!piece) return undefined;
  const items = db()
    .prepare(
      `SELECT i.version_id, (SELECT asset_id FROM delivery_versions WHERE id=i.version_id) AS asset_id FROM piece_items i WHERE i.piece_id=?`,
    )
    .all(piece.id) as { version_id: string | null; asset_id: string | null }[];
  for (const i of items) {
    if (!i.version_id || !i.asset_id || !(await mayWrite(username, libraryId, i.asset_id, i.version_id))) return undefined;
  }
  return piece;
}

/** The ids of the library's assets the account may change: the policies see each one's current version. */
async function writableAssets(username: string, libraryId: string, ids: string[]): Promise<string[]> {
  const current = db().prepare("SELECT current_version_id AS version_id FROM delivery_items WHERE id = ? AND library_id = ?");
  const out: string[] = [];
  for (const id of ids) {
    const cur = current.get(id, libraryId) as { version_id: string | null } | undefined;
    if (cur?.version_id && (await mayWrite(username, libraryId, id, cur.version_id))) out.push(id);
  }
  return out;
}

/** Runs `fn` as one transaction: its writes all land, or none do. */
function inTx(fn: () => void): void {
  const d = db();
  d.exec("BEGIN");
  try {
    fn();
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}

/** Back to the automatic cover: the picked frame's row and its file go. */
async function dropCover(piece: PieceRow): Promise<PieceRow> {
  db().prepare("UPDATE pieces SET cover_key = NULL, cover_version_id = NULL, cover_at = NULL WHERE id = ?").run(piece.id);
  if (piece.cover_key) await blobs.delete(piece.cover_key).catch(() => {});
  return { ...piece, cover_key: null, cover_version_id: null, cover_at: null };
}

/** A piece as the API returns it: its live items in position order, each with its postings. */
function pieceOf(p: PieceRow): Piece {
  const { pieces, mediaByItem } = piecesOf([p]);
  const piece = pieces[0]!;
  return { ...piece, ...formatOf(piece.items, mediaByItem) };
}

type PieceMedia = ItemRow & { asset_id: string | null; kind: string | null; probe: string | null };

function formatOf(items: PieceItem[], mediaByItem: Map<string, PieceMedia>) {
  return pieceFormat(items.map((item) => mediaByItem.get(item.id)!));
}

const SQL_IN_CHUNK = 500;

/**
 * Batch-hydrates a list of pieces with all their live items, postings, merged labels, and media
 * in a constant number of SQL queries (eliminating N+1 queries on GET /:id/pieces).
 */
function piecesOf(rows: PieceRow[]): { pieces: Piece[]; mediaByItem: Map<string, PieceMedia> } {
  const mediaByItem = new Map<string, PieceMedia>();
  if (!rows.length) return { pieces: [], mediaByItem };

  const pieceIds = rows.map((r) => r.id);
  const itemsByPiece = new Map<string, PieceMedia[]>();
  const allItemIds: string[] = [];

  for (let i = 0; i < pieceIds.length; i += SQL_IN_CHUNK) {
    const batch = pieceIds.slice(i, i + SQL_IN_CHUNK);
    const items = db()
      .prepare(
        `SELECT i.*, v.asset_id, a.kind, v.probe FROM piece_items i
           LEFT JOIN delivery_versions v ON v.id = i.version_id
           LEFT JOIN delivery_items a ON a.id = v.asset_id
         WHERE i.piece_id IN (${batch.map(() => "?").join(",")}) AND (a.trashed_at IS NULL AND a.left_hidden_at IS NULL OR a.id IS NULL)
         ORDER BY i.position, i.id`,
      )
      .all(...batch) as unknown as PieceMedia[];
    for (const item of items) {
      const list = itemsByPiece.get(item.piece_id) ?? [];
      list.push(item);
      itemsByPiece.set(item.piece_id, list);
      allItemIds.push(item.id);
      mediaByItem.set(item.id, item);
    }
  }

  const postingsByItem = new Map<string, Posting[]>();
  for (let i = 0; i < allItemIds.length; i += SQL_IN_CHUNK) {
    const batch = allItemIds.slice(i, i + SQL_IN_CHUNK);
    const postings = db()
      .prepare(
        `SELECT id, piece_item_id, platform, url, posted_at, created_by FROM postings
         WHERE piece_item_id IN (${batch.map(() => "?").join(",")})
         ORDER BY posted_at, id`,
      )
      .all(...batch) as unknown as (PostingRow & { piece_item_id: string })[];
    for (const r of postings) {
      const list = postingsByItem.get(r.piece_item_id) ?? [];
      list.push({ id: r.id, platform: r.platform, url: r.url, postedAt: r.posted_at, createdBy: r.created_by });
      postingsByItem.set(r.piece_item_id, list);
    }
  }

  const mergedParsed = new Map<string, Merged>();
  const targetIds = new Set<string>();
  for (const r of rows) {
    if (r.merged) {
      const parsed = JSON.parse(r.merged) as Merged;
      mergedParsed.set(r.id, parsed);
      targetIds.add(parsed.into);
    }
  }
  const targetLabels = new Map<string, string>();
  if (targetIds.size) {
    const ids = [...targetIds];
    for (let i = 0; i < ids.length; i += SQL_IN_CHUNK) {
      const batch = ids.slice(i, i + SQL_IN_CHUNK);
      const found = db()
        .prepare(`SELECT id, label FROM pieces WHERE id IN (${batch.map(() => "?").join(",")})`)
        .all(...batch) as { id: string; label: string }[];
      for (const f of found) targetLabels.set(f.id, f.label);
    }
  }

  const pieces = rows.map((p): Piece => {
    const m = mergedParsed.get(p.id);
    return {
      id: p.id,
      label: p.label,
      collectionId: p.collection_id,
      folderId: p.folder_id ?? null,
      createdBy: p.created_by,
      kind: PIECE_KINDS.find((k) => k === p.kind) ?? null,
      coverUrl: p.cover_at ? `/api/library/${p.library_id}/pieces/${p.id}/cover?v=${p.cover_at}` : null,
      items: (itemsByPiece.get(p.id) ?? []).map(
        (i): PieceItem => ({
          id: i.id,
          label: i.label,
          position: i.position,
          winner: i.winner === 1,
          versionId: i.version_id,
          externalRef: i.external_ref,
          postDescription: i.post_description,
          postings: postingsByItem.get(i.id) ?? [],
        }),
      ),
      ...(m ? { merged: { into: targetLabels.get(m.into) ?? "", versions: m.items.length } } : {}),
    };
  });
  return { pieces, mediaByItem };
}

/**
 * A piece with only the items the viewer may see (sources.ts). An external ref is seen through its source's policy
 * (refs.ts), so it is left out until the source is registered with one.
 */
async function visibleItems(
  viewer: LibraryViewer,
  libraryId: string,
  p: Piece,
  mediaByItem: Map<string, PieceMedia>,
): Promise<Piece> {
  const items: PieceItem[] = [];
  for (const i of p.items) {
    if (i.externalRef) {
      const ref = externalRefById(i.externalRef);
      if (ref && (await externalCanSee(viewer, ref, libraryId))) items.push(i);
      continue;
    }
    const assetId = mediaByItem.get(i.id)?.asset_id;
    if (assetId && i.versionId && (await canSee(viewer, assetRef(libraryId, assetId, i.versionId)))) items.push(i);
  }
  return { ...p, items, ...formatOf(items, mediaByItem) };
}

async function visiblePiece(viewer: LibraryViewer, row: PieceRow): Promise<Piece | null> {
  const { pieces, mediaByItem } = piecesOf([row]);
  const all = pieces[0]!;
  const seen = await visibleItems(viewer, row.library_id, all, mediaByItem);
  return seen.items.length || !all.items.length ? seen : null;
}

// GET /api/library/:id/pieces[?collectionId=] → the library's pieces, or one collection's (Finals is one of these). A piece
// whose items the viewer may not see at all is left out, and so are the items they may not see.
collectionApp.get("/:id/pieces", async (c) => {
  const libraryId = c.req.param("id");
  const viewer = await readerOf(c.get("user").username, libraryId);
  if (!viewer) return notFound(c);
  const cid = c.req.query("collectionId") ?? null;
  const rows = db()
    .prepare("SELECT * FROM pieces WHERE library_id = ? AND (? IS NULL OR collection_id = ?) AND ((trashed_at IS NOT NULL) = ?) ORDER BY created_at, id")
    .all(libraryId, cid, cid, c.req.query("trash") === "1" ? 1 : 0) as unknown as PieceRow[];
  const visibleRows = viewer.role === "owner" ? rows : rows.filter((r) => !r.merged);
  const { pieces: hydrated, mediaByItem } = piecesOf(visibleRows);
  const scheduled = new Set(db().prepare("SELECT version FROM social_schedule WHERE owner=? AND started IS NULL AND cancelled IS NULL")
    .all(c.get("user").username).map((q) => q.version));
  const pieces: Piece[] = [];
  for (const p of hydrated) {
    const seen = await visibleItems(viewer, libraryId, p, mediaByItem);
    if (seen.items.some((item) => scheduled.has(item.versionId))) seen.scheduled = true;
    if (seen.items.length || !p.items.length) pieces.push(seen);
  }
  return c.json({ pieces });
});

// POST /api/library/:id/pieces { label, collectionId?, finals?, kind?, folderId? } → 201 Piece
collectionApp.post("/:id/pieces", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  if (!libraryRole(user.username, libraryId)) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const label = nameOf(body?.label);
  if (!label) return c.json({ error: "A label is needed", code: "invalid" }, 400);
  const collectionId =
    body?.finals === true
      ? finalsCollectionId(libraryId)
      : typeof body?.collectionId === "string"
        ? body.collectionId
        : null;
  if (collectionId && body?.finals !== true && !rowIn(libraryId, collectionId)) return notFound(c);
  let kind: string | null = null;
  if (body?.kind !== undefined && body.kind !== null) {
    if (!PIECE_KINDS.some((k) => k === body.kind)) return c.json({ error: "Not a piece type", code: "invalid" }, 400);
    kind = body.kind as string;
  }
  const folderId = typeof body?.folderId === "string" ? body.folderId : null;
  if (folderId && !folderIn(libraryId, folderId)) return notFound(c);
  const id = `pce_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  db()
    .prepare("INSERT INTO pieces (id, library_id, collection_id, label, kind, folder_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, libraryId, collectionId, label, kind, folderId, user.username, Date.now());
  return c.json(
    pieceOf({ id, library_id: libraryId, collection_id: collectionId, label, kind, folder_id: folderId, created_by: user.username, cover_key: null, cover_version_id: null, cover_at: null }),
    201,
  );
});

// PATCH /api/library/:id/pieces/:pid { label?, collectionId?, kind?, folderId? } → the piece (folderId null: out of its folder)
collectionApp.patch("/:id/pieces/:pid", async (c) => {
  const libraryId = c.req.param("id");
  const row = await writablePiece(c.get("user").username, libraryId, c.req.param("pid"));
  if (!row) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const label = body?.label === undefined ? row.label : nameOf(body.label);
  if (!label) return c.json({ error: "A label is needed", code: "invalid" }, 400);
  let collectionId = row.collection_id;
  if (body?.collectionId !== undefined) {
    collectionId = typeof body.collectionId === "string" ? body.collectionId : null;
    if (collectionId && !rowIn(libraryId, collectionId)) return notFound(c);
  }
  // kind: one of PIECE_KINDS set by hand, or null for Automatic (Finals tells it by its files)
  let kind = row.kind ?? null;
  if (body?.kind !== undefined) {
    if (body.kind !== null && !PIECE_KINDS.some((k) => k === body.kind)) return c.json({ error: "Not a piece type", code: "invalid" }, 400);
    kind = body.kind as string | null;
  }
  let folderId = row.folder_id ?? null;
  if (body?.folderId !== undefined) {
    folderId = typeof body.folderId === "string" ? body.folderId : null;
    if (folderId && !folderIn(libraryId, folderId)) return notFound(c);
  }
  db().prepare("UPDATE pieces SET label = ?, collection_id = ?, kind = ?, folder_id = ? WHERE id = ?").run(label, collectionId, kind, folderId, row.id);
  return c.json(pieceOf({ ...row, label, collection_id: collectionId, kind, folder_id: folderId }));
});

const folderIn = (libraryId: string, id: string) =>
  db().prepare("SELECT id, name, created_by FROM piece_folders WHERE id = ? AND library_id = ?").get(id, libraryId) as
    | { id: string; name: string; created_by: string }
    | undefined;
const folderOf = (r: { id: string; name: string; created_by: string }): PieceFolder => ({ id: r.id, name: r.name, createdBy: r.created_by });

// GET /api/library/:id/piece-folders → { folders }: the Finals folders, by name
collectionApp.get("/:id/piece-folders", async (c) => {
  const libraryId = c.req.param("id");
  if (!(await readerOf(c.get("user").username, libraryId))) return notFound(c);
  const rows = db().prepare("SELECT id, name, created_by FROM piece_folders WHERE library_id = ? ORDER BY name COLLATE NOCASE, id").all(libraryId);
  return c.json({ folders: (rows as { id: string; name: string; created_by: string }[]).map(folderOf) });
});

// POST /api/library/:id/piece-folders { name } → 201 PieceFolder
collectionApp.post("/:id/piece-folders", async (c) => {
  const user = c.get("user").username;
  const libraryId = c.req.param("id");
  if (!libraryRole(user, libraryId)) return notFound(c);
  const name = nameOf(((await c.req.json().catch(() => null)) as { name?: unknown } | null)?.name);
  if (!name) return c.json({ error: "A name is needed", code: "invalid" }, 400);
  const id = `pfd_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  db().prepare("INSERT INTO piece_folders (id, library_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?)").run(id, libraryId, name, user, Date.now());
  return c.json(folderOf({ id, name, created_by: user }), 201);
});

// PATCH /api/library/:id/piece-folders/:fid { name } → PieceFolder
collectionApp.patch("/:id/piece-folders/:fid", async (c) => {
  const libraryId = c.req.param("id");
  const row = libraryRole(c.get("user").username, libraryId) ? folderIn(libraryId, c.req.param("fid")) : undefined;
  if (!row) return notFound(c);
  const name = nameOf(((await c.req.json().catch(() => null)) as { name?: unknown } | null)?.name);
  if (!name) return c.json({ error: "A name is needed", code: "invalid" }, 400);
  db().prepare("UPDATE piece_folders SET name = ? WHERE id = ?").run(name, row.id);
  return c.json(folderOf({ ...row, name }));
});

// DELETE /api/library/:id/piece-folders/:fid → { ok }: the folder goes, its pieces (trashed ones too) go back to the top
collectionApp.delete("/:id/piece-folders/:fid", (c) => {
  const libraryId = c.req.param("id");
  const row = libraryRole(c.get("user").username, libraryId) ? folderIn(libraryId, c.req.param("fid")) : undefined;
  if (!row) return notFound(c);
  inTx(() => {
    db().prepare("UPDATE pieces SET folder_id = NULL WHERE folder_id = ?").run(row.id);
    db().prepare("DELETE FROM piece_folders WHERE id = ?").run(row.id);
  });
  return c.json({ ok: true });
});

// POST /api/library/:id/pieces/:pid/trash → the piece goes to the trash (GET …/pieces?trash=1 lists it); restore takes it back.
// Its versions stay in the library either way.
collectionApp.post("/:id/pieces/:pid/trash", (c) => setPieceTrashed(c, true));
collectionApp.post("/:id/pieces/:pid/restore", (c) => setPieceTrashed(c, false));

async function setPieceTrashed(c: Ctx, trash: boolean) {
  const libraryId = c.req.param("id") ?? "";
  const row = await writablePiece(c.get("user").username, libraryId, c.req.param("pid") ?? "");
  if (!row) return notFound(c);
  if (!trash && row.merged) return unmerge(c, row);
  db().prepare("UPDATE pieces SET trashed_at = ? WHERE id = ?").run(trash ? Date.now() : null, row.id);
  // its versions' playback copies go at once, unless still a Final in another piece (lib/play-copies.ts)
  if (trash) {
    const items = db().prepare("SELECT version_id FROM piece_items WHERE piece_id = ? AND version_id IS NOT NULL").all(row.id) as { version_id: string }[];
    void sweepPlayCopies(items.map((i) => `library/${i.version_id}/`)).catch(() => {});
  }
  return c.json(pieceOf({ ...row, trashed_at: trash ? Date.now() : null }));
}

// POST /api/library/:id/pieces/:pid/merge { from } → Piece: the piece `from` joins this one. Its items move over (this
// piece keeps its label, winner and cover) and `from` waits in the trash, out of its list, with where each item was, so
// unmerge can take it back; the trash purge removes it. A version both pieces hold refuses the merge (409), so no
// posting is lost in the move.
collectionApp.post("/:id/pieces/:pid/merge", async (c) => {
  const libraryId = c.req.param("id");
  const user = c.get("user").username;
  const target = await writablePiece(user, libraryId, c.req.param("pid"));
  const body = (await c.req.json().catch(() => null)) as { from?: unknown } | null;
  const fromId = typeof body?.from === "string" ? body.from : "";
  const from = fromId && fromId !== c.req.param("pid") ? await writablePiece(user, libraryId, fromId) : undefined;
  if (!target || !from) return notFound(c);
  // with no await before the write: a merged piece's Undo record is kept, and a trashed one is not merged
  const joined = joinPieces(from.id, target.id);
  if (joined === "state") return c.json({ error: "A piece in the trash or already merged cannot be merged: restore it first", code: "conflict" }, 409);
  if (joined === "both") return c.json({ error: "A version is in both pieces: remove it from one first", code: "conflict" }, 409);
  return c.json(pieceOf(target));
});

type Merged = { into: string; items: { id: string; position: number; winner: number }[] };

// Restore of a merged piece (Undo, or the Finals trash): it comes out of the trash, and each of its items still in the
// piece it joined goes back with its old place and winner.
async function unmerge(c: Ctx, from: PieceRow) {
  const was = JSON.parse(from.merged!) as Merged;
  const target = await writablePiece(c.get("user").username, from.library_id, was.into);
  if (!target) return notFound(c);
  // a later merge took the target's versions on (B into A, then A into C): that one comes back first, or B returns empty
  const where = db().prepare("SELECT p.label FROM piece_items i JOIN pieces p ON p.id = i.piece_id WHERE i.id = ? AND i.piece_id <> ?");
  const moved = was.items.map((i) => where.get(i.id, target.id) as { label: string } | undefined).find(Boolean);
  if (moved) return c.json({ error: `Its versions are in ${moved.label}: restore that first`, code: "conflict" }, 409);
  inTx(() => {
    const back = db().prepare("UPDATE piece_items SET piece_id = ?, position = ?, winner = ? WHERE id = ? AND piece_id = ?");
    for (const i of was.items) back.run(from.id, i.position, i.winner, i.id, target.id);
    db().prepare("UPDATE pieces SET trashed_at = NULL, merged = NULL WHERE id = ?").run(from.id);
  });
  return c.json(pieceOf({ ...from, trashed_at: null, merged: null }));
}

// POST /api/library/:id/pieces/:pid/items/:iid/split → 201 Piece: the item leaves for a piece of its own (named as the item,
// in the same collection and folder). Its postings go with it; the piece it left keeps the rest.
collectionApp.post("/:id/pieces/:pid/items/:iid/split", async (c) => {
  const libraryId = c.req.param("id");
  const user = c.get("user").username;
  const piece = await writablePiece(user, libraryId, c.req.param("pid"));
  const item = piece ? itemIn(piece.id, c.req.param("iid")) : undefined;
  if (!piece || !item) return notFound(c);
  if (piece.cover_version_id && piece.cover_version_id === item.version_id) await dropCover(piece);
  const id = `pce_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  inTx(() => {
    db()
      .prepare("INSERT INTO pieces (id, library_id, collection_id, folder_id, label, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, libraryId, piece.collection_id, piece.folder_id ?? null, item.label || piece.label, user, Date.now());
    db().prepare("UPDATE piece_items SET piece_id = ?, position = 1, winner = 0 WHERE id = ?").run(id, item.id);
  });
  return c.json(pieceOf(db().prepare("SELECT * FROM pieces WHERE id = ?").get(id) as unknown as PieceRow), 201);
});

// DELETE /api/library/:id/pieces/:pid → gone with its items and postings; the versions stay in the library
collectionApp.delete("/:id/pieces/:pid", async (c) => {
  const libraryId = c.req.param("id");
  const row = await writablePiece(c.get("user").username, libraryId, c.req.param("pid"));
  if (!row) return notFound(c);
  db().prepare("DELETE FROM pieces WHERE id = ?").run(row.id);
  if (row.cover_key) await blobs.delete(row.cover_key).catch(() => {});
  void sweepPlayCopies(["library/"]).catch(() => {}); // its versions' playback copies, unless still Finals in another piece
  return c.json({ ok: true });
});

/** A version live in this library that the account may change, for a piece's item; its asset id, else null. */
async function liveVersion(username: string, libraryId: string, versionId: string): Promise<string | null> {
  const live = versionId
    ? (db()
        .prepare("SELECT a.id AS asset_id FROM delivery_versions v JOIN delivery_items a ON a.id = v.asset_id WHERE v.id = ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL")
        .get(versionId, libraryId) as { asset_id: string } | undefined)
    : undefined;
  return live && (await mayWrite(username, libraryId, live.asset_id, versionId)) ? live.asset_id : null;
}

// POST /api/library/:id/pieces/:pid/items { versionId, label? } → 201 Piece. Added last; the version must be live here.
collectionApp.post("/:id/pieces/:pid/items", async (c) => {
  const user = c.get("user").username;
  const libraryId = c.req.param("id");
  const piece = await writablePiece(user, libraryId, c.req.param("pid"));
  if (!piece) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const versionId = typeof body?.versionId === "string" ? body.versionId : "";
  const assetId = await liveVersion(user, libraryId, versionId);
  if (!assetId) return notFound(c);
  if (db().prepare("SELECT 1 FROM piece_items WHERE piece_id = ? AND version_id = ?").get(piece.id, versionId)) {
    return c.json({ error: "That version is already in this piece", code: "conflict" }, 409);
  }
  inTx(() => {
    const last = (db().prepare("SELECT COALESCE(MAX(position), 0) AS p FROM piece_items WHERE piece_id = ?").get(piece.id) as { p: number }).p;
    db()
      .prepare("INSERT INTO piece_items (id, piece_id, version_id, label, position) VALUES (?, ?, ?, ?, ?)")
      .run(`pci_${randomUUID().replace(/-/g, "").slice(0, 16)}`, piece.id, versionId, itemLabel(body?.label), last + 1);
    if (piece.collection_id && db().prepare("SELECT 1 FROM assets WHERE id = ?").get(assetId)) {
      db()
        .prepare(
          `INSERT OR IGNORE INTO collection_items (collection_id, asset_id, position, added_by)
           SELECT ?, ?, COALESCE(MAX(position), 0) + 1, ? FROM collection_items WHERE collection_id = ?`,
        )
        .run(piece.collection_id, assetId, user, piece.collection_id);
    }
  });
  if (isFinal(versionId)) void pushFinalCopy(versionId).catch(() => {});
  return c.json(pieceOf(piece), 201);
});

// PUT /api/library/:id/pieces/:pid/order { ids } → Piece: sets item positions atomically in one transaction.
// Ids from other pieces are ignored; items not named keep their relative order after the named ones.
collectionApp.put("/:id/pieces/:pid/order", async (c) => {
  const libraryId = c.req.param("id");
  const piece = await writablePiece(c.get("user").username, libraryId, c.req.param("pid"));
  if (!piece) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null;
  if (!Array.isArray(body?.ids) || !body.ids.every((x) => typeof x === "string")) {
    return c.json({ error: "ids are needed", code: "invalid" }, 400);
  }
  inTx(() => {
    const existing = (
      db().prepare("SELECT id FROM piece_items WHERE piece_id = ? ORDER BY position, id").all(piece.id) as { id: string }[]
    ).map((r) => r.id);
    const valid = new Set(existing);
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const id of body.ids as string[]) {
      if (valid.has(id) && !seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    for (const id of existing) {
      if (!seen.has(id)) ordered.push(id);
    }
    const set = db().prepare("UPDATE piece_items SET position = ? WHERE id = ? AND piece_id = ?");
    ordered.forEach((id, i) => set.run(i + 1, id, piece.id));
  });
  return c.json(pieceOf(piece));
});

// PATCH /api/library/:id/pieces/:pid/items/:iid { label?, position?, winner?, postDescription?, versionId? } → the piece.
// Setting winner clears the winner the piece had: one winner at most. A new versionId replaces the item's file and keeps
// its place, name, post description and postings; the old version stays in the library.
collectionApp.patch("/:id/pieces/:pid/items/:iid", async (c) => {
  const libraryId = c.req.param("id");
  const piece = await writablePiece(c.get("user").username, libraryId, c.req.param("pid"));
  const item = piece ? itemIn(piece.id, c.req.param("iid")) : undefined;
  if (!piece || !item) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const label = body?.label === undefined ? item.label : itemLabel(body.label);
  const position = typeof body?.position === "number" && Number.isFinite(body.position) ? body.position : item.position;
  const winner = typeof body?.winner === "boolean" ? body.winner : item.winner === 1;
  if (typeof body?.postDescription === "string" && body.postDescription.length > POST_LIMIT)
    return c.json({ error: "Keep the post description within " + POST_LIMIT + " characters.", code: "invalid" }, 400);
  const post =
    body?.postDescription === undefined
      ? item.post_description
      : typeof body.postDescription === "string" && body.postDescription.trim()
        ? body.postDescription
        : null;
  const versionId = typeof body?.versionId === "string" && body.versionId !== item.version_id ? body.versionId : null;
  if (versionId) {
    if (!(await liveVersion(c.get("user").username, libraryId, versionId))) return notFound(c);
    if (db().prepare("SELECT 1 FROM piece_items WHERE piece_id = ? AND version_id = ?").get(piece.id, versionId)) {
      return c.json({ error: "That version is already in this piece", code: "conflict" }, 409);
    }
  }
  inTx(() => {
    if (winner) db().prepare("UPDATE piece_items SET winner = 0 WHERE piece_id = ? AND winner = 1").run(piece.id);
    db()
      .prepare("UPDATE piece_items SET label = ?, position = ?, winner = ?, post_description = ? WHERE id = ?")
      .run(label, position, winner ? 1 : 0, post, item.id);
    if (versionId) db().prepare("UPDATE piece_items SET version_id = ?, external_ref = NULL WHERE id = ?").run(versionId, item.id);
  });
  if (body?.postDescription !== undefined && post !== item.post_description && piece.workshop_session) {
    emitEvent("finals.caption.changed", {
      sessionId: piece.workshop_session,
      docId: piece.workshop_doc ?? null,
      itemId: item.id,
      owner: c.get("user").username,
      text: post ?? "",
    });
  }
  if (versionId) {
    if (isFinal(versionId)) void pushFinalCopy(versionId).catch(() => {});
    if (item.version_id) void sweepPlayCopies([`library/${item.version_id}/`]).catch(() => {});
  }
  return c.json(pieceOf(piece));
});

// DELETE /api/library/:id/pieces/:pid/items/:iid → the piece; its postings go with it
collectionApp.delete("/:id/pieces/:pid/items/:iid", async (c) => {
  const libraryId = c.req.param("id");
  const piece = await writablePiece(c.get("user").username, libraryId, c.req.param("pid"));
  const item = piece ? itemIn(piece.id, c.req.param("iid")) : undefined;
  if (!piece || !item) return notFound(c);
  // the picked cover is a frame of this version: without the version, the cover goes back to automatic
  const next = piece.cover_version_id && piece.cover_version_id === item.version_id ? await dropCover(piece) : piece;
  db().prepare("DELETE FROM piece_items WHERE id = ?").run(item.id);
  if (item.version_id) void sweepPlayCopies([`library/${item.version_id}/`]).catch(() => {});
  return c.json(pieceOf(next));
});

/** A manual link can fill an earlier "posted, no link yet" row. A newly published Reel is a separate post. */
export function savePosting(itemId: string, platform: string, url: string | null, username: string, mode: "manual" | "published"): void {
  if (url && db().prepare("SELECT 1 FROM postings WHERE piece_item_id = ? AND url = ?").get(itemId, url)) return;
  const empty = mode === "manual" && url ? (db().prepare("SELECT id FROM postings WHERE piece_item_id = ? AND platform = ? AND url IS NULL ORDER BY id LIMIT 1").get(itemId, platform) as { id: number } | undefined) : undefined;
  if (empty) db().prepare("UPDATE postings SET url = ? WHERE id = ?").run(url, empty.id);
  else db().prepare("INSERT INTO postings (piece_item_id, platform, url, posted_at, created_by) VALUES (?, ?, ?, ?, ?)").run(itemId, platform, url, Date.now(), username);
}

// POST /api/library/:id/pieces/:pid/items/:iid/postings { platform, url? } → 201 Piece: one more place the item went
collectionApp.post("/:id/pieces/:pid/items/:iid/postings", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const piece = await writablePiece(user.username, libraryId, c.req.param("pid"));
  const item = piece ? itemIn(piece.id, c.req.param("iid")) : undefined;
  if (!piece || !item) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const platform = nameOf(body?.platform);
  if (!platform) return c.json({ error: "A platform is needed", code: "invalid" }, 400);
  const url = typeof body?.url === "string" && body.url.trim() ? body.url.trim().slice(0, 500) : null;
  if (url && !/^https?:\/\//.test(url)) return c.json({ error: "A posting link starts with http:// or https://", code: "invalid" }, 400);
  savePosting(item.id, platform, url, user.username, "manual");
  return c.json(pieceOf(piece), 201);
});

// GET /api/library/:id/pieces/:pid/post-hints?text= → { posts }: the account's own posts the piece most likely became
// (closest to `text`, its post description, then the newest), without the ones this library already links
collectionApp.get("/:id/pieces/:pid/post-hints", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const piece = await writablePiece(user.username, libraryId, c.req.param("pid"));
  if (!piece) return notFound(c);
  const taken = db()
    .prepare("SELECT o.url AS url FROM postings o JOIN piece_items i ON i.id = o.piece_item_id JOIN pieces p ON p.id = i.piece_id WHERE p.library_id = ? AND o.url IS NOT NULL")
    .all(libraryId) as { url: string }[];
  const workspace = await readWorkspace(await libraryWorkspaceId(db(), libraryId));
  const { suggestOwnPosts } = await import("../instagram");
  const posts = await suggestOwnPosts(user, (c.req.query("text") ?? "").slice(0, 2200), projectAccount(workspace), taken.map((t) => t.url));
  return c.json({ posts });
});

// DELETE /api/library/:id/pieces/:pid/items/:iid/postings/:n → the piece; takes out one posting by its id
collectionApp.delete("/:id/pieces/:pid/items/:iid/postings/:n", async (c) => {
  const libraryId = c.req.param("id");
  const piece = await writablePiece(c.get("user").username, libraryId, c.req.param("pid"));
  const item = piece ? itemIn(piece.id, c.req.param("iid")) : undefined;
  if (!piece || !item) return notFound(c);
  db().prepare("DELETE FROM postings WHERE piece_item_id = ? AND id = ?").run(item.id, Number(c.req.param("n")));
  return c.json(pieceOf(piece));
});

// GET /api/library/:id/pieces/:pid → one piece with the items the viewer may see, and `writable` (every item is theirs to
// change). A piece with items, none of them visible, is 404, as it is in the list.
collectionApp.get("/:id/pieces/:pid", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const viewer = await readerOf(user.username, libraryId);
  const row = viewer ? pieceIn(libraryId, c.req.param("pid")) : undefined;
  if (!viewer || !row) return notFound(c);
  const seen = await visiblePiece(viewer, row);
  if (!seen) return notFound(c);
  const waits = frameWaits(`cover:${row.id}`);
  return c.json({ ...seen, writable: !!(await writablePiece(user.username, libraryId, row.id)), ...(waits ? { coverWaits: waits } : {}) });
});

const EXT_OF: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/flac": ".flac",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

// GET /api/library/:id/pieces/:pid/zip → the versions the viewer may see, in drag order, as one ZIP of their source files
// (Save all). Visibility is the piece read's: a version the viewer may not see is left out, and a piece none of whose
// versions they may see is 404. Stored, not compressed, like the Workshop's ZIP.
collectionApp.get("/:id/pieces/:pid/zip", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const viewer = await readerOf(user.username, libraryId);
  const row = viewer ? pieceIn(libraryId, c.req.param("pid")) : undefined;
  if (!viewer || !row) return notFound(c);
  const seen = await visiblePiece(viewer, row);
  if (!seen) return notFound(c);
  // ?check: the page asks before it saves (src/lib/library.ts saveChecked), so a refusal is said there and never saved as
  // a file. It answers what the zip would hold, and nothing is copied or zipped for it
  const check = c.req.query("check") !== undefined;
  // a bucket's files come through the shared cache, which another request may evict mid-stream: the zip reads its own copies
  const scratch = check || libraryStore(libraryId).kind === "local" ? null : path.join(env.dataDir, "tmp", `zip-${randomUUID()}`);
  let streaming = false;
  try {
    if (scratch) await mkdir(scratch, { recursive: true });
    const files: { path: string; name: string }[] = [];
    let refused: Received | undefined;
    let leftOut = 0;
    for (const [n, item] of seen.items.entries()) {
      if (!item.versionId) continue; // an external ref has no file in this library
      const v = db()
        .prepare("SELECT v.source_key, v.source_path, v.mime, a.title, a.library_id FROM delivery_versions v JOIN delivery_items a ON a.id = v.asset_id WHERE v.id = ?")
        .get(item.versionId) as { source_key: string; source_path: string | null; mime: string | null; title: string; library_id: string } | undefined;
      if (!v) continue;
      // under Upload none the server gives no original (decision 6): the zip carries the others and names the refusal
      const gate = await mayServe({ id: v.library_id, versionId: item.versionId }, "original");
      if (!gate.ok) {
        refused ??= gate;
        leftOut++;
        continue;
      }
      // a file that is not here (kept on a computer, its drive away) is left out, never the whole zip's failure
      const src = await blobs.localCopy(v.source_key).catch(() => null);
      if (!src || !(await stat(src).catch(() => null))?.isFile()) {
        leftOut++;
        continue;
      }
      const ext = path.extname(v.source_path ?? "") || EXT_OF[v.mime ?? ""] || "";
      const named = (item.label || v.title).replace(/[^\w.-]+/g, "_").slice(0, 80);
      // a Review version's name already ends in its extension: never "cut.mp4.mp4"
      const base = (ext && named.toLowerCase().endsWith(ext.toLowerCase()) ? named.slice(0, -ext.length) : named) || "version";
      const file = scratch ? path.join(scratch, String(n)) : src;
      if (scratch) {
        // Pin cached file while copying into the ZIP's scratch dir so concurrent LRU eviction cannot unlink it
        await withPinnedCache(src, () => copyFile(src, file));
      }
      files.push({ path: file, name: `${String(n + 1).padStart(2, "0")}-${base}${ext}` });
    }
    // one refused version leaves the rest in the zip; only a zip with nothing in it answers the refusal
    if (!files.length) return refused && !refused.ok ? c.json(refused.body, refused.status) : c.json({ error: leftOut ? NOT_HERE : "No versions to save", code: "conflict" }, 409);
    if (check) return c.json({ files: files.length, leftOut });
    const zip = await storedZip(files);
    if (scratch) removeWhenDone(zip.body, scratch);
    streaming = true;
    const name = `${row.label.replace(/[^\w.-]+/g, "_").slice(0, 80) || "finals"}.zip`;
    return new Response(Readable.toWeb(zip.body) as never, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Length": String(zip.size),
        "Content-Disposition": `attachment; filename="${name}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e), code: "conflict" }, 409);
  } finally {
    if (scratch && !streaming) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
});

// POST /api/library/:id/pieces/:pid/cover { versionId, t? } → the piece. The frame at t seconds of one of its versions (a
// still is its own picture) becomes the cover on the Finals list, in place of the automatic one.
collectionApp.post("/:id/pieces/:pid/cover", async (c) => {
  const libraryId = c.req.param("id");
  const piece = await writablePiece(c.get("user").username, libraryId, c.req.param("pid"));
  if (!piece) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const versionId = typeof body?.versionId === "string" ? body.versionId : "";
  const t = body?.t === undefined ? 0 : body.t;
  if (typeof t !== "number" || !Number.isFinite(t) || t < 0) return c.json({ error: "A frame time is needed", code: "invalid" }, 400);
  // the version must be an item of this piece, live in the library; the proxy (playable) when there is one
  const v = db()
    .prepare(
      `SELECT v.source_key, v.mac_path, v.mac_device, a.kind, d.storage_key AS proxy FROM piece_items i
         JOIN delivery_versions v ON v.id = i.version_id
         JOIN delivery_items a ON a.id = v.asset_id
         LEFT JOIN delivery_files d ON d.version_id = v.id AND d.kind = 'proxy'
       WHERE i.piece_id = ? AND i.version_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`,
    )
    .get(piece.id, versionId) as { source_key: string; mac_path: string | null; mac_device: string | null; kind: AssetKind; proxy: string | null } | undefined;
  if (!v) return notFound(c);
  const dir = path.join(process.env.LIBRARY_SCRATCH_DIR || path.join(env.dataDir, "library", "scratch"));
  await mkdir(dir, { recursive: true });
  const out = path.join(dir, `cover-${randomUUID()}.jpg`);
  // the server's copy when it has one; else the computer that holds the original makes the frame
  const src = await blobs.localCopy(v.proxy ?? v.source_key).catch(() => undefined);
  const mac = !v.proxy && v.mac_path ? { paths: { src: v.mac_path }, device: v.mac_device ?? undefined } : {};
  try {
    const runFrame = async () =>
      frameAt(`cover:${piece.id}`, c.get("user").username, (await workspaceIdOf(db(), versionId)) ?? null, {
        files: { src }, ...mac, atMs: t * 1000, still: v.kind !== "video", vf: "scale=480:-2", q: 4, to: out, then: "finals-cover", data: { piece: piece.id, versionId },
      });
    const got = src ? await withPinnedCache(src, runFrame) : await runFrame();
    // it waits for a computer: the cover is set when the frame comes (whenFramed below)
    if ("wait" in got) return c.json({ ...pieceOf(piece), coverWaits: got.wait }, 202);
  } catch {
    await rm(out, { force: true });
    return c.json({ error: "There is no picture at that time", code: "invalid" }, 400);
  }
  const now = await writablePiece(c.get("user").username, libraryId, piece.id);
  return now ? c.json(pieceOf(now)) : notFound(c);
});

/** The picked frame, wherever it was made: stored as the piece's cover, the one before it removed. */
whenFramed("finals-cover", async (input: FrameInput) => {
  const { piece: id, versionId } = input.data as { piece: string; versionId: string };
  try {
    const piece = db().prepare("SELECT * FROM pieces WHERE id = ?").get(id) as PieceRow | undefined;
    if (!piece) return;
    const stamp = Date.now();
    const key = `libraries/${piece.library_id}/pieces/${piece.id}/cover-${stamp}.jpg`;
    await blobs.put(key, input.to, { contentType: "image/jpeg" });
    db().prepare("UPDATE pieces SET cover_key = ?, cover_version_id = ?, cover_at = ? WHERE id = ?").run(key, versionId, stamp, piece.id);
    if (piece.cover_key) await blobs.delete(piece.cover_key).catch(() => {});
  } finally {
    await rm(input.to, { force: true });
  }
});

// DELETE /api/library/:id/pieces/:pid/cover → the piece, back to the automatic cover
collectionApp.delete("/:id/pieces/:pid/cover", async (c) => {
  const piece = await writablePiece(c.get("user").username, c.req.param("id"), c.req.param("pid"));
  if (!piece) return notFound(c);
  return c.json(pieceOf(await dropCover(piece)));
});

// GET /api/library/:id/pieces/:pid/cover → the picked frame. It is footage, so the version it came from decides who sees it
// (a trashed version has no cover); the stamp in the URL makes a new pick a new address.
collectionApp.get("/:id/pieces/:pid/cover", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const viewer = await readerOf(user.username, libraryId);
  const row = viewer ? pieceIn(libraryId, c.req.param("pid")) : undefined;
  if (!viewer || !row?.cover_key || !row.cover_version_id) return notFound(c);
  const v = db()
    .prepare("SELECT a.id AS asset_id FROM delivery_versions v JOIN delivery_items a ON a.id = v.asset_id WHERE v.id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL")
    .get(row.cover_version_id) as { asset_id: string } | undefined;
  if (!v || !(await canSee(viewer, assetRef(libraryId, v.asset_id, row.cover_version_id)))) return notFound(c);
  return serveBlob(c, row.cover_key, "image/jpeg");
});
