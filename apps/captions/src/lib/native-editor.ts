import type { Draft, Edit, VersionPlan } from "@contracts/editor";
import { bodyOf } from "@/lib/body";
import { thisMacBridge } from "@/lib/thisMac";

/**
 * TypeScript bridge to the Mac native Metal editor (apps/mac + apps/editor-native) over WKWebView's
 * `thisMac` message handler and `"mac-native-editor"` CustomEvents.
 *
 * In plain browsers, iPhone, or older Mac app releases without `<html data-mac-native-editor="1">`,
 * `hasNativeEditor()` is false and the draft page renders the web `<NleEditor>` unchanged.
 */

export const PREFER_WEB_EDITOR_KEY = "ct.editor.preferWeb";

export interface NativeEditorStatus {
  available: boolean;
  running?: boolean;
  open?: boolean;
  editId?: string | null;
  draftName?: string | null;
  dirty?: boolean;
  localCount?: number;
  error?: string;
  reason?: string;
}

export interface NativeEditorBundle {
  editId: string;
  editName: string;
  draftName: string;
  title: string;
  workspaceId: string;
  projectId?: string;
  readOnly: boolean;
  draft: Draft;
  versions: Array<{ name: string; title: string; active: boolean; filed?: Draft["filed"] }>;
  plans: VersionPlan[];
  takesIndex: Array<{ lineId: string; text: string; takeCount: number }>;
  chatId: string | null;
  libraries: Array<{ id: string; name: string }>;
}

export type NativeEditorEvent =
  | { type: "saved"; editId?: string; draftName?: string; localCount?: number; filed?: Draft["filed"]; edit?: Edit }
  | { type: "save_error"; editId?: string; draftName?: string; error?: string; message?: string }
  | { type: "point_chat"; editId?: string; draftName?: string; prompt: string; frame?: number; timecode?: string; lineId?: string }
  | { type: "send_back"; editId?: string; draftName?: string; prompt?: string; summary?: string; dirty?: boolean; changes?: number }
  | { type: "approve"; editId?: string; draftName?: string; assetId?: string; version?: number; n?: number }
  | { type: "open_review"; editId?: string; draftName?: string; assetId: string; version?: number; n?: number }
  | { type: "ingest_local"; editId?: string; draftName?: string; reason?: "manual" | "export"; localKeys?: string[] }
  | { type: "open_captions"; editId?: string; draftName?: string; project?: string; clip?: string; href?: string }
  | { type: "design_on_frame"; editId?: string; draftName?: string; frame?: number; designId?: string; frameId?: string; imageUrl?: string }
  | { type: "switch_version"; editId?: string; draftName: string }
  | { type: "closed"; editId?: string; draftName?: string; reason?: string }
  | { type: "dirty"; editId?: string; draftName?: string; dirty: boolean; changes?: number; summary?: string; localCount?: number };

const EVENT_TYPES = new Set<NativeEditorEvent["type"]>([
  "saved",
  "save_error",
  "point_chat",
  "send_back",
  "approve",
  "open_review",
  "ingest_local",
  "open_captions",
  "design_on_frame",
  "switch_version",
  "closed",
  "dirty",
]);

/** True when running inside the Mac app with native Metal editor support enabled. */
export function hasNativeEditor(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.dataset.macNativeEditor === "1" && !!thisMacBridge();
}

/** User preference to stay on the Web Editor even when the Mac native editor is available (default false). */
export function prefersWebEditor(): boolean {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(PREFER_WEB_EDITOR_KEY);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

/** Persists the user's choice between the native Metal editor (false) and the Web Editor fallback (true). */
export function setPreferWebEditor(prefer: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (prefer) localStorage.setItem(PREFER_WEB_EDITOR_KEY, "1");
    else localStorage.removeItem(PREFER_WEB_EDITOR_KEY);
  } catch {
    /* private/restricted storage */
  }
}

/** Fetches the single-round-trip native hydration bundle for a draft. */
export async function fetchNativeBundle(editId: string, draftName: string): Promise<NativeEditorBundle> {
  const url = `/api/editor/${encodeURIComponent(editId)}/drafts/${encodeURIComponent(draftName)}/native-bundle`;
  const r = await fetch(url);
  const out = (await bodyOf(r)) as NativeEditorBundle & { error?: string };
  if (!r.ok) throw new Error(out.error ?? `Request failed (${r.status})`);
  return out;
}

type RawReply = Record<string, unknown> | null | undefined;

async function postBridge(message: string): Promise<RawReply> {
  const bridge = thisMacBridge();
  if (!bridge) return null;
  const r = await bridge.postMessage(message);
  return r && typeof r === "object" ? (r as unknown as Record<string, unknown>) : null;
}

const errorOf = (r: RawReply): string | undefined => {
  if (!r) return undefined;
  if (typeof r.error === "string" && r.error) return r.error;
  if (typeof r.problem === "string" && r.problem) return r.problem;
  return undefined;
};

/** Detects TitleBar's unknown-command fallback (`{ aiOn, paired }`) when the Mac app didn't recognize a native-editor ask. */
const isThisMacFallback = (r: RawReply): boolean =>
  !!r && r.ok !== true && typeof r.aiOn === "boolean" && typeof r.paired === "boolean";

