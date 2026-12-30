import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import type { AuthVars } from "../auth";
import { hostsOriginals, hostsProxies } from "../../contracts/library";
import type { LibrarySource, LibraryViewer } from "../../contracts/library-source";
import { derivedMove, joinRoot, PLACES_MAX, rootKey, type GoneAnswer, type GoneVersion, type PathMove, type PlaceMove, type PlaceOn, type PlacesAnswer, type PlacesReportAnswer, type RootLabel, type VersionPlaces } from "../../contracts/places";
import type { Device } from "../../contracts/providers";
import type { Disk, StorageFolder } from "../../contracts/storage";
import { deviceOf, isOnline, listDevices } from "../lib/devices";
import { serverKind } from "../lib/env";
import { hostPath, inside, rootAt } from "../lib/storage";
import { SERVER_PROXY_SQL, STORED_ORIGINAL_SQL } from "./availability";
import { libraryChanged } from "./access";
import { blobs, libraryDb, proxiesInCloud } from "./db";
import { enqueueJob, prepareFirst } from "./jobs";
import { keyGap, needsProxy, SPARSE_S, type Keyed } from "./media/proxy";
import { mayServe, uploadFor } from "./upload-gate";
import type { ProbeSummary } from "./media/probe";
import { mergeSamePath } from "./place-rows";
import { readerOf } from "./reader";
import { externalCanSee, externalRefById } from "./refs";
import { assetRef, canSee, sourceById } from "./sources";
import { isId } from "../lib/ids";

/**
 * Here or away (contracts/places.ts): where each computer reads a version's original. The version keeps its root and root
 * path (the same for everybody); version_places keeps each computer's own last word (read there, or gone). The server
 * lists the paths to try on a computer; the computer that reads the disk says what is there (POST …/places).
 */

export const placesApp = new Hono<{ Variables: AuthVars }>();

/** What placesFor needs of a version. */
export interface PlaceVersion {
  root: string | null;
  root_rel: string | null;
  mac_path: string | null;
  mac_device: string | null;
  from_path?: string | null;
  from_device?: string | null;
}

/**
 * The paths computer `c` tries for a version, best first: its own place (`own`, not gone), the root path on each of its
 * disks with the version's root (not away), the Settings → Folders translation of the origin path, and the origin path on
 * the origin computer. Empty when it has no way: its root is away or not connected there, or not known.
 */
export function placesFor(v: PlaceVersion, c: { id: string; disks?: Disk[] }, own?: string | null, folders: StorageFolder[] = []): string[] {
  const tries = own ? [own] : [];
  if (v.root && v.root_rel !== null) for (const d of c.disks ?? []) if (!d.away && rootKey(d) === v.root) tries.push(joinRoot(d.path, v.root_rel));
  for (const [p, dev] of [[v.mac_path, v.mac_device], [v.from_path ?? null, v.from_device ?? null]] as const) {
    if (!p) continue;
    const there = (dev && hostPath(p, folders, c.id, dev)) || hostPath(p, folders, c.id);
    if (there) tries.push(there);
    if (dev === c.id) tries.push(p);
  }
  return [...new Set(tries)];
}

const disksOf = (device: string): Disk[] => deviceOf(device)?.report?.machine?.disks ?? [];

/** The roots computer `device` has connected now (its last report; a share away is not). */
export const rootsOn = (device: string): string[] => disksOf(device).flatMap((d) => (d.away ? [] : (rootKey(d) ?? [])));

/**
 * Computer `?`'s own place for version `v` (version_places, whereis.ts): the path of its best original row that is not gone
 * (verified, then found, then not checked yet). A row not checked yet is still the path to try: "unknown there", never missing.
 */
export const OWN = `(SELECT op.path FROM version_places op WHERE op.version_id = v.id AND op.device = ? AND op.kind = 'original' AND op.state <> 'gone'
  ORDER BY CASE op.state WHEN 'verified' THEN 0 WHEN 'found' THEN 1 ELSE 2 END, op.checked_at DESC LIMIT 1)`;

/** The requested versions whose proxy is in computer `device`'s cache. */
export const cachedOn = (device: string, ids: string[]): string[] =>
  (libraryDb()
    .prepare("SELECT version_id FROM version_places WHERE device = ? AND kind = 'proxy' AND state IN ('verified','found') AND version_id IN (SELECT value FROM json_each(?))")
    .all(device, JSON.stringify(ids)) as { version_id: string }[]).map((r) => r.version_id);

/** The computer a connected editor is working on. Never use it as authorization. */
export const editingComputer = new AsyncLocalStorage<string>();

const disconnected = (file: string, disks?: Disk[]) =>
  disks?.some(d => d.away && inside(file, d.path) !== null);

function originalLocations(versionId: string, owner: string) {
  const rows = libraryDb()
    .prepare(
      `SELECT device, path, state FROM version_places WHERE version_id = ? AND kind = 'original' AND state <> 'gone'
       ORDER BY CASE state WHEN 'verified' THEN 0 WHEN 'found' THEN 1 ELSE 2 END, checked_at DESC, device, path`,
    )
    .all(versionId) as { device: string; path: string; state: "verified" | "found" | "unchecked" }[];
  return rows.flatMap(r => {
    const computer = deviceOf(r.device);
    if (!computer || computer.owner !== owner) return [];
    const state = disconnected(r.path, computer.report?.machine?.disks) ? "unchecked" as const : r.state;
    return [{ ...r, state, computer: computer.name }];
  });
}

/** Older clients do not identify their computer, so give the best named place.
 * A client that does identify itself only gets a local path for that computer. */
