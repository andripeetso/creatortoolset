import { currentWorkspace } from "./current-workspace";
import { fastLocalUrl, localMediaFiles, localMediaUrl } from "./local-files";
import type { AssetCard } from "@contracts/library";

// The file on the Mac is the persistent copy. Keep recently opened photos in memory as compressed
// bytes, not decoded bitmaps or a second set of files in the page's IndexedDB store.
const budget = 64 * 1024 * 1024;
const recent = new Map<string, Blob>();
const reading = new Map<string, Promise<Blob>>();
let bytes = 0;

export function photoKey(user: string | undefined, a: Pick<AssetCard, "libraryId" | "versionId">, url?: string) {
  if (!user || !a.versionId || !localMediaFiles() || !url?.startsWith("ctlocal://media/")) return;
  return JSON.stringify([user, currentWorkspace(), document.documentElement.dataset.macDevice, a.libraryId, a.versionId, url]);
}

export function forgetPhoto(key: string) {
  bytes -= recent.get(key)?.size ?? 0;
  recent.delete(key);
  reading.delete(key);
}

export function clearPhotoCache() {
  recent.clear();
  reading.clear();
  bytes = 0;
}

async function fromDisk(url: string) {
  const fast = fastLocalUrl(url);
  const signal = AbortSignal.timeout(8000);
  let response: Response;
  try {
    response = await fetch(fast, { signal });
  } catch (error) {
    if (fast === url || signal.aborted) throw error;
    response = await fetch(url, { signal });
  }
  if (!response.ok) throw new Error("Could not read photo");
  const blob = await response.blob();
  // SVG files need the response headers from the app's own media handler.
  if (!blob.size || !blob.type.startsWith("image/") || blob.type === "image/svg+xml") throw new Error("Could not read photo");
  return blob;
}

/** Share one local read between prefetch, opening the photo and returning to it during a read. */
export function readPhoto(key: string, url: string): Promise<Blob> {
  const hit = recent.get(key);
  if (hit) {
    recent.delete(key);
    recent.set(key, hit);
    return Promise.resolve(hit);
  }
  const pending = reading.get(key);
  if (pending) return pending;
  const request = fromDisk(url).then((blob) => {
    // A sign-out or Retry during the read wins. A photo larger than the budget still opens.
    if (reading.get(key) === request && blob.size <= budget) {
      for (const oldest of recent.keys()) {
        if (bytes + blob.size <= budget) break;
        forgetPhoto(oldest);
      }
      recent.set(key, blob);
      bytes += blob.size;
    }
    return blob;
  }).finally(() => {
    if (reading.get(key) === request) reading.delete(key);
  });
  reading.set(key, request);
  return request;
}

/** Only the displayed versions of neighbouring photos. No server request or access prompt on a miss. */
export function warmPhoto(user: string | undefined, card?: AssetCard) {
  if (card?.kind !== "image" || !card.photoPath || !localMediaFiles() || !document.documentElement.dataset.macDevice) return;
  const url = localMediaUrl(card.photoPath);
  const key = photoKey(user, card, url);
  if (key) void readPhoto(key, url).catch(() => {});
}
