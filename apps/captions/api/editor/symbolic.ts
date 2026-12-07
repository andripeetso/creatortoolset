import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ClosedGenerator, ClosedManifest, ClosedSymbol, SymbolKind, SymbolicMeta } from "../../contracts/closed-manifest";
import type { EditPlan } from "../../contracts/edit-plan";
import { trackIdsOf, type Timeline } from "../../contracts/editor";
import type { TimelineItem, TimelineView } from "../../contracts/edit-timeline";
import { writeJsonAtomic } from "../lib/write-json";
import { runMediaTool } from "../library/media/run";
import { fileTimelineView, reviewVersionDir } from "../review";
import type { CardCue } from "./cards/state";
import { editDir } from "./store";

/**
 * Closed-first retrospective map pass, manifest persistence, and TimelineView projection.
 *
 * Closed generators render a finished master video first, then produce a lightweight
 * `ClosedManifest` describing scenes, graphics, effects, voice, music, and SFX cues.
 * Review loads the projected symbolic `TimelineView` immediately without forcing full
 * multi-track materialization up front.
 */

const NON_NATIVE_GENERATORS = new Set<ClosedGenerator>(["unified_canvas", "render_sandbox", "animator", "external_closed"]);
const SFX_LANES = ["A3", "A4", "A5", "A6", "A7", "A8", "A9"] as const;
const DEFAULT_SCENE_THRESHOLD = 0.32;
const DEFAULT_SCENE_TIMEOUT_MS = 15_000;
const SFX_CUE_DEFAULT_SEC = 0.5;

/** Path for a draft's symbolic manifest beside `drafts/<variant>.json`. */
export const draftManifestPath = (editId: string, variant: string): string =>
  path.join(editDir(editId), "drafts", `${variant}.manifest.json`);

/** Path for a Review version's self-contained symbolic manifest (`v<n>/manifest.json`). */
export const reviewManifestPath = (assetId: string, versionN: number): string =>
  path.join(reviewVersionDir(assetId, versionN), "manifest.json");

/** Synchronously reads and validates a `ClosedManifest` from disk; returns `null` when missing or invalid. */
export function readClosedManifest(filePath: string): ClosedManifest | null {
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ClosedManifest> | null;
    if (!raw || typeof raw !== "object" || raw.version !== 1 || !Array.isArray(raw.symbols)) return null;
    if (typeof raw.fps !== "number" || !Number.isFinite(raw.fps) || raw.fps <= 0) return null;
    if (typeof raw.durationFrames !== "number" || !Number.isFinite(raw.durationFrames) || raw.durationFrames < 0) return null;
    return raw as ClosedManifest;
  } catch {
    return null;
  }
}

/** Atomically writes a `ClosedManifest` to disk via `.tmp` + `rename`. */
export async function writeClosedManifest(filePath: string, manifest: ClosedManifest): Promise<void> {
  await writeJsonAtomic(filePath, manifest);
}

/**
 * Runs FFmpeg scene-change detection on `mp4Path` and returns sorted deduplicated boundary frame indices
 * `[0, ...cuts, durationFrames]`. Gracefully degrades to `[0, durationFrames]` when FFmpeg is unavailable,
 * times out, is aborted, or finds no cuts.
 */
