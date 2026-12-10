import { existsSync, statSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import path from "node:path";
import {
  graphSpecOf,
  SANDBOX_MODE_GRAPH,
  SANDBOX_MODE_HTML,
  SANDBOX_MODE_HYBRID,
  SANDBOX_MODES,
  type SandboxAudioCue,
  type SandboxRecipe,
} from "../../../contracts/sandbox";
import { runScrubbedMediaTool } from "../../library/media/run";
import { MASTER_LIMITER_FILTER, MUSIC_TARGET_LUFS, VOICE_TARGET_LUFS, voiceBusGainDb } from "../audio-bus";
import { parseEbur128Output } from "../audio-qc";
import { renderHtmlFramesToVideo } from "../generate";
import { keepUpright } from "../preview";
import { sfxNormalizationDb } from "../sfx";
import type { MountedSandboxContext } from "./context";

/**
 * Isolated ephemeral Render Sandbox runtime (`GAP-15`).
 *
 * Delegates low-level browser capture and scrubbed media encoding to `generate.ts`
 * (`renderHtmlFramesToVideo`) and `library/media/run.ts` (`runScrubbedMediaTool`),
 * enforcing strict asset alias allowlisting, filtergraph safety, frame/duration/size caps,
 * and shared `audio-bus.ts` loudness & peak mastering.
 */

export const SANDBOX_MAX_DURATION_S = 600;
export const SANDBOX_MIN_DURATION_S = 0.5;
export const SANDBOX_MAX_FRAMES = 18_000;
export const SANDBOX_MAX_TOTAL_LAYER_FRAMES = SANDBOX_MAX_FRAMES * 2;
export const SANDBOX_MAX_LAYERS = 32;
export const SANDBOX_MAX_AUDIO_CUES = 128;
export const SANDBOX_MAX_GRAPH_INPUTS = 32;
export const SANDBOX_MAX_OUTPUT_BYTES = 1024 * 1024 * 1024;
export const SANDBOX_DEFAULT_TIMEOUT_MS = 180_000;
export const SANDBOX_MAX_TIMEOUT_MS = 600_000;

export interface RenderedAlphaLayer {
  name: string;
  index: number;
  /** Path inside the ephemeral workdir (e.g. `<workdir>/layers/layer-0.webm`). */
  workdirPath: string;
  /** Relative filename (`layers/layer-0.webm`). */
  relPath: string;
  atS: number;
  durS: number;
}

export interface ResolvedSandboxAudioCue {
  kind: "voice" | "music" | "sfx";
  alias: string;
  srcId?: string;
  label?: string;
  atS: number;
  inS: number;
  durS: number;
  gainDb: number;
  /** True when Pass-1 audio mastering already baked flat voice ducking into `gainDb` so Pass-2 materialization won't double-duck. */
  preDucked?: boolean;
}

export interface SandboxRuntimeResult {
  masterPath: string;
  hasAudio: boolean;
  layers: RenderedAlphaLayer[];
  resolvedAudioCues: ResolvedSandboxAudioCue[];
  blockedRequests: string[];
  bytes: number;
}

const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);

const UNSAFE_ALIAS_RE = /(?:^|[\\/])\.\.(?:$|[\\/])|^[\\/]|^[a-zA-Z]:[\\/]|^(?:file|http|https|ftp|pipe|concat|tcp|udp|rtmp|rtsp|data):/i;
const SAFE_MAP_RE = /^(?:\[[a-zA-Z0-9_:]+\]|\d+:[va](?::\d+)?)$/;
const HEX_COLOR_RE = /^#?[0-9a-fA-F]{6}$/;

/** Strict allowlist of safe, pure-transform video/audio filters permitted in graph mode. */
const ALLOWED_SANDBOX_FILTERS: ReadonlySet<string> = new Set([
  "scale", "crop", "pad", "setsar", "setdar", "fps", "format",
  "overlay", "blend", "tblend", "tmix", "xfade", "fade", "afade",
  "eq", "hue", "curves", "colorbalance", "colortemperature", "vibrance", "colorchannelmixer",
  "gblur", "boxblur", "unsharp", "vignette", "atadenoise", "hqdn3d", "deband",
  "transpose", "hflip", "vflip", "rotate", "zoompan", "perspective", "lenscorrection", "displace",
  "minterpolate", "chromashift", "rgbashift", "sobel", "edgedetect",
  "trim", "atrim", "setpts", "asetpts", "tpad", "split", "asplit", "concat", "null", "anull", "copy",
  "drawbox", "drawgrid", "drawtext",
  "chromakey", "colorkey", "alphamerge", "alphaextract", "premultiply", "unpremultiply",
  "negate", "lutrgb", "lutyuv", "geq",
  "showwaves", "showspectrum", "avectorscope", "showfreqs",
  "volume", "adelay", "amix", "amerge", "aformat", "aresample", "asetrate",
  "highpass", "lowpass", "equalizer", "acompressor", "sidechaincompress", "alimiter", "loudnorm", "dynaudnorm", "afftdn",
  "aecho", "atempo", "rubberband", "pan", "channelmap", "silencedetect", "agate",
  "nullsrc", "color", "testsrc", "testsrc2", "anullsrc",
]);

