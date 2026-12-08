import type { DesignPage, DesignShape, Effect, GroupLayer, ImageLayer, Layer, Radius, ShapeLayer, TextLayer } from "@contracts/design";
import { faceOf } from "./fonts";
import { fillsOf, strokesOf } from "./paint";
import { castFills, eachStroke, fillWith, strokeWith } from "./paint-draw";
import { onPath, tracePath } from "./path";
import { addNoise, effectsOf, fullAlpha, innerShadow, progressiveBlur, reachOf, spreadAlpha, worksPixels } from "./effects";
import { blurPixels, retouch, retouches } from "./retouch";
import { balancedWidth, casedText, fitScale, graphemes, graphemeSpans, hasJoiningOrRtl, pieceFont, setRuns, usesRuns, type RunLine } from "./runs";
import { paintedBox } from "./hands";
import { boundsOf, everyLayer, into, isGroup, masksOf } from "./tree";
import { areaOf, combine, masked, maskedEach, newCanvas, type Area } from "./compose";

/**
 * Draws a design's page (contracts/design.ts) on a 2D canvas, in the design's own pixels. The editor's stage and the
 * PNG that is saved are drawn by this one function, so what is saved is what was seen.
 */

/** The CSS font of a text layer at its size: its font's face nearest its weight (src/lib/design/fonts.ts faceOf). */
// a sign the face does not have (an arrow, in most of the serifs) is drawn in Inter, which every machine has from the
// app, and not in whatever face that machine falls back to: the same on the person's canvas and in an AI's picture
export const fontOf = (l: Pick<TextLayer, "font" | "size" | "weight">, scale = 1): string => {
  const f = faceOf(l.font, l.weight);
  return `${f.css} ${l.size * scale}px "${f.family}", "Inter"`;
};
export const lineHeightOf = (l: Pick<TextLayer, "size" | "lineHeight">): number => l.size * (l.lineHeight ?? 1.15);
export const shownText = (l: Pick<TextLayer, "text" | "upper" | "case">): string => casedText(l);

/**
 * The lines a text makes inside `width`: its own line breaks are kept, and a line too long is broken between words
 * (a single word wider than the box stays whole, on a line of its own). `measure` gives a string's width.
 */
