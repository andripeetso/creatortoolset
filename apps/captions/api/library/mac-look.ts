import { readFileSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { LIBRARY_LOOK_KIND, LOOK_DOWNLOAD, type DeviceJob } from "../../contracts/devices";
import type { Device } from "../../contracts/providers";
import type { StorageFolder } from "../../contracts/storage";
import { allowsLibrary, balanceNow, mayClaim, takesOriginals, type WorkerSeen } from "../lib/balance";
import { downloadsAllowFor } from "../work/offline";
import { SERVER_PROXY_SQL, STORED_ORIGINAL_SQL } from "./availability";
import { clearMissedLocal, missedOn, noteMissedLocal } from "../work/missed-local";
import { deviceOf, listDevices, setDeviceLooks } from "../lib/devices";
import { wakeEditorPolls } from "../lib/mac-claude";
import type { DeviceJobSlot } from "../lib/plugin";
import { parseStorageFile, storageFilePath, withMounts } from "../lib/storage";
import { libraryChanged } from "./access";
import { randomUUID } from "node:crypto";
import { libraryDb, libraryLookLevel } from "./db";
import { defer, extendLease, finishJob, firstClips } from "./jobs";
import { FLAWS, SHEET_STRETCHES } from "./look";
import { triesOn } from "./places";
import { lookAllowed, MAC_WAITS, SHEET_FORMAT, type LookSheet } from "./shots";
import { parseSignal, storeStretches, stretchLevelOf, takeSignal } from "./stretches";
import { WATCH_LEVELS, wantsWatch } from "./timeline";
import { resolveDevice } from "./whereis";
import { env } from "../lib/env";
import { CAMERA_MOVES, type LookLevel } from "../../contracts/library";

/**
 * Shot descriptions of a file kept on a Mac with nothing uploaded (tasks/flywheel/PLAN.md 2.11, D5). Its look job waits
 * (shots.ts MAC_WAITS) until the Mac the file is on takes it on the device job road (contracts/devices.ts
 * LIBRARY_LOOK_KIND; the Mac app's LibraryLookJob.swift). That Mac reads the picture and sends it as numbers, so the
 * stretches are found here as for the server's own read (D4); it makes the sheets the server's look makes, keeps them,
 * and sends them. The look lane (worker.ts) then asks the job's actor's AI from them, as for a file the server holds
 * (shots.ts lookFromSheets), and drops them: the sheets are held in memory until that call and never written here.
 * A computer of the account that added the file takes it, one that reaches the file (a file kept on a Mac: that Mac, or
 * another that connects the share it is on, as a Linux computer's worker does, api/work/look.ts); of several, the best
 * placed under load balancing (placedOn). One look at a time each.
 * The Mac keeps its sheets; each claim it makes says which versions it keeps them for, and the answer names the ones it
 * may drop (lookSheetsClaim). Settings → Storage counts them and empties them (api/kept.ts).
 * With a Gemini key and Timelines on (timeline.ts wantsWatch), the claim also asks for a small copy of the video (option
 * `watch`: the frames a second Gemini samples); the Mac posts it to …/file before done, and the look lane sends it to
 * Gemini and deletes it (takeWatchCopy). It is held only until then.
 */

/** How long a Mac holds a look without a word (it beats once a minute while it reads). */
const LEASE_S = 300;
export const LOOK_DOWNLOAD_FAILED = "Could not download the video for shot descriptions";
/**
 * The most one look may send: its sheets' JPEGs together, all held in memory until the AI's call. About ten hours of
 * footage at 250 KB a sheet of 16 stretches; one sheet is at most JPEG_MAX.
 */
export const LOOK_BYTES_MAX = 100_000_000;
const JPEG_MAX = 4 * 1024 * 1024;
/** The most a Mac's copy for the timeline may be: what Gemini's Files API takes on its free tier. */
const WATCH_COPY_MAX = 2 * 1024 ** 3;
/** Why a look past LOOK_BYTES_MAX failed: it stays failed, since the same file sends the same sheets again. */
export const TOO_BIG = "This video is too long to describe shot by shot: its sheets come to more than 100 MB.";

type Sheet = LookSheet & { ph: string[] };
/** The looks Macs hold now, by job id: the Mac, the version, its length, and the sheets sent so far and their bytes. */
/** `claim`: the claim the Mac took the look under (jobs.ts), so its late answers change nothing once the look is taken again. */
type Download = { key: string; bytes: number; downloaded: number };
const held = new Map<number, { device: string; versionId: string; libraryId: string; duration: number; level: LookLevel; sheets: Sheet[]; bytes: number; watch: boolean; copy?: string; claim: string; download?: Download }>();
/**
 * The sheets a Mac finished sending, by version, until the look lane takes them for its AI call. Only in memory: a
 * restart loses them and the look waits for the Mac again (lookOnMac), which sends the sheets it kept, its video unread.
 * A restart costs a resend of the sheets, never a second read of the picture, so they are not written here.
 */
/** Pending Mac sheets and watch copies not picked up by the look lane within this window are dropped (the Mac still keeps its sheets). */
const CACHE_STALE_MS = 30 * 60_000;
/** Total RAM cap across all pending Mac sheets waiting for the look lane. */
const SENT_BYTES_MAX = 500_000_000;
const sent = new Map<string, { sheets: LookSheet[]; bytes: number; at: number }>();
let sentTotalBytes = 0;
/** Max recent look claims kept per computer for `tookLookAfter` (work/waits.ts). */
const TAKEN_MAX = 64;
/** Each computer's recent look claims (`jobId -> claimedAt`, look jobs carry no held_by): the wait status reads it (work/waits.ts). */
const takenLooks = new Map<string, Map<number, number>>();

function recordTakenLook(device: string, jobId: number, now = Date.now()): void {
  let claims = takenLooks.get(device);
  if (!claims) {
    claims = new Map();
    takenLooks.set(device, claims);
  }
  for (const [id, at] of claims) {
    if (now - at > CACHE_STALE_MS) claims.delete(id);
  }
  claims.delete(jobId);
  claims.set(jobId, now);
  while (claims.size > TAKEN_MAX) {
    const oldest = claims.keys().next().value;
    if (oldest === undefined) break;
    claims.delete(oldest);
  }
}

function dropTakenLook(device: string, jobId: number): void {
  const claims = takenLooks.get(device);
  if (!claims) return;
  claims.delete(jobId);
  if (claims.size === 0) takenLooks.delete(device);
}

export const tookLookAfter = (device: string, jobId: number, since: number, now = Date.now()): boolean => {
  const claims = takenLooks.get(device);
  if (!claims) return false;
  for (const [id, at] of claims) {
    if (now - at > CACHE_STALE_MS) continue;
    if (at >= since && id > jobId) return true;
  }
  return false;
};
/** The copies for the timeline a Mac sent with its sheets, by version, until the look lane takes them (a file each). */
const copies = new Map<string, { file: string; at: number }>();

const dropCopy = (f?: string) => void (f && rm(f, { force: true }).catch(() => {}));

function deleteSent(versionId: string): void {
  const prev = sent.get(versionId);
  if (!prev) return;
  sentTotalBytes = Math.max(0, sentTotalBytes - prev.bytes);
  sent.delete(versionId);
}

/** Evicts stale pending sheets/copies and keeps in-memory sheets under SENT_BYTES_MAX. */
export function sweepMacLookCache(now = Date.now()): void {
  for (const [vid, entry] of sent) {
    if (now - entry.at > CACHE_STALE_MS) deleteSent(vid);
  }
  while (sentTotalBytes > SENT_BYTES_MAX && sent.size > 0) {
    const oldest = sent.keys().next().value;
    if (oldest === undefined) break;
    deleteSent(oldest);
  }
  for (const [vid, entry] of copies) {
    if (now - entry.at > CACHE_STALE_MS) {
      dropCopy(entry.file);
      copies.delete(vid);
    }
  }
  for (const [dev, claims] of takenLooks) {
    for (const [id, at] of claims) {
      if (now - at > CACHE_STALE_MS) claims.delete(id);
    }
    if (claims.size === 0) takenLooks.delete(dev);
  }
}

/** Drops any pending Mac sheets and timeline scratch copies for trashed or deleted versions. */
export function dropMacLook(versions: string[]): void {
  for (const vid of versions) {
    deleteSent(vid);
    const c = copies.get(vid);
    if (c) {
      dropCopy(c.file);
      copies.delete(vid);
    }
  }
}

/** The copy a Mac sent of `versionId` for its timeline, now the caller's to delete; null when none came. */
export function takeWatchCopy(versionId: string): string | null {
  const entry = copies.get(versionId);
  copies.delete(versionId);
  return entry?.file ?? null;
}
/** Where a Mac's copies for the timeline wait (watch-<version>-<job>.mp4). */
const copiesDir = () => path.join(env.dataDir, "library", "scratch");

/**
 * The copies a process before this one left: a restart in the middle of a watch ends the watch that would have deleted
 * its copy, and nothing else does. Every copy written before this process started (`born`) goes. Returns how many.
 */
export async function dropLeftCopies(born = Date.now() - process.uptime() * 1000, dir = copiesDir()): Promise<number> {
  let n = 0;
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (!/^watch-.+\.mp4$/.test(f)) continue;
    const file = path.join(dir, f);
    const at = (await stat(file).catch(() => null))?.mtimeMs;
    if (at === undefined || at >= born) continue;
    await rm(file, { force: true });
    n++;
  }
  return n;
}

