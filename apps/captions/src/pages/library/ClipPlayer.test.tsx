// @vitest-environment happy-dom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetCard, AssetDetail } from "@contracts/library";
import type { PlaceCheck } from "@contracts/places";
import { useAuth } from "@/lib/auth";
import { localThumb } from "@/lib/local-thumbs";
import { clearDropPreviews, setDropPreview } from "@/lib/drop-thumbs";
import { clearPhotoCache } from "@/lib/photo-cache";
import { ClipImage, ClipPlayer } from "./ClipPlayer";

// What the clip window plays when the original is on a computer: here, the original; away, the proxy (lib/here.ts).

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const card: AssetCard = { id: "a1", libraryId: "lib", kind: "video", title: "Beach run", versionId: "v1", versionN: 1, tags: [], aiTags: [], state: "ready", onMac: "Studio" };
const root = { key: "smb://office-nas/footage", name: "footage", server: "office-nas" };
const original: PlaceCheck = { state: "here", path: "/Volumes/footage/2025/a.mov", url: "ctlocal://media/a" };

let host: HTMLDivElement;
let r: Root;
let answer: PlaceCheck | undefined;
let post: ReturnType<typeof vi.fn>;
let access: ReturnType<typeof vi.fn>;

beforeEach(() => {
  useAuth.setState({ kind: "server" });
  host = document.createElement("div");
  document.body.append(host);
  r = createRoot(host);
  answer = original;
  post = vi.fn(async () => ({ versions: answer ? { v1: answer } : {} }));
  access = vi.fn(async () => ({ granted: ["/Volumes/footage"] }));
  (window as unknown as { webkit: object }).webkit = { messageHandlers: { thisMac: { postMessage: post }, mediaAccess: { postMessage: access } } };
  document.documentElement.dataset.macPlaces = "1";
});
afterEach(async () => {
  await act(async () => r.unmount());
  host.remove();
  delete (window as unknown as { webkit?: object }).webkit;
  delete document.documentElement.dataset.macPlaces;
  delete document.documentElement.dataset.macLocalHttp;
  delete document.documentElement.dataset.macLocalThumbs;
  delete document.documentElement.dataset.macLocalFiles;
  clearPhotoCache();
  useAuth.setState({ kind: "server", me: null });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// the player's skin is its own chunk (React.lazy): rendered, then that chunk waited for
const skin = () => act(async () => void (await import("./SkinPlayer")));
const open = async (a: AssetCard = card) => {
  await act(async () => r.render(<ClipPlayer asset={a} detail={null} media={createRef()} startAt={0} actions={slot} />));
  await skin();
};
const openWith = async (detail: unknown, asset = card) => {
  await act(async () => r.render(<ClipPlayer asset={asset} detail={detail as AssetDetail} media={createRef()} startAt={0} actions={slot} />));
  await skin();
};
const video = () => host.querySelector("video")!;
const badge = () => host.querySelector("span.rounded")?.textContent;
const fire = (type: string) => act(async () => void video().dispatchEvent(new Event(type)));
// the side panel's place for the player's buttons (ClipPanel): they are drawn there, never on the player
const slot = document.createElement("div");
document.body.append(slot);
const button = (text: string) => [...host.querySelectorAll("button"), ...slot.querySelectorAll("button")].find((b) => b.textContent === text);

describe("without the Mac app's mark", () => {
  it("plays the server's address as before, asks nothing and shows no badge", async () => {
    delete document.documentElement.dataset.macPlaces;
    await open();
    expect(video().getAttribute("src")).toBe("/api/library/media/v1/play");
    expect(post).not.toHaveBeenCalled();
    expect(badge()).toBeUndefined();
  });
});

describe("with it", () => {

  it("a blurred copy playing from this computer says Blurred; its original, opened from the switch, says Original", async () => {
    await openWith({ ...card, versions: [{ id: "v1", n: 2, blurred: true }, { id: "v0", n: 1 }] });
    expect(badge()).toBe("Blurred");
    await act(async () => r.unmount());
    r = createRoot(host);
    await act(async () => r.render(<ClipPlayer asset={{ ...card, versionId: "v0" }} detail={{ ...card, versions: [{ id: "v1", n: 2, blurred: true }, { id: "v0", n: 1 }] } as unknown as AssetDetail} media={createRef()} startAt={0} actions={slot} />));
    expect(post.mock.calls.at(-1)?.[0]).toBe('places:check:{"library":"lib","versions":["v0"]}');
  });

  it("tries both local readers for the original and cached copy, keeping the same position", async () => {
    const base = "http://127.0.0.1:3000/test";
    document.documentElement.dataset.macLocalHttp = base;
    answer = { ...original, cached: "ctlocal://media/c" };
    await open();
    expect(video().getAttribute("src")).toBe(base + "/media/a");
    video().currentTime = 7;
    for (const src of ["ctlocal://media/a", base + "/media/c", "ctlocal://media/c", "/api/library/media/v1/play"]) {
      await fire("error");
      expect(video().getAttribute("src")).toBe(src + "#t=7");
    }
    // No more sources. The skin closes instead of retrying the failed cache forever.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ libraries: [] })));
    await fire("error");
    expect(video()).toBeNull();
  });

  it("keeps a seek back to zero instead of replaying the old start time on fallback", async () => {
    document.documentElement.dataset.macLocalHttp = "http://127.0.0.1:3000/test";
    await act(async () => r.render(<ClipPlayer asset={card} detail={null} media={createRef()} startAt={7} />));
    await skin();
    expect(video().getAttribute("src")).toContain("#t=7");
    for (const next of ["ctlocal://media/a", "/api/library/media/v1/play"]) {
      Object.defineProperty(video(), "readyState", { configurable: true, value: 4 });
      video().currentTime = 0;
      await fire("error");
      expect(video().getAttribute("src")).toBe(next);
    }
  });

  it("the original stalled for 3 seconds takes the proxy; a stall on the proxy waits", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await open();
    video().currentTime = 4;
    await fire("waiting");
    await act(async () => void vi.advanceTimersByTime(2900));
    expect(badge()).toBe("Original");
    await act(async () => void vi.advanceTimersByTime(200));
    expect(video().getAttribute("src")).toBe("/api/library/media/v1/play#t=4");
    await fire("waiting");
    await act(async () => void vi.advanceTimersByTime(5000));
    expect(video().getAttribute("src")).toBe("/api/library/media/v1/play#t=4");
  });

  it("Available offline: a clip kept offline plays from the cache, never asking the server", async () => {
    answer = { state: "cached", url: "ctlocal://media/c" };
    await open({ ...card, onMac: undefined, here: true });
    expect(post.mock.calls[0][0]).toBe('places:check:{"library":"lib","versions":["v1"]}');
    expect(video().getAttribute("src")).toBe("ctlocal://media/c");
    expect(badge()).toBe("Proxy");
  });

  it("an answer saying the original went away while it plays takes the proxy", async () => {
    await open();
    video().currentTime = 3;
    answer = { state: "away", root };
    await act(async () => void window.dispatchEvent(new CustomEvent("mac-places", { detail: { at: 2 } })));
    expect(video().getAttribute("src")).toBe("/api/library/media/v1/play#t=3");
  });

  it("an original outside the allowed folders plays the proxy and offers the folder; allowed, it plays the original", async () => {
    answer = { state: "here", path: "/Volumes/footage/2025/a.mov", needs: "access", folder: "/Volumes/footage", root };
    await open();
    expect(video().getAttribute("src")).toBe("/api/library/media/v1/play");
    answer = original;
    expect(button("Allow folder")?.title).toBe("Allow access to footage");
    await act(async () => button("Allow folder")!.click());
    expect(access).toHaveBeenCalledWith({ ask: "/Volumes/footage" });
    expect(video().getAttribute("src")).toMatch(/^ctlocal:\/\/media\/a/);
    expect(button("Allow folder")).toBeUndefined();
  });

  it("a share that needs its login offers Connect", async () => {
    answer = { state: "away", root, needs: "connect" };
    await open();
    post.mockResolvedValueOnce({ ok: true });
    await act(async () => button("Connect")!.click());
    expect(post).toHaveBeenCalledWith('places:connect:{"root":"smb://office-nas/footage"}');
  });

  it("away with no proxy on the server: where the original is, and for the owner why nothing plays", async () => {
    answer = { state: "away", root };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ libraries: [{ id: "lib", name: "Tiny Acrobatics", storage: "local", settings: { upload: "none" } }] })));
    await open();
    await fire("error");
    expect(host.textContent).toContain("The original is on footage (office-nas), which isn't connected");
    expect(host.textContent).toContain("Proxies aren't uploaded for this library, so it plays only where the originals are.");
    expect(host.textContent).not.toContain("Could not play the file");
  });
});

