import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { watch as fsWatch, type FSWatcher } from "node:fs";
import { constants, copyFile, link, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AuthVars } from "../auth";
import { hostsOriginals, hostsProxies, LIBRARY_WORDS, RAW_FILE, type Blur, type WatchFolder, type WatchStatus } from "../../contracts/library";
import { FOLDER_IMPORT_KIND } from "../../contracts/devices";
import { env, isCloud } from "../lib/env";
import { freeBytes, sha256File } from "../lib/uploads";
import { addRole, ensureLibrary, givenLibrary, librariesHere, libraryChanged, libraryRole } from "./access";
import { blobs, blursFaces, libraryDb, type ProxyAnswer } from "./db";
import { requestScan, scanOf } from "./scans";
import { enqueueJob, folderWalks, takingClips, watchedFolders } from "./jobs";
import { fileDuplicate, kindOf, recordVersion } from "./routes";
import { moveFile } from "./storage/local";
import { wakeWorker } from "./wake";
import { copyFilesOn, keptOut, knownCopy, leftOutFor, librariesOf, mediaFoldersOf, mediaForLibrary, settleLeft, settleSilent, useOf } from "./report";
import { sendLater, sendsFromComputer } from "./derived";
import { outputMatch } from "./outputs";
import { indexOnMac } from "./on-mac";
import { pointSource } from "./locate";
import { showHidden, UNUSABLE_TRASH_SQL } from "./trash";
import { blurAtIntake, uploadFor } from "./upload-gate";
import { findUser, type SessionUser } from "../users";
import { isOnline, isThisMachine, listDevices } from "../lib/devices";
import { importFolderOnMac } from "../lib/folder-import";
import { changeStorage, leaveRows, placedIn, placesOf, storageOf } from "../devices-storage";
import { projectOf } from "../lib/project-of";
import { quickPrint } from "../work/files";
import { editorDirsOf, importDestination, folderIn, importTarget, leftOutBy, LIBRARY_NAME, LIBRARY_SUBFOLDERS, notFootage, sourcesOf, THIS_COMPUTER, underFolder, type StorageFolder } from "../../contracts/storage";

// a watched folder is a Source media row read where it is (UNIFIED-PRD §4.3); copying is for drops, and the migration
// turned the old copy watches into rows read in place (§4.6 item 1)
const IN_PLACE_ONLY = "A watched folder is read where it is. To copy footage into Source media, drop it into the Library.";

/**
 * Watch folders (tasks/media-library-plan.md, section 4): folders on the server's own disk whose new files join a
 * library. Only where the server runs on the user's own computer: a hosted server cannot see the user's folders
 * (watchAllowed). A folder is a Source media row of the account's computer (its storage file, the one folder list);
 * files come in as that owner's. Finals watches stay in `settings.watch`.
 *
 * Every 30 s (plus debounced fs.watch events where supported, with periodic scan fallback for external drives) each folder
 * is walked, and at once when a folder is added (scanSoon). A file is imported once its size and mtime have stayed the
 * same across scans: for 60 s when it was written in the last minute (a camera card still copying), for 5 s when it is
 * older (footage already in a folder the person just chose; mtime alone lies, a copy keeps the original's, so the size is
 * still watched). Each file shows on the open pages as it is taken, not when the whole pass ends, and the status says
 * how many are still to come. While a pass takes files the library's slower steps wait (worker.ts), so every clip is in,
 * with its picture, before them.
 * `watch_seen` remembers each path's size and mtime, so an unchanged file is never imported twice, even after it is trashed.
 * `reference` leaves the file where it is (the blob key is a link to it, `source_path` names it); with `copyTo` each file
 * is first copied into that folder on this disk (subfolders kept, never over another file) and the copy is read in place
 * (copyInto); `copy` stores a copy like an upload (a library whose originals are in a bucket). A referenced file that disappears marks its version `missing`; nothing is deleted, and the
 * version comes back when the file does (an external drive plugged in again).
 */

export const watchApp = new Hono<{ Variables: AuthVars }>();

const SCAN_MS = 30_000;
export const SETTLE_MS = 60_000;
/** The wait for a file last written more than SETTLE_MS ago: long enough to see a copy still growing. */
export const QUICK_SETTLE_MS = 5_000;
const MAX_FOLDERS = 20;
const GiB = 1024 ** 3;
export const HASH_CONCURRENCY = 3;
export const INGEST_CONCURRENCY = 3;
export const LIBRARY_SCAN_CONCURRENCY = 3;
export const STAT_FOLDER_CONCURRENCY = 4;
export const STAT_FILE_CONCURRENCY = 16;
const MAX_HASH_CACHE = 5_000;
const WATCH_DEBOUNCE_MS = 500;
const db = () => libraryDb();
const stagingDir = () => path.join(env.dataDir, "library", "staging");

interface HashCacheEntry {
  size: number;
  mtime: number;
  sha256: string;
  quick: string | null;
}

const watchHashCache = new Map<string, HashCacheEntry>();
let hashCacheHits = 0;
let hashCacheMisses = 0;

/**
 * Computes (or returns cached) SHA-256 and quick fingerprint for a local file, keyed by `(path, size, mtime)`.
 * Bounded LRU cache prevents redundant full-file hashing across repeated scans and folder imports.
 */
export async function hashFileCached(
  file: string,
  meta?: { size: number; mtime: number },
): Promise<{ sha256: string; quick: string | null; cached: boolean }> {
  let info = meta;
  if (!info) {
    const s = await stat(file);
    info = { size: s.size, mtime: Math.floor(s.mtimeMs) };
  }
  const hit = watchHashCache.get(file);
  if (hit && hit.size === info.size && hit.mtime === info.mtime) {
    watchHashCache.delete(file);
    watchHashCache.set(file, hit);
    hashCacheHits++;
    return { sha256: hit.sha256, quick: hit.quick, cached: true };
  }
  hashCacheMisses++;
  const [sha256, quick] = await Promise.all([sha256File(file), quickPrint(file)]);
  if (watchHashCache.size >= MAX_HASH_CACHE) {
    const oldest = watchHashCache.keys().next().value;
    if (oldest !== undefined) watchHashCache.delete(oldest);
  }
  const entry: HashCacheEntry = { size: info.size, mtime: info.mtime, sha256, quick: quick ?? null };
  watchHashCache.set(file, entry);
  return { sha256: entry.sha256, quick: entry.quick, cached: false };
}

/** Clears the watch hash cache and resets stats (tests). */
export function clearWatchHashCache(): void {
  watchHashCache.clear();
  hashCacheHits = 0;
  hashCacheMisses = 0;
}

/** Diagnostic stats for the watch `(size, mtime)` hash cache. */
export function watchHashCacheStats(): { size: number; maxSize: number; hits: number; misses: number } {
  return { size: watchHashCache.size, maxSize: MAX_HASH_CACHE, hits: hashCacheHits, misses: hashCacheMisses };
}

async function runBounded<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (!items.length) return;
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      await fn(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, () => worker()));
}

export interface BatchStatResult {
  stats: Map<string, { size: number; mtimeMs: number } | null>;
  foldersScanned: number;
  statCalls: number;
  skippedByDir: number;
}

const normEntryName = (name: string): string => {
  const nfc = name.normalize("NFC");
  return process.platform === "darwin" || process.platform === "win32" ? nfc.toLowerCase() : nfc;
};

/**
 * Stats file paths grouped by parent folder:
 * - Reads each unique parent directory once via `readdir()` (bounded by `folderConcurrency`).
 * - Missing/unreadable folders (e.g. unplugged drive) resolve every path inside to `null` with zero `stat()` calls.
 * - Filenames absent from the directory listing resolve to `null` without calling `stat()`.
 * - Present files are `stat()`'d with bounded concurrency (`fileConcurrency`), deduplicating repeated paths.
 */
export async function batchStatByFolder(
  paths: readonly string[],
  opts: { folderConcurrency?: number; fileConcurrency?: number } = {},
): Promise<BatchStatResult> {
  const stats = new Map<string, { size: number; mtimeMs: number } | null>();
  const byDir = new Map<string, { name: string; fullPath: string }[]>();
  for (const p of paths) {
    if (stats.has(p)) continue;
    stats.set(p, null);
    const dir = path.dirname(p);
    const bucket = byDir.get(dir);
    const item = { name: path.basename(p), fullPath: p };
    if (bucket) bucket.push(item);
    else byDir.set(dir, [item]);
  }
  let foldersScanned = 0;
  let statCalls = 0;
  let skippedByDir = 0;
  const folderConcurrency = opts.folderConcurrency ?? STAT_FOLDER_CONCURRENCY;
  const fileConcurrency = opts.fileConcurrency ?? STAT_FILE_CONCURRENCY;

  await runBounded([...byDir.entries()], folderConcurrency, async ([dir, items]) => {
    foldersScanned++;
    const listing = await readdir(dir).catch(() => null);
    if (!listing) {
      skippedByDir += items.length;
      return;
    }
    // each entry as the folder spells it: a Linux disk matches a name by its bytes, so a path kept in one Unicode form
    // is read by the name the folder has, whichever form that is in
    const present = new Map(listing.map((n) => [normEntryName(n), n] as const));
    const toStat: { fullPath: string; at: string }[] = [];
    for (const { name, fullPath } of items) {
      const spelled = present.get(normEntryName(name));
      if (spelled !== undefined) toStat.push({ fullPath, at: path.join(dir, spelled) });
      else skippedByDir++;
    }
    await runBounded(toStat, fileConcurrency, async ({ fullPath, at }) => {
      statCalls++;
      const s = await stat(at).catch(() => null);
      stats.set(fullPath, s ? { size: s.size, mtimeMs: s.mtimeMs } : null);
    });
  });

  return { stats, foldersScanned, statCalls, skippedByDir };
}

/**
 * Whether this server may watch folders: LIBRARY_WATCH_FOLDERS=1 or 0, else only on one person's own machine, never
 * hosted: a local server with no APP_SECRET, or the Mac app's server (CT_LOCAL=1, which always has an APP_SECRET) for
 * the computer's own account (its admin). Another account on that Mac never reads its disk. No `username`: the
 * machine-level answer, for display.
 */
export function watchAllowed(username?: string): boolean {
  const v = process.env.LIBRARY_WATCH_FOLDERS?.trim();
  if (v === "1" || v === "0") return v === "1";
  if (isCloud()) return false;
  if (!process.env.APP_SECRET) return true;
  return username === undefined || findUser(username)?.role === "admin";
}

const foldersOf = (libraryId: string): WatchFolder[] => {
  const row = db().prepare("SELECT json_extract(settings, '$.watch') AS w FROM libraries WHERE id = ?").get(libraryId) as { w: string | null } | undefined;
  const list = JSON.parse(row?.w ?? "[]") as unknown;
  return Array.isArray(list) ? (list as WatchFolder[]) : [];
};

