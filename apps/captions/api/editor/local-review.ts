import { readFileSync } from "node:fs";
import path from "node:path";
import { serverKind } from "../lib/env";

/** The helper runs under the owner's CLI, never on a remote server with a Mac path. */
export const reviewScript = "film-check.mjs";
export function reviewSource(): string | undefined {
  for (const dir of ["public", "../../public"]) {
    try { return readFileSync(path.resolve(import.meta.dirname, dir, "helper", reviewScript), "utf8"); }
    catch { /* Source checkout or bundled public directory. */ }
  }
  return undefined;
}

export const localDelivery = () => serverKind() === "mac"
  ? "Run render_check on the local master. Review possible replays before filing with timeline_map_emit (masterPath can be an absolute path on this Mac) or use_file."
  : "Local files stay on the computer. For a local master, render_check returns instructions for running the checks there. Inspect the results, then use_file to send the verified master from Final exports to Review. For timeline_map_emit, masterPath must be relative to the server edit folder. Give editor_evaluate a server edit version or edit-relative path only.";

export const reviewHelp = "On the computer with the file, run node film-check.mjs FILE [NEW_FRAME_FOLDER SECONDS ...]. Use --frames before FILE for frames alone. Review report.issues, pictures.matches (compare both times with sound), pictures.still (frozen or near-static stretches), black frames, and audio_metrics (loudness, peaks, and mid-speech silence gaps). For animated graphics, overlays, and transitions, extract and inspect multiple frames across the motion (entrance, mid-motion, and hold) rather than a single still frame. If Node is unavailable, use FFprobe and FFmpeg there. Report anything you could not verify.";
