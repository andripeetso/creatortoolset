import { test, expect } from "vitest";
import { score } from "./edit-benchmark.mjs";

test("unblinds per pair, leaves absent values unknown and counts ties separately", () => {
  const a = { variant: "baseline", firstCutApproved: true }, b = { variant: "candidate", cost: 0 };
  const k = { token: "one", key: [{ id: "a", reports: [a,b] }, { id: "b", reports: [b,a] }] };
  const votes = [{ pick: "1" }, { pick: "tie" }];
  expect(() => score(k, { token: "two", votes })).toThrow();
  const result = score(k, { token: "one", votes });
  expect(result.totals[1]).toMatchObject({ wins: 1, ties: 1, means: { cost: { mean: 0 }, corrections: { mean: null } } });
  expect(result.cases[0].winner).toBe("candidate");
});
