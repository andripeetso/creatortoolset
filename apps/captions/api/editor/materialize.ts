import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  isSymbolicUnmaterialized,
  type ClosedManifest,
  type ClosedSymbol,
  type SymbolicMeta,
} from "../../contracts/closed-manifest";
import {
  defaultTrackName,
  trackIdsOf,
  type AnyTrackId,
  type Item,
  type Key,
  type KeyProp,
  type Timeline,
  type TimelineSource,
  type Track,
} from "../../contracts/editor";
import type { FramingMode } from "../../contracts/editor-policy";
import { announce } from "../lib/sync";
import { libraryDb } from "../library/db";
import { enqueueJob } from "../library/jobs";
import { probe, type ProbeSummary } from "../library/media/probe";
import { runMediaTool } from "../library/media/run";
import { fileTimelineView, sourcePath as reviewSourcePath } from "../review";
import { renderAudioMixdown } from "./audio-bus";
import { analyzeAudioQc } from "./audio-qc";
import { BED_BASE_DB, cutEnd, duckKeyframes, resolveDuckParams, speechSpansOf } from "./bed";
import { withVersionLock } from "./cards/routes";
import { draftView } from "./edits";
import type { StepContext } from "./engine";
import { frameForMode } from "./framing";
import { safeEditFile } from "./media";
import { renderChunkedSfxMix } from "./plan-render";
import { localFiles } from "./preview";
import { reviseReqPath, wordsFor } from "./revise";
import { SFX_DB, SFX_TRACKS, type SfxTrackId } from "./sfx";
import {
  DRAFT,
  draftRev,
  editDir,
  markDraft,
  readDraft,
  readEdit,
  readStep,
  saveDraft,
  saveFiled,
  VersionConflictError,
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
  rev?: number | string;
  w?: number;
  h?: number;
  dur?: number;
  fps?: number;
}

async function fileContentRev(absPath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(absPath)) {
    hash.update(chunk);
  }
  return hash.digest("hex").slice(0, 12);
}

/**
 * Splices an opaque flattened `baked_plate` span onto `V1`, trimming or splitting any underlying
 * `V1` clips around `[plate.rec, plate.rec + plate.len)` so opaque master slices are never
 * placed onto `V2..V9` over `V1`.
 */
function splicePlateIntoV1(
  v1Items: MaterializedItem[],
  plate: MaterializedItem,
  sources: Record<string, TimelineSource>,
  fps: number,
): MaterializedItem[] {
  const pStart = plate.rec;
  const pEnd = plate.rec + plate.len;
  const next: MaterializedItem[] = [];
  for (const it of v1Items) {
    const iStart = it.rec;
    const iEnd = it.rec + it.len;
    if (iEnd <= pStart || iStart >= pEnd) {
      next.push(it);
      continue;
    }
    const srcFps = sources[it.src]?.fps || fps;
    const spd = typeof it.speed === "number" && Number.isFinite(it.speed) && it.speed > 0 ? it.speed : 1;
    const rate = (srcFps / fps) * spd;
    if (iStart < pStart) {
      next.push({ ...it, len: pStart - iStart });
    }
    if (iEnd > pEnd) {
      const delta = pEnd - iStart;
      next.push({ ...it, rec: pEnd, len: iEnd - pEnd, in: Math.max(0, Math.round(it.in + delta * rate)) });
    }
  }
  next.push(plate);
  next.sort((a, b) => a.rec - b.rec);
  return next;
}

export interface DecomposeManifestOptions {
  editId?: string;
  variant?: string;
  workspaceId?: string;
  existingTimeline?: Timeline;
  framingMode?: FramingMode;
  manifestRef?: string;
  signal?: AbortSignal;
  /** Optional callback tracking newly written baked files so callers can clean them up on abort/failure. */
  onCreatedFile?: (absPath: string) => void;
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

