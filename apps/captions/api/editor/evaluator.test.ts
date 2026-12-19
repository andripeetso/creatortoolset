import { describe, expect, it } from "vitest";
import { buildEvaluatorPrompt, detectLoopExit, parseEvaluatorVerdict } from "./evaluator";

describe("Independent L2 Skeptical Evaluator", () => {
  it("enforces 3 honest loop exits: pass, budget, and stall", () => {
    expect(detectLoopExit([], 5)).toBe("continue");
    expect(detectLoopExit([{ pass: true, blockerCount: 0 }], 5)).toBe("pass");
    expect(detectLoopExit([{ pass: false, blockerCount: 3 }], 5)).toBe("continue");
    expect(
      detectLoopExit(
        [
          { pass: false, blockerCount: 3 },
          { pass: false, blockerCount: 1 },
        ],
        5,
      ),
    ).toBe("continue");
    // Blocker count stopped shrinking -> stall exit
    expect(
      detectLoopExit(
        [
          { pass: false, blockerCount: 2 },
          { pass: false, blockerCount: 2 },
        ],
        5,
      ),
    ).toBe("stall");
    expect(
      detectLoopExit(
        [
          { pass: false, blockerCount: 1 },
          { pass: false, blockerCount: 3 },
        ],
        5,
      ),
    ).toBe("stall");
    // Reached budget
    expect(
      detectLoopExit(
        [
          { pass: false, blockerCount: 5 },
          { pass: false, blockerCount: 4 },
          { pass: false, blockerCount: 3 },
        ],
        3,
      ),
    ).toBe("budget");
  });

  it("distinguishes incomplete replies from approval and never invents scores", () => {
    const scores = { brief: 9, originality: 8, craft: 8, pacing: 8, audio: 9 };
    const verdict = (fields: object) => parseEvaluatorVerdict(JSON.stringify({ pass: true, ...fields }));
    expect(parseEvaluatorVerdict("truncated").pass).toBeNull();
    expect(verdict({})).toMatchObject({ pass: null, scores: {} });
    expect(verdict({ scores: { brief: 9 }, findings: [] })).toMatchObject({ pass: null, scores: { brief: 9 } });
    expect(verdict({ scores, findings: "fine" }).pass).toBeNull();
    const blocker = { area: "craft", severity: "blocker", expected: "Clean title", saw: "Clipped text" };
    expect(verdict({ findings: [blocker] })).toMatchObject({ pass: null, findings: [blocker] });
    expect(verdict({ scores, findings: [{ severity: "blocker", why: "Requested title missing" }] }).pass).toBeNull();
    expect(verdict({ scores: { ...scores, audio: null }, findings: [] }).pass).toBeNull();
  });

  it("respects the verdict and blockers while keeping scores advisory", () => {
    const withBlocker = parseEvaluatorVerdict(
      JSON.stringify({
        pass: true,
        scores: { brief: 9, originality: 8, craft: 8, pacing: 8, audio: 9 },
        findings: [{ atS: 2.5, area: "craft", severity: "blocker", expected: "Clean title", saw: "Clipped text" }],
        summary: "Clipped title at 2.5s",
      }),
    );
    expect(withBlocker.pass).toBe(false);
    expect(withBlocker.findings[0]?.atS).toBe(2.5);

    const lowScore = parseEvaluatorVerdict(
      JSON.stringify({
        pass: true,
        scores: { brief: 8, originality: 6, craft: 8, pacing: 8, audio: 8 },
        findings: [],
        summary: "Generic template look",
      }),
    );
    expect(lowScore.pass).toBe(true);
    expect(lowScore.scores.originality).toBe(6);
    expect(parseEvaluatorVerdict(JSON.stringify({ ...lowScore, pass: false })).pass).toBe(false);

    const passing = parseEvaluatorVerdict(
      JSON.stringify({
        pass: true,
        scores: { brief: 9, originality: 8, craft: 9, pacing: 8, audio: 9 },
        findings: [{ atS: 10.1, area: "pacing", severity: "minor", expected: "Slightly tighter tail", saw: "0.2s extra pad" }],
        summary: "Strong cut across all criteria.",
      }),
    );
    expect(passing.pass).toBe(true);
  });

  it("builds a fresh-context evaluator prompt carrying brief, rejected approaches, and deterministic QC", () => {
    const prompt = buildEvaluatorPrompt({
      name: "Launch Reel",
      brief: "Punchy 20s product launch with crisp kinetic type",
      rejectedMd: "- v1 rejected: generic purple gradient card",
      qc: {
        ok: true,
        path: "/tmp/out.mp4",
        probe: { duration: 20, width: 1080, height: 1920, fps: 30, vcodec: "h264", acodec: "aac", format: "mp4" } as never,
        video: { ok: true },
        audio: { integratedLufs: -15.8, truePeakDbtp: -1.4, maxShortTermLufs: -14, maxMomentaryLufs: -13, lraLu: 4, sampled: false, issues: [] },
        issues: [],
        notes: ["Frozen/near-static stretch(es) (25% of video): 4s for 5s (near_static)."],
      },
      frameLabels: ["Frame 1 @ 2.00s", "Frame 2 @ 10.00s"],
    });
    expect(prompt.system).toContain("independent, skeptical");
    expect(prompt.user).toContain("generic purple gradient card");
    expect(prompt.user).toContain("-15.8 LUFS");
    expect(prompt.user).toContain("Advisory notes: Frozen/near-static stretch(es)");
    expect(prompt.user).toContain("Frame 1 @ 2.00s");
  });
});
