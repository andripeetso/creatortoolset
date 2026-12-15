import { describe, expect, it } from "vitest";
import { layoutHints, previewCopy, previewLayout } from "./carousel-preview";

describe("live carousel composition", () => {
  it("lifts a closing question without waiting for a model or rewriting the setup", () => {
    const copy = previewCopy("The bus just left. What now?");
    expect(copy.words.map((p) => p.text)).toEqual(["The bus just left.", "What now?"]);
    expect(previewLayout(copy, "explain")).toMatchObject({ layout: "split", lead: copy.words[1] });
  });

  it("keeps a full-length slide within the request limit when lifting a question", () => {
    const setup = "A".repeat(3995) + ".";
    const copy = previewCopy(setup + " Go?");
    expect(copy.words).toHaveLength(2);
    expect(copy.text).toBe(setup + "\nGo?");
    expect(copy.text).toHaveLength(4000);
  });

  it("keeps pictures in reading order and strips marks and addresses from the layout request", () => {
    const copy = previewCopy("**Early light**\n\n![Sunrise](pic:abc123)\n\n[Go outside](/read)");
    expect(copy.areas.map((a) => a.kind)).toEqual(["text", "picture", "text"]);
    expect(copy.text).toBe("Early light\nGo outside");
    const layout = previewLayout(copy, "cover", { layout: "center", phrase: "Go outside" });
    expect(layout.lead).toBe(copy.words[0]);
    expect(layout.phrase).toBe("");
  });

  it("accepts only a known arrangement and accents already present in the matching slide", () => {
    expect(layoutHints([["poster", "the sun"], ["split", "the sun"]], ["See the sun", "Look up"])).toEqual([
      { layout: "poster", phrase: "the sun" },
      { layout: "split", phrase: "" },
    ]);
    expect(() => layoutHints([], ["A"])).toThrow();
    expect(() => layoutHints([["other", "A"]], ["A"])).toThrow();
  });

  it("can promote a middle beat, and never forces a list onto a single line", () => {
    const copy = previewCopy("First\n\nSecond\n\nThird");
    expect(previewLayout(copy, "example").layout).toBe("steps");
    expect(previewCopy("First\nSecond\nThird")).toEqual(copy);
    expect(previewLayout(copy, "example", { layout: "poster", phrase: "Second" }).lead).toBe(copy.words[1]);
    expect(previewLayout(previewCopy("First"), "cover", { layout: "steps", phrase: "" }).layout).toBe("poster");
    expect(previewLayout(previewCopy(""), "close").lead).toBeUndefined();
  });
});
