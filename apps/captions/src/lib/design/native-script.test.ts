import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Design, DesignPage, Layer } from "@contracts/design";
import { nativeScript, type NativeStep } from "./native-script";

const text = (id: string, words: string, more: object = {}) => ({ id, type: "text", text: words, font: "Poppins", size: 32, color: "#1c1c28", align: "left", x: 0, y: 0, w: 300, h: 100, ...more }) as unknown as Layer;
const rect = (id: string, x: number, y: number, more: object = {}) => ({ id, type: "shape", shape: "rect", fill: "#ff5a36", x, y, w: 100, h: 60, ...more }) as unknown as Layer;
const picture = (id: string, more: object = {}) => ({ id, type: "image", picture: "pic1", fit: "cover", x: 0, y: 0, w: 200, h: 200, ...more }) as unknown as Layer;
const frame = (layers: Layer[], more: Partial<DesignPage> = {}): DesignPage => ({ id: "p1", x: 0, y: 0, w: 1080, h: 1350, background: "#ffffff", layers, ...more });
const design = (pages: DesignPage[], more: Partial<Design> = {}): Design => ({ id: "d", name: "Tiny Acrobatics", kind: "carousel", format: "portrait", width: 1080, height: 1350, owner: "u", pictures: ["pic1"], createdAt: 0, updatedAt: 0, pages, ...more });
/** The steps of one command, and those that make a layer of one type. */
const of = (steps: NativeStep[], command: string) => steps.filter((s) => s.command === command);
const made = (steps: NativeStep[], type: string) => of(steps, "node.create").filter((s) => s.params.type === type);
const propsOf = (s: NativeStep) => s.params.props as Record<string, unknown>;