/** Whether a Mac sent the sheets of `versionId` and the look lane has not taken them yet. */
export const macSheetsWaiting = (versionId: string): boolean => {
  sweepMacLookCache();
  return sent.has(versionId);
};

/** The sheets a Mac sent for `versionId`, now the caller's (the look lane's); null when none came. */
export function takeMacSheets(versionId: string): LookSheet[] | null {
  const entry = sent.get(versionId);
  if (!entry) return null;
  deleteSent(versionId);
  return entry.sheets;
}

/** The look `id` while `device` holds it (running, its lease not out); a hold that ran out is let go. */
function holding(device: string, id: number) {
  const h = held.get(id);
  if (!h || h.device !== device) return undefined;
  if (!libraryDb().prepare("SELECT 1 FROM jobs WHERE id = ? AND state = 'running' AND claim_id = ? AND lease_until >= ?").get(id, h.claim, Date.now())) {
    dropCopy(h.copy);
    held.delete(id);
    dropTakenLook(device, id);
    return undefined;
  }
  return h;
}
const busy = (device: string) => [...held.keys()].some((id) => holding(device, id));

/** Whether `device` holds a look now (pure read: never mutates `held` or deletes a copy). */
export function lookHeldOn(device: string, now = Date.now()): boolean {
  const ids = [...held].flatMap(([id, h]) => (h.device === device ? [id] : []));
  return (
    ids.length > 0 &&
    !!libraryDb()
      .prepare(`SELECT 1 FROM jobs WHERE id IN (${ids.map(() => "?").join(", ")}) AND state = 'running' AND lease_until >= ? LIMIT 1`)
      .get(...ids, now)
  );
}

