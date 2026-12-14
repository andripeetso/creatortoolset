// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { watchWheelPlaces } from "./mac-wheel";

describe("watchWheelPlaces", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete (window as unknown as { webkit?: unknown }).webkit;
    vi.restoreAllMocks();
  });

  it("skips elementFromPoint on unrelated DOM mutations during scrolling, but rechecks when a snap surface mounts or leaves", async () => {
    const postMessage = vi.fn();
    (window as unknown as { webkit: unknown }).webkit = { messageHandlers: { wheel: { postMessage } } };
    let under: Element | null = document.body;
    const elementFromPoint = vi.fn(() => under);
    document.elementFromPoint = elementFromPoint;
    const rafs: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafs.push(cb);
      return rafs.length;
    });

    watchWheelPlaces(window);
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 50, clientY: 50 }));
    window.dispatchEvent(new Event("pointerover"));
    expect(postMessage).toHaveBeenLastCalledWith("glide");
    expect(elementFromPoint).not.toHaveBeenCalled();

    // Unrelated gallery tiles mounting or unmounting during scroll must not schedule a layout hit-test.
    const tiles: HTMLElement[] = [];
    for (let i = 0; i < 20; i++) {
      const tile = document.createElement("div");
      tile.appendChild(document.createElement("img"));
      document.body.appendChild(tile);
      tiles.push(tile);
    }
    tiles[0]!.remove();
    await Promise.resolve();
    expect(rafs).toHaveLength(0);
    expect(elementFromPoint).not.toHaveBeenCalled();

    // Mounting a [data-wheel="snap"] surface schedules one coalesced rAF hit-test.
    const canvas = document.createElement("div");
    canvas.setAttribute("data-wheel", "snap");
    under = canvas;
    document.body.appendChild(canvas);
    await Promise.resolve();
    expect(rafs).toHaveLength(1);
    rafs.shift()!(16);
    expect(elementFromPoint).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenLastCalledWith("snap");

    // Opening a modal over the snap canvas switches to glide; closing it without moving the mouse restores snap.
    const modal = document.createElement("div");
    under = modal;
    document.body.appendChild(modal);
    await Promise.resolve();
    expect(rafs).toHaveLength(1);
    rafs.shift()!(24);
    expect(postMessage).toHaveBeenLastCalledWith("glide");

    under = canvas;
    modal.remove();
    await Promise.resolve();
    expect(rafs).toHaveLength(1);
    rafs.shift()!(32);
    expect(postMessage).toHaveBeenLastCalledWith("snap");

    // Removing the snap surface while last === "snap" schedules a recheck back to glide.
    under = document.body;
    canvas.remove();
    await Promise.resolve();
    expect(rafs).toHaveLength(1);
    rafs.shift()!(40);
    expect(elementFromPoint).toHaveBeenCalledTimes(4);
    expect(postMessage).toHaveBeenLastCalledWith("glide");
  });
});