export function editingLocations(versionId: string, owner: string) {
  const locations = originalLocations(versionId, owner);
  const id = editingComputer.getStore();
  const confirmed = locations.filter(r => r.state !== "unchecked");
  const local = id ? confirmed.find(r => r.device === id) : confirmed.find(r => isOnline(r.device)) ?? confirmed[0];
  return { local, locations };
}

export function heldOn(versionId: string, owner: string): { device: string; path: string } | undefined {
  const hit = originalLocations(versionId, owner)[0];
  return hit && { device: hit.device, path: hit.path };
}

/**
 * A work claim's cache list (api/work/routes.ts) as computer `device`'s proxy places: one 'proxy' row per version it holds,
 * the rows of versions it no longer lists removed. Versions the server does not know are skipped.
 */
export function noteProxyCache(device: string, versions: string[], now = Date.now()): void {
  const d = libraryDb();
  const ids = JSON.stringify([...new Set(versions)]);
  d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare("DELETE FROM version_places WHERE device = ? AND kind = 'proxy' AND source = 'work-claim' AND version_id NOT IN (SELECT value FROM json_each(?))").run(device, ids);
    d.prepare(
      `INSERT INTO version_places (version_id, device, kind, folder_id, path, state, source, confirmed_at, checked_at)
       SELECT id, ?, 'proxy', '', '', 'verified', 'work-claim', ?, ? FROM asset_versions WHERE id IN (SELECT value FROM json_each(?))
       ON CONFLICT (version_id, device, kind, folder_id) DO UPDATE SET state = 'verified', checked_at = excluded.checked_at`,
    ).run(device, now, now, ids);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}

/** The paths `host` tries for version row `r` (reach.ts fileFor: its first is where a step reads the file there). */
export function triesOn(r: { id: string; mac_path: string | null; mac_device: string | null }, host: string, folders: StorageFolder[]): string[] {
  const rows = libraryDb().prepare(
    `SELECT v.root, v.root_rel, v.from_path, v.from_device, p.path, p.state FROM asset_versions v
     LEFT JOIN version_places p ON p.version_id = v.id AND p.device = ? AND p.kind = 'original'
     WHERE v.id = ? ORDER BY CASE p.state WHEN 'verified' THEN 0 WHEN 'found' THEN 1 ELSE 2 END, p.checked_at DESC`,
  ).all(host, r.id) as unknown as (PlaceVersion & { path: string | null; state: string | null })[];
  const disks = disksOf(host);
  const v = rows[0];
  const known = rows.flatMap(row => row.path && row.state !== "gone" ? [row.path] : []);
  const missing = new Set(rows.filter(row => row.state === "gone").map(row => row.path));
  // A folder mapping must not resurrect a file a scan found missing at that path.
  // Files indexed before the first disk report may have only an origin path.
  const origin = !v?.root && r.mac_path && r.mac_device ? rootAt(r.mac_path, disksOf(r.mac_device)) : undefined;
  const mapped = placesFor({
    root: v?.root ?? origin?.key ?? null,
    root_rel: v?.root_rel ?? origin?.rel ?? null,
    from_path: v?.from_path,
    from_device: v?.from_device,
    mac_path: r.mac_path,
    mac_device: r.mac_device,
  }, { id: host, disks }, null, folders);
  return [...new Set([...known, ...mapped])].filter(p => !disconnected(p, disks) && (!missing.has(p) || known.includes(p)));
}

/** A root as people read it: from a disk that has it (the asker's, then the origin computer's), else from a share's key. */
function labelOf(key: string, ...lists: Disk[][]): RootLabel {
  const d = lists.flat().find((x) => rootKey(x) === key);
  if (d) return { key, name: d.share?.replace(/^\/+|\/+$/g, "") || d.name, ...(d.server ? { server: d.server } : {}) };
  const m = /^[a-z]+:\/\/([^/]+)\/(.+)$/.exec(key);
  return m ? { key, name: m[2]!, server: m[1]! } : { key, name: "Disk" };
}

/** The account's computers' folders (reach.ts foldersOf), loaded when asked: a static import would close a loop (reach → work → library worker → here). */
const foldersOf = async (owner: string): Promise<StorageFolder[]> => (await import("../editor/reach")).foldersOf(owner);

/**
 * The folder states the place rows of `versionIds` point at (whereis.ts whereIsMany's folderStateOf): each row's folder,
 * from its computer's owner's Settings → Folders (StorageFolder.folderState, written from that computer's reports). "ok"
 * and a folder not known read as nothing to say.
 */
