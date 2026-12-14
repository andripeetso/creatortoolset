import {
  DEFAULT_EYELINE,
  defaultTrackName,
  isStillSource,
  isTrackId,
  timelineTrackIds,
  type AnyTrackId,
  type Item,
  type Timeline,
  type Track,
} from "../../contracts/editor";
import type { FramingMode } from "../../contracts/editor-policy";
import { duckKeyframes, isSpeechTrack, speechSpansOf, type KeyedItem } from "./bed";
import { clampFades } from "./edits";
import { fitted, frameForMode, panLimit, pathIn, tiltFor, tiltLimit } from "./framing";
import type { TimelineWord } from "./rhythm";
import { looksLikeMusicClip, looksLikeSfxOnMusicTrack, SFX_ANTISTACK_SAME_S, SFX_TRACKS, type SfxTrackId } from "./sfx";

export const FRAMING_MODES = ["fill", "fit", "blur_bg", "letterbox"] as const;

export const AUDIO_MIX_PRESETS = ["voice_first", "documentary", "cinematic", "subtle", "punchy"] as const;
export type AudioMixPreset = (typeof AUDIO_MIX_PRESETS)[number];

/** Fallback static gain offsets used when a source has no measured LUFS yet. */
const AUDIO_PRESET_LEVELS: Record<AudioMixPreset, { sfxDb: number; musicDb: number }> = {
  voice_first: { sfxDb: -12, musicDb: -20 },
  documentary: { sfxDb: -14, musicDb: -25 },
  cinematic: { sfxDb: -10, musicDb: -16 },
  subtle: { sfxDb: -16, musicDb: -22 },
  punchy: { sfxDb: -8, musicDb: -18 },
};

/** Calibrated loudness targets (LUFS) relative to the -16 LUFS voice bus when measured source loudness is available. */
const AUDIO_PRESET_LUFS: Record<AudioMixPreset, { sfxLufs: number; musicLufs: number; musicSwellLu: number }> = {
  voice_first: { sfxLufs: -24, musicLufs: -32, musicSwellLu: 8 },
  documentary: { sfxLufs: -26, musicLufs: -33, musicSwellLu: 9 },
  cinematic: { sfxLufs: -22, musicLufs: -28, musicSwellLu: 8 },
  subtle: { sfxLufs: -28, musicLufs: -34, musicSwellLu: 8 },
  punchy: { sfxLufs: -20, musicLufs: -30, musicSwellLu: 8 },
};

const round1 = (n: number): number => Math.round(n * 10) / 10;

const AUDIO_GAIN_MIN_DB = -60;
const AUDIO_GAIN_MAX_DB = 12;

const clampAudioGain = (db: number): number => Math.max(AUDIO_GAIN_MIN_DB, Math.min(AUDIO_GAIN_MAX_DB, db));

/** Clamps `v` to `[-lim, lim]` and truncates toward zero to 2 decimals so `Math.abs(out) <= lim` strictly holds. */
function clampTrunc2(v: number, lim: number): number {
  if (!Number.isFinite(v) || !Number.isFinite(lim) || lim <= 0) return 0;
  const clamped = Math.max(-lim, Math.min(lim, v));
  const out = Math.trunc(clamped * 100) / 100;
  return out === 0 ? 0 : out;
}

function cloneItem(item: Item): KeyedItem {
  const k = item as KeyedItem;
  return {
    ...k,
    ...(k.path ? { path: k.path.map((p) => ({ ...p })) } : {}),
    ...(k.keys
      ? {
          keys: Object.fromEntries(
            Object.entries(k.keys).map(([prop, list]) => [prop, list ? list.map((pt) => [...pt] as typeof pt) : list]),
          ),
        }
      : {}),
  };
}

function cloneTracks(tl: Timeline): Timeline["tracks"] {
  const out: Record<string, Track> = {};
  for (const tid of timelineTrackIds(tl.tracks)) {
    const tr = tl.tracks[tid];
    if (!tr) continue;
    out[tid] = { ...tr, items: tr.items.map(cloneItem) };
  }
  return out as Timeline["tracks"];
}

