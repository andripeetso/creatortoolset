import type { PublishingPermission, SocialPlatform } from "./connectors";
import type { Moves } from "./transition";

/** Publishing a Finals video as a Reel or Short to the person's own connected accounts (api/library/publish.ts). */

export const POST_LIMIT = 2200;
export function postCaption(own?: string | null, linked?: { text?: string }, fallback?: string) {
  return (own?.trim() ? own : linked?.text) || fallback || "";
}

export type PublishPlatform = Extract<SocialPlatform, "instagram" | "facebook" | "youtube">;
export const PUBLISH_LABEL = { instagram: "Instagram", facebook: "Facebook", youtube: "YouTube Shorts" } as const;

// The composer, batch review and uploader must show exactly the same title.
export function shortTitle(caption: string, label: string) {
  const first = caption.trim().split(/[\r\n]/, 1)[0];
  return Array.from((first || label).replace(/[<>]/g, "").trim() || "Short").slice(0, 100).join("").trim();
}

/** A trial reel is shown first to people who don't follow the account. `manual`: shared with followers by hand in the Instagram app; `auto`: Instagram does it if the reel performs well. */
export const TRIALS = ["manual", "auto"] as const;
export type Trial = (typeof TRIALS)[number];

export type PublishState = "running" | "done" | "failed" | "unconfirmed";
/** A final request may have reached the platform before its answer was lost. A retiring process can still confirm it. */
export const PUBLISH_MOVES: Moves<PublishState> = {
  running: ["done", "failed", "unconfirmed"], unconfirmed: ["done", "failed"], failed: [], done: [],
};

export interface PublishAccount {
  key: string;
  platform: PublishPlatform;
  handle: string;
  name?: string;
  /** Connected in the piece's own workspace. */
  here: boolean;
  publishingPermission?: PublishingPermission;
  workspace?: string;
  publishingCheckFailed?: boolean;
  messaging?: boolean;
  ads?: boolean;
}

export interface Publication {
  id: string;
  /** The piece's item (version) that went out. */
  itemId: string;
  versionId?: string;
  title?: string;
  label?: string;
  caption?: string;
  finishedAt?: number;
  account: string;
  platform: PublishPlatform;
  handle: string;
  trial?: Trial;
  state: PublishState;
  error?: string;
  /** The platform accepted the upload with a change to the requested post. */
  warning?: string;
  url?: string;
  at: number;
}

export interface PublishView {
  accounts: PublishAccount[];
  /** Newest first. */
  publications: Publication[];
  scheduled?: PendingPost[];
}

export interface PendingPost {
  id: string;
  revision: string;
  account: string;
  itemId: string;
  versionId: string;
  trial?: Trial;
  at: number;
  caption: string;
}

export interface DestinationOptions {
  reviewedTitle?: string;
  caption: string;
  trial?: Trial;
  /** A decision about specific pending jobs, invalidated by any change to the queue. */
  pending?: { action: "replace" | "keep"; revisions: string[] };
  /** Last attempt reviewed for this file and account. Null means none. */
  previous?: string | null;
  retry?: string;
}

export interface PublishInput {
  destinations?: Record<string, DestinationOptions>;
  accounts: string[];
  /** Library version that was previewed. A Finals item can have its file replaced in place. */
  versionId?: string;
  trial?: Trial;
  /** The post's text; left out = the version's own post description. */
  caption?: string;
}
