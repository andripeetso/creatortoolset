// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useAuth } from "@/lib/auth";
import { clearLocalCache, useCachedLoad } from "@/lib/local-cache";
import { reviewApi, type ReviewView } from "@/lib/review";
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
  await clearLocalCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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
  root = createRoot(host);
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/r/link"]}>
      <Routes><Route path="/r/:token" element={<ReviewAssetPage />} /></Routes>
    </MemoryRouter>,
  ));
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
  if (signedIn) useAuth.setState({ me: { username: "owner", role: "user", cloud: false, off: [] } });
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
    shown = useCachedLoad(url, () => api.get());
    renders++;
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
