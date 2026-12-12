import path from "node:path";
import { hostsOriginals, hostsProxies, type Intake } from "../../contracts/library";
import { finalsDirName } from "../../contracts/storage";
import { deviceOf } from "../lib/devices";
import { serverKind } from "../lib/env";
import { sha256File } from "../lib/uploads";
import { startTask, taskFor } from "../work/tasks";
import type { LibrarySaveInput } from "../work/tasks/library-save";
import { accountOf, libraryChanged } from "./access";
import { mayRemoveServerCopy } from "./whereis";
import { storedOriginal } from "./availability";
import { blobs, fileBlur, fileProxy, libraryDb, sendUpload, versionUpload } from "./db";
import { downloadName, foldersFor } from "./helpers";
import { isCachePinned, withPinnedCache } from "./storage/cache";

const SAVE = "library-save";
const ref = (id: string) => "phone:" + id;
const db = libraryDb;
type Receipt = {
  version_id: string;
  source_key: string;
  bytes: number;
  sha256: string;
  computer: string | null;
  folder: string | null;
  path: string | null;
  verified_at: number | null;
  removing: number;
  removed_at: number | null;
  error: string | null;
  target: string | null;
  kind: string;
  lib: string;
  home: string;
  key: string;
  created_at: number;
  actual: number;
  digest: string;
};

function receipt(id: string): Receipt | undefined {
  return db()
    .prepare(
      `SELECT p.*, a.kind, a.library_id AS lib, l.workspace_id AS home, v.source_key AS key,
    v.created_at, v.bytes AS actual, v.sha256 AS digest FROM phone_receipts p
    JOIN asset_versions v ON v.id=p.version_id JOIN assets a ON a.current_version_id=v.id AND a.id=v.asset_id
    JOIN libraries l ON l.id=a.library_id WHERE v.id=? AND v.origin='phone' AND a.trashed_at IS NULL
    AND v.held IS NOT 1 AND a.left_hidden_at IS NULL`,
    )
    .get(id) as Receipt | undefined;
}

// Inside the same transaction as the new version. Never adopt a historical object,
// a phone-made proxy or a held-for-blur upload into this delivery queue.
export function registerPhone(id: string, sha: string) {
  if (serverKind() === "mac" || !/^[0-9a-f]{64}$/.test(sha) || hostsOriginals(versionUpload(id)) || fileBlur(id)?.blur === "yes") return;
  db()
    .prepare(
      `INSERT OR IGNORE INTO phone_receipts (version_id, source_key, sha256, bytes)
    SELECT id, source_key, sha256, bytes FROM asset_versions WHERE id=? AND origin='phone' AND sha256=?
    AND source_key NOT LIKE 'mac:%' AND held IS NOT 1`,
    )
    .run(id, sha);
}

export function phoneIntake(assetId: string, versionId: string): Intake | null {
  const row = receipt(versionId);
  if (!row) return null;
  const item = { assetId, versionId, delivery: true as const };
  const task = taskFor(SAVE, ref(versionId));
  if (row.error) return { ...item, step: "failed", failed: "copy", error: row.error };
  if (task?.state === "failed" || (task?.state === "queued" && task.error))
    return { ...item, step: "failed", failed: "copy", error: task.error ?? "Could not confirm the original" };
  if (row.verified_at) return { ...item, step: "done", computer: deviceOf(row.computer!)?.name };
  return { ...item, step: "held", ...(task?.state === "running" ? {} : { waiting: true as const }) };
}

/** Only outstanding phone transfers, for the owner's status dialog. */
export function phoneStatus(library: string, owner = false) {
  taskFor(SAVE, "");
  const rows = db()
    .prepare(
      `SELECT a.id AS asset, a.title AS name, p.verified_at AS verified, p.folder, p.version_id,
    COALESCE(p.error,t.error) AS error, t.state AS state FROM phone_receipts p
    JOIN asset_versions v ON v.id=p.version_id JOIN assets a ON a.current_version_id=v.id
    LEFT JOIN computer_tasks t ON t.kind='library-save' AND t.ref='phone:' || v.id
    WHERE a.library_id=? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND p.removed_at IS NULL`,
    )
    .all(library) as { asset: string; name: string; folder: string | null; version_id: string; verified: number | null; error: string | null; state: string | null }[];
  if (!rows.length) return undefined;
  const result = { waiting: 0, running: 0, saved: 0, failed: [] as { asset: string; name: string; error: string; reroute?: string }[] };
  for (const r of rows) {
    if (r.error && r.state !== "running") result.failed.push({ asset: r.asset, name: r.name, error: r.error,
      ...(owner && r.folder && !r.verified ? { reroute: r.version_id } : {}) });
    else if (r.verified) result.saved++;
    else if (r.state === "running") result.running++;
    else result.waiting++;
  }
  return result;
}

