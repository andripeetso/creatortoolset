import { existsSync } from "node:fs";
import { runMediaTool } from "../library/media/run";

/**
 * Fast deterministic audio loudness & true-peak QC using FFmpeg's EBU R128 filter.
 * Runs full-file analysis on normal edits (<= 10 min) and bounded multi-window sampling on
 * long-form edits (> 10 min) so even a 34-minute vlog finishes in < 3 s. Degrades gracefully
 * when FFmpeg is unavailable, fails, or times out.
 */

export type AudioQcIssueCode = "CLIPPING" | "TOO_LOUD" | "TOO_QUIET" | "SFX_SPIKE" | "SILENT" | "DEAD_AIR";

export interface AudioQcIssue {
  code: AudioQcIssueCode;
  detail: string;
  atS?: number;
}

export interface SpeechVsBedMetrics {
  /** Mean momentary loudness (LUFS) during active speech spans. */
  speechLufs: number;
  /** Mean momentary loudness (LUFS) during audible non-speech bed spans (> -65 LUFS). */
  bedLufs: number;
  /** `speechLufs - bedLufs` in dB (higher = clearer dialogue separation over bed). */
  separationDb: number;
  speechSamples: number;
  bedSamples: number;
}

export interface AudioQcReport {
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  maxShortTermLufs: number | null;
  maxMomentaryLufs: number | null;
  lraLu: number | null;
  sampled: boolean;
  issues: AudioQcIssue[];
  /** Speech vs non-speech bed loudness separation when timeline speech spans are supplied. */
  speechVsBed?: SpeechVsBedMetrics;
  /** True when Audio QC could not run (missing file, aborted, timed out, or media-tool error). */
  unchecked?: boolean;
  /** Human-readable reason when `unchecked` is true. */
  error?: string;
}

export interface AudioQcWindow {
  startS: number;
  durationS: number;
}

export const AUDIO_QC_THRESHOLDS = {
  clippingDbtp: -1.0,
  tooLoudLufs: -10.5,
  tooQuietLufs: -22.0,
  quietFloorLufs: -60.0,
  spikeFloorLufs: -50.0,
  sfxSpikeDeltaLu: 9.0,
  sfxMomentarySpikeDeltaLu: 11.0,
  sfxPeakSpikeDeltaDb: 18.0,
  sfxPeakSpikeMinDbtp: -3.0,
  sfxTransientPeakDeltaDb: 12.5,
  sfxTransientMomentaryDeltaLu: 6.0,
  sfxLimitedMomentarySpikeDeltaLu: 8.5,
  silentLufs: -60.0,
  // no sound at all (a muted or missing clip; a quiet room is far louder), for this long in the middle of a video
  deadAirLufs: -70.0,
  deadAirMinS: 3.0,
  longVideoThresholdS: 600,
  edgeSampleS: 15,
  interiorSampleS: 30,
  maxInteriorSamples: 5,
  defaultTimeoutMs: 20_000,
} as const;

const EMPTY_REPORT: AudioQcReport = {
  integratedLufs: null,
  truePeakDbtp: null,
  maxShortTermLufs: null,
  maxMomentaryLufs: null,
  lraLu: null,
  sampled: false,
  issues: [],
};

const uncheckedReport = (error: string): AudioQcReport => ({
  ...EMPTY_REPORT,
  issues: [],
  unchecked: true,
  error,
});

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Computes bounded sampling windows for long videos (`durationS > 600`):
 * first 15 s, up to 5 evenly-spaced 30 s interior windows, and last 15 s.
 * Returns an empty array for videos `<= 600 s` (meaning run a single full-file pass).
 */
