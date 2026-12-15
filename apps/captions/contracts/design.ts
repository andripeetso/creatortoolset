/**
 * Designs: pictures the person's AI designs and the person then changes by hand. A carousel's slides (from a Content
 * Workshop carousel piece), a video's cover, a thumbnail. A design is one canvas of frames, each a picture of its own
 * size made of layers: text, pictures, shapes and drawings, each with a place and a size in its frame's own pixels.
 * It is data, never a program: the AI answers layers, code checks every value (api/designs.ts), the browser draws
 * them (src/lib/design/draw.ts) and saves each frame as a PNG of exactly its size.
 *
 * Contract (api/designs.ts, mounted at /api/designs):
 *   GET    /api/designs?session=&doc=   → DesignSummary[] (mine; narrowed to one Workshop piece when both are given)
 *   POST   /api/designs                 NewDesign → Design (a piece's slides, a video's frame, or blank pages)
 *   GET    /api/designs/:id             → Design
 *   PUT    /api/designs/:id             { name?, pages?, styles?, since? } → Design (what the person changed by hand; `styles`: the design's styles as the window has them, checked, and put on its layers). `since`: the updatedAt this window last knew; the design changed after it → 409 { error, design } and nothing is written
 *   DELETE /api/designs/:id
 *   GET    /api/designs/:id/pages       ?look=<name> → what an AI designs from: the fonts, pictures, looks' briefs (one look's pictures when named), each frame with its id, size, words and layers, and how frames and changes are written
 *   POST   /api/designs/:id/pages       { frames?: [{ id? | as?, name?, x?, y?, w?, h?, background?, layers }], changes?: [{ frame, layer?, set? | remove? | order? | add? + as? }] } → DesignAnswer & { touched: frame ids, wrote, named: { name: id } } (an AI's work: whole frames replaced or added, or single layers changed; checked as above; each note led by where it was given, "changes[2]"; a later change names a new frame or layer by its "as")
 *   GET    /api/designs/:id/look        ?frames=<id>,<id>&width=<px> → { pictures: [{ page, jpeg (base64), spills, width? }], why? }. Optional width downsizes saved native frames or page previews
 *   POST   /api/designs/:id/pictures    { name, type, data (base64), id? } → { id, updatedAt, was }   (JPEG, PNG or WebP; `id`: the one the window gave it, so it is shown before it is here; `was`: the design's updatedAt before it); or { version, t }: that moment of a library video, copied in
 *   POST   /api/designs/:id/pictures/:pid/cutout   → { id }: that picture with its background taken away, as a new picture of the design (cut by a Mac of the person's own)
 *   POST   /api/designs/:id/pictures/:pid/split    → SplitAnswer: that picture split into its words, its pieces and what is behind them (by a Mac of the person's own)
 *   GET    /api/designs/:id/pictures/:pid
 * A picture layer names a picture in the design's own folder by its id, never an address: a video's frame and anything
 * else from the library is copied in, so a design keeps what it shows.
 */

/** The picture sizes a design can have, in pixels. `kind` is what it is for. */
export const DESIGN_FORMATS = [
  { id: "portrait", kind: "carousel", name: "Portrait 4:5", w: 1080, h: 1350 },
  { id: "tall", kind: "carousel", name: "Tall 3:4", w: 1080, h: 1440 },
  { id: "square", kind: "carousel", name: "Square 1:1", w: 1080, h: 1080 },
  { id: "cover", kind: "cover", name: "Vertical cover 9:16", w: 1080, h: 1920 },
  { id: "thumbnail", kind: "thumbnail", name: "Wide thumbnail 16:9", w: 1280, h: 720 },
  { id: "hd_slide", kind: "slide", name: "Slide / 16:9 HD", w: 1920, h: 1080 },
  { id: "og_card", kind: "card", name: "Open Graph card", w: 1200, h: 630 },
  { id: "linkedin_banner", kind: "banner", name: "LinkedIn banner", w: 1584, h: 396 },
  { id: "ad_rect", kind: "ad", name: "Display / Ad 1200×1200", w: 1200, h: 1200 },
  { id: "a4_doc", kind: "document", name: "A4 document", w: 1240, h: 1754 },
  { id: "custom", kind: "custom", name: "Custom size", w: 1080, h: 1080 },
] as const;
export type DesignFormat = (typeof DESIGN_FORMATS)[number]["id"];
export type DesignKind = (typeof DESIGN_FORMATS)[number]["kind"];
export const formatOf = (id: unknown) => DESIGN_FORMATS.find((f) => f.id === id) ?? null;

/** Pixels between two frames the app places itself (a new design's frames in a row, a new frame beside the last). */
export const DESIGN_GAP = 120;

/** What a picture layer can change about its picture's colours, each from -100 to 100 (absent = 0). */
export const DESIGN_ADJUST = ["exposure", "contrast", "highlights", "shadows", "warmth", "tint", "saturation"] as const;
export type DesignAdjust = (typeof DESIGN_ADJUST)[number];

export const DESIGN_LIMITS = { nativeBytes: 200_000_000, videoBytes: 1_000_000_000, styles: 60, designs: 300, pages: 20, loose: 200, frameMin: 16, frameMax: 4096, canvas: 100_000, layers: 40, depth: 4, text: 2000, svg: 20_000, name: 120, layerName: 60, notes: 2000, points: 200, marks: 6, pictures: 60, pictureBytes: 8_000_000, fonts: 40, fontBytes: 16_000_000, paints: 8, stops: 16, components: 60, props: 12, overrideBytes: 60_000 } as const;

/** Keep the name within the UTF-16 limit without leaving half a character at the cut. */
export function designName(value: string): string {
  return value.trim().slice(0, DESIGN_LIMITS.name).replace(/[\uD800-\uDFFF]/gu, "").trimEnd();
}


