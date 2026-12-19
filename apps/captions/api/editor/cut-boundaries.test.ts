import { expect, it } from "vitest";
import type { Timeline } from "../../contracts/editor";
import { coverageOfPlan } from "../mcp-tools/editor-coverage";
import { timelineEdges, speechEdges, textCollisions } from "./cut-boundaries";
import { compareRanges } from "./picture-use";

it("detects a word clipped at the rendered frame and a fade over a complete word", () => {
  const tl = { fps: 25, sources: { a: { fps: 100 } }, tracks: { A1: {
    items: [{ src: "a", rec: 2091, in: 44263, len: 47, fade_out: 1 }],
  } } } as unknown as Timeline;
  const word = { w: "sunshine", s: 444.2, e: 444.91 };
  expect(timelineEdges(tl, { a: [word] }).risks).toMatchObject([
    { at: 85.52, source_s: 444.51, reason: "trim", word: word.w, affected_source_s: 0.44 },
  ]);
  expect(timelineEdges(tl, { a: [{ ...word, e: 444.49 }] }).risks[0]?.reason).toBe("fade");
  expect(timelineEdges(tl, {}).unverified).toHaveLength(1);
  expect(timelineEdges(tl, { a: [{ ...word, w: "" }] }).unverified).toHaveLength(1);
  tl.tracks.A1.mute = true;
  expect(timelineEdges(tl, {}).cuts).toBe(0);
});

it("shows the source word after a short ending even if the cut falls between words", () => {
  const words = [{ w: "right", s: 4, e: 4.4 }, { w: "now", s: 4.45, e: 5 }];
  const report = speechEdges([{ src: "film", at: 0, from: 0, span: 4.44, duration: 4.44, words }]);
  expect(report.ending).toMatchObject({ last_words: "right", next_source_word: "now", gap_s: 0.01 });
});

it("finds the clipped and next word when transcript segments arrive out of order", () => {
  const words = [{ w: "later", s: 7, e: 8 }, { w: "now", s: 5, e: 6 }, { w: "right", s: 4, e: 4.8 }, { w: "yes", s: 4.1, e: 4.2 }, { w: "earlier", s: 2, e: 3 }];
  const report = speechEdges([{ src: "film", at: 0, from: 0, span: 4.5, duration: 4.5, words }]);
  expect(report.risks).toMatchObject([{ word: "right", reason: "trim" }]);
  expect(report.ending?.next_source_word).toBe("now");
  expect(words[0]!.w).toBe("later");
});

it("does not flag a continuous recording split for a picture change", () => {
  const clip = { src: "a", at: 0, from: 0, span: 1, duration: 1, words: [{ w: "light", s: 0.8, e: 1.1 }] };
  expect(speechEdges([clip, { ...clip, at: 1, from: 1 }]).risks).toEqual([]);
});

it("uses the last audible clip end even when another clip starts later", () => {
  const long = { src: "a", at: 0, from: 0, span: 10, duration: 10 };
  const short = { src: "b", at: 6, from: 0, span: 1, duration: 1, words: [{ w: "then", s: 0, e: 1 }] };
  expect(speechEdges([short, { ...long, words: [{ w: "end", s: 9, e: 10 }] }]).ending)
    .toMatchObject({ at: 10, last_words: "end" });
  expect(speechEdges([long, short]).ending).toBeUndefined();
});

it("catches the first six frames of a cue even though a later sample is clear", () => {
  const c = { id: "a", start: 85.44, end: 86.28, x: 10, y: 10, width: 220, height: 36 };
  const l = { ...c, start: 83, end: 85.68, id: "b" };
  expect(textCollisions([c], [l, { ...l, y: 46 }, { ...l, end: 85.44 }], 25).collisions)
    .toEqual([{ caption: "a", label: "b", at: 85.44, end: 85.68, frames: 6 }]);
});

it("counts a slowed chart reset, an earlier crop and reused readings separately", () => {
  const chart = { kind: "graphic", source: "chart", in_s: 3.5, duration_s: 7 };
  const report = coverageOfPlan({
    target_s: 14.8, shots: [chart, { ...chart, duration_s: 7.8, source_s: 3.276 }],
    previous: [
      { source: "crop", original: "chart", in_s: 3.5, source_s: 1.68, role: "picture" },
      { source: "take", in_s: 3, source_s: 10, role: "voice" },
    ],
    voice: [{ source: "take", in_s: 1, duration_s: 5, at: 0, line: "opening", words: [{ w: "today", s: 5.9, e: 6.1 }] }],
  });
  expect(report).toMatchObject({
    replay_s: 3.276, screen_s: 7.8, previous_pictures: { screen_s: 5.68 },
    voice: { previous: { screen_s: 3, replays: [{ line: "opening", overlaps: [{ at: 2 }] }] }, edges: { risks: [{ reason: "trim" }] } },
  });
  expect(() => coverageOfPlan({ target_s: 1, shots: [], captions: [{}], labels: [], fps: 25 })).toThrow("text box");
});

it("unions layered overlap and duplicate history without mistaking missing evidence for fresh footage", () => {
  const clip = { src: "a", from: 2, span: 4, at: 1, duration: 8 };
  expect(compareRanges([clip, { ...clip, at: 3 }], [clip, clip])).toMatchObject({ screen_s: 10, measured_s: 10, share_of_measured_pct: 100 });
  expect(compareRanges([clip], [])).toEqual({ status: "no_reference" });
});
