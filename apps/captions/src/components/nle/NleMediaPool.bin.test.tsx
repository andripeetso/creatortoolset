// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { withKeys, type NleTimeline } from "@/lib/nle/model";
import { NleMediaPool } from "./NleMediaPool";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// An empty timeline opens its Media Pool on the Library bin, and files dropped on the pool go to onFiles
const empty = withKeys({ timeline: { fps: 25, name: "New" }, sources: {}, tracks: { V1: { items: [] }, A1: { items: [] } } } as unknown as NleTimeline);
const oneClip = withKeys({
  timeline: { fps: 25, name: "Clip" },
  sources: { s1: { path: "clip.mp4", fps: 25, dur: 50 } },
  tracks: { V1: { items: [{ src: "s1", in: 0, len: 50, rec: 0 }] }, A1: { items: [] } },
} as unknown as NleTimeline);

function mount(opts: { onFiles?: (files: DataTransfer | File[]) => void; bin?: ReactNode; tl?: NleTimeline } = {}) {
  const onFiles = opts.onFiles ?? vi.fn<(files: DataTransfer | File[]) => void>();
  const initialBin = "bin" in opts ? opts.bin : <p>bin</p>;
  const initialTl = opts.tl ?? empty;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    void act(() => root.unmount());
    host.remove();
  });
  const render = (nextBin = initialBin, nextTl = initialTl) =>
    void act(() => {
      root.render(
        <NleMediaPool tl={nextTl} nameOf={(s) => s} here={() => null} bin={nextBin} onPick={() => {}} onOpen={() => {}} onDrag={() => {}} onBinDrag={() => {}} onFiles={onFiles} />,
      );
    });
  render();
  return { host, onFiles, render };
}

describe("the Media Pool of a new timeline", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("opens on the Library bin and offers Add files there", () => {
    const { host } = mount();
    expect(host.textContent).toContain("bin");
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Add files"]')).toBeTruthy();
  });

  it("switches an empty timeline to the Library bin when the bin arrives after initial mount, and stays there after a clip is added", () => {
    const { host, render } = mount({ bin: undefined, tl: empty });
    expect(host.textContent).not.toContain("bin");
    render(<p>bin</p>, empty);
    expect(host.textContent).toContain("bin");
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Add files"]')).toBeTruthy();
    // adding a clip to the timeline keeps the user in the Library bin
    render(<p>bin</p>, oneClip);
    expect(host.textContent).toContain("bin");
  });

  it("does not override a bin the user already selected before Library arrived", () => {
    const { host, render } = mount({ bin: undefined, tl: empty });
    const master = [...host.querySelectorAll<HTMLButtonElement>('nav[aria-label="Bins"] button')].find((b) => b.textContent?.trim() === "Master")!;
    act(() => master.click());
    render(<p>bin</p>, empty);
    expect(host.textContent).not.toContain("bin");
  });

  it("hands files dropped on the pool to onFiles", () => {
    const { host, onFiles } = mount();
    const pool = host.querySelector("p")!; // the bin's own text: a drop there bubbles to the pool's column
    const dt = { types: ["Files"], files: [], dropEffect: "" };
    const ev = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "dataTransfer", { value: dt });
    act(() => void pool.dispatchEvent(ev));
    expect(onFiles).toHaveBeenCalledWith(dt);
  });

  it("shows unplaced local sources in Master with a Local badge, keeps Add files available, and supports Remove from pool", () => {
    const withLocal = withKeys({
      timeline: { fps: 30, name: "Local" },
      sources: {
        local_1: { versionId: "local_1", name: "Raw clip", path: "Raw clip.mov", fps: 30, dur: 150, w: 1920, h: 1080, local: true, mediaKind: "video" },
      },
      tracks: { V1: { items: [] }, A1: { items: [] } },
    } as unknown as NleTimeline);
    const onRemoveSource = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    onTestFinished(() => {
      void act(() => root.unmount());
      host.remove();
    });
    act(() => {
      root.render(
        <NleMediaPool
          tl={withLocal}
          nameOf={(s) => String(withLocal.sources[s]?.name ?? s)}
          here={() => ({ url: "blob:raw" })}
          bin={<p>bin</p>}
          onPick={() => {}}
          onOpen={() => {}}
          onDrag={() => {}}
          onBinDrag={() => {}}
          onFiles={() => {}}
          onRemoveSource={onRemoveSource}
        />,
      );
    });
    // Switch to In this timeline bin -> Add files is still enabled and unplaced local source shows with Local badge
    const inTimeline = [...host.querySelectorAll<HTMLButtonElement>('nav[aria-label="Bins"] button')].find((b) => b.textContent?.includes("In this timeline"))!;
    act(() => inTimeline.click());
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Add files"]')).toBeTruthy();
    expect(host.textContent).toContain("Raw clip");
    expect(host.textContent).toContain("Local");

    // Right-click unused local clip card -> Remove from pool triggers onRemoveSource("local_1")
    const card = [...host.querySelectorAll<HTMLElement>('[role="button"]')].find((el) => el.textContent?.includes("Raw clip"))!;
    act(() => void card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })));
    const removeItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === "Remove from pool")!;
    expect(removeItem).toBeTruthy();
    act(() => removeItem.click());
    expect(onRemoveSource).toHaveBeenCalledWith("local_1");
  });
});

