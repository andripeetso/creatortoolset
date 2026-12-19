import { isStillSource, trackIdsOf, type Timeline } from "../../contracts/editor";
import { sourceSpan } from "./plan";

/** Seconds on the cut and in the original file. No input range means a still. */
export type Picture = { src: string; at: number; from?: number; span?: number; duration?: number; ramp?: boolean; line?: string };
type Range = [number, number];
const round = (value: number) => +value.toFixed(3);

// The intervals for each original stay sorted and disjoint. An overlap with
// several prior versions counts once, including where two layers coincide.
function insert(ranges: Range[], start: number, end: number) {
  let i = ranges.length;
  while (i && ranges[i - 1]![1] >= start) i--;
  let j = i;
  while (j < ranges.length && ranges[j]![0] <= end) {
    const [a, b] = ranges[j++]!;
    start = Math.min(start, a);
    end = Math.max(end, b);
  }
  ranges.splice(i, j - i, [start, end]);
}

function seconds(ranges: Range[]) {
  return ranges.reduce((sum, [a, b]) => sum + b - a, 0);
}

/** Compare against earlier placements, or exclusively against a fixed set of
 * reference cuts. Keep the source-time total for existing consumers. */
export function pictureUse(pictures: Picture[], prior?: Picture[]) {
  const seen = new Map<string, number>();
  const indexed = new Map<string, Range[]>();
  const intervals = (src: string) => {
    if (!indexed.has(src)) indexed.set(src, []);
    return indexed.get(src)!;
  };
  for (const { src, from, span } of prior ?? []) {
    if (from != null && span) insert(intervals(src), from, from + span);
  }
  const replays = [];
  const measured: Range[] = [], screen: Range[] = [];
  let replay = 0;
  for (const { src, at, from, span, duration, ramp, line } of pictures) {
    seen.set(src, (seen.get(src) ?? 0) + 1);
    if (from == null || !span) continue;
    const ranges = intervals(src);
    const length = duration ?? span;
    insert(measured, at, at + length);
    const overlaps: { at: number; from: number; duration_s: number }[] = [];
    let amount = 0;
    for (const [a, b] of ranges) {
      if (a >= from + span) break;
      const start = Math.max(a, from), end = Math.min(b, from + span);
      if (end - start <= 1e-6) continue;
      const t = at + (start - from) * length / span;
      const d = (end - start) * length / span;
      insert(screen, t, t + d);
      overlaps.push({ at: round(t), from: round(start), duration_s: round(d) });
      amount += end - start;
    }
    if (!prior) insert(ranges, from, from + span);
    if (amount > 0) {
      replay += amount;
      replays.push({ src, at: round(at), replay_s: round(amount), screen_s: round(amount * length / span),
        ...(line ? { line } : {}), ...(ramp ? { estimated: true } : {}), overlaps });
    }
  }
  const total = seconds(measured);
  const reused = seconds(screen);
  return {
    sources: seen.size,
    returning_shots: pictures.length - seen.size,
    most_used: [...seen].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1])
      .slice(0, 5).map(([src, shots]) => ({ src, shots })),
    replay_s: round(replay), screen_s: round(reused), measured_s: round(total),
    share_of_measured_pct: total ? round(100 * reused / total) : null,
    ...(replays.some(r => r.estimated) ? { estimate: "Speed ramps use average speed for screen times." } : {}),
    replays,
  };
}

export function compareRanges(current: Picture[], previous: Picture[]) {
  if (!previous.some(p => p.span && p.from != null)) return { status: "no_reference" };
  const result = pictureUse(current, previous);
  return { status: result.measured_s ? "compared" : "no_timed_ranges", ...result };
}

/** Inspect the entire draft even for a windowed editor_view. Layered shots may
 * overlap intentionally, so report the source ranges for review, never reject a cut. */
export function timelineReplays(tl: Timeline): string | undefined {
  const pictures: Picture[] = [];
  for (const key of trackIdsOf(tl.tracks, "V")) {
    const track = tl.tracks[key];
    if (!track || track.hidden || track.mute) continue;
    for (const i of track.items) {
      const src = tl.sources?.[i.src];
      if (!src?.w || !src.fps || isStillSource(src) || i.enabled === false || i.freeze) continue;
      pictures.push({
        src: src.versionId || i.src,
        at: i.rec / tl.fps,
        from: i.in / src.fps,
        span: sourceSpan(i.len / tl.fps, i.speed, i.ramp), duration: i.len / tl.fps, ramp: !!i.ramp?.length,
      });
    }
  }
  const use = pictureUse(pictures.sort((a, b) => a.at - b.at));
  if (!use.replays.length) return;
  const where = use.replays.slice(0, 5).map((r) => r.at + "s").join(", ");
  return `Whole draft: ${use.replay_s}s of earlier source footage (${use.screen_s}s on screen) reused across picture tracks (${use.replays.length} ${use.replays.length === 1 ? "placement" : "placements"}). Check for intentional layering or callbacks, starting at ${where}.`;
}
