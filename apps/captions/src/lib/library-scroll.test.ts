import { describe, expect, it } from "vitest";
import { decayHeightLock, flowColumns, shrinkWouldClamp } from "./library-scroll";

describe("shrinkWouldClamp", () => {

  it("locks once the upper page has been scrolled away", () => {
    expect(shrinkWouldClamp(800, 900, 6000, 5000, 0)).toBe(true);
  });
});

describe("decayHeightLock", () => {
  it("shrinks with the viewport as the user scrolls up", () => {
    expect(decayHeightLock(5000, -1000, 80, 900)).toBe(1900);
  });

  it("clears once the real content fills the remaining space", () => {
    expect(decayHeightLock(5000, 850, 80, 900)).toBe(0);
  });

  it("leaves a zero lock alone", () => {
    expect(decayHeightLock(0, -2000, 80, 900)).toBe(0);
  });
});

describe("flowColumns", () => {
  const one = () => 1;

  it("balances by height, not count", () => {
    expect(flowColumns([3, 1, 1, 1], 2, (n) => n)).toEqual([[3], [1, 1, 1]]);
  });

  it("keeps every column when there are fewer items", () => {
    expect(flowColumns([1], 3, one)).toEqual([[1], [], []]);
  });
});