export async function detectSceneBoundaries(
  mp4Path: string,
  fps: number,
  durationFrames: number,
  opts?: { threshold?: number; signal?: AbortSignal; timeoutMs?: number },
): Promise<number[]> {
  const total = Math.max(0, Math.round(durationFrames));
  const fallback = total > 0 ? [0, total] : [0];
  if (total <= 1 || !Number.isFinite(fps) || fps <= 0 || !mp4Path || opts?.signal?.aborted || !existsSync(mp4Path)) {
    return fallback;
  }
  const threshold =
    typeof opts?.threshold === "number" && Number.isFinite(opts.threshold) && opts.threshold > 0 && opts.threshold < 1
      ? opts.threshold
      : DEFAULT_SCENE_THRESHOLD;
  const timeoutMs =
    typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_SCENE_TIMEOUT_MS;

  try {
    const res = await runMediaTool(
      [
        "-hide_banner",
        "-i",
        mp4Path,
        "-vf",
        `select='gt(scene,${threshold})',showinfo`,
        "-f",
        "null",
        "-",
      ],
      { soon: true, timeoutMs, signal: opts?.signal, maxStderrBytes: 512_000 },
    );
    if (res.aborted || res.timedOut || res.code !== 0) return fallback;
    const cuts = new Set<number>();
    const re = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(res.stderr)) !== null) {
      const sec = Number(m[1]);
      if (!Number.isFinite(sec)) continue;
      const frame = Math.round(sec * fps);
      if (frame > 0 && frame < total) cuts.add(frame);
    }
    const sorted = [...cuts].sort((a, b) => a - b);
    return [0, ...sorted, total];
  } catch {
    return fallback;
  }
}

function trackSortKey(track: string): [number, number, string] {
  const m = /^([VA])([1-9]\d*)$/.exec(track);
  if (m) return [m[1] === "V" ? 0 : 1, Number(m[2]), track];
  return [2, 0, track];
}

function compareTrackIds(a: string, b: string): number {
  const [ak, an, as] = trackSortKey(a);
  const [bk, bn, bs] = trackSortKey(b);
  return ak - bk || an - bn || as.localeCompare(bs);
}

function shouldRequireBake(sym: Pick<ClosedSymbol, "kind" | "requiresBake" | "src">, generator: ClosedGenerator): boolean {
  if (sym.requiresBake === true) return true;
  if (sym.kind === "effect") return true;
  if (NON_NATIVE_GENERATORS.has(generator) && !sym.src) return true;
  return false;
}

export interface BuildClosedManifestOptions {
  mp4Path?: string;
  fps: number;
  width: number;
  height: number;
  durationFrames: number;
  generator: ClosedGenerator;
  recipeRef: string;
  declaredSymbols?: ClosedSymbol[];
  cardCues?: Array<CardCue & { cardId?: string; offsetS?: number }>;
  words?: Array<{ w: string; at: number; end: number }>;
  markers?: Array<{ frame: number; label: string; color?: string }>;
  detectCuts?: boolean;
  signal?: AbortSignal;
}

/**
 * Post-hoc retrospective map builder: combines declared symbols, optional FFmpeg scene-cut fallback,
 * non-overlapping `A3..A9` SFX card cues, and an `A1` voice span into a deterministic `ClosedManifest`.
 */