export type PlaceRow = {
  jobId?: number;
  version_id: string;
  source_key: string;
  source_path?: string | null;
  mac_path: string | null;
  mac_device: string | null;
  from_path: string | null;
  from_device: string | null;
};
const PLACE_COLS = "v.id AS version_id, v.source_key, v.source_path, v.mac_path, v.mac_device, v.from_path, v.from_device";

/** Set by work/library-package.ts at load so look reach shares fileFor without a static import loop. */
export const lookReach: { at?: (device: string, r: PlaceRow, folders: StorageFolder[]) => string | null } = {};

function lookFolders(owner: string): StorageFolder[] {
  let raw = "{}";
  try {
    raw = readFileSync(storageFilePath(env.dataDir, owner), "utf-8");
  } catch {
    // no folders set yet
  }
  const folders = parseStorageFile(raw).folders;
  return withMounts(folders, listDevices((x) => x.owner === owner).map((x) => ({ id: x.id, disks: x.report?.machine?.disks })));
}

/**
 * Where computer `device` reads a version's file: on the Mac it is kept on with nothing uploaded, or the one it was
 * uploaded from or found on since, or on a share it connects with the file's root (library/places.ts) or shared folder
 * (Settings → Storage), for a server that does no video work itself (worker.ts lookOnMac). Null when it has none.
 */
