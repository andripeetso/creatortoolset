import { describe, expect, it } from "vitest";
import { EDIT_FORMATS } from "../../contracts/editor-policy";
import { VIDEO_SKILLS, videoSkills } from "../../contracts/video-skills";
import { directorChecklistFor } from "../editor/house";
import { annotationsOf, listToolsForSession } from "../mcp";
import { guideFor } from "./editor-guide";

describe("new video guidance", () => {
  it("is available before an edit exists in both the assistant and external clients", () => {
    for (const dock of [true, false]) {
      expect(listToolsForSession({ dock }).some(t => t.name === "editor_guide")).toBe(true);
    }
    expect(annotationsOf("editor_guide")).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it.each(EDIT_FORMATS)("honors %s overrides without a second set of built-in craft rules", format => {
    const args = { brief: "Follow my outline", format, passes: true };
    const settings = { [format]: { cut: "Use long holds.", check: "Check the pause." } };
    const guide = guideFor(args, settings);
    expect(guide.review).toBe(directorChecklistFor(format, settings));
    expect(guide.skill?.cut).toBe("Use long holds.");
    expect(guide).not.toHaveProperty("craft");
    const off = guideFor(args, { [format]: { on: false } });
    expect(off).toMatchObject({ staged: false, review: directorChecklistFor() });
    expect(off.skill).toBeUndefined();
    expect(off.narration).toBeUndefined();
    expect(off.delivery).toBeUndefined();
    expect(off.workflow).not.toContain("present_edit_plan");
    expect(JSON.stringify(off)).not.toContain(VIDEO_SKILLS[format].cut);
  });

  it("opens only the requested skill, including when the source is another format", () => {
    expect(new Set(videoSkills.map(s => s.id)).size).toBe(EDIT_FORMATS.length);
    for (const skill of videoSkills) {
      const guide = guideFor({ brief: "From my interview", format: skill.format });
      expect(guide.skill).toMatchObject({ name: skill.name, cut: skill.cut });
      expect(guide.first_move).toBe(skill.start);
      expect(guide.review).toContain(skill.check);
    }
    const doc = guideFor({ brief: "A faceless doc about a fishing town", passes: true });
    expect(doc.skill?.prepare).toEqual(VIDEO_SKILLS.documentary.prepare);
    const reel = guideFor({ brief: "Make a reel from my online documentary" });
    expect(reel.skill?.name).toBe(VIDEO_SKILLS.short_talking.name);
    expect(reel.skill?.prepare).toBeUndefined();
    expect(reel.delivery).toBeUndefined();
    const intro = guideFor({ brief: "Just the opening", format: "documentary", passes: false });
    expect(intro.skill?.cut).toBe(doc.skill?.cut);
    expect(intro.skill?.prepare).toBeUndefined();
    expect(intro.delivery).toBeUndefined();
    expect(guideFor({ brief: "Enjoy this" }).skill).toBeUndefined();
  });

  it("directs the narration, clock and choice of a fresh visual approach for a documentary", () => {
    const guide = guideFor({ brief: "A documentary", passes: true });
    expect(guide.narration?.join(" ")).toMatch(/script review.*voice_plan.*timing=words.*voice_check/);
    expect(guide.visual_direction).toContain("last cut");
    expect(guideFor({ brief: "A reel", format: "short_talking" }).narration).toBeUndefined();
  });

  it("recognizes an informal documentary commission without treating a document or a trailer as a film", () => {
    for (const brief of ["Make a YouTube doc about why the town changed", "Tell the true story of a town in a 12-minute YouTube video with interviews and archive footage", "A 24-minute YouTube video with narration, old gameplay and a photo"]) {
      expect(guideFor({ brief })).toMatchObject({ format: "documentary", staged: false });
    }
    expect(guideFor({ brief: "Make a reel from a YouTube doc" }).format).toBe("short_talking");
    expect(guideFor({ brief: "Read my doc about taxes" }).format).toBeNull();
  });

  it("scales the work separately from the output format", () => {
    const demo = { brief: "Screen tutorial" };
    const simple = guideFor(demo);
    expect(simple).toMatchObject({ format: "screen_demo", basis: "suggested" });
    expect(simple.workflow).not.toContain("editor_coverage");
    for (const brief of ["Screen tutorial in six chapters", "Cut this reel. No chapters and no archive footage.", "A documentary in one pass, no approvals."]) {
      const guide = guideFor({ brief });
      expect(guide.staged).toBe(false);
      expect(guide.workflow).toBe(simple.workflow);
      expect(guide.skill?.prepare).toBeUndefined();
      expect(guide.narration).toBeUndefined();
    }
    const staged = guideFor({ brief: "Screen tutorial in six chapters", passes: true });
    expect(staged.workflow).toContain("editor_coverage");
    expect(guideFor({ ...demo, passes: true }).workflow).toBe(staged.workflow);
    expect(guideFor({ brief: "Documentary", passes: false }).workflow).toBe(simple.workflow);
  });

  it("recommends inspection for an unclear request and rejects malformed inputs", () => {
    const brief = "Make it look good";
    expect(guideFor({ brief })).toMatchObject({ format: null, basis: "unclear", first_move: expect.stringContaining("Inspect") });
    for (const args of [{ brief: " " }, { brief, format: "invalid" }, { brief, target_s: -1 }, { brief, passes: "false" }]) {
      expect(() => guideFor(args)).toThrow();
    }
  });
});
