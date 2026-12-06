import { describe, expect, it } from "vitest";
import { DESIGN_LIMITS, type Layer } from "../../contracts/design";
import { cleanPages, coverPage, plainPages, plainWords, safeSvg, slideWords, withFrames } from "./design-check";

const rules = { w: 1080, h: 1350, pictures: ["ab12cd34.jpg"] };
const text = (more: object = {}) => ({ type: "text", x: 90, y: 100, w: 900, h: 300, text: "Roll the mat out", font: "Anton", size: 96, color: "#112233", align: "center", ...more });

describe("a design's pages, checked", () => {
  it("keeps a good page as it is, gives every layer and page an id of its own, and brings a number out of range back inside", () => {
    const { pages, notes } = cleanPages(
      [
        { background: "#FFEECC", layers: [text({ id: "title" }), text({ id: "title", text: "Then the ramp" }), { type: "shape", shape: "ellipse", x: -5000, y: 10, w: 99999, h: 0, fill: "#f00", radius: 30, stroke: { color: "#000", width: 900 } }] },
        { id: "p1", background: "not a colour", layers: [{ type: "image", picture: "ab12cd34.jpg", x: 0, y: 0, w: 1080, h: 1350, fit: "stretch", rotate: 720, opacity: 0.5 }] },
      ],
      rules,
    );
    expect(notes).toEqual([]);
    expect(pages.map((p) => [p.id, p.background])).toEqual([["p1", "#ffeecc"], ["p2", "#ffffff"]]);
    expect(pages[0]!.layers.map((l) => l.id)).toEqual(["title", "l2", "l3"]);
    expect(pages[0]!.layers[0]).toEqual({ id: "title", type: "text", x: 90, y: 100, w: 900, h: 300, text: "Roll the mat out", font: "Anton", size: 96, color: "#112233", align: "center" });
    expect(pages[0]!.layers[2]).toEqual({ id: "l3", type: "shape", shape: "ellipse", x: -1080, y: 10, w: 2160, h: 1, fill: "#f00", radius: 30, stroke: { color: "#000", width: 200 } });
    expect(pages[1]!.layers[0]).toEqual({ id: "l1", type: "image", picture: "ab12cd34.jpg", x: 0, y: 0, w: 1080, h: 1350, fit: "cover", rotate: 360, opacity: 0.5 });
  });

  it("a font or colour the app does not have becomes one it has; a size, line height and outline are held to what can be drawn", () => {
    const [l] = cleanPages([{ layers: [text({ font: "Comic Sans", color: "red", size: 5000, lineHeight: 9, valign: "middle", upper: true, outline: { color: "#FFF", width: 400 }, align: "justify" })] }], rules).pages[0]!.layers;
    expect(l).toMatchObject({ font: "Inter", color: "#111111", size: 600, lineHeight: 3, valign: "middle", upper: true, outline: { color: "#fff", width: 60 }, align: "left" });
  });

  it("leaves out what cannot be drawn, each with its reason: a picture not in the design, a drawing that is not plain shapes, a kind it does not know, empty words", () => {
    const { pages, notes } = cleanPages(
      [{ layers: [{ type: "image", picture: "ffffffff.png", x: 0, y: 0, w: 10, h: 10 }, { type: "drawing", x: 0, y: 0, w: 10, h: 10, svg: '<svg viewBox="0 0 1 1"><script>alert(1)</script></svg>' }, { type: "video", x: 0, y: 0, w: 1, h: 1 }, text({ text: "   " }), "nonsense"] }],
      rules,
    );
    expect(pages[0]!.layers).toEqual([]);
    expect(notes).toEqual([
      "Page 1: a picture that is not in this design: left out",
      "Page 1: a drawing that is not plain shapes: left out",
      'Page 1: a layer of no type that can be drawn ("video"): left out; the types are text, shape, path, image, drawing and group',
      "Page 1: a text with no words: left out",
      "Page 1: a layer that is not an object: left out",
    ]);
  });

  it("holds an AI's answer to each page's own words: placed, split and cased as it likes, never added to or changed", () => {
    const words = ["Roll the mat out.\n\nThen the ramp goes down → slowly.", "Try it today"];
    const { pages, notes } = cleanPages(
      [
        { layers: [text({ text: "ROLL THE MAT OUT" }), text({ text: "Then the ramp goes down, slowly" }), text({ text: "Swipe for more!" }), text({ text: "Try it today" })] },
        { layers: [text({ text: "Try it today" })] },
      ],
      { ...rules, words },
    );
    expect(pages[0]!.layers.map((l) => l.type === "text" && l.text)).toEqual(["ROLL THE MAT OUT", "Then the ramp goes down, slowly"]);
    expect(pages[1]!.layers).toHaveLength(1);
    expect(notes).toEqual(["Page 1: “Swipe for more!” is not in its own words: left out", "Page 1: “Try it today” is not in its own words: left out"]);
    // the person's own changes are never held to that
    expect(cleanPages([{ layers: [text({ text: "Swipe for more!" })] }], rules).pages[0]!.layers).toHaveLength(1);
  });

  it("holds a design to its limits: pages, layers, the length of a text", () => {
    const many = cleanPages(Array.from({ length: 30 }, () => ({ layers: Array.from({ length: 60 }, () => text({ text: "x".repeat(DESIGN_LIMITS.text + 300) })) })), rules).pages;
    expect(many).toHaveLength(DESIGN_LIMITS.pages);
    expect(many[0]!.layers).toHaveLength(DESIGN_LIMITS.layers);
    expect(many[0]!.layers[0]).toMatchObject({ text: "x".repeat(DESIGN_LIMITS.text) });
    expect(cleanPages("nonsense", rules).pages).toEqual([]);
  });
});

