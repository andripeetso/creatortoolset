import { isStillSource, trackIdsOf, type Item, type Timeline, type TimelineSource } from "../../contracts/editor";
import type { EditPolicy } from "../../contracts/editor-policy";
import type { TimedWord } from "../library/transcribe";
import { clock } from "../library/look";

/** True when a clip is an edit-owned animated card/visualizer video (not a still, freeze, or flattened baked plate). */
export function isAnimatedGraphicSource(src: Pick<TimelineSource, "file" | "dur" | "mediaKind"> | undefined, item?: Pick<Item, "freeze">): boolean {
  if (item?.freeze || !src?.file || isStillSource(src)) return false;
  return !src.file.startsWith("baked/");
}

/**
 * Speech-synced editing rhythm: word/pause beat extraction, varied-tempo cover windowing (replacing robotic
 * equal-length slices), and deterministic pacing diagnostics (flat-pacing runs, mid-word visual cuts, static stretches)
 * for QA and the Director's pass. Pure, sub-millisecond, zero I/O.
 */

export interface TimelineWord {
  w: string;
  /** Start time on the timeline, in seconds. */
  at: number;
  /** End time on the timeline, in seconds. */
  end: number;
}

export interface SpeechPhrase {
  from: number;
  to: number;
  /** Silence gap to the next spoken word (or end of cut), in seconds. */
  pauseAfter: number;
  text: string;
  words: TimelineWord[];
}

export interface CoverSlot {
  rec: number;
  len: number;
  text: string;
}

export interface VisualShot {
  from: number;
  to: number;
  durS: number;
  track: string;
  src: string;
}

export interface FlatRun {
  from: number;
  to: number;
  count: number;
  avgS: number;
}

export interface MidWordCut {
  at: number;
  word: string;
}

export interface StaticStretch {
  from: number;
  to: number;
  durS: number;
}

export interface RhythmReport {
  shotCount: number;
  durationS: number;
  avgShotS: number;
  minShotS: number;
  maxShotS: number;
  flatRuns: FlatRun[];
  midWordCuts: MidWordCut[];
  staticStretches: StaticStretch[];
  beats: { from: number; to: number; pauseAfter: number; text: string }[];
  summary: string;
}

const speedOf = (i: Pick<Item, "speed">): number =>
  typeof i.speed === "number" && Number.isFinite(i.speed) && i.speed > 0 ? i.speed : 1;

const isHiddenOrOff = (tl: Timeline, track: string, i: Item): boolean =>
  i.enabled === false ||
  !!tl.tracks[track as keyof Timeline["tracks"]]?.mute ||
  (track.startsWith("V") && track !== "V1" && !!tl.tracks[track as keyof Timeline["tracks"]]?.hidden);

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Earlier transcripts used display names for the same source timestamps. */
export function sourceWord(raw: (Partial<TimedWord> & { text?: string; start?: number; end?: number }) | null): TimedWord | undefined {
  if (!raw) return;
  const w = (typeof raw.w === "string" ? raw.w : typeof raw.text === "string" ? raw.text : "").trim();
  const s = typeof raw.s === "number" ? raw.s : raw.start;
  const e = typeof raw.e === "number" ? raw.e : raw.end;
  if (w && s !== undefined && e !== undefined && Number.isFinite(s) && Number.isFinite(e) && e > s) return { w, s, e };
}

/** Maps A1 spoken word transcripts onto timeline seconds, respecting clip trim, speed, and mute/disabled state. */
export function timelineWords(tl: Timeline, spoken: Record<string, TimedWord[]>): TimelineWord[] {
  if (!tl.fps || tl.fps <= 0) return [];
  const out: TimelineWord[] = [];
  const items = [...(tl.tracks.A1?.items ?? [])].sort((a, b) => a.rec - b.rec);
  for (const a of items) {
    if (isHiddenOrOff(tl, "A1", a)) continue;
    const list = spoken[a.src];
    if (!list?.length) continue;
    const sfps = tl.sources[a.src]?.fps || tl.fps;
    const spd = speedOf(a);
    const s0 = a.in / sfps;
    const s1 = s0 + (a.len / tl.fps) * spd;
    const recS = a.rec / tl.fps;
    const endS = (a.rec + a.len) / tl.fps;
    for (const raw of list) {
      const word = sourceWord(raw);
      if (!word || word.e <= s0 || word.s >= s1) continue;
      const at = Math.max(recS, recS + (word.s - s0) / spd);
      const end = Math.min(endS, recS + (word.e - s0) / spd);
      if (end > at) out.push({ w: word.w, at, end });
    }
  }
  return out.sort((a, b) => a.at - b.at || a.end - b.end);
}

