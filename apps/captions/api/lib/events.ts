import { EventEmitter } from "node:events";
import type { MiddlewareHandler } from "hono";
import type { SessionStatus } from "./workshop/types";

// The core's event bus. Each name is emitted by the route that made the change, after the write it describes.
// A listener that throws (or returns a rejected promise) is logged and skipped, so a plug-in listener can never
// fail the request that emitted the event.

export interface CoreEvents {
  "export.finished": { id: string; owner?: string; kind: string; format: string; bytes: number };
  "review.version.added": { asset: string; n: number; owner: string };
  /**
   * A Review video was approved or sent to Finals. `by`: the signed-in account that pressed ("" for a guest on a share
   * link); `key`: the request came with an AI key. An approval made from a reply in the assistant's chat carries that
   * reply's `turn` and the `words` the AI passed as the person's own (checked where they are used: editor/finished.ts).
   */
  "review.finished": { asset: string; owner: string; by: string; key: boolean; words?: string; turn?: string };
  /** A Review video was set to Changes (sent back to be fixed). `by`: who set it. */
  "review.changes": { asset: string; owner: string; by: string };
  /** A Review video's version `n` was approved (its newest when the press named none). `by`: who pressed ("" for a guest on a share link). */
  "review.approved": { asset: string; owner: string; by: string; n: number };
  /** A Review video's approval status changed, or it moved into or out of the trash: chats showing its cut cards refresh. */
  "review.approval": { asset: string; owner: string; status: string };
  /** A Review video's comments were added, edited, resolved, or deleted: chats showing its cut cards refresh. */
  "review.comments": { asset: string; owner: string };
  /** An Editor edit's jobs started, stopped, or ended: chats showing its cut cards refresh. */
  "editor.changed": { edit: string };
  "session.published": { id: string; owner: string; from: SessionStatus };
  "session.status": { id: string; owner: string; from: SessionStatus; to: SessionStatus };
  /** Something in a Media Library changed (a piece, an item, a collection, a file): open Finals and Library pages refetch. */
  "library.changed": Record<string, never>;
  /** A Finals item's post description changed on a piece linked to a Workshop session: Workshop mirrors it into doc.captions. */
  "finals.caption.changed": { sessionId: string; docId: string | null; itemId: string; owner: string; text: string };
  /** A file came into a built-in Media Library and was read (its probe is done): `owner` is who added it. Again when it is read again. */
  "library.version.probed": { libraryId: string; versionId: string; owner: string };
  /** A file was marked to blur after it came in (PUT /api/library/:id/assets/:assetId/blur), or a Mac indexed one marked Blur faces (on-mac.ts): Face Blur queues its version. */
  "library.version.blur": { libraryId: string; versionId: string; owner: string };
  /** Keep as shot supersedes a correction requested for this blurred copy. */
  "library.version.unblur": { libraryId: string; versionId: string };
  /** The library's Stop: every queued kind taken off the queue; a plug-in's own queue (Face Blur) holds too. */
  "library.stopped": { libraryId: string; by: string };
  /**
   * Something now waits on `owner`: an AI Editor cut ready for review, an edit waiting on them, a job that failed, a final
   * delivered. One line each, no chat text or media: a phone notification is made from it (connect/activity.ts).
   */
  waiting: { owner: string; kind: "review" | "go" | "failed" | "final"; title: string; headline: string; path: string; workspace?: string };
}

export type EventName = keyof CoreEvents;

const bus = new EventEmitter();
bus.setMaxListeners(50);

const failed = (name: EventName, e: unknown) =>
  console.warn(`[events] ${name} listener failed: ${e instanceof Error ? e.message : String(e)}`);

/** Subscribe to one event. Returns the function that stops the subscription. */
export function onEvent<K extends EventName>(name: K, listener: (payload: CoreEvents[K]) => unknown): () => void {
  const safe = (payload: CoreEvents[K]) => {
    try {
      const result = listener(payload);
      if (result instanceof Promise) result.catch((e: unknown) => failed(name, e));
    } catch (e) {
      failed(name, e);
    }
  };
  bus.on(name, safe);
  return () => bus.off(name, safe);
}

/** Whether anything listens for an event: a plug-in that does the work it asks for is loaded here. */
export const hears = (name: EventName): boolean => bus.listenerCount(name) > 0;

/** Tell the listeners of one event what happened. Never throws. */
export function emitEvent<K extends EventName>(name: K, payload: CoreEvents[K]): void {
  bus.emit(name, payload);
}

/** Mount on a library router: every successful write (not a read) tells the library listeners once. */
export const notifyLibraryChanges: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.req.method !== "GET" && c.res.status < 300) emitEvent("library.changed", {});
};
