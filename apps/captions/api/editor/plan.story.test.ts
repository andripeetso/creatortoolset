import { describe, expect, it } from "vitest";
import type { FootageIndex, IndexSource } from "../../contracts/edit-plan";
import { nextBest, repairPlan, spare } from "./plan";

// two clips of one morning: a shot replaced keeps its place in the story, it never jumps to another clip's best moment
const clip = (id: string, action: number, logged = true): IndexSource => ({
  id,
  title: id,
  dur: 30,
  fps: 25,
  w: 1920,
  h: 1080,
  speech: false,
  sound: true,
  shots: [0, 5, 10, 15, 20, 25].map((a) => ({ a, b: a + 5, motion: 0.3, ...(logged ? { action, clear: true } : {}), desc: `${id} at ${a}` })),
});
const index = { sources: [clip("pour", 1), clip("serve", 4)] } as unknown as FootageIndex;

describe("a replaced shot keeps the story's order", () => {
  it("spare takes the free moment nearest the planned one in its own clip (0 gap when logged, APART_S when unlogged)", () => {
    const used = new Map([["pour", [[10, 13]] as Array<[number, number]>]]);
    expect(spare(index, used, 3, [], { id: "pour", inS: 10 })).toMatchObject({ source: { id: "pour" }, inS: 13 });
    const unlogged = { sources: [clip("pour", 1, false), clip("serve", 4, false)] } as unknown as FootageIndex;
    expect(spare(unlogged, used, 3, [], { id: "pour", inS: 10 })).toMatchObject({ source: { id: "pour" }, inS: 13.5 });
  });

  it("spare skips flawed stretches in the same clip when clean footage is available", () => {
    const pour = clip("pour", 1);
    pour.shots[3]!.flaws = ["shaky"]; // 15-20 s is shaky; 13-16 overlaps it
    const used = new Map([["pour", [[10, 13]] as Array<[number, number]>]]);
    const picked = spare({ sources: [pour, clip("serve", 4)] } as unknown as FootageIndex, used, 3, [], { id: "pour", inS: 10 });
    expect(picked).toMatchObject({ source: { id: "pour" }, inS: 7 });
  });

  it("nextBest and spare break distance ties forward and stay within [after, before]", () => {
    const used = new Map([["pour", [[10, 15]] as Array<[number, number]>]]);
    // 5 and 15 are equidistant from 10: forward (15) wins
    expect(nextBest(index, used, [], 3, { id: "pour", inS: 10 })).toMatchObject({ source: { id: "pour" }, inS: 15 });
    // with an earlier shot at 8 and 10..15 taken, spare stays after 8 instead of jumping back to 5
    const usedTwo = new Map([["pour", [[8, 10], [10, 14]] as Array<[number, number]>]]);
    expect(spare(index, usedTwo, 3, [], { id: "pour", inS: 11, after: 8 })).toMatchObject({ source: { id: "pour" }, inS: 14 });
  });

  it("repairPlan keeps an unlogged clip in-source when its planned moment hits junk", () => {
    const pour = clip("pour", 1, false);
    pour.shots[2]!.junk = "dark"; // 10-15 s is dark; 15-20 s is clean
    const idx = { sources: [pour, clip("serve", 4, false)] } as unknown as FootageIndex;
    const { plan } = repairPlan(
      { kind: "story", lead: "sources", shots: [{ src: "S1", in: 10, dur: 2 }] },
      { index: idx, targetS: 0, size: { w: 1080, h: 1920, fps: 25 }, fixedSize: true, gen: [] },
    );
    expect(plan.shots[0]!.src).toMatchObject({ source: "pour", inS: 15 });
  });

  it("strict spare skips flawed stretches and never jumps to another clip when no clean in-order moment remains", () => {
    const pour = clip("pour", 1);
    for (const x of pour.shots) x.flaws = ["shaky"];
    const used = new Map([["pour", [[10, 13]] as Array<[number, number]>]]);
    // every remaining stretch of pour is flawed: strict returns undefined rather than jumping to serve
    expect(spare({ sources: [pour, clip("serve", 4)] } as unknown as FootageIndex, used, 3, [], { id: "pour", inS: 10 }, true)).toBeUndefined();
    // even with a clean stretch outside [after, before], strict stays in-order and returns undefined
    pour.shots[0]!.flaws = undefined; // 0-5 s is clean, but before after=8
    expect(spare({ sources: [pour, clip("serve", 4)] } as unknown as FootageIndex, used, 3, [], { id: "pour", inS: 10, after: 8, before: 15 }, true)).toBeUndefined();
    // once a clean in-order stretch exists in the same source, strict picks it
    pour.shots[3]!.flaws = undefined; // 15-20 s is clean and within [8, 15]
    expect(spare({ sources: [pour, clip("serve", 4)] } as unknown as FootageIndex, used, 3, [], { id: "pour", inS: 10, after: 8, before: 15 }, true)).toMatchObject({ source: { id: "pour" }, inS: 15 });
  });
});
