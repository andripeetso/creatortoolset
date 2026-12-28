import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { promisify } from "node:util";
import { ffprobeCommand } from "../../ffmpeg-runtime";
import { blobs, libraryDb } from "../db";
import { ffmpeg, runMediaBuffer, runMediaTool, spawnKillable } from "./run";

const execFileAsync = promisify(execFile);

/**
 * What the library keeps of a file's probe (tasks/media-library-plan.md, section 5). Built field by field from
 * ffprobe's output: the container's and streams' `tags` objects are never copied, so GPS and other metadata
 * cannot reach the database.
 */
export interface ProbeSummary {
  duration: number; // seconds
  width: number;
  height: number;
  fps: number;
  rotation: number; // 0 | 90 | 180 | 270, clockwise
  format: string;
  vcodec: string;
  pixFmt: string;
  acodec: string;
  /** number of audio streams in the container (multi-track recordings have 2+) */
  audioStreams?: number;
  /** number of audio channels in the first audio stream (1 = mono, 2 = stereo, etc.) */
  channels?: number;
  /** video color transfer characteristic (e.g. "arib-std-b67" for HLG, "smpte2084" for PQ/HDR10, "bt709") */
  colorTransfer?: string;
  /** video color primaries (e.g. "bt2020", "bt709") */
  colorPrimaries?: string;
  /** video color matrix/space (e.g. "bt2020nc", "bt709") */
  colorSpace?: string;
  capturedAt?: number; // ms, from the container's creation_time (a photo's EXIF DateTimeOriginal)
  /** minutes east of UTC where it was filmed, when the file says (an iPhone's creation date, a photo's EXIF offset) */
  tz?: number;
  /** a photo's EXIF names the camera that made it (make or model): footage, never a graphic (shoots.ts isGraphic). Set by every probe of a file's own header */
  camera?: boolean;
  timecode?: string; // start timecode "HH:MM:SS:FF" (";" before FF for drop frame), when the file carries one
  cover?: true; // the only picture is a cover (a song's album art): a still for the thumbnail, not video to describe
  song?: true; // sound only or under a cover, tagged with an artist or an album: a released track, not someone talking
  /** ISO 3166-1 alpha-2 of where it was filmed, from the file's own location; "" when it has none or it is at sea. Never the coordinates */
  country?: string;
  /** the library's own turn on top of `rotation` (the AI's or the person's, api/library/turn.ts); never read from the file */
  turn?: number;
  /** Peak audio onset/impact lead-in time (seconds) for short audio/SFX clips (<= 15 s), used by SFX placement alignment. */
  onsetS?: number;
  /** Active RMS loudness (dBFS) over non-silent frames (> -50 dBFS) for short audio/SFX clips (<= 15 s), used for per-SFX normalization. */
  activeRmsDbfs?: number;
  /** Sample peak amplitude (dBFS) for short audio/SFX clips (<= 15 s), used to guard headroom during normalization. */
  peakDbfs?: number;
}

const TIMECODE = /^\d\d:\d\d:\d\d[:;]\d\d$/;

/** Maximum duration (seconds) for audio to be auto-flagged as a song purely from artist/album metadata (longer files are typically podcasts, interviews, or voice recordings). */
export const MAX_SONG_DURATION_S = 8 * 60;

/** Tags/genres that explicitly mark a spoken recording (podcast, voice memo, audiobook) rather than a music track. */
const SPOKEN_TAG_VALUE = /\b(podcast|speech|spoken|audiobook|voice\s*memo|interview|talk|lecture|narration|episode)\b/i;

/** HDR transfer functions that require SDR tonemapping for Rec.709 proxies and thumbnails. */
export const HDR_TRANSFERS = new Set(["arib-std-b67", "smpte2084"]);

export const isHdrTransfer = (transfer?: string | null): boolean => !!transfer && HDR_TRANSFERS.has(transfer.toLowerCase());
export const isHdr = (p: Pick<ProbeSummary, "colorTransfer"> | null | undefined): boolean => isHdrTransfer(p?.colorTransfer);

const validColor = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase();
  return s && s !== "unknown" && s !== "reserved" && s !== "unspecified" ? s : undefined;
};

type Json = Record<string, any>;

const rate = (r: unknown) => {
  const [a, b] = String(r ?? "").split("/").map(Number);
  const fps = b ? a / b : a;
  return Number.isFinite(fps) && fps >= 0.001 && fps <= 240 ? Math.round(fps * 1000) / 1000 : 0;
};

function hasSpokenAudioTags(tags: Record<string, unknown> | undefined): boolean {
  if (!tags) return false;
  for (const [k, raw] of Object.entries(tags)) {
    const key = k.toLowerCase();
    const val = String(raw ?? "");
    if (key === "podcast" && val === "1") return true;
    if (key === "media_type" && val === "2") return true;
    if ((key === "genre" || key === "album" || key === "title" || key === "comment") && SPOKEN_TAG_VALUE.test(val)) return true;
  }
  return false;
}