export async function folderStatesFor(versionIds: string[]): Promise<(device: string, folder: string) => PlaceOn["folderState"]> {
  const devices = libraryDb()
    .prepare("SELECT DISTINCT device FROM version_places WHERE folder_id <> '' AND version_id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(versionIds)) as { device: string }[];
  const owners = [...new Set(devices.flatMap((r) => deviceOf(r.device)?.owner ?? []))];
  const states = new Map<string, PlaceOn["folderState"]>();
  for (const owner of owners) for (const f of await foldersOf(owner)) if (f.folderState && f.folderState !== "ok") states.set(f.id, f.folderState);
  return (_device, folder) => states.get(folder);
}

type Row = PlaceVersion & { id: string; asset_id: string; bytes: number; quick: string | null; own: string | null; gone_path: string | null; title: string };

/** The library's versions among `ids`, out of the trash, each with `device`'s place; only the ones `viewer` may see. */
async function versionsOf(libraryId: string, viewer: LibraryViewer, device: string, ids: string[]): Promise<Row[]> {
  // CROSS JOIN keeps SQLite on the requested version IDs first. Preserve the old asset scan order for proxy queues.
  const rows = libraryDb()
    .prepare(
      `SELECT v.id, v.asset_id, v.bytes, v.quick, v.root, v.root_rel, v.mac_path, v.mac_device, v.from_path, v.from_device, a.title, ${OWN} AS own,
         (SELECT gp.path FROM version_places gp WHERE gp.version_id = v.id AND gp.device = ? AND gp.kind = 'original' AND gp.state = 'gone' ORDER BY gp.gone_at DESC LIMIT 1) AS gone_path
       FROM asset_versions v CROSS JOIN assets a ON a.id = v.asset_id
       WHERE a.library_id = ? AND a.trashed_at IS NULL AND v.id IN (SELECT value FROM json_each(?))
       ORDER BY a.created_at DESC, a.rowid, v.n`,
    )
    .all(device, device, libraryId, JSON.stringify(ids)) as unknown as Row[];
  const out: Row[] = [];
  for (const r of rows) if (await canSee(viewer, assetRef(libraryId, r.asset_id, r.id))) out.push(r);
  return out;
}

const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
const dir = (p: string) => p.slice(0, Math.max(0, p.length - base(p).length - 1));
/** The folder change from `a` to `b` (derivedMove); a file that moved at the top, or was renamed, as its own line. */
const moveOf = (a: string, b: string): PathMove => derivedMove(a, b) ?? (base(a) === base(b) ? { from: dir(a), to: dir(b) } : { from: a, to: b });

/**
 * What computer `c` (the caller's) read: each confirmed file becomes its place, and the version learns from it. A file at
 * a path the server did not list for that computer is taken only with a fingerprint equal to the version's; one with
 * another fingerprint is another file. Verified that way: a version with no root gets the one the file is on, and a file
 * at a new root path on its own root moved there for everybody (a move, logged). Otherwise a copy found on another disk
 * is that computer's alone (logged as found). Only the library's owner moves a clip for everybody (changing what is
 * there stays with libraryRole, access.ts): a member's verified move is that member's own place, logged as found. The
 * origin computer's place is the version's mac_path too.
 */
export async function confirmPlaces(
  libraryId: string,
  viewer: LibraryViewer,
  c: Pick<Device, "id" | "owner"> & { disks?: Disk[] },
  confirmed: { versionId: string; path: string; quick?: string }[],
  gone: string[] = [],
  now = Date.now(),
): Promise<PlacesReportAnswer> {
  const d = libraryDb();
  const disks = c.disks ?? disksOf(c.id);
  const folders = confirmed.length || gone.length ? await foldersOf(c.owner) : [];
  const rows = new Map((await versionsOf(libraryId, viewer, c.id, [...confirmed.map((x) => x.versionId), ...gone])).map((r) => [r.id, r]));
  const answer: PlacesReportAnswer = { confirmed: [], refused: [] };
  const moves = new Map<string, Omit<PlaceMove, "at"> & { device: string }>();
  const log = (kind: PlaceMove["kind"], m: PathMove, root: RootLabel, device: string) => {
    const k = JSON.stringify([kind, device, root.key, m.from, m.to]);
    const had = moves.get(k);
    moves.set(k, { kind, ...m, root, device, count: (had?.count ?? 0) + 1 });
  };
  let changed = false;
  const shared = viewer.role === "owner";
  for (const x of confirmed) {
    const v = rows.get(x.versionId);
    const tries = v ? placesFor(v, { id: c.id, disks }, v.own, folders) : [];
    // the paths compared as text in NFC (a Mac may have sent one in NFD); x.path is NFC already (the route)
    const listed = [...tries, v?.own ?? ""].some((t) => t.normalize("NFC") === x.path);
    const verified = !!v?.quick && x.quick === v.quick;
    if (!v || (x.quick && v.quick && x.quick !== v.quick) || (!listed && !verified)) {
      answer.refused.push(x.versionId);
      continue;
    }
    d.prepare(
      `INSERT INTO version_places (version_id, device, path, confirmed_at, checked_at, state, source, quick, verified_at) VALUES (?, ?, ?, ?, ?, ?, 'locate', ?, ?)
       ON CONFLICT (version_id, device, kind, folder_id) DO UPDATE SET path = excluded.path, confirmed_at = excluded.confirmed_at, checked_at = excluded.checked_at, gone_at = NULL,
         state = CASE WHEN excluded.state = 'found' AND version_places.state = 'verified' AND version_places.path = excluded.path THEN 'verified' ELSE excluded.state END,
         quick = COALESCE(excluded.quick, quick), verified_at = COALESCE(excluded.verified_at, verified_at)`,
    ).run(v.id, c.id, x.path, now, now, verified ? "verified" : "found", x.quick ?? null, verified ? now : null);
    // the scan's row for this file (in its folder) and this one are one place: "found" never downgrades its "verified"
    mergeSamePath(v.id, c.id);
    answer.confirmed.push(v.id);
    // its own recorded try read: the fingerprint it never had
    if (x.quick && !v.quick) d.prepare("UPDATE asset_versions SET quick = ? WHERE id = ? AND (quick IS NULL OR quick = '')").run(x.quick, v.id);
    if (v.mac_device === c.id && v.mac_path?.normalize("NFC") !== x.path) {
      d.prepare("UPDATE asset_versions SET mac_path = ? WHERE id = ?").run(x.path, v.id);
      changed = true;
    }
    const at = rootAt(x.path, disks);
    const onRoot = !!at && at.key === v.root;
    if (at && !v.root && (verified || listed)) {
      d.prepare("UPDATE asset_versions SET root = ?, root_rel = ?, root_tried_report = NULL WHERE id = ? AND root IS NULL").run(at.key, at.rel, v.id);
    } else if (shared && at && onRoot && verified && at.rel !== v.root_rel?.normalize("NFC")) {
      // moved on its own root: the same for every computer
      d.prepare("UPDATE asset_versions SET root_rel = ? WHERE id = ?").run(at.rel, v.id);
      if (v.root_rel !== null) log("moved", moveOf(v.root_rel, at.rel), labelOf(at.key, disks, disksOf(v.mac_device ?? "")), "");
      changed = true;
    } else if (!listed && (!onRoot || !shared)) {
      // a copy somewhere else, this computer's alone: from where it looked before, else where it was indexed
      const was = v.own ?? tries[0] ?? v.mac_path;
      if (was) log("found", moveOf(was, x.path), at ? labelOf(at.key, disks) : { key: "", name: base(dir(x.path)) || x.path }, c.id);
    }
  }
  for (const id of gone) {
    const v = rows.get(id);
    const was = v && (v.own ?? placesFor(v, { id: c.id, disks }, null, folders)[0]);
    if (!v || !was) continue;
    d.prepare(
      `INSERT INTO version_places (version_id, device, path, confirmed_at, gone_at, checked_at, state, source) VALUES (?, ?, ?, ?, ?, ?, 'gone', 'locate')
       ON CONFLICT (version_id, device, kind, folder_id) DO UPDATE SET gone_at = excluded.gone_at, checked_at = excluded.checked_at, state = 'gone'`,
    ).run(v.id, c.id, was, now, now, now);
    mergeSamePath(v.id, c.id);
  }
  for (const m of moves.values()) {
    d.prepare(
      `INSERT INTO library_moves (library_id, kind, device, root_key, root, from_prefix, to_prefix, count, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (library_id, kind, device, root_key, from_prefix, to_prefix) DO UPDATE SET count = count + excluded.count, at = excluded.at`,
    ).run(libraryId, m.kind, m.device, m.root?.key ?? "", JSON.stringify(m.root), m.from, m.to, m.count, now);
  }
  if (moves.size) {
    d.prepare("DELETE FROM library_moves WHERE library_id = ? AND rowid NOT IN (SELECT rowid FROM library_moves WHERE library_id = ? ORDER BY at DESC, rowid DESC LIMIT 50)").run(libraryId, libraryId);
  }
  if (changed || moves.size) libraryChanged(libraryId);
  return answer;
}

const BACKFILL_BATCH = 500;

/**
 * Deterministic stamp of the disk report used to resolve roots for `(device, owner)`: changes whenever the
 * device's reported disks change (or an uploader's network disks change when `device` is null),
 * so unresolved versions are skipped across identical heartbeats and automatically retried when disks change.
 */
function reportStateFor(device: string | null, owner: string): { stamp: string; disks: Disk[] } {
  if (device) {
    const dev = deviceOf(device);
    const disks = dev?.report?.machine?.disks ?? [];
    const sig = JSON.stringify({
      device,
      disks: disks.map((k) => [k.path, k.uuid ?? "", k.fs ?? "", k.server ?? "", k.share ?? "", !!k.away, !!k.network]),
    });
    return { stamp: `d:${createHash("sha256").update(sig).digest("hex").slice(0, 16)}`, disks };
  }
  const devs = listDevices((x) => x.owner === owner).sort((a, b) => a.id.localeCompare(b.id));
  const disks = devs.flatMap((x) => (x.report?.machine?.disks ?? []).filter((k) => k.network));
  const sig = JSON.stringify(
    devs.map((x) => [
      x.id,
      (x.report?.machine?.disks ?? [])
        .filter((k) => k.network)
        .map((k) => [k.path, k.uuid ?? "", k.fs ?? "", k.server ?? "", k.share ?? "", !!k.away]),
    ]),
  );
  return { stamp: `o:${createHash("sha256").update(sig).digest("hex").slice(0, 16)}`, disks };
}

/**
 * Lazily, while the library's files lane is idle (worker.ts): versions indexed on a computer, or uploaded from one, with no
 * root yet get the one their origin computer's last reported disks put them on, so every computer that has the same share
 * connected finds the file there by itself (no folder to add first). An upload whose computer was not named takes the
 * root from its uploader's computers that hold that path. At most 500 untried versions a turn; versions that remain
 * unresolved are tagged with `root_tried_report` so they are not re-read on subsequent rounds until a newer report arrives.
 * True when it set any.
 */
export function backfillRoots(): boolean {
  const d = libraryDb();
  // Read only distinct (device, owner, tried_stamp) groups from unrooted rows; skip groups already tried for the current report.
  const groups = d
    .prepare(
      `SELECT DISTINCT COALESCE(mac_device, from_device) AS device, created_by, root_tried_report
       FROM asset_versions
       WHERE root IS NULL AND COALESCE(mac_path, from_path) IS NOT NULL`,
    )
    .all() as { device: string | null; created_by: string; root_tried_report: string | null }[];

  const todo = new Map<string, { device: string | null; owner: string; stamp: string; disks: Disk[] }>();
  for (const g of groups) {
    const key = `${g.device ?? ""}\0${g.created_by}`;
    if (todo.has(key)) continue;
    const state = reportStateFor(g.device, g.created_by);
    if (g.root_tried_report !== state.stamp) {
      todo.set(key, { device: g.device, owner: g.created_by, ...state });
    }
  }
  if (!todo.size) return false;

  const setRoot = d.prepare("UPDATE asset_versions SET root = ?, root_rel = ?, root_tried_report = NULL WHERE id = ? AND root IS NULL");
  const markTried = d.prepare("UPDATE asset_versions SET root_tried_report = ? WHERE id = ? AND root IS NULL");
  let remaining = BACKFILL_BATCH;
  let n = 0;

  d.exec("SAVEPOINT backfill_roots");
  try {
    for (const g of todo.values()) {
      if (remaining <= 0) break;
      const rows = d
        .prepare(
          `SELECT id, COALESCE(mac_path, from_path) AS path FROM asset_versions
           WHERE root IS NULL
             AND COALESCE(mac_path, from_path) IS NOT NULL
             AND COALESCE(mac_device, from_device) IS ?
             AND created_by = ?
             AND root_tried_report IS NOT ?
           ORDER BY rowid
           LIMIT ?`,
        )
        .all(g.device, g.owner, g.stamp, remaining) as { id: string; path: string }[];
      for (const r of rows) {
        const at = rootAt(r.path, g.disks);
        if (at) n += Number(setRoot.run(at.key, at.rel, r.id).changes);
        else markTried.run(g.stamp, r.id);
      }
      remaining -= rows.length;
    }
    d.exec("RELEASE SAVEPOINT backfill_roots");
  } catch (e) {
    d.exec("ROLLBACK TO SAVEPOINT backfill_roots");
    d.exec("RELEASE SAVEPOINT backfill_roots");
    throw e;
  }
  return n > 0;
}

const isPath = (p: unknown): p is string =>
  typeof p === "string" && p.length <= 2048 && (p.startsWith("/") || /^[A-Za-z]:\\|^\\\\/.test(p)) && !p.split(/[\\/]/).includes("..") && !p.includes("\0");

/** The library and the caller's own computer the request names, or the answer to give. */
async function asked(user: { username: string }, libraryId: string, device: unknown) {
  const viewer = await readerOf(user.username, libraryId);
  if (!viewer) return { error: { error: "Not found", code: "not_found" }, status: 404 as const };
  const dev = isId(device) ? deviceOf(device) : undefined;
  if (!dev || dev.owner !== user.username) return { error: { error: "Not your computer", code: "forbidden" }, status: 403 as const };
  return { libraryId, viewer, dev };
}

/** GET /api/library/:id/places?device&versions=a,b → PlacesAnswer: the paths that computer tries for each version. */
placesApp.get("/:id/places", async (c) => {
  const a = await asked(c.get("user"), c.req.param("id"), c.req.query("device"));
  if ("error" in a) return c.json(a.error, a.status);
  const ids = (c.req.query("versions") ?? "").split(",").filter(isId);
  if (ids.length > PLACES_MAX) return c.json({ error: `At most ${PLACES_MAX} versions`, code: "invalid" }, 400);
  const disks = a.dev.report?.machine?.disks ?? [];
  const folders = await foldersOf(a.dev.owner);
  const cached = new Set(cachedOn(a.dev.id, ids));
  const proxies = new Map(
    (libraryDb()
      .prepare("SELECT v.id, v.source_key, v.bytes, d.bytes AS proxy FROM asset_versions v LEFT JOIN derivatives d ON d.version_id = v.id AND d.kind = 'proxy' AND d.storage_key IS NOT NULL WHERE v.id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(ids)) as { id: string; source_key: string; bytes: number; proxy: number | null }[]).map((r) => [r.id, r]),
  );
  const out: PlacesAnswer = { versions: {} };
  for (const v of await versionsOf(a.libraryId, a.viewer, a.dev.id, ids)) {
    const p = proxies.get(v.id)!;
    // what /play serves when the original is not here (routes.ts mediaFile): the proxy, else a stored original
    const play = p.proxy ?? (v.mac_path || p.source_key.startsWith("mac:") ? null : p.bytes);
    const answer: VersionPlaces = {
      tries: placesFor(v, { id: a.dev.id, disks }, v.own, folders),
      bytes: v.bytes,
      quick: v.quick || null,
      proxy: play === null ? null : { bytes: play },
      ...(v.root ? { root: labelOf(v.root, disks, disksOf(v.mac_device ?? "")) } : {}),
      ...(cached.has(v.id) ? { cached: true as const } : {}),
    };
    out.versions[v.id] = answer;
  }
  // Review outputs live outside asset_versions. Look up the same version and cache
  // address as the Review player, including the creation time after stack moves.
  const outputs = libraryDb().prepare(
    `SELECT v.id, v.asset_id, v.n, v.created_at, v.bytes, v.sha256, f.bytes AS proxy
     FROM output_versions v JOIN outputs o ON o.id = v.asset_id
     LEFT JOIN output_files f ON f.version_id = v.id AND f.kind = 'proxy' AND f.storage_key IS NOT NULL
     WHERE v.id IN (SELECT value FROM json_each(?)) AND o.library_id = ? AND o.trashed_at IS NULL
       AND o.has_review = 1 AND v.state = 'ready'`,
  ).all(JSON.stringify(ids), a.libraryId) as { id: string; asset_id: string; n: number; created_at: number; bytes: number; sha256: string; proxy: number | null }[];
  for (const v of outputs) {
    if (!(await canSee(a.viewer, assetRef(a.libraryId, v.asset_id, v.id)))) continue;
    const bytes = v.proxy ?? v.bytes;
    const target = `/api/review/assets/${v.asset_id}/v/${v.n}/play?c=${v.created_at}`;
    out.versions[v.id] = {
      tries: [], bytes: v.bytes, quick: null, proxy: { bytes },
      review: { target, bytes, ...(!v.proxy && v.sha256 ? { sha256: v.sha256 } : {}) },
    };
  }
  Object.assign(out.versions, await sourcePlaces(a.libraryId, a.viewer, c.req.raw, ids));
  return c.json(out);
});

/**
 * The ids among `ids` that are a source's items (ext_ refs the viewer may see): the paths to try come from the source
 * itself (LibrarySource.places), checked as the routes check a computer's paths. Nothing is kept here: a computer's
 * report on one of them is refused (versionsOf finds no version).
 */
async function sourcePlaces(libraryId: string, viewer: LibraryViewer, req: Request, ids: string[]): Promise<Record<string, VersionPlaces>> {
  const asked = new Map<LibrarySource, Map<string, string>>();
  for (const id of ids) {
    const ref = id.startsWith("ext_") ? externalRefById(id) : null;
    const source = ref ? sourceById(ref.source) : undefined;
    if (!ref || !source?.places || !(await externalCanSee(viewer, ref, libraryId))) continue;
    asked.set(source, (asked.get(source) ?? new Map<string, string>()).set(ref.externalId, ref.id));
  }
  const out: Record<string, VersionPlaces> = {};
  for (const [source, refs] of asked) {
    const got = await source.places!(viewer, req, [...refs.keys()]).catch(() => ({}));
    for (const [ext, p] of Object.entries(got)) {
      const id = refs.get(ext);
      if (id && Array.isArray(p?.tries) && p.tries.every(isPath) && Number.isSafeInteger(p.bytes) && p.bytes > 0)
        out[id] = { tries: p.tries, bytes: p.bytes, quick: null, proxy: null };
    }
  }
  return out;
}

/** POST /api/library/:id/places PlacesReport → PlacesReportAnswer (confirmPlaces). At most PLACES_MAX of each list. */
placesApp.post("/:id/places", async (c) => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const a = await asked(c.get("user"), c.req.param("id"), b.device);
  if ("error" in a) return c.json(a.error, a.status);
  const confirmed = Array.isArray(b.confirmed) ? (b.confirmed as Record<string, unknown>[]) : [];
  const gone = Array.isArray(b.gone) ? b.gone : [];
  if (confirmed.length > PLACES_MAX || gone.length > PLACES_MAX) return c.json({ error: `At most ${PLACES_MAX} versions`, code: "invalid" }, 400);
  if (!gone.every(isId) || !confirmed.every((x) => x && isId(x.versionId) && isPath(x.path) && (x.quick === undefined || (typeof x.quick === "string" && /^[0-9a-f]{64}$/.test(x.quick)))))
    return c.json({ error: "Invalid entry", code: "invalid" }, 400);
  // a file in a folder a Media folder leaves out is no place of a clip (report.ts mediaForLibrary: the person's and the owner's lists)
  const out = await (await import("./report")).leftOutFor(c.get("user").username, a.libraryId, a.dev.id);
  const list = confirmed
    .map((x) => ({ versionId: x.versionId as string, path: (x.path as string).normalize("NFC"), ...(x.quick ? { quick: x.quick as string } : {}) }))
    .filter((x) => !out(x.path));
  return c.json(await confirmPlaces(a.libraryId, a.viewer, a.dev, list, gone));
});

const GONE_AWAY_DEFAULT_LIMIT = 20_000;

function parseGoneCursor(raw: string | undefined): { createdAt: number; id: string } | null {
  if (!raw) return null;
  const i = raw.lastIndexOf(":");
  if (i <= 0 || i >= raw.length - 1) return null;
  const createdAt = Number(raw.slice(0, i));
  const id = raw.slice(i + 1);
  return Number.isFinite(createdAt) && id ? { createdAt, id } : null;
}

/**
 * GET /api/library/:id/places/gone?device[&away=1][&cursor=<created_at:id>][&limit=<n>] → GoneAnswer:
 * what that computer last found gone, with a fingerprint to search by; `away=1` (Find missing files pressed) also lists
 * clips whose root isn't connected there (keyset-paginated over `(created_at DESC, id DESC)` with optional `next` cursor).
 */
placesApp.get("/:id/places/gone", async (c) => {
  const a = await asked(c.get("user"), c.req.param("id"), c.req.query("device"));
  if ("error" in a) return c.json(a.error, a.status);
  const cursorRaw = c.req.query("cursor");
  const cursor = cursorRaw ? parseGoneCursor(cursorRaw) : null;
  if (cursorRaw && !cursor) return c.json({ error: "Invalid cursor", code: "invalid" }, 400);
  const limitRaw = c.req.query("limit");
  const parsedLimit = limitRaw !== undefined && limitRaw.trim() !== "" ? Number(limitRaw) : GONE_AWAY_DEFAULT_LIMIT;
  const limit = Number.isFinite(parsedLimit) ? Math.min(GONE_AWAY_DEFAULT_LIMIT, Math.max(1, Math.floor(parsedLimit))) : GONE_AWAY_DEFAULT_LIMIT;

  const d = libraryDb();
  const ids = cursor
    ? []
    : (
        d
          .prepare(
            `SELECT DISTINCT p.version_id AS id FROM version_places p JOIN asset_versions v ON v.id = p.version_id JOIN assets a ON a.id = v.asset_id
             WHERE p.device = ? AND p.kind = 'original' AND p.state = 'gone' AND a.library_id = ? AND v.quick IS NOT NULL AND v.quick != ''`,
          )
          .all(a.dev.id, a.libraryId) as { id: string }[]
      ).map((r) => r.id);

  let awayIds: string[] = [];
  let next: string | undefined;
  if (c.req.query("away") === "1") {
    const cursorSql = cursor ? " AND (v.created_at < ? OR (v.created_at = ? AND v.id < ?))" : "";
    const cursorParams = cursor ? [cursor.createdAt, cursor.createdAt, cursor.id] : [];
    const awayRows = d
      .prepare(
        `SELECT v.id, v.created_at FROM asset_versions v JOIN assets a ON a.id = v.asset_id
         WHERE a.library_id = ? AND a.trashed_at IS NULL AND v.root IS NOT NULL AND v.root NOT IN (SELECT value FROM json_each(?))
           AND v.quick IS NOT NULL AND v.quick != ''
           AND NOT EXISTS (SELECT 1 FROM version_places p WHERE p.version_id = v.id AND p.device = ? AND p.kind = 'original' AND p.state = 'gone')${cursorSql}
         ORDER BY v.created_at DESC, v.id DESC LIMIT ?`,
      )
      .all(a.libraryId, JSON.stringify(rootsOn(a.dev.id)), a.dev.id, ...cursorParams, limit + 1) as { id: string; created_at: number }[];
    if (awayRows.length > limit) {
      awayRows.length = limit;
      const last = awayRows[limit - 1]!;
      next = `${last.created_at}:${last.id}`;
    }
    awayIds = awayRows.map((r) => r.id);
  }

  const orderedIds = [...new Set([...ids, ...awayIds])];
  const byId = new Map((await versionsOf(a.libraryId, a.viewer, a.dev.id, orderedIds)).map((v) => [v.id, v]));
  const gone: GoneVersion[] = orderedIds.flatMap((id) => {
    const v = byId.get(id);
    if (!v) return [];
    const path = v.own ?? v.gone_path ?? (v.mac_device === a.dev.id ? v.mac_path : null) ?? "";
    return [{ versionId: v.id, bytes: v.bytes, quick: v.quick!, root: v.root, rootRel: v.root_rel, path, name: path ? base(path) : v.title }];
  });
  return c.json({ gone, ...(next ? { next } : {}) } satisfies GoneAnswer);
});

/** GET /api/library/:id/places/moves → MovesAnswer: moves on a root (everybody's), and copies the caller's computers found. */
placesApp.get("/:id/places/moves", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  if (!(await readerOf(user.username, libraryId))) return c.json({ error: "Not found", code: "not_found" }, 404);
  const mine = listDevices((x) => x.owner === user.username).map((x) => x.id);
  const rows = libraryDb()
    .prepare(
      `SELECT kind, root, from_prefix, to_prefix, count, at FROM library_moves WHERE library_id = ? AND (device = '' OR device IN (SELECT value FROM json_each(?)))
       ORDER BY at DESC, rowid DESC LIMIT 50`,
    )
    .all(libraryId, JSON.stringify(mine)) as { kind: PlaceMove["kind"]; root: string | null; from_prefix: string; to_prefix: string; count: number; at: number }[];
  const moves: PlaceMove[] = rows.map((r) => {
    const root = r.root ? (JSON.parse(r.root) as RootLabel) : undefined;
    return { at: r.at, kind: r.kind, from: r.from_prefix, to: r.to_prefix, count: r.count, ...(root?.key ? { root } : {}) };
  });
  return c.json({ moves });
});

const KEY_GAP_MAX = 8;
let keyGapActive = 0;
const keyGapWait: (() => void)[] = [];
async function withKeyGapSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (keyGapActive >= KEY_GAP_MAX) await new Promise<void>((r) => keyGapWait.push(r));
  else keyGapActive++;
  try {
    return await fn();
  } finally {
    const next = keyGapWait.shift();
    if (next) next();
    else keyGapActive--;
  }
}

