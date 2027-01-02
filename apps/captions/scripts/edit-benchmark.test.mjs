import { test, expect } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepare, score } from "./edit-benchmark.mjs";

test("unblinds per pair, leaves absent values unknown and counts ties separately", () => {
  const a = { variant: "baseline", firstCutApproved: true }, b = { variant: "candidate", cost: 0 };
  const k = { token: "one", key: [{ id: "a", reports: [a,b] }, { id: "b", reports: [b,a] }] };
  const votes = [{ pick: "1" }, { pick: "tie" }];
  expect(() => score(k, { token: "two", votes })).toThrow();
  const result = score(k, { token: "one", votes });
  expect(result.totals[1]).toMatchObject({ wins: 1, ties: 1, means: { cost: { mean: 0 }, corrections: { mean: null } } });
  expect(result.cases[0].winner).toBe("candidate");
});

test("preflights all sources, removes incomplete decodes and preserves existing folders", () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-pair-"));
  try {
    const folder = join(dir, "pair"), manifest = join(dir, "cases.json");
    const pair = { id: "one", brief: "Shorten", runs: [{ variant: "a", file: "a.mp4" }, { variant: "b", file: "b.mp4" }] };
    writeFileSync(manifest, JSON.stringify([pair, { ...pair, id: "two", runs: [pair.runs[0], { variant: "b", file: "missing.mp4" }] }]));
    for (const run of pair.runs) writeFileSync(join(dir, run.file), "invalid video");
    expect(() => prepare(manifest, folder)).toThrow(/missing.mp4/);
    expect(existsSync(folder)).toBe(false);
    writeFileSync(manifest, JSON.stringify([pair]));
    expect(() => prepare(manifest, folder)).toThrow();
    expect(existsSync(folder)).toBe(false);
    mkdirSync(folder);
    writeFileSync(join(folder, "keep"), "original");
    expect(() => prepare(manifest, folder)).toThrow(/EEXIST/);
    expect(readFileSync(join(folder, "keep"), "utf8")).toBe("original");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
