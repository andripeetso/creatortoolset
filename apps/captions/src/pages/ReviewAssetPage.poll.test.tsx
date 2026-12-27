// @vitest-environment happy-dom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useAuth } from "@/lib/auth";
import { setCurrentWorkspace } from "@/lib/current-workspace";
import { clearLocalCache, readCached, useCachedLoad, warmCached } from "@/lib/local-cache";
import { REVIEW_ACCESS_DENIED, reviewApi, type ReviewView } from "@/lib/review";
import ReviewAssetPage from "./ReviewAssetPage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement("div");
let root: Root;
const url = "/api/review/s/link";
const response = (tag: string) => Response.json({ asset: { versions: [] }, comments: [] }, { headers: { ETag: tag } });
const unchanged = () => new Response(null, { status: 304 });

function pendingResponse() {
  let resolve!: (response: Response) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Response>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

afterEach(async () => {
  await act(async () => root.unmount());
  useAuth.setState({ me: null });
  setCurrentWorkspace(null);
  await clearLocalCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mountLink() {
  root = createRoot(host);
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/r/link"]}>
      <Routes><Route path="/r/:token" element={<ReviewAssetPage />} /></Routes>
    </MemoryRouter>,
  ));
}

const signIn = (username: string) => useAuth.setState({ me: { username, role: "user", cloud: false, off: [] } });

it.each([[410, "turned off"], [403, "Ask the owner"]] as const)("recovers after a slow, dropped poll and removes the review on %i", async (status, message) => {
  vi.useFakeTimers();
  const slow = pendingResponse();
  const fetch = vi.fn()
    .mockResolvedValueOnce(response('"a"'))
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce(response('"b"'))
    .mockResolvedValueOnce(unchanged())
    .mockResolvedValueOnce(new Response(null, { status }));
  vi.stubGlobal("fetch", fetch);
  await mountLink();
  const advance = (ms = 5000) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await advance(15_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => slow.reject(new TypeError("connection dropped")));
  await advance();
  await advance();
  await advance();
  expect(fetch.mock.calls.map(([, init]) => new Headers(init.headers).get("if-none-match"))).toEqual([null, '"a"', '"a"', '"b"', '"b"']);
  expect(host.textContent).toContain(message);
  await advance();
  expect(fetch).toHaveBeenCalledTimes(5);
});

it.each([false, true])("skips unchanged renders and keeps edits ahead of late reads (signed in %s)", async (signedIn) => {
  if (signedIn) signIn("owner");
  const slow = pendingResponse();
  const fetch = vi.fn()
    .mockResolvedValueOnce(response('"a"'))
    .mockResolvedValueOnce(unchanged())
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce(response('"b"'));
  vi.stubGlobal("fetch", fetch);
  const api = reviewApi(url);
  let shown: ReturnType<typeof useCachedLoad<ReviewView>>;
  let renders = 0;
  function Screen() {
    const state = useCachedLoad(url, () => api.get());
    useLayoutEffect(() => { shown = state; renders++; });
    return null;
  }
  root = createRoot(host);
  await act(async () => root.render(<Screen />));
  const initial = renders;
  await act(async () => shown.poll(api.get));
  expect(renders).toBe(initial);
  const pending = shown!.poll(api.get);
  await act(async () => shown.set((v) => v && { ...v, user: "edited" }));
  await act(async () => { slow.resolve(response('"old"')); await pending; });
  expect(shown!.data?.user).toBe("edited");
  await act(async () => shown.poll(api.get));
  expect(new Headers(fetch.mock.calls.at(-1)![1].headers).has("if-none-match")).toBe(false);
});

it.each(["account", "workspace"])("isolates an in-flight poll across a switch of %s", async (scope) => {
  vi.useFakeTimers();
  signIn("owner");
  const slow = pendingResponse();
  const fetch = vi.fn()
    .mockResolvedValueOnce(response('"first"'))
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce(response('"second"'))
    .mockResolvedValueOnce(unchanged())
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  await mountLink();
  const first = readCached("owner", url);
  expect(first).toBeTruthy();
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  await tick();
  const user = scope === "account" ? "other" : "owner";
  await act(async () => {
    if (scope === "account") signIn(user);
    else setCurrentWorkspace("second");
  });
  const second = readCached(user, url);
  expect(second).toBeTruthy();
  expect(second).not.toBe(first);
  await act(async () => slow.resolve(response('"late"')));
  await tick();
  expect(readCached(user, url)).toBe(second);
  await tick();
  expect(host.textContent).toContain("Ask the owner");
  expect(readCached(user, url)).toBeNull();
  expect(fetch.mock.calls.map(([, init]) => new Headers(init.headers).get("if-none-match"))).toEqual([null, '"first"', null, '"second"', '"second"']);
  await act(async () => root.render(null));
  setCurrentWorkspace(null);
  expect(readCached("owner", url)).toBe(first);
});

it("applies a denial even when a guest edited the view while the poll was pending", async () => {
  const slow = pendingResponse();
  const api = reviewApi(url);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response('"a"')).mockReturnValueOnce(slow.promise));
  let shown: ReturnType<typeof useCachedLoad<ReviewView>>;
  function Screen() {
    const state = useCachedLoad(url, () => api.get());
    useLayoutEffect(() => { shown = state; });
    return state.error;
  }
  root = createRoot(host);
  await act(async () => root.render(<Screen />));
  const pending = shown!.poll(api.get);
  await act(async () => shown.set((v) => v && { ...v, comments: [] }));
  await act(async () => {
    slow.resolve(new Response(null, { status: 403 }));
    await expect(pending).rejects.toThrow(REVIEW_ACCESS_DENIED);
  });
  expect(host.textContent).toBe(REVIEW_ACCESS_DENIED);
});

it("still publishes ordinary refreshes when a loader returns the same object", async () => {
  signIn("owner");
  const list = ["first"];
  const load = async () => list;
  function Screen() {
    return useCachedLoad("/api/clips", load).data?.join(" ");
  }
  root = createRoot(host);
  await act(async () => root.render(<Screen />));
  expect(host.textContent).toBe("first");
  list.push("second");
  await act(async () => warmCached("/api/clips", load));
  expect(host.textContent).toBe("first second");
});
