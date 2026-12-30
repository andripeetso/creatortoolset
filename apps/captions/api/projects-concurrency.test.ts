import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import type { SessionUser } from "./users";

const root = mkdtempSync(path.join(tmpdir(), "projects-concurrency-"));
process.env.DATA_DIR = root;
afterAll(() => rmSync(root, { recursive: true, force: true }));

const { projectsApp } = await import("./projects");

const owner: SessionUser = { username: "alex", role: "user", cloud: false, off: [] };
const app = new Hono<{ Variables: { user: SessionUser } }>();
app.use("*", async (c, next) => {
  c.set("user", owner);
  await next();
});
app.route("/api/projects", projectsApp as never);

function seedProject(clipId = randomUUID()) {
  const id = randomUUID();
  const dir = path.join(root, "projects", id);
  mkdirSync(path.join(dir, "clips", clipId), { recursive: true });
  writeFileSync(path.join(dir, "data.json"), JSON.stringify({}));
  writeFileSync(path.join(dir, "clips", clipId, "data.json"), JSON.stringify({}));
  writeFileSync(
    path.join(dir, "meta.json"),
    JSON.stringify({
      id,
      name: "Original",
      owner: owner.username,
      createdAt: 1,
      updatedAt: 1,
      duration: 0,
      revision: 0,
      clips: [{ id: clipId, name: "clip-1", duration: 0, createdAt: 1 }],
    }),
  );
  return { id, clipId, dir };
}

describe("projects concurrency and range streaming", () => {
  it("PATCH /:id while PUT /:id/sync runs never clobbers the sync revision", async () => {
    const { id, clipId, dir } = seedProject();
    let started!: () => void;
    const reading = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(ctrl) {
          started();
          await gate;
          ctrl.enqueue(new TextEncoder().encode(JSON.stringify({ name: "Renamed" })));
          ctrl.close();
        },
      },
      { highWaterMark: 0 },
    );

    const patchReq = app.request(`/api/projects/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);
    await reading;

    const syncRes = await app.request(`/api/projects/${id}/sync`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        baseRevision: 0,
        mutationId: "mutation-0001",
        snapshot: { clip: { id: clipId, duration: 12 } },
      }),
    });
    expect(syncRes.status).toBe(200);

    release();
    const patchRes = await patchReq;
    expect(patchRes.status).toBe(200);

    const meta = JSON.parse(readFileSync(path.join(dir, "meta.json"), "utf8"));
    expect(meta.name).toBe("Renamed");
    expect(meta.revision).toBe(1);
    expect(meta.lastMutationId).toBe("mutation-0001");
    expect(meta.clips[0].duration).toBe(12);
  });

  it("rejects concurrent /original/chunk writes for the same clip with 409", async () => {
    const { id, clipId, dir } = seedProject();
    let started!: () => void;
    const streaming = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const chunk1 = new ReadableStream<Uint8Array>(
      {
        async pull(ctrl) {
          started();
          await gate;
          ctrl.enqueue(new TextEncoder().encode("hello"));
          ctrl.close();
        },
      },
      { highWaterMark: 0 },
    );

    const first = app.request(`/api/projects/${id}/clips/${clipId}/original/chunk`, {
      method: "POST",
      headers: {
        "upload-offset": "0",
        "upload-length": "10",
        "content-length": "5",
      },
      body: chunk1,
      duplex: "half",
    } as RequestInit);
    await streaming;

    const second = await app.request(`/api/projects/${id}/clips/${clipId}/original/chunk`, {
      method: "POST",
      headers: {
        "upload-offset": "0",
        "upload-length": "10",
        "content-length": "5",
      },
      body: "world",
    });
    expect(second.status).toBe(409);

    release();
    const firstRes = await first;
    expect(firstRes.status).toBe(200);
    expect(readFileSync(path.join(dir, "clips", clipId, "original.upload"), "utf8")).toBe("hello");
  });

  it("starts an open-ended seek without reading the entire remaining video", async () => {
    const { id, clipId, dir } = seedProject();
    const proxy = path.join(dir, "clips", clipId, "proxy.mp4");
    writeFileSync(proxy, "");
    truncateSync(proxy, 16 * 1024 * 1024);
    const res = await app.request(`/api/projects/${id}/clips/${clipId}/video`, {
      headers: { Range: "bytes=1024-" },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 1024-8389631/16777216");
    await res.body?.cancel();
  });

  it("serves RFC 9110 suffix ranges (bytes=-500) and 0-byte proxy videos safely", async () => {
    const { id, clipId, dir } = seedProject();
    const proxy = path.join(dir, "clips", clipId, "proxy.mp4");
    writeFileSync(proxy, "A".repeat(700) + "B".repeat(500));

    const suffix = await app.request(`/api/projects/${id}/clips/${clipId}/video`, {
      headers: { Range: "bytes=-500" },
    });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe("bytes 700-1199/1200");
    expect(suffix.headers.get("content-length")).toBe("500");
    expect(await suffix.text()).toBe("B".repeat(500));

    writeFileSync(proxy, "");
    const emptyFull = await app.request(`/api/projects/${id}/clips/${clipId}/video`);
    expect(emptyFull.status).toBe(200);
    expect(emptyFull.headers.get("content-length")).toBe("0");
    expect(await emptyFull.text()).toBe("");

    const emptyRange = await app.request(`/api/projects/${id}/clips/${clipId}/video`, {
      headers: { Range: "bytes=-500" },
    });
    expect(emptyRange.status).toBe(416);
    expect(emptyRange.headers.get("content-range")).toBe("bytes */0");
  });
});
