// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 11-19: photos indexed in place under Upload none came in grey: a picture the window couldn't decode (HEIC) was listed
// with no thumbnail, silently. Now the Mac makes it (importThumb), and photos already in get theirs (repairPictures).
const h = vi.hoisted(() => ({ thumb: vi.fn(), index: vi.fn(), decodes: true }));
vi.mock("@/lib/thisMac", async (orig) => ({
  ...(await orig<typeof import("@/lib/thisMac")>()),
  importThumb: h.thumb,
  importIndex: h.index,
  thisMacBridge: () => ({ postMessage: async () => ({ device: "dev_tiny" }) }),
}));
const { readIndex, repairPictures, thumbOf } = await import("./onMac");

class FakeImage {
  src = "";
  naturalWidth = 4032;
  naturalHeight = 3024;
  decode() {
    return h.decodes ? Promise.resolve() : Promise.reject(new Error("EncodingError"));
  }
}
beforeEach(() => {
  h.thumb.mockReset();
  h.index.mockReset().mockResolvedValue(null);
  h.decodes = true;
  vi.stubGlobal("Image", FakeImage);
  vi.stubGlobal("createImageBitmap", undefined);
  // a canvas that draws and hands back a small JPEG
  HTMLCanvasElement.prototype.getContext = (() => ({ drawImage() {}, fillRect() {} })) as never;
  HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback) {
    cb(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: "image/jpeg" }));
  };
});
afterEach(() => vi.unstubAllGlobals());

describe("a photo's picture, indexed in place", () => {
  it("a JPG the window decodes gets its thumbnail here", async () => {
    const r = await readIndex(new File(["x"], "IMG_0002.JPG", { type: "image/jpeg" }), undefined, "/Volumes/Tiny/IMG_0002.JPG");
    expect(r).toMatchObject({ width: 4032, height: 3024 });
    expect(r.thumb).toBeTruthy();
    expect(h.thumb).not.toHaveBeenCalled();
  });

  it("a HEIC the window can't decode gets its picture from this Mac; with no path, none (and no error)", async () => {
    h.decodes = false;
    h.thumb.mockResolvedValue({ thumb: "/9j/4A==", width: 3024, height: 4032 });
    const heic = new File(["x"], "IMG_0001.HEIC", { type: "image/heic" });
    expect(await readIndex(heic, undefined, "/Volumes/Tiny/IMG_0001.HEIC")).toEqual({ width: 3024, height: 4032, thumb: "/9j/4A==", frames: [] });
    expect(h.thumb).toHaveBeenCalledWith("/Volumes/Tiny/IMG_0001.HEIC");
    expect(await readIndex(heic)).toEqual({ frames: [] });
  });
});

// 12-08: two 37-minute recordings sent from a chat to the Media Library waited 48 and 104 minutes: the page's video
// decode stood still while the window was behind other apps, and each went on only once the window came back.
describe("a video's index, read in place", () => {
  it("is read by the Mac app where the file's place is known, with no decode in the page", async () => {
    const made = { duration: 2249, width: 1920, height: 1080, thumb: "/9j/4A==", sprite: "/9j/4A==", frames: ["/9j/4A=="] };
    h.index.mockResolvedValue(made);
    const el = vi.spyOn(document, "createElement");
    expect(await readIndex({ url: "ctlocal://media/x", name: "review.mp4", size: 9, quick: "" }, undefined, "/Volumes/Tiny/review.mp4")).toEqual(made);
    expect(h.index).toHaveBeenCalledWith("/Volumes/Tiny/review.mp4");
    expect(el).not.toHaveBeenCalled();
    el.mockRestore();
  });
});

describe("repairPictures", () => {
  it("fills the library's photos with no picture from this Mac, and counts them", async () => {
    const puts: string[] = [];
    // as the server: a photo that got its picture leaves the list
    const listed = [{ versionId: "v1", path: "/Volumes/Tiny/a.HEIC" }, { versionId: "v2", path: "/Volumes/Tiny/gone.HEIC" }];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("/no-picture?device=dev_tiny"))
        return new Response(JSON.stringify({ versions: listed.filter((v) => !puts.some((p) => p.includes(`/${v.versionId}/`))) }));
      if (init?.method === "PUT") puts.push(url);
      return new Response("{}");
    });
    // HEIC: the window can't decode it, the Mac makes it
    h.decodes = false;
    h.thumb.mockImplementation(async (p: string) => (p.endsWith("a.HEIC") ? { thumb: "/9j/4A==", width: 1, height: 1 } : null));
    expect(await repairPictures("lib_tiny")).toBe(1);
    expect(puts).toEqual(["/api/library/lib_tiny/versions/v1/thumb"]);
  });
});

