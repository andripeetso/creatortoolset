import type { DesignPage } from "@contracts/design";
import { fillsOf, takesFills } from "./paint";
import { everyLayer } from "./tree";

/**
 * Every picture ID referenced anywhere in `pages`: active image layers (including hidden/nested ones and their
 * `uncut` backup picture) and image fills on frames or layers. Used to avoid revoking object URLs still reachable
 * via active layers or undo/redo history.
 */
export function referencedPictures(pages: Iterable<DesignPage>): Set<string> {
  const used = new Set<string>();
  for (const page of pages) {
    for (const fill of fillsOf(page)) {
      if (fill.type === "image") used.add(fill.picture);
    }
    for (const layer of everyLayer(page.layers)) {
      if (layer.type === "image") {
        used.add(layer.picture);
        if (layer.uncut) used.add(layer.uncut);
      }
      if (takesFills(layer)) {
        for (const fill of fillsOf(layer)) {
          if (fill.type === "image") used.add(fill.picture);
        }
      }
    }
  }
  return used;
}

/**
 * Tracks `URL.createObjectURL` handles created for locally added design pictures so they are revoked when
 * replaced, when no longer referenced by any active layer or undo/redo history snapshot, or on unmount.
 */
export class PictureObjectUrls {
  private readonly urls = new Map<string, string>();
  private readonly pinned = new Set<string>();
  private readonly revoke: (url: string) => void;
  private disposed = false;

  constructor(revoke: (url: string) => void = (url) => URL.revokeObjectURL(url)) {
    this.revoke = revoke;
  }

  get size(): number {
    return this.urls.size;
  }

  has(picture: string): boolean {
    return this.urls.has(picture);
  }

  /**
   * Registers an object URL for `picture`. If the tracker was already disposed (unmounted), revokes `url`
   * immediately and returns `false`. If `picture` already had a different URL, revokes the previous one.
   * `pin: true` protects the entry from pruning while an async add is still inserting layers into history.
   */
  track(picture: string, url: string, opts?: { pin?: boolean }): boolean {
    if (this.disposed) {
      this.revoke(url);
      return false;
    }
    const prev = this.urls.get(picture);
    if (prev && prev !== url) this.revoke(prev);
    this.urls.set(picture, url);
    if (opts?.pin) this.pinned.add(picture);
    return true;
  }

  unpin(picture: string): void {
    this.pinned.delete(picture);
  }

  /** Revokes a specific picture's object URL (e.g. when placement fails) and removes it from `loaded`. */
  revokePicture(picture: string, loaded?: Map<string, unknown>): void {
    this.pinned.delete(picture);
    const url = this.urls.get(picture);
    if (!url) return;
    this.urls.delete(picture);
    this.revoke(url);
    loaded?.delete(picture);
  }

  /**
   * Revokes tracked URLs for pictures not present in `referenced` and not currently pinned.
   * Returns the revoked picture IDs.
   */
  prune(referenced: ReadonlySet<string>, loaded?: Map<string, unknown>): string[] {
    const revoked: string[] = [];
    for (const [picture, url] of [...this.urls]) {
      if (referenced.has(picture) || this.pinned.has(picture)) continue;
      this.urls.delete(picture);
      this.revoke(url);
      loaded?.delete(picture);
      revoked.push(picture);
    }
    return revoked;
  }

  /** Revokes all tracked object URLs on unmount and rejects subsequent `track` calls. */
  dispose(loaded?: Map<string, unknown>): void {
    this.disposed = true;
    for (const [picture, url] of this.urls) {
      this.revoke(url);
      loaded?.delete(picture);
    }
    this.urls.clear();
    this.pinned.clear();
  }
}
