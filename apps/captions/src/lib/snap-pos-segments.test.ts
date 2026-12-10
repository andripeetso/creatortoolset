import { describe, expect, it } from "vitest";
import { snapPosSegments } from "./captions";
import type { Cue, PosSegment } from "./types";

const cue = (id: number, start: number, end: number): Cue => ({ id, start, end, words: [] });
const seg = (id: number, start: number, end: number): PosSegment => ({ id, start, end, x: 10, y: 20 });

describe("snapPosSegments", () => {
  const cues = [cue(1, 10, 12), cue(2, 12.5, 14), cue(3, 15, 17)];

  it("keeps touching sections touching and never overlaps them", () => {
    const out = snapPosSegments([seg(1, 0, 13.4), seg(2, 13.4, 30)], cues, 30);
    expect(out).toEqual([seg(1, 0, 14), seg(2, 14, 30)]);
  });
});