export function parseProbe(json: { format?: Json; streams?: Json[]; stream_groups?: Json[] }): ProbeSummary {
  const pictures = json.streams?.filter((s) => s.codec_type === "video") ?? [];
  const isCover = (s: Json) => s.disposition?.attached_pic === 1;
  const v = pictures.find((s) => !isCover(s)) ?? pictures[0];
  const audios = json.streams?.filter((s) => s.codec_type === "audio") ?? [];
  const a = audios[0];
  // an iPhone HEIC is a grid of 512 px tiles, each its own stream: the photo's size is the grid's
  const grids = json.stream_groups?.filter((g) => g.type === "Tile Grid") ?? [];
  const grid = (grids.find((g) => g.disposition?.default === 1) ?? grids[0])?.components?.[0];
  // Clockwise degrees to show the picture upright. ffmpeg 7 writes the display matrix as side data, where
  // rotation is the negative of that; older builds wrote a `rotate` tag already clockwise. Read both, copy neither.
  const matrix = v?.side_data_list?.find((d: Json) => d.rotation !== undefined)?.rotation;
  const turn = matrix !== undefined ? -Number(matrix) : Number(v?.tags?.rotate ?? 0);
  // an iPhone's (or a pair of glasses') own filming date ("2026-11-12T14:03:22-0600"); creation_time is when the file was
  // written, which for an edited, exported or sent clip is days later. creation_time only when the file has no other
  const filmedTag = String(json.format?.tags?.["com.apple.quicktime.creationdate"] ?? "");
  const capturedAt = Date.parse(filmedTag.replace(/([+-]\d\d)(\d\d)$/, "$1:$2")) || Date.parse(json.format?.tags?.creation_time ?? "");
  const tz = offsetOf(/[+-]\d\d:?\d\d$/.exec(filmedTag)?.[0]);
  // only a string in the strict timecode shape is kept, never the tag object
  const timecode = [v?.tags?.timecode, json.format?.tags?.timecode, ...(json.streams ?? []).map((s) => s.tags?.timecode)].find(
    (t) => typeof t === "string" && TIMECODE.test(t),
  ) as string | undefined;
  // Some recordings have a length on the tracks only. A cover picture has no playback time.
  const seconds = (s?: Json) => {
    const n = Number(s?.duration);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const duration = seconds(json.format) || Math.max(0, ...pictures.filter((s) => !isCover(s)).map(seconds), ...audios.map(seconds));
  const colorTransfer = validColor(v?.color_transfer);
  const colorPrimaries = validColor(v?.color_primaries);
  const colorSpace = validColor(v?.color_space);
  const formatTags = json.format?.tags as Record<string, unknown> | undefined;
  const isAudioOnly = !!a && (!v || isCover(v));
  const songTag =
    isAudioOnly &&
    duration <= MAX_SONG_DURATION_S &&
    !hasSpokenAudioTags(formatTags) &&
    Object.keys(formatTags ?? {}).some((k) => /^(artist|album)$/i.test(k));
  return {
    duration,
    width: Number(grid?.width ?? v?.width) || 0,
    height: Number(grid?.height ?? v?.height) || 0,
    fps: v ? rate(v.avg_frame_rate) || rate(v.r_frame_rate) : 0,
    rotation: ((Math.round(turn) % 360) + 360) % 360,
    format: json.format?.format_name ?? "",
    vcodec: String(v?.codec_name ?? ""),
    pixFmt: String(v?.pix_fmt ?? ""),
    acodec: String(a?.codec_name ?? ""),
    ...(audios.length > 0 ? { audioStreams: audios.length } : {}),
    ...(Number.isInteger(Number(a?.channels)) && Number(a?.channels) > 0 ? { channels: Number(a?.channels) } : {}),
    ...(colorTransfer ? { colorTransfer } : {}),
    ...(colorPrimaries ? { colorPrimaries } : {}),
    ...(colorSpace ? { colorSpace } : {}),
    ...(Number.isFinite(capturedAt) ? { capturedAt } : {}),
    ...(tz !== undefined ? { tz } : {}),
    ...(timecode ? { timecode } : {}),
    ...(v && isCover(v) ? { cover: true as const } : {}),
    ...(songTag ? { song: true as const } : {}),
  };
}

// how a downloaded song is named ("... (Official Audio)", "(Lyrics)", "Visualizer", "feat. X"); applied to audio-only files
const SONG_TITLE = /\bofficial (music )?video\b|\bofficial audio\b|\blyric video\b|[([](official )?(audio|lyrics?)[)\]]|\bvisuali[sz]er\b|\b(feat|ft)\. /i;

/**
 * A song, by its file's tags or its name (audio-only files): music, so it gets no transcript, description or duplicate check (worker.ts).
 * Real video files (podcasts, interviews, vlogs with "ft. Guest" or "(Official Video)" in the title) are never treated as songs.
 */
export const looksLikeSong = (title: string, p: ProbeSummary) => {
  const audioOnly = !p.vcodec || !!p.cover;
  return !!p.song || (audioOnly && SONG_TITLE.test(title));
};

/**
 * Placeholder probe written when a file stays on a Mac without ffprobe metadata yet (library/on-mac.ts, library/held.ts):
 * `vcodec: "mac"` (video) or `""` (audio), empty `format`, empty `acodec`. Not a real probe, so empty `acodec` does NOT mean silent.
 */
export const isMacPlaceholderProbe = (p: Pick<ProbeSummary, "vcodec" | "acodec" | "format"> | null | undefined): boolean =>
  !!p && !p.format && !p.acodec && (p.vcodec === "mac" || !p.vcodec);

/** Whether a probed clip may carry audio: true when `acodec` is known or the probe is a Mac placeholder not yet ffprobed. */
export const mayHaveAudio = (p: Pick<ProbeSummary, "vcodec" | "acodec" | "format"> | null | undefined): boolean =>
  !!p && (!!p.acodec || isMacPlaceholderProbe(p));

/** Reads an EBML file's DocType ("matroska" or "webm") from its header; null when it is neither. */
export async function ebmlDocType(file: string): Promise<"matroska" | "webm" | null> {
  const f = await open(file, "r").catch(() => null);
  if (!f) return null;
  const buf = Buffer.alloc(4096);
  const { bytesRead } = await f.read(buf, 0, buf.length, 0).finally(() => f.close());
  const b = buf.subarray(0, bytesRead);
  if (b.length < 12 || b[0] !== 0x1a || b[1] !== 0x45 || b[2] !== 0xdf || b[3] !== 0xa3) return null;
  const vint = (at: number, keepMask = false): [number, number] | null => {
    if (at >= b.length || !b[at]) return null;
    let w = 1;
    for (let m = 0x80; !(b[at]! & m) && w <= 8; m >>= 1) w++;
    if (w > 8 || at + w > b.length) return null;
    let v = keepMask ? b[at]! : b[at]! & (0xff >> w);
    for (let i = 1; i < w; i++) v = v * 256 + b[at + i]!;
    return [v, at + w];
  };
  const hdr = vint(4);
  if (!hdr) return null;
  const end = Math.min(b.length, hdr[1] + hdr[0]);
  for (let i = hdr[1]; i < end; ) {
    const id = vint(i, true);
    const sz = id && vint(id[1]);
    if (!id || !sz || sz[1] + sz[0] > end) break;
    if (id[0] === 0x4282) {
      const doc = b.subarray(sz[1], sz[1] + sz[0]).toString("ascii").replace(/\0+$/, "");
      return doc === "matroska" || doc === "webm" ? doc : null;
    }
    i = sz[1] + sz[0];
  }
  return null;
}

/** Maximum clip duration (seconds) probed for SFX onset lead-in and active loudness metrics. */
const MAX_ONSET_PROBE_S = 15;

const ACTIVE_RMS_GATE_LIN = 10 ** (-50 / 20); // -50 dBFS active-frame gate

export interface ShortAudioMetrics {
  onsetS: number;
  activeRmsDbfs?: number;
  peakDbfs?: number;
}

/**
 * Probes peak onset/impact time (`onsetS`), active RMS loudness (`activeRmsDbfs`, across 20 ms
 * windows above -50 dBFS), and sample peak (`peakDbfs`) of a short audio/SFX clip (<= 15 s)
 * in a single FFmpeg mono PCM pass. Returns `undefined` if decoding fails or duration exceeds 15 s.
 */
export async function probeShortAudioMetrics(file: string, durationS?: number): Promise<ShortAudioMetrics | undefined> {
  if (typeof durationS === "number" && Number.isFinite(durationS) && (durationS <= 0 || durationS > MAX_ONSET_PROBE_S)) {
    return undefined;
  }
  const sampleRate = 48000;
  const windowSamples = 960; // 20 ms at 48000 Hz
  const windowSec = windowSamples / sampleRate;
  try {
    const res = await runMediaTool(
      ["-nostdin", "-vn", "-t", String(MAX_ONSET_PROBE_S), "-i", file, "-ac", "1", "-ar", String(sampleRate), "-f", "s16le", "pipe:1"],
      { soon: true, captureStdout: true, timeoutMs: 8_000 },
    );
    if (res.aborted || res.timedOut || res.code !== 0 || res.stdout.length < windowSamples * 2) {
      return undefined;
    }
    const buf = res.stdout;
    const totalSamples = Math.floor(buf.length / 2);
    const totalWindows = Math.floor(totalSamples / windowSamples);
    if (totalWindows <= 0) return undefined;

    // ITU-R BS.1770-4 K-weighting biquad coefficients at 48 kHz:
    // Stage 1: pre-filter high-shelf (+4 dB @ ~1681 Hz)
    const s1b0 = 1.53512485958697;
    const s1b1 = -2.69169618940638;
    const s1b2 = 1.19839281085285;
    const s1a1 = -1.69065929318241;
    const s1a2 = 0.73248077421585;
    // Stage 2: RLB high-pass (~38.14 Hz)
    const s2b0 = 1.0;
    const s2b1 = -2.0;
    const s2b2 = 1.0;
    const s2a1 = -1.99004745483398;
    const s2a2 = 0.99007225036621;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    let z1 = 0, z2 = 0, w1 = 0, w2 = 0;

    const rms = new Float64Array(totalWindows);
    let maxRms = 0;
    let peak = 0;
    let activeMeanSqSum = 0;
    let activeWindows = 0;
    for (let w = 0; w < totalWindows; w++) {
      let sumSq = 0;
      const base = w * windowSamples;
      for (let i = 0; i < windowSamples; i++) {
        const s = buf.readInt16LE((base + i) * 2) / 32768;
        const abs = Math.abs(s);
        if (abs > peak) peak = abs;
        // Stage 1 (high-shelf)
        const u = s1b0 * s + s1b1 * x1 + s1b2 * x2 - s1a1 * y1 - s1a2 * y2;
        x2 = x1; x1 = s; y2 = y1; y1 = u;
        // Stage 2 (RLB high-pass)
        const k = s2b0 * u + s2b1 * z1 + s2b2 * z2 - s2a1 * w1 - s2a2 * w2;
        z2 = z1; z1 = u; w2 = w1; w1 = k;
        sumSq += k * k;
      }
      const meanSq = sumSq / windowSamples;
      const val = Math.sqrt(meanSq);
      rms[w] = val;
      if (val > maxRms) maxRms = val;
      if (val >= ACTIVE_RMS_GATE_LIN) {
        activeMeanSqSum += meanSq;
        activeWindows++;
      }
    }
    const peakDbfs = peak > 1e-6 ? Math.round(20 * Math.log10(peak) * 10) / 10 : undefined;
    const activeRms = activeWindows > 0 ? Math.sqrt(activeMeanSqSum / activeWindows) : 0;
    const activeRmsDbfs = activeRms > 1e-6 ? Math.round(20 * Math.log10(activeRms) * 10) / 10 : undefined;

    if (maxRms < 1e-4) {
      return {
        onsetS: 0,
        ...(activeRmsDbfs !== undefined ? { activeRmsDbfs } : {}),
        ...(peakDbfs !== undefined ? { peakDbfs } : {}),
      };
    }

    // First peak plateau within -3 dB (0.7079x) of max RMS, capped at 300 ms plateau so long sustains align to attack.
    const threshold = maxRms * 0.7079;
    let firstIdx = -1;
    for (let w = 0; w < totalWindows; w++) {
      if (rms[w]! >= threshold) {
        firstIdx = w;
        break;
      }
    }
    let onsetS = 0;
    if (firstIdx > 0) {
      let endIdx = firstIdx;
      const maxEndIdx = Math.min(totalWindows - 1, firstIdx + 15);
      while (endIdx + 1 <= maxEndIdx && rms[endIdx + 1]! >= threshold) {
        endIdx++;
      }
      const centerS = ((firstIdx + endIdx) / 2 + 0.5) * windowSec;
      const effectiveDur =
        typeof durationS === "number" && Number.isFinite(durationS) && durationS > 0
          ? durationS
          : totalSamples / sampleRate;
      const maxClamped = Math.max(0, effectiveDur - 0.05);
      const clamped = Math.max(0, Math.min(maxClamped, centerS));
      const rounded = Math.round(clamped * 1000) / 1000;
      onsetS = rounded < 0.03 ? 0 : rounded;
    }

    return {
      onsetS,
      ...(activeRmsDbfs !== undefined ? { activeRmsDbfs } : {}),
      ...(peakDbfs !== undefined ? { peakDbfs } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Resolves a server-held library blob by `sourceKey` and probes short-audio onset/RMS/peak metrics in one pass. */
export async function probeShortAudioMetricsForKey(sourceKey: string, durationS?: number): Promise<ShortAudioMetrics | undefined> {
  if (!sourceKey) return undefined;
  const localPath = await blobs.localCopy(sourceKey).catch(() => "");
  if (!localPath) return undefined;
  return probeShortAudioMetrics(localPath, durationS);
}

/**
 * Probes the peak audio onset/impact time (seconds) of a short audio/SFX clip (<= 15 s).
 * Delegates to `probeShortAudioMetrics` so onset and loudness metrics share one decode pass.
 */
export async function probeAudioOnsetS(file: string, durationS?: number): Promise<number | undefined> {
  return (await probeShortAudioMetrics(file, durationS))?.onsetS;
}

/** Probes a file with ffprobe, and where it was filmed. Rejects when ffprobe fails or the file is not media. */
export async function probe(file: string): Promise<ProbeSummary> {
  // stream groups (a HEIC's tile grid) need ffprobe 7.1; an older one on PATH refuses the option and is asked without it
  const json = await ffprobe(file, ["-show_format", "-show_streams", "-show_stream_groups"]).catch(() => ffprobe(file, ["-show_format", "-show_streams"]));
  const p = parseProbe(json);
  if (p.format === "matroska,webm") {
    const doc = await ebmlDocType(file);
    if (doc) p.format = doc;
  }
  // a recording that was never finished (the recorder crashed) carries no length, and a video with none is read as a
  // still picture: its length is its picture's packets at its rate, counted in one pass over the file
  if (!p.duration && p.fps && !p.cover && (p.format.includes("matroska") || p.format.includes("webm"))) {
    const v = json.streams?.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
    const sel = typeof v?.index === "number" ? String(v.index) : "v:0";
    const n = await ffprobe(file, ["-select_streams", sel, "-count_packets", "-show_entries", "stream=nb_read_packets"]).then((j) => Number(j.streams?.[0]?.nb_read_packets), () => 0);
    p.duration = Math.round((n / p.fps) * 1000) / 1000 || 0;
  }
  const isShortAudio = !!p.acodec && (!p.vcodec || !!p.cover) && p.duration > 0 && p.duration <= MAX_ONSET_PROBE_S;
  const shortMetrics = isShortAudio ? await probeShortAudioMetrics(file, p.duration) : undefined;
  const exif = await photoExif(file);
  return {
    ...p,
    ...(shortMetrics ? {
      onsetS: shortMetrics.onsetS,
      ...(shortMetrics.activeRmsDbfs !== undefined ? { activeRmsDbfs: shortMetrics.activeRmsDbfs } : {}),
      ...(shortMetrics.peakDbfs !== undefined ? { peakDbfs: shortMetrics.peakDbfs } : {}),
    } : {}),
    ...(p.capturedAt === undefined && exif.takenAt !== undefined ? { capturedAt: exif.takenAt, ...(exif.tz !== undefined ? { tz: exif.tz } : {}) } : {}),
    camera: exif.camera,
    country: (await countryOf(json)) || exif.country,
  };
}

/** Minutes east of UTC from "+HH:MM", "-HHMM"; undefined when it is not one. */
export function offsetOf(s: string | undefined): number | undefined {
  const m = /^([+-])(\d\d):?(\d\d)$/.exec(s?.trim() ?? "");
  const min = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : NaN;
  return Math.abs(min) <= 14 * 60 ? min : undefined;
}

/** Whether `file` has a sound track; true when ffprobe can't say, so the file is treated as it was before the check. */
export const hasSound = (file: string): Promise<boolean> =>
  ffprobe(file, ["-show_streams", "-select_streams", "a"]).then(
    (j) => !!j.streams?.length,
    () => true,
  );

const UNDECODABLE_AUDIO = new Set(["", "none", "unknown", "apac"]);

/**
 * 0-based audio stream ordinals (`0:a:<i>`) in `file` that FFmpeg can decode, skipping spatial/undecodable tracks (e.g. iPhone `apac`).
 * Uses `execFile` directly (not `spawnKillable`) so callers' ffmpeg pipelines remain isolated. Returns `[]` if probing fails.
 */
export async function decodableAudioStreams(file: string): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync(
      ffprobeCommand(),
      ["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_name", "-of", "json", file],
      { timeout: 8_000, maxBuffer: 1024 * 1024 },
    );
    const streams = (JSON.parse(stdout) as { streams?: { codec_name?: string }[] }).streams ?? [];
    const out: number[] = [];
    streams.forEach((s, idx) => {
      const codec = String(s.codec_name ?? "").toLowerCase();
      if (!UNDECODABLE_AUDIO.has(codec)) out.push(idx);
    });
    return out;
  } catch {
    return [];
  }
}

/** FFmpeg args to map the first decodable audio stream (or `0:a:0` if probe returned none). */
export function firstDecodableAudioMap(audioOrdinals: number[]): string[] {
  return ["-map", `0:a:${audioOrdinals[0] ?? 0}`];
}

/**
 * FFmpeg args to select or mix decodable audio tracks:
 * - 0 tracks or single decodable track at 0:a:0: empty (let ffmpeg decide; NO_DECODER fallback uses firstDecodableAudioMap)
 * - 1 decodable track at ordinal > 0 (e.g. undecodable iPhone `apac` at 0:a:0, AAC at 0:a:1): explicit `-map 0:a:<ordinal>`
 * - 2+ tracks: `amix` all decodable tracks into `[aout]`
 */
export function audioMixArgs(audioOrdinals: number[]): string[] {
  if (audioOrdinals.length === 0) return [];
  if (audioOrdinals.length === 1) return audioOrdinals[0]! > 0 ? ["-map", `0:a:${audioOrdinals[0]}`] : [];
  const inputs = audioOrdinals.map((i) => `[0:a:${i}]`).join("");
  return [
    "-filter_complex",
    `${inputs}amix=inputs=${audioOrdinals.length}:duration=longest:dropout_transition=0:normalize=0[aout]`,
    "-map",
    "[aout]",
  ];
}

/** Reads the primary video stream's color transfer/primaries/space/pixFmt via ffprobe (empty object on error). */
export async function detectVideoColor(file: string): Promise<{ colorTransfer?: string; colorPrimaries?: string; colorSpace?: string; pixFmt?: string }> {
  try {
    const { stdout } = await execFileAsync(
      ffprobeCommand(),
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer,color_primaries,color_space,pix_fmt", "-of", "json", file],
      { timeout: 8_000, maxBuffer: 1024 * 1024 },
    );
    const s = (JSON.parse(stdout) as { streams?: Json[] }).streams?.[0];
    if (!s) return {};
    const colorTransfer = validColor(s.color_transfer);
    const colorPrimaries = validColor(s.color_primaries);
    const colorSpace = validColor(s.color_space);
    const pixFmt = typeof s.pix_fmt === "string" && s.pix_fmt ? s.pix_fmt : undefined;
    return {
      ...(colorTransfer ? { colorTransfer } : {}),
      ...(colorPrimaries ? { colorPrimaries } : {}),
      ...(colorSpace ? { colorSpace } : {}),
      ...(pixFmt ? { pixFmt } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * FFmpeg video filter chain to tonemap HLG (`arib-std-b67`) or PQ (`smpte2084`) HDR footage into SDR Rec.709.
 * Uses `setparams` with safe BT.2020 defaults when primaries/matrix are omitted so `zscale` always has a valid color path.
 */
export function hdrTonemapFilter(color: { colorTransfer?: string; colorPrimaries?: string; colorSpace?: string }): string {
  const trc = color.colorTransfer && HDR_TRANSFERS.has(color.colorTransfer.toLowerCase()) ? color.colorTransfer.toLowerCase() : "arib-std-b67";
  const primaries = color.colorPrimaries ?? "bt2020";
  const space = color.colorSpace ?? "bt2020nc";
  return `setparams=color_primaries=${primaries}:color_trc=${trc}:colorspace=${space},zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p`;
}

export function ffprobe(file: string, args: string[], timeoutMs = 30_000): Promise<{ format?: Json; streams?: Json[]; stream_groups?: Json[] }> {
  return new Promise((resolve, reject) => {
    const p = spawnKillable(ffprobeCommand(), ["-v", "error", ...args, "-of", "json", file]);
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; p.kill("SIGKILL"); }, timeoutMs) : undefined;
    timer?.unref();
    p.stdout.on("data", (d) => (out += d.toString()));
    p.stderr.on("data", (d) => (err = (err + d.toString()).slice(-2000)));
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`ffprobe timed out after ${timeoutMs}ms`));
      if (code !== 0) return reject(new Error(err.trim() || `ffprobe exited ${code}`));
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(e);
      }
    });
  });
}