describe("a drawing is shapes only", () => {
  const ok = '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="#f90"/><path d="M10 10L90 90" stroke="#000"/></svg>';
  it("takes shapes and paths, and names its own kind when the markup did not", () => {
    expect(safeSvg(ok)).toBe(ok.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"'));
    expect(safeSvg(`  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1" fill="url(#g)"/></svg> `)).toContain('fill="url(#g)"');
    // a gradient, a clip, a comment and the XML line on top: what an illustration is usually written with
    const drawn = safeSvg(`<?xml version="1.0"?>\n<svg viewBox="0 0 10 10">\n  <!-- the sun -->\n  <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fc0"/><stop offset="1" stop-color="rgb(255, 120, 0)"/></linearGradient></defs>\n  <g transform="rotate(10 5 5)"><circle cx="5" cy="5" r="4" fill="url(#g)" stroke-linecap="round"/></g>\n</svg>`);
    expect(drawn).toBe('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fc0"/><stop offset="1" stop-color="rgb(255, 120, 0)"/></linearGradient></defs><g transform="rotate(10 5 5)"><circle cx="5" cy="5" r="4" fill="url(#g)" stroke-linecap="round"/></g></svg>');
  });
  it("is written again from its shapes: what is not a shape's own attribute is left out, and a style attribute's declarations are kept as attributes", () => {
    expect(safeSvg('<svg viewBox="0 0 1 1" onload="x()" class="a" data-x="1"><rect width="1" height="1" style="fill:#f00; stroke: #000;behavior:url(#x)" href="#a" xlink:href="#b"/></svg>')).toBeNull();
    expect(safeSvg('<svg viewBox="0 0 1 1" onload="x()" class="a" data-x="1"><rect width="1" height="1" style="fill:#f00; stroke: #000;cursor:pointer" href="#a" xlink:href="#b" fill="&#35;00f"/></svg>')).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1" fill="#f00" stroke="#000"/></svg>',
    );
  });
  it("refuses anything that could run, load or say something: scripts, handlers, links, pictures, text, styles, animations, addresses", () => {
    for (const bad of [
      '<svg viewBox="0 0 1 1"><script>1</script></svg>',
      // written so a check by pattern would miss it: a prefix, an entity, an escape, a second document, text, a data block
      '<svg viewBox="0 0 1 1"><x:style xmlns:x="http://www.w3.org/2000/svg">@import "https://example.com/a.css";</x:style></svg>',
      '<svg viewBox="0 0 1 1"><x:foreignObject xmlns:x="http://www.w3.org/2000/svg"><embed src="file:///etc/passwd"/></x:foreignObject></svg>',
      '<svg viewBox="0 0 1 1"><rect fill="&#117;rl(https://example.com/a.svg#x)"/><feImage href="https://example.com/a.png"/></svg>',
      '<svg viewBox="0 0 1 1"><rect style="fill:u\\72l(https://example.com/a.svg#x)"/><filter id="f"><feImage/></filter></svg>',
      '<svg viewBox="0 0 1 1"><rect style="fill: URL( https://example.com/a.svg#x )"/></svg>',
      '<svg viewBox="0 0 1 1"><rect/></svg><svg viewBox="0 0 1 1"><rect/></svg>',
      '<svg viewBox="0 0 1 1"><svg viewBox="0 0 1 1"><rect/></svg></svg>',
      '<svg viewBox="0 0 1 1"><![CDATA[<script>1</script>]]><rect/></svg>',
      '<svg viewBox="0 0 1 1">hello<rect/></svg>',
      '<svg viewBox="0 0 1 1"><rect></svg>',
      '<svg viewBox="0 0 1 1"><rect width=1/></svg>',
      '<svg viewBox="javascript:1"><rect/></svg>',
      `<svg viewBox="0 0 1 1">${"<g>".repeat(30)}${"</g>".repeat(30)}</svg>`,
      '<svg viewBox="0 0 1 1"><a href="https://example.com"><rect/></a></svg>',
      '<svg viewBox="0 0 1 1"><image href="https://example.com/a.png"/></svg>',
      '<svg viewBox="0 0 1 1"><text>Buy now</text></svg>',
      '<svg viewBox="0 0 1 1"><style>@import url(https://example.com/a.css)</style></svg>',
      '<svg viewBox="0 0 1 1"><rect fill="url(https://example.com/a.svg#x)"/></svg>',
      '<svg viewBox="0 0 1 1"><foreignObject><div/></foreignObject></svg>',
      '<svg viewBox="0 0 1 1"><animate attributeName="x"/></svg>',
      '<svg viewBox="0 0 1 1"><use xlink:href="#a"/></svg>',
      '<!DOCTYPE svg><svg viewBox="0 0 1 1"><rect/></svg>',
      '<svg><rect/></svg>',
      "<div>not a drawing</div>",
      `<svg viewBox="0 0 1 1">${"<rect/>".repeat(4000)}</svg>`,
      42,
    ]) expect(safeSvg(bad), String(bad).slice(0, 60)).toBeNull();
  });
});