export interface ReframeTimelineOptions {
  mode: FramingMode;
  tracks?: string[];
  faceTrack?: boolean;
  eyeline?: Record<string, number>;
}

export interface ReframeTimelineResult {
  timeline: Timeline;
  updated: number;
  skipped: number;
  summary: string;
}

/**
 * Pure intent operation: reframes all video clips on the selected tracks (default `["V1"]`) in one atomic pass.
 * Computes fill/fit/blur_bg/letterbox framing, optionally attaches face-tracking paths from `tl.reframe`,
 * applies eyeline tilt, and strictly clamps pan/tilt within frame bounds. Never mutates `tl`.
 */
export function reframeTimeline(tl: Timeline, opts: ReframeTimelineOptions): ReframeTimelineResult {
  const requested = opts.tracks?.length ? opts.tracks : ["V1"];
  const targetIds = [...new Set(requested.filter((t): t is AnyTrackId => isTrackId(t) && t.startsWith("V") && !!tl.tracks[t]))];
  const tracks = cloneTracks(tl);
  const faceTrack = opts.faceTrack !== false;
  let updated = 0;
  let skipped = 0;

  for (const tid of targetIds) {
    const track = tracks[tid]!;
    track.items = track.items.map((item) => {
      const src = tl.sources[item.src];
      if (!src || !(src.w > 0 && src.h > 0) || src.mediaKind === "audio") {
        skipped++;
        return item;
      }

      const prevPan = item.pan;
      const keyed = item as KeyedItem;
      const { zoom: _z, pan: _p, tilt: _t, frame: _f, focus: _fo, path: _pa, crop: _cr, keys: prevKeys, ...rest } = keyed;
      const keptKeys = prevKeys
        ? (() => {
            const { zoom: _kz, pan: _kp, tilt: _kt, ...otherKeys } = prevKeys;
            return Object.keys(otherKeys).length ? otherKeys : undefined;
          })()
        : undefined;
      const base = frameForMode(src, tl.width, tl.height, opts.mode);
      const next: KeyedItem = { ...rest, ...(keptKeys ? { keys: keptKeys } : {}), ...base };

      if (opts.mode === "fill") {
        const zoom = next.zoom ?? 1;
        const f = fitted(src, tl.width, tl.height);
        const pLim = panLimit(f.w, tl.width, zoom);
        const tLim = tiltLimit(f.h, tl.height, zoom);

        if (faceTrack) {
          const autoKeys = tl.reframe?.[item.src]?.auto;
          if (autoKeys?.length) {
            const sfps = src.fps || tl.fps || 30;
            const spd = typeof item.speed === "number" && Number.isFinite(item.speed) && item.speed > 0 ? item.speed : 1;
            const inS = item.in / sfps;
            const lenS = (item.len / (tl.fps || 30)) * spd;
            const path = pathIn(autoKeys, inS, lenS);
            if (path.length) next.path = path;
          }
        }

        if (!next.path && typeof prevPan === "number" && Number.isFinite(prevPan) && pLim > 0) {
          const pan = clampTrunc2(prevPan, pLim);
          if (pan !== 0) next.pan = pan;
        }

        const customEye = opts.eyeline?.[item.src] ?? opts.eyeline?.["*"];
        const eye = typeof customEye === "number" && Number.isFinite(customEye)
          ? customEye
          : zoom > 1.001 && !isStillSource(src)
            ? DEFAULT_EYELINE
            : undefined;
        if (eye !== undefined && tLim > 0) {
          const rawTilt = tiltFor(src, tl.width, tl.height, zoom, eye);
          const tilt = clampTrunc2(rawTilt, tLim);
          if (tilt !== 0) next.tilt = tilt;
        }
      }

      updated++;
      return next;
    });
  }

  const clearReframe = opts.mode !== "fill" && targetIds.includes("V1") && tl.reframe !== undefined;
  const timeline: Timeline = clearReframe
    ? (() => {
        const { reframe: _r, ...restTl } = tl;
        return { ...restTl, tracks };
      })()
    : { ...tl, tracks };
  const trackList = targetIds.length ? targetIds.join(", ") : requested.join(", ");
  const summary = `Reframed ${updated} clip${updated === 1 ? "" : "s"} to "${opts.mode}" on ${trackList}${skipped ? ` (${skipped} skipped)` : ""}.`;
  return { timeline, updated, skipped, summary };
}

