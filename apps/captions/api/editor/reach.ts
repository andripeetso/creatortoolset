import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { CARDS_ALPHA_KIND, CARDS_DRAW_KIND, type DeviceFootage } from "../../contracts/devices";
import { isLocalSource, type Timeline } from "../../contracts/editor";
import { hostsOriginals, hostsProxies } from "../../contracts/library";
import type { Balance, Device } from "../../contracts/providers";
import type { StorageFolder } from "../../contracts/storage";
import { mayClaim, readBalance, type WorkerSeen } from "../lib/balance";
import { canClaimFor, deviceOf, devicesForActor, isOnline, isSharedDevice, isThisMachine, listDevices } from "../lib/devices";
import { env } from "../lib/env";
import { folderFor, parseStorageFile, storageFilePath, withMounts } from "../lib/storage";
import { fileProxy, libraryDb, makesProxyOf, playOf, versionUpload } from "../library/db";
import { triesOn } from "../library/places";
import { needsProxy } from "../library/media/proxy";
import type { ProbeSummary } from "../library/media/probe";
import { heldBy, type JobRow } from "../library/jobs";
import { animatorNeedsAlpha, isAnimatorVersion } from "../animator-store";
import { readCards } from "./cards/state";
import { usesFootage } from "./device-kinds";
import { readDraft, readEdit, type EditMeta } from "./store";
import { serverOpen, workWaitLine } from "../work/place";
import { downloadsAllowFor } from "../work/offline";
import { stepWorkspaceIds } from "../work/server-work";


/**
 * Which of a person's computers may take an AI Editor step that reads the edit's footage: one that can get at every
 * file. A file is read where it is on a computer (the Mac it was indexed on, or a shared folder another computer also
 * found, Settings → Storage), else from the copy the server keeps. Among the computers that are online, free and
 * declare the step, the ones that get at the files the best way decide, and load balancing (lib/balance.ts) picks
 * among those, per step: a stronger computer that can't read the files never holds a step back from one that can.
 * A computer never downloads an original to analyse or cut: it reads a file where it is, else the server's proxy.
 */

/** One footage file as the library keeps it: where it is on a computer (if anywhere), and the server's copy. */
export interface FileRow {
  id: string;
  source_key: string;
  source_path: string | null;
  mac_path: string | null;
  mac_device: string | null;
  proxy: string | null;
  library_id?: string;
  /** the version's probe (JSON), when known: a file light enough to need no proxy is its own light copy */
  probe?: string | null;
  /** the version read in its place, whose file this row is: its blurred render (db.ts playOf); none: itself */
  play?: string;
}

/**
 * The server copy a computer may download to analyse or cut: the proxy, or the original itself when the original needs
 * no proxy (a 1080p H.264 phone clip, a song: library/media/proxy.ts needsProxy), as it is then no heavier than one,
 * or when the server holds the original and keeps no proxy for it (Originals-only upload, or proxies off/skipped with
 * no proxy job on its way).
 */
export function lightKey(r: FileRow): string | null {
  if (r.proxy) return r.proxy;
  if (r.source_key.startsWith("mac:")) return null;
  if (r.probe) {
    try {
      if (!needsProxy(JSON.parse(r.probe) as ProbeSummary)) return r.source_key;
    } catch {
      // fall through to no-server-proxy check
    }
  }
  if (!r.library_id) return null;
  const playId = r.play ?? r.id;
  const upload = versionUpload(playId);
  if (hostsOriginals(upload) && !hostsProxies(upload)) return r.source_key;
  const asked = fileProxy(playId);
  const proxyOff = asked === "no" || (asked !== "yes" && !makesProxyOf(r.library_id, playId));
  if (proxyOff) {
    const coming = !!libraryDb().prepare("SELECT 1 FROM jobs WHERE version_id = ? AND kind = 'proxy' AND state IN ('queued', 'running')").get(playId);
    if (!coming) return r.source_key;
  }
  return null;
}

/** How a computer gets at one file: its own path (plus any fallback paths on it), or the server's proxy (never the original: PRD 4.2). */
export type FileAt = { path: string; paths?: string[] } | { copy: "proxy" };

/** How `host` gets at file `r`; null when it can't. */
export function fileFor(r: FileRow, host: string, folders: StorageFolder[], here: (host: string) => boolean): FileAt | null {
  // Apply the same missing-file and disconnected-disk checks to a mapped server folder.
  const tries = triesOn({
    id: r.play ?? r.id,
    mac_path: r.mac_path ?? r.source_path,
    mac_device: !r.mac_path && r.source_path && here(host) ? host : r.mac_device,
  }, host, folders);
  if (tries.length) return { path: tries[0]!, ...(tries.length > 1 ? { paths: tries } : {}) };
  // else the server's proxy; an original the server holds is never downloaded to analyse or cut
  return lightKey(r) ? { copy: "proxy" } : null;
}

