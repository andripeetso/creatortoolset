import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportJob } from "./exports";

const toastError = vi.fn();
vi.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }));

const topicHandlers = new Map<string, () => void>();
vi.mock("./sync", () => ({
  onTopic: (topic: string, fn: () => void) => {
    topicHandlers.set(topic, fn);
    return () => topicHandlers.delete(topic);
  },
}));

const job = (overrides: Partial<ExportJob> = {}): ExportJob => ({
  id: "exp-1",
  kind: "burn",
  format: "h264",
  ext: "mp4",
  filename: "clip.mp4",
  status: "running",
  progress: 0.5,
  createdAt: 1,
  ...overrides,
});

function makeStorage(opts?: { throwOnSet?: boolean }): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => {
      if (opts?.throwOnSet) throw new DOMException("QuotaExceededError");
      map.set(k, v);
    },
  };
}

function flush() {
  return new Promise((r) => setTimeout(r, 0));
}

describe("lib/exports", () => {
  let clicks: { href: string; download: string }[];

  beforeEach(() => {
    vi.resetModules();
    toastError.mockReset();
    topicHandlers.clear();
    clicks = [];
    vi.stubGlobal("localStorage", makeStorage());
    vi.stubGlobal("window", { location: { pathname: "/" }, innerWidth: 1440, matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("document", {
      createElement: () => {
        const a = { href: "", download: "", click: () => clicks.push({ href: a.href, download: a.download }) };
        return a;
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("toasts once when a running export fails live, and stays silent for already-failed jobs on load", async () => {
    const responses: ExportJob[][] = [
      [job({ id: "old-err", status: "error", error: "old failure" }), job({ id: "live-1", filename: "reel.mp4", status: "running" })],
      [job({ id: "old-err", status: "error", error: "old failure" }), job({ id: "live-1", filename: "reel.mp4", status: "error", error: "ffmpeg died" })],
      [job({ id: "old-err", status: "error", error: "old failure" }), job({ id: "live-1", filename: "reel.mp4", status: "error", error: "ffmpeg died" })],
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => responses.shift() ?? [] })),
    );

    const { watchExports } = await import("./exports");
    watchExports();
    await flush();
    expect(toastError).not.toHaveBeenCalled();

    topicHandlers.get("exports")?.();
    await flush();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith("reel.mp4: ffmpeg died");

    topicHandlers.get("exports")?.();
    await flush();
    expect(toastError).toHaveBeenCalledTimes(1);
  });

  it("auto-downloads a live completion on desktop routes and skips auto-download on /m/ phone paths", async () => {
    const responses: ExportJob[][] = [
      [job({ id: "d1", filename: "desktop.mp4", status: "running" })],
      [job({ id: "d1", filename: "desktop.mp4", status: "done", progress: 1 })],
      [job({ id: "m1", filename: "mobile.mp4", status: "running" })],
      [job({ id: "m1", filename: "mobile.mp4", status: "done", progress: 1 })],
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => responses.shift() ?? [] })),
    );

    const { watchExports } = await import("./exports");
    watchExports();
    await flush();
    topicHandlers.get("exports")?.();
    await flush();
    expect(clicks).toEqual([{ href: "/api/exports/d1/file", download: "desktop.mp4" }]);

    // Now simulate navigating to a phone route (/m/captions)
    vi.stubGlobal("window", { location: { pathname: "/m/captions" }, innerWidth: 1440, matchMedia: () => ({ matches: false }) });
    topicHandlers.get("exports")?.();
    await flush();
    topicHandlers.get("exports")?.();
    await flush();
    expect(clicks).toEqual([{ href: "/api/exports/d1/file", download: "desktop.mp4" }]);
  });

  it("deduplicates dismissed ids and still updates store state when localStorage.setItem throws", async () => {
    vi.stubGlobal("localStorage", makeStorage({ throwOnSet: true }));
    const { dismissExports, useExports } = await import("./exports");

    dismissExports(["e1", "e2", "e1"]);
    dismissExports(["e2", "e3"]);
    expect(useExports.getState().dismissed).toEqual(["e1", "e2", "e3"]);
  });
});
