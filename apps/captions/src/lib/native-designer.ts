import type { NativeViewport } from "@/lib/native-editor";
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
  open?: boolean;
  designId?: string | null;
  /** the open design has changes the server does not have */
  dirty?: boolean;
}

export type NativeDesignerEvent =
  | { type: "dirty"; designId: string; dirty: boolean }
  | { type: "saved"; designId: string; frames: number; skipped?: number; /** the save's Design.native.at */ at?: number }
  | { type: "save_error"; designId: string; error?: string; /** someone else saved the design since it was opened here */ changed?: boolean }
  | { type: "closed"; designId: string };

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

const done = (r: Reply, otherwise: string): { ok: true } | { ok: false; error: string } =>
  r?.ok === true ? { ok: true } : { ok: false, error: typeof r?.error === "string" && r.error ? r.error : otherwise };

export async function nativeDesignerStatus(): Promise<NativeDesignerStatus> {
  const r = await ask("status");
  if (!r) return { available: false };
  return { available: r.available === true, open: r.open === true, designId: typeof r.designId === "string" ? r.designId : null, dirty: r.dirty === true };
}

/**
 * Opens a design in the Designer, drawn at `rect`. `script`: the commands that rebuild a design that has no document
 * of its own yet (native-script.ts); the Mac app runs it only for such a design. `fonts`: the font files a design may
 * be set in (designerFonts), which the Mac app hands the Designer first.
 */
export const openNativeDesigner = async (opts: { designId: string; rect: NativeViewport; script?: Pick<NativeScript, "steps" | "pictures">; fonts?: string[] }) =>
  done(await ask(`open:${JSON.stringify(opts)}`), "The Designer did not open the design");

/** Tells the Mac app where the Designer's slot is now. */
export const setNativeDesignerViewport = (viewport: NativeViewport): Promise<unknown> => ask(`viewport:${JSON.stringify(viewport)}`);

/**
 * Saves the open design's document to the server. `frames`: each frame is also drawn and kept as a picture. A design
 * someone else saved since it was opened here (the assistant, another computer) is not written over: the answer says
 * `changed`, and the person picks ("over": theirs stays; reloadNativeDesigner: the other one is taken).
 */
export async function saveNativeDesigner(frames: boolean | "over"): Promise<{ ok: true } | { ok: false; error: string; changed?: boolean }> {
  const r = await ask(frames === "over" ? "save-over" : frames ? "save" : "save-quick");
  const answered = done(r, "The design was not saved");
  return answered.ok || r?.changed !== true ? answered : { ...answered, changed: true };
}

/** Takes the server's document in place of the one open in the Designer: what was changed here and not saved goes. */
export const reloadNativeDesigner = async () => done(await ask("reload"), "The Designer did not open the design");

export const focusNativeDesigner = (): Promise<unknown> => ask("focus");
export const closeNativeDesigner = (): Promise<unknown> => ask("close");

/**
 * One request to the Designer's own engine, on the open design: `engine.execute {command, params}` runs any command its
 * menus run, `document.inspect` reads the layers, `ui.render` draws them. The Mac app keeps its files to the design's
 * own folder.
 */
export async function callNativeDesigner<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<{ ok: true; result: T } | { ok: false; error: string }> {
  const r = await ask(`call:${JSON.stringify({ method, params })}`);
  const answered = done(r, "The Designer did not answer");
  return answered.ok ? { ok: true, result: r!.result as T } : answered;
}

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

const EVENTS = new Set<NativeDesignerEvent["type"]>(["dirty", "saved", "save_error", "closed"]);

/** What the Designer says by itself: the open design changed, was saved, or was closed. Returns the unsubscribe. */
export function onNativeDesignerEvent(handler: (e: NativeDesignerEvent) => void): () => void {
  const listen = (ev: Event) => {
    const detail = (ev as CustomEvent<unknown>).detail as Partial<NativeDesignerEvent> | null;
    if (detail && typeof detail === "object" && typeof detail.designId === "string" && EVENTS.has(detail.type as NativeDesignerEvent["type"])) handler(detail as NativeDesignerEvent);
  };
  window.addEventListener("mac-native-designer", listen);
  return () => window.removeEventListener("mac-native-designer", listen);
}
