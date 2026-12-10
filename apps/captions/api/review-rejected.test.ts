import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";

const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "review-rejected-"));
process.env.DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const { rejectedBefore } = await import("./review");
type Meta = Parameters<typeof rejectedBefore>[0];
const video = (approval: Partial<Meta["approval"]>, updatedAt: number) => ({ approval, updatedAt }) as Meta;

it("a video goes to the trash only when still Rejected and untouched since the cutoff", () => {
  const before = 1000;
  expect(rejectedBefore(video({ status: "rejected", at: 10 }, 20), before)).toBe(true);
  expect(rejectedBefore(video({ status: "rejected", at: 10 }, 2000), before)).toBe(false); // changed since
  expect(rejectedBefore(video({ status: "rejected", at: 2000 }, 2000), before)).toBe(false); // rejected recently
  expect(rejectedBefore(video({ status: "rejected" }, 20), before)).toBe(false); // no rejection time: kept
  expect(rejectedBefore(video({ status: "approved", at: 10 }, 20), before)).toBe(false);
});
