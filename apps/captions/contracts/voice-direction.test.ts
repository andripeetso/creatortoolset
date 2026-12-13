import { expect, it } from "vitest";
import { spokenCopy, voicePlan, voiceWarnings } from "./voice-direction";

it("plans a long read at paragraph boundaries without rewriting the words", () => {
  const paragraphs = ["Open with a question. ".repeat(160), "Where did they go? ".repeat(160), "Look closely. ".repeat(200)].map(p => p.trim());
  const parts = voicePlan(paragraphs.join("\n\n"));
  expect(parts.map(t => t.text)).toEqual(paragraphs);
  expect(parts[1]?.previous_text).toBe(paragraphs[0]!.slice(-300));
  expect(parts[1]?.next_text).toBe(paragraphs[2]!.slice(0, 300));
  expect(voicePlan("a".repeat(5000))).toHaveLength(1);
  expect(voicePlan("   ")).toHaveLength(0);
});

it("uses sentence boundaries within long paragraphs and keeps unspaced text intact", () => {
  const words = "First the roll. Then the landing. ".repeat(300).trim();
  const parts = voicePlan(words);
  expect(parts.every(t => t.text.endsWith(".") && t.text.length <= 5000)).toBe(true);
  expect(parts.map(t => t.text).join(" ")).toBe(words);
  const line = "x" + "🎬".repeat(5100);
  const takes = voicePlan(line);
  expect(takes.map(t => t.text).join("")).toBe(line);
  expect(takes.every(t => !/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(t.text))).toBe(true);
  expect(voiceWarnings("Chapter 1: Arrival\n[whisper] Look.")).toHaveLength(2);
});

it("bounds a paid opening even without punctuation and keeps the next word and grapheme intact", () => {
  for (const script of ["word ".repeat(980).trim(), "a".repeat(349) + "👨‍👩‍👦".repeat(30)]) {
    const [first, rest] = voicePlan(script, true);
    expect(first!.text.length).toBeLessThanOrEqual(350);
    expect(first!.text + rest!.text).toBe(script.replace(/^(.{349}) /u, "$1"));
    expect(rest!.text.startsWith("word") || rest!.text.startsWith("👨‍👩‍👦")).toBe(true);
  }
});

it("previews only clear script notes and keeps ambiguous spoken text", () => {
  const { text, removed } = spokenCopy("Front Matter\nScript ID: 7\nTarget Promo: Mat\n\nSection 1: Start\n[beat]\nHello [again]\n\nWorking Title: a story.");
  expect(text).toBe("Hello [again]\n\nWorking Title: a story.");
  expect(removed).toHaveLength(5);
});

it("finds front matter after pasted whitespace without stripping a later spoken title", () => {
  const clean = spokenCopy("\n  \r\n# Front Matter\nScript ID: 10\nWorking Title: Test\nSection 1: Start\nLook.\nWorking Title: a story.");
  expect(clean.text).toBe("Look.\nWorking Title: a story.");
  expect(clean.removed).toHaveLength(4);
});