describe("the designer's own fonts and a layer's shadow", () => {
  it("keeps a font that is the designer's alone, and holds a shadow to what can be drawn", () => {
    const { pages } = cleanPages(
      [{ layers: [text({ font: "DM Serif Display", shadow: { color: "#ABC", opacity: 7, blur: -3, x: 99999, y: "low" } }), text({ font: "Caveat", shadow: { color: "#11223344" } }), text({ font: "Poppins Regular", shadow: "soft" }), text({ font: "Coustard Black" }), text({ font: "Bevan" })] }],
      rules,
    );
    expect(pages[0]!.layers.map((l) => l.type === "text" && l.font)).toEqual(["DM Serif Display", "Caveat", "Poppins Regular", "Coustard Black", "Bevan"]);
    expect(pages[0]!.layers[0]!.shadow).toEqual({ color: "#aabbcc", opacity: 1, blur: 0, x: 1000, y: 8 });
    expect(pages[0]!.layers[1]!.shadow).toEqual({ color: "#112233", opacity: 0.35, blur: 24, x: 0, y: 8 });
    expect(pages[0]!.layers[2]).not.toHaveProperty("shadow");
  });

  it("keeps a list of effects, each held to what can be drawn, and leaves the old shadow and blur out beside one", () => {
    const fx = [
      { type: "shadow", color: "#ABC", opacity: 3, blur: -1, x: 5, y: 99999, spread: 500 },
      { type: "inner-shadow", color: "red", hidden: true },
      { type: "glow", blur: 9 },
      "soft",
      { type: "progressive-blur", blur: 900, from: -1, to: 2, angle: 45 },
      { type: "background-blur" },
      { type: "noise", amount: 0, size: 1 },
    ];
    const [a, b, c, pic] = cleanPages([{ layers: [text({ effects: fx, shadow: { color: "#000000" }, blur: 30 }), text({ effects: [] , blur: 30 }), text({ blur: 30 }), { type: "image", picture: "ab12cd34.jpg", x: 0, y: 0, w: 10, h: 10, blur: 20, effects: Array(12).fill({ type: "blur", blur: 5 }) }] }], rules).pages[0]!.layers;
    expect(a!.effects).toEqual([
      { type: "shadow", color: "#aabbcc", opacity: 1, blur: 0, x: 5, y: 1000, spread: 200 },
      { type: "inner-shadow", color: "#000000", opacity: 0.35, blur: 24, x: 0, y: 8, hidden: true },
      { type: "progressive-blur", blur: 200, from: 0, to: 1, angle: 45 },
      { type: "background-blur", blur: 24 },
      { type: "noise", amount: 1 },
    ]);
    expect(a).not.toHaveProperty("shadow");
    expect(a).not.toHaveProperty("blur");
    // an empty list is none, and stands for none
    expect(b).not.toHaveProperty("effects");
    expect(b).not.toHaveProperty("blur");
    expect(c).toMatchObject({ blur: 30 });
    // a picture's own blur is one of its colour changes, beside its effects
    expect(pic).toMatchObject({ blur: 20 });
    expect(pic!.effects).toHaveLength(8);
  });

  it("keeps a gradient, letter spacing, a blend, a flip, a shape's kind and a picture's zoom and focus, each held to what can be drawn", () => {
    const shape = (more: object) => ({ type: "shape", x: 0, y: 0, w: 100, h: 100, fill: "#ff0000", ...more });
    const picture = (more: object) => ({ type: "image", picture: "ab12cd34.jpg", x: 0, y: 0, w: 100, h: 100, ...more });
    const { pages, notes } = cleanPages(
      [
        {
          background: "#101010",
          gradient: { to: "#ABC", angle: 9000 },
          layers: [
            text({ spacing: 12.345, gradient: { to: "#00ff00" }, blend: "multiply", flipX: true, flipY: "yes" }),
            text({ spacing: 5000, gradient: { to: "green", angle: 10 }, blend: "difference" }),
            shape({ shape: "star", gradient: { to: "#0000ff80", angle: -45 } }),
            shape({ shape: "hexagon", gradient: "sunset" }),
            picture({ zoom: 2.5, focus: { x: -1, y: 0.25 } }),
            picture({ zoom: 0.2, focus: "left" }),
          ],
        },
      ],
      rules,
    );
    expect(notes).toEqual([]);
    expect(pages[0]).toMatchObject({ background: "#101010", gradient: { to: "#aabbcc", angle: 360 } });
    const [spaced, wide, star, plain, close, whole] = pages[0]!.layers;
    expect(spaced).toMatchObject({ spacing: 12.35, gradient: { to: "#00ff00", angle: 90 }, blend: "multiply", flipX: true });
    expect(spaced).not.toHaveProperty("flipY");
    expect(wide).toMatchObject({ spacing: 200 });
    // shrink to fit and balanced lines: kept as they are, and nothing else in their place
    const [fitted, loose] = cleanPages([{ layers: [text({ fit: "shrink", balance: true }), text({ fit: "grow", balance: "yes" })] }], rules).pages[0]!.layers;
    expect(fitted).toMatchObject({ fit: "shrink", balance: true });
    expect(loose).not.toHaveProperty("fit");
    // a group's id is kept as lower case letters, digits and hyphens: two layers called the same are one group whatever the spelling
    const groups = cleanPages([{ layers: [text({ group: "badge-1" }), text({ group: "Hero_Badge!" }), text({ group: "hero badge" }), text({ group: "!!!" }), text({ group: 7 }), text({ group: "a".repeat(40) })] }], rules).pages[0]!.layers.map((l) => l.group);
    expect(groups).toEqual(["badge-1", "hero-badge", "hero-badge", undefined, undefined, "a".repeat(24)]);
    expect(loose).not.toHaveProperty("balance");
    expect(wide).not.toHaveProperty("gradient");
    expect(wide).not.toHaveProperty("blend");
    expect(star).toMatchObject({ shape: "star", gradient: { to: "#0000ff", angle: -45 } });
    expect(plain).toMatchObject({ shape: "rect" });
    expect(plain).not.toHaveProperty("gradient");
    expect(close).toMatchObject({ zoom: 2.5, focus: { x: 0, y: 0.25 } });
    expect(whole).not.toHaveProperty("zoom");
    expect(whole).not.toHaveProperty("focus");
    // a line's dashes, ends and side; a gradient's kind and middle colour; a radius a corner
    const more = cleanPages(
      [
        {
          gradient: { to: "#000000", kind: "radial", via: "#F80" },
          layers: [
            shape({ stroke: { color: "#000", width: 8, dash: [12, 6.004], round: true, side: "inside" }, radius: [40, 0, 0, 9999] }),
            shape({ stroke: { color: "#000", width: 8, dash: [12, 0], round: "yes", side: "middle" }, radius: [20, 20, 20, 20], gradient: { to: "#fff", kind: "conic", via: "red" } }),
            shape({ stroke: { width: 0, dash: [4, 4] }, radius: [1, 2, 3] }),
            picture({ radius: [0, 0, 60, 60] }),
          ],
        },
      ],
      rules,
    ).pages[0]!;
    expect(more.gradient).toEqual({ to: "#000000", angle: 90, kind: "radial", via: "#ff8800" });
    expect(more.layers[0]).toMatchObject({ stroke: { color: "#000", width: 8, dash: [12, 6], round: true, side: "inside" }, radius: [40, 0, 0, 2000] });
    expect(more.layers[1]).toMatchObject({ stroke: { color: "#000", width: 8 }, radius: 20, gradient: { to: "#ffffff", angle: 90 } });
    expect(Object.keys((more.layers[1] as { stroke: object }).stroke)).toEqual(["color", "width"]);
    expect(Object.keys((more.layers[1] as { gradient: object }).gradient)).toEqual(["to", "angle"]);
    expect(more.layers[2]).not.toHaveProperty("stroke");
    expect(more.layers[2]).not.toHaveProperty("radius");
    expect(more.layers[3]).toMatchObject({ radius: [0, 0, 60, 60] });
    // a text with nothing of these is as it was: no empty fields
    expect(Object.keys(cleanPages([{ layers: [text({ spacing: 0 })] }], rules).pages[0]!.layers[0]!)).not.toContain("spacing");
  });

  it("keeps a path: two points or more, each in parts of its box, with a thin line when it has neither a fill nor a line", () => {
    const path = (more: object) => ({ type: "path", x: 10, y: 10, w: 200, h: 100, ...more });
    const { pages, notes } = cleanPages(
      [
        {
          layers: [
            path({ points: [{ x: 0, y: 1 }, { x: 0.5, y: 0, in: [-0.2, 0], out: [0.2, 0] }, { x: 1, y: 1, in: [0, 0] }], closed: true, fill: "#FF0000" }),
            path({ points: [{ x: 0, y: 0 }, { x: 9, y: -9, out: [99, "up"] }, "junk"], closed: "yes" }),
            path({ points: [{ x: 0, y: 0 }] }),
            path({ points: "a line" }),
          ],
        },
      ],
      rules,
    );
    expect(pages[0]!.layers).toHaveLength(2);
    expect(pages[0]!.layers[0]).toEqual({ id: "l1", type: "path", x: 10, y: 10, w: 200, h: 100, points: [{ x: 0, y: 1 }, { x: 0.5, y: 0, in: [-0.2, 0], out: [0.2, 0] }, { x: 1, y: 1 }], closed: true, fill: "#ff0000" });
    // (a point far outside the box: the points are pixels of the 200 × 100 box; what is no number is 0)
    expect(pages[0]!.layers[1]).toMatchObject({ points: [{ x: 0, y: 0 }, { x: 0.045, y: -0.09, out: [0.495, 0] }], stroke: { color: "#111111", width: 4 } });
    expect(pages[0]!.layers[1]).not.toHaveProperty("closed");
    expect(pages[0]!.layers[1]).not.toHaveProperty("fill");
    expect(notes).toEqual(["Page 1: a path with fewer than two points: left out", "Page 1: a path with fewer than two points: left out"]);
    // points written in pixels of the box, as every other number of a layer is: read as such, handles too
    const [px] = cleanPages([{ layers: [path({ points: [{ x: 0, y: 100 }, { x: 100, y: 0, in: [-50, 0], out: [50, 0] }, { x: 200, y: 100 }] })] }], rules).pages[0]!.layers;
    expect(px).toMatchObject({ points: [{ x: 0, y: 1 }, { x: 0.5, y: 0, in: [-0.25, 0], out: [0.25, 0] }, { x: 1, y: 1 }] });
  });

  it("keeps a picture's colour changes, each a whole number in its range and none when it is nothing; the picture it was cut from must be the design's own", () => {
    const picture = (more: object) => ({ type: "image", picture: "ab12cd34.jpg", x: 0, y: 0, w: 100, h: 100, ...more });
    const two = { ...rules, pictures: ["ab12cd34.jpg", "cd34ef56.png"] };
    const { pages, notes } = cleanPages(
      [
        {
          layers: [
            picture({ adjust: { exposure: 250, contrast: -12.4, warmth: 0, glow: 50, saturation: "lots" }, duotone: { dark: "#123", light: "#FFEEDD80" }, vignette: -500, grain: 33.6, blur: 1000 }),
            picture({ adjust: { exposure: 0 }, duotone: { dark: "navy", light: "#ffffff" }, vignette: 0, grain: -5, blur: "soft", uncut: "ffffffff.png" }),
            { ...picture({ uncut: "ab12cd34.jpg" }), picture: "cd34ef56.png" },
            picture({ uncut: "ab12cd34.jpg" }),
          ],
        },
      ],
      two,
    );
    expect(notes).toEqual([]);
    const [changed, plain, cut, itself] = pages[0]!.layers;
    expect(changed).toMatchObject({ adjust: { exposure: 100, contrast: -12 }, duotone: { dark: "#112233", light: "#ffeedd" }, vignette: -100, grain: 34, blur: 200 });
    expect(Object.keys((changed as { adjust: object }).adjust)).toEqual(["exposure", "contrast"]);
    for (const k of ["adjust", "duotone", "vignette", "grain", "blur", "uncut"]) expect(plain).not.toHaveProperty(k);
    expect(cut).toMatchObject({ picture: "cd34ef56.png", uncut: "ab12cd34.jpg" });
    expect(itself).not.toHaveProperty("uncut");
  });
});

