import { DESIGN_GAP, type Design, type DrawingLayer, type GroupLayer, type ImageLayer, type Layer, type Paint, type Radius, type Stroke, type TextLayer } from "@contracts/design";
import { shapePoints } from "./draw";
import { effectsOf } from "./effects";
import { faceOf, ownFace } from "./fonts";
import { pageName } from "./hands";
import { padOf } from "./layout";
import { fillsOf, hexOf, rgba, strokesOf } from "./paint";
import { svgPath } from "./path";
import { caseOf } from "./runs";

/**
 * A design (contracts/design.ts) as a script of commands for the Mac app's design engine, which rebuilds it there the
 * first time it is opened: a frame for each frame, a layer for each layer, in their order. Every command and value here
 * was run through the engine and looked at; what it has no word for is counted in `notes`, never left out unsaid. The
 * engine's pixels are ours, and a script is one batch: a step it refuses undoes all of them, so nothing is asked that
 * it may refuse. No DOM here.
 */

export type NativeStep = { command: string; params: Record<string, unknown>; as?: string };
export interface NativeScript {
  steps: NativeStep[];
  /** ids of the design's pictures the script places: each appears in a step as the path "ct-picture:<id>", which the Mac app replaces with the file it downloaded */
  pictures: string[];
  /** what of the design the script leaves out or only approximates, one plain line per kind with a count ("3 drawings were left out: …") */
  notes: string[];
}

type Ref = { $ref: string };
type Props = Record<string, unknown>;

/** What is not carried over as it is, by kind: what one of them and several are called, and what became of them. */
const NOTES = {
  missing: ["picture is", "pictures are", "missing from the design: a grey box stands in"],
  focus: ["picture moved off its middle was", "pictures moved off their middle were", "centred in the box: where a picture is cut takes its size, which the design does not hold"],
  zoom: ["picture's zoom was", "pictures' zooms were", "left out or held to 5 times: the engine zooms only a picture that fills its box, up to 5 times"],
  close: ["colour change, blur or grain is", "colour changes, blurs or grains are", "the engine's own: close to ours, not the same"],
  look: ["duotone or vignette was", "duotones or vignettes were", "left out: the engine has neither"],
  paint: ["cropped or tiled picture fill is", "cropped or tiled picture fills are", "close to ours, not the same: a crop is stretched to the box, a tile is the picture's own size"],
  lines: ["layer with lines of several widths has", "layers with lines of several widths have", "them all at the widest: the engine keeps one width a layer"],
  bar: ["line end drawn as a bar was", "line ends drawn as a bar were", "left plain: the engine has no such end"],
  marks: ["highlighter stroke behind words was", "highlighter strokes behind words were", "left out: the engine has none"],
  fit: ["text that shrinks to fit was", "texts that shrink to fit were", "set once at the size that fits: the engine does not shrink it again as its words change"],
  slant: ["slanted text or part of one in a font with no slanted face stands", "slanted texts or parts of one in a font with no slanted face stand", "upright: the engine leans no face"],
  both: ["text both underlined and struck through is", "texts both underlined and struck through are", "underlined only: the engine draws one of the two"],
  drawing: ["drawing was", "drawings were", "brought in as vector layers: a filter that is not a shadow or a blur is left out"],
  component: ["component or instance was", "components and instances were", "rebuilt as plain layers: a copy no longer follows its component"],
  style: ["style was", "styles were", "not brought in: the layers keep its colours, text looks and effects as plain values"],
  reference: ["reference layer was", "reference layers were", "brought in hidden: the engine would draw it in the saved picture"],
  tag: ["layer moved with others by a shared tag is", "layers moved with others by a shared tag are", "on its own: group them to move them as one"],
  safe: ["social app overlay was", "social app overlays were", "left out: the engine has none"],
  block: ["frame no longer takes", "frames no longer take", "its words from the carousel's slide"],
  uncut: ["cut-out picture no longer keeps", "cut-out pictures no longer keep", "the picture it was cut from"],
  empty: ["layer that draws nothing (a line of no length, a group of no layers) was", "layers that draw nothing (a line of no length, a group of no layers) were", "left out: the engine keeps none"],
} as const;
type Kind = keyof typeof NOTES;