/** The Finals folders of a library (settings.watch entries with projects, written by watchFinals): the only ones read from there. */
const finalsOf = (libraryId: string): WatchFolder[] => foldersOf(libraryId).filter((f) => f.projects);

const onThisComputer = (f: StorageFolder) => f.origin.host === THIS_COMPUTER || isThisMachine(f.origin.host);

/** The device id this computer's rows are stored under (as the storage routes write them), else THIS_COMPUTER. */
const hostHere = (username: string) => listDevices((d) => d.owner === username && isThisMachine(d.id))[0]?.id ?? THIS_COMPUTER;

/**
 * One account's Source media rows on this computer, by the library each one fills (a member's locate-only library gets
 * none). Read in place, as mode "reference". `make`: the scan may make a workspace's library; a read (a GET) does not.
 */
async function footageOf(username: string, make: boolean): Promise<Map<string, WatchFolder[]>> {
  const out = new Map<string, WatchFolder[]>();
  if (!watchAllowed(username)) return out;
  const st = await storageOf(username);
  for (const f of st.folders) {
    if (f.role !== "footage" || !onThisComputer(f)) continue;
    for (const lib of await librariesOf(username, f, make)) {
      if (lib.locate) continue;
      out.set(lib.id, [...(out.get(lib.id) ?? []), { path: expandHome(f.origin.path), mode: "reference", addedBy: username }]);
    }
  }
  return out;
}

/** Every account's Source media rows on this server's computer, by library: what the scan reads. */
async function footageByLibrary(make: boolean): Promise<Map<string, WatchFolder[]>> {
  const out = new Map<string, WatchFolder[]>();
  const files = await readdir(path.join(env.dataDir, "storage"), { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  for (const entry of files) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const owner = entry.name.slice(0, -".json".length);
    try {
      for (const [id, list] of await footageOf(owner, make)) out.set(id, [...(out.get(id) ?? []), ...list]);
    } catch (e) {
      // A single inaccessible account cannot block scans for everyone else.
      console.warn("[library] Could not read folder assignments", e instanceof Error ? e.message : e);
    }
  }
  return out;
}

/** The library's folders read in place, of every account (usage.ts: a bucket can't keep them). */
export async function footageIn(libraryId: string): Promise<WatchFolder[]> {
  return (await footageByLibrary(false)).get(libraryId) ?? [];
}

const inside = (child: string, parent: string) => {
  const r = path.relative(parent, child);
  return r === "" || (r !== ".." && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
};

async function resolvedCandidate(target: string): Promise<string> {
  const abs = path.resolve(target);
  let probe = abs;
  while (!(await stat(probe).catch(() => null))) {
    const up = path.dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  const probeReal = await realpath(probe).catch(() => probe);
  return path.join(probeReal, path.relative(probe, abs));
}

/** A folder as stored, or the reason it is refused: an existing directory on this disk, outside the app's own data. */
async function checkFolder(libraryId: string, raw: unknown, by: string): Promise<WatchFolder | string> {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const given = typeof r.path === "string" ? r.path.trim() : "";
  if (!path.isAbsolute(given)) return `Not a full path: ${given || "(empty)"}`;
  const real = await realpath(given).catch(() => null);
  if (!real || !(await stat(real)).isDirectory()) return `Folder not found on the server: ${given}`;
  const data = await realpath(env.dataDir).catch(() => path.resolve(env.dataDir));
  if (inside(real, data) || inside(data, real)) return `That folder holds the app's own data: ${given}`;
  const mode = r.mode === "copy" ? "copy" : r.mode === "reference" || r.mode === undefined ? "reference" : null;
  if (!mode) return "Mode is reference or copy";
  // a bucket can't hold a link to a file on this disk (usage.ts refuses the switch the other way round)
  if (mode === "reference" && (db().prepare("SELECT storage_kind FROM libraries WHERE id = ?").get(libraryId) as { storage_kind: string }).storage_kind !== "local") {
    return "This library keeps its files in a bucket: choose copy";
  }
  const collectionId = typeof r.collectionId === "string" && r.collectionId ? r.collectionId : undefined;
  if (collectionId && !db().prepare("SELECT 1 FROM collections WHERE id = ? AND library_id = ? AND kind = 'manual'").get(collectionId, libraryId)) {
    return "That folder is not in this library";
  }
  let copyTo: string | undefined;
  if (typeof r.copyTo === "string" && r.copyTo.trim() && mode === "reference") {
    const to = await copyTarget(real, r.copyTo, data);
    if (typeof to !== "string") return to.error;
    copyTo = to;
  }
  return { path: real, mode, ...(collectionId ? { collectionId } : {}), ...(copyTo ? { copyTo } : {}), addedBy: by };
}

/**
 * The folder a chosen folder's files are copied into, made now and as its real path; they go in a folder of the chosen
 * folder's own name there (copyInto). Refused: a copy into the folder itself or its own subfolders (it would copy itself forever), a folder already inside
 * `to` (its files are there already: keep them where they are), or the app's own data.
 */
export async function copyTarget(source: string, to: string, data: string): Promise<string | { error: string }> {
  const given = expandHome(to.trim());
  if (!path.isAbsolute(given)) return { error: `Not a full path: ${to}` };
  const pre = await resolvedCandidate(given);
  if (inside(pre, source)) return { error: "The copy can't go inside the folder it copies" };
  if (inside(source, pre)) return { error: "Those files are in that folder already: keep them where they are" };
  if (inside(pre, data) || inside(data, pre)) return { error: `That folder holds the app's own data: ${to}` };
  const made = await mkdir(given, { recursive: true }).then(
    () => null,
    (e: unknown) => ({ error: `Could not create the folder ${to}: ${e instanceof Error ? e.message : String(e)}` }),
  );
  if (made) return made;
  const dest = await realpath(given);
  if (inside(dest, source)) return { error: "The copy can't go inside the folder it copies" };
  if (inside(source, dest)) return { error: "Those files are in that folder already: keep them where they are" };
  if (inside(dest, data) || inside(data, dest)) return { error: `That folder holds the app's own data: ${to}` };
  return dest;
}

async function status(libraryId: string, username: string): Promise<WatchStatus> {
  // a Finals folder is not one of the library's footage folders (Settings → Folders has it): not listed here
  const folders = ((await footageOf(username, false)).get(libraryId) ?? []).map((f) => ({
    ...f,
    found: false,
    scanned: walked.has(`${libraryId}\0${f.path}`),
    ...(walked.get(`${libraryId}\0${f.path}`) ?? { files: 0, adding: 0 }),
    imported: (
      db()
        .prepare("SELECT COUNT(*) AS n FROM watch_seen WHERE library_id = ? AND version_id IS NOT NULL AND substr(path, 1, ?) = ?")
        .get(libraryId, f.path.length + 1, f.path + path.sep) as { n: number }
    ).n,
  }));
  const missing = (
    db()
      .prepare("SELECT COUNT(*) AS n FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE a.library_id = ? AND v.state = 'missing' AND a.trashed_at IS NULL")
      .get(libraryId) as { n: number }
  ).n;
  return { allowed: watchAllowed(), folders, missing };
}

const isDir = async (p: string) => !!(await stat(p).catch(() => null))?.isDirectory();
// a copied folder is fine with its card out once its copies are in (a camera card is copied, then taken out)
const withFound = async (s: WatchStatus): Promise<WatchStatus> => ({
  ...s,
  folders: await Promise.all(s.folders.map(async (f) => ({ ...f, found: (await isDir(f.path)) || (!!f.copyTo && (await isDir(path.join(f.copyTo, path.basename(f.path))))) }))),
});

/**
 * Where a folder's files are copied by default: an older Exports folder's own Footage on this computer (a listed Media
 * folder since storage schema 3, with the id it had), else ~/Movies/Creator Toolset/Footage. "~/" stays as it is, for showing.
 */
export async function defaultCopyTo(username: string): Promise<string> {
  const st = await storageOf(username);
  const here = sourcesOf(st.folders).find((f) => f.role === "footage" && f.id.endsWith(":footage") && (f.origin.host === THIS_COMPUTER || isThisMachine(f.origin.host)));
  return here?.origin.path ?? `~/Movies/${LIBRARY_NAME}/${LIBRARY_SUBFOLDERS.footage}`;
}

// GET /api/library/:id/watch → WatchStatus. The owner sees the folders (paths on the server are theirs to see); a member
// the owner gave the workspace reads the state without them (UNIFIED-PRD §3.2: its page loads the owner's library).
watchApp.get("/:id/watch", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  if (!libraryRole(user.username, libraryId)) {
    if (!(await givenLibrary(user.username, libraryId))) return c.json({ error: "Not found", code: "not_found" }, 404);
    return c.json({ ...(await status(libraryId, user.username)), folders: [] } satisfies WatchStatus);
  }
  const s = await withFound(await status(c.req.param("id"), c.get("user").username));
  const remote = (await storageOf(user.username)).folders.filter(f => f.role === "footage" && (!onThisComputer(f) || !watchAllowed(user.username)));
  for (const folder of remote) {
    const assigned = await librariesOf(user.username, folder, false);
    if (assigned.some(l => !l.locate && l.id === libraryId)) (s.scans ??= []).push(scanOf(libraryId, folder));
  }
  // a copy goes in a folder on this computer: offered where the server reads it, to a library that keeps files here
  const local = (db().prepare("SELECT storage_kind FROM libraries WHERE id = ?").get(c.req.param("id")) as { storage_kind: string }).storage_kind === "local";
  return c.json(watchAllowed(c.get("user").username) && local ? { ...s, copyTo: await defaultCopyTo(c.get("user").username) } : s);
});

// A reader on another computer picks this up on its next folder check, even after a restart.
watchApp.post("/:id/watch/request", async (c) => {
  const owner = c.get("user").username;
  const id = c.req.param("id");
  if (!libraryRole(owner, id)) return c.json({ error: "Not found", code: "not_found" }, 404);
  const body = await c.req.json().catch(() => null);
  if (typeof body?.folder !== "string" || !await requestScan(owner, id, body.folder))
    return c.json({ error: "Check the Source media folder", code: "folder" }, 409);
  return c.json({ ok: true });
});

// POST /api/library/:id/watch/scan → { added, settling }: Look for new files, on a server that reads this computer's folders itself
// (This Mac): its Source media folders read now, not at the next half minute. The owner only.
watchApp.post("/:id/watch/scan", async (c) => {
  const user = c.get("user");
  if (!libraryRole(user.username, c.req.param("id"))) return c.json({ error: "Not found", code: "not_found" }, 404);
  if (!watchAllowed(user.username)) return c.json({ error: "This server doesn't read your folders: the Mac app looks in them", code: "not_here" }, 409);
  try { await storageOf(user.username); } catch {
    return c.json({ error: "Could not read Source media folders", code: "storage" }, 503);
  }
  const r = await scanNow(c.req.param("id"));
  return c.json({ added: r.took, settling: r.settling, ...(r.failed ? { failed: r.failed } : {}) });
});

// GET /api/library/:id/watch/size?path&to → { files, bytes, audio, audioBytes, free? }: the media files a folder holds (and how many are sound only), so the card can say what
// importing it takes before it is added (estimate.ts). The same checks as adding it: a server on the person's computer.
// `to`: a folder its files would be copied into; `free` is the room there, less the disk reserve a copy keeps.
watchApp.get("/:id/watch/size", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  if (!libraryRole(user.username, libraryId)) return c.json({ error: "Not found", code: "not_found" }, 404);
  if (!watchAllowed(user.username)) return c.json({ error: "This server cannot read your folders", code: "forbidden" }, 403);
  const f = await checkFolder(libraryId, { path: expandHome(c.req.query("path") ?? ""), mode: "reference" }, user.username);
  if (typeof f === "string") return c.json({ error: f, code: "invalid" }, 400);
  const host = hostHere(user.username);
  const files = await filesIn(f.path, await keepOutOf(user.username), listsHere(await mediaForLibrary(user.username, libraryId), host), { host });
  let bytes = 0;
  let audio = 0;
  let audioBytes = 0;
  for (const file of files) {
    const size = (await stat(file).catch(() => null))?.size ?? 0;
    bytes += size;
    if (kindOf(file) === "audio") {
      audio++;
      audioBytes += size;
    }
  }
  const to = c.req.query("to");
  return c.json({ files: files.length, bytes, audio, audioBytes, ...(to ? { free: await roomAt(expandHome(to)) } : {}) });
});

/** The free space that may be filled at `dir` (or the nearest folder above it that exists), less the disk reserve. */
async function roomAt(dir: string): Promise<number> {
  for (let at = dir; ; at = path.dirname(at)) {
    const free = await freeBytes(at).catch(() => null);
    if (free !== null) return Math.max(0, free - diskReserve());
    if (path.dirname(at) === at) return 0;
  }
}

const diskReserve = () => {
  const raw = process.env.LIBRARY_DISK_RESERVE_GB?.trim();
  return (raw && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : 20) * GiB; // as routes.ts reads it
};

// PUT /api/library/:id/watch { folders: [{ path, mode, collectionId? }] } → WatchStatus. Replaces the list; refused on a hosted server.
watchApp.put("/:id/watch", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const role = libraryRole(user.username, libraryId);
  if (!role) return c.json({ error: "Not found", code: "not_found" }, 404);
  if (!watchAllowed(user.username)) {
    return c.json({ error: "This server is not on your computer, so it cannot watch your folders. Upload the files instead.", code: "forbidden" }, 403);
  }
  const body = (await c.req.json().catch(() => null)) as { folders?: unknown } | null;
  if (!Array.isArray(body?.folders) || body.folders.length > MAX_FOLDERS) return c.json({ error: `A list of up to ${MAX_FOLDERS} folders`, code: "invalid" }, 400);
  const current = (await footageOf(user.username, false)).get(libraryId) ?? [];
  const want: WatchFolder[] = [];
  for (const raw of body.folders) {
    // a folder already listed stays as it is: a copied camera card that was taken out is not refused
    const r = (raw ?? {}) as Partial<WatchFolder> & { copyTo?: unknown; collectionId?: unknown };
    const same = current.find((g) => g.path === r.path);
    if (same) {
      if (!want.some((g) => g.path === same.path)) want.push(same);
      continue;
    }
    if (r.mode === "copy" || r.copyTo || r.collectionId) return c.json({ error: IN_PLACE_ONLY, code: "invalid" }, 400);
    const f = await checkFolder(libraryId, raw, user.username);
    if (typeof f === "string") return c.json({ error: f, code: "invalid" }, 400);
    if (!want.some((g) => g.path === f.path)) want.push(f);
  }
  for (const g of want) if (!current.some((o) => o.path === g.path)) await addSourceRow(user.username, g.path, libraryId);
  await dropRows(user.username, current.filter((g) => !want.some((w) => w.path === g.path)).map((g) => g.path), (ids) => ids.some((id) => id !== libraryId), libraryId);
  scanSoon();
  return c.json(await withFound(await status(libraryId, user.username)));
});

