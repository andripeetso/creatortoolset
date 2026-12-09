// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewPlayPlan, ReviewSlotContext, ReviewTimelineSlot } from "@/lib/plugin";
import { ReviewSlotBridge } from "@/lib/review-slots";
import { loudest, peaks, wavePeaks } from "@/lib/waveform";
import type { TimelineView } from "@contracts/edit-timeline";
import ReviewEdits from "./ReviewEdits";

// the lane peaks are decoded from the sound in the browser: a stand-in here (happy-dom has no audio decoder)
vi.mock("@/lib/waveform", () => ({
  peaks: vi.fn(async () => new Float32Array([0.5])),
  wavePeaks: vi.fn(async () => new Float32Array([0.5])),
  loudest: vi.fn(() => new Float32Array([0.7])),
  whenIdle: vi.fn(() => null),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// The saved copy that follows the server (lib/local-cache) is a stand-in: it loads once, and `followed.set` is the
// server saying the edit's steps moved.
const followed = vi.hoisted(() => ({ set: (_: unknown) => {} }));
vi.mock("@/lib/local-cache", async () => {
  const { useEffect, useState } = await vi.importActual<typeof import("react")>("react");
  return {
    useCachedLoad: (url: string | null, load: () => Promise<unknown>) => {
      const [data, set] = useState<unknown>(null);
      useEffect(() => {
        if (url) void load().then(set, () => set(null));
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per address
      }, [url]);
      followed.set = set;
      return { data, error: null, refresh: async () => {}, set };
    },
  };
});

// The Review panel in a DOM: its gate, the sent edits it shows on the timeline, the preview toggle and the plan it sends
// the player, and the bridge's ⌘Z and sent wiring. Typing chips and dragging a shot need the timeline's own pointer
// work, so those stay in edit-history.test.ts.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The timeline's pointer work is not driven here: a stand-in timeline has buttons that make the same calls it makes
// (an edit on the first shot, a placeholder, its removal). The chips, payload, ⌘Z and sent paths are the panel's own.
vi.mock("./EditTimeline", async () => {
  const { createElement } = await vi.importActual<typeof import("react")>("react");
  return {
    // the rules of an own cut are the real ones
    ...(await vi.importActual<typeof import("./EditTimeline")>("./EditTimeline")),
    EditTimeline: (p: {
      view: { tracks: { items: unknown[] }[] };
      time: number;
      onSeek: (t: number, scrub?: boolean) => void;
      waves?: Record<string, Float32Array> | null;
      onEdit: (c: [unknown, object][]) => void;
      onPlaceholder: (h: object | null) => void;
      onColor?: (item: unknown) => void;
      onReframe?: (item: unknown) => void;
      onSelect?: (item: unknown, editing?: boolean, group?: unknown[]) => void;
    }) => {
      const first = p.view.tracks[0].items[0];
      return createElement("div", null,
        createElement("p", { "data-testid": "lanes" }, `lanes:${Object.keys(p.waves ?? {}).sort().join(",")}`),
        createElement("p", { "data-testid": "time" }, String(p.time)),
        createElement("button", { onClick: () => p.onSeek(4.5, true) }, "stub scrub"),
        p.onReframe && createElement("button", { onClick: () => p.onReframe!(first) }, "stub reframe"),
        createElement("button", { onClick: () => p.onEdit([[first, { remove: true }]]) }, "stub remove"),
        createElement("button", { onClick: () => p.onPlaceholder({ id: "h1", track: "V2", rec: 10, len: 20 }) }, "stub hole"),
        createElement("button", { onClick: () => p.onPlaceholder(null) }, "stub clear hole"),
        createElement("button", { onClick: () => p.onSelect?.(first, true) }, "stub pick in Edit mode"),
        createElement("button", { onClick: () => p.onSelect?.(first, false) }, "stub pick to comment"),
        createElement("button", { onClick: () => p.onColor?.(first) }, "stub colour"));
    },
  };
});

// The colour panel's wheels are not driven here: a stand-in calls the two things the panel
// hands the review panel, its grade as it changes (onLive) and a gesture's grade applied (onApply), and its close
vi.mock("./GradePanel", async () => {
  const { createElement } = await vi.importActual<typeof import("react")>("react");
  const real = await vi.importActual<typeof import("./GradePanel")>("./GradePanel");
  const grade = { lift: [0, 0, 0], gamma: [0, 0, 0], gain: [1.1, 1, 1], offset: [0, 0, 0], contrast: 1.1, pivot: 0.435, sat: 0.9 };
  return {
    GradeFilter: real.GradeFilter,
    GradePanel: (p: { item: unknown; onLive: (g: object | null) => void; onApply: (c: [unknown, object][]) => void; onClose: () => void }) =>
      createElement("div", { "data-testid": "grade-panel" },
        createElement("button", { onClick: () => p.onLive(grade) }, "stub grade live"),
        createElement("button", { onClick: () => p.onApply([[p.item, { grade }]]) }, "stub grade apply"),
        createElement("button", { onClick: p.onClose }, "stub close colour")),
  };
});

const view: TimelineView = {
  name: "cut",
  fps: 25,
  duration: 8,
  width: 1080,
  height: 1920,
  tracks: [
    { id: "V1", name: "V1", items: [
      { key: "V1:0", track: "V1", rec: 0, len: 100, label: "Shot one" },
      { key: "V1:100", track: "V1", rec: 100, len: 100, label: "Shot two" },
    ] },
    { id: "A1", name: "A1", items: [{ key: "A1:0", track: "A1", rec: 0, len: 200, label: "Voice" }] },
  ],
  markers: [],
  words: [],
  flags: [],
};

const edit = { project: "p", draft: "d" };

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

/** Mounts the panel on a real bridge (the page's wiring) with a given `sent` list. */
async function mount(
  sent: { id: string; data: unknown }[],
  version: object = { n: 1, fps: 25, timeline: true, edit },
  api: object = { timeline: async () => view },
  hooks?: ReviewTimelineSlot,
  pin?: object,
) {
  const bridge = new ReviewSlotBridge();
  const bound = bridge.bind("tl");
  const ctx = {
    asset: { id: "rev-1" },
    reload: vi.fn(async () => {}),
    version,
    api,
    player: { video: () => null, seek: () => {}, pause: () => {} },
    manage: true,
    sent,
    ...bound,
    preview: { setPlan: vi.fn(bound.preview.setPlan) },
  } as unknown as ReviewSlotContext;
  await act(async () => root.render(<ReviewEdits {...ctx} hooks={hooks} pin={pin as never} />));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return { bridge, ctx };
}

const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text);

describe("ReviewEdits panel", () => {
  it("shows nothing until the version has a timeline", async () => {
    await mount([], { n: 1, fps: 25, timeline: false });
    expect(host.innerHTML).toBe("");
  });

  it("an imported timeline (XML, OTIO, EDL) gets the panel too, with its sent edits playing", async () => {
    const removeFirst = { id: "c1", data: { edits: [{ key: "V1:0", label: "Shot one", remove: true }] } };
    const { bridge } = await mount([removeFirst], { n: 1, fps: 25, timeline: true });
    expect((bridge.plan() as ReviewPlayPlan).skips).toEqual([[0, 100]]);
  });

  it("a sent remove plays as a skip, and the toggle hides and shows it", async () => {
    const removeFirst = { id: "c1", data: { edits: [{ key: "V1:0", label: "Shot one", remove: true }] } };
    const { bridge, ctx } = await mount([removeFirst]);
    const setPlan = ctx.preview.setPlan as unknown as ReturnType<typeof vi.fn>;

    // the sent edit is still on the timeline, so the plan skips its span
    const shown = bridge.plan() as ReviewPlayPlan;
    expect(shown.skips).toEqual([[0, 100]]);
    expect(setPlan).toHaveBeenCalled();

    // the toggle is shown because the plan plays something; hiding it clears the player's plan
    await act(async () => button("Edits shown")!.click());
    expect(bridge.plan()).toBeNull();
    expect(button("Edits hidden")).toBeDefined();

    await act(async () => button("Edits hidden")!.click());
    expect((bridge.plan() as ReviewPlayPlan).skips).toEqual([[0, 100]]);
  });

  it("with nothing planned there is no toggle", async () => {
    const { bridge } = await mount([]);
    expect(button("Edits shown")).toBeUndefined();
    expect(button("Edits hidden")).toBeUndefined();
    expect(bridge.plan()).toBeNull();
  });

  it("a sent comment's edits stay on the timeline, and the chips and payload stay empty", async () => {
    const { bridge } = await mount([{ id: "c1", data: { edits: [{ key: "V1:100", label: "Shot two", remove: true }] } }]);
    expect(bridge.pendingLabels()).toEqual([]);
    expect(bridge.payload()).toBeUndefined();
    expect((bridge.plan() as ReviewPlayPlan).skips).toEqual([[100, 200]]);
  });

  it("⌘Z goes to the panel's history through the bridge, and a sent comment clears its state", async () => {
    const { bridge } = await mount([]);
    // the panel registered its history: the bridge hands ⌘Z to it (true = a plug-in took it)
    expect(bridge.history(false)).toBe(true);
    expect(bridge.history(true)).toBe(true);
    // a sent comment runs the panel's onSent (it resets its history and crop) without error
    expect(() => bridge.sent()).not.toThrow();
    expect(bridge.pendingLabels()).toEqual([]);
  });

  it("a user's remove goes into the comment box as a chip and the payload, and ⌘Z takes it back", async () => {
    const { bridge } = await mount([]);
    await act(async () => button("stub remove")!.click());
    expect(bridge.pendingLabels().length).toBeGreaterThan(0);
    const payload = bridge.payload() as { tl: { edits: { key: string; remove?: boolean }[] } };
    expect(payload.tl.edits).toEqual([expect.objectContaining({ key: "V1:0", remove: true })]);
    expect((bridge.plan() as ReviewPlayPlan).skips).toEqual([[0, 100]]);

    await act(async () => expect(bridge.history(false)).toBe(true));
    expect(bridge.pendingLabels()).toEqual([]);
    expect(bridge.payload()).toBeUndefined();
    expect(bridge.plan()).toBeNull();
  });

  it("a sent comment resets the panel's own edits: chips, payload, the plan and the undo", async () => {
    const { bridge } = await mount([]);
    await act(async () => button("stub remove")!.click());
    expect(bridge.plan()).not.toBeNull();
    await act(async () => bridge.sent());
    expect(bridge.pendingLabels()).toEqual([]);
    expect(bridge.payload()).toBeUndefined();
    expect(bridge.plan()).toBeNull();
    // the edit is gone from the history too: ⌘Z has nothing of this panel's to undo
    await act(async () => expect(bridge.history(false)).toBe(true));
    expect(bridge.payload()).toBeUndefined();
  });

  it("a placeholder shows the comment's typed words on the picture, or 'Placeholder' while none are typed", async () => {
    const { bridge } = await mount([]);
    await act(async () => button("stub hole")!.click());
    const label = () => (bridge.plan() as ReviewPlayPlan).cards.find((c) => c.kind === "hole")?.label;
    expect(label()).toBe("Placeholder");
    await act(async () => bridge.setComposerText("  Lower third: the name  "));
    expect(label()).toBe("Lower third: the name");
    expect(bridge.textNeeded()).toBe("Say what goes in the placeholder");
  });

  it("a sent grade plays as a look over its shot, and its SVG filter is drawn in the panel", async () => {
    const grade = { lift: [0, 0, 0], gamma: [0, 0, 0], gain: [1.1, 1, 1], offset: [0, 0, 0], contrast: 1.1, pivot: 0.435, sat: 0.9 };
    const { bridge } = await mount([{ id: "c1", data: { edits: [{ key: "V1:0", label: "Shot one", grade }] } }]);
    const shown = bridge.plan() as ReviewPlayPlan;
    expect(shown.looks).toEqual([{ from: 0, to: 100, filter: "url(#review-grade-0)" }]);
    expect(host.querySelector('filter[id="review-grade-0"]')).not.toBeNull();
  });

  it("Color opens the grade panel, and the shot plays the panel's grade live until the panel closes", async () => {
    const { bridge } = await mount([]);
    expect(host.querySelector('[data-testid="grade-panel"]')).toBeNull();
    await act(async () => button("stub colour")!.click());
    expect(host.querySelector('[data-testid="grade-panel"]')).not.toBeNull();
    expect(bridge.plan()).toBeNull();

    await act(async () => button("stub grade live")!.click());
    expect((bridge.plan() as ReviewPlayPlan).looks).toEqual([{ from: 0, to: 100, filter: "url(#review-grade-live)" }]);
    expect(host.querySelector('filter[id="review-grade-live"]')).not.toBeNull();

    await act(async () => button("stub close colour")!.click());
    expect(host.querySelector('[data-testid="grade-panel"]')).toBeNull();
    expect(bridge.plan()).toBeNull();
    expect(host.querySelector('filter[id="review-grade-live"]')).toBeNull();
  });

  it("a grade applied in the panel goes into the comment box, and the live look then covers the shot instead of its planned grade", async () => {
    const { bridge } = await mount([]);
    await act(async () => button("stub colour")!.click());
    await act(async () => button("stub grade apply")!.click());
    expect(bridge.pendingLabels().length).toBeGreaterThan(0);
    expect((bridge.payload() as { tl: { edits: { key: string; grade?: object }[] } }).tl.edits)
      .toEqual([expect.objectContaining({ key: "V1:0", grade: expect.any(Object) })]);
    // the applied grade is planned on the shot, but the panel's live grade (the same shot) plays in its place
    await act(async () => button("stub grade live")!.click());
    expect((bridge.plan() as ReviewPlayPlan).looks).toEqual([{ from: 0, to: 100, filter: "url(#review-grade-live)" }]);
  });

  it("a version with stems draws its voice on A1 and the rest on the other lanes", async () => {
    const stems = { groups: [{ key: "abc", label: "Voice", mix: 1 }], fx: ["enhanced"], voice: "enhanced" };
    const api = { timeline: async () => view, stem: vi.fn((_v: unknown, f: string) => `stem:${f}`), media: vi.fn(() => "media:play") };
    await mount([], { n: 1, fps: 25, timeline: true, edit, status: "ready", stems }, api);
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(api.stem).toHaveBeenCalledWith(expect.anything(), "abc.original.m4a");
    expect(api.stem).toHaveBeenCalledWith(expect.anything(), "rest.m4a");
    expect(api.media).not.toHaveBeenCalled();
    expect(loudest).toHaveBeenCalled();
    expect(host.querySelector('[data-testid="lanes"]')?.textContent).toBe("lanes:*,A1");
  });

  it("a version without stems keeps the placeholder: its sound on every audio lane", async () => {
    const api = { timeline: async () => view, stem: vi.fn(), media: vi.fn((_v: unknown, f: string) => `media:${f}`) };
    vi.mocked(peaks).mockClear();
    await mount([], { n: 1, fps: 25, timeline: true, edit, status: "ready" }, api);
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(api.media).toHaveBeenCalledWith(expect.anything(), "play");
    expect(api.stem).not.toHaveBeenCalled();
    expect(peaks).toHaveBeenCalledWith("media:play");
    expect(host.querySelector('[data-testid="lanes"]')?.textContent).toBe("lanes:*");
  });

  it("prefers compact server /peaks JSON for non-stem review URLs and falls back to peaks() on failure", async () => {
    const api = { timeline: async () => view, stem: vi.fn(), media: vi.fn(() => "/api/review/assets/a1/v/1/play?c=1") };
    vi.mocked(peaks).mockClear();
    vi.mocked(wavePeaks).mockClear();
    vi.mocked(wavePeaks).mockResolvedValueOnce(new Float32Array([0.4, 0.8]));
    await mount([], { n: 1, fps: 25, timeline: true, edit, status: "ready" }, api);
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(wavePeaks).toHaveBeenCalledWith("/api/review/assets/a1/v/1/peaks?c=1");
    expect(peaks).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="lanes"]')?.textContent).toBe("lanes:*");

    // when /peaks fails, falls back to peaks(playUrl)
    await act(async () => root.unmount());
    root = createRoot(host);
    vi.mocked(peaks).mockClear();
    vi.mocked(wavePeaks).mockClear();
    vi.mocked(wavePeaks).mockRejectedValueOnce(new Error("404"));
    await mount([], { n: 1, fps: 25, timeline: true, edit, status: "ready" }, api);
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(wavePeaks).toHaveBeenCalledWith("/api/review/assets/a1/v/1/peaks?c=1");
    expect(peaks).toHaveBeenCalledWith("/api/review/assets/a1/v/1/play?c=1");
  });

  it("only runs the 200ms playhead timer while the video is playing, never while paused", async () => {
    const setIntSpy = vi.spyOn(window, "setInterval");
    const clearIntSpy = vi.spyOn(window, "clearInterval");
    const video = document.createElement("video");
    Object.defineProperty(video, "paused", { value: true, configurable: true });
    Object.defineProperty(video, "ended", { value: false, configurable: true });
    const bridge = new ReviewSlotBridge();
    const bound = bridge.bind("tl");
    const ctx = {
      asset: { id: "rev-1" },
      reload: vi.fn(async () => {}),
      version: { n: 1, fps: 25, timeline: true, edit, status: "ready" },
      api: { timeline: async () => view, stem: vi.fn(), media: () => "media:play" },
      player: { video: () => video, seek: () => {}, pause: () => {} },
      manage: true,
      sent: [],
      ...bound,
      preview: { setPlan: vi.fn(bound.preview.setPlan) },
    } as unknown as ReviewSlotContext;
    try {
      await act(async () => root.render(<ReviewEdits {...ctx} />));
      await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
      // paused on mount: no 200ms polling interval started
      expect(setIntSpy.mock.calls.filter(([, ms]) => ms === 200)).toHaveLength(0);
      // starts 200ms interval on play
      await act(async () => { video.dispatchEvent(new Event("play")); });
      expect(setIntSpy.mock.calls.filter(([, ms]) => ms === 200)).toHaveLength(1);
      // clears it on pause
      const clearsBefore = clearIntSpy.mock.calls.length;
      await act(async () => { video.dispatchEvent(new Event("pause")); });
      expect(clearIntSpy.mock.calls.length).toBeGreaterThan(clearsBefore);
    } finally {
      setIntSpy.mockRestore();
      clearIntSpy.mockRestore();
    }
  });

  it("Reframe needs the AI edit and a plug-in's camera frame; the camera frame shows under the window", async () => {
    await mount([]);
    expect(button("stub reframe")).toBeUndefined();
    await act(async () => root.unmount());
    root = createRoot(host);
    const camera = vi.fn(async () => "cam.mp4");
    await mount([], { n: 1, fps: 25, timeline: true }, undefined, { camera });
    expect(button("stub reframe")).toBeUndefined();
    await act(async () => root.unmount());
    root = createRoot(host);
    await mount([], undefined, undefined, { camera });
    await act(async () => button("stub reframe")!.click());
    expect(camera).toHaveBeenCalledWith(edit, expect.any(AbortSignal));
    expect(host.querySelector('video[src="cam.mp4"]')).not.toBeNull();
  });

  it("a plug-in's clip plays in a moved overlay's card", async () => {
    const withClip: TimelineView = { ...view, tracks: [...view.tracks, { id: "V2", name: "V2", items: [{ key: "V2:20", track: "V2", rec: 20, len: 30, label: "roll", clip: 7, ins: 1 }] }] };
    const { bridge } = await mount([{ id: "c1", data: { edits: [{ key: "V2:20", label: "roll", move: 10 }] } }],
      undefined, { timeline: async () => withClip }, { clipSrc: (c) => `/clips/${c}` });
    const added = (bridge.plan() as ReviewPlayPlan).cards.find((c) => c.kind === "added");
    expect(added).toMatchObject({ src: "/clips/7" });
  });

  it("in the Mac app, a stretched voice plays its words from the original recording once its folder is allowed", async () => {
    const voiced: TimelineView = { ...view, tracks: [
      { ...view.tracks[0], items: view.tracks[0].items.map((i) => ({ ...i, src: "cam", ins: 2 + i.rec / 25, zoom: 1.25 })) },
      { id: "A1", name: "A1", items: [{ key: "A1:0", track: "A1", rec: 0, len: 200, label: "Voice", src: "vo", ins: 2 }] },
    ] };
    let granted: string[] = [];
    const post = vi.fn(async (b: { ask?: string; list?: boolean }) => {
      if (b.ask) granted = [b.ask];
      return { granted };
    });
    (window as unknown as { webkit: object }).webkit = { messageHandlers: { mediaAccess: { postMessage: post } } };
    document.documentElement.dataset.macLocalFiles = "3";
    // the Mac app answers a one-byte read of a file in a granted folder (403 outside one: its gate)
    const pathOf = (url: string) => new TextDecoder().decode(Uint8Array.from(atob(url.slice(16).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      new Response("x", { status: !String(url).startsWith("ctlocal://media/") || granted.some((g) => pathOf(url).startsWith(`${g}/`)) ? 206 : 403 })));
    try {
      const sources = vi.fn(async () => ({ vo: "/Volumes/Shoot/VO/take 1.wav", cam: "/Volumes/Shoot/A001.mov" }));
      const longer = { id: "c1", data: { edits: [{ key: "A1:0", label: "Voice", tail: 25 }, { key: "V1:100", label: "Shot two", tail: 25 }] } };
      const { bridge } = await mount([longer], undefined, { timeline: async () => voiced }, { sources });
      expect(sources).toHaveBeenCalledWith(edit, expect.any(AbortSignal));
      // not allowed yet: the cut plays as before, and the timeline offers the originals
      expect((bridge.plan() as ReviewPlayPlan).sound).toBeUndefined();
      await act(async () => button("Play edits from the originals")!.click());
      expect(post).toHaveBeenCalledWith({ ask: "/Volumes/Shoot" });
      // allowed: the voice plays from its recording, 25 frames longer, into the hold the longer shot makes
      expect((bridge.plan() as ReviewPlayPlan).sound).toEqual([
        { src: `ctlocal://media/${btoa("/Volumes/Shoot/VO/take 1.wav").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}`, at: 0, frames: 225, offset: 2 },
      ]);
      // and the shots from their camera original, the second 25 frames past the cut, framed as cut (1.25x, centred)
      const cam = `ctlocal://media/${btoa("/Volumes/Shoot/A001.mov").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}`;
      expect((bridge.plan() as ReviewPlayPlan).picture).toEqual([
        { src: cam, at: 0, frames: 100, offset: 2, x: -0.125, y: -0.125, s: 1.25 },
        { src: cam, at: 100, frames: 125, offset: 6, x: -0.125, y: -0.125, s: 1.25 },
      ]);
      expect(button("Play edits from the originals")).toBeUndefined();
      // the voice clip's waveform comes from its recording (the timeline draws its pulled-out edge from it)
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(host.querySelector('[data-testid="lanes"]')!.textContent).toContain("A1:0");
    } finally {
      vi.unstubAllGlobals();
      delete (window as unknown as { webkit?: object }).webkit;
      delete document.documentElement.dataset.macLocalFiles;
    }
  });

  it("with the Mac app's places, an edit's library clips play from where this computer has them, the rest by path", async () => {
    const voiced: TimelineView = { ...view, tracks: [
      { ...view.tracks[0], items: view.tracks[0].items.map((i) => ({ ...i, src: "cam", ins: 2 + i.rec / 25, zoom: 1.25 })) },
      { id: "A1", name: "A1", items: [{ key: "A1:0", track: "A1", rec: 0, len: 200, label: "Voice", src: "vo", ins: 2 }] },
    ] };
    const footage = { key: "smb://office-nas/footage", name: "footage", server: "office-nas" };
    let vo: object = { state: "here", path: "/Volumes/footage-1/VO/take 1.wav", url: "ctlocal://media/vo" };
    const check = vi.fn(async (m: string) => (m.startsWith("places:check:") ? { versions: { vo } } : {}));
    (window as unknown as { webkit: object }).webkit = { messageHandlers: {
      thisMac: { postMessage: check },
      mediaAccess: { postMessage: async () => ({ granted: ["/Volumes/Shoot"] }) },
    } };
    document.documentElement.dataset.macLocalFiles = "3";
    document.documentElement.dataset.macPlaces = "1";
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url === "/api/library" ? Response.json({ libraries: [{ id: "lib", name: "Tiny Acrobatics", storage: "local", settings: {} }] }) : new Response("x", { status: 206 })));
    const settle = () => act(async () => {
      for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    });
    try {
      // "vo" is a library clip (the answer knows it); "cam" is looked for where its path says, in an allowed folder
      const sources = vi.fn(async () => ({ vo: "/Volumes/footage/VO/take 1.wav", cam: "/Volumes/Shoot/A001.mov" }));
      const longer = { id: "c1", data: { edits: [{ key: "A1:0", label: "Voice", tail: 25 }, { key: "V1:100", label: "Shot two", tail: 25 }] } };
      const { bridge } = await mount([longer], undefined, { timeline: async () => voiced }, { sources });
      await settle();
      expect(check).toHaveBeenCalledWith('places:check:{"library":"lib","versions":["vo","cam"]}');
      expect((bridge.plan() as ReviewPlayPlan).sound).toEqual([{ src: "ctlocal://media/vo", at: 0, frames: 225, offset: 2 }]);
      const cam = `ctlocal://media/${btoa("/Volumes/Shoot/A001.mov").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}`;
      expect((bridge.plan() as ReviewPlayPlan).picture?.[0]?.src).toBe(cam);
      // the share goes away: the cut plays as rendered, and one line says where its original is
      vo = { state: "away", root: footage };
      await act(async () => void window.dispatchEvent(new CustomEvent("mac-places", { detail: { at: 1 } })));
      await settle();
      expect((bridge.plan() as ReviewPlayPlan).sound).toBeUndefined();
      expect(host.textContent).toContain("1 of 1 originals on footage (office-nas), which isn't connected");
      expect(button("Play edits from the originals")).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      delete (window as unknown as { webkit?: object }).webkit;
      delete document.documentElement.dataset.macLocalFiles;
      delete document.documentElement.dataset.macPlaces;
    }
  });

  it("unmounting clears the plan the player follows", async () => {
    const { bridge } = await mount([{ id: "c1", data: { edits: [{ key: "V1:0", label: "Shot one", remove: true }] } }]);
    expect(bridge.plan()).not.toBeNull();
    await act(async () => root.unmount());
    expect(bridge.plan()).toBeNull();
    root = createRoot(host);
  });

  it("keeps pure cuts/skips on the rendered video even when local camera originals are allowed", async () => {
    const voiced: TimelineView = { ...view, tracks: [
      { ...view.tracks[0], items: view.tracks[0].items.map((i) => ({ ...i, src: "cam", ins: 2 + i.rec / 25, zoom: 1.25 })) },
      { id: "A1", name: "A1", items: [{ key: "A1:0", track: "A1", rec: 0, len: 100, label: "Voice 1", src: "cam", ins: 2 }, { key: "A1:100", track: "A1", rec: 100, len: 100, label: "Voice 2", src: "cam", ins: 6 }] },
    ] };
    (window as unknown as { webkit: object }).webkit = { messageHandlers: { mediaAccess: { postMessage: async () => ({ granted: ["/Volumes/Shoot"] }) } } };
    document.documentElement.dataset.macLocalFiles = "3";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 206 })));
    try {
      const sources = vi.fn(async () => ({ cam: "/Volumes/Shoot/A001.mov" }));
      const cut = { id: "c1", data: { edits: [{ key: "V1:0", label: "Shot one", remove: true }, { key: "A1:0", label: "Voice 1", remove: true }] } };
      const { bridge } = await mount([cut], undefined, { timeline: async () => voiced }, { sources });
      await act(async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); });
      const planned = bridge.plan() as ReviewPlayPlan;
      expect(planned.skips).toEqual([[0, 100]]);
      expect(planned.picture).toBeUndefined();
      expect(planned.sound).toBeUndefined();

      // Zooming wider than the 1.25x rendered crop or muting voice over a second audio lane turns originals back on
      const multiLane: TimelineView = { ...voiced, tracks: [
        ...voiced.tracks,
        { id: "A2", name: "A2", items: [{ key: "A2:0", track: "A2", rec: 0, len: 200, label: "Music", src: "cam", ins: 0 }] },
      ] };
      const wideAndMute = { id: "c2", data: { edits: [
        { key: "V1:0", label: "Shot one", zoom: 1 },
        { key: "A1:0", label: "Voice 1", remove: true },
      ] } };
      const { bridge: b2 } = await mount([wideAndMute], undefined, { timeline: async () => multiLane }, { sources });
      await act(async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); });
      const active = b2.plan() as ReviewPlayPlan;
      expect(active.picture?.length).toBeGreaterThan(0);
      expect(active.sound?.length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
      delete (window as unknown as { webkit?: object }).webkit;
      delete document.documentElement.dataset.macLocalFiles;
    }
  });
});

