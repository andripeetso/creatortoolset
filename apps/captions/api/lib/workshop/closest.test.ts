import { describe, expect, it } from "vitest";
import { closestPairs, closestPosts, overlapPosts, splitPosts, voiceSamplePosts } from "./closest";
import type { OwnPost } from "./folder";
import type { EditPair } from "./edit-log";

const DAY = 86_400_000;

const post = (
  code: string,
  spoken: string,
  saved?: number,
  extra: { views?: number; markdown?: string; takenAt?: number } = {},
): OwnPost =>
  ({
    item: {
      shortcode: code,
      takenAt: extra.takenAt ?? 0,
      kind: "reel",
      counts: {},
      insights:
        saved === undefined && extra.views === undefined
          ? undefined
          : { views: extra.views ?? 1000, ...(saved !== undefined ? { saved, shares: 0 } : {}) },
    },
    slides: spoken ? [spoken] : undefined,
    markdown: extra.markdown,
  }) as unknown as OwnPost;

const pair = (
  from: string,
  at: number,
  opts: { to?: string; docTitle?: string; key?: string } = {},
): EditPair => ({
  key: opts.key ?? `doc-${at}:b1:${from.slice(0, 20)}`,
  kind: "slide",
  docKind: "carousel",
  docTitle: opts.docTitle ?? `Doc ${at}`,
  from,
  to: opts.to ?? `${from}!`,
  at,
});

describe("closestPosts", () => {
  it("takes the posts nearest in words, blending cosine relevance with lift", () => {
    const posts = [
      post("a", "tummy time on the floor", 5),
      post("b", "tummy time and crawling floor", 50),
      post("c", "sleep schedule night"),
      post("d", "", 99),
    ];
    expect(closestPosts("floor tummy time", posts, 2).map((p) => p.item.shortcode)).toEqual(["b", "a"]);
    expect(closestPosts("nothing in common xyz", posts)).toEqual([]);
    const reposted = [
      post("a", "tummy time on the floor today", 5),
      post("a2", "tummy time on the floor today", 9),
      post("b", "crawling on the floor", 1),
    ];
    expect(closestPosts("floor crawling tummy time", reposted).map((p) => p.item.shortcode)).toEqual(["a2", "b"]);
  });

  it("never discards cosine rank for a weak topical match with huge keptPer1k, enforces MIN_SIM, and ignores lift below 1000 views", () => {
    const strong = post("strong", "sourdough starter hydration fermentation crumb crust", 5, { views: 2000 });
    const weakViral = post(
      "weak",
      "coffee espresso kettle beans crumb",
      500,
      { views: 10_000 },
    );
    const incidental = post(
      "incidental",
      "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi crumb",
      900,
      { views: 50_000 },
    );
    expect(closestPosts("sourdough starter hydration fermentation crumb", [incidental, weakViral, strong], 3).map((p) => p.item.shortcode)).toEqual([
      "strong",
      "weak",
    ]);

    const lowViews = post("low", "tummy time floor play", 200, { views: 200 }); // 1000 per 1k, but < 1000 views!
    const proven = post("proven", "tummy time floor play daily", 50, { views: 5000 });
    expect(closestPosts("tummy time floor play", [lowViews, proven], 2).map((p) => p.item.shortcode)[0]).toBe("proven");
  });

  it("indexes reel transcripts in p.markdown when slides are missing", () => {
    const reel = post("reel1", "", 20, {
      markdown: "## Slides\n\n### Slide 1 (video, 0:25)\n\nTranscript:\n\n[0:00] Montessori floor bed transitions without tears",
    });
    const other = post("other", "cooking pasta sauce garlic", 80);
    expect(closestPosts("montessori floor bed", [other, reel], 2).map((p) => p.item.shortcode)).toEqual(["reel1"]);
  });
});

