// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetCard, AssetDetail } from "@contracts/library";
import type { PlaceCheck } from "@contracts/places";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { useAuth } from "@/lib/auth";
import { localMediaUrl } from "@/lib/local-files";
import { downloadText } from "@/lib/download";
import { ClipPanel } from "./ClipPanel";
import { GalleryTile } from "./Gallery";
import { noBrowserMenu } from "./SpaceMenu";

// The clip panel's File row and Location menu (docs/media-library-proxies-prd.md R2, L4 to L6): a Tiny Acrobatics clip on a
// server elsewhere, opened in the Mac app on the computer that blurred it. One chain: Original → Blurred → Proxy.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/lib/download", () => ({ downloadText: vi.fn() }));
vi.mock("@/plugins.gen", () => ({ webPlugins: [{ id: "blur-faces" }] }));

const ORIGINAL = "/Volumes/footage/2025/beach.mov";
const BLURRED = "/Volumes/footage/Imports/Blurred/beach.mp4";
const PROXY = "/Volumes/Cache/studio/tinyacrobatics/v2.mp4";

const card: AssetCard = {
  id: "a1", libraryId: "lib", kind: "video", title: "Beach run", versionId: "v2", versionN: 2, tags: [], aiTags: [], state: "ready",
  width: 3840, height: 2160, fps: 50, placeWord: { word: "here" }, proxy: { w: 1280, h: 720, cached: true },
};
const detail = {
  ...card,
  versions: [
    { id: "v2", n: 2, bytes: 10, createdAt: 0, createdBy: "tinyacrobatics", state: "ready", blurred: true, of: "v1" },
    { id: "v1", n: 1, bytes: 10, createdAt: 0, createdBy: "tinyacrobatics", state: "ready", path: ORIGINAL },
  ],
  collections: [],
  jobs: [],
  sourcePath: BLURRED,
} as unknown as AssetDetail;

const server = vi.hoisted(() => ({ detail: null as unknown, where: {} as Record<string, unknown>, changed: () => {}, retryUpload: vi.fn(async () => ({ ok: true as const })) }));
vi.mock("@/lib/library", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/library")>()),
  getAsset: async () => server.detail,
  getWhere: async () => ({ versions: server.where }),
  listTags: async () => [],
  listLibraries: async () => [],
  relatedAssets: async () => [],
  alikeShots: async () => [],
  retryUpload: server.retryUpload,
  useLibraryChanges: (changed: () => void) => { server.changed = changed; },
}));

/** what the Mac app says of each version: the blurred copy and its original here, and the proxy it keeps */
let mac: Record<string, PlaceCheck>;
let handlers: { thisMac: { postMessage: (m: string) => Promise<unknown> }; mediaAccess?: { postMessage: (m: unknown) => Promise<unknown> } };
let asks: string[];
let copies: string[];
let errors: string[];
let host: HTMLDivElement;
let r: Root;

beforeEach(() => {
  server.detail = detail;
  server.where = {};
  mac = {
    v2: { state: "here", path: BLURRED, url: "ctlocal://media/blurred", cached: "ctlocal://media/proxy", proxyPath: PROXY },
    v1: { state: "here", path: ORIGINAL, url: "ctlocal://media/original" },
  };
  asks = [];
  copies = [];
  errors = [];
  useAuth.setState({ kind: "server" }); // a server others open: the menu copies the clip's link too
  vi.stubGlobal("location", { hostname: "studio.example.com", origin: "https://studio.example.com" });
  vi.stubGlobal("fetch", async () => ({ ok: false, json: async () => ({}) }));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copies.push(t) } });
  document.documentElement.dataset.macDevice = "dev_mine";
  document.documentElement.dataset.macReveal = "3";
  document.documentElement.dataset.macPlaces = "1";
  const postMessage = async (m: string) => {
    if (m.startsWith("places:check:")) {
      const { versions } = JSON.parse(m.slice("places:check:".length)) as { versions: string[] };
      return { versions: Object.fromEntries(versions.filter((v) => mac[v]).map((v) => [v, mac[v]])) };
    }
    if (m.startsWith("reveal:")) asks.push(m.slice("reveal:".length));
    return { ok: true };
  };
  handlers = { thisMac: { postMessage } };
  (window as unknown as { webkit: unknown }).webkit = { messageHandlers: handlers };
  host = document.body.appendChild(document.createElement("div"));
  r = createRoot(host);
});
afterEach(async () => {
  await act(async () => r.unmount());
  document.body.innerHTML = "";
  delete (window as unknown as { webkit?: unknown }).webkit;
  for (const k of ["macDevice", "macReveal", "macPlaces", "macLocalFiles"]) delete document.documentElement.dataset[k];
  vi.unstubAllGlobals();
  useAuth.setState({ kind: "mac", me: null });
});

