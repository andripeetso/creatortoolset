import type { WeeklySlot } from "./posting-times";

export interface PostingHour extends WeeklySlot {
  samples: number;
  medianViews: number;
}
export interface ReelTiming {
  samples: number;
  medianViews?: number;
  hours: PostingHour[];
}
export interface SchedulerInsights {
  timezone: string;
  measuredAt?: number;
  savedAt?: number;
  warnings: string[];
  regular: ReelTiming;
  trials: ReelTiming;
  recommendations: PostingHour[];
  trialRecommendations: PostingHour[];
  repeats: { id: string; title: string; at: number; previous: number; reason: "video" | "opening" }[];
  recycle: { id: string; at: number; caption: string; views: number; url?: string; itemId?: string; versionId?: string }[];
  recycleBaseline?: number;
  recycleSamples: number;
}