export interface MixTimelineAudioOptions {
  preset?: AudioMixPreset;
  normalize?: boolean;
  duckMusic?: boolean;
  cleanTracks?: boolean;
  /** Optional measured source integrated loudness (source key → LUFS) for LUFS-calibrated gain targeting. */
  measuredLufs?: Readonly<Record<string, number>>;
  /** Optional projected timeline words for tight speech-activity ducking (swells music during spoken pauses). */
  words?: readonly TimelineWord[];
}

export interface MixTimelineAudioResult {
  timeline: Timeline;
  sfxNormalized: number;
  sfxRerouted: number;
  duckPoints: number;
  lufsCalibrated?: number;
  summary: string;
}

function looksLikeMisplacedSfx(tl: Timeline, item: Item): boolean {
  const src = tl.sources[item.src];
  const durS = tl.fps > 0 ? item.len / tl.fps : 0;
  const explicitGain = (item as Item & { gain_db?: number }).gain_db ?? item.gainDb;
  return looksLikeSfxOnMusicTrack(src, { hintParts: [item.src], durS, explicitGain });
}

function looksLikeMusicOnSfxTrack(tl: Timeline, item: Item): boolean {
  const src = tl.sources[item.src];
  const durS = tl.fps > 0 ? item.len / tl.fps : 0;
  return looksLikeMusicClip(src, { hintParts: [item.src], durS });
}

function ensureTrack(tracks: Record<string, Track | undefined>, tid: AnyTrackId): Track {
  let tr = tracks[tid];
  if (!tr) {
    tr = { name: defaultTrackName(tid), items: [] };
    tracks[tid] = tr;
  }
  return tr;
}

/**
 * Pure intent operation: enforces audio track hygiene (`A2` music vs `A3..A9` SFX), anti-stacks colliding SFX cues,
 * normalizes SFX/music levels per preset (clamping all audio gains to `[-60, 12]`), and recomputes dynamic music
 * ducking keyframes against active speech tracks. Never mutates `tl`.
 */
