import {
  TRACKS,
  defaultTrackName,
  isStillSource,
  isTrackId,
  timelineTrackIds,
  type AnyTrackId,
  type Item,
  type Timeline,
  type Track,
} from "../../contracts/editor";
import type { KeyedItem } from "./bed";
import { clampFades } from "./edits";
import { reframeTimeline } from "./intent";

export interface BranchRange {
  start_s: number;
  end_s: number;
}

export type BranchReframeMode = "keep" | "cover";

export interface BranchTimelineOptions {
  /** Ordered ranges in parent timeline seconds (non-contiguous and reordered ranges supported, e.g. cold-open hooks). */
  ranges: BranchRange[];
  /** Output canvas width in pixels (defaults to parent timeline width). */
  width?: number;
  /** Output canvas height in pixels (defaults to parent timeline height). */
  height?: number;
  /** Output frame rate (defaults to parent timeline fps). */
  fps?: number;
  /**
   * How to handle clip framing on the branched timeline:
   * - `"keep"`: preserve each clip's existing zoom/pan/tilt/crop/keys untouched.
   * - `"cover"`: reframe video tracks to fill the output canvas (with face tracking when available).
   * Defaults to `"cover"` when aspect ratio changes by > 1%, otherwise `"keep"`.
   */
  reframe?: BranchReframeMode;
  /** Optional subset of tracks to carry into the branch (e.g. `["V1", "V2", "A1", "A2"]`). Defaults to all tracks. */
  tracks?: string[];
  /** Optional name/title for the branched timeline. */
  title?: string;
  /** Optional per-source eyeline overrides when reframing (`reframe: "cover"`). */
  eyeline?: Record<string, number>;
}

export interface BranchTimelineResult {
  timeline: Timeline;
  durationS: number;
  clipCount: number;
  tracks: AnyTrackId[];
  reframe: BranchReframeMode;
  summary: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function speedOf(item: Pick<Item, "speed">): number {
  return typeof item.speed === "number" && Number.isFinite(item.speed) && item.speed > 0 ? item.speed : 1;
}

function cloneKeys(keys: KeyedItem["keys"]): KeyedItem["keys"] {
  if (!keys) return undefined;
  const entries = Object.entries(keys).filter(([, list]) => Array.isArray(list) && list.length > 0);
  if (!entries.length) return undefined;
  return Object.fromEntries(entries.map(([prop, list]) => [prop, list!.map((pt) => [...pt] as typeof pt)]));
}

/** Slices a clip-local reframe path (`t` in seconds from clip start) to `[headS, headS + durS]`, shifting to start at 0. */
function slicePath(path: { t: number; x: number }[], headS: number, durS: number): { t: number; x: number }[] {
  if (!path.length || durS <= 0) return [];
  const endS = headS + durS;
  const sampleAt = (t: number): number => {
    if (t <= path[0]!.t) return path[0]!.x;
    const last = path.at(-1)!;
    if (t >= last.t) return last.x;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1]!;
      const b = path[i]!;
      if (t <= b.t) {
        const span = b.t - a.t;
        const u = span > 1e-6 ? (t - a.t) / span : 0;
        return a.x + (b.x - a.x) * u;
      }
    }
    return last.x;
  };

  const out: { t: number; x: number }[] = [{ t: 0, x: round2(sampleAt(headS)) }];
  for (const pt of path) {
    if (pt.t > headS + 1e-4 && pt.t < endS - 1e-4) {
      out.push({ t: round2(pt.t - headS), x: round2(pt.x) });
    }
  }
  const tailX = round2(sampleAt(endS));
  if (out.length === 1 || Math.abs(out.at(-1)!.t - round2(durS)) > 1e-3) {
    out.push({ t: round2(durS), x: tailX });
  }
  return out;
}

/**
 * Pure atomic timeline branching: slices one or more ordered (possibly non-contiguous or reordered)
 * ranges from a parent `Timeline` across all selected `V1..V9` and `A1..A9` tracks, re-times clips,
 * markers, and speaker spans to start at 0, preserves raw uncropped sources and EDJ v2 `keys`, and
 * optionally reframes to a new aspect ratio. Never mutates `parent`.
 */
