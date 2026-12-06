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
