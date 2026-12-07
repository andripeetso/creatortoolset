import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  isSymbolicUnmaterialized,
  type ClosedManifest,
  type ClosedSymbol,
  type SymbolicMeta,
} from "../../contracts/closed-manifest";
import {
  defaultTrackName,
  type AnyTrackId,
  type Item,
  type Key,
  type KeyProp,
  type Timeline,
  type TimelineSource,
  type Track,
} from "../../contracts/editor";
import type { FramingMode } from "../../contracts/editor-policy";
import { env } from "../lib/env";
import { announce } from "../lib/sync";
import { libraryDb } from "../library/db";
import { enqueueJob } from "../library/jobs";
import type { ProbeSummary } from "../library/media/probe";
import { runMediaTool } from "../library/media/run";
import { fileTimelineView } from "../review";
import { analyzeAudioQc } from "./audio-qc";
import { BED_BASE_DB, cutEnd, duckKeyframes, resolveDuckParams, speechSpansOf } from "./bed";
import { draftView } from "./edits";
import type { StepContext } from "./engine";
import { frameForMode } from "./framing";
import { wordsFor } from "./revise";
import { SFX_DB, SFX_TRACKS, type SfxTrackId } from "./sfx";
import {
  editDir,
  markDraft,
  readDraft,
  readStep,
  saveDraft,
  saveFiled,
  type DraftFile,
  type EditMeta,
} from "./store";
import { draftManifestPath, readClosedManifest } from "./symbolic";
import { emptyTracks, sourceOf } from "./timeline";

/**
 * Closed-first Materializer Service (Pass 2):
 *
 * Decomposes a `ClosedManifest` into a full editable multi-track NLE `Timeline` (V1..V9, A1..A9):
 * - Native clips when a symbol names a readable `src` and does not require baking (with `frameForMode` framing).
 * - Card reuse when a `graphic` symbol carries `meta.cardId` and `cards/<variant>/<cardId>.webm|mp4` exists on disk.
 * - Lossless Baked-Layer Fallback for unsupported effects, shaders, particles, or `requiresBake` symbols — baked to
 *   clean deterministic clip references tagged `{ baked: true, symbolId, manifestRef }` so materialization never
 *   drops or fails on non-native visual elements.
 * - Dynamic `gain_db` ducking keyframes on `A2` music beds whenever `A1` speech spans exist.
 * - Non-overlapping SFX lane allocation strictly across `A3..A9` (never `A2`).
 * - Parity Verification Gate: rejects materialization if output duration drifts by more than 1 frame from the
 *   manifest's `durationFrames`, preserving `materialized: false` and leaving Review untouched.
 */

const OVERLAY_VIDEO_TRACKS = ["V2", "V3", "V4", "V5", "V6", "V7", "V8", "V9"] as const;
type OverlayVideoTrackId = (typeof OVERLAY_VIDEO_TRACKS)[number];

const AUDIO_KINDS = new Set<ClosedSymbol["kind"]>(["voice", "music", "sfx"]);
const BAKE_TIMEOUT_MS = 60_000;

/** Materialized timeline item carrying optional lossless baked-layer provenance and Edj v2 audio keyframes. */
export type MaterializedItem = Item & {
  baked?: true;
  symbolId?: string;
  manifestRef?: string;
  keys?: Partial<Record<KeyProp, Key[]>>;
  gain_db?: number;
};

export interface MaterializeResult {
  timeline: Timeline;
  durationFrames: number;
  bakedCount: number;
  nativeCount: number;
  warnings: string[];
}

export interface BakedClipOutput {
  file: string;
  alpha?: boolean;
  w?: number;
  h?: number;
  dur?: number;
  fps?: number;
}

export interface DecomposeManifestOptions {
  editId?: string;
  variant?: string;
  existingTimeline?: Timeline;
  framingMode?: FramingMode;
  manifestRef?: string;
  signal?: AbortSignal;
  /** Optional custom clip baker (used by tests or external renderers); returns relative file path under the edit dir. */
  bakeClip?: (sym: ClosedSymbol, manifest: ClosedManifest) => Promise<BakedClipOutput>;
  /** Optional library source resolver override (used by tests without a seeded SQLite library). */
  resolveSource?: (srcId: string) => TimelineSource | null;
}

export interface MaterializeStatus {
  status: "unmaterialized" | "running" | "ready" | "failed";
  jobId?: number;
  progress?: string;
  error?: string;
  editId: string;
  variant: string;
  editorHref: string;
}

export type MaterializeEnqueueResult =
  | { status: "ready"; editId: string; variant: string; editorHref: string }
  | { status: "running"; jobId: number; editId: string; variant: string; editorHref: string };

