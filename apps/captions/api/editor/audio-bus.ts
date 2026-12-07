import { existsSync } from "node:fs";
import { runMediaTool } from "../library/media/run";
import { parseEbur128Output } from "./audio-qc";

/**
 * Shared audio bus calibration & master limiting for both `preview.ts` and `plan-render.ts`.
 *
 * Normalizes the concatenated A1 voice bus to -16 LUFS with a static linear gain BEFORE mixing
 * A2 (music) and A3..A9 (SFX) via `amix=normalize=0`, then protects the combined master with a
 * fast transparent true-peak limiter instead of single-pass post-mix `loudnorm` (which pumped
 * dialogue whenever loud SFX hit).
 */

export const VOICE_TARGET_LUFS = -16;
export const MUSIC_TARGET_LUFS = -30;
export const SFX_TARGET_LUFS = -24;

export const VOICE_GAIN_MIN_DB = -12;
export const VOICE_GAIN_MAX_DB = 24;
const SILENCE_FLOOR_LUFS = -60;

/**
 * Sample peak ceiling at -1.5 dBFS (0.841) with `level=disabled` (no auto makeup gain).
 * Leaves ~0.5 dB inter-sample headroom so AAC encoding stays <= -1.0 dBTP without pumping.
 */
export const MASTER_LIMITER_FILTER = "alimiter=limit=0.841:attack=5:release=50:level=disabled";

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Computes the static linear gain (in dB) needed to bring measured A1 voice loudness to `targetLufs`. */
export function voiceBusGainDb(measuredLufs: number | null, targetLufs = VOICE_TARGET_LUFS): number {
  if (measuredLufs === null || !Number.isFinite(measuredLufs) || measuredLufs <= SILENCE_FLOOR_LUFS) {
    return 0;
  }
  const raw = targetLufs - measuredLufs;
  return round2(Math.max(VOICE_GAIN_MIN_DB, Math.min(VOICE_GAIN_MAX_DB, raw)));
}

/**
 * Measures the integrated loudness (LUFS) of a concatenated A1 voice bus (`listFile`) in one fast
 * audio-only EBU R128 pass. Returns null when silent or unmeasurable.
 */
export async function measureConcatVoiceLufs(listFile: string, signal?: AbortSignal): Promise<number | null> {
  if (!listFile || signal?.aborted || !existsSync(listFile)) return null;
  try {
    let stderr = "";
    const res = await runMediaTool(
      [
        "-nostdin",
        "-nostats",
        "-f", "concat",
        "-safe", "0",
        "-i", listFile,
        "-vn",
        "-af", "ebur128=peak=none",
        "-f", "null",
        "-",
      ],
      {
        soon: true,
        timeoutMs: 20_000,
        signal,
        maxStderrBytes: 64_000,
        onStderrChunk: (chunk) => {
          stderr += chunk;
          if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
        },
      },
    );
    if (res.aborted || res.timedOut || res.code !== 0) return null;
    const report = parseEbur128Output(stderr || res.stderr);
    if (report.integratedLufs === null || report.integratedLufs <= SILENCE_FLOOR_LUFS) return null;
    return report.integratedLufs;
  } catch {
    return null;
  }
}

/**
 * Measures integrated loudness (LUFS) of a filtergraph producing `[sfxm]` when there is no A1 voice bus
 * (`heard === false`, e.g., music-only or SFX-only timelines) so it still calibrates to -16 LUFS with
 * static linear gain (zero dynamic pumping).
 */
export async function measureMixedLufs(
  listFile: string,
  sfx: { inputs: string[]; filter: string },
  signal?: AbortSignal,
): Promise<number | null> {
  if (!listFile || signal?.aborted || !existsSync(listFile)) return null;
  try {
    let stderr = "";
    const res = await runMediaTool(
      [
        "-nostdin",
        "-nostats",
        "-f", "concat",
        "-safe", "0",
        "-i", listFile,
        ...sfx.inputs,
        "-filter_complex", `${sfx.filter};[sfxm]ebur128=peak=none[m]`,
        "-map", "[m]",
        "-vn",
        "-f", "null",
        "-",
      ],
      {
        soon: true,
        timeoutMs: 20_000,
        signal,
        maxStderrBytes: 64_000,
        onStderrChunk: (chunk) => {
          stderr += chunk;
          if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
        },
      },
    );
    if (res.aborted || res.timedOut || res.code !== 0) return null;
    const report = parseEbur128Output(stderr || res.stderr);
    if (report.integratedLufs === null || report.integratedLufs <= SILENCE_FLOOR_LUFS) return null;
    return report.integratedLufs;
  } catch {
    return null;
  }
}