export function mixTimelineAudio(tl: Timeline, opts?: MixTimelineAudioOptions): MixTimelineAudioResult {
  const presetName: AudioMixPreset = opts?.preset && opts.preset in AUDIO_PRESET_LEVELS ? opts.preset : "voice_first";
  const preset = AUDIO_PRESET_LEVELS[presetName];
  const presetLufs = AUDIO_PRESET_LUFS[presetName];
  const measuredLufs = opts?.measuredLufs;
  const cleanTracks = opts?.cleanTracks !== false;
  const normalize = opts?.normalize !== false;
  const duckMusic = opts?.duckMusic !== false;
  const fps = tl.fps > 0 ? tl.fps : 30;
  const minGapFrames = Math.max(1, Math.ceil(SFX_ANTISTACK_SAME_S * fps));

  const tracks = cloneTracks(tl) as Record<string, Track | undefined>;
  let sfxRerouted = 0;
  let sfxNormalized = 0;
  let duckPoints = 0;
  let lufsCalibrated = 0;

  const measuredOf = (srcKey: string): number | undefined => {
    const v = measuredLufs?.[srcKey];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };

  const hasOverlap = (items: readonly Item[], rec: number, endRec: number) =>
    items.some((it) => it.rec < endRec && rec < it.rec + it.len);
  const hasStartCollision = (items: readonly Item[], rec: number) =>
    items.some((it) => Math.abs(it.rec - rec) < minGapFrames);

  const isSpeech = (tid: string, tr: Track | undefined): boolean =>
    !!tr && isSpeechTrack(tid, tr as Track & { role?: string; speech?: boolean; tags?: string[] });

  const pickSfxLane = (item: Item, exclude?: SfxTrackId): SfxTrackId | null => {
    const endRec = item.rec + item.len;
    // Pass 1: no overlap AND no start collision within minGapFrames
    for (const tid of SFX_TRACKS) {
      if (tid === exclude || isSpeech(tid, tracks[tid])) continue;
      const items = tracks[tid]?.items ?? [];
      if (!hasOverlap(items, item.rec, endRec) && !hasStartCollision(items, item.rec)) return tid;
    }
    // Pass 2: no start collision within minGapFrames
    for (const tid of SFX_TRACKS) {
      if (tid === exclude || isSpeech(tid, tracks[tid])) continue;
      const items = tracks[tid]?.items ?? [];
      if (!hasStartCollision(items, item.rec)) return tid;
    }
    return null;
  };

  // 1. Clean tracks: move misplaced SFX off A2 onto A3..A9
  if (cleanTracks && tracks.A2?.items.length) {
    const keptA2: Item[] = [];
    for (const item of tracks.A2.items) {
      if (looksLikeMisplacedSfx(tl, item)) {
        const target = pickSfxLane(item) ?? "A3";
        ensureTrack(tracks, target).items.push(item);
        sfxRerouted++;
      } else {
        keptA2.push(item);
      }
    }
    tracks.A2.items = keptA2;
  }

  // 2. Anti-stack identical-lane SFX collisions (< 0.25s apart) by rerouting to free A3..A9 lanes (or nudging if all full)
  if (normalize || cleanTracks) {
    const cutEndFrames = Math.max(
      0,
      ...timelineTrackIds(tracks as Record<string, Track | undefined>).flatMap((t) =>
        (tracks[t]?.items ?? []).map((i) => i.rec + i.len),
      ),
    );
    for (const tid of SFX_TRACKS) {
      const tr = tracks[tid];
      if (!tr || tr.items.length < 2 || isSpeech(tid, tr)) continue;
      tr.items.sort((a, b) => a.rec - b.rec);
      const kept: Item[] = [];
      for (let idx = 0; idx < tr.items.length; idx++) {
        const item = tr.items[idx]!;
        // Music beds placed on A3..A9 are not punctual SFX hits — don't anti-stack nudge or reroute them
        if (looksLikeMusicOnSfxTrack(tl, item)) {
          kept.push(item);
          continue;
        }
        const prev = kept.at(-1);
        if (prev && !looksLikeMusicOnSfxTrack(tl, prev) && item.rec - prev.rec < minGapFrames) {
          const alt = pickSfxLane(item, tid);
          if (alt) {
            ensureTrack(tracks, alt).items.push(item);
            sfxRerouted++;
            continue;
          }
          // All SFX lanes busy within minGapFrames: nudge start forward without overlapping the next clip or exceeding cutEnd
          const nextItem = tr.items[idx + 1];
          const maxEnd = Math.min(
            cutEndFrames > 0 ? cutEndFrames : Number.POSITIVE_INFINITY,
            nextItem ? nextItem.rec : Number.POSITIVE_INFINITY,
          );
          const nudged = prev.rec + minGapFrames;
          if (nudged < maxEnd) {
            item.rec = nudged;
            if (item.rec + item.len > maxEnd) item.len = Math.max(1, maxEnd - item.rec);
          } else if (maxEnd > item.rec) {
            item.len = Math.min(item.len, Math.max(1, maxEnd - item.rec));
          }
        }
        kept.push(item);
      }
      tr.items = kept;
    }
  }

  // 3. Normalize SFX gains (preserving intentional per-cue gain tiers via relative preset delta) and clamp all audio gains to [-60, 12]
  const prevPresetName: AudioMixPreset =
    tl.audioMixPreset && tl.audioMixPreset in AUDIO_PRESET_LEVELS
      ? (tl.audioMixPreset as AudioMixPreset)
      : "voice_first";
  const prevSfxDb = AUDIO_PRESET_LEVELS[prevPresetName].sfxDb;
  const presetDeltaDb = preset.sfxDb - prevSfxDb;
  for (const tid of timelineTrackIds(tracks as Record<string, Track | undefined>)) {
    if (!tid.startsWith("A")) continue;
    const tr = tracks[tid];
    if (!tr) continue;
    const isSfx = (SFX_TRACKS as readonly string[]).includes(tid) && !isSpeech(tid, tr);
    for (const rawItem of tr.items) {
      const item = rawItem as Item & { gain_db?: number; norm_db?: number };
      const curGain =
        typeof item.gain_db === "number" && Number.isFinite(item.gain_db)
          ? item.gain_db
          : typeof item.gainDb === "number" && Number.isFinite(item.gainDb)
            ? item.gainDb
            : undefined;
      if (isSfx) {
        // Music clips sitting on A3..A9 are normalized & ducked as music in step 4, never boosted to SFX level
        if (looksLikeMusicOnSfxTrack(tl, item)) continue;
        if (normalize) {
          // Raw unmixed SFX (unset or 0 dB) calibrate to preset LUFS when measured (else preset.sfxDb);
          // intentionally tiered SFX shift by delta from prior preset (idempotent).
          const srcLufs = measuredOf(item.src);
          let targetDb: number;
          let calibrated = false;
          if (curGain === undefined || Math.abs(curGain) < 1e-6) {
            if (srcLufs !== undefined) {
              targetDb = clampAudioGain(round1(presetLufs.sfxLufs - srcLufs));
              lufsCalibrated++;
              calibrated = true;
            } else {
              targetDb = preset.sfxDb;
            }
          } else {
            targetDb = clampAudioGain(curGain + presetDeltaDb);
          }
          if (calibrated && item.norm_db !== undefined) delete item.norm_db;
          if (item.gainDb !== targetDb || item.gain_db !== targetDb) {
            item.gainDb = targetDb;
            item.gain_db = targetDb;
            sfxNormalized++;
          }
        } else if (curGain !== undefined) {
          const clamped = clampAudioGain(curGain);
          if (clamped !== item.gainDb || clamped !== item.gain_db) {
            item.gainDb = clamped;
            item.gain_db = clamped;
            sfxNormalized++;
          }
        }
      } else if (curGain !== undefined) {
        const clamped = clampAudioGain(curGain);
        item.gainDb = clamped;
        item.gain_db = clamped;
      }
    }
    tr.items.sort((a, b) => a.rec - b.rec);
  }

  // 4. Music normalization + dynamic ducking on A2 AND any music clips placed on A3..A9
  const nextTl: Timeline = { ...tl, tracks: tracks as Timeline["tracks"], ...(normalize ? { audioMixPreset: presetName } : {}) };
  const speechSpans = duckMusic ? speechSpansOf(nextTl, { words: opts?.words }) : [];
  const mixMusicItem = (raw: Item): KeyedItem & { gain_db?: number; norm_db?: number } => {
    const item = raw as KeyedItem & { gain_db?: number; norm_db?: number };
    const srcFps = tl.sources[item.src]?.fps || fps;
    const curGain =
      typeof item.gain_db === "number" && Number.isFinite(item.gain_db)
        ? item.gain_db
        : typeof item.gainDb === "number" && Number.isFinite(item.gainDb)
          ? item.gainDb
          : undefined;
    const srcLufs = measuredOf(item.src);
    const targetMusicDb =
      srcLufs !== undefined ? clampAudioGain(round1(presetLufs.musicLufs - srcLufs)) : preset.musicDb;
    const clearNorm = normalize && srcLufs !== undefined;
    if (clearNorm) lufsCalibrated++;
    const baseDb =
      srcLufs !== undefined
        ? clampAudioGain(round1(targetMusicDb + presetLufs.musicSwellLu))
        : clampAudioGain(Math.min(-6, preset.musicDb + 10));
    const duckDb = Math.min(0, round1(targetMusicDb - baseDb));
    const { norm_db: _droppedNorm, ...withoutNorm } = item;
    const baseItem = clearNorm ? withoutNorm : item;

    if (duckMusic && speechSpans.length > 0) {
      const effBase = normalize ? baseDb : clampAudioGain(curGain ?? baseDb);
      const effDuck = normalize ? duckDb : Math.min(-4, targetMusicDb - effBase);
      if (effDuck < -0.1) {
        const keys = duckKeyframes(speechSpans, baseItem, fps, srcFps, { baseDb: effBase, duckDb: effDuck });
        if (keys.length) {
          duckPoints += keys.length;
          return {
            ...baseItem,
            gainDb: effBase,
            gain_db: effBase,
            keys: { ...(baseItem.keys ?? {}), gain_db: keys },
          };
        }
      }
    }
    // Strip stale gain_db ducking keyframes when ducking is disabled, no speech spans cover this clip, or duckDb is 0.
    const cleanedKeys = baseItem.keys
      ? (() => {
          const { gain_db: _g, ...otherKeys } = baseItem.keys;
          return Object.keys(otherKeys).length ? otherKeys : undefined;
        })()
      : undefined;
    const { keys: _prevKeys, ...withoutKeys } = baseItem;
    const base = cleanedKeys ? { ...withoutKeys, keys: cleanedKeys } : withoutKeys;
    if (normalize) {
      return { ...base, gainDb: targetMusicDb, gain_db: targetMusicDb };
    }
    return base;
  };

  if (tracks.A2?.items.length) {
    tracks.A2.items = tracks.A2.items.map(mixMusicItem);
  }
  for (const tid of SFX_TRACKS) {
    const tr = tracks[tid];
    if (!tr?.items.length || isSpeech(tid, tr)) continue;
    tr.items = tr.items.map((item) => (looksLikeMusicOnSfxTrack(tl, item) ? mixMusicItem(item) : item));
  }

  const lufsNote = lufsCalibrated > 0 ? `, ${lufsCalibrated} LUFS-calibrated` : "";
  const summary = `Audio mix (${presetName}): ${sfxNormalized} SFX normalized, ${sfxRerouted} rerouted, ${duckPoints} music ducking keyframe${duckPoints === 1 ? "" : "s"}${lufsNote}.`;
  return { timeline: nextTl, sfxNormalized, sfxRerouted, duckPoints, ...(lufsCalibrated > 0 ? { lufsCalibrated } : {}), summary };
}

