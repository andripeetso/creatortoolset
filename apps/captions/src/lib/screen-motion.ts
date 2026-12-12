import type { Rect, ScreenEvents, ScreenLook, Span, Zoom } from "./screen-recording";

type Path = ScreenEvents["moves"];
export type FocusPoint = { t: number; x: number; y: number; scale: number };
export type MotionStyle = {
  panDuration?: number;
  stabilize?: boolean;
  stableShape?: boolean;
  tilt?: boolean;
  motionBlur?: number;
  ending?: "natural" | "hold" | "loop";
  inputLabels?: boolean;
  avoidCamera?: boolean;
};

export const motions = {
  Precise: { smooth: 0.12, zoomDuration: 0.55, panDuration: 0.26, tilt: false, motionBlur: 0, stabilize: true },
  Smooth: { smooth: 0.25, zoomDuration: 0.85, panDuration: 0.42, tilt: false, motionBlur: 0.15, stabilize: true },
  Cinematic: { smooth: 0.38, zoomDuration: 1.15, panDuration: 0.6, tilt: true, motionBlur: 0.42, stabilize: true },
};

export const ease = (n: number) => {
  const k = Math.min(1, Math.max(0, n));
  return k * k * (3 - 2 * k);
};

/** The target pad and main depth slider edit the selected keyframe when one exists. */
export function editFocus(zoom: Zoom, index: number, patch: Partial<Pick<FocusPoint, "x" | "y" | "scale">>): Partial<Zoom> {
  if (!zoom.points?.[index]) return { ...patch, ...(patch.x !== undefined ? { tracking: "fixed" as const } : {}) };
  return { points: zoom.points.map((p, i) => i === index ? { ...p, ...patch } : p) };
}

export function focusAt(z: Zoom, t: number): FocusPoint | null {
  const points = z.points;
  if (!points?.length) return null;
  const i = points.findIndex((p) => p.t > t);
  if (i < 0) return points[points.length - 1];
  const a = i ? points[i - 1] : { ...z, t: z.start };
  const b = points[i];
  const k = ease((t - a.t) / (b.t - a.t || 1));
  return { t, scale: a.scale + k * (b.scale - a.scale), x: a.x + k * (b.x - a.x), y: a.y + k * (b.y - a.y) };
}

/** Ignore brief excursions that return to the demonstrated control. Preserve every real drag and
 * every approach to a new click. This works in source space before choosing a crop for each aspect. */
export function steadyPath(path: Path, presses: Path, releases: Path) {
  if (!presses.length) return path;
  const result: Path = [];
  let down = -1,
    up = 0;
  for (const p of path) {
    const [t] = p;
    while (presses[down + 1]?.[0] <= t) down++;
    const a = presses[down],
      b = presses[down + 1];
    if (!a) {
      result.push(p);
      continue;
    }
    while (releases[up]?.[0] < a[0]) up++;
    const release = releases[up];
    const anchor = release && (!b || release[0] < b[0]) ? release : a;
    const still = b && b[0] - anchor[0] < 4 && Math.hypot(b[1] - anchor[1], b[2] - anchor[2]) < 0.065;
    if (t >= anchor[0] && still) {
      const k = ease((t - anchor[0]) / (b[0] - anchor[0] || 1));
      result.push([t, anchor[1] + (b[1] - anchor[1]) * k, anchor[2] + (b[2] - anchor[2]) * k]);
    } else result.push(p);
  }
  return result;
}

/** Suppress small tremors around a resting point without quantizing movement or changing drag geometry. */
export function stabilizePath(path: Path, presses: Path, releases: Path, width: number, height: number) {
  let prev: Path[number] | undefined,
    down = 0,
    up = 0;
  return path.map((p): Path[number] => {
    while (presses[down]?.[0] < p[0]) down++;
    while (releases[up]?.[0] < p[0]) up++;
    if (
      !prev ||
      presses[down]?.[0] === p[0] ||
      releases[up]?.[0] === p[0] ||
      (down && releases[up] && releases[up][0] < (presses[down]?.[0] ?? Infinity)) ||
      Math.hypot((p[1] - prev[1]) * width, (p[2] - prev[2]) * height) > 2.5
    )
      prev = p;
    return [p[0], prev[1], prev[2]];
  });
}

export function endingPoint(t: number, look: ScreenLook, path: Path, presses: Path, releases?: Path) {
  const end = look.trim?.end ?? look.recordingEnd;
  if (!end || !look.ending || look.ending === "natural" || t < end - 0.7) return null;
  const last = (points: Path) => {
    let i = points.length - 1;
    while (i >= 0 && points[i][0] >= end) i--;
    return points[i]?.[0] ?? -Infinity;
  };
  const down = last(presses), up = releases ? last(releases) : -Infinity;
  // A trim can end mid-drag. Only older recordings omit the release log altogether.
  if (Math.max(down, up) > end - 0.7 || (releases && down > up)) return null;
  return {
    at: Math.max(look.trim?.start ?? 0, end - 0.7),
    k: look.ending === "loop" && path.length ? ease((t - end + 0.7) / 0.65) : 0,
  };
}

/** Fade the bubble out of the way ahead of an interaction, holding its corner until it is safe to return. */
export function clearCorner(rect: Rect, t: number, hits: Path, w: number) {
  const d = rect.w;
  let k = 0;
  for (const [time, x, y] of hits) {
    if (time < t - 1.4 || time > t + 0.45) continue;
    if (x < rect.x - d * 0.2 || x > rect.x + d * 1.2 || y < rect.y - d * 0.2 || y > rect.y + d * 1.2) continue;
    k = Math.max(k, Math.min(ease((t - time + 0.45) / 0.36), ease((time + 1.4 - t) / 0.4)));
  }
  if (!k) return { rect, alpha: 1 };
  const alt = { ...rect, x: w - d - rect.x };
  const blocked = hits.some(
    ([time, x, y]) => Math.abs(time - t) < 1.4 && x >= alt.x && x <= alt.x + d && y >= alt.y && y <= alt.y + d,
  );
  // Fade between corners instead of sliding a face across the work.
  return { rect: !blocked && k > 0.5 ? alt : rect, alpha: blocked ? 1 - k : Math.abs(1 - 2 * k) };
}

export function drags(presses: ScreenEvents["clicks"], releases: NonNullable<ScreenEvents["releases"]>): [number, number][] {
  const out: [number, number][] = [];
  const ups = releases.map((r) => r[0]).sort((x, y) => x - y);
  const downs = presses.map((p) => p[0]).sort((x, y) => x - y);
  let u = 0;
  downs.forEach((d, i) => {
    while (u < ups.length && ups[u] < d) u++;
    if (u < ups.length && ups[u] < (downs[i + 1] ?? Infinity)) out.push([d, ups[u]]);
  });
  return out;
}

export function inSpan<T extends number[]>(path: T[], span: Span) {
  const lower = (t: number) => {
    let a = 0,
      b = path.length;
    while (a < b) {
      const i = (a + b) >>> 1;
      if (path[i][0] < t) a = i + 1;
      else b = i;
    }
    return a;
  };
  return path.slice(lower(span.start), lower(span.end));
}
