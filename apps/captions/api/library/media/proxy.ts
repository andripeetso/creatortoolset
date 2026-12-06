import { rm, stat } from "node:fs/promises";
import { ffmpegTo, NO_DECODER } from "./run";
import { browserPlayable, detectVideoColor, ffprobe, hdrTonemapFilter, isHdrTransfer, type ProbeSummary } from "./probe";
import { PROXY_QUALITIES, type ProxyQuality } from "../../../contracts/library";

/** A proxy is made only when the browser cannot play the source, or the source is above 1080p. */
/** Browsers (including Safari and Apple AVFoundation apps) play these audio codecs universally as they are. */
const PLAYABLE_AUDIO = ["aac", "mp3"];

/** True when the browser cannot play this probed file directly without a proxy. */
export function isUnplayable(p: ProbeSummary): boolean {
  // Never Ogg, WebM, Matroska, or Opus/Vorbis audio-only: Safari and Apple apps don't play them universally
  if (p.cover || !p.vcodec) return !PLAYABLE_AUDIO.includes(p.acodec) || p.format === "ogg" || p.format.includes("matroska") || p.format.includes("webm");
  return !browserPlayable(p);
}

/** A sound file (a song, with album art or none) plays as it is when its sound does (the play route then serves the file itself). */
export function needsProxy(p: ProbeSummary): boolean {
  if (p.cover || !p.vcodec) return isUnplayable(p);
  return isUnplayable(p) || Math.min(p.width, p.height) > 1080;
}

/**
 * Whether a clip gets a proxy: when the library keeps its proxies in the cloud, every video (not a still, not a song)
 * so a server elsewhere and the AI can work from them, and anything else the browser needs one for; else only what the
 * browser needs, while the library makes proxies.
 */
export function wantsProxy(p: ProbeSummary, opts: { cloud: boolean; on: boolean }): boolean {
  if (opts.cloud) return (!!p.vcodec && !p.cover && p.duration > 0) || needsProxy(p);
  return opts.on && needsProxy(p);
}

/**
 * A proxy has a keyframe every second. A video that plays as it is still gets one for the editor when its own are more
 * than this many seconds apart: a phone's and a camera's are 0.5 to 2 s apart, so a proxy would gain them nothing; a
 * screen recording's, a stream's or a download's are 4 to 10 s apart, and every seek decodes the frames since the last.
 */
export const SPARSE_S = 2;
/** How much of the file's start is read for it: 0.05 to 0.08 s a file, an 80 Mbit/s 4K one too. */
const GAP_READ_S = 8;

/** A summary as kept (asset_versions.probe), with what only the editor's ask measures (places.ts ensureLibraryProxies). */
export type Keyed = ProbeSummary & { /** seconds: the longest wait between two keyframes in the file's first seconds (keyGap) */ keyGap?: number };

/** Its keyframes are too far apart to scrub: its proxy is kept whatever its size, and made at the quality's own rate. */
export const farApart = (p: Keyed): boolean => (p.keyGap ?? 0) > SPARSE_S;

const packetTime = (x: { pts_time?: string; dts_time?: string }): number => {
  const pts = x.pts_time !== undefined && x.pts_time !== "" ? Number(x.pts_time) : NaN;
  if (Number.isFinite(pts)) return pts;
  return x.dts_time !== undefined && x.dts_time !== "" ? Number(x.dts_time) : NaN;
};

/** The longest wait between two keyframes among `packets` (ffprobe's, in any order), the waits before the first and after the last too. */
export function gapOf(packets: { pts_time?: string; dts_time?: string; flags?: string }[]): number {
  let min = Infinity;
  let max = -Infinity;
  const keys: number[] = [];
  for (const x of packets) {
    const t = packetTime(x);
    if (!Number.isFinite(t)) continue;
    if (t < min) min = t;
    if (t > max) max = t;
    if (x.flags?.includes("K")) keys.push(t);
  }
  if (min === Infinity) return 0;
  if (!keys.length) return max - min;
  keys.sort((a, b) => a - b);
  let best = Math.max(keys[0]! - min, max - keys[keys.length - 1]!);
  for (let i = 1; i < keys.length; i++) {
    const d = keys[i]! - keys[i - 1]!;
    if (d > best) best = d;
  }
  return best;
}