/** Plays in every current browser (including Safari and Apple AVFoundation apps) without a proxy. */
export function browserPlayable(p: Pick<ProbeSummary, "format" | "vcodec" | "pixFmt" | "acodec" | "colorTransfer">): boolean {
  const audioOk = !p.acodec || ["aac", "mp3"].includes(p.acodec);
  const pixOk = !p.vcodec || (["yuv420p", "yuvj420p"].includes(p.pixFmt) && !isHdrTransfer(p.colorTransfer));
  // Never AV1 (chip-dependent on Safari/Apple) and never WebM/VP8/VP9/Opus (unplayable on Safari/iOS/macOS AVFoundation):
  // only 8-bit SDR H.264/AAC/MP3 in MP4 plays universally without a proxy.
  const mp4 = p.format.includes("mp4") && ["h264", ""].includes(p.vcodec);
  return audioOk && pixOk && mp4;
}

/** The file's own location as ISO 6709 ("+59.4370+024.7536+012.3/"): latitude then longitude, decimal degrees. */
const ISO6709 = /^([+-]\d{1,2}(?:\.\d+)?)([+-]\d{1,3}(?:\.\d+)?)/;
const LOCATION_TAGS = ["com.apple.quicktime.location.ISO6709", "location", "location-eng"];

/** The country a file was filmed in, from its location tag; "" when it has none. The coordinates stay in here. */
export async function countryOf(json: { format?: Json }): Promise<string> {
  const tag = LOCATION_TAGS.map((k) => json.format?.tags?.[k]).find((v) => typeof v === "string");
  const m = typeof tag === "string" ? ISO6709.exec(tag.trim()) : null;
  const [lat, lon] = m ? [Number(m[1]), Number(m[2])] : [NaN, NaN];
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? countryAt(lat, lon) : "";
}

