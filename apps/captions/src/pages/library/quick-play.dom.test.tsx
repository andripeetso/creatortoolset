// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/here", () => ({ localOf: vi.fn(async () => undefined) }));

const played: string[] = [];
class FakeAudio {
  src = "";
  duration = 0;
  currentTime = 0;
  ontimeupdate: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn(async () => void played.push(this.src));
  pause = vi.fn();
}
vi.stubGlobal("Audio", FakeAudio);

const { stopQuickPlay, toggleQuickPlay, useQuickPlay } = await import("./quick-play");
/** What useQuickPlay(id) answers now, rendered in a root of its own. */
function renderHook(id: string) {
  const result = { current: null as number | null };
  function Probe() {
    result.current = useQuickPlay(id);
    return null;
  }
  act(() => createRoot(document.createElement("div")).render(<Probe />));
  return { result };
}
const sound = (id: string) => ({ id, libraryId: "lib", versionId: `v-${id}` });

describe("quick play", () => {
  afterEach(() => {
    stopQuickPlay();
    played.length = 0;
  });

  it("plays one sound at a time, and a second click stops it", async () => {
    const a = renderHook("a");
    const b = renderHook("b");
    await act(() => toggleQuickPlay(sound("a")));
    expect(a.result.current).toBe(0);
    expect(played).toEqual(["/api/library/media/v-a/play"]);
    await act(() => toggleQuickPlay(sound("b")));
    expect(a.result.current).toBeNull();
    expect(b.result.current).toBe(0);
    await act(() => toggleQuickPlay(sound("b")));
    expect(b.result.current).toBeNull();
  });

  it("plays nothing when only the server could play it and it plays nothing", async () => {
    const a = renderHook("a");
    await act(() => toggleQuickPlay(sound("a"), false));
    expect(played).toEqual([]);
    expect(a.result.current).toBeNull();
  });
});
