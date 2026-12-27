// @vitest-environment happy-dom
import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useStudio } from "@/lib/store";
import { MobileTranscript } from "./MobileTranscript";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function cue(id: number, start: number, end: number, text: string) {
  return { id, start, end, words: [{ id, start, end, text }] };
}

const initial = useStudio.getState();
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;

function renderTranscript() {
  useStudio.setState({
    cues: [cue(1, 0, 1.8, "First"), cue(2, 2, 3.8, "Second")],
    currentTime: 0,
  });
  const onRender = vi.fn();
  root = createRoot(host);
  act(() => {
    root.render(
      <Profiler id="transcript" onRender={onRender}>
        <MobileTranscript />
      </Profiler>
    );
  });
  return onRender;
}

afterEach(() => {
  act(() => root.unmount());
  useStudio.setState(initial, true);
});

function activeRow() {
  return host.querySelector<HTMLElement>('[data-cue][class*="bg-violet"]');
}

it("only commits playback updates when entering or leaving a cue", () => {
  const onRender = renderTranscript();
  const { setCurrentTime } = useStudio.getState();
  expect(activeRow()?.dataset.cue).toBe("1");
  act(() => setCurrentTime(1.7));
  expect(onRender).toHaveBeenCalledTimes(1);

  act(() => setCurrentTime(1.8));
  expect(activeRow()).toBeNull();
  act(() => setCurrentTime(1.9));
  expect(onRender).toHaveBeenCalledTimes(2);

  act(() => setCurrentTime(2));
  expect(activeRow()?.dataset.cue).toBe("2");
  expect(onRender).toHaveBeenCalledTimes(3);
});

it("follows seeks and re-evaluates replacement cues at the same time", () => {
  renderTranscript();
  act(() => useStudio.getState().seek(3));
  expect(activeRow()?.dataset.cue).toBe("2");
  act(() => host.querySelector<HTMLButtonElement>('[data-cue="1"]')!.click());
  expect(useStudio.getState().currentTime).toBeCloseTo(0.01);
  expect(activeRow()?.dataset.cue).toBe("1");

  act(() => useStudio.setState({ cues: [cue(1, 0, 1, "Edited")] }));
  expect(activeRow()?.textContent).toContain("Edited");
  act(() => useStudio.setState({ cues: [cue(3, 0, 2, "New"), cue(1, 0, 1, "Overlap")] }));
  expect(activeRow()?.dataset.cue).toBe("3");
  act(() => useStudio.setState({ cues: [] }));
  expect(host.querySelector("[data-cue]")).toBeNull();
});
