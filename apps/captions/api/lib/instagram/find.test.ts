import { describe, expect, it } from "vitest";
import { makeEmbedding } from "./embed";
import { buildFindDoc, queryTerms, rankFind, stem, termInSet, termsOf, type FindDocInput } from "./find";

const doc = (over: Partial<FindDocInput> & { id: string }) =>
  buildFindDoc({
    kind: "reel",
    idea: [],
    slides: [],
    transcript: "",
    caption: [],
    comments: "",
    vector: makeEmbedding(over.id).vector,
    virality: 0,
    takenAt: 0,
    ...over,
  });

describe("stem / termsOf", () => {
  it("stems the common English endings", () => {
    const table: Array<[string, string]> = [
      ["plants", "plant"],
      ["gardening", "garden"],
      ["running", "run"],
      ["sleeping", "sleep"],
      ["puppies", "puppy"],
      ["classes", "class"],
      ["boxes", "box"],
      ["walked", "walk"],
      ["stopped", "stop"],
      ["speed", "speed"],
      ["bus", "bus"],
      ["yes", "yes"],
      ["thing", "thing"],
      ["falling", "fall"],
      ["adult's", "adult"],
    ];
    for (const [input, want] of table) expect(stem(input), input).toBe(want);
  });

  it("drops stopwords, hashes and duplicates", () => {
    expect(queryTerms("plants and gardening")).toEqual(["plant", "garden"]);
    expect(termsOf("#Gardening plants, PLANTS! the plant")).toEqual(["garden", "plant"]);
    expect(queryTerms("the and of")).toEqual([]);
  });
});

describe("rankFind", () => {
  const caption = doc({ id: "caption", caption: ["Our plant routine"], virality: 10 });
  const both = doc({ id: "both", transcript: "we garden in the plant every week", virality: 5 });
  const unrelated = doc({ id: "other", caption: ["Sleep training tips"] });

  it("filters by kind and applies the limit", () => {
    const post = doc({ id: "post", kind: "post", caption: ["plant"] });
    expect(rankFind("plant", [caption, post], { kind: "post" }).map((h) => h.id)).toEqual(["post"]);
    expect(rankFind("plant", [caption, post, both], { limit: 2 })).toHaveLength(2);
  });

  it("breaks ties by virality then date", () => {
    const a = doc({ id: "a", caption: ["plant"], virality: 1, takenAt: 5 });
    const b = doc({ id: "b", caption: ["plant"], virality: 9, takenAt: 1 });
    const c = doc({ id: "c", caption: ["plant"], virality: 1, takenAt: 9 });
    expect(rankFind("plant", [a, b, c]).map((h) => h.id)).toEqual(["b", "c", "a"]);
  });

  it("returns nothing for an empty or stopword-only query", () => {
    expect(rankFind("", [caption])).toEqual([]);
    expect(rankFind("the and", [caption])).toEqual([]);
  });

  it("keeps a semantic-only hit when the text is nearly identical", () => {
    const text = "sleep training tips for puppies who fight bedtime";
    const twin = doc({ id: "twin", vector: makeEmbedding(text).vector });
    const hits = rankFind(text, [twin, unrelated]);
    expect(hits.some((h) => h.id === "twin")).toBe(true);
  });

  it("matches a longer form of the same word", () => {
    expect(termInSet(new Set(["gardener"]), "garden")).toBe(true);
    expect(termInSet(new Set(["sleep"]), "garden")).toBe(false);
  });

  it("finds 'risk' in 'Risky Play for Adults' first, and a post with both words beats one-word idea matches", () => {
    const risky = doc({ id: "risky", idea: ["Risky Play for Adults", "Let adults take risks"], caption: ["Why risky play matters"], virality: 1 });
    const playDates = doc({ id: "play-dates", idea: ["Play dates for puppies"], virality: 500 });
    const playBox = doc({ id: "play-box", idea: ["Play with a cardboard box"], virality: 500 });
    const captionOnly = doc({ id: "caption-only", caption: ["risky play at the park"], virality: 1 });
    expect(rankFind("risk", [playDates, risky, playBox]).map((h) => h.id)).toEqual(["risky"]);
    const ids = rankFind("risky play", [playDates, playBox, captionOnly, risky]).map((h) => h.id);
    expect(ids.slice(0, 2)).toEqual(["risky", "caption-only"]);
    expect(ids.slice(2).sort()).toEqual(["play-box", "play-dates"]);
  });
});
