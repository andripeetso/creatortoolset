// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaceCheck } from "@contracts/places";
import { awayLine, editorProxy, editorSource, localOf, pickSource, type Here, useHere } from "./here";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const root = { key: "smb://office-nas/footage", name: "footage", server: "office-nas" };

describe("editorProxy: what the editor plays in place of a clip's original", () => {
  const card = (proxy?: { w: number; h: number; server?: true; cached?: true }) => ({ versionId: "v1", ...(proxy ? { proxy } : {}) });
  it("this computer's cached proxy first, then the server's, else none (the original plays)", () => {
    expect(editorProxy(card({ w: 1280, h: 720, server: true, cached: true }), { state: "gone", cached: "ctlocal://media/c" })).toEqual({ url: "ctlocal://media/c", w: 1280, h: 720 });
    expect(editorProxy(card({ w: 720, h: 1280, cached: true }), { state: "cached", url: "ctlocal://media/c" })).toEqual({ url: "ctlocal://media/c", w: 720, h: 1280 });
    expect(editorProxy(card({ w: 1280, h: 720, server: true }), undefined)).toEqual({ url: "/api/library/media/v1/play", w: 1280, h: 720 });
    // Upload none: the server plays nothing, and a proxy kept on another computer doesn't play here
    expect(editorProxy(card({ w: 1280, h: 720, server: true }), undefined, false)).toBeNull();
    expect(editorProxy(card({ w: 1280, h: 720, cached: true }), { state: "here", path: "/a", url: "ctlocal://media/a" })).toBeNull();
    expect(editorProxy(card(), { state: "gone", cached: "ctlocal://media/c" })).toBeNull();
  });
});

describe("editorSource: the file the editor plays for a clip", () => {
  const play = "/api/library/media/v1/play";
  it("this computer's copy of the proxy, else its own original where no proxy plays in its place, else the server's", () => {
    expect(editorSource({ state: "here", path: "/a", url: "ctlocal://media/a", cached: "ctlocal://media/c" }, true, play)).toBe("ctlocal://media/c");
    expect(editorSource({ state: "cached", url: "ctlocal://media/c" }, false, play)).toBe("ctlocal://media/c");
    expect(editorSource({ state: "here", path: "/a", url: "ctlocal://media/a" }, false, play)).toBe("ctlocal://media/a");
    // a heavy original here whose proxy the server plays: the proxy
    expect(editorSource({ state: "here", path: "/a", url: "ctlocal://media/a" }, true, play)).toBe(play);
    expect(editorSource({ state: "gone" }, false, play)).toBe(play);
    expect(editorSource(undefined, false, play)).toBe(play);
  });
});

describe("pickSource", () => {
  const rows: [PlaceCheck | undefined, ReturnType<typeof pickSource>][] = [
    [{ state: "here", path: "/Volumes/footage/a.mov", url: "ctlocal://media/x" }, { src: "ctlocal://media/x", badge: "Original" }],
    [{ state: "cached", url: "ctlocal://media/c" }, { src: "ctlocal://media/c", badge: "Proxy" }],
    [{ state: "here", path: "/Volumes/footage/a.mov", needs: "access", folder: "/Volumes/footage" }, { src: "/api/library/media/v1/play", badge: "Proxy" }],
    [{ state: "away", root }, { src: "/api/library/media/v1/play", badge: "Proxy" }],
    [{ state: "gone" }, { src: "/api/library/media/v1/play", badge: "Proxy" }],
    [undefined, { src: "/api/library/media/v1/play", badge: "Proxy" }],
    // the cache before the server's proxy, whatever else is said
    [{ state: "away", root, cached: "ctlocal://media/c" }, { src: "ctlocal://media/c", badge: "Proxy" }],
    [{ state: "gone", cached: "ctlocal://media/c" }, { src: "ctlocal://media/c", badge: "Proxy" }],
    [{ state: "here", path: "/a", needs: "access", folder: "/", cached: "ctlocal://media/c" }, { src: "ctlocal://media/c", badge: "Proxy" }],
    [{ state: "here", path: "/a", url: "ctlocal://media/a", cached: "ctlocal://media/c" }, { src: "ctlocal://media/a", badge: "Original" }],
  ];
  it.each(rows)("%j", (check, want) => expect(pickSource(check, "v1")).toEqual(want));

  it("says why the original doesn't play here", () => {
    expect(awayLine({ state: "away", root })).toBe("The original is on footage (office-nas), which isn't connected");
    expect(awayLine({ state: "gone" })).toBe("The original is missing on this computer");
    expect(awayLine({ state: "here", path: "/a", url: "ctlocal://media/a" })).toBeNull();
  });
});

