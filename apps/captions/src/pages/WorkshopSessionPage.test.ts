// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { preloadSessionMedia, sessionPreloadItems } from "./WorkshopSessionPage";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("WorkshopSessionPage media preloader", () => {
  it("builds preload items for image slides and video poster + metadata URLs, skipping empty slides", () => {
    const items = sessionPreloadItems([
      {
        id: "post-1",
        slides: [
          { index: 0, kind: "image", bytes: 4200, mime: "image/jpeg" },
          { index: 1, kind: "video", bytes: 80000, mime: "video/mp4" },
          { index: 2, kind: "video", bytes: 0, mime: "video/mp4" },
        ] as never,
      },
    ]);

    expect(items).toEqual([
      { kind: "image", url: "/api/instagram/post-1/media/0" },
      { kind: "video", poster: "/api/instagram/post-1/thumb/1", url: "/api/instagram/post-1/media/1" },
    ]);
  });

  it("warms images and video poster thumbnails first, then video metadata with preload='metadata' (never full streams)", async () => {
    const imageStarts: string[] = [];
    const images: Array<{ src: string; onload?: () => void; onerror?: () => void }> = [];
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src() {
        return this._src;
      }
      set src(v: string) {
        this._src = v;
        if (v) imageStarts.push(v);
      }
      constructor() {
        images.push(this as never);
      }
    }
    vi.stubGlobal("Image", FakeImage);

    const createdVideos: HTMLVideoElement[] = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string, opts?: ElementCreationOptions) => {
      const el = origCreate(tag, opts);
      if (tag === "video") {
        const v = el as HTMLVideoElement;
        vi.spyOn(v, "play");
        vi.spyOn(v, "load").mockImplementation(() => {});
        createdVideos.push(v);
      }
      return el;
    }) as typeof document.createElement);

    const cancel = preloadSessionMedia([
      { kind: "image", url: "/api/instagram/p1/media/0" },
      { kind: "video", poster: "/api/instagram/p1/thumb/1", url: "/api/instagram/p1/media/1" },
    ]);

    // Step 1: image slide starts first; no video element created yet
    expect(imageStarts).toEqual(["/api/instagram/p1/media/0"]);
    expect(createdVideos).toHaveLength(0);

    // Finish image slide -> video poster thumbnail warms next
    images[0]!.onload?.();
    await flush();
    expect(imageStarts).toEqual(["/api/instagram/p1/media/0", "/api/instagram/p1/thumb/1"]);
    expect(createdVideos).toHaveLength(0);

    // Finish video poster -> lightweight video metadata preload starts
    images[1]!.onload?.();
    await flush();
    expect(createdVideos).toHaveLength(1);
    const v = createdVideos[0]!;
    expect(v.preload).toBe("metadata");
    expect(v.muted).toBe(true);
    expect(v.getAttribute("src") || v.src).toContain("/api/instagram/p1/media/1");
    expect(v.play).not.toHaveBeenCalled();

    // loadedmetadata finishes and releases the element src
    v.dispatchEvent(new Event("loadedmetadata"));
    await flush();
    expect(v.getAttribute("src")).toBeNull();
    expect(v.load).toHaveBeenCalled();
    cancel();
  });

  it("cancels in-flight video metadata preload and stops remaining items cleanly", async () => {
    class InstantImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(v: string) {
        if (v) queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", InstantImage);

    const createdVideos: HTMLVideoElement[] = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string, opts?: ElementCreationOptions) => {
      const el = origCreate(tag, opts);
      if (tag === "video") {
        vi.spyOn(el as HTMLVideoElement, "load").mockImplementation(() => {});
        createdVideos.push(el as HTMLVideoElement);
      }
      return el;
    }) as typeof document.createElement);

    const cancel = preloadSessionMedia([
      { kind: "video", poster: "/api/instagram/p1/thumb/0", url: "/api/instagram/p1/media/0" },
      { kind: "video", poster: "/api/instagram/p2/thumb/0", url: "/api/instagram/p2/media/0" },
    ]);

    await flush();
    expect(createdVideos).toHaveLength(1);
    cancel();
    await flush();
    expect(createdVideos[0]!.getAttribute("src")).toBeNull();
    // Second video was never started after cancel
    expect(createdVideos).toHaveLength(1);
  });
});
