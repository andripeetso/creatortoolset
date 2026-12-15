/**
 * Animator (api/animator.ts, api/animator-relay.ts, src/pages/AnimatorPage.tsx):
 * Layered motion graphics & transparent overlays (editable by hand in the desktop editor with live sync,
 * and authored/patched by AI), plus standard AI/script motion graphics drawn via Mac.
 */

export type AnimationEngine = "effectcraft" | "kit";
export type AnimationMode = "cutaway" | "overlay";
export type AnimationStatus = "draft" | "writing" | "queued" | "drawing" | "done" | "failed";
export type MacDrawState = "ok" | "needs_update" | "offline";

export interface AnimationPreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

export const ANIMATION_PRESETS: readonly AnimationPreset[] = [
  { id: "portrait", label: "9:16 Vertical", width: 1080, height: 1920 },
  { id: "landscape", label: "16:9 Wide", width: 1920, height: 1080 },
  { id: "square", label: "1:1 Square", width: 1080, height: 1080 },
];

export const ANIMATOR_NAME_MAX = 120;
export const ANIMATOR_TEXT_MAX = 240;
export const ANIMATOR_NOTE_MAX = 2000;
export const ANIMATOR_MIN_SECONDS = 1.2;
export const ANIMATOR_MAX_SECONDS = 30;
export const ANIMATOR_FPS = [30, 60] as const;

export interface AnimationLayerSummary {
  id: number;
  index: number;
  name: string;
  type: string;
  in: number;
  out: number;
  parent?: number | null;
  threeD?: boolean;
  enabled?: boolean;
}

export interface AnimationLinkedEdit {
  editId: string;
  draft: string;
  at?: number;
  track?: string;
}

export interface EffectCraftStatus {
  cli: boolean;
  app: boolean;
  version?: string;
  /** True when the layered engine runs through a connected Mac relay instead of the local server machine. */
  remote?: boolean;
}

export interface AnimationSummary {
  id: string;
  engine: AnimationEngine;
  name: string;
  text: string;
  mode: AnimationMode;
  styleId?: string;
  width: number;
  height: number;
  fps: number;
  seconds: number;
  status: AnimationStatus;
  error?: string;
  hasProject: boolean;
  hasClip: boolean;
  /** Mode of the finished clip currently on disk (`cutaway` = MP4, `overlay` = WebM); may differ from `mode` until redrawn. */
  clipMode?: AnimationMode;
  /** The completed render retains its identity when the project changes. */
  clipRev?: number;
  clipFps?: number;
  hasStill: boolean;
  hasPreview: boolean;
  layerCount?: number;
  compName?: string;
  linkedEdit?: AnimationLinkedEdit;
  watching?: boolean;
  rev: number;
  createdAt: number;
  updatedAt: number;
  likedAt?: number;
}

export interface AnimationItem extends AnimationSummary {
  note: string;
  script: string;
  customScript: boolean;
  layers?: AnimationLayerSummary[];
  projectId?: string;
}

export interface AnimationListView {
  items: AnimationSummary[];
  mac: MacDrawState;
  macAlpha: MacDrawState;
  effectcraft?: EffectCraftStatus;
}

export interface AnimationDetailView {
  item: AnimationItem;
  mac: MacDrawState;
  macAlpha: MacDrawState;
  effectcraft?: EffectCraftStatus;
}
