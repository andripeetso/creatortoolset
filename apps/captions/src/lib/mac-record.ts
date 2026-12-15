import { useEffect, useState } from "react";

import { confirmDialog } from "./dialogs";
import { stopScreenExport, useScreenExport } from "./screen-export-jobs";

/** The Mac app's screen recorder (apps/mac Recorder.swift): offered only where the app can record (macOS 15+;
 *  it sets <html data-mac-record>). Record buttons open its toolbar; recordings are local projects on this Mac
 *  (see LocalRecording) until they are sent somewhere. */
export const canRecordScreen = () => typeof document !== "undefined" && document.documentElement.dataset.macRecord === "1";

/** The app turns the editor's packed download into a see-through video (apps/mac AlphaVideo.swift; it sets
 *  <html data-mac-record-alpha>). In a browser or an older app there is no such video, so no "None" background. */
export const canSaveTransparent = () => typeof document !== "undefined" && document.documentElement.dataset.macRecordAlpha === "1";

/**
 * Waits while the app makes the see-through video from the packed download it is handed next: it asks where the
 * video goes, writes it and says how far it is ('mac-alpha' events; `onProgress` gets 0 to 1). Resolves when the
 * video is there, when Cancel was pressed in the Save dialog, when `signal` stopped it, or when it failed (the app
 * says why in a dialog of its own). Call it before the download is handed over.
 */
export function transparentVideoMade(onProgress: (part: number) => void, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const stop = () => tellRecorder("alpha-stop");
    const on = (e: Event) => {
      const { state, part } = (e as CustomEvent<{ state: "making" | "done" | "failed" | "cancelled"; part: number }>).detail;
      if (state === "making") return onProgress(part);
      window.removeEventListener("mac-alpha", on);
      signal.removeEventListener("abort", stop);
      done();
    };
    window.addEventListener("mac-alpha", on);
    signal.addEventListener("abort", stop);
  });
}

export type SavePlaceOptions = {
  /** Reveal saved file(s) in Finder when finished (default true). */
  reveal?: boolean;
  /** Companion camera export name: an app with macExportSave saves it beside the chosen file as "<base> (camera).mp4". */
  cameraName?: string;
  /** Explanatory text shown on the macOS Save panel. */
  message?: string;
  /** The folder the file(s) go into with no panel, when the app copies into it (a Source media folder's Imports/). An app from before it asks in the panel. */
  dir?: string;
};

/**
 * Asks the app where an export of this file name goes, before it is made: the download(s) are then written there.
 * False when the person cancels. An app from before `save-as:` (no <html data-mac-save-as>) puts it in Downloads.
 * Rejects with the app's reason when `dir` can't be written into (its drive isn't connected).
 */
export function askSavePlace(fileName: string, optionsOrReveal: boolean | SavePlaceOptions = true): Promise<boolean> {
  if (!canAskSavePlace()) return Promise.resolve(true);
  const opts: SavePlaceOptions = typeof optionsOrReveal === "boolean" ? { reveal: optionsOrReveal } : optionsOrReveal;
  const reveal = opts.reveal ?? true;
  return new Promise((done, fail) => {
    const on = (e: Event) => {
      window.removeEventListener("mac-save-as", on);
      const { ok, error } = (e as CustomEvent<{ ok: boolean; error?: string }>).detail ?? {};
      if (error) fail(new Error(error));
      else done(!!ok);
    };
    window.addEventListener("mac-save-as", on);
    if (canAskCompanionSave()) {
      tellRecorder(
        `save-place:${JSON.stringify({
          name: fileName,
          reveal,
          ...(opts.cameraName ? { cameraName: opts.cameraName } : {}),
          ...(opts.message ? { message: opts.message } : {}),
          ...(opts.dir ? { dir: opts.dir } : {}),
        })}`,
      );
    } else {
      tellRecorder(`${reveal ? "save-as" : "save-for"}:${fileName}`);
    }
  });
}

/** The app asks where an export goes, and says where it wrote it (`save-as:` / `save-place:`, `mac-saved`). */
export const canAskSavePlace = () => Number(document.documentElement.dataset.macSaveAs) >= 1;

/**
 * The app takes `save-place:` (the panel's message, the camera's file saved beside the chosen one) and writes exports
 * itself over `exportSave`. Its own flag: pages from before it check `macSaveAs` for exactly "1", so that stays "1".
 */
export const canAskCompanionSave = () => document.documentElement.dataset.macExportSave === "1";

/** Chunked native export writes (`exportSave`): no WKDownload, so no 4 GiB blob limit. Same app as canAskCompanionSave. */
export const canSaveExportChunked = canAskCompanionSave;

const EXPORT_SAVE_CHUNK_BYTES = 4 * 1024 * 1024;

function bytesToBase64(bytes: Uint8Array): string {
  const native = bytes as Uint8Array & { toBase64?: () => string };
  if (typeof native.toBase64 === "function") return native.toBase64();
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.byteLength)));
  }
  return btoa(binary);
}

