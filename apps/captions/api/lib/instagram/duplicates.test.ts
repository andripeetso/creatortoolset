import { describe, expect, it } from "vitest";
import { detectReposts, pairMode, pairScore } from "./duplicates";

const long = "Crawling does one real thing for the brain every morning if you let them stay on the floor";

describe("pairScore", () => {

  it("ignores a short identical CTA", () => {
    expect(pairScore("Save this one", "Save this one").kind).toBeUndefined();
  });

  it("marks a paraphrased hook as a variation and ignores unrelated text", () => {
    const a = "Wait for the talking head hook in the first three seconds";
    const b = "Talking head hook during the first three seconds wait for it";
    const c = "Sunset beach vacation vlog with a drone over the water";
    expect(pairScore(a, b).kind).toBe("variation");
    expect(pairScore(a, c).kind).toBeUndefined();
  });
});

describe("pairMode", () => {
  it("skips a reel that also exists as a feed post", () => {
    expect(pairMode("reel", "carousel")).toBe("skip");
    expect(pairMode("reel", "reel")).toBe("exact");
    expect(pairMode("carousel", "carousel")).toBe("fuzzy");
  });
});

describe("detectReposts", () => {
  it("keeps the first six eligible IDs in member and library order for normalized matches", () => {
    const caption = "a".repeat(40);
    const short = caption.slice(1);
    const hit = (id: string, kind: "reel" | "post", shortcode = id) => ({
      id,
      kind,
      shortcode,
      caption,
      username: "other",
    });
    const clusters = detectReposts(
      [
        { shortcode: "r1", kind: "reel", captionPreview: caption.toUpperCase() + "!!!" },
        { shortcode: "short", kind: "reel", caption: short },
        { shortcode: "r2", kind: "reel", caption },
        { shortcode: "unknown", caption },
        { shortcode: "short2", caption: short + "!!!" },
      ],
      [
        hit("a", "post"),
        hit("b", "post"),
        hit("excluded", "reel", "short"),
        hit("c", "reel"),
        hit("c", "reel", "duplicate"),
        hit("d", "reel"),
        hit("e", "reel"),
        hit("f", "reel"),
        hit("g", "post"),
      ],
    );
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.members.map((m) => m.shortcode)).toEqual(["r1", "r2", "unknown"]);
    expect(clusters[0]?.libraryHits.map((h) => h.shortcode)).toEqual(["c", "d", "e", "f", "a", "b"]);
  });

  it("keeps the first fuzzy hit when a missing kind connects a reel to posts", () => {
    const caption = "Wait for the talking head hook in the first three seconds";
    const variation = "Talking head hook during the first three seconds wait for it";
    const clusters = detectReposts(
      [
        { shortcode: "reel", kind: "reel", caption },
        { shortcode: "unknown", caption },
        { shortcode: "post", kind: "post", caption },
        { shortcode: "variation", kind: "post", caption: variation },
      ],
      [{ id: "lib", shortcode: "hit", username: "other", kind: "post", caption: variation }],
    );
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.members.map((m) => m.shortcode)).toEqual(["reel", "unknown", "post", "variation"]);
    expect(clusters[0]).toMatchObject({
      kind: "repost",
      score: 1,
      libraryHits: [{ postId: "lib", kind: "variation", score: 0.75 }],
    });
  });

  it("clusters this account first then attaches a library hit", () => {
    const cap = "Preschool is not created equal and high achieving is not always safer";
    const clusters = detectReposts(
      [
        { shortcode: "aaa", captionPreview: cap, kind: "carousel" },
        { shortcode: "bbb", captionPreview: cap, kind: "carousel" },
        { shortcode: "ccc", captionPreview: "Unrelated cooking recipe with garlic and lemon" },
      ],
      [
        {
          id: "lib1",
          shortcode: "zzz",
          caption: cap,
          username: "other",
          kind: "carousel",
        },
      ],
    );
    const dup = clusters.find((c) => c.members.some((m) => m.shortcode === "aaa"));
    expect(dup?.kind).toBe("repost");
    expect(dup?.members.map((m) => m.shortcode).sort()).toEqual(["aaa", "bbb"]);
    expect(dup?.libraryHits.some((h) => h.postId === "lib1")).toBe(true);
  });

  it("only treats reel pairs as reposts when the full caption is identical", () => {
    const clusters = detectReposts(
      [
        { shortcode: "r1", kind: "reel", caption: `${long} version one extra sentence about crawling` },
        { shortcode: "r2", kind: "reel", caption: `${long} version two extra sentence about rolling` },
        { shortcode: "r3", kind: "reel", caption: long },
        { shortcode: "r4", kind: "reel", caption: long },
        { shortcode: "c1", kind: "carousel", caption: long },
      ],
      [],
    );
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.members.map((m) => m.shortcode).sort()).toEqual(["r3", "r4"]);
    expect(clusters[0]?.kind).toBe("repost");
  });
});