  const workspaceId = opts?.workspaceId ?? (opts?.editId ? readEdit(opts.editId)?.workspaceId : undefined);
  if (workspaceId) {
    try {
      const row = libraryDb()
        .prepare(
          `SELECT a.title, v.probe
           FROM asset_versions v
           JOIN assets a ON a.id = v.asset_id
           JOIN libraries l ON l.id = a.library_id
           WHERE v.id = ? AND l.workspace_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`,
        )
        .get(srcId, workspaceId) as { title: string; probe: string | null } | undefined;
      if (row?.probe) {
        return sourceOf(srcId, row.title, JSON.parse(row.probe) as ProbeSummary);
      }
    } catch {
      /* library db may be unavailable in pure unit tests */
    }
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
 * to `draft.symbolic.manifestRef` confined strictly to `editDir(editId)`.
 */
export function resolveManifestForDraft(
  editId: string,
  variant: string,
  draft: Pick<DraftFile, "symbolic"> | null = readDraft(editId, variant),
): ClosedManifest | null {
  if (!DRAFT.test(variant)) return null;
  const direct = readClosedManifest(draftManifestPath(editId, variant));
  if (direct) return direct;
  const ref = draft?.symbolic?.manifestRef;
  if (!ref || path.isAbsolute(ref)) return null;
  const rootDir = editDir(editId);
  const candidate = path.resolve(rootDir, ref);
  const rel = path.relative(rootDir, candidate);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return readClosedManifest(candidate);
  }
  return null;
}

/**
 * Resolves a closed manifest's master video file path on disk:
 * 1. Exact path if it already exists (e.g. absolute path in unit tests),
 * 2. Relative path confined to `editDir(editId)` (e.g. `previews/v1.mp4` before filing),
 * 3. Filed Review version's source video (`review/<assetId>/v<n>/source`) after `fileInReview` moves `previews/v1.mp4`.
 */
export function resolveClosedMasterPath(
  editId: string | undefined,
  variant: string,
  masterPath?: string,
): string | undefined {
  if (masterPath && existsSync(masterPath)) return masterPath;
  if (editId && masterPath && !path.isAbsolute(masterPath)) {
    try {
      const abs = safeEditFile(editId, masterPath);
      if (existsSync(abs)) return abs;
    } catch {
      /* ignore unsafe path */
    }
  }
  if (editId) {
    const rev = readStep(editId, "review")?.[variant];
    if (rev) {
      const revSrc = reviewSourcePath(rev.assetId, rev.n);
      if (existsSync(revSrc)) return revSrc;
    }
  }
  return masterPath;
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
  const resolvedMasterPath = resolveClosedMasterPath(opts?.editId, variant, manifest.masterPath);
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
  const usedBakedPaths = new Set<string>();
  const createdBakedFiles = new Set<string>();
  const bakedPrefix = `baked/${variant}/`;

  const claimSourceKey = (base: string): string => {
    let key = base;
    let i = 2;
    while (usedSourceKeys.has(key) || key in sources) {
      key = `${base}-${i++}`;
    }
    usedSourceKeys.add(key);
    return key;
  };

  const claimBakedRel = (baseStem: string, ext: string): string => {
    const normalizedExt = ext.startsWith(".") ? ext : `.${ext}`;
    const cleanBase = safeFileStem(baseStem);
    let rel = `${bakedPrefix}${cleanBase}${normalizedExt}`;
    let i = 2;
    while (usedBakedPaths.has(rel)) {
      rel = `${bakedPrefix}${cleanBase}-${i++}${normalizedExt}`;
    }
    usedBakedPaths.add(rel);
    return rel;
  };

  const bakeSymbol = async (
    sym: ClosedSymbol,
    startFrame: number,
    durationFrames: number,
  ): Promise<{ srcKey: string; source: TimelineSource; inFrames: number; durationFrames: number }> => {
    const isAudio = AUDIO_KINDS.has(sym.kind);
    const stem = safeFileStem(sym.id);
    const srcKey = claimSourceKey(`baked-${stem}`);

    if (opts?.bakeClip) {
      const baked = await opts.bakeClip(sym, manifest);
      let rev = baked.rev;
      if (rev === undefined && opts.editId && baked.file) {
        try {
          const abs = safeEditFile(opts.editId, baked.file);
          if (existsSync(abs) && statSync(abs).size > 0) rev = await fileContentRev(abs);
        } catch {
          /* ignore non-local virtual test path */
        }
      }
      const source: TimelineSource = {
        versionId: srcKey,
        name: sym.label || sym.id,
        fps: baked.fps ?? fps,
        tc: 0,
        dur: baked.dur ?? Math.max(1, durationFrames),
        w: isAudio ? 0 : (baked.w ?? width),
        h: isAudio ? 0 : (baked.h ?? height),
        file: baked.file,
        ...(baked.alpha ? { alpha: true } : {}),
        ...(rev !== undefined ? { rev } : {}),
      };
      sources[srcKey] = source;
      return { srcKey, source, inFrames: 0, durationFrames };
    }

    // Reuse pre-baked edit-relative layer asset (e.g. VP9+alpha WebM emitted by render_sandbox or animator)
    // Copy into baked/<variant>/<safeName> so both Web NLE and Mac Native Editor serve it via GET /:id/baked/:variant/:file
    if (opts?.editId && typeof sym.bakedAssetRef === "string" && sym.bakedAssetRef.trim()) {
      const rel = sym.bakedAssetRef.trim();
      let abs: string | null = null;
      try {
        const candidate = safeEditFile(opts.editId, rel);
        if (existsSync(candidate) && statSync(candidate).size > 0) abs = candidate;
      } catch {
        /* ignore unsafe path and fall through to master slice */
      }
      if (abs) {
        const normRel = rel.replace(/\\/g, "/").replace(/^\.\//, "");
        let targetRel: string;
        let targetAbs: string;
        if (
          normRel.startsWith(bakedPrefix) &&
          !normRel.slice(bakedPrefix.length).includes("/") &&
          /^[a-zA-Z0-9._-]+\.(mp4|webm|wav)$/.test(normRel.slice(bakedPrefix.length))
        ) {
          usedBakedPaths.add(normRel);
          targetRel = normRel;
          targetAbs = abs;
        } else {
          const rawExt = path.extname(normRel).toLowerCase();
          const ext =
            rawExt === ".webm" || rawExt === ".mp4" || rawExt === ".wav"
              ? rawExt
              : isAudio
                ? ".wav"
                : ".mp4";
          targetRel = claimBakedRel(srcKey.replace(/^baked-/, "") || stem, ext);
          targetAbs = path.join(editDir(opts.editId), targetRel);
          await mkdir(path.dirname(targetAbs), { recursive: true });
          await copyFile(abs, targetAbs);
          createdBakedFiles.add(targetAbs);
          opts.onCreatedFile?.(targetAbs);
        }

        const probed = await probe(targetAbs).catch(() => null);
        const probedFps = probed?.fps && Number.isFinite(probed.fps) && probed.fps > 0 ? probed.fps : fps;
        const probedW = isAudio ? 0 : (probed?.width && probed.width > 0 ? probed.width : width);
        const probedH = isAudio ? 0 : (probed?.height && probed.height > 0 ? probed.height : height);
        const rawInFrames =
          typeof sym.inSec === "number" && Number.isFinite(sym.inSec) && sym.inSec > 0
            ? Math.max(0, Math.round(sym.inSec * probedFps))
            : 0;
        const probedDur =
          probed?.duration && Number.isFinite(probed.duration) && probed.duration > 0
            ? Math.max(1, Math.round(probed.duration * probedFps))
            : Math.max(1, Math.round((durationFrames * probedFps) / fps));
        const inFrames = Math.min(rawInFrames, Math.max(0, probedDur - 1));
        const availableSourceFrames = Math.max(1, probedDur - inFrames);
        const maxTimelineFrames = Math.max(1, Math.floor((availableSourceFrames * fps) / probedFps));
        const effectiveLen = Math.min(durationFrames, maxTimelineFrames);
        if (inFrames !== rawInFrames || effectiveLen < durationFrames) {
          warnings.push(
            `Clamped baked layer "${sym.label || sym.id}" to probed asset duration (${probedDur} source frames @ ${probedFps}fps)`,
          );
        }
        const isWebmAlpha = !isAudio && targetRel.toLowerCase().endsWith(".webm");
        const source: TimelineSource = {
          versionId: srcKey,
          name: sym.label || sym.id,
          fps: probedFps,
          tc: 0,
          dur: probedDur,
          w: probedW,
          h: probedH,
          file: targetRel,
          ...(isWebmAlpha ? { alpha: true } : {}),
          rev: await fileContentRev(targetAbs),
        };
        sources[srcKey] = source;
        return { srcKey, source, inFrames, durationFrames: effectiveLen };
      }
    }

    if (!opts?.editId || !resolvedMasterPath || !existsSync(resolvedMasterPath)) {
      const err = new Error(
        `Materialization failed: closed master file is missing (${resolvedMasterPath ?? "none"}) — cannot bake symbol ${sym.id}`,
      ) as Error & { terminal?: boolean };
      err.terminal = true;
      throw err;
    }

    const sliceExt = isAudio ? "wav" : "mp4";
    const sliceRel = claimBakedRel(srcKey.replace(/^baked-/, "") || stem, sliceExt);
    const absOut = path.join(editDir(opts.editId), sliceRel);
    await mkdir(path.dirname(absOut), { recursive: true });
    createdBakedFiles.add(absOut);
    opts.onCreatedFile?.(absOut);
    let sliced = false;
    try {
      sliced = await runFfmpegSlice(
        resolvedMasterPath,
        absOut,
        startFrame / fps,
        durationFrames / fps,
        isAudio,
        opts.signal,
      );
    } catch {
      sliced = false;
    }
    if (!sliced || !existsSync(absOut) || statSync(absOut).size === 0) {
      await rm(absOut, { force: true }).catch(() => {});
      const err = new Error(
        `Materialization failed: could not slice ${sym.id} from master (${resolvedMasterPath})`,
      ) as Error & { terminal?: boolean };
      err.terminal = true;
      throw err;
    }

    const source: TimelineSource = {
      versionId: srcKey,
      name: sym.label || sym.id,
      fps,
      tc: 0,
      dur: Math.max(1, durationFrames),
      w: isAudio ? 0 : width,
      h: isAudio ? 0 : height,
      file: sliceRel,
      rev: await fileContentRev(absOut),
    };
    sources[srcKey] = source;
    return { srcKey, source, inFrames: 0, durationFrames };
  };

  const tryExistingCardFile = async (
    sym: ClosedSymbol,
    durationFrames: number,
  ): Promise<{ srcKey: string; source: TimelineSource } | null> => {
    if (!opts?.editId || typeof sym.meta?.cardId !== "string") return null;
    const cardId = sym.meta.cardId.trim();
    if (!cardId || !/^[a-zA-Z0-9_-]+$/.test(cardId)) return null;
    for (const ext of ["webm", "mp4"] as const) {
      const rel = `cards/${variant}/${cardId}.${ext}`;
      const abs = path.join(editDir(opts.editId), rel);
      if (existsSync(abs) && statSync(abs).size > 0) {
        const srcKey = `card-${cardId}`;
        if (!sources[srcKey]) {
          sources[srcKey] = {
            versionId: srcKey,
            name: sym.label || cardId,
            fps,
            tc: 0,
            dur: Math.max(1, durationFrames),
            w: width,
            h: height,
            file: rel,
            ...(ext === "webm" ? { alpha: true } : {}),
            rev: await fileContentRev(abs),
          };
          usedSourceKeys.add(srcKey);
        }
        return { srcKey, source: sources[srcKey]! };
      }
    }
    return null;
  };

  const manifestDur = Math.max(1, Math.round(manifest.durationFrames));
  const sortedSymbols = [...manifest.symbols].sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  const musicEntries: Array<{ item: MaterializedItem; srcFps: number }> = [];
  const opaqueV1Plates: MaterializedItem[] = [];
  let hasVoiceSymbol = false;

  try {
    for (const sym of sortedSymbols) {
      if (opts?.signal?.aborted) break;
      const rawStart = Math.max(0, Math.round(sym.startFrame));
      if (rawStart >= manifestDur) {
        warnings.push(`Skipped out-of-range symbol ${sym.id} starting at frame ${rawStart} (>= ${manifestDur})`);
        continue;
      }
      const startFrame = rawStart;
      const rawEnd = startFrame + Math.max(1, Math.round(sym.durationFrames));
      const endFrame = Math.min(manifestDur, rawEnd);
      const durationFrames = Math.max(1, endFrame - startFrame);
      if (rawEnd > manifestDur) {
        warnings.push(`Clamped symbol ${sym.id} end frame from ${rawEnd} to ${manifestDur}`);
      }

      // 1. Primary video base layer (V1): scene / cut
      if (sym.kind === "scene" || sym.kind === "cut") {
        if (sym.src && !sym.requiresBake) {
          const source = resolveLibrarySource(sym.src, sym, { width, height, fps }, opts);
          sources[source.versionId] = source;
          usedSourceKeys.add(source.versionId);
          const inFrames = Math.max(0, Math.round((sym.inSec ?? 0) * source.fps));
          const framing = frameForMode(source, width, height, framingMode);
          const metaFraming: Partial<Pick<Item, "zoom" | "pan" | "tilt" | "focus" | "frame">> = {};
          if (sym.meta) {
            if (typeof sym.meta.zoom === "number" && Number.isFinite(sym.meta.zoom) && sym.meta.zoom > 0) {
              metaFraming.zoom = Math.min(20, sym.meta.zoom);
            }
            if (typeof sym.meta.pan === "number" && Number.isFinite(sym.meta.pan)) {
              metaFraming.pan = sym.meta.pan;
            }
            if (typeof sym.meta.tilt === "number" && Number.isFinite(sym.meta.tilt)) {
              metaFraming.tilt = sym.meta.tilt;
            }
            if (sym.meta.focus && typeof sym.meta.focus === "object" && !Array.isArray(sym.meta.focus)) {
              const fx = (sym.meta.focus as Record<string, unknown>).x;
              const fy = (sym.meta.focus as Record<string, unknown>).y;
              if (typeof fx === "number" && Number.isFinite(fx) && typeof fy === "number" && Number.isFinite(fy)) {
                metaFraming.focus = {
                  x: Math.max(0, Math.min(1, fx)),
                  y: Math.max(0, Math.min(1, fy)),
                };
              }
            }
            if (
              sym.meta.frame === "fill" ||
              sym.meta.frame === "fit" ||
              sym.meta.frame === "blur" ||
              sym.meta.frame === "inset" ||
              sym.meta.frame === "letterbox"
            ) {
              metaFraming.frame = sym.meta.frame;
            }
          }
          const item: MaterializedItem = {
            src: source.versionId,
            in: inFrames,
            len: durationFrames,
            rec: startFrame,
            ...framing,
            ...metaFraming,
            symbolId: sym.id,
            manifestRef,
          };
          ensureTrack(tracks, "V1").items.push(item);
          nativeCount++;
        } else {
          const { srcKey, inFrames, durationFrames: bakedLen } = await bakeSymbol(sym, startFrame, durationFrames);
          const item: MaterializedItem = {
            src: srcKey,
            in: inFrames,
            len: bakedLen,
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

      // 2. Video overlays (V2..V9 for true alpha / native B-roll; V1 baked_plate for opaque flattened slices)
      if (sym.kind === "broll" || sym.kind === "graphic" || sym.kind === "effect") {
        // Reuse pre-rendered alpha card webm on disk when graphic/effect declares a cardId
        const reusedCard =
          (sym.kind === "graphic" || sym.kind === "effect") && !sym.requiresBake
            ? await tryExistingCardFile(sym, durationFrames)
            : null;
        if (reusedCard && reusedCard.source.alpha) {
          const lane = allocateLane<OverlayVideoTrackId>(
            isOverlayVideoTrack(sym.track) ? sym.track : "V2",
            OVERLAY_VIDEO_TRACKS,
            videoOccupied,
            startFrame,
            endFrame,
          );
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
          const lane = allocateLane<OverlayVideoTrackId>(
            isOverlayVideoTrack(sym.track) ? sym.track : "V2",
            OVERLAY_VIDEO_TRACKS,
            videoOccupied,
            startFrame,
            endFrame,
          );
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

        // Bake fallback: true alpha overlays sit on V2..V9; opaque flattened master slices splice honestly onto V1 as baked_plate
        const { srcKey, source, inFrames, durationFrames: bakedLen } = await bakeSymbol(sym, startFrame, durationFrames);
        const bakedEnd = startFrame + bakedLen;
        const item: MaterializedItem = {
          src: srcKey,
          in: inFrames,
          len: bakedLen,
          rec: startFrame,
          baked: true,
          symbolId: sym.id,
          manifestRef,
        };
        if (source.alpha) {
          const lane = allocateLane<OverlayVideoTrackId>(
            isOverlayVideoTrack(sym.track) ? sym.track : "V2",
            OVERLAY_VIDEO_TRACKS,
            videoOccupied,
            startFrame,
            bakedEnd,
          );
          ensureTrack(tracks, lane).items.push(item);
        } else {
          source.name = `${sym.label || sym.id} (baked_plate)`;
          opaqueV1Plates.push(item);
          warnings.push(
            `Placed opaque baked layer "${sym.label || sym.id}" on V1 as baked_plate [${startFrame}..${bakedEnd}) (no alpha layer available)`,
          );
        }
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
          const { srcKey, inFrames, durationFrames: bakedLen } = await bakeSymbol(sym, startFrame, durationFrames);
          const item: MaterializedItem = {
            src: srcKey,
            in: inFrames,
            len: bakedLen,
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

      // 4. Music Bed (A2) — ducking keyframes applied after A1 speech spans are finalized (unless already preDucked in Pass 1)
      if (sym.kind === "music") {
        const baseDb = typeof sym.gainDb === "number" && Number.isFinite(sym.gainDb) ? sym.gainDb : BED_BASE_DB;
        const preDucked = sym.meta?.preDucked === true;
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
          if (!preDucked) musicEntries.push({ item, srcFps: source.fps || fps });
          nativeCount++;
        } else {
          const { srcKey, source, inFrames, durationFrames: bakedLen } = await bakeSymbol(sym, startFrame, durationFrames);
          const item: MaterializedItem = {
            src: srcKey,
            in: inFrames,
            len: bakedLen,
            rec: startFrame,
            gainDb: baseDb,
            baked: true,
            symbolId: sym.id,
            manifestRef,
          };
          ensureTrack(tracks, "A2").items.push(item);
          if (!preDucked) musicEntries.push({ item, srcFps: source.fps || fps });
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
          const { srcKey, inFrames, durationFrames: bakedLen } = await bakeSymbol(sym, startFrame, durationFrames);
          const item: MaterializedItem = {
            src: srcKey,
            in: inFrames,
            len: bakedLen,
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

    // Splice opaque flattened baked plates honestly onto V1 (never occluding V1 from V2..V9)
    if (opaqueV1Plates.length > 0) {
      opaqueV1Plates.sort((a, b) => a.rec - b.rec);
      const v1Track = ensureTrack(tracks, "V1");
      let items = v1Track.items as MaterializedItem[];
      for (const plate of opaqueV1Plates) {
        items = splicePlateIntoV1(items, plate, sources, fps);
      }
      v1Track.items = items;
    }

    // Preserve existing A1 voice items when manifest declared no voice symbol of its own
    if (!hasVoiceSymbol && opts?.existingTimeline?.tracks.A1?.items.length) {
      for (const existingItem of opts.existingTimeline.tracks.A1.items) {
        const src = opts.existingTimeline.sources[existingItem.src];
        if (src) sources[existingItem.src] = { ...src };
        ensureTrack(tracks, "A1").items.push({ ...existingItem });
      }
    }

    // If no audio tracks were populated at all but masterPath carries a real audio stream, bake it onto A1
    // so closed-first masters with audio never materialize silent and fail audio parity.
    const hasAnyAudioItems = Object.entries(tracks).some(
      ([tid, tr]) => tid.startsWith("A") && (tr?.items.length ?? 0) > 0,
    );
    if (!hasAnyAudioItems && resolvedMasterPath && existsSync(resolvedMasterPath) && opts?.editId && !opts?.signal?.aborted) {
      const probed = await probe(resolvedMasterPath).catch(() => null);
      if (probed?.acodec) {
        const masterAudioSym: ClosedSymbol = {
          id: "voice:master",
          kind: "voice",
          track: "A1",
          label: "Master Audio",
          startFrame: 0,
          durationFrames: manifestDur,
          requiresBake: true,
        };
        const { srcKey, durationFrames: bakedLen } = await bakeSymbol(masterAudioSym, 0, manifestDur);
        const item: MaterializedItem = {
          src: srcKey,
          in: 0,
          len: bakedLen,
          rec: 0,
          baked: true,
          symbolId: masterAudioSym.id,
          manifestRef,
        };
        ensureTrack(tracks, "A1").items.push(item);
        bakedCount++;
      }
    }
  } catch (err) {
    for (const absPath of createdBakedFiles) {
      await rm(absPath, { force: true }).catch(() => {});
    }
    throw err;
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
 * Idempotently and atomically enqueues a Pass-2 `materialize` job for `(edit, variant)`.
 * - Serializes concurrent callers via `withVersionLock` + a SQLite transaction so N simultaneous
 *   requests create at most 1 queued/running `materialize` row.
 * - Returns `{ status: "ready", ... }` immediately if the draft is already materialized.
 * - Returns `{ status: "running", jobId, ... }` without creating a duplicate job if one is already queued/running.
 * - Otherwise marks `draft.symbolic.materializing = true` (and linked Review version) and enqueues `materialize`.
 */
export async function enqueueMaterialize(
  edit: EditMeta,
  variant: string,
  actor: string,
): Promise<MaterializeEnqueueResult | null> {
  const versionId = `${edit.id}:${variant}`;
  return withVersionLock(versionId, async () => {
    const draft = readDraft(edit.id, variant);
    if (!draft) return null;
    const editorHref = `/editor/${edit.id}/${variant}`;
    if (!isSymbolicUnmaterialized(draft.symbolic)) {
      return { status: "ready", editId: edit.id, variant, editorHref };
    }

    const db = libraryDb();
    const preExisting = db
      .prepare("SELECT id, state FROM edit_jobs WHERE version_id = ? AND kind = 'materialize' ORDER BY id DESC LIMIT 1")
      .get(versionId) as { id: number; state: string } | undefined;
    if (preExisting && (preExisting.state === "queued" || preExisting.state === "running")) {
      return {
        status: "running",
        jobId: preExisting.id,
        editId: edit.id,
        variant,
        editorHref,
      };
    }

    const markedHere = !draft.symbolic!.materializing;
    if (markedHere) {
      await markDraft(edit.id, variant, {
        ...draft,
        symbolic: { ...draft.symbolic!, materializing: true },
      });
    }

    let jobId = 0;
    let inserted = false;
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = db
        .prepare("SELECT id, state FROM edit_jobs WHERE version_id = ? AND kind = 'materialize' ORDER BY id DESC LIMIT 1")
        .get(versionId) as { id: number; state: string } | undefined;

      if (existing && (existing.state === "queued" || existing.state === "running")) {
        jobId = existing.id;
        inserted = false;
      } else {
        enqueueJob(db, edit.workspaceId, versionId, "materialize", actor, true, "edit_jobs");
        const row = db
          .prepare("SELECT id FROM edit_jobs WHERE version_id = ? AND kind = 'materialize' ORDER BY id DESC LIMIT 1")
          .get(versionId) as { id: number } | undefined;
        jobId = row?.id ?? 0;
        inserted = true;
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      if (markedHere) {
        const cur = readDraft(edit.id, variant);
        if (cur?.symbolic && !cur.symbolic.materialized && cur.symbolic.materializing) {
          await markDraft(edit.id, variant, {
            ...cur,
            symbolic: { ...cur.symbolic, materializing: false },
          }).catch(() => {});
        }
      }
      throw err;
    }

    if (inserted) {
      await syncReviewMaterializingFlag(edit.id, variant, true);
    }

    return {
      status: "running",
      jobId,
      editId: edit.id,
      variant,
      editorHref,
    };
  });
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

export async function syncReviewMaterializingFlag(editId: string, variant: string, materializing: boolean): Promise<void> {
  const rev = readStep(editId, "review")?.[variant];
  if (!rev) return;
  try {
    const { readMetaSync, setVersion } = await import("../review");
    const meta = readMetaSync(rev.assetId);
    const ver = meta?.versions.find((x) => x.n === rev.n);
    if (ver?.symbolic && !ver.symbolic.materialized && Boolean(ver.symbolic.materializing) !== materializing) {
      await setVersion(rev.assetId, rev.n, {
        symbolic: { ...ver.symbolic, materializing },
      });
    }
  } catch {
    /* best-effort Review flag sync */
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
  await syncReviewMaterializingFlag(editId, variant, false);
}

export const MATERIALIZE_PARITY_LIMITS = {
  maxFrameDrift: 1,
  maxLufsDrift: 1.5,
} as const;

export type MaterializeParityResult =
  | {
      ok: true;
      masterLufs?: number | null;
      materializedLufs?: number | null;
      audioParity?: "verified" | "no_audio";
    }
  | { ok: false; error: string };

/** Resolves readable on-disk audio files only for sources referenced by active (unmuted, enabled) `A1..A9` items. */
async function resolveTimelineAudioFiles(
  timeline: Timeline,
  editId?: string,
  customResolve?: (srcKey: string, source: TimelineSource) => string | null,
): Promise<Record<string, string>> {
  const audioTracks = trackIdsOf(timeline.tracks, "A");
  const needed = new Set<string>();
  for (const tid of audioTracks) {
    const tr = timeline.tracks[tid];
    if (!tr || tr.mute) continue;
    for (const it of tr.items) {
      if (it.enabled === false) continue;
      if (timeline.sources[it.src]?.sound === false) continue;
      needed.add(it.src);
    }
  }
  const files: Record<string, string> = {};
  const libraryOnly: Record<string, TimelineSource> = {};

  for (const key of needed) {
    const src = timeline.sources[key];
    if (!src) continue;
    if (customResolve) {
      const resolved = customResolve(key, src);
      if (resolved && existsSync(resolved)) {
        files[key] = resolved;
        continue;
      }
    }
    if (src.file && editId) {
      try {
        const abs = safeEditFile(editId, src.file);
        if (existsSync(abs)) {
          files[key] = abs;
          continue;
        }
      } catch {
        /* ignore invalid path */
      }
    }
    if (!src.file && !src.local) {
      libraryOnly[key] = src;
    }
  }

  if (Object.keys(libraryOnly).length > 0) {
    try {
      const libFiles = await localFiles({ ...timeline, sources: libraryOnly }, editId, true);
      for (const [k, p] of Object.entries(libFiles)) {
        if (p && existsSync(p)) files[k] = p;
      }
    } catch {
      /* missing library files will surface as missing audio parity if master has audio */
    }
  }

  return files;
}

/**
 * Parity Verification Gate for Pass-2 materialization:
 * - Rejects total duration drift > 1 frame from `expectedFrames`.
 * - When `masterPath` exists (or custom `measureLufs` is supplied), verifies real audio loudness parity
 *   within ±1.5 LUFS by rendering an audio-only mixdown of all active materialized `A1..A9` tracks via
 *   `sfxMix` + `renderAudioMixdown` and comparing EBU R128 integrated LUFS against `masterPath`.
 * - Returns `{ ok: true, audioParity: "no_audio" }` explicitly when `masterPath` has no audio stream.
 * - Fails closed (`{ ok: false, error }`) if loudness measurement or mixdown fails.
 */
export async function verifyMaterializeParity(opts: {
  expectedFrames: number;
  actualFrames: number;
  masterPath?: string;
  materializedAudioPath?: string;
  timeline?: Timeline;
  editId?: string;
  resolveAudioFile?: (srcKey: string, source: TimelineSource) => string | null;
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
  if (!master) return { ok: true };

  // Custom measureLufs callback path (unit tests)
  if (opts.measureLufs && opts.materializedAudioPath) {
    const [masterLufs, materializedLufs] = await Promise.all([
      opts.measureLufs(master),
      opts.measureLufs(opts.materializedAudioPath),
    ]);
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
    return { ok: true, masterLufs, materializedLufs, audioParity: "verified" };
  }

  if (!existsSync(master)) return { ok: true };

  // Measure master QC and materialized audio mixdown+QC in parallel (masterQc is still checked first)
  let tempDir: string | null = null;
  try {
    const measureMaterialized = async (): Promise<
      | { kind: "ok"; qc: Awaited<ReturnType<typeof analyzeAudioQc>> }
      | { kind: "no_mix" }
      | { kind: "no_audio_provided" }
      | { kind: "mix_failed"; error: string }
    > => {
      let audioPathToMeasure: string | null =
        opts.materializedAudioPath && existsSync(opts.materializedAudioPath) ? opts.materializedAudioPath : null;

      if (!audioPathToMeasure && opts.timeline) {
        const audioTracks = trackIdsOf(opts.timeline.tracks, "A");
        const files = await resolveTimelineAudioFiles(opts.timeline, opts.editId, opts.resolveAudioFile);
        const fps = Number.isFinite(opts.timeline.fps) && opts.timeline.fps > 0 ? opts.timeline.fps : 25;
        const durationS = Math.max(opts.actualFrames, opts.expectedFrames, 1) / fps;
        tempDir = path.join(tmpdir(), `ct-mat-parity-${randomUUID()}`);
        await mkdir(tempDir, { recursive: true });
        const mix = await renderChunkedSfxMix(
          opts.timeline,
          files,
          1,
          "[0:a]",
          audioTracks,
          (it) => Boolean(files[it.src] && existsSync(files[it.src]!) && opts.timeline!.sources[it.src]?.sound !== false),
          { tempDir, durationS, signal: opts.signal },
        );
        if (!mix) return { kind: "no_mix" };
        const tempWav = path.join(tempDir, "parity-mix.wav");
        const mixed = await renderAudioMixdown({ durationS, mix, outWavPath: tempWav, signal: opts.signal });
        if (!mixed.ok) {
          return { kind: "mix_failed", error: mixed.error ?? "unknown error" };
        }
        audioPathToMeasure = tempWav;
      }

      if (!audioPathToMeasure) return { kind: "no_audio_provided" };
      const qc = await analyzeAudioQc(audioPathToMeasure, { signal: opts.signal });
      return { kind: "ok", qc };
    };

    const [masterQc, matResult] = await Promise.all([
      analyzeAudioQc(master, { signal: opts.signal }),
      measureMaterialized(),
    ]);

    if (masterQc.unchecked) {
      return {
        ok: false,
        error: `Materialization audio parity failed: could not analyze master (${masterQc.error ?? "unknown error"})`,
      };
    }
    if (masterQc.integratedLufs === null || masterQc.integratedLufs <= -60) {
      return { ok: true, masterLufs: masterQc.integratedLufs, audioParity: "no_audio" };
    }
    const masterLufs = masterQc.integratedLufs;

    if (matResult.kind === "no_mix") {
      return {
        ok: false,
        error: `Materialization audio loudness parity check failed: master has audio (${masterLufs.toFixed(1)} LUFS) but materialized timeline has no playable audio tracks`,
      };
    }
    if (matResult.kind === "mix_failed") {
      return {
        ok: false,
        error: `Materialization audio parity mixdown failed: ${matResult.error}`,
      };
    }
    if (matResult.kind === "no_audio_provided") {
      return {
        ok: false,
        error: `Materialization audio loudness parity check failed: master has audio (${masterLufs.toFixed(1)} LUFS) but no materialized audio was provided`,
      };
    }

    const matQc = matResult.qc;
    if (matQc.unchecked) {
      return {
        ok: false,
        error: `Materialization audio parity failed: could not analyze materialized audio (${matQc.error ?? "unknown error"})`,
      };
    }
    if (matQc.integratedLufs === null || matQc.integratedLufs <= -60) {
      return {
        ok: false,
        error: `Materialization audio loudness parity check failed: master is ${masterLufs.toFixed(1)} LUFS but materialized mix is silent`,
      };
    }
    const materializedLufs = matQc.integratedLufs;
    if (Math.abs(materializedLufs - masterLufs) > MATERIALIZE_PARITY_LIMITS.maxLufsDrift) {
      return {
        ok: false,
        error: `Materialization audio loudness parity check failed: master ${masterLufs.toFixed(1)} LUFS vs materialized ${materializedLufs.toFixed(1)} LUFS (max ±${MATERIALIZE_PARITY_LIMITS.maxLufsDrift} LUFS)`,
      };
    }
    return { ok: true, masterLufs, materializedLufs, audioParity: "verified" };
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Pass-2 worker step (`kind: "materialize"`):
 * Decomposes the draft's `ClosedManifest` into a full editable timeline, enforces the ±1 frame and ±1.5 LUFS parity gate,
 * atomically saves the materialized draft with `symbolic.materialized = true` (guarded by `expectedRev`), and updates any linked Review version.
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

  const startRev = draftRev(editId, variant);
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
    await syncReviewMaterializingFlag(editId, variant, true);
  }

  const createdBakedFiles = new Set<string>();
  const cleanupCreatedFiles = async () => {
    for (const absPath of createdBakedFiles) {
      await rm(absPath, { force: true }).catch(() => {});
    }
    createdBakedFiles.clear();
  };

  try {
    const result = await decomposeManifestToTimeline(manifest, {
      editId,
      variant,
      workspaceId: ctx.edit.workspaceId,
      existingTimeline: draft.timeline,
      framingMode: ctx.edit.policy?.framingMode ?? "fill",
      manifestRef: draft.symbolic?.manifestRef,
      signal: ctx.signal,
      onCreatedFile: (absPath) => createdBakedFiles.add(absPath),
    });

    if (ctx.signal.aborted) {
      await cleanupCreatedFiles();
      await clearMaterializingFlag(editId, variant);
      return;
    }

    // Parity Verification Gate: reject drift > 1 frame or > 1.5 LUFS (real A1..A9 audio mixdown vs masterPath)
    const parity = await verifyMaterializeParity({
      expectedFrames: manifest.durationFrames,
      actualFrames: result.durationFrames,
      masterPath: resolveClosedMasterPath(editId, variant, manifest.masterPath),
      timeline: result.timeline,
      editId,
      signal: ctx.signal,
    });
    if (!parity.ok) {
      const err = new Error(parity.error) as Error & { terminal?: boolean };
      err.terminal = true;
      throw err;
    }

    const committed = await withVersionLock(`${editId}:${variant}`, async () => {
      const latest = readDraft(editId, variant);
      if (
        ctx.signal.aborted ||
        !latest ||
        !isSymbolicUnmaterialized(latest.symbolic) ||
        latest.symbolic?.pendingRevision
      ) {
        await cleanupCreatedFiles();
        await clearMaterializingFlag(editId, variant);
        return false;
      }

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

      try {
        await saveDraft(
          editId,
          variant,
          {
            ...latest,
            timeline: result.timeline,
            notes,
            symbolic: nextSymbolic,
          },
          { expectedRev: startRev },
        );
      } catch (saveErr) {
        if (saveErr instanceof VersionConflictError) {
          const conflict = new Error(
            `Materialization aborted: draft ${variant} was modified concurrently (expected rev ${startRev}, found rev ${saveErr.currentRev})`,
          ) as Error & { terminal?: boolean };
          conflict.terminal = true;
          throw conflict;
        }
        throw saveErr;
      }
      await rm(reviseReqPath(editId, variant), { force: true }).catch(() => {});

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
      return true;
    });

    if (committed) {
      announceMaterialize(actor, ctx.edit.createdBy);
    }
  } catch (err) {
    await cleanupCreatedFiles();
    await clearMaterializingFlag(editId, variant);
    announceMaterialize(actor, ctx.edit.createdBy);
    throw err;
  }
}