export async function buildClosedManifest(opts: BuildClosedManifestOptions): Promise<ClosedManifest> {
  const fps = Number.isFinite(opts.fps) && opts.fps > 0 ? opts.fps : 25;
  const durationFrames = Math.max(1, Math.round(opts.durationFrames));
  const usedIds = new Set<string>();
  const kindCounters = new Map<SymbolKind, number>();

  const nextId = (kind: SymbolKind): string => {
    let n = (kindCounters.get(kind) ?? 0) + 1;
    let candidate = `${kind}:${n}`;
    while (usedIds.has(candidate)) {
      n++;
      candidate = `${kind}:${n}`;
    }
    kindCounters.set(kind, n);
    usedIds.add(candidate);
    return candidate;
  };

  const claimId = (kind: SymbolKind, rawId?: string): string => {
    const trimmed = typeof rawId === "string" ? rawId.trim() : "";
    if (trimmed && !usedIds.has(trimmed)) {
      usedIds.add(trimmed);
      const match = new RegExp(`^${kind}:(\\d+)$`).exec(trimmed);
      if (match) {
        const n = Number(match[1]);
        if (Number.isInteger(n) && n > (kindCounters.get(kind) ?? 0)) kindCounters.set(kind, n);
      }
      return trimmed;
    }
    return nextId(kind);
  };

  const symbols: ClosedSymbol[] = [];

  for (const raw of opts.declaredSymbols ?? []) {
    const startFrame = Math.max(0, Math.round(raw.startFrame));
    const len = Math.max(1, Math.round(raw.durationFrames));
    const baked = shouldRequireBake(raw, opts.generator);
    symbols.push({
      ...raw,
      id: claimId(raw.kind, raw.id),
      startFrame,
      durationFrames: len,
      ...(baked ? { requiresBake: true } : {}),
    });
  }

  // Fallback V1 scene discovery when no V1 scene/cut symbols were declared
  const hasV1Scene = symbols.some((s) => s.track === "V1" && (s.kind === "scene" || s.kind === "cut"));
  if (!hasV1Scene) {
    let boundaries: number[] = [];
    if (opts.mp4Path && opts.detectCuts !== false && existsSync(opts.mp4Path)) {
      boundaries = await detectSceneBoundaries(opts.mp4Path, fps, durationFrames, { signal: opts.signal });
    }
    const sceneSpans: Array<[number, number]> = [];
    for (let i = 0; i + 1 < boundaries.length; i++) {
      const a = boundaries[i]!;
      const b = boundaries[i + 1]!;
      if (b > a) sceneSpans.push([a, b]);
    }
    if (!sceneSpans.length) sceneSpans.push([0, durationFrames]);
    const sceneBaked = shouldRequireBake({ kind: "scene" }, opts.generator);
    sceneSpans.forEach(([start, end], idx) => {
      symbols.push({
        id: nextId("scene"),
        kind: "scene",
        track: "V1",
        label: `Scene ${idx + 1}`,
        startFrame: start,
        durationFrames: end - start,
        ...(sceneBaked ? { requiresBake: true } : {}),
      });
    });
  }

  // Convert cardCues into SFX symbols on non-overlapping A3..A9 lanes
  if (opts.cardCues?.length) {
    const occupied = new Map<(typeof SFX_LANES)[number], Array<[number, number]>>(
      SFX_LANES.map((lane) => [lane, []]),
    );
    for (const s of symbols) {
      if ((SFX_LANES as readonly string[]).includes(s.track)) {
        occupied.get(s.track as (typeof SFX_LANES)[number])!.push([s.startFrame, s.startFrame + s.durationFrames]);
      }
    }

    const sortedCues = [...opts.cardCues]
      .filter((c) => typeof c.at === "number" && Number.isFinite(c.at) && typeof c.kind === "string" && c.kind.trim().length > 0)
      .sort(
        (a, b) =>
          (a.offsetS ?? 0) + a.at - ((b.offsetS ?? 0) + b.at) ||
          a.kind.localeCompare(b.kind) ||
          (a.cardId ?? "").localeCompare(b.cardId ?? ""),
      );

    const cueDefaultFrames = Math.max(1, Math.round(fps * SFX_CUE_DEFAULT_SEC));
    const sfxBaked = shouldRequireBake({ kind: "sfx" }, opts.generator);

    for (const cue of sortedCues) {
      const absSec = (cue.offsetS ?? 0) + cue.at;
      const startFrame = Math.round(absSec * fps);
      if (!Number.isFinite(startFrame) || startFrame < 0 || startFrame >= durationFrames) continue;
      const len = Math.max(1, Math.min(cueDefaultFrames, durationFrames - startFrame));
      const endFrame = startFrame + len;

      let chosen: (typeof SFX_LANES)[number] | null = null;
      for (const lane of SFX_LANES) {
        const spans = occupied.get(lane)!;
        if (!spans.some(([a, b]) => a < endFrame && startFrame < b)) {
          chosen = lane;
          break;
        }
      }
      if (!chosen) {
        // Fallback when all 7 SFX lanes overlap at once: pick the lane whose latest span ends earliest
        chosen = SFX_LANES.reduce((best, lane) => {
          const bestEnd = Math.max(0, ...occupied.get(best)!.map(([, b]) => b));
          const laneEnd = Math.max(0, ...occupied.get(lane)!.map(([, b]) => b));
          return laneEnd < bestEnd ? lane : best;
        }, SFX_LANES[0]);
      }

      occupied.get(chosen)!.push([startFrame, endFrame]);
      const kindClean = cue.kind.trim();
      const labelClean = cue.label?.trim();
      const label = labelClean
        ? labelClean.toLowerCase().startsWith(kindClean.toLowerCase())
          ? labelClean
          : `${kindClean}: ${labelClean}`
        : kindClean;

      symbols.push({
        id: nextId("sfx"),
        kind: "sfx",
        track: chosen,
        label,
        startFrame,
        durationFrames: len,
        ...(sfxBaked ? { requiresBake: true } : {}),
        meta: {
          cueKind: kindClean,
          ...(cue.cardId ? { cardId: cue.cardId } : {}),
          ...(labelClean ? { cueLabel: labelClean } : {}),
        },
      });
    }
  }

  // Emit an A1 voice span covering the speech range when words are provided and no A1/voice symbol exists
  const hasVoice = symbols.some((s) => s.track === "A1" || s.kind === "voice");
  if (!hasVoice && opts.words?.length) {
    const valid = opts.words.filter(
      (w) => typeof w.at === "number" && typeof w.end === "number" && Number.isFinite(w.at) && Number.isFinite(w.end) && w.end > w.at,
    );
    if (valid.length) {
      const minAt = Math.min(...valid.map((w) => w.at));
      const maxEnd = Math.max(...valid.map((w) => w.end));
      const startFrame = Math.max(0, Math.min(durationFrames - 1, Math.round(minAt * fps)));
      const endFrame = Math.max(startFrame + 1, Math.min(durationFrames, Math.round(maxEnd * fps)));
      const voiceBaked = shouldRequireBake({ kind: "voice" }, opts.generator);
      symbols.push({
        id: nextId("voice"),
        kind: "voice",
        track: "A1",
        label: "Voice",
        startFrame,
        durationFrames: endFrame - startFrame,
        ...(voiceBaked ? { requiresBake: true } : {}),
      });
    }
  }

  symbols.sort((a, b) => compareTrackIds(a.track, b.track) || a.startFrame - b.startFrame || a.id.localeCompare(b.id));

  const markers = opts.markers?.length
    ? opts.markers
        .filter((m) => typeof m.frame === "number" && Number.isFinite(m.frame) && m.label.trim().length > 0)
        .map((m) => ({
          frame: Math.max(0, Math.round(m.frame)),
          label: m.label.trim(),
          ...(m.color ? { color: m.color } : {}),
        }))
        .sort((a, b) => a.frame - b.frame)
    : undefined;

  return {
    version: 1,
    generator: opts.generator,
    width: opts.width,
    height: opts.height,
    fps,
    durationFrames,
    ...(opts.mp4Path ? { masterPath: opts.mp4Path } : {}),
    recipeRef: opts.recipeRef,
    symbols,
    ...(markers?.length ? { markers } : {}),
    createdAt: Date.now(),
  };
}

