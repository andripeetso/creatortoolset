/** Style directions produce a handful of design choices. No model-supplied CSS,
 * markup or slide text is part of a mockup style. */
export const faces = ["sans", "heavy", "serif", "condensed", "rounded", "mono", "slab", "handwritten"] as const;
export const motifs = ["plain", "frame", "grid", "stripe"] as const;
export const pages = ["mixed", "light", "dark"] as const;
export const alignments = ["auto", "left", "center"] as const;

export interface MockupStyle {
  paper: string;
  ink: string;
  accent: string;
  face: (typeof faces)[number];
  motif: (typeof motifs)[number];
  pages: (typeof pages)[number];
  align: (typeof alignments)[number];
}

export const presets = {
  Paper: { paper: "#fff9eb", ink: "#103934", accent: "#ffc849", face: "sans" },
  Punch: { paper: "#f5f1ff", ink: "#23183e", accent: "#c5fa67", face: "heavy" },
  Serif: { paper: "#fff2ee", ink: "#451e27", accent: "#ffaba0", face: "serif" },
} as const;
export type SlideStyle = keyof typeof presets | MockupStyle;
export const presetNames = Object.keys(presets) as (keyof typeof presets)[];

export const resolveStyle = (style: SlideStyle): MockupStyle => typeof style === "string"
  ? { ...presets[style], motif: "plain", pages: "mixed", align: "auto" }
  : style;

function luminance(hex: string) {
  const linear = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
  };
  return .2126 * linear(1) + .7152 * linear(3) + .0722 * linear(5);
}

export function contrast(light: string, dark: string) {
  return (luminance(light) + .05) / (luminance(dark) + .05);
}

export function parseMockupStyle(raw: unknown): MockupStyle {
  const { paper, ink, accent, face, motif, pages: tone, align } = (raw ?? {}) as MockupStyle;
  if (![paper, ink, accent].every((c) => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c)) ||
    !faces.includes(face) || !motifs.includes(motif) || !pages.includes(tone) || !alignments.includes(align) ||
    contrast(paper, ink) < 4.5) throw new Error("Could not read the mockup style");
  return { paper, ink, accent, face, motif, pages: tone, align };
}

export function savedStyle(value: string | null): SlideStyle {
  if (value && Object.hasOwn(presets, value)) return value as keyof typeof presets;
  if (value) {
    try { return parseMockupStyle(JSON.parse(value)); } catch { /* fall back to Paper */ }
  }
  return "Paper";
}

const palettes = [
  ["#f6f5ef", "#162654", "#ff653e"], ["#e7f6ed", "#0d3230", "#abed71"],
  ["#fff8f0", "#381020", "#ff7aab"], ["#f2f4ff", "#172050", "#94adff"],
  ["#fff5d5", "#2c1542", "#ffbd24"], ["#fff2e9", "#5b2919", "#ff9060"],
  ["#f7f7f4", "#141414", "#e3ff40"], ["#fffcef", "#2d3451", "#7de4de"],
] as const;

export function shuffleStyle(previous: SlideStyle): MockupStyle {
  const current = resolveStyle(previous);
  const pick = <T>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)]!;
  const [paper, ink, accent] = pick(palettes.filter((p) => p[2] !== current.accent));
  return {
    paper, ink, accent, face: pick(faces.filter((f) => f !== current.face)),
    motif: pick(motifs), pages: pick(pages), align: pick(alignments),
  };
}
