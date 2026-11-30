import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeNativeEditor,
  focusNativeEditor,
  hasNativeEditor,
  nativeEditorNleRun,
  nativeEditorNleState,
  nativeEditorStatus,
  onNativeEditorEvent,
  openNativeEditor,
  PREFER_WEB_EDITOR_KEY,
  prefersWebEditor,
  pruneNativeUnusedSources,
  relinkNativeEditor,
  saveNativeEditor,
  setPreferWebEditor,
  type NativeEditorEvent,
} from "./native-editor";

function setupMacNative(postMessage: (m: string) => Promise<unknown>) {
  const listeners = new Map<string, Set<EventListener>>();
  const win = {
    webkit: { messageHandlers: { thisMac: { postMessage } } },
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: Event) {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
  };
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", { documentElement: { dataset: { macNativeEditor: "1" } } });
  return { win, postMessage };
}

function setupStorage() {
  const map = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  });
  return map;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("hasNativeEditor detection", () => {
  it("returns true only when dataset.macNativeEditor === '1' and thisMac bridge exists", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", { documentElement: { dataset: { macNativeEditor: "1" } } });
    expect(hasNativeEditor()).toBe(false);

    vi.stubGlobal("window", { webkit: { messageHandlers: { thisMac: { postMessage: vi.fn() } } } });
    vi.stubGlobal("document", { documentElement: { dataset: {} } });
    expect(hasNativeEditor()).toBe(false);

    vi.stubGlobal("document", { documentElement: { dataset: { macNativeEditor: "1" } } });
    expect(hasNativeEditor()).toBe(true);
  });
});

describe("web editor fallback preference", () => {
  it("defaults to false and persists under ct.editor.preferWeb", () => {
    const store = setupStorage();
    expect(PREFER_WEB_EDITOR_KEY).toBe("ct.editor.preferWeb");
    expect(prefersWebEditor()).toBe(false);

    setPreferWebEditor(true);
    expect(store.get("ct.editor.preferWeb")).toBe("1");
    expect(prefersWebEditor()).toBe(true);

    setPreferWebEditor(false);
    expect(store.has("ct.editor.preferWeb")).toBe(false);
    expect(prefersWebEditor()).toBe(false);
  });
});