// Upload none (no team shares the library): the server plays nothing of a clip this computer lacks, so no address is asked
describe("under Upload none", () => {
  const openNone = async (a: AssetCard = card) => {
    await act(async () => r.render(<ClipPlayer asset={a} detail={null} media={createRef()} startAt={0} serverPlays={false} actions={slot} />));
    await skin();
  };

  it("a 'not here' answer (the original missing) never yields a server address, hides the Proxy badge and player, and recovers once found", async () => {
    answer = { state: "gone" };
    await openNone({ ...card, onMac: undefined, placeWord: { word: "on", computer: "Studio" } });
    expect(post).toHaveBeenCalled();
    expect(video().getAttribute("src")).toBeNull();
    expect(badge()).toBeUndefined();
    expect(video().parentElement?.className).toContain("hidden");
    expect(host.textContent).toContain("The original is missing on this computer");
    // once Find missing files relinks the clip and fires mac-places, the open player picks up the original
    answer = { state: "here", path: "/Volumes/footage/2025/a.mov", url: "ctlocal://media/a" };
    await act(async () => void window.dispatchEvent(new Event("mac-places")));
    expect(video().getAttribute("src")).toBe("ctlocal://media/a");
    expect(badge()).toBe("Original");
  });

  it("without the Mac app the server's address is never asked either: the place line is shown", async () => {
    delete document.documentElement.dataset.macPlaces;
    await openNone({ ...card, onMac: undefined, placeWord: { word: "on", computer: "Studio" } });
    expect(video().getAttribute("src")).toBeNull();
    expect(host.textContent).toContain("On Studio");
  });

  it("with no proxy anywhere, an original that errors is asked for again (this computer asked too), then said, with Retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await openNone();
    const asked = post.mock.calls.length;
    for (let n = 1; n <= 3; n++) {
      await fire("error");
      await act(async () => void (await vi.advanceTimersByTimeAsync(1500 * n)));
      expect(video().getAttribute("src")).toBe(`ctlocal://media/a?try=${n}`);
    }
    expect(post.mock.calls.length).toBeGreaterThan(asked);
    await fire("error"); // the last try failed too
    expect(host.textContent).toContain("The original on this computer didn't open.");
    expect(host.textContent).not.toContain("Proxies aren't uploaded");
    await act(async () => void button("Retry")!.click()); // replaced (app wording rule: the button is "Retry")
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(video().getAttribute("src")).toBe("ctlocal://media/a?try=4");
  });
});

