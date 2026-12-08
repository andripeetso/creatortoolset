import { describe, expect, it, vi } from "vitest";
import type { DesignPage, Layer } from "@contracts/design";
import { drawPage, markBoxes, cornersOf, drawingUrl, fontOf, inLayer, keptOr, layerAt, lineHeightOf, orphaned, setText, setTextOnce, shapePoints, shownText, sourceOf, textWidth, wrapLines } from "./draw";

/** Every letter 10 wide: widths a test can count. */
const measure = (s: string) => s.length * 10;
const box = (more: Partial<Layer> = {}): Layer => ({ id: "a", type: "shape", shape: "rect", fill: "#000000", x: 100, y: 100, w: 200, h: 100, ...more }) as Layer;

describe("drawing a design", () => {
  it("wraps between words inside the box, keeps the text's own line breaks, and leaves a word wider than the box whole", () => {
    expect(wrapLines("Roll the mat out", 80, measure)).toEqual(["Roll the", "mat out"]);
    expect(wrapLines("Roll the mat out", 1000, measure)).toEqual(["Roll the mat out"]);
    expect(wrapLines("One\n\nTwo  three", 1000, measure)).toEqual(["One", "", "Two three"]);
    expect(wrapLines("Supercalifragilistic mat", 50, measure)).toEqual(["Supercalifragilistic", "mat"]);
    expect(wrapLines("", 50, measure)).toEqual([""]);
  });

  it("measures a line with its letter spacing (between the letters, not after the last), so it wraps where it is drawn", () => {
    expect(textWidth({}, "Roll", measure)).toBe(40);
    expect(textWidth({ spacing: 5 }, "Roll", measure)).toBe(55);
    expect(textWidth({ spacing: 5 }, "", measure)).toBe(0);
    // an emoji is one letter
    expect(textWidth({ spacing: 5 }, "a👶", (s) => Array.from(s).length * 10)).toBe(25);
    // combining accents and ZWJ emoji stay single grapheme clusters (2 gaps for 3 graphemes, not per code point)
    const onePerCluster = (s: string) => (s.length ? 10 : 0);
    expect(textWidth({ spacing: 5 }, "ae\u0301b", onePerCluster)).toBe(40);
    expect(textWidth({ spacing: 5 }, "a👨‍👩‍👧‍👦b", onePerCluster)).toBe(40);
    // Arabic and Hebrew stay intact rather than splitting joined/RTL letters
    expect(textWidth({ spacing: 10 }, "مرحبا", measure)).toBe(measure("مرحبا"));
    expect(textWidth({ spacing: 10 }, "שלום", measure)).toBe(measure("שלום"));
    const spaced = (s: string) => textWidth({ spacing: 10 }, s, measure);
    expect(wrapLines("Roll the mat", 120, measure)).toEqual(["Roll the mat"]);
    expect(wrapLines("Roll the mat", 120, spaced)).toEqual(["Roll", "the", "mat"]);
  });

  it("draws spaced text by intact grapheme clusters, keeps Arabic/Hebrew whole, and falls back if Intl.Segmenter is absent", () => {
    const drawCalls = (text: string, spacing: number, runs?: { start: number; end: number; color: string }[]) => {
      const drawn: string[] = [];
      const ctx = {
        save() {},
        restore() {},
        translate() {},
        rotate() {},
        scale() {},
        transform() {},
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        fillRect() {},
        measureText: (s: string) => ({ width: 10 * s.length, actualBoundingBoxAscent: 14, actualBoundingBoxDescent: 4 }),
        fillText: (s: string) => { drawn.push(s); },
        strokeText() {},
      } as unknown as CanvasRenderingContext2D;
      const layer: Layer = { id: "t", type: "text", text, font: "Inter", size: 20, color: "#111111", align: "left", x: 0, y: 0, w: 500, h: 100, spacing, ...(runs ? { runs } : {}) };
      drawPage(ctx, { id: "p", background: "#ffffff", layers: [layer] }, 500, 100, new Map(), true);
      return drawn;
    };

    expect(drawCalls("ae\u0301👨‍👩‍👧‍👦b", 5)).toEqual(["a", "e\u0301", "👨‍👩‍👧‍👦", "b"]);
    expect(drawCalls("ae\u0301👨‍👩‍👧‍👦b", 5, [{ start: 0, end: 1, color: "#ff0000" }])).toEqual(["a", "e\u0301", "👨‍👩‍👧‍👦", "b"]);
    expect(drawCalls("مرحبا", 5)).toEqual(["مرحبا"]);
    expect(drawCalls("שלום", 5)).toEqual(["שלום"]);
    expect(drawCalls("مرحبا", 5, [{ start: 0, end: 5, color: "#ff0000" }])).toEqual(["مرحبا"]);

    const original = Intl.Segmenter;
    vi.stubGlobal("Intl", { ...Intl, Segmenter: undefined });
    try {
      expect(textWidth({ spacing: 5 }, "a👶", (s) => Array.from(s).length * 10)).toBe(25);
    } finally {
      vi.stubGlobal("Intl", { ...Intl, Segmenter: original });
    }
  });

  it("sets words in their box: at their own size, or shrunk to the largest size that fits, never under the smallest; balanced, in lines about as long as each other", () => {
    // every letter 10 wide at the layer's own size of 100, a line 115 high
    const words = (more: object) => ({ text: "Roll the mat out", size: 100, w: 100, h: 115, ...more });
    // its own size: it wraps where it wraps, whether it fits or not
    expect(setText(words({}), measure)).toEqual({ size: 100, lines: ["Roll the", "mat out"] });
    // shrunk: one line of 160 fits 100 wide at 62.5; two lines would need 50
    const shrunk = setText(words({ fit: "shrink" }), measure);
    expect(shrunk.lines).toEqual(["Roll the mat out"]);
    expect(shrunk.size).toBeGreaterThan(62);
    expect(shrunk.size).toBeLessThanOrEqual(62.5);
    // a box it fits already: its own size
    expect(setText(words({ fit: "shrink", w: 200, h: 115 }), measure).size).toBe(100);
    // a single word wider than the box shrinks until it fits (to half a pixel)
    const word = setText({ text: "Supercalifragilistic", size: 100, w: 100, h: 500, fit: "shrink" }, measure);
    expect(word.size).toBeGreaterThan(49.5);
    expect(word.size).toBeLessThanOrEqual(50.3);
    // a box nothing fits: the smallest size, not nothing
    expect(setText(words({ fit: "shrink", w: 5, h: 5 }), measure).size).toBe(8);
    // letter spacing does not shrink with the letters: on one line 15 gaps of 4 leave 40 for 160 of letters (size 25),
    // so two lines, as high as the box lets them be (60 / 2 / 1.15), are the larger
    const spaced = setText(words({ fit: "shrink", spacing: 4, h: 60 }), measure);
    expect(spaced.lines).toEqual(["Roll the mat", "out"]);
    expect(setText(words({ fit: "shrink", spacing: 4, h: 60, balance: true }), measure).lines).toEqual(["Roll the", "mat out"]);
    expect(spaced.size).toBeGreaterThan(25.9);
    expect(spaced.size).toBeLessThanOrEqual(26.4);
    // balanced: five words and one become three and three, in the same two lines; one line stays one line
    const six = { text: "aa bb cc dd ee ff", size: 100, w: 140, h: 500 };
    expect(setText(six, measure).lines).toEqual(["aa bb cc dd ee", "ff"]);
    expect(setText({ ...six, balance: true }, measure).lines).toEqual(["aa bb cc", "dd ee ff"]);
    expect(setText({ ...six, w: 400, balance: true }, measure).lines).toEqual(["aa bb cc dd ee ff"]);
    // a paragraph at a time: the text's own line breaks stay, and each paragraph that wraps is evened by itself
    expect(setText({ ...six, text: "aa bb cc dd ee ff\ngg\nhh ii jj kk ll mm", balance: true }, measure).lines).toEqual(["aa bb cc", "dd ee ff", "gg", "hh ii jj", "kk ll mm"]);
    // capitals are measured as they are drawn
    expect(setText({ text: "ab", upper: true, size: 100, w: 100, h: 500 }, (s) => (s === "AB" ? 30 : 999)).lines).toEqual(["AB"]);
  });

  it("keeps words to a number of lines: shrunk until they take no more, and never a word alone on a last line", () => {
    // one line of 160 at size 100 in a box 100 wide: shrunk to 62.5
    const one = setText({ text: "Roll the mat out", size: 100, w: 100, h: 1000, lines: 1 }, measure);
    expect(one.lines).toEqual(["Roll the mat out"]);
    expect(one.size).toBeGreaterThan(62);
    expect(one.size).toBeLessThanOrEqual(62.5);
    // two lines already and none alone: its own size
    expect(setText({ text: "Roll the mat out", size: 100, w: 100, h: 1000, lines: 2 }, measure)).toEqual({ size: 100, lines: ["Roll the", "mat out"] });
    // "ff" alone on the last line: 6 % smaller takes it onto one line, within the 8 % it may shrink for that
    const six = { text: "aa bb cc dd ee ff", size: 100, h: 1000, lines: 2 };
    const near = setText({ ...six, w: 160 }, measure);
    expect(near.lines).toEqual(["aa bb cc dd ee ff"]);
    expect(near.size).toBeGreaterThanOrEqual(92);
    expect(near.size).toBeLessThan(95);
    // too far for that: the word before it comes down to keep it company, at its own size
    expect(setText({ ...six, w: 140 }, measure)).toEqual({ size: 100, lines: ["aa bb cc dd", "ee ff"] });
    // without lines a text wraps as it always has
    expect(setText({ ...six, w: 140, lines: undefined }, measure).lines).toEqual(["aa bb cc dd ee", "ff"]);
    // a paragraph of one word after its own line break is no orphan
    expect(setText({ text: "aa bb cc\nff", size: 100, w: 200, h: 1000, lines: 3 }, measure).lines).toEqual(["aa bb cc", "ff"]);
    expect(orphaned(["aa bb cc", "ff"], "aa bb cc\nff")).toBe(false);
    expect(orphaned(["aa bb", "cc", "dd ee"], "aa bb cc\ndd ee")).toBe(true);
  });

  it("sets a layer's words once: drawn again as it is, one string is measured; a font that arrived since, or a changed layer, sets it again", () => {
    const l = { id: "t", type: "text", text: "Roll the mat out and then the ramp", font: "Anton", size: 100, color: "#111111", align: "left", x: 0, y: 0, w: 120, h: 115, fit: "shrink", balance: true } as const;
    let calls = 0;
    let letter = 10;
    const counted = (s: string) => (calls++, s.length * letter);
    const first = setTextOnce(l, counted);
    const cost = calls;
    expect(cost).toBeGreaterThan(50);
    calls = 0;
    expect(setTextOnce(l, counted)).toBe(first);
    expect(calls).toBe(1);
    // its font arrived: every letter is narrower now, so it is set again, larger
    letter = 5;
    const again = setTextOnce(l, counted);
    expect(again.size).toBeGreaterThan(first.size);
    // the same words in another layer (the one a change made) are that layer's own
    calls = 0;
    setTextOnce({ ...l }, counted);
    expect(calls).toBeGreaterThan(50);
  });

  it("gives a box its four corner radii: one for all or one each, none more than half the box", () => {
    expect(cornersOf(undefined, 200, 100)).toEqual([0, 0, 0, 0]);
    expect(cornersOf(30, 200, 100)).toEqual([30, 30, 30, 30]);
    expect(cornersOf([10, 20, 0, 500], 200, 100)).toEqual([10, 20, 0, 50]);
    expect(cornersOf(999, 200, 100)).toEqual([50, 50, 50, 50]);
  });

  it("gives the shapes with straight sides their corners inside the box: a triangle up, an arrow to the right, a five-pointed star", () => {
    expect(shapePoints("triangle", 200, 100)).toEqual([[100, 0], [200, 100], [0, 100]]);
    const arrow = shapePoints("arrow", 300, 100);
    expect(arrow[3]).toEqual([300, 50]);
    expect(arrow[2]).toEqual([200, 0]);
    // a short arrow's head is at most half of it
    expect(shapePoints("arrow", 100, 100)[2]).toEqual([50, 0]);
    const star = shapePoints("star", 200, 200);
    expect(star).toHaveLength(10);
    expect(star[0]![0]).toBeCloseTo(100);
    expect(star[0]![1]).toBeCloseTo(0);
    for (const [x, y] of star) expect(x >= 0 && x <= 200 && y >= 0 && y <= 200).toBe(true);
  });

  it("keeps what was made for a layer of a frame: two frames' layers of the same id are two places, and the ones used longest ago go when there are too many", () => {
    const kept = new Map<string, { key: string; size: number; made: string }>();
    let made = 0;
    const get = (place: string, key: string, size = 10, room = 100) => keptOr(kept, place, key, size, room, (old) => `${place}:${key}:${++made}${old ? " (from the old one)" : ""}`);
    // every frame's first layer is "l1": drawn twice, each is made once
    for (let n = 0; n < 2; n++) for (const frame of ["p1", "p2"]) get(`${frame}/l1`, "warm");
    expect(made).toBe(2);
    // a layer changed is made again, from the one it had; the other is not
    expect(get("p1/l1", "cool")).toBe("p1/l1:cool:3 (from the old one)");
    expect(get("p2/l1", "warm")).toBe("p2/l1:warm:2");
    // too many: the one used longest ago goes, the one just asked for never does
    get("p3/l1", "big", 85);
    expect([...kept.keys()]).toEqual(["p2/l1", "p3/l1"]);
    get("p4/l1", "huge", 500);
    expect([...kept.keys()]).toEqual(["p4/l1"]);
  });

  it("names a text's font at its real weight and size, its line height and its shown letters", () => {
    expect(fontOf({ font: "Montserrat ExtraBold", size: 96 })).toBe('800 96px "Montserrat ExtraBold", "Inter"');
    expect(fontOf({ font: "Anton", size: 50 }, 0.5)).toBe('400 25px "Anton", "Inter"');
    expect(lineHeightOf({ size: 100 })).toBeCloseTo(115);
    expect(lineHeightOf({ size: 100, lineHeight: 1.3 })).toBe(130);
    expect(shownText({ text: "Roll it", upper: true })).toBe("ROLL IT");
  });

  it("finds the topmost layer under a point, through a layer's rotation", () => {
    const under = box({ id: "under" });
    const over = box({ id: "over", x: 250, y: 150, w: 100, h: 100 });
    const page: DesignPage = { id: "p1", background: "#ffffff", layers: [under, over] };
    expect(layerAt(page, 120, 120)?.id).toBe("under");
    expect(layerAt(page, 280, 180)?.id).toBe("over");
    expect(layerAt(page, 10, 10)).toBeNull();
    // a 200 × 100 box turned a quarter: its corners are no longer in it, a point above its middle now is
    const turned = box({ rotate: 90 });
    expect(inLayer(turned, 105, 105).inside).toBe(false);
    expect(inLayer(turned, 200, 60).inside).toBe(true);
    expect(inLayer(box(), 200, 60).inside).toBe(false);
    const local = inLayer(box(), 150, 130);
    expect([local.x, local.y]).toEqual([50, 30]);
  });

  it("lets a press through a hidden or a locked layer to what is under it", () => {
    const page = (over: Partial<Layer>): DesignPage => ({ id: "p1", background: "#ffffff", layers: [box({ id: "under" }), box({ id: "over", ...over })] });
    expect(layerAt(page({}), 150, 150)?.id).toBe("over");
    expect(layerAt(page({ hidden: true }), 150, 150)?.id).toBe("under");
    expect(layerAt(page({ locked: true }), 150, 150)?.id).toBe("under");
  });

  it("names what a layer needs loaded: a picture's id, a drawing's markup as a picture address, nothing for words and shapes", () => {
    expect(sourceOf({ id: "i", type: "image", picture: "ab12cd34.jpg", fit: "cover", x: 0, y: 0, w: 1, h: 1 })).toBe("ab12cd34.jpg");
    expect(sourceOf(box())).toBeNull();
    expect(drawingUrl('<svg viewBox="0 0 1 1"><rect fill="#f90"/></svg>')).toBe("data:image/svg+xml;charset=utf-8,%3Csvg%20viewBox%3D%220%200%201%201%22%3E%3Crect%20fill%3D%22%23f90%22%2F%3E%3C%2Fsvg%3E");
  });
});