/** The ways a layer can mix with what is under it, beside lying over it. */
export const DESIGN_BLENDS = ["multiply", "screen", "overlay", "darken", "lighten", "soft-light"] as const;
export type DesignBlend = (typeof DESIGN_BLENDS)[number];
/** The shapes. A triangle points up and an arrow to the right: `rotate` turns them. */
export const DESIGN_SHAPES = ["rect", "ellipse", "triangle", "star", "arrow"] as const;
export type DesignShape = (typeof DESIGN_SHAPES)[number];
/** A fill that runs from the layer's (or frame's) own colour to `to`, along `angle` in degrees: 0 is left to right, 90 top to bottom. */
export interface Gradient {
  to: string;
  angle: number;
  /** "radial": from the middle (the own colour) out to the corners (`to`), whatever the angle; absent = along the angle */
  kind?: "radial";
  /** a colour it passes through half-way */
  via?: string;
}
/** How a gradient paint runs: along its angle, from the middle out (a circle reaching the corners), round the middle like a clock hand from its angle, or out from the middle in a diamond reaching the corners. */
export const DESIGN_GRADIENTS = ["linear", "radial", "angular", "diamond"] as const;
/** How a picture paint lies in its layer: filling it (cut at the edges), fitting in it whole, one part of it (`crop`) filling it, or repeated. */
export const DESIGN_PICTURE_MODES = ["fill", "fit", "crop", "tile"] as const;
/** What an open line can end in. */
export const DESIGN_HEADS = ["arrow", "triangle", "circle", "bar"] as const;
export type DesignHead = (typeof DESIGN_HEADS)[number];
/** A colour of a gradient and where along it it lies, 0 (its start) to 1 (its end). */
export interface GradientStop {
  at: number;
  color: string;
}
/** What every paint and every line of a list has: kept but not drawn, how see-through (0 to 1; absent = 1), how it mixes with what is under it. */
export interface PaintLook {
  hidden?: boolean;
  opacity?: number;
  blend?: DesignBlend;
}
/**
 * One fill of a layer's or a frame's list (`fills`, bottom first): a colour ("#rrggbb" or "#rrggbbaa", the last two
 * digits how solid it is), a gradient through any number of colours, or a picture of the design.
 */
export type Paint = PaintLook &
  (
    | { type: "solid"; color: string; /** a colour style of the design (DesignStyles `colors`): its colour is the style's */ colorStyle?: string }
    | { type: "gradient"; /** absent = linear */ kind?: Exclude<(typeof DESIGN_GRADIENTS)[number], "linear">; /** degrees: 0 is left to right, 90 top to bottom (angular: where it starts) */ angle: number; stops: GradientStop[] }
    | {
        type: "image";
        picture: string;
        mode: (typeof DESIGN_PICTURE_MODES)[number];
        /** crop: the part of the picture shown, as fractions of its width and height */
        crop?: { x: number; y: number; w: number; h: number };
        /** tile: one tile's width as a part of the layer's width (absent = 0.25) */
        scale?: number;
      }
  );
/** A line round a shape (one of a list: `strokes`, bottom first). */
export interface Stroke extends PaintLook {
  /** "#rrggbb" or "#rrggbbaa" */
  color: string;
  /** a colour style of the design: its colour is the style's */
  colorStyle?: string;
  width: number;
  /** dashes: how long each is and the gap after it, in pixels; absent = an unbroken line */
  dash?: [number, number];
  /** round ends on the dashes (a dash of 0 with round ends is a dot) */
  round?: boolean;
  /** the side of the shape's edge the line lies on; absent = half on each */
  side?: "inside" | "outside";
  /** a width for each side of a box (a rectangle, a picture, a frame): top, right, bottom, left; 0 leaves a side bare */
  sides?: [number, number, number, number];
  /** its ends (absent: as `round` says) and its corners (absent: as the shape has them) */
  cap?: "butt" | "round" | "square";
  join?: "miter" | "round" | "bevel";
  /** what an open path's line starts and ends in */
  start?: DesignHead;
  end?: DesignHead;
}
/** A corner radius in pixels: one for every corner, or one each for the top left, top right, bottom right and bottom left. */
export type Radius = number | [number, number, number, number];

/** How a layer follows its frame's edges when the frame changes size, side to side and up and down (src/lib/design/resize.ts). */
export const DESIGN_PINS_X = ["left", "right", "both", "center", "scale"] as const;
export const DESIGN_PINS_Y = ["top", "bottom", "both", "center", "scale"] as const;
/**
 * left/top: keeps its distance to that edge; right/bottom: to the other one; both: to both edges, so it stretches;
 * center: keeps its distance to the middle; scale: its place and size keep their share of the frame.
 */
export interface Pin {
  x?: (typeof DESIGN_PINS_X)[number];
  y?: (typeof DESIGN_PINS_Y)[number];
}
/**
 * One of a layer's effects. A shadow falls under it (`spread` grows it, a negative one shrinks it; blur 0 with a spread
 * and an offset is a hard sticker shadow); an inner shadow lies inside its edges. A blur draws the layer soft (edges
 * too); a progressive blur is sharp up to `from` and fully blurred from `to` (parts of the box along `angle`: 90 is top to
 * bottom), its edges kept; a background blur blurs what lies under the layer, inside its shape (frosted glass). Noise is
 * a grain on the layer itself, `amount` 1 to 100, grains `size` pixels across. `hidden`: kept, not drawn.
 */
export type Effect =
  | { type: "shadow" | "inner-shadow"; color: string; opacity: number; blur: number; x: number; y: number; spread?: number; hidden?: true }
  | { type: "blur" | "background-blur"; blur: number; hidden?: true }
  | { type: "progressive-blur"; blur: number; from: number; to: number; angle: number; hidden?: true }
  | { type: "noise"; amount: number; size?: number; hidden?: true };
