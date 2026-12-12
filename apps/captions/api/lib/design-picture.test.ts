import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Design, DesignPage } from "../../contracts/design";
import type { DesignPagesInput, Look } from "./design-picture";

// the drawing itself is the computer's (work/tasks/design-pages.ts): here, what the look does while it waits for one
process.env.DESIGN_PICTURES = "1";
const startTask = vi.fn();
const awaitTask = vi.fn();
vi.mock("../work/tasks", () => ({ startTask, awaitTask }));
const { pagePictures } = await import("./design-picture");

const d = { id: "d1", owner: "tinyacrobatics", width: 1280, height: 720 } as Design;
const pages = [{ id: "p1", layers: [] }] as unknown as DesignPage[];
const drawn: Look = { pictures: [{ page: 1, jpeg: "anVzdCBhIGZyYW1l", spills: [] }] };
/** A computer that takes the look and files `look` for it (design-pages.ts apply), as the wait ends. */
const computerDraws = (look: Look, key?: string) =>
  startTask.mockImplementationOnce(async (_kind: string, _ref: string, _actor: string, _ws: null, input: DesignPagesInput) => {
    writeFileSync(input.to, JSON.stringify({ key: key ?? input.key, look }));
    return { state: "queued", id: 7 };
  });

describe("a look at a design drawn on the person's computer", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "look-"));
    startTask.mockReset();
    awaitTask.mockReset().mockResolvedValue("done");
  });

  it("waits for the drawing and answers with it, then keeps it while the frames are the same", async () => {
    computerDraws(drawn);
    expect(await pagePictures(d, pages, [1], dir)).toEqual(drawn);
    // within the minute a tool call has, with room for the change before it
    expect(awaitTask.mock.calls[0]![1]).toBeGreaterThan(20_000);
    expect(awaitTask.mock.calls[0]![1]).toBeLessThanOrEqual(30_000);
    expect(await pagePictures(d, pages, [1], dir)).toEqual(drawn);
    expect(startTask).toHaveBeenCalledTimes(1);
  });

  it("says why a drawing failed, in the computer's words, and draws again at the next look", async () => {
    const why = "No pictures of the pages: drawing them took too long";
    computerDraws({ pictures: [], why });
    expect(await pagePictures(d, pages, [1], dir)).toEqual({ pictures: [], why });
    computerDraws(drawn);
    expect(await pagePictures(d, pages, [1], dir)).toEqual(drawn);
  });

  it("does not retry a failed drawing or return a previous revision as the new one", async () => {
    computerDraws(drawn);
    await pagePictures({ ...d, updatedAt: 1 }, pages, [1], dir);
    startTask.mockResolvedValueOnce({ state: "queued", id: 8 });
    awaitTask.mockResolvedValueOnce("failed");
    const next = await pagePictures({ ...d, updatedAt: 2 }, pages, [1], dir);
    expect(next.pictures).toEqual([]);
    expect(next.why).toMatch(/failed/i);
    expect(startTask).toHaveBeenCalledTimes(2);
  });

  it("takes its own turn when the drawing that ended was another look's", async () => {
    computerDraws(drawn, "another look's key");
    computerDraws(drawn);
    expect(await pagePictures(d, pages, [1], dir)).toEqual(drawn);
    expect(startTask).toHaveBeenCalledTimes(2);
  });

  it("never waits for a computer that cannot take it, and says so when one is too busy to come", async () => {
    startTask.mockResolvedValueOnce({ state: "queued", id: 7, line: "Waiting for your computer" });
    expect(await pagePictures(d, pages, [1], dir)).toEqual({ pictures: [], pending: expect.any(String), why: "No pictures of the pages yet: Waiting for your computer" });
    expect(awaitTask).not.toHaveBeenCalled();
    startTask.mockResolvedValueOnce({ state: "queued", id: 7 });
    awaitTask.mockResolvedValueOnce("waiting");
    expect((await pagePictures(d, pages, [1], dir)).why).toMatch(/busy with other work/);
  });
});