describe("voiceSamplePosts & overlapPosts", () => {
  it("voiceSamplePosts picks high-performing diverse off-topic posts (sim < 0.15)", () => {
    const posts = [
      post("onTopic", "sourdough starter hydration crust crumb fermentation", 200, { views: 50_000 }),
      post("voiceA", "sleep schedule blackout curtains bedtime routine", 120, { views: 20_000 }),
      post("voiceA_dup", "sleep schedule blackout curtains bedtime routine tips", 100, { views: 20_000 }),
      post("voiceB", "morning snacks avocado banana breakfast plate", 80, { views: 15_000 }),
      post("lowViews", "trail walk park sunshine jacket", 500, { views: 300 }),
    ];
    const got = voiceSamplePosts("sourdough starter hydration crust crumb", posts, 3).map((p) => p.item.shortcode);
    expect(got).toEqual(["voiceA", "voiceB", "lowViews"]);
    expect(got).not.toContain("onTopic");
    expect(got).not.toContain("voiceA_dup");
  });

  it("overlapPosts ranks purely by topical relevance without keptPer1k distortion", () => {
    const posts = [
      post("exact", "sourdough hydration flour starter oven", 1, { views: 1000 }),
      post("partial", "sourdough bowls sleep bedtime snack", 500, { views: 50_000 }),
      post("unrelated", "banana pancakes breakfast syrup", 900, { views: 50_000 }),
    ];
    expect(overlapPosts("sourdough hydration flour starter", posts, 5).map((p) => p.item.shortcode)).toEqual(["exact", "partial"]);
  });

  it("splitPosts returns off-topic voiceSamples and on-topic alreadyPosted in one pass, with fallback when all overlap", () => {
    const posts = [
      post("onTopic", "sourdough hydration flour starter oven", 200, { views: 30_000 }),
      post("offTopic", "morning coffee espresso grinder beans", 150, { views: 20_000 }),
    ];
    const split = splitPosts("sourdough hydration flour starter", posts, 3);
    expect(split.voiceSamples.map((p) => p.item.shortcode)).toEqual(["offTopic"]);
    expect(split.alreadyPosted.map((p) => p.item.shortcode)).toEqual(["onTopic"]);

    const allOverlap = splitPosts("sourdough hydration flour starter", [posts[0]!], 3);
    expect(allOverlap.voiceSamples.map((p) => p.item.shortcode)).toEqual(["onTopic"]);
    expect(allOverlap.alreadyPosted.map((p) => p.item.shortcode)).toEqual(["onTopic"]);
  });
});

describe("closestPairs", () => {
  it("puts the nearest rewrites first and tops up with the newest from distinct docs", () => {
    const pairs = [pair("sourdough starter hydration", 1), pair("sleep schedule night", 2), pair("coffee grinder beans", 3)];
    expect(closestPairs("when does sourdough rise", pairs, 2).map((p) => p.from)).toEqual(["sourdough starter hydration", "coffee grinder beans"]);
  });

  it("enforces max 1 pair per docTitle and docId prefix in both matched results and newest top-up", () => {
    const pairs = [
      pair("sourdough hydration flour", 10, { docTitle: "Sourdough Guide", key: "d1:b1:a" }),
      pair("sourdough starter crust", 20, { docTitle: "Sourdough Guide", key: "d2:b1:b" }), // same docTitle
      pair("sourdough oven steam", 30, { docTitle: "Different Title", key: "d1:b2:c" }), // same docId prefix as d1
      pair("sleep schedule night", 40, { docTitle: "Sleep Script", key: "d3:b1:d" }),
      pair("sleep routine dark room", 50, { docTitle: "Sleep Script", key: "d3:b2:e" }), // same doc in newest padding
    ];
    const got = closestPairs("sourdough hydration", pairs, 4);
    expect(got.map((p) => p.key)).toEqual(["d1:b1:a", "d3:b2:e"]);
  });

  it("weights `to` higher than rejected `from` and favors fresher equally relevant pairs", () => {
    const byTo = pair("generic advice here", 100 * DAY, { to: "barefoot running balance arches", docTitle: "A", key: "a:b1:1" });
    const byFrom = pair("barefoot running balance arches", 100 * DAY, { to: "completely different closing line", docTitle: "B", key: "b:b1:1" });
    expect(closestPairs("barefoot running balance", [byFrom, byTo], 2).map((p) => p.docTitle)).toEqual(["A", "B"]);

    const stale = pair("morning snack protein fruit", 1 * DAY, { to: "morning snack protein fruit plate", docTitle: "Old", key: "old:b1:1" });
    const fresh = pair("morning snack protein fruit", 365 * DAY, { to: "morning snack protein fruit bowl", docTitle: "New", key: "new:b1:1" });
    expect(closestPairs("morning snack protein fruit", [stale, fresh], 1).map((p) => p.docTitle)).toEqual(["New"]);
  });
});
