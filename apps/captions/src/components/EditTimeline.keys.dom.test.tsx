// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useWorkPrefs } from "@/lib/setup";
import type { TimelineView } from "@contracts/edit-timeline";
import { EditTimeline, OWN_CUT_RULES } from "./EditTimeline";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// two shots and their voice; the playhead in the first one (2 s = frame 50 of 0–100)
const view = {
  name: "cut", fps: 25, duration: 8, width: 1080, height: 1920, markers: [], words: [], flags: [],
  tracks: [
    { id: "V1", name: "V1", items: [
      { key: "V1:0", track: "V1", rec: 0, len: 100, label: "Shot one" },
      { key: "V1:100", track: "V1", rec: 100, len: 100, label: "Shot two" },
    ] },
    { id: "A1", name: "A1", items: [{ key: "A1:0", track: "A1", rec: 0, len: 200, label: "Voice" }] },
  ],
} as unknown as TimelineView;

const press = (key: string) => {
  const e = new KeyboardEvent("keydown", { key, code: /^\d$/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`, bubbles: true, cancelable: true });
  act(() => void document.body.dispatchEvent(e));
  return e;
};

it("takes the editor's keys: W and C cut at the playhead, Q / E trim the shot under it, and leaves 2 (play) and C outside Edit mode to the page", async () => {
  useWorkPrefs.setState({ prefs: {} as never }); // the default keys, nothing loaded
  const onEdit = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<EditTimeline view={view} time={2} onSeek={() => {}} onEdit={onEdit} nle />));

  for (const k of ["w", "c"]) {
    onEdit.mockClear();
    expect(press(k).defaultPrevented).toBe(true);
    expect(onEdit.mock.calls[0][0]).toEqual([[expect.objectContaining({ key: "V1:0" }), { split: [expect.any(Number)] }]]);
  }
  onEdit.mockClear();
  press("q");
  expect(onEdit.mock.calls[0][0][0][1]).toHaveProperty("head");
  onEdit.mockClear();
  press("e");
  expect(onEdit.mock.calls[0][0][0][1]).toHaveProperty("tail");

  onEdit.mockClear();
  expect(press("2").defaultPrevented).toBe(false);
  expect(onEdit).not.toHaveBeenCalled();

  // a key a menu, dialog or overlay already took stays theirs, and ⌘= stays the browser's page zoom
  const taken = new KeyboardEvent("keydown", { key: "w", code: "KeyW", bubbles: true, cancelable: true });
  taken.preventDefault();
  act(() => void document.body.dispatchEvent(taken));
  expect(onEdit).not.toHaveBeenCalled();
  const pageZoom = new KeyboardEvent("keydown", { key: "=", code: "Equal", metaKey: true, bubbles: true, cancelable: true });
  act(() => void document.body.dispatchEvent(pageZoom));
  expect(pageZoom.defaultPrevented).toBe(false);

  // Review's timeline outside Edit mode: C is the page's (a comment)
  await act(async () => root.render(<EditTimeline view={view} time={2} onSeek={() => {}} onEdit={onEdit} />));
  expect(press("c").defaultPrevented).toBe(false);
  await act(async () => root.unmount());
});

it("R opens Change Clip Speed for the talent shot under the playhead: the shot and its voice at that rate; not where the cut can't take one", async () => {
  useWorkPrefs.setState({ prefs: {} as never });
  const onEdit = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<EditTimeline view={view} time={2} onSeek={() => {}} onEdit={onEdit} nle />));
  expect(press("r").defaultPrevented).toBe(true);
  const input = document.querySelector<HTMLInputElement>("#nle-speed")!;
  expect(input.value).toBe("100");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "150");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Change")!.click());
  expect(onEdit).toHaveBeenLastCalledWith([[expect.objectContaining({ key: "V1:0" }), { speed: 1.5 }]]);
  expect(document.querySelector("#nle-speed")).toBeNull();

  // a shot with a speed keeps its length: Q / E leave it (its length or its speed, one at a time)
  onEdit.mockClear();
  await act(async () => root.render(<EditTimeline view={view} time={2} onSeek={() => {}} onEdit={onEdit} edits={[{ key: "V1:0", label: "Shot one", speed: 1.5 }]} nle />));
  press("q");
  press("e");
  expect(onEdit).not.toHaveBeenCalled();

  // the app's own AI Editor cuts: its render plays no speed, so R does nothing there
  await act(async () => root.render(<EditTimeline view={view} time={2} onSeek={() => {}} onEdit={onEdit} rules={OWN_CUT_RULES} nle />));
  expect(press("r").defaultPrevented).toBe(false);
  expect(document.querySelector("#nle-speed")).toBeNull();
  await act(async () => root.unmount());
});

it("draws clip waveforms on canvas without inline SVG paths, virtualizes off-screen words, and keeps one keydown listener across time updates", async () => {
  useWorkPrefs.setState({ prefs: {} as never });
  const addSpy = vi.spyOn(document, "addEventListener");
  const removeSpy = vi.spyOn(document, "removeEventListener");
  const longView = {
    ...view,
    duration: 2500,
    words: Array.from({ length: 400 }, (_, i) => ({ t: `w${i}`, rs: i * 6, re: i * 6 + 5 })),
  } as unknown as TimelineView;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const waves = { "*": new Float32Array(1000).fill(0.5) };
  try {
    await act(async () => root.render(<EditTimeline view={longView} waves={waves} time={0} onSeek={() => {}} onEdit={() => {}} nle />));
    // Zoom in so pps >= 30 (Words row visible, even with happy-dom clientWidth=0 -> base=1 pps) and timeline width >> viewport width
    for (let i = 0; i < 12; i++) {
      act(() => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "=", code: "Equal", bubbles: true, cancelable: true })));
    }
    // Audio clip renders a <canvas> waveform and zero inline waveform <svg><path>
    expect(host.querySelectorAll("canvas").length).toBeGreaterThan(0);
    expect(host.querySelectorAll("svg path[fill='currentColor']").length).toBe(0);
    // Words are virtualized to the visible viewport instead of mounting all 400 spans
    const wordSpans = [...host.querySelectorAll("span")].filter((s) => /^w\d+$/.test(s.textContent ?? ""));
    expect(wordSpans.length).toBeGreaterThan(0);
    expect(wordSpans.length).toBeLessThan(400);

    // Updating playhead time does NOT remove/re-add the document keydown listener
    const keyAddsBefore = addSpy.mock.calls.filter(([t]) => t === "keydown").length;
    const keyRemovesBefore = removeSpy.mock.calls.filter(([t]) => t === "keydown").length;
    for (const t of [1, 2, 3, 4]) {
      await act(async () => root.render(<EditTimeline view={longView} waves={waves} time={t} onSeek={() => {}} onEdit={() => {}} nle />));
    }
    expect(addSpy.mock.calls.filter(([t]) => t === "keydown").length).toBe(keyAddsBefore);
    expect(removeSpy.mock.calls.filter(([t]) => t === "keydown").length).toBe(keyRemovesBefore);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    addSpy.mockRestore();
    removeSpy.mockRestore();
  }
});

it("fits a 34-minute timeline at 1x, collapses dense markers, virtualizes off-screen clips, and scrubs on pointer down/move/up", async () => {
  useWorkPrefs.setState({ prefs: {} as never });
  const fps = 30;
  const count = 150;
  const segFrames = 415; // 150 * 415 / 30 = 2075 s (~34m 35s)
  const vlogView = {
    name: "Costa Rica Vlog 2 v1",
    fps,
    duration: count * segFrames,
    width: 1080,
    height: 1920,
    words: [],
    flags: [],
    markers: Array.from({ length: count }, (_, i) => ({
      frame: i * segFrames,
      name: `C${i + 1}_L1`,
      color: "Blue",
    })),
    tracks: [
      {
        id: "V1",
        name: "V1 Speaker",
        items: Array.from({ length: count }, (_, i) => ({
          key: `V1:${i * segFrames}`,
          track: "V1",
          rec: i * segFrames,
          len: segFrames,
          label: `Clip ${i + 1}`,
        })),
      },
      {
        id: "A1",
        name: "A1 Voice",
        items: Array.from({ length: count }, (_, i) => ({
          key: `A1:${i * segFrames}`,
          track: "A1",
          rec: i * segFrames,
          len: segFrames,
          label: `Voice ${i + 1}`,
        })),
      },
    ],
  } as unknown as TimelineView;

  const onSeek = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<EditTimeline view={vlogView} time={0} onSeek={onSeek} onEdit={() => {}} />));
    // At 1x zoom with 600px fallback width, the entire 34-minute timeline fits without clamping to 2075px
    const lane = host.querySelector<HTMLElement>("[data-lane='V1']")!;
    const v1Clips = [...lane.querySelectorAll<HTMLElement>("[data-key]")];
    expect(v1Clips.length).toBe(count);
    const lastClip = v1Clips.at(-1)!;
    expect(Number.parseFloat(lastClip.style.left) + Number.parseFloat(lastClip.style.width)).toBeLessThan(600);
    // Dense markers (< 28px apart) collapse to thin ticks instead of 150 overlapping text labels
    const markerLabels = [...host.querySelectorAll("span")].filter((s) => /^C\d+_L1$/.test(s.textContent ?? ""));
    expect(markerLabels.length).toBeLessThan(30);

    // Clicking & dragging on a clip outside Edit mode starts scrubbing immediately on down/move (scrub=true), and flushes exact frame on up (scrub=false)
    const firstClip = v1Clips[0]!;
    const scrollerEl = host.querySelector<HTMLElement>(".overflow-x-auto")!;
    scrollerEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 120, right: 600, bottom: 120, x: 0, y: 0, toJSON: () => ({}) });
    await act(async () => {
      firstClip.dispatchEvent(new PointerEvent("pointerdown", { clientX: 200, button: 0, bubbles: true }));
    });
    expect(onSeek).toHaveBeenLastCalledWith(expect.any(Number), true);
    // the playhead goes with the hand at once, before `time` says so (it stays 0 here: the picture answers late)
    const head = host.querySelector<HTMLElement>("[data-playhead]")!;
    const pressed = Number.parseFloat(head.style.left);
    expect(pressed).toBeGreaterThan(0);
    await act(async () => {
      firstClip.dispatchEvent(new PointerEvent("pointermove", { clientX: 260, bubbles: true }));
    });
    expect(onSeek).toHaveBeenLastCalledWith(expect.any(Number), true);
    expect(Number.parseFloat(head.style.left) - pressed).toBeCloseTo(60, 0);
    await act(async () => {
      firstClip.dispatchEvent(new PointerEvent("pointerup", { clientX: 260, bubbles: true }));
    });
    expect(onSeek).toHaveBeenLastCalledWith(expect.any(Number), false);
    // let go, it is where `time` is again
    expect(Number.parseFloat(head.style.left)).toBe(0);
    // Review's timeline wears the page's theme: no `dark` of its own
    expect(host.querySelector(".dark")).toBeNull();

    // Zooming way in virtualizes off-screen clips instead of mounting all 300 clip nodes
    for (let i = 0; i < 12; i++) {
      act(() => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "=", code: "Equal", bubbles: true, cancelable: true })));
    }
    const mountedClips = host.querySelectorAll("[data-key]").length;
    expect(mountedClips).toBeGreaterThan(0);
    expect(mountedClips).toBeLessThan(count * 2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("draws the clips where a zoom scrolls to at once: the one under the playhead is there after a zoom far into a long cut", async () => {
  // a hundred one-second shots; the playhead in the eighty-first
  const long = {
    ...view, duration: 2500,
    tracks: [{ id: "V1", name: "V1", items: Array.from({ length: 100 }, (_, i) => ({ key: `V1:${i}`, track: "V1", rec: i * 25, len: 25, label: `Shot ${i}` })) }],
  } as unknown as TimelineView;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<EditTimeline view={long} time={80.5} onSeek={() => {}} />));
    for (let i = 0; i < 12; i++) press("=");
    // the test browser sends no scroll event of its own: the clip is only there if the zoom said where it scrolled to
    expect(host.querySelector('[data-key="V1:80"]')).not.toBeNull();
    expect(host.querySelector('[data-key="V1:0"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