// POST /api/library/watch/folder { path, libraryId? } → { ok }. Adds one folder to a watch list: the "Where are your
// videos?" card (Media Library, AI Editor) and the Mac app's folder picker land here, on the library the card is for
// (default: the account's own). The same checks as the list.
watchApp.post("/watch/folder", async (c) => {
  const user = c.get("user");
  if (user.role === "visitor") return c.json({ error: "Not for guests", code: "forbidden" }, 403);
  const body = (await c.req.json().catch(() => null)) as { path?: unknown; libraryId?: unknown; copyTo?: unknown } | null;
  const folder = typeof body?.path === "string" ? body.path.trim() : "";
  if (!folder) return c.json({ error: "Choose a folder", code: "invalid" }, 400);
  const libraryId = typeof body?.libraryId === "string" ? body.libraryId : undefined;
  const copyTo = typeof body?.copyTo === "string" && body.copyTo.trim() ? body.copyTo : undefined;
  const refused = await addWatchFolder(user.username, folder, libraryId, copyTo);
  if (refused) return c.json({ error: refused, code: "invalid" }, 400);
  const target = libraryId ?? (await ensureLibrary(user.username));
  if (target) {
    await addSourceRow(user.username, await realpath(expandHome(folder)).catch(() => folder), target);
    libraryChanged(target);
    scanSoon();
  }
  return c.json({ ok: true });
});

const SCRIPT_RE = /\.(txt|md|markdown|fountain|rtf|docx?|pages)$/i;
const SCRIPT_MAX = 100_000;
const IMPORT_MAX = 200;

/** A script file's text: plain text read as is; Word, RTF and Pages through macOS's textutil. Null when unreadable. */
async function scriptText(file: string): Promise<string | null> {
  if (/\.(txt|md|markdown|fountain)$/i.test(file)) return (await readFile(file, "utf-8").catch(() => null))?.slice(0, SCRIPT_MAX) ?? null;
  if (process.platform !== "darwin") return null;
  return new Promise((resolve) =>
    execFile("textutil", ["-convert", "txt", "-stdout", file], { maxBuffer: 8 * 1024 * 1024, timeout: 20_000 }, (err, out) =>
      resolve(err ? null : String(out).slice(0, SCRIPT_MAX)),
    ),
  );
}

/** Serializes DB dedup and version commits per library so check-then-insert never races another file. */
const queues = new Map<string, Promise<unknown>>();
function serial<T>(libraryId: string, job: () => Promise<T>): Promise<T> {
  const run = (queues.get(libraryId) ?? Promise.resolve()).then(job, job);
  const tail = run.catch(() => {});
  queues.set(libraryId, tail);
  void tail.then(() => queues.get(libraryId) === tail && queues.delete(libraryId));
  return run;
}

/** Serializes concurrent operations on the exact same `(libraryId, file)` path while distinct files ingest in parallel. */
const fileQueues = new Map<string, Promise<unknown>>();
function serialFile<T>(key: string, job: () => Promise<T>): Promise<T> {
  const run = (fileQueues.get(key) ?? Promise.resolve()).then(job, job);
  const tail = run.catch(() => {});
  fileQueues.set(key, tail);
  void tail.then(() => fileQueues.get(key) === tail && fileQueues.delete(key));
  return run;
}

function readSeenRow(libraryId: string, file: string, size: number, mtime: number, skipBrokenTrash?: boolean): {
  seen: { size: number; mtime: number; version_id: string | null } | undefined;
  unchanged: boolean;
} {
  const seen = db().prepare("SELECT size, mtime, version_id FROM watch_seen WHERE library_id = ? AND path = ?").get(libraryId, file) as
    | { size: number; mtime: number; version_id: string | null }
    | undefined;
  if (seen && seen.size === size && seen.mtime === mtime) {
    const brokenTrash =
      skipBrokenTrash &&
      seen.version_id &&
      db().prepare(`SELECT 1 FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND ${UNUSABLE_TRASH_SQL}`).get(seen.version_id);
    if (!brokenTrash) return { seen, unchanged: true };
  }
  return { seen, unchanged: false };
}

/**
 * A file into the library once: one already taken at this size and mtime gives its version again (null when it was
 * never taken), anything else is ingested and remembered in `watch_seen`. `fresh` = whether it was ingested now.
 * Heavy I/O (copying and hashing) runs concurrently across distinct files and libraries; only the final DB dedup and
 * version commit acquires the per-library serial lock.
 */
export function takeFile(
  libraryId: string,
  f: WatchFolder & { blur?: Blur | null; proxy?: ProxyAnswer | null; skipBrokenTrash?: boolean },
  file: string,
  size: number,
  mtime: number,
): Promise<{ versionId: string | null; fresh: boolean }> {
  return serialFile(`${libraryId}\0${file}`, async () => {
    const initial = readSeenRow(libraryId, file, size, mtime, f.skipBrokenTrash);
    if (initial.unchanged) return { versionId: initial.seen!.version_id, fresh: false };
    const prep = await prepareIngest(f, file, size, mtime);
    try {
      return await serial(libraryId, async () => {
        const current = readSeenRow(libraryId, file, size, mtime, f.skipBrokenTrash);
        if (current.unchanged) return { versionId: current.seen!.version_id, fresh: false };
        const versionId = await commitIngest(libraryId, f, prep, size, current.seen?.version_id ?? null);
        db()
          .prepare(
            `INSERT INTO watch_seen (library_id, path, size, mtime, version_id) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (library_id, path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, version_id = excluded.version_id`,
          )
          .run(libraryId, file, size, mtime, versionId);
        return { versionId, fresh: true };
      });
    } finally {
      await rm(prep.staged, { force: true });
    }
  });
}

/** The AI's tool call gives up after about a minute: an import still going answers with what is in so far. */
export const IMPORT_WAIT_MS = 40_000;

