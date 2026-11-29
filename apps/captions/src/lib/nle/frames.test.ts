import { afterEach, describe, expect, it, vi } from "vitest";
import { FrameBank, FrameSource, firstMissing, frameSourceOn, lastAtOrBefore, pickEvictions } from "./frames";

describe("the kept frames' index", () => {
  it("finds the last frame at or before a time", () => {
    const us = [0, 40_000, 80_000];
    expect(lastAtOrBefore(us, -1)).toBe(-1);
    expect(lastAtOrBefore(us, 0)).toBe(0);
    expect(lastAtOrBefore(us, 39_999)).toBe(0);
    expect(lastAtOrBefore(us, 80_000)).toBe(2);
    expect(lastAtOrBefore([], 5)).toBe(-1);
  });

  it("names the first moment no kept frame shows", () => {
    // 25 fps: frames at 0, 0.04, 0.08 s kept; a frame covers 1.5 periods from its time, so 0.14 s is the first gap
    const us = [0, 40_000, 80_000];
    expect(firstMissing(us, 0, 0.08, 25)).toBeNull();
    expect(firstMissing(us, 0.02, 0.2, 25)).toBeCloseTo(0.14, 6);
    expect(firstMissing([], 1, 2, 25)).toBe(1);
  });
});

describe("the byte budget", () => {
  it("evicts the frames farthest from the playhead until under budget", () => {
    const items = [
      { bytes: 100, dist: 0.1 },
      { bytes: 100, dist: 5 },
      { bytes: 100, dist: 2 },
    ];
    expect(pickEvictions(items, 300)).toEqual([]);
    expect(pickEvictions(items, 200)).toEqual([1]);
    expect(pickEvictions(items, 100)).toEqual([1, 2]);
    expect(pickEvictions(items, 0)).toEqual([1, 2, 0]);
  });
});

describe("the switch", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("is on only for the value 1", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null });
    expect(frameSourceOn()).toBe(false);
    store.set("nle.frames", "0");
    expect(frameSourceOn()).toBe(false);
    store.set("nle.frames", "1");
    expect(frameSourceOn()).toBe(true);
  });
  it("is off where storage can't be read", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); } });
    expect(frameSourceOn()).toBe(false);
  });
});

describe("a file the decoder can't serve", () => {
  // jsdom has no WebCodecs: every file is left to its element, marked for good, and asks for frames do nothing
  const host = { keep: () => null, maxSide: () => 960, changed: () => {} };
  it("is marked failed on open and never served", async () => {
    const s = new FrameSource("http://localhost/api/library/media/x/play", host);
    await s.open();
    expect(s.failed).toBe(true);
    expect(s.ready).toBe(false);
    expect(s.at(0)).toBeNull();
    s.ask(0, 1);
    s.prefetch(0, 0.5);
    expect(s.kept()).toEqual([]);
  });
  it("is not served by the bank, which keeps no frames for it", () => {
    const bank = new FrameBank(host);
    expect(bank.sourceOf("ctlocal://media/abc")).toBeNull();
    bank.dispose();
  });
});
