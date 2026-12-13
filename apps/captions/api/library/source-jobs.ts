import path from "node:path";
import { homedir } from "node:os";
import { stat } from "node:fs/promises";
import { serverKind } from "../lib/env";
import { isThisMachine } from "../lib/devices";
import { THIS_COMPUTER, selectedImportFolder, folderIn, underFolder, type StorageFolder } from "../../contracts/storage";
import { storageOf } from "../devices-storage";
import { libraryWorkspace } from "../work/server-work";
import { listDevices } from "../lib/devices";
import { projectOf } from "../lib/project-of";
import type { SessionUser } from "../users";
import { libraryChanged } from "./access";
import { libraryDb } from "./db";
import { keptOut, leftOutFor } from "./report";
import { atomic, fileSource, recordOrigin, requireProject, hash, type Origin } from "./documentary";
import { indexOnMac, type OnMacIndex } from "./on-mac";
import { sendLater, sendsFromComputer } from "./derived";
import { blurAtIntake } from "./upload-gate";

export const SOURCE_TASK = "documentary-source";
export type Candidate = { origin: Origin; title: string; duration?: number; file?: string };
export type SourceRequest = {
  mode: "search" | "inspect" | "acquire";
  provider: "youtube" | "archive" | "image" | "page";
  lib: string;
  computer: string;
  query?: string;
  channel?: string;
  origin?: Origin;
  file?: string;
  start: number;
  end: number;
  handles: number;
  format: "video" | "audio" | "image";
  passage?: string;
  selector?: string;
  holds?: number[];
  folder?: string;
  dest?: string;
  project?: string;
  category?: string;
  ref: string;
  full?: boolean;
};
export type SourceResult = {
  candidates?: Candidate[];
  media?: OnMacIndex;
  actual?: number;
  duration?: number;
  sync?: number;
  requested?: number[];
  inspected?: number[];
  capture?: { at: string; text: string; scroll: number[] };
  credit?: Partial<Origin>;
  fallback?: boolean;
};
export function linkOf(raw: string) {
  const u = new URL(raw);
  if (!["https:", "http:"].includes(u.protocol) || u.password || u.username) throw new Error("Give a public link");
  u.hash = "";
  const id = u.searchParams.get("v");
  u.search = "";
  if (id && /(^|\.)youtube\.com$/.test(u.hostname)) u.searchParams.set("v", id);
  return u.href;
}
export function sourceKey(r: Omit<SourceRequest, "ref">) {
  return hash([
    r.lib,
    r.mode,
    r.origin?.id,
    r.file,
    r.start,
    r.end,
    r.handles,
    r.format,
    r.passage,
    r.selector,
    r.holds,
    r.mode === "search" ? [r.provider, r.query, r.channel] : null,
  ]);
}
const part = (s: string) =>
  s
    .replace(/[/\\:\x00-\x1f]/g, " ")
    .replace(/^\.+/, "")
    .trim() || "Untitled";
export async function destinations(actor: string, lib: string) {
  const st = await storageOf(actor);
  const of = await projectOf({ username: actor } as SessionUser);
  const ws = libraryWorkspace(lib) ?? of?.(undefined);
  const inWs = (f: StorageFolder) => !ws || folderIn(f, (w) => (of ? of(w) : w) === ws);
  const computers = listDevices((d) => d.owner === actor).map(({ id, name }) => ({ id, name }));
  // This Mac may have only a local Media folder, before the person connects any other computer.
  if (
    serverKind() === "mac" &&
    (st.folders.some((f) => f.role === "footage" && f.origin.host === THIS_COMPUTER && inWs(f)) || !computers.some((d) => isThisMachine(d.id)))
  )
    computers.push({ id: THIS_COMPUTER, name: "This Mac" });
  return computers.map((d) => {
    const at = (f: StorageFolder) => (f.origin.host === d.id ? (f.mountPath ?? f.origin.path) : f.reach[d.id]?.path);
    const f = selectedImportFolder(
      st,
      d.id,
      ws,
      st.folders.filter((f) => inWs(f) && !!at(f)),
    );
    return {
      computer: d.id,
      name: d.name,
      folder: f?.id,
      path: f && at(f),
      waiting: !!f && (!!f.missing || !!f.error || (!!f.folderState && f.folderState !== "ok")),
      excluded: keptOut(st, d.id),
    };
  });
}

