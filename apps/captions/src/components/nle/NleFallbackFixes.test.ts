// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NleClock } from "@/lib/nle/audio";
import { withKeys, type NleTimeline } from "@/lib/nle/model";
import { NlePlayer, playedPieces, samePieces, type NleFile, type Piece } from "./NlePlayer";
import { NleRendered, RENDERED_PAUSE_DRIFT_S, RENDERED_PLAY_DRIFT_S, shouldSeekRendered } from "./NleRendered";
import { captureLaneRects, laneAtY, NleTracks, sameDragSnap, type LaneRect } from "./NleTracks";
import { canShowDualViewer, DUAL_VIEWER_MIN_WIDTH, MIN_DUAL_VIEWER_CONTAINER_WIDTH, resolveDualViewer } from "./NleViewer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("NleRendered seek guard and warm toggle", () => {
  it("shouldSeekRendered blocks when readyState < 1 or seeking === true", () => {
    expect(shouldSeekRendered({ readyState: 0, seeking: false, currentTime: 0, targetTime: 5, playing: false })).toBe(false);
    expect(shouldSeekRendered({ readyState: 0, seeking: false, currentTime: 0, targetTime: 5, playing: true })).toBe(false);
    expect(shouldSeekRendered({ readyState: 4, seeking: true, currentTime: 0, targetTime: 5, playing: false })).toBe(false);
    expect(shouldSeekRendered({ readyState: 4, seeking: true, currentTime: 0, targetTime: 5, playing: true })).toBe(false);
  });

  it("shouldSeekRendered respects separate drift thresholds for playing (0.12s) and paused (0.02s)", () => {
    expect(RENDERED_PLAY_DRIFT_S).toBe(0.12);
    expect(RENDERED_PAUSE_DRIFT_S).toBe(0.02);

    // Playing: within 0.12s -> no seek; beyond 0.12s -> seek
    expect(shouldSeekRendered({ readyState: 3, seeking: false, currentTime: 10.0, targetTime: 10.1, playing: true })).toBe(false);
    expect(shouldSeekRendered({ readyState: 3, seeking: false, currentTime: 10.0, targetTime: 10.12, playing: true })).toBe(false);
    expect(shouldSeekRendered({ readyState: 3, seeking: false, currentTime: 10.0, targetTime: 10.15, playing: true })).toBe(true);

    // Paused: within 0.02s -> no seek; beyond 0.02s -> seek
    expect(shouldSeekRendered({ readyState: 2, seeking: false, currentTime: 4.0, targetTime: 4.015, playing: false })).toBe(false);
    expect(shouldSeekRendered({ readyState: 2, seeking: false, currentTime: 4.0, targetTime: 4.02, playing: false })).toBe(false);
    expect(shouldSeekRendered({ readyState: 2, seeking: false, currentTime: 4.0, targetTime: 4.03, playing: false })).toBe(true);
  });

  it("defers seeking while readyState < 1 until loadedmetadata fires, resets err on src change, and pauses when hidden", async () => {
    const clock = new NleClock();
    clock.seek(3.5);
    let readyState = 0;
    let currentTime = 0;
    let paused = true;
    const seeks: number[] = [];
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
      paused = true;
    });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {
      paused = false;
    });
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(() => paused);
    vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockImplementation(() => readyState);
    vi.spyOn(HTMLMediaElement.prototype, "seeking", "get").mockReturnValue(false);
    vi.spyOn(HTMLMediaElement.prototype, "currentTime", "get").mockImplementation(() => currentTime);
    vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation((t: number) => {
      currentTime = t;
      seeks.push(t);
    });

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(NleRendered, { url: "/r/v1.mp4", clock, playing: false, visible: true })));

    const video = host.querySelector("video")!;
    expect(seeks).toEqual([]); // deferred because readyState === 0
    expect(host.textContent).toContain("Loading render");

    // Metadata arrives -> deferred seek runs immediately
    readyState = 2;
    await act(async () => void video.dispatchEvent(new Event("loadeddata")));
    expect(seeks).toEqual([3.5]);
    expect(host.textContent).not.toContain("Loading render");

    // Error shows fallback text; changing url clears error cleanly
    await act(async () => void video.dispatchEvent(new Event("error")));
    expect(host.textContent).toContain("Render failed to load");
    clock.play(1);
    clock.ready(); // the video follows a running clock; a stopped clock keeps it paused
    await act(async () => root.render(createElement(NleRendered, { url: "/r/v2.mp4", clock, playing: true, visible: true })));
    expect(host.textContent).not.toContain("Render failed to load");
    expect(paused).toBe(false);

    // Hiding keeps <video> mounted (no teardown) and pauses it without seeking on clock ticks
    await act(async () => root.render(createElement(NleRendered, { url: "/r/v2.mp4", clock, playing: true, visible: false })));
    expect(host.querySelector("video")).toBe(video);
    const seeksBeforeHide = seeks.length;
    clock.seek(8.0);
    expect(seeks.length).toBe(seeksBeforeHide);
    expect(pauseSpy).toHaveBeenCalled();

    act(() => root.unmount());
  });
});

