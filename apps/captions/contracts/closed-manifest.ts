/**
 * Closed-first manifest and symbolic timeline contracts.
 *
 * A closed generator renders a finished master video together with a lightweight
 * symbolic manifest so Review can open immediately without splitting into full
 * editable tracks first. Materializing into full Editor tracks happens on demand
 * (or as a second pass when `WorkPrefs.timelineMode === "always_materialize"`).
 */

export type ClosedGenerator =
  | "closed_pipeline"
  | "unified_canvas"
  | "render_sandbox"
  | "animator"
  | "plan_render"
  | "external_closed";

export type SymbolKind =
  | "scene"
  | "cut"
  | "broll"
  | "graphic"
  | "effect"
  | "voice"
  | "music"
  | "sfx";

export interface ClosedSymbol {
  id: string;
  kind: SymbolKind;
  track: string;
  label: string;
  startFrame: number;
  durationFrames: number;
  requiresBake?: boolean;
  /** Edit-relative path (e.g. `layers/v1-layer-0.webm`) to a pre-baked alpha/video/audio asset produced during Pass 1. */
  bakedAssetRef?: string;
  src?: string;
  inSec?: number;
  gainDb?: number;
  meta?: Record<string, unknown>;
}

export interface ClosedManifest {
  version: 1;
  generator: ClosedGenerator;
  width: number;
  height: number;
  fps: number;
  durationFrames: number;
  masterPath?: string;
  recipeRef: string;
  symbols: ClosedSymbol[];
  markers?: { frame: number; label: string; color?: string }[];
  createdAt: number;
}

export interface SymbolicDelta {
  symbolId?: string;
  key: string;
  track: string;
  label?: string;
  action:
    | "trim_head"
    | "trim_tail"
    | "delete"
    | "reorder"
    | "mute"
    | "gain"
    | "speed"
    | "placeholder"
    | "comment";
  deltaFrames?: number;
  atFrame?: number;
  toFrame?: number;
  gainDb?: number;
  rate?: number;
  text?: string;
  commentId?: string;
}

export interface SymbolicPendingRevision {
  assetId: string;
  fromVersion: number;
  commentIds: string[];
  queuedAt: number;
}

export interface SymbolicMeta {
  generator: ClosedGenerator;
  materialized: boolean;
  manifestRef: string;
  editId?: string;
  variant?: string;
  materializing?: boolean;
  /** Open Review comments waiting to be resolved ONLY once the regenerated version lands in Review (GAP-12). */
  pendingRevision?: SymbolicPendingRevision;
}

/** True only when symbolic metadata is present and has not yet been materialized (missing metadata reads as legacy materialized). */
export function isSymbolicUnmaterialized(meta?: Pick<SymbolicMeta, "materialized"> | null): boolean {
  return Boolean(meta && !meta.materialized);
}

/** Classify versions independently. A replacement upload never inherits an earlier cut's tracks. */
export function reviewProduction(v: {
  draft?: { edit: string; name: string };
  edit?: { project: string; draft: string };
  symbolic?: { materialized: boolean; editId?: string; variant?: string };
  timeline?: boolean;
}) {
  const edit = v.draft?.edit ?? v.edit?.project ?? v.symbolic?.editId;
  const variant = v.draft?.name ?? v.edit?.draft ?? v.symbolic?.variant;
  const kind = isSymbolicUnmaterialized(v.symbolic) ? "Map" :
    edit && variant ? "Editor draft" : v.timeline ? "Timeline file" : "Video only";
  return { kind, edit, variant };
}
