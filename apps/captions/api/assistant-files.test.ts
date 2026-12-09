import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ProbeSummary } from "./library/media/probe";

const dataDir = mkdtempSync(path.join(tmpdir(), "assistant-files-data-"));
const mediaDir = mkdtempSync(path.join(tmpdir(), "assistant-files-media-"));
process.env.DATA_DIR = dataDir;
delete process.env.APP_SECRET;
process.env.CT_LOCAL = "1";

// assistant-files imports go round through boot
await import("./boot");
const { classifyMediaProbe, fileFromPath } = await import("./assistant-files");
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(mediaDir, { recursive: true, force: true });
});

const summary = (over: Partial<ProbeSummary>): ProbeSummary => ({
  width: 0,
  height: 0,
  duration: 0,
  fps: 0,
  vcodec: "",
  pixFmt: "",
  acodec: "",
  format: "",
  rotation: 0,
  ...over,
});

describe("classifyMediaProbe", () => {
  it("classifies video and audio streams by probed metadata rather than extension alone", () => {
    expect(classifyMediaProbe(summary({ vcodec: "h264", acodec: "aac", format: "mov,mp4,m4a,3gp,3g2,mj2", duration: 5, fps: 30 }), "clip.mp4")).toBe("video/mp4");
    expect(classifyMediaProbe(summary({ vcodec: "h264", format: "mpegts", duration: 5, fps: 25 }), "camera.mts")).toBe("video/mp2t");
    expect(classifyMediaProbe(summary({ vcodec: "vp9", format: "matroska,webm", duration: 3, fps: 30 }), "noext")).toBe("video/webm");
    // Audio-only MP4 container classifies as audio/mp4 even with a .mp4 extension
    expect(classifyMediaProbe(summary({ acodec: "aac", format: "mov,mp4,m4a,3gp,3g2,mj2", duration: 12 }), "voice.mp4")).toBe("audio/mp4");
    expect(classifyMediaProbe(summary({ acodec: "flac", format: "flac", duration: 8 }), "master.flac")).toBe("audio/flac");
    // Audio with embedded cover art (attached_pic) still classifies as audio
    expect(classifyMediaProbe(summary({ vcodec: "mjpeg", cover: true, acodec: "mp3", format: "mp3", duration: 40 }), "episode.mp3")).toBe("audio/mpeg");
  });

  it("rejects still images and non-media probes", () => {
    expect(classifyMediaProbe(summary({ vcodec: "png", format: "png_pipe", duration: 0, fps: 0 }), "photo.png")).toBeNull();
    expect(classifyMediaProbe(summary({ vcodec: "mjpeg", format: "image2", duration: 0, fps: 25 }), "photo.jpg")).toBeNull();
    expect(classifyMediaProbe(summary({ format: "tty" }), "notes.txt")).toBeNull();
  });
});

describe.skipIf(!hasFfmpeg)("fileFromPath", () => {
  it("accepts non-standard media extensions and audio-only mp4, and rejects text/image files even with a .mp4 extension", async () => {
    const tsFile = path.join(mediaDir, "tiny-clip.mts");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=25:duration=1", "-c:v", "mpeg2video", "-f", "mpegts", tsFile]);
    const gotTs = await fileFromPath("local", tsFile);
    expect(gotTs).toMatchObject({ name: "tiny-clip.mts", mime: "video/mp2t" });

    const flacFile = path.join(mediaDir, "tiny-voice.flac");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=220:d=1", "-ar", "16000", flacFile]);
    const gotFlac = await fileFromPath("local", flacFile);
    expect(gotFlac).toMatchObject({ name: "tiny-voice.flac", mime: "audio/flac" });

    const audioMp4 = path.join(mediaDir, "audio-only.mp4");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=1", "-c:a", "aac", audioMp4]);
    const gotAudioMp4 = await fileFromPath("local", audioMp4);
    expect(gotAudioMp4).toMatchObject({ name: "audio-only.mp4", mime: "audio/mp4" });

    const fakeMp4 = path.join(mediaDir, "fake.mp4");
    writeFileSync(fakeMp4, "just plain text pretending to be a video\n");
    await expect(fileFromPath("local", fakeMp4)).rejects.toThrow("fake.mp4 isn't a video or a recording.");

    const pngFile = path.join(mediaDir, "still.png");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=32x32:d=1", "-frames:v", "1", pngFile]);
    await expect(fileFromPath("local", pngFile)).rejects.toThrow("still.png isn't a video or a recording.");
  });
});

