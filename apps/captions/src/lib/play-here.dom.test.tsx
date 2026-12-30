// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fastLocalUrl, localMediaUrl } from "./local-files";
import { usePlayFrom, useReviewPlay, type Local } from "./play-here";

// The player's src as the hook gives it: asked for first in the Mac app, the server's when a local file fails, and never
// the last file's src for a new one.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let now: ReturnType<typeof usePlayFrom>;
const shown: (string | undefined)[] = [];
const flush = () => act(async () => new Promise<void>((done) => setTimeout(done, 0)));

function Player({ server, local }: { server: string; local: Local | undefined | (() => Promise<Local | undefined>) }) {
  now = usePlayFrom(server, local);
  shown.push(now.src);
  return null;
}
const show = (server: string, local?: Local | (() => Promise<Local | undefined>)) => act(() => root.render(<Player server={server} local={local} />));

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  shown.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete document.documentElement.dataset.macPlaces;
});

describe("a player's src", () => {

  it("in the Mac app: nothing while asked, the local file once found, the server's after the local file fails", async () => {
    document.documentElement.dataset.macPlaces = "1";
    await show("/play/1", () => Promise.resolve("ctlocal://media/one"));
    expect(shown[0]).toBeUndefined();
    await flush();
    expect(now.src).toBe("ctlocal://media/one");
    act(() => void now.onError());
    expect(now.src).toBe("/play/1");
    // the server copy failing too stays on it (no loop back to the local file)
    act(() => void now.onError());
    expect(now.src).toBe("/play/1");
  });

  it("a new file never starts with the last file's src", async () => {
    document.documentElement.dataset.macPlaces = "1";
    await show("/play/1", () => Promise.resolve("ctlocal://media/one"));
    await flush();
    shown.length = 0;
    await show("/play/2", () => Promise.resolve("ctlocal://media/two"));
    expect(shown).not.toContain("ctlocal://media/one");
    await flush();
    expect(now.src).toBe("ctlocal://media/two");
  });
});

