import { expect, it } from "vitest";
import { voicePlan, voiceWarnings } from "./voice-direction";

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