/** The longest wait between two keyframes in the first seconds of a video file. Only packet headers are read, no frame is decoded. */
export async function keyGap(file: string): Promise<number> {
  const json = (await ffprobe(file, ["-select_streams", "v:0", "-show_entries", "packet=pts_time,dts_time,flags", "-read_intervals", `%+${GAP_READ_S}`], 8000)) as {
    packets?: { pts_time?: string; dts_time?: string; flags?: string }[];
  };
  return gapOf(json.packets ?? []);
}

const TONEMAP_FAIL = /zscale|tonemap|setparams|no such filter|error while filtering/i;

/**
 * The Proxy quality's encode (UNIFIED-PRD §4.1): short side capped and never upscaled, libx264 veryfast, the quality's CRF,
 * a video rate capped at the quality's max and at 0.8 × the source's rate, every sound track kept (in order, with its
 * channels and flags, so a reader that picks a track the way ffmpeg does hears the same one in the proxy as in the
 * original). Returns false, with no file left, when the proxy is not smaller than its source (rule 3): the source then
 * serves as its own light copy. `duration` (seconds) gives the source's rate; 0 leaves only the quality's cap.
 * HDR footage (HLG `arib-std-b67` / PQ `smpte2084`) is tonemapped to SDR Rec.709 when `zscale`/`tonemap` is available,
 * falling back safely to plain SDR scaling if the filter graph is unavailable.
 */
export async function makeProxy(src: string, out: string, soundOnly = false, quality: ProxyQuality = "standard", duration = 0, keepIfLarger = false): Promise<boolean> {
  const bytes = (await stat(src)).size;
  const q = PROXY_QUALITIES.find((x) => x.value === quality) ?? PROXY_QUALITIES[1]!;
  const kbps = Math.max(100, Math.floor(Math.min(q.maxKbps, duration > 0 ? (0.8 * bytes * 8) / duration / 1000 : q.maxKbps)));
  // a sound file, or a song with album art: its sound only (the mp4 muxer refuses the cover picture as a video stream)
  if (soundOnly) await ffmpegTo(out, ["-i", src, "-map", "0:a", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-f", "mp4"]);
  else {
    const color = await detectVideoColor(src);
    const hdr = isHdrTransfer(color.colorTransfer);
    const scale = `scale=w='trunc(min(iw,${q.short}*iw/min(iw,ih))/2)*2':h='trunc(min(ih,${q.short}*ih/min(iw,ih))/2)*2'`;
    const args = (sound: string, tonemap: boolean) => [
      "-i", src,
      "-map", "0:v:0", "-map", sound,
      // short side to the quality's cap at most, never upscaled, both sides kept even for libx264; downscale before HDR tonemap
      "-vf", tonemap ? `${scale},${hdrTonemapFilter(color)}` : scale,
      // no -r: every frame is kept at its own time, whatever the rate. Time is counted in the source's own ticks (a clip of
      // uneven frame times lost frames to the encoder's even grid without it), and no frame is ever made up to fill a
      // tick: with the ticks alone FFmpeg 6.1 wrote one frame for each (a 3 s clip became 46,080 frames; 7 and 9 did not)
      "-fps_mode", "vfr", "-enc_time_base:v", "demux",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", String(q.crf), "-pix_fmt", "yuv420p",
      ...(tonemap ? ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"] : []),
      // a keyframe every second: the editor's cuts and scrubbing seek to one at most a second away
      "-force_key_frames", "expr:gte(t,n_forced*1)",
      "-maxrate", `${kbps}k`, "-bufsize", `${kbps * 2}k`,
      "-c:a", "aac", "-b:a", "128k",
      "-movflags", "+faststart", "-f", "mp4",
    ];
    const encodeWithSound = (tonemap: boolean) =>
      // every sound track; with one FFmpeg has no decoder for (an iPhone video's spatial track, apac) the whole copy
      // failed, so then the first track alone
      ffmpegTo(out, args("0:a?", tonemap)).catch((e: unknown) => {
        if (!NO_DECODER.test(e instanceof Error ? e.message : String(e))) throw e;
        return ffmpegTo(out, args("0:a:0?", tonemap));
      });
    try {
      await encodeWithSound(hdr);
    } catch (e: unknown) {
      if (!hdr || !TONEMAP_FAIL.test(e instanceof Error ? e.message : String(e))) throw e;
      await encodeWithSound(false);
    }
  }
  if (keepIfLarger || (await stat(out)).size < bytes) return true;
  await rm(out, { force: true });
  return false;
}