/** How much of a photo's start is read for its EXIF: a JPEG's is at the top, an iPhone HEIC's ~95 KB in (after its thumbnail). */
const EXIF_HEAD = 512 * 1024;

/** What a photo's EXIF says (JPEG, HEIC): the country it was taken in ("" when it has no GPS), whether a camera made it, when. */
export interface PhotoExif {
  country: string;
  camera: boolean;
  takenAt?: number;
  tz?: number;
}

/**
 * A photo's EXIF; nothing found when it has none. ffprobe shows no EXIF. The coordinates stay in here.
 * ponytail: looks for the TIFF block in the file's first 512 KB instead of following HEIC's item locations; walk `iloc` if a camera puts it further in
 */
export async function photoExif(file: string): Promise<PhotoExif> {
  const none: PhotoExif = { country: "", camera: false };
  const f = await open(file, "r").catch(() => null);
  if (!f) return none;
  const head = Buffer.alloc(EXIF_HEAD);
  const { bytesRead } = await f.read(head, 0, EXIF_HEAD, 0).finally(() => f.close());
  const b = head.subarray(0, bytesRead);
  for (const sig of [Buffer.from("MM\0*"), Buffer.from("II*\0")]) {
    for (let at = b.indexOf(sig); at >= 0; at = b.indexOf(sig, at + 1)) {
      const x = exifOf(b, at);
      if (x && (x.gps || x.camera || x.takenAt !== undefined))
        return { country: x.gps ? await countryAt(x.gps[0], x.gps[1]) : "", camera: x.camera, ...(x.takenAt !== undefined ? { takenAt: x.takenAt } : {}), ...(x.tz !== undefined ? { tz: x.tz } : {}) };
    }
  }
  return none;
}

