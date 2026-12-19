import { describe, expect, it } from "vitest";
import { EDIT_FORMATS } from "../../contracts/editor-policy";
import { VIDEO_SKILLS } from "../../contracts/video-skills";
import { LARGE_EDIT_GUIDE, directorChecklistFor } from "./house";

describe("Director guidance", () => {
  it.each(EDIT_FORMATS)("uses only the selected %s review guidance and retains technical checks when disabled", format => {
    const technical = directorChecklistFor();
    expect(technical).toContain("flash frames");
    expect(directorChecklistFor(format)).toContain(VIDEO_SKILLS[format].check);
    expect(directorChecklistFor(format, { [format]: { on: false } })).toBe(technical);
    expect(directorChecklistFor(format, { [format]: { check: "" } })).toBe(technical);
    const custom = directorChecklistFor(format, { [format]: { check: "Keep the slow reveal." } });
    expect(custom).toContain("Keep the slow reveal.");
    expect(custom).not.toContain(VIDEO_SKILLS[format].check);
    expect(custom).not.toContain("editor_delivery");
    expect(directorChecklistFor(format)).not.toContain("editor_delivery");
  });

  it("LARGE_EDIT_GUIDE distinguishes static look boards from real motion and guards source resolution without forcing Reels dogma", () => {
    expect(LARGE_EDIT_GUIDE).toContain("visual look boards separate from video graphics");
    expect(LARGE_EDIT_GUIDE).toContain("anim_build");
    expect(LARGE_EDIT_GUIDE).toContain("editor_delivery");
    expect(LARGE_EDIT_GUIDE).toContain("native pixel dimensions");
    expect(LARGE_EDIT_GUIDE).not.toContain("open with the face on camera in the first 1.5 s");
  });
});
