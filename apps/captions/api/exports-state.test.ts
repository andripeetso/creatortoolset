import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { IllegalTransition, move } from "./lib/transition";

const dataDir = mkdtempSync(path.join(tmpdir(), "exports-state-"));
process.env.DATA_DIR = dataDir;
const { EXPORT_MOVES, persist, resumeFinalsSends } = await import("./exports");
await resumeFinalsSends();

describe("export job moves", () => {
  it("a job renders once and ends done or error; done never goes back to rendering", () => {
    expect(move(EXPORT_MOVES, "queued", "running", "t")).toBe("running");
    expect(() => move(EXPORT_MOVES, "done", "running", "t")).toThrow(IllegalTransition);
    expect(() => move(EXPORT_MOVES, "error", "done", "t")).toThrow(IllegalTransition);
  });

  it("persists job.json atomically without leaving temp files or recreating cancelled dirs", async () => {
    const id = "aaaaaaaa-0000-4000-8000-000000000001";
    const dir = path.join(dataDir, "exports", id);
    mkdirSync(dir, { recursive: true });
    const base = {
      id,
      kind: "burn" as const,
      engine: "native" as const,
      format: "h264",
      ext: "mp4",
      filename: "out.mp4",
      status: "running" as const,
      progress: 0,
      createdAt: 1,
      params: { duration: 10 },
    };
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => persist({ ...base, progress: (i + 1) / 10 })),
    );
    const saved = JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8"));
    expect(saved.id).toBe(id);
    expect(saved.progress).toBeGreaterThan(0);
    expect(readdirSync(dir)).toEqual(["job.json"]);

    const cancelledId = "aaaaaaaa-0000-4000-8000-000000000002";
    await persist({ ...base, id: cancelledId });
    expect(existsSync(path.join(dataDir, "exports", cancelledId))).toBe(false);
  });

  it("reconciles running export jobs whose computer task is already done on restart", async () => {
    const restartDir = mkdtempSync(path.join(tmpdir(), "exports-restart-done-"));
    const withOut = "bbbbbbbb-0000-4000-8000-000000000001";
    const noOut = "bbbbbbbb-0000-4000-8000-000000000002";
    for (const id of [withOut, noOut]) {
      const dir = path.join(restartDir, "exports", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, "job.json"),
        JSON.stringify({
          id,
          owner: "u1",
          kind: "burn",
          engine: "native",
          format: "h264",
          ext: "mp4",
          filename: "out.mp4",
          status: "running",
          progress: 0.9,
          createdAt: 1000,
          params: { duration: 10 },
        }),
      );
    }
    writeFileSync(path.join(restartDir, "exports", withOut, "out.mp4"), "rendered-mp4-bytes");

    vi.resetModules();
    process.env.DATA_DIR = restartDir;
    const { taskFor } = await import("./work/tasks");
    taskFor("export", withOut); // ensures computer_tasks schema is created
    const { libraryDb } = await import("./library/db");
    const db = libraryDb();
    db.prepare(
      "INSERT INTO computer_tasks (kind, actor, ref, state, input, created_at, done_at) VALUES ('export', 'u1', ?, 'done', '{}', 1000, 2000)",
    ).run(withOut);
    db.prepare(
      "INSERT INTO computer_tasks (kind, actor, ref, state, input, created_at, done_at) VALUES ('export', 'u1', ?, 'done', '{}', 1000, 2000)",
    ).run(noOut);

    const { exportsApp } = await import("./exports");
    const { Hono } = await import("hono");
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("user" as never, { username: "u1", role: "user", cloud: true, off: [] } as never);
      await next();
    });
    app.route("/", exportsApp);

    const doneJob = (await (await app.request(`/${withOut}`)).json()) as { status: string; progress: number; bytes?: number };
    expect(doneJob.status).toBe("done");
    expect(doneJob.progress).toBe(1);
    expect(doneJob.bytes).toBe("rendered-mp4-bytes".length);

    const errJob = (await (await app.request(`/${noOut}`)).json()) as { status: string; error?: string };
    expect(errJob.status).toBe("error");
    expect(errJob.error).toMatch(/restart/i);
  });
});
