import type { Item } from "../../contracts/editor";
import type { TimedWord } from "../library/transcribe";
import { segmentsOf, wordsOf } from "../library/transcribe";
import { parseProbeMeta } from "../library/query";
import { mayHaveAudio } from "../library/media/probe";
import { pauseMotion } from "../library/stretches";
import { storedVoiceWave } from "../editor/voice";
import { timingEvidence, voiceTiming } from "../editor/voice-check";
import { inspectableVersions } from "./library";
import { ToolError, type Args, type ToolContext } from "./types";

const seconds = { type: "number", minimum: 0 };
export const shortSchema = {
  type: "object", required: ["version_id"],
  description: "Optional one-call short from a library video. Creates an edit if edit is omitted, otherwise replaces that draft. Default 1080×1920, center fill, linked voice, existing word captions. Override width, height and fps above. plan_only returns editable tracks and evidence without writes.",
  properties: {
    version_id: { type: "string" }, in_s: seconds, out_s: seconds,
    pauses: { type: "string", enum: ["keep", "quiet", "still"], description: "keep (default), shorten gaps, or shorten only low-motion gaps. Missing motion stays unknown. Timing falls back to transcript estimates." },
    minimum_s: { type: "number", exclusiveMinimum: 0, description: "Minimum pause length, default 0.5 seconds." },
    padding_s: { ...seconds, description: "Keep this much at each edge of a pause, default 0.1 seconds." },
    peak_delta: { type: "number", minimum: 0, maximum: 255, description: "Keep a gap when a frame changes by this many mean grey levels (default 5)." },
    motion_threshold: { type: "number", minimum: 0, maximum: 1, description: "Without frame measurements, keep shots at or above this fraction of the source's peak shot motion (default 0.3)." },
    keep_at_s: { type: "array", items: seconds, description: "Keep individual gaps containing these source times." },
    captions: { type: "boolean", description: "Burn available timed words into the preview (default true)." },
    plan_only: { type: "boolean" },
  },
};

function number(value: unknown, fallback: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new ToolError("Use finite, non-negative numbers for the short.");
  return value;
}

type Timing = ReturnType<typeof voiceTiming>;
function shortCut(src: string, sourceFps: number, fps: number, from: number, to: number, timing: Timing,
  measure: ReturnType<typeof pauseMotion>, words: TimedWord[], options: Args, duration: number, audio: boolean) {
  const mode = options.pauses ?? "keep";
  const peak = number(options.peak_delta, 5);
  const threshold = number(options.motion_threshold, 0.3);
  const pad = number(options.padding_s, 0.1);
  const keep = options.keep_at_s ?? [];
  if (typeof mode !== "string" || !["keep", "quiet", "still"].includes(mode) || threshold > 1 || peak > 255 || !Array.isArray(keep) ||
    keep.some(s => !Number.isFinite(s) || s < 0)) throw new ToolError("Check pauses, motion_threshold and keep_at_s.");
  const V1: Item[] = [], A1: Item[] = [];
  // Keep words inside the requested interval intact when fractional frame conversion
  // would drop their first or last samples. Never extend past the measured source.
  const first = Math.floor(from * sourceFps + 1e-8);
  let rec = 0, cursor = first;
  const last = Math.round(duration * sourceFps);
  const rate = sourceFps / fps;
  const length = (frames: number) => Math.floor(frames / rate + 1e-8);
  const add = (len: number) => {
    if (len < 1) throw new ToolError("Choose a range at least one timeline frame long.");
    const end = cursor + len * rate;
    const clip = { src, rec, in: cursor, len, ...(audio ? { link: "short-" + V1.length } : {}) };
    V1.push(clip);
    rec += len;
    if (!audio) return;
    const selected = options.captions === false ? [] : words.filter(w => w.e * sourceFps > cursor && w.s * sourceFps < end);
    A1.push({ ...clip, ...(selected.length ? { captionSource: src, captionWords: selected } : {}) });
  };
  const pauses = (timing?.pauses ?? []).map(({ start_s, end_s }) => {
    // Round the kept tail outward in timeline frames. Only source starts need whole source frames.
    const len = Math.ceil(((start_s + pad) * sourceFps - cursor) / rate - 1e-8);
    const start = cursor + len * rate;
    const end = Math.floor((end_s - pad) * sourceFps + 1e-8);
    // Measure the part that would actually go, excluding the retained speech handles.
    const picture = start < end ? measure(start / sourceFps, end / sourceFps) : { peak_delta: null, motion: null, shots: [] };
    const { peak_delta, motion } = picture;
    const moving = peak_delta !== null ? peak_delta >= peak : motion === null ? null : motion >= threshold;
    const reason = mode === "keep" || keep.some(s => s >= start_s && s <= end_s) ? "selected"
      : length(end - start) < 1 || len < 1 || length(to * sourceFps - end) < 1 ? "padding"
      : words.some(w => w.e * sourceFps > start + 1e-8 && w.s * sourceFps < end - 1e-8) ? "word"
      : mode === "still" && moving === null ? "unknown_motion"
      : mode === "still" && moving ? "motion" : "cut";
    const evidence = { start_s, end_s, ...picture, reason };
    if (reason !== "cut") return evidence;
    add(len);
    cursor = end;
    return { ...evidence, requested_removal_s: [start_s + pad, end_s - pad], removed_s: [start / sourceFps, end / sourceFps], join_frame: rec, restore_pause: { src, prev_out: start, next_in: end } };
  });
  const tail = Math.min(length(last - cursor), Math.ceil((to * sourceFps - cursor) / rate - 1e-8));
  add(tail);
  const actual = [first / sourceFps, (cursor + tail * rate) / sourceFps];
  const edgeWords = words.filter(w => actual.some(t => w.s < t - 1e-8 && t < w.e - 1e-8));
  return { tracks: { V1, A1 }, report: {
    basis: timing?.basis ?? "unavailable", resolution_s: timing?.resolution_s, pauses,
    peak_delta_threshold: peak, motion_threshold: threshold,
    motion_basis: "peak_delta is the greatest mean grey change between sampled frames in the proposed cut. Fallback motion is the maximum relative shot average. Null means incomplete coverage.",
    caption_words: A1.reduce((n, i) => n + (i.captionWords?.length ?? 0), 0),
    duration_s: rec / fps, source_s: actual, requested_s: [from, to], edge_words: edgeWords,
    audio_track: audio,
  } };
}

