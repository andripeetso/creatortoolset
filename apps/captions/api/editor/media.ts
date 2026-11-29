import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, rename, symlink } from "node:fs/promises";
import path from "node:path";
import type { TimelineSource } from "../../contracts/editor";
import { blobs, fileBlur, libraryDb, playOf } from "../library/db";
import { mayServe, refuse, type Received } from "../library/upload-gate";
import { OWN } from "../library/places";
import { onComputer, pathOf } from "../work/on-computer";
import { editDir, type EditMeta } from "./store";

/**
 * Where the user's own editor finds a draft's footage. A file a watch folder references is used where it is. Other
 * files in a library on this server's disk get a hard link in the edit's media/ folder named by the title (a symbolic
 * link across disks), so the editor's bin shows real names. A library in a bucket gets relative paths media/<name>
 * and a list of download links: the user downloads what they need and the editor relinks by name. The server never
 * downloads gigabytes on its own.
 */

const EXT: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/flac": ".flac",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/avif": ".avif",
  "image/tiff": ".tiff",
  "image/bmp": ".bmp",
};

/** Resolves a card/edit-owned relative path inside editDir, refusing absolute paths or directory traversal. */
export function safeEditFile(editId: string, file: string): string {
  if (!file || path.isAbsolute(file)) throw new Error("Invalid clip file path");
  const root = path.resolve(editDir(editId));
  const resolved = path.resolve(root, file);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw new Error("Invalid clip file path");
  return resolved;
}

/** How long a download link in a bucket export works. */
export const LINK_TTL_S = 86_400;

interface Row {
  id: string;
  /** the version whose file this row is: a file marked Blur faces names its blurred render (db.ts playOf); none: itself */
  play?: string;
  library_id: string;
  title: string;
  source_key: string;
  source_path: string | null;
  mac_path: string | null;
  mime: string | null;
  storage_kind: "local" | "s3" | "bunny";
}

/** A title as a file name: no path separators or control characters, no leading dot. */
const safe = (t: string) => t.replace(/[/\\:\p{Cc}]+/gu, " ").replace(/^[\s.]+/, "").trim().slice(0, 120) || "Untitled";

/** File names for the edit's sources, in the order they were picked, made unique ("Take A.mov", "Take A 2.mov"). */
export function namesOf(rows: Pick<Row, "id" | "title" | "source_path" | "mime">[]): Record<string, string> {
  const seen = new Set<string>();
  const out: Record<string, string> = {};
  for (const r of rows) {
    const ext = (r.source_path && path.extname(r.source_path)) || EXT[r.mime ?? ""] || "";
    const base = safe(r.title);
    let name = `${base}${ext}`;
    for (let n = 2; seen.has(name.toLowerCase()); n++) name = `${base} ${n}${ext}`;
    seen.add(name.toLowerCase());
    out[r.id] = name;
  }
  return out;
}

/** Links `to` at `at`, replacing what is there in one step: a hard link, a symbolic one across disks. */
async function place(to: string, at: string): Promise<void> {
  const tmp = `${at}.${randomUUID()}.part`;
  try {
    await link(to, tmp);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    await symlink(to, tmp);
  }
  await rename(tmp, at);
}

/**
 * A source's file to read on this server: the original, else its proxy when the original is not here (a library whose
 * originals stay on the user's computer and whose proxies are in the cloud, or a drive unplugged). A proxy has the
 * original's duration and every step reads by time, so cuts stay where they are; size, frame rate and timecode come
 * from the original's probe, and the exports still name the original (mediaPaths).
 */
export async function readable(versionId: string, sourceKey: string): Promise<string> {
  if (onComputer.on) return pathOf(versionId);
  try {
    return await blobs.localCopy(sourceKey);
  } catch (e) {
    const proxy = libraryDb().prepare("SELECT storage_key FROM derivatives WHERE version_id = ? AND kind = 'proxy'").get(versionId) as
      | { storage_key: string | null }
      | undefined;
    if (proxy?.storage_key) {
      try {
        return await blobs.localCopy(proxy.storage_key);
      } catch {
        /* stale proxy row: fall through */
      }
    }
    // indexed on a Mac (library/on-mac.ts) with no proxy here either
    const mac = libraryDb().prepare("SELECT mac_path FROM asset_versions WHERE id = ?").get(versionId) as { mac_path: string | null } | undefined;
    if (mac?.mac_path) throw new Error(`${mac.mac_path} is on a computer and was not uploaded: set Upload to the server in the Media Library's settings and add it again`);
    throw e;
  }
}

/**
 * A source's file for work that only measures it (sound levels, the picture read, frames for the AI, beats): its proxy,
 * else what readable gives. Every place reads the same copy this way, so a cut planned on one comes out the same on
 * another. A proxy has the original's length and every step reads by time, so the cut's times stay the original's. The
 * preview and the plug-in steps read the best file instead (readable, preview.ts localFiles).
 */
