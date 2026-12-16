import { describe, expect, it } from "vitest";
import { EDIT_FORMATS, defaultPolicyFor } from "../../contracts/editor-policy";
import { HOUSE_RULES, LARGE_EDIT_GUIDE, directorChecklistFor, formatRulesFor, houseRulesFor } from "./house";

describe("policy-driven house rules and director checklists (house.ts)", () => {

  it("houseRulesFor applies short-form talking-head defaults ONLY for short_talking", () => {
    const shortRules = houseRulesFor(defaultPolicyFor("short_talking"));
    expect(shortRules).toContain("open with the face on camera in the first 1.5 s");
    expect(shortRules).toContain("alternating punch-ins");
    expect(shortRules).toContain("cohesive multi-beat scenes");
    expect(shortRules).toContain("pre-lapping whooshes");
    expect(formatRulesFor("short_talking")).toContain("cohesive multi-beat scenes");

    const nonShortFormats = EDIT_FORMATS.filter((f) => f !== "short_talking");
    for (const fmt of nonShortFormats) {
      const rules = houseRulesFor(defaultPolicyFor(fmt));
      expect(rules, `${fmt} should not force first-1.5 s face hook`).not.toContain("open with the face on camera in the first 1.5 s");
      expect(rules, `${fmt} should not prescribe whoosh pre-laps`).not.toContain("pre-lapping whooshes");
      expect(rules, `${fmt} should not prescribe alternating punch-ins`).not.toContain("use alternating punch-ins");
    }

    expect(houseRulesFor(defaultPolicyFor("vlog_pov"))).toMatch(/preserve chronological story flow/i);
    expect(houseRulesFor(defaultPolicyFor("screen_demo"))).toMatch(/fit mode.*UI text/i);
    expect(houseRulesFor(defaultPolicyFor("documentary"))).toMatch(/-16 LUFS/);
    expect(houseRulesFor(defaultPolicyFor("podcast_interview"))).toMatch(/conversational flow/i);
    expect(houseRulesFor(defaultPolicyFor("montage_music"))).toMatch(/beat-synced/i);
    expect(houseRulesFor(defaultPolicyFor("slideshow"))).toMatch(/blur_bg/i);
    expect(houseRulesFor(null)).toBe(HOUSE_RULES);
  });

  it("LARGE_EDIT_GUIDE distinguishes static look boards from real motion and guards source resolution without forcing Reels dogma", () => {
    expect(LARGE_EDIT_GUIDE).toContain("visual look boards separate from video graphics");
    expect(LARGE_EDIT_GUIDE).toContain("anim_build");
    expect(LARGE_EDIT_GUIDE).toContain("native pixel dimensions");
    expect(LARGE_EDIT_GUIDE).not.toContain("open with the face on camera in the first 1.5 s");
  });

  it("directorChecklistFor tailors checklists per format and keeps Reels items strictly in short_talking", () => {
    const shortChecklist = directorChecklistFor(defaultPolicyFor("short_talking"));
    expect(shortChecklist).toContain("first-1.5 s face hook");
    expect(shortChecklist).toContain("on-camera CTA");
    expect(shortChecklist).toContain("multi-beat motion cards");

    const vlogChecklist = directorChecklistFor(defaultPolicyFor("vlog_pov"));
    expect(vlogChecklist).toMatch(/chronological story flow/i);
    expect(vlogChecklist).toMatch(/do NOT force a face-hook, punch-ins, CTA, or end card/i);

    const demoChecklist = directorChecklistFor(defaultPolicyFor("screen_demo"));
    expect(demoChecklist).toMatch(/UI never cropped/i);

    const customChecklist = directorChecklistFor(null);
    expect(customChecklist).toMatch(/brief actually asked for/i);
    expect(customChecklist).toMatch(/do NOT add unsolicited Reels\/TikTok/i);
  });
});