export const DESIGN_EFFECTS = ["shadow", "inner-shadow", "blur", "progressive-blur", "background-blur", "noise"] as const satisfies readonly Effect["type"][];
export const EFFECTS_MAX = 8;
/** Ready-made sets of effects, each put on a layer in place of its own. */
export const EFFECT_PRESETS: readonly { name: string; effects: Effect[] }[] = [
  { name: "Soft lift", effects: [{ type: "shadow", color: "#000000", opacity: 0.14, blur: 60, x: 0, y: 28, spread: -8 }, { type: "shadow", color: "#000000", opacity: 0.2, blur: 6, x: 0, y: 3 }] },
  { name: "Sticker", effects: [{ type: "shadow", color: "#000000", opacity: 1, blur: 0, x: 10, y: 12, spread: 2 }] },
  { name: "Pressed", effects: [{ type: "inner-shadow", color: "#000000", opacity: 0.35, blur: 14, x: 0, y: 6 }] },
  { name: "Frosted glass", effects: [{ type: "background-blur", blur: 30 }, { type: "noise", amount: 8, size: 2 }] },
  { name: "Fade to blur", effects: [{ type: "progressive-blur", blur: 40, from: 0.45, to: 1, angle: 90 }] },
  { name: "Grain", effects: [{ type: "noise", amount: 25, size: 2 }] },
];

/** A layer's place: its top left corner and size in the design's pixels; `rotate` in degrees about its middle. */
interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rotate?: number;
  /** 0 to 1; absent = 1 */
  opacity?: number;
  /** its effects, bottom first (each drawn where its kind is: shadows under it, the rest on it); given, `shadow` and (but a picture's) `blur` are not read */
  effects?: Effect[];
  /** a soft shadow under the layer: its colour ("#rrggbb"), how strong (0 to 1), its blur and how far it falls, in pixels (read as one shadow effect) */
  shadow?: { color: string; opacity: number; blur: number; x: number; y: number };
  /** how it mixes with what is under it; absent = it lies over it */
  blend?: DesignBlend;
  /** mirrored left to right, top to bottom */
  flipX?: boolean;
  flipY?: boolean;
  /** blurred by this many pixels, 1 to 200: a glow, a haze, something out of focus (absent = sharp) */
  blur?: number;
  /** layers of a frame with the same group are picked and moved as one (a badge and its words) */
  group?: string;
  /** what the layers list calls it; absent = what it is (a text's own words, "Rectangle", "Picture", "Drawing") */
  name?: string;
  /** kept in the design, but not drawn and not in the saved PNG */
  hidden?: boolean;
  /** drawn, but a press on the page goes through it: it is picked in the layers list only */
  locked?: boolean;
  /** something to design over (a video's frame under its titles): drawn while designing, never in a saved picture, a thumbnail or a picture the AI or the video editor is given */
  reference?: true;
  /** how it follows the frame's edges when the frame changes size; absent = it stays where it is on the canvas (a copy in another size places it by its share of the frame) */
  pin?: Pin;
  /**
   * how big it is along each side (src/lib/design/layout.ts); absent = the size it is given (fixed). "hug": as big as
   * what it holds (a text's words; an auto layout box's layers and padding). "fill": a layer of an auto layout box
   * takes the room the box has left along its flow (shared with the others that fill), or the whole line across it
   */
  sizing?: { w?: Sizing; h?: Sizing };
  /** the least and the most it may be, in pixels, however it is sized (a hugging text wider than its most wraps there) */
  min?: { w?: number; h?: number };
  max?: { w?: number; h?: number };
  /** in an auto layout box: kept out of its flow, where it is (it follows the box's edges by its pin) */
  absolute?: true;
  /**
   * it is a mask: not drawn itself, it cuts the layers above it in its container (up to the next mask) to itself. "alpha":
   * they show where it is drawn, as solid as it is; "vector": where its shape is, solid whatever its fills; "luminance":
   * where it is light (white shows them whole, black hides them). A photo shown only inside big letters: the text a mask
   * under the photo, the two in a plain group of their own (in an auto layout box each layer takes a place in the flow)
   */
  mask?: DesignMask;
  /**
   * in a main component (GroupLayer `component`): the component properties this layer shows, by name. `text`: its words
   * are the property's (a text); `visible`: shown when the property is on; `swap`: the component it shows (an instance).
   * An instance's `props` set them; one it leaves out is as the main has it
   */
  bind?: { text?: string; visible?: string; swap?: string };
  /** an effect style of the design (DesignStyles `effects`): its effects are the style's */
  effectStyle?: string;
}
/** What a mask cuts by (Box `mask`). */
export const DESIGN_MASKS = ["alpha", "vector", "luminance"] as const;
export type DesignMask = (typeof DESIGN_MASKS)[number];
/** How a group's layers are combined into one shape (GroupLayer `boolean`), the bottom one first. */
export const DESIGN_BOOLEANS = ["union", "subtract", "intersect", "exclude"] as const;
export type DesignBoolean = (typeof DESIGN_BOOLEANS)[number];

export const DESIGN_SIZINGS = ["hug", "fill"] as const;
export type Sizing = (typeof DESIGN_SIZINGS)[number];
/**
 * A box's auto layout (src/lib/design/layout.ts): its layers one after another, side by side ("row") or one under
 * another ("column"), `gap` pixels apart (below 0 they overlap), inside `pad` (top, right, bottom, left, or one for all).
 * `between`: the room left is spread evenly between them, none at the ends (a box that hugs that way uses `gap`).
 * `align`: where they sit along the flow, `cross` across it. `wrap` (a row or column of a fixed size): a layer that
 * does not fit starts a new line, the lines `lineGap` apart (absent = `gap`). A hidden layer and an absolute one are
 * not in the flow.
 */
export interface AutoLayout {
  dir: "row" | "column";
  gap?: number;
  between?: true;
  pad?: number | [number, number, number, number];
  align?: "start" | "center" | "end";
  cross?: "start" | "center" | "end";
  wrap?: true;
  lineGap?: number;
}
export const DESIGN_FLOW_ALIGNS = ["start", "center", "end"] as const;

/** How a part of a text is set, beside the layer's own: what a run leaves out is the layer's. */
export interface TextStyle {
  font?: string;
  /** 100 to 900; absent = the weight of the font's own face. A weight the family has no face for is drawn in its nearest one */
  weight?: number;
  /** slanted: the family's italic face when it has one, else its upright face leaned over */
  italic?: boolean;
  size?: number;
  /** "#rrggbb" */
  color?: string;
  underline?: boolean;
  /** a line through the letters ("was €49") */
  strike?: boolean;
  spacing?: number;
  /** a colour style of the design: `color` is the style's */
  colorStyle?: string;
  /** a text style of the design (DesignStyles `text`): its font, weight, slant, size and spacing are the style's */
  textStyle?: string;
}
/** A part of a text set its own way: from letter `start` up to (not with) letter `end` of `text`, counted in UTF-16 units as a JavaScript string is. */
export interface TextRun extends TextStyle {
  start: number;
  end: number;
}