const FORBIDDEN_OPTION_KEYS: ReadonlySet<string> = new Set([
  "stats_file", "log_path", "model", "textfile", "fontfile", "psfile",
  "reload", "file", "filename", "cmd", "commands",
]);
const FORBIDDEN_OPTION_KEY_RE =
  /(?<![a-z0-9])(?:stats_file|log_path|model|textfile|fontfile|psfile|reload|file|filename|cmd|commands)\s*=/i;
const FORBIDDEN_PROTOCOL_RE = /(?:file|http|https|ftp|pipe|concat|tcp|udp|rtmp|rtsp|crypto|subfile):/i;
const FS_PATH_VALUE_RE = /^(?:~|[\\/]|[a-zA-Z]:[\\/])/;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;

/**
 * File-capable allowlisted filters require explicit allowlisted `key=value` options (blocking positional
 * file arguments such as `drawtext=::/etc/passwd` or `curves=::::::/data/users.acv`).
 */
const STRICT_NAMED_OPTIONS: Record<string, ReadonlySet<string>> = {
  drawtext: new Set([
    "text", "fontcolor", "fontcolor_expr", "fontsize", "x", "y",
    "box", "boxcolor", "boxborderw", "boxw", "boxh",
    "borderw", "bordercolor", "shadowx", "shadowy", "shadowcolor",
    "alpha", "fix_bounds", "line_spacing", "text_align", "y_align", "tabsize",
    "timecode", "timecode_rate", "rate", "tc24hmax", "start_number",
    "expansion", "basetime", "enable", "font",
  ]),
  curves: new Set([
    "preset", "master", "m", "red", "r", "green", "g", "blue", "b", "all", "interp", "enable",
  ]),
};

/** Built-in FFmpeg `curves` preset names allowed as a sole positional shorthand (e.g. `curves=vintage`). */
const CURVES_PRESETS: ReadonlySet<string> = new Set([
  "none", "color_negative", "cross_process", "darker", "increase_contrast",
  "lighter", "linear_contrast", "medium_contrast", "negative", "strong_contrast", "vintage",
]);

function splitFilterTokens(src: string, delimiters: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (!inSingle && ch === "\\") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (!inSingle && delimiters.includes(ch)) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (inSingle || escaped) {
    throw new Error("Sandbox rejected unsafe file/network directive in filterComplex (unterminated quote or escape).");
  }
  out.push(cur);
  return out;
}

function findUnquotedEquals(src: string): number {
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (!inSingle && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'") inSingle = !inSingle;
    else if (!inSingle && ch === "=") return i;
  }
  return -1;
}

/** Strips outer matching single quotes and FFmpeg backslash escapes (up to 4 passes for nested filtergraph unescaping). */
function unescapeFfmpegValue(raw: string): string {
  let cur = raw.trim();
  for (let pass = 0; pass < 4; pass++) {
    let next = cur;
    if (next.length >= 2 && next.startsWith("'") && next.endsWith("'")) {
      next = next.slice(1, -1);
    }
    let out = "";
    let escaped = false;
    for (let i = 0; i < next.length; i++) {
      const ch = next[i]!;
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      out += ch;
    }
    if (escaped) out += "\\";
    out = out.trim();
    if (out === cur) break;
    cur = out;
  }
  return cur;
}