// POST /api/library/import-folder { path, since?, libraryId?, collectionId? } → { libraryId, imported, scripts, working }. The
// media files in a folder on this computer (changed on or after `since`, epoch ms) go into the library now, read in
// place, and are remembered as seen, so neither a watch of the folder nor a second call takes them twice; the script
// files directly in that folder come back as text. For the AI ("take what I put in this folder today and edit it").
// The same checks as adding a watch folder, and never a whole disk or home folder. A file still being copied is left
// for the next call; files still hashing after IMPORT_WAIT_MS go on in the background (`working`: call again).
watchApp.post("/import-folder", async (c) => {
  const user = c.get("user");
  if (user.role === "visitor") return c.json({ error: "Not for guests", code: "forbidden" }, 403);
  const body = ((await c.req.json().catch(() => null)) ?? {}) as { path?: unknown; since?: unknown; libraryId?: unknown; collectionId?: unknown; device?: unknown };
  // The owner of a hosted server can also import on a connected computer.
  // Resolve ownership before deciding which filesystem to inspect.
  const storage = await storageOf(user.username);
  const host = hostHere(user.username);
  const ownerDevices = listDevices((d) => d.owner === user.username);
  const explicit = typeof body.device === "string" && body.device ? body.device : undefined;
  const source = typeof body.path === "string" ? body.path.trim() : "";
  const matches = new Set(storage.folders.filter((f) => underFolder(source, f.origin.path)).map((f) => f.origin.host));
  if (!explicit && matches.size > 1) return c.json({ error: "Choose the computer holding this folder", code: "ambiguous" }, 409);
  const selected = explicit ?? [...matches][0];
  const remote = selected && selected !== host && selected !== THIS_COMPUTER;
  if (remote && !ownerDevices.some((d) => d.id === selected)) return c.json({ error: "Computer not found", code: "not_found" }, 404);
  if (remote || !watchAllowed(user.username)) {
    const devices = ownerDevices;
    if (!devices.length) {
      return c.json({ error: "This server is not on your computer, so it cannot read your folders. Upload the files instead.", code: "forbidden" }, 403);
    }
    const libraryId = typeof body.libraryId === "string" ? body.libraryId : await ensureLibrary(user.username);
    if (!libraryId || !libraryRole(user.username, libraryId)) return c.json({ error: "Not found", code: "not_found" }, 404);
    const rawPath = typeof body.path === "string" ? body.path.trim() : "";
    if (!rawPath || (!rawPath.startsWith("/") && !rawPath.startsWith("~/")) || rawPath.split("/").includes("..") || /[\0\n\r]/.test(rawPath)) {
      return c.json({ error: "Path must be an absolute path", code: "invalid" }, 400);
    }
    const collectionId = typeof body.collectionId === "string" && body.collectionId ? body.collectionId : undefined;
    if (collectionId && !db().prepare("SELECT 1 FROM collections WHERE id = ? AND library_id = ?").get(collectionId, libraryId)) {
      return c.json({ error: "Collection not found in this library", code: "invalid" }, 400);
    }
    const want = remote ? selected : explicit;
    if (want && !devices.some((d) => d.id === want)) return c.json({ error: "Computer not found", code: "not_found" }, 404);
    if (!want && devices.length > 1) return c.json({ error: "Choose the computer holding this folder", code: "ambiguous" }, 409);
    const rank = (d: (typeof devices)[number]) => (isOnline(d.id) ? 4 : 0) + (d.kinds?.includes(FOLDER_IMPORT_KIND) ? 2 : 0);
    const dev = want
      ? devices.find((d) => d.id === want)!
      : [...devices].sort((a, b) => rank(b) - rank(a) || (b.lastSeen ?? 0) - (a.lastSeen ?? 0))[0]!;
    const st = storage;
    const of = await ofUser(user.username);
    const ws = workspaceOf(libraryId) ?? of?.(undefined);
    const inWs = (f: StorageFolder) => !ws || folderIn(f, (w) => (of ? of(w) : w) === ws);
    const pathOn = (f: StorageFolder) => (f.origin.host === dev.id ? f.mountPath ?? f.origin.path : f.reach[dev.id]?.path);
    const destination = importDestination(st, dev.id, ws, st.folders.filter((f) => useOf(f) === "media" && inWs(f) && !!pathOn(f)));
    const targetPath = destination && pathOn(destination);
    const mediaRootsOn = (f: StorageFolder) =>
      f.origin.host === dev.id ? [f.origin.path, ...(f.mountPath ? [f.mountPath] : [])] : f.reach[dev.id]?.path ? [f.reach[dev.id]!.path] : [];
    const allMedia = [...new Set(st.folders.filter((f) => useOf(f) === "media" && inWs(f)).flatMap(mediaRootsOn))];
    if (!targetPath && !allMedia.some((root) => underFolder(rawPath, root))) {
      return c.json({ error: "Connect the selected Media folder before importing", code: "waiting" }, 409);
    }
    const leaveOutPaths = st.folders
      .filter((f) => useOf(f) === "media" && f.leaveOut?.length)
      .flatMap((f) => mediaRootsOn(f).flatMap((root) => f.leaveOut!.map((name) => `${root.replace(/(.)\/+$/, "$1")}/${name}`)));
    const keepOut = [...new Set([...keptOut(st, dev.id), ...leaveOutPaths])];
    if (keepOut.some((k) => underFolder(rawPath, k))) return c.json({ error: LIBRARY_WORDS.notFootage, code: "invalid" }, 400);
    const cleanPath = rawPath.replace(/(.)\/+$/, "$1");
    const isStorageRoot = st.folders.some((f) => {
      const p = pathOn(f);
      return p && p.replace(/(.)\/+$/, "$1") === cleanPath;
    });
    const isMountedDisk = (dev.report?.machine?.disks ?? []).some(
      (dk) => dk.path.startsWith("/Volumes/") && dk.path.replace(/(.)\/+$/, "$1") === cleanPath,
    );
    const copyTo = importTarget(targetPath ? [targetPath] : [], path.basename(cleanPath)) ?? "";
    const blur = blurAtIntake(user.username, libraryId, undefined, collectionId);
    const needsBlur = (blur ?? (blursFaces(libraryId) ? "yes" : "no")) === "yes";
    const upload = uploadFor({ id: libraryId, collectionId, ...(blur ? { blur } : {}) });
    const send: "all" | "proxies" | "" = hostsOriginals(upload) ? "all" : hostsProxies(upload) ? "proxies" : "";
    const since = typeof body.since === "number" && Number.isFinite(body.since) ? body.since : 0;
    let res;
    try {
      res = await importFolderOnMac(
        user.username,
        { path: rawPath, since, copyTo, inPlace: allMedia, keepOut, blur: needsBlur, send, drive: isStorageRoot || isMountedDisk },
        dev.id,
      );
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e), code: "invalid" }, 400);
    }
    const leftOut = await leftOutFor(user.username, libraryId, res.device);
    const imported: { file: string; versionId?: string; error?: string }[] = [];
    const currentOf = (assetId: string) =>
      (db().prepare("SELECT current_version_id FROM assets WHERE id = ?").get(assetId) as { current_version_id: string | null } | undefined)?.current_version_id ?? undefined;
    for (const f of res.files) {
      if (leftOut(f.path) || (f.from && leftOut(f.from))) continue;
      if (keepOut.some((k) => underFolder(f.path, k))) continue;
      try {
        if (sendsFromComputer(libraryId, f.name, collectionId, blur)) {
          const trashed = db()
            .prepare(
              `SELECT 1 FROM asset_versions v JOIN assets a ON a.id = v.asset_id
               WHERE a.library_id = ? AND a.trashed_at IS NOT NULL AND NOT ${UNUSABLE_TRASH_SQL} AND (v.sha256 = ? OR (v.quick = ? AND v.bytes = ?) OR (v.quick IS NULL AND v.bytes = ? AND ((v.mac_device = ? AND v.mac_path = ?) OR (v.from_device = ? AND v.from_path = ?)))) LIMIT 1`,
            )
            .get(libraryId, `mac:${f.quick}`, f.quick, f.size, f.size, res.device, f.path, res.device, f.path);
          if (trashed) {
            imported.push({ file: f.path, error: "In the trash in the Media Library: restore it there to use it" });
            continue;
          }
          const r = sendLater(libraryId, user.username, {
            returnMatch: true,
            filename: f.name,
            size: f.size,
            fromPath: f.path,
            device: res.device,
            quick: f.quick,
            sha256: f.sha256,
            collectionId,
            blur,
          });
          const versionId = "versionId" in r ? r.versionId : r.matchedVersion ?? currentOf(r.duplicateOf);
          if ("duplicateOf" in r) await fileDuplicate(libraryId, user.username, r.duplicateOf, versionId, collectionId);
          imported.push(versionId ? { file: f.path, versionId } : { file: f.path, error: "Already in the Media Library" });
        } else {
          const r = await indexOnMac(libraryId, user.username, { ...f, device: res.device, collectionId, blur }, { reportTrashed: true });
          if ("versionId" in r) imported.push({ file: f.path, versionId: r.versionId });
          else if ("duplicateOf" in r) {
            const versionId = r.matchedVersion ?? currentOf(r.duplicateOf);
            imported.push(versionId ? { file: f.path, versionId } : { file: f.path, error: "Already in the Media Library" });
          } else if ("trashed" in r && r.trashed) {
            imported.push({ file: f.path, error: "In the trash in the Media Library: restore it there to use it" });
          } else {
            imported.push({ file: f.path, error: "Already in the Media Library" });
          }
        }
      } catch (e) {
        imported.push({ file: f.path, error: e instanceof Error ? e.message : String(e) });
      }
    }
    for (const err of res.errors) imported.push(err);
    return c.json({ libraryId, imported, scripts: res.scripts, working: res.working, copying: res.copying });
  }
  const libraryId = typeof body.libraryId === "string" ? body.libraryId : await ensureLibrary(user.username);
  if (!libraryId || !libraryRole(user.username, libraryId)) return c.json({ error: "Not found", code: "not_found" }, 404);
  const f = await checkFolder(libraryId, { path: expandHome(typeof body.path === "string" ? body.path.trim() : ""), mode: "reference", collectionId: body.collectionId }, user.username);
  if (typeof f === "string") return c.json({ error: f, code: "invalid" }, 400);
  if (await wholeDisk(f.path)) {
    return c.json({ error: `${f.path} is a whole disk or home folder: name the folder the files are in`, code: "invalid" }, 400);
  }
  const keep = await keepOutOf(user.username);
  if (keep.some((k) => inside(f.path, k))) return c.json({ error: LIBRARY_WORDS.notFootage, code: "invalid" }, 400);
  const since = typeof body.since === "number" && Number.isFinite(body.since) ? body.since : 0;
  const all = await readdir(f.path, { recursive: true, withFileTypes: true });
  const seen = all
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((p) => !path.relative(f.path, p).split(path.sep).some((s) => s.startsWith(".")));
  const editorDirs = editorDirsOf(seen.map((p) => path.relative(f.path, p)));
  // the owner's lists too, for a member's import (report.ts mediaForLibrary)
  const sources = listsHere(await mediaForLibrary(user.username, libraryId), host);
  const files = seen.filter((p) => !notFootage(path.relative(f.path, p), editorDirs) && !leftOutBy(sources, p, host) && !keep.some((k) => inside(p, k)));
  const fresh: { file: string; size: number; mtime: number; changed: number }[] = [];
  for (const file of files) {
    const s = await stat(file).catch(() => null);
    // a file copied in keeps its old mtime: the time it arrived here (birthtime, ctime) counts too
    const changed = s ? Math.max(s.mtimeMs, s.birthtimeMs, s.ctimeMs) : 0;
    if (s && s.size > 0 && changed >= since) fresh.push({ file, size: s.size, mtime: Math.floor(s.mtimeMs), changed });
  }
  // a RAW photo in a folder this server reads is left there: only a computer's own index takes one (RAW_FILE)
  const media = fresh.filter((x) => kindOf(x.file) !== "doc" && !RAW_FILE.test(x.file));
  if (media.length > IMPORT_MAX) return c.json({ error: `${media.length} files: import at most ${IMPORT_MAX} at a time (a narrower folder or a later since)`, code: "invalid" }, 400);
  // a file that changed in the last few seconds may still be copying: it counts once its size holds for 2 s
  const recent = media.filter((m) => Date.now() - m.changed < 10_000);
  const copying = new Set<string>();
  if (recent.length) {
    await new Promise((r) => setTimeout(r, 2000));
    for (const m of recent) if ((await stat(m.file).catch(() => null))?.size !== m.size) copying.add(m.file);
  }
  const imported: { file: string; versionId?: string; error?: string }[] = [];
  const eligible = media.filter((x) => !copying.has(x.file));
  const work = (async () => {
    // Pre-hash up to HASH_CONCURRENCY files in parallel so serial DB writes hit the (size, mtime) hash cache immediately
    await runBounded(eligible, HASH_CONCURRENCY, async (m) => {
      await hashFileCached(m.file, { size: m.size, mtime: m.mtime }).catch(() => {});
    });
    for (const m of eligible) {
      try {
        const { versionId, fresh: isNew } = await takeFile(libraryId, f, m.file, m.size, m.mtime);
        const live = versionId
          ? db().prepare("SELECT 1 FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.trashed_at IS NULL").get(versionId)
          : null;
        imported.push(live ? { file: m.file, versionId: versionId! } : { file: m.file, error: "In the trash in the Media Library: restore it there to use it" });
        if (isNew) libraryChanged(libraryId);
      } catch (e) {
        imported.push({ file: m.file, error: e instanceof Error ? e.message : String(e) });
      }
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise((r) => (timer = setTimeout(r, IMPORT_WAIT_MS)))]);
  clearTimeout(timer);
  const working = media.length - copying.size - imported.length;
  const scripts: { file: string; text: string }[] = [];
  // only the folder's own script files, never ones further down (a folder of footage holds its script at the top)
  for (const d of fresh.filter((x) => SCRIPT_RE.test(x.file) && path.dirname(x.file) === f.path).slice(0, 10)) {
    const text = await scriptText(d.file);
    if (text?.trim()) scripts.push({ file: d.file, text });
  }
  return c.json({ libraryId, imported: [...imported], scripts, working, copying: [...copying] });
});

