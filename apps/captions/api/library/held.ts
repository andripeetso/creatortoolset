/**
 * A file to blur that came from a phone or a browser (docs/media-library-proxies-prd.md R13). The server takes it and
 * holds it: its version is recorded as on a computer (source "mac:<id>", so nothing here plays, serves or cuts it) and the
 * bytes wait in library/held/<version id>, outside the library's store. The main computer (one of the library's own
 * account with a Source media folder for it: the import rule) copies the file into Imports and indexes it in place; that
 * copy is the master, and only then is the file processed, as any file there. Blurred: the held file is deleted. No
 * faces, or kept as filmed: it becomes the clip's uploaded original where Upload's Originals part (the Blurred row) is
 * on, and is deleted where it is off. Nothing here goes for its age: with the main computer away the file waits.
 */
import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { hostsOriginals, type Intake } from "../../contracts/library";
import { finalsDirName } from "../../contracts/storage";
import { deviceOf } from "../lib/devices";
import { env } from "../lib/env";
import { emitEvent } from "../lib/events";
import { wakeEditorPolls } from "../lib/mac-claude";
import { pluginDeviceJobs } from "../lib/plugin";
import { rootAt } from "../lib/storage";
import { dropTask, startTask, taskFor } from "../work/tasks";
import { accountOf, libraryChanged } from "./access";
import { blobs, fileBlur, libraryDb, librarySetting, libraryUpload } from "./db";
import { downloadName, foldersFor } from "./helpers";
import { STORED_ORIGINAL_SQL } from "./availability";
import { phoneIntake, queuePhone } from "./phone";
import { enqueueJob } from "./jobs";

const dir = () => path.join(env.dataDir, "library", "held");
/** Where the server holds version `versionId`'s file. */
export const heldFile = (versionId: string): string => path.join(dir(), versionId);
/** The library save that copies it to the main computer (work/tasks/library-save.ts), by its ref. */
const SAVE = "library-save";
const refOf = (versionId: string) => `held:${versionId}`;
const pullRefOf = (versionId: string) => `pull:${versionId}`;
const db = () => libraryDb();

/** The original is on the server's store (not a computer's, not a proxy standing in for it — matches copies.ts STORED). */
export { STORED_ORIGINAL_SQL };

/**
 * Asks the main computer for held version `versionId`: a library save for the computers of the library's own account
 * that have its Source media folder, whoever sent the file (a member's goes to the owner's, never the member's). With
 * none online it waits, for as long as it takes.
 * shortcut: the folders are read when it is asked for, so a folder added later is seen at the next start or Retry
 */
export async function pullHeld(versionId: string): Promise<void> {
  const v = db()
    .prepare(
      `SELECT a.library_id AS lib, l.workspace_id AS home FROM asset_versions v JOIN assets a ON a.id = v.asset_id JOIN libraries l ON l.id = a.library_id
       WHERE v.id = ? AND v.held = 1 AND v.mac_path IS NULL`,
    )
    .get(versionId) as { lib: string; home: string } | undefined;
  const owner = v && accountOf(v.home);
  if (!v || !owner) return;
  const folders = await foldersFor(owner, v.lib, "media");
  if (!Object.keys(folders).length) return;
  const { libraryWorkspace } = await import("../work/server-work");
  await startTask(SAVE, refOf(versionId), owner, libraryWorkspace(v.lib), { lib: v.lib, filename: finalsDirName(downloadName(versionId)), staged: heldFile(versionId), folders, footage: true, sources: [], held: versionId });
}

/** The stored original `versionId` may be copied to the main computer for its blur now, or null if not. */
export function storedToPull(versionId: string): { lib: string; home: string; key: string; quick: string | null } | null {
  const f = fileBlur(versionId);
  if (f?.blur !== "yes" || f.blurredVersionId) return null;
  const v = db()
    .prepare(
      `SELECT a.library_id AS lib, l.workspace_id AS home, v.source_key AS key, v.quick
       FROM asset_versions v JOIN assets a ON a.id = v.asset_id JOIN libraries l ON l.id = a.library_id
       WHERE v.id = ? AND ${STORED_ORIGINAL_SQL} AND a.trashed_at IS NULL`,
    )
    .get(versionId) as { lib: string; home: string; key: string; quick: string | null } | undefined;
  return v ?? null;
}

