import { describe, expect, it } from "vitest";
import type { IndexSource } from "../../contracts/edit-plan";
import { nextBest, spare } from "./plan";

// two clips of one morning: a shot replaced keeps its place in the story, it never jumps to another clip's best moment
const clip = (id: string, action: number): IndexSource => ({
  id,
  title: id,
  dur: 30,
  fps: 25,
  w: 1920,
  h: 1080,
  speech: false,
  sound: true,
  shots: [0, 5, 10, 15, 20, 25].map((a) => ({ a, b: a + 5, motion: 0.3, action, clear: true, desc: `${id} at ${a}` })),
});
const index = { sources: [clip("pour", 1), clip("serve", 4)] } as never;

describe("a replaced shot keeps the story's order", () => {
  it("spare takes the free moment nearest the planned one in its own clip", () => {
    const used = new Map([["pour", [[10, 13]] as Array<[number, number]>]]);
    expect(spare(index, used, 3, [], { id: "pour", inS: 10 })).toMatchObject({ source: { id: "pour" }, inS: 13.5 });
  });

  it("nextBest prefers the planned clip near the planned moment over another clip's busier shot", () => {
    const used = new Map([["pour", [[10, 15]] as Array<[number, number]>]]);
    expect(nextBest(index, used, [], 3, { id: "pour", inS: 10 })).toMatchObject({ source: { id: "pour" }, inS: 5 });
  });
});
