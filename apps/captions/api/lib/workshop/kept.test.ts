import { describe, expect, it } from "vitest";
import { finished, keptByWeek, keptShare } from "./kept";

const b = (text: string, author: "ai" | "user", id = "b") => ({ id, text, author, at: 0 });

describe("kept", () => {
  it("is the share of the piece's characters still the AI's", () => {
    expect(keptShare({ kind: "carousel", blocks: [b("aaaa", "ai", "b1"), b("bbbbbbbbbbbb", "user", "b2")], caption: b("cccc", "ai") })).toBe(0.4);
    expect(keptShare({ kind: "notes", blocks: [b("x", "ai")] })).toBeUndefined();
    expect(keptShare({ kind: "reel", blocks: [b("  ", "ai")] })).toBeUndefined();
  });

  it("scores a single-typo edit on a long AI reel near 1.0 instead of dropping to 0.0", () => {
    const aiScript = Array.from({ length: 100 }, (_, i) => `word${i}`).join(" ");
    const fixedTypo = aiScript.replace("word42", "fixed42");
    const share = keptShare({
      kind: "reel",
      blocks: [b(fixedTypo, "user", "b1")],
      userEdits: [{ blockId: "b1", from: aiScript, fromAuthor: "ai", to: fixedTypo, at: 10 }],
    });
    expect(share).toBeCloseTo(0.99, 2);
  });

  it("scores a full rewrite of an AI block near 0.0 and weights mixed blocks by character length", () => {
    const aiOrigin = "alpha beta gamma delta epsilon";
    const fullRewrite = "totally different words written manually";
    expect(
      keptShare({
        kind: "reel",
        blocks: [b(fullRewrite, "user", "b1")],
        userEdits: [{ blockId: "b1", from: aiOrigin, fromAuthor: "ai", to: fullRewrite, at: 10 }],
      }),
    ).toBe(0);

    // Block 1: untouched AI (10 chars -> 10 kept)
    // Block 2: AI caption half rewritten (10 chars, 2/4 tokens kept -> 5 kept)
    // Block 3: pure user block, no AI origin (10 chars -> 0 kept)
    const mixed = keptShare({
      kind: "carousel",
      blocks: [b("1234567890", "ai", "b1"), b("1234567890", "user", "b2")],
      caption: b("one two XX", "user"),
      userEdits: [
        { blockId: "caption", from: "one two aa bb", fromAuthor: "ai", to: "one two XX", at: 5 },
      ],
    });
    // caption has 3 tokens ("one","two","xx") vs 4 ("one","two","aa","bb") -> common=2, max=4 -> retention=0.5
    // total chars = 10 + 10 + 10 = 30; kept = 10 + 0 + 5 = 15 -> 0.5
    expect(mixed).toBeCloseTo(0.5, 5);
  });

  it("counts sessions the author moved on with", () => {
    expect(finished({ status: "production" })).toBe(true);
    expect(finished({ status: "writing" })).toBe(false);
    expect(finished({ status: "writing", posted: { shortcode: "x", url: "", by: "auto", at: 0 } })).toBe(true);
  });
  it("groups by the week's Monday, median per week", () => {
    const mon = Date.UTC(2026, 10, 2); // a Monday
    const weeks = keptByWeek([
      { at: mon + 3 * 86_400_000, share: 0.2 },
      { at: mon, share: 0.6 },
      { at: mon + 86_400_000, share: 0.4 },
      { at: mon + 7 * 86_400_000, share: 1 },
    ]);
    expect(weeks).toEqual([
      { week: "2026-11-02", pieces: 3, median: 0.4 },
      { week: "2026-11-09", pieces: 1, median: 1 },
    ]);
  });
});
