import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AuthVars } from "../../auth";
import { memoryS3 } from "./blob-contract";
import { cachedPath, evictCache, isCachePinned, pinCache, pinResponseStream, saveToCache, unpinCache, withPinnedCache } from "./cache";
import { moveFile } from "./local";

const scratchRoot = process.env.CT_SCRATCH_DIR ?? tmpdir();
const dataDir = mkdtempSync(path.join(scratchRoot, "ws17-reliability-data-"));
process.env.DATA_DIR = dataDir;
process.env.LIBRARY_DISK_RESERVE_GB = "0";

const {
  deleteEditIndex,
  getEditFromIndex,
  getEditIndexCount,
  listEditsFromIndex,
  openEditsIndexDb,
  rebuildEditsIndexIfEmpty,
  upsertEditIndex,
} = await import("../../editor/store-index");
const {
  createBoundedPool,
  deleteReviewIndex,
  getReviewByShareToken,
  getReviewFromIndex,
  getReviewIndexCount,
  listReviewFromIndex,
  openReviewIndexDb,
  rebuildReviewIndexIfEmpty,
  upsertReviewIndex,
} = await import("../../review-index");
const { bunnyBlobs } = await import("./bunny");
const { s3Blobs, s3Client } = await import("./s3");
const { ensureLibraryIndexes, libraryDb, openLibraryDb } = await import("../db");
const { MIGRATIONS } = await import("../schema");
const { audioMixArgs, firstDecodableAudioMap } = await import("../media/probe");
const { atomically, defaultFfmpegConcurrency, fastMediaSlot, heavyMediaSlot } = await import("../media/run");
const { mirrorTo } = await import("../blur-mirror");
const { EMBED_BATCH_SIZE, clearEmbedCache, embedCacheStats, embedTexts, embedVersion, invalidateEmbedCache } = await import("../embed");
const { clearWatchHashCache, hashFileCached, watchHashCacheStats } = await import("../watch");
const { WORKER_IDLE_MS, forgetPlaces, startLibraryWorker, wakeWorker } = await import("../worker");
const { enqueueJob } = await import("../jobs");
const { libraryApp } = await import("../routes");