describe("disk reserve enforcement on assistant file uploads", () => {
  it("serializes concurrent upload inits, accounts for pending multi-part bytes, and returns 507 on receivePart when space is short", async () => {
    const app = (await import("./boot")).default;
    const { freeBytes, PART_SIZE, pendingUploadBytes } = await import("./lib/uploads");

    const freeNow = await freeBytes(dataDir);
    const totalSize = PART_SIZE + 1024;
    expect(freeNow).toBeGreaterThan(totalSize * 2);

    // Pick a reserve floor so ~1.5x totalSize of headroom remains above reserve
    const headroom = Math.floor(totalSize * 1.5);
    const reserveGb = Math.max(0, (freeNow - headroom) / 1024 ** 3);
    const prevReserve = process.env.LIBRARY_DISK_RESERVE_GB;
    process.env.LIBRARY_DISK_RESERVE_GB = reserveGb.toFixed(6);
    try {
      const start = (name: string, size: number) =>
        app.request("/api/assistant/files", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name, mime: "video/mp4", size }),
        });

      // Two concurrent upload inits cannot both fit inside ~1.5x headroom
      const [r1, r2] = await Promise.all([start("take-a.mp4", totalSize), start("take-b.mp4", totalSize)]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 507]);

      const okRes = r1.status === 200 ? r1 : r2;
      const failRes = r1.status === 507 ? r1 : r2;
      expect(await failRes.json()).toMatchObject({ code: "disk_reserve" });
      const { id, partSize } = (await okRes.json()) as { id: string; partSize: number };
      expect(partSize).toBe(PART_SIZE);

      const uploadsRoot = path.join(dataDir, "assistant", "files");
      expect(await pendingUploadBytes(uploadsRoot)).toBe(totalSize);

      // Uploading part 2 (the 1 KiB tail part) reduces remaining pending bytes by 1 KiB
      const partOk = await app.request(`/api/assistant/files/${id}/parts/2`, {
        method: "POST",
        headers: {
          "upload-length": String(totalSize),
          "upload-part-size": String(partSize),
          "content-length": "1024",
        },
        body: new Uint8Array(1024),
      });
      expect(partOk.status).toBe(200);
      expect(await pendingUploadBytes(uploadsRoot)).toBe(totalSize - 1024);

      // If reserve tightens past available disk space, receivePart refuses with 507 before writing
      process.env.LIBRARY_DISK_RESERVE_GB = String(Math.ceil(freeNow / 1024 ** 3) + 100);
      const partDenied = await app.request(`/api/assistant/files/${id}/parts/2`, {
        method: "POST",
        headers: {
          "upload-length": String(totalSize),
          "upload-part-size": String(partSize),
          "content-length": "1024",
        },
        body: new Uint8Array(1024),
      });
      expect(partDenied.status).toBe(507);
      expect(await partDenied.json()).toMatchObject({ code: "disk_reserve" });

      // Cleanup upload
      expect((await app.request(`/api/assistant/files/${id}`, { method: "DELETE" })).status).toBe(200);
      expect(await pendingUploadBytes(uploadsRoot)).toBe(0);
    } finally {
      if (prevReserve === undefined) delete process.env.LIBRARY_DISK_RESERVE_GB;
      else process.env.LIBRARY_DISK_RESERVE_GB = prevReserve;
    }
  });

  it("a part's bytes are held while it streams: a part sent alongside one still streaming is refused when the two leave no room", async () => {
    const app = (await import("./boot")).default;
    const { freeBytes, PART_SIZE } = await import("./lib/uploads");
    const { reservedDiskBytes } = await import("./lib/upload-reserve");
    const freeNow = await freeBytes(dataDir);
    const prevReserve = process.env.LIBRARY_DISK_RESERVE_GB;
    process.env.LIBRARY_DISK_RESERVE_GB = "0";
    try {
      const lastSize = 1024 * 1024;
      const totalSize = PART_SIZE + lastSize;
      const init = await app.request("/api/assistant/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "streaming.mp4", mime: "video/mp4", size: totalSize }),
      });
      const { id } = (await init.json()) as { id: string };
      // room on this disk for one full part and 512 KB more: the first part fits, the second 1 MB part does not beside it
      process.env.LIBRARY_DISK_RESERVE_GB = String((freeNow - PART_SIZE - 512 * 1024) / 1024 ** 3);
      const range = { "upload-length": String(totalSize), "upload-part-size": String(PART_SIZE) };
      // part 1's bytes arrive slowly: it is still streaming when part 2 comes
      let finishFirst: () => void = () => {};
      const slow = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(1024));
          finishFirst = () => {
            controller.enqueue(new Uint8Array(PART_SIZE - 1024));
            controller.close();
          };
        },
      });
      const first = app.request(`/api/assistant/files/${id}/parts/1`, {
        method: "POST",
        headers: { ...range, "content-length": String(PART_SIZE) },
        body: slow,
        duplex: "half",
      } as RequestInit);
      for (let i = 0; i < 500 && reservedDiskBytes(dataDir) === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(reservedDiskBytes(dataDir)).toBe(PART_SIZE);

      const second = await app.request(`/api/assistant/files/${id}/parts/2`, {
        method: "POST",
        headers: { ...range, "content-length": String(lastSize) },
        body: new Uint8Array(lastSize),
      });
      expect(second.status).toBe(507);

      finishFirst();
      expect((await first).status).toBe(200);
      expect((await app.request(`/api/assistant/files/${id}`, { method: "DELETE" })).status).toBe(200);
    } finally {
      if (prevReserve === undefined) delete process.env.LIBRARY_DISK_RESERVE_GB;
      else process.env.LIBRARY_DISK_RESERVE_GB = prevReserve;
    }
  });

  it("a tab that closed after the last part finds the file whole: parts lists them all, a repeated part is taken, complete joins once", async () => {
    const app = (await import("./boot")).default;
    const { PART_SIZE } = await import("./lib/uploads");
    const prevReserve = process.env.LIBRARY_DISK_RESERVE_GB;
    process.env.LIBRARY_DISK_RESERVE_GB = "0";
    try {
      const totalSize = PART_SIZE + 1024;
      const init = await app.request("/api/assistant/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "whole.mp4", mime: "video/mp4", size: totalSize }),
      });
      const { id } = (await init.json()) as { id: string };
      writeFileSync(path.join(dataDir, "assistant", "files", "local", id, "parts", "1"), Buffer.alloc(PART_SIZE));
      const last = () =>
        app.request(`/api/assistant/files/${id}/parts/2`, {
          method: "POST",
          headers: { "upload-length": String(totalSize), "upload-part-size": String(PART_SIZE), "content-length": "1024" },
          body: new Uint8Array(1024),
        });
      expect((await last()).status).toBe(200);
      const parts = await app.request(`/api/assistant/files/${id}/parts`);
      expect(parts.status).toBe(200);
      expect(await parts.json()).toEqual({ partSize: PART_SIZE, parts: [1, 2] });
      // the last part again (its answer was lost): taken, not an error
      expect((await last()).status).toBe(200);
      const done = await app.request(`/api/assistant/files/${id}/complete`, { method: "POST" });
      expect(done.status).toBe(200);
      expect(await done.json()).toMatchObject({ id, size: totalSize });
      expect((await app.request(`/api/assistant/files/${id}`, { method: "DELETE" })).status).toBe(200);
      expect((await app.request(`/api/assistant/files/${id}/parts`)).status).toBe(404);
    } finally {
      if (prevReserve === undefined) delete process.env.LIBRARY_DISK_RESERVE_GB;
      else process.env.LIBRARY_DISK_RESERVE_GB = prevReserve;
    }
  });

  it("propagates finishUpload errors (e.g. 507) from PUT /api/upload/:token/:partNumber on the final part", async () => {
    const app = (await import("./boot")).default;
    const { env } = await import("./lib/env");
    const { uploadLink } = await import("./assistant-files");
    const { freeBytes, startUpload } = await import("./lib/uploads");
    const { randomUUID } = await import("node:crypto");

    const prevSecret = env.appSecret;
    const prevReserve = process.env.LIBRARY_DISK_RESERVE_GB;
    env.appSecret = "assistant-files-upload-link-test-secret";
    const id = randomUUID();
    const partsDir = path.join(dataDir, "assistant", "files", "local", id, "parts");
    try {
      const part1Size = 10 * 1024 * 1024;
      const part2Size = 1024;
      const totalSize = part1Size + part2Size;
      await startUpload(partsDir, { total: totalSize, partSize: part1Size, name: "tiny-acro.mp4", mime: "video/mp4", owner: "local" });
      writeFileSync(path.join(partsDir, "1"), Buffer.alloc(part1Size));

      const freeNow = await freeBytes(dataDir);
      expect(freeNow).toBeGreaterThan(totalSize * 2);
      // Leave ~5 MiB headroom above reserve: enough for receivePart (1 KiB) to succeed, not enough for assembleParts (10 MiB + 1 KiB)
      const headroom = 5 * 1024 * 1024;
      process.env.LIBRARY_DISK_RESERVE_GB = Math.max(0, (freeNow - headroom) / 1024 ** 3).toFixed(6);

      const token = uploadLink("local", id);
      const res = await app.request(`/api/upload/${token}/2`, {
        method: "PUT",
        headers: { "content-length": String(part2Size) },
        body: new Uint8Array(part2Size),
      });
      expect(res.status).toBe(507);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining("free disk space"), code: "disk_reserve" });

      // POST /api/assistant/files/:id/complete also preserves code: disk_reserve on 507
      env.appSecret = prevSecret;
      const completeRes = await app.request(`/api/assistant/files/${id}/complete`, { method: "POST" });
      expect(completeRes.status).toBe(507);
      expect(await completeRes.json()).toMatchObject({ error: expect.stringContaining("free disk space"), code: "disk_reserve" });
    } finally {
      env.appSecret = prevSecret;
      if (prevReserve === undefined) delete process.env.LIBRARY_DISK_RESERVE_GB;
      else process.env.LIBRARY_DISK_RESERVE_GB = prevReserve;
      rmSync(path.join(dataDir, "assistant", "files", "local", id), { recursive: true, force: true });
    }
  });

  it("accounts for pending multi-part upload bytes across review/uploads and clips roots on init", async () => {
    const app = (await import("./boot")).default;
    const { freeBytes, PART_SIZE, startUpload } = await import("./lib/uploads");

    const reviewPendingDir = path.join(dataDir, "review", "uploads", "rev-pending-1");
    const clipsPendingDir = path.join(dataDir, "clips", "clip-pending-1", "upload.parts");
    const prevReserve = process.env.LIBRARY_DISK_RESERVE_GB;
    const chunk = 10 * 1024 * 1024;
    let createdId: string | undefined;
    try {
      await startUpload(reviewPendingDir, { total: chunk, partSize: PART_SIZE, name: "review-cut.mp4", mime: "video/mp4", owner: "local" });
      await startUpload(clipsPendingDir, { total: chunk, partSize: PART_SIZE, name: "clip-note.webm", mime: "video/webm", owner: "local" });

      const freeNow = await freeBytes(dataDir);
      expect(freeNow).toBeGreaterThan(chunk * 4);
      // 25 MiB headroom: fits 10 MiB alone, but not with 20 MiB already pending in review/uploads + clips
      const headroom = Math.floor(chunk * 2.5);
      process.env.LIBRARY_DISK_RESERVE_GB = Math.max(0, (freeNow - headroom) / 1024 ** 3).toFixed(6);

      const denied = await app.request("/api/assistant/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "tiny-take.mp4", mime: "video/mp4", size: chunk }),
      });
      expect(denied.status).toBe(507);
      expect(await denied.json()).toMatchObject({ code: "disk_reserve" });

      // Once those cross-root pending uploads clear, the same init succeeds
      rmSync(reviewPendingDir, { recursive: true, force: true });
      rmSync(path.dirname(clipsPendingDir), { recursive: true, force: true });
      const allowed = await app.request("/api/assistant/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "tiny-take.mp4", mime: "video/mp4", size: chunk }),
      });
      expect(allowed.status).toBe(200);
      createdId = ((await allowed.json()) as { id: string }).id;
    } finally {
      if (createdId) await app.request(`/api/assistant/files/${createdId}`, { method: "DELETE" });
      rmSync(reviewPendingDir, { recursive: true, force: true });
      rmSync(path.dirname(clipsPendingDir), { recursive: true, force: true });
      if (prevReserve === undefined) delete process.env.LIBRARY_DISK_RESERVE_GB;
      else process.env.LIBRARY_DISK_RESERVE_GB = prevReserve;
    }
  });

  it("skips completed clip frames/ subdirectories in pendingUploadBytes while counting active uploads", async () => {
    const { mkdirSync } = await import("node:fs");
    const { PART_SIZE, pendingUploadBytes, startUpload } = await import("./lib/uploads");

    const clipsRoot = path.join(dataDir, "clips");
    const doneClip = path.join(clipsRoot, "clip-done-frames");
    const framesDir = path.join(doneClip, "frames", "nested");
    const strayNoMeta = path.join(clipsRoot, "clip-frames-only", "frames");
    const activeClipParts = path.join(clipsRoot, "clip-active-1", "upload.parts");
    try {
      mkdirSync(framesDir, { recursive: true });
      writeFileSync(path.join(doneClip, "meta.json"), JSON.stringify({ id: "clip-done-frames" }));
      // Stray state.json buried inside frames/ must be ignored (never walked)
      await startUpload(framesDir, { total: 50 * 1024 * 1024, partSize: PART_SIZE, name: "stray.mp4", mime: "video/mp4", owner: "local" });
      await startUpload(path.join(strayNoMeta, "parts"), { total: 25 * 1024 * 1024, partSize: PART_SIZE, name: "stray2.mp4", mime: "video/mp4", owner: "local" });
      // Active clip upload is still counted accurately
      await startUpload(activeClipParts, { total: 4 * 1024 * 1024, partSize: PART_SIZE, name: "active.webm", mime: "video/webm", owner: "local" });
      writeFileSync(path.join(activeClipParts, "1"), Buffer.alloc(1024 * 1024));

      expect(await pendingUploadBytes(clipsRoot)).toBe(3 * 1024 * 1024);
    } finally {
      rmSync(doneClip, { recursive: true, force: true });
      rmSync(path.dirname(strayNoMeta), { recursive: true, force: true });
      rmSync(path.dirname(activeClipParts), { recursive: true, force: true });
    }
  });

  it("counts pending assistant/files uploads for usernames matching internal directory names (e.g. frames, links)", async () => {
    const { PART_SIZE, pendingUploadBytes, startUpload } = await import("./lib/uploads");

    const assistantRoot = path.join(dataDir, "assistant", "files");
    const framesUserDir = path.join(assistantRoot, "frames", "00000000-0000-4000-8000-000000000001", "parts");
    const linksUserDir = path.join(assistantRoot, "links", "00000000-0000-4000-8000-000000000002", "parts");
    try {
      await startUpload(framesUserDir, { total: 3 * 1024 * 1024, partSize: PART_SIZE, name: "tiny-handstand.mp4", mime: "video/mp4", owner: "frames" });
      await startUpload(linksUserDir, { total: 2 * 1024 * 1024, partSize: PART_SIZE, name: "tiny-roll.mp4", mime: "video/mp4", owner: "links" });
      writeFileSync(path.join(linksUserDir, "1"), Buffer.alloc(512 * 1024));

      expect(await pendingUploadBytes(assistantRoot)).toBe(4.5 * 1024 * 1024);
    } finally {
      rmSync(path.join(assistantRoot, "frames"), { recursive: true, force: true });
      rmSync(path.join(assistantRoot, "links"), { recursive: true, force: true });
    }
  });

  it("propagates finishUpload 507 on POST /:id/parts/:partNumber final part, enforces streaming part bounds, and counts .tmp part files in pendingUploadBytes", async () => {
    const app = (await import("./boot")).default;
    const { freeBytes, pendingUploadBytes, readUploadState, startUpload } = await import("./lib/uploads");
    const { randomUUID } = await import("node:crypto");

    const id = randomUUID();
    const partsDir = path.join(dataDir, "assistant", "files", "local", id, "parts");
    const prevReserve = process.env.LIBRARY_DISK_RESERVE_GB;
    try {
      // Zero or negative total/partSize in corrupted state.json is rejected by readUploadState
      await startUpload(partsDir, { total: 0, partSize: 0, name: "bad.mp4", mime: "video/mp4", owner: "local" });
      expect(await readUploadState(partsDir)).toBeNull();

      const part1Size = 8 * 1024 * 1024;
      const part2Size = 1024;
      const totalSize = part1Size + part2Size;
      await startUpload(partsDir, { total: totalSize, partSize: part1Size, name: "tiny-dock.mp4", mime: "video/mp4", owner: "local" });

      // Active .tmp-* part files already written to disk reduce remaining pendingUploadBytes
      writeFileSync(path.join(partsDir, "1.tmp-123-test"), Buffer.alloc(2 * 1024 * 1024));
      expect(await pendingUploadBytes(partsDir)).toBe(totalSize - 2 * 1024 * 1024);
      rmSync(path.join(partsDir, "1.tmp-123-test"), { force: true });

      // Oversized streaming body for part 2 aborts with 413 instead of writing unbounded bytes
      process.env.LIBRARY_DISK_RESERVE_GB = "0";
      const overStream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new Uint8Array(part2Size + 512));
          ctrl.close();
        },
      });
      const overPart = await app.request(`/api/assistant/files/${id}/parts/2`, {
        method: "POST",
        headers: {
          "upload-length": String(totalSize),
          "upload-part-size": String(part1Size),
          "content-length": String(part2Size),
        },
        body: overStream,
        duplex: "half",
      } as RequestInit);
      expect(overPart.status).toBe(413);

      // Final part via POST /api/assistant/files/:id/parts/2 awaits finishUpload and propagates 507
      writeFileSync(path.join(partsDir, "1"), Buffer.alloc(part1Size));
      const freeNow = await freeBytes(dataDir);
      process.env.LIBRARY_DISK_RESERVE_GB = Math.max(0, (freeNow - 2 * 1024 * 1024) / 1024 ** 3).toFixed(6);
      const finalPart = await app.request(`/api/assistant/files/${id}/parts/2`, {
        method: "POST",
        headers: {
          "upload-length": String(totalSize),
          "upload-part-size": String(part1Size),
          "content-length": String(part2Size),
        },
        body: new Uint8Array(part2Size),
      });
      expect(finalPart.status).toBe(507);
      expect(await finalPart.json()).toMatchObject({ code: "disk_reserve" });
    } finally {
      if (prevReserve === undefined) delete process.env.LIBRARY_DISK_RESERVE_GB;
      else process.env.LIBRARY_DISK_RESERVE_GB = prevReserve;
      rmSync(path.join(dataDir, "assistant", "files", "local", id), { recursive: true, force: true });
    }
  });
});