/**
 * Whether a folder (its real path) would be read whole: a disk's own top folder (/, /Users, a drive mounted at
 * /Volumes/<name>) or the home folder. `drive`: a drive's own top folder is fine (a workspace's own Storage folder).
 */
export async function wholeDisk(real: string, drive = false): Promise<boolean> {
  const home = await realpath(os.homedir()).catch(() => os.homedir());
  const root = path.parse(real).root;
  if (real === root || real === home || path.dirname(real) === root) return true;
  return !drive && (await stat(real)).dev !== (await stat(path.dirname(real))).dev;
}

/**
 * Adds a folder to this account's Source media rows on this computer, in the library's workspace (the one folder list the
 * scan reads). A row already there for that workspace is kept as it is; the same folder in another workspace's row gets this
 * workspace too (one row per folder: its computer marks it with one id).
 */
/** A library's workspace (its settings' projectId), and the account's mapping for rows from before workspaces. */
const workspaceOf = (libraryId: string): string | undefined =>
  (db().prepare("SELECT json_extract(settings, '$.projectId') AS ws FROM libraries WHERE id = ?").get(libraryId) as { ws: string | null } | undefined)?.ws ?? undefined;
const ofUser = (username: string) => projectOf({ username } as SessionUser);

async function addSourceRow(username: string, folderPath: string, libraryId: string): Promise<void> {
  // the path as the storage routes keep it (not resolved): Projects and Exports rows are compared with it
  const real = expandHome(folderPath).replace(/(.)\/+$/, "$1");
  const of = await ofUser(username);
  // a library with no workspace of its own is the first brand's, as a row with none is (project-of.ts)
  const ws = workspaceOf(libraryId) ?? of?.(undefined);
  await changeStorage(username, (st) => {
    const same = st.folders.filter((g) => g.role === "footage" && onThisComputer(g) && g.origin.path === real);
    if (same.some((g) => folderIn(g, (w) => (of ? of(w) : w) === ws))) return "keep";
    // another workspace's row for this folder (one from before workspaces is the first brand's): this one joins it
    const shared = ws && of ? same.find((g) => placesOf(g, of) !== null) : undefined;
    if (shared && ws && of) {
      st.folders = st.folders.map((g) => (g === shared ? placedIn(g, [...placesOf(g, of)!, ws]) : g));
      return;
    }
    st.folders.push({ id: randomUUID(), role: "footage", name: path.basename(real), origin: { host: hostHere(username), path: real }, make: false, createdAt: Date.now(), reach: {}, ...(ws ? { workspace: ws } : {}) });
  });
}

/**
 * Takes this account's Source media rows on this computer at `paths` out of storage, unless `keepRow` says a library the
 * row fills still needs it (a row fills the libraries of its workspace, so it goes only when none of them keeps it).
 */
async function dropRows(username: string, paths: string[], keepRow: (libraryIds: string[]) => boolean, libraryId?: string): Promise<void> {
  const st = await storageOf(username);
  const gone = new Set<string>();
  // a row this library's workspace shares with others: that workspace leaves it, the others keep it
  const leave = new Set<string>();
  for (const f of st.folders) {
    if (f.role !== "footage" || !onThisComputer(f) || !paths.includes(expandHome(f.origin.path))) continue;
    if (!keepRow((await librariesOf(username, f, false)).map((l) => l.id))) gone.add(f.id);
    else if (libraryId) leave.add(f.id);
  }
  const of = leave.size ? await ofUser(username) : null;
  // a library with no workspace of its own is the first brand's (project-of.ts)
  const ws = libraryId && of ? (workspaceOf(libraryId) ?? of(undefined)) : undefined;
  if (gone.size || (leave.size && ws && of)) {
    await changeStorage(username, (s) => {
      s.folders = leaveRows(s.folders.filter((f) => !gone.has(f.id)), (f) => leave.has(f.id) && !!placesOf(f, of!)?.includes(ws!), ws, of);
    });
  }
}

/** Only the watch key: other settings (transcription and the rest) are written by other code. */
const writeWatch = (libraryId: string, folders: WatchFolder[]) => {
  db().prepare("UPDATE libraries SET settings = json_set(settings, '$.watch', json(?)) WHERE id = ?").run(JSON.stringify(folders), libraryId);
};

const expandHome = (p: string) => (p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p);

/**
 * Checks a folder for the account's Library footage list, read in place, and says why it is refused (null when it may be
 * added). It writes no row: the caller adds the Source media row (the Settings route writes it itself; the Library card
 * route calls addSourceRow). The Library card and setup's Folders step both come through here.
 */
export async function addWatchFolder(username: string, folderPath: string, libraryId?: string, copyTo?: string, pending = 0): Promise<string | null> {
  if (!watchAllowed(username)) return "This server is not on your computer, so it cannot read your folders. Upload the files instead.";
  const target = libraryId ?? (await ensureLibrary(username));
  if (!target) return "No library: try again later";
  if (!libraryRole(username, target)) return "Only the library's owner can add a folder";
  if (copyTo) return IN_PLACE_ONLY;
  const f = await checkFolder(target, { path: expandHome(folderPath), mode: "reference" }, username);
  if (typeof f === "string") return f;
  const current = (await footageOf(username, false)).get(target) ?? [];
  if (current.some((g) => g.path === f.path)) return null;
  if (current.length + pending >= MAX_FOLDERS) return `A library has up to ${MAX_FOLDERS} footage folders: remove one first`;
  return null;
}

/** The Workshop project a file in a Finals folder belongs to: the one whose subfolder holds it; null when none does. */
const finalsProjectIn = (f: WatchFolder, file: string): string | null => {
  const [dir, ...rest] = path.relative(f.path, file).split(path.sep);
  return f.projects && dir && rest.length && Object.hasOwn(f.projects, dir) ? f.projects[dir]! : null;
};

/** The Workshop project a library file came in for from a Finals folder (its version's place on this disk); null for any other. */
export function finalsProjectOf(libraryId: string, file: string): string | null {
  for (const f of foldersOf(libraryId)) {
    const id = f.projects ? finalsProjectIn(f, file) : null;
    if (id) return id;
  }
  return null;
}

/**
 * A Workshop project's folder in the Finals folder `root` on this disk: made when missing, and read from now on, its
 * files into the library's Finals (`collectionId`). One watch entry per Finals folder, listing its projects'
 * subfolders; the 20-folder limit is for footage folders. The subfolder's real path, or null when it can't be read here
 * (the reason is logged).
 */
export async function watchFinals(username: string, libraryId: string, root: string, dir: string, session: string, collectionId: string): Promise<string | null> {
  const refused = (why: string) => (console.warn(`[library] finals folder ${root}: ${why}`), null);
  if (!watchAllowed(username)) return null;
  if (!dir || dir === "." || dir === ".." || dir.includes("/") || dir.includes("\\") || dir.includes("\0")) return refused("invalid subfolder name");
  const expanded = expandHome(root);
  if (!path.isAbsolute(expanded)) return refused(`Not a full path: ${root || "(empty)"}`);
  // the account's own library, or its team owner's on Read & write: a Finals folder adds to it
  const as = await addRole(username, libraryId);
  if (as !== "owner" && as !== "member") return refused("this account may not add to that library");
  const data = await realpath(env.dataDir).catch(() => path.resolve(env.dataDir));
  const pre = await resolvedCandidate(expanded);
  if (inside(pre, data) || inside(data, pre)) return refused(`That folder holds the app's own data: ${root}`);
  try {
    await mkdir(path.join(expanded, dir), { recursive: true });
  } catch (e) {
    return refused(e instanceof Error ? e.message : String(e));
  }
  const real = await realpath(expanded);
  const current = foldersOf(libraryId);
  const had = current.find((g) => g.path === real);
  if (had && !had.projects) return refused("it is a footage folder of this library");
  if ((await footageOf(username, false)).get(libraryId)?.some((g) => g.path === real)) return refused("it is a footage folder of this library");
  // a member never points a subfolder another project already reads at their own (the owner's mapping stays)
  if (as === "member" && had?.projects?.[dir] && had.projects[dir] !== session) return refused("that subfolder is another project's");
  if (had?.projects?.[dir] !== session) {
    let entry = had;
    if (!entry) {
      const f = await checkFolder(libraryId, { path: real, mode: "reference", collectionId }, username);
      if (typeof f === "string") return refused(f);
      entry = f;
    }
    writeWatch(libraryId, [...current.filter((g) => g !== had), { ...entry, projects: { ...entry.projects, [dir]: session } }]);
    scanSoon();
  }
  return path.join(real, dir);
}