async function open(inTrash = false, readOnly = false, asset = card) {
  await act(async () =>
    r.render(
      // the panel is drawn in the clip's window (ClipView): its title needs one around it
      <MemoryRouter>
        <Sheet open>
          <SheetContent onContextMenu={noBrowserMenu}>
            <ClipPanel libraryId="lib" asset={asset} startAt={0} inTrash={inTrash} readOnly={readOnly} mayKeepAsFilmed moveTo={[]} onTrash={() => {}} onMove={async () => {}} onSaved={() => {}} onError={(e) => errors.push(e)} />
          </SheetContent>
        </Sheet>
      </MemoryRouter>,
    ),
  );
  // the player's skin is its own chunk, and the detail and the Mac app's answer arrive after the first draw
  await act(async () => void (await import("./SkinPlayer")));
  await act(async () => {});
}
function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => { resolve = done; });
  return { promise, resolve };
}
const row = (label: string) => [...document.querySelectorAll("dt")].find((d) => d.textContent === label)?.nextElementSibling as HTMLElement | undefined;
const fileRow = () => [...(row("File")?.querySelectorAll("button") ?? [])].map((b) => b.textContent);
const pickFile = (name: string) => act(async () => [...row("File")!.querySelectorAll("button")].find((b) => b.textContent === name)!.click());
// the Location menu's own items (the player's skin has menus too)
const items = () => [...document.querySelectorAll<HTMLElement>('[data-radix-menu-content] [role="menuitem"]')];
async function menu() {
  await act(async () => void row("Location")!.querySelector("button")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })));
  return items().map((i) => i.textContent);
}
/** opens the Location menu and presses one item (the menu closes on a press) */
async function press(name: string) {
  await menu();
  await act(async () => items().find((i) => i.textContent === name)!.click());
  await act(async () => {});
}

