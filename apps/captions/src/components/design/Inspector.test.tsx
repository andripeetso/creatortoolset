// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Stroke } from "@contracts/design";
import { StrokeList } from "./Inspector";

function Harness({ initial }: { initial: Stroke[] }) {
  const [strokes, setStrokes] = useState<Stroke[]>(initial);
  return <StrokeList strokes={strokes} colours={[]} onSet={setStrokes} onLive={() => {}} max={200} box />;
}

function typeAndBlur(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    input.focus();
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
  });
}

describe("StrokeList", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root?.unmount());
    host.remove();
    root = null;
  });

  it("keeps StrokeMore expanded when editing stroke color or width and adjusts index when removing another stroke", () => {
    act(() => {
      root!.render(
        <Harness
          initial={[
            { color: "#111111", width: 2 },
            { color: "#222222", width: 4 },
          ]}
        />,
      );
    });

    // Rows render top-first (index 1 first, index 0 second). Expand top stroke (index 1).
    const settingsBtns = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Stroke settings"]');
    expect(settingsBtns).toHaveLength(2);
    act(() => settingsBtns[0]!.click());
    expect(host.querySelector('input[aria-label="Dash length"]')).not.toBeNull();

    // Edit stroke width on the expanded row (replaces the Stroke object reference)
    const widthInput = host.querySelector<HTMLInputElement>('input[aria-label="Stroke width"]')!;
    typeAndBlur(widthInput, "8");
    expect(widthInput.value).toBe("8");
    expect(host.querySelector('input[aria-label="Dash length"]')).not.toBeNull();

    // Edit stroke hex color on the expanded row (replaces the Stroke object reference)
    const hexInput = host.querySelector<HTMLInputElement>('input[aria-label="Stroke as a hex code"]')!;
    typeAndBlur(hexInput, "FF0000");
    expect(hexInput.value).toBe("FF0000");
    expect(host.querySelector('input[aria-label="Dash length"]')).not.toBeNull();

    // Remove the lower stroke (index 0); the expanded stroke (was index 1 -> now index 0) stays expanded
    const removeBtns = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove the stroke"]');
    expect(removeBtns).toHaveLength(2);
    act(() => removeBtns[1]!.click());
    expect(host.querySelectorAll('button[aria-label="Stroke settings"]')).toHaveLength(1);
    expect(host.querySelector('input[aria-label="Dash length"]')).not.toBeNull();

    // Removing the expanded stroke itself closes the drawer
    const lastRemove = host.querySelector<HTMLButtonElement>('button[aria-label="Remove the stroke"]')!;
    act(() => lastRemove.click());
    expect(host.querySelector('input[aria-label="Dash length"]')).toBeNull();
  });
});