/** Optional semantic role for decorative/chrome text layers (handles, slide counters, badges, CTAs, brand marks). */
export const DESIGN_TEXT_ROLES = ["meta", "badge", "counter", "cta", "brand"] as const;
export type DesignTextRole = (typeof DESIGN_TEXT_ROLES)[number];

export interface TextLayer extends Box {
  type: "text";
  text: string;
  /** Optional decorative/chrome role; layers with a chrome role are exempt from slide word-lock stripping. */
  role?: DesignTextRole;
  /** one of the designer's font families (src/lib/design/fonts.ts DESIGN_FONTS) */
  font: string;
  /** font size in pixels */
  size: number;
  /** "#rrggbb" */
  color: string;
  gradient?: Gradient;
  /** its fills, bottom first, in place of `color` and `gradient` (a picture fill shows the picture through the letters) */
  fills?: Paint[];
  /** lines round its letters, bottom first, under their fills, in place of `outline` */
  strokes?: Stroke[];
  /** pixels between the letters, beside the font's own; absent = 0 */
  spacing?: number;
  /** "shrink": `size` is the most, and the words are set at the largest size up to it at which they fit the box */
  fit?: "shrink";
  /** its lines evened out: broken so they are about as long as each other, in no more lines than it takes anyway */
  balance?: boolean;
  /** at most this many lines (1 to 12): set at the largest size up to `size` that keeps to them and fits the box, with no word alone on a paragraph's last line */
  lines?: number;
  align: "left" | "center" | "right";
  /** where the lines sit in the box; absent = top */
  valign?: "top" | "middle" | "bottom";
  /** line height as a multiple of the size; absent = 1.15 */
  lineHeight?: number;
  upper?: boolean;
  /** the letters' case as drawn, the words kept as typed: "small" sets small letters as small capitals; absent = `upper`'s, else as typed */
  case?: "upper" | "lower" | "title" | "small";
  /** the whole text's weight, slant and lines (TextStyle); a run sets its own part apart from these */
  weight?: number;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  /** parts of the text set apart (a word in another colour, size, font or weight), in order, none overlapping */
  runs?: TextRun[];
  /** a colour style of the design: `color` is the style's */
  colorStyle?: string;
  /** a text style of the design: its fields (TEXT_STYLE_FIELDS) are the style's, but those in `styleOwn` (set on this text on top of it) */
  textStyle?: string;
  styleOwn?: TextStyleField[];
  /** a line round each letter (sticker letters): its colour and its width in pixels */
  outline?: { color: string; width: number };
  /**
   * highlighter strokes behind its words: each a phrase of the text (every place it is in, wherever it wraps) and the
   * stroke's colour; one without `words` goes behind every line. `low`: the stroke sits low, over the small letters and a
   * little under the line, the tall letters standing out of it, in place of behind all of them
   */
  marks?: { color: string; words?: string; low?: true }[];
}

export interface ImageLayer extends Box {
  type: "image";
  /** the picture's id in this design's folder */
  picture: string;
  /** cover: fills the box and is cut at its edges; contain: fits inside it whole */
  fit: "cover" | "contain";
  /** how much bigger than it fits (1 to 8); absent = 1 */
  zoom?: number;
  /** which part of the picture stays in the box when it is cut: 0 = its left (top) edge, 1 = its right (bottom); absent = the middle */
  focus?: { x: number; y: number };
  /** the part of the picture shown, as fractions of its width and height, stretched to the box (`fit`, `zoom` and `focus` are then not read): what a crop or a resize that changes its shape leaves */
  crop?: { x: number; y: number; w: number; h: number };
  /** changes to the picture's colours, each -100 to 100 */
  adjust?: Partial<Record<DesignAdjust, number>>;
  /** two colours in place of the picture's own: its darks become `dark`, its lights `light` (black and white for a black and white picture) */
  duotone?: { dark: string; light: string };
  /** darker (above 0) or lighter (below 0) towards the corners of the box: -100 to 100 */
  vignette?: number;
  /** film grain, 0 to 100 */
  grain?: number;
  /** a soft blur, in the design's pixels */
  blur?: number;
  /** the picture this one was cut out of (its background taken away): kept, so the background can be put back */
  uncut?: string;
  radius?: Radius;
  /** corners rounded smoothly into the sides, 0 to 1 (absent = plain round corners) */
  smooth?: number;
  strokes?: Stroke[];
}

export interface ShapeLayer extends Box {
  type: "shape";
  shape: DesignShape;
  fill: string;
  /** a colour style of the design: `fill` is the style's */
  colorStyle?: string;
  gradient?: Gradient;
  radius?: Radius;
  smooth?: number;
  stroke?: Stroke;
  /** its fills and lines, bottom first, in place of `fill`, `gradient` and `stroke` */
  fills?: Paint[];
  strokes?: Stroke[];
}

/** A drawing the AI made: SVG markup with a viewBox and no text, no script, no link and nothing from outside it. */
export interface DrawingLayer extends Box {
  type: "drawing";
  svg: string;
}

/** A point of a path, in parts of its layer's box (0, 0 is the box's top left and 1, 1 its bottom right): where the line passes, and how far from there each of its two handles ends (none: a corner, and a straight line to the next corner). */
export interface PathPoint {
  x: number;
  y: number;
  in?: [number, number];
  out?: [number, number];
}

/** A line drawn with the pen: straight and curved stretches from point to point, open or closed, filled or not. Its points can be moved one by one in the designer. */
export interface PathLayer extends Box {
  type: "path";
  points: PathPoint[];
  /** the last point joined to the first */
  closed?: boolean;
  /** "#rrggbb"; absent = not filled */
  fill?: string;
  /** a colour style of the design: `fill` is the style's */
  colorStyle?: string;
  gradient?: Gradient;
  stroke?: Stroke;
  /** its fills and lines, bottom first, in place of `fill`, `gradient` and `stroke` */
  fills?: Paint[];
  strokes?: Stroke[];
}