describe("what the layers list keeps", () => {
  it("a layer's name, hidden and locked and a page's name are saved; anything else in their place is not", () => {
    const shape = { type: "shape", shape: "rect", fill: "#ff0000", x: 0, y: 0, w: 10, h: 10 };
    const { pages } = cleanPages([{ name: "  The  hook ", background: "#ffffff", layers: [{ ...shape, id: "a", name: " Red\n box ", hidden: true, locked: true, reference: true }, { ...shape, id: "b", name: 7, hidden: "yes", locked: 1, reference: "yes" }, { ...shape, id: "c", name: "x".repeat(200) }] }, { name: "", layers: [] }], { w: 100, h: 100, pictures: [] });
    expect(pages[0]!.name).toBe("The hook");
    expect(pages[0]!.layers[0]).toEqual({ ...shape, id: "a", name: "Red box", hidden: true, locked: true, reference: true });
    expect(pages[0]!.layers[1]).toEqual({ ...shape, id: "b" });
    expect(pages[0]!.layers[2]!.name).toHaveLength(60);
    expect("name" in pages[1]!).toBe(false);
  });
});

describe("an AI's words on the page", () => {
  it("a box of words that sticks out of the page is moved onto it, with a note; the person's own stay where they put them", () => {
    const text = { type: "text", text: "Roll it", font: "Inter", size: 40, color: "#111111", align: "center", x: 540, y: -30, w: 1000, h: 200 };
    const ai = cleanPages([{ layers: [text, { ...text, x: -5, y: 100, w: 2000 }, { ...text, x: 900, y: 100, rotate: 20 }] }], { w: 1080, h: 1350, pictures: [], words: ["Roll it"] });
    expect(ai.pages[0]!.layers.map((l) => [l.x, l.y, l.w, l.h])).toEqual([[80, 0, 1000, 200], [0, 100, 1080, 200], [900, 100, 1000, 200]]);
    expect(ai.notes).toEqual(["Page 1: words that stuck out of the page were moved onto it", "Page 1: words that stuck out of the page were moved onto it"]);
    // words of the page it left off are named; a word said twice on the page covers the slide's one only once
    const half = cleanPages([{ layers: [{ ...text, x: 40, y: 40, text: "Roll" }, { ...text, x: 40, y: 400, text: "Roll" }] }], { w: 1080, h: 1350, pictures: [], words: ["Roll it out, roll it back"] });
    expect(half.notes).toEqual(["Page 1: these words of it are not on the page: it out it back"]);
    // its words are whole words of the page, in a run: a part of a word, or the end of one and the start of the next, are not
    const parts = cleanPages([{ layers: [{ ...text, x: 40, y: 40, text: "ol" }, { ...text, x: 40, y: 400, text: "it ou" }, { ...text, x: 40, y: 800, text: "it out, roll" }] }], { w: 1080, h: 1350, pictures: [], words: ["Roll it out, roll it back"] });
    expect(parts.pages[0]!.layers.map((l) => l.type === "text" && l.text)).toEqual(["it out, roll"]);
    expect(parts.notes.slice(0, 2)).toEqual(["Page 1: “ol” is not in its own words: left out", "Page 1: “it ou” is not in its own words: left out"]);
    // a page of an AI's answer that is no page keeps its place, so the next one is checked against its own words
    const gap = cleanPages([null, { layers: [{ ...text, x: 40, y: 40, text: "Second" }] }], { w: 1080, h: 1350, pictures: [], words: ["First", "Second"] });
    expect(gap.pages.map((p) => p.layers.length)).toEqual([0, 1]);
    expect(gap.notes).toEqual([]);
    const own = cleanPages([{ layers: [text] }], { w: 1080, h: 1350, pictures: [] });
    expect(own.pages[0]!.layers[0]).toMatchObject({ x: 540, y: -30, w: 1000 });
    expect(own.notes).toEqual([]);
  });
});

describe("the finish: a frame's grain and vignette, a layer's blur", () => {
  const box = { id: "s", type: "shape", shape: "ellipse", fill: "#ffcc66", x: 100, y: 100, w: 300, h: 300 };
  it("a frame keeps a grain and a vignette as whole numbers in their ranges, and none of either when it is 0 or not a number", () => {
    const [soft, loud, plain] = cleanPages([{ grain: 30.4, vignette: -45.6, layers: [] }, { grain: 900, vignette: 900, layers: [] }, { grain: 0, vignette: "dark", layers: [] }], rules).pages;
    expect([soft!.grain, soft!.vignette]).toEqual([30, -46]);
    expect([loud!.grain, loud!.vignette]).toEqual([100, 100]);
    expect(plain).not.toHaveProperty("grain");
    expect(plain).not.toHaveProperty("vignette");
  });
  it("any layer keeps a blur up to 200 pixels; a picture's is one of its adjustments, kept once", () => {
    const [glow, far, sharp, photo] = cleanPages([{ layers: [{ ...box, blur: 40.4 }, { ...box, id: "t", blur: 5000 }, { ...box, id: "u", blur: 0 }, { id: "i", type: "image", picture: "ab12cd34.jpg", x: 0, y: 0, w: 500, h: 500, blur: 12 }] }], rules).pages[0]!.layers;
    expect(glow!.blur).toBe(40);
    expect(far!.blur).toBe(200);
    expect(sharp).not.toHaveProperty("blur");
    expect(photo).toMatchObject({ type: "image", blur: 12 });
  });
});

