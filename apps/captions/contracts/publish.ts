import type { PublishingPermission, SocialPlatform } from "./connectors";
import type { Moves } from "./transition";

/** Publishing a Finals video as a Reel to the person's own connected Instagram and Facebook accounts (api/library/publish.ts). */

export type PublishPlatform = Extract<SocialPlatform, "instagram" | "facebook">;

/** A trial reel is shown only to people who don't follow the account. `manual`: shared with followers by hand in the Instagram app; `auto`: Instagram does it if the reel performs well. */
export const TRIALS = ["manual", "auto"] as const;
export type Trial = (typeof TRIALS)[number];

export type PublishState = "running" | "done" | "failed";
/** failed → done: a process a deploy is replacing can still finish what the next one gave up on. */
export const PUBLISH_MOVES: Moves<PublishState> = { running: ["done", "failed"], failed: ["done"], done: [] };

export interface PublishAccount {
  key: string;
  platform: PublishPlatform;
  handle: string;
  name?: string;
  /** Connected in the piece's own workspace. */
  here: boolean;
  publishingPermission?: PublishingPermission;
}

export interface Publication {
  id: string;
  /** The piece's item (version) that went out. */
  itemId: string;
  account: string;
  platform: PublishPlatform;
  handle: string;
  trial?: Trial;
  state: PublishState;
  error?: string;
  url?: string;
  at: number;
}

export interface PublishView {
  accounts: PublishAccount[];
  /** Newest first. */
  publications: Publication[];
}

export interface PublishInput {
  accounts: string[];
  trial?: Trial;
  /** The post's text; left out = the version's own post description. */
  caption?: string;
}