function intact(r: Receipt) {
  const current = r.removing
    ? r.key === "mac:" + r.version_id && !!r.verified_at && !!r.path
    : r.key === r.source_key && storedOriginal(r.version_id);
  return current && !r.removed_at && r.digest === r.sha256 && r.bytes === r.actual && fileBlur(r.version_id)?.blur !== "yes";
}

async function targets(r: Receipt) {
  const owner = accountOf(r.home);
  if (!owner) return null;
  // Pin the import subfolder to the upload day even across a restart or midnight.
  const day = new Date(r.created_at).toISOString().slice(0, 10);
  const folders = await foldersFor(owner, r.lib, "media", day, r.folder ?? undefined);
  for (const [computer, f] of Object.entries(folders)) {
    if (r.computer && (computer !== r.computer || f.id !== r.folder)) delete folders[computer];
    else if (r.target && r.target !== f.path) delete folders[computer];
  }
  return { owner, folders };
}

const scheduling = new Map<string, Promise<void>>();
export function queuePhone(id: string, retry = false) {
  const pending = scheduling.get(id);
  if (pending) return pending;
  const started = schedule(id, retry)
    .catch((e) => {
      const r = receipt(id);
      if (r && !r.removed_at) {
        db().prepare("UPDATE phone_receipts SET error=? WHERE version_id=?").run("Could not start the transfer. Check the import folder.", id);
        libraryChanged(r.lib);
      }
      throw e;
    })
    .finally(() => scheduling.delete(id));
  scheduling.set(id, started);
  return started;
}

async function schedule(id: string, retry: boolean) {
  const r = receipt(id);
  if (!r || !intact(r)) return;
  const t = taskFor(SAVE, ref(id));
  if (t?.state === "running" || (!retry && (t?.state === "failed" || t?.state === "queued"))) return;
  const target = await targets(r);
  if (!target || !Object.keys(target.folders).length) {
    if (retry) throw new Error("Reconnect the selected import folder");
    return;
  }
  const { libraryWorkspace } = await import("../work/server-work");
  const current = receipt(id);
  if (!current || !intact(current) || current.verified_at !== r.verified_at) return;
  const input: LibrarySaveInput = {
    lib: r.lib,
    filename: finalsDirName(downloadName(id)),
    staged: "",
    sources: [],
    folders: target.folders,
    footage: true,
    phone: { id, sha256: r.sha256, ...(r.path ? { verify: r.path } : {}) },
  };
  db().prepare("UPDATE phone_receipts SET error=NULL WHERE version_id=?").run(id);
  await startTask(SAVE, ref(id), target.owner, libraryWorkspace(r.lib), input);
  libraryChanged(r.lib);
}

/** An explicit owner request can move an unfinished transfer. Never redirect a confirmed copy. */
export async function changePhoneDestination(id: string) {
  const r = receipt(id);
  if (!r || !intact(r) || !r.folder || r.verified_at || scheduling.has(id)) return false;
  const target = await targets({ ...r, computer: null, folder: null, target: null });
  if (!target || !Object.keys(target.folders).length || scheduling.has(id)) return false;
  const changed = db().prepare(`UPDATE phone_receipts SET computer=NULL, folder=NULL, target=NULL
    WHERE version_id=? AND folder=? AND computer=? AND target=? AND path IS NULL AND verified_at IS NULL AND removed_at IS NULL
      AND EXISTS (SELECT 1 FROM assets WHERE current_version_id=? AND trashed_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM computer_tasks WHERE kind='library-save' AND ref=? AND state='running')`)
    .run(id, r.folder, r.computer, r.target, id, ref(id));
  if (!changed.changes) return false;
  await queuePhone(id, true);
  return true;
}

