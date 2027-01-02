import { it, expect } from "vitest";
import { editTarget, timelineFacts } from "./edit-insight";
import type { Timeline } from "./editor";

it("uses the longest track and the selected occurrence on the saved revision", () => {
  const tl = { fps: 25, sources: { a: {}, b: {} }, tracks: {
    V1: { items: [{ rec: 0, len: 100 }] }, A1: { items: [{ rec: 80, len: 30 }] },
  } } as unknown as Timeline;
  expect(timelineFacts(tl)).toEqual({ sources: 2, durationSeconds: 4.4, tracks: { V1: 1, A1: 1 } });
  expect(editTarget("cut", "s1", 9, 3.21, { x: .4, y: .65 }, tl.fps, { key: "A1:80", label: "Speech" }))
    .toMatchObject({ revision: 9, frame: 80, layer: "A1:80", point: { x: .4, y: .65 } });
});