function isOverlayVideoTrack(track: string): track is OverlayVideoTrackId {
  return (OVERLAY_VIDEO_TRACKS as readonly string[]).includes(track);
}

function isSfxTrack(track: string): track is SfxTrackId {
  return (SFX_TRACKS as readonly string[]).includes(track);
}

function safeFileStem(id: string): string {
  const clean = id.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return clean || "layer";
}

function allocateLane<T extends string>(
  preferred: string,
  pool: readonly T[],
  occupied: Map<T, Array<[number, number]>>,
  startFrame: number,
  endFrame: number,
): T {
  const fits = (lane: T) => !(occupied.get(lane) ?? []).some(([a, b]) => a < endFrame && startFrame < b);
  if ((pool as readonly string[]).includes(preferred) && fits(preferred as T)) {
    occupied.get(preferred as T)!.push([startFrame, endFrame]);
    return preferred as T;
  }
  for (const lane of pool) {
    if (fits(lane)) {
      occupied.get(lane)!.push([startFrame, endFrame]);
      return lane;
    }
  }
  // All lanes overlap simultaneously: pick the lane whose latest clip finishes earliest
  const fallback = pool.reduce((best, lane) => {
    const bestEnd = Math.max(0, ...(occupied.get(best) ?? []).map(([, b]) => b));
    const laneEnd = Math.max(0, ...(occupied.get(lane) ?? []).map(([, b]) => b));
    return laneEnd < bestEnd ? lane : best;
  }, pool[0]!);
  occupied.get(fallback)!.push([startFrame, endFrame]);
  return fallback;
}

function ensureTrack(tracks: Record<AnyTrackId, Track | undefined>, id: AnyTrackId): Track {
  let track = tracks[id];
  if (!track) {
    track = { name: defaultTrackName(id), items: [] };
    tracks[id] = track;
  }
  return track;
}

async function runFfmpegSlice(
  inputPath: string,
  outputPath: string,
  startSec: number,
  durationSec: number,
  audioOnly: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted || !existsSync(inputPath) || durationSec <= 0) return false;
  const args = audioOnly
    ? [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        startSec.toFixed(6),
        "-t",
        durationSec.toFixed(6),
        "-i",
        inputPath,
        "-vn",
        "-c:a",
        "pcm_s16le",
        outputPath,
      ]
    : [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        startSec.toFixed(6),
        "-t",
        durationSec.toFixed(6),
        "-i",
        inputPath,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-an",
        outputPath,
      ];

  try {
    const res = await runMediaTool(args, { soon: false, timeoutMs: BAKE_TIMEOUT_MS, signal });
    return !res.aborted && !res.timedOut && res.code === 0 && existsSync(outputPath);
  } catch {
    return false;
  }
}

function resolveLibrarySource(
  srcId: string,
  sym: ClosedSymbol,
  canvas: { width: number; height: number; fps: number },
  opts?: DecomposeManifestOptions,
): TimelineSource {
  const existing = opts?.existingTimeline?.sources[srcId];
  if (existing) return { ...existing };

  if (opts?.resolveSource) {
    const custom = opts.resolveSource(srcId);
    if (custom) return { ...custom };
  }

  try {
    const row = libraryDb()
      .prepare("SELECT a.title, v.probe FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?")
      .get(srcId) as { title: string; probe: string | null } | undefined;
    if (row?.probe) {
      return sourceOf(srcId, row.title, JSON.parse(row.probe) as ProbeSummary);
    }
  } catch {
    /* library db may be unavailable in pure unit tests */
  }

  const isAudio = AUDIO_KINDS.has(sym.kind);
  const inFrames = Math.max(0, Math.round((sym.inSec ?? 0) * canvas.fps));
  return {
    versionId: srcId,
    name: sym.label || srcId,
    fps: canvas.fps,
    tc: 0,
    dur: Math.max(1, inFrames + sym.durationFrames),
    w: isAudio ? 0 : canvas.width,
    h: isAudio ? 0 : canvas.height,
  };
}

/**
 * Resolves the `ClosedManifest` for a draft: first checks `drafts/<variant>.manifest.json`, then falls back
 * to `draft.symbolic.manifestRef` confined to the edit directory or `$DATA_DIR`.
 */
export function resolveManifestForDraft(
  editId: string,
  variant: string,
  draft: Pick<DraftFile, "symbolic"> | null = readDraft(editId, variant),
): ClosedManifest | null {
  const direct = readClosedManifest(draftManifestPath(editId, variant));
  if (direct) return direct;
  const ref = draft?.symbolic?.manifestRef;
  if (!ref || path.isAbsolute(ref)) return null;
  for (const rootDir of [editDir(editId), env.dataDir]) {
    const candidate = path.resolve(rootDir, ref);
    const rel = path.relative(rootDir, candidate);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const loaded = readClosedManifest(candidate);
      if (loaded) return loaded;
    }
  }
  return null;
}

