import type { Draft, Edit, Renders, VersionPlan } from "@contracts/editor";
import { bodyOf } from "@/lib/body";
import { thisMacBridge } from "@/lib/thisMac";
import type { ThemeChoice } from "@/components/ShareTheme";

/**
 * TypeScript bridge to the Mac native Metal editor (apps/mac + apps/editor-native) over WKWebView's
 * `thisMac` message handler and `"mac-native-editor"` CustomEvents.
 *
 * The Mac app draws the editor in its own window, under the page: the page leaves a slot that paints nothing and says
 * where it is (`native-editor:viewport`). In plain browsers, iPhone, or a Mac app whose status has no `embedded`, the
 * draft page renders the web `<NleEditor>` unchanged.
 */

/** A rectangle in CSS pixels from the top-left of the page's viewport. */
export interface NativeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where the Mac app draws the editor under the page: the slot, whether the pointer is the editor's there, and what of the page floats over it. */
export interface NativeViewport extends NativeRect {
  visible: boolean;
  interactive: boolean;
  holes: NativeRect[];
}

export interface NativeEditorStatus {
  available: boolean;
  /** This Mac app draws the editor in its window, under the page. */
  embedded?: boolean;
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
  renders?: Renders;
  versions: Array<{ name: string; title: string; active: boolean; filed?: Draft["filed"] }>;
  plans: VersionPlan[];
  takesIndex: Array<{ lineId: string; text: string; takeCount: number }>;
  chatId: string | null;
  libraries: Array<{ id: string; name: string }>;
}

export type NativeEditorEvent =
  | { type: "theme"; editId: string; draftName: string; choice: ThemeChoice }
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
  "theme",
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
      ...(r.embedded === true ? { embedded: true } : {}),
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

/** Opens `editId`/`draftName` in the editor, hydrated with `bundle`, drawn at `rect`. */
export async function openNativeEditor(opts: {
  editId: string;
  draftName: string;
  bundle?: unknown;
  rect?: NativeViewport;
}): Promise<{ ok: boolean; error?: string }> {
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

/** The Mac app observes theme-color for light/dark changes, including changes while following System. */
export async function setNativeEditorAppearance(editId: string, draftName: string, choice: ThemeChoice, rgb: string): Promise<void> {
  if (!hasNativeEditor()) return;
  const appearance = { editId, draftName, system: choice === "system", accent: rgb.split(" ").map(Number) };
  try {
    await postBridge(`native-editor:appearance:${JSON.stringify(appearance)}`);
  } catch {
    /* Older Mac apps draw their own theme. */
  }
}

/** Tells the Mac app where the editor's slot is now. */
export async function setNativeEditorViewport(viewport: NativeViewport): Promise<void> {
  if (!hasNativeEditor()) return;
  try {
    await postBridge(`native-editor:viewport:${JSON.stringify(viewport)}`);
  } catch {
    /* the next change sends it again */
  }
}

/** Closes the active native Metal editor session. */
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
export async function nativeEditorNleState(options?: Record<string, unknown>): Promise<unknown> {
  if (!hasNativeEditor()) throw new Error("Native editor is not available");
  const hasOpts = options && Object.keys(options).length > 0;
  let r = await postBridge(hasOpts ? `native-editor:nle-state:${JSON.stringify(options)}` : "native-editor:nle-state");
  if (hasOpts && isThisMacFallback(r)) {
    // Older Mac app build without parameterized nle-state: fall back to bare nle-state
    r = await postBridge("native-editor:nle-state");
  }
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

/** Captures headless Program monitor JPEG frames from the native editor without moving the playhead. */
export async function nativeEditorNleLook(params: Record<string, unknown> = {}): Promise<unknown> {
  if (!hasNativeEditor()) throw new Error("Native editor is not available");
  const r = await postBridge(`native-editor:nle-look:${JSON.stringify(params)}`);
  if (!r) throw new Error("Native editor did not answer");
  if (r.ok !== true) {
    throw new Error(
      isThisMacFallback(r)
        ? "Please update the Creator Toolset Mac app to use live frame capture (nle_look)."
        : (errorOf(r) ?? "Native editor failed to capture frames"),
    );
  }
  return r.result;
}

/** Runs live NLE commands from AI Chat directly on the open native editor timeline. */
export async function nativeEditorNleRun(
  commands: unknown[],
  extra?: { resolvedSources?: Record<string, unknown>; audioContext?: Record<string, unknown> },
): Promise<unknown> {
  if (!hasNativeEditor()) throw new Error("Native editor is not available");
  const payload: Record<string, unknown> = { commands };
  if (extra?.resolvedSources && Object.keys(extra.resolvedSources).length > 0) {
    payload.resolvedSources = extra.resolvedSources;
  }
  if (extra?.audioContext && Object.keys(extra.audioContext).length > 0) {
    payload.audioContext = extra.audioContext;
  }
  const r = await postBridge(`native-editor:nle-run:${JSON.stringify(payload)}`);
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
    if (type === "theme") {
      const { choice } = detail as { choice?: unknown };
      if (choice !== "light" && choice !== "dark" && choice !== "system") return;
    }
    handler(detail as NativeEditorEvent);
  };
  window.addEventListener("mac-native-editor", listener);
  return () => window.removeEventListener("mac-native-editor", listener);
}