const ALIGN = { start: "min", center: "center", end: "max" } as const;
const PIN_X = { left: "left", right: "right", both: "leftRight", center: "center", scale: "scale" } as const;
const PIN_Y = { top: "top", bottom: "bottom", both: "topBottom", center: "center", scale: "scale" } as const;
const HEADS = { arrow: "lineArrow", triangle: "triangleArrow", circle: "circleFilled" } as const;
/** What stands in for a picture that is not in the design, as our own drawing shows it. */
const GREY = { type: "solid", color: "#7f7f7f", opacity: 0.25 };

/**
 * How much higher a text is made, in parts of its size, by its font's family. Ours sits a line's letters 0.8 of the
 * size under the line's top; the engine sits them by the font's own ascent and descent, which is this much lower
 * (measured in the engine for each of the app's fonts).
 * shortcut: a font of the person's own takes the middle of these; read its ascent and descent when it must sit to the
 * pixel. A text in an auto layout box is placed by the box, so it stays that much lower.
 */
const LIFT: Record<string, number> = { Anton: 0.125, Archivo: 0.035, "Bebas Neue": 0, Bevan: 0.05, Caveat: 0.12, Coustard: 0.025, "DM Serif Display": 0.05, Inter: 0.065, Montserrat: 0.06, Oswald: 0.155, Poppins: 0.05 };

const base64 = (s: string): string => btoa(Array.from(new TextEncoder().encode(s), (b) => String.fromCharCode(b)).join(""));
const round = (n: number) => Math.round(n * 1e4) / 1e4;

/** How a paint or a line of a list lies over the ones under it. */
const lookOf = (p: { hidden?: boolean; opacity?: number; blend?: string }, alpha = 1): Props => {
  const opacity = (p.opacity ?? 1) * alpha;
  return { ...(p.hidden ? { visible: false } : {}), ...(opacity < 1 ? { opacity: round(opacity) } : {}), ...(p.blend ? { blend: p.blend } : {}) };
};
/** A colour and how solid it is, each on its own: the engine takes the second as the paint's opacity. */
const solid = (color: string, p: { hidden?: boolean; opacity?: number; blend?: string }): Props => {
  const [r, g, b, a] = rgba(color);
  return { type: "solid", color: hexOf(r, g, b), ...lookOf(p, a) };
};

/**
 * A colour or gradient paint as the engine's, in a w × h box. The engine's gradient is three points in parts of the
 * box: where it starts, where it ends, and a third that says which way its bands lie. Ours is an angle on the box in
 * pixels, so the third is given too: left out, the engine squares it to the first two in parts of the box, which
 * leans the bands of a box that is not square.
 */
function paintOf(p: Exclude<Paint, { type: "image" }>, w: number, h: number): Props {
  if (p.type === "solid") return solid(p.color, p);
  const [W, H] = [w || 1, h || 1];
  const a = (p.angle * Math.PI) / 180;
  const [c, s] = [Math.cos(a), Math.sin(a)];
  const half = (Math.abs(c) * W + Math.abs(s) * H) / 2;
  const far = Math.hypot(W, H) / 2;
  const turn = Math.min(W, H) / 2;
  const [from, to, width] =
    p.kind === "radial" ? [[0.5, 0.5], [0.5 + far / W, 0.5], [0.5, 0.5 + far / H]]
    : p.kind === "diamond" ? [[0.5, 0.5], [0.5, 1.5], [1.5, 0.5]]
    : p.kind === "angular" ? [[0.5, 0.5], [0.5 + (c * turn) / W, 0.5 + (s * turn) / H], [0.5 - (s * turn) / W, 0.5 + (c * turn) / H]]
    : [[0.5 - (c * half) / W, 0.5 - (s * half) / H], [0.5 + (c * half) / W, 0.5 + (s * half) / H], [0.5 - ((c + s) * half) / W, 0.5 + ((c - s) * half) / H]];
  return { type: "gradient", kind: p.kind ?? "linear", from: from!.map(round), to: to!.map(round), width: width!.map(round), stops: [...p.stops].sort((x, y) => x.at - y.at).map((x) => ({ color: x.color, position: x.at })), ...lookOf(p) };
}