function exportHandler() {
  const handler = (
    window as unknown as {
      webkit?: { messageHandlers?: { exportSave?: { postMessage: (body: Record<string, unknown>) => Promise<Record<string, unknown>> } } };
    }
  ).webkit?.messageHandlers?.exportSave;
  if (!handler) throw new Error("The Mac app save bridge is unavailable");
  return handler;
}

/** The native panel confirms a folder before the first slide is drawn. Only its ID is used for writes. */
export const canChooseExportFolder = () => document.documentElement.dataset.macExportFolder === "1";
export type MacExportFolder = { id: string; path: string };

export async function chooseExportFolder(): Promise<MacExportFolder | null> {
  const reply = await exportHandler().postMessage({ op: "choose-folder" });
  if (reply?.cancelled) return null;
  if (typeof reply?.folder !== "string" || typeof reply.path !== "string") throw new Error("Could not choose a folder");
  return { id: reply.folder, path: reply.path };
}

export async function showExportFolder(folder: string) {
  const reply = await exportHandler().postMessage({ op: "show-folder", folder });
  if (!reply?.ok) throw new Error("Could not open the folder in Finder");
}

export async function releaseExportFolder(folder: string) {
  await exportHandler().postMessage({ op: "release-folder", folder });
}

type ExportTarget = string | { name: string; folder: string };

/** Open the destination picked in the Mac app. Each write waits for the previous chunk to reach disk. */
export async function openMacExport(fileName: ExportTarget, signal: AbortSignal) {
  const handler = exportHandler();
  if (signal.aborted) throw signal.reason ?? new Error("The export was cancelled");

  const opened = await handler.postMessage({ op: "open", ...(typeof fileName === "string" ? { name: fileName } : fileName) });
  const id = typeof opened?.id === "string" ? opened.id : "";
  if (!id) throw new Error(typeof opened?.error === "string" ? opened.error : "The video could not be saved");

  return {
    async write(bytes: Uint8Array) {
      signal.throwIfAborted();
      const res = await handler.postMessage({ op: "write", id, data: bytesToBase64(bytes) });
      if (res?.ok !== true) throw new Error(typeof res?.error === "string" ? res.error : "The video could not be saved");
    },
    async close() {
      signal.throwIfAborted();
      const closed = await handler.postMessage({ op: "close", id });
      if (typeof closed?.path !== "string" || !closed.path) {
        throw new Error(typeof closed?.error === "string" ? closed.error : "The video could not be saved");
      }
      return closed.path;
    },
    async abort() {
      await handler.postMessage({ op: "abort", id }).catch(() => {});
    },
  };
}

/**
 * Streams an exported Blob directly to the queued macOS save destination in 4 MiB chunks via the `exportSave`
 * message handler (macExportSave), avoiding WebKit's `WKDownload` >4 GiB blob limit and 60s object-URL timeout.
 */
export async function saveExportOnMac(
  blob: Blob,
  fileName: ExportTarget,
  signal: AbortSignal,
  onProgress?: (pct: number) => void,
  chunkBytes = EXPORT_SAVE_CHUNK_BYTES,
): Promise<string> {
  const destination = await openMacExport(fileName, signal);
  try {
    onProgress?.(0);
    for (let offset = 0; offset < blob.size; offset += chunkBytes) {
      signal.throwIfAborted();
      const end = Math.min(offset + chunkBytes, blob.size);
      await destination.write(new Uint8Array(await blob.slice(offset, end).arrayBuffer()));
      if (end < blob.size) onProgress?.(Math.min(99, Math.round((end / blob.size) * 100)));
    }
    // The Mac still has to move the temporary file into the chosen folder.
    const path = await destination.close();
    onProgress?.(100);
    return path;
  } catch (err) {
    await destination.abort();
    throw err;
  }
}

/**
 * Where the app wrote the export asked for with askSavePlace (`fileName` as asked), once it is there. Listen before the
 * download starts. Rejects when the download failed or `signal` stops it.
 */
