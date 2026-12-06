import { turned } from "../turn";
import { detectVideoColor, hdrTonemapFilter, isHdrTransfer } from "./probe";
import { ffmpegTo } from "./run";

const TONEMAP_FAIL = /zscale|tonemap|setparams|no such filter|error while filtering/i;

/**
 * A 480 px-wide JPEG from the frame at 10% of the duration (1 s in when that fails, then the first frame). A song's
 * album art (`cover`) is read without a seek: any -ss, even 0, skips that one picture and ffmpeg writes nothing.
 * Forces `-pix_fmt yuvj420p` so 16-bit PNG/TIFF and CMYK stills encode cleanly to 8-bit JPEG, and tonemaps HDR
 * (HLG/PQ) frames to Rec.709 with safe fallback when `zscale`/`tonemap` is unavailable.
 */
/** `turn`: the clip's own turn (turn.ts), so the picture is upright. */
export async function makeThumb(src: string, out: string, duration: number, cover = false, turn = 0): Promise<void> {
  const plainVf = turned(turn, "scale=480:-2");
  // a picture is what the person waits for: it goes before the queued long runs (run.ts ffmpegSlot)
  if (cover) return ffmpegTo(out, ["-i", src, "-map", "0:v:0", "-frames:v", "1", "-vf", plainVf, "-pix_fmt", "yuvj420p", "-q:v", "4"], true);
  const color = await detectVideoColor(src);
  const hdr = isHdrTransfer(color.colorTransfer);
  const hdrVf = hdr ? turned(turn, `scale=480:-2,${hdrTonemapFilter(color)}`) : plainVf;
  // the last try reads the first frame with no -ss: on a photo (a one-frame mjpeg) any -ss, even 0, writes nothing
  const seeks = duration > 0.5 ? [duration * 0.1, 1, 0] : [0];
  let lastErr: unknown;
  for (const t of [...new Set(seeks)]) {
    const runAt = (vf: string) =>
      ffmpegTo(out, [...(t > 0 ? ["-ss", String(t)] : []), "-i", src, "-frames:v", "1", "-vf", vf, "-pix_fmt", "yuvj420p", "-q:v", "4"], true);
    try {
      await runAt(hdrVf);
      return;
    } catch (e) {
      if (hdr && TONEMAP_FAIL.test(e instanceof Error ? e.message : String(e))) {
        try {
          await runAt(plainVf);
          return;
        } catch (fallbackErr) {
          lastErr = fallbackErr;
          continue;
        }
      }
      lastErr = e;
    }
  }
  throw lastErr;
}
