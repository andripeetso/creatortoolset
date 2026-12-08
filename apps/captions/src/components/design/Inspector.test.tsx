// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Design, DesignPage, Layer, Stroke } from "@contracts/design";
import { viewStore } from "@/lib/design/view";
import { Inspector, StrokeList } from "./Inspector";

function Harness({ initial, locked }: { initial: Stroke[]; locked?: boolean }) {
  const [strokes, setStrokes] = useState<Stroke[]>(initial);
  return <StrokeList strokes={strokes} colours={[]} onSet={setStrokes} onLive={() => {}} max={200} box locked={locked} />;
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

  it("blocks mutations and live previews when locked while keeping Stroke settings readable", () => {
    const onSet = vi.fn();
    const onLive = vi.fn();
    const onDropper = vi.fn();
    act(() => {
      root!.render(
        <StrokeList
          strokes={[{ color: "#111111", width: 4 }]}
          colours={[]}
          onSet={onSet}
          onLive={onLive}
          onDropper={onDropper}
          max={200}
          box
          locked
        />,
      );
    });

    const addBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Add a stroke"]')!;
    const removeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Remove the stroke"]')!;
    const hideBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Hide the stroke"]')!;
    const widthInput = host.querySelector<HTMLInputElement>('input[aria-label="Stroke width"]')!;
    const hexInput = host.querySelector<HTMLInputElement>('input[aria-label="Stroke as a hex code"]')!;
    const swatchBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Stroke"]')!;

    expect(addBtn.disabled).toBe(true);
    expect(removeBtn.disabled).toBe(true);
    expect(hideBtn.disabled).toBe(true);
    expect(widthInput.disabled).toBe(true);
    expect(hexInput.disabled).toBe(true);
    expect(swatchBtn.disabled).toBe(true);

    // Attempt scrub on width label: must not trigger onLive or onSet
    const widthField = host.querySelector<HTMLElement>('[data-field="Stroke width"] > span')!;
    act(() => {
      widthField.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 10 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 50 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 50 }));
    });
    expect(onLive).not.toHaveBeenCalled();
    expect(onSet).not.toHaveBeenCalled();

    // Stroke settings disclosure stays interactive for read-only inspection, while inner controls are disabled
    const settingsBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Stroke settings"]')!;
    expect(settingsBtn.disabled).toBe(false);
    act(() => settingsBtn.click());
    const dashInput = host.querySelector<HTMLInputElement>('input[aria-label="Dash length"]')!;
    expect(dashInput).not.toBeNull();
    expect(dashInput.disabled).toBe(true);
  });
});

describe("Inspector locked mode", () => {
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

  it("disables editing controls and blocks preview/crop/edit callbacks while keeping Export enabled", () => {
    const pictureLayer: Layer = {
      id: "l1",
      type: "image",
      picture: "pic-1",
      fit: "cover",
      x: 10,
      y: 20,
      w: 300,
      h: 200,
    };
    const page: DesignPage = {
      id: "p1",
      name: "Cover",
      x: 0,
      y: 0,
      w: 1080,
      h: 1350,
      background: "#ffffff",
      layers: [pictureLayer],
    };
    const design: Design = {
      id: "d1",
      owner: "u1",
      name: "Tiny Acrobatics Poster",
      kind: "carousel",
      format: "portrait",
      width: 1080,
      height: 1350,
      pages: [page],
      pictures: ["pic-1"],
      createdAt: 1767225600000,
      updatedAt: 1767225600000,
    };

    const onPreview = vi.fn();
    const onPatch = vi.fn();
    const onPage = vi.fn();
    const onPagePreview = vi.fn();
    const onAlign = vi.fn();
    const onDistribute = vi.fn();
    const onExport = vi.fn();
    const onCrop = vi.fn();
    const onCutOut = vi.fn();
    const onSplit = vi.fn();
    const onDropper = vi.fn();

    act(() => {
      root!.render(
        <Inspector
          design={design}
          page={page}
          at={0}
          count={1}
          picked={[pictureLayer]}
          locked
          onPreview={onPreview}
          onPatch={onPatch}
          onPage={onPage}
          onPagePreview={onPagePreview}
          onAlign={onAlign}
          onDistribute={onDistribute}
          view={viewStore()}
          onZoom={() => {}}
          framesPicked={[]}
          onExport={onExport}
          cropping={false}
          onCrop={onCrop}
          ratio={false}
          onRatio={() => {}}
          onCutOut={onCutOut}
          onSplit={onSplit}
          cutting={false}
          onGroup={() => {}}
          onUngroup={() => {}}
          onAutoLayout={() => {}}
          onCombine={() => {}}
          flow={null}
          colours={[]}
          onDropper={onDropper}
          onCopySize={() => {}}
        />,
      );
    });

    // Editing controls are disabled
    const xInput = host.querySelector<HTMLInputElement>('input[aria-label="X"]')!;
    const cropBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Move the picture inside its box"]')!;
    const alignBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Align left"]')!;
    const slider = host.querySelector<HTMLDivElement>('[role="slider"][aria-label="Exposure"]')!;
    expect(xInput.disabled).toBe(true);
    expect(cropBtn.disabled).toBe(true);
    expect(alignBtn.disabled).toBe(true);
    expect(slider.getAttribute("aria-disabled")).toBe("true");

    // Scrubbing X or dragging Exposure slider must not fire preview or patch
    const xHandle = host.querySelector<HTMLElement>('[data-field="X"] > span')!;
    act(() => {
      xHandle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 40 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 40 }));
      slider.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 40 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 40 }));
      cropBtn.click();
      alignBtn.click();
    });
    expect(onPreview).not.toHaveBeenCalled();
    expect(onPatch).not.toHaveBeenCalled();
    expect(onPage).not.toHaveBeenCalled();
    expect(onPagePreview).not.toHaveBeenCalled();
    expect(onCrop).not.toHaveBeenCalled();
    expect(onAlign).not.toHaveBeenCalled();
    expect(onCutOut).not.toHaveBeenCalled();
    expect(onSplit).not.toHaveBeenCalled();
    expect(onDropper).not.toHaveBeenCalled();

    // Export section remains interactive in read-only mode
    const jpgBtn = [...host.querySelectorAll<HTMLButtonElement>('div[aria-label="File type"] button')].find((b) => b.textContent === "JPG")!;
    const exportBtn = [...host.querySelectorAll<HTMLButtonElement>('section[aria-label="Export"] button')].find((b) => b.textContent?.includes("Export Cover"))!;
    expect(jpgBtn.disabled).toBe(false);
    expect(exportBtn.disabled).toBe(false);
    act(() => jpgBtn.click());
    act(() => exportBtn.click());
    expect(onExport).toHaveBeenCalledWith(0, { jpeg: true, scale: 1 });
  });
});
