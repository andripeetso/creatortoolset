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
      { url: "/api/review/assets/a1/v/1/play", file: { path: "/Users/alice/v1.mp4", bytes: 1000 }, opts: { bytes: 1000, checkOnly: true } },
      { url: "/api/review/assets/a1/v/2/play", file: undefined, opts: { bytes: 1000, checkOnly: true } },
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
});
