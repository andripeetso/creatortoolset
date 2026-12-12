import type { CameraLook, Rect, ScreenEvents, ScreenLook, Span } from "./screen-recording";
import { drags } from "./screen-motion";
import { heardTracks } from "./screen-sound";
import type { KeyBadge } from "./screen-keys";

export type Word = Span & { text: string };
export type Cover = Span & Rect;
export type Area = Cover & { kind: "cover" | "blur" | "highlight" | "lens" };
export type Scene = { t: number; camera: CameraLook };
export type Speed = Span & { rate: number };
export type Edits = {
  areas?: Area[];
  scenes?: Scene[];
  speeds?: Speed[];
  captions?: boolean;
  captionSize?: number;
  captionColour?: string;
  transcriptReady?: boolean;
  coverSensitive?: boolean;
  voicePolish?: boolean;
  markers?: number[];
};

export function sceneFor(look: ScreenLook, t: number) {
  const scenes = look.scenes ?? [];
  for (let i = scenes.length - 1; i >= 0; i--) if (scenes[i].t <= t) return scenes[i];
}
export function cameraFor(look: ScreenLook, t: number) {
  return sceneFor(look, t)?.camera ?? look.camera;
}

/** A transcript follows its recorded track even if the sound settings change later. */
export function audibleWords(events: Pick<ScreenEvents, "words" | "wordsTrack" | "audio">, look: ScreenLook) {
  const { voice, sound } = heardTracks(look, events);
  const track = events.wordsTrack ?? 0;
  return track === voice || track === sound ? events.words : undefined;
}

export function editCamera(look: ScreenLook, t: number, patch: Partial<ScreenLook>) {
  const scene = sceneFor(look, t);
  if (!patch.camera || !scene || !look.scenes) return patch;
  const { camera, ...other } = patch;
  return { ...other, scenes: look.scenes.map((s) => (s === scene ? { ...s, camera } : s)) };
}

export function normalizeEdits(look: ScreenLook, duration: number) {
  const time = (v: number) => Number.isFinite(v) && v >= 0 && v <= duration;
  const span = (p: Span) => p && time(p.start) && time(p.end) && p.end > p.start;
  look.markers = Array.isArray(look.markers) ? look.markers.filter(time) : undefined;
  look.hiddenKeys = Array.isArray(look.hiddenKeys) ? look.hiddenKeys.filter(Number.isInteger) : undefined;
  look.speeds = Array.isArray(look.speeds) ? look.speeds.filter((p) => span(p) && [2, 3, 4].includes(p.rate)) : undefined;
  look.areas = Array.isArray(look.areas)
    ? look.areas.filter(
        (p) =>
          span(p) &&
          [p.x, p.y, p.w, p.h].every((n) => Number.isFinite(n) && n >= 0 && n <= 1) &&
          p.w > 0 &&
          p.h > 0 &&
          ["cover", "blur", "highlight", "lens"].includes(p.kind),
      )
    : undefined;
  look.scenes = Array.isArray(look.scenes)
    ? look.scenes
        .filter(
          (s) =>
            s &&
            time(s.t) &&
            s.camera &&
            ["hidden", "side", "split", "only", "bubble"].includes(s.camera.layout) &&
            Number.isFinite(s.camera.size),
        )
        .sort((a, b) => a.t - b.t)
    : undefined;
}

export function typingParts(keys: KeyBadge[]) {
  const groups: (Span & { indices: number[] })[] = [];
  for (const [index, key] of keys.entries()) {
    if (!key.typing) continue;
    const prev = groups.at(-1);
    if (prev && key.t - prev.end < 0.8) {
      prev.end = key.t;
      prev.indices.push(index);
    } else groups.push({ start: key.t, end: key.t, indices: [index] });
  }
  return groups.filter((g) => g.indices.length >= 4 && g.end - g.start >= 0.75);
}

export function sentences(words: Word[]) {
  const groups: Word[] = [];
  for (const word of words) {
    const last = groups.at(-1);
    if (
      !last ||
      word.start - last.end > 0.75 ||
      /[.!?]$/.test(last.text) ||
      word.end - last.start > 5 ||
      last.text.length + word.text.length > 66
    )
      groups.push({ ...word });
    else {
      last.text += " " + word.text;
      last.end = word.end;
    }
  }
  return groups;
}

export function rateAt(speeds: Speed[] | undefined, t: number) {
  if (speeds) for (let i = speeds.length - 1; i >= 0; i--) if (speeds[i].start <= t && t < speeds[i].end) return speeds[i].rate;
  return 1;
}