/**
 * Pure/async core decomposer: turns a `ClosedManifest` into a full multi-track editable `Timeline`
 * with lossless baked-layer fallback for non-native symbols, `frameForMode` framing for native V1/B-roll,
 * dynamic `gain_db` ducking on `A2` under `A1` speech, and strict `A3..A9` SFX lane placement.
 */
export async function decomposeManifestToTimeline(
  manifest: ClosedManifest,
  opts?: DecomposeManifestOptions,
): Promise<MaterializeResult> {
  const fps = Number.isFinite(manifest.fps) && manifest.fps > 0 ? manifest.fps : 25;
  const width = manifest.width > 0 ? manifest.width : (opts?.existingTimeline?.width ?? 1080);
  const height = manifest.height > 0 ? manifest.height : (opts?.existingTimeline?.height ?? 1920);
  const variant = opts?.variant || "v1";
  const framingMode: FramingMode = opts?.framingMode ?? "fill";
  const manifestRef = opts?.manifestRef ?? (opts?.variant ? `drafts/${opts.variant}.manifest.json` : manifest.recipeRef);

  const tracks = emptyTracks() as Record<AnyTrackId, Track | undefined>;
  const sources: Record<string, TimelineSource> = {};
  const warnings: string[] = [];
  let bakedCount = 0;
  let nativeCount = 0;

  const videoOccupied = new Map<OverlayVideoTrackId, Array<[number, number]>>(
    OVERLAY_VIDEO_TRACKS.map((lane) => [lane, []]),
  );
  const sfxOccupied = new Map<SfxTrackId, Array<[number, number]>>(SFX_TRACKS.map((lane) => [lane, []]));
  const usedSourceKeys = new Set<string>();

  const claimSourceKey = (base: string): string => {
    let key = base;
    let i = 2;
    while (usedSourceKeys.has(key) || key in sources) {
      key = `${base}-${i++}`;
    }
    usedSourceKeys.add(key);
    return key;
  };

  const bakeSymbol = async (sym: ClosedSymbol): Promise<{ srcKey: string; source: TimelineSource }> => {
    const isAudio = AUDIO_KINDS.has(sym.kind);
    const isAlphaOverlay = sym.kind === "graphic" || sym.kind === "effect";
    const stem = safeFileStem(sym.id);
    const srcKey = claimSourceKey(`baked-${stem}`);

    if (opts?.bakeClip) {
      const baked = await opts.bakeClip(sym, manifest);
      const source: TimelineSource = {
        versionId: srcKey,
        name: sym.label || sym.id,
        fps: baked.fps ?? fps,
        tc: 0,
        dur: baked.dur ?? Math.max(1, sym.durationFrames),
        w: isAudio ? 0 : (baked.w ?? width),
        h: isAudio ? 0 : (baked.h ?? height),
        file: baked.file,
        ...(baked.alpha ? { alpha: true } : {}),
      };
      sources[srcKey] = source;
      return { srcKey, source };
    }

    const defaultExt = isAudio ? "wav" : isAlphaOverlay ? "webm" : "mp4";
    let relFile = `baked/${variant}/${stem}.${defaultExt}`;
    let alpha = isAlphaOverlay;

    if (opts?.editId && manifest.masterPath && existsSync(manifest.masterPath)) {
      const sliceExt = isAudio ? "wav" : "mp4";
      const sliceRel = `baked/${variant}/${stem}.${sliceExt}`;
      const absOut = path.join(editDir(opts.editId), sliceRel);
      try {
        await mkdir(path.dirname(absOut), { recursive: true });
        const sliced = await runFfmpegSlice(
          manifest.masterPath,
          absOut,
          sym.startFrame / fps,
          sym.durationFrames / fps,
          isAudio,
          opts.signal,
        );
        if (sliced) {
          relFile = sliceRel;
          alpha = false;
        } else {
          warnings.push(`Could not slice ${sym.id} from master; kept deterministic baked reference ${relFile}`);
        }
      } catch {
        warnings.push(`Could not slice ${sym.id} from master; kept deterministic baked reference ${relFile}`);
      }
    }

    const source: TimelineSource = {
      versionId: srcKey,
      name: sym.label || sym.id,
      fps,
      tc: 0,
      dur: Math.max(1, sym.durationFrames),
      w: isAudio ? 0 : width,
      h: isAudio ? 0 : height,
      file: relFile,
      ...(alpha ? { alpha: true } : {}),
    };
    sources[srcKey] = source;
    return { srcKey, source };
  };

  const tryExistingCardFile = (sym: ClosedSymbol): { srcKey: string; source: TimelineSource } | null => {
    if (!opts?.editId || typeof sym.meta?.cardId !== "string") return null;
    const cardId = sym.meta.cardId.trim();
    if (!cardId || !/^[a-zA-Z0-9_-]+$/.test(cardId)) return null;
    for (const ext of ["webm", "mp4"] as const) {
      const rel = `cards/${variant}/${cardId}.${ext}`;
      const abs = path.join(editDir(opts.editId), rel);
      if (existsSync(abs)) {
        const srcKey = `card-${cardId}`;
        if (!sources[srcKey]) {
          sources[srcKey] = {
            versionId: srcKey,
            name: sym.label || cardId,
            fps,
            tc: 0,
            dur: Math.max(1, sym.durationFrames),
            w: width,
            h: height,
            file: rel,
            ...(ext === "webm" ? { alpha: true } : {}),
          };
          usedSourceKeys.add(srcKey);
        }
        return { srcKey, source: sources[srcKey]! };
      }
    }
    return null;
  };

  const sortedSymbols = [...manifest.symbols].sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  const musicEntries: Array<{ item: MaterializedItem; srcFps: number }> = [];
  let hasVoiceSymbol = false;

  for (const sym of sortedSymbols) {
    if (opts?.signal?.aborted) break;
    const startFrame = Math.max(0, Math.round(sym.startFrame));
    const durationFrames = Math.max(1, Math.round(sym.durationFrames));
    const endFrame = startFrame + durationFrames;

    // 1. Primary video base layer (V1): scene / cut
    if (sym.kind === "scene" || sym.kind === "cut") {
      if (sym.src && !sym.requiresBake) {
        const source = resolveLibrarySource(sym.src, sym, { width, height, fps }, opts);
        sources[source.versionId] = source;
        usedSourceKeys.add(source.versionId);
        const inFrames = Math.max(0, Math.round((sym.inSec ?? 0) * source.fps));
        const framing = frameForMode(source, width, height, framingMode);
        const item: MaterializedItem = {
          src: source.versionId,
          in: inFrames,
          len: durationFrames,
          rec: startFrame,
          ...framing,
          symbolId: sym.id,
          manifestRef,
        };
        ensureTrack(tracks, "V1").items.push(item);
        nativeCount++;
      } else {
        const { srcKey } = await bakeSymbol(sym);
        const item: MaterializedItem = {
          src: srcKey,
          in: 0,
          len: durationFrames,
          rec: startFrame,
          baked: true,
          symbolId: sym.id,
          manifestRef,
        };
        ensureTrack(tracks, "V1").items.push(item);
        bakedCount++;
      }
      continue;
    }

    // 2. Video overlays (V2..V9): broll, graphic, effect
    if (sym.kind === "broll" || sym.kind === "graphic" || sym.kind === "effect") {
      const lane = allocateLane<OverlayVideoTrackId>(
        isOverlayVideoTrack(sym.track) ? sym.track : "V2",
        OVERLAY_VIDEO_TRACKS,
        videoOccupied,
        startFrame,
        endFrame,
      );

      // Reuse pre-rendered card webm/mp4 on disk when graphic declares a cardId
      const reusedCard = sym.kind === "graphic" && !sym.requiresBake ? tryExistingCardFile(sym) : null;
      if (reusedCard) {
        const item: MaterializedItem = {
          src: reusedCard.srcKey,
          in: 0,
          len: durationFrames,
          rec: startFrame,
          symbolId: sym.id,
          manifestRef,
        };
        ensureTrack(tracks, lane).items.push(item);
        nativeCount++;
        continue;
      }

      // Native B-roll or native graphic with source
      if ((sym.kind === "broll" || sym.kind === "graphic") && sym.src && !sym.requiresBake) {
        const source = resolveLibrarySource(sym.src, sym, { width, height, fps }, opts);
        sources[source.versionId] = source;
        usedSourceKeys.add(source.versionId);
        const inFrames = Math.max(0, Math.round((sym.inSec ?? 0) * source.fps));
        const framing = sym.kind === "broll" ? frameForMode(source, width, height, framingMode) : {};
        const item: MaterializedItem = {
          src: source.versionId,
          in: inFrames,
          len: durationFrames,
          rec: startFrame,
          ...framing,
          symbolId: sym.id,
          manifestRef,
        };
        ensureTrack(tracks, lane).items.push(item);
        nativeCount++;
        continue;
      }

      // Lossless Baked-Layer Fallback for unsupported effects, shaders, particles, or requiresBake overlays
      const { srcKey } = await bakeSymbol(sym);
      const item: MaterializedItem = {
        src: srcKey,
        in: 0,
        len: durationFrames,
        rec: startFrame,
        baked: true,
        symbolId: sym.id,
        manifestRef,
      };
      ensureTrack(tracks, lane).items.push(item);
      bakedCount++;
      continue;
    }

    // 3. Voice (A1)
    if (sym.kind === "voice") {
      hasVoiceSymbol = true;
      const gainDb = typeof sym.gainDb === "number" && Number.isFinite(sym.gainDb) ? sym.gainDb : undefined;
      if (sym.src && !sym.requiresBake) {
        const source = resolveLibrarySource(sym.src, sym, { width, height, fps }, opts);
        sources[source.versionId] = source;
        usedSourceKeys.add(source.versionId);
        const inFrames = Math.max(0, Math.round((sym.inSec ?? 0) * source.fps));
        const item: MaterializedItem = {
          src: source.versionId,
          in: inFrames,
          len: durationFrames,
          rec: startFrame,
          ...(gainDb !== undefined ? { gainDb } : {}),
          symbolId: sym.id,
          manifestRef,
        };
        ensureTrack(tracks, "A1").items.push(item);
        nativeCount++;
      } else {
        const { srcKey } = await bakeSymbol(sym);
        const item: MaterializedItem = {
          src: srcKey,
          in: 0,
          len: durationFrames,
          rec: startFrame,
          ...(gainDb !== undefined ? { gainDb } : {}),
          baked: true,
          symbolId: sym.id,
          manifestRef,
        };
        ensureTrack(tracks, "A1").items.push(item);
        bakedCount++;
      }
      continue;
    }

    // 4. Music Bed (A2) — ducking keyframes applied after A1 speech spans are finalized
    if (sym.kind === "music") {
      const baseDb = typeof sym.gainDb === "number" && Number.isFinite(sym.gainDb) ? sym.gainDb : BED_BASE_DB;
      if (sym.src && !sym.requiresBake) {
        const source = resolveLibrarySource(sym.src, sym, { width, height, fps }, opts);
        sources[source.versionId] = source;
        usedSourceKeys.add(source.versionId);
        const inFrames = Math.max(0, Math.round((sym.inSec ?? 0) * source.fps));
        const item: MaterializedItem = {
          src: source.versionId,
          in: inFrames,
          len: durationFrames,
          rec: startFrame,
          gainDb: baseDb,
          symbolId: sym.id,
          manifestRef,
        };
        ensureTrack(tracks, "A2").items.push(item);
        musicEntries.push({ item, srcFps: source.fps || fps });
        nativeCount++;
      } else {
        const { srcKey, source } = await bakeSymbol(sym);
        const item: MaterializedItem = {
          src: srcKey,
          in: 0,
          len: durationFrames,
          rec: startFrame,
          gainDb: baseDb,
          baked: true,
          symbolId: sym.id,
          manifestRef,
        };
        ensureTrack(tracks, "A2").items.push(item);
        musicEntries.push({ item, srcFps: source.fps || fps });
        bakedCount++;
      }
      continue;
    }

    // 5. SFX (strictly A3..A9, NEVER A2)
    if (sym.kind === "sfx") {
      const lane = allocateLane<SfxTrackId>(
        isSfxTrack(sym.track) ? sym.track : "A3",
        SFX_TRACKS,
        sfxOccupied,
        startFrame,
        endFrame,
      );
      const gainDb = typeof sym.gainDb === "number" && Number.isFinite(sym.gainDb) ? sym.gainDb : SFX_DB;
      if (sym.src && !sym.requiresBake) {
        const source = resolveLibrarySource(sym.src, sym, { width, height, fps }, opts);
        sources[source.versionId] = source;
        usedSourceKeys.add(source.versionId);
        const inFrames = Math.max(0, Math.round((sym.inSec ?? 0) * source.fps));
        const item: MaterializedItem = {
          src: source.versionId,
          in: inFrames,
          len: durationFrames,
          rec: startFrame,
          gainDb,
          symbolId: sym.id,
          manifestRef,
        };
        ensureTrack(tracks, lane).items.push(item);
        nativeCount++;
      } else {
        const { srcKey } = await bakeSymbol(sym);
        const item: MaterializedItem = {
          src: srcKey,
          in: 0,
          len: durationFrames,
          rec: startFrame,
          gainDb,
          baked: true,
          symbolId: sym.id,
          manifestRef,
        };
        ensureTrack(tracks, lane).items.push(item);
        bakedCount++;
      }
    }
  }

  // Preserve existing A1 voice items when manifest declared no voice symbol of its own
  if (!hasVoiceSymbol && opts?.existingTimeline?.tracks.A1?.items.length) {
    for (const existingItem of opts.existingTimeline.tracks.A1.items) {
      const src = opts.existingTimeline.sources[existingItem.src];
      if (src) sources[existingItem.src] = { ...src };
      ensureTrack(tracks, "A1").items.push({ ...existingItem });
    }
  }

  for (const track of Object.values(tracks)) {
    if (track) track.items.sort((a, b) => a.rec - b.rec);
  }

  const timeline: Timeline = {
    name: opts?.existingTimeline?.name ?? (path.basename(manifest.recipeRef || "") || `Materialized ${variant}`),
    fps,
    width,
    height,
    sources,
    tracks: tracks as Timeline["tracks"],
    markers: (manifest.markers ?? []).map((m) => ({
      rec: Math.max(0, Math.round(m.frame)),
      name: m.label,
      color: m.color ?? "#3b82f6",
      note: "",
    })),
  };

  // Apply dynamic music-bed ducking keyframes on A2 whenever A1 speech spans exist
  if (musicEntries.length > 0) {
    const spans = speechSpansOf(timeline);
    if (spans.length > 0) {
      for (const { item, srcFps } of musicEntries) {
        const params = resolveDuckParams({ baseDb: item.gainDb ?? BED_BASE_DB });
        const keys = duckKeyframes(spans, item, fps, srcFps, params);
        if (keys.length > 0) {
          item.keys = { ...(item.keys ?? {}), gain_db: keys };
        }
      }
    }
  }

  const durationFrames = cutEnd(timeline);
  return { timeline, durationFrames, bakedCount, nativeCount, warnings };
}

