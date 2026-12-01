import { FOLDER_IMPORT_KIND, type DeviceJob } from "../../contracts/devices";
import { needsLine } from "../../contracts/tools";
import { parseOnMac, type OnMacIndex } from "../library/on-mac";
import { deviceOf, isOnline, listDevices, quietLine, seenLately } from "./devices";
import { wakeEditorPolls } from "./mac-claude";
import type { DeviceJobSlot } from "./plugin";

/**
 * Bringing a folder on the person's own Mac into a Media Library hosted elsewhere (api/library/watch.ts POST
 * /api/library/import-folder; the Mac app's FolderImportJob.swift). The Mac walks the folder, copies files from
 * outside every read folder once into the workspace's Media folder's Imports/ (never uploading raw footage from chat),
 * computes quick prints (and probes/thumbnails when indexing in place), and returns the files and top-level scripts.
 */

export const FOLDER_IMPORT = {
  /** how long a Mac has to answer (may copy clips from a camera card into Imports/) */
  waitMs: 55_000,
  /** max files returned in one answer (matches watch.ts IMPORT_MAX) */
  maxFiles: 200,
  /** max top-level script files returned */
  maxScripts: 10,
  /** max bytes per script file */
  maxScriptBytes: 64 * 1024,
} as const;

export interface MacImportedFile extends OnMacIndex {
  /** original path before any copy into Imports/, when copied */
  from?: string;
}

export interface FolderImportResult {
  device: string;
  files: MacImportedFile[];
  scripts: { file: string; text: string }[];
  copying: string[];
  errors: { file: string; error: string }[];
  working: number;
}

export interface FolderImportRequest {
  path: string;
  since: number;
  /** destination under Imports/ when the folder is outside every read folder; empty when already in place */
  copyTo: string;
  /** Media folders on that Mac where files are read in place without copying */
  inPlace: string[];
  /** Projects / Exports folders on that Mac to keep out */
  keepOut: string[];
  /** true when files wait for Face Blur on the Mac (omit thumbs, compute sha256) */
  blur: boolean;
  /** 'all': server queues Mac send for video/audio/images; 'proxies': video/audio only (images indexed in place); '': index everything in place */
  send: "all" | "proxies" | "";
  /** true when the folder itself is a workspace Storage folder or mounted external disk (allowed to be a drive root) */
  drive: boolean;
}

interface Ask {
  id: number;
  owner: string;
  want?: string;
  options: Record<string, string>;
  device?: string;
  end: (r: FolderImportResult | Error) => void;
}

const asks = new Map<number, Ask>();
let lastId = 0;

const lastMac = (owner: string, want?: string) => (want ? deviceOf(want) : listDevices((d) => d.owner === owner).sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))[0]);

/** Why no Mac of `owner`'s can import a folder now; null when one can. */
export function noMacForImport(owner: string, want?: string): string | null {
  const mine = listDevices((d) => d.owner === owner && (!want || d.id === want));
  const on = mine.filter((d) => isOnline(d.id));
  if (on.some((d) => d.kinds?.includes(FOLDER_IMPORT_KIND))) return null;
  if (on.length) return needsLine([{ what: "The newest Creator Toolset Mac app", anyOf: [], form: "ai" }]);
  if (mine.some((d) => seenLately(d) && d.kinds?.includes(FOLDER_IMPORT_KIND))) return null;
  const last = lastMac(owner, want);
  return last ? `${quietLine(last)}.` : needsLine([{ what: "A Mac with Creator Toolset on", anyOf: [], form: "ai" }]);
}

/** Has a paired Mac of `owner`'s own walk (and copy if outside) `req.path` and return its media files + scripts. */
export function importFolderOnMac(owner: string, req: FolderImportRequest, want?: string): Promise<FolderImportResult> {
  const missing = noMacForImport(owner, want);
  if (missing) return Promise.reject(new Error(missing));
  if ([...asks.values()].filter((a) => a.owner === owner).length >= 3) {
    return Promise.reject(new Error("3 folders are being imported already: wait for one of them."));
  }
  return new Promise((resolve, reject) => {
    const id = ++lastId;
    const timer = setTimeout(() => {
      const mac = lastMac(owner, want);
      end(new Error(mac && !isOnline(mac.id) ? `${quietLine(mac)}.` : `${mac?.name ?? "The Mac"} did not finish importing in ${FOLDER_IMPORT.waitMs / 1000} s.`));
    }, FOLDER_IMPORT.waitMs);
    const end = (r: FolderImportResult | Error) => {
      clearTimeout(timer);
      asks.delete(id);
      if (r instanceof Error) reject(r);
      else resolve(r);
    };
    const options: Record<string, string> = {
      path: req.path,
      since: String(Math.max(0, Math.floor(req.since))),
      copyTo: req.copyTo,
      inPlace: JSON.stringify(req.inPlace),
      keepOut: JSON.stringify(req.keepOut),
      blur: req.blur ? "1" : "",
      send: req.send,
      disk: req.drive ? "1" : "",
    };
    asks.set(id, { id, owner, ...(want ? { want } : {}), options, end });
    void wakeEditorPolls();
  });
}

