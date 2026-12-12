import { afterEach, describe, expect, it, vi } from "vitest";
import { REVIEW_NOT_FOUND, reviewApi } from "./review";

describe("opening a review", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([404, 410])("recognises a missing link on the first response (%i)", async (status) => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status }));
    vi.stubGlobal("fetch", fetch);
    await expect(reviewApi("/api/review/test").get()).rejects.toThrow(REVIEW_NOT_FOUND);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps a temporary error distinct so the reviewer can retry", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "Unavailable" }, { status: 503 })));
    await expect(reviewApi("/api/review/test").get()).rejects.toThrow("Unavailable");
  });
});
