// The arithmetic of the screen recording editor's timeline (components/screen-editor/Timeline.tsx): dragging a zoom
// or the ends of the kept part, where a new zoom fits, and the ruler's marks. Pure, so it is tested.
import { dragSpan, type Grip } from "./clip-drag";
import { MIN_ZOOM, type Span, type Zoom } from "./screen-recording";

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const ms = (v: number) => Math.round(v * 1000) / 1000;

/** Which part of a zoom a drag holds. */
export type ZoomGrip = Grip;

/**
 * The zoom at `index` dragged by `dt` seconds from where the drag began (`zooms` is the list as it was then): moved
 * whole, or one end moved. It stays inside the recording, at least MIN_ZOOM long, and stops at its neighbours.
 */
export function dragZoom(zooms: Zoom[], index: number, grip: ZoomGrip, dt: number, duration: number): Zoom[] {
  const z = zooms[index];
  if (!z) return zooms;
  const lo = index > 0 ? zooms[index - 1].end : 0;
  const hi = index < zooms.length - 1 ? zooms[index + 1].start : duration;
  const { start, end } = dragSpan(z, grip, dt, { lo, hi, min: MIN_ZOOM });
  const points = z.points?.map((p) => ({ ...p, t: ms(start + ((p.t - z.start) * (end - start)) / (z.end - z.start)) }));
  return zooms.map((o, i) =>
    i === index ? { ...o, start: ms(start), end: ms(end), ...(points ? { points } : {}), ...(o.generated ? { generated: false } : {}) } : o,
  );
}

/**
 * Where a new zoom fits at `t`: up to `length` seconds in the gap between the zooms around it, centred on t (a click
 * on the track) or starting at t (the playhead). Null inside a zoom or where the gap is under MIN_ZOOM.
 */
export function zoomSlot(
  zooms: Zoom[],
  t: number,
  duration: number,
  anchor: "center" | "start" = "center",
  length = 3,
): { start: number; end: number } | null {
  if (zooms.some((z) => t >= z.start && t <= z.end)) return null;
  const lo = Math.max(0, ...zooms.filter((z) => z.end <= t).map((z) => z.end));
  const hi = Math.min(duration, ...zooms.filter((z) => z.start >= t).map((z) => z.start));
  if (hi - lo < MIN_ZOOM) return null;
  const size = Math.min(length, hi - lo);
  const start = clamp(anchor === "center" ? t - size / 2 : t, lo, hi - size);
  return { start: ms(start), end: ms(start + size) };
}

/** One end of the kept part dragged to `t`. At least half a second is kept. */
export function dragTrim(trim: { start: number; end: number }, grip: "start" | "end", t: number, duration: number) {
  return grip === "start"
    ? { start: ms(clamp(t, 0, trim.end - 0.5)), end: trim.end }
    : { start: trim.start, end: ms(clamp(t, trim.start + 0.5, duration)) };
}

/**
 * Where Play starts from `t`, given the kept parts (keptParts): null where it stands in one; else the start of the
 * next one (a part taken out is never played), or of the first after the last one's end.
 */
export function playFrom(parts: Span[], t: number): number | null {
  if (parts.some((p) => t >= p.start - 0.05 && t < p.end - 0.05)) return null;
  return (parts.find((p) => p.start > t) ?? parts[0]).start;
}

/**
 * While it plays at `t`: `at` is where it leaves the kept part it is in and `to` where it goes then: the next kept
 * part (what was taken out between them is skipped), the first one when it loops at the last one's end, null when it
 * stops there. `inCut`: it stands in a part taken out (or before the first kept one) and goes at once.
 */
export function jumpAt(parts: Span[], t: number, loop: boolean): { at: number; to: number | null; inCut: boolean } {
  // a part is left a frame before its end: what the screen shows next is then the next part's first frame
  const i = parts.findIndex((p) => t < p.end - 0.02);
  if (i >= 0 && t < parts[i].start - 0.05) return { at: t, to: parts[i].start, inCut: true };
  const next = i >= 0 ? parts[i + 1] : undefined;
  return { at: (parts[i] ?? parts[parts.length - 1]).end, to: next ? next.start : loop ? parts[0].start : null, inCut: false };
}

// the ruler's marks and the clock are the shared time axis's (lib/time-axis.ts)
export { clock, rulerStep } from "./time-axis";