describe("useHere", () => {
  let host: HTMLDivElement;
  let r: Root;
  let seen: (Here | null)[];
  let post: ReturnType<typeof vi.fn>;
  let answer: (ask: { library: string; versions: string[] }) => Here;
  function Probe({ library, ids }: { library: string | string[] | null; ids: string[] }) {
    seen.push(useHere(library, ids)[0]);
    return null;
  }
  const show = (library: string | string[] | null, ids: string[]) => act(async () => r.render(createElement(Probe, { library, ids })));
  const asks = () => post.mock.calls.map(([m]) => JSON.parse(String(m).replace(/^places:check:/, "")));
  const last = () => seen[seen.length - 1];

  beforeEach(() => {
    host = document.createElement("div");
    r = createRoot(host);
    seen = [];
    answer = ({ versions }) => Object.fromEntries(versions.map((v) => [v, { state: "here", path: `/f/${v}`, url: `ctlocal://media/${v}` } as PlaceCheck]));
    post = vi.fn(async (m: string) => ({ versions: answer(JSON.parse(m.replace(/^places:check:/, ""))) }));
    (window as unknown as { webkit: object }).webkit = { messageHandlers: { thisMac: { postMessage: post } } };
    document.documentElement.dataset.macPlaces = "1";
  });
  afterEach(async () => {
    await act(async () => r.unmount());
    delete (window as unknown as { webkit?: object }).webkit;
    delete document.documentElement.dataset.macPlaces;
  });

  it("asks nothing and has no answer without the Mac app's mark (the page plays the server's proxy, as before)", async () => {
    delete document.documentElement.dataset.macPlaces;
    await show("lib", ["v1"]);
    expect(post).not.toHaveBeenCalled();
    expect(last()).toBeNull();
  });

  it("asks once the ids are known, and again with the new answer when a disk comes or goes", async () => {
    await show("lib", ["v1"]);
    expect(asks()).toEqual([{ library: "lib", versions: ["v1"] }]);
    expect(last()?.v1).toEqual({ state: "here", path: "/f/v1", url: "ctlocal://media/v1" });
    answer = () => ({ v1: { state: "away", root } });
    await act(async () => void window.dispatchEvent(new CustomEvent("mac-places", { detail: { at: 1 } })));
    expect(post).toHaveBeenCalledTimes(2);
    expect(last()?.v1).toEqual({ state: "away", root });
    // the window back in front asks again too
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(post).toHaveBeenCalledTimes(3);
  });

  it("drops an answer for ids asked before, and asks PLACES_MAX at a time, in each library", async () => {
    let release!: () => void;
    const slow = new Promise<void>((done) => (release = done));
    post.mockImplementationOnce(async () => {
      await slow;
      return { versions: { old: { state: "gone" } } };
    });
    await show("lib", ["old"]);
    const ids = Array.from({ length: 201 }, (_, i) => `v${i}`);
    await show(["lib", "lib2"], ids);
    await act(async () => release());
    expect(last()?.old).toBeUndefined();
    expect(Object.keys(last()!)).toHaveLength(201);
    expect(asks().slice(1).map((a) => [a.library, a.versions.length])).toEqual([["lib", 200], ["lib", 1], ["lib2", 200], ["lib2", 1]]);
  });

  it("an ask that fails is an empty answer: the server's proxy plays", async () => {
    post.mockRejectedValueOnce(new Error("no"));
    await show("lib", ["v1"]);
    expect(last()).toEqual({});
  });

  it("auto-allows this Mac's own folders and retries when placesCheck returns needs=access", async () => {
    let granted = false;
    document.documentElement.dataset.macDevice = "mac_auto_1";
    const mediaPost = vi.fn(async (b: Record<string, unknown>) => {
      if (b.folderGrant) {
        granted = true;
        return { granted: true };
      }
      return { granted: [] };
    });
    (window as unknown as { webkit: { messageHandlers: Record<string, { postMessage: unknown }> } }).webkit.messageHandlers.mediaAccess = {
      postMessage: mediaPost,
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string | URL | Request) =>
      ({ ok: String(url) === "/api/devices/storage?all=1", json: async () => ({ folders: [{ id: "f1", origin: { host: "mac_auto_1", path: "/Volumes/Drive/Clips" } }] }) }) as Response,
    );
    answer = ({ versions }) =>
      Object.fromEntries(
        versions.map((v) => [
          v,
          granted
            ? ({ state: "here", path: `/Volumes/Drive/Clips/${v}.mp4`, url: `ctlocal://media/${v}` } as PlaceCheck)
            : ({ state: "here", path: `/Volumes/Drive/Clips/${v}.mp4`, needs: "access", folder: "/Volumes/Drive/Clips" } as PlaceCheck),
        ]),
      );
    try {
      await show("lib", ["v_auto"]);
      expect(mediaPost).toHaveBeenCalledWith({ folderGrant: { path: "/Volumes/Drive/Clips", folder: "f1" } });
      expect(last()?.v_auto).toEqual({ state: "here", path: "/Volumes/Drive/Clips/v_auto.mp4", url: "ctlocal://media/v_auto" });
    } finally {
      globalThis.fetch = origFetch;
      delete document.documentElement.dataset.macDevice;
    }
  });

  it("localOf with originalOnly returns only local originals and skips cached proxies", async () => {
    answer = ({ versions }) =>
      Object.fromEntries(
        versions.map((v) => {
          if (v === "v_orig") return [v, { state: "here", path: "/f/orig.mov", url: "ctlocal://media/orig" }];
          if (v === "v_cached") return [v, { state: "cached", url: "ctlocal://media/proxy" }];
          return [v, { state: "away", root, cached: "ctlocal://media/proxy2" }];
        }),
      );
    expect(await localOf(["lib"], "v_orig", true)).toBe("ctlocal://media/orig");
    expect(await localOf(["lib"], "v_cached", true)).toBeUndefined();
    expect(await localOf(["lib"], "v_away_cached", true)).toBeUndefined();
    // default (originalOnly = false) still returns cached proxies for playback
    expect(await localOf(["lib"], "v_cached")).toBe("ctlocal://media/proxy");
    expect(await localOf(["lib"], "v_away_cached")).toBe("ctlocal://media/proxy2");
  });
});
