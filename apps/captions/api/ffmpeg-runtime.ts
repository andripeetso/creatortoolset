import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Production deploys a checksum-pinned FFmpeg 7 build under runtime/.
 * FFMPEG_PATH is an explicit override; local development falls back to PATH.
 */
export function ffmpegCommand(): string {
  const override = process.env.FFMPEG_PATH;
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`FFMPEG_PATH does not exist: ${override}`);
    }
    return override;
  }
  const bundled = path.resolve(process.cwd(), "runtime/ffmpeg");
  return existsSync(bundled) ? bundled : "ffmpeg";
}

/** Sibling ffprobe next to ffmpegCommand() when ffmpeg is an absolute path, else "ffprobe" on PATH. */
export function ffprobeCommand(): string {
  const ff = ffmpegCommand();
  const sibling = path.isAbsolute(ff) ? path.join(path.dirname(ff), "ffprobe") : "";
  return sibling && existsSync(sibling) ? sibling : "ffprobe";
}

