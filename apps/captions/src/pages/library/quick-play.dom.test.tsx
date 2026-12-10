// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const localOf = vi.fn(async (_library: string, _version: string): Promise<string | undefined> => undefined);
vi.mock("@/lib/here", () => ({ localOf: (library: string, version: string) => localOf(library, version) }));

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

  it("a sound still being found on this computer never plays once another was clicked", async () => {
    let found!: (url: string) => void;
    localOf.mockImplementationOnce(() => new Promise((r) => (found = r)));
    const a = renderHook("a");
    const b = renderHook("b");
    const slow = toggleQuickPlay(sound("a"));
    await act(() => toggleQuickPlay(sound("b")));
    found("ctlocal://a");
    await act(() => slow);
    expect(played).toEqual(["/api/library/media/v-b/play"]);
    expect(a.result.current).toBeNull();
    expect(b.result.current).toBe(0);
  });
});