export function startPhoneDelivery(version: string, libraryId: string) {
  if (!receipt(version)) return {};
  void queuePhone(version).catch(() => libraryChanged(libraryId));
  return { libraryId, delivery: true };
}

function atTarget(file: string, folder: string) {
  if (!path.isAbsolute(file) || path.resolve(file) !== file) return false;
  const dir = path.dirname(file).normalize("NFC");
  return folder.startsWith("~/") ? dir.endsWith(path.normalize(folder.slice(1)).normalize("NFC")) : dir === path.resolve(folder).normalize("NFC");
}

// Re-resolve on claim and again before applying. A switched workspace, replaced
// version, disconnected disk or changed destination cannot acknowledge this save.
export async function phoneTarget(input: LibrarySaveInput, computer: string) {
  if (!input.phone) return null;
  const r = receipt(input.phone.id);
  if (!r || !intact(r) || r.lib !== input.lib || r.sha256 !== input.phone.sha256) return null;
  const f = (await targets(r))?.folders[computer];
  const expected = input.folders[computer];
  if (!f || !expected || f.id !== expected.id || f.path !== expected.path || (r.path && !atTarget(r.path, f.path))) return null;
  // Bind before sending the first byte. A lost reply may leave a completed
  // file on this computer, so a retry must find the same folder and name.
  const bound = db()
    .prepare(
      `UPDATE phone_receipts SET computer=?, folder=?, target=?
    WHERE version_id=? AND removed_at IS NULL AND (computer IS NULL OR (computer=? AND folder=? AND target=?))`,
    )
    .run(computer, f.id, f.path, r.version_id, computer, f.id, f.path);
  return bound.changes ? f : null;
}

export async function phoneFile(input: LibrarySaveInput, computer: string) {
  if (!input.phone || input.phone.verify || !(await phoneTarget(input, computer))) return undefined;
  const r = receipt(input.phone.id);
  if (!r || !intact(r) || r.verified_at) return undefined;
  return blobs.localCopy(r.source_key);
}

export async function phoneLanded(input: LibrarySaveInput, computer: string, x: { path: string; size: number; quick: string; sha256?: string }) {
  const folder = await phoneTarget(input, computer);
  const id = input.phone!.id;
  const r = receipt(id);
  if (!r || !folder || !intact(r) || !atTarget(x.path, folder.path) || (r.path && r.path !== x.path) || x.size !== r.bytes || x.sha256 !== r.sha256)
    throw new Error("Could not verify the original in the selected folder");
  const d = db(),
    now = Date.now();
  d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare(`UPDATE phone_receipts SET computer=?, folder=?, path=?, verified_at=?, error=NULL WHERE version_id=?`).run(
      computer,
      folder.id,
      x.path,
      now,
      id,
    );
    d.prepare(
      `INSERT OR REPLACE INTO version_places (version_id,device,kind,folder_id,path,bytes,quick,sha256,confirmed_at,checked_at,verified_at,state,source)
      VALUES (?,?,'original',?,?,?,?,?,?,?,?,'verified','scan')`,
    ).run(id, computer, folder.id, x.path, r.bytes, x.quick, r.sha256, now, now, now);
    d.prepare("UPDATE asset_versions SET quick=COALESCE(quick,?), full_sha256=? WHERE id=?").run(x.quick, r.sha256, id);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  libraryChanged(r.lib);
  await retirePhoneOriginal(id, now);
}