describe("Mac native editor bridge wire contract", () => {
  it("queries status, opens, focuses, saves, relinks, prunes unused, and closes with exact message prefixes", async () => {
    const sent: string[] = [];
    setupMacNative(async (msg) => {
      sent.push(msg);
      if (msg === "native-editor:status") return { available: true, running: true, open: true, editId: "e1", draftName: "v1", dirty: false, localCount: 2 };
      if (msg.startsWith("native-editor:open:")) return { ok: true };
      if (msg === "native-editor:save") return { ok: true };
      if (msg.startsWith("native-editor:relink:")) return { ok: true };
      if (msg === "native-editor:prune-unused") return { ok: true };
      return { ok: true };
    });

    const st = await nativeEditorStatus();
    expect(st).toEqual({ available: true, running: true, open: true, editId: "e1", draftName: "v1", dirty: false, localCount: 2 });

    const opened = await openNativeEditor({ editId: "e1", draftName: "v1", bundle: { editId: "e1" } });
    expect(opened).toEqual({ ok: true });

    await focusNativeEditor();
    const saved = await saveNativeEditor();
    expect(saved).toEqual({ ok: true });

    await relinkNativeEditor("local_1", "ver_99", { versionId: "ver_99", fps: 25 });
    await pruneNativeUnusedSources();
    await closeNativeEditor();

    expect(sent).toEqual([
      "native-editor:status",
      `native-editor:open:${JSON.stringify({ editId: "e1", draftName: "v1", bundle: { editId: "e1" } })}`,
      "native-editor:focus",
      "native-editor:save",
      `native-editor:relink:${JSON.stringify({ localKey: "local_1", versionId: "ver_99", source: { versionId: "ver_99", fps: 25 } })}`,
      "native-editor:prune-unused",
      "native-editor:close",
    ]);
  });

  it("returns graceful errors when bridge is unavailable or rejects", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", { documentElement: { dataset: {} } });
    expect(await nativeEditorStatus()).toEqual({ available: false });
    expect((await openNativeEditor({ editId: "e1", draftName: "v1" })).ok).toBe(false);
    expect((await saveNativeEditor()).ok).toBe(false);

    setupMacNative(async () => ({ ok: false, error: "Binary missing" }));
    expect(await openNativeEditor({ editId: "e1", draftName: "v1" })).toEqual({ ok: false, error: "Binary missing" });
    await expect(relinkNativeEditor("local_1", "ver_99", {})).rejects.toThrow("Binary missing");
    await expect(pruneNativeUnusedSources()).rejects.toThrow("Binary missing");
  });

  it("rejects TitleBar's { aiOn: false, paired: false } fallback replies on relink, prune, nleState, and nleRun", async () => {
    setupMacNative(async () => ({ aiOn: false, paired: false }));

    await expect(relinkNativeEditor("local_1", "ver_99", { versionId: "ver_99" })).rejects.toThrow(/did not recognize/i);
    await expect(pruneNativeUnusedSources()).rejects.toThrow(/did not recognize/i);
    await expect(nativeEditorNleState()).rejects.toThrow(/did not recognize/i);
    await expect(nativeEditorNleRun([{ id: "razor" }])).rejects.toThrow(/did not recognize/i);
  });

  it("forwards AI Chat nle-state and nle-run over the bridge and unwraps { ok: true, result }", async () => {
    const sent: string[] = [];
    setupMacNative(async (msg) => {
      sent.push(msg);
      if (msg === "native-editor:nle-state") return { ok: true, result: { playhead: 42, tracks: ["V1", "A1"] } };
      if (msg.startsWith("native-editor:nle-run:")) return { ok: true, result: { playhead: 50, changed: true } };
      return { ok: false, error: "unknown" };
    });

    const state = await nativeEditorNleState();
    expect(state).toEqual({ playhead: 42, tracks: ["V1", "A1"] });

    const runRes = await nativeEditorNleRun([{ id: "razor", args: { frame: 50 } }]);
    expect(runRes).toEqual({ playhead: 50, changed: true });

    expect(sent).toEqual([
      "native-editor:nle-state",
      `native-editor:nle-run:${JSON.stringify({ commands: [{ id: "razor", args: { frame: 50 } }] })}`,
    ]);

    setupMacNative(async () => ({ ok: false, error: "Track is locked" }));
    await expect(nativeEditorNleRun([{ id: "delete" }])).rejects.toThrow("Track is locked");
  });
});

describe("onNativeEditorEvent", () => {
  it("delivers all supported mac-native-editor CustomEvents and ignores unknown ones", () => {
    const { win } = setupMacNative(async () => ({ ok: true }));
    const received: NativeEditorEvent[] = [];
    const off = onNativeEditorEvent((ev) => received.push(ev));

    const emit = (detail: unknown) => {
      const ev = { type: "mac-native-editor", detail } as unknown as CustomEvent;
      win.dispatchEvent(ev);
    };

    emit({ type: "saved", editId: "e1", draftName: "v1" });
    emit({ type: "save_error", error: "Disk full" });
    emit({ type: "point_chat", prompt: "Tighten cut at 00:05" });
    emit({ type: "send_back", dirty: true });
    emit({ type: "approve", assetId: "rev_1", version: 2 });
    emit({ type: "open_review", assetId: "rev_1", version: 2 });
    emit({ type: "ingest_local", reason: "manual" });
    emit({ type: "open_captions", project: "p1", clip: "c1" });
    emit({ type: "design_on_frame", frame: 100 });
    emit({ type: "switch_version", draftName: "v2" });
    emit({ type: "closed" });
    emit(JSON.stringify({ type: "dirty", dirty: true, changes: 3 }));
    // Unknown & malformed events ignored
    emit({ type: "not_a_real_event" });
    emit("not-json");
    emit(null);

    expect(received.map((e) => e.type)).toEqual([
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

    off();
    emit({ type: "saved" });
    expect(received.length).toBe(12);
  });
});