describe("a text's highlighter strokes", () => {
  it("keeps each stroke's colour and words, a stroke without words as one behind every line, and no more than a text may have", () => {
    const [l, many, none, shape] = cleanPages(
      [
        {
          layers: [
            text({ marks: [{ words: "  the   mat ", color: "#FC0", low: true }, { color: "yellow", low: "yes" }, { words: 7 }, "a stroke", { words: "x".repeat(900), color: "#abcdef" }] }),
            text({ marks: Array.from({ length: 30 }, () => ({ words: "mat", color: "#ffcc00" })) }),
            text({ marks: [] }),
            { type: "shape", shape: "rect", fill: "#ff0000", x: 0, y: 0, w: 10, h: 10, marks: [{ color: "#ffcc00" }] },
          ],
        },
      ],
      rules,
    ).pages[0]!.layers;
    expect((l as { marks: unknown[] }).marks).toEqual([{ words: "the mat", color: "#ffcc00", low: true }, { color: "#f2b63c" }, { color: "#f2b63c" }, { words: "x".repeat(200), color: "#abcdef" }]);
    expect(many).toMatchObject({ type: "text" });
    expect((many as { marks: unknown[] }).marks).toHaveLength(DESIGN_LIMITS.marks);
    expect(none).not.toHaveProperty("marks");
    expect(shape).not.toHaveProperty("marks");
  });
});

describe("a text's runs, weight, slant, lines and case", () => {
  it("keeps parts of a text set apart, by letters or by a phrase, in order and inside the text; a style it cannot draw is left out", () => {
    const [l, plain] = cleanPages(
      [
        {
          layers: [
            text({
              text: "Was €49, now €29. Now!",
              weight: 450,
              italic: true,
              underline: "yes",
              case: "small",
              runs: [{ words: "now", color: "#F00" }, { start: 4, end: 7, strike: true, font: "Comic Sans", size: 9000 }, { start: 30, end: 2, weight: 800 }, { words: "€49", underline: false }, { start: 0, end: 3 }, "bold"],
            }),
            text({ case: "sideways", runs: [] }),
          ],
        },
      ],
      rules,
    ).pages[0]!.layers;
    expect(l).toMatchObject({ weight: 500, italic: true, case: "small" });
    expect(l).not.toHaveProperty("underline");
    // "€49" struck through and its size held to what can be drawn (the font it cannot draw left out); "now" red in both places, whatever its case
    expect((l as { runs: unknown[] }).runs).toEqual([
      { start: 4, end: 7, strike: true, size: 600 },
      { start: 9, end: 12, color: "#ff0000" },
      { start: 18, end: 21, color: "#ff0000" },
    ]);
    expect(plain).not.toHaveProperty("case");
    expect(plain).not.toHaveProperty("runs");
  });
});

describe("frames on a canvas", () => {
  const frame = (id: string, more: object = {}) => ({ id, background: "#ffffff", layers: [], ...more });
  it("gives every frame a place and a size: none placed yet, in a row; a new one beside the rightmost; one sent without its place where it was", () => {
    expect(withFrames([frame("a"), frame("b")], 1080, 1350).map((p) => [p.x, p.y, p.w, p.h])).toEqual([[0, 0, 1080, 1350], [1200, 0, 1080, 1350]]);
    expect(withFrames([frame("a", { x: 50, y: 900, w: 640, h: 360 }), frame("b"), frame("c", { w: 200, h: 100 })], 1080, 1350).map((p) => [p.x, p.y, p.w, p.h])).toEqual([[50, 900, 640, 360], [810, 900, 1080, 1350], [2010, 900, 200, 100]]);
    const was = [frame("a", { x: 7, y: 8, w: 300, h: 200, block: "b1" }), frame("b", { x: 500, y: 8, w: 300, h: 200 })];
    expect(withFrames([frame("b"), frame("a")], 1080, 1350, was)).toEqual([was[1], was[0]]);
  });
  it("a frame's own size holds its layers, and its place and slide are kept when they are what they should be", () => {
    const shape = { type: "shape", shape: "rect", fill: "#ff0000", x: 5000, y: 0, w: 10, h: 10 };
    const { pages } = cleanPages([{ x: 12.6, y: -3, w: 640, h: 360, block: "b7", layers: [shape] }, { x: "left", w: 640, block: "not a block id!", layers: [shape] }], rules);
    expect(pages[0]).toMatchObject({ x: 13, y: -3, w: 640, h: 360, block: "b7" });
    expect(pages[0]!.layers[0]).toMatchObject({ x: 1280 });
    expect(pages[1]).not.toHaveProperty("x");
    expect(pages[1]).not.toHaveProperty("w");
    expect(pages[1]).not.toHaveProperty("block");
    expect(pages[1]!.layers[0]).toMatchObject({ x: 2160 });
  });
});

describe("the pages a design starts with", () => {
  it("a carousel: each slide's first part as its headline and the rest under it, picture tokens taken out, every word kept", () => {
    const slides = ["Roll the mat out\n\nOn a soft floor, with you next to it.\n\n![a mat](pic:abc12345)", "Try it today"];
    expect(slideWords(slides[0]!)).toBe("Roll the mat out\n\nOn a soft floor, with you next to it.");
    const pages = plainPages(slides, 1080, 1350);
    expect(pages.map((p) => p.layers.map((l) => l.type === "text" && l.text))).toEqual([["Roll the mat out", "On a soft floor, with you next to it."], ["Try it today"]]);
    for (const p of pages) for (const l of p.layers) expect(l.x >= 0 && l.y >= 0 && l.x + l.w <= 1080 && l.y + l.h <= 1350).toBe(true);
    // what it starts with passes its own check, with the slides as the pages' words
    expect(cleanPages(pages, { w: 1080, h: 1350, pictures: [], words: slides.map(slideWords) })).toEqual({ pages, notes: [] });
    expect(plainWords("  Then the ramp — goes DOWN, slowly! ")).toBe("then the ramp goes down slowly");
  });

  it("a cover: the video's frame filling the page and its title over the lower part; no title, the frame alone", () => {
    const page = coverPage("ab12cd34.jpg", "Why the floor comes first", 1080, 1920);
    expect(page.layers[0]).toEqual({ id: "l1", type: "image", picture: "ab12cd34.jpg", fit: "cover", x: 0, y: 0, w: 1080, h: 1920 });
    expect([page.x, page.y, page.w, page.h]).toEqual([0, 0, 1080, 1920]);
    expect(page.layers[1]).toMatchObject({ type: "text", text: "Why the floor comes first", upper: true, align: "center" });
    expect(cleanPages([page], { w: 1080, h: 1920, pictures: ["ab12cd34.jpg"] }).pages).toEqual([page]);
    expect(coverPage("ab12cd34.jpg", "  ", 1280, 720).layers).toHaveLength(1);
  });

  it("keeps pictures lying loose on the canvas apart from the frames, and drops an empty one", () => {
    const pic = { type: "image", picture: "ab12cd34.jpg", fit: "cover", x: 0, y: 0, w: 100, h: 80 };
    const frames = Array.from({ length: DESIGN_LIMITS.pages }, (_, k) => ({ id: `f${k}`, x: k * 2000, y: 0, w: 1080, h: 1350, layers: [] }));
    const { pages } = cleanPages([...frames, { id: "pa", loose: true, x: -400, y: 0, w: 100, h: 80, layers: [pic] }, { id: "pb", loose: true, x: 0, y: 0, w: 10, h: 10, layers: [] }, { id: "pc", loose: "yes", layers: [] }], rules);
    // the loose picture does not take a frame's place, and a frame past the limit is still left out
    expect(pages).toHaveLength(DESIGN_LIMITS.pages + 1);
    expect(pages.at(-1)).toMatchObject({ id: "pa", loose: true, x: -400, w: 100, h: 80 });
    expect(pages.filter((p) => p.loose)).toHaveLength(1);
  });

  it("keeps any kind of layer loose, and a frame's clip only when it is off and only on a frame", () => {
    const shape = { type: "shape", shape: "star", fill: "#ff0000", x: 0, y: 0, w: 60, h: 60 };
    const words = { type: "text", text: "Aside", font: "Inter", size: 40, color: "#111111", align: "left", x: 0, y: 70, w: 200, h: 50 };
    const { pages } = cleanPages([{ id: "f1", w: 500, h: 500, clip: false, layers: [] }, { id: "f2", w: 500, h: 500, clip: "no", layers: [] }, { id: "pa", loose: true, clip: false, x: 900, y: 0, w: 200, h: 120, layers: [shape, words] }], rules);
    expect(pages.map((p) => p.clip)).toEqual([false, undefined, undefined]);
    expect(pages[2]!.layers.map((l) => l.type)).toEqual(["shape", "text"]);
  });
});

