import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVars } from "./auth";

const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "clips-upload-"));
process.env.DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const { clipsApp } = await import("./clips");

// the signed-in account comes from x-as, so a test can act as a second person
const app = new Hono<{ Variables: AuthVars }>();
app.use("*", async (c, next) => {
  const name = c.req.header("x-as") ?? "ana";
  c.set("user", { username: name, role: "user", cloud: false, off: [] });
  await next();
});
app.route("/api/clips", clipsApp);

const PART = 16 * 1024 * 1024;
const size = PART + 10;

const init = async () => (await app.request("/api/clips/init", json({ name: "Walk.webm", mime: "video/webm", size }))).json() as Promise<{ id: string; partSize: number }>;
const json = (body: unknown, as?: string) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(as ? { "x-as": as } : {}) },
  body: JSON.stringify(body),
});
const sendPart = (id: string, n: number, bytes: Buffer, as?: string) =>
  app.request(`/api/clips/${id}/parts/${n}`, {
    method: "POST",
    headers: {
      "upload-length": String(size),
      "upload-part-size": String(PART),
      "content-length": String(bytes.length),
      "content-type": "application/octet-stream",
      ...(as ? { "x-as": as } : {}),
    },
    body: bytes,
  });
const parts = (id: string, as?: string) =>
  app.request(`/api/clips/${id}/parts`, as ? { headers: { "x-as": as } } : {});