export function pathOn(device: string, r: PlaceRow, folders: StorageFolder[] = []): string | null {
  if (missedOn(r.jobId, device)) return null;
  if (lookReach.at) return lookReach.at(device, r, folders);
  const useMac = r.source_key.startsWith("mac:") || !!r.mac_path || !r.from_path;
  const macPath = useMac ? r.mac_path : r.from_path;
  const rawDev = useMac ? r.mac_device : r.from_device;
  return triesOn({ id: r.version_id, mac_path: macPath, mac_device: rawDev ? resolveDevice(rawDev) : null }, device, folders)[0] ?? null;
}

/** The same window as the device road's (api/devices.ts ONLINE_MS): a computer not heard from in 40 s takes nothing. */
const ONLINE_MS = 40_000;

/**
 * Whether `device` is the one of `owner`'s computers to take this look now, as for the other library jobs
 * (work/library-package.ts): among those that reach the file, list the look and are online and free, the best under
 * load balancing (lib/balance.ts mayClaim). The one asking is always among them.
 */
export function placedOn(device: string, owner: string, r: PlaceRow, now = Date.now(), folders = lookFolders(owner)): boolean {
  const workers: WorkerSeen[] = listDevices(
    (x) =>
      x.owner === owner &&
      (x.id === device || (now - (x.lastSeen ?? 0) <= ONLINE_MS && !lookHeldOn(x.id, now) && (x.kinds ?? []).includes(LIBRARY_LOOK_KIND) && !!pathOn(x.id, r, folders))),
  )
    .filter((x) => x.report?.machine)
    .map((x) => ({ host: x.id, at: x.id === device ? now : (x.lastSeen ?? 0), machine: x.report!.machine, never: [] }));
  return mayClaim(LIBRARY_LOOK_KIND, device, workers, balanceNow(owner), now, ONLINE_MS);
}

/** Either copy can supply the picture. Download the smaller usable one, respecting the original-file setting. */
export function lookDownload(version: string, originals: boolean): Download | undefined {
  const file = libraryDb().prepare(`
    SELECT d.storage_key AS key, d.bytes FROM asset_versions v JOIN derivatives d ON d.version_id = v.id
     WHERE v.id = ? AND d.kind = 'proxy' AND d.bytes > 0 AND ${SERVER_PROXY_SQL}
    UNION ALL
    SELECT v.source_key AS key, v.bytes FROM asset_versions v
     WHERE v.id = ? AND ? AND v.bytes > 0 AND ${STORED_ORIGINAL_SQL}
    ORDER BY bytes LIMIT 1`).get(version, version, Number(originals));
  if (!file?.key || !Number.isSafeInteger(file.bytes)) return;
  return { key: String(file.key), bytes: Number(file.bytes), downloaded: 0 };
}

function downloader(d: Device) {
  const b = balanceNow(d.owner);
  const enabled = downloadsAllowFor(d.owner);
  const originals = takesOriginals(b, d);
  return (library: string, version: string) => {
    if (!d.kinds?.includes(LOOK_DOWNLOAD) || !d.kinds.includes(LIBRARY_LOOK_KIND) || !enabled(library) || d.work?.cache?.away ||
        !allowsLibrary(b, d.id, library) || (b.on && b.weights[d.id] === 0)) return;
    return lookDownload(version, originals);
  };
}

/** Is the computer able to get the picture? A returned set of sheets always finishes, even if the computer disconnected. */
export function onTheirMac(versionId: string, owner: string | null): boolean {
  if (macSheetsWaiting(versionId)) return true;
  if (!owner) return false;
  const r = libraryDb().prepare(`SELECT ${PLACE_COLS}, a.library_id, v.created_by FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?`).get(versionId) as (PlaceRow & { library_id: string; created_by: string }) | undefined;
  if (!r) return false;
  const folders = lookFolders(owner);
  const computers = listDevices((x) => x.owner === (r.created_by ?? owner));
  return computers.some((x) => !!pathOn(x.id, r, folders)) ||
    computers.some((x) => x.kinds?.includes(LOOK_DOWNLOAD) && !!downloader(x)(r.library_id, versionId));
}

