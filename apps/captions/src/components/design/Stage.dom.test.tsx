// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignPage } from "@contracts/design";
import { setAidPref } from "@/lib/design/aids";
import { viewStore } from "@/lib/design/view";
import { Stage } from "./Stage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let origGetContext: typeof HTMLCanvasElement.prototype.getContext;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    save: () => {},
    restore: () => {},
    setTransform: () => {},
    scale: () => {},
    translate: () => {},
    clearRect: () => {},
    fillRect: () => {},
    strokeRect: () => {},
    beginPath: () => {},
    rect: () => {},
    clip: () => {},
    drawImage: () => {},
    createPattern: () => ({}),
    getTransform: () => ({ a: 1 }),
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  setAidPref("rulers", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  setAidPref("rulers", false);
  HTMLCanvasElement.prototype.getContext = origGetContext;
  vi.unstubAllGlobals();
});

const samplePage: DesignPage = {
  id: "p1",
  x: 0,
  y: 0,
  w: 500,
  h: 500,
  background: "#ffffff",
  guides: [{ axis: "x", at: 120 }],
  layers: [],
};

function renderStage(locked: boolean, onCommit: (pages: DesignPage[]) => void) {
  const view = viewStore();
  view.set({ x: 40, y: 40, z: 1 });
  return (
    <Stage
      pages={[samplePage]}
      at={0}
      width={500}
      height={500}
      room={{ w: 800, h: 600 }}
      view={view}
      loaded={new Map()}
      version={0}
      selected={[]}
      framed={false}
      framedIds={[]}
      onPick={() => {}}
      onLive={() => {}}
      onCommit={onCommit}
      tool={locked ? "hand" : "move"}
      onMake={() => {}}
      onMakeFrame={() => {}}
      editing={null}
      onEdit={() => {}}
      onMakePath={() => {}}
      shaping={null}
      onShape={() => {}}
      cropping={null}
      onCrop={() => {}}
      keepRatio={true}
      pointed={null}
      dropper={null}
      menu={null}
      locked={locked}
    />
  );
}

describe("Stage read-only (locked) ruler guides", () => {
  it("disables dragging new or existing ruler guides when locked, while keeping them interactive when unlocked", async () => {
    const lockedCommit = vi.fn();
    await act(async () => {
      root!.render(renderStage(true, lockedCommit));
    });

    const aidsBox = host!.querySelector<HTMLElement>("[data-aids]")!;
    aidsBox.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) });

    const topRuler = host!.querySelector<HTMLElement>('[data-ruler="x"]')!;
    const existingGuide = host!.querySelector<HTMLElement>('[data-guide="p1:0"]')!;
    expect(topRuler).toBeTruthy();
    expect(existingGuide).toBeTruthy();

    // Attempt to drag a new guide from the top ruler onto frame p1 while locked
    await act(async () => {
      topRuler.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 150, clientY: 10 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 150, clientY: 200 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 150, clientY: 200 }));
    });
    // Attempt to drag existing guide p1:0 while locked
    await act(async () => {
      existingGuide.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 160, clientY: 150 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 240, clientY: 150 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 240, clientY: 150 }));
    });
    expect(lockedCommit).not.toHaveBeenCalled();

    // Unlocked: dragging from the top ruler onto frame p1 creates and commits the new guide
    const unlockedCommit = vi.fn();
    await act(async () => {
      root!.render(renderStage(false, unlockedCommit));
    });
    const unlockedAids = host!.querySelector<HTMLElement>("[data-aids]")!;
    unlockedAids.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) });
    const unlockedRuler = host!.querySelector<HTMLElement>('[data-ruler="x"]')!;

    await act(async () => {
      unlockedRuler.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 150, clientY: 10 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 150, clientY: 200 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 150, clientY: 200 }));
    });
    expect(unlockedCommit).toHaveBeenCalledTimes(1);
    expect(unlockedCommit.mock.calls[0]![0][0].guides).toEqual([
      { axis: "x", at: 120 },
      { axis: "y", at: 160 },
    ]);
  });
});
