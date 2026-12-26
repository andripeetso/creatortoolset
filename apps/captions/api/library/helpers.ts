import path from "node:path";
import { EVERY_WORKSPACE, importDestination, importTarget, type StorageFolder } from "../../contracts/storage";
import { deviceOf } from "../lib/devices";
import { libraryDb as db } from "./db";

const MIME: [RegExp, string][] = [
  [/\.(mp4|m4v)$/i, "video/mp4"],
  [/\.mov$/i, "video/quicktime"],
  [/\.webm$/i, "video/webm"],
  [/\.mkv$/i, "video/x-matroska"],
  [/\.avi$/i, "video/x-msvideo"],
  [/\.mxf$/i, "application/mxf"],
  [/\.(m4a|aac)$/i, "audio/mp4"],
  [/\.mp3$/i, "audio/mpeg"],
  [/\.wav$/i, "audio/wav"],
  [/\.(ogg|opus)$/i, "audio/ogg"],
  [/\.flac$/i, "audio/flac"],
  [/\.aiff?$/i, "audio/aiff"],
  [/\.caf$/i, "audio/x-caf"],
  [/\.(jpe?g)$/i, "image/jpeg"],
  [/\.png$/i, "image/png"],
  [/\.webp$/i, "image/webp"],
  [/\.gif$/i, "image/gif"],
  [/\.svg$/i, "image/svg+xml"],
  [/\.heic$/i, "image/heic"],
  [/\.heif$/i, "image/heif"],
  [/\.dng$/i, "image/x-adobe-dng"],
  [/\.(cr2|cr3)$/i, "image/x-canon-raw"],
  [/\.arw$/i, "image/x-sony-arw"],
  [/\.nef$/i, "image/x-nikon-nef"],
  [/\.raf$/i, "image/x-fuji-raf"],
  [/\.rw2$/i, "image/x-panasonic-rw2"],
  [/\.orf$/i, "image/x-olympus-orf"],
  [/\.tiff?$/i, "image/tiff"],
];

export const mimeOf = (filename: string) => MIME.find(([re]) => re.test(filename))?.[1] ?? "application/octet-stream";

const EXT: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "application/mxf": ".mxf",
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/flac": ".flac",
  "audio/aiff": ".aiff",
  "audio/x-caf": ".caf",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/tiff": ".tiff",
};

/** A download none of whose files this server holds (they are on a computer, or their drive is away). */
export const NOT_HERE = "These files aren't on this server";

/** The name an original downloads as: the file's own name when it is read where it is, else its title with its type's
 *  extension. `as`: a name given to it (a Finals version's own), which keeps the file's extension, once. */
export function downloadName(versionId: string, as?: string): string {
  const v = db().prepare("SELECT a.title, v.source_path, v.mime FROM delivery_versions v JOIN delivery_items a ON a.id = v.asset_id WHERE v.id = ?").get(versionId) as
    | { title: string; source_path: string | null; mime: string | null }
    | undefined;
  if (!v) return "download";
  const ext = v.source_path ? path.extname(v.source_path) : (EXT[v.mime ?? ""] ?? "");
  const given = as?.trim().slice(0, 120);
  const name = given
    ? `${ext && given.toLowerCase().endsWith(ext.toLowerCase()) ? given.slice(0, -ext.length) : given}${ext}`
    : v.source_path
      ? path.basename(v.source_path)
      : `${v.title}${ext}`;
  return name.replace(/[\\/:\x00-\x1f]/g, "_") || "download";
}

/** A recovery copy must be distinguishable from the camera file, including inside a zip. */
export function proxyDownloadName(versionId: string): string {
  return `${path.parse(downloadName(versionId)).name} (proxy).mp4`;
}

/**
 * Where a save into `lib` lands on each of `username`'s computers that has a folder for it (the import rule): the
 * Imports/<importName, or the day>/ of its selected Source media folder there, or for a finished file its Final exports folder.
 */
export async function foldersFor(username: string, lib: string, use: "media" | "exports", importName?: string, boundFolder?: string): Promise<Record<string, { id: string; path: string; media?: string }>> {
  const { librariesOf, useOf } = await import("./report");
  const { storageOf } = await import("../devices-storage");
  const folders: Record<string, { id: string; path: string; media?: string }> = {};
  const st = await storageOf(username);
  const byHost = new Map<string, StorageFolder[]>();
  for (const f of st.folders) {
    const host = f.origin.host;
    if (useOf(f) !== use || deviceOf(host)?.owner !== username) continue;
    if (!(await librariesOf(username, f, false)).some((l) => l.id === lib)) continue;
    byHost.set(host, [...(byHost.get(host) ?? []), f]);
  }
  let workspace: string | undefined;
  if (use === "media" && st.importFolders?.length) {
    const { libraryWorkspace } = await import("../work/server-work");
    const { projectOf } = await import("../lib/project-of");
    workspace = libraryWorkspace(lib) ?? (await projectOf({ username } as import("../users").SessionUser))?.(undefined);
  }
  for (const [host, rows] of byHost) {
    // An interrupted delivery belongs to its saved destination, even if new imports now go elsewhere.
    const f = use !== "media" ? rows.find((r) => r.workspace !== EVERY_WORKSPACE) ?? rows[0]
      : boundFolder ? importDestination({ ...st, importFolders: undefined }, host, workspace, rows.filter((r) => r.id === boundFolder))
      : importDestination(st, host, workspace, rows);
    if (!f) continue;
    folders[host] = use === "media" ? { id: f.id, path: importTarget([f.origin.path], importName)!, media: f.origin.path } : { id: f.id, path: f.origin.path };
  }
  return folders;
}
