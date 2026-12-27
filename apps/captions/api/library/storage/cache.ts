import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { keyParts } from "./types";

/** Where a remote blob's local copy sits in its cache folder (same layout as the key). */
export const cachedPath = (cacheDir: string, key: string): string => path.join(cacheDir, ...keyParts(key));

/** Reference-counted active-reader pins, keyed by blob key or normalized absolute file path. */
const pins = new Map<string, number>();

const normalizeTarget = (target: string): string => (path.isAbsolute(target) ? path.resolve(target) : target);

/** Pins a blob key or cache file path so `evictCache()` will not delete it while an active reader or download uses it. */
export function pinCache(keyOrPath: string): void {
  const k = normalizeTarget(keyOrPath);
  pins.set(k, (pins.get(k) ?? 0) + 1);
}

/** Releases one active-reader pin previously acquired via `pinCache()`. */
export function unpinCache(keyOrPath: string): void {
  const k = normalizeTarget(keyOrPath);
  const next = (pins.get(k) ?? 0) - 1;
  if (next <= 0) pins.delete(k);
  else pins.set(k, next);
}

/** Returns true if `filePath` (or its relative blob key under `cacheDir`) currently has at least one active pin. */
export function isCachePinned(filePath: string, cacheDir?: string): boolean {
  if (pins.size === 0) return false;
  const resolved = normalizeTarget(filePath);
  if ((pins.get(resolved) ?? 0) > 0) return true;
  if (cacheDir) {
    const rel = path.relative(path.resolve(cacheDir), resolved).split(path.sep).join("/");
    if (rel && !rel.startsWith("..") && (pins.get(rel) ?? 0) > 0) return true;
  }
  return false;
}

/** Runs `fn` while holding an active-reader pin on `keyOrPath`, releasing it in `finally`. */
export async function withPinnedCache<T>(keyOrPath: string, fn: () => Promise<T> | T): Promise<T> {
  pinCache(keyOrPath);
  try {
    return await fn();
  } finally {
    unpinCache(keyOrPath);
  }
}

/**
 * Transfers an already-acquired `pinCache(keyOrPath)` to the lifetime of a streaming `Response.body`,
 * releasing the pin once the body finishes, errors, or is cancelled.
 */
export function pinResponseStream(res: Response, keyOrPath: string): Response {
  if (!res.body) {
    unpinCache(keyOrPath);
    return res;
  }
  const reader = res.body.getReader();
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      unpinCache(keyOrPath);
    }
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        release();
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

/** Only saves queued before a scan starts can rely on it seeing their files. */
type SaveBatch = { bytes: number; state: "queued" | "scanning" | "fits" };
const evictChains = new Map<string, { done: Promise<void>; batch?: SaveBatch }>();

/**
 * Writes a downloaded blob to its cache path, then trims the cache. Remote stores (s3.ts, bunny.ts) use it for
 * remote-to-local caching. Uses a unique UUID temp path so concurrent downloads of the same key never collide,
 * and pins the target path during write and eviction.
 */
export async function saveToCache(cacheDir: string, p: string, body: Readable, cacheBytes: number): Promise<void> {
  await withPinnedCache(p, async () => {
    // The response can fail while mkdir is pending, before pipeline attaches its error handler.
    let earlyError: Error | undefined;
    const onError = (err: Error) => {
      earlyError = err;
    };
    body.once("error", onError);
    try {
      await mkdir(path.dirname(p), { recursive: true });
      if (earlyError) throw earlyError;
    } catch (err) {
      body.destroy();
      throw err;
    } finally {
      body.off("error", onError);
    }
    const tmp = path.join(path.dirname(p), `.dl-${Date.now()}-${randomUUID()}`);
    try {
      await pipeline(body, createWriteStream(tmp));
      await rename(tmp, p);
    } finally {
      await rm(tmp, { force: true });
    }
    await queueEviction(cacheDir, p, cacheBytes, true);
  });
}

/**
 * Removes the least recently used unpinned copies until the cache is within `cacheBytes`.
 * Serialized per `cacheDir` with an async mutex; `keep` and any active-reader pinned files are never deleted.
 */
export function evictCache(cacheDir: string, keep: string, cacheBytes: number): Promise<void> {
  return queueEviction(cacheDir, keep, cacheBytes, false);
}

function queueEviction(cacheDir: string, keep: string, cacheBytes: number, fromSave: boolean): Promise<void> {
  const dirKey = path.resolve(cacheDir);
  const prev = evictChains.get(dirKey);
  // Each save holds its own pin. Explicit evictions have independent keep paths and always scan.
  let batch: SaveBatch | undefined;
  if (fromSave) {
    const pending = prev?.batch;
    batch = pending?.state === "queued" && pending.bytes === cacheBytes ? pending : { bytes: cacheBytes, state: "queued" };
  }
  const next = (prev?.done ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      // Preserve queue order on failure or when pinned files prevent trimming to budget.
      // The next save gets its own attempt after the previous save releases its pin.
      if (batch?.state === "fits") return;
      if (batch) batch.state = "scanning";
      const fits = await runEvict(cacheDir, keep, cacheBytes);
      if (batch && fits) batch.state = "fits";
    });
  evictChains.set(dirKey, { done: next, batch });
  const cleanup = () => {
    if (evictChains.get(dirKey)?.done === next) evictChains.delete(dirKey);
  };
  next.then(cleanup, cleanup);
  return next;
}

/** Only a complete scan within budget can stand in for the next queued save. */
async function runEvict(cacheDir: string, keep: string, cacheBytes: number): Promise<boolean> {
  const resolvedKeep = keep ? path.resolve(keep) : "";
  const entries = await readdir(cacheDir, { recursive: true, withFileTypes: true }).catch(() => null);
  if (!entries) return false;
  let complete = true;
  const files = await Promise.all(
    entries
      .filter((e) => e.isFile() && !e.name.startsWith(".dl-"))
      .map(async (e) => {
        const p = path.join(e.parentPath, e.name);
        const s = await stat(p).catch(() => null);
        if (!s) complete = false;
        return { p, bytes: s?.size ?? 0, used: s?.mtimeMs ?? 0 };
      }),
  );
  let total = files.reduce((n, f) => n + f.bytes, 0);
  if (total <= cacheBytes) return complete;
  for (const f of files.sort((a, b) => a.used - b.used)) {
    if (total <= cacheBytes) break;
    if (path.resolve(f.p) === resolvedKeep) continue;
    if (isCachePinned(f.p, cacheDir)) continue;
    await rm(f.p, { force: true });
    total -= f.bytes;
  }
  return complete && total <= cacheBytes;
}
