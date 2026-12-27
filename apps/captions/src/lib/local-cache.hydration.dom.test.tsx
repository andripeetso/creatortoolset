// @vitest-environment happy-dom
import type { AssetCard, AssetPage } from "@contracts/library";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAuth } from "./auth";
import { setCurrentWorkspace } from "./current-workspace";
import {
  cachedUsage, clearAccountCache, clearLocalCache, forgetCached, hydrateLocalCache,
  putCached, readCached, replaceCachedCards, useCachedLoad, warmCached, whenCacheReady,
} from "./local-cache";

const user = "tinyacrobatics";
const page = (q?: string) => "/api/library/lib/assets?view=" + encodeURIComponent(JSON.stringify({ q, facets: {}, sort: "name" }));
const key = (url: string, ws = "a", account = user) => `ct-swr:${account}|${url}#ws=${ws}`;
const search = page("sea");
const disk = new Map<string, { v: unknown; t?: number }>();
const reads: string[] = [];
let abortRead = false;
let beforeRead: (() => void) | undefined;

// An IndexedDB double that distinguishes reading keys from transferring values.
vi.mock("./idb", () => ({
  openStore: async () => ({
    transaction() {
      const tx = {
        oncomplete: () => {},
        onabort: () => {},
        objectStore: () => ({
          getAllKeys: () => ({ result: [...disk.keys()], set onsuccess(run: () => void) { queueMicrotask(run); } }),
          get(k: string) {
            if (abortRead) {
              abortRead = false;
              queueMicrotask(() => tx.onabort());
              return {};
            }
            reads.push(k);
            const result = disk.get(k);
            return { result, set onsuccess(run: () => void) { beforeRead?.(); queueMicrotask(run); } };
          },
          put: (record: { v: unknown }, k: string) => disk.set(k, record),
          transaction: tx,
          delete: (k: string | IDBKeyRange) => {
            if (typeof k === "string") return disk.delete(k);
            for (const key of disk.keys()) if (key >= k.lower && key <= k.upper) disk.delete(key);
          },
          clear: () => disk.clear(),
        }),
      };
      queueMicrotask(() => queueMicrotask(() => tx.oncomplete()));
      return tx;
    },
  }),
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
  vi.stubGlobal("requestIdleCallback", (run: () => void) => setTimeout(run, 10));
  useAuth.setState({ me: { username: user, role: "user", off: [], cloud: false } });
  setCurrentWorkspace("a");
  reads.length = 0;
  disk.set(key(search), { v: "saved", t: Date.now() });
});

afterEach(async () => {
  beforeRead = undefined;
  await clearLocalCache();
  await vi.runAllTimersAsync();
  setCurrentWorkspace(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("hydrates opening views and scroll pages before render, without transferring old searches", async () => {
  const cursor = search + "&cursor=next";
  disk.set(key(page()), { v: "opening" });
  disk.set(key(cursor), { v: "scroll" });
  await hydrateLocalCache();
  expect(reads).toEqual([key(page()), key(cursor)]);
  expect(readCached(user, page())).toBe("opening");
  expect(readCached(user, cursor)).toBe("scroll");
  expect(cachedUsage(user)).toMatchObject({ items: 3, partial: true });
  const ready = whenCacheReady();
  expect(ready).not.toBeNull();
  await vi.advanceTimersByTimeAsync(1000);
  expect(reads).not.toContain(key(search));
  await vi.runAllTimersAsync();
  await ready;
  expect(whenCacheReady()).toBeNull();
  expect(cachedUsage(user).partial).toBeFalsy();
  expect(readCached(user, search)).toBe("saved");
  expect(disk.get(key(page()))?.t).toBeDefined();
});

it("yields between idle reads and lets a requested search go first", async () => {
  disk.set(key(page("a")), { v: "one" });
  disk.set(key(page("b")), { v: "two" });
  await hydrateLocalCache();
  await vi.advanceTimersToNextTimerAsync(); // initial pause
  await vi.advanceTimersToNextTimerAsync(); // leave a frame
  await vi.advanceTimersToNextTimerAsync(); // first idle callback
  expect(reads).toEqual([key(search)]);
  await expect(warmCached(page("b"), offline)).rejects.toThrow("offline");
  expect(reads).toEqual([key(search), key(page("b"))]);
  await vi.runAllTimersAsync();
  expect(reads).toEqual([key(search), key(page("b")), key(page("a"))]);
});

it("paints a subscribed search from disk while offline or slow, then accepts the live result", async () => {
  await hydrateLocalCache();
  let finish!: (answer: string) => void;
  const load = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
  function View() { return <span>{useCachedLoad(search, load).data}</span>; }
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<><View /><View /></>));
  expect(host.textContent).toBe("savedsaved");
  expect(reads).toEqual([key(search)]);
  expect(load).toHaveBeenCalledOnce();
  await act(async () => finish("fresh"));
  expect(host.textContent).toBe("freshfresh");
  await act(async () => root.unmount());
});

const offline = async () => { throw new Error("offline"); };

const card = (title: string): AssetCard => ({
  id: "photo", libraryId: "lib", kind: "image", title, versionId: title, versionN: 1, state: "ready", tags: [], aiTags: [],
});

it("persists card edits before idle and replays them offline only on older pages in this workspace", async () => {
  const original = { items: [card("original")] };
  disk.set(key(search), { v: original, t: Date.now() - 1000 });
  disk.set(key(search, "b"), { v: original });
  disk.set(key(page("new")), { v: { items: [card("fresh")] }, t: Date.now() + 5000 });
  disk.set(key(page("old")), { v: original, t: 1 });
  await hydrateLocalCache();
  replaceCachedCards(user, "lib", [card("edit")], null);
  await vi.advanceTimersByTimeAsync(0);
  expect(reads).toEqual([]);
  expect(disk.get(key(search))?.v).toBe(original);

  // Simulate an immediate reload from the committed disk image, before any idle reads.
  const saved = [...disk];
  await clearLocalCache();
  await vi.runAllTimersAsync();
  for (const [k, v] of saved) disk.set(k, v);
  await hydrateLocalCache();
  await expect(warmCached(search, offline)).rejects.toThrow("offline");
  const edited = { items: [card("edit")] };
  expect(readCached<AssetPage>(user, search)).toEqual(edited);
  await vi.runAllTimersAsync();
  expect(disk.get(key(search))?.v).toEqual(edited);
  expect(disk.get(key(search, "b"))?.v).toEqual(original);
  expect(disk.get(key(page("new")))?.v).toEqual({ items: [card("fresh")] });
  expect(disk.has(key(page("old")))).toBe(false);
  expect(disk.size).toBe(3);
});

it("a refresh started before the card edit cannot put back the old version", async () => {
  const original = { items: [card("original")] };
  disk.set(key(search), { v: original });
  await hydrateLocalCache();
  const stale = warmCached(search, async () => original);
  replaceCachedCards(user, "lib", [card("edit")], null);
  await stale;
  expect(readCached(user, search)).toEqual({ items: [card("edit")] });
  await warmCached(search, async () => ({ items: [card("newer")] }));
  expect(readCached(user, search)).toEqual({ items: [card("newer")] });
});

it("retries a failed disk read on the next offline visit", async () => {
  await hydrateLocalCache();
  abortRead = true;
  await expect(warmCached(search, offline)).rejects.toThrow("offline");
  expect(readCached(user, search)).toBeNull();
  await expect(warmCached(search, offline)).rejects.toThrow("offline");
  expect(readCached(user, search)).toBe("saved");
});

it("clears just this account on disk even before the key scan completes", async () => {
  const other = key(search, "a", "other");
  disk.set(other, { v: "other" });
  const starting = hydrateLocalCache();
  clearAccountCache(user);
  await starting;
  expect([...disk.keys()]).toEqual([other]);
});

it.each(["write", "forget", "clear", "sign out"])("%s wins over a pending disk reply", async (action) => {
  const other = key(search, "a", "other");
  disk.set(other, { v: "other" });
  await hydrateLocalCache();
  beforeRead = () => {
    beforeRead = undefined;
    if (action === "write") putCached(user, search, "new");
    if (action === "forget") forgetCached("/api/library/");
    if (action === "clear") clearAccountCache(user);
    if (action === "sign out") void clearLocalCache();
  };
  await expect(warmCached(search, offline)).rejects.toThrow("offline");
  await vi.runAllTimersAsync();
  expect(readCached(user, search)).toBe(action === "write" ? "new" : null);
  expect(disk.get(key(search))?.v).toBe(action === "write" ? "new" : undefined);
  expect(disk.has(other)).toBe(action !== "sign out");
});
