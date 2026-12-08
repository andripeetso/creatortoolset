// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { webPlugins } from "../plugins.gen";
import { defineWebPlugin } from "./plugin";

// The Mac build's host list (src/plugin-host.gen.ts), with one module that never finishes loading.
vi.mock("../plugin-host.gen", () => ({
  hostModules: { "src/lib/plugin": () => import("./plugin"), "src/never": () => new Promise(() => {}) } as Record<string, () => Promise<unknown>>,
}));

const { clearSlowFolderPlugin, folderPluginFailures, loadFolderPlugins, pageFile, pageLimits } = await import("./folder-plugins");

const listed = (...plugins: { id: string; needs: string[]; stamp?: string; version?: string }[]) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ plugins: plugins.map((p) => ({ name: p.id, css: false, ...p })) }))));
const page = (id: string) => ({ default: defineWebPlugin({ id, routes: [{ path: `/${id}`, element: null }] }) });

// a server's own build may have plug-ins compiled in (plugins.gen): the tests look only at what they add to that list
const compiled = webPlugins.length;
const added = () => webPlugins.slice(compiled).map((p) => p.id);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearSlowFolderPlugin();
  folderPluginFailures.clear();
  webPlugins.splice(compiled);
  pageLimits.loadMs = 10_000;
});

describe("a page half that never finishes loading does not leave the window blank", () => {
  it("gives up on a page file that never settles, names the plug-in, and the app draws", async () => {
    pageLimits.loadMs = 60;
    listed({ id: "stuck", needs: ["src/lib/plugin"] });
    vi.spyOn(pageFile, "load").mockImplementation(() => new Promise(() => {}));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await loadFolderPlugins(); // without the limit this never returns, and main.tsx waits for it before the first screen
    expect(folderPluginFailures.get("stuck")).toBe("they took too long to load");
    expect(added()).toEqual([]);
    quiet.mockRestore();
  });

  it("gives up on a module of the app that never arrives, and one that loads late does not join afterwards", async () => {
    pageLimits.loadMs = 60;
    listed({ id: "waits", needs: ["src/never"] }, { id: "late", needs: [] });
    let arrive = (_: unknown) => {};
    vi.spyOn(pageFile, "load").mockImplementation(() => new Promise((r) => (arrive = r)) as never);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await loadFolderPlugins();
    expect([...folderPluginFailures.keys()].sort()).toEqual(["late", "waits"]);
    arrive(page("late"));
    await new Promise((r) => setTimeout(r, 20));
    expect(added()).toEqual([]);
    quiet.mockRestore();
  });

  it("loads a page half that arrives in time", async () => {
    listed({ id: "quick", needs: ["src/lib/plugin"] });
    vi.spyOn(pageFile, "load").mockImplementation(async () => page("quick"));
    await loadFolderPlugins();
    expect(folderPluginFailures.size).toBe(0);
    expect(added()).toEqual(["quick"]);
  });

  it("remembers a timed-out plugin stamp and skips waiting on subsequent loads until its stamp changes or it is cleared", async () => {
    pageLimits.loadMs = 40;
    listed({ id: "stuck", needs: ["src/lib/plugin"], stamp: "v1-stamp" });
    const loadSpy = vi.spyOn(pageFile, "load").mockImplementation(() => new Promise(() => {}));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});

    await loadFolderPlugins();
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(folderPluginFailures.get("stuck")).toBe("they took too long to load");

    // Second window load with the same stamp skips immediately without invoking pageFile.load
    folderPluginFailures.clear();
    loadSpy.mockClear();
    const t0 = Date.now();
    await loadFolderPlugins();
    expect(loadSpy).not.toHaveBeenCalled();
    expect(Date.now() - t0).toBeLessThan(35);
    expect(folderPluginFailures.get("stuck")).toBe("they took too long to load");

    // Changing the plugin stamp retries loading and clears the remembered slow entry on success
    folderPluginFailures.clear();
    pageLimits.loadMs = 10_000;
    listed({ id: "stuck", needs: ["src/lib/plugin"], stamp: "v2-stamp" });
    loadSpy.mockImplementation(async () => page("stuck"));
    await loadFolderPlugins();
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(folderPluginFailures.size).toBe(0);
    expect(added()).toEqual(["stuck"]);
    quiet.mockRestore();
  });

  it("retries a remembered slow plugin after clearSlowFolderPlugin(id) and does not blame a budget-starved follower", async () => {
    pageLimits.loadMs = 40;
    listed(
      { id: "blocker", needs: ["src/lib/plugin"], stamp: "s1" },
      { id: "innocent", needs: ["src/lib/plugin"], stamp: "s1" },
    );
    const loadSpy = vi.spyOn(pageFile, "load").mockImplementation((id) => {
      if (id === "blocker") return new Promise(() => {}) as never;
      return new Promise((r) => setTimeout(() => r(page(id)), 10)) as never;
    });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});

    await loadFolderPlugins();
    expect(folderPluginFailures.has("blocker")).toBe(true);
    expect(folderPluginFailures.has("innocent")).toBe(true);

    // Next load: blocker is skipped immediately, so innocent gets a full budget and loads cleanly
    folderPluginFailures.clear();
    loadSpy.mockClear();
    pageLimits.loadMs = 10_000;
    await loadFolderPlugins();
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).toHaveBeenCalledWith("innocent");
    expect(added()).toEqual(["innocent"]);
    expect(folderPluginFailures.has("blocker")).toBe(true);

    // Clearing the slow entry for blocker lets it retry
    folderPluginFailures.clear();
    webPlugins.splice(compiled);
    loadSpy.mockClear();
    clearSlowFolderPlugin("blocker");
    loadSpy.mockImplementation(async (id) => page(id));
    await loadFolderPlugins();
    expect(loadSpy).toHaveBeenCalledWith("blocker");
    expect(added().sort()).toEqual(["blocker", "innocent"]);
    quiet.mockRestore();
  });
});