export function savedOnMac(fileName: string, signal: AbortSignal): Promise<string> {
  return new Promise((done, fail) => {
    const stop = () => {
      window.removeEventListener("mac-saved", on);
      fail(signal.reason);
    };
    const on = (e: Event) => {
      const { name, path } = (e as CustomEvent<{ name: string; path: string | null }>).detail ?? {};
      if (name !== fileName) return;
      window.removeEventListener("mac-saved", on);
      signal.removeEventListener("abort", stop);
      if (path) done(path);
      else fail(new Error("The video could not be saved"));
    };
    window.addEventListener("mac-saved", on);
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** Where a local recording is sent from the page or the /record list. */
export type ShareDest = "review" | "notes" | "guide";

/** A message to the app: the text after `record-` (the app strips the prefix). */
export type RecorderMessage =
  | "toolbar"
  | "stop"
  | "folder"
  | "show"
  | "state"
  | "list"
  | "alpha-stop"
  | "save-drop"
  | `share:${string}:${ShareDest}`
  | `reveal:${string}`
  /** Send to Editor lists this recording's own files in a library that reads them in place: this Mac lets it read them */
  | `send:${string}`
  /** Move to workspace: `workspace:<id>:<workspace>`, "" for none */
  | `workspace:${string}:${string}`
  | `streams:${string}`
  | `delete:${string}`
  | `trash:${string}`
  | `save-as:${string}`
  | `save-for:${string}`
  | `save-place:${string}`;

/** Posts a raw message to the app (no-op outside it). */
export function postToApp(message: string) {
  (window as unknown as { webkit?: { messageHandlers?: { window?: { postMessage: (m: string) => void } } } }).webkit
    ?.messageHandlers?.window?.postMessage(message);
}

/** `record-<message>` to the app. */
export function tellRecorder(message: RecorderMessage) {
  postToApp(`record-${message}`);
}

/** Throws recordings on this Mac away (to the Trash), asking once first; true when they go. An app from before `trash:`
 *  (no <html data-mac-record-trash>) asks in its own alert instead, once for each, so the page leaves it to it. */
export async function throwAwayRecordings(rs: { id: string; name: string; sent?: boolean }[]): Promise<boolean> {
  if (!rs.length) return false;
  if (document.documentElement.dataset.macRecordTrash !== "1") {
    for (const r of rs) tellRecorder(`delete:${r.id}`);
    return true;
  }
  const one = rs.length === 1;
  const title = one ? `Throw “${rs[0]!.name}” away?` : `Throw ${rs.length} recordings away?`;
  // sent to the Editor where it is: the library's clip is this very file, so it goes with it
  const taken = !rs.some((r) => r.sent)
    ? ""
    : one
      ? " The Media Library reads its video where it is, so its clip will be missing here."
      : " The Media Library reads some of them where they are, so their clips will be missing here.";
  if (!(await confirmDialog({ title, body: (one ? "It goes to the Trash." : "They go to the Trash.") + taken, ok: "Throw away", danger: true, deleting: true })))
    return false;
  for (const r of rs) tellRecorder(`trash:${r.id}`);
  if (rs.some((r) => useScreenExport.getState().job?.href === `/record/${r.id}`)) stopScreenExport();
  return true;
}
export const throwAwayRecording = (r: { id: string; name: string; sent?: boolean }) => throwAwayRecordings([r]);

/** Opens the app's recording toolbar (nothing starts until the user picks a source and Start). */
export const openRecorder = () => tellRecorder("toolbar");

export type RecorderPhase = "idle" | "toolbar" | "countdown" | "recording" | "paused" | "saving" | "uploading";

/** The recorder's phase and recordings folder, as the app reports them. `busy`: a take is running (not idle or at the toolbar). */
export function useRecorderState(): { phase: RecorderPhase; busy: boolean; folder: string; shortcut: string } {
  const [state, setState] = useState<{ phase: RecorderPhase; folder: string; shortcut?: string }>({ phase: "idle", folder: "" });
  useEffect(() => {
    const on = (e: Event) => setState((e as CustomEvent<{ phase: RecorderPhase; folder: string; shortcut?: string }>).detail);
    const ask = () => tellRecorder("state");
    window.addEventListener("mac-recorder", on);
    window.addEventListener("focus", ask); // the folder may have changed in the app's menu
    ask();
    return () => {
      window.removeEventListener("mac-recorder", on);
      window.removeEventListener("focus", ask);
    };
  }, []);
  return { ...state, shortcut: state.shortcut ?? "", busy: state.phase !== "idle" && state.phase !== "toolbar" };
}

/** A recording still on this Mac: a local project folder in the recordings folder. */
export type LocalRecording = {
  id: string;
  name: string;
  /** ms since 1970 */
  createdAt: number;
  durationMs: number;
  width: number;
  height: number;
  camera: boolean;
  /** This recording has local key badges. */
  keys?: boolean;
  /** workspace picked in the recorder toolbar/preview for this recording, if any */
  workspace?: string | null;
  /** where its screen and camera files are on this Mac (an app from 11-20 on) */
  screenPath?: string;
  cameraPath?: string | null;
  /** a library reads its video where it is on this Mac (Send to Editor): throwing it away takes that clip along */
  sent?: boolean;
};

/** The local recordings, newest first (null until the app answers). Refreshed after every stop and delete. */
export function useLocalRecordings(): LocalRecording[] | null {
  const [items, setItems] = useState<LocalRecording[] | null>(null);
  useEffect(() => {
    const on = (e: Event) => setItems((e as CustomEvent<{ items: LocalRecording[] }>).detail.items);
    window.addEventListener("mac-recordings", on);
    tellRecorder("list");
    return () => window.removeEventListener("mac-recordings", on);
  }, []);
  return items;
}