/** Returns the current materialization status for `(editId, variant)`. */
export function getMaterializeStatus(editId: string, variant: string): MaterializeStatus {
  const editorHref = `/editor/${editId}/${variant}`;
  const draft = readDraft(editId, variant);
  if (draft && !isSymbolicUnmaterialized(draft.symbolic)) {
    return { status: "ready", editId, variant, editorHref };
  }

  const row = libraryDb()
    .prepare("SELECT id, state, error FROM edit_jobs WHERE version_id = ? AND kind = 'materialize' ORDER BY id DESC LIMIT 1")
    .get(`${editId}:${variant}`) as { id: number; state: string; error: string | null } | undefined;

  if (row) {
    if (row.state === "queued" || row.state === "running") {
      return {
        status: "running",
        jobId: row.id,
        progress: row.state === "running" ? "Splitting tracks and verifying parity…" : "Queued to split tracks…",
        editId,
        variant,
        editorHref,
      };
    }
    if (row.state === "failed") {
      if (row.error === "Stopped") {
        return { status: "unmaterialized", editId, variant, editorHref };
      }
      return {
        status: "failed",
        jobId: row.id,
        error: row.error || "Materialization failed",
        editId,
        variant,
        editorHref,
      };
    }
    if (row.state === "needs_key") {
      return {
        status: "failed",
        jobId: row.id,
        error: row.error || "Materialization requires setup",
        editId,
        variant,
        editorHref,
      };
    }
  }

  if (draft?.symbolic?.materializing) {
    return { status: "running", editId, variant, editorHref };
  }
  return { status: "unmaterialized", editId, variant, editorHref };
}

