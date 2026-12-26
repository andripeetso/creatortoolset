import type { Trial } from "./publish";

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
