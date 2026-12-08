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
});
