// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAuth } from "./auth";
import { setCurrentWorkspace } from "./current-workspace";
import {
  cachedUsage, clearAccountCache, clearLocalCache, forgetCached, hydrateLocalCache,
  putCached, readCached, updateCached, useCachedLoad, warmCached, whenCacheReady,
} from "./local-cache";

const user = "tinyacrobatics";
const page = (q?: string) => "/api/library/lib/assets?view=" + encodeURIComponent(JSON.stringify({ q, facets: {}, sort: "name" }));
const key = (url: string, ws = "a", account = user) => `ct-swr:${account}|${url}#ws=${ws}`;
const search = page("sea");
const disk = new Map<string, { v: string; t?: number }>();
const reads: string[] = [];
let beforeRead: (() => void) | undefined;

// An IndexedDB double that distinguishes reading keys from transferring values.
vi.mock("./idb", () => ({
  openStore: async () => ({
    transaction() {
      const tx = {
        oncomplete: () => {},
        objectStore: () => ({
          getAllKeys: () => ({ result: [...disk.keys()], set onsuccess(run: () => void) { queueMicrotask(run); } }),
          get(k: string) {
            reads.push(k);
            const result = disk.get(k);
            return { result, set onsuccess(run: () => void) { beforeRead?.(); queueMicrotask(run); } };
          },
          put: (record: { v: string }, k: string) => disk.set(k, record),
          delete: (k: string) => disk.delete(k),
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
  expect(cachedUsage(user).items).toBe(3);
  const ready = whenCacheReady();
  expect(ready).not.toBeNull();
  await vi.advanceTimersByTimeAsync(1000);
  expect(reads).not.toContain(key(search));
  await vi.runAllTimersAsync();
  await ready;
  expect(whenCacheReady()).toBeNull();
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

it("keeps edits, expiry and offline warm-ups scoped to the right workspace", async () => {
  disk.set(key(search, "b"), { v: "other" });
  disk.set(key(page("old")), { v: "expired", t: 1 });
  await hydrateLocalCache();
  updateCached<string>(user, search, (value) => value + " edit");
  setCurrentWorkspace("b");
  await expect(warmCached(search, offline)).rejects.toThrow("offline");
  expect(readCached(user, search)).toBe("other");
  setCurrentWorkspace("a");
  await vi.runAllTimersAsync();
  expect(readCached(user, search)).toBe("saved edit");
  expect(disk.get(key(search))?.v).toBe("saved edit");
  expect(disk.has(key(page("old")))).toBe(false);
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
