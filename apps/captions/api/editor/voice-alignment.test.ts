import { expect, it } from "vitest";
import { alignedWords } from "./voice-alignment";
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
