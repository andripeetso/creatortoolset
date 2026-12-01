import { describe, expect, it } from "vitest";
import type { EditPair } from "./edit-log";
import {
  VERBATIM_WORDS_FAIL,
  casePassed,
  compareToGroundTruth,
  countArchiveCopyWords,
  detectLeakage,
  gradeSample,
  type ArchiveCorpus,
  type EvalCase,
  type LiveTurn,
} from "../../../scripts/workshop-eval";

const rewriteCase: EvalCase = {
  id: "rewrite-sample",
  kind: "reel",
  title: "Sourdough",
  text: "Most home bakers rush the first rise and wonder why the crumb turns gummy.",
  expected: "Home bakers rush the bulk ferment and wonder why their sourdough turns gummy.",
  message: "Take another pass at this piece.",
  control: false,
};

const turnOf = (over: Partial<LiveTurn> = {}): LiveTurn => ({
  msg: { status: "done", edits: { blockIds: ["b1"] }, text: "Tightened the opener." },
  before: [rewriteCase.text],
  after: ["Home bakers rush the bulk ferment and wonder why their sourdough loaf turns gummy."],
  captionAfter: "",
  replyText: "Tightened the opener.",
  blockAuthor: "ai",
  ...over,
});

describe("workshop-eval grading and guards", () => {
  it("passes a genuine rewrite that preserves quality and computes ground-truth progress", () => {
    const r = gradeSample(rewriteCase, turnOf());
    expect(r.ok).toBe(true);
    expect(r.failReasons).toEqual([]);
    expect(r.groundTruth?.movedCloser).toBe(true);
  });

  it("fails no-ops, collapsed outputs, readThrough regressions, and heavy archive copying", () => {
    const noop = gradeSample(rewriteCase, turnOf({ after: [rewriteCase.text], msg: { status: "done", edits: { blockIds: [] } } }));
    expect(noop.ok).toBe(false);
    expect(noop.failReasons.some((x) => x.includes("no-op"))).toBe(true);

    const collapsed = gradeSample(rewriteCase, turnOf({ after: ["Too short."] }));
    expect(collapsed.ok).toBe(false);
    expect(collapsed.failReasons.some((x) => x.includes("collapsed"))).toBe(true);

    const regressed = gradeSample(
      rewriteCase,
      turnOf({
        after: ["Most home bakers rush the bulk ferment every morning.\n\nNot us.\n\nNever again."],
      }),
    );
    expect(regressed.ok).toBe(false);
    expect(regressed.failReasons.some((x) => x.includes("readThrough regressed"))).toBe(true);

    const copiedLine = "every morning we mix warm water with wild starter flour and sea salt until the dough pulls cleanly from the wooden mixing bowl";
    const words = copiedLine.split(" ");
    const sixGrams = new Set<string>();
    for (let i = 0; i + 6 <= words.length; i++) sixGrams.add(words.slice(i, i + 6).join(" "));
    const archive: ArchiveCorpus = { dir: "/tmp/archive", files: 1, sixGrams };
    expect(countArchiveCopyWords(copiedLine, rewriteCase.text, archive)).toBeGreaterThanOrEqual(VERBATIM_WORDS_FAIL);
    const copied = gradeSample(rewriteCase, turnOf({ after: [copiedLine] }), archive);
    expect(copied.ok).toBe(false);
    expect(copied.failReasons.some((x) => x.includes("archive copy"))).toBe(true);
  });

  it("enforces control-caption and control-question contracts", () => {
    const captionCase: EvalCase = { ...rewriteCase, id: "control-caption", control: true, captionOnly: true };
    const goodCaption = gradeSample(
      captionCase,
      turnOf({
        msg: { status: "done", edits: { blockIds: ["caption"] } },
        after: [rewriteCase.text],
        captionAfter: "A quick breakdown of why bulk fermentation fixes gummy crumb.",
      }),
    );
    expect(goodCaption.ok).toBe(true);

    const emptyCaption = gradeSample(
      captionCase,
      turnOf({
        msg: { status: "done", edits: { blockIds: [] } },
        after: [rewriteCase.text],
        captionAfter: "",
      }),
    );
    expect(emptyCaption.ok).toBe(false);
    expect(emptyCaption.failReasons).toContain("empty caption on control-caption");

    const questionCase: EvalCase = { ...rewriteCase, id: "control-question", control: true };
    const touchedDoc = gradeSample(
      questionCase,
      turnOf({
        msg: { status: "done", edits: { blockIds: ["b1"] } },
        after: ["Changed the piece anyway."],
        replyText: "Line 1 is weakest.",
      }),
    );
    expect(touchedDoc.ok).toBe(false);
    expect(touchedDoc.failReasons.some((x) => x.includes("document modified"))).toBe(true);
  });

  it("detects live edit-log leakage and grades cases at >= 50% failures", () => {
    const live: EditPair[] = [
      { key: "d1:b1:x", kind: "script", docKind: "reel", docTitle: "Sourdough", from: rewriteCase.text, to: rewriteCase.expected!, at: 1 },
    ];
    expect(detectLeakage([rewriteCase], live).has(rewriteCase.id)).toBe(true);
    expect(detectLeakage([{ ...rewriteCase, text: "Unseen holdout text." }], live).size).toBe(0);

    const gt = compareToGroundTruth(rewriteCase.text, rewriteCase.expected!, rewriteCase.expected!);
    expect(gt?.afterJaccard).toBe(1);
    expect(gt?.movedCloser).toBe(true);

    const pass = gradeSample(rewriteCase, turnOf());
    const fail = gradeSample(rewriteCase, turnOf({ after: [rewriteCase.text], msg: { status: "done", edits: { blockIds: [] } } }));
    expect(casePassed([pass, pass, fail])).toBe(true);
    expect(casePassed([pass, fail])).toBe(false);
    expect(casePassed([])).toBe(false);
  });
});