export function wrapLines(text: string, width: number, measure: (s: string) => number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/[ \t]+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (line && measure(next) > width) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

/** A drawing's markup as a picture's address. An SVG shown as a picture runs nothing and loads nothing. */
export const drawingUrl = (svg: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
/** What a layer needs loaded before it can be drawn: a picture's id, or a drawing's own markup. */
export const sourceOf = (l: Layer): string | null => (l.type === "image" ? l.picture : l.type === "drawing" ? l.svg : null);

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type Loaded = Map<string, CanvasImageSource & { width: number; height: number }>;

/** A corner's radius, held to half the box: the top left, top right, bottom right and bottom left. */
export const cornersOf = (r: Radius | undefined, w: number, h: number): [number, number, number, number] =>
  (typeof r === "object" ? r : [r ?? 0, r ?? 0, r ?? 0, r ?? 0]).map((n) => Math.max(0, Math.min(n, w / 2, h / 2))) as [number, number, number, number];

/**
 * A box with rounded corners, added to the path under way (the caller begins it). `smooth` (0 to 1): each corner's
 * curve starts further along the sides and bends in gently, so the corner runs into the side with no visible seam.
 */
function roundedRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: Radius | undefined, smooth = 0) {
  const [tl, tr, br, bl] = cornersOf(r, w, h);
  if (smooth > 0) {
    const s = Math.min(1, smooth);
    // each corner: its point, the way the side runs into it, the way the next side runs out of it
    const corners: [number, number, number, number, number, number, number][] = [
      [x + w, y, 1, 0, 0, 1, tr],
      [x + w, y + h, 0, 1, -1, 0, br],
      [x, y + h, -1, 0, 0, -1, bl],
      [x, y, 0, -1, 1, 0, tl],
    ];
    const reach = (n: number) => Math.min(n * (1 + s), w / 2, h / 2);
    // 0.4477 puts the handles where a quarter circle has them; smoother corners draw them in towards the corner
    const q = 0.4477 * (1 - 0.6 * s);
    ctx.moveTo(x + reach(tl), y);
    for (const [px, py, ix, iy, ox, oy, n] of corners) {
      const e = reach(n);
      ctx.lineTo(px - ix * e, py - iy * e);
      ctx.bezierCurveTo(px - ix * e * q, py - iy * e * q, px + ox * e * q, py + oy * e * q, px + ox * e, py + oy * e);
    }
    return void ctx.closePath();
  }
  ctx.moveTo(x + tl, y);
  ctx.arcTo(x + w, y, x + w, y + h, tr);
  ctx.arcTo(x + w, y + h, x, y + h, br);
  ctx.arcTo(x, y + h, x, y, bl);
  ctx.arcTo(x, y, x + w, y, tl);
  ctx.closePath();
}

/** A shape's outline in its own box, added to the path under way. */
function shapePath(ctx: Ctx, l: ShapeLayer) {
  if (l.shape === "ellipse") {
    // begun where the ellipse starts, so no line is drawn to it from whatever the path held before
    ctx.moveTo(l.w, l.h / 2);
    ctx.ellipse(l.w / 2, l.h / 2, l.w / 2, l.h / 2, 0, 0, Math.PI * 2);
    ctx.closePath();
  } else if (l.shape === "rect") roundedRect(ctx, 0, 0, l.w, l.h, l.radius, l.smooth);
  else {
    shapePoints(l.shape, l.w, l.h).forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
  }
}

/** The corners of a shape that is made of straight sides, in its w × h box: a triangle pointing up, a five-pointed star, an arrow pointing right. */
export function shapePoints(shape: Exclude<DesignShape, "rect" | "ellipse">, w: number, h: number): [number, number][] {
  if (shape === "triangle") return [[w / 2, 0], [w, h], [0, h]];
  if (shape === "arrow") {
    // the head is as long as the box is high, and never more than half the arrow
    const neck = w - Math.min(w / 2, h);
    return [[0, h * 0.3], [neck, h * 0.3], [neck, 0], [w, h / 2], [neck, h], [neck, h * 0.7], [0, h * 0.7]];
  }
  return Array.from({ length: 10 }, (_, k): [number, number] => {
    const a = -Math.PI / 2 + (k * Math.PI) / 5;
    const r = k % 2 ? 0.4 : 1;
    return [w / 2 + (Math.cos(a) * r * w) / 2, h / 2 + (Math.sin(a) * r * h) / 2];
  });
}

/**
 * How wide a line of a text is drawn. With letter spacing each letter is measured and drawn by itself, the spacing
 * between them (a browser's own letter spacing on a canvas is not in every browser), so the stage, the saved PNG and
 * the picture an AI is shown all break their lines at the same words.
 */
export function textWidth(l: Pick<TextLayer, "spacing">, s: string, measure: (s: string) => number): number {
  if (!l.spacing || hasJoiningOrRtl(s)) return measure(s);
  const letters = graphemes(s);
  return letters.reduce((n, ch) => n + measure(ch), 0) + l.spacing * Math.max(0, letters.length - 1);
}

/**
 * How a text is set in its box: the size it is drawn at and its lines. The size is its own, or (when it shrinks to
 * fit) the largest up to its own at which every line fits the box's width and all of them its height, never under
 * the smallest (runs.ts fitScale). Balanced, each paragraph's lines are broken at the narrowest width that takes it no more lines, so they
 * come out about as long as each other. `base` gives a string's width at the layer's own size: a width at another size is that in
 * proportion, so nothing is measured twice.
 */
export function setText(l: Pick<TextLayer, "text" | "upper" | "case" | "size" | "lineHeight" | "spacing" | "w" | "h" | "fit" | "balance" | "lines">, base: (s: string) => number): { size: number; lines: string[] } {
  const text = shownText(l);
  const widthAt = (k: number) => (s: string) => textWidth(l, s, (t) => base(t) * k);
  const linesAt = (k: number, width = l.w) => wrapLines(text, width, widthAt(k));
  const fits = (k: number) => {
    const lines = linesAt(k);
    return lines.length * lineHeightOf(l) * k <= l.h + 0.5 && lines.every((line) => widthAt(k)(line) <= l.w + 0.5) && (!l.lines || lines.length <= l.lines);
  };
  // shrunk to fit (runs.ts fitScale); held to a number of lines, no word alone on a paragraph's last line
  const k = fitScale(l, fits, (s) => orphaned(linesAt(s), text));
  // evened out a paragraph at a time: each of the text's own lines keeps its break, and is broken further (when it is
  // too long) at the narrowest width that takes it no more lines
  const lines = !l.balance
    ? linesAt(k)
    : text.split("\n").flatMap((para) => {
        const wrap = (width: number) => wrapLines(para, width, widthAt(k));
        const own = wrap(l.w);
        return own.length < 2 ? own : wrap(balancedWidth(l.w, own.length, (width) => wrap(width).length));
      });
  return { size: Math.round(l.size * k * 100) / 100, lines: l.lines ? keepLastTwo(lines, text, (s) => widthAt(k)(s) <= l.w + 0.5) : lines };
}

/** The line indexes that end a paragraph of `text` (its own line breaks), for `lines` wrapped from it. */
function paragraphEnds(lines: readonly string[], text: string): number[] {
  const ends: number[] = [];
  let at = -1;
  for (const para of text.split("\n")) {
    // a paragraph takes as many lines as its words fill: count them off by words
    let left = para.split(/[ \t]+/).filter(Boolean).length;
    do left -= lines[++at]?.split(" ").filter(Boolean).length ?? left;
    while (left > 0 && at < lines.length - 1);
    ends.push(at);
  }
  return ends;
}

/** Whether a paragraph broken over two lines or more ends on a line of one word. A one-word paragraph is no orphan. */
export function orphaned(lines: readonly string[], text: string): boolean {
  let start = 0;
  return paragraphEnds(lines, text).some((end) => {
    const lone = end > start && lines[end]!.trim().split(" ").length === 1;
    start = end + 1;
    return lone;
  });
}

/** A paragraph's last word that stands alone gets the word before it as company, when the two fit the width together. */
function keepLastTwo(lines: string[], text: string, fits: (s: string) => boolean): string[] {
  const out = [...lines];
  let start = 0;
  for (const end of paragraphEnds(out, text)) {
    const before = out[end - 1]?.split(" ");
    if (end > start && out[end]!.trim().split(" ").length === 1 && before && before.length > 1 && fits(`${before.at(-1)} ${out[end]}`)) {
      out[end] = `${before.pop()} ${out[end]}`;
      out[end - 1] = before.join(" ");
    }
    start = end + 1;
  }
  return out;
}

/**
 * `setText`, kept a layer: a layer is drawn many times as it is (every redraw of the canvas while it is dragged
 * about), and working out its size and lines again each time is most of what drawing words costs. What was worked
 * out is used again while the layer is the same one and its words are as wide as they were then: a font that
 * arrived since changes that width, and the layer is set again.
 */
const setOnce = new WeakMap<object, { wide: number; set: { size: number; lines: string[] } }>();
export function setTextOnce(l: TextLayer, base: (s: string) => number): { size: number; lines: string[] } {
  const wide = base(shownText(l));
  const had = setOnce.get(l);
  if (had?.wide === wide) return had.set;
  const set = setText(l, base);
  setOnce.set(l, { wide, set });
  return set;
}

/** A string's width in a font, measured on a canvas kept for it (a browser's own; for where no drawing is under way, like the box words are typed in). */
let measuring: CanvasRenderingContext2D | null = null;
export function measurer(font: string): (s: string) => number {
  measuring ??= document.createElement("canvas").getContext("2d")!;
  const ctx = measuring;
  return (s) => {
    ctx.font = font;
    return ctx.measureText(s).width;
  };
}

/** A string's width in a CSS font, measured on the browser's kept canvas (measurer): what auto layout sizes words with (layout.ts). */
export const measureWords = (font: string, s: string): number => measurer(font)(s);

/**
 * Where a text's highlighter strokes go, in its box: for each mark, a box on every line its words are on (a phrase
 * that wraps gets one a line, and every place the phrase is in the text gets its own); a mark without words, a box
 * behind each line. `lines` are the lines as they are set, `left` a line's left edge and `width` a string's width as it
 * is drawn. A stroke runs from just over the letters' tops to just under their feet, and a little past the words:
 * `ink` is how far the text's letters reach over and under the line they stand on, as its font draws them (tall
 * capitals reach higher than a round book face, and capitals alone reach nowhere under it), so every stroke of one text
 * is as high as the others. Without it, what most faces come to. A text with runs gives its size, line height and
 * ink a line each (the line's largest letters), and `width` the line and the place in it a string starts at.
 */
export function markBoxes(
  marks: TextLayer["marks"],
  lines: readonly string[],
  size: number | readonly number[],
  lh: number | readonly number[],
  top: number,
  left: (line: string, k: number) => number,
  width: (s: string, k: number, from: number) => number,
  ink?: { up: number; down: number } | readonly { up: number; down: number }[],
): { x: number; y: number; w: number; h: number; color: string }[] {
  const out: { x: number; y: number; w: number; h: number; color: string }[] = [];
  const tops: number[] = [];
  lines.reduce((t, _, k) => (tops.push(t), t + (typeof lh === "number" ? lh : lh[k]!)), top);
  const box = (k: number, from: number, to: number, m: { color: string; low?: true }) => {
    const line = lines[k]!;
    if (to <= from || !line.slice(from, to).trim()) return;
    const sz = typeof size === "number" ? size : size[k]!;
    const high = typeof lh === "number" ? lh : lh[k]!;
    const up = (ink && "up" in ink ? ink : ink?.[k]) ?? { up: sz * 0.72, down: sz * 0.2 };
    const pad = sz * 0.14;
    const over = sz * 0.1;
    // the words' left end is where their last letter ends, less their own width: right with letters spaced apart too,
    // where the width of what stands before them is one space between letters short
    const wide = width(line.slice(from, to), k, from);
    // the line the letters stand on is where drawText puts it: 0.8 of the size under the top of the letters' own room
    const foot = tops[k]! + (high - sz) / 2 + sz * 0.8;
    // low: over the small letters and a little under the line they stand on, the tall letters standing out of it
    const y = m.low ? foot - up.up * 0.72 : foot - up.up - over;
    out.push({ x: left(line, k) + width(line.slice(0, to), k, 0) - wide - pad, y, w: wide + 2 * pad, h: foot + (m.low ? sz * 0.14 : up.down + over) - y, color: m.color });
  };
  // the lines end to end with one space between them: where a phrase is found there (at grapheme boundaries via
  // Intl.Collator, so expansions like Turkish İ and German ß ↔ SS never drift or miss) says which lines it is on
  const starts: number[] = [];
  let all = "";
  for (const line of lines) {
    starts.push(all.length + (all ? 1 : 0));
    all += (all ? " " : "") + line;
  }
  for (const m of marks ?? []) {
    const words = m.words?.replace(/\s+/g, " ").trim();
    if (!words) {
      lines.forEach((line, k) => box(k, 0, line.length, m));
      continue;
    }
    for (const [at, to] of findPhraseRanges(all, words)) {
      // the stroke takes in what closes its last word (a full stop, a comma, a closing quote): cut off before it, it looks torn
      let end = to;
      while (end < all.length && /[.,!?:;…”")\]]/.test(all[end]!)) end++;
      lines.forEach((line, k) => box(k, Math.max(0, at - starts[k]!), Math.min(line.length, end - starts[k]!), m));
    }
  }
  return out;
}

const COLLATOR = new Intl.Collator("und", { sensitivity: "base" });

/** Every non-overlapping UTF-16 range of `needle` inside `all`, matched at grapheme boundaries by primary collation weight. */
function findPhraseRanges(all: string, needle: string): [number, number][] {
  const gs = graphemeSpans(all);
  const nLen = graphemes(needle).length;
  if (!nLen || !gs.length) return [];
  const maxSpan = Math.max(nLen * 3, nLen + 8);
  const out: [number, number][] = [];
  for (let i = 0; i < gs.length; ) {
    const from = gs[i]!.start;
    if (COLLATOR.compare(all.slice(from, gs[i]!.end), "") === 0 || COLLATOR.compare(all.slice(from, gs[i]!.end), needle) > 0) {
      i++;
      continue;
    }
    const limit = Math.min(gs.length, i + maxSpan);
    if (COLLATOR.compare(all.slice(from, gs[limit - 1]!.end), needle) < 0) {
      i++;
      continue;
    }
    let lo = i + 1;
    let hi = limit;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (COLLATOR.compare(all.slice(from, gs[mid - 1]!.end), needle) < 0) lo = mid + 1;
      else hi = mid;
    }
    if (COLLATOR.compare(all.slice(from, gs[lo - 1]!.end), needle) === 0) {
      out.push([from, gs[lo - 1]!.end]);
      i = lo;
    } else i++;
  }
  return out;
}

function drawText(ctx: Ctx, given: TextLayer, cast: boolean, loaded: Loaded) {
  if (usesRuns(given)) return drawRuns(ctx, given, cast, loaded);
  ctx.font = fontOf(given);
  ctx.textBaseline = "alphabetic";
  const set = setTextOnce(given, (s) => ctx.measureText(s).width);
  // from here on the layer at the size it is drawn at
  const l = set.size === given.size ? given : { ...given, size: set.size };
  ctx.font = fontOf(l);
  const measure = (s: string) => ctx.measureText(s).width;
  const lines = set.lines;
  const lh = lineHeightOf(l);
  const top = l.valign === "middle" ? (l.h - lines.length * lh) / 2 : l.valign === "bottom" ? l.h - lines.length * lh : 0;
  // the highlighter's strokes lie under the words, as high as this text's own letters are drawn. They are ink on the
  // ground: flat, with no shadow of their own (`cast`: the pass that draws only the layer's shadow leaves them out)
  const drawn = l.marks?.length && !cast ? lines.map((line) => ctx.measureText(line)) : [];
  const up = Math.max(0, ...drawn.map((m) => m.actualBoundingBoxAscent));
  const down = Math.max(0, ...drawn.map((m) => m.actualBoundingBoxDescent));
  for (const b of markBoxes(cast ? undefined : l.marks, lines, l.size, lh, top, (line) => (l.align === "center" ? (l.w - textWidth(l, line, measure)) / 2 : l.align === "right" ? l.w - textWidth(l, line, measure) : 0), (s) => textWidth(l, s, measure), up > 0 ? { up, down } : undefined)) {
    ctx.beginPath();
    roundedRect(ctx, b.x, b.y, b.w, b.h, l.size * 0.02);
    ctx.fillStyle = b.color;
    ctx.fill();
  }
  const fills = cast ? castFills(fillsOf(l)) : fillsOf(l);
  const strokes = strokesOf(l);
  // a line round the letters lies under their fill, all of it outside them: drawn twice as wide
  const outline = (draw: () => void) =>
    eachStroke(ctx, strokes, (s) => {
      ctx.lineJoin = s.join ?? "round";
      ctx.lineWidth = s.width * 2;
      if (s.dash) ctx.setLineDash(s.dash);
      draw();
    });
  lines.forEach((line, k) => {
    // the letters sit in the middle of their line: the baseline is about 0.8 of the letter height under its top
    const y = top + k * lh + (lh - l.size) / 2 + l.size * 0.8;
    if (!l.spacing || hasJoiningOrRtl(line)) {
      ctx.textAlign = l.align;
      const x = l.align === "center" ? l.w / 2 : l.align === "right" ? l.w : 0;
      outline(() => ctx.strokeText(line, x, y));
      return fillWith(ctx, fills, l.w, l.h, loaded, () => ctx.fillText(line, x, y));
    }
    // grapheme by grapheme from the line's left end: every outline first, so none lies over the letter before it
    ctx.textAlign = "left";
    const wide = textWidth(l, line, measure);
    const left = l.align === "center" ? (l.w - wide) / 2 : l.align === "right" ? l.w - wide : 0;
    const each = (draw: (ch: string, x: number) => void) => {
      let x = left;
      for (const ch of graphemes(line)) {
        draw(ch, x);
        x += measure(ch) + l.spacing!;
      }
    };
    outline(() => each((ch, x) => ctx.strokeText(ch, x, y)));
    fillWith(ctx, fills, l.w, l.h, loaded, () => each((ch, x) => ctx.fillText(ch, x, y)));
  });
}

/**
 * `setRuns`, kept a layer (as `setTextOnce`): used again while the layer is the same one and each of its faces is as
 * wide as it was (a face that arrived since changes that).
 */
const runsOnce = new WeakMap<object, { wide: number; set: ReturnType<typeof setRuns> }>();
export function setRunsOnce(l: TextLayer, measure: (font: string, s: string) => number): ReturnType<typeof setRuns> {
  const wide = fontsOfText(l).reduce((n, f) => n + measure(f, "Hamburg 1"), 0);
  const had = runsOnce.get(l);
  if (had?.wide === wide) return had.set;
  const set = setRuns(l, measure);
  runsOnce.set(l, { wide, set });
  return set;
}

/** Every CSS font a text is drawn in (its own and its runs' faces), at 100px: what must be loaded before it is drawn. */
export function fontsOfText(l: TextLayer): string[] {
  const styles = [l, ...(l.runs ?? [])];
  return [...new Set(styles.map((r) => pieceFont(faceOf(r.font ?? l.font, r.weight ?? l.weight, r.italic ?? l.italic), 100)))];
}

const measureOn = (ctx: Ctx) => (font: string, s: string) => {
  ctx.font = font;
  return ctx.measureText(s).width;
};

/** How a text is set, measured on `ctx`: the size of its own letters, each line's width, and all of them together high. */
export function textBlock(ctx: Ctx, l: TextLayer): { size: number; widths: number[]; tall: number } {
  if (usesRuns(l)) {
    const set = setRuns(l, measureOn(ctx));
    return { size: set.size, widths: set.lines.map((r) => r.width), tall: set.lines.reduce((n, r) => n + r.height, 0) };
  }
  ctx.font = fontOf(l);
  const set = setText(l, (t) => ctx.measureText(t).width);
  const drawn = { ...l, size: set.size };
  ctx.font = fontOf(drawn);
  return { size: set.size, widths: set.lines.map((s) => textWidth(l, s, (t) => ctx.measureText(t).width)), tall: set.lines.length * lineHeightOf(drawn) };
}

/** The size a text's own letters are drawn at (their own, or the one they shrank to), for where no drawing is under way. */
export function textSize(l: TextLayer): number {
  return usesRuns(l) ? setRuns(l, (font, s) => measurer(font)(s)).size : setText(l, measurer(fontOf(l))).size;
}

/** How far an upright face is leaned over when italic is asked for and its family has no italic face: about 12°. */
const SLANT = 0.21;

/**
 * A text with runs (or a slant, lines under or through it, small capitals), drawn piece by piece: each in its own
 * face, size and colour, every piece of a line on one baseline, a line as high as its largest letters. The highlighter
 * strokes lie under the words as in drawText, a line each as high as that line's letters are drawn.
 */
function drawRuns(ctx: Ctx, l: TextLayer, cast: boolean, loaded: Loaded) {
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  const measure = measureOn(ctx);
  const lines: RunLine[] = setRunsOnce(l, measure).lines;
  const tall = lines.reduce((n, r) => n + r.height, 0);
  const top = l.valign === "middle" ? (l.h - tall) / 2 : l.valign === "bottom" ? l.h - tall : 0;
  const lefts = lines.map((r) => (l.align === "center" ? (l.w - r.width) / 2 : l.align === "right" ? l.w - r.width : 0));
  /** The first letters of a piece, as wide as they are drawn. */
  const partWidth = (p: RunLine["pieces"][number], part: string) => {
    const font = pieceFont(p, p.size);
    if (!p.spacing || hasJoiningOrRtl(p.text)) return measure(font, part);
    const each = graphemes(part);
    return each.reduce((n, ch) => n + measure(font, ch), 0) + p.spacing * each.length;
  };
  if (l.marks?.length && !cast) {
    // how far the letters reach over and under the line, for the size they are set at: the most of any line, in proportion to each line's size
    let up = 0;
    let down = 0;
    for (const r of lines)
      for (const p of r.pieces) {
        if (!p.text.trim()) continue;
        ctx.font = pieceFont(p, p.size);
        const m = ctx.measureText(p.text);
        up = Math.max(up, m.actualBoundingBoxAscent / r.size);
        down = Math.max(down, m.actualBoundingBoxDescent / r.size);
      }
    const xAt = (k: number, at: number) => {
      let x = 0;
      let n = 0;
      for (const p of lines[k]!.pieces) {
        if (at >= n + p.text.length) {
          x += p.width;
          n += p.text.length;
          continue;
        }
        return x + partWidth(p, p.text.slice(0, at - n));
      }
      return x;
    };
    const ink = up > 0 ? lines.map((r) => ({ up: up * r.size, down: down * r.size })) : undefined;
    for (const b of markBoxes(l.marks, lines.map((r) => r.text), lines.map((r) => r.size), lines.map((r) => r.height), top, (_, k) => lefts[k]!, (s, k, from) => xAt(k, from + s.length) - xAt(k, from), ink)) {
      ctx.beginPath();
      roundedRect(ctx, b.x, b.y, b.w, b.h, l.size * 0.02);
      ctx.fillStyle = b.color;
      ctx.fill();
    }
  }
  // a piece in a colour of its own is that colour; any other is painted with each of the layer's fills
  const fills = cast ? castFills(fillsOf(l)) : fillsOf(l);
  const strokes = strokesOf(l);
  const paint = (own: string | undefined, draw: () => void) => {
    if (!own) return fillWith(ctx, fills, l.w, l.h, loaded, draw);
    ctx.fillStyle = own;
    draw();
  };
  let y0 = top;
  lines.forEach((r, k) => {
    // every piece on the line's baseline: 0.8 of its largest letters under the top of their room
    const y = y0 + (r.height - r.size) / 2 + r.size * 0.8;
    y0 += r.height;
    const draw = (outline: boolean) => {
      let x = lefts[k]!;
      for (const p of r.pieces) {
        ctx.font = pieceFont(p, p.size);
        const put = (t: string, at: number) => {
          // leaned over about the baseline, so the letters stand where they would upright
          if (p.slant) {
            ctx.save();
            ctx.transform(1, 0, -SLANT, 1, SLANT * y, 0);
          }
          if (outline) ctx.strokeText(t, at, y);
          else ctx.fillText(t, at, y);
          if (p.slant) ctx.restore();
        };
        const at0 = x;
        const piece = () => {
          if (!p.spacing || hasJoiningOrRtl(p.text)) return put(p.text, at0);
          let at = at0;
          for (const ch of graphemes(p.text)) {
            put(ch, at);
            at += measure(pieceFont(p, p.size), ch) + p.spacing;
          }
        };
        if (outline) piece();
        else paint(p.color, piece);
        x += p.width;
      }
    };
    // every line round the letters of the line first, bottom first, so none lies over the letter before it
    eachStroke(ctx, strokes, (s) => {
      ctx.lineJoin = s.join ?? "round";
      ctx.lineWidth = s.width * 2;
      if (s.dash) ctx.setLineDash(s.dash);
      draw(true);
    });
    draw(false);
    // lines under and through the letters, in their colour, as thick as their size asks
    let x = lefts[k]!;
    r.pieces.forEach((p, j) => {
      if (p.underline || p.strike) {
        const thick = Math.max(1, p.size * 0.06);
        const w = p.width - (j === r.pieces.length - 1 && p.spacing && !hasJoiningOrRtl(p.text) ? p.spacing : 0);
        const at = x;
        paint(p.color, () => {
          if (p.underline) ctx.fillRect(at, y + p.size * 0.1, w, thick);
          if (p.strike) ctx.fillRect(at, y - p.size * 0.3 - thick / 2, w, thick);
        });
      }
      x += p.width;
    });
  });
}

/**
 * Things made for a place (a layer of a frame) and kept: the one a place has is given back while its `key` is the
 * same, and made again (from the old one, to use its memory again) when it is not. The ones used longest ago are let
 * go once all of them together are over `room`; the one just asked for always stays.
 */
export function keptOr<T>(kept: Map<string, { key: string; size: number; made: T }>, place: string, key: string, size: number, room: number, make: (old?: T) => T): T {
  const had = kept.get(place);
  kept.delete(place);
  const now = had?.key === key ? had : { key, size, made: make(had?.made) };
  // the newest last: the first is the one used longest ago
  kept.set(place, now);
  let all = 0;
  for (const k of kept.values()) all += k.size;
  for (const [other, k] of kept) {
    if (all <= room || other === place) break;
    kept.delete(other);
    all -= k.size;
  }
  return now.made;
}

type Canvas = HTMLCanvasElement | OffscreenCanvas;
/** The pixels a retouched picture is worked at on the canvas (a saved file is worked at its full size), and the pixels of them kept at once: about 6 MB and 48 MB. */
const LIVE_PIXELS = 1_500_000;
const KEPT_PIXELS = 12_000_000;
const retouched = new WeakMap<Loaded, Map<string, { key: string; size: number; made: Canvas }>>();

/**
 * A picture with its layer's colour changes made (lib/design/retouch.ts), as it lies in the layer's box. Kept one a
 * layer of a frame (`place`) for each set of loaded pictures, and made again only when the layer, the picture or the
 * size it is drawn at changes: a slider dragged about leaves one picture behind, not one for every value it passed.
 */
function retouchedPicture(l: ImageLayer, pic: CanvasImageSource & { width: number; height: number }, loaded: Loaded, zoom: number, place: string, exact: boolean): Canvas {
  // made at the size it is drawn at, in steps (so a zoom that glides does not make it again at every step of the
  // glide), never finer than twice the design's own pixels, and on the canvas never more pixels than LIVE_PIXELS
  let scale = exact ? zoom : Math.min(2, 2 ** (Math.round(Math.log2(Math.max(zoom, 0.02)) * 2) / 2));
  if (!exact && l.w * l.h * scale * scale > LIVE_PIXELS) scale = Math.sqrt(LIVE_PIXELS / (l.w * l.h));
  const w = Math.max(1, Math.round(l.w * scale));
  const h = Math.max(1, Math.round(l.h * scale));
  // the picture itself by its own number: another put under the same id at the same size is retouched again (readyOf)
  const key = JSON.stringify([l.picture, pictureNumber(pic), pic.width, pic.height, w, h, l.fit, l.zoom, l.focus, l.crop, l.adjust, l.duotone, l.vignette, l.grain, l.blur]);
  let mine = retouched.get(loaded);
  if (!mine) retouched.set(loaded, (mine = new Map()));
  return keptOr(mine, place, key, w * h, KEPT_PIXELS, (old) => {
    const canvas = old ?? (typeof OffscreenCanvas === "undefined" ? document.createElement("canvas") : new OffscreenCanvas(w, h));
    // setting the size empties it
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D;
    placePicture(ctx, { ...l, w, h }, pic);
    const pixels = ctx.getImageData(0, 0, w, h);
    retouch(pixels.data, w, h, w / l.w, l);
    ctx.putImageData(pixels, 0, 0);
    return canvas;
  });
}

/** A picture in its layer's box: its cropped part stretched to it, or filling it or fitting in it, bigger by its zoom, with what the box cuts off taken from both sides by where the focus is (0 keeps the picture's left or top edge, 1 its right or bottom). */
function placePicture(ctx: Ctx, l: Pick<ImageLayer, "w" | "h" | "fit" | "zoom" | "focus" | "crop">, pic: { width: number; height: number } & CanvasImageSource) {
  const c = l.crop;
  if (c) return ctx.drawImage(pic, c.x * pic.width, c.y * pic.height, c.w * pic.width, c.h * pic.height, 0, 0, l.w, l.h);
  const k = (l.fit === "cover" ? Math.max(l.w / pic.width, l.h / pic.height) : Math.min(l.w / pic.width, l.h / pic.height)) * (l.zoom ?? 1);
  ctx.drawImage(pic, (l.w - pic.width * k) * (l.focus?.x ?? 0.5), (l.h - pic.height * k) * (l.focus?.y ?? 0.5), pic.width * k, pic.height * k);
}

/** How far off the canvas a layer is drawn to throw its shadow alone back onto it, in canvas pixels. */
const FAR = 30_000;


/** What the page being drawn shows of a container's layers: reference layers only on the designer's canvas, and where a background blur reads (drawPage sets them; drawing is never interrupted). */
const drawing = { designing: false, area: { x: 0, y: 0, w: Infinity, h: Infinity } as Area };

/** The canvas set to draw in a layer's own box: placed, turned and mirrored. */
function place(ctx: Ctx, l: Layer) {
  ctx.translate(l.x + l.w / 2, l.y + l.h / 2);
  if (l.rotate) ctx.rotate((l.rotate * Math.PI) / 180);
  if (l.flipX || l.flipY) ctx.scale(l.flipX ? -1 : 1, l.flipY ? -1 : 1);
  ctx.translate(-l.w / 2, -l.h / 2);
}

/** An area that holds nothing back (finite: its right edge is summed). */
const ANYWHERE: Area = { x: -1e9, y: -1e9, w: 2e9, h: 2e9 };

/** Whether a layer is drawn: not hidden, and a reference one only on the designer's canvas. */
const shown = (k: Layer) => !k.hidden && (drawing.designing || !k.reference);

/** A list's shown layers, bottom first: each alone (`one`), or a shown mask with the layers it cuts (`cut`). A mask cutting nothing is not drawn. */
function runs(layers: readonly Layer[], one: (k: Layer) => void, cut: (mask: Layer, run: Layer[]) => void) {
  let mask: Layer | null = null;
  let run: Layer[] = [];
  const flush = () => (mask && run.length && cut(mask, run), (run = []));
  for (const k of layers) {
    if (k.mask) {
      flush();
      mask = shown(k) ? k : null;
    } else if (shown(k)) {
      if (mask) run.push(k);
      else one(k);
    }
  }
  flush();
}

/** Whether any shown layer in `layers` blends with or blurs what lies beneath it (so drawing them on a blank offscreen sheet would miss the canvas backdrop). */
function needsBackdrop(layers: readonly Layer[]): boolean {
  for (const k of layers) {
    if (!shown(k)) continue;
    if (k.blend || fillsOf(k).some((f) => !f.hidden && !!f.blend) || strokesOf(k).some((s) => !s.hidden && !!s.blend)) return true;
    if (effectsOf(k).some((e) => !e.hidden && e.type === "background-blur" && e.blur > 0)) return true;
    if (isGroup(k) && !k.boolean && (k.opacity ?? 1) >= 1 && !effectsOf(k).some((e) => !e.hidden && e.type === "shadow") && needsBackdrop(k.layers)) return true;
  }
  return false;
}

/**
 * A container's layers (or a frame's), bottom first, but those not shown (hidden; a reference one in a saved picture).
 * A mask is not drawn: the layers above it, up to the next mask, are cut to it (a hidden one masks nothing).
 */
function drawLayers(ctx: Ctx, layers: readonly Layer[], loaded: Loaded, frame: string, exact: boolean, area: Area) {
  const draw = (g: Ctx, k: Layer, a: Area) => drawLayer(g, k, loaded, frame, exact, a);
  runs(layers, (k) => draw(ctx, k, area), (m, run) => {
    const plain = (g: Ctx) => run.forEach((k) => draw(g, k, area));
    const paintMask = (h: Ctx, s: Area) => {
      if (m.mask === "vector") return shapeOf(h, m, loaded, frame, exact);
      const was = drawing.area;
      drawing.area = { ...was, x: was.x - s.x, y: was.y - s.y };
      try {
        draw(h, { ...m, mask: undefined }, drawing.area);
      } finally {
        drawing.area = was;
      }
    };
    if (needsBackdrop(run)) {
      // lay each masked layer straight on ctx one by one so blends and background blurs mix with what lies beneath the mask
      if (!maskedEach(ctx, paintedBox(m), m.mask!, paintMask, run.map((k) => (g) => draw(g, k, area)))) plain(ctx);
      return;
    }
    const cut = (g: Ctx) => {
      // the area being drawn in now: the frame's on the canvas, none in a piece (pieceOf: cut where it is laid)
      const base = drawing.area;
      return masked(g, paintedBox(m), m.mask!, paintMask, (h, s) => {
        const was = drawing.area;
        drawing.area = { ...base, x: base.x - s.x, y: base.y - s.y };
        try {
          for (const k of run) draw(h, k, drawing.area);
        } finally {
          drawing.area = was;
        }
      });
    };
    // no canvas to cut them on (out of memory): drawn whole rather than not at all
    if (!keptPaint(ctx, `${frame}/${m.id}/mask`, [m, run, readyOf(ctx, loaded, [m, ...run])], paintedBox(m), exact, loaded, cut)) plain(ctx);
  });
}

/** What a layer's shape alone covers, solid, as it lies (a combined shape's part, a shape mask): no lines, effects or fade, nor those of a group's layers. */
const SOLID = [{ type: "solid", color: "#000000" }] as const;
function shapeOf(g: Ctx, k: Layer, loaded: Loaded, frame: string, exact: boolean) {
  g.save();
  place(g, k);
  if (isGroup(k) && !k.boolean) {
    // a group: its box's own shape (cutting its layers when it clips) and each of its shown layers' shapes
    if (k.box) {
      g.beginPath();
      roundedRect(g, 0, 0, k.w, k.h, k.radius, k.smooth);
      g.fillStyle = "#000000";
      g.fill();
      if (k.clip) g.clip();
    }
    // a layer a mask in it cuts counts only where the mask is
    runs(k.layers, (c) => shapeOf(g, c, loaded, frame, exact), (m, run) =>
      masked(g, paintedBox(m), "vector", (h) => shapeOf(h, m, loaded, frame, exact), (h) => run.forEach((c) => shapeOf(h, c, loaded, frame, exact))) || run.forEach((c) => shapeOf(g, c, loaded, frame, exact)),
    );
  } else paintLayer(g, { ...k, fills: [...SOLID], strokes: [], effects: [], shadow: undefined, blur: undefined } as Layer, loaded, true, frame, exact);
  g.restore();
}

/** A boolean group: its shown layers' shapes combined (compose.ts), in its own fills and lines. */
function combined(ctx: Ctx, l: GroupLayer, loaded: Loaded, cast: boolean, frame: string, exact: boolean) {
  const parts = l.layers.filter(shown);
  const lines = strokesOf(l).filter((s) => !s.hidden && s.width > 0);
  const reach = Math.max(0, ...lines.map((s) => (s.side === "inside" ? 0 : s.width)));
  // the box, and whatever of its layers' shapes lies past it (words that run over their box, a curve's bulge)
  const b = boundsOf([{ x: 0, y: 0, w: l.w, h: l.h }, ...parts.map(paintedBox)]);
  const box = { x: b.x - reach, y: b.y - reach, w: b.w + 2 * reach, h: b.h + 2 * reach };
  const made = (g: Ctx) =>
    combine(
      g,
      box,
      l.boolean!,
      parts.map((k) => (h: Ctx) => shapeOf(h, k, loaded, frame, exact)),
      (h) => fillWith(h, cast ? castFills(fillsOf(l)) : fillsOf(l), l.w, l.h, loaded, () => h.fillRect(box.x, box.y, box.w, box.h)),
      lines,
      (each) => eachStroke(g, lines, each),
    );
  // no canvas to combine them on (out of memory): its layers drawn as they are rather than nothing
  if (!keptPaint(ctx, `${frame}/${l.id}`, [{ ...l, x: 0, y: 0 }, cast, readyOf(ctx, loaded, parts)], box, exact, loaded, made)) drawLayers(ctx, l.layers, loaded, frame, exact, drawing.area);
}

/** Each loaded picture's own number, so a kept drawing knows which picture it was made from. */
const pictureNumbers = new WeakMap<object, number>();
let picturesNumbered = 0;
const pictureNumber = (pic: object): number => pictureNumbers.get(pic) ?? (pictureNumbers.set(pic, ++picturesNumbered), picturesNumbered);

/** Whether the pictures and fonts of these layers (and of every layer in them) have arrived: a kept drawing of them is made again when one does. */
function readyOf(ctx: Ctx, loaded: Loaded, layers: readonly Layer[]): unknown[] {
  // the picture itself (and its size, which it has once it is there): one put in the place of another under the same id is drawn again
  const size = (id: string) => {
    const pic = loaded.get(id);
    return pic ? `${pictureNumber(pic)}:${pic.width}x${pic.height}` : "";
  };
  return everyLayer(layers).map((k) => [sourceOf(k) ? size(sourceOf(k)!) : "", k.type === "text" ? fontsOfText(k).map((f) => measureOn(ctx)(f, "Hamburg 1")) : "", fillsOf(k).map((p) => (p.type === "image" ? size(p.picture) : ""))]);
}

/** Combined shapes and masked layers kept, a piece a layer of a frame for each set of loaded pictures. */
const sheetsKept = new WeakMap<Loaded, Map<string, { key: string; size: number; made: Piece | null }>>();

/**
 * `paint` (it says whether it could) over `box`, in the units ctx draws in, through a piece kept for `place`: made at
 * the scale ctx draws at, a little finer in steps (a zoom that glides does not make it again at every step), and laid
 * where it goes, so panning and redrawing make nothing again. Painted straight on ctx, cut to what shows, in a saved
 * picture and when it would be too big to keep at that scale (zoomed far in). `key`: all it draws from but its scale.
 */
function keptPaint(ctx: Ctx, place: string, key: unknown[], box: Area, exact: boolean, loaded: Loaded, paint: (g: Ctx) => boolean): boolean {
  const t = ctx.getTransform();
  const scale = 2 ** (Math.ceil(Math.log2(Math.max(Math.hypot(t.a, t.b), 1 / 64)) * 4) / 4);
  const size = Math.ceil(box.w * box.h * scale * scale);
  if (exact || size > WORK_PIXELS) return paint(ctx);
  let mine = sheetsKept.get(loaded);
  if (!mine) sheetsKept.set(loaded, (mine = new Map()));
  const piece = keptOr(mine, place, JSON.stringify([...key, scale, drawing.designing]), size, KEPT_WORK, () => {
    let ok = true;
    const p = pieceOf(box.w, box.h, 0, scale, (g) => {
      g.translate(-box.x, -box.y);
      ok = paint(g);
    });
    return ok ? p : null;
  });
  if (!piece) return paint(ctx);
  ctx.drawImage(piece.canvas as CanvasImageSource, box.x, box.y, box.w, box.h);
  return true;
}

function drawLayer(ctx: Ctx, l: Layer, loaded: Loaded, frame: string, exact: boolean, area: Area) {
  ctx.save();
  place(ctx, l);
  ctx.globalAlpha = l.opacity ?? 1;
  const fx = effectsOf(l).filter((e) => !e.hidden);
  // a shadow is thrown by the layer drawn whole in a box of its own only when it has lines too: its fills and lines cast one
  // shadow together, and a spread grows or shrinks that shape; fills alone already cast one (castFills), and the box would
  // soften a hard shadow when zoomed in
  // a container that fades or blends does so as one: its layers are drawn together first, and laid down at once
  // and throws its shadow once, from all its layers together (each layer's own would darken where they overlap)
  const whole = isGroup(l) && ((l.opacity ?? 1) < 1 || !!l.blend || fx.some((e) => e.type === "shadow"));
  const own = whole || worksPixels(fx) || fx.some((e) => e.type === "shadow" && ((e.spread ?? 0) !== 0 || strokesOf(l).some((st) => !st.hidden))) ? workedLayer(ctx, l, fx, loaded, frame, exact) : null;
  const lay = (g: Ctx, p: Piece) => g.drawImage(p.canvas as CanvasImageSource, -p.m, -p.m, p.bw, p.bh);
  const paint = (g: Ctx, cast: boolean) => (own?.body ? lay(g, own.body) : paintLayer(g, l, loaded, cast, frame, exact));
  for (const e of fx) {
    if (e.type !== "shadow") continue;
    const grown = own?.spread(e.spread ?? 0);
    castShadow(ctx, e, (g) => (grown ? lay(g, grown) : paint(g, true)));
  }
  const glass = fx.find((e): e is Effect & { blur: number } => e.type === "background-blur" && e.blur > 0);
  if (glass) backdrop(ctx, l, glass.blur, (g) => paint(g, true), area);
  if (l.blend) ctx.globalCompositeOperation = l.blend;
  paint(ctx, false);
  ctx.restore();
}

/**
 * A shadow alone: the layer is drawn far off the canvas with its shadow thrown back to where it falls, so the shadow
 * never shows through the layer's own see-through parts. A canvas's shadow is in the canvas's own pixels whatever the
 * drawing is scaled or turned by, so its blur and offset are scaled here by hand (and it falls the same way however
 * the layer is turned).
 */
function castShadow(ctx: Ctx, s: { color: string; opacity: number; blur: number; x: number; y: number }, paint: (g: Ctx) => void) {
  const t = ctx.getTransform();
  const k = Math.hypot(t.a, t.b);
  const c = s.color;
  ctx.save();
  ctx.setTransform(t.a, t.b, t.c, t.d, t.e - FAR, t.f);
  ctx.shadowColor = `rgba(${parseInt(c.slice(1, 3), 16)},${parseInt(c.slice(3, 5), 16)},${parseInt(c.slice(5, 7), 16)},${s.opacity})`;
  ctx.shadowBlur = s.blur * k;
  ctx.shadowOffsetX = s.x * k + FAR;
  ctx.shadowOffsetY = s.y * k;
  paint(ctx);
  ctx.restore();
}

/** The pixels a layer is worked at for its effects on the canvas (a blur has nothing fine in it) and in a saved file, and the worked layers kept. */
const WORK_PIXELS = 3_000_000;
const EXACT_WORK_PIXELS = 24_000_000;
const KEPT_WORK = 16_000_000;

/** A layer worked in a box of its own: its canvas, the room round its box (`m`, design pixels) and the box's size with that room. */
type Piece = { canvas: Canvas; m: number; bw: number; bh: number };
type Worked = { body: Piece | null; spread: (n: number) => Piece | null };
const workedKept = new WeakMap<Loaded, Map<string, { key: string; size: number; made: Worked }>>();

/** A w × h box (with `m` design pixels of room round it) drawn at `scale` by `draw`, its pixels then changed by `work`. Null when no canvas can be made. */
function pieceOf(w: number, h: number, m: number, scale: number, draw: (g: Ctx) => void, work?: (px: Uint8ClampedArray, w: number, h: number) => void): Piece | null {
  const bw = w + 2 * m;
  const bh = h + 2 * m;
  const pw = Math.max(1, Math.ceil(bw * scale));
  const ph = Math.max(1, Math.ceil(bh * scale));
  const canvas = newCanvas(pw, ph);
  const g = canvas?.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
  if (!canvas || !g) return null;
  g.setTransform(scale, 0, 0, scale, m * scale, m * scale);
  // the frame's area is in the canvas's pixels, not the piece's: in a piece nothing is held back (it is cut where it is laid)
  const was = drawing.area;
  drawing.area = ANYWHERE;
  try {
    draw(g);
  } finally {
    drawing.area = was;
  }
  // nothing to work (a shadow with no spread): its pixels are not read back
  if (!work) return { canvas, m, bw, bh };
  const pixels = g.getImageData(0, 0, pw, ph);
  work(pixels.data, pw, ph);
  g.putImageData(pixels, 0, 0);
  return { canvas, m, bw, bh };
}

/**
 * How far past its box a layer may be drawn, in design pixels: its lines (outside the edge, a sharp corner's point, an
 * arrow's head) and, for a text, words that run over the box and letters that reach past their line.
 */
function inkOf(ctx: Ctx, l: Layer): number {
  if (isGroup(l)) {
    // a container's layers, and its own lines, past its box (none past the edge that cuts them)
    const own = Math.max(0, ...strokesOf(l).filter((s) => !s.hidden).map((s) => Math.max(s.width * 1.5, ...(s.sides ?? [0]))));
    const inner = l.layers.filter((k) => !k.hidden);
    if ((l.box && l.clip) || !inner.length) return own;
    const b = boundsOf(inner.map(paintedBox));
    return Math.max(own, -b.x, -b.y, b.x + b.w - l.w, b.y + b.h - l.h);
  }
  // a line reaches its width past the edge at most (outside, or round letters), half again at a square corner; a
  // corner set to a point reaches up to the canvas's miter limit (10) times half its width
  const lines = Math.max(0, ...strokesOf(l).filter((s) => !s.hidden).map((s) => Math.max(s.width * (s.join === "miter" ? 10 : 1.5), ...(s.sides ?? [0])) + (s.start || s.end ? Math.max(s.width * 4, 8) + s.width : 0)));
  if (l.type !== "text") return lines;
  let wide: number[];
  let tall: number;
  if (usesRuns(l)) {
    const set = setRunsOnce(l, measureOn(ctx));
    wide = set.lines.map((r) => r.width);
    tall = set.lines.reduce((n, r) => n + r.height, 0);
  } else {
    ctx.font = fontOf(l);
    const set = setTextOnce(l, (s) => ctx.measureText(s).width);
    const drawn = { ...l, size: set.size };
    ctx.font = fontOf(drawn);
    wide = set.lines.map((s) => textWidth(drawn, s, (t) => ctx.measureText(t).width));
    tall = set.lines.length * lineHeightOf(drawn);
  }
  return lines + Math.max(0, tall - l.h, ...wide.map((w) => w - l.w)) + l.size * 0.5;
}

/**
 * A layer with the effects that change its own pixels (lib/design/effects.ts): painted into a box of its own with
 * room round it for what its blur spreads, then its inner shadows, its noise and its blurs in that order; and its
 * outline grown by a shadow's spread, made when a shadow asks. Kept one a layer of a frame while it is the same but
 * for its place, drawn at the same scale: dragging it about works nothing again.
 */
function workedLayer(ctx: Ctx, l: Layer, fx: Effect[], loaded: Loaded, frame: string, exact: boolean): Worked {
  const t = ctx.getTransform();
  // room round the box for what its blur spreads and for what is drawn past it (its lines, words that run over)
  const reach = reachOf(fx) + Math.ceil(inkOf(ctx, l));
  const grow = Math.max(0, ...fx.map((e) => (e.type === "shadow" ? (e.spread ?? 0) : 0)));
  const bw = l.w + 2 * (reach + grow);
  const bh = l.h + 2 * (reach + grow);
  const room = exact ? EXACT_WORK_PIXELS : WORK_PIXELS;
  let scale = Math.hypot(t.a, t.b);
  if (bw * bh * scale * scale > room) scale = Math.sqrt(room / (bw * bh));
  // worked again once a picture (or another put in its place) or a font of it, or of a layer in it, arrives (readyOf)
  const key = JSON.stringify([{ ...l, x: 0, y: 0 }, scale, readyOf(ctx, loaded, [l]), drawing.designing]);
  let mine = workedKept.get(loaded);
  if (!mine) workedKept.set(loaded, (mine = new Map()));
  return keptOr(mine, `${frame}/${l.id}`, key, Math.ceil(bw * bh * scale * scale), KEPT_WORK, () => {
    // an inner shadow falls the way a shadow does on the page, however the layer is turned or mirrored
    const a = (-(l.rotate ?? 0) * Math.PI) / 180;
    const inLayer = (x: number, y: number) => [(x * Math.cos(a) - y * Math.sin(a)) * (l.flipX ? -1 : 1), (x * Math.sin(a) + y * Math.cos(a)) * (l.flipY ? -1 : 1)] as const;
    const body = worksPixels(fx) || isGroup(l)
      ? pieceOf(l.w, l.h, reach, scale, (g) => paintLayer(g, l, loaded, false, frame, exact), (px, w, h) => {
          // its pixels a design pixel
          const k = w / (l.w + 2 * reach);
          for (const e of fx) {
            if (e.type !== "inner-shadow") continue;
            const [dx, dy] = inLayer(e.x, e.y);
            innerShadow(px, w, h, { ...e, blur: e.blur * k, spread: (e.spread ?? 0) * k }, dx * k, dy * k);
          }
          for (const e of fx) if (e.type === "noise") addNoise(px, w, h, e.amount, (e.size ?? 1) * k, reach * k, reach * k);
          for (const e of fx) {
            if (e.type === "blur") blurPixels(px, w, h, Math.min(200, e.blur) * k);
            else if (e.type === "progressive-blur") progressiveBlur(px, w, h, { ...e, blur: Math.min(200, e.blur) * k }, { x: reach * k, y: reach * k, w: l.w * k, h: l.h * k });
          }
        })
      : null;
    const spreads = new Map<number, Piece | null>();
    const spread = (n: number) => {
      if (!spreads.has(n))
        spreads.set(n, pieceOf(l.w, l.h, reach + Math.max(0, n), scale, (g) => (body ? g.drawImage(body.canvas as CanvasImageSource, -body.m, -body.m, body.bw, body.bh) : paintLayer(g, l, loaded, true, frame, exact)), n ? (px, w, h) => spreadAlpha(px, w, h, (n * w) / (l.w + 2 * (reach + Math.max(0, n)))) : undefined));
      return spreads.get(n)!;
    };
    return { body, spread };
  });
}

/** The pixels a background blur reads and works at (what it shows has nothing fine in it). */
const GLASS_PIXELS = 400_000;

/**
 * A background blur: what the canvas has under the layer so far (inside the frame's `area`) read small, blurred
 * (retouch.ts blurPixels: a canvas's own blur is missing in some browsers), and laid back only where the layer is.
 * `mask` paints the layer's shape; a see-through fill still blurs all that is under it. Worked at every drawing,
 * since what is under the layer changes with everything under it.
 */
function backdrop(ctx: Ctx, l: Layer, blur: number, mask: (g: Ctx) => void, area: Area) {
  const t = ctx.getTransform();
  const own = areaOf(t, l.w, l.h);
  const x0 = Math.max(own.x, area.x, 0);
  const y0 = Math.max(own.y, area.y, 0);
  const x1 = Math.min(own.x + own.w, area.x + area.w, ctx.canvas.width);
  const y1 = Math.min(own.y + own.h, area.y + area.h, ctx.canvas.height);
  if (x1 <= x0 || y1 <= y0) return;
  const r = Math.min(200, blur) * Math.hypot(t.a, t.b);
  const s = Math.min(1, 8 / Math.max(r, 1), Math.sqrt(GLASS_PIXELS / ((x1 - x0) * (y1 - y0))));
  const w = Math.max(1, Math.ceil((x1 - x0) * s));
  const h = Math.max(1, Math.ceil((y1 - y0) * s));
  const under = newCanvas(w, h);
  const shape = newCanvas(w, h);
  const g = under?.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
  const sg = shape?.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
  if (!under || !g || !sg) return;
  g.drawImage(ctx.canvas as CanvasImageSource, x0, y0, x1 - x0, y1 - y0, 0, 0, w, h);
  const pixels = g.getImageData(0, 0, w, h);
  blurPixels(pixels.data, w, h, r * s);
  sg.setTransform(t.a * s, t.b * s, t.c * s, t.d * s, (t.e - x0) * s, (t.f - y0) * s);
  mask(sg);
  const cut = sg.getImageData(0, 0, w, h).data;
  fullAlpha(cut);
  for (let i = 3; i < cut.length; i += 4) pixels.data[i] = (pixels.data[i]! * cut[i]!) / 255;
  g.putImageData(pixels, 0, 0);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(under as CanvasImageSource, x0, y0, x1 - x0, y1 - y0);
  ctx.restore();
}

/** A square of film grain, the same on every machine and at every drawing: one grey value a grain. */
const GRAIN_SIDE = 128;
let grainTile: Canvas | null | undefined;
function grainOf(): Canvas | null {
  if (grainTile !== undefined) return grainTile;
  const canvas = newCanvas(GRAIN_SIDE, GRAIN_SIDE);
  const g = canvas?.getContext("2d") as CanvasRenderingContext2D | null;
  if (!canvas || !g) return (grainTile = null);
  const pixels = g.createImageData(GRAIN_SIDE, GRAIN_SIDE);
  let seed = 0x2f6e2b1;
  for (let i = 0; i < pixels.data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = seed >>> 24;
    pixels.data[i + 3] = 255;
  }
  g.putImageData(pixels, 0, 0);
  return (grainTile = canvas);
}

/**
 * A frame's finish, over everything on it: its edges darkened or lightened (nothing inside the middle third, all of it
 * at the corners, as a picture's own vignette), and a film grain two design pixels a grain, strongest in the middle
 * greys. Both are drawn, not worked pixel by pixel, so they are the same at every zoom and cost next to nothing.
 */
function finishFrame(ctx: Ctx, page: Pick<DesignPage, "grain" | "vignette">, w: number, h: number): void {
  const edge = Math.min(100, Math.max(-100, page.vignette ?? 0)) / 100;
  if (edge) {
    const far = Math.hypot(w, h) / 2;
    const fade = ctx.createRadialGradient(w / 2, h / 2, far * 0.35, w / 2, h / 2, far);
    const tone = edge > 0 ? "0,0,0" : "255,255,255";
    const most = Math.abs(edge) * 0.85;
    fade.addColorStop(0, `rgba(${tone},0)`);
    fade.addColorStop(0.5, `rgba(${tone},${(most * 0.5).toFixed(3)})`);
    fade.addColorStop(1, `rgba(${tone},${most.toFixed(3)})`);
    ctx.fillStyle = fade;
    ctx.fillRect(0, 0, w, h);
  }
  const grain = Math.min(100, Math.max(0, page.grain ?? 0)) / 100;
  const tile = grain ? grainOf() : null;
  const pattern = tile ? ctx.createPattern(tile as CanvasImageSource, "repeat") : null;
  if (!pattern) return;
  ctx.save();
  ctx.globalCompositeOperation = "overlay";
  ctx.globalAlpha = grain * 0.4;
  // a grain a screen pixel or more across is drawn crisp; smaller (zoomed far out), the grains run together as they would to the eye
  const t = ctx.getTransform();
  ctx.imageSmoothingEnabled = 2 * Math.hypot(t.a, t.b) < 1;
  ctx.scale(2, 2);
  ctx.fillStyle = pattern;
  ctx.fillRect(0, 0, w / 2, h / 2);
  ctx.restore();
}

/** A layer in its own box. `cast`: only what throws its shadow (a picture's whole box, not the picture cut to its corners). */
function paintLayer(ctx: Ctx, l: Layer, loaded: Loaded, cast: boolean, frame: string, exact: boolean) {
  if (l.type === "text") drawText(ctx, l, cast, loaded);
  else if (l.type === "group") {
    if (l.boolean) return combined(ctx, l, loaded, cast, frame, exact);
    const edge = () => roundedRect(ctx, 0, 0, l.w, l.h, l.radius, l.smooth);
    if (l.box) {
      ctx.beginPath();
      edge();
      fillWith(ctx, cast ? castFills(fillsOf(l)) : fillsOf(l), l.w, l.h, loaded, () => ctx.fill());
    }
    ctx.save();
    if (l.box && l.clip) {
      ctx.beginPath();
      edge();
      ctx.clip();
    }
    drawLayers(ctx, l.layers, loaded, frame, exact, drawing.area);
    ctx.restore();
    if (l.box) strokeWith(ctx, strokesOf(l), () => edge(), l.w, l.h, "miter", { box: true });
  } else if (l.type === "shape") {
    ctx.beginPath();
    shapePath(ctx, l);
    fillWith(ctx, cast ? castFills(fillsOf(l)) : fillsOf(l), l.w, l.h, loaded, () => ctx.fill());
    // a rectangle keeps its square corners; a star's or an arrow's points are rounded off, or a wide line would spike far out of them
    strokeWith(ctx, strokesOf(l), () => shapePath(ctx, l), l.w, l.h, l.shape === "rect" || l.shape === "ellipse" ? "miter" : "round", { box: l.shape === "rect" });
  } else if (l.type === "path") {
    const trace = () => tracePath(ctx, l.points, !!l.closed, l.w, l.h);
    ctx.beginPath();
    trace();
    fillWith(ctx, cast ? castFills(fillsOf(l)) : fillsOf(l), l.w, l.h, loaded, () => ctx.fill());
    strokeWith(ctx, strokesOf(l), trace, l.w, l.h, "round", { points: l.points, closed: !!l.closed });
  } else {
    const pic = loaded.get(sourceOf(l)!);
    if (pic && pic.width && pic.height) {
      if (l.type === "image") {
        ctx.beginPath();
        roundedRect(ctx, 0, 0, l.w, l.h, l.radius, l.smooth);
        if (cast) {
          ctx.fillStyle = "#000000";
          return void ctx.fill();
        }
        ctx.save();
        ctx.clip();
        if (retouches(l)) {
          const t = ctx.getTransform();
          ctx.drawImage(retouchedPicture(l, pic, loaded, Math.hypot(t.a, t.b), `${frame}/${l.id}`, exact), 0, 0, l.w, l.h);
        } else placePicture(ctx, l, pic);
        ctx.restore();
        strokeWith(ctx, strokesOf(l), () => roundedRect(ctx, 0, 0, l.w, l.h, l.radius, l.smooth), l.w, l.h, "miter", { box: true });
      } else ctx.drawImage(pic, 0, 0, l.w, l.h);
    } else {
      // not loaded (yet, or gone): its place is shown, so nothing is silently missing from the page
      ctx.fillStyle = "rgba(127,127,127,0.25)";
      ctx.fillRect(0, 0, l.w, l.h);
    }
  }
}

/** `exact`: for a file that is saved (or a picture an AI is shown): a retouched picture is worked at every pixel it is drawn at, where the canvas works at fewer when the picture is big. */
/** `designing`: the designer's canvas, the only place a reference layer is drawn (every picture made of the page leaves it out). */
export function drawPage(ctx: Ctx, page: DesignPage, w: number, h: number, loaded: Loaded, exact = false, designing = false): void {
  // pictures lying loose on the canvas have no ground and no finish of a frame's
  if (!page.loose) fillWith(ctx, fillsOf(page), w, h, loaded, () => ctx.fillRect(0, 0, w, h));
  // the frame's box on the canvas: a background blur reads only what is inside it (on the editor's canvas, what is
  // outside is other frames and the canvas itself)
  const area = page.loose ? { x: 0, y: 0, w: Infinity, h: Infinity } : areaOf(ctx.getTransform(), w, h);
  const was = { ...drawing };
  Object.assign(drawing, { designing, area });
  try {
    drawLayers(ctx, page.layers, loaded, page.id, exact, area);
  } finally {
    Object.assign(drawing, was);
  }
  if (!page.loose) {
    strokeWith(ctx, strokesOf(page), () => ctx.rect(0, 0, w, h), w, h, "miter", { box: true });
    finishFrame(ctx, page, w, h);
  }
}

/** A point of the page in a layer's own box (its rotation taken out): inside when 0..w and 0..h. */
export function inLayer(l: Layer, px: number, py: number): { x: number; y: number; inside: boolean } {
  const a = (-(l.rotate ?? 0) * Math.PI) / 180;
  const dx = px - (l.x + l.w / 2);
  const dy = py - (l.y + l.h / 2);
  const x = dx * Math.cos(a) - dy * Math.sin(a) + l.w / 2;
  const y = dx * Math.sin(a) + dy * Math.cos(a) + l.h / 2;
  return { x, y, inside: x >= 0 && x <= l.w && y >= 0 && y <= l.h };
}

/** The topmost layer under a point of the page that a press can pick (a hidden or locked one lets it through), or null. */
export const layerAt = (page: Pick<DesignPage, "layers"> & { boolean?: unknown }, px: number, py: number, near = 8): Layer | null => {
  // a boolean group's layers (double-clicked into) are picked whole, each its own shape
  const cut = masksOf(page.layers, !!page.boolean);
  return [...page.layers].reverse().find((l) => !l.hidden && !l.locked && hits(l, px, py, near) && seen(cut, l, px, py, near)) ?? null;
};
/** Whether a point is where a layer is seen: one a mask cuts, only where the mask is too. */
const seen = (cut: ReadonlyMap<string, Layer>, l: Layer, px: number, py: number, near: number) => !cut.has(l.id) || hits(cut.get(l.id)!, px, py, near);

/**
 * Whether a point (in the pixels a layer lies in) is in a combined shape's part as it is drawn there: an ellipse, a
 * triangle, a star or an arrow by its outline, a path by its fill, a group by its layers' (and a box's own box, which
 * cuts them when it clips); a rectangle, words, a picture or a drawing by their box.
 */
function inShape(k: Layer, px: number, py: number, near: number): boolean {
  if (isGroup(k) && !k.boolean) {
    const inBox = inLayer(k, px, py).inside;
    if (k.box && (inBox || k.clip)) return inBox;
    // its layers' shapes, each a mask cuts only where the mask is (a mask itself is not drawn)
    const p = into(k, { x: px, y: py });
    const cut = masksOf(k.layers);
    return k.layers.some((c) => !c.hidden && !c.mask && inShape(c, p.x, p.y, near) && (!cut.has(c.id) || inShape(cut.get(c.id)!, p.x, p.y, near)));
  }
  // a path's fill, filled as its shape is drawn (closed), never its line: a part's lines are not drawn
  if (k.type === "path") return onPath({ ...k, fill: "#000000", strokes: [], stroke: undefined }, px, py, 0);
  if (k.type !== "shape" || k.shape === "rect") return hits(k, px, py, near);
  const q = inLayer(k, px, py);
  const x = k.flipX ? k.w - q.x : q.x;
  const y = k.flipY ? k.h - q.y : q.y;
  if (k.shape === "ellipse") return ((x - k.w / 2) / (k.w / 2)) ** 2 + ((y - k.h / 2) / (k.h / 2)) ** 2 <= 1;
  // even-odd: in when a ray to the right crosses its outline an odd number of times
  const pts = shapePoints(k.shape, k.w, k.h);
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]!;
    const [xj, yj] = pts[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Whether a point (in the pixels the layer lies in) is on it. A path is under the pointer where its line or its fill is
 * (or within `near` of its line: a few pixels of the screen, whatever the zoom), not anywhere in the box round it. A
 * container is where one of its layers is, and a box anywhere in its box too (nowhere past it when it cuts its layers);
 * a layer a mask cuts only where the mask is too, a boolean group where its shape is (by its layers as they are hit).
 */
export function hits(l: Layer, px: number, py: number, near = 8): boolean {
  if (l.type === "path") return onPath(l, px, py, near);
  if (!isGroup(l)) return inLayer(l, px, py).inside;
  const inBox = inLayer(l, px, py).inside;
  // an instance with nothing to draw (its main is gone) is picked by its box, so it can be found and taken out
  if (l.instance && !l.layers.length) return inBox;
  // as it is drawn: only a box cuts its layers
  if (l.box && l.clip && !inBox) return false;
  const p = into(l, { x: px, y: py });
  if (l.boolean) {
    // where the combined shape is: in any part, in the bottom one and no other, in every part, in an odd number of them
    const on = l.layers.filter((k) => !k.hidden).map((k) => inShape(k, p.x, p.y, near));
    const n = on.filter(Boolean).length;
    return l.boolean === "union" ? n > 0 : l.boolean === "subtract" ? !!on[0] && n === 1 : l.boolean === "intersect" ? n > 0 && n === on.length : n % 2 === 1;
  }
  const cut = masksOf(l.layers);
  return (!!l.box && inBox) || l.layers.some((k) => !k.hidden && !k.locked && hits(k, p.x, p.y, near) && seen(cut, k, p.x, p.y, near));
}