describe("NlePlayer videoActive pause while Rendered is showing", () => {
  it("skips video decoding when videoActive is false while keeping timeline audio enabled on NleClock", async () => {
    const tl: NleTimeline = withKeys({
      timeline: { fps: 25, width: 1080, height: 1920 },
      sources: { a: { fps: 25 } },
      tracks: {
        V1: { items: [{ src: "a", rec: 0, len: 50, in: 0, link: 1 }] },
        A1: { items: [{ src: "a", rec: 0, len: 50, in: 0, link: 1 }] },
      },
    } as unknown as NleTimeline);

    const createdVideos: HTMLVideoElement[] = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (tag === "video") createdVideos.push(el as HTMLVideoElement);
      return el;
    }) as typeof document.createElement);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const raf = { cb: null as FrameRequestCallback | null };
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => ((raf.cb = cb), 1));
    vi.stubGlobal("cancelAnimationFrame", () => void (raf.cb = null));

    const clock = new NleClock();
    const urlOf = (): NleFile => ({ url: "/m/a.mp4" });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(NlePlayer, { tl, clock, rate: 1, urlOf, nameOf: () => "a", videoActive: false })));

    // Run several RAF ticks while videoActive is false -> zero hidden <video> streams created, audio clock stays armed
    for (let i = 0; i < 5; i++) raf.cb?.(i * 16);
    expect(createdVideos).toHaveLength(0);
    expect(clock.sound).toBe(true);

    act(() => root.unmount());
  });
});

