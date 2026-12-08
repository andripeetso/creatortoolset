import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FRAME_BUDGET,
  FRAME_BUDGET_MAX,
  FRAME_BUDGET_MIN,
  FrameBank,
  FrameSource,
  adaptiveFrameBudget,
  firstMissing,
  frameSourceOn,
  lastAtOrBefore,
  pickEvictions,
  type DecodedFrame,
} from "./frames";
import type { KeptPicture } from "./gl-stage";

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
  afterEach(() => vi.unstubAllGlobals());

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

  it("adapts the default budget to deviceMemory hints within safe min/max clamps", () => {
    expect(adaptiveFrameBudget({ deviceMemory: undefined })).toBe(FRAME_BUDGET);
    expect(adaptiveFrameBudget({ deviceMemory: 16 })).toBe(FRAME_BUDGET);
    expect(adaptiveFrameBudget({ deviceMemory: 8 })).toBe(Math.round(FRAME_BUDGET / 2));
    expect(adaptiveFrameBudget({ deviceMemory: 4 })).toBe(Math.round(FRAME_BUDGET / 4));
    expect(adaptiveFrameBudget({ deviceMemory: 1 })).toBe(FRAME_BUDGET_MIN);
    expect(adaptiveFrameBudget({ deviceMemory: 64 })).toBe(FRAME_BUDGET_MAX);
    expect(adaptiveFrameBudget({ deviceMemory: 0 })).toBe(FRAME_BUDGET);

    vi.stubGlobal("navigator", { deviceMemory: 4 });
    expect(adaptiveFrameBudget()).toBe(Math.round(FRAME_BUDGET / 4));
  });

  it("shrinks gracefully on GPU allocation failure and webglcontextlost down to the minimum clamp", () => {
    const freed: number[] = [];
    let failFirst = true;
    const fakePic = (w: number, h: number, id: number): KeptPicture => ({
      kept: true,
      tex: {} as WebGLTexture,
      w,
      h,
      free: () => void freed.push(id),
    });
    const host = {
      keep: vi.fn((_f: DecodedFrame, _t: number, w: number, h: number) => {
        if (failFirst) {
          failFirst = false;
          return null;
        }
        return fakePic(w, h, 99);
      }),
      maxSide: () => 960,
      changed: vi.fn(),
    };

    const bank = new FrameBank(host, FRAME_BUDGET);
    expect(bank.currentBudget).toBe(FRAME_BUDGET);

    // Seed a fake source inside the bank to verify eviction + retry under GPU pressure
    const fakeSource = {
      bytes: 500 * 1024 * 1024,
      kept: () => [
        { us: 0, bytes: 250 * 1024 * 1024, dist: 1 },
        { us: 10_000_000, bytes: 250 * 1024 * 1024, dist: 10 },
      ],
      evict(us: number) {
        freed.push(us);
        this.bytes -= 250 * 1024 * 1024;
      },
      dispose: vi.fn(),
    };
    (bank as unknown as { sources: Map<string, unknown> }).sources.set("a", fakeSource);
    bank.changed();

    const retried = bank.keep({} as VideoFrame, 0, 960, 540);
    expect(retried).not.toBeNull();
    expect(bank.currentBudget).toBe(Math.floor(FRAME_BUDGET / 2));
    expect(freed).toContain(10_000_000);
    expect(host.keep).toHaveBeenCalledTimes(2);

    // webglcontextlost shrinks further (never below FRAME_BUDGET_MIN) and disposes held sources
    const target = new EventTarget();
    const detach = bank.attachContextLost(target);
    target.dispatchEvent(new Event("webglcontextlost"));
    expect(fakeSource.dispose).toHaveBeenCalledOnce();
    expect(bank.currentBudget).toBe(Math.floor(FRAME_BUDGET / 4));

    // Repeated losses clamp at FRAME_BUDGET_MIN
    for (let i = 0; i < 6; i++) target.dispatchEvent(new Event("webglcontextlost"));
    expect(bank.currentBudget).toBe(FRAME_BUDGET_MIN);
    detach();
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

describe("off-main-thread Web Worker decode path and seamless fallback", () => {
  afterEach(() => vi.unstubAllGlobals());

  function fakeWorker() {
    const sent: import("./frames").FrameWorkerIn[] = [];
    let terminated = false;
    const w: import("./frames").FrameWorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage: (msg) => sent.push(msg),
      terminate: () => { terminated = true; },
    };
    return {
      w,
      sent,
      isTerminated: () => terminated,
      emit: (data: import("./frames").FrameWorkerOut) => w.onmessage?.({ data }),
      error: (err: unknown) => w.onerror?.(err),
    };
  }

  it("opens on a worker, transfers ImageBitmaps to host.keep, closes bitmaps, and forwards ask/prefetch/evict/dispose", async () => {
    const fw = fakeWorker();
    const freed: number[] = [];
    const changed = vi.fn();
    const keptCalls: Array<[unknown, number, number, number]> = [];
    const host: import("./frames").FrameHost = {
      keep: (frame, turn, w, h) => {
        keptCalls.push([frame, turn, w, h]);
        return { kept: true, tex: {} as WebGLTexture, w, h, free: () => void freed.push(w) };
      },
      maxSide: () => 960,
      changed,
    };

    const src = new FrameSource("http://localhost/api/library/media/a/play", host, { createWorker: () => fw.w });
    const opening = src.open();
    expect(fw.sent).toEqual([{ type: "open", url: "http://localhost/api/library/media/a/play", maxSide: 960 }]);
    fw.emit({ type: "ready", fps: 25, turn: 90, kw: 540, kh: 960 });
    await opening;

    expect(src.ready).toBe(true);
    expect(src.failed).toBe(false);
    expect(src.usingWorker).toBe(true);

    src.ask(0, 1, true);
    src.prefetch(2, 2.5);
    expect(fw.sent.slice(1)).toEqual([
      { type: "ask", lo: 0, hi: 1, group: true },
      { type: "prefetch", lo: 2, hi: 2.5 },
    ]);

    const closeBitmap = vi.fn();
    const bitmap = { width: 1920, height: 1080, close: closeBitmap } as unknown as ImageBitmap;
    fw.emit({ type: "frame", us: 40_000, bitmap });
    expect(keptCalls).toEqual([[bitmap, 90, 540, 960]]);
    expect(closeBitmap).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledOnce();
    expect(src.at(0.04)?.exact).toBe(true);
    expect(src.bytes).toBe(540 * 960 * 4);

    src.evict(40_000);
    expect(freed).toEqual([540]);
    expect(fw.sent.at(-1)).toEqual({ type: "evict", us: 40_000 });

    src.dispose();
    expect(fw.sent.at(-1)).toEqual({ type: "dispose" });
    expect(src.usingWorker).toBe(false);
    // terminated only once the worker acknowledges the dispose, so its last frames are received and closed first
    expect(fw.isTerminated()).toBe(false);
    fw.emit({ type: "disposed" });
    expect(fw.isTerminated()).toBe(true);
  });

  it("falls back to main-thread open when the worker requests fallback or errors, and honors useWorker: false", async () => {
    const fw = fakeWorker();
    const host: import("./frames").FrameHost = { keep: () => null, maxSide: () => 960, changed: () => {} };
    const src = new FrameSource("http://localhost/api/library/media/b/play", host, { createWorker: () => fw.w });
    const opening = src.open();
    fw.emit({ type: "fallback" });
    await opening;
    // Main-thread fallback runs (and marks failed in jsdom where VideoDecoder is absent)
    fw.emit({ type: "disposed" });
    expect(fw.isTerminated()).toBe(true);
    expect(src.usingWorker).toBe(false);
    expect(src.failed).toBe(true);

    const createWorker = vi.fn(() => fw.w);
    const noWorker = new FrameSource("http://localhost/api/library/media/c/play", host, { useWorker: false, createWorker });
    await noWorker.open();
    expect(createWorker).not.toHaveBeenCalled();
    expect(noWorker.failed).toBe(true);
  });

  it("posts evict back to the worker when host.keep returns null so worker keptUs stays in sync", async () => {
    const fw = fakeWorker();
    let allowKeep = false;
    const host: import("./frames").FrameHost = {
      keep: (_f, _t, w, h) => (allowKeep ? { kept: true, tex: {} as WebGLTexture, w, h, free: () => {} } : null),
      maxSide: () => 960,
      changed: () => {},
    };

    const src = new FrameSource("http://localhost/api/library/media/d/play", host, { createWorker: () => fw.w });
    const opening = src.open();
    fw.emit({ type: "ready", fps: 25, turn: 0, kw: 960, kh: 540 });
    await opening;

    const close1 = vi.fn();
    fw.emit({ type: "frame", us: 80_000, bitmap: { width: 960, height: 540, close: close1 } as unknown as ImageBitmap });
    expect(close1).toHaveBeenCalledOnce();
    expect(src.at(0.08)).toBeNull();
    expect(fw.sent.at(-1)).toEqual({ type: "evict", us: 80_000 });

    // Once WebGL recovers, the re-decoded frame for the same timestamp is kept normally
    allowKeep = true;
    const close2 = vi.fn();
    fw.emit({ type: "frame", us: 80_000, bitmap: { width: 960, height: 540, close: close2 } as unknown as ImageBitmap });
    expect(close2).toHaveBeenCalledOnce();
    expect(src.at(0.08)?.us).toBe(80_000);
    src.dispose();
  });

  it("closes ImageBitmaps already queued before the dispose ack, then terminates", async () => {
    const fw = fakeWorker();
    const host: import("./frames").FrameHost = { keep: () => null, maxSide: () => 960, changed: () => {} };
    const src = new FrameSource("http://localhost/api/library/media/e/play", host, { createWorker: () => fw.w });
    const opening = src.open();
    fw.emit({ type: "ready", fps: 25, turn: 0, kw: 960, kh: 540 });
    await opening;

    src.dispose();
    // a transferred ImageBitmap the worker sent before it got the dispose: still queued on the main thread
    const closeQueued = vi.fn();
    fw.emit({ type: "frame", us: 120_000, bitmap: { width: 3840, height: 2160, close: closeQueued } as unknown as ImageBitmap });
    expect(closeQueued).toHaveBeenCalledOnce();
    expect(fw.isTerminated()).toBe(false);
    fw.emit({ type: "disposed" });
    expect(fw.isTerminated()).toBe(true);
  });

  it("terminates a worker that never acknowledges the dispose after a short wait", async () => {
    vi.useFakeTimers();
    try {
      const fw = fakeWorker();
      const host: import("./frames").FrameHost = { keep: () => null, maxSide: () => 960, changed: () => {} };
      const src = new FrameSource("http://localhost/api/library/media/f/play", host, { createWorker: () => fw.w });
      const opening = src.open();
      fw.emit({ type: "ready", fps: 25, turn: 0, kw: 960, kh: 540 });
      await opening;

      src.dispose();
      expect(fw.isTerminated()).toBe(false);
      vi.advanceTimersByTime(500);
      expect(fw.isTerminated()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