describe("the Location menu", () => {
  it("shows a photo's live folder access, then opens and reveals the selected version", async () => {
    const photo: AssetCard = { ...card, kind: "image", thumbUrl: "/thumb.jpg", proxy: undefined, onMac: "Studio" };
    const path = "/Volumes/footage/Blurred/photo.jpg";
    server.detail = { ...detail, ...photo, sourcePath: path };
    mac.v2 = { state: "here", path, needs: "access", folder: "/Volumes/footage" };
    const access = vi.fn(async (m: unknown) => {
      if (!(m as { ask?: string }).ask) return { states: { [path]: "not_granted" } };
      mac.v2 = { state: "here", path, url: "ctlocal://media/photo" };
      return { granted: ["/Volumes/footage/Blurred"] };
    });
    handlers.mediaAccess = { postMessage: access };
    await open(false, false, photo);
    const source = () => document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src");
    expect(source()).toBe("/thumb.jpg");
    expect(document.querySelector('img[src*="/source"]')).toBeNull();
    expect(row("Location")?.textContent).toContain("Needs your OK");
    const allow = [...document.querySelectorAll("button")].find((b) => b.textContent === "Allow folder")!;
    await act(async () => allow.click());
    expect(access).toHaveBeenCalledWith({ ask: "/Volumes/footage/Blurred" });
    expect(source()).toBe("ctlocal://media/photo");
    expect(row("Location")?.textContent).toContain("On this computer");
    await press("Show blurred in Finder");
    expect(asks.map((a) => JSON.parse(a))).toEqual([{ library: "lib", asset: "a1", version: "v2" }]);
    await pickFile("Original");
    expect(source()).toBe("ctlocal://media/original");
    await pickFile("Blurred");
    expect(source()).toBe("ctlocal://media/photo");
  });

  it("shows and copies each file on this computer, in the chain's order", async () => {
    await open();
    expect(await menu()).toEqual(["Show original in Finder", "Show blurred in Finder", "Show proxy in Finder", "Copy original path", "Copy blurred path", "Copy proxy path", "Copy link"]);
    await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    // each Show names its own file to the Mac app: the original by its version, the blurred copy as the clip, the proxy as the proxy
    for (const name of ["Show original in Finder", "Show blurred in Finder", "Show proxy in Finder"]) await press(name);
    expect(asks.map((a) => JSON.parse(a))).toEqual([{ library: "lib", asset: "a1", version: "v1" }, { library: "lib", asset: "a1" }, { proxy: "v2" }]);

    for (const name of ["Copy original path", "Copy blurred path", "Copy proxy path", "Copy link"]) await press(name);
    expect(copies).toEqual([ORIGINAL, BLURRED, PROXY, "https://studio.example.com/library?clip=a1&library=lib"]);
    expect(errors).toEqual([]);
  });

  it("says Could not copy with no clipboard (plain http) and when the browser refuses", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    await open();
    await press("Copy blurred path");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => Promise.reject(new Error("denied")) } });
    await press("Copy blurred path");
    expect(errors).toEqual(["Could not copy", "Could not copy"]);
  });

  it("is there for a clip in the trash", async () => {
    await open(true);
    expect(await menu()).toContain("Copy blurred path");
  });
});

describe("the File row", () => {
  const playing = () => document.querySelector("video")?.getAttribute("src");

  it("lists the clip's files in the chain's order; the pick plays, and Size and Location describe it", async () => {
    await open();
    expect(fileRow()).toEqual(["Original", "Blurred", "Proxy"]);
    expect(playing()).toBe("ctlocal://media/blurred");
    expect(row("Size")?.textContent).toBe("3840×2160");

    await pickFile("Proxy");
    await act(async () => {});
    expect(playing()).toBe("ctlocal://media/proxy");
    expect(row("Size")?.textContent).toBe("1280×720");
    expect(row("Frame rate")?.textContent).toBe("50 fps");
    expect(row("Location")?.textContent).toBe("On this computer");

    await pickFile("Original");
    await act(async () => {});
    expect(playing()).toBe("ctlocal://media/original");
    expect(row("Size")?.textContent).toBe("3840×2160");
  });

  it("offers no Proxy for a clip with none, and no row for a clip with one file", async () => {
    server.detail = { ...detail, proxy: undefined };
    mac.v2 = { state: "here", path: BLURRED, url: "ctlocal://media/blurred" };
    await open();
    expect(fileRow()).toEqual(["Original", "Blurred"]);

    await act(async () => r.unmount());
    r = createRoot(host);
    delete mac.v1;
    await open();
    expect(row("File")).toBeUndefined();
  });
});