const tempDirs: string[] = [];
function freshDir(label: string): string {
  const dir = mkdtempSync(path.join(scratchRoot, `ws17-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

afterAll(() => {
  delete process.env.LIBRARY_DISK_RESERVE_GB;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("a) cache pinning & eviction mutex (cache.ts)", () => {
  it("protects pinned files (by path or blob key) with reference counting during eviction", async () => {
    const cacheDir = freshDir("cache-pin");
    const keyA = "libraries/lib1/v/v1/source";
    const keyB = "libraries/lib1/v/v2/source";
    const keyC = "libraries/lib1/v/v3/source";
    const pA = cachedPath(cacheDir, keyA);
    const pB = cachedPath(cacheDir, keyB);
    const pC = cachedPath(cacheDir, keyC);

    await saveToCache(cacheDir, pA, Readable.from(Buffer.alloc(100, 1)), 10_000);
    await saveToCache(cacheDir, pB, Readable.from(Buffer.alloc(100, 2)), 10_000);
    await saveToCache(cacheDir, pC, Readable.from(Buffer.alloc(100, 3)), 10_000);

    // Make A oldest, B middle, C newest
    const now = Date.now() / 1000;
    utimesSync(pA, now - 300, now - 300);
    utimesSync(pB, now - 200, now - 200);
    utimesSync(pC, now - 100, now - 100);

    // Double-pin A by blob key, single-pin B by full path
    pinCache(keyA);
    pinCache(keyA);
    pinCache(pB);
    expect(isCachePinned(pA, cacheDir)).toBe(true);
    expect(isCachePinned(pB, cacheDir)).toBe(true);
    expect(isCachePinned(pC, cacheDir)).toBe(false);

    // Evict down to 100 bytes: A and B are pinned so only C can be evicted
    await evictCache(cacheDir, "", 100);
    expect(existsSync(pA)).toBe(true);
    expect(existsSync(pB)).toBe(true);
    expect(existsSync(pC)).toBe(false);

    // One unpin on A still leaves 1 pin active
    unpinCache(keyA);
    expect(isCachePinned(pA, cacheDir)).toBe(true);
    await evictCache(cacheDir, "", 0);
    expect(existsSync(pA)).toBe(true);
    expect(existsSync(pB)).toBe(true);

    // Release final pins: both A and B are now evictable
    unpinCache(keyA);
    unpinCache(pB);
    expect(isCachePinned(pA, cacheDir)).toBe(false);
    expect(isCachePinned(pB, cacheDir)).toBe(false);
    await evictCache(cacheDir, "", 0);
    expect(existsSync(pA)).toBe(false);
    expect(existsSync(pB)).toBe(false);
  });

  it("withPinnedCache releases pin even when callback throws", async () => {
    const key = "libraries/lib1/v/throw/source";
    await expect(
      withPinnedCache(key, async () => {
        expect(isCachePinned(key)).toBe(true);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(isCachePinned(key)).toBe(false);
  });

  it("serializes concurrent saveToCache + evictCache without ENOENT or temp-file races", async () => {
    const cacheDir = freshDir("cache-race");
    const writes = Array.from({ length: 12 }, (_, i) => {
      const p = cachedPath(cacheDir, `libraries/lib1/v/race-${i % 4}/source`);
      return saveToCache(cacheDir, p, Readable.from(Buffer.alloc(200, i)), 350);
    });
    await expect(Promise.all(writes)).resolves.toHaveLength(12);
    // Simultaneous explicit evictions also complete cleanly without throwing
    await expect(
      Promise.all([
        evictCache(cacheDir, "", 200),
        evictCache(cacheDir, "", 200),
        evictCache(cacheDir, "", 200),
      ]),
    ).resolves.toHaveLength(3);
  });
});

describe("b) EXDEV fallback in moveFile (local.ts)", () => {
  it("falls back to sibling temp copy + atomic rename + unlink on EXDEV for regular files", async () => {
    const dir = freshDir("exdev-file");
    const src = path.join(dir, "src.bin");
    const dst = path.join(dir, "sub", "dst.bin");
    const payload = Buffer.from("cross-volume payload bytes");
    writeFileSync(src, payload);

    const exdevRename = async () => {
      const err = new Error("EXDEV: cross-device link not permitted") as NodeJS.ErrnoException;
      err.code = "EXDEV";
      throw err;
    };

    await moveFile(src, dst, { rename: exdevRename });
    expect(existsSync(src)).toBe(false);
    expect(readFileSync(dst)).toEqual(payload);
  });

  it("preserves symlinks on EXDEV without copying their targets", async () => {
    const dir = freshDir("exdev-symlink");
    const target = path.join(dir, "real-target.mp4");
    const srcLink = path.join(dir, "src-link.mp4");
    const dstLink = path.join(dir, "nested", "dst-link.mp4");
    writeFileSync(target, "video-bytes");
    symlinkSync(target, srcLink);

    const exdevRename = async () => {
      const err = new Error("EXDEV") as NodeJS.ErrnoException;
      err.code = "EXDEV";
      throw err;
    };

    await moveFile(srcLink, dstLink, { rename: exdevRename });
    expect(existsSync(srcLink)).toBe(false);
    expect(lstatSync(dstLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(dstLink)).toBe(target);
  });

  it("rethrows non-EXDEV rename errors without copying", async () => {
    const dir = freshDir("exdev-err");
    const src = path.join(dir, "src.bin");
    const dst = path.join(dir, "dst.bin");
    writeFileSync(src, "keep");
    let copied = false;

    await expect(
      moveFile(src, dst, {
        rename: async () => {
          const err = new Error("EACCES") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        },
        copyFile: async () => {
          copied = true;
        },
      }),
    ).rejects.toThrow("EACCES");
    expect(copied).toBe(false);
    expect(existsSync(src)).toBe(true);
  });
});

describe("c) S3 parallel multipart upload + per-part retries + abort (s3.ts)", () => {
  const s3Place = {
    endpoint: "http://127.0.0.1:1",
    region: "us-east-1",
    bucket: "test-bucket",
    pathStyle: true,
    accessKey: "ak",
    secretKey: "sk",
  };

  it("uploads parts concurrently up to concurrency limit, retries transient failures, and completes in order", async () => {
    const dir = freshDir("s3-parallel");
    const file = path.join(dir, "video.bin");
    const payload = Buffer.from(Array.from({ length: 100 }, (_, i) => i % 251));
    writeFileSync(file, payload);

    const client = s3Client(s3Place);
    let inFlight = 0;
    let maxInFlight = 0;
    const partFailures = new Map<number, number>();
    const uploadedParts = new Map<number, Buffer>();
    let completedOrder: number[] = [];
    let aborted = false;

    client.send = (async (cmd: unknown) => {
      if (cmd instanceof CreateMultipartUploadCommand) {
        return { UploadId: "mp-1" };
      }
      if (cmd instanceof UploadPartCommand) {
        const num = cmd.input.PartNumber!;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        try {
          // Simulate transient 503 on part 3's first two attempts
          if (num === 3 && (partFailures.get(num) ?? 0) < 2) {
            partFailures.set(num, (partFailures.get(num) ?? 0) + 1);
            const err = new Error("ServiceUnavailable") as Error & { $metadata?: { httpStatusCode?: number } };
            err.$metadata = { httpStatusCode: 503 };
            throw err;
          }
          uploadedParts.set(num, Buffer.from(cmd.input.Body as Buffer));
          return { ETag: `"etag-${num}"` };
        } finally {
          inFlight--;
        }
      }
      if (cmd instanceof CompleteMultipartUploadCommand) {
        completedOrder = (cmd.input.MultipartUpload?.Parts ?? []).map((p) => p.PartNumber!);
        return {};
      }
      if (cmd instanceof AbortMultipartUploadCommand) {
        aborted = true;
        return {};
      }
      return {};
    }) as never;

    const store = s3Blobs(client, s3Place.bucket, path.join(dir, "cache"), {
      cacheBytes: 1024,
      partBytes: 10,
      concurrency: 4,
      maxRetries: 3,
      retryBaseMs: 5,
    });

    const result = await store.put("libraries/lib1/v/v1/source", file);
    expect(result).toEqual({ bytes: 100 });
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(partFailures.get(3)).toBe(2);
    expect(aborted).toBe(false);
    expect(completedOrder).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const reassembled = Buffer.concat(completedOrder.map((n) => uploadedParts.get(n)!));
    expect(reassembled).toEqual(payload);
    expect(existsSync(file)).toBe(false);
  });

  it("aborts multipart upload cleanly on permanent non-retryable 403 error", async () => {
    const dir = freshDir("s3-abort");
    const file = path.join(dir, "video.bin");
    writeFileSync(file, Buffer.alloc(40, 7));

    const client = s3Client(s3Place);
    let attemptsPart2 = 0;
    let abortedUploadId: string | undefined;

    client.send = (async (cmd: unknown) => {
      if (cmd instanceof CreateMultipartUploadCommand) return { UploadId: "mp-abort" };
      if (cmd instanceof UploadPartCommand) {
        if (cmd.input.PartNumber === 2) {
          attemptsPart2++;
          const err = new Error("AccessDenied") as Error & { $metadata?: { httpStatusCode?: number } };
          err.$metadata = { httpStatusCode: 403 };
          throw err;
        }
        return { ETag: `"e-${cmd.input.PartNumber}"` };
      }
      if (cmd instanceof AbortMultipartUploadCommand) {
        abortedUploadId = cmd.input.UploadId;
        return {};
      }
      return {};
    }) as never;

    const store = s3Blobs(client, s3Place.bucket, path.join(dir, "cache"), {
      cacheBytes: 1024,
      partBytes: 10,
      concurrency: 2,
      maxRetries: 3,
      retryBaseMs: 5,
    });

    await expect(store.put("libraries/lib1/v/v2/source", file)).rejects.toThrow("AccessDenied");
    expect(attemptsPart2).toBe(1); // fail fast on 403 without retrying
    expect(abortedUploadId).toBe("mp-abort");
  });
});

describe("d) Bunny streaming PUT in bounded chunks + retry (bunny.ts)", () => {
  async function startMockBunny(handler: (req: IncomingMessage, res: ServerResponse) => void) {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return {
      origin: `http://127.0.0.1:${port}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it("streams a large file in bounded chunks and retries transient 503 errors", async () => {
    const dir = freshDir("bunny-stream");
    const file = path.join(dir, "big.bin");
    // 1 MiB file streamed in 64 KiB chunks
    const payload = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    writeFileSync(file, payload);
    const expectedHash = createHash("sha256").update(payload).digest("hex");

    let attempts = 0;
    let receivedChunks = 0;
    let receivedHash = "";
    let receivedContentLength = 0;

    const mock = await startMockBunny((req, res) => {
      attempts++;
      const hash = createHash("sha256");
      let chunks = 0;
      req.on("data", (chunk: Buffer) => {
        chunks++;
        hash.update(chunk);
      });
      req.on("end", () => {
        if (attempts === 1) {
          res.writeHead(503);
          res.end("temporary overload");
          return;
        }
        receivedChunks = chunks;
        receivedHash = hash.digest("hex");
        receivedContentLength = Number(req.headers["content-length"] ?? 0);
        res.writeHead(201);
        res.end();
      });
    });

    try {
      const store = bunnyBlobs(
        { zone: "z1", accessKey: "secret", origin: mock.origin },
        path.join(dir, "cache"),
        { cacheBytes: 1024, chunkBytes: 64 * 1024, maxRetries: 2, retryBaseMs: 5 },
      );
      const r = await store.put("libraries/lib1/v/v1/source", file, { contentType: "video/mp4" });
      expect(r).toEqual({ bytes: payload.length });
      expect(attempts).toBe(2);
      expect(receivedChunks).toBeGreaterThan(1);
      expect(receivedContentLength).toBe(payload.length);
      expect(receivedHash).toBe(expectedHash);
      expect(existsSync(file)).toBe(false);
    } finally {
      await mock.close();
    }
  });

  it("fails fast on non-retryable 403 without retrying", async () => {
    const dir = freshDir("bunny-403");
    const file = path.join(dir, "clip.bin");
    writeFileSync(file, "denied");
    let attempts = 0;

    const mock = await startMockBunny((req, res) => {
      attempts++;
      req.resume();
      req.on("end", () => {
        res.writeHead(403);
        res.end("forbidden");
      });
    });

    try {
      const store = bunnyBlobs(
        { zone: "z1", accessKey: "bad", origin: mock.origin },
        path.join(dir, "cache"),
        { cacheBytes: 1024, maxRetries: 3, retryBaseMs: 5 },
      );
      await expect(store.put("libraries/lib1/v/v2/source", file)).rejects.toThrow("403");
      expect(attempts).toBe(1);
      expect(existsSync(file)).toBe(true);
    } finally {
      await mock.close();
    }
  });
});

