import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import type { MadeProxy, WorkClaimBody, WorkOffline } from "../../contracts/work";
import { PROXY_QUALITIES, type ProxyQuality } from "../../contracts/library";
import { env } from "../lib/env";

/**
 * The proxy cache on a computer that runs steps for a server: $DATA_DIR/proxies/<account>/<version>.mp4, one per account
 * signed in to that server (the worker's DATA_DIR is that server's folder; the account is the one the claim answer
 * names), so a second account on the same computer never reads the first's proxies. Kept until emptied (no deleting by
 * age). A download in progress is <version>.mp4.part, kept on Cancel so the next try resumes it. An original kept offline
 * is <version>.original (its own .part while it comes). A file's mtime is when a step last used it: with a size limit
 * (CT_PROXY_LIMIT, bytes) the least recently used go first, never one kept offline (offline.json, the server's list from
 * the last claim) or kept here (kept.json: a proxy this computer made for a file it keeps, Upload off). Design 6.3.
 */

let account: string | null = null;
let firstClaim = false;
// the Mac's Download location (Settings → Storage › This computer) comes in as CT_PROXY_DIR (apps/mac Worker.swift), also
// while its disk is not connected: only with none ever chosen is the cache the default folder under the data folder
const legacy = () => path.join(env.dataDir, "proxies");
const root = () => process.env.CT_PROXY_DIR || legacy();

/** What a job says while the Download location's disk is not connected (docs/media-library-proxies-prd.md R9). */
export const NEEDS_DISK = "Needs the Download location's disk";

/**
 * A Download location was chosen and its disk is not connected: a folder under /Volumes whose volume is not mounted (as
 * apps/mac CacheFolder.connected). The cache is then not there: nothing is read from it, nothing is kept, and nothing
 * goes to the internal disk in its place. Asked at each use, as a disk comes and goes while a worker runs.
 */
export function cacheAway(): boolean {
  const volume = /^\/Volumes\/[^/]+/.exec(process.env.CT_PROXY_DIR ?? "")?.[0];
  if (!volume) return false;
  try {
    // a mounted volume is a disk of its own; a folder a disk left behind is on the disk /Volumes is on
    return statSync(volume).dev === statSync("/Volumes").dev;
  } catch {
    return true;
  }
}

/**
 * A cache file: the version it is, `<version>.mp4` (a proxy) or `<version>.original`, and whether it is still a `.part`.
 * shortcut: version ids have no dots, so the greedy id is the version; upgrade to a separate folder for originals if one ever does.
 */
const CACHED = /^(.+)\.(mp4|original)(\.part)?$/;

/**
 * The account this worker runs for, from the claim answer (WorkClaim.account; one per worker, as its token is). The first
 * time, the cache of before there was one per account goes: whose proxies they were is unknown, so none is handed on.
 */
export function setCacheAccount(name: string): void {
  if (account === name) return;
  account = name;
  firstClaim = true;
  // only the old default folder: a folder the person picked may hold footage of theirs, so it is never swept
  let names: string[] = [];
  try {
    names = readdirSync(legacy());
  } catch {
    // no cache yet
  }
  for (const n of names) if (CACHED.test(n)) rmSync(path.join(legacy(), n), { force: true });
  rmSync(path.join(env.dataDir, "offline.json"), { force: true });
}

/**
 * The first claim after the update trims a cache already over the limit, sparing what is kept offline or here (UNIFIED-PRD
 * §4.7). Once per account; the claim's offline list is read first, so it spares what that list names.
 */
export function trimOnFirstClaim(): string[] {
  if (!firstClaim) return [];
  firstClaim = false;
  return trimCache();
}

/** This account's cache folder; known once a claim answered, and not there while the Download location's disk is away. */
export const proxiesDir = () => {
  if (!account) throw new Error("The proxy cache is known once the server names the account");
  if (cacheAway()) throw new Error(NEEDS_DISK);
  return path.join(root(), encodeURIComponent(account).replace(/^\./, "%2E"));
};

/** The account's preview segments (editor/segcache.ts): counted and emptied with its proxies. A dot name is never an account's. */
export const segmentsDir = () => path.join(proxiesDir(), ".segments");

/** Rendered Review previews kept on this computer for instant local playback; counted and emptied with its proxies. */
export const reviewsDir = () => path.join(proxiesDir(), ".reviews");

