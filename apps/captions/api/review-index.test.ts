import { describe, expect, it } from "vitest";
import {
  listReviewFromIndex,
  markReviewIndexBootstrapped,
  openReviewIndexDb,
  rebuildReviewIndexIfEmpty,
  upsertReviewIndex,
} from "./review-index";

describe("review-index bootstrap", () => {
  it("still indexes pre-existing disk videos even when one video is written before the first read", async () => {
    const db = openReviewIndexDb(":memory:");
    try {
      // Simulate a write happening right after upgrade before any read has triggered bootstrap
      upsertReviewIndex({ id: "vid-new", owner: "ana", updatedAt: 200 }, db);

      let scans = 0;
      const scanned = await rebuildReviewIndexIfEmpty(async () => {
        scans++;
        return [
          { id: "vid-old-1", owner: "ana", updatedAt: 100 },
          { id: "vid-old-2", owner: "ana", updatedAt: 150 },
          { id: "vid-new", owner: "ana", updatedAt: 200 },
        ];
      }, db);

      expect(scanned).toBe(2);
      expect(scans).toBe(1);
      expect(listReviewFromIndex({}, db).map((m) => m.id)).toEqual(["vid-new", "vid-old-2", "vid-old-1"]);

      // Once bootstrapped, subsequent calls do not re-scan disk
      const second = await rebuildReviewIndexIfEmpty(async () => {
        scans++;
        return [];
      }, db);
      expect(second).toBe(0);
      expect(scans).toBe(1);
    } finally {
      db.close();
    }
  });

  it("markReviewIndexBootstrapped prevents the first read from redundantly rescanning disk", async () => {
    const db = openReviewIndexDb(":memory:");
    try {
      upsertReviewIndex({ id: "vid-boot", owner: "ana", updatedAt: 300 }, db);
      markReviewIndexBootstrapped(db);

      let scans = 0;
      const scanned = await rebuildReviewIndexIfEmpty(async () => {
        scans++;
        return [{ id: "vid-missed", owner: "ana", updatedAt: 100 }];
      }, db);

      expect(scanned).toBe(0);
      expect(scans).toBe(0);
      expect(listReviewFromIndex({}, db).map((m) => m.id)).toEqual(["vid-boot"]);
    } finally {
      db.close();
    }
  });

  it("skips assets deleted or moved on disk while async scanFn is in flight (no ghost resurrection)", async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");

    const reviewRoot = mkdtempSync(path.join(tmpdir(), "review-index-toctou-"));
    const db = openReviewIndexDb(path.join(reviewRoot, "review-index.db"));
    try {
      mkdirSync(path.join(reviewRoot, "tiny-kept"), { recursive: true });
      writeFileSync(path.join(reviewRoot, "tiny-kept", "meta.json"), JSON.stringify({ id: "tiny-kept" }));
      mkdirSync(path.join(reviewRoot, "tiny-purged"), { recursive: true });
      writeFileSync(path.join(reviewRoot, "tiny-purged", "meta.json"), JSON.stringify({ id: "tiny-purged" }));

      const inserted = await rebuildReviewIndexIfEmpty(async () => {
        // Simulate concurrent permanent purge deleting tiny-purged from disk after scanFn read it
        const snapshot = [
          { id: "tiny-kept", name: "Tiny Acrobatics Kept", owner: "tinyacrobatics", updatedAt: 100 },
          { id: "tiny-purged", name: "Tiny Acrobatics Purged", owner: "tinyacrobatics", updatedAt: 200 },
        ];
        rmSync(path.join(reviewRoot, "tiny-purged"), { recursive: true, force: true });
        return snapshot;
      }, db);

      expect(inserted).toBe(1);
      expect(listReviewFromIndex({ includeTrashed: true }, db).map((m) => m.id)).toEqual(["tiny-kept"]);
    } finally {
      db.close();
      rmSync(reviewRoot, { recursive: true, force: true });
    }
  });
});

