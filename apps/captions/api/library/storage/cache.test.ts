import { existsSync, mkdtempSync, promises as fs, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isCachePinned, saveToCache } from "./cache";

vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return { ...real, readdir: vi.fn(real.readdir), rm: vi.fn(real.rm) };
});

let dir: string;
const file = (i: number) => path.join(dir, String(i), "thumb.jpg");
beforeEach(() => {
  dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "cache-"));
});
afterEach(() => {
  vi.resetAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

// Hold the temp-file cleanups until all renames finish, then queue the saves in a known order.
function burst(limits: number[]) {
  const ready = new Map<number, () => void>();
  limits.forEach(() => {
    vi.mocked(rm).mockImplementationOnce(async (p, options) => {
      await fs.rm(p, options);
      const index = Number(path.basename(path.dirname(String(p))));
      await new Promise<void>((resolve) => {
        ready.set(index, resolve);
        if (ready.size === limits.length) queueMicrotask(() => limits.forEach((_, i) => ready.get(i)!()));
      });
    });
  });
  return limits.map((limit, i) => saveToCache(dir, file(i), Readable.from("x"), limit));
}

it("shares a scan for completed downloads and scans again for a later save", async () => {
  await Promise.all(burst([4, 4, 4, 4]));
  expect(readdir).toHaveBeenCalledTimes(1);
  await saveToCache(dir, file(4), Readable.from("x"), 4);
  expect(readdir).toHaveBeenCalledTimes(2);
  expect([0, 1, 2, 3, 4].filter((i) => existsSync(file(i)))).toHaveLength(4);
});

it("retries after releasing each pin if the pinned downloads alone exceed the limit", async () => {
  await Promise.all(burst([1, 1, 1]));
  expect([0, 1, 2].filter((i) => existsSync(file(i)))).toEqual([2]);
  for (const i of [0, 1, 2]) expect(isCachePinned(file(i))).toBe(false);
});

it("honors an intervening strict budget in queue order", async () => {
  await Promise.all(burst([10, 0, 10]));
  expect(readdir).toHaveBeenCalledTimes(3);
  expect([0, 1, 2].filter((i) => existsSync(file(i)))).toEqual([1, 2]);
});

function seedOldFile() {
  const old = path.join(dir, "old");
  writeFileSync(old, "old");
  utimesSync(old, 1, 1);
  return old;
}

it("keeps eviction failures local and lets the next save retry", async () => {
  const old = seedOldFile();
  const saves = burst([2, 2]);
  vi.mocked(rm).mockRejectedValueOnce(new Error("remove failed"));
  const results = await Promise.allSettled(saves);
  expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
  expect(existsSync(old)).toBe(false);
  expect(isCachePinned(file(0))).toBe(false);
  expect(isCachePinned(file(1))).toBe(false);
});

it("does not reuse an incomplete directory scan", async () => {
  const old = seedOldFile();
  vi.mocked(readdir).mockRejectedValueOnce(new Error("read failed"));
  await Promise.all(burst([2, 2]));
  expect(existsSync(old)).toBe(false);
});

it("rejects a disconnect before the pipeline starts and permits a clean retry", async () => {
  const body = new Readable({ read() {} });
  const save = saveToCache(dir, file(0), body, 10);
  body.destroy(new Error("disconnected"));
  await expect(save).rejects.toThrow("disconnected");
  expect(isCachePinned(file(0))).toBe(false);
  expect(readdirSync(path.dirname(file(0)))).toEqual([]);
  await saveToCache(dir, file(0), Readable.from("retry"), 10);
  expect(readFileSync(file(0), "utf8")).toBe("retry");
});