/**
 * A layer that holds layers (src/lib/design/tree.ts): a badge, a card, a button made one thing. Its layers lie in its
 * own pixels: their x and y are counted from its top left corner, before its rotation and mirroring, and they turn,
 * mirror, fade and blend with it as one (its opacity is put on them once, as a whole). A plain group (no `box`) is
 * only what holds them: its box is always the box round its layers, and it has no fill, no line and no clip. With
 * `box` it is a box of its own, like a frame: its size is its own (its layers may lie past it), it may have fills,
 * lines, corners and Clip content, and a layer in it follows its edges by its pin when it changes size (a plain
 * group's layers grow and shrink with it). Layer ids are unique in a frame, however deep a layer lies; a frame holds
 * at most DESIGN_LIMITS.layers layers counting every one inside a container, and containers go at most
 * DESIGN_LIMITS.depth deep.
 */
export interface GroupLayer extends Box {
  type: "group";
  /** bottom first, in its own pixels */
  layers: Layer[];
  /** a box of its own (a frame-like container); absent = a plain group, its box the box round its layers */
  box?: true;
  /**
   * a plain group whose layers make one shape, drawn in the group's own fills and lines (the layers' own are not drawn):
   * "union" all of them, "subtract" the bottom one less the others (a ring: a circle less a smaller one), "intersect"
   * where all overlap, "exclude" where an odd number of them are. Its box is the shape's box. Not with `box`
   */
  boolean?: DesignBoolean;
  /** a box's (or a boolean group's) fills and lines, bottom first: a box's fills under its layers, its lines over them */
  fills?: Paint[];
  strokes?: Stroke[];
  radius?: Radius;
  smooth?: number;
  /** a box: its layers are cut at its edges (and its corners) */
  clip?: true;
  /** a box: its layers placed one after another by auto layout, not by their own x and y */
  layout?: AutoLayout;
  /**
   * a main component: made once, placed anywhere in the design as instances that follow it (src/lib/design/components.ts).
   * Its key, unique in the design (what an instance's `of` names); the main lies on the canvas like any group
   */
  component?: string;
  /** a main that is one variant of a set: the set's name, and this variant's value of each of the set's properties ({ State: "Hover" }) */
  set?: string;
  variant?: Record<string, string>;
  /** an instance of a main component: its layers are the main's, with what it changes (DesignInstance) */
  instance?: DesignInstance;
}

/**
 * What an instance is: the main it shows (`of`, a main's `component` key), the values it gives the main's properties
 * (Box `bind`; one it leaves out is as the main has it), and what it changes on the main's layers: by the main's layer id
 * ("" the instance itself), each a set of fields (null: taken away). Where a layer lies and what it is made of always
 * follow the main (contracts' INSTANCE_FIXED); every other field may be changed. The instance's layers are kept as the main
 * makes them: id `<instance id>.<main layer id>`.
 */
export interface DesignInstance {
  of: string;
  props?: Record<string, string | boolean>;
  overrides?: Record<string, Record<string, unknown>>;
}
/** What a layer inside an instance never changes on its own: its place, its size, and what it is made of. */
export const INSTANCE_FIXED: readonly string[] = ["id", "type", "x", "y", "w", "h", "rotate", "flipX", "flipY", "pin", "sizing", "min", "max", "absolute", "layers", "mask", "boolean", "box", "clip", "points", "closed", "layout", "component", "set", "variant", "bind", "group", "locked", "reference"];
/** What an instance takes from its main's own box (beside its layers); the rest of its box (where it lies, its fade) is its own. */
export const INSTANCE_FROM_MAIN: readonly string[] = ["name", "box", "boolean", "fills", "strokes", "radius", "smooth", "clip", "layout", "effects", "effectStyle", "shadow", "blur", "w", "h", "sizing", "min", "max"];

export type Layer = TextLayer | ImageLayer | ShapeLayer | DrawingLayer | PathLayer | GroupLayer;

/**
 * A design's styles (src/lib/design/styles.ts): named colours, text looks and effects, each by an id of its own
 * ("accent"), named for the person ("Accent"). A colour, a text or a run, or a layer's effects may name one
 * (`colorStyle`, `textStyle`, `effectStyle`): its value is then the style's, kept on the layer too, so whatever draws a
 * layer needs nothing of its own, and every change of the design puts the styles' values on the layers that name them.
 * A value changed on such a layer by hand or by an AI leaves the style (a text's own fields stay its own, `styleOwn`);
 * a style deleted leaves its values on the layers that named it.
 */
export interface DesignStyles {
  colors?: Record<string, DesignColorStyle>;
  text?: Record<string, DesignTextStyle>;
  effects?: Record<string, DesignEffectStyle>;
}
export interface DesignColorStyle {
  name: string;
  /** "#rrggbb" or "#rrggbbaa" (a run, a mark and a shadow take its first six digits) */
  color: string;
}
/** The fields a text style sets on a text; one it leaves out is the text's default (no weight: the font's own face). */
export const TEXT_STYLE_FIELDS = ["font", "size", "weight", "italic", "lineHeight", "spacing", "case"] as const;
export type TextStyleField = (typeof TEXT_STYLE_FIELDS)[number];
export interface DesignTextStyle {
  name: string;
  font: string;
  size: number;
  weight?: number;
  italic?: boolean;
  lineHeight?: number;
  spacing?: number;
  case?: TextLayer["case"];
}
export interface DesignEffectStyle {
  name: string;
  effects: Effect[];
}
export type DesignStyleKind = keyof DesignStyles;

/**
 * A ruler guide of a frame: a line across it, `at` pixels from its left edge (axis "x": an up-and-down line) or from
 * its top ("y"), in the frame's own pixels, so it moves with the frame. Layers moved in the frame catch on it. Shown on
 * the canvas only: never drawn in a saved picture.
 */
export interface DesignGuide {
  axis: "x" | "y";
  at: number;
}
/**
 * A layout grid of a frame, shown over it on the canvas and caught on like guides (never in a saved picture).
 * "columns" / "rows": `count` of them across the frame (down it), `margin` pixels kept clear at both ends and `gutter`
 * pixels between them. "grid": square cells of `size` pixels. `color` is what it is shown in, `hidden` hides it.
 */
