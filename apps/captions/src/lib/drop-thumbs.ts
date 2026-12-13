import { useCallback, useSyncExternalStore } from "react";

/**
 * Local previews made in the page for files just dropped (lib/onMac.ts thumbOf),
 * carried over by versionId after the placeholder hands off to the real AssetCard so queued and
 * uploading clips keep their thumbnail and shape until the server's own thumb and probe arrive.
 */
export interface DropPreview {
  thumb?: string;
  aspect?: number;
}

const MAX_PREVIEWS = 200;
const previews = new Map<string, DropPreview>();
const listeners = new Map<string, Set<() => void>>();
const NOOP_SUBSCRIBE = () => () => {};
const NOOP_SNAPSHOT = () => undefined;

function notify(versionId: string): void {
  listeners.get(versionId)?.forEach((fn) => fn());
}

/** Records a local preview for an versionId (called from import-queue.ts as soon as versionId/thumb/aspect are known). */
export function setDropPreview(versionId: string, next: DropPreview): void {
  const prev = previews.get(versionId);
  const thumb = next.thumb ?? prev?.thumb;
  const aspect = next.aspect ?? prev?.aspect;
  if (!thumb && aspect === undefined) return;
  if (prev && prev.thumb === thumb && prev.aspect === aspect) return;
  // refresh insertion order for FIFO pruning
  previews.delete(versionId);
  previews.set(versionId, { ...(thumb ? { thumb } : {}), ...(aspect !== undefined ? { aspect } : {}) });
  while (previews.size > MAX_PREVIEWS) {
    const oldest = previews.keys().next().value;
    if (oldest === undefined) break;
    previews.delete(oldest);
    notify(oldest);
  }
  notify(versionId);
}

/** Non-reactive read of a dropped version's local preview (thumb data URL and aspect ratio). */
export function getDropPreview(versionId: string): DropPreview | undefined {
  return previews.get(versionId);
}

/**
 * Subscribes to this version's preview when `enabled` is true.
 * Cards that already have their server thumbUrl/dimensions pass `enabled = false` to avoid listener churn in large galleries.
 */
export function useDropPreview(versionId: string, enabled = true): DropPreview | undefined {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) return () => {};
      let set = listeners.get(versionId);
      if (!set) {
        set = new Set();
        listeners.set(versionId, set);
      }
      set.add(onStoreChange);
      return () => {
        set!.delete(onStoreChange);
        if (set!.size === 0) listeners.delete(versionId);
      };
    },
    [versionId, enabled],
  );
  const snapshot = useCallback(() => (enabled ? previews.get(versionId) : undefined), [versionId, enabled]);
  return useSyncExternalStore(enabled ? subscribe : NOOP_SUBSCRIBE, enabled ? snapshot : NOOP_SNAPSHOT, enabled ? snapshot : NOOP_SNAPSHOT);
}

/** Clears cached local drop previews (for tests). */
export function clearDropPreviews(): void {
  const keys = [...previews.keys()];
  previews.clear();
  for (const k of keys) notify(k);
}
