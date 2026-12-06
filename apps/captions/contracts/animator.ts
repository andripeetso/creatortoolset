/**
 * Standalone Animator (api/animator.ts, src/pages/AnimatorPage.tsx): create animated cards and transparent overlays
 * using the same Mac sandbox (`cards-draw`) and Animation styles shared with the AI Editor.
 */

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

export interface AnimationSummary {
  id: string;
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
  hasClip: boolean;
  /** Mode of the finished clip currently on disk (`cutaway` = MP4, `overlay` = WebM); may differ from `mode` until redrawn. */
  clipMode?: AnimationMode;
  hasStill: boolean;
  rev: number;
  createdAt: number;
  updatedAt: number;
  likedAt?: number;
}

export interface AnimationItem extends AnimationSummary {
  note: string;
  script: string;
  customScript: boolean;
  projectId?: string;
}

export interface AnimationListView {
  items: AnimationSummary[];
  mac: MacDrawState;
  macAlpha: MacDrawState;
}

export interface AnimationDetailView {
  item: AnimationItem;
  mac: MacDrawState;
  macAlpha: MacDrawState;
}