/**
 * How `host` gets at `r` for the owner's step: a server copy only when the server won't run the step and the owner's
 * Downloads for the library allows it (UNIFIED-PRD 4.7); a file on a computer is always read where it is.
 */
export function atFor(r: FileRow, host: string, folders: StorageFolder[], allows: (libraryId: string | undefined) => boolean, serverRuns: boolean): FileAt | null {
  const at = fileFor(r, host, folders, isThisMachine);
  if (at && "copy" in at && (serverRuns || !allows(r.library_id))) return null;
  return at;
}

/** How well a computer gets at all of a step's files: 3 every one on it, 2 some as the server's proxy, 0 not all. */
export function rankOf(files: Array<FileAt | null>): number {
  return Math.min(3, ...files.map((f) => (!f ? 0 : "path" in f ? 3 : 2)));
}

/** Files use timeline keys. Transcripts and other metadata can also refer to a clip by versionId. */
function draftFiles(sources: Timeline["sources"] | undefined) {
  return sources && Object.entries(sources).filter(([, s]) => !s.file && !isLocalSource(s)).map(([id]) => id);
}

/** A saved cut uses just its own footage. Steps that can choose other takes still need the edit's full library. */
export function stepFootage(edit: EditMeta, variant: string, kind: string) {
  const sources = variant ? readDraft(edit.id, variant)?.timeline?.sources : undefined;
  const files = draftFiles(sources);
  const cutOnly = !!files && (kind === "post" || kind === "preview" || kind === "file" || (kind === "sound" && !!edit.plan));
  const ids = new Set(cutOnly ? [] : edit.sources);
  if (!cutOnly && typeof edit.song === "string") ids.add(edit.song);
  for (const id of files ?? []) {
    ids.add(id);
    const version = sources?.[id]?.versionId;
    if (version) ids.add(version);
  }
  return { ids: [...ids], files, cutOnly };
}

export function editFiles(editId: string, variant = ""): FileRow[] {
  const e = readEdit(editId);
  if (!e) return [];
  const draft = variant ? readDraft(editId, variant) : null;
  const ids = draftFiles(draft?.timeline?.sources) ?? [...new Set([...e.sources, ...(typeof e.song === "string" ? [e.song] : [])])];
  if (!ids.length) return [];
  // a file marked Blur faces is read as its blurred render, under its own id (the editor source rule, db.ts playOf); an
  // original and its blurred render may both be sources, each keeps its row
  const plays = [...new Set(ids.map(playOf))];
  const rows = libraryDb()
    .prepare(
      `SELECT v.id, v.source_key, v.source_path, v.mac_path, v.mac_device, v.probe, a.library_id,
         (SELECT storage_key FROM derivatives WHERE version_id = v.id AND kind = 'proxy') AS proxy
       FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id IN (${plays.map(() => "?").join(", ")})`,
    )
    .all(...plays) as unknown as FileRow[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => {
    const r = byId.get(playOf(id));
    return r ? [r.id === id ? r : { ...r, id, play: r.id }] : [];
  });
}

/** Match the list sent to a computer by the work package. */
export function jobFiles(job: Pick<JobRow, "version_id">): FileRow[] {
  const [editId, variant] = (job.version_id ?? "").split(":");
  return editFiles(editId!, variant);
}

export const editOf = (job: Pick<JobRow, "version_id">): string => (job.version_id ?? "").split(":")[0]!;

/** Each account's parsed folders file, kept while the file is unchanged (its time and size): the Media Library's worker asks for every waiting job. */
const parsed = new Map<string, { stamp: string; folders: StorageFolder[] }>();

/** The account's storage folders (Settings → Storage), with the computers that reach them through a connected share. Read only, shared between callers. */
export function foldersOf(owner: string): StorageFolder[] {
  const file = storageFilePath(env.dataDir, owner);
  let stamp = "none";
  try {
    const st = statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    // no folders set yet
  }
  let kept = parsed.get(owner);
  if (kept?.stamp !== stamp) {
    let raw = "{}";
    try {
      raw = readFileSync(file, "utf-8");
    } catch {
      // no folders set yet
    }
    parsed.set(owner, (kept = { stamp, folders: parseStorageFile(raw).folders }));
  }
  return withMounts(kept.folders, listDevices((x) => x.owner === owner).map((x) => ({ id: x.id, disks: x.report?.machine?.disks })));
}

/** Storage folders visible when `dev` runs a job for `actor` (combines `actor`'s and `dev.owner`'s folders for shared pool devices). */
export function foldersForDevice(actor: string, dev: Pick<Device, "owner">): StorageFolder[] {
  const mine = foldersOf(dev.owner);
  if (!actor || actor === dev.owner) return mine;
  const theirs = foldersOf(actor);
  return theirs.length ? [...mine, ...theirs] : mine;
}