/** Stops any pending stored-original pull for `versions` (clip trashed, kept as filmed, blurred, or deleted). */
export function dropPulls(versions: string[]): void {
  for (const v of versions) dropTask(SAVE, pullRefOf(v));
}

/**
 * A file to blur that only this server has (a phone's or a browser's upload, kept in the library's store): its copy goes
 * to the main computer's Imports as a held file's does, so Face Blur can cover it there (storedLanded). Asked once; a
 * failed copy, or one whose computer copy later disappeared, is asked again on the next event, start, or Retry. Never
 * moves or deletes the server's copy.
 */
export async function pullStored(versionId: string): Promise<void> {
  const v = storedToPull(versionId);
  const owner = v && accountOf(v.home);
  if (!v || !owner) return;
  const ref = pullRefOf(versionId);
  const was = taskFor(SAVE, ref);
  if (was && (was.state === "queued" || was.state === "running")) return;
  // already on one of the owner's computers: never copy it again (re-pulls only if that place went gone)
  const places = db()
    .prepare("SELECT device FROM version_places WHERE version_id = ? AND kind = 'original' AND state <> 'gone'")
    .all(versionId) as { device: string }[];
  if (places.some((p) => deviceOf(p.device)?.owner === owner)) return;
  const folders = await foldersFor(owner, v.lib, "media");
  if (!Object.keys(folders).length) return;
  // the computer's watcher finds the copy in Imports by this (on-mac.ts), so it is this clip there, never a new one
  if (!v.quick) {
    const { quickPrint } = await import("../work/files");
    const quick = await quickPrint(await blobs.localCopy(v.key));
    if (quick) db().prepare("UPDATE asset_versions SET quick = ? WHERE id = ? AND quick IS NULL").run(quick, versionId);
  }
  const { libraryWorkspace } = await import("../work/server-work");
  await startTask(SAVE, ref, owner, libraryWorkspace(v.lib), { lib: v.lib, filename: finalsDirName(downloadName(versionId)), staged: "", folders, footage: true, sources: [], pull: versionId });
  void wakeEditorPolls();
}

/** The main computer has a copy of stored version `versionId` (pullStored): it is the clip there too, and Face Blur is asked. */
export async function storedLanded(versionId: string, device: string, folder: string, x: { path: string; size: number; quick: string }): Promise<void> {
  const d = db();
  const v = d
    .prepare("SELECT v.bytes, v.quick, a.library_id AS lib, a.created_by AS by, a.trashed_at FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?")
    .get(versionId) as { bytes: number; quick: string | null; lib: string; by: string; trashed_at: number | null } | undefined;
  if (!v) return;
  if (x.size !== v.bytes || (v.quick && x.quick !== v.quick)) throw new Error("Not the file this save was given");
  const now = Date.now();
  d.prepare(
    `INSERT OR REPLACE INTO version_places (version_id, device, folder_id, path, bytes, quick, confirmed_at, checked_at, verified_at, state, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', 'scan')`,
  ).run(versionId, device, folder, x.path, x.size, x.quick, now, now, now);
  if (v.trashed_at === null) {
    const f = fileBlur(versionId);
    if (f?.blur === "yes" && !f.blurredVersionId) emitEvent("library.version.blur", { libraryId: v.lib, versionId, owner: v.by });
  }
  void (await import("./worker")).dropOriginal(versionId).catch((e: unknown) => console.warn("[library] dropOriginal:", e instanceof Error ? e.message : e));
  libraryChanged(v.lib);
}

/**
 * The main computer has the held file (its library save came back): `x` is where it is there, as that computer read it.
 * That copy is the master from here on: the version takes its place, and only now is the file processed, as any file
 * indexed there (Face Blur is asked; one with nothing to blur is settled at once). A hold that ended meanwhile takes nothing.
 */
