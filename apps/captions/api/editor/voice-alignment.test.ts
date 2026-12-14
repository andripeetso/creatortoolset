import { expect, it } from "vitest";
import { alignedWords, remapDisplayWords } from "./voice-alignment";
import { sentencesOf } from "./analyze";

function timed(text: string, gapBefore = Infinity) {
  const characters = Array.from(text);
  const start = (i: number) => i / 10 + (i >= gapBefore ? 2 : 0);
  return alignedWords({
    characters,
    character_start_times_seconds: characters.map((_, i) => start(i)),
    character_end_times_seconds: characters.map((_, i) => start(i) + 0.1),
  })!;
}

it("keeps the actual character clock and punctuation without inventing spaces", () => {
  const words = timed("今日は雨です。明日は晴れです。", 7);
  expect(words.length).toBeGreaterThan(2);
  expect(sentencesOf(words, "take", 1)).toMatchObject([
    { text: "今日は雨です。", s: 0 }, { text: "明日は晴れです。", s: 2.7, joined: true },
  ]);
  const chinese = timed("你好。再见！");
  expect(sentencesOf(chinese, "take", 1).map(s => s.text)).toEqual(["你好。", "再见！"]);
  expect(timed("Don't re-cut it.").map(x => x.w)).toEqual(["Don't", "re-cut", "it."]);
});

it("honours a real pause without a written space and keeps surrogate pairs together", () => {
  const words = timed("A🎬B", 2);
  expect(words.map(w => w.w)).toEqual(["A🎬", "B"]);
  expect(words[1]?.s).toBe(2.2);
});

it("remapDisplayWords aligns anchors even when total token counts tie and never crosses the next anchor", () => {
  // Equal length (4 vs 4), but word 1 split into 2 ("en vidia") and words 3+4 merged ("in1994")
  const spoken = [
    { w: "en", s: 0.0, e: 0.2 },
    { w: "vidia", s: 0.2, e: 0.5 },
    { w: "launched", s: 0.5, e: 0.9 },
    { w: "in1994", s: 0.9, e: 1.5 },
  ];
  const remapped = remapDisplayWords(spoken, "NVIDIA launched in 1994");
  expect(remapped.map((w) => w.w)).toEqual(["NVIDIA", "launched", "in", "1994"]);
  // "launched" keeps its exact anchor timestamp [0.5, 0.9] rather than shifting onto "vidia"
  expect(remapped[1]).toEqual({ w: "launched", s: 0.5, e: 0.9 });
  expect(remapped[0]).toEqual({ w: "NVIDIA", s: 0.0, e: 0.5 });

  // Inserted display token between two touching spoken words stays monotonic and never passes the next anchor
  const touching = [
    { w: "hello", s: 0.0, e: 0.5 },
    { w: "world", s: 0.5, e: 1.0 },
  ];
  const inserted = remapDisplayWords(touching, "hello — world");
  expect(inserted.map((w) => w.w)).toEqual(["hello", "—", "world"]);
  expect(inserted[1]!.s).toBeGreaterThanOrEqual(inserted[0]!.e);
  expect(inserted[1]!.e).toBeLessThanOrEqual(inserted[2]!.s);
});