/** Stops watching a folder in any of the account's libraries (Settings → Devices: forget). The files already in the Library stay. */
export async function removeWatchFolder(username: string, folderPath: string, keep?: ReadonlySet<string>): Promise<void> {
  const p = expandHome(folderPath);
  const real = await realpath(p).catch(() => p);
  // a Library that still lists the folder keeps its row (the row fills it too)
  await dropRows(username, [real, p], (ids) => ids.some((id) => !!keep?.has(id)));
}

// ---- the scan ----------------------------------------------------------------------------------------------------

// files seen changing, by library and path: imported once unchanged for SETTLE_MS. In memory: a restart waits again.
const pending = new Map<string, { size: number; mtime: number; since: number }>();
// what the last walk of each folder found, by library and folder path: its media files, and how many are still to be
// taken (the status reads it; a walk per status read would be a walk per file taken). In memory: a restart walks again.
const walked = folderWalks;
/** The wait before a file is taken: short when it was already old the first time it was seen (or seen changed). */
const settleFor = (p: { mtime: number; since: number }) => (p.since - p.mtime > SETTLE_MS ? QUICK_SETTLE_MS : SETTLE_MS);

// the open pages hear of each file taken, at most once a second (a folder of thousands of small files)
const told = new Map<string, number>();
const tell = (libraryId: string) => {
  if (Date.now() - (told.get(libraryId) ?? 0) < 1000) return;
  told.set(libraryId, Date.now());
  libraryChanged(libraryId);
};

/** Media files under a folder: no hidden files or folders (.DS_Store, ._ files on external drives), no links. */
/**
 * The Projects and Exports folders on this account's computers: never footage, wherever they sit (a Projects folder inside a
 * Media folder included). The same list report.ts keeps out (its role, not its name).
 */
export async function keepOutOf(user: string): Promise<string[]> {
  const st = await storageOf(user);
  return st.folders.filter((f) => f.role !== "footage" && (f.origin.host === THIS_COMPUTER || isThisMachine(f.origin.host))).map((f) => f.origin.path);
}

/**
 * Media folders as this server's computer checks them (leftOutBy): every one on this computer ("this-computer" or any
 * account's device here, the owner's for a member's import) is `host`'s (hostHere), so only this computer's path of each
 * folder weighs, never another computer's path to the same folder.
 */
export const listsHere = (media: StorageFolder[], host: string): StorageFolder[] =>
  media.map((m) => (onThisComputer(m) ? { ...m, origin: { ...m.origin, host } } : m));

/** `media`'s Folders left out are checked on computer `o.host` (none: every computer's path); `o.dropped`, when given, gets
 *  the files they kept out (leaveWatched's moved-in check); a file one of the library's copies wrote (`o.copies`) is never
 *  left out. */
export async function filesIn(root: string, keepOut: string[] = [], media: StorageFolder[] = [], o: { dropped?: string[]; copies?: Set<string>; host?: string; counts?: { excluded: number } } = {}): Promise<string[]> {
  // Some Node releases descend into directory symlinks during recursive readdir.
  // Decide which directories to enter before enumerating their contents.
  const dirs = [root], seen: string[] = [];
  while (dirs.length) {
    const dir = dirs.pop()!;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!keepOut.some(k => inside(file, k))) dirs.push(file);
      } else if (entry.isFile() && kindOf(entry.name) !== "doc" && !RAW_FILE.test(entry.name)) seen.push(file);
    }
  }
  const editorDirs = editorDirsOf(seen.map((p) => path.relative(root, p)));
  return seen.filter((p) => {
    if (!notFootage(path.relative(root, p), editorDirs) && !keepOut.some((k) => inside(p, k))) {
      if (!leftOutBy(media, p, o.host) || o.copies?.has(p)) return true;
      o.dropped?.push(p);
    }
    if (o.counts) o.counts.excluded++;
    return false;
  });
}

interface PreparedIngest {
  file: string;
  mode: WatchFolder["mode"];
  staged: string;
  sha256: string;
  quick: string | null;
}

/** Phase 1 of ingest (concurrent I/O): copies into place/staging and computes sha256 + quick fingerprint. */
async function prepareIngest(
  f: WatchFolder & { copyTo?: string },
  file: string,
  size: number,
  mtime: number,
): Promise<PreparedIngest> {
  const target = f.mode === "reference" && f.copyTo ? await copyInto(f.path, f.copyTo, file, size) : file;
  await mkdir(stagingDir(), { recursive: true });
  const staged = path.join(stagingDir(), `watch-${randomUUID()}`);
  try {
    let sha256: string;
    let quick: string | null;
    if (f.mode === "copy") {
      if ((await freeBytes(stagingDir())) - size < diskReserve()) throw new Error("Not enough free disk space to copy it");
      await copyFile(target, staged);
      const [h, q] = await Promise.all([sha256File(staged), quickPrint(staged)]);
      sha256 = h;
      quick = q ?? null;
    } else {
      const hashed = await hashFileCached(target, target === file ? { size, mtime } : undefined);
      sha256 = hashed.sha256;
      quick = hashed.quick;
    }
    return { file: target, mode: f.mode, staged, sha256, quick };
  } catch (e) {
    await rm(staged, { force: true }).catch(() => {});
    throw e;
  }
}

/** Phase 2 of ingest (serialized per library): deduplicates by sha256/quick, links blob, and records the version atomically. */
async function commitIngest(
  libraryId: string,
  f: WatchFolder & { blur?: Blur | null; proxy?: ProxyAnswer | null; skipBrokenTrash?: boolean },
  prep: PreparedIngest,
  size: number,
  priorVersion: string | null,
): Promise<string> {
  const { file, mode, staged, sha256, quick } = prep;
  const dup = db()
    .prepare(
      `SELECT v.id, v.asset_id, v.state, v.source_key, v.source_path FROM asset_versions v JOIN assets a ON a.id = v.asset_id
       WHERE a.library_id = ? AND (v.sha256 = ? OR (v.quick = ? AND v.bytes = ?))
         ${f.skipBrokenTrash ? `AND NOT ${UNUSABLE_TRASH_SQL}` : ""}
       ORDER BY a.trashed_at IS NOT NULL, v.state = 'missing' DESC, v.created_at LIMIT 1`,
    )
    .get(libraryId, sha256, quick, size) as { id: string; asset_id: string; state: string; source_key: string; source_path: string | null } | undefined;
  // the same file read where it is (outside a left-out folder: filesIn and in-place keep those out): one hidden while it
  // waited is here after all
  if (dup) showHidden(dup.asset_id);
  // a referenced file gone from its path, here now (moved or renamed): it reads it here, and refreshMissing brings it back
  if (dup?.state === "missing" && dup.source_path && mode === "reference") await pointSource(dup.id, dup.source_key, file);
  // already in the library (a browser upload of it, the same file in another folder), or in its trash: it stays there
  if (dup) return dup.id;
  if (outputMatch(db(), libraryId, sha256, quick ?? undefined, size)) throw new Error("Already filed as finished work");

  const prior = priorVersion
    ? (db()
        .prepare("SELECT a.id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.library_id = ? AND a.trashed_at IS NULL")
        .get(priorVersion, libraryId) as { id: string } | undefined)
    : undefined;
  const versionId = randomUUID();
  const sourceKey = `libraries/${libraryId}/v/${versionId}/source`;
  // Note: reference = a link under the blob key, so the worker and media routes read it like any blob; a remote
  // store (S3) can't hold a link, and hosted servers don't watch folders
  if (mode === "reference") await symlink(file, staged);
  await blobs.put(sourceKey, staged); // a rename: same disk as the blobs
  const d = db();
  d.exec("BEGIN IMMEDIATE");
  try {
    recordVersion(d, {
      libraryId,
      assetId: prior?.id,
      versionId,
      sourceKey,
      sourcePath: mode === "reference" ? file : null,
      filename: file,
      size,
      sha256,
      by: f.addedBy,
      collectionId: prior ? null : f.collectionId, // a new version stays where the asset is
      blur: f.blur ?? blurAtIntake(f.addedBy, libraryId, undefined, f.collectionId), // a file picked by hand (in-place) carries the import's answer; a watched Finals folder's is kept as filmed where its sender may keep one
      proxy: f.proxy ?? null,
    });
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    await blobs.delete(sourceKey);
    throw e;
  }
  wakeWorker();
  return versionId;
}

/**
 * One file of a copied folder into its place: `<copyTo>/<root's own name>/<its path below root>`. Never over
 * another file: a name in use gets " 2", " 3"... The copy keeps the original's dates. It is written under a hidden name
 * (the scan skips those, and the Library's Footage folder may itself be watched) and gets its own name when whole. A file
 * already there with the same size and date is this one, copied before a restart. Returns the copy's path.
 */