describe("Show in Finder and action bar", () => {
  const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  const photo: AssetCard = { ...card, kind: "image", thumbUrl: "/thumb.jpg", onMac: "Studio", proxy: undefined };

  it("sends an editable face correction for this photo only, once, even during refreshes", async () => {
    server.detail = { ...detail, ...photo, blur: "yes" };
    useAuth.setState({ me: { username: "tiny", role: "admin", cloud: false, off: [] } });
    const request = deferred();
    const posted: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/x/blur-faces/auto/correct") {
        posted.push(JSON.parse(String(init?.body)));
        return request.promise;
      }
      return Response.json(posted.length && url.endsWith("/correct/v2") ? { state: "running" } : {});
    });
    await open(false, false, photo);
    await act(async () => button("Fix face blur")!.click());
    const input = document.querySelector("textarea")!;
    expect(input.value).toContain("Leave adults");
    const who = "Leave both adults clear. Blur only the child.";
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, who);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      server.changed();
    });
    await act(async () => button("Update blur")!.click());
    expect(button("Queuing")?.disabled).toBe(true);
    expect(posted).toEqual([{ versionId: "v2", who }]);
    await act(async () => request.resolve(Response.json({ ok: true })));
    expect(document.querySelector('[role="status"]')?.textContent).toBe("Updating face blur");
    server.detail = { ...detail, ...photo, versionId: "v3", blur: "yes", versions: [{ ...detail.versions[0], id: "v3" }] };
    await act(async () => server.changed());
    expect(button("Fix face blur")).toBeDefined();
    expect(posted).toHaveLength(1);
  });

  it("keeps face corrections out of a read-only photo", async () => {
    server.detail = { ...detail, ...photo, blur: "yes" };
    useAuth.setState({ me: { username: "tiny", role: "admin", cloud: false, off: [] } });
    await open(false, true, photo);
    expect(button("Fix face blur")).toBeUndefined();
  });

  it("leaves an empty pick covered until Use original, and keeps the instruction available for Retry", async () => {
    server.detail = { ...detail, ...photo, blur: "yes" };
    useAuth.setState({ me: { username: "tiny", role: "admin", cloud: false, off: [] } });
    const writes: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/correct/v2")) return Response.json({ state: "failed", error: "No faces matched", who: "Only the child on the right" });
      if (init?.method === "PUT") {
        writes.push(JSON.parse(String(init.body)));
        server.detail = { ...detail, ...photo, blur: "no", versionId: "v1" };
        return Response.json({ blur: "no" });
      }
      return Response.json({});
    });
    await open(false, false, photo);
    expect(document.querySelector('[role="status"]')?.textContent).toContain("No faces matched");
    expect(document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src")).toBe("ctlocal://media/blurred");
    await act(async () => button("Retry")!.click());
    expect(document.querySelector("textarea")?.value).toBe("Only the child on the right");
    await act(async () => button("Cancel")!.click());
    expect(writes).toEqual([]);
    await act(async () => button("Use original")!.click());
    expect(writes).toEqual([{ blur: "no", versionId: "v2" }]);
    expect(document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src")).toBe("ctlocal://media/original");
  });

  it("keeps one description and the open editor through library changes", async () => {
    server.detail = { ...detail, ...photo, description: { source: "ai", text: "On the beach" } };
    await open(false, false, photo);
    const descriptions = () => document.querySelectorAll('section[aria-label="Description"]');
    expect(descriptions()).toHaveLength(1);
    await act(async () => button("Edit")!.click());
    const editor = document.querySelector('textarea[aria-label="Description"]');
    expect(editor).toBeTruthy();
    for (let i = 0; i < 5; i++) {
      server.detail = structuredClone(server.detail);
      await act(async () => server.changed());
    }
    expect(descriptions()).toHaveLength(1);
    expect(document.querySelector('textarea[aria-label="Description"]')).toBe(editor);
  });

  it("accepts a slow detail during a burst of changes and never falls back to the uncovered version", async () => {
    const first = deferred();
    server.detail = first.promise;
    mac = { v1: mac.v1! };
    await open(false, false, photo);
    server.detail = new Promise(() => {});
    for (let i = 0; i < 4; i++) await act(async () => server.changed());
    await act(async () => first.resolve({ ...detail, ...photo, description: { source: "ai", text: "A beach" } }));
    expect(document.querySelector('section[aria-label="Description"]')?.textContent).toContain("A beach");
    expect(document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src")).toBe(photo.thumbUrl);
    expect(document.querySelector('img[src="ctlocal://media/original"]')).toBeNull();
  });

  it("keeps a selected Original during a slow focus refresh", async () => {
    const path = "/Volumes/footage/Blurred/photo.jpg";
    server.detail = { ...detail, ...photo, photoPath: path, sourcePath: path };
    document.documentElement.dataset.macLocalFiles = "3";
    handlers.mediaAccess = { postMessage: async () => ({ states: { [path]: "here" } }) };
    await open(false, false, { ...photo, photoPath: path });
    await pickFile("Original");
    const src = () => document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src");
    expect(src()).toBe("ctlocal://media/original");
    handlers.thisMac.postMessage = () => new Promise(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => void window.dispatchEvent(new Event("focus")));
      await act(async () => void vi.advanceTimersByTime(5100));
      expect(src()).toBe("ctlocal://media/original");
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries other locations when a second check stalls after focus", async () => {
    server.detail = new Promise(() => {});
    document.documentElement.dataset.macLocalFiles = "3";
    handlers.mediaAccess = { postMessage: () => new Promise(() => {}) };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await open(false, false, { ...photo, photoPath: "/Volumes/footage/photo.jpg" });
      await act(async () => void window.dispatchEvent(new Event("focus")));
      await act(async () => void vi.advanceTimersByTime(3100));
      expect(document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src")).toBe("ctlocal://media/blurred");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a different-sized file at the saved local path", async () => {
    const path = "/Volumes/footage/Blurred/photo.jpg";
    server.detail = new Promise(() => {});
    document.documentElement.dataset.macLocalFiles = "3";
    handlers.mediaAccess = { postMessage: async () => ({ states: { [path]: "here" } }) };
    mac = { v2: { state: "gone" } };
    const file = vi.fn(async () => new Response(null, { headers: { "Content-Length": "18" } }));
    vi.stubGlobal("fetch", file);
    await open(false, false, { ...photo, bytes: 90000, photoPath: path });
    expect(file).toHaveBeenCalledWith(localMediaUrl(path), expect.objectContaining({ method: "HEAD" }));
    expect(document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src")).toBe(photo.thumbUrl);
  });

  it("opens a known file locally without another location request and rechecks it when the drive reconnects", async () => {
    const path = "/Volumes/footage/Blurred/photo.jpg";
    server.detail = new Promise(() => {});
    mac = {};
    const post = vi.spyOn(handlers.thisMac, "postMessage");
    document.documentElement.dataset.macLocalFiles = "3";
    const access = vi.fn(async () => ({ states: { [path]: "here" } }));
    handlers.mediaAccess = { postMessage: access };
    await open(false, false, { ...photo, photoPath: path });
    const img = () => document.querySelector('[aria-label="Show on the whole screen"] img')!;
    expect(img().getAttribute("src")).toBe(localMediaUrl(path));
    expect(post).not.toHaveBeenCalledWith(expect.stringMatching(/^places:check:/));
    access.mockResolvedValue({ states: { [path]: "disk_away" } });
    await act(async () => void window.dispatchEvent(new Event("mac-places")));
    expect(img().getAttribute("src")).toBe(photo.thumbUrl);
    access.mockResolvedValue({ states: { [path]: "here" } });
    await act(async () => void window.dispatchEvent(new Event("mac-places")));
    expect(img().getAttribute("src")).toBe(localMediaUrl(path));
  });

  it("opens the full photo from the grid before the server answers and rechecks the file on Retry", async () => {
    const path = "/Volumes/footage/Blurred/photo.jpg";
    server.detail = new Promise(() => {});
    mac = {};
    document.documentElement.dataset.macLocalFiles = "3";
    const access = vi.fn(async () => ({ states: { [path]: "here" } }));
    handlers.mediaAccess = { postMessage: access };
    await open(false, false, { ...photo, photoPath: path });
    const img = () => document.querySelector('[aria-label="Show on the whole screen"] img')!;
    expect(img().getAttribute("src")).toBe(localMediaUrl(path));
    await act(async () => void img().dispatchEvent(new Event("error")));
    expect(img().getAttribute("src")).toBe(photo.thumbUrl);
    access.mockClear();
    await act(async () => button("Retry")!.click());
    expect(access).toHaveBeenCalledWith({ placesState: { paths: [path] } });
    expect(img().getAttribute("src")).toBe(localMediaUrl(path));
    await act(async () => void img().dispatchEvent(new Event("load")));
    expect(document.querySelectorAll('[aria-label="Show on the whole screen"] img')).toHaveLength(1);
  });

  it("tries the found path on this Mac even when the full location lookup returns nothing", async () => {
    const path = "/Volumes/footage/Blurred/photo.jpg";
    server.detail = new Promise(() => {});
    server.where.v2 = { word: { word: "here" }, computers: [{ device: "dev_mine", original: { path, state: "found" } }] };
    mac = {};
    document.documentElement.dataset.macLocalFiles = "3";
    handlers.mediaAccess = { postMessage: async () => ({ states: { [path]: "here" } }) };
    await open(false, false, photo);
    expect(document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src")).toBe(localMediaUrl(path));
  });

  it("upgrades a preview when the Mac answers after the five-second fallback", async () => {
    server.detail = new Promise(() => {});
    const reply = deferred();
    handlers.thisMac.postMessage = () => reply.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await open(false, false, photo);
      await act(async () => { vi.advanceTimersByTime(5100); });
      expect(button("Retry")).toBeDefined();
      await act(async () => reply.resolve({ versions: mac }));
      expect(document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src")).toBe("ctlocal://media/blurred");
      expect(button("Retry")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers Finder for a photo recorded here while the detail and Mac checks are still pending", async () => {
    server.detail = new Promise(() => {});
    const post = handlers.thisMac.postMessage;
    handlers.thisMac.postMessage = (m) => m.startsWith("places:check:") ? new Promise(() => {}) : post(m);
    await open(false, false, photo);
    expect(row("Location")?.textContent).toBe("On this computer");
    await act(async () => button("Show in Finder")!.click());
    expect(asks.map((m) => JSON.parse(m))).toEqual([{ library: "lib", asset: "a1", version: "v2" }]);
  });

  it.each(["here", "not_granted", "needs_ok"])("checks this Mac's verified photo path when the slower lookup has no answer (%s)", async (state) => {
    const path = "/Volumes/footage/Blurred/photo.jpg";
    server.detail = new Promise(() => {});
    server.where.v2 = {
      versionId: "v2", word: { word: state === "needs_ok" ? "needs_ok" : "here" },
      computers: [
        { device: "another", original: { path: "/other/photo.jpg", state: "verified" } },
        { device: "dev_mine", original: { path, state: "verified" } },
      ],
    };
    mac = {};
    document.documentElement.dataset.macLocalFiles = "3";
    const access = vi.fn(async () => ({ states: { [path]: state } }));
    handlers.mediaAccess = { postMessage: access };
    await open(false, false, photo);
    expect(access).toHaveBeenCalledWith({ placesState: { paths: [path] } });
    const img = document.querySelector('[aria-label="Show on the whole screen"] img')!;
    expect(img.getAttribute("src")).toBe(state === "here" ? localMediaUrl(path) : photo.thumbUrl);
    expect(!!button("Allow folder")).toBe(state !== "here");
    expect(button("Show in Finder")).toBeDefined();
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    const blockMenu = (e: MouseEvent) => e.preventDefault();
    document.addEventListener("contextmenu", blockMenu); // AppMenu listens on the document after React
    img.dispatchEvent(menu);
    document.removeEventListener("contextmenu", blockMenu);
    expect(menu.defaultPrevented).toBe(false);
    if (state !== "here") {
      access.mockResolvedValue({ states: { [path]: "here" } });
      await choosePhoto();
      expect(button("Choose photo")).toBeUndefined();
      expect(row("Location")?.textContent).toContain("On this computer");
      expect(document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src")).toBe(localMediaUrl(path));
    }
  });

  async function choosePhoto() {
    const input = document.querySelector<HTMLInputElement>('input[type="file"][accept="image/*"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [new File([], "photo.jpg")] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  }

  it("asks for the open photo only, respects Not now and rechecks a file pick despite a cached denial", async () => {
    const path = "/Volumes/footage/Blurred/photo.jpg";
    server.detail = { ...detail, ...photo };
    mac.v2 = { state: "here", path, needs: "access", folder: "/Volumes/footage" };
    const access = vi.fn(async () => ({ states: { [path]: "not_granted" } }));
    handlers.mediaAccess = { postMessage: access };
    await open(false, false, photo);
    expect(button("Choose photo")!.closest('[role="dialog"]')?.textContent).toContain(path);
    await act(async () => button("Not now")!.click());
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(button("Choose photo")).toBeUndefined();
    await act(async () => button("Allow access")!.click());
    await choosePhoto();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("still needs access");
    access.mockResolvedValue({ states: { [path]: "here" } });
    await choosePhoto();
    expect(button("Allow access")).toBeUndefined();
    expect(row("Location")?.textContent).toContain("On this computer");
    expect(document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src")).toBe(localMediaUrl(path));
    for (const call of access.mock.calls) expect(call).toEqual([{ placesState: { paths: [path] } }]);
  });

  it("drops the Finder action when the live check finds the photo gone", async () => {
    server.detail = { ...detail, ...photo };
    mac = { v2: { state: "gone" } };
    await open(false, false, photo);
    expect(button("Show in Finder")).toBeUndefined();
    expect(row("Location")?.textContent).not.toBe("On this computer");
  });

  it("shows Show in Finder (and no Open on timeline) when the live Mac check confirms the file even if server placeWord is unchecked", async () => {
    const uncheckedCard: AssetCard = { ...card, placeWord: { word: "unchecked" } };
    server.detail = { ...detail, placeWord: { word: "unchecked" }, sourcePath: undefined };
    mac = { v2: { state: "here", path: BLURRED, url: "ctlocal://media/blurred" } };

    await act(async () =>
      r.render(
        <MemoryRouter>
          <Sheet open>
            <SheetContent>
              <ClipPanel libraryId="lib" asset={uncheckedCard} startAt={0} inTrash={false} moveTo={[]} onTrash={() => {}} onMove={async () => {}} onSaved={() => {}} onError={(e) => errors.push(e)} />
            </SheetContent>
          </Sheet>
        </MemoryRouter>,
      ),
    );
    await act(async () => void (await import("./SkinPlayer")));
    await act(async () => {});

    expect(button("Open on timeline")).toBeUndefined();
    expect(row("Location")?.textContent).toBe("On this computer");
    const showBtn = button("Show in Finder");
    expect(showBtn).toBeDefined();
    await act(async () => showBtn!.click());
    await act(async () => {});
    expect(asks.map((a) => JSON.parse(a))).toEqual([{ library: "lib", asset: "a1" }]);
    expect(errors).toEqual([]);
  });

  it("overrides stale server placeWord when the live Mac check confirms the file, and keeps Download when the folder is not granted and server has no sourcePath", async () => {
    const staleCard: AssetCard = { ...card, placeWord: { word: "on", computer: "Other Mac" } };
    server.detail = { ...detail, placeWord: { word: "on", computer: "Other Mac" }, sourcePath: undefined };
    mac = { v2: { state: "here", path: BLURRED, url: "ctlocal://media/blurred" } };

    const renderCard = async (a: AssetCard) => {
      await act(async () =>
        r.render(
          <MemoryRouter>
            <Sheet open>
              <SheetContent>
                <ClipPanel libraryId="lib" asset={a} startAt={0} inTrash={false} moveTo={[]} onTrash={() => {}} onMove={async () => {}} onSaved={() => {}} onError={(e) => errors.push(e)} />
              </SheetContent>
            </Sheet>
          </MemoryRouter>,
        ),
      );
      await act(async () => void (await import("./SkinPlayer")));
      await act(async () => {});
    };

    await renderCard(staleCard);
    expect(row("Location")?.textContent).toBe("On this computer");
    expect(button("Show in Finder")).toBeDefined();

    // folder not granted yet (no url -> Places.swift has not cached confirmedHere) and server has no sourcePath: keep Download
    await act(async () => r.unmount());
    r = createRoot(host);
    mac = { v2: { state: "here", path: BLURRED, needs: "access", folder: "/Volumes/footage" } };
    await renderCard(staleCard);
    expect(button("Show in Finder")).toBeUndefined();
    expect([...document.querySelectorAll("a")].find((a) => a.textContent?.trim() === "Download")).toBeDefined();
  });
});

describe("failed server upload", () => {
  it("shows the failed upload message and Retry in ClipPanel (hidden when readOnly) and the amber badge on GalleryTile", async () => {
    server.retryUpload.mockClear();
    const failedCard: AssetCard = { ...card, state: "ready", failed: { step: "send", error: "The server refused the original (413)" } };
    server.detail = {
      ...detail,
      failed: failedCard.failed,
      jobs: [{ kind: "send", state: "failed", error: "The server refused the original (413)" }],
    };

    // editable user sees the message and Retry calls retryUpload; once detail reloads with queued send, banner clears even if card prop still has failed
    await open(false, false);
    expect(document.body.textContent).toContain("File too large for the server");
    const retryBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Retry");
    expect(retryBtn).toBeDefined();
    server.detail = { ...detail, jobs: [{ kind: "send", state: "queued" }] };
    await act(async () => retryBtn!.click());
    await act(async () => {});
    expect(server.retryUpload).toHaveBeenCalledWith("lib", "a1");
    expect(document.body.textContent).not.toContain("File too large for the server");
    expect([...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Retry")).toBeUndefined();

    // read-only user sees the message without Retry
    server.detail = {
      ...detail,
      failed: failedCard.failed,
      jobs: [{ kind: "send", state: "failed", error: "The server refused the original (413)" }],
    };
    await act(async () => r.unmount());
    r = createRoot(host);
    await open(false, true);
    expect(document.body.textContent).toContain("File too large for the server");
    expect([...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Retry")).toBeUndefined();

    // GalleryTile renders the amber badge on a ready clip with failed send
    await act(async () => r.unmount());
    r = createRoot(host);
    const genericFailed: AssetCard = { ...card, state: "ready", failed: { step: "send", error: "The server refused the original (500)" } };
    await act(async () => r.render(<GalleryTile asset={genericFailed} onOpen={() => {}} ownShape={false} />));
    expect(host.textContent).toContain("Could not send the original");
    expect(host.querySelector(".bg-amber-500")).not.toBeNull();
  });
});


it("hides the main download for an unavailable version but keeps an older version available", async () => {
  mac = { v2: { state: "gone" } };
  const remote = { ...card, placeWord: undefined, onMac: "Studio" };
  server.detail = {
    ...detail, ...remote, sourcePath: undefined,
    versions: detail.versions.map((v) => ({ ...v, download: v.id === "v2" ? null : "original" })),
  };
  await open(false, true, remote);
  expect(document.querySelector('a[download][href*="/v2/"]')).toBeNull();
  expect(document.querySelector('[aria-label="Download version 1"]')?.getAttribute("href")).toBe("/api/library/media/v1/source");
});

it("saves the proxy and the whole timestamped transcript when the original is missing", async () => {
  mac = { v2: { state: "gone" } };
  const missing = { ...card, proxyOnly: true as const, state: "missing" as const, onMac: "Studio", placeWord: { word: "missing" as const, computer: "Studio" }, proxy: { w: 1280, h: 720, server: true as const } };
  server.detail = {
    ...detail, ...missing, sourcePath: undefined,
    versions: detail.versions.map((v) => ({ ...v, download: v.id === "v2" ? "proxy" : "original" })),
    transcript: { provider: "local", segments: [{ start: 83, end: 85, text: "First line" }, { start: 4262, end: 4263, text: "Last line" }] },
  };
  await open(false, true, missing);
  const download = document.querySelector<HTMLAnchorElement>('a[download][href*="/proxy"]:not([aria-label])');
  expect(download?.textContent).toContain("Download proxy");
  expect(download?.getAttribute("href")).toBe("/api/library/media/v2/proxy?download=1");
  expect(document.querySelector('[aria-label="Download proxy version 2"]')?.getAttribute("href")).toBe("/api/library/media/v2/proxy?download=1");
  expect(document.querySelector('[aria-label="Download version 1"]')?.getAttribute("href")).toBe("/api/library/media/v1/source");
  const save = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save transcript");
  await act(async () => save!.click());
  expect(downloadText).toHaveBeenCalledWith("Beach run transcript.txt", "[1:23] First line\n[71:02] Last line", "text/plain;charset=utf-8");
});