/** The look waiting for `device`: parked for the Mac its file is on, added by the Mac's own account; edits' files first. */
export function nextFor(device: string, owner: string) {
  const rows = libraryDb()
    .prepare(
      `SELECT j.id, j.id AS jobId, j.library_id, j.actor, ${PLACE_COLS}, v.probe FROM jobs j
         JOIN asset_versions v ON v.id = j.version_id JOIN assets a ON a.id = v.asset_id
       WHERE j.kind = 'look' AND j.state = 'needs_key' AND j.error = ? AND v.created_by = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
       ORDER BY v.id IN (SELECT value FROM json_each(?)) DESC, j.id`,
    )
    .iterate(MAC_WAITS, owner, JSON.stringify(firstClips())) as Iterable<PlaceRow & { id: number; library_id: string; actor: string | null; probe: string | null }>;
  const folders = lookFolders(owner);
  const d = deviceOf(device);
  const downloadFor = d?.owner === owner && d.kinds?.includes(LOOK_DOWNLOAD) ? downloader(d) : undefined;
  const now = Date.now();
  const peers = downloadFor ? listDevices((x) => x.owner === owner && x.id !== device && now - (x.lastSeen ?? 0) <= ONLINE_MS &&
    !!x.kinds?.includes(LIBRARY_LOOK_KIND) && !lookHeldOn(x.id, now)) : [];
  const balance = balanceNow(owner);
  for (const r of rows) {
    const at = pathOn(device, r, folders);
    if (at) {
      if (placedOn(device, owner, r, now, folders)) return { ...r, mac_path: at, download: undefined };
      continue;
    }
    const download = downloadFor?.(r.library_id, r.version_id);
    if (!download) continue;
    // A connected computer already reading from disk takes precedence over copying the video across the network.
    if (peers.some((x) => (!balance.on || balance.weights[x.id] !== 0) && pathOn(x.id, r, folders))) continue;
    return { ...r, mac_path: null, download };
  }
  return undefined;
}

/** Never expose a storage key to the computer. Recheck the lease, visibility and download settings at each GET. */
export async function lookFile(device: string, id: number): Promise<string | undefined> {
  const h = holding(device, id);
  const d = deviceOf(device);
  if (!h?.download || !d || !(await lookAllowed(libraryDb(), h.versionId, d.owner))) return;
  const file = downloader(d)(h.libraryId, h.versionId);
  if (holding(device, id) !== h || file?.key !== h.download.key || file.bytes !== h.download.bytes) return;
  const live = libraryDb().prepare(`SELECT 1 FROM asset_versions v JOIN assets a ON a.id = v.asset_id
    WHERE v.id = ? AND v.created_by = ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`).get(h.versionId, d.owner, h.libraryId);
  return live ? file.key : undefined;
}

export function lookTransfer(id: number) {
  const d = held.get(id)?.download;
  if (d && d.downloaded < d.bytes) return { downloaded: d.downloaded, bytes: d.bytes };
}

/** A sheet from the Mac, checked: its stretches (1 to SHEET_STRETCHES), a base64 JPEG under JPEG_MAX, a hash each. */
function parseSheet(v: unknown): Sheet | string {
  const s = (v ?? {}) as Record<string, unknown>;
  const segs = s.segs;
  if (!Array.isArray(segs) || !segs.length || segs.length > SHEET_STRETCHES || !segs.every((n) => Number.isSafeInteger(n) && n >= 0))
    return `segs: the stretches on the sheet, 1 to ${SHEET_STRETCHES}`;
  const head = typeof s.jpeg === "string" && s.jpeg.length <= (JPEG_MAX * 4) / 3 + 4 ? Buffer.from(s.jpeg.slice(0, 8), "base64") : null;
  if (!head || head[0] !== 0xff || head[1] !== 0xd8) return "jpeg: the sheet as a base64 JPEG";
  const ph = segs.map((_, k) => (Array.isArray(s.ph) && typeof s.ph[k] === "string" && /^[0-9a-f]{16}$/i.test(s.ph[k]) ? (s.ph[k] as string).toLowerCase() : ""));
  return { segs: segs as number[], jpeg: s.jpeg as string, ph };
}

