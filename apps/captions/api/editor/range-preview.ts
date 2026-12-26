import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isLocalSource, type Timeline } from "../../contracts/editor";
import { atomically, withSignal, writeJsonAtomic } from "../library/media/run";
import { frameDuration } from "./fcpxml";
import { currentPreview } from "./look";
import { localFiles, rangeSources, timelineSignature, previewSeconds, writePreviewWindow, type PreviewWindow } from "./preview";
import { serverKind } from "../lib/env";
import { libraryDb, playOf } from "../library/db";
import { dropTask, startTask, taskFor, taskWaitLine, type TaskRow } from "../work/tasks";
import { stemsFor } from "./voice-mix";
import { safeEditFile } from "./media";
import { draftRev, editDir, plainWhy, gradeOf, ownerOf, postFiles, readDraft, readEdit, readStep, redactLocalPaths, postUnfinished, POST_UNFINISHED, type DraftFile, type EditMeta } from "./store";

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

export const RANGE = "edit-range";
export const RANGE_CHECK = "edit-range-check";
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export type RangeRequest = Awaited<ReturnType<typeof prepareRange>>;
export type RangeResult = Awaited<ReturnType<typeof drawRange>>;
export const rangeFile = (edit: string, id: string) => path.join(editDir(edit), "pack", "ranges", id + ".mp4");
export const rangeRef = (edit: string, draft: string, artifact: string) => [edit, draft, artifact].join(":");

function identity(file?: string) {
  if (!file) return;
  const stat = statSync(file, { throwIfNoEntry: false });
  return [file, stat?.size, stat?.mtimeMs];
}

/** Snapshot server state once. Rendering needs no connection back to the edit database. */
async function prepareRange(edit: EditMeta, variant: string, draft: DraftFile, raw: unknown, artifact: string) {
  const tl = draft.timeline;
  const bounds = previewBounds(tl, raw);
  if (postUnfinished(edit.id, variant)) throw new Error(POST_UNFINISHED);
  const grade = await gradeOf(ownerOf(edit), edit.bundle);
  const current = await currentPreview(edit.id, variant, tl);
  const stems = await stemsFor(edit, variant, tl);
  const savedMix = stems && stems.set.voice !== "off" ? path.join(stems.dir, "mix.m4a") : undefined;
  const post = readStep(edit.id, "post")?.[variant];
  const sources = current ? {} : rangeSources(tl, bounds.start, bounds.end);
  const ids = Object.keys(sources).sort();
  const media = libraryDb().prepare("SELECT sha256, bytes, source_key, (SELECT storage_key FROM derivatives WHERE version_id = v.id AND kind = 'proxy') AS proxy FROM asset_versions v WHERE id = ?");
  const names = ids.map((id, index) => {
    const src = tl.sources[id]!;
    // The alpha decoder distinguishes VP9 from still images by the extension.
    return "media" + index + (src.alpha && /\.webm$/i.test(src.file ?? src.name) ? ".webm" : "");
  });
  const versions = ids.map(id => {
    const source = tl.sources[id]!;
    if (isLocalSource(source)) throw new Error("Ingest local clips into the Media Library before rendering.");
    if (post?.files[id]) return ["post", id, identity(post.files[id])];
    if (source.file) return ["edit", id, identity(safeEditFile(edit.id, source.file))];
    const play = playOf(id);
    return ["library", id, play, media.get(play)];
  });
  const key = digest([2, edit.id, edit.workspaceId, edit.projectId, variant, draft.rev, bounds, timelineSignature(tl, { grade, bundleGrade: edit.bundle?.grade }),
    versions, post, identity(current ?? undefined), stems?.key, identity(savedMix)]);
  return {
    edit: edit.id, workspace: edit.workspaceId, variant, artifact, revision: draft.rev ?? 0, bounds, ids, names, grade, key,
    timebase: frameDuration(tl.fps), tl: redactLocalPaths(tl, false),
    full: !!current, saved: !!savedMix && !current,
    computer: ids.some(id => post?.files[id]) ? (post as { on?: string })?.on : undefined,
  };
}

export async function verifyRange(q: RangeRequest) {
  const edit = readEdit(q.edit);
  const draft = readDraft(q.edit, q.variant);
  if (!edit || !draft || draftRev(q.edit, q.variant) !== q.revision ||
      (await prepareRange(edit, q.variant, draft, q.bounds.requested, q.artifact)).key !== q.key)
    throw new Error("The cut, sources or mix changed. Request the range again.");
  return edit;
}

export async function specialFile(q: RangeRequest, name: string) {
  if (name === "full" && q.full) return (await currentPreview(q.edit, q.variant, q.tl)) ?? undefined;
  if (name === "mix" && q.saved) {
    const stems = await stemsFor(readEdit(q.edit)!, q.variant, q.tl);
    if (stems) return path.join(stems.dir, "mix.m4a");
  }
}

export async function drawRange(q: RangeRequest, file: string, input: (name: string) => Promise<string>, signal?: AbortSignal, cache?: string | null) {
  const { start, end, in_s, out_s } = q.bounds;
  const window: PreviewWindow = { start, end, segments: [], cache };
  const files: Record<string, string> = {};
  for (const [n, id] of q.ids.entries()) files[id] = await input(q.names[n]!);
  const options = { grade: q.grade, signal, current: q.full ? await input("full") : undefined, savedMix: q.saved ? await input("mix") : undefined };
  const run = () => writePreviewWindow(file, q.tl, window, files, options);
  const { actualFrames, hasAudio, mix, ...timing } = await (signal ? withSignal(signal, run) : run());
  const rendered = window.segments.reduce((sum, s) => sum + s.end - s.start, 0);
  return {
    id: q.edit, draft: q.variant, revision: q.revision, artifact: q.artifact, request_digest: q.key,
    playback: "/api/editor/" + q.edit + "/drafts/" + q.variant + "/range-preview/" + q.artifact + "/video",
    state: "ready", queued: false, filed: false, requested: q.bounds.requested,
    coverage: { in_s, out_s, start_frame: start, end_frame_exclusive: end, frames: actualFrames, fps: q.tl.fps, timebase: q.timebase, has_audio: hasAudio, ...timing },
    basis: q.full ? "matching_preview" : "timeline", mix, segments: window.segments, extra_frames: Math.max(0, rendered - actualFrames),
    note: "Artifact times start at zero. Add coverage.in_s for timeline seconds. Reuse covers picture and linked sound. Range loudness can differ from the full cut.",
  };
}

