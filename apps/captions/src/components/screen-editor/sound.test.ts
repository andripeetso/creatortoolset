import { describe, expect, it } from "vitest";
import { apart, jumpPlan, moved, type Lines } from "./sound";

// the picture's time 2 is heard at the sound clock's 10: the picture's 3 at 11
const playing: Lines = { now: { media: 2, at: 10 }, next: null, was: null };

describe("the sound through a jump the player knows of ahead", () => {
  it("plans a jump for the moment its start is heard, once", () => {
    expect(jumpPlan(playing, 10.4, 3, 6)).toBe(11);
    const planned: Lines = { ...playing, next: { media: 6, at: 11 } };
    expect(jumpPlan(planned, 10.5, 3, 6)).toBe("kept");
    // another jump than the one planned (a part put back, the loop turned off): the sound starts anew
    expect(jumpPlan(planned, 10.5, 3, 9)).toBe("anew");
    // too near to make
    expect(jumpPlan(playing, 10.97, 3, 6)).toBe("kept");
  });

  it("takes the picture by whichever side of the jump it is on", () => {
    const planned: Lines = { ...playing, next: { media: 6, at: 11 } };
    // the picture has jumped and the sound has not yet, by its own clock
    expect(apart(planned, 10.98, 6.01)).toBeCloseTo(0.03);
    // the sound has jumped and the picture has not yet: neither is a reason to start the sound again
    const after = moved(planned, 11.01, 0.2);
    expect(after.now).toEqual({ media: 6, at: 11 });
    expect(apart(after, 11.01, 2.99)).toBeCloseTo(0.02);
    expect(apart(after, 11.04, 6.03)).toBeCloseTo(0.01);
    // a moment later what sounded before is let go: a picture still there has not jumped at all
    expect(apart(moved(after, 11.3, 0.2), 11.3, 3.3)).toBeGreaterThan(2);
  });

  it("does not plan a jump again that the sound has just made", () => {
    // the loop turns from 18 to 1.2 at the sound clock's 50; the picture is a few frames behind and still says so
    const turned = moved({ now: { media: 17, at: 49 }, next: { media: 1.2, at: 50 }, was: null }, 50.01, 0.2);
    // counted from where the sound now is, 18 is a whole round ahead: planned, it stopped the sound at the next real jump
    expect(jumpPlan(turned, 50.02, 18, 1.2)).toBe("kept");
    // the next real jump is planned as ever, once the picture has caught up
    expect(jumpPlan(moved(turned, 50.6, 0.2), 50.6, 3, 6)).toBeCloseTo(51.8);
  });
});