/** The device job road's side of it (api/devices.ts lists it with the app's own). */
export const macLookJob: DeviceJobSlot = {
  kind: LIBRARY_LOOK_KIND,
  waits: (owner, device) => !!deviceOf(device)?.looks?.clear || (!busy(device) && !!nextFor(device, owner)),
  claim: (d): DeviceJob | null => {
    if (busy(d.id)) return null;
    const r = nextFor(d.id, d.owner);
    if (!r) return null;
    const db = libraryDb();
    const now = Date.now();
    // the lane's claim that parked it counted this try
    const claim = randomUUID();
    const taken = db.prepare("UPDATE jobs SET state = 'running', lease_until = ?, started_at = ?, error = NULL, claim_id = ? WHERE id = ? AND state = 'needs_key' AND error = ?")
      .run(now + LEASE_S * 1000, now, claim, r.id, MAC_WAITS);
    if (!taken.changes) return null;
    const duration = Number((JSON.parse(r.probe ?? "null") as { duration?: number } | null)?.duration) || 0;
    // stretches found at another level than the library's are found again: the Mac reads the picture (none sent)
    const level = libraryLookLevel(r.library_id);
    if (stretchLevelOf(db, r.version_id) !== level) storeStretches(db, r.version_id, [], level);
    // the timeline is watched from the original, as the shot descriptions are, Blur faces or not (blur-mirror.ts): the copy is
    // watched once and deleted (one a restart leaves: dropLeftCopies)
    const watch = wantsWatch(db, r.version_id, r.actor);
    recordTakenLook(d.id, r.id, now);
    held.set(r.id, { device: d.id, versionId: r.version_id, libraryId: r.library_id, duration, level, sheets: [], bytes: 0, watch, claim, download: r.download });
    libraryChanged(r.library_id);
    const stretches = (db.prepare("SELECT a, b FROM stretches WHERE version_id = ? AND source = 'ai' ORDER BY seg").all(r.version_id) as { a: number; b: number }[]).map((s) => [s.a, s.b]);
    return {
      id: r.id,
      kind: LIBRARY_LOOK_KIND,
      editId: "",
      variant: "",
      options: {
        ...(r.download ? { downloadBytes: String(r.download.bytes) } : { path: r.mac_path }),
        version: r.version_id,
        duration: String(duration),
        format: SHEET_FORMAT,
        stretches: JSON.stringify(stretches),
        ...(watch ? { watch: String(WATCH_LEVELS[level].fps) } : {}),
      },
    };
  },
  input: async () => null,
  answer: async (device, id, body) => {
    const h = holding(device, id);
    if (!h) return { error: "Not found", status: 404 };
    const db = libraryDb();
    extendLease(db, id, LEASE_S, undefined, "jobs", h.claim);
    const b = (body ?? {}) as Record<string, unknown>;
    if (b.beat === true) {
      if (h.download && typeof b.downloaded === "number" && b.downloaded >= 0 && b.downloaded <= h.download.bytes)
        h.download.downloaded = b.downloaded;
      return { reply: {} };
    }
    if (h.download) h.download.downloaded = h.download.bytes;
    if (b.signal !== undefined) {
      const x = parseSignal(b.signal);
      if (typeof x === "string") return { error: x, status: 400 };
      h.sheets = [];
      h.bytes = 0;
      return { reply: { stretches: takeSignal(db, h.versionId, h.duration, x, h.level).map(({ seg, a, b }) => ({ seg, a, b })) } };
    }
    if (b.sheet !== undefined) {
      const sheet = parseSheet(b.sheet);
      if (typeof sheet === "string") return { error: sheet, status: 400 };
      h.bytes += Buffer.byteLength(sheet.jpeg, "base64");
      if (h.bytes > LOOK_BYTES_MAX) {
        // for good: the file would send the same sheets again; Retry or Describe again on the clip asks once more
        dropCopy(h.copy);
        held.delete(id);
        dropTakenLook(device, id);
        db.prepare("UPDATE jobs SET state = 'failed', lease_until = NULL, error = ? WHERE id = ? AND state = 'running' AND claim_id IS ?").run(TOO_BIG, id, h.claim);
        libraryChanged(h.libraryId);
        void wakeEditorPolls();
        return { error: TOO_BIG, status: 413 };
      }
      h.sheets.push(sheet);
      return { reply: {} };
    }
    if (b.done !== true) return { error: "Send a beat, the picture, a sheet or done", status: 400 };
    if (b.format !== SHEET_FORMAT) return { error: "These sheets are of another format: update Creator Toolset on the Mac", status: 409 };
    const segs = (db.prepare("SELECT seg FROM stretches WHERE version_id = ? AND source = 'ai' ORDER BY seg").all(h.versionId) as { seg: number }[]).map((r) => r.seg);
    const on = h.sheets.flatMap((s) => s.segs).sort((x, y) => x - y);
    if (!segs.length || on.join() !== segs.join()) return { error: "The sheets don't show the file's stretches: read its picture again", status: 409 };
    clearMissedLocal(id);
    const put = db.prepare("UPDATE stretches SET ph = ? WHERE version_id = ? AND seg = ? AND source = 'ai'");
    for (const s of h.sheets) s.ph.forEach((ph, k) => ph && put.run(ph, h.versionId, s.segs[k]!));
    if (Array.isArray(b.measures)) {
      const putM = db.prepare("UPDATE stretches SET quality = ?, flaws = ?, camera = ? WHERE version_id = ? AND seg = ? AND source = 'ai'");
      for (const m of b.measures as unknown[]) {
        if (!m || typeof m !== "object" || Array.isArray(m)) continue;
        const r = m as Record<string, unknown>;
        if (typeof r.seg !== "number" || !Number.isSafeInteger(r.seg) || r.seg < 0) continue;
        const quality = typeof r.quality === "number" && Number.isFinite(r.quality) && r.quality >= 0 && r.quality <= 1 ? r.quality : null;
        const flaws = Array.isArray(r.flaws) ? r.flaws.filter((f): f is string => typeof f === "string" && (FLAWS as readonly string[]).includes(f)) : [];
        const camera = typeof r.camera === "string" && (CAMERA_MOVES as readonly string[]).includes(r.camera) ? r.camera : null;
        if (quality !== null || flaws.length || camera !== null)
          putM.run(quality, flaws.length ? JSON.stringify(flaws) : null, camera, h.versionId, r.seg);
      }
    }
    const now = Date.now();
    deleteSent(h.versionId);
    sent.set(h.versionId, { sheets: h.sheets.map(({ segs, jpeg }) => ({ segs, jpeg })), bytes: h.bytes, at: now });
    sentTotalBytes += h.bytes;
    if (h.copy) {
      dropCopy(copies.get(h.versionId)?.file);
      copies.set(h.versionId, { file: h.copy, at: now });
    }
    sweepMacLookCache(now);
    held.delete(id);
    // back to the look lane, the try not counted again: it asks the AI from the sheets (worker.ts)
    defer(db, id, 0, undefined, "jobs", h.claim);
    libraryChanged(h.libraryId);
    void wakeEditorPolls(); // the Mac's long poll hears of its next look at once
    return { reply: {} };
  },
  // the copy for the timeline, when the claim asked for one: moved out of the upload's place, kept until the lane takes it
  file: async (device, id, file) => {
    const h = holding(device, id);
    if (!h) return { error: "Not found", status: 404 };
    if (!h.watch) return { error: "Send the sheets as JSON.", status: 400 };
    if ((await stat(file)).size > WATCH_COPY_MAX) return { error: "The copy for the timeline is too big.", status: 413 };
    if (holding(device, id) !== h) return { error: "Not found", status: 404 };
    extendLease(libraryDb(), id, LEASE_S, undefined, "jobs", h.claim);
    const dir = copiesDir();
    const dest = path.join(dir, `watch-${h.versionId}-${id}-${randomUUID()}.mp4`);
    await mkdir(dir, { recursive: true });
    if (holding(device, id) !== h) return { error: "Not found", status: 404 };
    await rename(file, dest);
    if (holding(device, id) !== h) {
      dropCopy(dest);
      return { error: "Not found", status: 404 };
    }
    dropCopy(h.copy);
    h.copy = dest;
    return { reply: {} };
  },
  fail: (device, id, why) => {
    const h = holding(device, id);
    if (!h) return false;
    dropCopy(h.copy);
    held.delete(id);
    dropTakenLook(device, id);
    // A saved path can outlive a move. Let a computer fetch the server copy without spending a retry on that path.
    if (!h.download && (why.startsWith("The file is not on this Mac at ") || why.startsWith("The file is not on this computer at "))) {
      const d = deviceOf(device);
      if (d && listDevices((x) => x.owner === d.owner && !!x.kinds?.includes(LOOK_DOWNLOAD)).some((x) => downloader(x)(h.libraryId, h.versionId))) {
        noteMissedLocal(id, device);
        defer(libraryDb(), id, 0, Date.now(), "jobs", h.claim);
        libraryChanged(h.libraryId);
        void wakeEditorPolls();
        return true;
      }
    }
    const downloading = h.download && h.download.downloaded < h.download.bytes;
    const error = downloading ? `${LOOK_DOWNLOAD_FAILED} · ${why}` : why;
    finishJob(libraryDb(), id, false, error.slice(0, 500), undefined, "jobs", h.claim);
    libraryChanged(h.libraryId);
    void wakeEditorPolls();
    return true;
  },
};