export async function measurable(versionId: string, sourceKey: string): Promise<string> {
  if (onComputer.on) return pathOf(versionId);
  const proxy = libraryDb().prepare("SELECT storage_key FROM derivatives WHERE version_id = ? AND kind = 'proxy'").get(versionId) as { storage_key: string | null } | undefined;
  if (proxy?.storage_key) {
    try {
      return await blobs.localCopy(proxy.storage_key);
    } catch {
      /* stale proxy row: fall through */
    }
  }
  return readable(versionId, sourceKey);
}

export interface MediaPaths {
  /** source key → the path the timeline names: absolute on this server's disk, media/<name> (relative to the timeline) from a bucket */
  files: Record<string, string>;
  /** for a bucket library: each file's name and a download link (LINK_TTL_S) */
  downloads: { name: string; url: string }[];
  /** the edit's own clips (cards) a zip carries: the name under media/ and the file on this server */
  own: { name: string; file: string }[];
  /** the first original the library's Upload refuses the server to hand out (decision 6): the export is refused with it */
  refused?: Received;
}

/**
 * Paths for the sources `keys` of `edit`, making the media/ links they need: its footage, and whatever else the cut
 * plays from the library (B-roll). With `sources` (the timeline's), a clip that is the edit's own file (a card) gets its
 * place in the edit's folder, or, for a `zip`, a media/ path and a line in `own` so the zip carries the file itself.
 */
export async function mediaPaths(edit: EditMeta, keys: string[], sources?: Record<string, TimelineSource>, zip = false, device?: string): Promise<MediaPaths> {
  // the asker's own computer (`device`): a file it has a place row for (whereis.ts), not gone there, is named where it is there
  const own = libraryDb().prepare(`SELECT ${OWN} AS path FROM asset_versions v WHERE v.id = ?`);
  const q = libraryDb().prepare(
    `SELECT v.id, a.title, a.library_id, v.source_key, v.source_path, v.mac_path, v.mime, l.storage_kind FROM asset_versions v
     JOIN assets a ON a.id = v.asset_id JOIN libraries l ON l.id = a.library_id WHERE v.id = ?`,
  );
  const out: MediaPaths = { files: {}, downloads: [], own: [] };
  const ids = [...new Set([...edit.sources, ...keys])];
  // a file marked Blur faces with no blurred render yet: no path to it is named, nothing of it goes (the editor source rule)
  const waiting = ids.find((id) => {
    const f = fileBlur(id);
    return f?.blur === "yes" && !f.blurredVersionId;
  });
  if (waiting) {
    out.refused = refuse(`Waiting for blur on ${(q.get(waiting) as Row | undefined)?.title ?? "a clip"}`);
    return out;
  }
  // the edit's footage first, in the order picked, so its names never change; then the clips only the cut names. A file
  // marked Blur faces is named by its blurred render, under its own id
  const rows = ids.flatMap((id) => {
    const r = q.get(playOf(id)) as Row | undefined;
    return r ? [r.id === id ? r : { ...r, id, play: r.id }] : [];
  });
  const names = namesOf(rows);
  for (const k of keys) {
    const file = sources?.[k]?.file;
    if (!file) continue;
    const at = safeEditFile(edit.id, file);
    const name = `${k}${path.extname(file)}`;
    out.files[k] = zip ? `media/${name}` : at;
    if (zip && existsSync(at)) out.own.push({ name, file: at });
  }
  const dir = path.join(editDir(edit.id), "media");
  for (const r of rows.filter((x) => keys.includes(x.id))) {
    const name = names[r.id]!;
    // a bucket or Bunny zone that signs links: the worker downloads the file itself
    // a file indexed on a Mac: the timeline names it where it is there, for the editor on that Mac
    const there = device ? (own.get(device, r.play ?? r.id) as { path: string | null } | undefined)?.path : null;
    if (there || r.mac_path) {
      out.files[r.id] = there || r.mac_path!;
      continue;
    }
    // under Upload none (or a setting that keeps no original) the server hands out no copy of it, except to the owner's
    // computer while no computer holds it (a phone's upload, held): a path the person's computer keeps (source_path,
    // indexed in place) is only named, never sent; anything else is refused
    const gate = await mayServe({ id: r.library_id, versionId: r.play ?? r.id }, "original", { toComputer: true });
    if (!gate.ok) {
      if (r.source_path) out.files[r.id] = r.source_path;
      else out.refused ??= gate;
      continue;
    }
    const at = r.storage_kind === "local" ? null : await blobs.locate(r.source_key, LINK_TTL_S, { download: name });
    if (at?.kind === "url") {
      out.files[r.id] = `media/${name}`;
      out.downloads.push({ name, url: at.url });
    } else if (r.source_path) {
      out.files[r.id] = r.source_path;
    } else {
      await mkdir(dir, { recursive: true });
      const at = path.join(dir, name);
      await place(await blobs.localCopy(r.source_key), at);
      out.files[r.id] = at;
    }
  }
  return out;
}
