import type { Segment, TimedWord } from "../library/transcribe";

type Gap = { start_s: number; end_s: number; duration_s: number };
export type VoiceRange = { in_s: number; out_s: number };
type Timing = {
  basis: "waveform" | "words" | "segments";
  resolution_s?: number;
  leading_s: number;
  trailing_s: number | null;
  /** The chosen range starts or ends while the voice is sounding: a clipped word or a sliver of the next one. */
  cuts_into_sound?: ("in" | "out")[];
  pauses: Gap[];
};
const seconds = (n: number) => Math.round(n * 1000) / 1000;

export function hasWaveform(wave: unknown): wave is { perSecond: number; peaks: number[] } {
  const { perSecond, peaks } = (wave ?? {}) as { perSecond?: number; peaks?: number[] };
  return typeof perSecond === "number" && Number.isFinite(perSecond) && perSecond > 0 &&
    Array.isArray(peaks) && peaks.length > 0 && peaks.every(p => Number.isFinite(p) && p >= 0 && p <= 1);
}

/** Use the library's measured peaks on dry narration. A transcript is a fallback, never proof of silence. */
export function voiceTiming(wave: unknown, words: TimedWord[] | null, segments: Segment[], duration: number | undefined, minimum: number, range?: VoiceRange): Timing | null {
  const measured = hasWaveform(wave);
  const perSecond = measured ? wave.perSecond : 0;
  if (range && (range.in_s < 0 || range.out_s <= range.in_s ||
      (duration != null && duration > 0 && range.out_s > duration + 0.001) ||
      (measured && range.out_s > (wave.peaks.length + 1) / perSecond))) return null;
  const pauses: Gap[] = [];
  let first: number | undefined;
  let end = 0;
  function sound(a: number, b: number) {
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b <= a) return;
    if (range) {
      a = Math.max(a, range.in_s);
      b = Math.min(b, range.out_s);
      if (b <= a) return;
    }
    if (first !== undefined && seconds(a - end) >= minimum)
      pauses.push({ start_s: seconds(end), end_s: seconds(a), duration_s: seconds(a - end) });
    first ??= a;
    end = Math.max(end, b);
  }
  if (measured) {
    // Approximately -41 dBFS. A peak can occupy any part of its bin, so this undercounts quiet at both edges.
    const { peaks } = wave;
    peaks.forEach((p, i) => { if (p > 0.009) sound(i / perSecond, (i + 1) / perSecond); });
    duration = duration && Math.abs(duration - peaks.length / perSecond) <= 1 / perSecond ? duration : peaks.length / perSecond;
  } else if (words?.length) {
    for (const w of words) sound(w.s, w.e);
  } else {
    for (const s of segments) sound(s.start, s.end);
  }
  if (first === undefined) return null;
  if (range) duration = range.out_s;
  // Only a measured waveform can say this. Word times drift by more than the sliver that is heard.
  const loud = (bin: number) => measured && (wave.peaks[bin] ?? 0) > 0.009;
  const cuts = range ? [
    ...(range.in_s > 0 && loud(Math.floor(range.in_s * perSecond + 1e-6)) ? ["in" as const] : []),
    ...(loud(Math.ceil(range.out_s * perSecond - 1e-6) - 1) ? ["out" as const] : []),
  ] : [];
  return {
    basis: measured ? "waveform" : words?.length ? "words" : "segments",
    ...(measured ? { resolution_s: seconds(1 / perSecond) } : {}),
    leading_s: seconds(first - (range?.in_s ?? 0)),
    trailing_s: duration && duration >= end - (measured ? 1 / perSecond : 0) ? seconds(Math.max(0, duration - end)) : null,
    ...(cuts.length ? { cuts_into_sound: cuts } : {}),
    pauses,
  };
}

/** A fully measured quiet interval still has evidence even though it has no speech handles. */
export function timingEvidence(timing: Timing | null, wave: unknown, duration?: number, range?: VoiceRange) {
  if (timing) return timing.basis === "waveform" ? "measured_peaks" : "transcript_estimate";
  if (!hasWaveform(wave)) return "unknown";
  const end = range?.out_s ?? duration ?? wave.peaks.length / wave.perSecond;
  if (end > wave.peaks.length / wave.perSecond || (duration && end > duration)) return "unknown";
  return "measured_quiet";
}

/** Leading and trailing quiet within the selected ranges. Never bridge a missing recording or assume its handles are zero. */
export function joinTimings(takes: (Timing | null)[], padding: number[], minimum: number) {
  return takes.slice(1).map((take, i) => {
    const tail = takes[i]?.trailing_s;
    const head = take?.leading_s;
    const extra = padding[i] ?? 0;
    const gap = tail == null || head == null ? null : seconds(tail + extra + head);
    const clipped = takes[i]?.cuts_into_sound?.includes("out") || take?.cuts_into_sound?.includes("in");
    return { after_part: i + 1, padding_s: extra, total_s: gap, review: !!clipped || gap == null || gap < 0 || gap >= minimum };
  });
}