describe("a text's highlighter strokes", () => {
  // every letter 10 wide at size 20; lines 30 high; the text starts 5 down its box
  const width = (s: string) => s.length * 10;
  const boxes = (marks: Parameters<typeof markBoxes>[0], lines: string[], left: (line: string) => number = () => 0) => markBoxes(marks, lines, 20, 30, 5, left, width).map((b) => [Math.round(b.x * 10) / 10, Math.round(b.y * 10) / 10, Math.round(b.w * 10) / 10, Math.round(b.h * 10) / 10, b.color]);
  const lines = ["Small ones hardly need", "a walker. They need", "the floor."];

  it("a phrase gets a stroke behind its own words, a little wider than them, from just over the letters to just under", () => {
    // "the floor." is the third line whole: 10 letters = 100 wide, 2.8 past each end. Its letters stand on 5 + 2 lines
    // + (30 - 20) / 2 + 16 = 86, reach 14.4 over that and 4 under, and the stroke 2 past both
    expect(boxes([{ words: "the floor.", color: "#f2b63c" }], lines)).toEqual([[-2.8, 69.6, 105.6, 22.4, "#f2b63c"]]);
    // in the middle of a line: after "a walker. " (10 letters)
    expect(boxes([{ words: "They need", color: "#f2b63c" }], lines)).toEqual([[97.2, 39.6, 95.6, 22.4, "#f2b63c"]]);
  });
  it("the stroke takes in the full stop or comma that closes its last word, and no letter after it", () => {
    expect(boxes([{ words: "the floor", color: "#f2b63c" }], lines)).toEqual([[-2.8, 69.6, 105.6, 22.4, "#f2b63c"]]);
    // "walker" is letters 2 to 7 of its line, its full stop the 8th: 7 letters wide
    expect(boxes([{ words: "walker", color: "#f2b63c" }], lines).map((b) => [b[0], b[2]])).toEqual([[17.2, 75.6]]);
    expect(boxes([{ words: "a walk", color: "#f2b63c" }], lines).map((b) => [b[0], b[2]])).toEqual([[-2.8, 65.6]]);
  });
  it("a phrase that wraps gets a stroke on each line it is on; capitals do not matter", () => {
    expect(boxes([{ words: "THEY NEED the floor", color: "#ffcc00" }], lines)).toEqual([[97.2, 39.6, 95.6, 22.4, "#ffcc00"], [-2.8, 69.6, 105.6, 22.4, "#ffcc00"]]);
  });
  it("every place a phrase is in gets its own stroke; a phrase that is not there gets none", () => {
    expect(boxes([{ words: "need", color: "#f2b63c" }], lines).map((b) => [b[0], b[1]])).toEqual([[177.2, 9.6], [147.2, 39.6]]);
    expect(boxes([{ words: "crawling", color: "#f2b63c" }], lines)).toEqual([]);
  });
  it("letters spaced apart: the stroke starts where the words' first letter is drawn, with the same room past both ends", () => {
    // every letter 10 wide and 10 more between letters: letter 10 of the line is drawn at 200, and "They need" is 9 letters and 8 gaps
    const spaced = (s: string) => textWidth({ spacing: 10 }, s, width);
    const [b] = markBoxes([{ words: "They need", color: "#f2b63c" }], lines, 20, 30, 5, () => 0, spaced);
    expect([Math.round(b!.x * 10) / 10, Math.round(b!.w * 10) / 10]).toEqual([197.2, 175.6]);
  });
  it("a stroke is as high as the text's own letters are drawn: tall capitals that reach 17 over their line and nothing under it", () => {
    // the first line's letters stand on 26: from 26 - 17 - 2 to 26 + 2
    const [b] = markBoxes([{ words: "Small ones", color: "#f2b63c" }], lines, 20, 30, 5, () => 0, width, { up: 17, down: 0 });
    expect([Math.round(b!.y * 10) / 10, Math.round(b!.h * 10) / 10]).toEqual([7, 21]);
  });
  it("a low stroke sits over the small letters and a little under the line they stand on, the tall ones standing out of it", () => {
    // the third line's letters stand on 86 and reach 14.4 over it: from 86 - 0.72 × 14.4 to 86 + 2.8, as wide as a stroke behind all of them
    expect(boxes([{ words: "the floor", color: "#f2b63c", low: true }], lines)).toEqual([[-2.8, 75.6, 105.6, 13.2, "#f2b63c"]]);
  });
  it("without words, a stroke behind every line, each as wide as its line and where the line is set", () => {
    const centred = (line: string) => (300 - width(line)) / 2;
    expect(boxes([{ color: "#f2b63c" }], lines, centred).map((b) => [b[0], b[2]])).toEqual([[37.2, 225.6], [52.2, 195.6], [97.2, 105.6]]);
  });
  it("highlights phrases without drifting when case folding changes string length (Turkish İ, German ß, combining accents)", () => {
    // "İSTANBUL " is 9 UTF-16 code units; "hello" (5) starts at 90, not 100
    expect(boxes([{ words: "hello", color: "#f2b63c" }], ["İSTANBUL hello"]).map((b) => [b[0], b[2]])).toEqual([[87.2, 55.6]]);
    expect(boxes([{ words: "istanbul", color: "#f2b63c" }], ["İSTANBUL hello"]).map((b) => [b[0], b[2]])).toEqual([[-2.8, 85.6]]);
    // "GROSSE " is 7, "STRASSE" is 7 -> matches "Straße" at exact slice 7..14
    expect(boxes([{ words: "Straße", color: "#f2b63c" }], ["GROSSE STRASSE HERE"]).map((b) => [b[0], b[2]])).toEqual([[67.2, 75.6]]);
    // "Große " is 6, "Straße" is 6 -> matches "STRASSE" at exact slice 6..12
    expect(boxes([{ words: "STRASSE", color: "#f2b63c" }], ["Große Straße"]).map((b) => [b[0], b[2]])).toEqual([[57.2, 65.6]]);
    // decomposed "cafe\u0301" (length 5) matches composed "café"
    expect(boxes([{ words: "café", color: "#f2b63c" }], ["cafe\u0301 latte"]).map((b) => [b[0], b[2]])).toEqual([[-2.8, 55.6]]);
  });
});