/** The TIFF block at `t`: its GPS, whether it names a camera (make or model), when it was taken (DateTimeOriginal); null when it is not one. */
function exifOf(b: Buffer, t: number): { gps: [number, number] | null; camera: boolean; takenAt?: number; tz?: number } | null {
  const le = b[t] === 0x49;
  const u16 = (o: number) => (le ? b.readUInt16LE(t + o) : b.readUInt16BE(t + o));
  const u32 = (o: number) => (le ? b.readUInt32LE(t + o) : b.readUInt32BE(t + o));
  const fits = (o: number, n: number) => o >= 0 && t + o + n <= b.length;
  const entries = (ifd: number) => {
    if (!fits(ifd, 2)) return [];
    return Array.from({ length: u16(ifd) }, (_, i) => ifd + 2 + i * 12).filter((e) => fits(e, 12)).map((e) => ({ tag: u16(e), count: u32(e + 4), value: e + 8 }));
  };
  // an ASCII value: in the entry when it fits in 4 bytes, else at its offset
  const ascii = (e: { count: number; value: number } | undefined) => {
    if (!e || e.count > 64) return "";
    const o = e.count <= 4 ? e.value : u32(e.value);
    return fits(o, e.count) ? b.subarray(t + o, t + o + e.count).toString("latin1").replace(/\0.*$/s, "").trim() : "";
  };
  if (!fits(0, 8)) return null;
  const top = entries(u32(4));
  const camera = top.some((e) => (e.tag === 0x010f || e.tag === 0x0110) && ascii(e) !== "");
  const exif = top.find((e) => e.tag === 0x8769);
  const sub = exif ? entries(u32(exif.value)) : [];
  // "2026:11:12 14:03:22", the camera's own clock; with OffsetTimeOriginal ("-06:00") it is a moment, else this server's time zone reads it
  const when = /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(ascii(sub.find((e) => e.tag === 0x9003)));
  const tz = offsetOf(ascii(sub.find((e) => e.tag === 0x9011)));
  const [y, mo, d, h, mi, s] = when ? when.slice(1).map(Number) : [];
  const local = when ? Date.UTC(y!, mo! - 1, d!, h!, mi!, s!) : NaN;
  const takenAt = !Number.isFinite(local) || y! < 1990 ? undefined : tz !== undefined ? local - tz * 60_000 : new Date(y!, mo! - 1, d!, h!, mi!, s!).getTime();
  const gps = (): [number, number] | null => {
    const at = top.find((e) => e.tag === 0x8825);
    if (!at) return null;
    const tags = new Map(entries(u32(at.value)).map((e) => [e.tag, e.value]));
    const angle = (tag: number) => {
      const v = tags.get(tag);
      const o = v === undefined ? -1 : u32(v);
      if (!fits(o, 24)) return NaN;
      const [dd, m, ss] = [0, 1, 2].map((i) => u32(o + i * 8) / u32(o + i * 8 + 4));
      return dd! + m! / 60 + ss! / 3600;
    };
    const ref = (tag: number) => (tags.has(tag) ? String.fromCharCode(b[t + tags.get(tag)!]!) : "");
    const lat = angle(2) * (ref(1) === "S" ? -1 : 1);
    const lon = angle(4) * (ref(3) === "W" ? -1 : 1);
    return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lat, lon] : null;
  };
  return { gps: gps(), camera, ...(takenAt !== undefined ? { takenAt, ...(tz !== undefined ? { tz } : {}) } : {}) };
}

