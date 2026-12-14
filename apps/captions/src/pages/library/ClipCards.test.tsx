// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SPRITE_FRAMES, type AssetCard } from "@contracts/library";
import { renderToStaticMarkup } from "react-dom/server";
import { clearDropPreviews, setDropPreview } from "@/lib/drop-thumbs";
import { AssetRow, AssetTile, cardTransferState, fileLine, intoColumns, masonryColumns } from "./ClipCards";
import { GalleryGrid, GalleryTile } from "./Gallery";
import { NEAR_KEEP } from "./Near";

// A mouse across a video card's picture shows the clip there from its strip of frames; leaving shows the picture again.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// a strip "loads" at once in its frame shape: 16:9, 9:16 for a URL with "tall", never for one with "slow"
class FakeImage {
  onload: (() => void) | null = null;
  naturalWidth = 0;
  naturalHeight = 0;
  set src(url: string) {
    if (url.includes("slow")) return;
    const [w, h] = url.includes("tall") ? [9, 16] : [16, 9];
    [this.naturalWidth, this.naturalHeight] = [w * 10 * SPRITE_FRAMES, h * 10];
    this.onload?.();
  }
}
Object.assign(globalThis, { Image: FakeImage, IntersectionObserver: undefined });
const x = (el: HTMLElement) => parseFloat(el.style.backgroundPosition);

const card: AssetCard = {
  id: "a1", libraryId: "lib", kind: "video", title: "Beach run", versionId: "v1", versionN: 1, durationS: 40,
  thumbUrl: "/api/library/media/v1/thumb", spriteUrl: "/api/library/media/v1/sprite", tags: [], aiTags: [], state: "ready",
};

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const picture = () => host.querySelector("button > div") as HTMLDivElement;
const scrub = () => host.querySelector<HTMLDivElement>("[data-scrub]");
const point = (type: string, clientX: number, pointerType = "mouse") =>
  act(() => {
    picture().dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerType, relatedTarget: type === "pointerout" ? document.body : null }));
  });

function show(a: AssetCard) {
  act(() => root.render(<AssetTile asset={a} onOpen={() => {}} />));
  picture().getBoundingClientRect = () => ({ left: 100, width: 200, top: 0, height: 112, right: 300, bottom: 112, x: 100, y: 0, toJSON() {} });
  act(() => void picture().dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" })));
}

describe("a card's hover scrub", () => {
  it("skips strips when scrolling under the pointer or swiping past a clip", () => {
    const load = vi.spyOn(FakeImage.prototype, "src", "set");
    try {
      show({ ...card, spriteUrl: "/api/library/media/scroll/sprite" });
      point("pointermove", 125, "touch");
      expect(load).not.toHaveBeenCalled();
      point("pointermove", 125);
      point("pointermove", 150);
      expect(load).toHaveBeenCalledTimes(1);
      expect(scrub()).toBeTruthy();
    } finally {
      load.mockRestore();
    }
  });

  it("shows the frame under the pointer from the one strip, and the thumbnail again on leaving", () => {
    show(card);
    expect(scrub()).toBeNull();
    point("pointermove", 250); // three quarters across
    expect(scrub()!.style.backgroundImage).toContain("/api/library/media/v1/sprite");
    expect(x(scrub()!)).toBeCloseTo((15 / (SPRITE_FRAMES - 1)) * 100);
    expect(scrub()!.style.backgroundSize).toBe("auto 100%");
    point("pointermove", 100);
    expect(x(scrub()!)).toBeCloseTo(0);
    point("pointerout", 400);
    expect(scrub()).toBeNull();
    expect(host.querySelector("img")!.getAttribute("src")).toBe(card.thumbUrl);
  });

  it("an upright clip's strip in a Gallery tile, with no hover text over its frames", () => {
    const tall = { ...card, width: 1080, height: 1920, spriteUrl: "/api/library/media/v1/sprite?tall" };
    act(() => root.render(<GalleryTile asset={tall} onOpen={() => {}} ownShape={false} />));
    const tile = host.querySelector("button")!;
    expect(tile.hasAttribute("title")).toBe(false);
    tile.getBoundingClientRect = () => ({ left: 0, width: 150, top: 0, height: 200, right: 150, bottom: 200, x: 0, y: 0, toJSON() {} });
    act(() => void tile.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" })));
    act(() => void tile.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 0, pointerType: "mouse" })));
    expect(scrub()!.style.backgroundSize).toBe(`${SPRITE_FRAMES * 100}% auto`);
  });
});

