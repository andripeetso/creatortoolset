import type { NativeViewport } from "@/lib/native-editor";
import type { ThemeChoice } from "@/components/ShareTheme";
import type { NativeScript } from "@/lib/design/native-script";
import { thisMacBridge } from "@/lib/thisMac";

/**
 * The page's side of the Mac app's Designer (apps/mac NativeDesignerBridge.swift, apps/designer-native): asks over the
 * `thisMac` handler and "mac-native-designer" events. The Mac app draws the Designer in its own window, under the
 * page: the page leaves a slot that paints nothing and says where it is (native-slot.ts). A design opened there is
 * kept as the Designer's own document from then on (Design.native, contracts/design.ts).
 */

export interface NativeDesignerStatus {
  /** this Mac app has the Designer */
  available: boolean;
  scoped?: boolean;
  open?: boolean;
  designId?: string | null;
  /** the open design has changes the server does not have */
  dirty?: boolean;
  /** it draws a frame that moves as a video (an older Mac app exports pictures only) */
  videos?: boolean;
  selectionExport?: boolean;
  motion?: boolean;
}

export type NativeDesignerEvent = { scope?: string } & (
  | { type: "opening"; designId: string; scope: string; stage: "closing" | "fonts" | "checking" | "download" | "pictures" | "building" | "canvas"; n: number; of: number }
  | { type: "theme"; designId: string; choice: ThemeChoice }
  | { type: "selection"; designId: string; ids: number[] }
  | { type: "export"; designId: string; frames: number; videos: number; selected?: number[]; selectedVideos?: number }
  | { type: "export-progress"; designId: string; stage: "slides" | "upload"; n: number; of: number }
  | { type: "dirty"; designId: string; dirty: boolean }
  | { type: "saved"; designId: string; frames: number; pending?: boolean; /** the save's Design.native.at */ at?: number }
  | { type: "save_error"; designId: string; error?: string; /** someone else saved the design since it was opened here */ changed?: boolean }
  | { type: "video"; designId: string; /** which of the videos being drawn */ n: number; of: number; /** how many of its pictures are drawn (`frames`: 0 until it knows) */ drawn: number; frames: number }
  | { type: "closed"; designId: string });

type Reply = Record<string, unknown> | null;

/** True in a Mac app that draws the Designer in its window. */
export function hasNativeDesigner(): boolean {
  return typeof document !== "undefined" && document.documentElement.dataset.macNativeDesigner === "1" && !!thisMacBridge();
}