/** Local callers keep the directly usable path. No draft, full-preview signature or Review filing. */
export async function rangePreview(edit: EditMeta, variant: string, draft: DraftFile, raw: unknown, signal?: AbortSignal) {
  const q = await prepareRange(edit, variant, draft, raw, randomUUID());
  const file = rangeFile(edit.id, q.artifact);
  const sources = Object.fromEntries(q.ids.map(id => [id, q.tl.sources[id]!]));
  const files = { ...await localFiles({ ...q.tl, sources }, edit.id, true), ...postFiles(edit.id, variant) };
  await mkdir(path.dirname(file), { recursive: true });
  let result: RangeResult | undefined;
  await atomically(file, async tmp => {
    result = await drawRange(q, tmp, async name => {
      const id = q.ids[q.names.indexOf(name)];
      const source = id ? files[id] : await specialFile(q, name);
      if (!source) throw new Error("A preview input changed. Request the range again.");
      return source;
    }, signal);
    await verifyRange(q);
    if (signal?.aborted) throw new Error("Preview stopped.");
  });
  if (!result) throw new Error("No range preview was produced.");
  await writeJsonAtomic(file + ".json", result);
  return { ...result, path: file };
}

export async function requestRange(actor: string, edit: EditMeta, variant: string, draft: DraftFile, raw: unknown, signal?: AbortSignal) {
  if (serverKind() === "mac") return rangePreview(edit, variant, draft, raw, signal);
  const q = await prepareRange(edit, variant, draft, raw, randomUUID());
  const ref = rangeRef(q.edit, variant, q.artifact);
  await startTask(RANGE, ref, actor, edit.projectId ?? null, q);
  return rangeStatus(edit.id, variant, q.artifact);
}

function pending(task: TaskRow) {
  const wait = taskWaitLine(task);
  const q = task.kind === RANGE ? task.input as RangeRequest : undefined;
  const note = wait && q?.computer ? "Open the computer that ran post-processing for this cut."
    : wait && q?.ids.length ? wait + ". Connect the folder with the selected footage or make its proxies available."
    : task.line || wait;
  return { state: task.state, queued: task.state === "queued" || task.state === "running", filed: false,
    note, attempts: task.attempts, error: task.state === "failed" ? plainWhy(task.error) ?? "Request a new preview to retry." : undefined };
}

export async function rangeStatus(edit: string, variant: string, artifact: string, cancel = false) {
  if (!/^[\da-f-]{36}$/.test(artifact)) return null;
  const ref = rangeRef(edit, variant, artifact);
  const task = taskFor(RANGE, ref);
  const file = rangeFile(edit, artifact);
  if (task && cancel && (task.state === "queued" || task.state === "running")) {
    dropTask(RANGE, ref);
    await rm(file, { force: true });
    await rm(file + ".json", { force: true });
    return { artifact, state: "cancelled", queued: false, filed: false };
  }
  if (task && task.state !== "done") return { id: edit, draft: variant, artifact, ...pending(task) };
  const result = JSON.parse(await readFile(file + ".json", "utf8").catch(() => "null")) as RangeResult | null;
  if (!result || result.id !== edit || result.draft !== variant || result.artifact !== artifact || !existsSync(file)) return null;
  return result;
}

type CheckOptions = NonNullable<Parameters<typeof import("./pack").runRenderCheck>[1]>;
export type CheckRequest = { edit: string; workspace: string; artifact: string; key: string; options: CheckOptions; framesOnly?: boolean; lastTime: number };

export async function inspectRange(file: string, request: CheckRequest) {
  const { renderFrames, runRenderCheck } = await import("./pack");
  const { options, framesOnly, lastTime } = request;
  if (framesOnly) return { frames: await renderFrames(file, options.timestamps, options.frameWidth, lastTime) };
  const { path: _, ...result } = await runRenderCheck(file, options);
  return result;
}

/** Matching repeated calls retrieve a queued computer's report, including requested frames. */
export async function checkRange(actor: string, edit: EditMeta, result: RangeResult, options: CheckOptions, framesOnly = false) {
  const { artifact, coverage } = result;
  const file = rangeFile(edit.id, artifact);
  const origin = { artifact, coverage, timeline_offset_s: coverage.in_s };
  const key = digest([actor, options, framesOnly]);
  const request = { edit: edit.id, workspace: edit.workspaceId, artifact, key, options, framesOnly, lastTime: coverage.last_s };
  if (serverKind() === "mac") return { ...await inspectRange(file, request), ...origin };
  const ref = rangeRef(edit.id, key, artifact);
  const report = file + "." + key + ".json";
  const found = taskFor(RANGE_CHECK, ref);
  if (!found || (found.state === "done" && !existsSync(report))) {
    await startTask(RANGE_CHECK, ref, actor, edit.projectId ?? null, request);
  }
  const task = taskFor(RANGE_CHECK, ref)!;
  if (task.state !== "done") return { ...origin, ...pending(task), checked: false };
  return { ...JSON.parse(await readFile(report, "utf8")), ...origin };
}