describe("Timeline drag cached lane rects, deduplication, and stable Option-drag keys", () => {
  const lanes: LaneRect[] = [
    { id: "V2", top: 100, bottom: 154 },
    { id: "V1", top: 154, bottom: 208 },
    { id: "A1", top: 208, bottom: 248 },
    { id: "A2", top: 248, bottom: 288 },
  ];

  it("laneAtY hit-tests cached lane rects accurately including vertical scroll delta", () => {
    expect(laneAtY(lanes, 120)).toBe("V2");
    expect(laneAtY(lanes, 180)).toBe("V1");
    expect(laneAtY(lanes, 220)).toBe("A1");
    expect(laneAtY(lanes, 270)).toBe("A2");
    expect(laneAtY(lanes, 50)).toBeNull();
    expect(laneAtY(lanes, 400)).toBeNull();

    // Scrolled down 54px since pointerdown: pointer at clientY=120 now corresponds to y=174 -> V1
    expect(laneAtY(lanes, 120, 54)).toBe("V1");
    // Shared boundary 154 prefers the current track to prevent flicker
    expect(laneAtY(lanes, 154, 0, "V1")).toBe("V1");
    expect(laneAtY(lanes, 154, 0, "V2")).toBe("V2");
  });

  it("captureLaneRects collects data-lane elements without elementFromPoint", () => {
    const container = document.createElement("div");
    const v2 = document.createElement("div");
    const v1 = document.createElement("div");
    v2.setAttribute("data-lane", "V2");
    v1.setAttribute("data-lane", "V1");
    vi.spyOn(v2, "getBoundingClientRect").mockReturnValue({ top: 10, bottom: 64, left: 0, right: 500, width: 500, height: 54, x: 0, y: 10, toJSON: () => ({}) });
    vi.spyOn(v1, "getBoundingClientRect").mockReturnValue({ top: 64, bottom: 118, left: 0, right: 500, width: 500, height: 54, x: 0, y: 64, toJSON: () => ({}) });
    container.append(v2, v1);
    expect(captureLaneRects(container)).toEqual([
      { id: "V2", top: 10, bottom: 64 },
      { id: "V1", top: 64, bottom: 118 },
    ]);
  });

  it("sameDragSnap skips duplicate snapped targets and detects any field change", () => {
    const base = { deltaFrame: 25, targetTrack: "V1", copy: false, roll: false };
    expect(sameDragSnap(null, base)).toBe(false);
    expect(sameDragSnap(base, { deltaFrame: 25, targetTrack: "V1", copy: false })).toBe(true);
    expect(sameDragSnap(base, { deltaFrame: 26, targetTrack: "V1", copy: false })).toBe(false);
    expect(sameDragSnap(base, { deltaFrame: 25, targetTrack: "V2", copy: false })).toBe(false);
    expect(sameDragSnap(base, { deltaFrame: 25, targetTrack: "V1", copy: true })).toBe(false);
    expect(sameDragSnap(base, { deltaFrame: 25, targetTrack: "V1", copy: false, roll: true })).toBe(false);
  });

  it("coalesces rapid drag moves per rAF, skips duplicate snapped frames, and keeps stable keys on Option-drag copy", async () => {
    const tl: NleTimeline = withKeys({
      timeline: { fps: 25 },
      sources: { a: { path: "/m/a.mp4" } },
      tracks: { V1: { items: [{ src: "a", rec: 0, len: 50, in: 0 }] }, A1: { items: [] } },
    } as unknown as NleTimeline);

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, right: 1000, width: 1000, top: 0, bottom: 40, height: 40, x: 0, y: 0, toJSON: () => ({}) });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const onLive = vi.fn();
    const onCommit = vi.fn();
    const onSelect = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(NleTracks, {
      tl,
      time: 0,
      clock: new NleClock(),
      selected: [],
      tool: "select",
      snap: false,
      marks: [null, null],
      onSeek: () => {},
      onSelect,
      onLive,
      onCommit,
      onBlade: () => {},
      onMenu: () => {},
      onTrack: () => {},
      nameOf: (i) => i.src,
      zoomKeys: { current: null },
    })));

    const clip = host.querySelector("[data-clip]")!;
    const send = (type: string, clientX: number, altKey = true) =>
      act(() => void clip.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, clientY: 10, button: 0, buttons: 1, altKey })));

    await send("pointerdown", 500, true);
    // Burst of 4 pointermove events within a single frame -> only leading-edge fires immediately, others coalesce
    await send("pointermove", 700, true);
    await send("pointermove", 710, true);
    await send("pointermove", 720, true);
    await send("pointermove", 900, true);
    expect(onLive).toHaveBeenCalledTimes(1);
    const firstPreview = onLive.mock.calls[0]![0] as NleTimeline;
    const firstCopyKey = firstPreview.tracks.V1.items.find((i) => i._k !== tl.tracks.V1.items[0]!._k)!._k!;

    // Next rAF flushes the coalesced final sample (900) and reuses the EXACT same copy key
    await act(async () => {
      const cb = rafQueue.shift();
      cb?.(16);
    });
    expect(onLive).toHaveBeenCalledTimes(2);
    const secondPreview = onLive.mock.calls[1]![0] as NleTimeline;
    const secondCopyKey = secondPreview.tracks.V1.items.find((i) => i._k !== tl.tracks.V1.items[0]!._k)!._k!;
    expect(secondCopyKey).toBe(firstCopyKey);

    // Same position on next rAF -> deduplicated by sameDragSnap, no extra onLive call
    await send("pointermove", 900, true);
    await act(async () => {
      const cb = rafQueue.shift();
      cb?.(32);
    });
    expect(onLive).toHaveBeenCalledTimes(2);

    // Commit on pointerup preserves stable copy key and selects it
    expect(onCommit).not.toHaveBeenCalled();
    await send("pointerup", 900, true);
    expect(onCommit).toHaveBeenCalledTimes(1);
    const committed = onCommit.mock.calls[0]![0] as NleTimeline;
    expect(committed.tracks.V1.items.some((i) => i._k === firstCopyKey)).toBe(true);
    expect(onSelect).toHaveBeenLastCalledWith([firstCopyKey]);

    act(() => root.unmount());
  });
});

