import { afterEach, describe, expect, it, vi } from "vitest";
import { REVIEW_ACCESS_DENIED, REVIEW_NOT_FOUND, reviewApi } from "./review";

describe("opening a review", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([404, 410])("recognises a missing link on the first response (%i)", async (status) => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status }));
    vi.stubGlobal("fetch", fetch);
    await expect(reviewApi("/api/review/test").get()).rejects.toThrow(REVIEW_NOT_FOUND);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([401, 403])("reports lost access separately from a temporary failure (%i)", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
    await expect(reviewApi("/api/review/test").get()).rejects.toThrow(REVIEW_ACCESS_DENIED);
  });

  it("keeps a temporary error distinct so the reviewer can retry", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "Unavailable" }, { status: 503 })));
    await expect(reviewApi("/api/review/test").get()).rejects.toThrow("Unavailable");
  });
});

describe("conditional review reads", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("only validates an exact response from this page, never an edit or another link", async () => {
    const view = { asset: { id: "cut" }, comments: [] };
    const fetch = vi.fn().mockImplementation(async () => Response.json(view, { headers: { ETag: '"one"' } }));
    vi.stubGlobal("fetch", fetch);
    const api = reviewApi("/api/review/s/one");
    const first = await api.get();
    fetch.mockResolvedValueOnce(new Response(null, { status: 304 }));
    expect(await api.get(first)).toBe(first);
    await api.get({ ...first, comments: [] });
    await reviewApi("/api/review/s/two").get(first);
    expect(fetch.mock.calls.map(([, init]) => new Headers(init.headers).get("if-none-match"))).toEqual([null, '"one"', null, null]);
  });
});

it("times out a stalled poll without AbortSignal.timeout and can validate again", async () => {
  const api = reviewApi("/api/review/s/link");
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ comments: [] }, { headers: { ETag: '"a"' } }))
    .mockImplementationOnce((_, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("AbortSignal", {});
  try {
    const current = await api.get();
    const stalled = expect(api.get(current)).rejects.toThrow("aborted");
    await vi.advanceTimersByTimeAsync(30_000);
    await stalled;
    await expect(api.get(current)).resolves.toBe(current);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
