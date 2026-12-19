import type { Timeline } from "../../contracts/editor";
import type { TimedWord } from "../library/transcribe";
import { sourceSpan } from "./plan";
import { sourceWord } from "./rhythm";

export type VoiceCut = {
  src: string; at: number; from: number; span: number; duration: number;
  words?: TimedWord[]; fadeIn?: number; fadeOut?: number; line?: string;
};
const round = (n: number) => +n.toFixed(4);
const continuous = (a?: VoiceCut, b?: VoiceCut) => a && b && a.src === b.src && !a.fadeOut && !b.fadeIn &&
  Math.abs(a.at + a.duration - b.at) < 1e-6 && Math.abs(a.from + a.span - b.from) < 1e-6;

/** Use original word ends. Projected timeline words have already been clipped
 * to the edit and can preserve a whole spelling for a partial sound. */
export function speechEdges(cuts: VoiceCut[]) {
  const ordered = [...cuts].sort((a, b) => a.at - b.at);
  const risks: { src: string; line?: string; edge: "in" | "out"; at: number; word: string; source_s: number; reason: "trim" | "fade"; affected_source_s: number; word_range_s: number[] }[] = [];
  const unverified = [];
  const lastEnd = cuts.reduce((end, cut) => Math.max(end, cut.at + cut.duration), -Infinity);
  const byTime = new Map<TimedWord[], TimedWord[]>();
  let ending;
  for (const [i, cut] of ordered.entries()) {
    const { at, src, from, span, duration, words, line } = cut;
    const end = from + span;
    if (words && !byTime.has(words)) byTime.set(words, [...words].sort((a, b) => a.s - b.s));
    const source = words && byTime.get(words);
    const visible = source?.filter(w => w.e > from && w.s < end);
    if (!visible?.length) {
      unverified.push({ at: round(at), src });
      continue;
    }
    const check = (edge: "in" | "out", word: TimedWord, margin: number, fade: number) => {
      if (margin >= fade - 1e-6) return;
      risks.push({
        src, ...(line ? { line } : {}), edge, at: round(edge === "in" ? at : at + duration),
        word: word.w, source_s: round(edge === "in" ? from : end),
        reason: margin < -1e-6 ? "trim" : "fade", affected_source_s: round(fade - margin),
        word_range_s: [word.s, word.e],
      });
    };
    const first = visible[0]!;
    const last = visible.reduce((a, b) => a.e >= b.e ? a : b);
    if (at + duration === lastEnd) {
      const next = source?.find(w => w.s >= end);
      ending = {
        at: round(at + duration), last_words: visible.slice(-5).map(w => w.w).join(" "),
        ...(next ? { next_source_word: next.w, gap_s: round(next.s - end) } : {}),
      };
    }
    if (!continuous(ordered[i - 1], cut)) check("in", first, first.s - from, cut.fadeIn ?? 0);
    if (!continuous(cut, ordered[i + 1])) check("out", last, end - last.e, cut.fadeOut ?? 0);
  }
  return { cuts: cuts.length, risks, unverified, ending, scope: "Source word timings and fades only. Listen across joins and through the last phrase in the export, even when the transcript matches." };
}

export function timelineEdges(tl: Timeline, spoken: Record<string, TimedWord[]>) {
  const voice = tl.tracks.A1;
  if (!voice || voice.mute || voice.hidden) return speechEdges([]);
  const words = Object.fromEntries(Object.entries(spoken).map(([src, list]) => [src, list.map(sourceWord).filter(w => w !== undefined)]));
  return speechEdges(voice.items.filter(i => i.enabled !== false && i.len > 0).map(i => {
    const source = tl.sources[i.src];
    const span = (frames: number) => sourceSpan(frames / tl.fps, i.speed, i.ramp);
    return {
      src: source?.versionId || i.src, at: i.rec / tl.fps, from: i.in / (source?.fps || tl.fps),
      span: span(i.len), duration: i.len / tl.fps, words: words[i.src],
      fadeIn: span(i.fade_in ?? 0), fadeOut: span(i.len) - span(Math.max(0, i.len - (i.fade_out ?? 0))),
    };
  }));
}

export type TextBox = { id: string; start: number; end: number; x: number; y: number; width: number; height: number };

/** Half-open cue intervals. Test the first displayed frame through the last,
 * including short overlaps during entrances, exits and animated moves. */
export function textCollisions(captions: TextBox[], labels: TextBox[], fps: number) {
  const frame = (t: number) => Math.ceil(t * fps - 1e-7);
  const collisions = [];
  for (const c of captions) {
    for (const l of labels) {
      const start = frame(Math.max(c.start, l.start)), end = frame(Math.min(c.end, l.end));
      if (start >= end || c.x >= l.x + l.width || l.x >= c.x + c.width || c.y >= l.y + l.height || l.y >= c.y + c.height) continue;
      collisions.push({ caption: c.id, label: l.id, at: round(start / fps), end: round(end / fps), frames: end - start });
    }
  }
  return { captions: captions.length, labels: labels.length, collisions };
}