/**
 * Idempotently enqueues a Pass-2 `materialize` job for `(edit, variant)`.
 * - Returns `{ status: "ready", ... }` immediately if the draft is already materialized.
 * - Returns `{ status: "running", jobId, ... }` without creating a duplicate job if one is already queued/running.
 * - Otherwise marks `draft.symbolic.materializing = true` and enqueues the `materialize` step in `edit_jobs`.
 */
export async function enqueueMaterialize(
  edit: EditMeta,
  variant: string,
  actor: string,
): Promise<MaterializeEnqueueResult | null> {
  const draft = readDraft(edit.id, variant);
  if (!draft) return null;
  const editorHref = `/editor/${edit.id}/${variant}`;
  if (!isSymbolicUnmaterialized(draft.symbolic)) {
    return { status: "ready", editId: edit.id, variant, editorHref };
  }

  const db = libraryDb();
  const versionId = `${edit.id}:${variant}`;
  const existing = db
    .prepare("SELECT id, state FROM edit_jobs WHERE version_id = ? AND kind = 'materialize' ORDER BY id DESC LIMIT 1")
    .get(versionId) as { id: number; state: string } | undefined;

  if (existing && (existing.state === "queued" || existing.state === "running")) {
    return { status: "running", jobId: existing.id, editId: edit.id, variant, editorHref };
  }

  await markDraft(edit.id, variant, {
    ...draft,
    symbolic: { ...draft.symbolic!, materializing: true },
  });
  enqueueJob(db, edit.workspaceId, versionId, "materialize", actor, true, "edit_jobs");

  const row = db
    .prepare("SELECT id FROM edit_jobs WHERE version_id = ? AND kind = 'materialize' ORDER BY id DESC LIMIT 1")
    .get(versionId) as { id: number } | undefined;
  return {
    status: "running",
    jobId: row?.id ?? 0,
    editId: edit.id,
    variant,
    editorHref,
  };
}