describe("where a clip is, when this Mac cannot play it (decision 5, A4/A5)", () => {
  const openNone = async (a: AssetCard = card) => {
    await act(async () => r.render(<ClipPlayer asset={a} detail={null} media={createRef()} startAt={0} serverPlays={false} actions={slot} />));
    await skin();
  };

  it("a clip on none of his computers under Upload none: no server address, and the panel says Not checked yet", async () => {
    answer = undefined;
    await openNone({ ...card, onMac: undefined });
    expect(video().getAttribute("src")).toBeNull();
    expect(host.textContent).toContain("Not checked yet");
  });

  it("a clip missing on a computer under Upload none: no server address, and the panel says Missing on that computer", async () => {
    answer = undefined;
    await openNone({ ...card, onMac: undefined, placeWord: { word: "missing", computer: "Studio" } });
    expect(video().getAttribute("src")).toBeNull();
    expect(host.textContent).toContain("Missing on Studio");
  });
});

// Hosted originals: the server plays the original, so a file this window cannot play is not sent to a place
describe("under Originals hosted", () => {
  it("a failed server original is not 'away': the player keeps to its own note, and nothing asks for a place", async () => {
    answer = { state: "away", root };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ libraries: [{ id: "lib", name: "Tiny Acrobatics", storage: "local", settings: { upload: "originals" } }] })));
    await open();
    await fire("error");
    expect(host.textContent).not.toContain("The original is on footage (office-nas), which isn't connected");
    expect(host.textContent).not.toContain("Proxies aren't uploaded");
  });

  it("shows the playback error without a download when the version has no available file", async () => {
    answer = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ libraries: [{ id: "lib", settings: { upload: "all" } }] })));
    await openWith({ state: "ready", jobs: [], versions: [{ id: "v1", download: null }] }, { ...card, proxyOnly: true });
    await fire("error");
    expect(host.textContent).toContain("Can't play this format here");
    expect(host.querySelector("a[download]")).toBeNull();
  });

  it("links to the proxy when the player fails and the original cannot be downloaded", async () => {
    answer = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ libraries: [{ id: "lib", settings: { upload: "all" } }] })));
    await openWith({ state: "ready", jobs: [] }, { ...card, proxyOnly: true });
    await fire("error");
    const link = host.querySelector("a[download]");
    expect(link?.textContent).toContain("Download proxy");
    expect(link?.getAttribute("href")).toBe("/api/library/media/v1/proxy?download=1");
  });

  it("an address that failed before the player was on the page (no error event to hear) is said all the same", async () => {
    answer = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ libraries: [{ id: "lib", name: "Tiny Acrobatics", storage: "local", settings: { upload: "originals" } }] })));
    const failed = vi.spyOn(HTMLMediaElement.prototype, "error", "get").mockReturnValue({ code: 4 } as MediaError);
    await openWith({ state: "ready", jobs: [] });
    await act(async () => {});
    failed.mockRestore();
    expect(host.textContent).toContain("Can't play this format here");
    expect(host.querySelector("a[download]")?.textContent).toContain("Download original");
    expect(host.querySelector(".video-skin")).toBeNull();
  });
});

