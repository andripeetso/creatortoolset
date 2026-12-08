import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Device } from "../contracts/providers";
import { isOnline, listDevices } from "./lib/devices";
import { wellFormed } from "./lib/mac-claude";

/**
 * Hash-negotiated source caching for Workshop Knowledge reads (`fileSourceOnce`) and turns (`turnFolder`).
 *
 * Modern Mac relay clients advertise `{ blobs: true }` on `POST /api/devices/relay/wait` and resolve
 * `"sha256:<64-hex>"` entries in `req.files` from their local `work/blobs/<sha>` cache, fetching from
 * `POST /api/devices/relay/blob/<sha>` only on cache miss.
 *
 * Older Mac apps (which never advertise `blobs: true` or explicitly send `blobs: false`) continue to
 * receive full inline source text verbatim.
 *
 * Cache eviction is strictly bounded LRU by entry count and byte footprint (never age-based).
 */

export const SOURCE_CACHE_MIN_BYTES = 1024;
export const SOURCE_CACHE_MAX_ENTRIES = 256;
export const SOURCE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const DISK_REF_MAX_ENTRIES = 1024;
const SHA256_RE = /^[0-9a-f]{64}$/;

interface MemoryBlob {
  text: string;
  bytes: number;
  owners: Set<string>;
  deviceIds: Set<string>;
  filePath?: string;
}

interface DiskRef {
  filePath: string;
  owners: Set<string>;
  deviceIds: Set<string>;
}

export interface SourceEncodeContext {
  owner: string;
  deviceId?: string;
  fixed?: boolean;
  filePath?: string;
  minBytes?: number;
}

export interface SourcesEncodeContext {
  owner: string;
  deviceId?: string;
  fixed?: boolean;
  filePaths?: ReadonlyMap<string, string>;
  minBytes?: number;
}

const deviceBlobSupport = new Map<string, boolean>();
const memoryCache = new Map<string, MemoryBlob>();
const diskRefs = new Map<string, DiskRef>();
let memoryBytes = 0;

/** Records whether `deviceId` advertised `{ blobs: true }` on its relay `/wait` poll. */
export function noteDeviceBlobSupport(deviceId: string, supports: boolean): void {
  deviceBlobSupport.set(deviceId, supports);
}

/** True when `deviceId` has explicitly advertised `{ blobs: true }` support. */
export function deviceSupportsSourceCache(deviceId: string | undefined): boolean {
  return !!deviceId && deviceBlobSupport.get(deviceId) === true;
}

/**
 * True when a Workshop Mac call may safely send `"sha256:<hex>"` references instead of inline text.
 * Requires the targeted device to advertise `blobs: true`. When fallback to another of `owner`'s
 * online devices is allowed (`!fixed`), also verifies that no other online device of `owner`
 * lacks `blobs: true`, guaranteeing older Mac apps never receive an unresolved hash reference.
 */
export function canUseSourceCache(owner: string, deviceId?: string, fixed = false): boolean {
  if (!deviceId || !deviceSupportsSourceCache(deviceId)) return false;
  if (fixed) return true;
  for (const d of listDevices((x) => x.owner === owner && x.id !== deviceId && isOnline(x.id))) {
    if (!deviceSupportsSourceCache(d.id)) return false;
  }
  return true;
}

/** Computes the exact SHA-256 hex digest matching the Mac relay's `sha256Hex` over well-formed UTF-8. */
export function sourceContentSha256(text: string): { sha: string; clean: string; bytes: number } {
  const clean = wellFormed(text);
  const buf = Buffer.from(clean, "utf8");
  const sha = createHash("sha256").update(buf).digest("hex");
  return { sha, clean, bytes: buf.byteLength };
}

function touchMemory(sha: string, entry: MemoryBlob): void {
  memoryCache.delete(sha);
  memoryCache.set(sha, entry);
}

function touchDiskRef(sha: string, ref: DiskRef): void {
  diskRefs.delete(sha);
  diskRefs.set(sha, ref);
  while (diskRefs.size > DISK_REF_MAX_ENTRIES) {
    const oldest = diskRefs.keys().next().value;
    if (oldest === undefined) break;
    diskRefs.delete(oldest);
  }
}

/** Enforces bounded LRU limits (`maxEntries`, `maxBytes`) on the in-memory source cache. */
export function trimWorkshopSourceCache(maxEntries = SOURCE_CACHE_MAX_ENTRIES, maxBytes = SOURCE_CACHE_MAX_BYTES): number {
  let evicted = 0;
  while (memoryCache.size > maxEntries || memoryBytes > maxBytes) {
    const oldest = memoryCache.entries().next().value as [string, MemoryBlob] | undefined;
    if (!oldest) break;
    const [sha, entry] = oldest;
    memoryCache.delete(sha);
    memoryBytes = Math.max(0, memoryBytes - entry.bytes);
    evicted++;
  }
  return evicted;
}