describe("photo columns", () => {
  it("each photo to the shortest column; a page that comes in after never moves what is shown", () => {
    const tall = (h: number) => h;
    const first = intoColumns([2, 1, 1, 1], 3, tall);
    expect(first).toEqual([[2], [1, 1], [1]]);
    const more = intoColumns([2, 1, 1, 1, 0.5, 0.5], 3, tall);
    expect(more.map((c, i) => c.slice(0, first[i]!.length))).toEqual(first);
  });
});

describe("a card's line about its file", () => {
  const at = (c: Partial<AssetCard>) => ({ ...card, state: "ready", ...c }) as AssetCard;
  it("says the place word, and never missing for a file nobody has looked for", () => {
    expect(fileLine(at({ state: "missing", placeWord: { word: "unchecked" } }))).toBe("Not checked yet");
    expect(fileLine(at({ placeWord: { word: "unchecked" } }))).toBeNull();
    expect(fileLine(at({ placeWord: { word: "disk_away", disk: "Tiny Drive" } }))).toBe("Tiny Drive isn't connected");
    expect(fileLine(at({ placeWord: { word: "missing", computer: "Tiny Studio Mac" } }))).toBe("Missing on Tiny Studio Mac");
    expect(fileLine(at({ placeWord: { word: "here" } }))).toBeNull();
    expect(fileLine(at({ state: "missing" }))).toBe("File not found"); // a server without place rows
  });

  it("marks a clip on this computer from its place word", () => {
    expect(renderToStaticMarkup(<AssetRow asset={at({ placeWord: { word: "here" } })} onOpen={() => {}} />)).toContain('aria-label="On this computer"');
    expect(renderToStaticMarkup(<AssetRow asset={at({ placeWord: { word: "folder_not_found" } })} onOpen={() => {}} />)).toContain("Folder not found, re-point?");
  });
});

describe("playback time in the gallery, grid and list", () => {
  it.each([
    { kind: "image", durationS: 0.04, expected: null },
    { kind: "image", durationS: 40, expected: null },
    { kind: "doc", durationS: 40, expected: null },
    { kind: "video", durationS: 40, expected: "0:40" },
    { kind: "audio", durationS: 74, expected: "1:14" },
    { kind: "video", durationS: undefined, expected: null },
  ] as const)("shows $expected for $kind with duration $durationS", ({ kind, durationS, expected }) => {
    const props = { asset: { ...card, kind, durationS }, onOpen: () => {} };
    for (const view of [<GalleryTile {...props} ownShape />, <AssetTile {...props} />, <AssetRow {...props} />]) {
      act(() => root.render(view));
      expect(host.textContent?.match(/\d+:\d\d/)?.[0] ?? null).toBe(expected);
    }
  });
});

