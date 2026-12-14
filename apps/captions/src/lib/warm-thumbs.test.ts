// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetCard, AssetPage } from "@contracts/library";
import { warmThumbs } from "./warm-thumbs";

const card = (id: string, thumb = true) => ({ id, versionId: `v${id}`, ...(thumb ? { thumbUrl: `/api/library/media/v${id}/thumb?v=1` } : {}) }) as AssetCard;
const pages: Record<string, AssetPage> = {
  "": { items: [card("1"), card("2", false)], next: "c2" },
  c2: { items: [card("3")] },
};
const list = async (cursor?: string) => pages[cursor ?? ""]!;

beforeEach(() => {
  vi.stubGlobal("requestIdleCallback", (f: () => void) => setTimeout(f, 0));
  document.documentElement.dataset.macLocalThumbs = "1";
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.macLocalThumbs;
  localStorage.clear();
});

describe("warmThumbs", () => {

  it("outside the Mac app asks for nothing", async () => {
    delete document.documentElement.dataset.macLocalThumbs;
    const load = vi.fn(async () => {});
    expect(await warmThumbs("lib_b", { list, load })).toBe(0);
    expect(load).not.toHaveBeenCalled();
  });

  it("a failed list lets the next call try again", async () => {
    const load = vi.fn(async () => {});
    expect(await warmThumbs("lib_c", { list: async () => Promise.reject(new Error("offline")), load })).toBe(0);
    expect(await warmThumbs("lib_c", { list: async () => pages.c2!, load })).toBe(1);
  });

  it("keeps warming after a missing picture and retries the incomplete pass on the next visit", async () => {
    const load = vi.fn(async () => {}).mockRejectedValueOnce(new Error("offline"));
    expect(await warmThumbs("lib_retry", { list, load })).toBe(2);
    expect(localStorage.getItem("ct-warm-thumbs:lib_retry")).toBeNull();
    expect(await warmThumbs("lib_retry", { list, load })).toBe(2);
    expect(await warmThumbs("lib_retry", { list, load })).toBe(0);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it("within a day of a whole pass, warms only the newest page", async () => {
    localStorage.setItem("ct-warm-thumbs:lib_e", String(1_000_000));
    const seen: (string | undefined)[] = [];
    await warmThumbs("lib_e", { list: async (c) => (seen.push(c), list(c)), load: async () => {}, now: 1_000_000 + 3600_000 });
    expect(seen).toEqual([undefined]);
  });

  it("pauses between batches while the window is scrolling and removes its listener on completion", async () => {
    vi.useFakeTimers();
    const removeSpy = vi.spyOn(window, "removeEventListener");
    try {
      const six: AssetPage = { items: Array.from({ length: 6 }, (_, i) => card(`s${i}`)) };
      let loaded = 0;
      const load = vi.fn(async () => {
        loaded += 1;
        // Simulate active scrolling right as the first batch of 3 finishes.
        if (loaded === 3) window.dispatchEvent(new Event("scroll"));
      });
      const done = warmThumbs("lib_scroll", { list: async () => six, load });
      // Flush initial waitQuiet + first batch of 3.
      await vi.advanceTimersByTimeAsync(10);
      expect(load).toHaveBeenCalledTimes(3);
      // 300ms after scroll (< 600ms): next batch must still be paused.
      await vi.advanceTimersByTimeAsync(300);
      expect(load).toHaveBeenCalledTimes(3);
      // Another scroll resets the 600ms quiet window.
      window.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(500);
      expect(load).toHaveBeenCalledTimes(3);
      // Once 600ms pass quietly, the remaining batch finishes and cleans up the scroll listener.
      await vi.advanceTimersByTimeAsync(200);
      expect(await done).toBe(6);
      expect(removeSpy).toHaveBeenCalledWith("scroll", expect.any(Function));
    } finally {
      removeSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