export interface ArrangeTimelineSectionsResult {
  timeline: Timeline;
  sectionsMoved: number;
  durationS: number;
  summary: string;
}

interface SectionGroup {
  idx: number;
  start: number;
  end: number;
  markers: Timeline["markers"];
  label: string;
}

interface SegmentMap {
  srcStart: number;
  srcEnd: number;
  dstStart: number;
  delta: number;
  origIdx: number;
  newIdx: number;
}

function remapItemBySegments(item: Item, tl: Timeline, segments: readonly SegmentMap[]): Item[] {
  const itemStart = item.rec;
  const itemEnd = item.rec + item.len;
  const src = tl.sources[item.src];
  const sfps = src?.fps || tl.fps || 30;
  const fps = tl.fps > 0 ? tl.fps : 30;
  const spd = typeof item.speed === "number" && Number.isFinite(item.speed) && item.speed > 0 ? item.speed : 1;
  const pieces: Item[] = [];

  for (const seg of segments) {
    const a = Math.max(itemStart, seg.srcStart);
    const b = Math.min(itemEnd, seg.srcEnd);
    if (b <= a) continue;
    const pieceLen = b - a;
    const isSplit = a > itemStart || b < itemEnd;
    const offsetFrames = a - itemStart;
    const newIn =
      offsetFrames === 0 || (src && isStillSource(src))
        ? item.in
        : item.in + Math.round((offsetFrames * spd * sfps) / fps);
    const next = cloneItem(item);
    next.in = newIn;
    next.rec = a + seg.delta;
    next.len = pieceLen;
    if (isSplit && item.path?.length) {
      const shifted = pathIn(item.path, (offsetFrames * spd) / fps, (pieceLen * spd) / fps);
      if (shifted.length) next.path = shifted;
      else delete next.path;
    }
    if (next.link && isSplit) next.link = `${next.link}_s${seg.newIdx}`;
    if (a > itemStart) delete next.fade_in;
    if (b < itemEnd) delete next.fade_out;
    clampFades(next, pieceLen);
    pieces.push(next);
  }
  return pieces;
}

