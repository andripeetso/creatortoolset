import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { IllegalTransition, move } from "./lib/transition";

const dataDir = mkdtempSync(path.join(tmpdir(), "exports-state-"));
process.env.DATA_DIR = dataDir;
const { EXPORT_MOVES, persist } = await import("./exports");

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
});