describe("fills and lines as lists", () => {
  it("keeps colours with a see-through part, gradients of any number of stops and kinds, and pictures of the design's own, each held to what can be drawn", () => {
    const { pages, notes } = cleanPages(
      [
        {
          background: "#000000",
          fills: [{ type: "solid", color: "#FFFFFF80" }, { type: "image", picture: "ab12cd34.jpg", mode: "tile", scale: 9, opacity: 0.4, blend: "multiply" }],
          strokes: [{ color: "#ff0000", width: 12, side: "inside", sides: [0, 0, 12, 0] }],
          layers: [
            {
              type: "shape",
              shape: "rect",
              fill: "#dddddd",
              x: 0,
              y: 0,
              w: 100,
              h: 100,
              smooth: 3,
              fills: [
                { type: "gradient", kind: "diamond", angle: 900, stops: [{ at: 1, color: "#000000" }, { at: -2, color: "#ffffff00" }, { at: 0.5, color: "nope" }], hidden: true },
                { type: "gradient", kind: "spiral", stops: [{ at: 0, color: "#000000" }, { at: 1, color: "#ffffff" }] },
                { type: "gradient", stops: [{ at: 0, color: "#000000" }] },
                { type: "image", picture: "elsewhere.jpg", mode: "fill" },
                { type: "image", picture: "ab12cd34.jpg", mode: "crop", crop: { x: 0.9, y: 0, w: 0.5, h: 2 } },
                { type: "wobble" },
              ],
              strokes: [{ color: "#000000", width: 0 }, { color: "#ffffff", width: 30, opacity: 2, cap: "round", join: "bevel", dash: [4, 4], hidden: true }],
            },
            text({ strokes: [{ color: "#ffffff", width: 99 }, { color: "#000000", width: 8 }], fills: [{ type: "image", picture: "ab12cd34.jpg", mode: "fit" }] }),
            { type: "path", x: 0, y: 0, w: 100, h: 100, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], strokes: [{ color: "#000000", width: 6, start: "circle", end: "arrow" }, { color: "#000000", width: 6, end: "spear" }] },
            { type: "image", picture: "ab12cd34.jpg", x: 0, y: 0, w: 100, h: 100, smooth: 0.6, strokes: [{ color: "#000000", width: 4 }] },
            { type: "image", picture: "ab12cd34.jpg", x: 0, y: 0, w: 100, h: 100, crop: { x: 0.12345, y: -1, w: 0.95, h: 3 } },
          ],
        },
      ],
      rules,
    );
    const [p] = pages;
    expect(p!.fills).toEqual([{ type: "solid", color: "#ffffff80" }, { type: "image", picture: "ab12cd34.jpg", mode: "tile", scale: 4, opacity: 0.4, blend: "multiply" }]);
    expect(p!.strokes).toEqual([{ color: "#ff0000", width: 12, side: "inside", sides: [0, 0, 12, 0] }]);
    const [shape, words, path, picture] = p!.layers as unknown as Record<string, unknown>[];
    // a picture layer's crop: inside the picture, to a ten-thousandth
    expect((p!.layers[4] as unknown as Record<string, unknown>).crop).toEqual({ x: 0.05, y: 0, w: 0.95, h: 1 });
    expect(shape!.smooth).toBe(1);
    expect(shape!.fills).toEqual([
      { type: "gradient", kind: "diamond", angle: 360, stops: [{ at: 0, color: "#ffffff00" }, { at: 0.5, color: "#000000" }, { at: 1, color: "#000000" }], hidden: true },
      { type: "gradient", angle: 90, stops: [{ at: 0, color: "#000000" }, { at: 1, color: "#ffffff" }] },
      // a crop is a part of the picture: no more than all of it, and inside it
      { type: "image", picture: "ab12cd34.jpg", mode: "crop", crop: { x: 0.5, y: 0, w: 0.5, h: 1 } },
    ]);
    expect(shape!.strokes).toEqual([{ color: "#ffffff", width: 30, cap: "round", join: "bevel", dash: [4, 4], hidden: true }]);
    // a text's lines are held to an outline's widths
    expect(words!.strokes).toEqual([{ color: "#ffffff", width: 60 }, { color: "#000000", width: 8 }]);
    expect(words!.fills).toEqual([{ type: "image", picture: "ab12cd34.jpg", mode: "fit" }]);
    // a path with lines of its own gets no thin line of the app's
    expect(path!.stroke).toBeUndefined();
    expect(path!.strokes).toEqual([{ color: "#000000", width: 6, start: "circle", end: "arrow" }, { color: "#000000", width: 6 }]);
    expect([picture!.smooth, picture!.strokes]).toEqual([0.6, [{ color: "#000000", width: 4 }]]);
    expect(notes).toEqual(["Page 1: a gradient fill with fewer than two colours: left out", "Page 1: a picture fill of a picture that is not in this design: left out"]);
  });

  it("keeps a design without lists as it was, and an empty list as no fill at all", () => {
    const old = { background: "#ffffff", layers: [{ type: "shape", shape: "rect", fill: "#ff0000", x: 0, y: 0, w: 10, h: 10, stroke: { color: "#000000", width: 2 } }] };
    const { pages } = cleanPages([old], rules);
    expect(pages[0]!.layers[0]).toEqual({ id: "l1", type: "shape", shape: "rect", fill: "#ff0000", x: 0, y: 0, w: 10, h: 10, stroke: { color: "#000000", width: 2 } });
    expect("fills" in pages[0]!).toBe(false);
    const none = cleanPages([{ ...old, layers: [{ ...old.layers[0], fills: [] }] }], rules).pages[0]!.layers[0] as unknown as Record<string, unknown>;
    expect(none.fills).toEqual([]);
  });

  it("finds a run's words where they are in the text, a letter whose lower case is longer kept in its place", () => {
    const layer = cleanPages([{ layers: [text({ text: "İSTANBUL €49", runs: [{ words: "€49", color: "#ff0000" }, { words: "stanbul", italic: true }] })] }], rules).pages[0]!.layers[0] as { runs?: object[] };
    expect(layer.runs).toEqual([{ start: 1, end: 8, italic: true }, { start: 9, end: 12, color: "#ff0000" }]);
  });

  it("finds a run's Greek words whatever sigma ends them", () => {
    const layer = cleanPages([{ layers: [text({ text: "ΟΔΟΣ ΚΑΙ", runs: [{ words: "οδος", italic: true }] })] }], rules).pages[0]!.layers[0] as { runs?: object[] };
    expect(layer.runs).toEqual([{ start: 0, end: 4, italic: true }]);
  });

  it("checks a text with hundreds of runs over every letter in well under a second", () => {
    const long = "Roll the mat out ".repeat(120).slice(0, DESIGN_LIMITS.text);
    const runs = Array.from({ length: 200 }, (_, n) => (n % 2 ? { start: 0, end: long.length, color: "#ff0000" } : { words: "o", weight: 700 }));
    const t = performance.now();
    const { pages } = cleanPages([{ layers: Array.from({ length: DESIGN_LIMITS.layers }, () => text({ text: long, runs })) }], rules);
    expect(performance.now() - t).toBeLessThan(1000);
    expect(pages[0]!.layers).toHaveLength(DESIGN_LIMITS.layers);
  });

  it("a frame fill that cannot be drawn is told where the notes about its layers go", () => {
    const told: string[] = [];
    const { notes } = cleanPages([{ layers: [], fills: [{ type: "gradient", stops: [{ at: 0, color: "#000000" }] }] }], { ...rules, say: (_, why) => told.push(why) });
    expect(told).toEqual(["a gradient fill with fewer than two colours: left out"]);
    expect(notes).toEqual([]);
  });
});