export async function prepareShort(a: Args, ctx: ToolContext) {
  const o = a.short as Args;
  if (!o || typeof o.version_id !== "string") throw new ToolError("Give short.version_id.");
  for (const key of ["plan_only", "captions"]) {
    if (o[key] !== undefined && typeof o[key] !== "boolean") throw new ToolError(`short.${key} must be a boolean.`);
  }
  const id = o.version_id;
  const { visible: [row], db } = await inspectableVersions(ctx, [id]);
  const probe = row && parseProbeMeta(row.probe);
  if (!row || row.kind !== "video" || !probe?.durationS) throw new ToolError("Choose an accessible Media Library video with a measured duration.");
  const from = number(o.in_s, 0), to = number(o.out_s, probe.durationS);
  const minimum = number(o.minimum_s, 0.5);
  const fps = number(a.fps, probe.fps || 30);
  const width = number(a.width, 1080), height = number(a.height, 1920);
  if (from >= to || to > probe.durationS || !fps || !minimum || !width || !height || width % 2 || height % 2)
    throw new ToolError("Use a range inside the video, even dimensions, positive fps and minimum_s.");
  const words = wordsOf(db, id) ?? [];
  const wave = await storedVoiceWave(id);
  const range = { in_s: from, out_s: to };
  const timing = voiceTiming(wave, words, segmentsOf(db, id), probe.durationS, minimum, range);
  const { tracks, report } = shortCut(id, probe.fps || 30, fps, from, to, timing, pauseMotion(db, id), words, o, probe.durationS, mayHaveAudio(JSON.parse(row.probe!)));
  if (a.caption_style !== undefined) {
    if (o.captions === false) throw new ToolError("Enable captions to use caption_style.");
    for (const item of tracks.A1) if (item.captionWords) item.captionStyle = a.caption_style as Item["captionStyle"];
  }
  return { id, title: row.title, timeline: { width, height, fps, tracks }, report: {
    ...report, timing_evidence: timingEvidence(timing, wave, probe.durationS, range),
    source_fps: probe.fps || 30, fps_basis: probe.fps ? "probe" : "fallback",
    captions: o.captions === false ? "off" : report.caption_words ? "timed_words" : "unavailable",
  }, planOnly: o.plan_only === true };
}
