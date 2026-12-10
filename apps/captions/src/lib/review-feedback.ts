import { create } from "zustand";
import type { ReviewComment } from "./review";

/** Live state for the Review video currently standing beside the chat. */
export interface CurrentFeedback {
  asset: string;
  n: number;
  title: string;
  href: string;
  comments: ReviewComment[];
  /** Seek the open Review player to this comment without reloading the video. */
  focus: (c: ReviewComment) => void;
  /** Keep the open Review page's comments list in sync when edited/deleted from the chat side. */
  patch: (fn: (list: ReviewComment[]) => ReviewComment[]) => void;
}

/** A comment just added from the Review comment box: used to pop open the list and animate it landing. */
export interface AddedFeedback {
  asset: string;
  n: number;
  id: string;
  at: number;
}

/**
 * Feedback mode (owner, 2026-11-16): beside the chats, a Review video drops its comments column, and the chat's message
 * box can turn into that video's comment box. What is written there is saved as the video's comments, not sent to the
 * chat; the chat reads them (the review tool) when asked to fix them.
 */
interface Feedback {
  /** The open Review video's comments while it offers its box to the chat; null when no such video is on screen. */
  count: number | null;
  /** Live details and comments of the open Review video beside the chat; null when none is on screen. */
  current: CurrentFeedback | null;
  /** The person switched the message box to the comment box. Kept while they move between videos. */
  on: boolean;
  /** Where the chat draws the comment box (the Review page portals it here). */
  slot: HTMLElement | null;
  /** Bumped when a comment is edited/resolved/deleted from the chat side so other open lists refresh. */
  rev: number;
  /** Briefly set right after posting a comment so the feedback list opens and animates the new item in. */
  added: AddedFeedback | null;
  /** The box's "Send with new comments" tick: a chat message takes the comments no message took yet to the AI with it
   *  (the view's `openNotes.fresh`). Off, they wait, until it is ticked again (owner, 2026-12-10). */
  withComments: boolean;
  /** The box's "Send comments again" tick, shown when nothing is new: the next message takes the ones already sent once
   *  more (`openNotes.told`). Off again once that message is sent: a comment goes twice only on purpose. */
  resend: boolean;
}

export const useFeedback = create<Feedback>(() => ({ count: null, current: null, on: false, slot: null, rev: 0, added: null, withComments: true, resend: false }));