/** The sheets a Mac keeps, as its claim says (contracts/devices.ts DeviceClaimBody.looks): bytes by version; null when not said. */
function parseKept(v: unknown): Map<string, number> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out = new Map<string, number>();
  for (const [id, bytes] of Object.entries(v as Record<string, unknown>).slice(0, 20_000))
    if (/^[\w-]{1,100}$/.test(id) && typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0) out.set(id, bytes);
  return out;
}

/**
 * A Mac's claim lists the versions it keeps sheets for: kept as its count for Settings → Storage, and answered with
 * those it may drop, every version that is gone, in the trash, or no longer the file on this Mac of this account's.
 * After Empty (emptyLookSheets) the answer says to drop them all. Undefined when the claim says nothing of sheets
 * (an older Mac app).
 */
export function lookSheetsClaim(d: Device, body: unknown): { gone: string[]; clear?: true } | undefined {
  const kept = parseKept(body);
  if (!kept) return undefined;
  if (deviceOf(d.id)?.looks?.clear) {
    setDeviceLooks(d.id, { bytes: 0, items: 0 });
    return { gone: [], clear: true };
  }
  const mine = libraryDb().prepare(
    "SELECT 1 FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.trashed_at IS NULL AND v.source_key LIKE 'mac:%' AND v.mac_device = ? AND v.created_by = ?",
  );
  const gone = [...kept.keys()].filter((v) => !mine.get(v, d.id, d.owner));
  for (const v of gone) kept.delete(v);
  setDeviceLooks(d.id, { bytes: [...kept.values()].reduce((n, b) => n + b, 0), items: kept.size });
  return { gone };
}

/** The sheets `owner`'s Macs keep, by their last claims (Settings → Storage). */
export function lookSheetsOf(owner: string): { bytes: number; items: number } {
  const own = listDevices((d) => d.owner === owner);
  return { bytes: own.reduce((n, d) => n + (d.looks?.bytes ?? 0), 0), items: own.reduce((n, d) => n + (d.looks?.items ?? 0), 0) };
}

/**
 * Settings → Storage → Empty: each of `owner`'s Macs that keeps sheets drops them all, told on its next claim (its long
 * poll is woken for it now). A look of a version whose sheets went makes them from the video again.
 */
export function emptyLookSheets(owner: string): void {
  for (const d of listDevices((x) => x.owner === owner && !!(x.looks?.items || x.looks?.bytes))) setDeviceLooks(d.id, { bytes: 0, items: 0, clear: true });
  void wakeEditorPolls();
}