type Country = [code: string, box: [west: number, south: number, east: number, north: number], polygons: number[][][]];
let borders: Country[] | null = null;
/** How far off a border a point still counts for the nearest country, degrees (~5 km): a beach, a harbour, a boat. */
const NEAR = 0.05;

/** The country (ISO 3166-1 alpha-2) at a point, offline (countries.ts, loaded on first use); "" out at sea. */
export async function countryAt(lat: number, lon: number): Promise<string> {
  borders ??= JSON.parse((await import("./countries")).default) as Country[];
  // even-odd over a polygon's rings: inside the outer ring and in none of its holes
  const crossings = (ring: number[]) => {
    let c = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const [xi, yi, xj, yj] = [ring[i]!, ring[i + 1]!, ring[j]!, ring[j + 1]!];
      if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  const near = (c: Country, by: number) => lon >= c[1][0] - by && lon <= c[1][2] + by && lat >= c[1][1] - by && lat <= c[1][3] + by;
  // inside two (a small country the outlines don't cut out of its neighbour, the Vatican in Italy): the smaller one
  const area = (c: Country) => (c[1][2] - c[1][0]) * (c[1][3] - c[1][1]);
  const hit = borders.filter((c) => near(c, 0) && c[2].some((rings) => rings.filter(crossings).length % 2 === 1)).sort((a, b) => area(a) - area(b))[0];
  if (hit) return hit[0];
  // just off a simplified coast: the nearest border within NEAR, longitude scaled to the latitude
  const k = Math.cos((lat * Math.PI) / 180);
  let best = { code: "", d: NEAR };
  for (const c of borders) {
    if (!near(c, NEAR)) continue;
    for (const ring of c[2].flat())
      for (let i = 0; i + 3 < ring.length; i += 2) {
        const [ax, ay, bx, by] = [(ring[i]! - lon) * k, ring[i + 1]! - lat, (ring[i + 2]! - lon) * k, ring[i + 3]! - lat];
        const t = Math.max(0, Math.min(1, -(ax * (bx - ax) + ay * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2 || 1)));
        const d = Math.hypot(ax + t * (bx - ax), ay + t * (by - ay));
        if (d < best.d) best = { code: c[0], d };
      }
  }
  return best.code;
}

/**
 * Clips probed before the country was kept get it once, from their location tag (a photo's EXIF) alone. Only files on this server's
 * own disk (a bucket's would be downloaded whole). A mac: key has no blob until upload replaces the key (on-mac.ts).
 * A missing file is left for the next start.
 */
export async function placeUnplaced(db = libraryDb()): Promise<number> {
  let n = 0;
  let after = "";
  const touched = new Set<string>();
  try {
    for (;;) {
      const rows = db
        .prepare(
          `SELECT v.id, v.source_key, a.library_id FROM asset_versions v JOIN assets a ON a.current_version_id = v.id JOIN libraries l ON l.id = a.library_id
           WHERE l.storage_kind = 'local' AND a.kind IN ('video', 'image') AND v.source_key NOT GLOB 'mac:*'
           AND v.probe IS NOT NULL AND json_type(v.probe, '$.country') IS NULL
           AND v.id > ? ORDER BY v.id LIMIT 100`,
        )
        .all(after) as { id: string; source_key: string; library_id: string }[];
      if (!rows.length) break;
      for (const r of rows) {
        const file = await blobs.localCopy(r.source_key).catch(() => null);
        const json = file && (await ffprobe(file, ["-show_entries", `format_tags=${LOCATION_TAGS.join(",")}`]).catch(() => null));
        if (!json) continue;
        db.prepare("UPDATE asset_versions SET probe = json_set(probe, '$.country', ?) WHERE id = ?").run((await countryOf(json)) || (await photoExif(file)).country, r.id);
        touched.add(r.library_id);
        n++;
      }
      after = rows[rows.length - 1]!.id;
    }
  } catch (e) {
    console.error("[library] place:", e);
  }
  const { libraryChanged } = await import("../access"); // the open pages' Where list refetches
  for (const id of touched) libraryChanged(id);
  return n;
}

/** What a finished file must be (docs/video-output-checks-prd.md §4.2). */
export interface RenderWant {
  duration: number;
  /** a sound track must be there (its length is the source's own business: a clip's sound may end early) */
  sound: boolean;
  /** only where the app sets the frame rate (D8): a burn-in keeps the source's, which may vary */
  fps?: number;
  width?: number;
  height?: number;
  /** fail the render when every sampled frame across the video is solid black */
  rejectBlack?: boolean;
}

export type RenderCheck = { ok: true } | { ok: false; why: string };

/** Limited-range video black is Y=16, full-range is Y=0; solid-black H.264 stays <= 20. */
const BLACK_LUMA_MAX = 20;

const num = (x: unknown) => (x === undefined || x === null || x === "" || Number.isNaN(Number(x)) ? undefined : Number(x));
/** A stream's seconds; a WebM's streams carry none, so the container's. */
const secondsOf = (s: Json | undefined, j: { format?: Json }) => num(s?.duration) ?? num(j.format?.duration) ?? 0;
const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
const secs = (x: number) => `${Math.abs(x).toFixed(1)} s`;

/** Seconds of `file`'s picture; Infinity when it can't be read, so a caller's own length stands. */
export const pictureSeconds = (file: string): Promise<number> =>
  ffprobe(file, ["-show_format", "-show_streams", "-select_streams", "v:0"]).then((j) => secondsOf(j.streams?.[0], j) || Infinity, () => Infinity);

/**
 * Decodes one frame at `at` seconds with `-xerror` and returns its peak grayscale luma (0..255), or null on decode
 * failure. Exits on the first pixel brighter than `BLACK_LUMA_MAX` so normal videos take microseconds.
 */
async function probeFrameMaxLuma(file: string, at: number): Promise<number | null> {
  const buf = await runMediaBuffer(
    ["-xerror", "-ss", Math.max(0, at).toFixed(3), "-i", file, "-map", "0:v:0", "-frames:v", "1", "-vf", "scale='min(320,iw)':-2", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"],
    { soon: true },
  ).catch(() => null);
  if (!buf || buf.length === 0) return null;
  let max = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i]!;
    if (v > max) {
      max = v;
      if (max > BLACK_LUMA_MAX) return max;
    }
  }
  return max;
}

