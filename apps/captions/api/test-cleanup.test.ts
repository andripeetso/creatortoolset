import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { lostRace } from "../vitest.cleanup";

// 12-10: two runs in a day were red with every test passed, on a test file's own `rmSync` of its temp folder
it("a test file's remove of its temp folder that loses a race with a writer is let go; any other failure still fails", () => {
  const inside = path.join(tmpdir(), "x");
  expect(lostRace(inside, { recursive: true }, { code: "ENOTEMPTY" })).toBe(true);
  expect(lostRace(inside, { recursive: true }, { code: "EACCES" })).toBe(false);
  expect(lostRace(inside, {}, { code: "ENOTEMPTY" })).toBe(false);
  expect(lostRace("/elsewhere/x", { recursive: true }, { code: "ENOTEMPTY" })).toBe(false);
  expect(() => rmSync(path.join(tmpdir(), "never-made"), { recursive: true })).toThrow(/ENOENT/);
});
