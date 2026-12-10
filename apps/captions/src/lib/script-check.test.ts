import { describe, expect, it } from "vitest";
import { applyScriptEdits } from "./script-check";
import type { Word } from "./types";

const timed = (text: string, from = 0): Word[] =>
  text.split(" ").map((t, i) => ({
    id: from + i + 1,
    text: t,
    start: (from + i) * 0.5,
    end: (from + i) * 0.5 + 0.4,
    confidence: 0.5,
    timing: "aligned" as const,
  }));

const ids = () => {
  let next = 100;
  return () => next++;
};

const texts = (groups: Word[][]) => groups.map((g) => g.map((w) => w.text).join(" "));

describe("applyScriptEdits", () => {

  it("drops a caption the fix emptied", () => {
    const { groups, groupIndices } = applyScriptEdits(
      [timed("at tiny"), timed("acro", 2), timed("batics we", 3)],
      [{ from: 1, to: 3, text: "Tiny Acrobatics" }],
      ids(),
    );
    expect(texts(groups)).toEqual(["at Tiny Acrobatics", "we"]);
    expect(groupIndices).toEqual([0, 2]);
  });

  it("keeps cadence marks: new words continue the first word's thought", () => {
    const words = timed("so tiny acro batics").map((w, i) => ({ ...w, cut: (i === 1 ? 2 : 0) as 0 | 2 }));
    const { groups } = applyScriptEdits([words], [{ from: 1, to: 3, text: "Tiny Acrobatics" }], ids());
    expect(groups[0].map((w) => w.cut)).toEqual([0, 2, 0]);
  });

  it("ignores overlapping, out-of-range and empty edits", () => {
    const words = timed("the prawn position");
    const { groups, fixes } = applyScriptEdits(
      [words],
      [
        { from: 1, to: 1, text: "prone" },
        { from: 1, to: 2, text: "prone position" },
        { from: 2, to: 5, text: "x" },
        { from: 0, to: 0, text: "  " },
      ],
      ids(),
    );
    expect(texts(groups)).toEqual(["the prone position"]);
    expect(fixes).toHaveLength(1);
  });
});