export interface DesignGrid {
  kind: "columns" | "rows" | "grid";
  count?: number;
  gutter?: number;
  margin?: number;
  size?: number;
  color: string;
  hidden?: boolean;
}
/** How many guides and grids a frame holds. */
export const DESIGN_AIDS = { guides: 40, grids: 6, count: 100 } as const;
/**
 * Where a social app covers or cuts a picture, shown over a frame when it names them in `safe` (never in a saved
 * picture). `crop`: the app shows only the middle at this width : height, cutting the rest off (a taller frame loses
 * its top and bottom, a wider one its sides). `inset`: the parts of the frame its buttons, bars and caption lie over,
 * as fractions of the frame's width (left, right) and height (top, bottom).
 * shortcut: insets follow the published 9:16 guidance (about 14 % top, 35 % bottom on a reel), not a measurement of every phone; re-measure when the apps change their layout.
 */
export const DESIGN_SAFE_PLATFORMS = ["instagram", "youtube", "tiktok", "linkedin", "none"] as const;
export type DesignSafePlatform = (typeof DESIGN_SAFE_PLATFORMS)[number];

export const DESIGN_SAFE = [
  { id: "feed", platform: "instagram", name: "Feed crop 4:5", crop: 4 / 5 },
  { id: "grid", platform: "instagram", name: "Profile grid 3:4", crop: 3 / 4 },
  { id: "reel", platform: "instagram", name: "Reel buttons and caption", inset: { top: 0.14, bottom: 0.35, left: 0.06, right: 0.14 } },
  { id: "story", platform: "instagram", name: "Story bars", inset: { top: 0.14, bottom: 0.2, left: 0.06, right: 0.06 } },
  { id: "youtube_thumb", platform: "youtube", name: "YouTube thumbnail duration badge", inset: { top: 0.04, bottom: 0.14, left: 0.04, right: 0.16 } },
  { id: "youtube_shorts", platform: "youtube", name: "YouTube Shorts controls", inset: { top: 0.12, bottom: 0.28, left: 0.05, right: 0.16 } },
  { id: "tiktok_video", platform: "tiktok", name: "TikTok video controls and caption", inset: { top: 0.12, bottom: 0.32, left: 0.05, right: 0.16 } },
  { id: "linkedin_banner", platform: "linkedin", name: "LinkedIn banner avatar overlap", inset: { top: 0.05, bottom: 0.3, left: 0.24, right: 0.05 } },
  { id: "linkedin_feed", platform: "linkedin", name: "LinkedIn feed crop 1.91:1", crop: 1.91 },
] as const;
export type DesignSafe = (typeof DESIGN_SAFE)[number]["id"];

/** Safe zones for a given platform ("none" returns no overlays). */
export function safeZonesForPlatform(platform: DesignSafePlatform): readonly (typeof DESIGN_SAFE)[number][] {
  if (platform === "none") return [];
  return DESIGN_SAFE.filter((z) => z.platform === platform);
}

/** The part of a reel its buttons and caption leave clear, as fractions of the frame. */
export const REEL_BAND = DESIGN_SAFE[2].inset;

/** A video is vertical (a reel, a story) at 9:16-ish; `w` and `h` as shown, after the clip's turn. 4:5 and square are not. */
export const isVertical = (w: number, h: number) => w > 0 && h / w >= 1.7;

type CaptionBox = { boxX: number; boxY: number; boxW: number; boxH: number };

/** One side of a box (centre `c`, size `size`, in %) moved the least distance into `lo`..`hi`; centred when it is too big. */
const fit = (c: number, size: number, lo: number, hi: number) =>
  size >= hi - lo ? (lo + hi) / 2 : Math.min(Math.max(c, lo + size / 2), hi - size / 2);

const pct = (f: number) => Math.round(f * 1000) / 10;

/**
 * A caption box (centre and size in % of the frame) moved up or down into the reel band on a vertical video; else as
 * it is. Only vertically: centred captions stay centred (a short line rarely reaches the buttons on the right).
 */
export function intoBand<T extends CaptionBox>(s: T, w: number, h: number): T {
  if (!isVertical(w, h)) return s;
  const boxY = fit(s.boxY, s.boxH, pct(REEL_BAND.top), 100 - pct(REEL_BAND.bottom));
  return boxY === s.boxY ? s : { ...s, boxY };
}

/** A style placed by its edge (no box): its margin raised to the reel band on a vertical video. */
export function intoBandMargin(position: "top" | "center" | "bottom", marginVPct: number, w: number, h: number): number {
  if (!isVertical(w, h) || position === "center") return marginVPct;
  return Math.max(marginVPct, pct(position === "top" ? REEL_BAND.top : REEL_BAND.bottom));
}

/**
 * A frame: one picture of the design, with a place and a size of its own on the design's canvas, so a carousel's
 * slides, a cover and a thumbnail can lie side by side in one design. (Called a page where it is a carousel's.)
 */
export interface DesignPage {
  id: string;
  /** what the canvas and the layers list call it; absent = "Frame 3" by its place in the list */
  name?: string;
  /** its top left corner on the canvas and its size, in pixels. The server gives every frame these (a design saved before frames had a place gets them in a row, each the design's size) */
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  /** the Workshop carousel slide (its block's id) this frame draws: its words are that slide's, as the piece has them now */
  block?: string;
  /**
   * not a frame: layers lying on the canvas outside every frame (drawn or dropped on empty canvas, or dragged wholly
   * out of a frame), any kind of layer. Its box is always the box round its layers, it has no background, no name and
   * no export, and it is gone once it has no layer left
   */
  loose?: true;
  /** false: the parts of its layers outside the frame show on the canvas (never in its PNG); absent = they are hidden */
  clip?: false;
  /** "#rrggbb" */
  background: string;
  /** a colour style of the design: `background` is the style's */
  colorStyle?: string;
  gradient?: Gradient;
  /** its fills, bottom first, in place of `background` and `gradient`. None (`[]`): the frame is see-through, a checkerboard while designing, see-through in a PNG and white in a JPG */
  fills?: Paint[];
  /** lines round its edge, over everything on it */
  strokes?: Stroke[];
  /** the frame's finish, over everything on it: a film grain, 1 to 100 (absent = none) */
  grain?: number;
  /** and its edges darkened (1 to 100) or lightened (-1 to -100), the middle left as it is */
  vignette?: number;
  /** its ruler guides, layout grids and the social apps' covered parts it shows: the designer's aids, on the canvas only */
  guides?: DesignGuide[];
  grids?: DesignGrid[];
  safe?: DesignSafe[];
  /** bottom first: a later layer is drawn over an earlier one */
  layers: Layer[];
  /** the number its next new layer id starts from (l<n>): ids are never given again once a layer had one (src/lib/design/tree.ts nextOf) */
  next?: number;
}