describe("Dual Viewer auto-enable logic on desktop vs narrow viewport", () => {
  it("canShowDualViewer requires viewport width >= 1024px", () => {
    expect(DUAL_VIEWER_MIN_WIDTH).toBe(1024);
    expect(canShowDualViewer(375)).toBe(false);
    expect(canShowDualViewer(768)).toBe(false);
    expect(canShowDualViewer(1023)).toBe(false);
    expect(canShowDualViewer(1024)).toBe(true);
    expect(canShowDualViewer(1440)).toBe(true);
  });

  it("resolveDualViewer auto-enables on desktop when a source clip is opened and falls back on narrow screens", () => {
    // Desktop auto: off until a source clip opens, then automatically ON
    expect(resolveDualViewer({ viewportWidth: 1440, userPref: null, hasSource: false })).toBe(false);
    expect(resolveDualViewer({ viewportWidth: 1440, userPref: null, hasSource: true })).toBe(true);
    expect(resolveDualViewer({ viewportWidth: 1024, userPref: null, hasSource: true })).toBe(true);

    // Narrow viewport (< 1024px): always falls back to single-pane tabs, even with source or explicit pref
    expect(resolveDualViewer({ viewportWidth: 900, userPref: null, hasSource: true })).toBe(false);
    expect(resolveDualViewer({ viewportWidth: 390, userPref: true, hasSource: true })).toBe(false);

    // Desktop explicit user toggle works anytime (even before opening a source clip, or to turn off)
    expect(resolveDualViewer({ viewportWidth: 1440, userPref: true, hasSource: false })).toBe(true);
    expect(resolveDualViewer({ viewportWidth: 1440, userPref: false, hasSource: true })).toBe(false);

    // Beside chat: stays single-pane by default to preserve room, unless user explicitly toggles Dual on desktop
    expect(resolveDualViewer({ viewportWidth: 1440, userPref: null, hasSource: true, besideChat: true })).toBe(false);
    expect(resolveDualViewer({ viewportWidth: 1440, userPref: true, hasSource: true, besideChat: true })).toBe(true);
  });

  it("resolveDualViewer and canShowDualViewer enforce MIN_DUAL_VIEWER_CONTAINER_WIDTH (560px) on a 1024px viewport", () => {
    expect(MIN_DUAL_VIEWER_CONTAINER_WIDTH).toBe(560);

    // Unmeasured container (null/undefined/0) falls back to viewportWidth >= 1024
    expect(canShowDualViewer(1024, null)).toBe(true);
    expect(canShowDualViewer(1024, 0)).toBe(true);
    expect(resolveDualViewer({ viewportWidth: 1024, containerWidth: null, userPref: null, hasSource: true })).toBe(true);

    // Measured container < 560px on a 1024px viewport blocks Dual Viewer even with source or explicit userPref
    expect(canShowDualViewer(1024, 408)).toBe(false);
    expect(canShowDualViewer(1024, 559)).toBe(false);
    expect(resolveDualViewer({ viewportWidth: 1024, containerWidth: 408, userPref: null, hasSource: true })).toBe(false);
    expect(resolveDualViewer({ viewportWidth: 1024, containerWidth: 559, userPref: true, hasSource: true })).toBe(false);

    // Measured container >= 560px on a 1024px viewport allows Dual Viewer
    expect(canShowDualViewer(1024, 560)).toBe(true);
    expect(resolveDualViewer({ viewportWidth: 1024, containerWidth: 560, userPref: null, hasSource: true })).toBe(true);
    expect(resolveDualViewer({ viewportWidth: 1024, containerWidth: 720, userPref: true, hasSource: false })).toBe(true);
  });
});

