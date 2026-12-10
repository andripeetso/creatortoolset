import { rmSync, statfsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { FREE, lostRace } from "../vitest.shared-disk";

// 12-10: two runs in a day were red with every test passed, on a test file's own `rmSync` of its temp folder
it("a test file's remove of its temp folder that loses a race with a writer is let go; any other failure still fails", () => {
  const inside = path.join(tmpdir(), "x");
  expect(lostRace(inside, { recursive: true }, { code: "ENOTEMPTY" })).toBe(true);
  expect(lostRace(inside, { recursive: true }, { code: "EACCES" })).toBe(false);
  expect(lostRace(inside, {}, { code: "ENOTEMPTY" })).toBe(false);
  expect(lostRace("/elsewhere/x", { recursive: true }, { code: "ENOTEMPTY" })).toBe(false);
  expect(() => rmSync(path.join(tmpdir(), "never-made"), { recursive: true })).toThrow(/ENOENT/);
});

// 12-10: a disk reserve test was red on what another test file wrote between its read of the free space and the app's
it("the free space of the run's own folder reads as one figure, however the app asks; a disk outside it reads as it is", async () => {
  const a = await statfs(tmpdir());
  const b = statfsSync(tmpdir());
  expect(a.bavail * a.bsize).toBe(FREE);
  expect(b.bavail * b.bsize).toBe(FREE);
  const big = await statfs(tmpdir(), { bigint: true });
  expect(big.bavail * big.bsize).toBe(BigInt(FREE));
  const root = path.parse(tmpdir()).root;
  const real = await statfs(root);
  expect(real.bavail * real.bsize).not.toBe(FREE);
});
