import path from "node:path";
import { shortOfReserve } from "./uploads";

/**
 * Synchronous in-flight upload reservation guard.
 * Tracks reserved bytes (per disk path) and optional per-scope counts/bytes before async I/O begins
 * so concurrent uploads cannot race past disk-space floors or per-share caps.
 * Always call `release()` inside `try/finally`.
 */

export interface ReserveQuota {
  /** Scope key for per-share/per-bucket caps (e.g. `workshop-share:<token>`). */
  key: string;
  /** Already persisted item count in this scope. */
  currentCount: number;
  /** Maximum total items allowed in this scope. */
  maxCount: number;
  /** Already persisted byte total in this scope. */
  currentBytes: number;
  /** Maximum total bytes allowed in this scope. */
  maxBytes: number;
}

export interface ReserveUploadRequest {
  /** Directory on the target disk (normalized via `path.resolve`). */
  diskKey: string;
  /** Bytes this upload intends to write. */
  bytes: number;
  /** Currently reported free bytes on `diskKey` (e.g. from `freeBytes`). */
  freeBytes: number;
  /** Optional per-scope file-count and total-bytes cap. */
  quota?: ReserveQuota;
}

export type ReserveUploadResult =
  | { ok: true; release: () => void }
  | { ok: false; reason: "disk_reserve" | "max_files" | "max_bytes" };

const diskBytes = new Map<string, number>();
const scopeCounts = new Map<string, number>();
const scopeBytes = new Map<string, number>();

const addMap = (map: Map<string, number>, key: string, delta: number): void => {
  const next = (map.get(key) ?? 0) + delta;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
};

/** Bytes currently reserved in flight on `diskKey`. */
export const reservedDiskBytes = (diskKey: string): number => diskBytes.get(path.resolve(diskKey)) ?? 0;

/** Count and bytes currently reserved in flight for `key`. */
export const reservedScope = (key: string): { count: number; bytes: number } => ({
  count: scopeCounts.get(key) ?? 0,
  bytes: scopeBytes.get(key) ?? 0,
});

/**
 * Synchronously validates free-space floor (and optional scope count/bytes caps) accounting for
 * all in-flight reservations, and reserves this upload's bytes/count before async I/O.
 */
export function reserveUpload(req: ReserveUploadRequest): ReserveUploadResult {
  const { bytes, freeBytes, quota } = req;
  if (quota) {
    const inFlightCount = scopeCounts.get(quota.key) ?? 0;
    if (quota.currentCount + inFlightCount + 1 > quota.maxCount) {
      return { ok: false, reason: "max_files" };
    }
    const inFlightScopeBytes = scopeBytes.get(quota.key) ?? 0;
    if (quota.currentBytes + inFlightScopeBytes + bytes > quota.maxBytes) {
      return { ok: false, reason: "max_bytes" };
    }
  }
  const disk = path.resolve(req.diskKey);
  const inFlightDiskBytes = diskBytes.get(disk) ?? 0;
  if (shortOfReserve(freeBytes, bytes, inFlightDiskBytes)) {
    return { ok: false, reason: "disk_reserve" };
  }

  addMap(diskBytes, disk, bytes);
  if (quota) {
    addMap(scopeCounts, quota.key, 1);
    addMap(scopeBytes, quota.key, bytes);
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    addMap(diskBytes, disk, -bytes);
    if (quota) {
      addMap(scopeCounts, quota.key, -1);
      addMap(scopeBytes, quota.key, -bytes);
    }
  };
  return { ok: true, release };
}

const initLocks = new Map<string, Promise<void>>();

/**
 * Serializes upload initialization (free-space + pending-bytes scan + state.json creation)
 * per resolved disk path so concurrent uploads across endpoints cannot read stale pending totals.
 */
export async function withUploadInitLock<T>(diskKey: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(diskKey);
  const prev = initLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const next = prev.then(() => gate);
  initLocks.set(key, next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (initLocks.get(key) === next) initLocks.delete(key);
  }
}

/** Clears all in-flight reservations (tests only). */
export function resetUploadReservesForTest(): void {
  diskBytes.clear();
  scopeCounts.clear();
  scopeBytes.clear();
  initLocks.clear();
}
