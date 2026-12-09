import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Device } from "../contracts/providers";
import { canClaimFor, deviceOf, devicesForActor, isOnline, listDevices } from "./lib/devices";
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
const SHA256_REF_RE = /^sha256:([0-9a-f]{64})$/;

interface StoredClaim {
  actor: string;
  workspaceId?: string | null;
  workspaceIds?: string[];
}

interface BlobAuth {
  owners: Set<string>;
  deviceIds: Set<string>;
  claims: Map<string, StoredClaim>;
}

interface MemoryBlob extends BlobAuth {
  text: string;
  bytes: number;
  filePath?: string;
}

interface DiskRef extends BlobAuth {
  filePath: string;
}

export interface SourceCachePoolOpts {
  workspaceId?: string | null;
  workspaceIds?: ReadonlyArray<string | null | undefined>;
  candidateDeviceIds?: Iterable<string>;
}

export interface SourceEncodeContext extends SourceCachePoolOpts {
  owner: string;
  deviceId?: string;
  fixed?: boolean;
  filePath?: string;
  minBytes?: number;
  pin?: SourcePin;
}

export interface SourcesEncodeContext extends SourceCachePoolOpts {
  owner: string;
  deviceId?: string;
  fixed?: boolean;
  filePaths?: ReadonlyMap<string, string>;
  minBytes?: number;
  pin?: SourcePin;
}

/**
 * The sources one turn or read encodes, held until `release()` (its `finally`). The shared LRU may drop them meanwhile;
 * a failover Mac or a blob fetch in the same turn still gets the text.
 */
export interface SourcePin {
  add(sha: string, text: string, meta: { owner: string } & SourceCachePoolOpts & { deviceId?: string }): void;
  release(): void;
}

interface PinnedBlob {
  text: string;
  auth: BlobAuth;
  holders: number;
}

const deviceBlobSupport = new Map<string, boolean>();
const memoryCache = new Map<string, MemoryBlob>();
const pinnedBlobs = new Map<string, PinnedBlob>();
const diskRefs = new Map<string, DiskRef>();
let memoryBytes = 0;

/** Opens a pin for one turn or read; every source it encodes is kept until `release()`, which is idempotent. */
export function openSourcePin(): SourcePin {
  const held = new Set<string>();
  let open = true;
  return {
    add(sha, text, meta) {
      if (!open) return;
      let pinned = pinnedBlobs.get(sha);
      if (!pinned) {
        pinned = { text, auth: { owners: new Set(), deviceIds: new Set(), claims: new Map() }, holders: 0 };
        pinnedBlobs.set(sha, pinned);
      }
      recordBlobAuth(pinned.auth, meta);
      if (!held.has(sha)) {
        held.add(sha);
        pinned.holders++;
      }
    },
    release() {
      if (!open) return;
      open = false;
      for (const sha of held) {
        const pinned = pinnedBlobs.get(sha);
        if (pinned && --pinned.holders <= 0) pinnedBlobs.delete(sha);
      }
      held.clear();
    },
  };
}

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
 * Requires the targeted device to advertise `blobs: true`. When fallback to another online device is
 * allowed (`!fixed`), also verifies that every online candidate device (personal or shared workspace
 * pool) supports `blobs: true`, guaranteeing older Mac apps never receive an unresolved hash reference.
 */
