import { describe, expect, it } from "vitest";
import { applyMasterToClip } from "./applyMaster";
import type { Cue, Word } from "./types";

let idCounter = 1000;
const nextId = () => idCounter++;
const nextPosId = () => idCounter++;

/** words at 0.3s spacing starting from t0 */
function ws(texts: string[], t0 = 0): Word[] {
  return texts.map((text, i) => ({
    id: idCounter++,
    text,
    start: t0 + i * 0.3,
    end: t0 + i * 0.3 + 0.25,
  }));
}

/** one cue per `per` words, mirroring a user's caption grouping */
function cuesOf(words: Word[], per: number): Cue[] {
  const cues: Cue[] = [];
  for (let i = 0; i < words.length; i += per) {
    const group = words.slice(i, i + per);
    cues.push({ id: idCounter++, start: group[0].start, end: group[group.length - 1].end, words: group });
  }
  return cues;
}

const run = (
  orig: Word[],
  master: Word[],
  masterCues: Cue[],
  target: Word[],
  targetCues: Cue[] = target.length ? cuesOf(target, target.length) : []
) =>
  applyMasterToClip(orig, master, masterCues, [], target, targetCues, 40, 2, nextPosId, nextId);

const texts = (words: Word[]) => words.map((w) => w.text);

describe("applyMasterToClip", () => {

  it("keeps another take's wording instead of copying the master's in", () => {
    // Launch C (2026-10-03): the take says it differently — nothing of
    // the master's wording may land there, only its real fix elsewhere
    const orig = ws("six months ago I finally pulled the trigger and I got a second one of these units right here and the tension".split(" "));
    const master = ws("six months ago I finally pulled the trigger and I got a second one of these units right here and the attention".split(" "));
    const target = ws("six months ago we did a big investment and produced the second one of these here and the tension".split(" "), 3);
    const res = run(orig, master, cuesOf(master, 4), target)!;
    expect(texts(res.words).join(" ")).toBe(
      "six months ago we did a big investment and produced the second one of these here and the attention"
    );
    expect(res.inserted).toBe(0);
    expect(res.corrected).toBe(1);
  });

  it("lands a fix only where the target says the same words", () => {
    // the user rewrote "A hundred percent." on the master; this take said
    // "definitely" there — no positional swap
    const orig = ws(["it", "works", "A", "hundred", "percent", "for", "us"]);
    const master = ws(["it", "works", "100%", "for", "us"]);
    const target = ws(["it", "works", "definitely", "for", "us"], 2);
    const res = run(orig, master, cuesOf(master, 5), target)!;
    expect(texts(res.words)).toEqual(["it", "works", "definitely", "for", "us"]);
    const same = ws(["it", "works", "A", "hundred", "percent", "for", "us"], 2);
    const res2 = run(orig, master, cuesOf(master, 5), same)!;
    expect(texts(res2.words)).toEqual(["it", "works", "100%", "for", "us"]);
    // the new word spans the words it replaced
    expect(res2.words[2].start).toBeCloseTo(same[2].start);
    expect(res2.words[2].end).toBeLessThanOrEqual(same[4].end);
  });

  it("hands only names the replay couldn't place to the AI, never common words", () => {
    // the take says both spots differently: "CMON is" → "CMO needs" (a name)
    // goes on with its master context, "seem" → "seemed" stays put
    const orig = ws("and the CMON is my help so it seem fine".split(" "));
    const master = ws("and the CMO needs my help so it seemed fine".split(" "));
    const target = ws("and my c m needs help so they seem fine".split(" "), 1);
    const res = run(orig, master, cuesOf(master, 4), target)!;
    expect(res.missed).toEqual(["and the CMO needs my help so"]);
    expect(texts(res.words)).toEqual(texts(target));
  });

  it("is a no-op the second time", () => {
    const orig = ws(["um", "this", "costs", "sence", "today"]);
    const master = ws(["this", "costs", "two", "cents", "today"]);
    const target = ws(["um", "this", "costs", "sence", "today"], 1);
    const once = run(orig, master, cuesOf(master, 5), target)!;
    const twice = run(orig, master, cuesOf(master, 5), once.words, once.cues)!;
    expect(texts(twice.words)).toEqual(texts(once.words));
    expect(twice.inserted).toBe(0);
  });

  it("inserts words the user added to the master into the target's gap", () => {
    const orig = ws(["this", "costs", "cents"]);
    // user added "two" between costs and cents
    const master = [
      ...ws(["this", "costs"], 0),
      { id: idCounter++, text: "two", start: 0.62, end: 0.75 },
      ...ws(["cents"], 0.9),
    ];
    const target = ws(["this", "costs", "cents"], 1); // 1.0, 1.3, 1.6
    const res = run(orig, master, cuesOf(master, 4), target)!;
    expect(texts(res.words)).toEqual(["this", "costs", "two", "cents"]);
    expect(res.inserted).toBe(1);
    const two = res.words[2];
    expect(two.start).toBeGreaterThan(res.words[1].start);
    // packed anchors → timing is borrowed around the gap midpoint
    expect(two.start).toBeLessThanOrEqual(res.words[3].start);
    expect(two.end).toBeLessThanOrEqual(res.words[3].end + 0.001);
  });

  it("strips punctuation from target-only words when the user dropped it on the master", () => {
    const orig = ws(["look,", "at", "this"]);
    const master = ws(["look", "at", "this"]);
    const target = [
      { id: idCounter++, text: "hey,", start: -0.5, end: -0.3 },
      ...ws(["look", "at", "this"], 0),
    ];
    const res = run(orig, master, cuesOf(master, 3), target)!;
    expect(texts(res.words)).toEqual(["hey", "look", "at", "this"]);
  });

  it("returns null for empty inputs", () => {
    expect(run([], [], [], [])).toBeNull();
  });
});
