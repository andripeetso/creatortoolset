import { describe, expect, it } from "vitest";
import { DESIGN_LIMITS, type DesignPage, type ImageLayer, type LayeredSvgParts, type SplitAnswer, type TextLayer } from "@contracts/design";
import { SPLIT_FONTS, layeredSvgLayers, splitLayers } from "./split";

// what a Mac read on a drawn 1080 × 1350 slide: a two-line heading, a two-line line under it in yellow, and a sticker's words
const px = (x: number, y: number, w: number, h: number) => ({ x: x / 1080, y: y / 1350, w: w / 1080, h: h / 1350 });
const answer: SplitAnswer = {
  background: "bbbbbbbb.png",
  pieces: [{ ...px(400, 900, 300, 300), picture: "cccccccc.png" }],
  lines: [
    { text: "Floor first.", color: "#ffffff", ink: 0.4, ...px(87, 224, 726, 124) },
    { text: "Then sitting.", color: "#ffffff", ink: 0.4, ...px(86, 377, 856, 134) },
    { text: "Start low and build up slowly,", color: "#f5c542", ink: 0.2, ...px(90, 586, 616, 50) },
    { text: "not all in one go.", color: "#f5c542", ink: 0.2, ...px(90, 644, 484, 50) },
    { text: "3 tips", color: "#1d2a5c", ink: 0.35, ...px(784, 1078, 150, 56) },
  ],
};
const picture: ImageLayer = { id: "l1", type: "image", picture: "aaaaaaaa.png", fit: "cover", x: 0, y: 0, w: 1080, h: 1350 };
const page = (layers = [picture] as DesignPage["layers"]): DesignPage => ({ id: "p1", background: "#ffffff", layers, x: 0, y: 0, w: 1080, h: 1350 }) as DesignPage;
const texts = (p: DesignPage) => p.layers.filter((l): l is TextLayer => l.type === "text");

describe("a picture split into layers", () => {

  it("puts each part where the picture shows it: in a smaller box, cut by cover, and turned with it", () => {
    // half the size, at 100, 50: the same slide drawn in a 540 × 675 box
    const small = splitLayers(page([{ ...picture, x: 100, y: 50, w: 540, h: 675 }]), "l1", { width: 1080, height: 1350 }, answer);
    expect(small.layers[2]).toMatchObject({ x: 300, y: 500, w: 150, h: 150 });
    // a square box cuts the slide's top and bottom off: what lay there (the sticker) is left out
    const square = splitLayers(page([{ ...picture, w: 1080, h: 800 }]), "l1", { width: 1080, height: 1350 }, answer);
    expect(texts(square).map((t) => t.text)).toEqual(["Floor first.\nThen sitting.", "Start low and build up slowly,\nnot all in one go."]);
    // turned a quarter: the piece's middle goes round the box's middle, and it is turned too
    const turned = splitLayers(page([{ ...picture, rotate: 90 }]), "l1", { width: 1080, height: 1350 }, answer);
    expect(turned.layers[2]).toMatchObject({ x: 15, y: 535, rotate: 90 });
  });

  it("fills the frame up to its cap: the words first, then the biggest pieces, the original last", () => {
    const others = Array.from({ length: DESIGN_LIMITS.layers - 4 }, (_, n): ImageLayer => ({ ...picture, id: `o${n}` }));
    const full = splitLayers(page([...others, picture]), "l1", { width: 1080, height: 1350 }, answer);
    expect(full.layers).toHaveLength(DESIGN_LIMITS.layers);
    expect(full.layers.slice(others.length).map((l) => l.name ?? l.type)).toEqual(["Background", "text", "text", "text"]);
    // the other layers are as they were, and a layer that is no picture is not split
    expect(full.layers.slice(0, others.length)).toEqual(others);
    expect(splitLayers(page(), "nope", { width: 1, height: 1 }, answer)).toEqual(page());
  });
});

describe("layeredSvgLayers", () => {
  const box = { x: 100, y: 50, w: 800, h: 800 };

  it("places a hidden preview, background, vector drawing, scaled raster pieces, and editable text layers", () => {
    const svg: LayeredSvgParts = {
      background: "bg000001.jpg",
      drawing: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="#7c3aed"/></svg>',
      pieces: [{ x: 0.1, y: 0.25, w: 0.5, h: 0.5, picture: "pc000001.png", name: "Badge" }],
      lines: [{ text: "LAUNCH DAY", x: 0.1, y: 0.1, w: 0.6, h: 0.1, color: "#ffffff", ink: 0.3 }],
      rawSvg: "<svg/>",
    };
    const out = layeredSvgLayers(box, "prev0001.png", svg, ["l1", "l2", "l3", "l4", "l5"]);
    expect(out.map((l) => [l.id, l.type, l.name ?? (l.type === "text" ? l.text : ""), !!l.hidden])).toEqual([
      ["l1", "image", "Preview", true],
      ["l2", "image", "Background", false],
      ["l3", "drawing", "Vector art", false],
      ["l4", "image", "Badge", false],
      ["l5", "text", "LAUNCH DAY", false],
    ]);
    expect(out[1]).toMatchObject({ picture: "bg000001.jpg", fit: "cover", x: 100, y: 50, w: 800, h: 800 });
    expect(out[3]).toMatchObject({ picture: "pc000001.png", fit: "contain", x: 180, y: 250, w: 400, h: 400 });
    expect(out[4]).toMatchObject({ type: "text", font: SPLIT_FONTS.bold, color: "#ffffff" });
  });

  it("falls back to a single flattened preview layer when no decomposed parts came back and respects id limits", () => {
    const empty: LayeredSvgParts = { pieces: [], lines: [], rawSvg: "<svg/>" };
    const flat = layeredSvgLayers(box, "prev0001.png", empty, ["l1", "l2"]);
    expect(flat).toEqual([{ id: "l1", type: "image", picture: "prev0001.png", fit: "contain", name: "Generated graphic", x: 100, y: 50, w: 800, h: 800 }]);

    const withPieces: LayeredSvgParts = {
      background: "bg.png",
      pieces: [{ x: 0, y: 0, w: 0.5, h: 0.5, picture: "p1.png" }],
      lines: [],
      rawSvg: "<svg/>",
    };
    expect(layeredSvgLayers(box, "prev.png", withPieces, ["l1", "l2"]).map((l) => l.id)).toEqual(["l1", "l2"]);
  });
});