describe("under Proxies hosted, with no proxy for the clip", () => {
  it("says This clip isn't on the server.", async () => {
    answer = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ libraries: [{ id: "lib", name: "Tiny Acrobatics", storage: "local", settings: { upload: "proxies" } }] })));
    await openWith({ state: "ready", jobs: [] });
    await fire("error");
    await act(async () => {});
    expect(host.textContent).toContain("This clip isn't on the server.");
    expect(host.textContent).not.toContain("Can't play this format here");
  });
});

// 11-19 (Andri): Video.js's skin replaces the window's own controls and the strip under the player
describe("the player", () => {
  const strip = { ...card, spriteUrl: "/api/library/media/v1/sprite?s=144x256", width: 1080, height: 1920 };

  it("can fill an older Mac window and leave with Escape without restarting the proxy", async () => {
    answer = { state: "gone" };
    await open(strip);
    const playing = video();
    playing.currentTime = 83;
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Fill window"]')!.click());
    expect(host.querySelector("[data-player][data-expanded]")).not.toBeNull();
    const escape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    await act(async () => void window.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(true);
    expect(host.querySelector("[data-expanded]")).toBeNull();
    expect(video()).toBe(playing);
    expect(video().currentTime).toBe(83);
  });

  it("a turned clip is a plain video with no bar: a click plays and pauses", async () => {
    await open({ ...strip, turn: 90 });
    expect(host.querySelector(".video-skin")).toBeNull();
    const v = video();
    expect(v.hasAttribute("controls")).toBe(false);
    await act(async () => v.pause());
    await act(async () => void v.click());
    expect(v.paused).toBe(false);
    await act(async () => void v.click());
    expect(v.paused).toBe(true);
  });

  it("a sound plays in the window's own audio controls", async () => {
    await open({ ...card, kind: "audio" });
    expect(host.querySelector("audio[controls]")).not.toBeNull();
    expect(host.querySelector(".video-skin")).toBeNull();
  });

  it("muted by the window: the badge first, then Sound on, both over the skin", async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValueOnce(new DOMException("no", "NotAllowedError")).mockResolvedValue(undefined);
    await open(strip);
    await act(async () => {});
    const row = host.querySelector("[data-player] > div.absolute.left-2")!;
    expect([...row.children].map((c) => c.textContent)).toEqual(["Original", "Sound on"]);
    play.mockRestore();
  });
});