export async function heldLanded(
  versionId: string,
  device: string,
  folder: string,
  x: { path: string; size: number; quick: string; duration?: number; width?: number; height?: number; thumb?: string },
): Promise<void> {
  const d = db();
  const v = d
    .prepare("SELECT v.bytes, v.quick, a.library_id AS lib, a.kind, a.created_by AS by FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND v.held = 1")
    .get(versionId) as { bytes: number; quick: string | null; lib: string; kind: string; by: string } | undefined;
  if (!v) return;
  if (x.size !== v.bytes || (v.quick && x.quick !== v.quick)) throw new Error("Not the file this save was given");
  const at = rootAt(x.path, deviceOf(device)?.report?.machine?.disks);
  // as that computer read it (on-mac.ts): no probe here, the file is not this server's to read
  const probe = { duration: x.duration ?? 0, width: x.width ?? 0, height: x.height ?? 0, fps: 0, rotation: 0, format: "", vcodec: v.kind === "audio" ? "" : "mac", pixFmt: "", acodec: "" };
  const now = Date.now();
  d.prepare("UPDATE asset_versions SET mac_path = ?, mac_device = ?, quick = ?, root = ?, root_rel = ?, probe = COALESCE(probe, ?) WHERE id = ? AND held = 1")
    .run(x.path, device, x.quick, at?.key ?? null, at?.rel ?? null, JSON.stringify(probe), versionId);
  d.prepare(
    `INSERT OR REPLACE INTO version_places (version_id, device, folder_id, path, bytes, quick, confirmed_at, checked_at, verified_at, state, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', 'scan')`,
  ).run(versionId, device, folder, x.path, x.size, x.quick, now, now, now);
  if (x.thumb) await (await import("./on-mac")).putThumb(v.lib, versionId, x.thumb);
  // from here it is a file on that computer, processed as one indexed there (on-mac.ts): its transcript is made there, as
  // the library's own account whoever sent the file (a member's computer does not have it)
  const home = (d.prepare("SELECT workspace_id AS home FROM libraries WHERE id = ?").get(v.lib) as { home: string } | undefined)?.home;
  if (v.kind === "video" && librarySetting(v.lib, "transcribe")) enqueueJob(d, v.lib, versionId, "transcribe", (home && accountOf(home)) || v.by);
  const f = fileBlur(versionId);
  if (f?.blur === "yes" && !f.blurredVersionId) emitEvent("library.version.blur", { libraryId: v.lib, versionId, owner: v.by });
  else {
    // decided before it landed (kept as filmed, Blur faces off since): settled now, and it follows Upload as a file added now
    await settleHeld(versionId);
    (await import("./derived")).followUpload(versionId);
  }
  libraryChanged(v.lib);
}

/**
 * Ends the hold of `versionId`, once its master is on the main computer and the clip is blurred or decided. Blurred: the
 * held file is deleted. No faces, or kept as filmed: it is the clip's uploaded original where Upload's Originals part is
 * on, and deleted where it is off. Still to blur, or not on the main computer yet: it waits (null). The write names the
 * hold it expects, so a late or a second answer never touches a clip settled meanwhile.
 */
const settling = new Set<string>();

