// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { LibraryVideo } from "@/components/LibraryVideo";
import { useCaptionPlayback } from "./caption-playback";
import { useStudio, type ClipInfo } from "./store";
import { localMediaUrl } from "./local-files";
import { playbackUrls } from "./media-playback";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const key of ["macLocalHttp", "macPlaces", "macImport", "macLocalFiles"]) delete document.documentElement.dataset[key];
});

it("only expands files served by the Mac and never tries a reader twice", () => {
  const base = "http://127.0.0.1:8000/window";
  document.documentElement.dataset.macLocalHttp = base;
  const original = "ctlocal://media/a?ws=one";
  expect(playbackUrls(original, original, undefined, "/play")).toEqual([base + "/media/a?ws=one", original, "/play"]);
  expect(playbackUrls("blob:one", "ctlocal://recording/screen.mp4")).toEqual(["blob:one", "ctlocal://recording/screen.mp4"]);
});

it.each([true, false])("reuses a Review original only on a full match, then its download and the server (matches %s)", async (matches) => {
  const path = "/Volumes/Footage/cut.mp4";
  const cached = "ctlocal://media/cache";
  Object.assign(document.documentElement.dataset, { macPlaces: "1", macImport: "1", macLocalFiles: "3" });
  vi.stubGlobal("localStorage", { getItem: (k: string) => k === "review-original:v1" ? path : null });
  const postMessage = vi.fn(async (ask: string) => ask.startsWith("places:check:")
    ? { versions: { v1: { state: "cached", url: cached } }, originals: { v1: "abc" } }
    : { hashes: { [path]: matches ? "abc" : "different" } });
  vi.stubGlobal("webkit", { messageHandlers: { thisMac: { postMessage } } });
  const host = document.createElement("div");
  const root = createRoot(host);
  const failed = vi.fn();
  try {
    await act(async () => root.render(<LibraryVideo libraryId="lib" versionId="v1" fragment="#t=0,5" onError={failed} />));
    const el = host.querySelector("video")!;
    const error = () => act(() => void el.dispatchEvent(new Event("error")));
    if (matches) {
      expect(el.getAttribute("src")).toBe(localMediaUrl(path) + "#t=0,5");
      error();
    }
    expect(el.getAttribute("src")).toBe(cached + "#t=0,5");
    el.currentTime = 3;
    el.playbackRate = 1.5;
    error();
    expect(el.getAttribute("src")).toBe("/api/library/media/v1/play#t=0,5");
    el.currentTime = 0;
    el.playbackRate = 1;
    act(() => void el.dispatchEvent(new Event("loadedmetadata")));
    expect(el.currentTime).toBe(3);
    expect(el.playbackRate).toBe(1.5);
    expect(failed).not.toHaveBeenCalled();
    error();
    expect(failed).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it("keeps a fresh caption drop in memory and reopens the same version from disk before its editing copy", async () => {
  const initial = useStudio.getState();
  const server = "/api/projects/p/clips/c/video";
  const media = { libraryId: "lib", versionId: "v" };
  const postMessage = vi.fn(async () => ({ versions: { v: { state: "cached", url: "ctlocal://media/c" } } }));
  document.documentElement.dataset.macPlaces = "1";
  vi.stubGlobal("webkit", { messageHandlers: { thisMac: { postMessage } } });
  function Preview() {
    const play = useCaptionPlayback();
    return <video src={play.src} onError={play.onError} />;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    useStudio.setState({ videoUrl: "blob:drop", activeClipId: "c", clips: [{ id: "c", media } as ClipInfo] });
    await act(async () => root.render(<Preview />));
    const el = host.querySelector("video")!;
    expect(el.getAttribute("src")).toBe("blob:drop");
    expect(postMessage).not.toHaveBeenCalled();
    await act(async () => useStudio.setState({ videoUrl: server }));
    expect(el.getAttribute("src")).toBe("ctlocal://media/c");
    act(() => void el.dispatchEvent(new Event("error")));
    expect(el.getAttribute("src")).toBe(server);
  } finally {
    act(() => root.unmount());
    useStudio.setState(initial);
  }
});