describe("thumbOf", () => {
  it("returns a data URL for decodable images, falls back to macOS importThumb for HEIC/RAW, and returns null for audio/docs", async () => {
    const jpg = await thumbOf(new File(["x"], "photo.jpg", { type: "image/jpeg" }), "/Volumes/Tiny/photo.jpg");
    expect(jpg).toMatch(/^data:image\/jpeg;base64,/);
    expect(h.thumb).not.toHaveBeenCalled();

    h.decodes = false;
    h.thumb.mockResolvedValue({ thumb: "/9j/HEIC==", width: 3024, height: 4032 });
    const heic = await thumbOf(new File(["x"], "IMG_0001.HEIC", { type: "image/heic" }), "/Volumes/Tiny/IMG_0001.HEIC");
    expect(heic).toBe("data:image/jpeg;base64,/9j/HEIC==");
    expect(h.thumb).toHaveBeenCalledWith("/Volumes/Tiny/IMG_0001.HEIC", 320);

    expect(await thumbOf(new File(["x"], "voice.wav", { type: "audio/wav" }))).toBeNull();
    expect(await thumbOf(new File(["x"], "notes.srt", { type: "text/plain" }))).toBeNull();
  });
});

describe("readIndex progress", () => {
  it("reports real monotonic progress and thumb data URL for photos and videos", async () => {
    const imgSteps: Array<[number, string | undefined]> = [];
    await readIndex(new File(["x"], "photo.jpg", { type: "image/jpeg" }), undefined, undefined, (f, t) => imgSteps.push([f, t]));
    expect(imgSteps).toHaveLength(1);
    expect(imgSteps[0]![0]).toBeGreaterThan(0);
    expect(imgSteps[0]![1]).toMatch(/^data:image\/jpeg;base64,/);

    // Mock video element events so readIndex steps through thumb + 20 sprite frames + 4 AI stills
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag !== "video") return origCreate(tag);
      const listeners = new Map<string, Set<EventListener>>();
      let time = 0;
      const v = {
        muted: false,
        preload: "",
        readyState: 4,
        duration: 10,
        videoWidth: 1920,
        videoHeight: 1080,
        addEventListener(type: string, fn: EventListener) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener(type: string, fn: EventListener) {
          listeners.get(type)?.delete(fn);
        },
        set src(_val: string) {
          queueMicrotask(() => {
            for (const fn of [...(listeners.get("loadedmetadata") ?? [])]) fn(new Event("loadedmetadata"));
          });
        },
        get currentTime() {
          return time;
        },
        set currentTime(val: number) {
          time = val;
          queueMicrotask(() => {
            for (const fn of [...(listeners.get("seeked") ?? [])]) fn(new Event("seeked"));
          });
        },
        removeAttribute() {},
        load() {},
      };
      return v as unknown as HTMLElement;
    }) as typeof document.createElement);

    const videoSteps: Array<[number, string | undefined]> = [];
    const res = await readIndex(new File(["x"], "clip.mp4", { type: "video/mp4" }), undefined, undefined, (f, t) => videoSteps.push([f, t]));
    vi.restoreAllMocks();
    expect(res.thumb).toBeTruthy();
    expect(res.frames).toHaveLength(4);
    expect(videoSteps).toHaveLength(25);
    expect(videoSteps[0]![1]).toMatch(/^data:image\/jpeg;base64,/);
    for (let i = 1; i < videoSteps.length; i++) {
      expect(videoSteps[i]![0]).toBeGreaterThan(videoSteps[i - 1]![0]);
    }
    expect(videoSteps[0]![0]).toBeCloseTo(1 / 26, 3);
    expect(videoSteps.at(-1)![0]).toBeCloseTo(25 / 26, 3);
  });
});
