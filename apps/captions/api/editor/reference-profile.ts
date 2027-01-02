/** Describe what is measured. Library stretches can be partial, overlapping or missing. */
type Stretch = { startS: number; endS: number; camera?: string };
type Speech = { start: number; end: number; text: string };
const round = (n: number) => +n.toFixed(3);

export function distribution(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return { count: values.length, min: round(sorted[0]), max: round(sorted.at(-1)!),
    median: round((sorted[mid] + sorted[Math.floor((values.length - 1) / 2)]) / 2),
    mean: round(values.reduce((a, b) => a + b, 0) / values.length) };
}

export function referenceProfile(stretches: Stretch[], segments: Speech[], duration?: number) {
  const shots = stretches.filter(s => s.startS >= 0 && s.endS > s.startS).sort((a, b) => a.startS - b.startS);
  const lines = segments.filter(s => s.text.trim() && s.start >= 0 && s.end > s.start).sort((a, b) => a.start - b.start);
  let end = 0;
  const gaps: number[] = [];
  for (const s of lines) {
    if (end && s.start > end) gaps.push(s.start - end);
    end = Math.max(end, s.end);
  }
  const cameras = new Map<string, number>();
  for (const shot of shots) if (shot.camera) cameras.set(shot.camera, (cameras.get(shot.camera) ?? 0) + 1);
  return {
    basis: "Available library stretches and transcript segments. Missing analysis is unknown. Stretches may overlap and are not confirmed cuts.",
    stretch_seconds: distribution(shots.map(s => s.endS - s.startS)),
    cameras: Object.fromEntries(cameras),
    first_speech_s: lines[0]?.start ?? null,
    pause_seconds: distribution(gaps),
    transcript_tokens_per_minute: lines.length && duration && duration > 0
      ? round(60 * lines.reduce((n, s) => n + s.text.trim().split(/\s+/).length, 0) / duration) : null,
    opening: { first_stretch: shots[0] ?? null, first_line: lines[0] ?? null },
    ...(duration && duration > 0 && { thirds: [0, 1, 2].map(i => {
      const from = duration * i / 3, to = duration * (i + 1) / 3;
      return { start_s: round(from), end_s: round(to),
        stretch_starts: shots.length ? shots.filter(s => from <= s.startS && s.startS < to).length : null,
        speech_starts: lines.length ? lines.filter(s => from <= s.start && s.start < to).length : null };
    }) }),
  };
}

export function pictureProfile(frames: Array<{ requested_s?: unknown; from_previous?: unknown }>,
  grids: (Uint8ClampedArray | null)[]) {
  const brightness: number[] = [];
  const colors = new Map<string, number>();
  let pixels = 0;
  for (const grid of grids) {
    if (!grid) continue;
    let sum = 0;
    for (let i = 0; i < grid.length; i += 4) {
      const r = grid[i], g = grid[i + 1], b = grid[i + 2];
      sum += .2126 * r + .7152 * g + .0722 * b;
      const code = "#" + [r,g,b].map(c => ((c & 224) + 16).toString(16).padStart(2, "0")).join("");
      colors.set(code, 1 + (colors.get(code) ?? 0));
      pixels++;
    }
    brightness.push(sum * 4 / grid.length);
  }
  const changes = frames.flatMap(f => {
    const m = f.from_previous as { rgb_delta: number; shift?: { dx: number; dy: number; search_edge: boolean } | null };
    return m ? [{ at_s: f.requested_s, ...m }] : [];
  });
  return {
    basis: "This sample page and crop only. Colour bins are approximate. Large changes may be motion, flashes or cuts.",
    luma_0_255: distribution(brightness),
    palette: [...colors].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([hex, count]) => ({ hex, share: round(count / pixels) })),
    change: distribution(changes.map(c => c.rgb_delta)),
    grid_shift_px: distribution(changes.flatMap(c => c.shift && !c.shift.search_edge ? [Math.hypot(c.shift.dx, c.shift.dy)] : [])),
    strongest_changes: changes.sort((a, b) => b.rgb_delta - a.rgb_delta).slice(0, 3),
  };
}