function announceMaterialize(actor: string | null | undefined, owner: string): void {
  const people = new Set<string>();
  if (actor) people.add(actor);
  if (owner) people.add(owner);
  for (const who of people) {
    announce(who, "editor");
    announce(who, "review");
  }
}

async function clearMaterializingFlag(editId: string, variant: string): Promise<void> {
  const cur = readDraft(editId, variant);
  if (cur?.symbolic && !cur.symbolic.materialized && cur.symbolic.materializing) {
    await markDraft(editId, variant, {
      ...cur,
      symbolic: { ...cur.symbolic, materializing: false },
    });
  }
  const rev = readStep(editId, "review")?.[variant];
  if (rev) {
    try {
      const { readMetaSync, setVersion } = await import("../review");
      const meta = readMetaSync(rev.assetId);
      const ver = meta?.versions.find((x) => x.n === rev.n);
      if (ver?.symbolic && !ver.symbolic.materialized && ver.symbolic.materializing) {
        await setVersion(rev.assetId, rev.n, {
          symbolic: { ...ver.symbolic, materializing: false },
        });
      }
    } catch {
      /* best-effort Review flag cleanup */
    }
  }
}

export const MATERIALIZE_PARITY_LIMITS = {
  maxFrameDrift: 1,
  maxLufsDrift: 1.5,
} as const;

