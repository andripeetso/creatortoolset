import { expect, it } from "vitest";
import { referenceProfile, pictureProfile } from "./reference-profile";

it("doesn't mistake overlaps or gaps in analysis for pauses or dark frames", () => {
  const p = referenceProfile([], [
    { start: 1, end: 5, text: "one" }, { start: 2, end: 3, text: "two" }, { start: 5.5, end: 7, text: "three" },
  ], 9);
  expect(p.pause_seconds).toMatchObject({ count: 1, median: .5 });
  expect(p.stretch_seconds).toBeNull();
  expect(p.thirds?.[0].stretch_starts).toBeNull();
  expect(pictureProfile([], [null])).toMatchObject({ luma_0_255: null, palette: [], change: null });
});