/**
 * A finished file checked the way a viewer gets it: a picture as long as asked, a sound track where wanted, the frame
 * count where the app set the frame rate, and one frame read in the middle. `why` is one short line for a tooltip.
 */
export async function checkRender(file: string, want: RenderWant): Promise<RenderCheck> {
  const j = await ffprobe(file, ["-show_format", "-show_streams", ...(want.fps ? ["-count_packets"] : [])]).catch(() => null);
  if (!j) return { ok: false, why: "File could not be read" };
  const v = j.streams?.find((x) => x.codec_type === "video");
  if (!v) return { ok: false, why: "No picture" };
  const vDur = secondsOf(v, j);
  const fps = want.fps ?? (rate(v.avg_frame_rate) || 30);
  const off = vDur - want.duration;
  if (Math.abs(off) > 1 / fps + 0.05) return { ok: false, why: `Video is ${secs(off)} ${off < 0 ? "short" : "long"}` };
  if (want.width && want.height && (v.width !== want.width || v.height !== want.height)) {
    return { ok: false, why: `Video is ${v.width}×${v.height}, not ${want.width}×${want.height}` };
  }
  // every render is drawn upright, so a turn tag on one is wrong: its size reads right while every player turns it
  const turn = parseProbe(j).rotation;
  if (turn) return { ok: false, why: `Video is turned ${turn === 180 ? "upside down" : "on its side"}` };
  if (want.fps) {
    const need = Math.ceil(want.duration * want.fps);
    const has = num(v.nb_read_packets) ?? 0;
    if (Math.abs(has - need) > 1) return { ok: false, why: `Video has ${has} frames, not ${need}` };
  }
  if (want.sound && !j.streams?.some((x) => x.codec_type === "audio")) return { ok: false, why: "No sound" };
  const mid = vDur / 2;
  if (want.rejectBlack) {
    const midLuma = await probeFrameMaxLuma(file, mid);
    if (midLuma === null) return { ok: false, why: `Frame at ${clock(mid)} could not be read` };
    if (midLuma <= BLACK_LUMA_MAX) {
      // Middle frame is black: check 4 more points across the video (clamped to last frame PTS) so fades/dips never false-positive.
      const lastFrameT = Math.max(0, vDur - 1 / fps);
      const points = vDur >= 0.5 ? [0.1, 0.25, 0.75, 0.9].map((p) => Math.min(vDur * p, lastFrameT)) : [0, lastFrameT];
      let allBlack = true;
      for (const at of points) {
        const luma = await probeFrameMaxLuma(file, at);
        if (luma === null) return { ok: false, why: `Frame at ${clock(at)} could not be read` };
        if (luma > BLACK_LUMA_MAX) {
          allBlack = false;
          break;
        }
      }
      if (allBlack) {
        return { ok: false, why: "Video picture is completely black — add footage or animation cards before rendering" };
      }
    }
    return { ok: true };
  }
  // -xerror: a frame that does not decode ends ffmpeg with an error instead of a warning
  const read = await ffmpeg(["-xerror", "-ss", mid.toFixed(3), "-i", file, "-map", "0:v:0", "-frames:v", "1", "-f", "null", "-"], true).then(
    () => true,
    () => false,
  );
  return read ? { ok: true } : { ok: false, why: `Frame at ${clock(mid)} could not be read` };
}

