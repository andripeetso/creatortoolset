import type { Timeline, ReviewPreview } from "./editor";

/** Only observations about an actual full render. A sample does not imply human review. */
export interface RenderEvidence {
  at: number;
  revision: number;
  current: boolean;
  video: boolean;
  black?: number;
  freezes?: number;
  audio?: { lufs: number | null; peak: number | null; sampled: boolean };
  frameSeconds: number[];
  issues: number;
  explanations?: string[];
  findings: { label: string; seconds?: number }[];
  scriptPercent?: number;
  scriptChecked: boolean;
}

export interface EditInsight {
  id: string;
  version: string;
  revision: number;
  preferences: string;
  sources: number;
  durationSeconds: number;
  tracks: Record<string, number>;
  feedbackCount: number;
  review?: Pick<ReviewPreview, "assetId" | "n">;
  evidence?: RenderEvidence;
}

export function timelineFacts(timeline: Timeline) {
  let end = 0;
  const tracks: Record<string, number> = {};
  for (const [id, track] of Object.entries(timeline.tracks)) {
    if (!track?.items.length) continue;
    tracks[id] = track.items.length;
    for (const item of track.items) end = Math.max(end, item.rec + item.len);
  }
  return { sources: Object.keys(timeline.sources).length, durationSeconds: end / timeline.fps, tracks };
}

export function editTarget(id: string, version: string, revision: number, seconds: number,
  point: { x: number; y: number }, frame: number, layer?: { key: string; label: string }) {
  return { edit: id, version, revision, seconds, frame,
    point: { x: point.x, y: point.y, units: "fraction of image from top left" },
    ...(layer && { layer: layer.key, label: layer.label }) };
}
