// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Design, DesignPage, GroupLayer, Layer, Stroke, TextLayer } from "@contracts/design";
import { viewStore } from "@/lib/design/view";
import { ComponentSection } from "./ComponentSection";
import { FramePresets } from "./FramePresets";
import { Inspector, StrokeList } from "./Inspector";
import { LayersPanel } from "./LayersPanel";
import { ColourStyles, DesignStylesContext } from "./StylesSection";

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

  it("blocks mutations and live previews when locked while keeping Stroke settings readable and inputs copyable", () => {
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
    expect(widthInput.readOnly).toBe(true);
    expect(widthInput.disabled).toBe(false);
    expect(hexInput.readOnly).toBe(true);
    expect(hexInput.disabled).toBe(false);
    expect(swatchBtn.disabled).toBe(true);

    // Attempt typing into readOnly inputs or scrubbing width label: must not trigger onLive or onSet
    typeAndBlur(widthInput, "99");
    typeAndBlur(hexInput, "FF0000");
    const widthField = host.querySelector<HTMLElement>('[data-field="Stroke width"] > span')!;
    act(() => {
      widthField.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 10 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 50 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 50 }));
    });
    expect(onLive).not.toHaveBeenCalled();
    expect(onSet).not.toHaveBeenCalled();

    // Stroke settings disclosure stays interactive for read-only inspection, while inner controls are readOnly/disabled
    const settingsBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Stroke settings"]')!;
    expect(settingsBtn.disabled).toBe(false);
    act(() => settingsBtn.click());
    const dashInput = host.querySelector<HTMLInputElement>('input[aria-label="Dash length"]')!;
    expect(dashInput).not.toBeNull();
    expect(dashInput.readOnly).toBe(true);
    expect(dashInput.disabled).toBe(false);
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

  it("disables editing controls and blocks preview/crop/edit callbacks while keeping Export enabled and inputs readOnly", () => {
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

    // Editing controls are readOnly / disabled
    const xInput = host.querySelector<HTMLInputElement>('input[aria-label="X"]')!;
    const cropBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Move the picture inside its box"]')!;
    const alignBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Align left"]')!;
    const slider = host.querySelector<HTMLDivElement>('[role="slider"][aria-label="Exposure"]')!;
    expect(xInput.readOnly).toBe(true);
    expect(xInput.disabled).toBe(false);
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

  it("keeps Go to main component enabled and blocks WordsField/instance edits, frame name, safe zones, and style mutations when locked", () => {
    const mainTitle: TextLayer = {
      id: "m_txt",
      type: "text",
      text: "Hello",
      font: "Inter",
      size: 48,
      color: "#111111",
      align: "left",
      x: 0,
      y: 0,
      w: 200,
      h: 60,
      bind: { text: "Heading", visible: "Show heading" },
    };
    const mainComp: GroupLayer = {
      id: "main_1",
      type: "group",
      name: "Card",
      component: "card",
      x: 0,
      y: 0,
      w: 300,
      h: 200,
      layers: [mainTitle],
    };
    const inst: GroupLayer = {
      id: "inst_1",
      type: "group",
      name: "Card copy",
      instance: { of: "card", props: { Heading: "Tiny Acrobatics", "Show heading": true } },
      x: 40,
      y: 40,
      w: 300,
      h: 200,
      layers: [],
    };
    const styledText: TextLayer = {
      id: "t_1",
      type: "text",
      text: "Body copy",
      font: "Inter",
      size: 32,
      color: "#222222",
      align: "left",
      textStyle: "body",
      styleOwn: ["size"],
      marks: [{ color: "#f2b63c", words: "Body" }],
      x: 10,
      y: 10,
      w: 200,
      h: 50,
    };
    const page: DesignPage = {
      id: "p1",
      name: "Slide 1",
      x: 0,
      y: 0,
      w: 1080,
      h: 1350,
      background: "#ffffff",
      layers: [mainComp, inst, styledText],
    };
    const design: Design = {
      id: "d1",
      owner: "u1",
      name: "Tiny Acrobatics Deck",
      kind: "carousel",
      format: "portrait",
      width: 1080,
      height: 1350,
      pages: [page],
      pictures: [],
      styles: { text: { body: { name: "Body", font: "Inter", size: 24 } } },
      createdAt: 1767225600000,
      updatedAt: 1767225600000,
    };

    const onLayer = vi.fn();
    const onGoToMain = vi.fn();
    const onPage = vi.fn();
    const onPatch = vi.fn();
    const onSetStyles = vi.fn();

    const renderInspector = (picked: Layer[]) => {
      act(() => {
        root!.render(
          <DesignStylesContext.Provider value={{ styles: design.styles ?? {}, set: onSetStyles, locked: true }}>
            <Inspector
              design={design}
              page={page}
              at={0}
              count={1}
              picked={picked}
              locked
              onPreview={() => {}}
              onPatch={onPatch}
              onPage={onPage}
              onPagePreview={() => {}}
              onAlign={() => {}}
              onDistribute={() => {}}
              view={viewStore()}
              onZoom={() => {}}
              framesPicked={[]}
              onExport={() => {}}
              cropping={false}
              onCrop={() => {}}
              ratio={false}
              onRatio={() => {}}
              onCutOut={() => {}}
              onSplit={() => {}}
              cutting={false}
              onGroup={() => {}}
              onUngroup={() => {}}
              onAutoLayout={() => {}}
              onCombine={() => {}}
              components={
                <ComponentSection
                  pages={[page]}
                  picked={picked}
                  path={[]}
                  onLayer={onLayer}
                  onMake={() => {}}
                  onPlace={() => {}}
                  onGoToMain={onGoToMain}
                />
              }
              flow={null}
              colours={[]}
              onDropper={() => {}}
              onCopySize={() => {}}
            />
          </DesignStylesContext.Provider>,
        );
      });
    };

    // 1. Instance selected: Go to main component stays interactive; WordsField is readOnly and does not mutate state/callbacks; Reset/Detach disabled
    renderInspector([inst]);
    const goBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Go to main component"]')!;
    expect(goBtn.disabled).toBe(false);
    act(() => goBtn.click());
    expect(onGoToMain).toHaveBeenCalledWith("card");

    const wordsInput = host.querySelector<HTMLInputElement>('input[aria-label="Heading"]')!;
    expect(wordsInput.readOnly).toBe(true);
    expect(wordsInput.disabled).toBe(false);
    expect(wordsInput.value).toBe("Tiny Acrobatics");
    typeAndBlur(wordsInput, "Changed");
    expect(wordsInput.value).toBe("Tiny Acrobatics");
    expect(onLayer).not.toHaveBeenCalled();

    const resetBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Reset")!;
    const detachBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Detach")!;
    expect(resetBtn.disabled).toBe(true);
    expect(detachBtn.disabled).toBe(true);

    // 2. Styled text selected: Highlighted words is readOnly; Reset to style & Update style are disabled
    renderInspector([styledText]);
    const highlightInput = host.querySelector<HTMLInputElement>('input[aria-label="Highlighted words"]')!;
    expect(highlightInput.readOnly).toBe(true);
    expect(highlightInput.disabled).toBe(false);
    const resetStyleBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Reset to style")!;
    const updateStyleBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Update style")!;
    expect(resetStyleBtn.disabled).toBe(true);
    expect(updateStyleBtn.disabled).toBe(true);

    // 3. Frame selected: frame name & Fill hex are readOnly; Safe zones checkboxes are disabled
    renderInspector([]);
    const frameName = host.querySelector<HTMLInputElement>('input[aria-label="The frame\'s name"]')!;
    const fillHex = host.querySelector<HTMLInputElement>('input[aria-label="Fill as a hex code"]')!;
    expect(frameName.readOnly).toBe(true);
    expect(frameName.disabled).toBe(false);
    expect(fillHex.readOnly).toBe(true);
    expect(fillHex.disabled).toBe(false);
    const safeCheckboxes = [...host.querySelectorAll<HTMLButtonElement>('div[aria-label="Safe zones"] button[role="checkbox"]')];
    expect(safeCheckboxes.length).toBeGreaterThan(0);
    expect(safeCheckboxes.every((b) => b.disabled)).toBe(true);
    act(() => safeCheckboxes[0]!.click());
    expect(onPage).not.toHaveBeenCalled();
  });

  it("disables mutation controls in FramePresets and LayersPanel when locked while keeping selection and expansion working", () => {
    const onAdd = vi.fn();
    act(() => {
      root!.render(<FramePresets view={viewStore()} locked onZoom={() => {}} onAdd={onAdd} />);
    });
    const presetBtns = [...host.querySelectorAll<HTMLButtonElement>('ul[aria-label="Frame sizes"] button')];
    expect(presetBtns.length).toBeGreaterThan(0);
    expect(presetBtns.every((b) => b.disabled)).toBe(true);
    act(() => presetBtns[0]!.click());
    expect(onAdd).not.toHaveBeenCalled();

    const page: DesignPage = {
      id: "p1",
      name: "Slide 1",
      x: 0,
      y: 0,
      w: 1080,
      h: 1350,
      background: "#ffffff",
      layers: [{ id: "l1", type: "shape", shape: "rect", fill: "#000000", x: 0, y: 0, w: 100, h: 100, name: "Box" }],
    };
    const onPick = vi.fn();
    const onPage = vi.fn();
    const onAddPage = vi.fn();
    act(() => {
      root!.render(
        <LayersPanel
          pages={[page]}
          at={0}
          selected={[]}
          framed={false}
          framedIds={[]}
          locked
          onPick={onPick}
          onPoint={() => {}}
          onPage={onPage}
          onMovePage={() => {}}
          onAddPage={onAddPage}
          onZoomTo={() => {}}
          onCarry={() => {}}
        />,
      );
    });
    const addFrameBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Add a frame"]')!;
    const lockBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Lock"]')!;
    const hideBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Hide"]')!;
    expect(addFrameBtn.disabled).toBe(true);
    expect(lockBtn.disabled).toBe(true);
    expect(hideBtn.disabled).toBe(true);

    // Double-click on layer does not open rename input, while single click still selects
    const layerRow = host.querySelector<HTMLElement>('[data-row="l:p1:l1"]')!;
    act(() => {
      layerRow.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      layerRow.click();
    });
    expect(host.querySelector('input[aria-label="Name"]')).toBeNull();
    expect(onPick).toHaveBeenCalledWith(0, ["l1"]);
    expect(onPage).not.toHaveBeenCalled();
    expect(onAddPage).not.toHaveBeenCalled();
  });

  it("respects LockedContext in StylesSection, ColourStyles, TextStyleRow, and EffectStyleRow without stylesCtx.locked and closes open popovers on lock", () => {
    const styledText: TextLayer = {
      id: "t_fx",
      type: "text",
      text: "Tiny Acrobatics",
      font: "Inter",
      size: 32,
      color: "#222222",
      align: "left",
      textStyle: "body",
      effectStyle: "soft",
      effects: [{ type: "shadow", color: "#000000", opacity: 0.2, blur: 12, x: 0, y: 4 }],
      x: 10,
      y: 10,
      w: 200,
      h: 50,
    };
    const page: DesignPage = {
      id: "p1",
      name: "Slide 1",
      x: 0,
      y: 0,
      w: 1080,
      h: 1350,
      background: "#ffffff",
      layers: [styledText],
    };
    const design: Design = {
      id: "d1",
      owner: "u1",
      name: "Tiny Acrobatics Styles",
      kind: "carousel",
      format: "portrait",
      width: 1080,
      height: 1350,
      pages: [page],
      pictures: [],
      styles: {
        colors: { brand: { name: "Brand", color: "#0d99ff" } },
        text: { body: { name: "Body", font: "Inter", size: 24 } },
        effects: { soft: { name: "Soft shadow", effects: [{ type: "shadow", color: "#000000", opacity: 0.2, blur: 12, x: 0, y: 4 }] } },
      },
      createdAt: 1767225600000,
      updatedAt: 1767225600000,
    };

    const onPatch = vi.fn();
    const onPickColour = vi.fn();
    const onSetStyles = vi.fn();

    // Notice DesignStylesContext omits `locked` completely: locking comes ONLY from Inspector's LockedContext.
    const renderWithLock = (locked: boolean, picked: Layer[]) => {
      act(() => {
        root!.render(
          <DesignStylesContext.Provider value={{ styles: design.styles ?? {}, set: onSetStyles }}>
            <Inspector
              design={design}
              page={page}
              at={0}
              count={1}
              picked={picked}
              locked={locked}
              onPreview={() => {}}
              onPatch={onPatch}
              onPage={() => {}}
              onPagePreview={() => {}}
              onAlign={() => {}}
              onDistribute={() => {}}
              view={viewStore()}
              onZoom={() => {}}
              framesPicked={[]}
              onExport={() => {}}
              cropping={false}
              onCrop={() => {}}
              ratio={false}
              onRatio={() => {}}
              onCutOut={() => {}}
              onSplit={() => {}}
              cutting={false}
              onGroup={() => {}}
              onUngroup={() => {}}
              onAutoLayout={() => {}}
              onCombine={() => {}}
              components={<ColourStyles style="brand" color="#0d99ff" onPick={onPickColour} />}
              flow={null}
              colours={[]}
              onDropper={() => {}}
              onCopySize={() => {}}
            />
          </DesignStylesContext.Provider>,
        );
      });
    };

    // 1. Unlocked with no layer picked: StylesSection renders
    renderWithLock(false, []);
    expect(host.querySelector('section[aria-label="Styles"]')).not.toBeNull();

    // 2. Locked via LockedContext only: StylesSection hides even without stylesCtx.locked
    renderWithLock(true, []);
    expect(host.querySelector('section[aria-label="Styles"]')).toBeNull();

    // 3. Unlocked with styled text picked: open EffectStyleRow popover, then flip locked false -> true
    renderWithLock(false, [styledText]);
    const effectStyleBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Effect style"]')!;
    expect(effectStyleBtn.disabled).toBe(false);
    act(() => effectStyleBtn.click());
    expect(document.body.querySelector('ul[aria-label="Effect styles"]')).not.toBeNull();

    // Flipping locked to true immediately closes the open EffectStyleRow popover and disables EffectStyleRow + ColourStyles
    renderWithLock(true, [styledText]);
    expect(document.body.querySelector('ul[aria-label="Effect styles"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Effect style"]')!.disabled).toBe(true);
    const colourStyleBtns = [...host.querySelectorAll<HTMLButtonElement>('ul[aria-label="Colour styles"] button')];
    expect(colourStyleBtns).toHaveLength(1);
    expect(colourStyleBtns[0]!.disabled).toBe(true);
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("New colour style"))).toBe(false);
    act(() => colourStyleBtns[0]!.click());
    expect(onPickColour).not.toHaveBeenCalled();

    // 4. TextStyleRow popover also closes when locked flips false -> true
    renderWithLock(false, [styledText]);
    const textStyleBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Text style"]')!;
    act(() => textStyleBtn.click());
    expect(document.body.querySelector('ul[aria-label="Text styles"]')).not.toBeNull();
    renderWithLock(true, [styledText]);
    expect(document.body.querySelector('ul[aria-label="Text styles"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Text style"]')!.disabled).toBe(true);
  });
});
