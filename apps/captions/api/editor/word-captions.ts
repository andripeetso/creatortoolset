import { existsSync } from "node:fs";
import path from "node:path";
import { requireFontsDir } from "../export";
import type { Item, Timeline } from "../../contracts/editor";
import { timelineWords } from "./rhythm";

export function formatSrtTimestamp(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const r = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(r).padStart(3, "0")}`;
}

export interface TimelineSrtCue {
  start: number;
  end: number;
  text: string;
  words: Array<{ w: string; at: number; end: number }>;
}

/**
 * Groups projected timeline words into readable subtitle cues with exact timeline timestamps
 * (zero retranscription, zero proportional drift).
 */
export function groupTimelineWords(
  words: ReadonlyArray<{ w: string; at: number; end: number }>,
  opts?: { maxChars?: number; maxDurationS?: number; pauseSplitS?: number },
): TimelineSrtCue[] {
  const maxChars = Math.max(1, Math.floor(opts?.maxChars ?? 42));
  const maxDurationS = opts?.maxDurationS ?? 4.0;
  const pauseSplitS = Math.max(0.2, Math.min(3, opts?.pauseSplitS ?? 0.6));
  const cues: TimelineSrtCue[] = [];
  let buf: Array<{ w: string; at: number; end: number }> = [];
  let textLen = 0;

  const flush = () => {
    if (!buf.length) return;
    const start = buf[0]!.at;
    const end = Math.max(start + 0.05, buf[buf.length - 1]!.end);
    const text = buf.map((x) => x.w.trim()).filter(Boolean).join(" ");
    if (text) cues.push({ start, end, text, words: [...buf] });
    buf = [];
    textLen = 0;
  };

  for (const raw of words) {
    const w = raw.w.trim();
    if (!w) continue;
    const prev = buf.at(-1);
    const gap = prev ? raw.at - prev.end : 0;
    const nextLen = buf.length ? textLen + 1 + w.length : w.length;
    const nextDur = buf.length ? raw.end - buf[0]!.at : raw.end - raw.at;
    if (buf.length && (gap >= pauseSplitS || nextLen > maxChars || nextDur > maxDurationS)) {
      flush();
    }
    buf.push({ w, at: raw.at, end: Math.max(raw.at + 0.02, raw.end) });
    textLen = buf.length === 1 ? w.length : textLen + 1 + w.length;
    if (/[.!?]["')\]]*$/.test(w) && textLen >= Math.floor(maxChars * 0.45)) {
      flush();
    }
  }
  flush();
  return cues;
}

/** Builds a standard `.srt` string directly from projected timeline words with exact timestamps. */
export function srtFromTimelineWords(
  words: ReadonlyArray<{ w: string; at: number; end: number }>,
  opts?: { maxChars?: number; maxDurationS?: number; pauseSplitS?: number },
): string {
  return srtFromCues(groupTimelineWords(words, opts));
}

export function srtFromCues(cues: TimelineSrtCue[]): string {
  return cues
    .map((c, idx) => `${idx + 1}\n${formatSrtTimestamp(c.start)} --> ${formatSrtTimestamp(c.end)}\n${c.text}`)
    .join("\n\n") + (cues.length ? "\n" : "");
}

const fraction = { type: "number", minimum: 0, maximum: 1 };
const color = { type: "string", pattern: "^#[0-9a-fA-F]{6}$" };
export const captionStyleSchema = {
  type: "object", additionalProperties: false,
  description: "Style timed words on a short or existing draft without recutting. Font is a bundled .ttf filename. Size is a fraction of picture height, x/y are center position (0–1). Offset in seconds. Emphasis colors cues containing any of the listed words. Set visible false to hide or true to restore.",
  properties: {
    font: { type: "string", pattern: "^[a-zA-Z0-9_-]+[.]ttf$" },
    size: { ...fraction, exclusiveMinimum: 0 }, x: fraction, y: fraction,
    color, outline: color, emphasis_color: color, emphasis: { type: "array", items: { type: "string" } },
    offset_s: { type: "number" }, visible: { type: "boolean" },
    max_chars: { type: "integer", minimum: 1 }, max_duration_s: { type: "number", exclusiveMinimum: 0 },
  },
};

export function validStyle(value: unknown): value is NonNullable<Item["captionStyle"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([k, v]) => {
    switch (k) {
      case "font": return typeof v === "string" && /^[a-zA-Z0-9_-]+[.]ttf$/.test(v) && existsSync(path.join(requireFontsDir(), v));
      case "color": case "outline": case "emphasis_color": return typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
      case "emphasis": return Array.isArray(v) && v.every(w => typeof w === "string");
      case "visible": return typeof v === "boolean";
      case "size": case "x": case "y": return typeof v === "number" && v >= 0 && v <= 1 && (k !== "size" || v > 0);
      case "offset_s": return Number.isFinite(v);
      case "max_chars": return Number.isSafeInteger(v) && Number(v) > 0;
      case "max_duration_s": return Number.isFinite(v) && Number(v) > 0;
      default: return false;
    }
  });
}

/** One projection for the preview, the editable handoff and the delivery report. */
export function wordCues(tl: Timeline, items = tl.tracks.A1?.items ?? []) {
  if (tl.plan || tl.tracks.A1?.mute || !items.some(i => i.captionWords?.length)) return [];
  let duration = 0;
  for (const track of Object.values(tl.tracks)) {
    for (const item of track.items) if (item.enabled !== false) duration = Math.max(duration, (item.rec + item.len) / tl.fps);
  }
  return items.flatMap(item => {
    if (!item.captionWords?.length || item.enabled === false || (item.captionSource && item.captionSource !== item.src) ||
        tl.sources[item.src]?.sound === false || item.captionStyle?.visible === false) return [];
    const style = item.captionStyle ?? {};
    if (!validStyle(style)) throw new Error("Invalid caption style");
    const words = timelineWords({ ...tl, tracks: { ...tl.tracks, A1: { ...tl.tracks.A1, items: [item] } } }, { [item.src]: item.captionWords });
    const offset = style.offset_s ?? 0;
    const emphasis = new Set(style.emphasis?.map(w => w.toLowerCase()));
    return groupTimelineWords(words, { maxChars: style.max_chars ?? 22, maxDurationS: style.max_duration_s ?? 2 })
      .map(c => ({ ...c, style, start: Math.max(0, c.start + offset), end: Math.min(duration, c.end + offset),
        emphasized: c.words.some(w => emphasis.has(w.w.toLowerCase().replace(/^\p{P}+|\p{P}+$/gu, ""))) }))
      .filter(c => c.end > c.start);
  }).sort((a, b) => a.start - b.start);
}

export const wordSrt = (tl: Timeline) => srtFromCues(wordCues(tl));
