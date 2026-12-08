// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewVersion } from "@/lib/review";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const playFromCalls = vi.hoisted(() => [] as Array<{ url: string; file: unknown; opts?: unknown }>);
vi.mock("@/lib/play-here", () => ({
  useReviewPlay: (url: string, file?: unknown, opts?: unknown) => {
    playFromCalls.push({ url, file, opts });
    return { src: url, onError: () => {}, local: false, upgraded: false };
  },
}));

const { ReviewCompare } = await import("./ReviewCompare");

const v1 = {
  n: 1,
  name: "V1",
  duration: 10,
  fps: 25,
  width: 1080,
  height: 1920,
  status: "ready" as const,
  progress: 100,
  bytes: 1000,
  createdAt: 0,
  local: "/Users/alice/v1.mp4",
  localDeviceId: "mac-a",
} as ReviewVersion;

const v2 = {
  ...v1,
  n: 2,
  name: "V2",
  local: "/Users/bob/v2.mp4",
  localDeviceId: "mac-b",
} as ReviewVersion;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  playFromCalls.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  delete document.documentElement.dataset.macDevice;
  vi.restoreAllMocks();
});

describe("ReviewCompare", () => {
  it("runs requestAnimationFrame only while playing and cancels it on pause", async () => {
    let nextId = 1;
    const active = new Map<number, FrameRequestCallback>();
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++;
      active.set(id, cb);
      return id;
    });
    const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      active.delete(id);
    });

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <ReviewCompare versions={[v1, v2]} media={(n) => `/api/review/assets/a1/v/${n}/play`} n={2} start={0} onClose={() => {}} />
        </MemoryRouter>,
      );
    });
    // paused initially: zero rAF scheduled
    expect(rafSpy).not.toHaveBeenCalled();

    const videos = host!.querySelectorAll("video");
    await act(async () => {
      videos[0]!.dispatchEvent(new Event("play"));
    });
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(active.size).toBe(1);

    await act(async () => {
      videos[0]!.dispatchEvent(new Event("pause"));
    });
    expect(cafSpy).toHaveBeenCalled();
    expect(active.size).toBe(0);
  });

  it("only passes local file to useReviewPlay when localDeviceId matches this Mac", async () => {
    document.documentElement.dataset.macDevice = "mac-a";
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <ReviewCompare versions={[v1, v2]} media={(n) => `/api/review/assets/a1/v/${n}/play`} n={2} start={0} onClose={() => {}} />
        </MemoryRouter>,
      );
    });
    // Left is v1 (mac-a -> matches), right is v2 (mac-b -> skipped)
    expect(playFromCalls).toEqual([
      { url: "/api/review/assets/a1/v/1/play", file: { path: "/Users/alice/v1.mp4", bytes: 1000 }, opts: expect.objectContaining({ bytes: 1000, checkOnly: true }) },
      { url: "/api/review/assets/a1/v/2/play", file: undefined, opts: expect.objectContaining({ bytes: 1000, checkOnly: true }) },
    ]);
  });

  it("attaches window keydown listener once across re-renders", async () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <ReviewCompare versions={[v1, v2]} media={(n) => `/api/review/assets/a1/v/${n}/play`} n={2} start={0} onClose={() => {}} />
        </MemoryRouter>,
      );
    });
    const addsAfterMount = addSpy.mock.calls.filter(([t]) => String(t) === "keydown").length;
    const removesAfterMount = removeSpy.mock.calls.filter(([t]) => String(t) === "keydown").length;
    const wipeBtn = [...host!.querySelectorAll("button")].find((b) => b.textContent === "Wipe")!;
    await act(async () => wipeBtn.click());
    expect(addSpy.mock.calls.filter(([t]) => String(t) === "keydown").length).toBe(addsAfterMount);
    expect(removeSpy.mock.calls.filter(([t]) => String(t) === "keydown").length).toBe(removesAfterMount);
  });

  it("nudges follower playbackRate for moderate drift (40-400 ms) and hard-seeks only above 400 ms", async () => {
    const { syncFollower } = await import("./ReviewCompare");
    // Inside deadband (<= 40 ms): steady 1.0x, no seek
    expect(syncFollower(5.0, 4.97)).toEqual({ rate: 1 });
    expect(syncFollower(5.0, 5.03)).toEqual({ rate: 1 });
    // Follower behind by 150 ms: gently speeds up within (1.0, 1.05]
    const behind = syncFollower(5.0, 4.85);
    expect(behind.seek).toBeUndefined();
    expect(behind.rate).toBeGreaterThan(1);
    expect(behind.rate).toBeLessThanOrEqual(1.05);
    // Follower ahead by 150 ms: gently slows down within [0.95, 1.0)
    const ahead = syncFollower(5.0, 5.15);
    expect(ahead.seek).toBeUndefined();
    expect(ahead.rate).toBeLessThan(1);
    expect(ahead.rate).toBeGreaterThanOrEqual(0.95);
    // Large drift (> 400 ms): hard seek + reset rate to 1.0, never seeking past a shorter follower's duration
    expect(syncFollower(5.0, 4.4, 10.0)).toEqual({ rate: 1, seek: 5.0 });
    expect(syncFollower(12.0, 4.0, 10.0)).toEqual({ rate: 1 });
  });

  it("applies playbackRate nudging in the rAF sync loop and resets playbackRate on pause", async () => {
    let nextId = 1;
    const active = new Map<number, FrameRequestCallback>();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++;
      active.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      active.delete(id);
    });

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <ReviewCompare versions={[v1, v2]} media={(n) => `/api/review/assets/a1/v/${n}/play`} n={2} start={0} onClose={() => {}} />
        </MemoryRouter>,
      );
    });

    const [a, b] = Array.from(host!.querySelectorAll("video"));
    // Master is at 5.00 s, follower behind at 4.85 s (150 ms drift)
    a!.currentTime = 5.0;
    b!.currentTime = 4.85;
    b!.playbackRate = 1;

    await act(async () => {
      a!.dispatchEvent(new Event("play"));
    });
    const tick1 = [...active.values()][0]!;
    active.clear();
    await act(async () => tick1(16));
    // Follower was nudged via playbackRate, not hard-seeked
    expect(b!.currentTime).toBeCloseTo(4.85, 2);
    expect(b!.playbackRate).toBeGreaterThan(1);
    expect(b!.playbackRate).toBeLessThanOrEqual(1.05);

    // Once converged within 40 ms, rate returns to 1.0
    b!.currentTime = 4.99;
    const tick2 = [...active.values()][0]!;
    active.clear();
    await act(async () => tick2(32));
    expect(b!.playbackRate).toBe(1);

    // Large drift (> 400 ms) triggers a hard seek and resets rate to 1.0
    b!.currentTime = 4.0;
    const tick3 = [...active.values()][0]!;
    active.clear();
    await act(async () => tick3(48));
    expect(b!.currentTime).toBeCloseTo(5.0, 2);
    expect(b!.playbackRate).toBe(1);

    // Pause resets playbackRate to 1.0
    b!.playbackRate = 1.04;
    await act(async () => {
      a!.dispatchEvent(new Event("pause"));
    });
    expect(b!.playbackRate).toBe(1);
  });

  it("resumes a shorter ended follower video when seeking back within its duration while master is playing", async () => {
    let nextId = 1;
    const active = new Map<number, FrameRequestCallback>();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++;
      active.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      active.delete(id);
    });

    const longLeft = { ...v1, duration: 20 };
    const shortRight = { ...v2, duration: 10 };
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <ReviewCompare versions={[longLeft, shortRight]} media={(n) => `/api/review/assets/a1/v/${n}/play`} n={2} start={0} onClose={() => {}} />
        </MemoryRouter>,
      );
    });

    const [a, b] = Array.from(host!.querySelectorAll("video"));
    Object.defineProperty(a!, "duration", { configurable: true, value: 20 });
    Object.defineProperty(b!, "duration", { configurable: true, value: 10 });
    let aPaused = false;
    let bPaused = true; // shorter follower hit ended at 10s while master kept playing at 14s
    Object.defineProperty(a!, "paused", { configurable: true, get: () => aPaused });
    Object.defineProperty(b!, "paused", { configurable: true, get: () => bPaused });
    const bPlay = vi.spyOn(b!, "play").mockImplementation(async () => {
      bPaused = false;
    });

    await act(async () => {
      a!.dispatchEvent(new Event("loadedmetadata"));
      a!.currentTime = 14;
      b!.currentTime = 10;
      a!.dispatchEvent(new Event("play"));
    });

    const slider = host!.querySelector<HTMLInputElement>('input[aria-label="Seek"]')!;
    const setRange = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

    // Seeking to 15s (still past b.duration = 10s) leaves b paused
    await act(async () => {
      setRange.call(slider, "15");
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      slider.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(bPlay).not.toHaveBeenCalled();

    // Seeking back to 3s (< b.duration) immediately resumes follower playback
    await act(async () => {
      setRange.call(slider, "3");
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      slider.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(a!.currentTime).toBeCloseTo(3, 2);
    expect(b!.currentTime).toBeCloseTo(3, 2);
    expect(bPlay).toHaveBeenCalledTimes(1);

    // If an external seek moves master back into [0, b.duration) while b is paused, rAF tick also resumes b
    bPaused = true;
    a!.currentTime = 4;
    const tick = [...active.values()][0]!;
    await act(async () => tick(100));
    expect(bPlay).toHaveBeenCalledTimes(2);
    aPaused = true;
  });
});