function symbolicTrackName(trackId: string, items: ClosedSymbol[]): string {
  if (trackId === "V1") return items.length > 0 && items.every((s) => s.kind === "cut") ? "Speaker" : "Scenes";
  if (trackId === "V2") return items.some((s) => s.kind === "graphic") ? "Graphics" : items.some((s) => s.kind === "broll") ? "B-roll" : "Graphics";
  if (trackId === "V3") return items.some((s) => s.kind === "effect") ? "Effects" : "Overlays";
  if (/^V[4-9]$/.test(trackId)) return `Video ${trackId.slice(1)}`;
  if (trackId === "A1") return "Voice";
  if (trackId === "A2") return "Music";
  if (trackId === "A3") return "SFX";
  if (/^A[4-9]$/.test(trackId)) return `SFX ${Number(trackId.slice(1)) - 2}`;
  return trackId;
}

/**
 * Projects a `ClosedManifest` into a Review `TimelineView` with sorted NLE tracks and symbolic item metadata.
 */
export function manifestToTimelineView(
  manifest: ClosedManifest,
  meta: Omit<SymbolicMeta, "generator">,
  opts?: { words?: TimelineView["words"]; name?: string },
): TimelineView {
  const byTrack = new Map<string, ClosedSymbol[]>();
  for (const sym of manifest.symbols) {
    const list = byTrack.get(sym.track) ?? [];
    list.push(sym);
    byTrack.set(sym.track, list);
  }

  const trackIds = [...byTrack.keys()].sort(compareTrackIds);
  const tracks: TimelineView["tracks"] = trackIds.map((trackId) => {
    const syms = [...byTrack.get(trackId)!].sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
    const items: TimelineItem[] = syms.map((sym) => ({
      key: `${trackId}:${sym.id}`,
      track: trackId,
      rec: sym.startFrame,
      len: sym.durationFrames,
      label: sym.label,
      ...(sym.src ? { src: sym.src } : {}),
      ...(sym.inSec !== undefined ? { ins: sym.inSec } : {}),
      symbolId: sym.id,
      symbolKind: sym.kind,
      baked: Boolean(sym.requiresBake),
    }));
    return {
      id: trackId,
      name: symbolicTrackName(trackId, syms),
      items,
    };
  });

  const computedEnd = tracks.reduce(
    (max, tr) => tr.items.reduce((m, it) => Math.max(m, it.rec + it.len), max),
    manifest.durationFrames,
  );

  return {
    name: opts?.name ?? (path.basename(manifest.recipeRef || "") || "Symbolic Map"),
    fps: manifest.fps,
    duration: computedEnd,
    width: manifest.width,
    height: manifest.height,
    tracks,
    markers: (manifest.markers ?? []).map((m) => ({
      frame: m.frame,
      name: m.label,
      ...(m.color ? { color: m.color } : {}),
    })),
    words: opts?.words ? [...opts.words].sort((a, b) => a.rs - b.rs) : [],
    flags: [],
    symbolic: {
      generator: manifest.generator,
      ...meta,
    },
  };
}

