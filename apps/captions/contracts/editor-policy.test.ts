import { describe, expect, it } from "vitest";
import {
  EDIT_FORMATS,
  defaultPolicyFor,
  inferEditPolicy,
  mergeEditPolicy,
  resolveEditPolicy,
  suggestEditFormat,
} from "./editor-policy";

describe("editor-policy", () => {
  it.each([
    ["Make a YouTube documentary with an interview, a screen demo and gameplay", "documentary"],
    ["A 20 second reel from a podcast interview", "short_talking"],
    ["A YouTube video essay with a short interview", "youtube_long"],
    ["Turn this documentary into YouTube Shorts", "short_talking"],
    ["A tutorial using excerpts from a documentary", "screen_demo"],
    ["A screen recording of the new app", "screen_demo"],
  ])("prefers the requested output for %s", (brief, expected) => {
    expect(suggestEditFormat({ brief })).toBe(expected);
    expect(inferEditPolicy({ brief, name: "Interview", screenUiRatio: 0.8 }).format).toBe(expected);
  });

  it("keeps the render fallback out of planning when the goal is unclear", () => {
    const brief = "Make this look good";
    expect(suggestEditFormat({ brief })).toBeUndefined();
    expect(inferEditPolicy({ brief }).format).toBe("youtube_long");
  });

  it("defaultPolicyFor returns isolated deep clones for every EditFormat", () => {
    for (const format of EDIT_FORMATS) {
      const a = defaultPolicyFor(format);
      const b = defaultPolicyFor(format);
      expect(a.format).toBe(format);
      expect(a).toEqual(b);
      a.silenceCut.enabled = !a.silenceCut.enabled;
      a.qaRules.targetLufs = -99;
      expect(b.silenceCut.enabled).not.toBe(a.silenceCut.enabled);
      expect(b.qaRules.targetLufs).not.toBe(-99);
    }

    expect(defaultPolicyFor("short_talking").brollPolicy).toBe("talking_head_cadence");
    expect(defaultPolicyFor("short_talking").lookawayCover).toBe(true);
    expect(defaultPolicyFor("short_talking").brollCadence).toEqual({
      hookHoldS: 1.5,
      ctaHoldS: 4,
      minS: 1.2,
      maxS: 2.4,
      faceHoldS: 1.6,
    });

    expect(defaultPolicyFor("vlog_pov").silenceCut.enabled).toBe(false);
    expect(defaultPolicyFor("vlog_pov").brollPolicy).toBe("none");
    expect(defaultPolicyFor("vlog_pov").lookawayCover).toBe(false);
    expect(defaultPolicyFor("vlog_pov").qaRules.allowLongHolds).toBe(true);

    expect(defaultPolicyFor("screen_demo").framingMode).toBe("fit");
    expect(defaultPolicyFor("montage_music").qaRules.allowBeatMetronome).toBe(true);
    expect(defaultPolicyFor("documentary").qaRules.targetLufs).toBe(-16);
  });

  it("mergeEditPolicy preserves base customizations on null/undefined patch and merges nested overrides cleanly", () => {
    const customBase = defaultPolicyFor("youtube_long");
    customBase.qaRules.targetLufs = -18;
    customBase.silenceCut.minSilenceS = 2.0;

    const cloned = mergeEditPolicy(customBase, undefined);
    expect(cloned).toEqual(customBase);
    expect(cloned).not.toBe(customBase);
    expect(cloned.qaRules).not.toBe(customBase.qaRules);

    const patched = mergeEditPolicy(customBase, {
      brollPolicy: "talking_head_cadence",
      brollCadence: { minS: 1.0 },
      qaRules: { allowAudioGaps: false },
    });
    expect(patched.format).toBe("youtube_long");
    expect(patched.qaRules.targetLufs).toBe(-18);
    expect(patched.qaRules.allowAudioGaps).toBe(false);
    expect(patched.brollCadence).toMatchObject({ minS: 1.0, maxS: 2.4 });

    // Changing format resets base to the new format's defaults before applying remaining patch keys
    const switched = mergeEditPolicy(customBase, {
      format: "vlog_pov",
      sfxStyle: "cinematic",
    });
    expect(switched.format).toBe("vlog_pov");
    expect(switched.silenceCut.enabled).toBe(false);
    expect(switched.brollPolicy).toBe("none");
    expect(switched.sfxStyle).toBe("cinematic");
  });

  it("inferEditPolicy classifies formats from brief, duration, orientation, and media signals", () => {
    expect(inferEditPolicy({ brief: "POV shopping trip vlog on Meta glasses" }).format).toBe("vlog_pov");
    expect(inferEditPolicy({ brief: "POV travel vlog", hasSeparateBrollFolder: true }).brollPolicy).toBe("ai_sparse");
    expect(inferEditPolicy({ brief: "SaaS product walkthrough screen recording demo" }).format).toBe("screen_demo");
    expect(inferEditPolicy({ screenUiRatio: 0.7 }).format).toBe("screen_demo");
    expect(inferEditPolicy({ brief: "20 minute podcast interview with founder" }).format).toBe("podcast_interview");
    expect(inferEditPolicy({ brief: "Mini-doc about local bakers" }).format).toBe("documentary");
    expect(inferEditPolicy({ brief: "Audio-reactive waveform visualizer" }).format).toBe("visualizer_graphic");
    expect(inferEditPolicy({ stillRatio: 0.85 }).format).toBe("slideshow");
    expect(inferEditPolicy({ plan: true }).format).toBe("montage_music");
    expect(inferEditPolicy({ brief: "YouTube deep dive video essay", targetS: 480 }).format).toBe("youtube_long");
    expect(inferEditPolicy({ brief: "Quick 30s talking-head reel with hook", targetS: 30 }).format).toBe("short_talking");
    expect(inferEditPolicy({ portrait: true, totalSourceDurationS: 90 }).format).toBe("short_talking");
    expect(inferEditPolicy({ portrait: false, totalSourceDurationS: 120 }).format).toBe("youtube_long");
  });

  it("resolveEditPolicy merges explicit edit.policy over its format defaults and overrides inference", () => {
    const inferred = resolveEditPolicy({ brief: "My POV shopping vlog" });
    expect(inferred.format).toBe("vlog_pov");
    expect(inferred.brollPolicy).toBe("none");

    const explicit = resolveEditPolicy({
      brief: "My POV shopping vlog",
      policy: { format: "documentary", qaRules: { targetLufs: -18 } },
    });
    expect(explicit.format).toBe("documentary");
    expect(explicit.brollPolicy).toBe("ai_sparse");
    expect(explicit.qaRules.targetLufs).toBe(-18);
    expect(explicit.qaRules.allowLongHolds).toBe(true);

    // Partial policy without format overrides inferred format fields
    const partial = resolveEditPolicy({
      brief: "Quick 30s talking-head reel",
      targetS: 30,
      policy: { silenceCut: { enabled: false } },
    });
    expect(partial.format).toBe("short_talking");
    expect(partial.silenceCut.enabled).toBe(false);
    expect(partial.brollPolicy).toBe("talking_head_cadence");
  });
});