/** Pause threshold (seconds) that marks a natural breath / phrase break. */
const PAUSE_BREAK_S = 0.2;
const STRONG_PAUSE_S = 0.35;
const CLAUSE_MIN_S = 0.75;
/** Multilingual sentence/clause boundaries (Latin, CJK, Arabic, Devanagari, ellipsis, optional closing quotes/brackets). */
const HARD_PUNCT = /[.?!;:—–。？！；：।؟…]["'”’»」』)\]]*$/u;
const SOFT_PUNCT = /[,،、，]["'”’»」』)\]]*$/u;
/** True when a word begins a new sentence/clause after punctuation or uppercase turn (works across bicameral scripts). */
const STARTS_CLAUSE = /^["'“‘«「『(\[]*\p{Lu}/u;

/** Groups timeline words into natural spoken phrases split on breath pauses and multilingual clause/sentence punctuation. */
export function speechPhrases(words: TimelineWord[], endS: number): SpeechPhrase[] {
  if (!words.length) return [];
  const phrases: SpeechPhrase[] = [];
  let cur: TimelineWord[] = [words[0]!];
  const flush = (nextAt: number) => {
    const first = cur[0]!;
    const last = cur.at(-1)!;
    phrases.push({
      from: round2(first.at),
      to: round2(last.end),
      pauseAfter: round2(Math.max(0, nextAt - last.end)),
      text: cur.map((x) => x.w).join(" "),
      words: cur,
    });
  };
  for (let i = 1; i < words.length; i++) {
    const prev = words[i - 1]!;
    const next = words[i]!;
    const gap = next.at - prev.end;
    const span = prev.end - cur[0]!.at;
    const shouldSplit =
      gap >= PAUSE_BREAK_S ||
      HARD_PUNCT.test(prev.w) ||
      (SOFT_PUNCT.test(prev.w) && span >= CLAUSE_MIN_S);
    if (shouldSplit) {
      flush(next.at);
      cur = [next];
    } else {
      cur.push(next);
    }
  }
  flush(Math.max(endS, cur.at(-1)!.end));
  return phrases;
}

interface CutPoint {
  frame: number;
  score: number;
}

/**
 * Varied-tempo, speech-synced cover windows for voiceover-only timelines:
 * - Every internal cut snaps cleanly to a breath pause or multilingual punctuation/clause boundary (never mid-word).
 * - Hook (first ~5 s) runs snappier (~1.6 s target) than body (~2.5 s target).
 * - Anti-monotony modulation prevents flat identical-length runs (like 2.4 s / 2.4 s / 2.4 s).
 * Returns null when no spoken words map onto A1 so callers can fall back cleanly to marker-based slicing.
 */
export function rhythmicCoverWindows(
  tl: Timeline,
  spoken: Record<string, TimedWord[]>,
  minFrames: number,
  policy?: Pick<EditPolicy, "brollCadence" | "qaRules"> | null,
): CoverSlot[] | null {
  const end = Math.max(0, ...tl.tracks.V1.items.map((i) => i.rec + i.len), ...(tl.tracks.A1?.items ?? []).map((i) => i.rec + i.len));
  if (end <= 0 || tl.fps <= 0) return null;
  const words = timelineWords(tl, spoken);
  if (!words.length) return null;

  const fps = tl.fps;
  const minF = Math.max(1, Math.min(minFrames, end));
  if (end <= minF * 2) {
    return [{ rec: 0, len: end, text: words.map((w) => w.w).join(" ") }];
  }

  const markerFrames = tl.markers.map((m) => m.rec);
  const nearMarker = (f: number) => markerFrames.some((m) => Math.abs(m - f) <= Math.round(0.25 * fps));

  // Build strictly ascending candidate cut frames between non-overlapping consecutive words using language-agnostic
  // pauses, multilingual sentence/clause punctuation, and timeline markers (never relying on English-only pivot words)
  const cuts: CutPoint[] = [];
  for (let i = 0; i < words.length - 1; i++) {
    const prev = words[i]!;
    const next = words[i + 1]!;
    if (next.at < prev.end - MID_WORD_MARGIN_S) continue; // overlapping alignment: never slice through prev
    const gap = Math.max(0, next.at - prev.end);
    // Place cut slightly before next word onset (or midpoint of a short pause) so the visual lands crisp on speech
    const cutS = gap > 0.04 ? prev.end + Math.min(gap * 0.5, 0.14) : Math.max(prev.end, next.at);
    const frame = Math.max(1, Math.min(end - 1, Math.round(cutS * fps)));
    if (cuts.length && frame <= cuts.at(-1)!.frame) continue;

    let score = 0;
    if (gap >= STRONG_PAUSE_S) score += 6;
    else if (gap >= PAUSE_BREAK_S) score += 4;
    else if (gap >= 0.12) score += 2.2;
    else if (gap >= 0.08) score += 1.5;
    if (HARD_PUNCT.test(prev.w)) score += 5;
    else if (SOFT_PUNCT.test(prev.w)) score += 3;
    else if (gap >= 0.08 && STARTS_CLAUSE.test(next.w)) score += 1.2;
    if (nearMarker(frame)) score += 2;
    cuts.push({ frame, score });
  }

  const textIn = (a: number, b: number) => {
    const aS = a / fps;
    const bS = b / fps;
    return words
      .filter((w) => {
        const mid = (w.at + w.end) / 2;
        return mid >= aS && mid < bS;
      })
      .map((w) => w.w)
      .join(" ");
  };

  const slots: CoverSlot[] = [];
  const durs: number[] = [];
  let cur = 0;
  const cadMinS = policy?.brollCadence?.minS;
  const cadMaxS = policy?.brollCadence?.maxS;

  while (cur < end) {
    const rem = end - cur;
    const curS = cur / fps;
    const inHook = curS < 5;
    const minWindowF = Math.max(minF, Math.round((cadMinS ?? (inHook ? 0.85 : 0.95)) * fps));
    const maxWindowF = Math.max(minWindowF + 1, Math.round((cadMaxS ?? (inHook ? 2.4 : 4.2)) * fps));

    // If remaining span fits comfortably in one final shot (or cannot split without creating a tiny tail), take it all
    if (rem <= maxWindowF || rem < minWindowF * 2) {
      slots.push({ rec: cur, len: rem, text: textIn(cur, end) });
      break;
    }

    // Target duration with deliberate rhythmic variation (anti-monotony)
    let targetS = inHook ? 1.55 : 2.55;
    const prev = durs.at(-1);
    const prev2 = durs.at(-2);
    if (!inHook && prev !== undefined) {
      if (prev >= 3.0) targetS = 1.65;
      else if (prev <= 1.55 && (prev2 === undefined || prev2 < 2.8)) targetS = 3.15;
      else if (prev2 !== undefined && Math.abs(prev - prev2) < 0.35) {
        // Break emerging metronome by alternating shorter/longer beat
        targetS = prev >= 2.2 ? 1.5 : 3.25;
      }
    }

    const lo = cur + minWindowF;
    const hi = Math.min(cur + maxWindowF, end - minWindowF);

    let best: CutPoint | null = null;
    let bestVal = -Infinity;
    for (const c of cuts) {
      if (c.frame < lo) continue;
      if (c.frame > hi) break;
      const durS = (c.frame - cur) / fps;
      let val = c.score - Math.abs(durS - targetS) * 1.65;
      // Extra penalty if this exact duration would create a 3rd nearly identical cut in a row
      if (prev !== undefined && prev2 !== undefined && Math.abs(prev - prev2) < 0.35 && Math.abs(durS - prev) < 0.35) {
        val -= 3.5;
      }
      if (val > bestVal) {
        bestVal = val;
        best = c;
      }
    }

    // If no inter-word cut exists inside [lo, hi] (e.g., long silence or single drawn-out segment), pick the closest
    // inter-word boundary just past hi if still reasonable, else fall back to target frame cleanly.
    let nextFrame: number;
    if (best) {
      nextFrame = best.frame;
    } else {
      const afterHi = cuts.find((c) => c.frame > hi && c.frame <= end - minWindowF && c.frame - cur <= Math.round(5.2 * fps));
      nextFrame = afterHi ? afterHi.frame : Math.min(end - minWindowF, cur + Math.round(targetS * fps));
    }

    if (nextFrame <= cur || nextFrame >= end) {
      slots.push({ rec: cur, len: rem, text: textIn(cur, end) });
      break;
    }
    const len = nextFrame - cur;
    slots.push({ rec: cur, len, text: textIn(cur, nextFrame) });
    durs.push(len / fps);
    cur = nextFrame;
  }

  return slots;
}

/** Visible topmost opaque visual shots across V1..V9, ignoring hidden/disabled tracks and alpha/PiP overlays. */
export function visualShots(tl: Timeline): VisualShot[] {
  if (!tl.fps || tl.fps <= 0) return [];
  const vTracks = trackIdsOf(tl.tracks, "V"); // V1..V9
  const activeByTrack = vTracks.map((t) => ({
    track: t,
    items: (tl.tracks[t]?.items ?? []).filter((i) => !isHiddenOrOff(tl, t, i)),
  }));
  const edges = new Set<number>();
  for (const { items } of activeByTrack) {
    for (const i of items) {
      edges.add(i.rec);
      edges.add(i.rec + i.len);
    }
  }
  const pts = [...edges].sort((a, b) => a - b);
  const out: VisualShot[] = [];
  for (let k = 0; k < pts.length - 1; k++) {
    const a = pts[k]!;
    const b = pts[k + 1]!;
    if (b <= a) continue;
    // Top-down: topmost opaque clip covers lower tracks
    let hit: { track: string; item: Item } | null = null;
    for (let ti = activeByTrack.length - 1; ti >= 0; ti--) {
      const t = activeByTrack[ti]!;
      const item = t.items.find((i) => i.rec <= a && i.rec + i.len >= b);
      if (!item) continue;
      const src = tl.sources[item.src] as { alpha?: boolean; w?: number; h?: number } | undefined;
      const isOverlay = t.track !== "V1" && (!!src?.alpha || (item.zoom ?? 1) < 1);
      if (isOverlay && ti > 0) continue;
      if (t.track === "V1" && src && (!src.w || !src.h)) continue; // voice-only V1 has no picture
      hit = { track: t.track, item };
      break;
    }
    if (!hit) continue;
    const from = a / tl.fps;
    const to = b / tl.fps;
    const prev = out.at(-1);
    if (prev && prev.track === hit.track && prev.src === hit.item.src && Math.abs(prev.to - from) < 1e-4) {
      prev.to = to;
      prev.durS = prev.to - prev.from;
    } else {
      out.push({ from, to, durS: to - from, track: hit.track, src: hit.item.src });
    }
  }
  return out;
}

const FLAT_MIN_RUN = 4;
const FLAT_MAX_SPREAD_S = 0.35;
const FLAT_MIN_AVG_S = 1.25;
const MID_WORD_MARGIN_S = 0.08;
const STATIC_MAX_S = 5.0;

/**
 * Deterministic rhythm diagnostics for any timeline + spoken transcript:
 * detects flat metronomic pacing, mid-word visual cuts, long static stretches, and builds a spoken beat sheet.
 * Honors `policy.qaRules.allowBeatMetronome` (skips FLAT_MIN_RUN warnings) and `policy.qaRules.allowLongHolds`
 * (skips STATIC_MAX_S warnings).
 */
export function rhythmReport(
  tl: Timeline,
  spoken: Record<string, TimedWord[]> = {},
  policy?: Pick<EditPolicy, "qaRules"> | null,
): RhythmReport {
  const fps = tl.fps || 30;
  const shots = visualShots(tl);
  const endFrame = Math.max(
    0,
    ...trackIdsOf(tl.tracks, "V").flatMap((t) => (tl.tracks[t]?.items ?? []).map((i) => i.rec + i.len)),
    ...(tl.tracks.A1?.items ?? []).map((i) => i.rec + i.len),
  );
  const durationS = round2(endFrame / fps);
  const words = timelineWords(tl, spoken);
  const phrases = speechPhrases(words, durationS);

  const durs = shots.map((s) => s.durS);
  const avgShotS = durs.length ? round2(durs.reduce((a, b) => a + b, 0) / durs.length) : 0;
  const minShotS = durs.length ? round2(Math.min(...durs)) : 0;
  const maxShotS = durs.length ? round2(Math.max(...durs)) : 0;

  // 1) Flat-pacing runs: >= 4 consecutive visual shots with nearly identical length (excluding rapid <1.25s montages)
  // Skipped when policy.qaRules.allowBeatMetronome is true (e.g. music montages, visualizers, slideshows)
  const flatRuns: FlatRun[] = [];
  if (!policy?.qaRules.allowBeatMetronome) {
    let i = 0;
    while (i <= shots.length - FLAT_MIN_RUN) {
      let j = i;
      let lo = shots[i]!.durS;
      let hi = shots[i]!.durS;
      while (j + 1 < shots.length) {
        const d = shots[j + 1]!.durS;
        const nLo = Math.min(lo, d);
        const nHi = Math.max(hi, d);
        if (nHi - nLo <= FLAT_MAX_SPREAD_S) {
          lo = nLo;
          hi = nHi;
          j++;
        } else {
          break;
        }
      }
      const count = j - i + 1;
      if (count >= FLAT_MIN_RUN) {
        const avg = shots.slice(i, j + 1).reduce((s, x) => s + x.durS, 0) / count;
        if (avg >= FLAT_MIN_AVG_S) {
          flatRuns.push({
            from: round2(shots[i]!.from),
            to: round2(shots[j]!.to),
            count,
            avgS: round2(avg),
          });
          i = j + 1;
          continue;
        }
      }
      i++;
    }
  }

  // 2) Mid-word visual cuts on V2..V9 (cutaways/cards slicing through the middle of a spoken word)
  const midWordCuts: MidWordCut[] = [];
  if (words.length) {
    const overlayEdges = new Set<number>();
    for (const t of trackIdsOf(tl.tracks, "V", true)) {
      for (const item of tl.tracks[t]?.items ?? []) {
        if (isHiddenOrOff(tl, t, item)) continue;
        if (item.rec > 2 && item.rec < endFrame - 2) overlayEdges.add(item.rec);
        const endF = item.rec + item.len;
        if (endF > 2 && endF < endFrame - 2) overlayEdges.add(endF);
      }
    }
    const seen = new Set<string>();
    for (const f of [...overlayEdges].sort((a, b) => a - b)) {
      const atS = f / fps;
      const w = words.find((x) => atS > x.at + MID_WORD_MARGIN_S && atS < x.end - MID_WORD_MARGIN_S);
      if (w) {
        const key = `${round2(atS)}:${w.w}`;
        if (!seen.has(key)) {
          seen.add(key);
          midWordCuts.push({ at: round2(atS), word: w.w });
        }
      }
    }
  }

  // 3) Static stretches (>= 5 s with no visual cut, overlay start/end, or SFX on short-form cuts <= 180 s)
  // Skipped when policy.qaRules.allowLongHolds is true (e.g. vlogs, YouTube, documentaries, podcasts, screen demos)
  // and on spans covered by a visible animated card/visualizer (internal animation is checked directly by dense Vision critique).
  const staticStretches: StaticStretch[] = [];
  if (!policy?.qaRules.allowLongHolds && durationS > 0 && durationS <= 180) {
    const vTracks = trackIdsOf(tl.tracks, "V");
    const trackRank = (t: string) => vTracks.indexOf(t as (typeof vTracks)[number]);
    const events = new Set<number>([0, durationS]);
    const animatedSpans: { rank: number; fromS: number; toS: number }[] = [];
    for (const s of shots) {
      events.add(round2(s.from));
      events.add(round2(s.to));
    }
    for (const t of vTracks) {
      const rank = trackRank(t);
      for (const item of tl.tracks[t]?.items ?? []) {
        if (isHiddenOrOff(tl, t, item)) continue;
        const fromS = round2(item.rec / fps);
        const toS = round2((item.rec + item.len) / fps);
        if (t !== "V1") {
          events.add(fromS);
          events.add(toS);
        }
        if (isAnimatedGraphicSource(tl.sources[item.src], item)) {
          animatedSpans.push({ rank, fromS, toS });
        }
      }
    }
    for (const t of trackIdsOf(tl.tracks, "A")) {
      if (t === "A1" || t === "A2") continue;
      for (const sfx of tl.tracks[t]?.items ?? []) {
        if (isHiddenOrOff(tl, t, sfx)) continue;
        events.add(round2(sfx.rec / fps));
      }
    }
    const coveredByAnimation = (a: number, b: number) => {
      const mid = (a + b) / 2;
      const top = shots.find((s) => s.from <= mid + 0.05 && s.to >= mid - 0.05);
      const topRank = top ? trackRank(top.track) : -1;
      return animatedSpans.some((sp) => sp.rank >= topRank && sp.fromS <= a + 0.05 && sp.toS >= b - 0.05);
    };
    const pts = [...events].sort((a, b) => a - b);
    for (let k = 0; k < pts.length - 1; k++) {
      const a = pts[k]!;
      const b = pts[k + 1]!;
      if (b - a >= STATIC_MAX_S && !coveredByAnimation(a, b)) {
        staticStretches.push({ from: a, to: b, durS: round2(b - a) });
      }
    }
  }

  const parts: string[] = [
    shots.length
      ? `${shots.length} visual ${shots.length === 1 ? "shot" : "shots"} (avg ${avgShotS.toFixed(1)}s, range ${minShotS.toFixed(1)}–${maxShotS.toFixed(1)}s)`
      : `0 visual shots on ${durationS.toFixed(1)}s cut`,
  ];
  if (flatRuns.length) {
    parts.push(
      `FLAT PACING: ${flatRuns
        .slice(0, 3)
        .map((r) => `${r.count} nearly equal cuts (~${r.avgS.toFixed(1)}s) at ${clock(r.from)}–${clock(r.to)}`)
        .join("; ")}`,
    );
  }
  if (midWordCuts.length) {
    parts.push(
      `${midWordCuts.length} mid-word visual ${midWordCuts.length === 1 ? "cut" : "cuts"} (${midWordCuts
        .slice(0, 4)
        .map((c) => `"${c.word}" at ${clock(c.at)}`)
        .join(", ")})`,
    );
  }
  if (staticStretches.length) {
    parts.push(
      `${staticStretches.length} long static ${staticStretches.length === 1 ? "stretch" : "stretches"} (${staticStretches
        .slice(0, 3)
        .map((s) => `${s.durS.toFixed(1)}s at ${clock(s.from)}–${clock(s.to)}`)
        .join(", ")})`,
    );
  }

  return {
    shotCount: shots.length,
    durationS,
    avgShotS,
    minShotS,
    maxShotS,
    flatRuns,
    midWordCuts,
    staticStretches,
    beats: phrases.map((p) => ({ from: p.from, to: p.to, pauseAfter: p.pauseAfter, text: p.text })),
    summary: parts.join(" · "),
  };
}

/** Compact rhythm + spoken beat sheet block for the Director's pass so Claude can choreograph cuts, animations, and SFX. */
export function formatRhythmForPrompt(report: RhythmReport, maxBeats = 28): string {
  const lines = [`Rhythm check: ${report.summary}.`];
  if (report.beats.length) {
    const shown = report.beats.slice(0, maxBeats);
    const beatLines = shown.map(
      (b) =>
        `  ${b.from.toFixed(2)}–${b.to.toFixed(2)}s${b.pauseAfter >= PAUSE_BREAK_S ? ` [pause ${b.pauseAfter.toFixed(2)}s]` : ""}: ${JSON.stringify(b.text.slice(0, 120))}`,
    );
    const tail = report.beats.length > shown.length ? `\n  … (+${report.beats.length - shown.length} more beats; use editor_view with from_s/to_s for exact words)` : "";
    lines.push(`Spoken beat sheet (align cuts, animations, and SFX to these phrase/pause boundaries):\n${beatLines.join("\n")}${tail}`);
  }
  return lines.join("\n");
}
