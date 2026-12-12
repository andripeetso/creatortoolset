// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useLiveStatus } from "./useLiveStatus";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let changed: () => void;
vi.mock("@/lib/sync", () => ({
  onTopic: (_topic: string, notify: () => void) => { changed = notify; return () => {}; },
  whenVisible: (_key: string, run: () => void) => run(),
}));

it("shows slow results during sustained activity, coalesces changes and drops an old library's reply", async () => {
  vi.useFakeTimers();
  const div = document.createElement("div");
  const root = createRoot(div);
  const reads: ((value: string) => void)[] = [];
  const read = () => new Promise<string>(resolve => reads.push(resolve));
  function Probe({ id }: { id: string }) {
    return <span>{useLiveStatus(id, read).data}</span>;
  }
  try {
    act(() => root.render(<Probe id="first" />));
    for (let i = 0; i < 3; i++) {
      changed();
      act(() => vi.advanceTimersByTime(3000));
    }
    expect(reads).toHaveLength(1);
    await act(async () => reads[0]!("Working"));
    expect(div.textContent).toBe("Working");
    expect(reads).toHaveLength(2);
    act(() => root.render(<Probe id="second" />));
    await act(async () => reads[2]!("Ready"));
    await act(async () => reads[1]!("Old"));
    expect(div.textContent).toBe("Ready");
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});
