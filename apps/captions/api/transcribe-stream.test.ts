import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "transcribe-stream-"));
process.env.DATA_DIR = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { streamCappedToFile } = await import("./transcribe");

describe("streamCappedToFile", () => {
  it("rejects cleanly on disk write error without unhandled error events and leaves no stray file", async () => {
    const unhandled: Error[] = [];
    const onUncaught = (err: Error) => unhandled.push(err);
    process.on("uncaughtException", onUncaught);

    const missingDest = path.join(dir, "does-not-exist", "nested", "upload.audio");
    const app = new Hono();
    let caught: unknown = null;
    app.post("/upload", async (c) => {
      try {
        await streamCappedToFile(c, 1024 * 1024, missingDest);
        return c.text("ok", 200);
      } catch (e) {
        caught = e;
        return c.text("err", 500);
      }
    });

    try {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(32 * 1024).fill(7));
          controller.enqueue(new Uint8Array(32 * 1024).fill(8));
          controller.close();
        },
      });
      const res = await app.request("/upload", {
        method: "POST",
        body,
        duplex: "half",
      });
      expect(res.status).toBe(500);
      expect(caught).toBeInstanceOf(Error);
      expect(existsSync(missingDest)).toBe(false);
      // Allow any async stream teardown ticks to settle
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  it("streams multi-chunk bodies cleanly and enforces the byte cap", async () => {
    const okDest = path.join(dir, "ok.audio");
    const capDest = path.join(dir, "cap.audio");
    const app = new Hono();
    app.post("/ok", async (c) => {
      const r = await streamCappedToFile(c, 512 * 1024, okDest);
      return c.json(r);
    });
    app.post("/cap", async (c) => {
      const r = await streamCappedToFile(c, 1024, capDest);
      return c.json({ result: r });
    });

    // Multi-chunk stream (> highWaterMark to exercise drain)
    const chunks = Array.from({ length: 12 }, (_, i) => new Uint8Array(24 * 1024).fill(i + 1));
    const okBody = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const ch of chunks) controller.enqueue(ch);
        controller.close();
      },
    });
    const okRes = await app.request("/ok", {
      method: "POST",
      body: okBody,
      duplex: "half",
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ bytes: 12 * 24 * 1024 });
    expect(readFileSync(okDest).byteLength).toBe(12 * 24 * 1024);

    // Oversized chunked stream without content-length
    const bigBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(800).fill(1));
        controller.enqueue(new Uint8Array(800).fill(2));
        controller.close();
      },
    });
    const capRes = await app.request("/cap", {
      method: "POST",
      body: bigBody,
      duplex: "half",
    });
    expect(capRes.status).toBe(200);
    expect(await capRes.json()).toEqual({ result: "too_large" });
    expect(existsSync(capDest)).toBe(false);
  });
});