describe("picking a clip", () => {
  it("tells the page whether it was picked in Edit mode, where the keys stay the timeline's and the comment box is left alone", async () => {
    const onSelect = vi.fn();
    await mount([], undefined, undefined, undefined, { selected: null, pins: {}, onSelect, onPin: () => {} });
    await act(async () => button("stub pick in Edit mode")!.click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ key: "V1:0" }), undefined, true);
    await act(async () => button("stub pick to comment")!.click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ key: "V1:0" }), undefined, false);
  });
});

describe("a cut the app's own AI Editor made", () => {
  afterEach(() => vi.unstubAllGlobals());
  const own = { n: 3, fps: 25, timeline: true, draft: { edit: "e1", name: "v1" } };
  const job = (j: object) => ({ id: 7, kind: "post", variant: "v1", state: "queued", attempts: 0, error: null, ...j });
  /** The edit's own route and what is posted to it: `jobs` is what the edit says of its steps, `posted` what each POST answers. */
  function server(jobs: object[], posted: (url: string) => Response) {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") return new Response(JSON.stringify({ id: "e1", jobs }), { status: 200 });
      calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return posted(url);
    }));
    return calls;
  }
  const settle = () => act(async () => {
    await new Promise((r) => setTimeout(r, 0)); // a request, its answer and what the panel draws from it
  });

  it("Make the next version sends the timeline edits to be cut in, starts clean and says the version is being made; a placeholder holds it back; Color is not offered", async () => {
    const calls = server([], () => new Response(JSON.stringify({ id: "e1", jobs: [job({})] }), { status: 200 }));
    const { bridge } = await mount([], own);
    await settle();
    expect(button("Make the next version")).toBeUndefined(); // nothing edited yet
    await act(async () => button("stub colour")!.click());
    expect(host.querySelector('[data-testid="grade-panel"]')).toBeNull();

    await act(async () => button("stub remove")!.click());
    await act(async () => button("stub hole")!.click());
    expect(button("Make the next version")!.disabled).toBe(true);
    await act(async () => button("stub clear hole")!.click());
    await act(async () => button("Make the next version")!.click());
    await settle();
    expect(calls).toEqual([{ url: "/api/editor/e1/drafts/v1/cut", body: { asset: "rev-1", n: 3, edits: [expect.objectContaining({ key: "V1:0", remove: true })] } }]);
    expect(bridge.pendingLabels()).toEqual([]);
    expect(host.textContent).toContain("Making the next version");
    // while it is being made, a new edit gets no button
    await act(async () => button("stub remove")!.click());
    expect(button("Make the next version")).toBeUndefined();
  });

  it("a refusal says why and keeps the edits", async () => {
    server([], () => new Response(JSON.stringify({ error: "Shot one: its footage has no more there" }), { status: 400 }));
    const { toast } = await import("sonner");
    const { bridge } = await mount([], own);
    await settle();
    await act(async () => button("stub remove")!.click());
    await act(async () => button("Make the next version")!.click());
    await settle();
    expect(toast.error).toHaveBeenCalledWith("Shot one: its footage has no more there");
    expect(bridge.pendingLabels().length).toBeGreaterThan(0);
  });

  it("a step that failed shows with its reason and Retry", async () => {
    const calls = server([job({ id: 9, kind: "preview", state: "failed", error: "Some footage is gone from the library" })],
      () => new Response(JSON.stringify({ id: "e1", jobs: [job({ id: 9, kind: "preview" })] }), { status: 200 }));
    await mount([], own);
    await settle();
    expect(host.textContent).toContain("Could not make the next version: Some footage is gone from the library");
    await act(async () => button("Retry")!.click());
    await settle();
    expect(calls).toEqual([{ url: "/api/editor/e1/jobs/9/retry", body: undefined }]);
    expect(host.textContent).toContain("Making the next version");
    expect(host.textContent).not.toContain("Could not make");
  });

  it("the page takes the next version in when its steps end", async () => {
    server([job({ state: "running", line: "Rendering" })], () => new Response("{}", { status: 200 }));
    const { ctx } = await mount([], own);
    await settle();
    expect(host.textContent).toContain("Making the next version: Rendering");
    expect(ctx.reload).not.toHaveBeenCalled();
    await act(async () => followed.set({ id: "e1", jobs: [job({ state: "done" })] }));
    expect(ctx.reload).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain("Making the next version");
  });

  it("says nothing on the page about the shots the look before Review flagged: the chat says them (owner, 2026-11-16)", async () => {
    server([], () => new Response("{}", { status: 200 }));
    await mount([], { ...own, draft: { ...own.draft, fails: [{ n: 7, why: "walking through town, nothing happens", at: 0, dur: 2 }, { n: 0, why: "The look could not be made" }] } });
    await settle();
    expect(host.textContent).not.toContain("walking through town");
    expect(host.textContent).not.toContain("The look could not be made");
    expect(host.textContent).not.toContain("Timeline edits");
  });

  it("someone the edit is not theirs gets no button, and any other version has none", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 })));
    await mount([], own);
    await settle();
    await act(async () => button("stub remove")!.click());
    expect(button("Make the next version")).toBeUndefined();
    await act(async () => root.unmount());
    root = createRoot(host);
    await mount([]);
    await act(async () => button("stub remove")!.click());
    expect(button("Make the next version")).toBeUndefined();
  });
});