/** Validates an FFmpeg `filter_complex` against a strict pure-transform filter allowlist and option-key denylist. */
export function validateSandboxFilterComplex(filterComplex: string): void {
  if (
    FORBIDDEN_PROTOCOL_RE.test(filterComplex) ||
    FORBIDDEN_OPTION_KEY_RE.test(filterComplex)
  ) {
    throw new Error("Sandbox rejected unsafe file/network directive in filterComplex.");
  }

  const filterSpecs = splitFilterTokens(filterComplex, ",;");
  for (const rawSpec of filterSpecs) {
    // Strip leading/trailing [pad] link labels
    const stripped = rawSpec
      .replace(/^(?:\s*\[[a-zA-Z0-9_:]+\]\s*)+/, "")
      .replace(/(?:\s*\[[a-zA-Z0-9_:]+\]\s*)+$/, "")
      .trim();
    if (!stripped) continue;

    // Split filter name from optional `=args` (respecting quotes and escapes)
    const eqIdx = findUnquotedEquals(stripped);
    const rawName = (eqIdx >= 0 ? stripped.slice(0, eqIdx) : stripped).trim();
    if (!rawName || rawName.includes("\\") || !/^[a-z0-9_]+(?:@[a-z0-9_]+)?$/i.test(rawName)) {
      throw new Error(`Sandbox rejected unsafe file/network directive in filterComplex (invalid filter "${rawName}").`);
    }
    const baseName = rawName.split("@")[0]!.toLowerCase();
    if (!ALLOWED_SANDBOX_FILTERS.has(baseName)) {
      throw new Error(`Sandbox rejected unsafe file/network directive in filterComplex (filter "${baseName}" is not allowed).`);
    }

    if (eqIdx >= 0) {
      const rawArgs = stripped.slice(eqIdx + 1);
      const argTokens = splitFilterTokens(rawArgs, ":");
      const strictAllowedKeys = STRICT_NAMED_OPTIONS[baseName];
      for (const tok of argTokens) {
        const trimmed = tok.trim();
        if (!trimmed) continue;
        // Find first unquoted/unescaped '=' to separate option key from option value
        const optEq = findUnquotedEquals(trimmed);
        if (optEq >= 0) {
          const key = trimmed.slice(0, optEq).trim();
          const keyLower = key.toLowerCase();
          const val = trimmed.slice(optEq + 1).trim();
          if (
            !key ||
            key.includes("\\") ||
            !/^[a-z0-9_]+$/i.test(key) ||
            FORBIDDEN_OPTION_KEYS.has(keyLower) ||
            (strictAllowedKeys && !strictAllowedKeys.has(keyLower))
          ) {
            throw new Error(`Sandbox rejected unsafe file/network directive in filterComplex (forbidden option "${key}").`);
          }
          const unescaped = unescapeFfmpegValue(val);
          if (FORBIDDEN_PROTOCOL_RE.test(unescaped)) {
            throw new Error(`Sandbox rejected unsafe file/network directive in filterComplex (protocol on "${key}").`);
          }
          if (baseName === "drawtext" && keyLower === "expansion" && unescaped !== "none" && unescaped !== "normal") {
            throw new Error(`Sandbox rejected unsafe file/network directive in filterComplex (unsupported drawtext expansion "${unescaped}").`);
          }
          if (!(baseName === "drawtext" && keyLower === "text")) {
            if (FS_PATH_VALUE_RE.test(unescaped) || PATH_TRAVERSAL_RE.test(unescaped)) {
              throw new Error(`Sandbox rejected unsafe file/network directive in filterComplex (path argument on "${key}").`);
            }
          }
        } else {
          const unescaped = unescapeFfmpegValue(trimmed);
          if (strictAllowedKeys) {
            const allowCurvesPreset =
              baseName === "curves" &&
              argTokens.length === 1 &&
              CURVES_PRESETS.has(unescaped.toLowerCase());
            if (!allowCurvesPreset) {
              throw new Error(`Sandbox rejected unsafe file/network directive in filterComplex (positional argument on "${baseName}").`);
            }
          }
          if (
            FORBIDDEN_PROTOCOL_RE.test(unescaped) ||
            FS_PATH_VALUE_RE.test(unescaped) ||
            PATH_TRAVERSAL_RE.test(unescaped)
          ) {
            throw new Error("Sandbox rejected unsafe file/network directive in filterComplex (path argument).");
          }
        }
      }
    }
  }
}