export async function settleHeld(versionId: string): Promise<"deleted" | "kept" | null> {
  const f = fileBlur(versionId);
  if (!f || f.blur !== "yes" || f.blurredVersionId) dropPulls([versionId]);
  if (settling.has(versionId)) return null;
  const d = db();
  const v = d
    .prepare("SELECT a.library_id AS lib, a.created_by AS by FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND v.held = 1 AND v.mac_path IS NOT NULL")
    .get(versionId) as { lib: string; by: string } | undefined;
  if (!v || !f || (f.blur === "yes" && !f.blurredVersionId)) return null;
  const keep = f.blur === "no" && hostsOriginals(libraryUpload(v.lib)) && existsSync(heldFile(versionId));
  if (keep) {
    settling.add(versionId);
    try {
      const key = `libraries/${v.lib}/v/${versionId}/source`;
      // Put the blob while held = 1 is still set: if remote upload fails or the process restarts, resumeHeld retries instead of deleting the file
      await blobs.put(key, heldFile(versionId));
      const changed = d
        .prepare("UPDATE asset_versions SET held = NULL, source_key = ?, from_path = mac_path, from_device = mac_device, mac_path = NULL, mac_device = NULL WHERE id = ? AND held = 1 AND mac_path IS NOT NULL")
        .run(key, versionId).changes;
      if (!changed) return null;
      await rm(heldFile(versionId), { force: true });
      enqueueJob(d, v.lib, versionId, "probe", v.by);
    } finally {
      settling.delete(versionId);
    }
  } else {
    // nothing is awaited between the read above and this write: the hold is ended by the one answer that finds it
    if (!d.prepare("UPDATE asset_versions SET held = NULL WHERE id = ? AND held = 1 AND mac_path IS NOT NULL").run(versionId).changes) return null;
    await rm(heldFile(versionId), { force: true });
  }
  libraryChanged(v.lib);
  return keep ? "kept" : "deleted";
}

const heldWhere = (where: string, id: string) =>
  (db().prepare(`SELECT v.id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.held = 1 AND ${where} = ?`).all(id) as { id: string }[]).map((r) => r.id);
const pullsWhere = (where: string, id: string): string[] => {
  taskFor(SAVE, ""); // ensures computer_tasks exists
  return (
    db()
      .prepare(`SELECT v.id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE ${where} = ? AND EXISTS (SELECT 1 FROM computer_tasks t WHERE t.kind = ? AND t.ref = 'pull:' || v.id)`)
      .all(id, SAVE) as { id: string }[]
  ).map((r) => r.id);
};
/** Every hold or pending stored-original pull of a clip that can end now: a blurred copy joined it, or it was kept as filmed. */
export async function settleHeldOf(assetId: string): Promise<void> {
  for (const id of heldWhere("a.id", assetId)) await settleHeld(id);
  for (const id of pullsWhere("a.id", assetId)) {
    const f = fileBlur(id);
    if (!f || f.blur !== "yes" || f.blurredVersionId) dropPulls([id]);
  }
}
/** Every hold or pending stored-original pull of a library that can end now: its Blur faces went off. */
export async function settleHeldIn(libraryId: string): Promise<void> {
  for (const id of heldWhere("a.library_id", libraryId)) await settleHeld(id);
  for (const id of pullsWhere("a.library_id", libraryId)) {
    const f = fileBlur(id);
    if (!f || f.blur !== "yes" || f.blurredVersionId) dropPulls([id]);
  }
}

/** A held or stored file whose copy to the main computer failed is asked for again (the clip's Retry). */
export async function retryHeld(assetId: string): Promise<void> {
  for (const id of heldWhere("a.id", assetId)) await pullHeld(id);
  const cur = (db().prepare("SELECT current_version_id AS id FROM assets WHERE id = ? AND trashed_at IS NULL").get(assetId) as { id: string } | undefined)?.id;
  if (cur) { await pullStored(cur); await queuePhone(cur, true); }
}

/** Versions deleted for good (their clip's trash emptied): each one's held file and any pending pull go with it. */
export async function dropHeld(versions: string[]): Promise<void> {
  if (!versions.length) return;
  dropPulls(versions);
  for (const v of versions) {
    dropTask(SAVE, `phone:${v}`);
    if (!existsSync(heldFile(v))) continue;
    dropTask(SAVE, refOf(v));
    await rm(heldFile(v), { force: true });
  }
}

/**
 * At start: a held file whose version is gone is deleted (its clip was removed while the server was off), every hold that
 * can end ends (a stop between an answer and its file), and each file not on the main computer yet is asked for again.
 */