/** Stores well-formed text in the bounded LRU cache and optional disk fallback map, returning its SHA-256 hex. */
export function putWorkshopSourceBlob(
  text: string,
  meta: { owner: string; deviceId?: string; filePath?: string },
  limits: { maxEntries?: number; maxBytes?: number } = {},
): string {
  const { sha, clean, bytes } = sourceContentSha256(text);
  const existing = memoryCache.get(sha);
  if (existing) {
    existing.owners.add(meta.owner);
    if (meta.deviceId) existing.deviceIds.add(meta.deviceId);
    if (meta.filePath) existing.filePath = meta.filePath;
    touchMemory(sha, existing);
  } else {
    const entry: MemoryBlob = {
      text: clean,
      bytes,
      owners: new Set([meta.owner]),
      deviceIds: new Set(meta.deviceId ? [meta.deviceId] : []),
      ...(meta.filePath ? { filePath: meta.filePath } : {}),
    };
    memoryCache.set(sha, entry);
    memoryBytes += bytes;
    trimWorkshopSourceCache(limits.maxEntries ?? SOURCE_CACHE_MAX_ENTRIES, limits.maxBytes ?? SOURCE_CACHE_MAX_BYTES);
  }
  if (meta.filePath) {
    const ref = diskRefs.get(sha) ?? {
      filePath: meta.filePath,
      owners: new Set<string>(),
      deviceIds: new Set<string>(),
    };
    ref.filePath = meta.filePath;
    ref.owners.add(meta.owner);
    if (meta.deviceId) ref.deviceIds.add(meta.deviceId);
    touchDiskRef(sha, ref);
  }
  return sha;
}

/**
 * Encodes a single Workshop source text for a Mac relay request.
 * Returns `"sha256:<hex>"` when the device supports blob caching and the text meets `minBytes`,
 * or returns the original inline `text` verbatim for small texts and older Mac apps.
 */
export function encodeSourceForMac(text: string, ctx: SourceEncodeContext): string {
  const minBytes = ctx.minBytes ?? SOURCE_CACHE_MIN_BYTES;
  if (!text || Buffer.byteLength(text, "utf8") < minBytes) return text;
  if (!canUseSourceCache(ctx.owner, ctx.deviceId, ctx.fixed)) return text;
  const sha = putWorkshopSourceBlob(text, { owner: ctx.owner, deviceId: ctx.deviceId, filePath: ctx.filePath });
  return `sha256:${sha}`;
}

/** Encodes a map of Workshop source files (`filename -> text`) using hash-negotiated caching when supported. */
export function encodeSourcesForMac(files: Record<string, string>, ctx: SourcesEncodeContext): Record<string, string> {
  if (!canUseSourceCache(ctx.owner, ctx.deviceId, ctx.fixed)) return files;
  const out: Record<string, string> = {};
  for (const [name, text] of Object.entries(files)) {
    out[name] = encodeSourceForMac(text, {
      owner: ctx.owner,
      deviceId: ctx.deviceId,
      fixed: ctx.fixed,
      filePath: ctx.filePaths?.get(name),
      minBytes: ctx.minBytes,
    });
  }
  return out;
}

function authorizedFor(device: Pick<Device, "id" | "owner">, owners: ReadonlySet<string>, deviceIds: ReadonlySet<string>): boolean {
  return deviceIds.has(device.id) || owners.has(device.owner);
}

/**
 * Looks up a cached Workshop source blob by `sha` for an authenticated `device`.
 * Checks RAM first (updating LRU recency), then falls back to the verified on-disk source file
 * if the entry was evicted from memory. Returns `null` if unknown, unauthorized, or modified on disk.
 */
export async function lookupWorkshopSourceBlob(device: Pick<Device, "id" | "owner">, sha: string): Promise<string | null> {
  if (!SHA256_RE.test(sha)) return null;
  const mem = memoryCache.get(sha);
  if (mem) {
    if (!authorizedFor(device, mem.owners, mem.deviceIds)) return null;
    touchMemory(sha, mem);
    return mem.text;
  }
  const ref = diskRefs.get(sha);
  if (!ref || !authorizedFor(device, ref.owners, ref.deviceIds)) return null;
  const raw = await readFile(ref.filePath, "utf-8").catch(() => null);
  if (raw === null) return null;
  const computed = sourceContentSha256(raw);
  if (computed.sha !== sha) return null;
  touchDiskRef(sha, ref);
  return computed.clean;
}

/** Current cache metrics for diagnostics and unit tests. */
export function workshopSourceCacheStats(): { entries: number; bytes: number; diskRefs: number } {
  return { entries: memoryCache.size, bytes: memoryBytes, diskRefs: diskRefs.size };
}

/** Clears all capability and cache state (for tests). */
export function resetWorkshopSourceCache(): void {
  deviceBlobSupport.clear();
  memoryCache.clear();
  diskRefs.clear();
  memoryBytes = 0;
}
