// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { withKeys, type NleTimeline } from "@/lib/nle/model";
import { NleMediaPool } from "./NleMediaPool";

// An empty timeline opens its Media Pool on the Library bin, and files dropped on the pool go to onFiles
const empty = withKeys({ timeline: { fps: 25, name: "New" }, sources: {}, tracks: { V1: { items: [] }, A1: { items: [] } } } as unknown as NleTimeline);

function mount(onFiles = vi.fn()) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    void act(() => root.unmount());
    host.remove();
  });
  void act(() => {
    root.render(
      <NleMediaPool tl={empty} nameOf={() => ""} here={() => null} bin={<p>bin</p>} onPick={() => {}} onOpen={() => {}} onDrag={() => {}} onBinDrag={() => {}} onFiles={onFiles} />,
    );
  });
  return { host, onFiles };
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

  it("hands files dropped on the pool to onFiles", () => {
    const { host, onFiles } = mount();
    const pool = host.querySelector("p")!; // the bin's own text: a drop there bubbles to the pool's column
    const dt = { types: ["Files"], files: [], dropEffect: "" };
    const ev = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "dataTransfer", { value: dt });
    act(() => void pool.dispatchEvent(ev));
    expect(onFiles).toHaveBeenCalledWith(dt);
  });
});