export interface FileSymbolicReviewMapOptions {
  assetId: string;
  versionN: number;
  manifest: ClosedManifest;
  editId?: string;
  variant?: string;
  materialized?: boolean;
  materializing?: boolean;
  words?: TimelineView["words"];
  name?: string;
}

/**
 * Persists a `ClosedManifest` atomically (always into Review's `v<n>/manifest.json` and, when
 * `editId && variant` are provided, also beside the draft), projects the symbolic `TimelineView`,
 * and files it into Review as `symbolic.view.json`.
 */
export async function fileSymbolicReviewMap(
  opts: FileSymbolicReviewMapOptions,
): Promise<{ manifestPath: string; view: TimelineView }> {
  const manifestPath = reviewManifestPath(opts.assetId, opts.versionN);
  await writeClosedManifest(manifestPath, opts.manifest);
  if (opts.editId && opts.variant) {
    await writeClosedManifest(draftManifestPath(opts.editId, opts.variant), opts.manifest);
  }
  const meta: Omit<SymbolicMeta, "generator"> = {
    materialized: Boolean(opts.materialized),
    manifestRef: `review/${opts.assetId}/v${opts.versionN}/manifest.json`,
    ...(opts.editId ? { editId: opts.editId } : {}),
    ...(opts.variant ? { variant: opts.variant } : {}),
    ...(opts.materializing ? { materializing: true } : {}),
  };
  const view = manifestToTimelineView(opts.manifest, meta, {
    words: opts.words,
    ...(opts.name ? { name: opts.name } : {}),
  });
  await fileTimelineView(opts.assetId, opts.versionN, "symbolic.view.json", view);
  return { manifestPath, view };
}

/**
 * Producer 1 (`plan_render`, GAP-13): projects a planned `Timeline` + `EditPlan` into a `ClosedManifest`
 * so planned cuts enter Review immediately in Closed-First Map view while preserving source provenance
 * and truthful `requiresBake` flags for planned effects/ramps/splits/drawtexts.
 */