async function ask(message: string): Promise<Reply> {
  const bridge = thisMacBridge();
  if (!bridge || !hasNativeDesigner()) return null;
  try {
    const r = await bridge.postMessage(`native-designer:${message}`);
    return r && typeof r === "object" ? (r as unknown as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function nativeDesignerStatus(): Promise<NativeDesignerStatus> {
  const r = await ask("status");
  if (!r) return { available: false };
  return { available: r.available === true, scoped: r.scoped === true, open: r.open === true, designId: typeof r.designId === "string" ? r.designId : null, dirty: r.dirty === true, videos: r.videos === true, selectionExport: r.selectionExport === true, motion: r.motion === true };
}

type SaveResult = { ok: true; at?: number; dirty?: boolean; pending?: boolean; picked?: number[]; selected?: number[] } | { ok: false; error: string; changed?: boolean };

/** Even a delayed cleanup or viewport change belongs to exactly one opening of one document. */
async function scoped(scope: string, action: string, expected?: number, discard?: boolean): Promise<SaveResult> {
  const r = await ask("session:" + JSON.stringify({ scope, action, expected, discard }));
  if (r?.ok !== true || Number(r.skipped) > 0) {
    return { ok: false, changed: r?.changed === true, error: typeof r?.error === "string" ? r.error :
      Number(r?.skipped) > 0 ? "Some slides could not be drawn. Try exporting again." : "The Designer did not finish. Open the design again." };
  }
  return { ok: true, at: typeof r.at === "number" ? r.at : undefined, dirty: r.dirty === true, pending: r.pending === true,
    picked: Array.isArray(r.picked) ? r.picked.filter(Number.isSafeInteger) : undefined,
    selected: Array.isArray(r.selected) ? r.selected.filter(Number.isSafeInteger) : undefined };
}

export const openNativeDesigner = (scope: string, opts: { designId: string; rect: NativeViewport; fonts: string[]; script?: Pick<NativeScript, "steps" | "pictures"> }, source: number) =>
  scoped(scope, "open:" + JSON.stringify(opts), source);

export const setNativeDesignerViewport = (scope: string, viewport: NativeViewport) => scoped(scope, "viewport:" + JSON.stringify(viewport));

export const focusNativeDesigner = (scope: string, ids: number[]) => scoped(scope, "focus:" + JSON.stringify({ ids }));

export const setNativeDesignerSystemTheme = (scope: string, system: boolean) => scoped(scope, system ? "theme-system" : "theme-fixed");

export const saveNativeDesigner = (scope: string, frames: boolean | "over" | "original", expected?: number) =>
  scoped(scope, typeof frames === "string" ? "save-" + frames : frames ? "save" : "save-quick", expected);

export const exportNativeDesigner = (scope: string, posters = false) => scoped(scope, posters ? "export-posters" : "export");
export const stopNativeDesignerExport = (scope: string) => scoped(scope, "stop-export");

// A message can arrive before the first dirty event, or while a large save is being deferred.
// The Mac serializes this check with any save already in flight.
type DesignerSnapshot = { ok: boolean; picked?: string };
let opened: { id: string; flush: () => Promise<DesignerSnapshot> } | undefined;
export function designerForChat(id: string, flush: () => Promise<DesignerSnapshot>) {
  opened = { id, flush };
  return () => { if (opened?.flush === flush) opened = undefined; };
}

export const saveNativeForChat = (scope: string, quick: boolean) => scoped(scope, quick ? "save-message" : "save");

export async function saveDesignerBeforeMessage(path: string): Promise<DesignerSnapshot> {
  const here = opened;
  if (!here || path.split("?")[0] !== "/design/" + here.id) return { ok: true };
  const snapshot = await here.flush().catch(() => ({ ok: false }));
  return opened === here ? snapshot : { ok: false };
}

/** Each frame that moves, drawn as a video and sent beside its picture: after a full save, for an export. Slow (a minute of video takes minutes); "video" events say how far it is. */
export const drawNativeDesignerVideos = (scope: string) => scoped(scope, "videos");

export const reloadNativeDesigner = (scope: string, expected: number, discard: boolean) => scoped(scope, "reload", expected, discard);

export const closeNativeDesigner = (scope: string) => scoped(scope, "close");

/**
 * The font files a design may be set in, by their address on the server: the app's own (the files this page's own
 * @font-face rules name) and the person's (`own`: their ids). They are the server's files, not fonts of the Mac, so
 * the Designer is handed them; it reads .ttf and .otf.
 */
export function designerFonts(own: readonly { id: string }[]): string[] {
  const app = new Set<string>();
  for (const sheet of document.styleSheets) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue; // another site's sheet is not ours to read
    }
    for (const rule of rules) {
      if (!(rule instanceof CSSFontFaceRule)) continue;
      for (const m of rule.style.getPropertyValue("src").matchAll(/url\(["']?([^"')]+\.(?:ttf|otf))["']?\)/g)) app.add(new URL(m[1]!, sheet.href ?? location.href).pathname);
    }
  }
  return [...app, ...own.map((f) => `/api/designs/fonts/${f.id}`)];
}

const EVENTS = new Set<NativeDesignerEvent["type"]>(["opening", "dirty", "saved", "save_error", "closed", "selection", "theme", "video", "export", "export-progress"]);

/** What the Designer says by itself: the open design changed, was saved, or was closed. Returns the unsubscribe. */
export function onNativeDesignerEvent(handler: (e: NativeDesignerEvent) => void): () => void {
  const listen = (ev: Event) => {
    const detail = (ev as CustomEvent<unknown>).detail as Partial<NativeDesignerEvent> | null;
    if (detail?.type === "theme" && detail.choice !== "light" && detail.choice !== "dark" && detail.choice !== "system") return;
    if (detail && typeof detail === "object" && typeof detail.designId === "string" && EVENTS.has(detail.type as NativeDesignerEvent["type"])) handler(detail as NativeDesignerEvent);
  };
  window.addEventListener("mac-native-designer", listen);
  return () => window.removeEventListener("mac-native-designer", listen);
}