const free = (a: Ask, d: { id: string; owner: string }) => a.owner === d.owner && !a.device && (!a.want || a.want === d.id);
const held = (device: string, id: number) => {
  const a = asks.get(id);
  return a?.device === device ? a : undefined;
};

const okAbs = (p: unknown): p is string => typeof p === "string" && p.startsWith("/") && p.length <= 2048 && !/[\0\n\r]/.test(p) && !p.split("/").includes("..");

/** Parses a Mac's folder-import answer into validated files, scripts, copying paths, and errors. */
export function readImportResult(device: string, body: unknown): FolderImportResult | null {
  const b = body as { files?: unknown; scripts?: unknown; copying?: unknown; errors?: unknown; working?: unknown } | null;
  if (!b || !Array.isArray(b.files)) return null;
  const files: MacImportedFile[] = [];
  const errors: { file: string; error: string }[] = [];
  for (const raw of b.files.slice(0, FOLDER_IMPORT.maxFiles)) {
    const parsed = parseOnMac(raw);
    const obj = (raw ?? {}) as Record<string, unknown>;
    if (typeof parsed === "string") {
      if (okAbs(obj.path)) errors.push({ file: obj.path, error: parsed });
      continue;
    }
    const from = okAbs(obj.from) ? obj.from : undefined;
    files.push({ ...parsed, ...(from ? { from } : {}) });
  }
  const scripts: { file: string; text: string }[] = [];
  if (Array.isArray(b.scripts)) {
    for (const raw of b.scripts.slice(0, FOLDER_IMPORT.maxScripts)) {
      const o = (raw ?? {}) as Record<string, unknown>;
      if (okAbs(o.file) && typeof o.text === "string" && o.text.trim()) {
        scripts.push({ file: o.file, text: o.text.slice(0, FOLDER_IMPORT.maxScriptBytes) });
      }
    }
  }
  const copying = Array.isArray(b.copying) ? b.copying.filter(okAbs).slice(0, FOLDER_IMPORT.maxFiles) : [];
  if (Array.isArray(b.errors)) {
    for (const raw of b.errors.slice(0, FOLDER_IMPORT.maxFiles)) {
      const o = (raw ?? {}) as Record<string, unknown>;
      if (okAbs(o.file) && typeof o.error === "string" && o.error.trim()) {
        errors.push({ file: o.file, error: o.error.slice(0, 500) });
      }
    }
  }
  const working = typeof b.working === "number" && Number.isFinite(b.working) && b.working > 0 ? Math.min(FOLDER_IMPORT.maxFiles, Math.floor(b.working)) : 0;
  return { device, files, scripts, copying, errors, working };
}

/** The device job road's side of folder-import (api/devices.ts registers it beside folder-list). */
export const folderImportJob: DeviceJobSlot = {
  kind: FOLDER_IMPORT_KIND,
  waits: (owner, device) => [...asks.values()].some((a) => free(a, { id: device, owner })),
  claim: (d): DeviceJob | null => {
    const a = [...asks.values()].find((x) => free(x, d));
    if (!a) return null;
    a.device = d.id;
    return { id: a.id, kind: FOLDER_IMPORT_KIND, editId: "", variant: "", options: a.options };
  },
  input: async () => null,
  answer: async (device, id, body) => {
    const a = held(device, id);
    if (!a) return { error: "Not found", status: 404 };
    const result = readImportResult(device, body);
    if (!result) return { error: "Send the imported files.", status: 400 };
    a.end(result);
    return { reply: {} };
  },
  file: async () => ({ error: "Send the imported files as JSON.", status: 400 }),
  fail: (device, id, why) => {
    const a = held(device, id);
    if (!a) return false;
    a.end(new Error(why || "Could not import that folder on this Mac."));
    return true;
  },
};