describe("a plug-in's AI edit whose plug-in can make the cut (ReviewTimelineSlot.next)", () => {
  const turn = () => act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  it("Make the next version hands it the timeline's edits, says what its maker is doing and takes the next version in", async () => {
    let done!: () => void;
    let say!: (line: string) => void;
    const next = vi.fn((_e: unknown, _cut: unknown, on: { progress: (line: string) => void }) => {
      say = on.progress;
      return new Promise<void>((r) => (done = r));
    });
    const { ctx, bridge } = await mount([], undefined, undefined, { next });
    expect(button("Make the next version")).toBeUndefined(); // nothing edited yet
    await act(async () => button("stub remove")!.click());
    await act(async () => button("Make the next version")!.click());
    expect(next).toHaveBeenCalledWith(edit, { asset: "rev-1", n: 1, edits: [expect.objectContaining({ key: "V1:0", remove: true })] },
      expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(host.textContent).toContain("Making the next version…");
    expect(button("Make the next version")).toBeUndefined(); // one at a time
    await act(async () => say("Rendering a preview"));
    expect(host.textContent).toContain("Making the next version: Rendering a preview.");
    done();
    await turn();
    expect(ctx.reload).toHaveBeenCalledTimes(1);
    expect(bridge.pendingLabels()).toEqual([]);
    expect(host.textContent).not.toContain("Making the next version");
  });

  it("what could not be made is said in its words, the edits stay and it can be asked again", async () => {
    const next = vi.fn(async () => {
      throw new Error("“Shot one” (V1:0) is not on this draft's timeline");
    });
    const { ctx, bridge } = await mount([], undefined, undefined, { next });
    await act(async () => button("stub remove")!.click());
    await act(async () => button("Make the next version")!.click());
    await turn();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not make the next version: “Shot one” (V1:0) is not on this draft's timeline");
    expect(ctx.reload).not.toHaveBeenCalled();
    expect(bridge.pendingLabels()).toHaveLength(1);
    expect(button("Make the next version")).toBeDefined();
  });

  it("the edits that open comments already sent go with it: the cut is what the timeline shows", async () => {
    const next = vi.fn((_e: unknown, _cut: unknown) => new Promise<void>(() => {}));
    await mount([{ id: "c1", data: { edits: [{ key: "V1:100", label: "Shot two", remove: true }] } }], undefined, undefined, { next });
    await act(async () => button("Make the next version")!.click());
    expect(next.mock.calls[0][1]).toEqual({ asset: "rev-1", n: 1, edits: [expect.objectContaining({ key: "V1:100", remove: true })] });
  });

  it("leaving the page ends the wait, and nothing is drawn after it", async () => {
    let signal!: AbortSignal;
    let fail!: (e: Error) => void;
    const next = vi.fn((_e: unknown, _cut: unknown, on: { signal: AbortSignal }) => {
      signal = on.signal;
      return new Promise<void>((_, no) => (fail = no));
    });
    await mount([], undefined, undefined, { next });
    await act(async () => button("stub remove")!.click());
    await act(async () => button("Make the next version")!.click());
    await act(async () => root.unmount());
    expect(signal.aborted).toBe(true);
    fail(new Error("stopped"));
    await turn();
    root = createRoot(host);
  });

  it("a plug-in that does not make cuts, an imported timeline and a viewer get no button", async () => {
    await mount([], undefined, undefined, { camera: async () => "cam.mp4" });
    await act(async () => button("stub remove")!.click());
    expect(button("Make the next version")).toBeUndefined();
    await act(async () => root.unmount());
    root = createRoot(host);
    const next = vi.fn(async () => {});
    await mount([], { n: 1, fps: 25, timeline: true }, undefined, { next }); // an imported timeline: no AI edit behind it
    await act(async () => button("stub remove")!.click());
    expect(button("Make the next version")).toBeUndefined();
  });
});

describe("Face (the face refinement strength)", () => {
  it("a ?face= link opens it paused on that frame, fades over the video and keeps a new strength", async () => {
    const stage = document.createElement("div");
    const video = document.createElement("video");
    stage.append(video);
    document.body.append(stage);
    const seek = vi.fn((t: number) => {
      video.currentTime = t;
      video.dispatchEvent(new Event("seeked"));
    });
    const face = { max: 2, still: vi.fn(async () => "blob:face"), strength: vi.fn(async () => 1.2), save: vi.fn(async () => {}) };
    const bound = new ReviewSlotBridge().bind("tl");
    const ctx = {
      version: { n: 1, fps: 25, timeline: true, edit }, api: { timeline: async () => view },
      player: { video: () => video, seek, pause: () => {} }, manage: true, sent: [], ...bound,
    } as unknown as ReviewSlotContext;
    await act(async () => root.render(<ReviewEdits {...ctx} hooks={{ face }} faceAt={150} />));
    await act(async () => { await new Promise((r) => setTimeout(r, 450)); });

    expect(seek).toHaveBeenCalledWith(6);
    expect(host.textContent).toContain("Face refinement");
    expect(face.still).toHaveBeenCalledWith(edit, "V1:100", 150, expect.anything());
    const slider = host.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(slider.value).toBe("120");
    expect(stage.querySelectorAll("div[style*='blob:face']")).toHaveLength(2);   // as filmed, and the full strength over it

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "80");
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Use 80% for this edit")!.click());
    expect(face.save).toHaveBeenCalledWith(edit, 0.8);
    expect(host.textContent).toContain("Making a new version with this strength");
    stage.remove();
  });

  it("updates the timeline playhead immediately on scrub and on video seeking events while paused", async () => {
    const video = document.createElement("video");
    const seek = vi.fn();
    const bound = new ReviewSlotBridge().bind("tl");
    const ctx = {
      asset: { id: "rev-1" },
      reload: vi.fn(async () => {}),
      version: { n: 1, fps: 25, timeline: true, edit },
      api: { timeline: async () => view },
      player: { video: () => video, seek, pause: () => {} },
      manage: true,
      sent: [],
      ...bound,
    } as unknown as ReviewSlotContext;
    await act(async () => root.render(<ReviewEdits {...ctx} />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Scrubbing from the timeline updates time immediately and forwards scrub=true
    await act(async () => button("stub scrub")!.click());
    expect(host.querySelector("[data-testid='time']")?.textContent).toBe("4.5");
    expect(seek).toHaveBeenCalledWith(4.5, true);

    // while the hand drags, the picture skims keyframes behind it: where it lands does not move the playhead
    await act(async () => {
      video.currentTime = 4;
      video.dispatchEvent(new Event("seeking"));
      video.dispatchEvent(new Event("seeked"));
    });
    expect(host.querySelector("[data-testid='time']")?.textContent).toBe("4.5");
    await act(async () => void window.dispatchEvent(new Event("pointerup")));

    // Seeking on the paused video element (e.g. from the player scrub bar) syncs the timeline on "seeking" without waiting for "seeked"
    await act(async () => {
      video.currentTime = 7.25;
      video.dispatchEvent(new Event("seeking"));
    });
    expect(host.querySelector("[data-testid='time']")?.textContent).toBe("7.25");
  });

  it("waits while playUrl is null before fetching /peaks and uses the resolved local playUrl on /peaks failure", async () => {
    vi.mocked(wavePeaks).mockClear();
    vi.mocked(peaks).mockClear();
    vi.mocked(wavePeaks).mockRejectedValueOnce(new Error("no peaks"));
    const bound = new ReviewSlotBridge().bind("tl");
    const ctx = {
      asset: { id: "rev-1" },
      reload: vi.fn(async () => {}),
      version: { n: 1, fps: 25, timeline: true, status: "ready", edit },
      api: {
        timeline: async () => view,
        media: () => "/api/review/rev-1/v1/play",
      },
      player: { video: () => null, seek: () => {}, pause: () => {} },
      manage: true,
      sent: [],
      ...bound,
    } as unknown as ReviewSlotContext;

    await act(async () => root.render(<ReviewEdits {...ctx} playUrl={null} />));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(wavePeaks).not.toHaveBeenCalled();
    expect(peaks).not.toHaveBeenCalled();

    await act(async () => root.render(<ReviewEdits {...ctx} playUrl="ctlocal://media/local-render.mp4" />));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(wavePeaks).toHaveBeenCalledTimes(1);
    expect(wavePeaks).toHaveBeenCalledWith("/api/review/rev-1/v1/peaks");
    expect(peaks).toHaveBeenCalledTimes(1);
    expect(peaks).toHaveBeenCalledWith("ctlocal://media/local-render.mp4");
  });
});