describe("a photo with no picture", () => {
  const photo: AssetCard = { ...card, kind: "image", title: "Cartwheel.heic", durationS: undefined, thumbUrl: undefined, spriteUrl: undefined };
  it("starts the leading pictures without measuring every slot and keeps a bounded set on a quick scroll back", () => {
    let notify!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    const slots: Element[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: typeof notify) { notify = callback; }
      observe(el: Element) { slots.push(el); }
      unobserve() {}
      disconnect() {}
    });
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    try {
      const total = NEAR_KEEP + 20;
      const assets = Array.from({ length: total }, (_, i) => ({ ...card, id: String(i), versionId: `v${i}`, thumbUrl: `/api/library/media/v${i}/thumb` }));
      act(() => root.render(<GalleryGrid assets={assets} tile={(a) => <GalleryTile asset={a} ownShape={false} onOpen={() => {}} />} />));
      expect(measure).not.toHaveBeenCalled();
      expect(slots[0]!.querySelector("img")).toBeTruthy();
      expect(slots.at(-1)!.querySelector("img")).toBeNull();
      const pass = (targets: Element[], isIntersecting: boolean) =>
        act(() => notify(targets.map((target) => ({ target, isIntersecting, boundingClientRect: new DOMRect(0, 0, 150, 200) }))));
      pass(slots, true);
      const last = slots.at(-1)!;
      const img = last.querySelector("img")!;
      img.dispatchEvent(new Event("load"));
      // A short scroll past 100 tiles keeps them mounted so scrolling back up never reloads.
      pass(slots.slice(0, 100), false);
      expect(slots[0]!.querySelector("img")).not.toBeNull();
      // Scrolling past NEAR_KEEP tiles still releases the oldest ones to bound memory.
      pass(slots.slice(100), false);
      expect(slots[0]!.querySelector("img")).toBeNull();
      pass([last], true);
      expect(last.querySelector("img")).toBe(img);
      expect(img.hasAttribute("data-in")).toBe(true);
    } finally {
      measure.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("defers mounting tiles flown past during a fast scroll and mounts only the tiles that remain in view on settle", () => {
    vi.useFakeTimers();
    let now = 1000;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    let notify!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    const slots: Element[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: typeof notify) { notify = callback; }
      observe(el: Element) { slots.push(el); }
      unobserve() {}
      disconnect() {}
    });
    try {
      const assets = Array.from({ length: 80 }, (_, i) => ({ ...card, id: String(i), versionId: `v${i}`, thumbUrl: `/api/library/media/v${i}/thumb` }));
      act(() => root.render(<GalleryGrid assets={assets} tile={(a) => <GalleryTile asset={a} ownShape={false} onOpen={() => {}} />} />));
      // Simulate a fast flick (> 3.5 px/ms): 0 -> 1000px in 50ms.
      Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
      window.dispatchEvent(new Event("scroll"));
      now += 50;
      Object.defineProperty(window, "scrollY", { value: 1000, configurable: true });
      window.dispatchEvent(new Event("scroll"));

      const mid = slots[60]!;
      const rest = slots[75]!;
      const pass = (targets: Element[], isIntersecting: boolean) =>
        act(() => notify(targets.map((target) => ({ target, isIntersecting, boundingClientRect: new DOMRect(0, 0, 150, 200) }))));

      // Both enter during fast scroll: neither mounts immediately.
      pass([mid, rest], true);
      expect(mid.querySelector("img")).toBeNull();
      expect(rest.querySelector("img")).toBeNull();
      // User keeps scrolling past `mid` before settling: `mid` exits.
      pass([mid], false);
      // Scroll settles after 80ms: only `rest` mounts; flown-past `mid` never mounted or fetched.
      act(() => { vi.advanceTimersByTime(100); });
      expect(mid.querySelector("img")).toBeNull();
      expect(rest.querySelector("img")).not.toBeNull();
    } finally {
      perfSpy.mockRestore();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("renders animated tail placeholders directly inside the mosaic grid and photo masonry columns when more pages exist", () => {
    const mixed: AssetCard[] = [
      { ...card, id: "tall-1", versionId: "v1", width: 1080, height: 1920 },
      { ...card, id: "wide-1", versionId: "v2", width: 1920, height: 1080 },
    ];
    act(() => root.render(<GalleryGrid assets={mixed} more tile={(a, ownShape) => <GalleryTile asset={a} ownShape={ownShape} onOpen={() => {}} />} />));
    const grid = host.firstElementChild!;
    const tail = [...grid.querySelectorAll("[data-gallery-placeholder]")];
    expect(tail.length).toBeGreaterThan(0);
    // Tail placeholders live inside the same grid as the loaded tiles and mirror both tall and wide spans.
    expect(tail.every((el) => el.parentElement === grid && el.className.includes("thumb-fill"))).toBe(true);
    expect(tail.some((el) => el.className.includes("col-span-2"))).toBe(true);
    expect(tail.some((el) => el.className.includes("aspect-[3/4]"))).toBe(true);

    // Photos-only view appends placeholders inside each PhotoMasonry column using real photo aspect ratios.
    const photos: AssetCard[] = [
      { ...photo, id: "p1", versionId: "vp1", width: 1200, height: 800, thumbUrl: "/t/p1" },
      { ...photo, id: "p2", versionId: "vp2", width: 800, height: 1200, thumbUrl: "/t/p2" },
    ];
    act(() => root.render(<GalleryGrid assets={photos} more tile={(a, ownShape) => <GalleryTile asset={a} ownShape={ownShape} onOpen={() => {}} />} />));
    const photoTail = [...host.querySelectorAll("[data-gallery-placeholder]")] as HTMLElement[];
    expect(photoTail.length).toBeGreaterThan(0);
    expect(photoTail.every((el) => el.className.includes("thumb-fill") && !!el.style.aspectRatio)).toBe(true);
  });

  it("reserves the exact gallery shape after unmounting a distant photo and on its return", () => {
    let notify!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: typeof notify) { notify = callback; }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    try {
      const asset = { ...photo, width: 640, height: 960, thumbUrl: "/api/library/media/v1/thumb" };
      act(() => root.render(<GalleryGrid assets={[asset]} tile={(a, ownShape) => <GalleryTile asset={a} ownShape={ownShape} onOpen={() => {}} />} />));
      const tile = host.querySelector("button")!;
      const slot = tile.parentElement!;
      expect(slot.style.aspectRatio).toBe(tile.style.aspectRatio);
      expect(slot.style.aspectRatio).toBeTruthy();
      act(() => notify([{ target: slot, isIntersecting: false }]));
      expect(slot.querySelector("img")).toBeNull();
      expect(slot.style.aspectRatio).toBe(tile.style.aspectRatio);
      expect(slot.style.height).toBe("");
      act(() => notify([{ target: slot, isIntersecting: true }]));
      expect(slot.querySelector("img")).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows the fill again for a new version and keeps a failed picture out of view", () => {
    show({ ...photo, thumbUrl: "/api/library/media/v1/thumb?v=1" });
    const first = host.querySelector("img")!;
    first.dispatchEvent(new Event("load"));
    expect(first.hasAttribute("data-in")).toBe(true);
    show({ ...photo, thumbUrl: "/api/library/media/v1/thumb?v=2" });
    const second = host.querySelector("img")!;
    expect(second.hasAttribute("data-in")).toBe(false);
    expect(second.nextElementSibling?.getAttribute("aria-hidden")).toBe("true");
    act(() => void second.dispatchEvent(new Event("error")));
    expect(second.hasAttribute("data-in")).toBe(false);
    expect(second.nextElementSibling?.querySelector("svg")).toBeTruthy();
  });

  it("tries the server thumbnail once when a Mac cache read fails", () => {
    const url = "/api/library/media/v1/thumb";
    document.documentElement.dataset.macLocalThumbs = "1";
    try {
      show({ ...photo, thumbUrl: url });
      const img = host.querySelector("img")!;
      expect(img.src).toMatch(/^ctlocal:\/\/thumb\//);
      img.dispatchEvent(new Event("error"));
      expect(img.getAttribute("src")).toBe(url);
      img.dispatchEvent(new Event("load"));
      expect(img.hasAttribute("data-in")).toBe(true);
    } finally {
      delete document.documentElement.dataset.macLocalThumbs;
    }
  });
  it("says No picture yet, once, on a photo that is in; nothing while it is being prepared or once it has one", () => {
    show(photo);
    expect(host.textContent?.match(/No picture yet/g)).toHaveLength(1);
    show({ ...photo, state: "processing" });
    expect(host.textContent).not.toContain("No picture yet");
    show({ ...photo, thumbUrl: "/api/library/media/v1/thumb" });
    expect(host.textContent).not.toContain("No picture yet");
    show({ ...card, thumbUrl: undefined });
    expect(host.textContent).not.toContain("No picture yet");
  });
});

describe("masonryColumns", () => {
  it("fits columns of the slider's size, never fewer than two", () => {
    expect(masonryColumns(1200, 100)).toBe(10);
    expect(masonryColumns(1200, 400)).toBe(2);
    expect(masonryColumns(300, 400)).toBe(2);
  });

  it("uses measured column width for gallery-compact so narrow 2-column grids wider than 130px keep tags", () => {
    const clientWidthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 300 });
    try {
      const photos: AssetCard[] = [
        { ...card, kind: "image", id: "m1", versionId: "vm1", width: 800, height: 1000, thumbUrl: "/t/m1" },
        { ...card, kind: "image", id: "m2", versionId: "vm2", width: 800, height: 1000, thumbUrl: "/t/m2" },
      ];
      // size=220 -> GalleryGrid passes size=99 (<= 130) to PhotoMasonry; at 300px wide, 2 columns are 144px (> 130px).
      act(() => root.render(<GalleryGrid assets={photos} size={220} tile={(a, ownShape) => <GalleryTile asset={a} ownShape={ownShape} onOpen={() => {}} />} />));
      expect(host.querySelector(".gallery-compact")).toBeNull();
    } finally {
      if (clientWidthDesc) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidthDesc);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    }
  });
});