export function buildPlanClosedManifest(
  tl: Timeline,
  plan: Pick<EditPlan, "w" | "h" | "fps" | "shots" | "texts">,
  opts?: { variant?: string; recipeRef?: string; masterPath?: string },
): ClosedManifest {
  const fps = Number.isFinite(tl.fps) && tl.fps > 0 ? tl.fps : plan.fps || 25;
  const symbols: ClosedSymbol[] = [];
  let maxEnd = 0;

  for (const tid of [...trackIdsOf(tl.tracks, "V"), ...trackIdsOf(tl.tracks, "A")]) {
    const tr = tl.tracks[tid];
    if (!tr?.items.length) continue;
    tr.items.forEach((item, idx) => {
      const startFrame = Math.max(0, Math.round(item.rec));
      const durationFrames = Math.max(1, Math.round(item.len));
      if (startFrame + durationFrames > maxEnd) maxEnd = startFrame + durationFrames;
      const src = tl.sources[item.src];
      const srcFps = src?.fps || fps;
      const inSec = Math.round((item.in / srcFps) * 1000) / 1000;
      const gainDb = typeof item.gainDb === "number" ? item.gainDb : undefined;
      let kind: SymbolKind = "scene";
      if (tid === "V1") kind = "scene";
      else if (tid.startsWith("V")) kind = src?.file ? "graphic" : "broll";
      else if (tid === "A1") kind = "voice";
      else if (tid === "A2") kind = "music";
      else kind = "sfx";

      const isRetimed = Boolean((typeof item.speed === "number" && item.speed !== 1) || item.ramp?.length);
      const needsBake =
        tid === "V1"
          ? Boolean(
              isRetimed ||
              item.split?.length ||
              item.fx?.length ||
              item.frame === "blur" ||
              item.frame === "inset" ||
              item.frame === "letterbox" ||
              (src?.file && !item.src.startsWith("ver_")),
            )
          : tid === "A1"
            ? isRetimed
            : Boolean(tid.startsWith("V") && src?.file);

      const v1Meta: Record<string, unknown> = {};
      if (tid === "V1") {
        if (typeof item.zoom === "number" && Number.isFinite(item.zoom)) v1Meta.zoom = item.zoom;
        if (typeof item.pan === "number" && Number.isFinite(item.pan)) v1Meta.pan = item.pan;
        if (typeof item.tilt === "number" && Number.isFinite(item.tilt)) v1Meta.tilt = item.tilt;
        if (item.focus !== undefined) v1Meta.focus = item.focus;
        if (item.frame !== undefined) v1Meta.frame = item.frame;
      }

      symbols.push({
        id: `${tid.toLowerCase()}:${idx + 1}`,
        kind,
        track: tid,
        label: src?.name || `${tid} ${idx + 1}`,
        startFrame,
        durationFrames,
        ...(needsBake ? { requiresBake: true } : {}),
        ...(src?.file ? { bakedAssetRef: src.file } : {}),
        ...(item.src ? { src: item.src } : {}),
        ...(Number.isFinite(inSec) && inSec > 0 ? { inSec } : {}),
        ...(gainDb !== undefined ? { gainDb } : {}),
        ...(Object.keys(v1Meta).length > 0 ? { meta: v1Meta } : {}),
      });
    });
  }

  // Project plan-level drawtext overlays as V2 graphic symbols when present
  for (const [idx, txt] of (plan.texts ?? []).entries()) {
    const startFrame = Math.max(0, Math.round(txt.at * fps));
    const durationFrames = Math.max(1, Math.round(txt.dur * fps));
    if (startFrame + durationFrames > maxEnd) maxEnd = startFrame + durationFrames;
    symbols.push({
      id: `text:${idx + 1}`,
      kind: "graphic",
      track: "V2",
      label: txt.text.slice(0, 60) || `Title ${idx + 1}`,
      startFrame,
      durationFrames,
      requiresBake: true,
      meta: { planText: txt },
    });
  }

  symbols.sort((a, b) => compareTrackIds(a.track, b.track) || a.startFrame - b.startFrame || a.id.localeCompare(b.id));

  return {
    version: 1,
    generator: "plan_render",
    width: tl.width || plan.w,
    height: tl.height || plan.h,
    fps,
    durationFrames: Math.max(1, maxEnd),
    ...(opts?.masterPath ? { masterPath: opts.masterPath } : {}),
    recipeRef: opts?.recipeRef ?? "shots.json",
    symbols,
    ...(tl.markers?.length
      ? {
          markers: tl.markers.map((m) => ({
            frame: Math.max(0, Math.round(m.rec)),
            label: m.name,
            ...(m.color ? { color: m.color } : {}),
          })),
        }
      : {}),
    createdAt: Date.now(),
  };
}

