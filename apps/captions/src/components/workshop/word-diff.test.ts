import { describe, expect, it } from "vitest";
import { addedSpans, wordDiff } from "./word-diff";


describe("wordDiff", () => {

  it("treats a new block as all added and a deleted one as all removed", () => {
    expect(wordDiff("", "new line")).toEqual([{ text: "new line", kind: "add" }]);
    expect(wordDiff("gone line", "")).toEqual([{ text: "gone line", kind: "del" }]);
  });

  it("reads a text too long for the table as a whole replace", () => {
    const big = Array.from({ length: 2500 }, (_, i) => `w${i}`).join(" ");
    expect(wordDiff(big, `${big} x`)).toEqual([
      { text: big, kind: "del" },
      { text: `${big} x`, kind: "add" },
    ]);
  });
});

describe("addedSpans", () => {
  it("gives the after text's new words, without the spaces around them", () => {
    const after = "the big dog sat down";
    expect(addedSpans("the cat sat", after).map(([a, b]) => after.slice(a, b))).toEqual(["big dog", "down"]);
    expect(addedSpans("same words", "same words")).toEqual([]);
    expect(addedSpans("", "all new")).toEqual([[0, 7]]);
  });
});