/** What a device that took a step of `editId` is told of its files: each one's path on it, or which server copy to fetch. */
export async function footageFor(d: Pick<Device, "id" | "owner">, editId: string): Promise<DeviceFootage[]> {
  const edit = readEdit(editId);
  const folders = foldersForDevice(edit?.createdBy ?? d.owner, d);
  return editFiles(editId).flatMap((r) => {
    const at = fileFor(r, d.id, folders, isThisMachine);
    return at ? [{ id: r.id, ...at }] : [];
  });
}

/**
 * The key of the server copy of `versionId` that device `device` may fetch for step `jobId` it holds: its proxy. The
 * original only when the step asks for it (`original`) and its library uploads originals ("all"). Null when the step or
 * the file is not its own, or there is no such copy.
 */
export function heldCopy(device: string, jobId: number, versionId: string, original = false): string | null {
  const job = heldBy(libraryDb(), jobId, device);
  const r = job && jobFiles(job).find((f) => f.id === versionId);
  if (!r) return null;
  if (original && !r.source_key.startsWith("mac:") && r.source_key !== r.proxy && r.library_id && hostsOriginals(versionUpload(r.play ?? versionId))) return r.source_key;
  return lightKey(r);
}

/** The computers authorized for `owner` (personal + shared workspace/org pool), and whether each is online and free (holds no AI Editor step now). */
export function computers(owner: string, workspace?: string | null | ReadonlyArray<string | null | undefined>): Array<{ x: Device; free: boolean }> {
  const busy = new Set((libraryDb().prepare("SELECT DISTINCT device FROM edit_jobs WHERE state = 'running' AND device IS NOT NULL").all() as { device: string }[]).map((r) => r.device));
  return devicesForActor(owner, workspace).map((x) => ({ x, free: isOnline(x.id) && !busy.has(x.id) }));
}