export interface AnimatorManifestLayer {
  index?: number;
  name: string;
  type?: string;
  inPoint?: number;
  outPoint?: number;
  enabled?: boolean;
}

/**
 * Producer 2 (`animator`, GAP-14): projects an Animator / EffectCraft composition into a
 * `ClosedManifest` (`generator: "animator"`, `recipeRef: "animator:<id>"`) so rendered compositions
 * file into Review with symbolic tracks, support Symbolic Revise via `anim_patch`/`anim_render`, and
 * preserve transparent VP9+alpha WebM layers as `bakedAssetRef` for honest NLE materialization.
 */
export function buildAnimatorClosedManifest(
  meta: {
    id: string;
    name: string;
    width: number;
    height: number;
    fps: number;
    seconds: number;
    mode: "overlay" | "cutaway";
    layers?: AnimatorManifestLayer[];
  },
  opts?: { masterPath?: string; bakedAssetRef?: string },
): ClosedManifest {
  const fps = Number.isFinite(meta.fps) && meta.fps > 0 ? meta.fps : 30;
  const durationFrames = Math.max(1, Math.round(meta.seconds * fps));
  const visibleLayers = (meta.layers ?? []).filter((l) => l.enabled !== false);
  const singleLayer = visibleLayers.length === 1 ? visibleLayers[0] : undefined;
  const startFrame = singleLayer
    ? Math.max(0, Math.min(durationFrames - 1, Math.round((singleLayer.inPoint ?? 0) * fps)))
    : 0;
  const endFrame = singleLayer
    ? Math.max(startFrame + 1, Math.min(durationFrames, Math.round((singleLayer.outPoint ?? meta.seconds) * fps)))
    : durationFrames;
  const isOverlay = meta.mode === "overlay";
  const layerSummary = visibleLayers.map((layer, idx) => ({
    index: layer.index ?? idx + 1,
    name: layer.name || `Layer ${idx + 1}`,
    ...(layer.type ? { type: layer.type } : {}),
    inPoint: layer.inPoint ?? 0,
    outPoint: layer.outPoint ?? meta.seconds,
  }));

  const symbols: ClosedSymbol[] = [
    {
      id: singleLayer ? `layer:${singleLayer.index ?? 1}` : "scene:1",
      kind: isOverlay ? "graphic" : "scene",
      track: isOverlay ? "V2" : "V1",
      label: singleLayer?.name || meta.name || "Animation",
      startFrame,
      durationFrames: endFrame - startFrame,
      requiresBake: true,
      ...(opts?.bakedAssetRef ? { bakedAssetRef: opts.bakedAssetRef } : {}),
      ...(layerSummary.length ? { meta: { layers: layerSummary } } : {}),
    },
  ];

  return {
    version: 1,
    generator: "animator",
    width: meta.width || 1080,
    height: meta.height || 1920,
    fps,
    durationFrames,
    ...(opts?.masterPath ? { masterPath: opts.masterPath } : {}),
    recipeRef: `animator:${meta.id}`,
    symbols,
    createdAt: Date.now(),
  };
}