/** Everything is edited on the source clock. These pieces are the only conversion to delivery time. */
export function timing(parts: Span[], speeds?: Speed[]) {
  const slices: (Speed & { at: number })[] = [];
  let duration = 0;
  for (const part of parts) {
    const inside = (speeds ?? []).flatMap((s) => [s.start, s.end]).filter((t) => t > part.start && t < part.end);
    const edges = [part.start, ...new Set(inside.sort((a, b) => a - b)), part.end];
    for (let i = 1; i < edges.length; i++) {
      const start = edges[i - 1],
        end = edges[i],
        rate = rateAt(speeds, start);
      slices.push({ start, end, rate, at: duration });
      duration += (end - start) / rate;
    }
  }
  const outAt = (t: number) => {
    let a = 0,
      b = slices.length;
    while (a < b) {
      const m = (a + b) >>> 1;
      if (slices[m].end <= t) a = m + 1;
      else b = m;
    }
    const p = slices[a];
    return p ? p.at + Math.max(0, t - p.start) / p.rate : duration;
  };
  return { slices, duration, outAt };
}

export const WAVE_HZ = 20;

/** Keep activity on either enabled track, even if they would cancel in a mix. */
export function addWaveBlock(wave: number[], offset: number, planes: Float32Array[], rate: number) {
  const step = rate / WAVE_HZ;
  for (let i = 0; i < planes[0].length; i += step) {
    let energy = 0;
    const end = Math.min(i + step, planes[0].length);
    for (const channel of planes) for (let k = i; k < end; k++) energy += channel[k] ** 2;
    const bin = offset + i / step;
    wave[bin] = Math.max(wave[bin] ?? 0, Math.sqrt(energy / ((end - i) * planes.length)));
  }
}
export function pauses(wave: number[], events: ScreenEvents) {
  const parts: Span[] = [];
  let quiet = -1;
  const activity = [
    ...events.clicks.map((p) => p[0]),
    ...(events.keys ?? []).map((p) => p.t),
    ...(events.scrolls ?? []).map((p) => p[0]),
    ...(events.markers ?? []),
  ];
  // Compare with the last significant position, not the last sample. A slow sweep
  // has the same displacement at 30 and 60 Hz. A held drag also protects a still section.
  let anchor = events.moves[0];
  for (const point of events.moves) {
    if (Math.hypot(point[1] - anchor[1], point[2] - anchor[2]) > 0.008) {
      activity.push(point[0]);
      anchor = point;
    }
  }
  const held = drags(events.clicks, events.releases ?? []);
  let drag = 0;
  activity.sort((a, b) => a - b);
  let index = 0,
    spoken = 0;
  const words = events.words ?? [];
  let peak = 0;
  for (const n of wave) peak = Math.max(peak, n);
  if (peak < 0.002) return parts;
  const threshold = Math.max(0.002, Math.min(0.025, peak * 0.045));
  for (let i = 0; i <= wave.length; i++) {
    if (wave[i] < threshold) {
      if (quiet < 0) quiet = i;
      continue;
    }
    if (quiet >= 0 && i - quiet >= 1.35 * WAVE_HZ) {
      const start = quiet / WAVE_HZ + 0.28,
        end = i / WAVE_HZ - 0.28;
      while (activity[index] < start) index++;
      while (words[spoken]?.end <= start) spoken++;
      while (held[drag]?.[1] <= start) drag++;
      if (!(activity[index] <= end) && !(words[spoken]?.start < end) && !(held[drag]?.[0] < end)) parts.push({ start, end });
    }
    quiet = -1;
  }
  return parts;
}

/** A quiet typing run can be sped up without changing the pitch of narration. */
export function quietTyping(events: ScreenEvents, wave: number[] | null, rate: number): Speed[] {
  // Only a take with no enabled audio (null) can be sped up without a complete waveform.
  return typingParts(events.keys ?? [])
    .filter(
      ({ start, end }) =>
        !events.words?.some((w) => w.start < end && w.end > start) &&
        (!wave || (wave.length >= Math.ceil(end * WAVE_HZ) &&
          !wave.slice(Math.floor(start * WAVE_HZ), Math.ceil(end * WAVE_HZ)).some((n) => n > 0.035))),
    )
    .map(({ start, end }) => ({ start, end, rate }));
}

export function styleOf(look: ScreenLook): Partial<ScreenLook> {
  // Only visual preferences. Never copy another take's cuts, transcript, key visibility or overlay positions.
  const fields = [
    "follow",
    "zoomDuration",
    "pointer",
    "smooth",
    "hideIdle",
    "idleDelay",
    "clickRings",
    "pointerHidden",
    "arrowOnly",
    "background",
    "color",
    "stops",
    "padding",
    "radius",
    "shadow",
    "shadowAmount",
    "shape",
    "fill",
    "zoomFit",
    "camera",
    "panDuration",
    "stabilize",
    "stableShape",
    "tilt",
    "motionBlur",
    "ending",
    "inputLabels",
    "avoidCamera",
    "keySize",
    "keyPosition",
    "keyDuration",
    "captionSize",
    "captionColour",
    "voicePolish",
  ] as const;
  return Object.fromEntries(fields.map((k) => [k, look[k]]));
}