/** Normalizes and validates recipe geometry, timing, and security constraints before execution. */
export function normalizeSandboxRecipe(raw: SandboxRecipe): SandboxRecipe {
  if (!raw || typeof raw !== "object") throw new Error("Sandbox recipe is required.");
  const mode = raw.mode;
  if (!SANDBOX_MODES.includes(mode)) {
    throw new Error(`Unsupported sandbox mode "${String(mode)}". Use ${SANDBOX_MODES.join(", ")}.`);
  }
  const width = even(Math.max(128, Math.min(3840, Number(raw.width) || 1080)));
  const height = even(Math.max(128, Math.min(3840, Number(raw.height) || 1920)));
  const fps = Math.max(1, Math.min(60, Math.round(Number(raw.fps) || 30)));
  const durationS = Number(raw.durationS);
  if (!Number.isFinite(durationS) || durationS < SANDBOX_MIN_DURATION_S || durationS > SANDBOX_MAX_DURATION_S) {
    throw new Error(`duration_s must be between ${SANDBOX_MIN_DURATION_S} and ${SANDBOX_MAX_DURATION_S} seconds.`);
  }
  const totalFrames = Math.ceil(durationS * fps);
  if (totalFrames > SANDBOX_MAX_FRAMES) {
    throw new Error(`Render exceeds ${SANDBOX_MAX_FRAMES} frame cap (${totalFrames} frames at ${fps} fps).`);
  }
  if (raw.layers && raw.layers.length > SANDBOX_MAX_LAYERS) {
    throw new Error(`Sandbox recipe exceeds ${SANDBOX_MAX_LAYERS} layer limit (got ${raw.layers.length}).`);
  }
  if (raw.layers?.length) {
    let totalLayerFrames = 0;
    for (const layer of raw.layers) {
      const atS = Math.max(0, Math.min(durationS - 0.05, Number(layer.atS) || 0));
      const durS = Math.max(0.05, Math.min(durationS - atS, Number(layer.durS) || (durationS - atS)));
      totalLayerFrames += Math.ceil(durS * fps);
    }
    if (totalLayerFrames > SANDBOX_MAX_TOTAL_LAYER_FRAMES) {
      throw new Error(`Sandbox layers exceed cumulative ${SANDBOX_MAX_TOTAL_LAYER_FRAMES} frame cap (${totalLayerFrames} frames).`);
    }
  }
  if (raw.audio && raw.audio.length > SANDBOX_MAX_AUDIO_CUES) {
    throw new Error(`Sandbox recipe exceeds ${SANDBOX_MAX_AUDIO_CUES} audio cue limit (got ${raw.audio.length}).`);
  }
  if (mode === SANDBOX_MODE_HTML && (!raw.html || typeof raw.html.html !== "string" || !raw.html.html.trim())) {
    throw new Error(`mode="${SANDBOX_MODE_HTML}" requires recipe.html.html content.`);
  }
  if (mode === SANDBOX_MODE_GRAPH) {
    const spec = graphSpecOf(raw);
    if (!spec || !Array.isArray(spec.inputs) || typeof spec.filterComplex !== "string" || !spec.filterComplex.trim()) {
      throw new Error(`mode="${SANDBOX_MODE_GRAPH}" requires graph inputs and filterComplex.`);
    }
    if (spec.inputs.length > SANDBOX_MAX_GRAPH_INPUTS) {
      throw new Error(`Sandbox graph exceeds ${SANDBOX_MAX_GRAPH_INPUTS} input limit (got ${spec.inputs.length}).`);
    }
    validateSandboxFilterComplex(spec.filterComplex);
    if (spec.videoMap?.trim() && !SAFE_MAP_RE.test(spec.videoMap.trim())) {
      throw new Error(`Sandbox rejected invalid videoMap "${spec.videoMap}".`);
    }
    if (spec.audioMap?.trim() && !SAFE_MAP_RE.test(spec.audioMap.trim())) {
      throw new Error(`Sandbox rejected invalid audioMap "${spec.audioMap}".`);
    }
  }
  if (mode === SANDBOX_MODE_HYBRID && !raw.layers?.length && !raw.baseVideo?.asset) {
    throw new Error(`mode="${SANDBOX_MODE_HYBRID}" requires at least one overlay layer or baseVideo.asset.`);
  }
  return {
    ...raw,
    mode,
    width,
    height,
    fps,
    durationS,
  };
}

/** Resolves an asset alias strictly against mounted read-only workspace assets. */
export function resolveMountedAlias(mounted: MountedSandboxContext, alias: string): string {
  const trimmed = typeof alias === "string" ? alias.trim() : "";
  if (!trimmed || UNSAFE_ALIAS_RE.test(trimmed)) {
    throw new Error(`Sandbox rejected unauthorized asset reference "${alias}".`);
  }
  const resolved = mounted.aliasPaths[trimmed];
  if (!resolved) {
    throw new Error(`Unknown sandbox asset alias "${alias}". Declare it in \`assets\` first.`);
  }
  return resolved;
}