/** Queries whether the native Metal editor binary is present and what draft (if any) it currently has open. */
export async function nativeEditorStatus(): Promise<NativeEditorStatus> {
  if (!hasNativeEditor()) return { available: false };
  try {
    const r = await postBridge("native-editor:status");
    if (!r) return { available: false };
    return {
      available: r.available === true,
      ...(typeof r.running === "boolean" ? { running: r.running } : {}),
      ...(typeof r.open === "boolean" ? { open: r.open } : {}),
      ...(typeof r.editId === "string" || r.editId === null ? { editId: r.editId as string | null } : {}),
      ...(typeof r.draftName === "string" || r.draftName === null ? { draftName: r.draftName as string | null } : {}),
      ...(typeof r.dirty === "boolean" ? { dirty: r.dirty } : {}),
      ...(typeof r.localCount === "number" ? { localCount: r.localCount } : {}),
      ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
      ...(errorOf(r) ? { error: errorOf(r) } : {}),
    };
  } catch {
    return { available: false, error: "Could not reach the Creator Toolset Mac app." };
  }
}

/** Launches or switches the native Metal editor to `editId`/`draftName`, hydrated with `bundle`. */
export async function openNativeEditor(opts: { editId: string; draftName: string; bundle?: unknown }): Promise<{ ok: boolean; error?: string }> {
  if (!hasNativeEditor()) return { ok: false, error: "Native editor is not available" };
  try {
    const r = await postBridge(`native-editor:open:${JSON.stringify(opts)}`);
    if (!r) return { ok: false, error: "No response from the Mac app" };
    const err = errorOf(r);
    return r.ok === true ? { ok: true } : { ok: false, error: err ?? "Could not open the native editor" };
  } catch {
    return { ok: false, error: "Could not reach the Creator Toolset Mac app." };
  }
}

/** Brings the native Metal editor window to the front. */
export async function focusNativeEditor(): Promise<void> {
  if (!hasNativeEditor()) return;
  try {
    await postBridge("native-editor:focus");
  } catch {
    /* best-effort focus */
  }
}

/** Closes the active native Metal editor session/window. */
export async function closeNativeEditor(): Promise<void> {
  if (!hasNativeEditor()) return;
  try {
    await postBridge("native-editor:close");
  } catch {
    /* best-effort close */
  }
}

/** Notifies the native editor that a draft-local clip has been ingested and relinked to a Media Library version. */
export async function relinkNativeEditor(localKey: string, versionId: string, source: unknown): Promise<void> {
  if (!hasNativeEditor()) throw new Error("Native editor is not available");
  const r = await postBridge(`native-editor:relink:${JSON.stringify({ localKey, versionId, source })}`);
  if (!r || r.ok !== true) {
    throw new Error(
      isThisMacFallback(r)
        ? "This version of the Mac app did not recognize the relink command"
        : (errorOf(r) ?? "Could not relink clip in native editor"),
    );
  }
}

/** Tells the native editor to prune unused draft-local sources from the open timeline pool. */
export async function pruneNativeUnusedSources(): Promise<void> {
  if (!hasNativeEditor()) throw new Error("Native editor is not available");
  const r = await postBridge("native-editor:prune-unused");
  if (!r || r.ok !== true) {
    throw new Error(
      isThisMacFallback(r)
        ? "This version of the Mac app did not recognize the prune-unused command"
        : (errorOf(r) ?? "Could not remove unused local clips in native editor"),
    );
  }
}

/** Reads the live NLE state snapshot from the native editor for AI Chat (`api/editor/nle-bridge.ts`). */
export async function nativeEditorNleState(): Promise<unknown> {
  if (!hasNativeEditor()) throw new Error("Native editor is not available");
  const r = await postBridge("native-editor:nle-state");
  if (!r) throw new Error("Native editor did not answer");
  if (r.ok !== true) {
    throw new Error(
      isThisMacFallback(r)
        ? "This version of the Mac app did not recognize the nle-state command"
        : (errorOf(r) ?? "Native editor failed to return state"),
    );
  }
  return r.result;
}

/** Runs live NLE commands from AI Chat directly on the open native editor timeline. */
export async function nativeEditorNleRun(commands: unknown[]): Promise<unknown> {
  if (!hasNativeEditor()) throw new Error("Native editor is not available");
  const r = await postBridge(`native-editor:nle-run:${JSON.stringify({ commands })}`);
  if (!r) throw new Error("Native editor did not answer");
  if (r.ok !== true) {
    throw new Error(
      isThisMacFallback(r)
        ? "This version of the Mac app did not recognize the nle-run command"
        : (errorOf(r) ?? "Native editor failed to run commands"),
    );
  }
  return r.result;
}

/** Triggers a save in the native Metal editor. */
export async function saveNativeEditor(): Promise<{ ok: boolean; error?: string }> {
  if (!hasNativeEditor()) return { ok: false, error: "Native editor is not available" };
  try {
    const r = await postBridge("native-editor:save");
    if (!r) return { ok: false, error: "No response from the Mac app" };
    const err = errorOf(r);
    return r.ok === true ? { ok: true } : { ok: false, error: err ?? "Could not save in native editor" };
  } catch {
    return { ok: false, error: "Could not reach the Creator Toolset Mac app." };
  }
}

/** Subscribes to `"mac-native-editor"` CustomEvents dispatched by the Mac app. Returns an unsubscribe function. */
export function onNativeEditorEvent(handler: (ev: NativeEditorEvent) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const raw = (event as CustomEvent).detail;
    let detail: unknown = raw;
    if (typeof raw === "string") {
      try {
        detail = JSON.parse(raw);
      } catch {
        return;
      }
    }
    if (!detail || typeof detail !== "object") return;
    const type = (detail as { type?: unknown }).type;
    if (typeof type !== "string" || !EVENT_TYPES.has(type as NativeEditorEvent["type"])) return;
    handler(detail as NativeEditorEvent);
  };
  window.addEventListener("mac-native-editor", listener);
  return () => window.removeEventListener("mac-native-editor", listener);
}
