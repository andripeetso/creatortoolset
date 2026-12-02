import { useCallback, useSyncExternalStore } from "react";

/**
 * Local previews made in the browser for files just dropped (lib/onMac.ts thumbOf & shapeOf),
 * carried over by assetId after the placeholder hands off to the real AssetCard so queued and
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

function notify(assetId: string): void {
  listeners.get(assetId)?.forEach((fn) => fn());
}

/** Records a local preview for an assetId (called from import-queue.ts as soon as assetId/thumb/aspect are known). */
export function setDropPreview(assetId: string, next: DropPreview): void {
  const prev = previews.get(assetId);
  const thumb = next.thumb ?? prev?.thumb;
  const aspect = next.aspect ?? prev?.aspect;
  if (!thumb && aspect === undefined) return;
  if (prev && prev.thumb === thumb && prev.aspect === aspect) return;
  // refresh insertion order for FIFO pruning
  previews.delete(assetId);
  previews.set(assetId, { ...(thumb ? { thumb } : {}), ...(aspect !== undefined ? { aspect } : {}) });
  while (previews.size > MAX_PREVIEWS) {
    const oldest = previews.keys().next().value;
    if (oldest === undefined) break;
    previews.delete(oldest);
    notify(oldest);
  }
  notify(assetId);
}

/** Non-reactive read of a dropped clip's local preview (thumb data URL and aspect ratio). */
export function getDropPreview(assetId: string): DropPreview | undefined {
  return previews.get(assetId);
}

/**
 * Subscribes a single clip card to its own local drop preview when `enabled` is true.
 * Cards that already have their server thumbUrl/dimensions pass `enabled = false` to avoid listener churn in large galleries.
 */
export function useDropPreview(assetId: string, enabled = true): DropPreview | undefined {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) return () => {};
      let set = listeners.get(assetId);
      if (!set) {
        set = new Set();
        listeners.set(assetId, set);
      }
      set.add(onStoreChange);
      return () => {
        set!.delete(onStoreChange);
        if (set!.size === 0) listeners.delete(assetId);
      };
    },
    [assetId, enabled],
  );
  const snapshot = useCallback(() => (enabled ? previews.get(assetId) : undefined), [assetId, enabled]);
  return useSyncExternalStore(enabled ? subscribe : NOOP_SUBSCRIBE, enabled ? snapshot : NOOP_SNAPSHOT, enabled ? snapshot : NOOP_SNAPSHOT);
}

/** Clears cached local drop previews (for tests). */
export function clearDropPreviews(): void {
  const keys = [...previews.keys()];
  previews.clear();
  for (const k of keys) notify(k);
}