export async function resumeHeld(): Promise<void> {
  // the folder is listed before the rows are read, and no file goes while an upload is finishing: a finish moves its file
  // in a moment before it writes its row (routes.ts), and in a deploy's swap the old process may be doing just that
  const names = await readdir(dir()).catch(() => [] as string[]);
  const held = new Map((db().prepare("SELECT id, mac_path FROM asset_versions WHERE held = 1").all() as { id: string; mac_path: string | null }[]).map((r) => [r.id, r.mac_path]));
  const finishing = () => !!db().prepare("SELECT 1 FROM uploads WHERE state = 'finishing' LIMIT 1").get();
  for (const name of names) if (!held.has(name) && !finishing()) await rm(path.join(dir(), name), { force: true });
  for (const [id, placed] of held) await (placed ? settleHeld(id) : pullHeld(id));
}

/**
 * How far each file to blur of `libraryId` is (contracts Intake): with `assets`, those clips, the done ones too; without,
 * the clips the server holds a file of or is copying to the main computer now. Read from what is there each time; nothing is stored for it.
 */
export async function intakeOf(libraryId: string, assets?: string[]): Promise<Intake[]> {
  taskFor(SAVE, ""); // ensures computer_tasks exists
  const HELD = "SELECT h.id FROM asset_versions h WHERE h.asset_id = a.id AND h.held = 1 ORDER BY h.n DESC LIMIT 1";
  const PULLING = `EXISTS (SELECT 1 FROM computer_tasks t WHERE t.kind = '${SAVE}' AND t.ref = 'pull:' || v.id AND t.state IN ('queued', 'running', 'failed'))`;
  const rows = db()
    .prepare(
      `SELECT a.id AS assetId, v.id AS versionId, v.held, v.mac_path AS placed, a.current_version_id AS current, a.blur_note AS note
       FROM assets a JOIN asset_versions v ON v.id = COALESCE((${HELD}), a.current_version_id)
       WHERE a.library_id = ? AND a.trashed_at IS NULL AND ${assets ? `a.id IN (${assets.map(() => "?").join(", ") || "NULL"})` : `(EXISTS (${HELD}) OR ${PULLING} OR EXISTS (SELECT 1 FROM phone_receipts ph WHERE ph.version_id=v.id AND (ph.verified_at IS NULL OR ph.error IS NOT NULL OR EXISTS (
         SELECT 1 FROM computer_tasks t WHERE t.kind='library-save' AND t.ref='phone:' || v.id AND t.error IS NOT NULL AND t.state IN ('queued','failed')
       ))))`}
       ORDER BY a.created_at, a.id`,
    )
    .all(libraryId, ...(assets ?? [])) as { assetId: string; versionId: string; held: number | null; placed: string | null; current: string; note: string | null }[];
  // Face Blur's own queue (lib/plugin.ts preparing): what it says of each version
  const blurs = new Map(pluginDeviceJobs().flatMap((j) => j.preparing?.(libraryId) ?? []).map((p) => [p.versionId, p]));
  return rows.map((r): Intake => {
    const of = { assetId: r.assetId, versionId: r.versionId };
    const delivery = phoneIntake(r.assetId, r.versionId);
    if (delivery) return delivery;
    if (r.held && !r.placed) {
      const t = taskFor(SAVE, refOf(r.versionId));
      if (t?.state === "failed") return { ...of, step: "failed", failed: "copy", error: t.error ?? "" };
      return { ...of, step: "held", ...(t?.state === "running" ? {} : { waiting: true as const }) };
    }
    const f = fileBlur(r.versionId);
    if (f?.blur === "yes" && !f.blurredVersionId) {
      const p = taskFor(SAVE, pullRefOf(r.versionId));
      if (p?.state === "failed") return { ...of, step: "failed", failed: "copy", error: p.error ?? "" };
      if (p && (p.state === "queued" || p.state === "running")) return { ...of, step: "held", ...(p.state === "running" ? {} : { waiting: true as const }) };
      const b = blurs.get(r.versionId);
      if (b?.failed) return { ...of, step: "failed", failed: "blur", error: b.error ?? "" };
      if (b?.running) return { ...of, step: "blurring" };
      return { ...of, step: "computer", ...(b && !b.waiting ? {} : { waiting: true as const }) };
    }
    return { assetId: r.assetId, versionId: r.current, step: "done", result: f?.blur === "yes" ? "blurred" : r.note === "none" ? "noFaces" : "asFilmed" };
  });
}
