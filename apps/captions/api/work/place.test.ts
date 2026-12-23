import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { JobRow } from "../library/jobs";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "work-place-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "work-place-secret";
process.env.CT_SERVER = "server";

const { createPlacementMemo, resetPlacementTickMemo, serverMayTake } = await import("./place");
const { writeServerWork } = await import("./server-work");
const { writeBalance } = await import("../lib/balance");
const { saveEdit } = await import("../editor/store");
const { libraryDb } = await import("../library/db");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const setBalance = (user: string, weights: Record<string, number>) =>
  writeBalance(user, { on: true, weights, libraries: {}, originals: {} });

const makeJob = (id: number, editId: string, kind: string, actor = "tinyacrobatics"): JobRow => ({
  id,
  library_id: "ws1",
  version_id: `${editId}:v1`,
  kind,
  state: "queued",
  attempts: 0,
  run_after: 0,
  lease_until: null,
  error: null,
  started_at: null,
  done_at: null,
  actor,
});

describe("work/place per-tick placement memoization", () => {
  it("memoizes placement and ranking inputs across a long queue of waiting steps in a single tick", async () => {
    writeServerWork({ on: true });
    const editId = "11111111-1111-4111-8111-111111111111";
    await saveEdit({
      id: editId,
      name: "Tiny Acrobatics",
      createdBy: "tinyacrobatics",
      workspaceId: "ws1",
      sources: [],
      createdAt: 1,
      updatedAt: 1,
      status: "draft",
    } as never);
    await setBalance("tinyacrobatics", { server: 0 });

    const memo = createPlacementMemo();
    const queue = Array.from({ length: 50 }, (_, i) => makeJob(i + 1, editId, "preview"));
    const results = queue.map((j) => serverMayTake(j, memo));
    expect(results.every((r) => r === false)).toBe(true);
    // First job computes misses; the remaining 49 identical candidates hit the memo directly.
    expect(memo.stats.hits).toBeGreaterThanOrEqual(49);
    const missesAfter50 = memo.stats.misses;

    // Different variant on the same edit reuses workspace/serverWeight/serverWorks from the same tick memo.
    expect(serverMayTake({ ...makeJob(51, editId, "preview"), version_id: `${editId}:v2` }, memo)).toBe(false);
    expect(memo.stats.misses).toBeLessThanOrEqual(missesAfter50 + 3);
    expect(memo.stats.hits).toBeGreaterThan(50);

    // Server-only step is always server-eligible regardless of server video weight.
    expect(serverMayTake(makeJob(52, editId, "broll"), memo)).toBe(true);
  });

  it("auto-memoizes synchronous claim scans and resets on the next tick when balance changes", async () => {
    writeServerWork({ on: true });
    const editId = "22222222-2222-4222-8222-222222222222";
    await saveEdit({
      id: editId,
      name: "Tiny Acrobatics 2",
      createdBy: "tinyacrobatics",
      workspaceId: "ws1",
      sources: [],
      createdAt: 1,
      updatedAt: 1,
      status: "draft",
    } as never);
    await setBalance("tinyacrobatics", { server: 0 });

    const job = makeJob(100, editId, "preview");
    expect(serverMayTake(job)).toBe(false);

    // Mutate server-work synchronously within the same tick -> auto-memo still returns cached tick result.
    writeServerWork({ on: false });
    expect(serverMayTake(job)).toBe(false);

    // Enable server weight and await next tick -> microtask cleared the tick memo and observes new state.
    await setBalance("tinyacrobatics", { server: 1 });
    writeServerWork({ on: true });
    expect(serverMayTake(job)).toBe(true);

    // Explicit resetPlacementTickMemo clears immediately within the same synchronous tick.
    writeServerWork({ on: false });
    expect(serverMayTake(job)).toBe(true);
    resetPlacementTickMemo();
    expect(serverMayTake(job)).toBe(false);
  });
});

describe("work/place on This Mac", () => {
  it("the server takes a video step itself while only the Mac's own app is online (no worker runs for This Mac), and leaves it to another computer", async () => {
    const { hostname } = await import("node:os");
    const { deviceOf, pairDevice, saveReport, setDeviceWork, touchDevice } = await import("../lib/devices");
    const { workWaits } = await import("./place");
    const editId = "33333333-3333-4333-8333-333333333333";
    await saveEdit({ id: editId, name: "Tiny Acrobatics 3", createdBy: "tinyacrobatics", workspaceId: "ws1", sources: [], createdAt: 1, updatedAt: 1, status: "draft" } as never);
    const online = (name: string, hw: string, host: string) => {
      const d = pairDevice("tinyacrobatics", name, "0.87.1", hw).device;
      saveReport(d.id, { drivers: [], machine: { host } } as never);
      setDeviceWork(d.id, { v: 1, steps: [] }); // what its long poll says (devices.ts), before any claim
      touchDevice(d.id);
      return deviceOf(d.id)!;
    };
    const own = online("Tiny Mac", "hw-own", hostname());
    const job = makeJob(60, editId, "preview");
    process.env.CT_SERVER = "mac";
    try {
      resetPlacementTickMemo();
      expect(serverMayTake(job)).toBe(true);
      // and its long poll is not told a step waits for a worker it never starts
      libraryDb().prepare("INSERT INTO edit_jobs (library_id, version_id, kind, state, attempts, run_after, actor) VALUES ('ws1', ?, 'preview', 'queued', 0, 0, 'tinyacrobatics')").run(job.version_id);
      expect(await workWaits(own)).toBe(false);
      const other = online("Tiny Laptop", "hw-other", "tiny-laptop");
      resetPlacementTickMemo();
      expect(serverMayTake(job)).toBe(false);
      expect(await workWaits(other)).toBe(true);
    } finally {
      process.env.CT_SERVER = "server";
      resetPlacementTickMemo();
    }
  });
});
