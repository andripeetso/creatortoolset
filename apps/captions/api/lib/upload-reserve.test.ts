import { afterEach, describe, expect, it } from "vitest";
import { reserveUpload, reservedDiskBytes, reservedScope, resetUploadReservesForTest } from "./upload-reserve";

const MB = 1024 ** 2;
const GB = 1024 * MB;

afterEach(() => {
  resetUploadReservesForTest();
  delete process.env.LIBRARY_DISK_RESERVE_GB;
});

describe("upload-reserve", () => {
  it("blocks concurrent uploads whose combined bytes would cross the disk reserve floor", () => {
    process.env.LIBRARY_DISK_RESERVE_GB = "20";
    // 21 GB free, 20 GB reserve => 1024 MB headroom
    const first = reserveUpload({ diskKey: "/tmp/disk-a", bytes: 600 * MB, freeBytes: 21 * GB });
    expect(first.ok).toBe(true);
    expect(reservedDiskBytes("/tmp/disk-a")).toBe(600 * MB);

    // Second upload sees the same raw freeBytes (21 GB) before first writes, but reserved bytes push it under reserve
    const second = reserveUpload({ diskKey: "/tmp/disk-a", bytes: 600 * MB, freeBytes: 21 * GB });
    expect(second).toEqual({ ok: false, reason: "disk_reserve" });
    expect(reservedDiskBytes("/tmp/disk-a")).toBe(600 * MB);

    // A smaller upload that fits the remaining 424 MB headroom still succeeds
    const third = reserveUpload({ diskKey: "/tmp/disk-a", bytes: 300 * MB, freeBytes: 21 * GB });
    expect(third.ok).toBe(true);
    expect(reservedDiskBytes("/tmp/disk-a")).toBe(900 * MB);

    // Releasing is idempotent and restores headroom
    if (first.ok) {
      first.release();
      first.release();
    }
    expect(reservedDiskBytes("/tmp/disk-a")).toBe(300 * MB);
    if (third.ok) third.release();
    expect(reservedDiskBytes("/tmp/disk-a")).toBe(0);

    const afterRelease = reserveUpload({ diskKey: "/tmp/disk-a", bytes: 600 * MB, freeBytes: 21 * GB });
    expect(afterRelease.ok).toBe(true);
    if (afterRelease.ok) afterRelease.release();
  });

  it("enforces per-scope file count and byte caps across concurrent reservations", () => {
    process.env.LIBRARY_DISK_RESERVE_GB = "0";
    const key = "workshop-share:tok-1";

    // 99 persisted files, cap is 100 => only one in-flight upload may proceed
    const a = reserveUpload({
      diskKey: "/tmp/disk-b",
      bytes: 100,
      freeBytes: 10 * GB,
      quota: { key, currentCount: 99, maxCount: 100, currentBytes: 9900, maxBytes: 100_000 },
    });
    expect(a.ok).toBe(true);
    expect(reservedScope(key)).toEqual({ count: 1, bytes: 100 });

    const b = reserveUpload({
      diskKey: "/tmp/disk-b",
      bytes: 100,
      freeBytes: 10 * GB,
      quota: { key, currentCount: 99, maxCount: 100, currentBytes: 9900, maxBytes: 100_000 },
    });
    expect(b).toEqual({ ok: false, reason: "max_files" });
    if (a.ok) a.release();
    expect(reservedScope(key)).toEqual({ count: 0, bytes: 0 });

    // Byte cap: 900 persisted, max 1000 => two 60-byte concurrent uploads cannot both pass
    const c = reserveUpload({
      diskKey: "/tmp/disk-b",
      bytes: 60,
      freeBytes: 10 * GB,
      quota: { key, currentCount: 1, maxCount: 100, currentBytes: 900, maxBytes: 1000 },
    });
    expect(c.ok).toBe(true);

    const d = reserveUpload({
      diskKey: "/tmp/disk-b",
      bytes: 60,
      freeBytes: 10 * GB,
      quota: { key, currentCount: 1, maxCount: 100, currentBytes: 900, maxBytes: 1000 },
    });
    expect(d).toEqual({ ok: false, reason: "max_bytes" });
    expect(reservedScope(key)).toEqual({ count: 1, bytes: 60 });
    expect(reservedDiskBytes("/tmp/disk-b")).toBe(60);

    // Different scope is unaffected on quota, still shares disk bytes
    const other = reserveUpload({
      diskKey: "/tmp/disk-b",
      bytes: 60,
      freeBytes: 10 * GB,
      quota: { key: "workshop-share:tok-2", currentCount: 1, maxCount: 100, currentBytes: 900, maxBytes: 1000 },
    });
    expect(other.ok).toBe(true);
    expect(reservedDiskBytes("/tmp/disk-b")).toBe(120);

    if (c.ok) c.release();
    if (other.ok) other.release();
    expect(reservedDiskBytes("/tmp/disk-b")).toBe(0);
    expect(reservedScope(key)).toEqual({ count: 0, bytes: 0 });
  });

  it("does not reserve scope quota if the disk reserve check fails", () => {
    process.env.LIBRARY_DISK_RESERVE_GB = "10";
    const key = "workshop-share:tok-disk-fail";
    const res = reserveUpload({
      diskKey: "/tmp/disk-c",
      bytes: 1 * GB,
      freeBytes: 10 * GB,
      quota: { key, currentCount: 0, maxCount: 10, currentBytes: 0, maxBytes: 5 * GB },
    });
    expect(res).toEqual({ ok: false, reason: "disk_reserve" });
    expect(reservedScope(key)).toEqual({ count: 0, bytes: 0 });
    expect(reservedDiskBytes("/tmp/disk-c")).toBe(0);
  });
});
