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

export const reviewHelp = "On the computer with the file, run node film-check.mjs FILE [NEW_FRAME_FOLDER SECONDS ...]. Use --frames before FILE for frames alone. Inspect the images and compare pictures.matches at both times with sound. Check stream duration, black frames, silence and loudness. If Node is unavailable, use FFprobe and FFmpeg there. Report anything you could not verify.";