export async function target(actor: string, r: SourceRequest, reserve = false) {
  const d = libraryDb();
  const dest = (await destinations(actor, r.lib)).find((x) => x.computer === r.computer);
  if (!dest?.path || (!reserve && dest.waiting) || !dest.folder || (r.folder && r.folder !== dest.folder))
    throw new Error("Waiting for the selected Media folder");
  const project = requireProject(d, r.lib, r.project!);
  const category = d.prepare("SELECT name FROM collections WHERE library_id=? AND id=? AND kind='manual'").get(r.lib, r.category!);
  if (!category) throw new Error("Choose a source category");
  const dir = r.dest ?? path.join(dest.path, "Imports", part(project), part(String(category.name)));
  if (!underFolder(dir, dest.path) || dest.excluded.some((x) => underFolder(dir, x)) || (await leftOutFor(actor, r.lib, r.computer))(dir))
    throw new Error("The original destination is unavailable");
  return { folder: dest.folder, dir, root: dest.path };
}
export const homePath = (p: string) => (p.startsWith("~/") ? path.join(homedir(), p.slice(2)) : p);
export function activeSource(r: SourceRequest) {
  return !!libraryDb().prepare("SELECT 1 FROM source_jobs WHERE ref=? AND request=?").get(r.ref, JSON.stringify(r));
}

export async function fileAcquisition(actor: string, r: SourceRequest, res: SourceResult) {
  if (!res.media || !r.origin || !r.project || !r.category) throw new Error("No completed acquisition");
  const d = libraryDb(),
    dest = await target(actor, r),
    x = res.media;
  const sameFolder = dest.dir.startsWith("~/") ? path.dirname(x.path).endsWith(dest.dir.slice(1)) : path.dirname(x.path) === dest.dir;
  if (!activeSource(r) || !path.isAbsolute(x.path) || !sameFolder || !path.basename(x.path).startsWith(r.ref + ".") || !x.sha256 || !x.quick)
    throw new Error("Check this acquisition before filing");
  if (d.prepare("SELECT 1 FROM source_blocks WHERE library_id=? AND origin=?").get(r.lib, r.origin.id))
    throw new Error("Source withdrawn before filing");
  const old = d.prepare("SELECT filed FROM source_jobs WHERE ref=?").get(r.ref)?.filed;
  let version = old ? String(old) : undefined;
  if (!version) {
    const blur = blurAtIntake(actor, r.lib, undefined, r.project);
    if (serverKind() === "mac" && (r.computer === THIS_COMPUTER || isThisMachine(r.computer))) {
      const { takeFile } = await import("./watch");
      const info = await stat(x.path);
      if (info.size !== x.size || !activeSource(r)) throw new Error("Check the original and selection before filing");
      const result = await takeFile(
        r.lib,
        { mode: "reference", addedBy: actor, path: homePath(dest.root), blur },
        x.path,
        x.size,
        Math.floor(info.mtimeMs),
      );
      version = result.versionId ?? undefined;
    } else {
      const result = sendsFromComputer(r.lib, x.name, r.project, blur)
        ? sendLater(r.lib, actor, {
            filename: x.name,
            fromPath: x.path,
            device: r.computer,
            size: x.size,
            quick: x.quick,
            sha256: x.sha256,
            blur,
            returnMatch: true,
          })
        : await indexOnMac(r.lib, actor, { ...x, device: r.computer, folder: dest.folder, blur }, { reportTrashed: true });
      version = "versionId" in result ? result.versionId : "matchedVersion" in result ? result.matchedVersion : undefined;
    }
    if (!version) throw new Error("Check Trash or the original file");
    if (!activeSource(r)) throw new Error("The selection changed during indexing");
  }
  const filed = version,
    origin = r.origin;
  atomic(d, () => {
    recordOrigin(d, r.lib, { ...origin, ...res.credit }, filed, res.actual ?? 0, {
      sha256: x.sha256,
      requested: [r.start, r.end],
      duration: res.duration,
      samples: res.requested,
      sync: res.sync,
      inspected: res.inspected,
      folder: r.folder,
      capture: res.capture,
    });
    fileSource(d, r.lib, r.project!, r.category!, filed, actor);
    d.prepare("UPDATE source_jobs SET filed=?,error=NULL WHERE ref=?").run(filed, r.ref);
  });
  libraryChanged(r.lib);
  return filed;
}