describe("a press on a container", () => {
  const part = (id: string, x: number): Layer => ({ id, type: "shape", shape: "rect", fill: "#ff0000", x, y: 0, w: 20, h: 20 }) as Layer;
  const at = (g: object) => ({ layers: [{ id: "g", type: "group", x: 100, y: 100, w: 100, h: 40, layers: [part("a", 0), part("b", 80)], ...g } as Layer] });

  it("is on a plain group where one of its layers is, and on a box anywhere in its box; never past a box that cuts its layers", () => {
    expect(layerAt(at({}), 110, 110)?.id).toBe("g");
    expect(layerAt(at({}), 150, 110)).toBeNull();
    expect(layerAt(at({ box: true }), 150, 110)?.id).toBe("g");
    // a layer running past a clipping box is not pressed out there
    const wide = { layers: [{ id: "g", type: "group", x: 100, y: 100, w: 50, h: 40, box: true, clip: true, layers: [part("a", 40)] } as Layer] };
    expect(layerAt(wide, 160, 110)).toBeNull();
    expect(layerAt({ layers: [{ ...wide.layers[0]!, clip: undefined } as Layer] }, 160, 110)?.id).toBe("g");
    // turned: its layers are where they are drawn
    expect(layerAt(at({ rotate: 180 }), 110, 130)?.id).toBe("g");
    expect(layerAt(at({ rotate: 180, layers: [part("a", 0)] }), 110, 130)).toBeNull();
  });
});