export function canUseSourceCache(owner: string, deviceId?: string, fixed = false, pool?: SourceCachePoolOpts): boolean {
  if (!deviceId || !deviceSupportsSourceCache(deviceId)) return false;
  if (fixed) return true;
  const seen = new Set<string>([deviceId]);
  const checkOnline = (id: string): boolean => {
    if (!id || seen.has(id)) return true;
    seen.add(id);
    return !isOnline(id) || deviceSupportsSourceCache(id);
  };
  if (pool?.candidateDeviceIds) {
    for (const id of pool.candidateDeviceIds) {
      if (!checkOnline(id)) return false;
    }
  }
  const wsTarget = pool?.workspaceIds ?? pool?.workspaceId;
  for (const d of devicesForActor(owner, wsTarget, (x) => x.id !== deviceId && isOnline(x.id))) {
    if (!checkOnline(d.id)) return false;
  }
  for (const d of listDevices((x) => x.owner === owner && x.id !== deviceId && isOnline(x.id))) {
    if (!checkOnline(d.id)) return false;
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

function recordBlobAuth(
  target: BlobAuth,
  meta: { owner: string } & SourceCachePoolOpts & { deviceId?: string },
): void {
  target.owners.add(meta.owner);
  if (meta.deviceId) target.deviceIds.add(meta.deviceId);
  if (meta.candidateDeviceIds) {
    for (const id of meta.candidateDeviceIds) {
      if (id) target.deviceIds.add(id);
    }
  }
  const wsIds = (meta.workspaceIds ?? []).filter((x): x is string => typeof x === "string" && x.length > 0);
  const wsId = typeof meta.workspaceId === "string" && meta.workspaceId.length > 0 ? meta.workspaceId : null;
  const key = `${meta.owner}\0${wsId ?? ""}\0${wsIds.join(",")}`;
  if (!target.claims.has(key)) {
    target.claims.set(key, {
      actor: meta.owner,
      ...(wsId ? { workspaceId: wsId } : {}),
      ...(wsIds.length ? { workspaceIds: wsIds } : {}),
    });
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
  meta: { owner: string; deviceId?: string; filePath?: string } & SourceCachePoolOpts,
  limits: { maxEntries?: number; maxBytes?: number } = {},
): string {
  const { sha, clean, bytes } = sourceContentSha256(text);
  const existing = memoryCache.get(sha);
  if (existing) {
    recordBlobAuth(existing, meta);
    if (meta.filePath) existing.filePath = meta.filePath;
    touchMemory(sha, existing);
  } else {
    const entry: MemoryBlob = {
      text: clean,
      bytes,
      owners: new Set(),
      deviceIds: new Set(),
      claims: new Map(),
      ...(meta.filePath ? { filePath: meta.filePath } : {}),
    };
    recordBlobAuth(entry, meta);
    memoryCache.set(sha, entry);
    memoryBytes += bytes;
    trimWorkshopSourceCache(limits.maxEntries ?? SOURCE_CACHE_MAX_ENTRIES, limits.maxBytes ?? SOURCE_CACHE_MAX_BYTES);
  }
  if (meta.filePath) {
    const ref: DiskRef = diskRefs.get(sha) ?? {
      filePath: meta.filePath,
      owners: new Set<string>(),
      deviceIds: new Set<string>(),
      claims: new Map<string, StoredClaim>(),
    };
    ref.filePath = meta.filePath;
    recordBlobAuth(ref, meta);
    touchDiskRef(sha, ref);
  }
  return sha;
}

/**
 * Encodes a single Workshop source text for a Mac relay request.
 * Returns `"sha256:<hex>"` when the device pool supports blob caching and the text meets `minBytes`,
 * or returns well-formed inline text for small texts and older Mac apps.
 */
export function encodeSourceForMac(text: string, ctx: SourceEncodeContext): string {
  if (!text) return text;
  const clean = wellFormed(text);
  const minBytes = ctx.minBytes ?? SOURCE_CACHE_MIN_BYTES;
  if (Buffer.byteLength(clean, "utf8") < minBytes) return clean;
  if (!canUseSourceCache(ctx.owner, ctx.deviceId, ctx.fixed, ctx)) return clean;
  const meta = {
    owner: ctx.owner,
    deviceId: ctx.deviceId,
    workspaceId: ctx.workspaceId,
    workspaceIds: ctx.workspaceIds,
    candidateDeviceIds: ctx.candidateDeviceIds,
  };
  const sha = putWorkshopSourceBlob(clean, { ...meta, filePath: ctx.filePath });
  ctx.pin?.add(sha, clean, meta);
  return `sha256:${sha}`;
}

/** Encodes a map of Workshop source files (`filename -> text`) using hash-negotiated caching when supported. */
export function encodeSourcesForMac(files: Record<string, string>, ctx: SourcesEncodeContext): Record<string, string> {
  if (!canUseSourceCache(ctx.owner, ctx.deviceId, ctx.fixed, ctx)) return files;
  const out: Record<string, string> = {};
  for (const [name, text] of Object.entries(files)) {
    out[name] = encodeSourceForMac(text, {
      owner: ctx.owner,
      deviceId: ctx.deviceId,
      fixed: ctx.fixed,
      filePath: ctx.filePaths?.get(name),
      minBytes: ctx.minBytes,
      workspaceId: ctx.workspaceId,
      workspaceIds: ctx.workspaceIds,
      candidateDeviceIds: ctx.candidateDeviceIds,
      pin: ctx.pin,
    });
  }
  return out;
}

function authorizedFor(
  device: Pick<Device, "id" | "owner" | "scope" | "workspaceIds">,
  auth: { owners: ReadonlySet<string>; deviceIds: ReadonlySet<string>; claims: ReadonlyMap<string, StoredClaim> },
): boolean {
  if (auth.deviceIds.has(device.id) || auth.owners.has(device.owner)) return true;
  const full = device.scope !== undefined ? device : (deviceOf(device.id) ?? device);
  for (const claim of auth.claims.values()) {
    if (canClaimFor(full, claim)) return true;
  }
  return false;
}

async function readBlobWithCheck(
  sha: string,
  allow: (auth: { owners: ReadonlySet<string>; deviceIds: ReadonlySet<string>; claims: ReadonlyMap<string, StoredClaim> }) => boolean,
): Promise<string | null> {
  const mem = memoryCache.get(sha);
  if (mem) {
    if (!allow(mem)) return null;
    touchMemory(sha, mem);
    return mem.text;
  }
  const pinned = pinnedBlobs.get(sha);
  if (pinned && allow(pinned.auth)) return pinned.text;
  const ref = diskRefs.get(sha);
  if (!ref || !allow(ref)) return null;
  const raw = await readFile(ref.filePath, "utf-8").catch(() => null);
  if (raw === null) return null;
  const computed = sourceContentSha256(raw);
  if (computed.sha !== sha) return null;
  touchDiskRef(sha, ref);
  return computed.clean;
}

/**
 * Looks up a cached Workshop source blob by `sha` for an authenticated `device`.
 * Checks RAM first (updating LRU recency), then falls back to the verified on-disk source file
 * if the entry was evicted from memory. Returns `null` if unknown, unauthorized, or modified on disk.
 */
export async function lookupWorkshopSourceBlob(
  device: Pick<Device, "id" | "owner" | "scope" | "workspaceIds">,
  sha: string,
): Promise<string | null> {
  if (!SHA256_RE.test(sha)) return null;
  return readBlobWithCheck(sha, (auth) => authorizedFor(device, auth));
}

/**
 * Prepares `files` right before `streamMac` dispatches to `targetDeviceId`:
 * - Authorizes `targetDeviceId` on any referenced Workshop blob when `targetDeviceId` supports `blobs: true`.
 * - Resolves `"sha256:<hex>"` back to inline well-formed text when `targetDeviceId` lacks `blobs: true`
 *   (e.g. an older failover Mac that came online mid-request), preventing literal `"sha256:<hex>"` files.
 */
export async function prepareWorkshopFilesForMac(
  files: Record<string, string> | undefined,
  targetDeviceId: string | undefined,
  ctx?: { actor?: string; sourceDeviceId?: string },
): Promise<Record<string, string> | undefined> {
  if (!files) return files;
  const entries = Object.entries(files);
  if (!entries.some(([, v]) => SHA256_REF_RE.test(v))) return files;
  const targetDev = targetDeviceId ? deviceOf(targetDeviceId) : undefined;
  const callerAllowed = (auth: { owners: ReadonlySet<string>; deviceIds: ReadonlySet<string>; claims: ReadonlyMap<string, StoredClaim> }): boolean =>
    (!!ctx?.actor && auth.owners.has(ctx.actor)) ||
    (!!ctx?.sourceDeviceId && auth.deviceIds.has(ctx.sourceDeviceId)) ||
    (!!targetDev && authorizedFor(targetDev, auth));
  if (deviceSupportsSourceCache(targetDeviceId)) {
    if (targetDeviceId) {
      for (const [, v] of entries) {
        const sha = SHA256_REF_RE.exec(v)?.[1];
        if (!sha) continue;
        const mem = memoryCache.get(sha);
        if (mem && callerAllowed(mem)) mem.deviceIds.add(targetDeviceId);
        const ref = diskRefs.get(sha);
        if (ref && callerAllowed(ref)) ref.deviceIds.add(targetDeviceId);
      }
    }
    return files;
  }
  let changed = false;
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const sha = SHA256_REF_RE.exec(v)?.[1];
    if (!sha) {
      out[k] = v;
      continue;
    }
    const inline = await readBlobWithCheck(sha, callerAllowed);
    // last resort: only a pointer that no open pin or disk file still holds reaches here
    if (inline === null) throw new Error("A Workshop source is no longer available for this computer; run it again.");
    out[k] = inline;
    changed = true;
  }
  return changed ? out : files;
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
  pinnedBlobs.clear();
  memoryBytes = 0;
}