describe("a design as a script for the Mac app's design engine", () => {
  it("makes a frame for each frame, in their order and place, and lays loose layers on the page", () => {
    const { steps } = nativeScript(
      design([
        frame([], { id: "p1", name: "Cover", x: 0, background: "#fff4e6" }),
        frame([rect("l1", 40, 50)], { id: "p2", x: 1200, y: 30, clip: false, fills: [] }),
        { id: "p3", loose: true, x: 3000, y: 40, background: "#ffffff", layers: [rect("l1", 10, 20)] },
      ]),
    );
    const frames = made(steps, "frame");
    expect(frames.map((s) => [s.params.name, s.params.x, s.params.y, s.params.width, s.params.height])).toEqual([["Cover", 0, 0, 1080, 1350], ["Frame 2", 1200, 30, 1080, 1350]]);
    expect(propsOf(frames[0]!)).toMatchObject({ fills: [{ type: "solid", color: "#fff4e6" }], clip: true });
    expect(propsOf(frames[1]!)).toMatchObject({ fills: [], clip: false });
    // a frame's layer lies in the frame's pixels, a loose one in the page's
    const [inFrame, loose] = made(steps, "rectangle");
    expect(inFrame!.params).toMatchObject({ parent: { $ref: frames[1]!.as }, x: 40, y: 50, width: 100, height: 60 });
    expect(loose!.params).toMatchObject({ x: 3010, y: 60 });
    expect(loose!.params.parent).toBeUndefined();
  });

  it("sets a text's words in a box of its own size, in its font's family and weight", () => {
    const { steps } = nativeScript(design([frame([text("l1", "Tiny 😀 Acrobatics", { font: "Inter ExtraBold", size: 100, lineHeight: 1.05, align: "center", valign: "middle", x: 80, y: 120, w: 920, h: 280, runs: [{ start: 8, end: 18, color: "#ff5a36" }] })])]));
    const [made1] = made(steps, "text");
    expect(made1!.params).toMatchObject({ text: "Tiny 😀 Acrobatics", x: 80, width: 920, height: 280 });
    expect(propsOf(made1!)).toMatchObject({ fontFamily: "Inter", fontWeight: 800, fontSize: 100, lineHeight: "105%", textAlign: "center", textAlignVertical: "middle", textAutoResize: "none", fills: [{ type: "solid", color: "#1c1c28" }] });
    // made a little higher: the engine sits Inter's letters 0.065 of the size lower in a line than ours
    expect(made1!.params.y).toBeCloseTo(113.5);
    // the engine counts the face as one letter, a string as two
    expect(of(steps, "text.style")[0]!.params).toMatchObject({ id: { $ref: made1!.as }, start: 7, end: 17, textFills: [{ type: "solid", color: "#ff5a36" }] });
  });

  it("places a picture by a path the Mac app fills in, and lists it", () => {
    const { steps, pictures } = nativeScript(design([frame([picture("l1", { x: 80, y: 560, w: 920, h: 560, radius: 48 }), picture("l2", { fit: "contain" }), picture("l3", { picture: "gone" })])]));
    const placed = of(steps, "image.place");
    expect(placed.map((s) => s.params)).toMatchObject([{ path: "ct-picture:pic1", mode: "fill", x: 80, y: 560, width: 920, height: 560 }, { path: "ct-picture:pic1", mode: "fit" }]);
    expect(of(steps, "node.set")[0]!.params).toEqual({ ids: [{ $ref: placed[0]!.as }], props: { cornerRadius: 48 } });
    expect(pictures).toEqual(["pic1"]);
    // one the design does not hold is never asked of the Mac app: the script would fail on it
    expect(JSON.stringify(steps)).not.toContain("ct-picture:gone");
  });

  it("carries picture credits on native layers and fills without losing their names", () => {
    const page = frame([
      picture("l1", { name: "Cover art" }),
      picture("l2", { name: "[Generated] Sky" }),
      picture("l3", { picture: "unknown", name: "Uploaded" }),
      picture("l5", { picture: "library", name: "[Source] Studio archive" }),
      rect("l4", 0, 0, { name: "Mat", fills: [
        { type: "image", picture: "library", mode: "fit" },
        { type: "image", picture: "edit", mode: "fill" },
      ] }),
    ], { name: "Intro", fills: [{ type: "image", picture: "still", mode: "fill" }] });
    const { steps } = nativeScript(design([page], {
      pictures: ["pic1", "unknown", "library", "edit", "still"],
      pictureOrigins: { pic1: "generated", library: "library", edit: "ai-edited", still: "video" },
    }));
    expect(made(steps, "frame")[0]!.params.name).toBe("[Source] Video frame Intro");
    expect(of(steps, "image.place").filter((s) => !s.params.target).map((s) => s.params.name)).toEqual(["[Generated] Cover art", "[Generated] Sky", "Uploaded", "[Source] Studio archive"]);
    expect(propsOf(made(steps, "rectangle")[0]!).name).toBe("[Source] Media Library [AI-edited] Mat");
  });

  it("makes a box's layers in it, and gathers a group's from what earlier steps made", () => {
    const box = { id: "b", type: "group", box: true, x: 100, y: 200, w: 300, h: 160, layers: [rect("b1", 10, 20)] } as unknown as Layer;
    const group = { id: "g", type: "group", x: 500, y: 600, w: 220, h: 60, layers: [rect("g1", 0, 0), rect("g2", 120, 0)] } as unknown as Layer;
    const { steps } = nativeScript(design([frame([box, group])]));
    const [page, inner] = made(steps, "frame");
    const [b1, g1, g2] = made(steps, "rectangle");
    expect(inner!.params).toMatchObject({ parent: { $ref: page!.as }, x: 100, y: 200, width: 300, height: 160 });
    expect(b1!.params).toMatchObject({ parent: { $ref: inner!.as }, x: 10, y: 20 });
    // the engine's group has no pixels of its own: its layers are placed in the frame, where the group puts them
    expect([g1!.params.x, g1!.params.y, g2!.params.x, g2!.params.y]).toEqual([500, 600, 620, 600]);
    expect(of(steps, "object.group")[0]!.params).toEqual({ ids: [{ $ref: g1!.as }, { $ref: g2!.as }] });
  });

  it("turns a layer the engine's way round, and mirrors one in a step after", () => {
    const { steps } = nativeScript(design([frame([rect("l1", 0, 0, { rotate: 30 }), rect("l2", 0, 0, { rotate: 30, flipX: true })])]));
    const [turned, mirrored] = made(steps, "rectangle");
    // ours turns clockwise, the engine's the other way
    expect(propsOf(turned!).rotation).toBe(-30);
    expect(propsOf(mirrored!).rotation).toBe(30);
    expect(of(steps, "object.flipH")[0]!.params).toEqual({ ids: [{ $ref: mirrored!.as }] });
  });

  it("keeps a mask to the layers it cuts when another mask comes after", () => {
    const { steps } = nativeScript(design([frame([rect("m1", 0, 0, { mask: "alpha" }), rect("l1", 0, 0), rect("m2", 0, 0, { mask: "vector" }), rect("l2", 0, 0)])]));
    const [m1, l1, m2] = made(steps, "rectangle");
    expect(propsOf(m1!)).toMatchObject({ isMask: true, maskType: "alpha" });
    expect(propsOf(m2!)).toMatchObject({ isMask: true, maskType: "vector" });
    // the engine's mask cuts every layer above it: the first with what it cuts is a group, the last needs none
    expect(of(steps, "object.group").map((s) => s.params)).toEqual([{ ids: [{ $ref: m1!.as }, { $ref: l1!.as }] }]);
  });

  it("leaves out empty groups and zero-length paths that the engine would refuse", () => {
    const { steps } = nativeScript(
      design([frame([
        { id: "g", type: "group", x: 0, y: 0, w: 0, h: 0, layers: [] } as unknown as Layer,
        { id: "p", type: "path", points: [{ x: 0, y: 0 }], x: 0, y: 0, w: 0, h: 0 } as unknown as Layer,
      ])]),
    );
    expect(of(steps, "object.group")).toEqual([]);
    expect(made(steps, "vector")).toEqual([]);
  });

  // CT_DESIGNER_CLI=<the engine's command line tool>: runs the script for real
  it.skipIf(!process.env.CT_DESIGNER_CLI)("runs in the engine: it takes every step of a design with every kind of layer", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "native-script-"));
    try {
      // a 1 × 1 PNG stands for every picture
      writeFileSync(path.join(dir, "picture.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
      const { steps, pictures } = nativeScript(EVERY);
      expect(pictures).toEqual(["pic1"]);
      writeFileSync(path.join(dir, "script.json"), JSON.stringify(steps).replace(/ct-picture:[^"]+/g, path.join(dir, "picture.png")));
      const ran = spawnSync(process.env.CT_DESIGNER_CLI!, ["run", path.join(dir, "script.json"), "--out", path.join(dir, "x.figcraft")], { encoding: "utf8" });
      const answers = ran.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { ok: boolean; step: number; command: string; error?: string });
      expect(answers.filter((a) => !a.ok)).toEqual([]);
      expect(answers.map((a) => a.command)).toEqual(steps.map((s) => s.command));
      const { designerSlides } = await import("../../../api/lib/designer-document");
      const frames = await designerSlides(readFileSync(path.join(dir, "x.figcraft")));
      expect(frames[0]!.pictureSources).toEqual(expect.arrayContaining(["[Generated] Panel", "[Generated] Photo"]));
      expect(frames[1]!.pictureSources).toEqual(["[Generated] Background"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // the engine reads this computer's fonts first: seconds on a busy one
  }, 60_000);
});

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="#ff2d55"/><path d="M10 10 L90 90" stroke="#000" stroke-width="6"/></svg>';
const at = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });
/** Every kind of layer and container, and what each can have: paints, lines, effects, masks, auto layout, a component and its copy. */
const EVERY = design(
  [
    frame(
      [
        rect("s1", 40, 40, { radius: [8, 24, 40, 56], smooth: 0.6, gradient: { to: "#5856d6", angle: 45 }, stroke: { color: "#000000", width: 6, dash: [12, 6], round: true }, shadow: { color: "#000000", opacity: 0.5, blur: 16, x: 10, y: 14 }, rotate: 10, pin: { x: "both", y: "scale" } }),
        { id: "s2", type: "shape", shape: "ellipse", fill: "#34c759", ...at(280, 40, 200, 120), fills: [{ type: "gradient", kind: "radial", angle: 0, stops: [{ at: 0, color: "#ffffff" }, { at: 1, color: "#34c75980" }] }], strokes: [{ color: "#1c1c28", width: 8, side: "inside" }, { color: "#ffffff", width: 2, hidden: true }] },
        { id: "s3", type: "shape", shape: "triangle", fill: "#ffcc00", ...at(520, 40, 160, 120), stroke: { color: "#1c1c28", width: 4, side: "outside", join: "bevel" } },
        { id: "s4", type: "shape", shape: "star", fill: "#ff9500", ...at(720, 40, 140, 140), fills: [{ type: "gradient", kind: "angular", angle: 30, stops: [{ at: 0, color: "#ff3b30" }, { at: 1, color: "#007aff" }] }] },
        { id: "s5", type: "shape", shape: "arrow", fill: "#5856d6", ...at(900, 60, 200, 80), flipX: true, rotate: 20, opacity: 0.8, blend: "multiply" },
        rect("s6", 1140, 40, { name: "Panel", fills: [{ type: "solid", color: "#e5e5ea" }, { type: "image", picture: "pic1", mode: "crop", crop: at(0.1, 0.1, 0.5, 0.5), opacity: 0.9 }, { type: "image", picture: "pic1", mode: "tile" }, { type: "image", picture: "gone", mode: "fill" }, { type: "gradient", kind: "diamond", angle: 0, stops: [{ at: 0, color: "#ffffff00" }, { at: 1, color: "#00000080" }] }], strokes: [{ color: "#1c1c28", width: 0, sides: [10, 0, 4, 0], side: "inside" }] }),
        text("t1", "Plain words that wrap inside their box as before", { ...at(40, 220, 300, 140), lineHeight: 1.3, balance: true, underline: true, strike: true }),
        text("t2", "Rich 😀 words in one text", { ...at(380, 220, 300, 140), font: "Inter", size: 36, align: "center", valign: "middle", runs: [{ start: 8, end: 13, color: "#ff3b30", weight: 800, underline: true }, { start: 17, end: 20, size: 56, font: "Caveat", italic: true, spacing: 2 }] }),
        text("t3", "Shrink these words so that they all fit the box they are in", { ...at(720, 220, 300, 100), size: 64, fit: "shrink", lines: 3 }),
        text("t4", "Outlined", { ...at(1060, 220, 300, 80), size: 60, font: "Anton", color: "#ffcc00", outline: { color: "#1c1c28", width: 4 }, case: "small", spacing: 4, align: "right", valign: "bottom", italic: true, rotate: -5 }),
        text("t5", "PHOTO", { ...at(1060, 300, 300, 90), size: 80, fills: [{ type: "image", picture: "pic1", mode: "fill" }], marks: [{ color: "#ffcc00" }] }),
        text("t6", "", { ...at(40, 380, 100, 30), fills: [], outline: { color: "#1c1c28", width: 2 } }),
        picture("i1", { name: "Photo", ...at(40, 420, 200, 200), radius: 30, smooth: 0.6, strokes: [{ color: "#1c1c28", width: 6 }] }),
        picture("i2", { ...at(280, 420, 200, 200), fit: "contain", zoom: 2, effects: [{ type: "shadow", color: "#000000", opacity: 0.4, blur: 20, x: 0, y: 12, spread: 4 }] }),
        picture("i3", { ...at(520, 420, 200, 200), crop: at(0.5, 0.5, 0.5, 0.5) }),
        picture("i4", { ...at(760, 420, 200, 200), zoom: 8, focus: { x: 0, y: 0 }, adjust: { saturation: -100, exposure: 20, warmth: 150 }, duotone: { dark: "#000000", light: "#ffffff" }, vignette: 30, grain: 30, blur: 4, rotate: -8, flipY: true, uncut: "pic1" }),
        picture("i5", { ...at(1000, 420, 160, 200), picture: "gone", radius: 20 }),
        picture("i6", { ...at(1200, 420, 160, 200), reference: true, locked: true }),
        { id: "d1", type: "drawing", svg: SVG, ...at(40, 660, 200, 120), rotate: 5, name: "Drawing" },
        { id: "p1", type: "path", points: [{ x: 0, y: 1, out: [0.3, -1] }, { x: 1, y: 0, in: [-0.3, 1] }], ...at(280, 660, 200, 120), stroke: { color: "#1c1c28", width: 6, start: "circle", end: "bar" } },
        { id: "p2", type: "path", points: [{ x: 0.5, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], closed: true, fill: "#af52de", ...at(520, 660, 160, 120) },
        { id: "p3", type: "path", points: [{ x: 0, y: 0 }], ...at(520, 660, 0, 0), stroke: { color: "#1c1c28", width: 6 } },
        { id: "g1", type: "group", ...at(720, 660, 200, 120), rotate: 15, flipY: true, name: "Badge", layers: [rect("g1a", 0, 0, { w: 200, h: 120, radius: 60 }), text("g1b", "Badge", { ...at(0, 0, 200, 120), color: "#ffffff", align: "center", valign: "middle" })] },
        { id: "g2", type: "group", boolean: "subtract", ...at(960, 660, 120, 120), fills: [{ type: "solid", color: "#007aff" }, { type: "image", picture: "pic1", mode: "fit" }], strokes: [{ color: "#1c1c28", width: 3 }], layers: [{ id: "g2a", type: "shape", shape: "ellipse", fill: "#000000", ...at(0, 0, 120, 120) }, text("g2b", "O", { ...at(30, 30, 60, 60) })] },
        { id: "g3", type: "group", ...at(1120, 660, 240, 120), layers: [text("g3a", "MASK", { ...at(0, 0, 240, 120), size: 96, font: "Anton", mask: "alpha" }), picture("g3b", { ...at(0, 0, 240, 120) })] },
        { id: "b1", type: "group", box: true, ...at(40, 820, 300, 160), clip: true, radius: 24, fills: [{ type: "solid", color: "#ffffff" }, { type: "image", picture: "pic1", mode: "fill", blend: "multiply" }], strokes: [{ color: "#1c1c28", width: 4, side: "inside" }], effects: [{ type: "inner-shadow", color: "#000000", opacity: 0.35, blur: 14, x: 0, y: 6 }], layers: [rect("b1a", 200, 80, { pin: { x: "right", y: "bottom" } })] },
        { id: "b2", type: "group", box: true, ...at(380, 820, 420, 100), radius: 16, fills: [{ type: "solid", color: "#1c1c28" }], layout: { dir: "row", gap: 16, pad: [16, 24, 16, 24], cross: "center" }, layers: [picture("b2a", { ...at(24, 16, 68, 68), absolute: true }), text("b2b", "Fills what is left", { ...at(108, 31, 204, 37), color: "#ffffff", sizing: { w: "fill", h: "hug" }, min: { w: 40 }, max: { w: 400, h: 200 } }), rect("b2c", 328, 16, { sizing: { h: "fill" } }), { id: "b2d", type: "drawing", svg: SVG, ...at(0, 0, 40, 40) }] },
        { id: "b3", type: "group", box: true, ...at(840, 820, 240, 170), fills: [{ type: "solid", color: "#e5e5ea" }], sizing: { w: "hug", h: "hug" }, layout: { dir: "column", gap: -4, pad: 20, cross: "end", between: true }, layers: [text("b3a", "Hugging", { ...at(20, 20, 136, 37), sizing: { w: "hug", h: "hug" } }), rect("b3b", 0, 0, { hidden: true }), { id: "b3g", type: "group", ...at(100, 67, 120, 83), absolute: true, layers: [rect("b3c", 0, 0), { id: "b3d", type: "shape", shape: "ellipse", fill: "#ff9500", ...at(60, 23, 60, 60) }] }, { id: "b3h", type: "group", boolean: "union", ...at(0, 0, 100, 60), fills: [{ type: "solid", color: "#007aff" }], layers: [rect("b3i", 0, 0)] }] },
        { id: "b4", type: "group", box: true, ...at(1120, 820, 240, 160), layout: { dir: "row", gap: 10, lineGap: 20, pad: 10, wrap: true, align: "center" }, layers: [rect("b4a", 15, 10), rect("b4b", 125, 10), rect("b4c", 70, 70, { mask: "luminance" }), rect("b4d", 70, 70), rect("b4e", 70, 70, { mask: "alpha", hidden: true }), rect("b4f", 70, 70)] },
        { id: "c1", type: "group", box: true, component: "card", ...at(40, 1020, 200, 80), layers: [text("c1a", "Button", { ...at(0, 0, 200, 80), bind: { text: "label" } })] },
        { id: "c2", type: "group", box: true, instance: { of: "card", props: { label: "Again" } }, ...at(280, 1020, 200, 80), layers: [text("c2.c1a", "Again", { ...at(0, 0, 200, 80) })] },
        rect("e1", 520, 1020, { fill: "#ffffff80", effects: [{ type: "background-blur", blur: 20 }, { type: "noise", amount: 20, size: 2 }, { type: "blur", blur: 2, hidden: true }] }),
        rect("e2", 760, 1020, { effects: [{ type: "progressive-blur", blur: 30, from: 0.3, to: 1, angle: 30 }], group: "pair" }),
        rect("e3", 1000, 1020, { blur: 8, flipX: true, flipY: true, rotate: 15 }),
      ],
      { w: 1400, h: 1160, gradient: { to: "#f2f2f7", angle: 90, via: "#ffffff" }, grain: 10, vignette: 20, block: "b1", safe: ["feed"], guides: [{ axis: "x", at: 40 }, { axis: "y", at: 200 }], grids: [{ kind: "columns", count: 4, gutter: 20, margin: 40, color: "#ff000020" }, { kind: "grid", size: 50, color: "#0000ff20", hidden: true }], strokes: [{ color: "#1c1c28", width: 2, side: "inside" }] },
    ),
    frame([], { id: "p2", x: 1500, name: "Background", fills: [{ type: "image", picture: "pic1", mode: "fill" }, { type: "solid", color: "#00000040" }] }),
    { id: "p3", loose: true, x: 3000, y: 100, w: 300, h: 100, background: "#ffffff", layers: [text("x1", "Loose on the canvas"), picture("x2", { ...at(0, 120, 100, 100) })] },
  ],
  { width: 1400, height: 1160, pictureOrigins: { pic1: "generated" }, styles: { colors: { accent: { name: "Accent", color: "#ff5a36" } } } },
);