describe("e) non-blocking finishDirect returns 202 without S3 GetObject (routes.ts)", () => {
  it("completes direct upload with HEAD-only verification, returns 202 processing:true, and deduplicates repeat uploads", async () => {
    const bucketEnv = {
      LIBRARY_S3_BUCKET: "ws17-direct-bucket",
      LIBRARY_S3_ACCESS_KEY: "test-ak",
      LIBRARY_S3_SECRET_KEY: "test-sk",
      LIBRARY_S3_ENDPOINT: "http://127.0.0.1:1",
      LIBRARY_S3_REGION: "us-east-1",
      LIBRARY_S3_FORCE_PATH_STYLE: "true",
    };
    Object.assign(process.env, bucketEnv);

    const bucket = memoryS3();
    vi.spyOn(S3Client.prototype, "send").mockImplementation(bucket.send as never);

    libraryDb()
      .prepare(
        "INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, storage_config, settings, created_at) VALUES ('lib_ws17_s3', 'ws17-owner', 'WS17 S3', 's3', '{\"mode\":\"server\"}', '{\"upload\":\"all\"}', 0)",
      )
      .run();

    const app = new Hono<{ Variables: AuthVars }>();
    app.use(async (c, next) => {
      c.set("user", { username: c.req.header("x-user") ?? "", role: "user" } as never);
      return next();
    });
    app.route("/api/library", libraryApp);

    const headers = { "x-user": "ws17-owner", "content-type": "application/json" };
    const browser = s3Client({
      endpoint: "http://127.0.0.1:1",
      region: "us-east-1",
      bucket: "ws17-direct-bucket",
      pathStyle: true,
      accessKey: "test-ak",
      secretKey: "test-sk",
    });

    const payload = Buffer.from("direct upload payload without server GET");
    const initRes = await app.request("/api/library/lib_ws17_s3/uploads", {
      method: "POST",
      headers,
      body: JSON.stringify({ filename: "Clip.mp4", size: payload.length }),
    });
    const init = (await initRes.json()) as { id: string; direct: { urls: string[] } };
    const key = `libraries/lib_ws17_s3/v/${init.id}/source`;
    const uploadId = new URL(init.direct.urls[0]!).searchParams.get("uploadId")!;
    const uploaded = (await browser.send(
      new UploadPartCommand({
        Bucket: "ws17-direct-bucket",
        Key: key,
        UploadId: uploadId,
        PartNumber: 1,
        Body: payload,
      }),
    )) as { ETag: string };

    bucket.log.length = 0;
    const finishRes = await app.request(`/api/library/uploads/${init.id}/finish`, {
      method: "POST",
      headers,
      body: JSON.stringify({ parts: [{ number: 1, etag: uploaded.ETag }] }),
    });
    const body = (await finishRes.json()) as { assetId: string; versionId: string; processing: boolean };
    expect(body).toEqual({ assetId: expect.any(String), versionId: init.id, processing: true });
    expect(finishRes.status).toBe(202);

    // Verified via HEAD only — zero GetObjectCommand calls!
    expect(bucket.log).toContain("CompleteMultipartUploadCommand");
    expect(bucket.log).toContain("HeadObjectCommand");
    expect(bucket.log).not.toContain("GetObjectCommand");

    // Provisional etag hash stored and probe job queued
    const ver = libraryDb().prepare("SELECT sha256 FROM asset_versions WHERE id = ?").get(init.id) as { sha256: string };
    expect(ver.sha256.startsWith("etag:")).toBe(true);
    const probeJob = libraryDb().prepare("SELECT kind, state FROM jobs WHERE version_id = ? AND kind = 'probe'").get(init.id);
    expect(probeJob).toEqual({ kind: "probe", state: "queued" });

    // Second identical direct upload deduplicates without GetObject
    const init2 = (await (
      await app.request("/api/library/lib_ws17_s3/uploads", {
        method: "POST",
        headers,
        body: JSON.stringify({ filename: "ClipCopy.mp4", size: payload.length }),
      })
    ).json()) as { id: string; direct: { urls: string[] } };
    const key2 = `libraries/lib_ws17_s3/v/${init2.id}/source`;
    const uploadId2 = new URL(init2.direct.urls[0]!).searchParams.get("uploadId")!;
    const uploaded2 = (await browser.send(
      new UploadPartCommand({
        Bucket: "ws17-direct-bucket",
        Key: key2,
        UploadId: uploadId2,
        PartNumber: 1,
        Body: payload,
      }),
    )) as { ETag: string };

    bucket.log.length = 0;
    const dupRes = await app.request(`/api/library/uploads/${init2.id}/finish`, {
      method: "POST",
      headers,
      body: JSON.stringify({ parts: [{ number: 1, etag: uploaded2.ETag }] }),
    });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toEqual({ duplicateOf: body.assetId });
    expect(bucket.log).not.toContain("GetObjectCommand");
    expect(bucket.objects.has(key2)).toBe(false);

    for (const k of Object.keys(bucketEnv)) delete process.env[k];
  });
});