export function branchTimeline(parent: Timeline, opts: BranchTimelineOptions): BranchTimelineResult {
  if (!Array.isArray(opts.ranges) || !opts.ranges.length) {
    throw new Error("ranges must be a non-empty array of { start_s, end_s }.");
  }

  const srcFps = parent.fps > 0 ? parent.fps : 30;
  const outFps = typeof opts.fps === "number" && Number.isFinite(opts.fps) && opts.fps > 0 ? opts.fps : srcFps;
  const width =
    typeof opts.width === "number" && Number.isFinite(opts.width) && opts.width >= 64
      ? Math.round(opts.width)
      : parent.width;
  const height =
    typeof opts.height === "number" && Number.isFinite(opts.height) && opts.height >= 64
      ? Math.round(opts.height)
      : parent.height;

  const parsedRanges: Array<{ startF: number; endF: number; outStartF: number; outLenF: number }> = [];
  let cursor = 0;
  for (let i = 0; i < opts.ranges.length; i++) {
    const r = opts.ranges[i];
    const s = Number(r?.start_s);
    const e = Number(r?.end_s);
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) {
      throw new Error(`Invalid range[${i}]: expected finite 0 <= start_s < end_s.`);
    }
    const startF = Math.max(0, Math.round(s * srcFps));
    const endF = Math.round(e * srcFps);
    if (endF <= startF) {
      throw new Error(`Range[${i}] (${s}s–${e}s) is shorter than 1 frame at ${srcFps} fps.`);
    }
    const outLenF = outFps === srcFps ? endF - startF : Math.max(1, Math.round(((endF - startF) / srcFps) * outFps));
    parsedRanges.push({ startF, endF, outStartF: cursor, outLenF });
    cursor += outLenF;
  }

  const parentTrackIds = timelineTrackIds(parent.tracks);
  const allowedTracks = opts.tracks?.length
    ? new Set(opts.tracks.filter((t): t is AnyTrackId => isTrackId(t)))
    : new Set(parentTrackIds);

  const outTracks: Record<string, Track> = {};
  for (const tid of TRACKS) {
    const srcTrack = parent.tracks[tid];
    outTracks[tid] = {
      name: srcTrack?.name ?? defaultTrackName(tid),
      ...(srcTrack?.mute ? { mute: true } : {}),
      ...(srcTrack?.hidden ? { hidden: true } : {}),
      items: [],
    };
  }
  for (const tid of parentTrackIds) {
    if (!allowedTracks.has(tid)) continue;
    if (!outTracks[tid]) {
      const srcTrack = parent.tracks[tid]!;
      outTracks[tid] = {
        name: srcTrack.name || defaultTrackName(tid),
        ...(srcTrack.mute ? { mute: true } : {}),
        ...(srcTrack.hidden ? { hidden: true } : {}),
        items: [],
      };
    }
  }

  const usedSources = new Set<string>();
  const scaleFrames = (f: number) => (outFps === srcFps ? f : Math.round((f / srcFps) * outFps));
  let clipCount = 0;

  for (const tid of parentTrackIds) {
    if (!allowedTracks.has(tid)) continue;
    const srcTrack = parent.tracks[tid];
    if (!srcTrack?.items.length) continue;
    const dest = outTracks[tid]!.items;

    for (let rIdx = 0; rIdx < parsedRanges.length; rIdx++) {
      const range = parsedRanges[rIdx]!;
      for (const rawItem of srcTrack.items) {
        const it = rawItem as KeyedItem;
        const itemEnd = it.rec + it.len;
        const ovStart = Math.max(it.rec, range.startF);
        const ovEnd = Math.min(itemEnd, range.endF);
        if (ovEnd <= ovStart) continue;

        const trimHead = ovStart - it.rec;
        const trimTail = itemEnd - ovEnd;
        const relStart = ovStart - range.startF;
        const relEnd = ovEnd - range.startF;

        const newRec = range.outStartF + scaleFrames(relStart);
        const newEnd = range.outStartF + scaleFrames(relEnd);
        const newLen = Math.max(1, newEnd - newRec);

        const src = parent.sources[it.src];
        const sfps = src?.fps && src.fps > 0 ? src.fps : srcFps;
        const spd = speedOf(it);
        const newIn = isStillSource(src)
          ? it.in
          : it.in + Math.round((trimHead / srcFps) * spd * sfps);

        const clonedKeys = cloneKeys(it.keys);
        const next: KeyedItem = {
          ...it,
          rec: newRec,
          len: newLen,
          in: newIn,
          ...(clonedKeys ? { keys: clonedKeys } : {}),
        };
        if (!clonedKeys) delete next.keys;

        const nextExtra = next as Omit<KeyedItem, "crop"> & { trans?: { type: string; len: number; at: string }; crop?: unknown };
        const itExtra = it as Omit<KeyedItem, "crop"> & { trans?: { type: string; len: number; at: string }; crop?: unknown };
        if (itExtra.crop) nextExtra.crop = Array.isArray(itExtra.crop) ? [...itExtra.crop] : { ...(itExtra.crop as object) };
        if (itExtra.trans) {
          if (trimHead > 0) delete nextExtra.trans;
          else nextExtra.trans = { ...itExtra.trans, len: Math.max(1, scaleFrames(itExtra.trans.len)) };
        }
        if (trimHead > 0) delete next.fade_in;
        else if (typeof it.fade_in === "number") next.fade_in = Math.max(0, scaleFrames(it.fade_in));
        if (trimTail > 0) delete next.fade_out;
        else if (typeof it.fade_out === "number") next.fade_out = Math.max(0, scaleFrames(it.fade_out));
        clampFades(next, next.len);

        if (it.link) next.link = `${it.link}_r${rIdx}`;
        if (it.path?.length) {
          if (trimHead > 0 || trimTail > 0) {
            next.path = slicePath(it.path, trimHead / srcFps, (ovEnd - ovStart) / srcFps);
          } else {
            next.path = it.path.map((p) => ({ ...p }));
          }
        }

        dest.push(next);
        usedSources.add(it.src);
        clipCount++;
      }
    }
    dest.sort((a, b) => a.rec - b.rec);
  }

  const outSources: Timeline["sources"] = {};
  for (const id of usedSources) {
    const s = parent.sources[id];
    if (s) outSources[id] = { ...s };
  }

  const outMarkers: Timeline["markers"] = [];
  for (const range of parsedRanges) {
    for (const m of parent.markers ?? []) {
      if (m.rec >= range.startF && m.rec < range.endF) {
        outMarkers.push({
          ...m,
          rec: range.outStartF + scaleFrames(m.rec - range.startF),
        });
      }
    }
  }
  outMarkers.sort((a, b) => a.rec - b.rec);

  let outSpeakers: Timeline["speakers"];
  if (parent.speakers?.length) {
    outSpeakers = [];
    for (const range of parsedRanges) {
      for (const sp of parent.speakers) {
        const ovStart = Math.max(sp.rec, range.startF);
        const ovEnd = Math.min(sp.rec + sp.len, range.endF);
        if (ovEnd <= ovStart) continue;
        const rec = range.outStartF + scaleFrames(ovStart - range.startF);
        const end = range.outStartF + scaleFrames(ovEnd - range.startF);
        if (end > rec) outSpeakers.push({ rec, len: end - rec, speaker: sp.speaker });
      }
    }
    if (!outSpeakers.length) outSpeakers = undefined;
  }

  let outReframe: Timeline["reframe"];
  if (parent.reframe) {
    const entries = Object.entries(parent.reframe).filter(([id]) => usedSources.has(id));
    if (entries.length) {
      outReframe = Object.fromEntries(entries);
    }
  }

  let timeline: Timeline = {
    name: opts.title?.trim() || `${parent.name} (branch)`,
    fps: outFps,
    width,
    height,
    sources: outSources,
    tracks: outTracks as Timeline["tracks"],
    markers: outMarkers,
    ...(outSpeakers ? { speakers: outSpeakers } : {}),
    ...(outReframe ? { reframe: outReframe } : {}),
    ...(parent.processing ? { processing: { ...parent.processing } } : {}),
  };

  const parentAspect = parent.width > 0 && parent.height > 0 ? parent.width / parent.height : 16 / 9;
  const targetAspect = width / height;
  const aspectChanged = Math.abs(targetAspect - parentAspect) / parentAspect > 0.01;
  const effectiveReframe: BranchReframeMode = opts.reframe ?? (aspectChanged ? "cover" : "keep");

  const activeTracks = timelineTrackIds(timeline.tracks).filter((tid) => (timeline.tracks[tid]?.items.length ?? 0) > 0);
  if (effectiveReframe === "cover") {
    const videoTracks = activeTracks.filter((tid) => tid.startsWith("V"));
    if (videoTracks.length) {
      timeline = reframeTimeline(timeline, {
        mode: "fill",
        tracks: videoTracks,
        faceTrack: true,
        ...(opts.eyeline ? { eyeline: opts.eyeline } : {}),
      }).timeline;
    }
  }

  const durationS = round2(cursor / outFps);
  const summary = `Branched ${parsedRanges.length} range(s) (${durationS}s, ${clipCount} clips across ${activeTracks.join(", ") || "no tracks"}) at ${width}x${height} @ ${outFps}fps (reframe: ${effectiveReframe}).`;

  return {
    timeline,
    durationS,
    clipCount,
    tracks: activeTracks,
    reframe: effectiveReframe,
    summary,
  };
}