describe("NleRendered hidden-to-visible sync and reverse playback wakeup", () => {
  it("syncs readyState >= 2 and v.error immediately when switching visible: false -> true", async () => {
    const clock = new NleClock();
    let readyState = 0;
    let error: MediaError | null = null;
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
    vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockImplementation(() => readyState);
    vi.spyOn(HTMLMediaElement.prototype, "error", "get").mockImplementation(() => error);
    vi.spyOn(HTMLMediaElement.prototype, "seeking", "get").mockReturnValue(false);

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);

    // Mounted hidden while video finishes loading in the background (no loadeddata listener attached while hidden)
    await act(async () => root.render(createElement(NleRendered, { url: "/r/a.mp4", clock, playing: false, visible: false })));
    readyState = 2;

    // Becoming visible must immediately sync readyState >= 2 and clear "Loading render…" without needing a new media event
    await act(async () => root.render(createElement(NleRendered, { url: "/r/a.mp4", clock, playing: false, visible: true })));
    expect(host.textContent).not.toContain("Loading render");
    expect(host.textContent).not.toContain("Render failed to load");

    // New URL mounted hidden and errors before user switches to Rendered
    readyState = 0;
    await act(async () => root.render(createElement(NleRendered, { url: "/r/bad.mp4", clock, playing: false, visible: false })));
    error = { code: 4 } as MediaError;

    // Becoming visible must immediately surface the error state instead of getting stuck on "Loading render…"
    await act(async () => root.render(createElement(NleRendered, { url: "/r/bad.mp4", clock, playing: false, visible: true })));
    expect(host.textContent).toContain("Render failed to load");
    expect(host.textContent).not.toContain("Loading render");

    act(() => root.unmount());
  });

  it("wakes waiting clock immediately on reverse playback (rate < 0) when readyState >= 2", async () => {
    const clock = new NleClock();
    clock.seek(2);
    clock.play(-1);
    expect(clock.state).toBe("waiting");

    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
    vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(2);
    vi.spyOn(HTMLMediaElement.prototype, "seeking", "get").mockReturnValue(false);
    vi.spyOn(HTMLMediaElement.prototype, "currentTime", "get").mockReturnValue(2);

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(NleRendered, { url: "/r/rev.mp4", clock, playing: true, rate: -1, visible: true })));

    expect(clock.state).toBe("running");
    expect(playSpy).not.toHaveBeenCalled();

    act(() => root.unmount());
  });
});