/**
 * Keeps a local copy of a rendered Review preview inside this account's cache so Review plays off disk instead of
 * streaming back from the server. Each render gets a unique name so older versions stay intact for version switching
 * and Compare. Respects the disk floor and cache size limit; returns undefined if no cache is ready or space is tight.
 */
export async function keepReviewPreview(editId: string, variant: string, file: string): Promise<string | undefined> {
  if (!account || cacheAway() || !safeName(editId) || !safeName(variant)) return undefined;
  const bytes = sizeOf(file);
  if (bytes == null) return undefined;
  try {
    if (!roomForReview(bytes)) return undefined;
    const dir = reviewsDir();
    await mkdir(dir, { recursive: true });
    const dest = path.join(dir, `${editId}-${variant}-${Date.now().toString(36)}.mp4`);
    const tmp = `${dest}.part`;
    await copyFile(file, tmp);
    await rename(tmp, dest);
    trimReviews(cacheLimit(), dest);
    return dest;
  } catch {
    return undefined;
  }
}

/** Cached Review preview files in .reviews/, oldest first. */
function reviewEntries(keep?: string): { file: string; size: number; used: number }[] {
  const dir = reviewsDir();
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".mp4"))
    .flatMap((n) => {
      const f = path.join(dir, n);
      if (f === keep) return [];
      try {
        const s = statSync(f);
        return s.isFile() ? [{ file: f, size: s.size, used: s.mtimeMs }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.used - b.used);
}

/** Evicts oldest cached Review previews (never `keep`) while total cache bytes exceed `limit`. */
function trimReviews(limit: number, keep?: string): void {
  if (!limit || !account || cacheAway()) return;
  let total = entries().reduce((n, e) => n + e.size, 0) + dirBytes(segmentsDir()) + dirBytes(reviewsDir());
  if (total <= limit) return;
  for (const f of reviewEntries(keep)) {
    if (total <= limit) break;
    rmSync(f.file, { force: true });
    total -= f.size;
  }
  if (total > limit) trimCache(limit);
}

/** The bytes of the files in `dir` (none: 0). */
function dirBytes(dir: string): number {
  try {
    return readdirSync(dir).reduce((n, f) => n + (sizeOf(path.join(dir, f)) ?? 0), 0);
  } catch {
    return 0;
  }
}

/** A version id is a file name here: nothing that climbs out of the folder. */
export const safeName = (id: string): boolean => !!id && path.basename(id) === id && !id.startsWith(".");

export const proxyPath = (versionId: string) => path.join(proxiesDir(), `${versionId}.mp4`);
export const partPath = (versionId: string) => `${proxyPath(versionId)}.part`;
export const originalPath = (versionId: string) => path.join(proxiesDir(), `${versionId}.original`);
/** Where a file of the offline list is kept: its original, or its proxy. */
export const keptPath = (v: WorkOffline) => (v.kind === "original" ? originalPath(v.id) : proxyPath(v.id));

export const sizeOf = (file: string): number | null => {
  try {
    const s = statSync(file);
    return s.isFile() ? s.size : null;
  } catch {
    return null;
  }
};

/** The size limit: 25 GB (decimal, as the copy reads), or CT_PROXY_LIMIT (bytes) when set (UNIFIED-PRD M16). */
export const CACHE_LIMIT_DEFAULT = 25e9;
export const cacheLimit = (): number => {
  const n = Number(process.env.CT_PROXY_LIMIT);
  return Number.isFinite(n) && n > 0 ? n : CACHE_LIMIT_DEFAULT;
};

// the file is named inside the try: no account yet means no cache, and an empty list
/**
 * The free space a proxy kept on this computer must leave on its disk: 30 GB (Media Library CEO, 2026-11-20: a full
 * disk crashes his apps), or CT_PROXY_FLOOR (bytes) when set.
 */
export const FLOOR_DEFAULT = 30e9;
const floor = (): number => {
  const n = Number(process.env.CT_PROXY_FLOOR);
  return process.env.CT_PROXY_FLOOR && Number.isFinite(n) && n >= 0 ? n : FLOOR_DEFAULT;
};
/**
 * The free space a cached Review preview must leave on its disk: 5 GB (or CT_REVIEW_FLOOR when set, or CT_PROXY_FLOOR
 * if set lower). Lower than the 30 GB bulk-proxy floor so Review playback still caches locally on internal Mac SSDs
 * with 10–25 GB free while leaving safe OS headroom.
 */
export const REVIEW_FLOOR_DEFAULT = 5e9;
const reviewFloor = (): number => {
  if (process.env.CT_REVIEW_FLOOR) {
    const n = Number(process.env.CT_REVIEW_FLOOR);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return Math.min(floor(), REVIEW_FLOOR_DEFAULT);
};
const freeOn = (dir: string): number => {
  try {
    const s = statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return Number.POSITIVE_INFINITY; // a disk that can't say: as before the floor
  }
};

/** About how big a proxy of a file will be: the quality's top video rate and its sound for its length, never more than the file. */
export const proxyBytes = (fileBytes: number, seconds: number, quality: ProxyQuality = "standard"): number => {
  const q = PROXY_QUALITIES.find((x) => x.value === quality) ?? PROXY_QUALITIES[1]!;
  return seconds > 0 ? Math.min(fileBytes || Number.POSITIVE_INFINITY, seconds * (q.maxKbps + 128) * 125) : fileBytes;
};

function ensureSpace(bytes: number, minFree: number, candidates: () => { file: string; size: number }[]): boolean {
  const dir = proxiesDir();
  mkdirSync(dir, { recursive: true });
  const short = () => minFree + bytes - freeOn(dir);
  if (short() <= 0) return true;
  const old = candidates();
  // nothing is trimmed for a file that wouldn't fit even with all candidates gone
  if (old.reduce((n, e) => n + e.size, 0) < short()) return false;
  for (const e of old) {
    rmSync(e.file, { force: true });
    if (short() <= 0) return true;
  }
  return short() <= 0;
}

/**
 * Room for a proxy of about `bytes` in the cache, keeping the floor free on its disk: the least recently used proxies go
 * first, never one kept offline or kept here (those still count, as space taken). False when even that is not enough:
 * then no proxy is written and the original plays.
 */
export function roomFor(bytes: number): boolean {
  return ensureSpace(bytes, floor(), () => {
    const keep = protectedIds();
    return entries().filter((x) => !x.part && !keep.has(x.id)).sort((a, b) => a.used - b.used);
  });
}

/**
 * Room for a cached Review preview of `bytes`, keeping `reviewFloor()` free on disk. Evicts oldest `.reviews/` files
 * first, then oldest unprotected proxies; returns false without evicting anything if it still wouldn't fit.
 */
export function roomForReview(bytes: number): boolean {
  return ensureSpace(bytes, reviewFloor(), () => {
    const keep = protectedIds();
    return [...reviewEntries(), ...entries().filter((x) => !x.part && !keep.has(x.id)).sort((a, b) => a.used - b.used)];
  });
}

/** What became of each proxy a plug-in asked for (contracts/work.ts MadeProxy), kept beside the cache: its size, or skipped. */
const madeFile = () => path.join(proxiesDir(), "made.json");
export function madeProxies(): Record<string, MadeProxy> {
  try {
    const v = JSON.parse(readFileSync(madeFile(), "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, MadeProxy>) : {};
  } catch {
    return {};
  }
}
export function noteMade(id: string, made: MadeProxy): void {
  mkdirSync(proxiesDir(), { recursive: true });
  writeFileSync(madeFile(), JSON.stringify({ ...madeProxies(), [id]: made }));
}

const readIds = (file: () => string): string[] => {
  try {
    const v = JSON.parse(readFileSync(file(), "utf8")) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** The versions kept offline, as the server last listed them. */
const offlineFile = () => path.join(proxiesDir(), "offline.json");
export const keptOffline = (): string[] => readIds(offlineFile);
export const setKeptOffline = (ids: string[]) => {
  if (cacheAway()) return; // the list of the cache that is there stands
  mkdirSync(proxiesDir(), { recursive: true });
  writeFileSync(offlineFile(), JSON.stringify(ids));
};

/** The proxies this computer keeps for files it indexed itself (Upload off, Generate proxies on): never sent, never trimmed. */
const keptFile = () => path.join(proxiesDir(), "kept.json");
export const keptProxies = (): string[] => readIds(keptFile);

/** Never removed by the limit or by Empty: kept offline by the owner, or kept here. */
const protectedIds = () => new Set([...keptOffline(), ...keptProxies()]);

/** A proxy this computer made for a file it keeps here: moved into the cache and listed in kept.json. */
export function keepProxy(versionId: string, made: string): void {
  mkdirSync(proxiesDir(), { recursive: true });
  moveFile(made, proxyPath(versionId));
  writeFileSync(keptFile(), JSON.stringify([...keptProxies().filter((x) => x !== versionId), versionId]));
}

/** A file moved to another place on the same disk, or copied across disks (a Download location on another disk). */
export function moveFile(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    copyFileSync(from, to);
    rmSync(from, { force: true });
  }
}

/** Every file in the cache: the version it is, its size, when it was last used, and whether it is unfinished. */
function entries(): { file: string; id: string; ext: string; size: number; used: number; part: boolean }[] {
  let names: string[] = [];
  try {
    names = readdirSync(proxiesDir());
  } catch {
    return []; // no cache yet
  }
  return names.flatMap((name) => {
    const m = CACHED.exec(name);
    if (!m) return []; // offline.json, kept.json
    const file = path.join(proxiesDir(), name);
    try {
      const s = statSync(file);
      return s.isFile() ? [{ file, id: m[1]!, ext: m[2]!, size: s.size, used: s.mtimeMs, part: !!m[3] }] : [];
    } catch {
      return [];
    }
  });
}

/** A step used this proxy now: it is the last the limit removes. */
export function touchProxy(file: string): void {
  if (cacheAway() || path.dirname(file) !== proxiesDir()) return;
  const now = new Date();
  try {
    utimesSync(file, now, now);
  } catch {
    // gone meanwhile: downloaded again when needed
  }
}

/** Over the limit: the least recently used files go until it fits, never one kept offline or here. The removed versions. */
export function trimCache(limit = cacheLimit(), keep = protectedIds()): string[] {
  if (!limit || !account || cacheAway()) return [];
  const all = entries();
  let bytes = all.reduce((n, e) => n + e.size, 0) + dirBytes(segmentsDir()) + dirBytes(reviewsDir());
  const removed: string[] = [];
  for (const e of all.filter((e) => !e.part && !keep.has(e.id)).sort((a, b) => a.used - b.used)) {
    if (bytes <= limit) break;
    rmSync(e.file, { force: true });
    bytes -= e.size;
    removed.push(e.id);
  }
  return removed;
}

/** Settings → Storage → Empty: every file and unfinished download goes, except the ones kept offline or here. */
export function emptyCache(keep = protectedIds()): void {
  if (!account || cacheAway()) return;
  for (const e of entries()) if (!keep.has(e.id)) rmSync(e.file, { force: true });
  rmSync(segmentsDir(), { recursive: true, force: true });
  rmSync(reviewsDir(), { recursive: true, force: true });
}

/**
 * The server's claim answer named these (WorkClaim.drop): its account may no longer see them, or they are gone. Each
 * goes with its unfinished download, kept offline or not; the next claim's offline list no longer names it.
 */
export function dropProxies(ids: string[]): void {
  if (cacheAway()) return;
  for (const v of ids) {
    if (!safeName(v)) continue;
    for (const f of [proxyPath(v), partPath(v), originalPath(v), `${originalPath(v)}.part`]) rmSync(f, { force: true });
  }
  const kept = keptProxies();
  const left = kept.filter((x) => !ids.includes(x));
  if (left.length !== kept.length) writeFileSync(keptFile(), JSON.stringify(left));
}

/**
 * What a claim reports of the cache (WorkClaimBody.cache); nothing before the server named the account. With the Download
 * location's disk away it says only that (first claim too), so the server hands this computer no job that needs the
 * cache and what it last listed stands.
 */
export function cacheReport(): WorkClaimBody["cache"] {
  if (cacheAway()) return { bytes: 0, away: true };
  if (!account) return undefined;
  const all = entries();
  const limit = cacheLimit();
  const offline = keptOffline();
  const parts = [...new Set(all.flatMap((e) => (e.part ? [e.id] : [])))];
  // the proxies only: an original kept offline is not a version the server knows as a proxy (its dropFor check)
  const versions = [...new Set(all.flatMap((e) => (e.part || e.ext !== "mp4" ? [] : [e.id])))];
  return {
    bytes: all.reduce((n, e) => n + e.size, 0) + dirBytes(segmentsDir()) + dirBytes(reviewsDir()),
    ...(limit ? { limit } : {}),
    ...(offline.length ? { offline } : {}),
    versions,
    ...(parts.length ? { parts } : {}),
    dir: proxiesDir(),
    // a size for a proxy still here, and every skip (so it isn't asked for again)
    ...(() => {
      const made = Object.fromEntries(Object.entries(madeProxies()).filter(([id, m]) => "skip" in m || versions.includes(id)));
      return Object.keys(made).length ? { made } : {};
    })(),
  };
}
