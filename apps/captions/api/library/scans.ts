import { createHash } from "node:crypto";
import type { Device } from "../../contracts/providers";
import type { StorageFolder } from "../../contracts/storage";
import type { LibraryScan, ScanCounts } from "../../contracts/library";
import { storageOf } from "../devices-storage";
import { notifyReader } from "./scan-notices";
import { deviceOf } from "../lib/devices";
import { libraryChanged } from "./access";
import { libraryDb } from "./db";
import { librariesOf } from "./report";

// A listing can finish well before the last file has been indexed. Only a reader
// which has accounted for every page and its index replies can finish a run.
export function scanKey(f: StorageFolder): string {
  return createHash("sha256")
    .update(JSON.stringify([f.id, f.createdAt, f.origin.host, f.origin.path, f.mountPath, f.workspace, f.workspaces, f.leaveOut]))
    .digest("hex");
}

// A new request changes the signal seen by a connected reader without waking
// its disk on every heartbeat. One walk satisfies all libraries sharing a folder.
function lastRequest(f: StorageFolder) {
  const r = libraryDb()
    .prepare("SELECT MAX(requested) AS at FROM folder_scans WHERE computer=? AND folder_id=? AND revision=?")
    .get(f.origin.host, f.id, scanKey(f)) as { at: number | null };
  return r.at;
}

export function readerKey(f: StorageFolder) {
  const at = lastRequest(f);
  return scanKey(f) + (at ? "." + at : "");
}

export async function requestScan(owner: string, library: string, folder: string) {
  const f = (await storageOf(owner)).folders.find((x) => x.id === folder && x.role === "footage");
  if (!f || deviceOf(f.origin.host)?.owner !== owner || !(await librariesOf(owner, f, false)).some((l) => !l.locate && l.id === library))
    return false;
  const now = Math.max(Date.now(), (lastRequest(f) ?? 0) + 1);
  libraryDb()
    .prepare(
      `INSERT INTO folder_scans (library_id, folder_id, computer, revision, run, requested, started, updated)
    VALUES (?, ?, ?, ?, '', ?, 0, ?) ON CONFLICT(library_id, folder_id, computer) DO UPDATE SET
    revision=excluded.revision, run='', requested=excluded.requested, started=0, updated=excluded.updated,
    found=0, failed=0, details=NULL, finished=NULL, last_success=CASE WHEN revision=excluded.revision THEN last_success END`,
    )
    .run(library, f.id, f.origin.host, scanKey(f), now, now);
  notifyReader(f.origin.host);
  libraryChanged(library);
  return true;
}

export async function recordScan(d: Device, input: Record<string, unknown>) {
  const { folder, revision, run, phase, found = 0, failed = 0 } = input;
  if (
    d.owner === "workspace" ||
    typeof folder !== "string" ||
    typeof run !== "string" ||
    !run ||
    run.length > 80 ||
    !Number.isSafeInteger(found) ||
    Number(found) < 0 ||
    !Number.isSafeInteger(failed) ||
    Number(failed) < 0 ||
    (phase !== "start" && phase !== "index" && phase !== "finish")
  )
    return false;
  const counts = input.counts as ScanCounts | undefined;
  if (counts !== undefined && (!counts ||
      ![counts.known, counts.indexed, counts.excluded, counts.settling].every(n => Number.isSafeInteger(n) && n >= 0) ||
      counts.known + counts.indexed + counts.excluded + counts.settling > Number(found))) return false;
  const details = counts ? JSON.stringify({ known: counts.known, indexed: counts.indexed, excluded: counts.excluded, settling: counts.settling }) : null;
  const f = (await storageOf(d.owner)).folders.find((x) => x.id === folder && x.origin.host === d.id && x.role === "footage");
  if (!f) return false;
  const libs = (await librariesOf(d.owner, f, false)).filter((l) => !l.locate);
  if (revision !== readerKey(f)) return false;
  const config = scanKey(f);
  const db = libraryDb(),
    now = Date.now();
  for (const l of libs) {
    const result =
      phase === "start"
        ? db
            .prepare(
              `INSERT INTO folder_scans (library_id, folder_id, computer, revision, run, started, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(library_id, folder_id, computer) DO UPDATE SET
        run=excluded.run, revision=excluded.revision, started=excluded.started, updated=excluded.updated,
        requested=CASE WHEN revision=excluded.revision THEN requested END,
        found=0, failed=0, details=NULL, finished=NULL, last_success=CASE WHEN revision=excluded.revision THEN last_success END
        WHERE run<>excluded.run OR revision<>excluded.revision`,
            )
            .run(l.id, folder, d.id, config, run, now, now)
        : db
            .prepare(
              `UPDATE folder_scans SET found=?, failed=?, details=?, updated=?, finished=?,
          last_success=CASE WHEN ? THEN ? ELSE last_success END
          WHERE library_id=? AND folder_id=? AND computer=? AND revision=? AND run=? AND finished IS NULL AND found<=?`,
            )
            .run(
              Number(found),
              Number(failed),
              details,
              now,
              phase === "finish" ? now : null,
              Number(phase === "finish" && !failed && !counts?.settling),
              now,
              l.id,
              folder,
              d.id,
              config,
              run,
              Number(found),
            );
    if (result.changes) {
      libraryChanged(l.id);
      if (phase === "finish" && !failed)
        void import("./phone").then((m) => m.resumePhoneDeliveries(l.id)).catch((e) => console.warn("[library] delivery:", e));
    }
  }
  return true;
}

export function scanOf(library: string, f: StorageFolder): LibraryScan {
  const row = libraryDb()
    .prepare(
      `SELECT found, failed, details, finished, updated, requested, started, last_success AS lastSuccess
    FROM folder_scans WHERE library_id=? AND folder_id=? AND computer=? AND revision=?`,
    )
    .get(library, f.id, f.origin.host, scanKey(f)) as (Pick<LibraryScan, "found" | "failed" | "finished" | "updated" | "requested" | "started" | "lastSuccess"> & { details: string | null }) | undefined;
  const { details, ...status } = row ?? {};
  return {
    folder: f.id,
    host: f.origin.host,
    name: f.origin.path.split("/").filter(Boolean).pop() ?? f.name,
    computer: deviceOf(f.origin.host)?.name ?? "your computer",
    access: f.folderState,
    ...status,
    ...(details ? { counts: JSON.parse(details) as ScanCounts } : {}),
  };
}