export type MaterializeParityResult =
  | { ok: true; masterLufs?: number | null; materializedLufs?: number | null }
  | { ok: false; error: string };

/**
 * Parity Verification Gate for Pass-2 materialization:
 * - Rejects total duration drift > 1 frame from `expectedFrames`.
 * - When both closed master and a rendered/baked full-duration materialized audio file are present (or a custom
 *   `measureLufs` callback is supplied), rejects loudness drift > 1.5 LUFS.
 */
export async function verifyMaterializeParity(opts: {
  expectedFrames: number;
  actualFrames: number;
  masterPath?: string;
  materializedAudioPath?: string;
  measureLufs?: (filePath: string) => Promise<number | null>;
  signal?: AbortSignal;
}): Promise<MaterializeParityResult> {
  if (opts.expectedFrames > 0 && Math.abs(opts.actualFrames - opts.expectedFrames) > MATERIALIZE_PARITY_LIMITS.maxFrameDrift) {
    return {
      ok: false,
      error: `Materialization parity check failed: expected ${opts.expectedFrames} frames (±${MATERIALIZE_PARITY_LIMITS.maxFrameDrift}), got ${opts.actualFrames}`,
    };
  }

  const master = opts.masterPath;
  const matAudio = opts.materializedAudioPath;
  if (master && matAudio && (opts.measureLufs || (existsSync(master) && existsSync(matAudio)))) {
    const measure =
      opts.measureLufs ??
      (async (filePath: string) => {
        const qc = await analyzeAudioQc(filePath, { signal: opts.signal });
        return qc.integratedLufs;
      });
    const [masterLufs, materializedLufs] = await Promise.all([measure(master), measure(matAudio)]);
    if (
      typeof masterLufs === "number" &&
      Number.isFinite(masterLufs) &&
      typeof materializedLufs === "number" &&
      Number.isFinite(materializedLufs) &&
      Math.abs(materializedLufs - masterLufs) > MATERIALIZE_PARITY_LIMITS.maxLufsDrift
    ) {
      return {
        ok: false,
        error: `Materialization audio loudness parity check failed: master ${masterLufs.toFixed(1)} LUFS vs materialized ${materializedLufs.toFixed(1)} LUFS (max ±${MATERIALIZE_PARITY_LIMITS.maxLufsDrift} LUFS)`,
      };
    }
    return { ok: true, masterLufs, materializedLufs };
  }

  return { ok: true };
}

