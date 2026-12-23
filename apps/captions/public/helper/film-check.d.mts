export const sampleArgs: string[];
export interface StillSegment {
  at_s: number;
  duration_s: number;
  avg_delta: number;
  kind: "frozen" | "near_static";
}
export interface AudioMetrics {
  integrated_lufs: number | null;
  true_peak_dbfs: number | null;
  silences: { start_s: number; end_s: number; duration_s: number }[];
}
export function comparePictures(bytes: Uint8Array): {
  samples: number;
  fps: number;
  black: { at_s: number; duration_s: number }[];
  matches: { from_s: number; at_s: number; duration_s: number }[];
  still: StillSegment[];
  still_ratio: number;
};
export function parseAudioMetrics(stderr: string, durationS?: number): AudioMetrics;
export function listed<T>(items: T[], line: (item: T) => string, most?: number): string;
export function formatStillSummary(pictures?: ReturnType<typeof comparePictures> | string): string | null;
export function summarizeIssues(input: {
  pictures?: ReturnType<typeof comparePictures> | string;
  audioMetrics?: AudioMetrics;
  durationS?: number;
}): string[];