const removing = new Set<string>();
// A scan may replace the place timestamp. That can trigger a new full check, never deletion.
function canRetire(r: Receipt, requestCheck = false) {
  const id = r.version_id;
  return (
    r.verified_at &&
    r.path &&
    r.computer &&
    deviceOf(r.computer)?.owner === accountOf(r.home) &&
    mayRemoveServerCopy(id).ok &&
    !isCachePinned(r.source_key) &&
    !hostsOriginals(sendUpload(id)) &&
    fileBlur(id)?.blur !== "yes" &&
    db()
      .prepare(
        `SELECT 1 FROM version_places WHERE version_id=? AND device=? AND folder_id=? AND path=?
      AND bytes=? AND sha256=? AND kind='original' AND state='verified' AND (? OR verified_at=?)`,
      )
      .get(id, r.computer, r.folder, r.path, r.bytes, r.sha256, Number(requestCheck), r.verified_at) &&
    !db()
      .prepare(
        `SELECT 1 FROM assets WHERE current_version_id=? AND has_review=1
      UNION ALL SELECT 1 FROM jobs WHERE version_id=? AND state IN ('queued','running')
      UNION ALL SELECT 1 FROM asset_versions WHERE source_key=? AND id<>?
      UNION ALL SELECT 1 FROM derivatives WHERE storage_key=?
      UNION ALL SELECT 1 FROM copy_sends WHERE storage_key=?
      UNION ALL SELECT 1 FROM shares WHERE original_version=? AND expires_at>?`,
      )
      .get(id, id, r.source_key, id, r.source_key, r.source_key, id, Date.now())
  );
}

// Normal job completion may request a fresh verification, never authorize
// removal using a stale place row. A crash can leave an unreferenced object,
// but never a version pointing at an object we have removed.
export async function retirePhoneOriginal(id: string, verifiedNow?: number): Promise<boolean> {
  const r = receipt(id);
  if (!r || !intact(r) || removing.has(id) || !canRetire(r, verifiedNow === undefined)) return false;
  if (r.kind === "video" && hostsProxies(versionUpload(id)) && fileProxy(id) !== "no") {
    // A completed encode can intentionally produce no file when the proxy would be larger.
    const ready = db().prepare(`SELECT 1 FROM derivatives WHERE version_id=? AND kind='proxy'
      UNION ALL SELECT 1 FROM jobs WHERE version_id=? AND kind='proxy' AND state='done'`).get(id, id);
    if (!ready) return false;
  }
  if (r.verified_at !== verifiedNow) {
    await queuePhone(id);
    return false;
  }
  if (!r.removing) {
    const d = db();
    d.exec("BEGIN IMMEDIATE");
    try {
      const updated = d
        .prepare(
          `UPDATE asset_versions SET source_key=?, mac_path=?, mac_device=?, from_path=?, from_device=?
        WHERE id=? AND source_key=? AND origin='phone'`,
        )
        .run("mac:" + id, r.path, r.computer, r.path, r.computer, id, r.source_key);
      if (!updated.changes) {
        d.exec("ROLLBACK");
        return false;
      }
      d.prepare("UPDATE phone_receipts SET removing=1 WHERE version_id=?").run(id);
      d.exec("COMMIT");
    } catch (e) {
      d.exec("ROLLBACK");
      throw e;
    }
  }
  removing.add(id);
  try {
    const file = await blobs.stat(r.source_key);
    if (file) {
      if (file.bytes !== r.bytes) return false;
      if ((await withPinnedCache(r.source_key, async () => sha256File(await blobs.localCopy(r.source_key)))) !== r.sha256) return false;
      const latest = receipt(id);
      if (!latest || !latest.removing || latest.key !== "mac:" + id || !intact(latest) || !canRetire(latest)) return false;
      await blobs.delete(r.source_key);
    }
    db().prepare("UPDATE phone_receipts SET removed_at=?, removing=0 WHERE version_id=? AND removing=1").run(Date.now(), id);
    libraryChanged(r.lib);
    return true;
  } finally {
    removing.delete(id);
  }
}

export async function resumePhoneDeliveries(library?: string) {
  const rows = db()
    .prepare(
      `SELECT p.version_id AS id, p.verified_at AS verified FROM phone_receipts p
    JOIN asset_versions v ON v.id=p.version_id JOIN assets a ON a.current_version_id=v.id
    WHERE p.removed_at IS NULL AND a.trashed_at IS NULL AND (? IS NULL OR a.library_id=?)`,
    )
    .all(library ?? null, library ?? null) as { id: string; verified: number | null }[];
  for (const r of rows) {
    try {
      if (r.verified) await retirePhoneOriginal(r.id);
      else await queuePhone(r.id);
    } catch (e) {
      console.warn("[library] phone delivery:", e instanceof Error ? e.message : e);
    }
  }
}