describe("on This Mac (kind === 'mac')", () => {
  it("failing local playback with upload 'none' never says Proxies aren't uploaded, queues a local proxy, shows Making a proxy, and retries once done", async () => {
    useAuth.setState({ kind: "mac" });
    delete document.documentElement.dataset.macPlaces;
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method, body: init?.body ? String(init.body) : undefined });
        if (url === "/api/library/lib/proxies") return Response.json({ queued: ["v1"] });
        return Response.json({ libraries: [{ id: "lib", name: "Tiny Acrobatics", storage: "local", settings: { upload: "none" } }] });
      }),
    );
    await openWith({ state: "ready", jobs: [] });
    await fire("error");
    await act(async () => {});
    expect(host.textContent).not.toContain("Proxies aren't uploaded");
    expect(host.textContent).not.toContain("Not checked yet");
    expect(host.textContent).toContain("Making a proxy");
    expect(calls).toEqual([{ url: "/api/library/lib/proxies", method: "POST", body: JSON.stringify({ versions: ["v1"] }) }]);

    // once detail reports proxy done, playback auto-retries at ?r=1
    await openWith({ state: "ready", jobs: [{ kind: "proxy", state: "done" }] });
    expect(video().getAttribute("src")).toBe("/api/library/media/v1/play?r=1");
  });

  it("failing audio playback on This Mac also queues a local proxy", async () => {
    useAuth.setState({ kind: "mac" });
    delete document.documentElement.dataset.macPlaces;
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method, body: init?.body ? String(init.body) : undefined });
        return Response.json({ queued: ["v1"] });
      }),
    );
    await act(async () => r.render(<ClipPlayer asset={{ ...card, kind: "audio" }} detail={{ state: "ready", jobs: [] } as unknown as AssetDetail} media={createRef()} startAt={0} actions={slot} />));
    await act(async () => void host.querySelector("audio")!.dispatchEvent(new Event("error")));
    await act(async () => {});
    expect(calls).toEqual([{ url: "/api/library/lib/proxies", method: "POST", body: JSON.stringify({ versions: ["v1"] }) }]);
    expect(host.textContent).toContain("Making a proxy");
  });
});

describe("the clip's keys", () => {
  it("← → and Space inside the player are the player's; outside they move between clips", async () => {
    const { ownKeys } = await import("./ClipPanel");
    await open(card);
    expect(ownKeys(host.querySelector(".video-skin"))).toBe(true);
    expect(ownKeys(host.querySelector("video"))).toBe(true);
    const outside = document.createElement("div");
    document.body.append(outside);
    expect(ownKeys(outside)).toBe(false);
    outside.remove();
  });
});

