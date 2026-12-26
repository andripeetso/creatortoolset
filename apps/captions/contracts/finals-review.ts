import type { Trial } from "./publish";
import type { CalendarPost, SocialHome } from "./social";

export type ReviewPost = Pick<CalendarPost, "id" | "state" | "error" | "account" | "handle" | "platform" | "at" | "itemId" | "versionId">;
export interface ReviewProgress {
  accounts: SocialHome["accounts"];
  posts: ReviewPost[];
  slots?: { account: string; at: number }[];
}
export interface ReviewData extends ReviewProgress {
  videos: SocialHome["videos"];
}

/** A proposed batch. The person reviewing it picks the cuts to approve. */
export interface PreparedReview {
  videos: {
    pieceId: string;
    itemId: string;
    versionId: string;
    note?: string;
    destinations?: {
      account: string;
      caption?: string;
      trial?: Trial;
      /** Epoch milliseconds. Omit to suggest publishing on confirmation. */
      at?: number;
    }[];
  }[];
  /** Cuts replaced or no longer accessible since the draft was prepared. */
  unavailable?: number;
}