/** What a design was made from: a Workshop piece (its blocks are the pages' words), a video moment, or a library photo. */
export type DesignSource = { session: string; doc: string } | { version: string; t?: number };

/**
 * A design the Mac app's Designer has taken over. Its own document is kept beside the design (GET and PUT
 * /api/designs/:id/native), and from then on that document is the design: `pages` stay as they were when it was first
 * opened there. Each frame is kept as a finished PNG (GET /api/designs/:id/native/frames/<n>), drawn on a full save,
 * for the lists, a plain browser and downloads.
 */
export interface DesignNative {
  /** when the document was last saved here */
  at: number;
  /** the document's bytes */
  size: number;
  /** Immutable picture set of this save. Older documents predate revision folders. */
  revision?: string;
  /** On multi-page designs the slides may come from a different page than the one the file opens on. */
  page?: number;
  /**
   * The current page's slides, grouped by Section in reading order. A zero width means the render is pending. `ms`: the
   * frame has video, keyframes or narration and plays that long, as the Mac app's Designer
   * said when it drew the picture, or as its video plays. `video`: its MP4 is here too (GET
   * /api/designs/:id/native/frames/<n>/video), drawn and sent by the Mac app at an export, or by the account's AI
   * with the document it hands in. videoVersion 1 means the renderer handled audio, even for a silent export.
   */
  frames: { id?: number; name: string; w: number; h: number; ms?: number; holdMs?: number; video?: true; videoVersion?: 1; pictureSources?: string[]; section?: { id: number; name: string; ancestors?: number[] } }[];
}

export const framesReady = (native: DesignNative) => native.frames.every((frame) => frame.w > 0 && frame.h > 0);

/** A selected export can read one finished image before the rest of this save is drawn. */
export function slideFiles(id: string, native: DesignNative, index: number, selected = false) {
  const path = `/api/designs/${encodeURIComponent(id)}/native/frames/${index}`;
  const suffix = `?v=${native.at}`;
  return { png: path + suffix + (selected && !framesReady(native) ? "&selected=1" : ""), mp4: path + "/video" + suffix };
}

export interface DesignSummary {
  id: string;
  name: string;
  kind: DesignKind;
  format: DesignFormat;
  width: number;
  height: number;
  pages: number;
  from?: DesignSource;
  /** The brand project it belongs to (a Workshop project's id): the one it was made in. */
  project?: string;
  /** kept by the Mac app's Designer: the list shows its first frame's picture, and counts its frames */
  native?: DesignNative;
  updatedAt: number;
}

/**
 * A design as the lists show it (GET /api/designs): with what it was made from and its project in words. Both are
 * read when the list is: `madeFrom` is the Workshop piece's title or the library video's as it is now, and is absent
 * once that piece or video is gone; `projectName` is its project's (a carousel piece's design: the project its
 * script is in now).
 */
export interface DesignListed extends DesignSummary {
  madeFrom?: string;
  projectName?: string;
}

export interface Design extends Omit<DesignSummary, "pages"> {
  owner: string;
  pages: DesignPage[];
  /** its colour, text and effect styles (src/lib/design/styles.ts); absent = none */
  styles?: DesignStyles;
  /** the ids of the pictures in its folder */
  pictures: string[];
  /** Origin when known. An imported file alone is no evidence of authenticity. */
  pictureOrigins?: Record<string, "generated" | "ai-edited" | "library" | "video">;
  /** A library picture can arrive after the call that asked for it. Request digest → its one attached picture. */
  pictureRequests?: Record<string, string>;
  /** the animation style whose brief and pictures the AI last designed it from (contracts/editor-styles.ts) */
  look?: string;
  createdAt: number;
  /** the window that wrote its last changes (a save's `by`), and the version before its run of them began: a save of that window's on top of no one else's change is never refused (api/designs.ts PUT) */
  writer?: string;
  writerFrom?: number;
  /** the count of that window's last save taken: an earlier one of its saves arriving later is not its latest (`n`) */
  writerN?: number;
}

/**
 * A new design. From a Workshop piece: `session` and `doc`, one page per block, laid out plainly until the AI designs it.
 * From a library video: `version` and `t` (seconds): that frame is copied in as the picture, with `title` as its words.
 * From a library photo: `version` (without `t`): the photo itself is copied in as the picture, with `title` as its words.
 * `blank`: of its own, with `pages` empty frames of the format's size (or custom `w`/`h`; 0 is an empty canvas).
 */
export type NewDesign = { format?: DesignFormat; w?: number; h?: number; name?: string; /** the brand project it is made in (the window's current one); absent or not the person's: the account's current one. A piece's design is its script's. */ project?: string } & ({ session: string; doc: string } | { version: string; t?: number; title?: string } | { blank: true; pages?: number });

/** What the server's drawing browser is given to draw one page as a small picture (api/lib/design-picture.ts, src/lib/design/picture.ts). */
/** A font of the person's own, added to their designs. `family` is what its face calls itself ("Superclarendon Black"), and what a text layer's `font` names. */
export interface DesignFont {
  id: string;
  family: string;
}