/** "A", "A or B", "A, B or C". */
export const either = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`);

/**
 * Why a queued step that reads footage waits, in one line, when no online, free computer that runs it can read its files
 * ("Only Mac Studio can read Footage"); undefined while one can (it is about to be taken), or when no computer runs the
 * step at all. Shown beside the step on the edit page (EditJob.line).
 */
export function waitLine(owner: string, job: Pick<JobRow, "kind" | "version_id">): string | undefined {
  if (!usesFootage(job.kind)) return workWaitLine(owner, job);
  const rows = editFiles(editOf(job));
  const runs = computers(owner, stepWorkspaceIds(job.version_id)).filter((c) => (c.x.kinds ?? []).includes(job.kind));
  if (!rows.length || !runs.length) return undefined;
  const folders = foldersOf(owner);
  const serverRuns = serverOpen({ version_id: job.version_id, actor: owner });
  const allows = downloadsAllowFor(owner);
  const can = runs.filter((c) => rankOf(rows.map((r) => atFor(r, c.x.id, foldersForDevice(owner, c.x), allows, serverRuns))) > 0);
  if (can.some((c) => c.free)) return undefined;
  // the files some computer can't get at: named by their folder, else by the file
  const missing = rows.find((r) => runs.some((c) => !atFor(r, c.x.id, foldersForDevice(owner, c.x), allows, serverRuns)));
  const at = missing && (missing.mac_path ?? missing.source_path);
  const what = (at && ((folderFor(at, folders, missing.mac_device ?? undefined) ?? folderFor(at, folders))?.folder.name ?? path.basename(at))) || "this footage";
  return can.length ? `Only ${either(can.map((c) => c.x.name))} can read ${what}` : `No computer can read ${what}: add its folder to a computer in Settings → Folders`;
}

/**
 * The library whose server copies would let a waiting step run, when Downloads is off for it (UNIFIED-PRD 4.7, S5.1):
 * the server won't run the step, no computer of the person reads every file where it is, and a file has a light copy
 * the person may download. The chat then asks to turn Automatic downloads on (action_needed downloads). Undefined
 * otherwise, including Hosted media Off, which keeps the existing line.
 */
export function downloadsAsk(job: Pick<JobRow, "kind" | "version_id" | "actor">): { libraryId: string; workspace: string } | undefined {
  if (!usesFootage(job.kind) || serverOpen(job) || !job.actor) return undefined;
  const rows = editFiles(editOf(job));
  const allows = downloadsAllowFor(job.actor);
  const onDisk = (dev: Device) => {
    const folders = foldersForDevice(job.actor!, dev);
    return rows.every((r) => { const f = fileFor(r, dev.id, folders, isThisMachine); return !!f && "path" in f; });
  };
  const cs = computers(job.actor, stepWorkspaceIds(job.version_id));
  if (!rows.length || !cs.length || cs.some((c) => onDisk(c.x))) return undefined;
  const r = rows.find((x) => x.library_id && lightKey(x) && !allows(x.library_id));
  if (!r?.library_id) return undefined;
  const ws = libraryDb().prepare("SELECT json_extract(settings, '$.projectId') AS ws FROM libraries WHERE id = ?").get(r.library_id) as { ws: string | null } | undefined;
  return { libraryId: r.library_id, workspace: ws?.ws ?? "" };
}

/** The same window as isOnline (lib/devices.ts). */
export const ONLINE_MS = 40_000;

/** Prefer a different eligible computer after a failure. A solo worker can still retry. */
export function winsClaim(job: JobRow, host: string, ranked: { x: Device; r: number }[], balance: Balance, now: number): boolean {
  const eligible = ranked.filter(({ x, r }) => r > 0 && (!balance.on || balance.weights[x.id] !== 0));
  const alternatives = eligible.filter(({ x }) => x.id !== job.last_failed_device);
  const pool = alternatives.length ? alternatives : eligible;
  const top = Math.max(0, ...pool.map(p => p.r));
  if (!pool.some(p => p.x.id === host && p.r === top)) return false;
  const workers = pool.filter(p => p.r === top && p.x.report?.machine)
    .map(({ x }) => ({ host: x.id, at: x.id === host ? now : (x.lastSeen ?? 0), machine: x.report!.machine, never: [] }));
  return mayClaim(job.kind, host, workers, balance, now, ONLINE_MS);
}

/**
 * Whether device `d` may take each queued step now (claimStep's `fits`). A step that reads no footage: yes (it is balanced
 * by kind, devices.ts). Else: `d` gets at its files, no online, free computer that declares the step gets at them a better
 * way, and load balancing picks `d` among those that get at them as well.
 */
export async function fitsFor(d: Device, now = Date.now()): Promise<(job: JobRow) => boolean> {
  const full = deviceOf(d.id) ?? d;
  const shared = isSharedDevice(full);
  const balance = await readBalance(full.owner);
  // the one asking has a free slot, whatever the list says
  const ownPeers = computers(full.owner).filter((c) => c.x.id === full.id || c.free).map((c) => c.x);
  const files = new Map<string, FileRow[]>();
  const myKinds = full.kinds ?? d.kinds ?? [];
  return (job) => {
    const wsIds = stepWorkspaceIds(job.version_id);
    if (!canClaimFor(full, { actor: job.actor, workspaceIds: wsIds })) return false;
    const actor = job.actor ?? full.owner;
    const peers =
      shared && actor !== full.owner
        ? computers(actor, wsIds)
            .filter((c) => c.x.id === full.id || c.free)
            .map((c) => (c.x.id === full.id ? full : c.x))
        : ownPeers;
    if (job.kind === CARDS_DRAW_KIND) {
      let needsAlpha = false;
      if (isAnimatorVersion(job.version_id)) {
        needsAlpha = animatorNeedsAlpha(job.version_id!);
      } else if (job.version_id) {
        const cut = job.version_id.indexOf(":");
        if (cut > 0) {
          const st = readCards(job.version_id.slice(0, cut), job.version_id.slice(cut + 1));
          const todo = (st?.cards ?? []).filter((c) => !st?.kept?.includes(c.id));
          needsAlpha = todo.some((c) => c.mode === "overlay" || c.customScript === true);
        }
      }
      if (needsAlpha && !myKinds.includes(CARDS_ALPHA_KIND)) return false;
      const required = needsAlpha ? CARDS_ALPHA_KIND : CARDS_DRAW_KIND;
      const workers: WorkerSeen[] = peers
        .filter((x) => (x.id === full.id || (x.kinds ?? []).includes(required)) && x.report?.machine)
        .map((x) => ({ host: x.id, at: x.id === full.id ? now : (x.lastSeen ?? 0), machine: x.report!.machine, never: [] }));
      return mayClaim(required, full.id, workers, balance, now, ONLINE_MS);
    }
    if (!usesFootage(job.kind)) return true;
    const edit = editOf(job);
    if (!files.has(edit)) files.set(edit, editFiles(edit));
    const rows = files.get(edit)!;
    // no files left (the edit is gone): the claim fails it with its reason (worker.ts)
    if (!rows.length) return true;
    const serverRuns = serverOpen(job);
    const allows = downloadsAllowFor(actor);
    const rank = (dev: Device) => rankOf(rows.map((r) => atFor(r, dev.id, foldersForDevice(actor, dev), allows, serverRuns)));
    const mine = rank(full);
    if (!mine) return false;
    const ranked = peers.filter((x) => x.id === full.id || (x.kinds ?? []).includes(job.kind)).map((x) => ({ x, r: x.id === full.id ? mine : rank(x) }));
    return winsClaim(job, full.id, ranked, balance, now);
  };
}