export async function copyInto(root: string, copyTo: string, file: string, size: number): Promise<string> {
  const want = path.join(copyTo, path.basename(root), path.relative(root, file));
  const { dir, name, ext } = path.parse(want);
  const nth = (n: number) => (n === 1 ? want : path.join(dir, `${name} ${n}${ext}`));
  // the copy folder was made when it was picked: gone means its disk is out, and making it again would put the copy on the startup disk
  if (!(await isDir(copyTo))) throw new Error(`The folder to copy into can't be found (its disk isn't connected, or the folder was moved): ${copyTo}`);
  const src = await stat(file);
  await mkdir(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const there = await stat(nth(n)).catch(() => null);
    if (!there) break;
    // dates come back a little off (a millisecond on Linux, two seconds on an exFAT card)
    if (there.size === size && Math.abs(there.mtimeMs - src.mtimeMs) < 2000) return nth(n);
  }
  if ((await freeBytes(dir)) - size < diskReserve()) throw new Error("Not enough free disk space to copy it");
  const tmp = path.join(dir, `.${name}${ext}.copying`);
  try {
    await copyFile(file, tmp, constants.COPYFILE_FICLONE); // a clone where the disk can (same APFS volume), else a copy
    await utimes(tmp, src.atime, src.mtime);
    for (let n = 1; ; n++) {
      try {
        await link(tmp, nth(n)); // fails on a name in use: nothing is overwritten
        return nth(n);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
        // Note: a drive with no hard links (exFAT): a move after a look, EXDEV-safe across filesystems
        if (await stat(nth(n)).catch(() => null)) continue;
        await moveFile(tmp, nth(n));
        return nth(n);
      }
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * Clips this watch took in from files a Media folder now leaves out (`media`, leftOutBy), over the whole library: into the
 * trash as a computer's scan does (report.ts settleLeft), unless a copy of the clip is still read in any of its folders
 * (`live`: this pass's files) or found elsewhere. A version whose own file just went from where it read it, in a folder
 * read now (`read`), with the size and time of a file now in a left-out folder (`dropped`), was moved in there: it
 * counts as left out too. The left-out files are no copy any more, and a version that read one reads its own copy that
 * keeps the clip from now on. A file one of the library's copies wrote (`copies`) is never left out. True when one moved
 * to the trash.
 */
/** Each library's left-out files as last read, `${size}:${mtime}` by path (leaveWatched's moved-in look). */
const droppedSeen = new Map<string, Map<string, string>>();
/** Each library's files gone from where they were at its last pass (leaveWatched): a new one clears droppedSeen. */
const vanishedSeen = new Map<string, Set<string>>();

async function leaveWatched(
  libraryId: string,
  media: StorageFolder[],
  host: string,
  seen: { live: Set<string>; dropped: string[]; read: string[]; unread: string[]; unseen: Set<string>; finals: string[] },
  copies: Set<string>,
  now: number,
): Promise<boolean> {
  const { live, dropped, read, unread, unseen, finals } = seen;
  if (!media.some((m) => m.leaveOut?.length)) return false;
  const rows = db()
    .prepare(
      `SELECT w.path, w.size, w.mtime, w.version_id, v.asset_id, v.source_key, v.source_path, v.state FROM watch_seen w
         JOIN asset_versions v ON v.id = w.version_id JOIN assets a ON a.id = v.asset_id
       WHERE w.library_id = ? AND a.trashed_at IS NULL`,
    )
    .all(libraryId) as { path: string; size: number; mtime: number; version_id: string; asset_id: string; source_key: string; source_path: string | null; state: string }[];
  // a Finals folder is read with no lists (scanFolders): a final is never left out, whatever its project folder is named
  const under = (roots: string[]) => (p: string) => roots.some((root) => p.startsWith(root + path.sep));
  const inFinals = under(finals);
  const out = new Set(rows.filter((r) => !inFinals(r.path) && leftOutBy(media, r.path, host) && !copies.has(r.path)).map((r) => r.path));
  // moved in: only while a version's own file just went from where it read it (never a copy that went), in a folder read now
  const inRead = under(read);
  // a file gone from a folder read now whose size and time a file new to the watch has (`unseen`): renamed or moved
  // there, so the watch takes it in at its new path (ingest points the version there); never moved into a left-out folder
  const renamed = (r: { path: string; size: number; mtime: number }) => !live.has(r.path) && inRead(r.path) && unseen.has(`${r.size}:${r.mtime}`);
  const vanished = rows.filter((r) => r.source_path === r.path && !out.has(r.path) && !live.has(r.path) && inRead(r.path) && !renamed(r));
  // each left-out file's size and time, read once and kept while it stays left out (a file deleted long ago keeps
  // `vanished` non-empty: no pass reads thousands of left-out files again)
  const known = droppedSeen.get(libraryId) ?? new Map<string, string>();
  droppedSeen.set(libraryId, known);
  // a file that went this pass may have gone into a left-out folder in place of one read before: all are read again then
  const before = vanishedSeen.get(libraryId);
  if (vanished.some((r) => !before?.has(r.path))) known.clear();
  vanishedSeen.set(libraryId, new Set(vanished.map((r) => r.path)));
  const still = new Set(dropped);
  for (const p of known.keys()) if (!still.has(p)) known.delete(p);
  for (const p of vanished.length ? dropped : []) {
    let at = known.get(p);
    if (at === undefined) {
      const st = await stat(p).catch(() => null);
      if (!st) continue;
      known.set(p, (at = `${st.size}:${Math.floor(st.mtimeMs)}`));
    }
    for (const r of vanished) if (`${r.size}:${r.mtime}` === at) out.add(r.path);
  }
  // a clip hidden while it waited (report.ts hideLeft) with a copy read here now: shown again
  const hidden = new Set((db().prepare("SELECT id FROM assets WHERE library_id = ? AND left_hidden_at IS NOT NULL").all(libraryId) as { id: string }[]).map((x) => x.id));
  if (hidden.size) for (const r of rows) if (hidden.has(r.asset_id) && live.has(r.path) && !out.has(r.path) && !copies.has(r.path)) showHidden(r.asset_id);
  if (!out.size) return false;
  const assets = new Set(rows.filter((r) => out.has(r.path)).map((r) => r.asset_id));
  // a clip with a copy read here stays, and so does one with a file in a folder not read this pass (its drive away: unknown,
  // never gone); each version reads its own copy (never another version's, never one of the library's copies)
  // (`sure`: kept on a copy known now; one kept only on a folder not read is hidden until it is: a privacy list)
  const kept = new Set<string>();
  const sure = new Set<string>();
  const copyOf = new Map<string, string>();
  const inUnread = (p: string) => unread.some((root) => p.startsWith(root + path.sep));
  for (const r of rows) {
    if (out.has(r.path) || copies.has(r.path) || !assets.has(r.asset_id)) continue;
    if (inUnread(r.path)) kept.add(r.asset_id);
    if (renamed(r)) [kept, sure].forEach((s) => s.add(r.asset_id));
    if (!live.has(r.path)) continue;
    [kept, sure].forEach((s) => s.add(r.asset_id));
    if (!copyOf.has(r.version_id)) copyOf.set(r.version_id, r.path);
  }
  const hide = db().prepare("UPDATE assets SET left_hidden_at = ? WHERE id = ? AND left_hidden_at IS NULL");
  const copyKnown = knownCopy();
  for (const a of kept) {
    // a copy known elsewhere (a verified place on a computer) shows it: never hidden and shown again every pass
    if (sure.has(a) || copyKnown(a, media)) showHidden(a);
    else hide.run(now, a);
  }
  // the place this computer had at that file (serverPlace): by its version, so the key finds it; one gone already stays
  const gone = db().prepare("UPDATE version_places SET state = 'gone', gone_at = ? WHERE version_id = ? AND kind = 'original' AND source = 'server-disk' AND path = ? AND state <> 'gone'");
  for (const r of rows.filter((x) => out.has(x.path))) {
    gone.run(now, r.version_id, r.path);
    const copy = copyOf.get(r.version_id);
    if (copy && r.source_path === r.path) await pointSource(r.version_id, r.source_key, copy);
  }
  return settleLeft([...assets].filter((a) => !kept.has(a)), now, "watch", media).length > 0;
}

/** One pass over a library's watch folders. Returns how many files it took in (new versions or known duplicates). */
interface ScanResult { took: number; settling: number; failed: number }
const scanResult = (): ScanResult => ({ took: 0, settling: 0, failed: 0 });

async function scanLibrary(libraryId: string, now: number, folders: WatchFolder[], result: ScanResult): Promise<number> {
  try {
    return await scanFolders(libraryId, now, folders, result);
  } finally {
    takingClips.delete(libraryId);
  }
}

async function scanFolders(libraryId: string, now: number, folders: WatchFolder[], result: ScanResult): Promise<number> {
  const settling = new Set<string>();
  let took = 0;
  // the Folders left out, over every folder of the library at once (leaveWatched)
  const pass = { live: new Set<string>(), dropped: [] as string[], read: [] as string[], unread: [] as string[], unseen: new Set<string>(), finals: [] as string[] };
  let media: StorageFolder[] = [];
  let host: string = THIS_COMPUTER;
  // the copies' files, read once a folder of the library has a list (nothing to tell apart before that)
  let copies: Set<string> | undefined;
  for (const f of folders) {
    // files come in as the owner who added the folder, while the library is still theirs; never as anyone else
    if (!libraryRole(f.addedBy, libraryId)) continue;
    let files: string[];
    const counts = { known: 0, indexed: 0, excluded: 0, settling: 0 };
    const folderKey = `${libraryId}\0${f.path}`;
    try {
      // a Finals folder (f.projects) is read in its projects' subfolders, which may sit in an Exports folder: nothing is kept out there
      const here = hostHere(f.addedBy);
      const lists = f.projects ? [] : listsHere(await mediaFoldersOf(f.addedBy), here);
      if (!copies && lists.some((m) => m.leaveOut?.length)) copies = copyFilesOn([THIS_COMPUTER, ...listDevices((d) => isThisMachine(d.id)).map((d) => d.id)]);
      // the lists are known whether or not the folder can be read: one away still has its clips judged (kept, hidden)
      if (!media.length && lists.length) [media, host] = [lists, here];
      files = await filesIn(f.path, f.projects ? [] : await keepOutOf(f.addedBy), lists, { dropped: pass.dropped, copies, host: here, counts });
      for (const p of files) pass.live.add(p);
      pass.read.push(f.path);
      if (f.projects) pass.finals.push(f.path);
      // a Finals folder: only the files in its projects' subfolders (renders and downloads beside them are not finals)
      if (f.projects) files = files.filter((p) => !!finalsProjectIn(f, p));
    } catch {
      if (!f.projects) result.failed++;
      const previous = walked.get(folderKey);
      walked.set(folderKey, { files: 0, adding: 0, failed: 1 });
      if (!previous?.failed) libraryChanged(libraryId);
      pass.unread.push(f.path);
      continue; // unplugged or unreadable: its referenced files turn missing in refreshMissing
    }
    // how many of this folder's files are still to be taken, counted down as each comes in
    const before = walked.get(folderKey);
    let adding = 0, failed = 0;
    const count = (n: number) => {
      adding = n;
      walked.set(folderKey, { files: files.length, adding, counts: { ...counts }, ...(failed ? { failed } : {}) });
    };
    const waiting = new Set<string>();
    const { stats: fileStats } = await batchStatByFolder(files);
    for (const file of files) {
      const s = fileStats.get(file);
      if (!s) { failed++; continue; }
      const size = s.size;
      const mtime = Math.floor(s.mtimeMs);
      const seen = db().prepare("SELECT size, mtime, version_id FROM watch_seen WHERE library_id = ? AND path = ?").get(libraryId, file) as
        | { size: number; mtime: number; version_id: string | null }
        | undefined;
      const key = `${libraryId}\0${file}`;
      if (!seen) pass.unseen.add(`${size}:${mtime}`);
      if (seen && seen.size === size && seen.mtime === mtime) {
        counts.known++;
        pending.delete(key);

        continue;
      }
      if (!size) {
        pending.delete(key);
        if (!f.projects) { settling.add(file); counts.settling++; }
        continue;
      }
      waiting.add(file);
      const p = pending.get(key);
      if (!p || p.size !== size || p.mtime !== mtime) pending.set(key, { size, mtime, since: now });
    }
    const settled: { file: string; key: string; size: number; mtime: number }[] = [];
    for (const file of waiting) {
      const key = `${libraryId}\0${file}`;
      const p = pending.get(key);
      if (!p || now - p.since < settleFor(p)) {
        if (!f.projects) { settling.add(file); counts.settling++; }
        continue;
      }
      pending.delete(key);
      settled.push({ file, key, size: p.size, mtime: p.mtime });
    }
    count(waiting.size);
    if (!before || before.files !== files.length || before.adding !== adding ||
        before.counts?.excluded !== counts.excluded || before.counts?.known !== counts.known ||
        before.counts?.settling !== counts.settling) tell(libraryId);
    // takeFile hashes concurrently before the serialized commit. Don't make the first
    // playable file wait for every other hash (or evict early entries from the cache).
    if (settled.length) {
      takingClips.add(libraryId);
      await runBounded(settled, INGEST_CONCURRENCY, async (item) => {
        try {
          // through the same queue as the AI's imports, which may have taken this file meanwhile
          if ((await takeFile(libraryId, f, item.file, item.size, item.mtime)).fresh) {
            took++;
            if (!f.projects) result.took++;
          }
          counts.indexed++;
        } catch (e) {
          failed++;

          console.error("[library] watch:", item.file, e instanceof Error ? e.message : e); // tried again once it settles again
        }
        count(adding - 1);
        tell(libraryId);
      });
    }
    if (!f.projects) result.failed += failed;
    if (before?.failed !== walked.get(folderKey)?.failed || (before?.adding && !adding)) libraryChanged(libraryId);
  }
  result.settling = settling.size;
  // a file moved, removed or in a folder this pass did not read is not waiting any more: its settle timer goes
  const prefix = `${libraryId}\0`;
  for (const key of pending.keys()) {
    if (key.startsWith(prefix) && !pass.live.has(key.slice(prefix.length))) {
      pending.delete(key);

    }
  }
  // a folder taken off the list keeps its walk's count otherwise (stillToCome reads only the listed folders)
  const listed = watchedFolders.get(libraryId) ?? new Set<string>();
  for (const key of [...walked.keys()]) if (key.startsWith(prefix) && !listed.has(key.slice(prefix.length))) walked.delete(key);
  // no list left in the library: what the watch hid while a folder was unread is shown again (nothing would show it else)
  const unhid = copies ? 0 : Number(db().prepare("UPDATE assets SET left_hidden_at = NULL WHERE library_id = ? AND left_hidden_at IS NOT NULL AND left_hidden_on IS NULL").run(libraryId).changes);
  if ((copies && (await leaveWatched(libraryId, media, host, pass, copies, now))) || took || unhid) libraryChanged(libraryId);
  return took;
}

/**
 * A referenced original's place on the computer this server runs on (version_places, source 'server-disk', folder ''):
 * found while the file is there, gone once it is not (the version turns `missing` too). Only where that computer is
 * paired (the person's device whose report names this machine); a server with none keeps the version state alone.
 */
function serverPlace(versionId: string, owner: string, file: string, st: { size: number; mtimeMs: number } | null, now = Date.now()): void {
  const device = listDevices((d) => d.owner === owner && isThisMachine(d.id))[0]?.id;
  if (!device) return;
  db()
    .prepare(
      `INSERT INTO version_places (version_id, device, kind, folder_id, path, bytes, mtime, state, source, confirmed_at, checked_at, gone_at)
       VALUES (?, ?, 'original', '', ?, ?, ?, ?, 'server-disk', ?, ?, ?)
       ON CONFLICT (version_id, device, kind, folder_id) DO UPDATE SET path = excluded.path, bytes = excluded.bytes, mtime = excluded.mtime,
         state = CASE WHEN excluded.state = 'gone' THEN 'gone' WHEN version_places.state = 'verified' AND version_places.mtime = excluded.mtime THEN 'verified' ELSE 'found' END,
         confirmed_at = COALESCE(excluded.confirmed_at, version_places.confirmed_at), checked_at = excluded.checked_at, gone_at = excluded.gone_at
       -- written when something changed: a scan of a big library is not a write per file
       WHERE (excluded.state = 'gone') <> (version_places.state = 'gone') OR version_places.mtime IS NOT excluded.mtime OR version_places.path <> excluded.path`,
    )
    .run(versionId, device, file, st?.size ?? null, st ? Math.round(st.mtimeMs) : null, st ? "found" : "gone", st ? now : null, now, st ? null : now);
}

/**
 * Referenced originals that went away turn `missing`; ones that came back return to `ready`, or to `processing` with
 * their failed jobs queued again (the worker fails a job whose file is gone). Rows and files are never deleted here.
 * A trashed clip is left as it is: its file may go with it, which is no fault; it is checked again once restored.
 */
async function refreshMissing(): Promise<void> {
  const refs = db()
    .prepare("SELECT v.id, v.state, v.source_path, v.created_by, a.library_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.source_path IS NOT NULL AND a.trashed_at IS NULL")
    .all() as { id: string; state: string; source_path: string; created_by: string; library_id: string }[];
  if (!refs.length) return;
  const { stats } = await batchStatByFolder(refs.map((v) => v.source_path));
  let woken = false;
  for (const v of refs) {
    const st = stats.get(v.source_path) ?? null;
    const there = !!st;
    serverPlace(v.id, v.created_by, v.source_path, st);
    if (!there && v.state !== "missing") {
      db().prepare("UPDATE asset_versions SET state = 'missing' WHERE id = ?").run(v.id);
      libraryChanged(v.library_id);
    }
    if (there && v.state === "missing") {
      const jobs = db().prepare("SELECT kind, state, actor FROM jobs WHERE version_id = ?").all(v.id) as { kind: string; state: string; actor: string | null }[];
      for (const j of jobs) {
        if (j.state === "failed") {
          enqueueJob(db(), v.library_id, v.id, j.kind, j.actor);
          woken = true;
        }
      }
      if (!jobs.length) {
        enqueueJob(db(), v.library_id, v.id, "probe", v.created_by);
        woken = true;
      }
      // done and needs_key jobs don't hold a version back; the worker sets `ready` when the rest are through. Read after the
      // queueing: a failed job whose output is there now reads done (jobs.ts HAVE), and holds nothing back
      const open = !jobs.length || !!db().prepare("SELECT 1 FROM jobs WHERE version_id = ? AND state IN ('queued', 'running')").get(v.id);
      db().prepare("UPDATE asset_versions SET state = ? WHERE id = ?").run(open ? "processing" : "ready", v.id);
      libraryChanged(v.library_id);
    }
  }
  if (woken) wakeWorker();
}

/** One scan of every library's watch folders, then the missing check. Returns how many files came in. */
export async function scanWatchFolders(now = Date.now(), results = new Map<string, ScanResult>()): Promise<number> {
  if (!watchAllowed()) return 0;
  const footage = await footageByLibrary(true);
  const lists = new Map((db().prepare("SELECT id FROM libraries").all() as { id: string }[]).map((l) => [l.id, [...(footage.get(l.id) ?? []), ...finalsOf(l.id)]]));
  watchedFolders.clear();
  for (const [id, list] of lists) watchedFolders.set(id, new Set(list.map((f) => f.path)));
  const totals = new Map<string, number>();
  await runBounded([...lists.entries()], LIBRARY_SCAN_CONCURRENCY, async ([id, list]) => {
    const result = scanResult();
    results.set(id, result);
    try {
      totals.set(id, await scanLibrary(id, now, list, result));
    } catch (e) {
      result.failed++;
      console.error("[library] scan:", e);
    }
  });
  await refreshMissing();
  // a clip hidden on a computer that stopped reporting goes to the trash (report.ts settleSilent)
  for (const l of await settleSilent(now)) libraryChanged(l);
  return [...totals.values()].reduce((sum, n) => sum + n, 0);
}

const dirWatchers = new Map<string, FSWatcher>();
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let watchExitHookRegistered = false;

function ensureWatchExitHook(): void {
  if (watchExitHookRegistered) return;
  watchExitHookRegistered = true;
  process.once("exit", stopWatchDirWatchers);
}

function scheduleDebouncedScan(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    scanSoon();
  }, WATCH_DEBOUNCE_MS);
  debounceTimer.unref?.();
}

/**
 * Synchronizes non-persistent `fs.watch` directory watchers with the active watch directory set.
 * Watches subdirectories recursively where supported and falls back to top-level watching or the
 * periodic 30s scan loop on platforms/filesystems where recursive or native watching is unavailable.
 */
export function syncDirWatchers(dirs: Iterable<string>): void {
  const desired = new Set(dirs);
  if (desired.size > 0) ensureWatchExitHook();
  for (const [dir, watcher] of dirWatchers) {
    if (!desired.has(dir)) {
      try {
        watcher.close();
      } catch {}
      dirWatchers.delete(dir);
    }
  }
  for (const dir of desired) {
    if (dirWatchers.has(dir)) continue;
    try {
      let watcher: FSWatcher;
      try {
        watcher = fsWatch(dir, { persistent: false, recursive: true }, () => scheduleDebouncedScan());
      } catch {
        watcher = fsWatch(dir, { persistent: false }, () => scheduleDebouncedScan());
      }
      watcher.on("error", () => {
        try {
          watcher.close();
        } catch {}
        dirWatchers.delete(dir);
      });
      dirWatchers.set(dir, watcher);
    } catch {
      // Unsupported filesystem or unavailable directory: periodic scan fallback remains active
    }
  }
}

/** Closes all active `fs.watch` directory watchers and cancels any pending debounce timer. */
export function stopWatchDirWatchers(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  for (const watcher of dirWatchers.values()) {
    try {
      watcher.close();
    } catch {}
  }
  dirWatchers.clear();
}

let wake: (() => void) | undefined;
let asked = false;
/** Look at the folders now, not at the next half minute: a folder was just added. A scan under way is followed by another. */
export function scanSoon(): void {
  asked = true;
  wake?.();
}

/** Those waiting for a scan that starts after they asked (scanNow), told how many files it took in. */
let waiting: { id: string; done: (result: ScanResult) => void }[] = [];
/**
 * Look for new files now (the Library's ⋯ menu): the next scan, started at once, how many files it took in, and how many
 * new ones still wait to settle (a copy still being written goes in once it stops changing). A scan under way is not
 * counted: the one asked for starts after it. Never resolves on a server that may not watch; ask watchAllowed first.
 */
export function scanNow(id: string): Promise<ScanResult> {
  return new Promise((done) => {
    waiting.push({ id, done });
    scanSoon();
  });
}

/**
 * Scans now and again after the last scan ends (never two at once): at once when asked (scanSoon) or on debounced
 * fs.watch events, after 5 s while a file waits its short turn, else after 30 s. Does nothing on a server that may not watch.
 */
export function startWatchFolders(): void {
  if (!watchAllowed()) return;
  ensureWatchExitHook();
  const loop = async () => {
    wake = undefined;
    asked = false;
    // the ones that asked before this scan began hear its count (scanNow)
    const told = waiting;
    waiting = [];
    const results = new Map<string, ScanResult>();
    let failed = false;
    try {
      await scanWatchFolders(Date.now(), results);
      const allDirs = new Set<string>();
      for (const set of watchedFolders.values()) for (const dir of set) allDirs.add(dir);
      syncDirWatchers(allDirs);
    } catch (e) {
      failed = true;
      console.error("[library] watch:", e);
    }
    for (const { id, done } of told) {
      const result = results.get(id) ?? scanResult();
      done(failed ? { ...result, failed: result.failed + 1 } : result);
    }
    const quick = [...pending.values()].some((p) => settleFor(p) === QUICK_SETTLE_MS);
    const timer = setTimeout(loop, asked ? 0 : quick ? QUICK_SETTLE_MS : SCAN_MS);
    timer.unref();
    wake = () => {
      clearTimeout(timer);
      void loop();
    };
  };
  void loop();
}
