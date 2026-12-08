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

/**
 * Asks the app where an export of this file name goes, before it is made: the download of that name is then written
 * there. False when the person cancels. An app from before `save-as:` (no <html data-mac-save-as>) puts it in Downloads.
 */
export function askSavePlace(fileName: string, reveal = true): Promise<boolean> {
  if (!canAskSavePlace()) return Promise.resolve(true);
  return new Promise((done) => {
    const on = (e: Event) => {
      window.removeEventListener("mac-save-as", on);
      done(!!(e as CustomEvent<{ ok: boolean }>).detail?.ok);
    };
    window.addEventListener("mac-save-as", on);
    tellRecorder(`${reveal ? "save-as" : "save-for"}:${fileName}`);
  });
}

/** The app asks where an export goes, and says where it wrote it (`save-as:`, `mac-saved`). */
export const canAskSavePlace = () => document.documentElement.dataset.macSaveAs === "1";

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
  | `streams:${string}`
  | `delete:${string}`
  | `trash:${string}`
  | `save-as:${string}`
  | `save-for:${string}`;

/** Posts a raw message to the app (no-op outside it). */
export function postToApp(message: string) {
  (window as unknown as { webkit?: { messageHandlers?: { window?: { postMessage: (m: string) => void } } } }).webkit
    ?.messageHandlers?.window?.postMessage(message);
}

/** `record-<message>` to the app. */
export function tellRecorder(message: RecorderMessage) {
  postToApp(`record-${message}`);
}

/** Throws a recording on this Mac away (to the Trash), asking first in the app's own dialog; true when it goes. An app
 *  from before `trash:` (no <html data-mac-record-trash>) asks in its own alert instead, so the page leaves it to it. */
export async function throwAwayRecording(r: { id: string; name: string }): Promise<boolean> {
  if (document.documentElement.dataset.macRecordTrash !== "1") {
    tellRecorder(`delete:${r.id}`);
    return true;
  }
  if (!(await confirmDialog({ title: `Throw “${r.name}” away?`, body: "It goes to the Trash.", ok: "Throw away", danger: true, deleting: true })))
    return false;
  tellRecorder(`trash:${r.id}`);
  if (useScreenExport.getState().job?.href === `/record/${r.id}`) stopScreenExport();
  return true;
}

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
  /** where its screen and camera files are on this Mac (an app from 11-20 on) */
  screenPath?: string;
  cameraPath?: string | null;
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