export function audioQcSampleWindows(durationS: number): AudioQcWindow[] {
  if (!Number.isFinite(durationS) || durationS <= AUDIO_QC_THRESHOLDS.longVideoThresholdS) {
    return [];
  }
  const edge = AUDIO_QC_THRESHOLDS.edgeSampleS;
  const winLen = AUDIO_QC_THRESHOLDS.interiorSampleS;
  const interiorStart = edge;
  const interiorEnd = durationS - edge;
  const interiorLen = Math.max(0, interiorEnd - interiorStart);
  const count = Math.min(AUDIO_QC_THRESHOLDS.maxInteriorSamples, Math.floor(interiorLen / winLen));

  const windows: AudioQcWindow[] = [{ startS: 0, durationS: edge }];
  if (count > 0) {
    for (let k = 0; k < count; k++) {
      const center = interiorStart + ((k + 1) / (count + 1)) * interiorLen;
      const startS = Math.max(interiorStart, Math.min(interiorEnd - winLen, center - winLen / 2));
      windows.push({ startS: round2(startS), durationS: winLen });
    }
  }
  windows.push({ startS: round2(Math.max(0, durationS - edge)), durationS: edge });
  return windows;
}

/** Maps a timestamp from concatenated sampled audio back to the original media timeline (seconds). */
export function mapSampledTimestamp(concatS: number, windows: AudioQcWindow[]): number {
  if (!windows.length || !Number.isFinite(concatS) || concatS < 0) return Math.max(0, concatS || 0);
  let remaining = concatS;
  for (const w of windows) {
    if (remaining <= w.durationS) return round2(w.startS + remaining);
    remaining -= w.durationS;
  }
  const last = windows[windows.length - 1]!;
  return round2(last.startS + last.durationS);
}

/** Extracts the maximum finite dB number from a channel list like `-1.2 -0.4` or `-inf -inf`. */
function maxFiniteDb(raw: string): number | null {
  let best: number | null = null;
  for (const tok of raw.trim().split(/\s+/)) {
    if (!tok || /^-?inf$/i.test(tok) || /^nan$/i.test(tok)) continue;
    const v = Number(tok);
    if (Number.isFinite(v) && (best === null || v > best)) best = v;
  }
  return best;
}

type SummarySection = "none" | "integrated" | "lra" | "true_peak" | "sample_peak";

interface Ebur128Accumulator {
  feedLine(line: string): void;
  finalize(opts?: {
    hasAudioClips?: boolean;
    sampled?: boolean;
    windows?: AudioQcWindow[];
    speechSpans?: Array<[number, number]>;
  }): AudioQcReport;
}

function mergeSpans(raw: Array<[number, number]>): Array<[number, number]> {
  const valid = raw
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .map(([a, b]) => [Math.max(0, a), Math.max(0, b)] as [number, number])
    .sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of valid) {
    const prev = out.at(-1);
    if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
    else out.push([a, b]);
  }
  return out;
}

function computeSpeechVsBed(
  samples: Array<{ t: number; m: number }>,
  rawSpans: Array<[number, number]>,
  windows?: AudioQcWindow[],
): SpeechVsBedMetrics | undefined {
  const spans = mergeSpans(rawSpans);
  if (!spans.length || !samples.length) return undefined;
  let speechSum = 0;
  let speechCount = 0;
  let bedSum = 0;
  let bedCount = 0;
  let spanIdx = 0;
  for (const s of samples) {
    const tS = windows?.length ? mapSampledTimestamp(s.t, windows) : s.t;
    while (spanIdx < spans.length && spans[spanIdx]![1] < tS) spanIdx++;
    const cur = spans[spanIdx];
    const inSpeech = cur !== undefined && tS >= cur[0] && tS <= cur[1];
    if (inSpeech) {
      if (s.m > -65) {
        speechSum += 10 ** (s.m / 10);
        speechCount++;
      }
    } else if (s.m > -65) {
      bedSum += 10 ** (s.m / 10);
      bedCount++;
    }
  }
  if (speechCount < 3 || bedCount < 3) return undefined;
  const speechLufs = round2(10 * Math.log10(speechSum / speechCount));
  const bedLufs = round2(10 * Math.log10(bedSum / bedCount));
  return {
    speechLufs,
    bedLufs,
    separationDb: round2(speechLufs - bedLufs),
    speechSamples: speechCount,
    bedSamples: bedCount,
  };
}

