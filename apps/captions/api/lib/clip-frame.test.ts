import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const startTask = vi.fn();
const awaitTask = vi.fn();
vi.mock("../work/tasks", () => ({ startTask, awaitTask, dropTask: vi.fn(), taskFor: vi.fn(), taskWaitLine: vi.fn() }));
const { frameAt, FRAME_SOON } = await import("./clip-frame");

describe("a frame a computer makes for an answer that needs it now", () => {
  const to = path.join(mkdtempSync(path.join(tmpdir(), "frame-")), "f.jpg");
  const input = { files: {}, paths: { src: "/Volumes/Footage/tumble.mp4" }, atMs: 2000, to };

  it("is waited for when asked, and is the answer once it is here", async () => {
    startTask.mockResolvedValue({ state: "queued", id: 3 });
    // not asked to wait (the page asks again by itself): the line, at once
    expect(await frameAt("r", "tinyacrobatics", null, input)).toEqual({ wait: FRAME_SOON });
    expect(awaitTask).not.toHaveBeenCalled();
    awaitTask.mockImplementationOnce(async () => (writeFileSync(to, "jpeg"), "done"));
    expect(await frameAt("r", "tinyacrobatics", null, input, false, 60_000)).toEqual({ jpeg: Buffer.from("jpeg") });
  });

  it("distinguishes a failed job from one still running", async () => {
    startTask.mockResolvedValue({ state: "queued", id: 3 });
    awaitTask.mockResolvedValueOnce("failed");
    await expect(frameAt("r", "tinyacrobatics", null, input, false, 15_000)).rejects.toMatchObject({ code: "EXTRACTION_FAILED" });
  });

  it("is not waited for when no computer can take it, or when the computer did not come in time", async () => {
    awaitTask.mockReset();
    startTask.mockResolvedValueOnce({ state: "queued", id: 3, line: "Waiting for your computer" });
    expect(await frameAt("r2", "tinyacrobatics", null, { ...input, to: `${to}.2` }, false, 60_000)).toEqual({ wait: "Waiting for your computer" });
    expect(awaitTask).not.toHaveBeenCalled();
    startTask.mockResolvedValueOnce({ state: "queued", id: 3 });
    awaitTask.mockResolvedValueOnce("waiting");
    expect(await frameAt("r2", "tinyacrobatics", null, { ...input, to: `${to}.2` }, false, 60_000)).toEqual({ wait: FRAME_SOON });
  });
});
