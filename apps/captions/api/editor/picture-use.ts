import { isStillSource, trackIdsOf, type Timeline } from "../../contracts/editor";
import { sourceSpan } from "./plan";

/** Seconds on the cut and in the original file. No input range means a still. */
export type Picture = { src: string; at: number; from?: number; span?: number };

/** Count a replay once even when two earlier shots used the same frames. A second
 * visit to the same file can be completely fresh. Work in source time throughout. */
export function pictureUse(pictures: Picture[]) {
  const seen = new Map<string, { count: number; ranges: [number, number][] }>();
  const replays: { src: string; at: number; replay_s: number }[] = [];
  let seconds = 0;
  for (const { src, at, from, span } of pictures) {
    let usage = seen.get(src);
    if (!usage) {
      usage = { count: 0, ranges: [] };
      seen.set(src, usage);
    }
    usage.count++;
    if (from == null || !span) continue;
    const ranges = usage.ranges;
    let start = from, end = from + span, overlap = 0;
    let i = 0;
    while (i < ranges.length && ranges[i]![1] < start) i++;
    let j = i;
    while (j < ranges.length && ranges[j]![0] <= end) {
      const [a, b] = ranges[j++]!;
      overlap += Math.min(end, b) - Math.max(start, a);
      start = Math.min(start, a);
      end = Math.max(end, b);
    }
    ranges.splice(i, j - i, [start, end]);
    if (overlap > 1e-6) {
      seconds += overlap;
      replays.push({ src, at: +at.toFixed(3), replay_s: +overlap.toFixed(3) });
    }
  }
  return {
    sources: seen.size,
    returning_shots: pictures.length - seen.size,
    most_used: [...seen].filter(([, u]) => u.count > 1).sort((a, b) => b[1].count - a[1].count)
      .slice(0, 5).map(([src, u]) => ({ src, shots: u.count })),
    replay_s: +seconds.toFixed(3),
    replays,
  };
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
        span: sourceSpan(i.len / tl.fps, i.speed, i.ramp),
      });
    }
  }
  const use = pictureUse(pictures.sort((a, b) => a.at - b.at));
  if (!use.replays.length) return;
  const where = use.replays.slice(0, 5).map((r) => r.at + "s").join(", ");
  return `Whole draft: ${use.replay_s}s of earlier source footage reused across picture tracks (${use.replays.length} ${use.replays.length === 1 ? "placement" : "placements"}). Check for intentional layering or callbacks, starting at ${where}.`;
}
