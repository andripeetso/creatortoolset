import { describe, expect, it, vi } from "vitest";
import { convert, cube, readCube } from "@contracts/camera";
import { LUT_RETRY_BASE_MS, LUT_RETRY_MAX_ATTEMPTS, gradeOf, hasLook, lutOf, retryLut } from "./looks";

const CUBE_2 = "LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n";

describe("the camera conversion's table", () => {
  it("is the engine's own .cube for a curve, read back (the same 33 points)", () => {
    const t = lutOf({ curve: "slog3", on: true }, () => {})!;
    const want = readCube(cube(convert("slog3")));
    expect("error" in want).toBe(false);
    expect(t.size).toBe(33);
    expect(t.values).toEqual((want as { values: Float32Array }).values);
    expect(lutOf({ curve: "slog3", on: false }, () => {})).toBeNull();
    expect(lutOf({ curve: "notacurve", on: true }, () => {})).toBeNull();
  });

  it("fetches an added LUT once, draws again when it lands, and refuses one with a 1D shaper", async () => {
    const get = vi.fn(async (url: string) => new Response(url.includes("lut_aaaaaaaaaaaa") ? CUBE_2 : "LUT_1D_SIZE 2\n0 0 0\n1 1 1\n"));
    const loaded = vi.fn();
    const good = { lut: "lut_aaaaaaaaaaaa", on: true };
    expect(lutOf(good, loaded, get as unknown as typeof fetch)).toBeNull();
    expect(lutOf(good, loaded, get as unknown as typeof fetch)).toBeNull(); // still loading: not asked twice
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledTimes(1));
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe("/api/edit-steps/luts/lut_aaaaaaaaaaaa");
    expect(lutOf(good, loaded, get as unknown as typeof fetch)?.size).toBe(2);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const shaper = { lut: "lut_bbbbbbbbbbbb", on: true };
    lutOf(shaper, loaded, get as unknown as typeof fetch);
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledTimes(2));
    expect(lutOf(shaper, loaded, get as unknown as typeof fetch)).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("retries transient LUT fetch failures with exponential backoff and recovers when the server answers", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const get = vi.fn(async () => {
        calls++;
        if (calls < 3) return new Response("unavailable", { status: 503 });
        return new Response(CUBE_2, { status: 200 });
      });
      const loaded = vi.fn();
      const cam = { lut: "lut_cccccccccccc", on: true };
      expect(lutOf(cam, loaded, get as unknown as typeof fetch)).toBeNull();
      await vi.advanceTimersByTimeAsync(0);
      expect(get).toHaveBeenCalledTimes(1);
      expect(lutOf(cam, loaded, get as unknown as typeof fetch)).toBeNull();

      // First retry after LUT_RETRY_BASE_MS (1s)
      await vi.advanceTimersByTimeAsync(LUT_RETRY_BASE_MS - 1);
      expect(get).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(get).toHaveBeenCalledTimes(2);

      // Second retry after 2 * LUT_RETRY_BASE_MS (2s) -> succeeds
      await vi.advanceTimersByTimeAsync(LUT_RETRY_BASE_MS * 2 - 1);
      expect(get).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(get).toHaveBeenCalledTimes(3);
      expect(loaded).toHaveBeenCalled();
      expect(lutOf(cam, loaded, get as unknown as typeof fetch)?.size).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops retrying after LUT_RETRY_MAX_ATTEMPTS and allows manual retry via retryLut", async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const get = vi.fn(async () => (fail ? new Response("err", { status: 502 }) : new Response(CUBE_2, { status: 200 })));
      const loaded = vi.fn();
      const cam = { lut: "lut_dddddddddddd", on: true };
      lutOf(cam, loaded, get as unknown as typeof fetch);
      // Exhaust all automatic retry windows
      await vi.advanceTimersByTimeAsync(LUT_RETRY_BASE_MS * 20);
      expect(get).toHaveBeenCalledTimes(1 + LUT_RETRY_MAX_ATTEMPTS);
      expect(lutOf(cam, loaded, get as unknown as typeof fetch)).toBeNull();

      // Manual retry clears the exhausted state and fetches immediately
      fail = false;
      retryLut("lut_dddddddddddd");
      expect(lutOf(cam, loaded, get as unknown as typeof fetch)).toBeNull();
      await vi.advanceTimersByTimeAsync(0);
      expect(get).toHaveBeenCalledTimes(2 + LUT_RETRY_MAX_ATTEMPTS);
      expect(lutOf(cam, loaded, get as unknown as typeof fetch)?.size).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("whether a picture takes a colour change", () => {
  it("the camera conversion only on a log file (not said = log, as an original), a grade unless neutral", () => {
    const cam = { curve: "slog3", on: true };
    expect(hasLook(cam, undefined, undefined)).toBe(true);
    expect(hasLook(cam, true, undefined)).toBe(true);
    expect(hasLook(cam, false, undefined)).toBe(false); // a 709 proxy: no double conversion
    expect(hasLook({ ...cam, on: false }, undefined, undefined)).toBe(false);
    expect(hasLook(undefined, false, { sat: 1.2 })).toBe(true);
    expect(hasLook(undefined, undefined, { sat: 1, gain: [1, 1, 1] })).toBe(false);
    expect(gradeOf({ lift: [0, 0, 0] })).toBeNull();
    expect(gradeOf({ gamma: [0.1, 0, 0] })?.power[0]).toBeCloseTo(2 ** -0.1);
  });
});