describe("a design's containers, checked", () => {
  const rect = (more: object = {}) => ({ type: "shape", shape: "rect", fill: "#ff0000", x: 0, y: 0, w: 100, h: 50, ...more });
  const group = (layers: unknown[], more: object = {}) => ({ type: "group", x: 0, y: 0, w: 10, h: 10, layers, ...more });

  it("checks every layer inside a container as a frame's own, gives each an id unique in the frame, and keeps a plain group to its layers", () => {
    const { pages, notes } = cleanPages([{ layers: [rect({ id: "a" }), group([rect({ id: "a", x: 20, y: 30 }), { type: "video" }, rect({ x: 60, y: 40, fill: "nope" })], { id: "badge", x: 200, y: 300, w: 999, h: 999, fills: [{ type: "solid", color: "#000000" }], clip: true })] }], rules);
    expect(notes).toEqual(['Page 1: a layer of no type that can be drawn ("video"): left out; the types are text, shape, path, image, drawing and group']);
    const g = pages[0]!.layers[1]!;
    // a plain group has no fill or clip of its own, and its box is the box round its layers (they stay where they are on the frame)
    expect(g).toMatchObject({ id: "badge", type: "group", x: 220, y: 330, w: 140, h: 60 });
    expect(g).not.toHaveProperty("fills");
    expect(g).not.toHaveProperty("clip");
    expect(g.type === "group" && g.layers.map((l) => [l.id, l.x, l.y, l.type === "shape" && l.fill])).toEqual([["l3", 0, 0, "#ff0000"], ["l4", 40, 10, "#dddddd"]]);
  });

  it("keeps a box's own fills, lines, corners and clip, and an empty box; an empty plain group is gone", () => {
    const { pages, notes } = cleanPages([{ layers: [group([], { box: true, x: 5, y: 6, w: 300, h: 80, radius: 40, fills: [{ type: "solid", color: "#111111" }], strokes: [{ color: "#ffffff", width: 2 }], clip: true }), group([])] }], rules);
    expect(pages[0]!.layers).toEqual([{ id: "l1", type: "group", x: 5, y: 6, w: 300, h: 80, layers: [], box: true, fills: [{ type: "solid", color: "#111111" }], strokes: [{ color: "#ffffff", width: 2 }], radius: 40, clip: true }]);
    expect(notes).toEqual(["Page 1: a group with no layers in it: left out"]);
  });

  it("holds containers to their depth and a frame to its count of layers, counting those inside containers", () => {
    let deep: object = rect();
    for (let n = 0; n <= DESIGN_LIMITS.depth; n++) deep = group([deep], { box: true });
    const { pages, notes } = cleanPages([{ layers: [deep] }], rules);
    let depth = 0;
    for (let l = pages[0]!.layers[0]; l?.type === "group"; l = l.layers[0]) depth++;
    expect(depth).toBe(DESIGN_LIMITS.depth);
    expect(notes).toEqual([`Page 1: groups go at most ${DESIGN_LIMITS.depth} deep: one deeper left out`]);
    const many = cleanPages([{ layers: [group(Array.from({ length: DESIGN_LIMITS.layers }, (_, n) => rect({ x: n }))), rect()] }], rules);
    expect(many.pages[0]!.layers).toHaveLength(1);
    expect(many.notes).toEqual([`Page 1: a frame holds at most ${DESIGN_LIMITS.layers} layers, counting those inside groups: the rest left out`]);
  });

  it("keeps an older design's shared group names as they are", () => {
    const { pages } = cleanPages([{ layers: [rect({ group: "Hero Badge" }), rect({ group: "hero-badge" })] }], rules);
    expect(pages[0]!.layers.map((l) => [l.type, l.group])).toEqual([["shape", "hero-badge"], ["shape", "hero-badge"]]);
  });
});