describe("useReviewPlay on-demand Mac caching", () => {
  afterEach(() => {
    delete document.documentElement.dataset.macLocalFiles;
    delete document.documentElement.dataset.macReviewCache;
    delete document.documentElement.dataset.macLocalHttp;
    vi.unstubAllGlobals();
    delete (window as unknown as { webkit?: unknown }).webkit;
  });

  const answering = (replies: unknown[]) => {
    let calls = 0;
    (window as unknown as { webkit?: unknown }).webkit = {
      messageHandlers: { mediaAccess: { postMessage: async () => replies[Math.min(calls++, replies.length - 1)] } },
    };
  };

  it("opens a completed Review download while verifying a large upload and keeps it attached", async () => {
    Object.assign(document.documentElement.dataset, { macLocalFiles: "3", macReviewCache: "1", macImport: "1" });
    const path = "/Volumes/Footage/cut.mp4";
    const cached = "/r/.reviews/cut.mp4";
    let finish!: (result: unknown) => void;
    const hash = new Promise((resolve) => { finish = resolve; });
    const postMessage = vi.fn(async (ask) => ask.reviewCache
      ? { state: "ready", path: cached } : { states: { [path]: "here" } });
    vi.stubGlobal("webkit", { messageHandlers: { mediaAccess: { postMessage }, thisMac: { postMessage: () => hash } } });
    vi.stubGlobal("fetch", async () => new Response(null, { status: 206 }));
    function ReviewPlayer() {
      const play = useReviewPlay("/api/review/assets/a1/v/1/play", { path, bytes: 100, sha256: "abc" }, { bytes: 100 });
      return <button onClick={play.onError}>{play.src}</button>;
    }
    try {
      await act(async () => root.render(<ReviewPlayer />));
      expect(host.textContent).toBe(localMediaUrl(cached));
      expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ reviewCache: expect.objectContaining({ checkOnly: true }) }));
      await act(async () => finish({ hashes: { [path]: "abc" } }));
      expect(host.textContent).toBe(localMediaUrl(cached));
      act(() => host.querySelector("button")!.click());
      expect(host.textContent).toBe(localMediaUrl(path));
    } finally {
      delete document.documentElement.dataset.macImport;
    }
  });

  it("checks the same path again when the viewer picks it after a failure", async () => {
    document.documentElement.dataset.macLocalFiles = "3";
    const path = "/Volumes/Footage/cut.mp4";
    const postMessage = vi.fn().mockResolvedValue({ states: { [path]: "here" } });
    vi.stubGlobal("webkit", { messageHandlers: { mediaAccess: { postMessage } } });
    vi.stubGlobal("fetch", async () => new Response(null, { status: 206, headers: { "Content-Range": "bytes 0-0/100" } }));
    await show("/play", { path, bytes: 100, selection: "first" });
    await flush();
    expect(now.src).toBe(localMediaUrl(path));
    act(() => void now.onError());
    expect(now.src).toBe("/play");
    await show("/play", { path, bytes: 100, selection: "again" });
    await flush();
    expect(now.src).toBe(localMediaUrl(path));
    expect(postMessage).toHaveBeenCalledTimes(2);
  });

  it("keeps streaming until a newly available original is verified and saves the position at the switch", async () => {
    Object.assign(document.documentElement.dataset, { macLocalFiles: "3", macReviewCache: "1" });
    const target = "/api/review/assets/a1/v/1/play";
    const path = "/Volumes/Footage/cut.mp4";
    const postMessage = vi.fn().mockResolvedValueOnce({ state: "downloading", received: 1, total: 100 })
      .mockResolvedValueOnce({ states: { [path]: "here" } });
    vi.stubGlobal("webkit", { messageHandlers: { mediaAccess: { postMessage } } });
    let verify!: (response: Response) => void;
    const allowed = new Promise<Response>((resolve) => { verify = resolve; });
    vi.stubGlobal("fetch", (url: string) => url === target ? allowed :
      new Response(null, { status: 206, headers: { "Content-Range": "bytes 0-0/100" } }));
    const save = vi.fn();
    function ReviewPlayer({ local }: { local?: Local }) {
      const state = useReviewPlay(target, local, { bytes: 100, onBeforeUpgrade: save });
      return <span>{state.src}</span>;
    }
    await act(async () => root.render(<ReviewPlayer />));
    await act(async () => root.render(<ReviewPlayer local={{ path, bytes: 100 }} />));
    expect(host.textContent).toBe(target);
    expect(save).not.toHaveBeenCalled();
    await act(async () => verify(new Response(null, { status: 206 })));
    expect(save).toHaveBeenCalledOnce();
    expect(host.textContent).toBe(localMediaUrl(path));
  });

  it("releases a late download only after the selected original decodes", async () => {
    Object.assign(document.documentElement.dataset, { macLocalFiles: "3", macReviewCache: "1" });
    const target = "/api/review/assets/a1/v/3/play";
    const local = localMediaUrl("/Volumes/Footage/cut.mp4");
    const el = document.createElement("video");
    let currentSrc = target;
    Object.defineProperty(el, "currentSrc", { get: () => currentSrc });
    let answer!: (value: unknown) => void;
    const postMessage = vi.fn().mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    vi.stubGlobal("webkit", { messageHandlers: { mediaAccess: { postMessage } } });
    function ReviewPlayer({ src }: { src?: string }) {
      useReviewPlay(target, src, { bytes: 100, video: { current: el } });
      return null;
    }
    await act(async () => root.render(<ReviewPlayer />));
    const { player } = postMessage.mock.calls[0][0].reviewCache;
    await act(async () => root.render(<ReviewPlayer src={local} />));
    await act(async () => void el.dispatchEvent(new Event("loadeddata")));
    expect(postMessage).toHaveBeenCalledOnce();
    currentSrc = local;
    await act(async () => void el.dispatchEvent(new Event("loadeddata")));
    expect(postMessage).toHaveBeenCalledOnce();
    await act(async () => answer({ state: "downloading", received: 10, total: 100 }));
    expect(postMessage).toHaveBeenLastCalledWith({ reviewRelease: { target, player, local: true } });
  });

  it("falls back for an unsupported original without disabling fast playback for other files", async () => {
    const base = "http://127.0.0.1:5000/tok";
    Object.assign(document.documentElement.dataset, { macLocalFiles: "3", macLocalHttp: base });
    const el = document.createElement("video");
    Object.defineProperty(el, "error", { value: { code: 4 } });
    function ReviewPlayer() {
      const state = useReviewPlay("/play", localMediaUrl("/cut.mov"), { bytes: 100, video: { current: el } });
      return <button onClick={state.onError}>{state.src}</button>;
    }
    await act(async () => root.render(<ReviewPlayer />));
    expect(host.textContent).toContain(base);
    act(() => host.querySelector("button")!.click());
    expect(host.textContent).toBe("/play");
    expect(fastLocalUrl(localMediaUrl("/other.mp4"))).toContain(base);
  });

  it("waits for a pause before switching a playing stream to the cached copy", async () => {
    document.documentElement.dataset.macLocalFiles = "3";
    document.documentElement.dataset.macReviewCache = "1";
    answering([{ state: "downloading", received: 10, total: 100 }, { state: "ready", path: "/r/.reviews/dl-p.mp4" }]);
    const el = document.createElement("video");
    Object.defineProperty(el, "paused", { configurable: true, get: () => false });
    let state!: ReturnType<typeof useReviewPlay>;
    let upgraded = 0;
    function ReviewPlayer() {
      state = useReviewPlay("/api/review/assets/a1/v/3/play", undefined, {
        bytes: 100, video: { current: el }, onBeforeUpgrade: () => upgraded++, serves: async () => true,
      });
      return null;
    }
    await act(async () => root.render(<ReviewPlayer />));
    await act(async () => new Promise<void>((r) => setTimeout(r, 1100)));
    expect(state.src).toBe("/api/review/assets/a1/v/3/play");
    expect(state.cacheStatus).toEqual({ state: "ready" });
    expect(upgraded).toBe(0);
    await act(async () => void el.dispatchEvent(new Event("pause")));
    expect(upgraded).toBe(1);
    expect(state.src).toBe(localMediaUrl("/r/.reviews/dl-p.mp4"));
  });

  it("plays a cached copy from the window's loopback server, and from ctlocal:// once that fails", async () => {
    document.documentElement.dataset.macLocalFiles = "3";
    document.documentElement.dataset.macReviewCache = "1";
    document.documentElement.dataset.macLocalHttp = "http://127.0.0.1:5000/tok";
    answering([{ state: "ready", path: "/r/.reviews/dl-q.mp4" }]);
    let state!: ReturnType<typeof useReviewPlay>;
    function ReviewPlayer() {
      state = useReviewPlay("/api/review/assets/a1/v/4/play", undefined, { bytes: 100, serves: async () => true });
      return null;
    }
    await act(async () => root.render(<ReviewPlayer />));
    await flush();
    const ctl = localMediaUrl("/r/.reviews/dl-q.mp4");
    expect(state.src).toBe(`http://127.0.0.1:5000/tok/media/${ctl.slice("ctlocal://media/".length)}`);
    expect(state.cacheStatus).toEqual({ state: "local" });
    act(() => void state.onError());
    expect(state.src).toBe(ctl);
  });

  it("streams while downloading, invokes onBeforeUpgrade before switching to ctlocal://, and falls back on local error", async () => {
    document.documentElement.dataset.macLocalFiles = "3";
    document.documentElement.dataset.macReviewCache = "1";
    const replies = [
      { state: "downloading", received: 50, total: 100 },
      { state: "ready", path: "/Users/test/proxies/admin/.reviews/dl-abc.mp4" },
    ];
    let calls = 0;
    (window as unknown as { webkit?: unknown }).webkit = {
      messageHandlers: {
        mediaAccess: {
          postMessage: async () => replies[Math.min(calls++, replies.length - 1)],
        },
      },
    };
    let state!: ReturnType<typeof useReviewPlay>;
    let upgraded = 0;
    function ReviewPlayer({ server, allowed = true }: { server: string; allowed?: boolean }) {
      state = useReviewPlay(server, undefined, {
        bytes: 100,
        onBeforeUpgrade: () => upgraded++,
        serves: async () => allowed,
      });
      return null;
    }
    const serverUrl = "/api/review/assets/a1/v/1/play?c=1";
    await act(async () => root.render(<ReviewPlayer server={serverUrl} />));
    await flush();
    expect(state.src).toBe(serverUrl);
    expect(state.cacheStatus).toEqual({ state: "caching", pct: 50 });
    expect(upgraded).toBe(0);

    // Wait for the 1s poll to observe "ready"
    await act(async () => new Promise<void>((r) => setTimeout(r, 1100)));
    expect(upgraded).toBe(1);
    expect(state.src).toBe(localMediaUrl("/Users/test/proxies/admin/.reviews/dl-abc.mp4"));
    expect(state.cacheStatus).toEqual({ state: "local" });

    // Local playback error falls back to server URL without looping back
    act(() => void state.onError());
    expect(state.src).toBe(serverUrl);
    expect(state.cacheStatus).toBeNull();

    // Cached file whose server access was revoked goes back to the server's copy once the server answers
    const revokedUrl = "/api/review/assets/a1/v/2/play?c=2";
    await act(async () => root.render(<ReviewPlayer server={revokedUrl} allowed={false} />));
    await flush();
    expect(state.src).toBe(revokedUrl);
    expect(state.cacheStatus).toBeNull();
  });

  it("retries after a transient cache error and surfaces disk_away / no_space", async () => {
    vi.useFakeTimers();
    try {
      document.documentElement.dataset.macLocalFiles = "3";
      document.documentElement.dataset.macReviewCache = "1";
      answering([
        { state: "error", error: "incomplete download" },
        { state: "ready", path: "/r/.reviews/dl-retry.mp4" },
      ]);
      let state!: ReturnType<typeof useReviewPlay>;
      function ReviewPlayer({ server }: { server: string }) {
        state = useReviewPlay(server, undefined, { bytes: 100, serves: async () => true });
        return null;
      }
      await act(async () => root.render(<ReviewPlayer server="/api/review/assets/a1/v/5/play?c=5" />));
      await act(async () => { await Promise.resolve(); });
      expect(state.src).toBe("/api/review/assets/a1/v/5/play?c=5");
      expect(state.cacheStatus).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      expect(state.src).toBe(localMediaUrl("/r/.reviews/dl-retry.mp4"));
      expect(state.cacheStatus).toEqual({ state: "local" });

      answering([{ state: "disk_away" }, { state: "ready", path: "/r/.reviews/dl-disk.mp4" }]);
      await act(async () => root.render(<ReviewPlayer server="/api/review/assets/a1/v/6/play?c=6" />));
      await act(async () => { await Promise.resolve(); });
      expect(state.cacheStatus).toEqual({ state: "disk_away" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(state.src).toBe(localMediaUrl("/r/.reviews/dl-disk.mp4"));
      expect(state.cacheStatus).toEqual({ state: "local" });

      answering([{ state: "no_space" }]);
      await act(async () => root.render(<ReviewPlayer server="/api/review/assets/a1/v/7/play?c=7" />));
      await act(async () => { await Promise.resolve(); });
      expect(state.cacheStatus).toEqual({ state: "no_space" });
    } finally {
      vi.useRealTimers();
    }
  });
});