/** Where a part of a picture lies, as fractions of the picture's width and height (0 to 1). */
export interface SplitBox {
  x: number;
  y: number;
  w: number;
  h: number;
}
/** A line of words a Mac read in a picture (SPLIT_KIND, contracts/devices.ts): its box, its colour, and its ink, how much of its box the letters cover (0 to 1: heavy letters cover more). */
export interface SplitLine extends SplitBox {
  text: string;
  color: string;
  ink: number;
}
/** What a Mac made of a picture: its lines, and the box of each piece it cut out (piece0, piece1… in that order). */
export interface SplitLayout {
  lines: SplitLine[];
  pieces: SplitBox[];
}
/** POST /api/designs/:id/pictures/:pid/split: the picture with its words and pieces painted over, each piece, and the lines, all now pictures of the design. */
export interface SplitAnswer {
  background: string;
  pieces: (SplitBox & { picture: string; name?: string })[];
  lines: SplitLine[];
}

/** Supported aspect ratios for Gemini Nano Banana 3 (`gemini-nano-banana-3`). */
export const NB3_ASPECT_RATIOS = ["1:1", "4:5", "3:4", "2:3", "9:16", "5:4", "4:3", "3:2", "16:9", "21:9", "4:1", "1:4", "8:1", "1:8"] as const;
export type Nb3AspectRatio = (typeof NB3_ASPECT_RATIOS)[number];
/** Nearest supported Nano Banana 3 aspect ratio for `w × h`. */
export function nearestAspectRatio(w: number, h: number): Nb3AspectRatio {
  if (!(w > 0 && h > 0)) return "1:1";
  const target = Math.log(w / h);
  let best: Nb3AspectRatio = "1:1";
  let bestDist = Infinity;
  for (const ar of NB3_ASPECT_RATIOS) {
    const [rw, rh] = ar.split(":").map(Number);
    const d = Math.abs(Math.log(rw! / rh!) - target);
    if (d < bestDist) {
      bestDist = d;
      best = ar;
    }
  }
  return best;
}
/** Output resolution tiers for Gemini Nano Banana 3. */
export const NB3_SIZES = ["1K", "2K", "4K", "8K"] as const;
export type Nb3Size = (typeof NB3_SIZES)[number];
export type Nb3GenSize = "1K" | "2K" | "4K";
export type Nb3UpscaleSize = "2K" | "4K" | "8K";

/** POST /api/designs/:id/pictures/generate: make a new picture (or transparent cutout / layered SVG) inside the design. */
export interface PictureGenerateRequest {
  prompt: string;
  transparent?: boolean;
  aspectRatio?: Nb3AspectRatio;
  size?: Nb3GenSize;
  /** Up to 14 picture ids already in this design, held as character/object/style references. */
  references?: string[];
  /** Optional brand HEX colours ("#rrggbb") to weave into the generated picture. */
  hexColors?: string[];
  /** When true, generates a layered SVG (`task: "svg_layering"`) alongside its flattened PNG preview. */
  svg?: boolean;
  /** Multi-turn continuation id returned by a previous Nano Banana 3 call. */
  previousInteractionId?: string;
}

/** A parsed layered SVG result: editable text lines, extracted raster pieces, and safe vector drawing. */
export interface LayeredSvgParts {
  background?: string;
  pieces: (SplitBox & { picture: string; name?: string })[];
  lines: SplitLine[];
  /** Sanitized vector-only SVG (no text/images) when vector shapes were present and passed safeSvg. */
  drawing?: string;
  /** Raw SVG markup returned by the model, for download/export. */
  rawSvg: string;
}

export interface PictureGenerateAnswer {
  id: string;
  width?: number;
  height?: number;
  interactionId?: string;
  svg?: LayeredSvgParts;
  updatedAt: number;
  was: number;
}

/** POST /api/designs/:id/pictures/:pid/edit: edit an existing picture with a prompt, optional binary mask, HEX colours, or references. */
export interface PictureEditRequest {
  prompt: string;
  /** Base64 PNG binary mask (white = edit, black = preserve) for pixel-locked inpainting. */
  mask?: string;
  transparent?: boolean;
  size?: Nb3GenSize;
  references?: string[];
  hexColors?: string[];
  previousInteractionId?: string;
}

export interface PictureEditAnswer {
  id: string;
  width?: number;
  height?: number;
  interactionId?: string;
}

/** POST /api/designs/:id/pictures/:pid/upscale: direct upsampling to 2K, 4K, or 8K. */
export interface PictureUpscaleRequest {
  size?: Nb3UpscaleSize;
}

export interface PictureUpscaleAnswer {
  id: string;
  width?: number;
  height?: number;
}

/** POST /api/designs/:id/pictures/:pid/cutout: background removal or specific object extraction. */
export interface PictureCutoutRequest {
  engine?: "auto" | "mac" | "gemini";
  /** Specific object to isolate onto a transparent background (e.g. "the coffee cup"). */
  subject?: string;
  /** When extracting an object, keep it at its original canvas position instead of centering. */
  keepPosition?: boolean;
}

/** POST /api/designs/:id/pictures/:pid/split: separate a picture into editable layers. */
export interface PictureSplitRequest {
  engine?: "auto" | "mac" | "gemini";
  /** Optional explicit list of foreground objects to separate onto their own transparent layers. */
  layers?: string[];
  /** When using Gemini split, extract editable text layers and remove text from raster layers (default true). */
  extractText?: boolean;
  size?: Nb3GenSize;
}

/** The most pixels a side of a page's picture (PictureSpec): 7680 is a UHD frame at twice its size; a browser's canvas tops out at 16384. */
export const PICTURE_SIDE_MAX = 8192;

export interface PictureSpec {
  width: number;
  height: number;
  page: DesignPage;
  /** the person's own fonts the page's words are set in, by family, each as the address of its file */
  fonts?: Record<string, string>;
  /** each picture the page shows, by its id, as a data address (the server made each small first) */
  pictures: Record<string, string>;
  /** picture pixels a design pixel (a frame of up to DESIGN_LIMITS.frameMax at up to 4: a UHD title at the editor's 2× zoom) */
  scale: number;
  /** a PNG that keeps what is see-through, in place of the JPEG */
  png?: true;
}

/** The AI's design, checked: the design as saved, and what was left out of the answer and why. */
export interface DesignAnswer {
  design: Design;
  notes: string[];
}