/** Measures integrated LUFS of a single audio/video file segment for pre-mix voice calibration. */
async function measureCueLufs(
  filePath: string,
  inS: number,
  durS: number,
  workdir: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<number | null> {
  try {
    const { stderr } = await runScrubbedMediaTool(
      [
        "-ss", Math.max(0, inS).toFixed(3),
        "-t", Math.max(0.1, durS).toFixed(3),
        "-i", filePath,
        "-vn",
        "-af", "ebur128=peak=none",
        "-f", "null",
        "-",
      ],
      { workdir, timeoutMs: Math.min(20_000, timeoutMs), signal },
    );
    const report = parseEbur128Output(stderr);
    return report.integratedLufs;
  } catch {
    return null;
  }
}

/**
 * Renders and masters all declared `voice`, `music`, and `sfx` audio cues through the shared
 * `audio-bus.ts` contract (-16 LUFS voice calibration, ducked music, onset-aligned & RMS-normalized
 * SFX, and `MASTER_LIMITER_FILTER` true-peak ceiling) into a stereo 48 kHz WAV, returning the exact
 * calibrated cue parameters applied so `ClosedManifest` preserves Pass-2 audio parity.
 */
/** Computes sandbox music cue gain (dB): respects explicit `gainDb`, else calibrates from measured LUFS and linear `duckUnderVoiceDb`. */
export function sandboxMusicGainDb(opts: {
  gainDb?: number;
  duckUnderVoiceDb?: number;
  hasVoice: boolean;
  measuredLufs: number | null;
}): number {
  const explicitGain = typeof opts.gainDb === "number" && Number.isFinite(opts.gainDb);
  const duck = opts.hasVoice ? (typeof opts.duckUnderVoiceDb === "number" && Number.isFinite(opts.duckUnderVoiceDb) ? opts.duckUnderVoiceDb : -8) : 0;
  if (explicitGain) return opts.gainDb! + duck;
  if (opts.measuredLufs !== null && Number.isFinite(opts.measuredLufs) && opts.measuredLufs > -60) {
    const openTarget = MUSIC_TARGET_LUFS + 8; // -22 LUFS open; default duck -8 lands at MUSIC_TARGET_LUFS (-30 LUFS)
    const target = opts.hasVoice ? Math.max(-44, Math.min(-18, openTarget + duck)) : openTarget;
    return target - opts.measuredLufs;
  }
  return -18 + duck;
}

async function renderSandboxAudioBus(opts: {
  cues: SandboxAudioCue[];
  durationS: number;
  mounted: MountedSandboxContext;
  workdir: string;
  outWavPath: string;
  remainingMs: () => number;
  signal?: AbortSignal;
}): Promise<ResolvedSandboxAudioCue[]> {
  const hasVoice = opts.cues.some((c) => c.kind === "voice");
  const inputs: string[] = ["-f", "lavfi", "-t", opts.durationS.toFixed(4), "-i", "anullsrc=r=48000:cl=stereo"];
  const filters: string[] = [];
  const mixPads: string[] = ["[0:a]"];
  const resolvedCues: ResolvedSandboxAudioCue[] = [];

  for (let i = 0; i < opts.cues.length; i++) {
    const cue = opts.cues[i]!;
    const trimmedAlias = typeof cue.asset === "string" ? cue.asset.trim() : "";
    const filePath = resolveMountedAlias(opts.mounted, cue.asset);
    const meta = opts.mounted.byAlias[trimmedAlias];
    if (!meta?.hasAudio) {
      throw new Error(`Sandbox audio cue "${cue.asset}" references an asset with no audio stream.`);
    }
    if (cue.gainDb !== undefined && (typeof cue.gainDb !== "number" || !Number.isFinite(cue.gainDb))) {
      throw new Error(`Sandbox audio cue "${cue.asset}" has a non-finite gainDb.`);
    }
    if (
      cue.duckUnderVoiceDb !== undefined &&
      (typeof cue.duckUnderVoiceDb !== "number" || !Number.isFinite(cue.duckUnderVoiceDb))
    ) {
      throw new Error(`Sandbox audio cue "${cue.asset}" has a non-finite duckUnderVoiceDb.`);
    }

    let atS = Math.max(0, Number.isFinite(cue.atS) ? cue.atS : 0);
    let inS = Math.max(0, Number.isFinite(cue.inS) ? cue.inS! : 0);
    const maxRem = Math.max(0.05, opts.durationS - atS);
    const durS = Math.max(0.05, Math.min(maxRem, Number.isFinite(cue.durS) && cue.durS! > 0 ? cue.durS! : meta.durS || maxRem));

    let gainDb = 0;
    if (cue.kind === "voice") {
      const measured = await measureCueLufs(filePath, inS, durS, opts.workdir, opts.remainingMs(), opts.signal);
      gainDb = voiceBusGainDb(measured, VOICE_TARGET_LUFS) + (typeof cue.gainDb === "number" ? cue.gainDb : 0);
    } else if (cue.kind === "music") {
      const explicitGain = typeof cue.gainDb === "number" && Number.isFinite(cue.gainDb);
      const measured = explicitGain ? null : await measureCueLufs(filePath, inS, durS, opts.workdir, opts.remainingMs(), opts.signal);
      gainDb = sandboxMusicGainDb({
        gainDb: cue.gainDb,
        duckUnderVoiceDb: cue.duckUnderVoiceDb,
        hasVoice,
        measuredLufs: measured,
      });
    } else {
      const onsetS = cue.align === "start" ? 0 : (meta.onsetS ?? 0);
      if (onsetS > 0.01) {
        if (atS >= onsetS) {
          atS = atS - onsetS;
        } else {
          inS += onsetS - atS;
          atS = 0;
        }
      }
      const explicitGain = typeof cue.gainDb === "number" && Number.isFinite(cue.gainDb);
      const normDb = cue.rawGain || explicitGain ? 0 : sfxNormalizationDb(meta.activeRmsDbfs, meta.peakDbfs);
      gainDb = (explicitGain ? cue.gainDb! : -12) + normDb;
    }

    const clampedGain = Math.max(-48, Math.min(24, Math.round(gainDb * 100) / 100));
    const idx = i + 1;
    inputs.push("-ss", inS.toFixed(4), "-t", durS.toFixed(4), "-i", filePath);

    const chain: string[] = [
      "aresample=48000",
      "aformat=sample_fmts=fltp:channel_layouts=stereo",
      `volume=${clampedGain.toFixed(2)}dB`,
    ];
    if (cue.fadeInS && Number.isFinite(cue.fadeInS) && cue.fadeInS > 0.01) {
      chain.push(`afade=t=in:st=0:d=${Math.min(durS / 2, cue.fadeInS).toFixed(3)}`);
    }
    if (cue.fadeOutS && Number.isFinite(cue.fadeOutS) && cue.fadeOutS > 0.01) {
      const d = Math.min(durS / 2, cue.fadeOutS);
      chain.push(`afade=t=out:st=${Math.max(0, durS - d).toFixed(3)}:d=${d.toFixed(3)}`);
    }
    const delayMs = Math.max(0, Math.round(atS * 1000));
    if (delayMs > 0) chain.push(`adelay=${delayMs}|${delayMs}`);

    const pad = `[ac${i}]`;
    filters.push(`[${idx}:a]${chain.join(",")}${pad}`);
    mixPads.push(pad);
    resolvedCues.push({
      kind: cue.kind,
      alias: trimmedAlias,
      srcId: meta.versionId,
      label: meta.title || cue.kind,
      atS,
      inS,
      durS,
      gainDb: clampedGain,
      ...(cue.kind === "music" && hasVoice ? { preDucked: true } : {}),
    });
  }

  filters.push(
    `${mixPads.join("")}amix=inputs=${mixPads.length}:duration=first:normalize=0,${MASTER_LIMITER_FILTER},asetpts=PTS-STARTPTS,apad=whole_dur=${opts.durationS.toFixed(4)},atrim=0:${opts.durationS.toFixed(4)},asetpts=PTS-STARTPTS[a]`,
  );

  await runScrubbedMediaTool(
    [
      "-y",
      ...inputs,
      "-filter_complex", filters.join(";"),
      "-map", "[a]",
      "-vn",
      "-c:a", "pcm_s16le",
      "-ar", "48000",
      "-ac", "2",
      opts.outWavPath,
    ],
    { workdir: opts.workdir, timeoutMs: opts.remainingMs(), signal: opts.signal },
  );

  return resolvedCues;
}

/**
 * Executes a normalized `SandboxRecipe` in `workdir`, returning the rendered `master.mp4`,
 * any transparent alpha `layers/*.webm` (in `hybrid` mode), exact calibrated audio cues,
 * and blocked-egress telemetry.
 */
export async function executeSandboxRecipe(opts: {
  recipe: SandboxRecipe;
  mounted: MountedSandboxContext;
  workdir: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<SandboxRuntimeResult> {
  const recipe = normalizeSandboxRecipe(opts.recipe);
  const timeoutMs = Math.max(5_000, Math.min(SANDBOX_MAX_TIMEOUT_MS, opts.timeoutMs ?? SANDBOX_DEFAULT_TIMEOUT_MS));
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`Sandbox render exceeded total timeout of ${timeoutMs}ms.`);
    return left;
  };
  const blockedRequests: string[] = [];
  const layers: RenderedAlphaLayer[] = [];

  const videoOnlyPath = path.join(opts.workdir, "video-only.mp4");
  const masterPath = path.join(opts.workdir, "master.mp4");
  let graphHasAudio = false;

  if (recipe.mode === SANDBOX_MODE_HTML) {
    const res = await renderHtmlFramesToVideo({
      html: recipe.html!.html,
      transparent: false,
      width: recipe.width,
      height: recipe.height,
      fps: recipe.fps,
      durationS: recipe.durationS,
      maxFrames: SANDBOX_MAX_FRAMES,
      outPath: videoOnlyPath,
      workdir: opts.workdir,
      contextPack: opts.mounted.context,
      timeoutMs: remainingMs(),
      signal: opts.signal,
    });
    blockedRequests.push(...res.blockedRequests);
  } else if (recipe.mode === SANDBOX_MODE_GRAPH) {
    const spec = graphSpecOf(recipe)!;
    const inputArgs: string[] = [];
    for (const alias of spec.inputs) {
      inputArgs.push("-i", resolveMountedAlias(opts.mounted, alias));
    }
    const vMap = spec.videoMap?.trim() || "[v]";
    const aMap = spec.audioMap?.trim();
    graphHasAudio = Boolean(aMap);
    const gop = String(Math.max(12, Math.round((recipe.fps || 30) / 2)));
    await runScrubbedMediaTool(
      [
        "-y",
        ...inputArgs,
        "-filter_complex", spec.filterComplex,
        "-map", vMap,
        ...(aMap ? ["-map", aMap, "-c:a", "aac", "-b:a", "192k"] : ["-an"]),
        "-t", recipe.durationS.toFixed(4),
        "-r", String(recipe.fps),
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-bf", "0",
        "-g", gop,
        "-keyint_min", gop,
        "-sc_threshold", "0",
        "-crf", "20",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        videoOnlyPath,
      ],
      { workdir: opts.workdir, timeoutMs: remainingMs(), signal: opts.signal },
    );
  } else {
    // hybrid: render transparent VP9+alpha WebM layers, then composite over baseVideo
    const layersDir = path.join(opts.workdir, "layers");
    await mkdir(layersDir, { recursive: true });
    for (let i = 0; i < (recipe.layers?.length ?? 0); i++) {
      const layer = recipe.layers![i]!;
      const atS = Math.max(0, Math.min(recipe.durationS - 0.05, Number(layer.atS) || 0));
      const durS = Math.max(0.05, Math.min(recipe.durationS - atS, Number(layer.durS) || (recipe.durationS - atS)));
      const relPath = `layers/layer-${i}.webm`;
      const workdirPath = path.join(opts.workdir, relPath);
      const res = await renderHtmlFramesToVideo({
        html: layer.html,
        transparent: true,
        width: recipe.width,
        height: recipe.height,
        fps: recipe.fps,
        durationS: durS,
        maxFrames: SANDBOX_MAX_FRAMES,
        outPath: workdirPath,
        workdir: opts.workdir,
        contextPack: opts.mounted.context,
        timeoutMs: remainingMs(),
        signal: opts.signal,
      });
      blockedRequests.push(...res.blockedRequests);
      layers.push({
        name: layer.name?.trim() || `Overlay ${i + 1}`,
        index: i,
        workdirPath,
        relPath,
        atS,
        durS,
      });
    }

    const compInputs: string[] = [];
    const compFilters: string[] = [];
    const base = recipe.baseVideo;
    if (base?.asset) {
      const basePath = resolveMountedAlias(opts.mounted, base.asset);
      const baseEntry = opts.mounted.byAlias[base.asset.trim()];
      const inS = Math.max(0, Number(base.inS) || 0);
      const fit = base.fit === "contain"
        ? `scale=${recipe.width}:${recipe.height}:force_original_aspect_ratio=decrease,pad=${recipe.width}:${recipe.height}:(ow-iw)/2:(oh-ih)/2:color=black`
        : `scale=${recipe.width}:${recipe.height}:force_original_aspect_ratio=increase,crop=${recipe.width}:${recipe.height}`;
      if (baseEntry?.kind === "image") {
        compInputs.push("-loop", "1", "-t", recipe.durationS.toFixed(4), "-i", basePath);
        compFilters.push(`[0:v]${fit},fps=${recipe.fps},setpts=PTS-STARTPTS,format=rgba[base0]`);
      } else {
        const requestedBaseDur =
          base.durS !== undefined && Number.isFinite(base.durS) && base.durS > 0
            ? Math.min(recipe.durationS, base.durS)
            : recipe.durationS;
        const availDur = baseEntry && baseEntry.durS > 0 ? Math.max(0, baseEntry.durS - inS) : requestedBaseDur;
        const needsPad = requestedBaseDur < recipe.durationS - 0.02 || availDur < recipe.durationS - 0.02;
        compInputs.push("-ss", inS.toFixed(4), "-t", requestedBaseDur.toFixed(4), "-i", basePath);
        const padTail = needsPad
          ? `,tpad=stop_mode=clone:stop_duration=${recipe.durationS.toFixed(4)},trim=0:${recipe.durationS.toFixed(4)}`
          : "";
        compFilters.push(`[0:v]${fit},fps=${recipe.fps},setpts=PTS-STARTPTS${padTail},format=rgba[base0]`);
      }
    } else {
      const bgRaw = base?.background && HEX_COLOR_RE.test(base.background) ? base.background.replace(/^#/, "0x") : "0x111318";
      compInputs.push("-f", "lavfi", "-i", `color=c=${bgRaw}:s=${recipe.width}x${recipe.height}:r=${recipe.fps}:d=${recipe.durationS.toFixed(4)}`);
      compFilters.push(`[0:v]format=rgba[base0]`);
    }

    let curPad = "[base0]";
    for (let i = 0; i < layers.length; i++) {
      const l = layers[i]!;
      const inIdx = i + 1;
      compInputs.push("-c:v", "libvpx-vp9", "-i", l.workdirPath);
      const shiftedPad = `[ov${i}]`;
      const nextPad = `[comp${i}]`;
      const leadFrames = Math.round(l.atS * recipe.fps);
      const leadPad = leadFrames > 0 ? `tpad=start=${leadFrames}:start_mode=add:color=black@0,` : "";
      compFilters.push(`[${inIdx}:v]fps=${recipe.fps},format=rgba,${leadPad}setpts=PTS-STARTPTS${shiftedPad}`);
      compFilters.push(`${curPad}${shiftedPad}overlay=eof_action=pass:format=auto:enable='between(t,${l.atS.toFixed(4)},${(l.atS + l.durS).toFixed(4)})'${nextPad}`);
      curPad = nextPad;
    }
    compFilters.push(`${curPad}tpad=stop_mode=clone:stop_duration=${recipe.durationS.toFixed(4)},trim=0:${recipe.durationS.toFixed(4)},setpts=PTS-STARTPTS,format=yuv420p[vout]`);

    const gop = String(Math.max(12, Math.round((recipe.fps || 30) / 2)));
    await runScrubbedMediaTool(
      [
        "-y",
        ...compInputs,
        "-filter_complex", compFilters.join(";"),
        "-map", "[vout]",
        "-an",
        "-t", recipe.durationS.toFixed(4),
        "-r", String(recipe.fps),
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-bf", "0",
        "-g", gop,
        "-keyint_min", gop,
        "-sc_threshold", "0",
        "-crf", "20",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        videoOnlyPath,
      ],
      { workdir: opts.workdir, timeoutMs: remainingMs(), signal: opts.signal },
    );
  }

  const hasExplicitVoice = Boolean(recipe.audio?.some((c) => c.kind === "voice"));
  const baseMuted = Boolean((recipe.baseVideo as { mute?: boolean } | undefined)?.mute);
  const implicitHybridBaseAudio: SandboxAudioCue[] =
    !hasExplicitVoice &&
    !baseMuted &&
    recipe.mode === SANDBOX_MODE_HYBRID &&
    recipe.baseVideo?.asset &&
    opts.mounted.byAlias[recipe.baseVideo.asset.trim()]?.hasAudio
      ? [
          {
            asset: recipe.baseVideo.asset,
            kind: "voice",
            atS: 0,
            inS: Math.max(0, Number(recipe.baseVideo.inS) || 0),
            durS:
              recipe.baseVideo.durS !== undefined && Number.isFinite(recipe.baseVideo.durS) && recipe.baseVideo.durS > 0
                ? Math.min(recipe.durationS, recipe.baseVideo.durS)
                : recipe.durationS,
          },
        ]
      : [];
  const audioCues = [...implicitHybridBaseAudio, ...(recipe.audio ?? [])];
  const hasBusAudio = audioCues.length > 0;
  let resolvedAudioCues: ResolvedSandboxAudioCue[] = [];
  if (hasBusAudio) {
    const audioWav = path.join(opts.workdir, "master-audio.wav");
    resolvedAudioCues = await renderSandboxAudioBus({
      cues: audioCues,
      durationS: recipe.durationS,
      mounted: opts.mounted,
      workdir: opts.workdir,
      outWavPath: audioWav,
      remainingMs,
      signal: opts.signal,
    });
    await runScrubbedMediaTool(
      [
        "-y",
        "-i", videoOnlyPath,
        "-i", audioWav,
        "-map", "0:v:0",
        "-map", "1:a:0",
        "-c:v", "copy",
        "-c:a", "aac",
        "-b:a", "192k",
        "-movflags", "+faststart",
        masterPath,
      ],
      { workdir: opts.workdir, timeoutMs: remainingMs(), signal: opts.signal },
    );
  } else {
    await rename(videoOnlyPath, masterPath);
  }

  if (!existsSync(masterPath)) {
    throw new Error("Sandbox finished without producing master.mp4.");
  }
  // a clip filmed upright under a layer can leave its turn tag on the render (preview.ts NO_TURN_TAG), however it was drawn
  await keepUpright(masterPath);
  const bytes = statSync(masterPath).size;
  if (bytes > SANDBOX_MAX_OUTPUT_BYTES) {
    throw new Error(`Sandbox output exceeded ${Math.round(SANDBOX_MAX_OUTPUT_BYTES / (1024 * 1024))} MB limit.`);
  }

  return {
    masterPath,
    hasAudio: hasBusAudio || graphHasAudio,
    layers,
    resolvedAudioCues,
    blockedRequests,
    bytes,
  };
}