/**
 * Pure intent operation: reorders marker-delimited timeline sections in lockstep across `V1`, linked `A1`,
 * overlays (`V2..V9`), SFX (`A3..A9`), section-local `A2` items, markers, and speaker turns with exact integer
 * frame math (0-frame AV drift). Continuous multi-section `A2` music beds stay intact and have their `gain_db`
 * ducking keyframes recomputed against post-reorder speech intervals. Never mutates `tl`.
 */
export function arrangeTimelineSections(tl: Timeline, sections: string[]): ArrangeTimelineSectionsResult {
  const requested = sections.map((s) => s.trim()).filter(Boolean);
  if (!requested.length) throw new Error("Provide at least one section name to arrange.");
  if (!tl.markers.length) throw new Error("Timeline has no markers to define sections.");

  const trackIds = timelineTrackIds(tl.tracks);
  const totalEnd = Math.max(
    0,
    ...trackIds.flatMap((t) => (tl.tracks[t]?.items ?? []).map((i) => i.rec + i.len)),
    ...tl.markers.map((m) => m.rec + 1),
  );

  // Group markers by identical `rec` so duplicate-frame markers move together cleanly
  const sortedMarkers = [...tl.markers].sort((a, b) => a.rec - b.rec);
  const grouped: Array<{ rec: number; markers: Timeline["markers"] }> = [];
  for (const m of sortedMarkers) {
    const last = grouped.at(-1);
    if (last && last.rec === m.rec) last.markers.push({ ...m });
    else grouped.push({ rec: m.rec, markers: [{ ...m }] });
  }

  const sectionList: SectionGroup[] = grouped.map((g, idx) => ({
    idx,
    start: g.rec,
    end: idx + 1 < grouped.length ? grouped[idx + 1]!.rec : Math.max(totalEnd, g.rec),
    markers: g.markers,
    label: g.markers[0]!.name || `Section ${idx + 1}`,
  }));

  // Case-insensitive match: exact marker name first, then substring against name/note
  const used = new Set<number>();
  const orderedIndices: number[] = [];
  for (const q of requested) {
    const needle = q.toLowerCase();
    const exact = sectionList.find((sec) => !used.has(sec.idx) && sec.markers.some((m) => m.name.trim().toLowerCase() === needle));
    const partial =
      exact ??
      sectionList.find(
        (sec) =>
          !used.has(sec.idx) &&
          sec.markers.some((m) => m.name.toLowerCase().includes(needle) || (m.note ?? "").toLowerCase().includes(needle)),
      );
    if (partial) {
      used.add(partial.idx);
      orderedIndices.push(partial.idx);
    }
  }

  if (!orderedIndices.length) {
    throw new Error(
      `No timeline markers matched requested sections (${requested.join(", ")}). Available markers: ${sectionList.map((s) => s.label).join(", ")}`,
    );
  }

  // Append unmentioned sections in their original order
  for (const sec of sectionList) {
    if (!used.has(sec.idx)) orderedIndices.push(sec.idx);
  }

  const prefixEnd = sectionList[0]!.start;
  const segments: SegmentMap[] = [];
  if (prefixEnd > 0) {
    segments.push({ srcStart: 0, srcEnd: prefixEnd, dstStart: 0, delta: 0, origIdx: -1, newIdx: -1 });
  }

  let cursor = prefixEnd;
  orderedIndices.forEach((origIdx, newIdx) => {
    const sec = sectionList[origIdx]!;
    const len = Math.max(0, sec.end - sec.start);
    segments.push({
      srcStart: sec.start,
      srcEnd: sec.end,
      dstStart: cursor,
      delta: cursor - sec.start,
      origIdx,
      newIdx,
    });
    cursor += len;
  });

  const sectionsMoved = segments.filter((s) => s.origIdx >= 0 && s.delta !== 0).length;

  const tracks = {} as Record<AnyTrackId, Track>;
  for (const tid of trackIds) {
    const tr = tl.tracks[tid]!;
    const nextItems: Item[] = [];
    for (const item of tr.items) {
      // Leave continuous multi-section A2 music beds intact instead of chopping them across rearranged sections
      if (tid === "A2" && !looksLikeMisplacedSfx(tl, item)) {
        const touchedSections = segments.filter(
          (seg) => seg.origIdx >= 0 && Math.min(item.rec + item.len, seg.srcEnd) > Math.max(item.rec, seg.srcStart),
        );
        if (touchedSections.length > 1) {
          nextItems.push(cloneItem(item));
          continue;
        }
      }
      nextItems.push(...remapItemBySegments(item, tl, segments));
    }
    nextItems.sort((a, b) => a.rec - b.rec);
    tracks[tid] = { ...tr, items: nextItems };
  }

  const segByOrig = new Map<number, SegmentMap>(segments.filter((s) => s.origIdx >= 0).map((s) => [s.origIdx, s]));
  const markers: Timeline["markers"] = [];
  for (const origIdx of orderedIndices) {
    const sec = sectionList[origIdx]!;
    const seg = segByOrig.get(origIdx)!;
    for (const m of sec.markers) {
      markers.push({ ...m, rec: m.rec + seg.delta });
    }
  }
  markers.sort((a, b) => a.rec - b.rec);

  let speakers: Timeline["speakers"];
  if (tl.speakers) {
    const remapped: NonNullable<Timeline["speakers"]> = [];
    for (const sp of tl.speakers) {
      const spStart = sp.rec;
      const spEnd = sp.rec + sp.len;
      for (const seg of segments) {
        const a = Math.max(spStart, seg.srcStart);
        const b = Math.min(spEnd, seg.srcEnd);
        if (b > a) remapped.push({ rec: a + seg.delta, len: b - a, speaker: sp.speaker });
      }
    }
    remapped.sort((a, b) => a.rec - b.rec);
    speakers = remapped;
  }

  const maxEnd = Math.max(
    cursor,
    ...trackIds.flatMap((t) => tracks[t]!.items.map((i) => i.rec + i.len)),
  );
  const fps = tl.fps > 0 ? tl.fps : 30;
  const durationS = Math.round((maxEnd / fps) * 100) / 100;

  const timeline: Timeline = {
    ...tl,
    tracks: tracks as Timeline["tracks"],
    markers,
    ...(speakers !== undefined ? { speakers } : {}),
  };

  // Recompute A2 ducking keyframes (`keys.gain_db`) against post-reorder speech intervals so ducking stays in sync
  if (tracks.A2?.items.length) {
    const postSpeech = speechSpansOf(timeline);
    tracks.A2.items = tracks.A2.items.map((raw) => {
      const item = raw as KeyedItem & { gain_db?: number };
      const prevKeys = item.keys?.gain_db;
      if (!prevKeys?.length) return item;
      const vals = prevKeys.map((k) => k[1]).filter((v) => Number.isFinite(v));
      const maxVal = vals.length ? Math.max(...vals) : (item.gainDb ?? item.gain_db ?? -10);
      const minVal = vals.length ? Math.min(...vals) : maxVal - 12;
      const baseDb =
        typeof item.gainDb === "number" && Number.isFinite(item.gainDb)
          ? item.gainDb
          : typeof item.gain_db === "number" && Number.isFinite(item.gain_db)
            ? item.gain_db
            : maxVal;
      const duckDb = minVal < baseDb - 0.1 ? minVal - baseDb : -12;
      const srcFps = timeline.sources[item.src]?.fps || fps;
      const nextDuck = postSpeech.length ? duckKeyframes(postSpeech, item, fps, srcFps, { baseDb, duckDb }) : [];
      const nextKeys = { ...(item.keys ?? {}) };
      if (nextDuck.length) nextKeys.gain_db = nextDuck;
      else delete nextKeys.gain_db;
      if (Object.keys(nextKeys).length) return { ...item, keys: nextKeys };
      const { keys: _removed, ...rest } = item;
      return rest;
    });
  }

  const orderLabels = orderedIndices.map((i) => sectionList[i]!.label).join(" → ");
  const summary = `Arranged ${orderedIndices.length} sections (${orderLabels}); moved ${sectionsMoved} section${sectionsMoved === 1 ? "" : "s"} (${durationS}s).`;
  return { timeline, sectionsMoved, durationS, summary };
}