describe("a photo", () => {
  const photo: AssetCard = { ...card, kind: "image", thumbUrl: "/thumb.jpg", onMac: undefined };
  const img = () => host.querySelector("button img")!;
  const retry = vi.fn(async () => ({}));
  const show = (check: PlaceCheck | null = original, asset = photo) => act(async () => r.render(<ClipImage asset={asset} fill check={check} retry={retry} />));

  it("keeps the imported picture visible while opening a photo before its server thumbnail is ready", async () => {
    try {
      await show(null, { ...photo, thumbUrl: undefined });
      act(() => setDropPreview(photo.versionId, { thumb: "data:image/jpeg;base64,LOCAL" }));
      expect(img().getAttribute("src")).toBe("data:image/jpeg;base64,LOCAL");
      await show(null, { ...photo, versionId: "blurred", versionN: 2, thumbUrl: undefined });
      expect(host.innerHTML).not.toContain("base64,LOCAL");
      await show(null);
      expect(img().getAttribute("src")).toBe(photo.thumbUrl);
    } finally {
      act(() => clearDropPreviews());
    }
  });

  it("does not open a mismatched read via the unchecked local URL", async () => {
    useAuth.setState({ me: { username: "tiny", role: "admin", cloud: false, off: [] } });
    document.documentElement.dataset.macLocalFiles = "3";
    vi.stubGlobal("fetch", async () => new Response("replaced", { headers: { "Content-Type": "image/jpeg" } }));
    await show(original, { ...photo, bytes: 90000, onMac: "Studio" });
    expect(img().getAttribute("src")).toBe(photo.thumbUrl);
    expect(host.textContent).toContain("Retry");
  });

  it("reuses the full local photo on reopen and reads a fresh copy after a blur correction", async () => {
    useAuth.setState({ me: { username: "tiny", role: "admin", cloud: false, off: [] } });
    document.documentElement.dataset.macLocalFiles = "3";
    const file = vi.fn(async () => ({ ok: true, blob: async () => new Blob(["photo"], { type: "image/jpeg" }) }));
    vi.stubGlobal("fetch", file);
    const asset = { ...photo, onMac: "Studio" };
    await show(original, asset);
    const first = img().getAttribute("src");
    expect(first).toMatch(/^blob:/);
    await act(async () => void img().dispatchEvent(new Event("load")));
    expect(host.textContent).toContain("On this computer");
    expect(host.querySelectorAll("img")).toHaveLength(1);
    await act(async () => r.render(null));
    await show(original, asset);
    expect(img().getAttribute("src")).toMatch(/^blob:/);
    expect(img().getAttribute("src")).not.toBe(first);
    expect(file).toHaveBeenCalledTimes(1);
    await show(original, { ...asset, versionId: "v3" });
    expect(file).toHaveBeenCalledTimes(2);
    expect(file).toHaveBeenCalledWith("ctlocal://media/a", expect.anything());
  });

  it("shows this computer's original at full size; failing that, the server's; then the small picture", async () => {
    await show();
    expect(img().getAttribute("src")).toBe("ctlocal://media/a");
    await act(async () => void img().dispatchEvent(new Event("error")));
    expect(img().getAttribute("src")).toBe("/api/library/media/v1/source");
    await act(async () => void img().dispatchEvent(new Event("error")));
    expect(img().getAttribute("src")).toBe("/thumb.jpg");
  });

  it("tries the Mac's media server and then its file URL before settling for a preview", async () => {
    document.documentElement.dataset.macLocalHttp = "http://127.0.0.1:3000/test";
    try {
      await show(original, { ...photo, onMac: "Studio" });
      expect(img().getAttribute("src")).toBe("http://127.0.0.1:3000/test/media/a");
      await act(async () => void img().dispatchEvent(new Event("error")));
      expect(img().getAttribute("src")).toBe("ctlocal://media/a");
      await act(async () => void img().dispatchEvent(new Event("load")));
      expect(host.querySelectorAll("img")).toHaveLength(1);
    } finally {
      delete document.documentElement.dataset.macLocalHttp;
    }
  });

  it("keeps the grid's cached preview while waiting for the Mac, including in full screen, until the original loads", async () => {
    document.documentElement.dataset.macLocalThumbs = "1";
    const asset = { ...photo, thumbUrl: "/api/library/media/v1/thumb?v=2" };
    const preview = localThumb(asset.thumbUrl);
    await show(null, asset);
    expect(img().getAttribute("src")).toBe(preview);
    expect(host.querySelectorAll("img")).toHaveLength(1);
    await act(async () => host.querySelector("button")!.click());
    const zoom = () => document.querySelector('[role="dialog"] img')?.getAttribute("src");
    expect(zoom()).toBe(preview);
    await show(original, asset);
    expect(zoom()).toBe(preview);
    await act(async () => void img().dispatchEvent(new Event("load")));
    expect(zoom()).toBe("ctlocal://media/a");
    expect(host.querySelectorAll("img")).toHaveLength(1);
  });

  it("tries an offline copy before the server and offers a retry if even the preview fails", async () => {
    await show({ state: "cached", url: "ctlocal://media/offline" });
    expect(img().getAttribute("src")).toBe("ctlocal://media/offline");
    for (const src of ["ctlocal://media/offline", "/api/library/media/v1/source", "/thumb.jpg"]) {
      expect(img().getAttribute("src")).toBe(src);
      await act(async () => void img().dispatchEvent(new Event("error")));
    }
    expect(host.textContent).toContain("Could not open photo");
    await act(async () => button("Retry")!.click());
    expect(retry).toHaveBeenCalledOnce();
    expect(img().getAttribute("src")).toBe("ctlocal://media/offline");
  });

  it("right-click on the photo keeps the window's own menu (Copy Image)", async () => {
    let blocked = false;
    host.addEventListener("contextmenu", (e) => void (blocked = e.defaultPrevented));
    await act(async () => r.render(<div onContextMenu={(e) => e.preventDefault()}><ClipImage asset={photo} fill check={original} retry={retry} /></div>));
    await act(async () => void img().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    expect(blocked).toBe(false);
  });
});