export interface VideoAnomalySegment {
  startS: number;
  endS: number;
  durationS: number;
}

export interface VideoAnomalyReport {
  blackFrames: VideoAnomalySegment[];
  frozenFrames: VideoAnomalySegment[];
  unchecked?: boolean;
  error?: string;
}

const round2Probe = (n: number) => Math.round(n * 100) / 100;

/** Pure parser for FFmpeg `blackdetect` and `freezedetect` stderr output. */
export function parseVideoAnomalies(
  stderr: string,
  opts?: { durationS?: number; freezeMinS?: number },
): VideoAnomalyReport {
  const blackFrames: VideoAnomalySegment[] = [];
  const frozenFrames: VideoAnomalySegment[] = [];
  let pendingFreezeStart: number | null = null;
  let pendingFreezeDur: number | null = null;

  for (const line of stderr.split(/\r?\n/)) {
    const bm = /black_start:\s*([+-]?\d+(?:\.\d+)?)\s+black_end:\s*([+-]?\d+(?:\.\d+)?)\s+black_duration:\s*([+-]?\d+(?:\.\d+)?)/.exec(line);
    if (bm) {
      const startS = Number(bm[1]);
      const endS = Number(bm[2]);
      const durationS = Number(bm[3]);
      if (Number.isFinite(startS) && Number.isFinite(endS) && Number.isFinite(durationS) && durationS > 0) {
        blackFrames.push({ startS: round2Probe(startS), endS: round2Probe(endS), durationS: round2Probe(durationS) });
      }
      continue;
    }

    const fs = /freezedetect\.freeze_start:\s*([+-]?\d+(?:\.\d+)?)/.exec(line);
    if (fs) {
      const v = Number(fs[1]);
      if (Number.isFinite(v)) {
        pendingFreezeStart = v;
        pendingFreezeDur = null;
      }
      continue;
    }
    const fd = /freezedetect\.freeze_duration:\s*([+-]?\d+(?:\.\d+)?)/.exec(line);
    if (fd) {
      const v = Number(fd[1]);
      if (Number.isFinite(v)) pendingFreezeDur = v;
      continue;
    }
    const fe = /freezedetect\.freeze_end:\s*([+-]?\d+(?:\.\d+)?)/.exec(line);
    if (fe) {
      const endS = Number(fe[1]);
      if (Number.isFinite(endS) && pendingFreezeStart !== null) {
        const durationS = pendingFreezeDur !== null && pendingFreezeDur > 0 ? pendingFreezeDur : Math.max(0, endS - pendingFreezeStart);
        if (durationS > 0) {
          frozenFrames.push({ startS: round2Probe(pendingFreezeStart), endS: round2Probe(endS), durationS: round2Probe(durationS) });
        }
      }
      pendingFreezeStart = null;
      pendingFreezeDur = null;
    }
  }

  // Handle a freeze that ran until EOF without emitting freeze_end.
  if (pendingFreezeStart !== null && typeof opts?.durationS === "number" && Number.isFinite(opts.durationS)) {
    const dur = opts.durationS - pendingFreezeStart;
    const minFreeze = opts.freezeMinS ?? 1.5;
    if (dur >= minFreeze) {
      frozenFrames.push({
        startS: round2Probe(pendingFreezeStart),
        endS: round2Probe(opts.durationS),
        durationS: round2Probe(dur),
      });
    }
  }

  return { blackFrames, frozenFrames };
}

/**
 * Runs a single fast downscaled FFmpeg `blackdetect` + `freezedetect` pass across the entire video.
 * Never disguises errors or timeouts as a clean pass — returns `unchecked: true` with `error`.
 */
export async function detectVideoAnomalies(
  file: string,
  opts?: { durationS?: number; blackMinS?: number; freezeMinS?: number; timeoutMs?: number; signal?: AbortSignal },
): Promise<VideoAnomalyReport> {
  if (opts?.signal?.aborted) return { blackFrames: [], frozenFrames: [], unchecked: true, error: "Anomaly scan aborted" };
  const blackMinS =
    typeof opts?.blackMinS === "number" && Number.isFinite(opts.blackMinS) && opts.blackMinS > 0
      ? Math.max(0.05, Math.min(30, opts.blackMinS))
      : 0.25;
  const freezeMinS =
    typeof opts?.freezeMinS === "number" && Number.isFinite(opts.freezeMinS) && opts.freezeMinS > 0
      ? Math.max(0.2, Math.min(60, opts.freezeMinS))
      : 1.5;
  const timeoutMs =
    typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 30_000;

  const vf = `scale='min(320,iw)':-2,blackdetect=d=${blackMinS}:pix_th=0.08,freezedetect=n=-60dB:d=${freezeMinS}`;
  try {
    const lines: string[] = [];
    let pending = "";
    const res = await runMediaTool(
      ["-nostdin", "-nostats", "-an", "-i", file, "-vf", vf, "-f", "null", "-"],
      {
        soon: true,
        timeoutMs,
        signal: opts?.signal,
        maxStderrBytes: 16_000,
        onStderrChunk: (chunk) => {
          const combined = pending + chunk;
          const parts = combined.split(/\r?\n/);
          pending = parts.pop() ?? "";
          for (const line of parts) {
            if (line.includes("black_start:") || line.includes("freezedetect.")) lines.push(line);
          }
        },
      },
    );
    if (pending && (pending.includes("black_start:") || pending.includes("freezedetect."))) lines.push(pending);
    if (res.aborted) return { blackFrames: [], frozenFrames: [], unchecked: true, error: "Anomaly scan aborted" };
    if (res.timedOut) return { blackFrames: [], frozenFrames: [], unchecked: true, error: `Anomaly scan timed out after ${timeoutMs} ms` };
    if (res.code !== 0) {
      const tail = res.stderr.trim().split(/\r?\n/).at(-1)?.trim();
      return {
        blackFrames: [],
        frozenFrames: [],
        unchecked: true,
        error: tail ? `Anomaly scan failed (exit ${res.code}): ${tail}` : `Anomaly scan failed (exit ${res.code})`,
      };
    }
    return parseVideoAnomalies(lines.join("\n"), { durationS: opts?.durationS, freezeMinS });
  } catch (err) {
    return {
      blackFrames: [],
      frozenFrames: [],
      unchecked: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
