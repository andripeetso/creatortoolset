// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { thumbAt } from "./thumbs";

describe("thumbAt", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("captures immediately at sec = 0 without waiting for a seeked event that WebKit never fires", async () => {
    const fakeBitmap = { width: 78, height: 44, close: vi.fn() } as unknown as ImageBitmap;
    const createImageBitmapMock = vi.fn(async () => fakeBitmap);
    vi.stubGlobal("createImageBitmap", createImageBitmapMock);

    let seeks = 0;
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      const el = realCreate(tag) as HTMLVideoElement;
      if (tag === "video") {
        let time = 0;
        let seeking = false;
        Object.defineProperty(el, "readyState", { get: () => 2, configurable: true });
        Object.defineProperty(el, "duration", { get: () => 12, configurable: true });
        Object.defineProperty(el, "videoWidth", { get: () => 1920, configurable: true });
        Object.defineProperty(el, "seeking", { get: () => seeking, configurable: true });
        Object.defineProperty(el, "currentTime", {
          get: () => time,
          set: (v: number) => {
            // Mimic Safari/WKWebView: setting currentTime to its current value fires no "seeked" event.
            if (v === time) return;
            seeks++;
            seeking = true;
            time = v;
            queueMicrotask(() => {
              seeking = false;
              el.dispatchEvent(new Event("seeked"));
            });
          },
          configurable: true,
        });
        el.load = vi.fn();
      }
      return el;
    }) as typeof document.createElement);

    // First tile at sec = 0 must succeed immediately with zero seeks
    const img0 = await thumbAt("ctlocal://media/test-zero.mp4", 0, 44);
    expect(img0).toBe(fakeBitmap);
    expect(seeks).toBe(0);

    // Seeking to a later second still triggers one seek and resolves on "seeked"
    const img4 = await thumbAt("ctlocal://media/test-zero.mp4", 4, 44);
    expect(img4).toBe(fakeBitmap);
    expect(seeks).toBe(1);
  });
});