describe("resumable clip uploads", () => {
  it("an interrupted upload reports its last part, so the browser sends only the rest", async () => {
    const up = await init();
    // the connection drops after part 1
    expect((await sendPart(up.id, 1, Buffer.alloc(PART, 1))).status).toBe(200);
    expect(await (await parts(up.id)).json()).toEqual({ partSize: PART, parts: [1] });
    // finishing too early is refused: part 2 is still missing
    const early = await app.request(`/api/clips/${up.id}/complete`, { method: "POST" });
    expect(early.status).toBe(400);
    // the browser resumes with part 2 only
    expect((await sendPart(up.id, 2, Buffer.alloc(10, 2))).status).toBe(200);
    expect(await (await parts(up.id)).json()).toEqual({ partSize: PART, parts: [1, 2] });
  });

  it("a joined upload still answers: parts lists them, a repeated part is taken, complete gives the same clip again; a swept one is gone", async () => {
    const up = await init();
    expect((await sendPart(up.id, 1, Buffer.alloc(PART, 1))).status).toBe(200);
    expect((await sendPart(up.id, 2, Buffer.alloc(10, 2))).status).toBe(200);
    const first = await app.request(`/api/clips/${up.id}/complete`, { method: "POST" });
    expect(first.status).toBe(200);
    const clip = await first.json();
    expect(await (await parts(up.id)).json()).toEqual({ partSize: PART, parts: [1, 2] });
    expect((await sendPart(up.id, 2, Buffer.alloc(10, 2))).status).toBe(200);
    const again = await app.request(`/api/clips/${up.id}/complete`, { method: "POST" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(clip);

    const swept = await init();
    rmSync(path.join(dataDir, "clips", swept.id), { recursive: true, force: true });
    expect((await parts(swept.id)).status).toBe(404);
  });

  it("refuses to tell anyone else which parts are there, or anything for a bad id", async () => {
    const up = await init();
    await sendPart(up.id, 1, Buffer.alloc(PART, 1));
    expect((await parts(up.id, "nico")).status).toBe(404);
    expect((await parts("00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await parts("NOT AN ID")).status).toBe(404);
  });
});

describe("a clip's stored type", () => {
  it("plays as footage only: a type the uploader named (text/html) goes as a download that never runs as a page", async () => {
    const page = Buffer.from("<script>alert(document.cookie)</script>");
    const res = await app.request("/api/clips?name=x&mime=text/html", { method: "POST", headers: { "content-length": String(page.length) }, body: page });
    const { id } = (await res.json()) as { id: string };
    const play = await app.request(`/api/clips/${id}/play`);
    expect(play.headers.get("content-type")).toBe("application/octet-stream");
    expect(play.headers.get("x-content-type-options")).toBe("nosniff");
    expect(play.headers.get("content-security-policy")).toBe("sandbox");
    const down = await app.request(`/api/clips/${id}/download`);
    expect(down.headers.get("content-type")).toBe("application/octet-stream");
    expect(down.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("handles RFC 9110 suffix ranges (bytes=-500) on /play", async () => {
    const payload = Buffer.from("A".repeat(700) + "B".repeat(500));
    const res = await app.request("/api/clips?name=r.webm&mime=video/webm", {
      method: "POST",
      headers: { "content-length": String(payload.length) },
      body: payload,
    });
    const { id } = (await res.json()) as { id: string };
    const suffix = await app.request(`/api/clips/${id}/play`, { headers: { Range: "bytes=-500" } });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe("bytes 700-1199/1200");
    expect(await suffix.text()).toBe("B".repeat(500));
  });
});

describe("Video Notes under Blur faces", () => {
  it("takes recordings whether Blur faces is on or off", async () => {
    const { libraryDb } = await import("./library/db");
    libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_bea', 'bea', 'Library', 'local', ?, 0)").run(JSON.stringify({ upload: "none", blurFaces: true }));
    const start = await app.request("/api/clips/init", json({ name: "Handstand.webm", mime: "video/webm", size }, "bea"));
    expect(start.status).toBe(200);
    const whole = await app.request("/api/clips?name=Handstand.webm&mime=video/webm", {
      method: "POST",
      headers: { "x-as": "bea", "content-type": "video/webm", "content-length": String(Buffer.byteLength("webm-bytes")) },
      body: "webm-bytes",
    });
    expect(whole.status).toBe(200);
    libraryDb().prepare("UPDATE libraries SET settings = json_set(settings, '$.blurFaces', json('false')) WHERE id = 'lib_bea'").run();
    const again = await app.request("/api/clips/init", json({ name: "Handstand.webm", mime: "video/webm", size }, "bea"));
    expect(again.status).toBe(200);
  });

  it("preserves original audio/video file extensions and uses media-aware prompt labels", async () => {
    const { extensionForClip, mediaLabel } = await import("./clips");
    expect(extensionForClip("podcast.m4a", "audio/mp4")).toBe("m4a");
    expect(extensionForClip("interview.mp3", "audio/mpeg")).toBe("mp3");
    expect(extensionForClip("voice", "audio/wav")).toBe("wav");
    expect(extensionForClip("clip.mov", "video/quicktime")).toBe("mov");
    expect(extensionForClip("demo", "video/mp4")).toBe("mp4");
    expect(mediaLabel("audio/mpeg")).toBe("audio recording");
    expect(mediaLabel("video/mp4")).toBe("recording");
  });
});

describe("disk reserve enforcement on clip uploads", () => {
  it("serializes concurrent /init requests and returns 507 when free space minus pending uploads is short", async () => {
    const { freeBytes, PART_SIZE, pendingUploadBytes, startUpload } = await import("./lib/uploads");

    const freeNow = await freeBytes(dataDir);
    const existingPending = await pendingUploadBytes(path.join(dataDir, "clips"));
    const totalSize = PART_SIZE + 1024;
    expect(freeNow - existingPending).toBeGreaterThan(totalSize * 2);

    const prevReserve = process.env.LIBRARY_DISK_RESERVE_GB;
    const reviewPendingDir = path.join(dataDir, "review", "uploads", "rev-clip-pending");
    const createdIds: string[] = [];
    try {
      // ~1.5x totalSize of headroom above existing pending uploads: two concurrent /init calls cannot both succeed
      const headroom = Math.floor(totalSize * 1.5);
      process.env.LIBRARY_DISK_RESERVE_GB = Math.max(0, (freeNow - existingPending - headroom) / 1024 ** 3).toFixed(6);

      const startInit = (name: string) =>
        app.request("/api/clips/init", json({ name, mime: "video/webm", size: totalSize }));
      const [r1, r2] = await Promise.all([startInit("take-1.webm"), startInit("take-2.webm")]);
      expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 507]);

      const okRes = r1.status === 200 ? r1 : r2;
      const failRes = r1.status === 507 ? r1 : r2;
      expect(await failRes.json()).toMatchObject({ code: "disk_reserve" });
      createdIds.push(((await okRes.json()) as { id: string }).id);

      // Clear that clip init, then seed a pending review upload that consumes the headroom
      for (const id of createdIds.splice(0)) rmSync(path.join(dataDir, "clips", id), { recursive: true, force: true });
      await startUpload(reviewPendingDir, { total: totalSize, partSize: PART_SIZE, name: "review.mp4", mime: "video/mp4", owner: "ana" });

      const crossDenied = await startInit("take-3.webm");
      expect(crossDenied.status).toBe(507);
      expect(await crossDenied.json()).toMatchObject({ code: "disk_reserve" });
    } finally {
      for (const id of createdIds) rmSync(path.join(dataDir, "clips", id), { recursive: true, force: true });
      rmSync(reviewPendingDir, { recursive: true, force: true });
      if (prevReserve === undefined) delete process.env.LIBRARY_DISK_RESERVE_GB;
      else process.env.LIBRARY_DISK_RESERVE_GB = prevReserve;
    }
  });

  it("rejects single-shot POST /api/clips with 411 when Content-Length is missing and 400 when non-positive", async () => {
    const missing = await app.request("/api/clips?name=tiny-acro.webm&mime=video/webm", {
      method: "POST",
      headers: { "content-type": "video/webm" },
      body: "webm-bytes",
    });
    expect(missing.status).toBe(411);
    expect(await missing.json()).toEqual({ error: "Content-Length required" });

    const zero = await app.request("/api/clips?name=tiny-acro.webm&mime=video/webm", {
      method: "POST",
      headers: { "content-type": "video/webm", "content-length": "0" },
      body: "",
    });
    expect(zero.status).toBe(400);
  });

  it("rejects single-shot POST /api/clips with 507 before writing when Content-Length exceeds disk reserve", async () => {
    const { freeBytes, pendingUploadBytes } = await import("./lib/uploads");

    const freeNow = await freeBytes(dataDir);
    const existingPending = await pendingUploadBytes(path.join(dataDir, "clips"));
    const payload = Buffer.alloc(64 * 1024, 3);
    const prevReserve = process.env.LIBRARY_DISK_RESERVE_GB;
    try {
      // Leave only 16 KiB headroom above reserve so a 64 KiB single-shot POST fails with 507
      process.env.LIBRARY_DISK_RESERVE_GB = Math.max(0, (freeNow - existingPending - 16 * 1024) / 1024 ** 3).toFixed(6);
      const res = await app.request("/api/clips?name=short.webm&mime=video/webm", {
        method: "POST",
        headers: { "content-length": String(payload.length), "content-type": "video/webm" },
        body: payload,
      });
      expect(res.status).toBe(507);
      expect(await res.json()).toMatchObject({ code: "disk_reserve" });
    } finally {
      if (prevReserve === undefined) delete process.env.LIBRARY_DISK_RESERVE_GB;
      else process.env.LIBRARY_DISK_RESERVE_GB = prevReserve;
    }
  });

  it("serializes concurrent single-shot POST /api/clips and POST /api/clips/init so they cannot over-reserve past headroom", async () => {
    const { freeBytes, pendingUploadBytes } = await import("./lib/uploads");

    const freeNow = await freeBytes(dataDir);
    const existingPending = await pendingUploadBytes(path.join(dataDir, "clips"));
    const uploadSize = 64 * 1024 * 1024;
    expect(freeNow - existingPending).toBeGreaterThan(uploadSize * 3);

    const prevReserve = process.env.LIBRARY_DISK_RESERVE_GB;
    const createdIds: string[] = [];
    try {
      // ~1.5x uploadSize of headroom (32 MiB margin): concurrent POST / and POST /init cannot both fit
      const headroom = Math.floor(uploadSize * 1.5);
      process.env.LIBRARY_DISK_RESERVE_GB = Math.max(0, (freeNow - existingPending - headroom) / 1024 ** 3).toFixed(6);

      // Hold the single-shot POST body open until POST /init completes:
      // proves POST / releases withUploadInitLock before streaming (no deadlock) while keeping reserveUpload held until finally.
      let releaseBody!: () => void;
      const bodyGate = new Promise<void>((r) => {
        releaseBody = r;
      });
      let bodyStarted!: () => void;
      const started = new Promise<void>((r) => {
        bodyStarted = r;
      });
      let pulled = 0;
      const slowStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (pulled++ === 0) {
            bodyStarted();
            controller.enqueue(new Uint8Array(64));
            return;
          }
          await bodyGate;
          controller.enqueue(new Uint8Array(uploadSize - 64));
          controller.close();
        },
      });

      const singleShot = app.request("/api/clips?name=tiny-single.webm&mime=video/webm", {
        method: "POST",
        headers: { "content-length": String(uploadSize), "content-type": "video/webm" },
        body: slowStream,
        duplex: "half",
      } as RequestInit);
      await started;

      // While singleShot is mid-stream, POST /init enters withUploadInitLock immediately and is rejected with 507
      const chunkedDenied = await app.request("/api/clips/init", json({ name: "tiny-chunked.webm", mime: "video/webm", size: uploadSize }));
      expect(chunkedDenied.status).toBe(507);
      expect(await chunkedDenied.json()).toMatchObject({ code: "disk_reserve" });

      releaseBody();
      const singleRes = await singleShot;
      expect(singleRes.status).toBe(200);
      createdIds.push(((await singleRes.json()) as { id: string }).id);
      for (const id of createdIds.splice(0)) rmSync(path.join(dataDir, "clips", id), { recursive: true, force: true });

      // Reverse order: after POST /init succeeds and writes state.json, single-shot POST / sees pendingUploadBytes and gets 507
      const chunkedOk = await app.request("/api/clips/init", json({ name: "tiny-chunked-2.webm", mime: "video/webm", size: uploadSize }));
      expect(chunkedOk.status).toBe(200);
      createdIds.push(((await chunkedOk.json()) as { id: string }).id);

      const singleDenied = await app.request("/api/clips?name=tiny-single-2.webm&mime=video/webm", {
        method: "POST",
        headers: { "content-length": String(uploadSize), "content-type": "video/webm" },
        body: new Uint8Array(64),
      });
      expect(singleDenied.status).toBe(507);
      expect(await singleDenied.json()).toMatchObject({ code: "disk_reserve" });
    } finally {
      for (const id of createdIds) rmSync(path.join(dataDir, "clips", id), { recursive: true, force: true });
      if (prevReserve === undefined) delete process.env.LIBRARY_DISK_RESERVE_GB;
      else process.env.LIBRARY_DISK_RESERVE_GB = prevReserve;
    }
  });

  it("preserves code: disk_reserve on 507 returned from POST /api/clips/:id/complete during assembly", async () => {
    const { writeFileSync } = await import("node:fs");
    const { freeBytes, startUpload } = await import("./lib/uploads");
    const { randomUUID } = await import("node:crypto");

    const id = randomUUID();
    const partsDir = path.join(dataDir, "clips", id, "upload.parts");
    const prevReserve = process.env.LIBRARY_DISK_RESERVE_GB;
    try {
      const part1Size = 8 * 1024 * 1024;
      const part2Size = 1024;
      const totalSize = part1Size + part2Size;
      await startUpload(partsDir, { total: totalSize, partSize: part1Size, name: "tiny-assemble.webm", mime: "video/webm", owner: "ana" });
      writeFileSync(path.join(partsDir, "1"), Buffer.alloc(part1Size));
      writeFileSync(path.join(partsDir, "2"), Buffer.alloc(part2Size));

      const freeNow = await freeBytes(dataDir);
      expect(freeNow).toBeGreaterThan(totalSize * 2);
      const headroom = 2 * 1024 * 1024;
      process.env.LIBRARY_DISK_RESERVE_GB = Math.max(0, (freeNow - headroom) / 1024 ** 3).toFixed(6);

      const res = await app.request(`/api/clips/${id}/complete`, { method: "POST" });
      expect(res.status).toBe(507);
      expect(await res.json()).toMatchObject({ code: "disk_reserve" });
    } finally {
      rmSync(path.join(dataDir, "clips", id), { recursive: true, force: true });
      if (prevReserve === undefined) delete process.env.LIBRARY_DISK_RESERVE_GB;
      else process.env.LIBRARY_DISK_RESERVE_GB = prevReserve;
    }
  });

  it("enforces Content-Length bounds during POST /api/clips streaming and releases reservation slices progressively", async () => {
    const { reserveProgressive } = await import("./lib/uploads");
    const { reservedDiskBytes } = await import("./lib/upload-reserve");

    const prog = reserveProgressive({ diskKey: dataDir, bytes: 3 * 1024 * 1024, freeBytes: 100 * 1024 ** 3 });
    expect(prog.ok).toBe(true);
    if (prog.ok) {
      expect(reservedDiskBytes(dataDir)).toBe(3 * 1024 * 1024);
      prog.onChunk(2 * 1024 * 1024);
      // 2 MiB released as flushed to disk; final 1 MiB slice stays held until release()
      expect(reservedDiskBytes(dataDir)).toBe(1024 * 1024);
      prog.release();
      expect(reservedDiskBytes(dataDir)).toBe(0);
    }

    const overStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(128));
        ctrl.close();
      },
    });
    const over = await app.request("/api/clips?name=tiny-over.webm&mime=video/webm", {
      method: "POST",
      headers: { "content-length": "32", "content-type": "video/webm" },
      body: overStream,
      duplex: "half",
    } as RequestInit);
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ code: "too_large" });

    const shortStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(16));
        ctrl.close();
      },
    });
    const shortRes = await app.request("/api/clips?name=tiny-short.webm&mime=video/webm", {
      method: "POST",
      headers: { "content-length": "32", "content-type": "video/webm" },
      body: shortStream,
      duplex: "half",
    } as RequestInit);
    expect(shortRes.status).toBe(400);
    expect(await shortRes.json()).toMatchObject({ code: "invalid" });
  });
});