/**
 * Checks/queues proxies for `ids` in `libraryId` visible to `username` (readerOf + canSee + not left-hidden).
 * `pending`: a proxy is on its way; `light`: those of them whose original plays meanwhile; `failed`: its
 * proxy could not be made (reported without requeuing unless `retry` is set); `proxied`: the play route gives its proxy, not its original. `edit`: the editor asks, so a video that plays as it is gets one too when its keyframes are
 * far apart (media/proxy.ts SPARSE_S), measured here once and kept in its summary. Null when the caller cannot read the
 * library.
 * shortcut: far-apart keyframes are measured on the Mac app's own server only, where the file is on this disk and the
 * job runs here; on another server the job may go to a computer, which would download the original to measure it.
 * Upgrade with a flag in the job's package when a server's own uploads scrub slowly.
 */
export async function ensureLibraryProxies(
  username: string,
  libraryId: string,
  ids: string[],
  opts: { check?: boolean; retry?: boolean; prioritize?: boolean; edit?: boolean } = {},
): Promise<{ queued: string[]; pending: string[]; light: string[]; failed: string[]; proxied: string[]; playable: string[] } | null> {
  const viewer = await readerOf(username, libraryId);
  if (!viewer) return null;
  const d = libraryDb();
  const onServer = d.prepare("SELECT storage_key FROM derivatives WHERE version_id = ? AND kind = 'proxy' AND storage_key IS NOT NULL");
  const hasLocalProxy = d.prepare("SELECT 1 FROM version_places WHERE version_id = ? AND kind = 'proxy' AND state IN ('verified','found') LIMIT 1");
  const jobOf = d.prepare("SELECT state FROM jobs WHERE version_id = ? AND kind = 'proxy'");
  const info = d.prepare(
    `SELECT v.probe, v.source_key, v.mac_path, ${STORED_ORIGINAL_SQL} AS stored, ${SERVER_PROXY_SQL} AS proxy
     FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.kind IN ('video', 'audio') AND a.left_hidden_at IS NULL`,
  );
  const queued: string[] = [];
  const pending: string[] = [];
  const light: string[] = [];
  const failed: string[] = [];
  const proxied: string[] = [];
  const playable: string[] = [];
  const maybe: { id: string; key: string; p: Keyed; isFailed: boolean }[] = [];
  const queue = (id: string) => {
    enqueueJob(d, libraryId, id, "proxy", username, true);
    if (opts.prioritize) prepareFirst(id);
    queued.push(id);
    pending.push(id);
  };
  const local = (d.prepare("SELECT storage_kind FROM libraries WHERE id = ?").get(libraryId) as { storage_kind: string } | undefined)?.storage_kind === "local";
  const measures = !!opts.edit && serverKind() === "mac" && local && !proxiesInCloud(libraryId);
  for (const v of await versionsOf(libraryId, viewer, "", ids)) {
    const r = info.get(v.id) as { stored: number; proxy: number; probe: string | null; source_key: string; mac_path: string | null } | undefined;
    const p = r?.probe ? (JSON.parse(r.probe) as Keyed) : null;
    const proxyKey = (onServer.get(v.id) as { storage_key: string } | undefined)?.storage_key;
    const servableProxy = !!proxyKey && (await mayServe({ id: libraryId, versionId: v.id }, "proxy")).ok;
    // Even when a light original should play locally, a permitted server copy
    // can take over if the drive disconnects. A local-only file has no fallback.
    if (opts.edit && r && ((r.proxy && servableProxy) ||
      (r.stored && !r.mac_path && mayServe({ id: libraryId, versionId: v.id }, "original").ok))) playable.push(v.id);
    const localProxy = !!hasLocalProxy.get(v.id);
    if (servableProxy || localProxy) {
      // as the play route picks (routes.ts mediaFile): only tell the editor to prefer the server's proxy over a
      // local original when /play actually serves that proxy AND the original is heavy (4K / 10-bit / sparse
      // keyframes). Playable local 1080p clips play straight from ctlocal:// on Mac while browsers still fall back to /play.
      if (servableProxy && proxyKey) {
        const heavy = !p || (p.vcodec === "mac" ? !p.width || !p.height || Math.min(p.width, p.height) > 1080 : needsProxy(p) || (p.keyGap !== undefined && p.keyGap > SPARSE_S));
        if (r?.mac_path) {
          if (heavy) proxied.push(v.id);
        } else {
          const rawProxy = p && proxiesInCloud(libraryId) && !needsProxy(p) ? undefined : proxyKey;
          const u = uploadFor({ id: libraryId, versionId: v.id });
          const originalsOnly = serverKind() !== "mac" && hostsOriginals(u) && !hostsProxies(u);
          if (rawProxy && heavy && !(originalsOnly && r && rawProxy !== r.source_key && !r.source_key.startsWith("mac:"))) proxied.push(v.id);
        }
      }
      continue;
    }
    const state = (jobOf.get(v.id) as { state: string } | undefined)?.state;
    // the page plays the original while its proxy is made (never a file indexed on a Mac: it is not on this server)
    const plays = !!p && p.vcodec !== "mac" && !needsProxy(p);
    if (state === "queued" || state === "running") {
      pending.push(v.id);
      if (plays) light.push(v.id);
      continue;
    }
    if (state === "failed" && !opts.retry) {
      failed.push(v.id);
      continue;
    }
    if (opts.check) continue;
    const isFailed = state === "failed";
    const stillFailed = () => {
      if (isFailed) failed.push(v.id);
    };
    if (!r || !p) {
      stillFailed();
      continue;
    }
    if (p.vcodec && !p.cover) {
      if (!p.width || !p.height) {
        stillFailed();
        continue;
      }
      // a file indexed on a Mac carries no codec (on-mac.ts): its size alone says it is heavy
      if (p.vcodec === "mac" ? Math.min(p.width, p.height) > 1080 : needsProxy(p)) queue(v.id);
      else if (measures && plays) maybe.push({ id: v.id, key: r.source_key, p, isFailed });
      else stillFailed();
    } else if ((p.acodec || p.format) && needsProxy(p)) {
      queue(v.id);
    } else {
      stillFailed();
    }
  }
  // after the heavy ones are queued, up to KEY_GAP_MAX header reads globally across concurrent requests
  await Promise.all(
    maybe.map(async (m) => {
      // a file that can't be read now (its disk is away) is measured at the next ask
      const gap = m.p.keyGap ?? (await withKeyGapSlot(() => blobs.localCopy(m.key).then(keyGap)).catch(() => undefined));
      if (gap === undefined) {
        if (m.isFailed) failed.push(m.id);
        return;
      }
      if (m.p.keyGap === undefined) d.prepare("UPDATE asset_versions SET probe = json_set(probe, '$.keyGap', ?) WHERE id = ?").run(gap, m.id);
      if (gap <= SPARSE_S) {
        if (m.isFailed) failed.push(m.id);
        return;
      }
      queue(m.id);
      light.push(m.id);
    }),
  );
  if (queued.length) libraryChanged(libraryId);
  return { queued, pending, light, failed, proxied, playable };
}

/**
 * POST /api/library/:id/proxies {versions} → { queued }: the clip player's ask for a clip that won't play (an edit asks
 * through the editor's own route, api/editor/routes.ts). Each video that plays
 * slowly as it is (above 1080p, or a file the browser can't play: a phone's 4K HEVC; media/proxy.ts needsProxy) and has
 * no proxy on the server or on any computer gets a proxy job. The job takes the usual road (library-package.ts): the
 * server, or the computer that has the file; where the server hosts no proxies that computer keeps it and sends nothing.
 * The proxy is a derivative of the same version, so whatever the original carries (a "not blurred yet" mark) holds for it.
 */
placesApp.post("/:id/proxies", async (c) => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const ids = Array.isArray(b.versions) ? b.versions.filter(isId) : [];
  if (ids.length > PLACES_MAX) return c.json({ error: `At most ${PLACES_MAX} versions`, code: "invalid" }, 400);
  // the person is looking at this clip (the clip player's ask): its steps go first
  const res = await ensureLibraryProxies(c.get("user").username, c.req.param("id"), ids, { prioritize: true });
  return res ? c.json({ queued: res.queued }) : c.json({ error: "Not found", code: "not_found" }, 404);
});
