import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Timeline } from "../../contracts/editor";
import { atomically } from "../library/media/run";
import { frameDuration } from "./fcpxml";
import { currentPreview } from "./look";
import { previewSeconds, writePreviewWindow, type PreviewWindow } from "./preview";
import { draftRev, editDir, postUnfinished, POST_UNFINISHED, type DraftFile, type EditMeta } from "./store";

/** Frames are zero based, end exclusive. Round outwards so a cut never loses a boundary frame. */
export function previewBounds(tl: Timeline, raw: unknown) {
  const { in_s, out_s, handles_s = 0 } = (raw ?? {}) as Record<string, unknown>;
  if (typeof in_s !== "number" || typeof out_s !== "number" || typeof handles_s !== "number" ||
      ![in_s, out_s, handles_s].every(Number.isFinite) || in_s < 0 || out_s <= in_s || handles_s < 0)
    throw new Error("Give 0 ≤ in_s < out_s and optional non-negative handles_s.");
  const [num, den] = frameDuration(tl.fps);
  const duration = previewSeconds(tl);
  if (in_s >= duration) throw new Error("The range starts past the end of the cut.");
  const frames = Math.round(duration * den / num);
  const start = Math.max(0, Math.floor((in_s - handles_s) * den / num + 1e-8));
  const end = Math.min(frames, Math.ceil((out_s + handles_s) * den / num - 1e-8));
  if (end <= start) throw new Error("Select at least one frame.");
  return { requested: { in_s, out_s, handles_s }, start, end, in_s: start * num / den, out_s: end * num / den };
}

/** No queue, draft write, provider calls, full-preview signature or Review filing. */
export async function rangePreview(edit: EditMeta, variant: string, draft: DraftFile, raw: unknown, signal?: AbortSignal) {
  const tl = draft.timeline;
  const bounds = previewBounds(tl, raw);
  const { start, end, in_s, out_s } = bounds;
  if (postUnfinished(edit.id, variant)) throw new Error(POST_UNFINISHED);
  const current = await currentPreview(edit.id, variant, tl);
  const revision = draft.rev ?? 0;
  const file = path.join(editDir(edit.id), "pack", "ranges", `${variant}-r${revision}-${start}-${end}.mp4`);
  const window: PreviewWindow = { start, end, segments: [] };
  await mkdir(path.dirname(file), { recursive: true });
  let measured: Awaited<ReturnType<typeof writePreviewWindow>> | undefined;
  await atomically(file, async (tmp) => {
    measured = await writePreviewWindow(tmp, edit, variant, tl, current, window, signal);
    if (signal?.aborted || draftRev(edit.id, variant) !== revision) throw new Error("Preview stopped or draft changed. Retry with the current version.");
  });
  if (!measured) throw new Error("No range preview was produced.");
  const { actualFrames, hasAudio, mix } = measured;
  return {
    id: edit.id, draft: variant, revision, path: file, queued: false, filed: false, requested: bounds.requested,
    coverage: { in_s, out_s, start_frame: start, end_frame_exclusive: end, frames: actualFrames, fps: tl.fps, has_audio: hasAudio },
    basis: current ? "matching_preview" : "timeline", mix, segments: window.segments,
    note: "The file starts at coverage.in_s on the timeline. Use file-relative timestamps with render_check. Segments use frame numbers with exclusive ends. Reuse covers picture and linked sound. Range loudness can differ from the full cut.",
  };
}