/**
 * Builds the optional pre-mix voice gain stage feeding `sfxMix`.
 * When A1 is heard and needs >= 0.05 dB correction, outputs `[vbus]`; otherwise feeds `[0:a]` directly.
 */
export function voiceBusPreFilter(heard: boolean, gainDb: number): { bed: string; pre: string | null } {
  if (!heard || !Number.isFinite(gainDb) || Math.abs(gainDb) < 0.05) {
    return { bed: "[0:a]", pre: null };
  }
  return { bed: "[vbus]", pre: `[0:a]volume=${gainDb.toFixed(2)}dB[vbus]` };
}

/**
 * Builds the final master audio filtergraph (post-`amix` true-peak limiter, or voice-only limiter,
 * or `anull` when nothing is heard at all). When `!heard && sfxFilter`, optional `postMixGainDb`
 * applies static linear calibration to `[sfxm]` before limiting.
 */
export function masterAudioChain(opts: {
  heard: boolean;
  voicePre: string | null;
  sfxFilter: string | null;
  postMixGainDb?: number;
}): { filter: string; afOnly?: string } {
  if (opts.sfxFilter) {
    const postGain =
      !opts.heard && typeof opts.postMixGainDb === "number" && Number.isFinite(opts.postMixGainDb) && Math.abs(opts.postMixGainDb) >= 0.05
        ? `volume=${opts.postMixGainDb.toFixed(2)}dB,`
        : "";
    const parts = [
      ...(opts.voicePre ? [opts.voicePre] : []),
      opts.sfxFilter,
      `[sfxm]${postGain}${MASTER_LIMITER_FILTER}[a]`,
    ];
    return { filter: parts.join(";") };
  }
  if (opts.heard) {
    const filter = opts.voicePre
      ? `${opts.voicePre};[vbus]${MASTER_LIMITER_FILTER}[a]`
      : `[0:a]${MASTER_LIMITER_FILTER}[a]`;
    return { filter };
  }
  return { filter: "[0:a]anull[a]", afOnly: "anull" };
}

/**
 * Renders a fast audio-only PCM WAV mixdown (`A1..A9`) of a materialized timeline using the same
 * `sfxMix` clip timing/gains/fades + master true-peak limiter so `verifyMaterializeParity` can
 * measure real multi-track integrated loudness against the closed master.
 */
export async function renderAudioMixdown(opts: {
  durationS: number;
  mix: { inputs: string[]; filter: string };
  outWavPath: string;
  signal?: AbortSignal;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (opts.signal?.aborted) return { ok: false, error: "Aborted" };
  const dur = Math.max(0.1, Number.isFinite(opts.durationS) ? opts.durationS : 0.1);
  try {
    const res = await runMediaTool(
      [
        "-nostdin",
        "-y",
        "-f", "lavfi",
        "-t", dur.toFixed(6),
        "-i", "anullsrc=r=48000:cl=stereo",
        ...opts.mix.inputs,
        "-filter_complex", `${opts.mix.filter};[sfxm]${MASTER_LIMITER_FILTER}[a]`,
        "-map", "[a]",
        "-vn",
        "-c:a", "pcm_s16le",
        "-ar", "48000",
        "-ac", "2",
        opts.outWavPath,
      ],
      { soon: true, timeoutMs: 30_000, signal: opts.signal },
    );
    if (res.aborted) return { ok: false, error: "Aborted" };
    if (res.timedOut) return { ok: false, error: "Audio mixdown timed out" };
    if (res.code !== 0 || !existsSync(opts.outWavPath)) {
      return { ok: false, error: res.stderr.trim().split("\n").at(-1) || `mixdown exited ${res.code}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