describe("drop thumbnail handoff and queued/uploading visual states", () => {
  afterEach(() => {
    act(() => clearDropPreviews());
  });

  const dropped: AssetCard = {
    ...card,
    id: "drop_1",
    thumbUrl: undefined,
    spriteUrl: undefined,
    width: undefined,
    height: undefined,
    durationS: undefined,
    state: "processing",
  };

  it("carries the local thumbnail and landscape shape onto GalleryTile, AssetTile, and AssetRow until thumbUrl arrives", () => {
    act(() => root.render(<GalleryTile asset={{ ...dropped, preparing: { step: "send", running: false } }} onOpen={() => {}} ownShape={false} />));
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector('[data-transfer="queued"]')?.textContent).toBe("Queued");
    // thumbnail and aspect arrive via drop-thumbs AFTER assetId was handed off (e.g. fast sendLater)
    act(() => {
      setDropPreview(dropped.versionId, { thumb: "data:image/jpeg;base64,LOCAL", aspect: 16 / 9 });
    });
    const img = host.querySelector("img");
    expect(img?.getAttribute("src")).toBe("data:image/jpeg;base64,LOCAL");
    expect(img?.className).toContain("grayscale");
    expect(host.querySelector("button")?.className).toContain("aspect-[3/2]");

    // A second version has its own picture and dimensions, even while its thumbnail is pending.
    act(() => root.render(<GalleryTile asset={{ ...dropped, versionId: "blurred" }} onOpen={() => {}} ownShape={false} />));
    expect(host.querySelector("img")).toBeNull();

    // once the server's real thumbUrl arrives, it replaces the local preview
    act(() => root.render(<GalleryTile asset={{ ...dropped, thumbUrl: "/api/library/media/v1/thumb", state: "ready" }} onOpen={() => {}} ownShape={false} />));
    expect(host.querySelector("img")?.getAttribute("src")).toBe("/api/library/media/v1/thumb");
    expect(host.querySelector("[data-transfer]")).toBeNull();

    // AssetTile and AssetRow pick up the same cached drop thumbnail even after a new batch clears the queue
    setDropPreview("v2", { thumb: "data:image/jpeg;base64,CACHED" });
    const uploading: AssetCard = { ...dropped, id: "drop_2", versionId: "v2", preparing: { step: "send", running: true } };
    act(() => root.render(<AssetTile asset={uploading} onOpen={() => {}} />));
    expect(host.querySelector("img")?.getAttribute("src")).toBe("data:image/jpeg;base64,CACHED");
    expect(host.querySelector('[data-transfer="uploading"]')?.textContent).toBe("Uploading");
    expect(host.innerHTML).toContain("processing-progress-shimmer");
    expect(host.innerHTML).toContain("ring-violet-500");

    const rowHtml = renderToStaticMarkup(<AssetRow asset={uploading} onOpen={() => {}} />);
    expect(rowHtml).toContain("data:image/jpeg;base64,CACHED");
    expect(rowHtml).toContain("Uploading");
  });

  it("keeps the footer upload stage visible on AssetTile when a file notice hides the corner overlay", () => {
    const noticeAndUpload: AssetCard = {
      ...dropped,
      id: "drop_notice",
      thumbUrl: "/api/library/media/v1/thumb",
      placeWord: { word: "disk_away", disk: "SDCard" },
      preparing: { step: "send", running: true },
    };
    act(() => root.render(<AssetTile asset={noticeAndUpload} onOpen={() => {}} />));
    expect(host.querySelector("[data-transfer]")).toBeNull();
    expect(host.textContent).toContain("Uploading");
  });

  it("classifies queued, uploading, preparing, and clean ready states distinctly", () => {
    expect(cardTransferState({ state: "processing", preparing: { step: "send", running: false } })).toEqual({ kind: "queued", label: "Queued" });
    expect(cardTransferState({ state: "processing", preparing: { step: "send", running: true } })).toEqual({ kind: "uploading", label: "Uploading" });
    expect(cardTransferState({ state: "processing", preparing: { step: "probe", running: false } })).toEqual({ kind: "queued", label: "Queued" });
    expect(cardTransferState({ state: "processing" })).toEqual({ kind: "preparing", label: "Preparing" });
    expect(cardTransferState({ state: "processing", thumbUrl: "/t.jpg" })).toBeNull();
    expect(cardTransferState({ state: "ready", thumbUrl: "/t.jpg" })).toBeNull();
    expect(cardTransferState({ state: "failed", preparing: { step: "send", running: true } })).toBeNull();
  });
});