/** Streaming line-by-line EBU R128 parser shared by `parseEbur128Output` and `analyzeAudioQc`. */
function createEbur128Accumulator(trackMomentary = false): Ebur128Accumulator {
  let inSummary = false;
  let section: SummarySection = "none";

  let summaryI: number | null = null;
  let summaryLra: number | null = null;
  let summaryPeak: number | null = null;

  let lastFrameI: number | null = null;
  let lastFrameLra: number | null = null;
  let lastFrameTpk: number | null = null;

  let maxShortTermLufs: number | null = null;
  let maxShortTermAtS: number | undefined;

  let maxMomentaryLufs: number | null = null;
  let maxMomentaryAtS: number | undefined;

  let maxFramePeak: number | null = null;
  let maxFramePeakAtS: number | undefined;
  const momentarySamples: Array<{ t: number; m: number }> = [];

  // the longest stretch with no sound at all: a voice clip muted under a running picture went to Review twice unnoticed
  let quietFrom: number | null = null;
  let lastT = 0;
  let deadAir: { atS: number; lenS: number } | null = null;
  const closeQuiet = (t: number) => {
    if (quietFrom !== null && t - quietFrom > (deadAir?.lenS ?? 0)) deadAir = { atS: quietFrom, lenS: t - quietFrom };
    quietFrom = null;
  };

  const feedLine = (line: string) => {
    if (!line) return;

    if (/\bSummary:\s*$/i.test(line)) {
      inSummary = true;
      section = "none";
      summaryI = null;
      summaryLra = null;
      summaryPeak = null;
      return;
    }

    if (inSummary) {
      if (/^\s*Integrated loudness:/i.test(line)) {
        section = "integrated";
        return;
      }
      if (/^\s*Loudness range:/i.test(line)) {
        section = "lra";
        return;
      }
      if (/^\s*True peak:/i.test(line)) {
        section = "true_peak";
        return;
      }
      if (/^\s*Sample peak:/i.test(line)) {
        section = "sample_peak";
        return;
      }
      if (section === "integrated" || section === "none") {
        const m = /^\s*I:\s*([+-]?\d+(?:\.\d+)?)\s*LUFS\b/i.exec(line);
        if (m) {
          const v = Number(m[1]);
          if (Number.isFinite(v)) summaryI = v;
          return;
        }
      }
      if (section === "lra" || section === "none") {
        const m = /^\s*LRA:\s*([+-]?\d+(?:\.\d+)?)\s*LU\b/i.exec(line);
        if (m) {
          const v = Number(m[1]);
          if (Number.isFinite(v)) summaryLra = v;
          return;
        }
      }
      if (section === "true_peak" || section === "none") {
        const m = /^\s*Peak:\s*([+-]?\d+(?:\.\d+)?)\s*dB(?:FS|TP)\b/i.exec(line);
        if (m) {
          const v = Number(m[1]);
          if (Number.isFinite(v)) summaryPeak = v;
          return;
        }
      }
      if (/^\[out#/i.test(line) || /^size=/i.test(line)) {
        inSummary = false;
        section = "none";
      }
      return;
    }

    // Per-frame log line: `t: 3.199977 TARGET:-23 LUFS M: -14.0 S: -14.0 I: -14.0 LUFS LRA: 2.3 LU FTPK: -1.2 dBFS TPK: -1.2 dBFS`
    const tMatch = /\bt:\s*(\d+(?:\.\d+)?)\b/.exec(line);
    if (!tMatch) return;
    const t = Number(tMatch[1]);
    if (!Number.isFinite(t)) return;

    lastT = t;
    const mMatch = /\bM:\s*([+-]?\d+(?:\.\d+)?)\b/.exec(line);
    if (mMatch) {
      const mVal = Number(mMatch[1]);
      // the first 0.4 s read as digital silence in any file (the window is not filled yet)
      if (Number.isFinite(mVal) && t >= 0.5) {
        if (mVal <= AUDIO_QC_THRESHOLDS.deadAirLufs) quietFrom ??= t;
        else closeQuiet(t);
      }
      // Ignore FFmpeg's unfilled 400 ms window / digital-silence floor (-120.7 / -172.3)
      if (Number.isFinite(mVal) && mVal > -100) {
        if (trackMomentary && t >= 0.5) momentarySamples.push({ t, m: mVal });
        if (maxMomentaryLufs === null || mVal > maxMomentaryLufs) {
          maxMomentaryLufs = mVal;
          maxMomentaryAtS = t;
        }
      }
    }

    const sMatch = /\bS:\s*([+-]?\d+(?:\.\d+)?)\b/.exec(line);
    if (sMatch) {
      const sVal = Number(sMatch[1]);
      // Ignore FFmpeg's unfilled 3 s window / digital-silence floor (-120.7 / -172.3)
      if (Number.isFinite(sVal) && sVal > -100) {
        if (maxShortTermLufs === null || sVal > maxShortTermLufs) {
          maxShortTermLufs = sVal;
          maxShortTermAtS = t;
        }
      }
    }

    const iMatch = /\bI:\s*([+-]?\d+(?:\.\d+)?)\s*LUFS\b/i.exec(line);
    if (iMatch) {
      const iVal = Number(iMatch[1]);
      if (Number.isFinite(iVal)) lastFrameI = iVal;
    }

    const lraMatch = /\bLRA:\s*([+-]?\d+(?:\.\d+)?)\s*LU\b/i.exec(line);
    if (lraMatch) {
      const lraVal = Number(lraMatch[1]);
      if (Number.isFinite(lraVal)) lastFrameLra = lraVal;
    }

    const ftpkMatch = /\bFTPK:\s*([^T\r\n]+?)\s*dB(?:FS|TP)\b/i.exec(line);
    if (ftpkMatch) {
      const peak = maxFiniteDb(ftpkMatch[1]!);
      if (peak !== null && (maxFramePeak === null || peak > maxFramePeak)) {
        maxFramePeak = peak;
        maxFramePeakAtS = t;
      }
    }

    const tpkMatch = /\bTPK:\s*([^\r\n]+?)\s*dB(?:FS|TP)\b/i.exec(line);
    if (tpkMatch) {
      const tpk = maxFiniteDb(tpkMatch[1]!);
      if (tpk !== null) lastFrameTpk = tpk;
    }
  };

  const finalize = (opts?: {
    hasAudioClips?: boolean;
    sampled?: boolean;
    windows?: AudioQcWindow[];
    speechSpans?: Array<[number, number]>;
  }): AudioQcReport => {
    const integratedLufs = summaryI ?? lastFrameI;
    const truePeakDbtp = summaryPeak ?? lastFrameTpk;
    const lraLu = summaryLra ?? lastFrameLra;
    const sampled = Boolean(opts?.sampled || opts?.windows?.length);
    const mapTime = (t: number | undefined): number | undefined => {
      if (t === undefined || !Number.isFinite(t)) return undefined;
      return opts?.windows?.length ? mapSampledTimestamp(t, opts.windows) : round2(t);
    };

    const issues: AudioQcIssue[] = [];

    if (truePeakDbtp !== null && truePeakDbtp > AUDIO_QC_THRESHOLDS.clippingDbtp) {
      const atS = maxFramePeak !== null && maxFramePeak > AUDIO_QC_THRESHOLDS.clippingDbtp ? mapTime(maxFramePeakAtS) : undefined;
      issues.push({
        code: "CLIPPING",
        detail: `True peak reaches ${truePeakDbtp.toFixed(1)} dBTP (limit ${AUDIO_QC_THRESHOLDS.clippingDbtp.toFixed(1)} dBTP) — normalize SFX/audio mix and apply true-peak limiting`,
        ...(atS !== undefined ? { atS } : {}),
      });
    }

    if (integratedLufs !== null && integratedLufs > AUDIO_QC_THRESHOLDS.tooLoudLufs) {
      issues.push({
        code: "TOO_LOUD",
        detail: `Integrated loudness is ${integratedLufs.toFixed(1)} LUFS (max ${AUDIO_QC_THRESHOLDS.tooLoudLufs.toFixed(1)} LUFS) — lower mix gain toward -16 LUFS and apply true-peak limiting`,
      });
    }

    if (
      integratedLufs !== null &&
      integratedLufs > AUDIO_QC_THRESHOLDS.quietFloorLufs &&
      integratedLufs < AUDIO_QC_THRESHOLDS.tooQuietLufs
    ) {
      issues.push({
        code: "TOO_QUIET",
        detail: `Integrated loudness is ${integratedLufs.toFixed(1)} LUFS (min ${AUDIO_QC_THRESHOLDS.tooQuietLufs.toFixed(1)} LUFS) — raise dialogue/mix loudness toward -16 LUFS`,
      });
    }

    if (integratedLufs !== null && integratedLufs > AUDIO_QC_THRESHOLDS.spikeFloorLufs) {
      const stSpike =
        maxShortTermLufs !== null && maxShortTermLufs - integratedLufs > AUDIO_QC_THRESHOLDS.sfxSpikeDeltaLu;
      const momSpike =
        maxMomentaryLufs !== null && maxMomentaryLufs - integratedLufs > AUDIO_QC_THRESHOLDS.sfxMomentarySpikeDeltaLu;
      const peakSpike =
        maxFramePeak !== null &&
        maxFramePeak > AUDIO_QC_THRESHOLDS.sfxPeakSpikeMinDbtp &&
        (maxFramePeak - integratedLufs > AUDIO_QC_THRESHOLDS.sfxPeakSpikeDeltaDb ||
          (maxMomentaryLufs !== null &&
            maxMomentaryLufs - integratedLufs > AUDIO_QC_THRESHOLDS.sfxLimitedMomentarySpikeDeltaLu) ||
          (maxFramePeak - integratedLufs > AUDIO_QC_THRESHOLDS.sfxTransientPeakDeltaDb &&
            maxMomentaryLufs !== null &&
            maxMomentaryLufs - integratedLufs > AUDIO_QC_THRESHOLDS.sfxTransientMomentaryDeltaLu));

      if (stSpike) {
        const delta = maxShortTermLufs! - integratedLufs;
        const atS = mapTime(maxShortTermAtS);
        issues.push({
          code: "SFX_SPIKE",
          detail: `Short-term loudness spikes to ${maxShortTermLufs!.toFixed(1)} LUFS (+${delta.toFixed(1)} LU above ${integratedLufs.toFixed(1)} LUFS integrated) — normalize SFX/audio mix and apply true-peak limiting`,
          ...(atS !== undefined ? { atS } : {}),
        });
      } else if (momSpike) {
        const delta = maxMomentaryLufs! - integratedLufs;
        const atS = mapTime(maxMomentaryAtS);
        issues.push({
          code: "SFX_SPIKE",
          detail: `Momentary (400 ms) loudness spikes to ${maxMomentaryLufs!.toFixed(1)} LUFS (+${delta.toFixed(1)} LU above ${integratedLufs.toFixed(1)} LUFS integrated) — lower transient SFX gain`,
          ...(atS !== undefined ? { atS } : {}),
        });
      } else if (peakSpike) {
        const delta = maxFramePeak! - integratedLufs;
        const atS = mapTime(maxFramePeakAtS);
        issues.push({
          code: "SFX_SPIKE",
          detail: `Transient peak burst reaches ${maxFramePeak!.toFixed(1)} dBTP (+${delta.toFixed(1)} dB above ${integratedLufs.toFixed(1)} LUFS integrated) — lower transient SFX pop gain`,
          ...(atS !== undefined ? { atS } : {}),
        });
      }
    }

    const silent = integratedLufs === null || integratedLufs <= AUDIO_QC_THRESHOLDS.silentLufs;
    closeQuiet(lastT);
    const gap = deadAir as { atS: number; lenS: number } | null;
    // whole-file analysis only: sampled windows of a long video are joined, and a stretch across a join is not one
    if (opts?.hasAudioClips && !silent && !sampled && gap && gap.lenS >= AUDIO_QC_THRESHOLDS.deadAirMinS) {
      const at = `${Math.floor(gap.atS / 60)}:${String(Math.floor(gap.atS % 60)).padStart(2, "0")}`;
      issues.push({
        code: "DEAD_AIR",
        detail: `No sound at all for ${gap.lenS.toFixed(1)} s from ${at} while the picture runs — a muted or missing clip: bring its sound back, or cut that stretch out with its picture`,
        atS: round2(gap.atS),
      });
    }

    if (opts?.hasAudioClips && silent) {
      const level = integratedLufs !== null ? `${integratedLufs.toFixed(1)} LUFS` : "no measurable audio";
      issues.push({
        code: "SILENT",
        detail: `Rendered audio is silent (${level}) despite timeline audio clips — verify unmuted tracks and audio mix routing`,
      });
    }

    const speechVsBed = opts?.speechSpans?.length
      ? computeSpeechVsBed(momentarySamples, opts.speechSpans, opts.windows)
      : undefined;

    return {
      integratedLufs,
      truePeakDbtp,
      maxShortTermLufs,
      maxMomentaryLufs,
      lraLu,
      sampled,
      issues,
      ...(speechVsBed ? { speechVsBed } : {}),
    };
  };

  return { feedLine, finalize };
}

/** Pure parser for FFmpeg `ebur128=peak=true` stderr output. */
export function parseEbur128Output(
  stderr: string,
  opts?: {
    hasAudioClips?: boolean;
    sampled?: boolean;
    windows?: AudioQcWindow[];
    speechSpans?: Array<[number, number]>;
  },
): AudioQcReport {
  const acc = createEbur128Accumulator(Boolean(opts?.speechSpans?.length));
  for (const line of stderr.split(/\r?\n/)) {
    acc.feedLine(line);
  }
  return acc.finalize(opts);
}

/**
 * Runs deterministic EBU R128 loudness & true-peak QC on a rendered video file.
 * Uses fast multi-window sampling for videos longer than 10 minutes (`durationS > 600`).
 * Never disguises missing files, timeouts, or tool failures as a clean pass — returns `unchecked: true` with `error`.
 */
export async function analyzeAudioQc(
  mp4Path: string,
  opts?: {
    durationS?: number;
    hasAudioClips?: boolean;
    speechSpans?: Array<[number, number]>;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<AudioQcReport> {
  if (opts?.signal?.aborted) {
    return uncheckedReport("Audio QC aborted");
  }
  if (!mp4Path || !existsSync(mp4Path)) {
    return uncheckedReport("Media file not found");
  }

  const windows = opts?.durationS ? audioQcSampleWindows(opts.durationS) : [];
  const sampled = windows.length > 0;
  const timeoutMs =
    typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : AUDIO_QC_THRESHOLDS.defaultTimeoutMs;

  const args: string[] = ["-nostdin", "-nostats"];
  if (sampled) {
    for (const w of windows) {
      args.push("-ss", w.startS.toFixed(3), "-t", w.durationS.toFixed(3), "-i", mp4Path);
    }
    const inputs = windows.map((_, idx) => `[${idx}:a]`).join("");
    args.push("-filter_complex", `${inputs}concat=n=${windows.length}:v=0:a=1,ebur128=peak=true[a]`, "-map", "[a]", "-vn", "-f", "null", "-");
  } else {
    args.push("-vn", "-i", mp4Path, "-af", "ebur128=peak=true", "-f", "null", "-");
  }

  try {
    const acc = createEbur128Accumulator(Boolean(opts?.speechSpans?.length));
    let pending = "";
    const res = await runMediaTool(args, {
      soon: true,
      timeoutMs,
      signal: opts?.signal,
      maxStderrBytes: 4000,
      onStderrChunk: (text) => {
        const combined = pending + text;
        const lines = combined.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) acc.feedLine(line);
      },
    });
    if (pending) acc.feedLine(pending);
    if (res.aborted) {
      return uncheckedReport("Audio QC aborted");
    }
    if (res.timedOut) {
      return uncheckedReport(`Audio QC timed out after ${timeoutMs} ms`);
    }
    if (res.code !== 0) {
      if (opts?.hasAudioClips && /does not contain any stream|matches no streams/i.test(res.stderr)) {
        return parseEbur128Output("", { hasAudioClips: true, sampled: false });
      }
      if (!opts?.hasAudioClips && /does not contain any stream|matches no streams/i.test(res.stderr)) {
        return parseEbur128Output("", { hasAudioClips: false, sampled: false });
      }
      const tail = res.stderr.trim().split(/\r?\n/).at(-1)?.trim();
      return uncheckedReport(tail ? `Audio QC failed (exit ${res.code}): ${tail}` : `Audio QC failed (exit ${res.code})`);
    }
    return acc.finalize({
      hasAudioClips: opts?.hasAudioClips,
      sampled,
      windows: sampled ? windows : undefined,
      speechSpans: opts?.speechSpans,
    });
  } catch (err) {
    return uncheckedReport(err instanceof Error ? err.message : String(err));
  }
}