describe("combined shapes and masks, checked", () => {
  const disc = (more: object = {}) => ({ type: "shape", shape: "ellipse", x: 0, y: 0, w: 400, h: 400, fill: "#ff5a36", ...more });
  const take = (layers: unknown[]) => cleanPages([{ background: "#ffffff", layers }], rules);

  it("keeps a boolean group plain, hugging its shape, in its own fills or its bottom layer's", () => {
    const { pages, notes } = take([{ type: "group", boolean: "subtract", box: true, layout: { dir: "row" }, x: 100, y: 100, w: 9, h: 9, layers: [disc(), disc({ x: 300, y: 100, w: 400, h: 200 })] }]);
    const g = pages[0]!.layers[0] as Extract<Layer, { type: "group" }>;
    // the bottom disc's box, not the box round both; no box, no layout; the bottom disc's fill
    expect([g.boolean, g.box, g.layout, g.x, g.y, g.w, g.h, g.fills]).toEqual(["subtract", undefined, undefined, 100, 100, 400, 400, [{ type: "solid", color: "#ff5a36" }]]);
    expect(notes.join(" ")).toContain('a boolean group is a plain group');
    const own = take([{ type: "group", boolean: "union", fills: [{ type: "solid", color: "#111111" }], strokes: [{ color: "#ffffff", width: 4 }], layers: [disc()] }]).pages[0]!.layers[0] as Extract<Layer, { type: "group" }>;
    expect([own.fills, own.strokes]).toEqual([[{ type: "solid", color: "#111111" }], [{ color: "#ffffff", width: 4 }]]);
  });

  it("draws a boolean group with no fills over a picture in grey, saying so", () => {
    const { pages, notes } = take([{ type: "group", boolean: "subtract", layers: [{ type: "image", picture: "ab12cd34.jpg", x: 0, y: 0, w: 400, h: 400 }, disc({ x: 100, y: 100, w: 200, h: 200 })] }]);
    expect((pages[0]!.layers[0] as Extract<Layer, { type: "group" }>).fills).toEqual([{ type: "solid", color: "#d9d9d9" }]);
    expect(notes.join(" ")).toContain('drawn in its own "fills"');
  });

  it("says a mask in an auto layout box takes a place in the flow, and to group it with what it cuts", () => {
    const { notes } = take([{ type: "group", box: true, layout: { dir: "row" }, layers: [disc({ mask: "alpha" }), disc()] }]);
    expect(notes.join(" ")).toContain("put the mask and what it cuts in a plain group");
    expect(take([{ type: "group", box: true, layout: { dir: "row" }, layers: [{ type: "group", layers: [disc({ mask: "alpha" }), disc()] }] }]).notes).toEqual([]);
    // out of the flow (absolute) it takes no place in it: no note
    expect(take([{ type: "group", box: true, layout: { dir: "row" }, layers: [disc({ mask: "alpha", absolute: true }), disc()] }]).notes).toEqual([]);
  });

  it("drops a way of combining or masking it does not know, saying so; a plain group keeps no fills", () => {
    const { pages, notes } = take([{ type: "group", boolean: "merge", fills: [{ type: "solid", color: "#111111" }], layers: [disc({ mask: "stencil" }), disc({ mask: "luminance" })] }]);
    const g = pages[0]!.layers[0] as Extract<Layer, { type: "group" }>;
    expect([g.boolean, g.fills, g.layers.map((l) => l.mask)]).toEqual([undefined, undefined, [undefined, "luminance"]]);
    expect(notes.join(" ")).toMatch(/"boolean" is "union".*a mask is "alpha"/);
  });
});

describe("components: ids and caps", () => {
  const rules = { w: 1080, h: 1350, pictures: [], fonts: [], measure: null };
  const rect = (id: string) => ({ id, type: "shape", shape: "rect", fill: "#000000", x: 0, y: 0, w: 10, h: 10 });

  it("takes an id in parts only for a layer of the instance it names", () => {
    const { pages } = cleanPages([{ layers: [{ id: "i2", type: "group", x: 0, y: 0, w: 10, h: 10, instance: { of: "pill" }, layers: [rect("i2.bg")] }, rect("i2.x"), { id: "g", type: "group", x: 0, y: 0, w: 10, h: 10, layers: [rect("g.y")] }] }], rules);
    const ids = (ls: Layer[]): string[] => ls.flatMap((l) => [l.id, ...(l.type === "group" ? ids(l.layers) : [])]);
    const got = ids(pages[0]!.layers);
    expect(got).toContain("i2.bg");
    // (and under a plain group whose id it starts with: a detached instance's layers keep theirs)
    expect(got.filter((id) => id.includes("."))).toEqual(["i2.bg", "g.y"]);
  });

  it("says what a cap leaves out of an instance", () => {
    let nest: Record<string, unknown> = { color: "#000000" };
    for (let i = 0; i < 10; i++) nest = { a: nest };
    const props = Object.fromEntries(Array.from({ length: DESIGN_LIMITS.props + 2 }, (_, n) => [`P${n}`, "x"]));
    const { notes } = cleanPages([{ layers: [{ id: "i", type: "group", x: 0, y: 0, w: 10, h: 10, instance: { of: "pill", props, overrides: { bg: { effects: nest } } }, layers: [] }] }], rules);
    expect(notes.join("\n")).toMatch(/at most 12 property values/);
    expect(notes.join("\n")).toMatch(/override of bg nests deeper/);
  });
});

describe("components: a detached instance's ids", () => {
  it("keeps an id in parts under the group whose id it starts with, as a detached instance's layers have", () => {
    const rect = (id: string) => ({ id, type: "shape", shape: "rect", fill: "#000000", x: 0, y: 0, w: 10, h: 10 });
    const { pages } = cleanPages([{ layers: [{ id: "i2", type: "group", x: 0, y: 0, w: 10, h: 10, layers: [rect("i2.bg")] }] }], { w: 1080, h: 1350, pictures: [], fonts: [], measure: null });
    expect((pages[0]!.layers[0] as { layers: Layer[] }).layers[0]!.id).toBe("i2.bg");
  });
});

describe("WS-10: decorative chrome exemption and multi-platform presets", () => {
  it("exempts decorative chrome (role, counters, @handles) from word-lock while still blocking arbitrary invented body text", () => {
    const { pages, notes } = cleanPages(
      [
        {
          layers: [
            text({ text: "Roll the mat out" }),
            text({ text: "1/6" }),
            text({ text: "@studio" }),
            text({ text: "CHAPTER 01", role: "badge" }),
            text({ text: "Invented extra sentence" }),
          ],
        },
      ],
      { ...rules, words: ["Roll the mat out"] },
    );
    expect(pages[0]!.layers.map((l) => (l.type === "text" ? [l.text, l.role] : null))).toEqual([
      ["Roll the mat out", undefined],
      ["1/6", undefined],
      ["@studio", undefined],
      ["CHAPTER 01", "badge"],
    ]);
    expect(notes).toEqual(["Page 1: “Invented extra sentence” is not in its own words: left out"]);
  });

  it("exposes non-Instagram presets and platform-filtered safe zones", async () => {
    const { DESIGN_FORMATS, safeZonesForPlatform } = await import("../../contracts/design");
    const byId = (id: string) => DESIGN_FORMATS.find((f) => f.id === id);
    expect(byId("hd_slide")).toMatchObject({ w: 1920, h: 1080 });
    expect(byId("og_card")).toMatchObject({ w: 1200, h: 630 });
    expect(byId("linkedin_banner")).toMatchObject({ w: 1584, h: 396 });
    expect(byId("ad_rect")).toMatchObject({ w: 1200, h: 1200 });
    expect(byId("a4_doc")).toMatchObject({ w: 1240, h: 1754 });
    expect(safeZonesForPlatform("youtube").length).toBeGreaterThan(0);
    expect(safeZonesForPlatform("tiktok").length).toBeGreaterThan(0);
    expect(safeZonesForPlatform("linkedin").length).toBeGreaterThan(0);
    expect(safeZonesForPlatform("instagram").every((z) => z.platform === "instagram")).toBe(true);
  });
});