describe("samePieces audio-only edit stability", () => {
  it("keeps equality across video-only timeline changes and breaks on gain/fade/env/speed/url changes", () => {
    const tlA: NleTimeline = withKeys({
      timeline: { fps: 25 },
      sources: { a: { path: "/m/a.mp4", fps: 25 }, b: { path: "/m/b.wav", fps: 25 } },
      tracks: {
        V1: { items: [{ src: "a", rec: 0, len: 50, in: 0, zoom: 1 }] },
        A1: { items: [{ src: "b", rec: 0, len: 50, in: 0 }] },
      },
    } as unknown as NleTimeline);

    // Video-only edit (zoom / position change on V1) preserves identical audio pieces
    const tlVideoEdit: NleTimeline = {
      ...tlA,
      tracks: {
        ...tlA.tracks,
        V1: { ...tlA.tracks.V1, items: [{ ...tlA.tracks.V1.items[0]!, zoom: 1.4, pan: 20 }] },
      },
    };
    const urlOf = (src: string): NleFile => ({ url: src === "b" ? "/m/b.wav" : "/m/a.mp4" });
    const piecesA = playedPieces(tlA, urlOf);
    const piecesVideoEdit = playedPieces(tlVideoEdit, urlOf);
    expect(piecesA).not.toBe(piecesVideoEdit);
    expect(samePieces(piecesA, piecesVideoEdit)).toBe(true);

    const base: Piece = {
      key: "p1",
      track: "A1",
      src: "b",
      at: 0,
      offset: 0,
      dur: 2,
      speed: 1,
      gain: 1,
      fadeIn: 0.1,
      fadeOut: 0.2,
      env: [[0, 1], [1, 0.5]],
      url: "/m/b.wav",
      owner: "p1",
    };

    expect(samePieces([base], [{ ...base, env: [[0, 1], [1, 0.5]] }])).toBe(true);
    expect(samePieces([base], [{ ...base, gain: 0.5 }])).toBe(false);
    expect(samePieces([base], [{ ...base, fadeIn: 0.3 }])).toBe(false);
    expect(samePieces([base], [{ ...base, fadeOut: 0.4 }])).toBe(false);
    expect(samePieces([base], [{ ...base, env: [[0, 1], [1, 0.25]] }])).toBe(false);
    expect(samePieces([base], [{ ...base, env: [[0, 1]] }])).toBe(false);
    expect(samePieces([base], [{ ...base, speed: 1.5 }])).toBe(false);
    expect(samePieces([base], [{ ...base, url: "/m/other.wav" }])).toBe(false);
  });
});

describe("NleTracks synchronous pendingMove flush on pointerup", () => {
  it("flushes a queued pendingMove on pointerup without waiting for the scheduled rAF", async () => {
    const tl: NleTimeline = withKeys({
      timeline: { fps: 25 },
      sources: { a: { path: "/m/a.mp4" } },
      tracks: { V1: { items: [{ src: "a", rec: 0, len: 50, in: 0 }] }, A1: { items: [] } },
    } as unknown as NleTimeline);

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, right: 1000, width: 1000, top: 0, bottom: 100, height: 100, x: 0, y: 0, toJSON: () => ({}) });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    const rafQueue: FrameRequestCallback[] = [];
    const cancelSpy = vi.fn();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", cancelSpy);

    const onLive = vi.fn();
    const onCommit = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(NleTracks, {
      tl,
      time: 0,
      clock: new NleClock(),
      selected: [],
      tool: "select",
      snap: false,
      marks: [null, null],
      onSeek: () => {},
      onSelect: () => {},
      onLive,
      onCommit,
      onBlade: () => {},
      onMenu: () => {},
      onTrack: () => {},
      nameOf: (i) => i.src,
      zoomKeys: { current: null },
    })));

    const clip = host.querySelector("[data-clip]")!;
    const send = (type: string, clientX: number) =>
      act(() => void clip.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, clientY: 50, button: 0, buttons: 1 })));

    await send("pointerdown", 100);
    // Leading-edge move runs immediately and schedules rAF; subsequent move queues into pendingMove
    await send("pointermove", 200);
    const firstRec = (onLive.mock.calls[0]![0] as NleTimeline).tracks.V1.items[0]!.rec;
    await send("pointermove", 500);
    expect(onLive).toHaveBeenCalledTimes(1);
    expect(rafQueue.length).toBe(1);

    // Release immediately WITHOUT flushing rafQueue -> pointerup must cancel rAF and commit the queued 500px position
    await send("pointerup", 500);
    expect(cancelSpy).toHaveBeenCalled();
    expect(onCommit).toHaveBeenCalledTimes(1);
    const committedRec = (onCommit.mock.calls[0]![0] as NleTimeline).tracks.V1.items[0]!.rec;
    expect(committedRec).toBeGreaterThan(firstRec);

    act(() => root.unmount());
  });
});