function findFullDurationBakedAudioPath(editId: string, timeline: Timeline, expectedFrames: number): string | undefined {
  const a1Items = timeline.tracks.A1?.items ?? [];
  const otherAudioCount = (["A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9"] as const).reduce(
    (sum, tr) => sum + (timeline.tracks[tr]?.items.length ?? 0),
    0,
  );
  if (a1Items.length !== 1 || otherAudioCount > 0) return undefined;
  const sole = a1Items[0]!;
  if (expectedFrames > 0 && Math.abs(sole.len - expectedFrames) > MATERIALIZE_PARITY_LIMITS.maxFrameDrift) return undefined;
  const rel = timeline.sources[sole.src]?.file;
  if (!rel || !rel.startsWith("baked/") || !rel.endsWith(".wav")) return undefined;
  const abs = path.join(editDir(editId), rel);
  return existsSync(abs) ? abs : undefined;
}

/**
 * Pass-2 worker step (`kind: "materialize"`):
 * Decomposes the draft's `ClosedManifest` into a full editable timeline, enforces the ±1 frame and ±1.5 LUFS parity gate,
 * atomically saves the materialized draft with `symbolic.materialized = true`, and updates any linked Review version.
 */
export async function materializeStep(editId: string, variant: string, ctx: StepContext): Promise<void> {
  const draft = readDraft(editId, variant);
  if (!draft) throw new Error(`Draft ${variant} not found`);

  const actor = ctx.job.actor || ctx.edit.createdBy;
  if (!isSymbolicUnmaterialized(draft.symbolic)) {
    if (draft.symbolic?.materializing) {
      await markDraft(editId, variant, { ...draft, symbolic: { ...draft.symbolic, materializing: false } });
    }
    return;
  }

  const manifest = resolveManifestForDraft(editId, variant, draft);
  if (!manifest) {
    await clearMaterializingFlag(editId, variant);
    announceMaterialize(actor, ctx.edit.createdBy);
    const err = new Error("No closed manifest available to materialize") as Error & { terminal?: boolean };
    err.terminal = true;
    throw err;
  }

  if (!draft.symbolic?.materializing) {
    await markDraft(editId, variant, {
      ...draft,
      symbolic: { ...draft.symbolic!, materializing: true },
    });
  }

  try {
    const result = await decomposeManifestToTimeline(manifest, {
      editId,
      variant,
      existingTimeline: draft.timeline,
      framingMode: ctx.edit.policy?.framingMode ?? "fill",
      manifestRef: draft.symbolic?.manifestRef,
      signal: ctx.signal,
    });

    if (ctx.signal.aborted) {
      await clearMaterializingFlag(editId, variant);
      return;
    }

    // Parity Verification Gate: reject drift > 1 frame or > 1.5 LUFS (when master & baked audio exist)
    const parity = await verifyMaterializeParity({
      expectedFrames: manifest.durationFrames,
      actualFrames: result.durationFrames,
      masterPath: manifest.masterPath,
      materializedAudioPath: findFullDurationBakedAudioPath(editId, result.timeline, manifest.durationFrames),
      signal: ctx.signal,
    });
    if (!parity.ok) {
      const err = new Error(parity.error) as Error & { terminal?: boolean };
      err.terminal = true;
      throw err;
    }

    const latest = readDraft(editId, variant) ?? draft;
    const nextSymbolic: SymbolicMeta = {
      generator: latest.symbolic?.generator ?? manifest.generator,
      materialized: true,
      manifestRef: latest.symbolic?.manifestRef ?? `drafts/${variant}.manifest.json`,
      editId,
      variant,
      materializing: false,
    };
    const summaryNote = `Materialized from ${nextSymbolic.generator} (${result.nativeCount} native, ${result.bakedCount} baked)`;
    const notes = [...latest.notes, summaryNote, ...result.warnings];

    await saveDraft(editId, variant, {
      ...latest,
      timeline: result.timeline,
      notes,
      symbolic: nextSymbolic,
    });

    const rev = readStep(editId, "review")?.[variant];
    if (rev) {
      await saveFiled(editId, rev.assetId, rev.n, {
        variant,
        timeline: result.timeline,
        notes,
      });
      const words = wordsFor(result.timeline);
      const view = {
        ...draftView(result.timeline, words),
        symbolic: nextSymbolic,
      };
      await fileTimelineView(rev.assetId, rev.n, `${variant}-${rev.n}.view.json`, view);
    }

    announceMaterialize(actor, ctx.edit.createdBy);
  } catch (err) {
    await clearMaterializingFlag(editId, variant);
    announceMaterialize(actor, ctx.edit.createdBy);
    throw err;
  }
}