export function nativeScript(design: Design): NativeScript {
  const steps: NativeStep[] = [];
  const pictures = new Set<string>();
  const counts = new Map<Kind, number>();
  const note = (kind: Kind, n = 1) => void (n > 0 && counts.set(kind, (counts.get(kind) ?? 0) + n));
  const run = (command: string, params: Props) => void steps.push({ command, params });
  /** A step whose result a later step names. */
  const make = (command: string, params: Props): Ref => {
    const as = `n${steps.length}`;
    steps.push({ command, params, as });
    return { $ref: as };
  };
  const set = (ref: Ref, props: Props) => void (Object.keys(props).length && run("node.set", { ids: [ref], props }));
  const has = (id: string) => design.pictures.includes(id) && (pictures.add(id), true);

  /**
   * The font a text or a part of one is set in, as the engine names it: a family and a weight. Ours names one file
   * ("Inter ExtraBold", "Poppins Regular"), so the style words come off the name and say the weight; a name with none
   * ("Inter", which is its bold file) has the weight our own drawing gives it. Slanted is asked only of a family that
   * has a slanted face: the engine does not lean an upright one over, which ours does.
   */
  function fontOf(font: string, weight?: number, italic?: boolean): { fontFamily: string; fontWeight: number; fontStyle?: string } {
    const face = faceOf(font, weight, italic);
    if (face.slant) note("slant");
    const named = ownFace(face.family);
    const family = face.family.slice(0, named.group.length);
    return { fontFamily: family, fontWeight: family === face.family ? face.weight : named.weight, ...(named.italic ? { fontStyle: "Italic" } : {}) };
  }

  /** A list's paints up to its first picture: what a layer is made with. */
  const firstFills = (list: readonly Paint[], w: number, h: number): Props[] => {
    const first = list.findIndex((p) => p.type === "image");
    return (first < 0 ? list : list.slice(0, first)).map((p) => paintOf(p as Exclude<Paint, { type: "image" }>, w, h));
  };
  /** The rest of them, laid on in their order: a picture is placed on the layer, which puts it over the fills it has. */
  function moreFills(ref: Ref, list: readonly Paint[], w: number, h: number): void {
    const first = list.findIndex((p) => p.type === "image");
    list.forEach((p, k) => {
      if (first < 0 || k < first) return;
      if (p.type !== "image") return run("fill.add", { ids: [ref], paint: paintOf(p, w, h) });
      if (!has(p.picture)) return note("missing"), run("fill.add", { ids: [ref], paint: GREY });
      const placed = make("image.place", { path: `ct-picture:${p.picture}`, target: ref, mode: p.mode });
      if (p.mode === "tile" || (p.mode === "crop" && p.crop)) note("paint");
      const crop = p.mode === "crop" && p.crop ? { paint: { type: "image", image: { ...placed, field: "image" }, scale_mode: "crop", crop: [p.crop.w, 0, 0, p.crop.h, p.crop.x, p.crop.y] } } : {};
      const more = { ...crop, ...lookOf(p) };
      if (Object.keys(more).length) run("fill.set", { ids: [ref], index: k, ...more });
    });
  }

  /**
   * A list's lines as the engine's: it keeps one width, side, dash and end a layer, so those are the widest line's.
   * `box`: the outline is the box's own, so a line may have a width a side; `open`: an open path's, whose ends may have
   * heads; `letters`: a text's, which lie outside the letters under their fill (all of them when it has none).
   */
  function linesOf(list: readonly Stroke[], join: "miter" | "round", how: { box?: boolean; open?: boolean; letters?: "filled" | "hollow" } = {}): Props {
    const drawn = list.filter((s) => s.width > 0 || (how.box && s.sides?.some((n) => n > 0)));
    if (!drawn.length) return {};
    // (a hidden line is kept, and says nothing about the width the others are drawn at)
    const shown = drawn.filter((s) => !s.hidden);
    const top = (shown.length ? shown : drawn).reduce((a, b) => (b.width > a.width ? b : a));
    if (shown.some((s) => s.width !== top.width)) note("lines");
    if (how.open && (top.start === "bar" || top.end === "bar")) note("bar", Number(top.start === "bar") + Number(top.end === "bar"));
    const cap = top.cap ?? (top.round ? "round" : "butt");
    return {
      strokes: drawn.map((s) => solid(s.color, s)),
      strokeWeight: how.box && top.sides ? Math.max(...top.sides) : how.letters === "hollow" ? top.width * 2 : top.width,
      strokeAlign: how.letters === "filled" ? "outside" : how.letters || how.open || !top.side ? "center" : top.side,
      strokeJoin: top.join ?? join,
      // (each end by its own name: asked together with them, the engine's word for both ends undoes a head)
      startCap: how.open && top.start && top.start !== "bar" ? HEADS[top.start] : cap === "butt" ? "none" : cap,
      endCap: how.open && top.end && top.end !== "bar" ? HEADS[top.end] : cap === "butt" ? "none" : cap,
      ...(top.dash ? { dashes: top.dash } : {}),
      ...(how.box && top.sides ? { strokeSides: top.sides } : {}),
    };
  }

  /**
   * Grain as the engine's noise: dark and light grains `size` pixels across, each `strength` solid. Ours makes every
   * grain a shade darker or lighter, so `strength` is the one at which the engine's grains spread a middle grey as far
   * as ours do (measured there: a grain's shade spreads by half its strength).
   */
  const grainOf = (strength: number, size: number, more: Props = {}): Props => ({ type: "noise", mode: "duo", density: 1, size, color: hexOf(0, 0, 0, Math.min(1, strength)), secondary: hexOf(255, 255, 255, Math.min(1, strength)), ...more });

  /** A layer's effects as the engine's (a shadow falls the same way on the page there as ours, however its layer is turned). A picture's own blur and grain are effects there. */
  function effectsFor(l: Layer): Props[] {
    const own = l.type === "image" ? [...(l.blur ? [{ type: "layerBlur", radius: Math.min(200, l.blur) }] : []), ...(l.grain ? [grainOf(l.grain / 490, 2)] : [])] : [];
    note("close", own.length);
    const made = effectsOf(l).map((e): Props => {
      const off = e.hidden ? { visible: false } : {};
      if (e.type === "shadow" || e.type === "inner-shadow") {
        const [r, g, b] = rgba(e.color);
        // (shown behind: ours is seen through a see-through layer, where the engine's is cut away under it)
        return { type: e.type === "shadow" ? "dropShadow" : "innerShadow", color: hexOf(r, g, b, e.opacity), offset: [e.x, e.y], radius: e.blur, spread: e.spread ?? 0, ...(e.type === "shadow" ? { showBehind: true } : {}), ...off };
      }
      if (e.type === "noise") return note("close"), grainOf(e.amount / 280, e.size ?? 1, off);
      if (e.type !== "progressive-blur") return { type: e.type === "blur" ? "layerBlur" : "backgroundBlur", radius: Math.min(200, e.blur), ...off };
      // sharp up to `from` and all of the blur from `to`, along its angle through the middle of the box
      const d = (e.angle * Math.PI) / 180;
      const [W, H] = [l.w || 1, l.h || 1];
      const long = Math.abs(Math.cos(d)) * W + Math.abs(Math.sin(d)) * H;
      const at = (t: number) => [round(0.5 + (Math.cos(d) * (t - 0.5) * long) / W), round(0.5 + (Math.sin(d) * (t - 0.5) * long) / H)];
      return { type: "layerBlur", blurType: "progressive", startRadius: 0, radius: Math.min(200, e.blur), start: at(Math.min(e.from, e.to)), end: at(Math.max(e.from, e.to)), ...off };
    });
    return [...made, ...own];
  }

  /** What a layer of any kind has: its name, how it lies over what is under it, and how it sits in its container. `flow`: the container places its layers by auto layout. */
  function commonOf(l: Layer, flow: boolean): Props {
    const fx = effectsFor(l);
    return {
      ...(l.name ? { name: l.name } : {}),
      ...(l.opacity !== undefined && l.opacity < 1 ? { opacity: l.opacity } : {}),
      ...(l.blend ? { blend: l.blend } : {}),
      ...(l.hidden || l.reference ? { visible: false } : {}),
      ...(l.locked ? { locked: true } : {}),
      ...(fx.length ? { effects: fx } : {}),
      ...(l.mask ? { isMask: true, maskType: l.mask } : {}),
      ...(l.pin ? { constraints: { horizontal: PIN_X[l.pin.x ?? "left"], vertical: PIN_Y[l.pin.y ?? "top"] } } : {}),
      ...(flow && l.absolute ? { absolute: true } : {}),
      ...(flow && !l.absolute && l.sizing?.w === "fill" ? { sizingH: "fill" } : {}),
      ...(flow && !l.absolute && l.sizing?.h === "fill" ? { sizingV: "fill" } : {}),
      ...(l.min?.w !== undefined ? { minWidth: l.min.w } : {}),
      ...(l.max?.w !== undefined ? { maxWidth: l.max.w } : {}),
      ...(l.min?.h !== undefined ? { minHeight: l.min.h } : {}),
      ...(l.max?.h !== undefined ? { maxHeight: l.max.h } : {}),
    };
  }
  const cornersOf = (l: { radius?: Radius; smooth?: number }): Props => ({ ...(l.radius ? { cornerRadius: l.radius } : {}), ...(l.smooth ? { cornerSmoothing: Math.min(1, l.smooth) } : {}) });

  function textOf(l: TextLayer, at: { x: number; y: number }, more: Props): Ref {
    const fills = fillsOf(l);
    const font = fontOf(l.font, l.weight, l.italic);
    const [up, a] = [l.size * (LIFT[font.fontFamily] ?? 0.06), ((l.rotate ?? 0) * Math.PI) / 180];
    // (the engine draws one line of the two)
    const lineOf = (under?: boolean, strike?: boolean) => (under ? "underline" : strike ? "strikethrough" : "none");
    if (l.underline && l.strike) note("both");
    note("marks", l.marks?.length ?? 0);
    const how = caseOf(l);
    const ref = make("node.create", {
      type: "text",
      ...at,
      x: round(at.x + up * Math.sin(a)),
      y: round(at.y - up * Math.cos(a)),
      text: l.text,
      props: {
        ...font,
        fontSize: l.size,
        lineHeight: `${round((l.lineHeight ?? 1.15) * 100)}%`,
        ...(l.spacing ? { letterSpacing: l.spacing } : {}),
        textAlign: l.align,
        textAlignVertical: l.valign ?? "top",
        // a box of its own size keeps it: the words wrap at its width as before, and lie in it where they did
        textAutoResize: l.sizing?.w === "hug" ? "widthAndHeight" : l.sizing?.h === "hug" ? "height" : "none",
        ...(how ? { textCase: how === "small" ? "smallCaps" : how } : {}),
        ...(l.underline || l.strike ? { textDecoration: lineOf(l.underline, l.strike) } : {}),
        ...(l.balance ? { wrapStyle: "balance" } : {}),
        fills: firstFills(fills, l.w, l.h),
        ...linesOf(strokesOf(l), "round", { letters: fills.some((f) => !f.hidden) ? "filled" : "hollow" }),
        ...more,
      },
    });
    moreFills(ref, fills, l.w, l.h);
    // the engine counts a text's letters whole, ours in the halves a string keeps some of them in
    const letter = (n: number) => [...l.text.slice(0, n)].length;
    for (const r of l.runs ?? []) {
      const lined = r.underline !== undefined || r.strike !== undefined;
      run("text.style", {
        id: ref,
        start: letter(r.start),
        end: letter(r.end),
        ...(r.font !== undefined || r.weight !== undefined || r.italic !== undefined ? fontOf(r.font ?? l.font, r.weight ?? l.weight, r.italic ?? l.italic) : {}),
        ...(r.size !== undefined ? { fontSize: r.size } : {}),
        ...(r.spacing !== undefined ? { letterSpacing: r.spacing } : {}),
        ...(lined ? { textDecoration: lineOf(r.underline ?? l.underline, r.strike ?? l.strike) } : {}),
        ...(r.color ? { textFills: [solid(r.color, {})] } : {}),
      });
    }
    if ((l.fit === "shrink" || l.lines) && l.sizing?.w !== "hug") {
      note("fit");
      run("text.fit", { ids: [ref], minSize: Math.min(8, l.size), ...(l.lines ? { maxLines: l.lines } : {}) });
    }
    return ref;
  }

  function pictureOf(l: ImageLayer, at: Props): Ref {
    note("look", Number(!!l.duotone) + Number(!!l.vignette));
    note("uncut", Number(!!l.uncut));
    if (!has(l.picture)) return note("missing"), make("node.create", { type: "rectangle", ...at, props: { fills: [GREY] } });
    const ref = make("image.place", { path: `ct-picture:${l.picture}`, ...at, mode: l.crop ? "crop" : l.fit === "cover" ? "fill" : "fit" });
    // the part shown, stretched to the box: the engine's crop is that very mapping, the box onto the picture
    if (l.crop) run("fill.set", { ids: [ref], index: 0, paint: { type: "image", image: { ...ref, field: "image" }, scale_mode: "crop", crop: [l.crop.w, 0, 0, l.crop.h, l.crop.x, l.crop.y] } });
    else {
      const zoom = l.zoom ?? 1;
      if (zoom > 1 && l.fit === "cover") run("image.cropZoom", { ids: [ref], zoom: Math.min(5, zoom) });
      if (zoom > (l.fit === "cover" ? 5 : 1)) note("zoom");
      if (l.focus && (l.focus.x !== 0.5 || l.focus.y !== 0.5)) note("focus");
    }
    const a = l.adjust ?? {};
    const filters = { exposure: a.exposure, contrast: a.contrast, saturation: a.saturation, temperature: a.warmth, tint: a.tint, highlights: a.highlights, shadows: a.shadows };
    const changed = Object.entries(filters).filter(([, v]) => v);
    if (changed.length) {
      note("close");
      run("image.adjust", { ids: [ref], filters: Object.fromEntries(changed.map(([k, v]) => [k, Math.max(-1, Math.min(1, v! / 100))])) });
    }
    return ref;
  }

  /** A drawing: its SVG read by the engine into a frame of vector layers, at the layer's size as our own drawing stretches it. */
  function drawingOf(l: DrawingLayer, x: number, y: number, parent: Ref | undefined): Ref {
    note("drawing");
    const sized = l.svg.replace(/<svg\b([^>]*)>/i, (_, attrs: string) => `<svg${attrs.replace(/\s(width|height|preserveAspectRatio)\s*=\s*("[^"]*"|'[^']*')/gi, "")} width="${l.w}" height="${l.h}" preserveAspectRatio="none">`);
    const ref = make("file.import", { data: base64(sized), name: "drawing.svg", x, y });
    if (parent) run("node.reparent", { ids: [ref], parent });
    return ref;
  }

  /**
   * One layer made, in container `parent` (none: the page). (ox, oy): where the container's own pixels start in the
   * engine's, which counts from the frame a layer is in: its groups have no pixels of their own. Gives what a later
   * step names it by.
   */
  function layerOf(l: Layer, parent: Ref | undefined, ox: number, oy: number, flow: boolean): Ref | null {
    if (l.reference) note("reference");
    if (l.group) note("tag");
    const [x, y] = [l.x + ox, l.y + oy];
    const at = { x, y, width: l.w, height: l.h, ...(parent ? { parent } : {}) };
    // mirrored one way: turned the other way first and then mirrored on the page, which is the same as ours (mirrored
    // in its own box, then turned); mirrored both ways is half a turn more
    const mirrored = !!l.flipX !== !!l.flipY;
    const angle = (l.rotate ?? 0) + (l.flipX && l.flipY ? 180 : 0);
    const turned: Props = angle ? { rotation: mirrored ? angle : -angle } : {};
    const common = commonOf(l, flow);
    let ref: Ref;
    /** What a layer made by another command than node.create still needs. A turn is asked alone: with a place beside it the engine turns the layer about its corner. */
    const finish = (props: Props = {}) => {
      if (flow && l.absolute) set(ref, { absolute: true, x: l.x, y: l.y });
      set(ref, { ...props, ...common, ...turned });
    };

    if (l.type === "text") {
      // (turned as it is made, a text turns about the corner of the box it has before its size is its own)
      ref = textOf(l, at, common);
      set(ref, turned);
    } else if (l.type === "image") {
      ref = pictureOf(l, { ...at, ...(l.name ? { name: l.name } : {}) });
      finish({ ...cornersOf(l), ...linesOf(strokesOf(l), "miter", { box: true }) });
    } else if (l.type === "drawing") {
      ref = drawingOf(l, x, y, parent);
      finish();
    } else if (l.type === "shape" || l.type === "path") {
      const fills = fillsOf(l);
      const look = { fills: firstFills(fills, l.w, l.h), ...common, ...turned };
      // (the engine refuses a line that draws nothing, and with it the whole script)
      if ((l.type === "path" || l.shape === "triangle" || l.shape === "arrow") && (!(l.w > 0 || l.h > 0) || (l.type === "path" && l.points.length < 2))) return note("empty"), null;
      if (l.type === "path") {
        // a path's points are parts of its box: in pixels from the box's corner, which the engine places at x, y
        ref = make("node.create", { type: "vector", x, y, ...(parent ? { parent } : {}), path: svgPath(l.points, !!l.closed, (px, py) => [px * l.w, py * l.h]), props: { ...look, ...linesOf(strokesOf(l), "round", { open: !l.closed }) } });
      } else if (l.shape === "rect" || l.shape === "ellipse") ref = make("node.create", { type: l.shape === "rect" ? "rectangle" : "ellipse", ...at, props: { ...look, ...(l.shape === "rect" ? cornersOf(l) : {}), ...linesOf(strokesOf(l), "miter", { box: l.shape === "rect" }) } });
      // our star is the engine's own; its triangle is not ours (it does not reach the box's corners), so that and the arrow are drawn by their corners
      else if (l.shape === "star") ref = make("node.create", { type: "star", ...at, props: { pointCount: 5, innerRadius: 0.4, ...look, ...linesOf(strokesOf(l), "round") } });
      else ref = make("node.create", { type: "vector", x, y, ...(parent ? { parent } : {}), points: shapePoints(l.shape, l.w, l.h), closed: true, props: { ...look, ...linesOf(strokesOf(l), "round") } });
      moreFills(ref, fills, l.w, l.h);
    } else if (l.box) {
      if (l.component !== undefined || l.instance) note("component");
      const a = l.layout;
      const laid: Props = a
        ? // (the engine would count the box's own line as padding: ours never does)
          { layout: a.dir === "row" ? "horizontal" : "vertical", strokesIncluded: false, gap: a.gap ?? 0, padding: padOf(a), mainAlign: a.between ? "spaceBetween" : ALIGN[a.align ?? "start"], crossAlign: ALIGN[a.cross ?? "start"], ...(a.wrap ? { wrap: true, crossGap: a.lineGap ?? a.gap ?? 0 } : {}) }
        : {};
      const fills = fillsOf(l);
      ref = make("node.create", { type: "frame", ...at, props: { fills: firstFills(fills, l.w, l.h), clip: !!l.clip, ...cornersOf(l), ...linesOf(strokesOf(l), "miter", { box: true }), ...laid, ...common, ...turned } });
      moreFills(ref, fills, l.w, l.h);
      layersOf(l.layers, ref, 0, 0, !!a);
      // it hugs its layers once they are in it: asked while it is empty it would shrink to its padding
      if (a) set(ref, { ...(l.sizing?.w === "hug" ? { sizingH: "hug" } : {}), ...(l.sizing?.h === "hug" ? { sizingV: "hug" } : {}) });
    } else {
      const made = groupOf(l, parent, x, y, flow);
      if (!made) return null;
      ref = made;
      finish(l.boolean ? { fills: firstFills(fillsOf(l), l.w, l.h), ...linesOf(strokesOf(l), "miter") } : {});
      if (l.boolean) moreFills(ref, fillsOf(l), l.w, l.h);
    }
    if (mirrored) run(l.flipX ? "object.flipH" : "object.flipV", { ids: [ref] });
    return ref;
  }

  /** A plain group or a boolean one: its layers made where they lie in the frame, then gathered. In an auto layout box they are made on the page and the group moved in whole, or each would take a place of its own in the flow first. */
  function groupOf(l: GroupLayer, parent: Ref | undefined, x: number, y: number, flow: boolean): Ref | null {
    if (l.component !== undefined || l.instance) note("component");
    const inner = layersOf(l.layers, flow ? undefined : parent, x, y, false);
    if (!inner.length) return note("empty"), null;
    const ref = make(l.boolean ? `bool.${l.boolean}` : "object.group", { ids: inner });
    if (flow && parent) run("node.reparent", { ids: [ref], parent });
    return ref;
  }

  /**
   * A container's layers made in their order (a later one lies over an earlier one). Our mask cuts the layers above it
   * up to the next mask, the engine's every layer above it in its container: so a mask with another after it is put
   * in a group of its own with what it cuts.
   */
  function layersOf(list: readonly Layer[], parent: Ref | undefined, ox: number, oy: number, flow: boolean): Ref[] {
    const out: Ref[] = [];
    let cut: Ref[] | null = null;
    for (const l of list) {
      if (l.mask && cut) {
        out.push(make("object.group", { ids: cut }));
        cut = null;
      }
      const ref = layerOf(l, parent, ox, oy, flow);
      if (!ref) continue;
      if (l.mask) cut = [ref];
      else (cut ?? out).push(ref);
    }
    return [...out, ...(cut ?? [])];
  }

  design.pages.forEach((p, k) => {
    if (p.loose) return void layersOf(p.layers, undefined, p.x ?? 0, p.y ?? 0, false);
    const [w, h] = [p.w ?? design.width, p.h ?? design.height];
    const fills = fillsOf(p);
    note("block", Number(!!p.block));
    note("safe", p.safe?.length ?? 0);
    note("look", Number(!!p.vignette));
    note("close", Number(!!p.grain));
    const grids = (p.grids ?? []).map((g) => ({ kind: g.kind, color: g.color, ...(g.hidden ? { visible: false } : {}), ...(g.kind === "grid" ? { size: Math.max(1, g.size ?? 10) } : { count: Math.max(1, g.count ?? 1), gutter: g.gutter ?? 0, offset: g.margin ?? 0 }) }));
    const frame = make("node.create", {
      type: "frame",
      name: pageName(p, k),
      // (a design saved before frames had a place: in a row, as the server lays them)
      x: p.x ?? k * (design.width + DESIGN_GAP),
      y: p.y ?? 0,
      width: w,
      height: h,
      props: { fills: firstFills(fills, w, h), clip: p.clip !== false, ...linesOf(strokesOf(p), "miter", { box: true }), ...(p.grain ? { effects: [grainOf(p.grain / 430, 2)] } : {}), ...(grids.length ? { grids } : {}) },
    });
    moreFills(frame, fills, w, h);
    layersOf(p.layers, frame, 0, 0, false);
    for (const g of p.guides ?? []) run("guide.add", { vertical: g.axis === "x", offset: g.at, frame });
  });
  const styles = design.styles ?? {};
  note("style", Object.keys(styles.colors ?? {}).length + Object.keys(styles.text ?? {}).length + Object.keys(styles.effects ?? {}).length);
  // (each new layer was picked as it was made)
  run("select.none", {});

  return { steps, pictures: [...pictures], notes: [...counts].map(([kind, n]) => `${n} ${NOTES[kind][n === 1 ? 0 : 1]} ${NOTES[kind][2]}`) };
}