describe("f) standalone SQLite indexes & bounded transcode pool (store-index.ts, review-index.ts)", () => {
  it("indexes AI Editor edits with filtered listing, upsert/delete, and empty-only auto-rebuild", async () => {
    const db = openEditsIndexDb(":memory:");
    try {
      const rebuilt = await rebuildEditsIndexIfEmpty(
        () => [
          { id: "e1", name: "First Edit", createdBy: "alice", workspaceId: "ws1", createdAt: 100, updatedAt: 200 },
          { id: "e2", name: "Second Edit", createdBy: "alice", workspaceId: "ws1", createdAt: 150, updatedAt: 400 },
          { id: "e3", name: "Trashed Edit", createdBy: "alice", workspaceId: "ws1", trashedAt: 500, createdAt: 100, updatedAt: 600 },
          { id: "e4", name: "Bob Edit", createdBy: "bob", workspaceId: "ws2", createdAt: 100, updatedAt: 300 },
        ],
        db,
      );
      expect(rebuilt).toBe(4);
      expect(getEditIndexCount(db)).toBe(4);

      // Rebuilding when non-empty is a no-op
      let scanned = false;
      expect(
        await rebuildEditsIndexIfEmpty(() => {
          scanned = true;
          return [];
        }, db),
      ).toBe(0);
      expect(scanned).toBe(false);

      // Default list excludes trashed, ordered by updated_at DESC
      expect(listEditsFromIndex({ owner: "alice" }, db).map((e) => e.id)).toEqual(["e2", "e1"]);
      expect(listEditsFromIndex({ owner: "alice", trashedOnly: true }, db).map((e) => e.id)).toEqual(["e3"]);
      expect(listEditsFromIndex({ workspaceId: "ws2" }, db).map((e) => e.id)).toEqual(["e4"]);
      expect(listEditsFromIndex({ includeTrashed: true, limit: 2, offset: 1 }, db).map((e) => e.id)).toEqual(["e2", "e4"]);

      // Upsert updates existing row and get retrieves it
      upsertEditIndex({ id: "e1", name: "Renamed", createdBy: "alice", workspaceId: "ws1", createdAt: 100, updatedAt: 900 }, db);
      expect(getEditFromIndex("e1", db)?.name).toBe("Renamed");
      expect(listEditsFromIndex({ owner: "alice" }, db).map((e) => e.id)).toEqual(["e1", "e2"]);

      // Delete removes row
      deleteEditIndex("e2", db);
      expect(getEditFromIndex("e2", db)).toBeNull();
      expect(getEditIndexCount(db)).toBe(3);
    } finally {
      db.close();
    }
  });

  it("indexes Review assets with O(1) indexed share-token lookup, filtered listing, and async rebuild", async () => {
    const db = openReviewIndexDb(":memory:");
    try {
      const count = await rebuildReviewIndexIfEmpty(async () => [
        {
          id: "r1",
          owner: "alice",
          projectId: "proj1",
          workspace: "ws1",
          share: { token: "tok-alpha", enabled: true, download: false },
          approval: { status: "needs_review" },
          updatedAt: 300,
        },
        {
          id: "r2",
          owner: "alice",
          workspace: "ws1",
          share: { token: "tok-beta", enabled: true, download: true },
          approval: { status: "approved" },
          updatedAt: 500,
        },
        {
          id: "r3",
          owner: "alice",
          projectId: "proj1",
          workspace: "ws1",
          deletedAt: 700,
          updatedAt: 700,
        },
      ], db);
      expect(count).toBe(3);
      expect(getReviewIndexCount(db)).toBe(3);

      // O(1) share-token lookup uses the unique partial index
      const plan = db
        .prepare("EXPLAIN QUERY PLAN SELECT meta_json FROM review_assets_index WHERE share_token = ?")
        .all("tok-alpha") as { detail: string }[];
      expect(plan.some((row) => row.detail.includes("idx_review_assets_share_token"))).toBe(true);
      expect(getReviewByShareToken("tok-alpha", db)?.id).toBe("r1");
      expect(getReviewByShareToken("missing-token", db)).toBeNull();

      // Filtered listing (projectId: null returns unfiled top-level assets)
      expect(listReviewFromIndex({ owner: "alice" }, db).map((r) => r.id)).toEqual(["r2", "r1"]);
      expect(listReviewFromIndex({ owner: "alice", projectId: null }, db).map((r) => r.id)).toEqual(["r2"]);
      expect(listReviewFromIndex({ owner: "alice", projectId: "proj1" }, db).map((r) => r.id)).toEqual(["r1"]);
      expect(listReviewFromIndex({ owner: "alice", status: "approved" }, db).map((r) => r.id)).toEqual(["r2"]);
      expect(listReviewFromIndex({ owner: "alice", trashedOnly: true }, db).map((r) => r.id)).toEqual(["r3"]);

      // Update & delete
      upsertReviewIndex({ id: "r1", owner: "alice", projectId: "proj2", shareToken: "tok-gamma", status: "changes", updatedAt: 900 }, db);
      expect(getReviewByShareToken("tok-alpha", db)).toBeNull();
      expect(getReviewByShareToken("tok-gamma", db)?.id).toBe("r1");
      expect(getReviewFromIndex("r1", db)?.projectId).toBe("proj2");

      deleteReviewIndex("r2", db);
      expect(getReviewFromIndex("r2", db)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("createBoundedPool enforces max concurrency, FIFO order, and keyed deduplication", async () => {
    const pool = createBoundedPool(2);
    let active = 0;
    let maxActive = 0;
    const started: number[] = [];

    const tasks = [1, 2, 3, 4, 5].map((id) =>
      pool.run(async () => {
        started.push(id);
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return id * 10;
      }),
    );

    expect(pool.limit).toBe(2);
    expect(pool.active).toBe(2);
    expect(pool.pending).toBe(3);
    expect(await Promise.all(tasks)).toEqual([10, 20, 30, 40, 50]);
    expect(maxActive).toBe(2);
    expect(started).toEqual([1, 2, 3, 4, 5]);

    // Deduplicated keyed enqueue runs fn only once for concurrent callers
    let runs = 0;
    const [a, b, c] = await Promise.all([
      pool.enqueue("asset-1:v1", async () => {
        runs++;
        await new Promise((r) => setTimeout(r, 20));
        return "done";
      }),
      pool.enqueue("asset-1:v1", async () => {
        runs++;
        return "should-not-run";
      }),
      pool.enqueue("asset-1:v1", async () => {
        runs++;
        return "should-not-run-2";
      }),
    ]);
    await pool.drain();
    expect([a, b, c]).toEqual(["done", "done", "done"]);
    expect(runs).toBe(1);
    expect(pool.has("asset-1:v1")).toBe(false);
    expect(pool.size).toBe(0);
  });
});

describe("g) worker wakeup, media slot separation, embed batching/cache, watch hash cache & DB indexes", () => {
  it("ensureLibraryIndexes creates all 13 non-redundant hot indexes and drops redundant UNIQUE duplicates without changing user_version", () => {
    const dir = freshDir("db-idx");
    const db = openLibraryDb(path.join(dir, "test.db"));
    try {
      const versionBefore = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      expect(versionBefore).toBe(MIGRATIONS.length);

      // Simulate a pre-existing DB that still had the 2 redundant indexes
      db.exec("CREATE INDEX IF NOT EXISTS idx_versions_asset_n ON asset_versions(asset_id, n)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_version ON jobs(version_id)");

      ensureLibraryIndexes(db);
      const versionAfter = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      expect(versionAfter).toBe(MIGRATIONS.length);

      const names = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name),
      );
      for (const expected of [
        "idx_assets_lib_trashed_created",
        "idx_assets_lib_kind_trashed",
        "idx_assets_current_version",
        "idx_versions_state",
        "idx_versions_full_sha",
        "idx_jobs_state_kind_run",
        "idx_jobs_library_state",
        "idx_embeddings_model_version",
        "idx_collections_lib_parent",
        "idx_uploads_lib_state_exp",
        "idx_watch_seen_lib_ver",
        "idx_piece_items_piece_pos",
        "idx_pieces_lib_col_trashed",
      ]) {
        expect(names.has(expected)).toBe(true);
      }
      expect(names.has("idx_versions_asset_n")).toBe(false);
      expect(names.has("idx_jobs_version")).toBe(false);
    } finally {
      db.close();
    }
  });

  it("separates fastMediaSlot from saturated heavyMediaSlot and defaults concurrency >= 2", async () => {
    expect(defaultFfmpegConcurrency()).toBeGreaterThanOrEqual(2);

    const prev = process.env.FFMPEG_CONCURRENCY;
    process.env.FFMPEG_CONCURRENCY = "1";
    let releaseHeavy!: () => void;
    const heavyGate = new Promise<void>((r) => {
      releaseHeavy = r;
    });
    const heavyStarted = new Promise<void>((resolve) => {
      void heavyMediaSlot(async () => {
        resolve();
        await heavyGate;
      });
    });

    try {
      await heavyStarted;
      // While the sole heavy slot is occupied, fastMediaSlot completes immediately without blocking
      const t0 = Date.now();
      const fastResult = await fastMediaSlot(async () => "thumb-ready");
      expect(fastResult).toBe("thumb-ready");
      expect(Date.now() - t0).toBeLessThan(200);
    } finally {
      releaseHeavy();
      if (prev === undefined) delete process.env.FFMPEG_CONCURRENCY;
      else process.env.FFMPEG_CONCURRENCY = prev;
    }
  });

  it("wakeWorker immediately wakes idle worker loops well before the 30s fallback timer", async () => {
    expect(WORKER_IDLE_MS).toBe(30_000);
    const prevLocal = process.env.CT_LOCAL;
    process.env.CT_LOCAL = "1";
    forgetPlaces();
    const d = libraryDb();
    d.prepare(
      "INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_wake', 'owner-wake', 'Wake', 'local', '{\"upload\":\"all\"}', 0)",
    ).run();
    d.prepare(
      "INSERT OR IGNORE INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('a_wake', 'lib_wake', 'video', 'Wake', 'v_wake', 'owner-wake', 0)",
    ).run();
    d.prepare(
      "INSERT OR IGNORE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('v_wake', 'a_wake', 1, 'libraries/lib_wake/v/v_wake/source', 10, 'sha_wake', 'processing', 'owner-wake', 0)",
    ).run();

    const stop = startLibraryWorker();
    try {
      // Let all lanes hit their idle wait (30s safety timer)
      await new Promise((r) => setTimeout(r, 80));

      const t0 = Date.now();
      enqueueJob(d, "lib_wake", "v_wake", "probe", "owner-wake");
      wakeWorker();

      // Wait until worker wakes up and attempts/claims the job (well before 30s WORKER_IDLE_MS)
      let touched = false;
      while (Date.now() - t0 < 2000) {
        const row = d
          .prepare("SELECT state, attempts, error FROM jobs WHERE version_id = 'v_wake' AND kind = 'probe'")
          .get() as { state: string; attempts: number; error: string | null } | undefined;
        if (row && (row.attempts > 0 || row.state !== "queued" || row.error !== null)) {
          touched = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(touched).toBe(true);
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      await stop();
      if (prevLocal === undefined) delete process.env.CT_LOCAL;
      else process.env.CT_LOCAL = prevLocal;
      forgetPlaces();
    }
  });

  it("embedTexts batches requests at EMBED_BATCH_SIZE (64) and vector cache tracks stats cleanly", async () => {
    expect(EMBED_BATCH_SIZE).toBe(64);
    const batchSizes: number[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as { input: string[] };
      batchSizes.push(parsed.input.length);
      return new Response(
        JSON.stringify({
          data: parsed.input.map((_, idx) => ({ index: idx, embedding: [idx + 0.5, 1] })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const inputs = Array.from({ length: 130 }, (_, i) => `chunk text number ${i}`);
    const vecs = await embedTexts(inputs, { key: "test-key", model: "text-embedding-3-small" });
    expect(vecs).toHaveLength(130);
    expect(batchSizes).toEqual([64, 64, 2]);

    clearEmbedCache();
    invalidateEmbedCache("v-none");
    expect(embedCacheStats()).toEqual({ size: 0, maxSize: 4000, hits: 0, misses: 0 });
  });

  it("hashFileCached returns cached hash on matching (size, mtime) and recomputes when file changes", async () => {
    clearWatchHashCache();
    const dir = freshDir("watch-hash");
    const file = path.join(dir, "clip.mp4");
    await writeFile(file, "first version bytes");

    const first = await hashFileCached(file);
    expect(first.cached).toBe(false);
    expect(first.sha256).toBe(createHash("sha256").update("first version bytes").digest("hex"));

    const second = await hashFileCached(file);
    expect(second.cached).toBe(true);
    expect(second.sha256).toBe(first.sha256);

    // Changing content + size invalidates cache
    await writeFile(file, "second longer version bytes!!");
    const third = await hashFileCached(file);
    expect(third.cached).toBe(false);
    expect(third.sha256).toBe(createHash("sha256").update("second longer version bytes!!").digest("hex"));

    expect(watchHashCacheStats()).toMatchObject({ size: 1, hits: 1, misses: 2 });
  });

  it("pinResponseStream holds a cache pin until the streaming response body finishes or cancels", async () => {
    const key = "libraries/lib1/v/v-stream/proxy";
    pinCache(key);
    expect(isCachePinned(key)).toBe(true);

    let push!: (chunk: Uint8Array) => void;
    let end!: () => void;
    const raw = new Response(
      new ReadableStream<Uint8Array>({
        start(ctrl) {
          push = (ch) => ctrl.enqueue(ch);
          end = () => ctrl.close();
        },
      }),
      { status: 200 },
    );
    const wrapped = pinResponseStream(raw, key);
    const reader = wrapped.body!.getReader();
    push(new Uint8Array([1, 2, 3]));
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(isCachePinned(key)).toBe(true);

    end();
    const last = await reader.read();
    expect(last.done).toBe(true);
    expect(isCachePinned(key)).toBe(false);

    // Also releases pin on cancel
    pinCache(key);
    const wrapped2 = pinResponseStream(
      new Response(new ReadableStream({ start() {} }), { status: 200 }),
      key,
    );
    await wrapped2.body!.cancel();
    expect(isCachePinned(key)).toBe(false);
  });

  it("atomically uses distinct temp paths for concurrent writers on the same output path", async () => {
    const dir = freshDir("atomic-uuid");
    const out = path.join(dir, "out.mp4");
    const tmps: string[] = [];
    await Promise.all([
      atomically(out, async (tmp) => {
        tmps.push(tmp);
        await writeFile(tmp, "first");
      }),
      atomically(out, async (tmp) => {
        tmps.push(tmp);
        await writeFile(tmp, "second");
      }),
    ]);
    expect(tmps).toHaveLength(2);
    expect(tmps[0]).not.toBe(tmps[1]);
    expect(tmps[0]!.endsWith(".part.mp4")).toBe(true);
    expect(tmps[1]!.endsWith(".part.mp4")).toBe(true);
  });

  it("audioMixArgs and firstDecodableAudioMap map non-zero decodable audio ordinals (e.g. apac at 0:a:0, aac at 0:a:1)", () => {
    expect(audioMixArgs([])).toEqual([]);
    expect(audioMixArgs([0])).toEqual([]);
    expect(audioMixArgs([1])).toEqual(["-map", "0:a:1"]);
    expect(audioMixArgs([1, 2])).toEqual([
      "-filter_complex",
      "[0:a:1][0:a:2]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[aout]",
      "-map",
      "[aout]",
    ]);
    expect(firstDecodableAudioMap([])).toEqual(["-map", "0:a:0"]);
    expect(firstDecodableAudioMap([1, 2])).toEqual(["-map", "0:a:1"]);
  });

  it("mirrorTo synchronously invalidates embed.ts LRU cache when mirroring embeddings", async () => {
    clearEmbedCache();
    const { saveMyKey } = await import("../../my-keys");
    const dir = freshDir("mirror-embed-cache");
    const db = openLibraryDb(path.join(dir, "lib.db"));
    saveMyKey("local", "OPENAI_API_KEY", "sk-test-mirror");
    // the key's route: a person's own server makes these with its own model (lib/device-embed.ts deviceEmbeds)
    vi.stubEnv("CT_SERVER", "cloud");
    try {
      db.exec(`
        INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_m', 'local', 'M', 'local', '{}', 0);
        INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_m', 'lib_m', 'video', 'Interview with studio guest', 'local', 0);
        INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at)
          VALUES ('ver_orig', 'ast_m', 1, 'k1', 10, 'sha_orig', 'ready', 'local', 0);
        INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, blurred_of, state, created_by, created_at)
          VALUES ('ver_blur', 'ast_m', 2, 'k2', 10, 'sha_blur', 'sha_orig', 'ready', 'local', 1);
      `);
      vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
        new Response(
          JSON.stringify({ data: [{ index: 0, embedding: [0.25, 0.75] }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await embedVersion(db, "ver_blur", "local");
      expect(embedCacheStats().size).toBe(1);

      const origVec = new Float32Array([0.9, 0.1]);
      db.prepare("INSERT INTO embeddings (version_id, chunk, start_s, model, dims, vec) VALUES (?, 0, 0, ?, 2, ?)")
        .run("ver_orig", "text-embedding-3-small", new Uint8Array(origVec.buffer));

      // Mirroring embeddings from original to blurred copy must synchronously evict ver_blur from vectorCache
      mirrorTo(db, "ver_orig", "ver_blur", true);
      expect(embedCacheStats().size).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      db.close();
    }
  });
});
