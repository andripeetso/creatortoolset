import { describe, expect, it } from "vitest";
import { resolveEditPolicy } from "../../../contracts/editor";
import { KEEP_PRIVATE } from "../../lib/workshop/prompt";
import { fixPrompt, lookPrompt, makePrompt, parsePlan, planPrompt, type FrameInput } from "./prompts";

const lines = [
  { n: 1, text: "Here is the thing about rolling.", ok: true, seconds: 1.2, whole: 3 }, // 3 words
  { n: 2, text: "First, tuck your chin all the way.", ok: true, seconds: 2.4, whole: 3 }, // 7 words
  { n: 3, text: "Follow for the next one.", ok: false, seconds: 0, whole: 6 },
];

describe("the card plan", () => {
  it("shows each line's word budget and asks for nothing private", () => {
    const { system, user } = planPrompt({ lines, brief: "" });
    expect(user).toContain("1* (3 words at most) Here is");
    expect(user).toContain("2* (7 words at most) First,");
    expect(user).toContain("\n3 Follow for");
    expect(system).toContain(KEEP_PRIVATE);
  });

  it("refuses a card longer than its line's budget, as it refuses a line with no room", () => {
    const picked = parsePlan(JSON.stringify({ cards: [{ line: 1, text: "Tuck your chin in" }, { line: 2, text: "Tuck your chin all the way in" }, { line: 3, text: "Follow" }] }), lines);
    expect(picked).toEqual([{ line: 2, text: "Tuck your chin all the way in" }]);
    expect(parsePlan(JSON.stringify({ cards: [{ line: 1, text: "Tuck your chin" }] }), lines)).toEqual([{ line: 1, text: "Tuck your chin" }]);
  });

  it("puts the person's notes in, and takes a card over a whole line, the last one too, in the whole line's words", () => {
    const asked = planPrompt({ lines, brief: "", notes: "What the person said: cover the last shot" });
    expect(asked.user).toContain("cover the last shot");
    expect(asked.user).toMatch(/\n3 \[whole line: \d+ words at most\] Follow for/);
    expect(asked.system).toContain('"whole":true');
    const said = "Follow for more rolls every single week from us";
    expect(parsePlan(JSON.stringify({ cards: [{ line: 3, text: said, whole: true }] }), lines)).toEqual([{ line: 3, text: said, whole: true }]);
  });
});

describe("the stage", () => {
  const frame = (width: number, height: number): FrameInput => ({ brief: "", width, height, fps: 30, cards: [] });
  const band = "Words stay between y 269 and 1248 and left of x 929; the rest is under the reel's buttons and caption.";

  it("a vertical video gets the reel band in CSS pixels, and the look counts words under the buttons as broken", () => {
    expect(makePrompt({ ...frame(1080, 1920), made: 0, inspirations: 0 }).system).toContain(band);
    const look = lookPrompt({ ...frame(1080, 1920), script: "", columns: true, pictures: 0 }).system;
    expect(look).toContain(band);
    expect(look).toContain("words under the reel's buttons");
  });

  it("a landscape or 4:5 video gets neither", () => {
    for (const [w, h] of [[1920, 1080], [1080, 1350]] as const) {
      expect(makePrompt({ ...frame(w, h), made: 0, inspirations: 0 }).system).not.toContain("Words stay between");
      expect(lookPrompt({ ...frame(w, h), script: "", columns: true, pictures: 0 }).system).not.toContain("reel's buttons");
    }
  });

  it("clamps card seconds in frame prompts to [0.2, 300] and guides timeout fixes", () => {
    const made = makePrompt({
      brief: "", width: 1080, height: 1920, fps: 30, made: 0, inspirations: 0,
      cards: [
        { id: "c1", text: "Too short", seconds: 0.1 },
        { id: "c2", text: "Quick flash", seconds: 0.5 },
        { id: "c3", text: "Long graphic", seconds: 45 },
        { id: "c4", text: "Too long", seconds: 400 },
      ],
    });
    expect(made.user).toContain('c1 (0.2 s): "Too short"');
    expect(made.user).toContain('c2 (0.5 s): "Quick flash"');
    expect(made.user).toContain('c3 (45.0 s): "Long graphic"');
    expect(made.user).toContain('c4 (300.0 s): "Too long"');
    const fix = fixPrompt({ brief: "", width: 1080, height: 1920, fps: 30, cards: [], script: "function kitFrame(){}", error: "Card 1 of 1 took longer than 60 seconds to draw." });
    expect(fix.system).toContain("timed out");
  });

  it("adds transparent stage guidance, mode tags, and direction notes for overlay and mixed prompts", () => {
    const cutawayOnly = makePrompt({
      brief: "", width: 1080, height: 1920, fps: 30, made: 0, inspirations: 0,
      cards: [{ id: "c1", text: "Solid title", seconds: 2 }],
    });
    expect(cutawayOnly.system).toContain("what the script leaves unpainted is black in the video.");
    expect(cutawayOnly.user).not.toContain("[overlay]");
    expect(cutawayOnly.user).not.toContain("[cutaway]");
    expect(lookPrompt({ brief: "", width: 1080, height: 1920, fps: 30, cards: [{ id: "c1", text: "Solid title", seconds: 2 }], script: "function kitFrame(){}", columns: true, pictures: 0 }).user)
      .not.toContain("appear black on this JPEG sheet");

    const overlayOnly = makePrompt({
      brief: "", width: 1080, height: 1920, fps: 30, made: 0, inspirations: 0,
      cards: [{ id: "c1", text: "Lower third", seconds: 3, mode: "overlay", note: "bottom-left amber pill" }],
    });
    expect(overlayOnly.system).toContain("#stage starts transparent");
    expect(overlayOnly.system).toContain('card.mode === "overlay"');
    expect(overlayOnly.system).toContain('"mode":"overlay"');
    expect(overlayOnly.user).toContain('c1 (3.0 s) [overlay]: "Lower third" (direction: bottom-left amber pill)');

    const mixed = makePrompt({
      brief: "", width: 1080, height: 1920, fps: 30, made: 0, inspirations: 0,
      cards: [
        { id: "c1", text: "Full card", seconds: 2 },
        { id: "c2", text: "Badge", seconds: 2.5, mode: "overlay", note: "top right pulse" },
      ],
    });
    expect(mixed.system).toContain("For cutaway cards, #stage starts black");
    expect(mixed.system).toContain('For cards with mode: "overlay"');
    expect(mixed.user).toContain('c1 (2.0 s) [cutaway]: "Full card"');
    expect(mixed.user).toContain('c2 (2.5 s) [overlay]: "Badge" (direction: top right pulse)');

    const fixOverlay = fixPrompt({
      brief: "", width: 1080, height: 1920, fps: 30,
      cards: [{ id: "c1", text: "Badge", seconds: 2, mode: "overlay", note: "glowing border" }],
      script: "function kitFrame(){}",
      error: "Card 1 of 1 threw",
    });
    expect(fixOverlay.system).toContain("#stage starts transparent");
    expect(fixOverlay.user).toContain('c1 (2.0 s) [overlay]: "Badge" (direction: glowing border)');

    const lookOverlay = lookPrompt({
      brief: "", width: 1080, height: 1920, fps: 30,
      cards: [{ id: "c1", text: "Badge", seconds: 2, mode: "overlay" }],
      script: "function kitFrame(){}",
      columns: true,
      pictures: 0,
    });
    expect(lookOverlay.system).toContain("#stage starts transparent");
    expect(lookOverlay.user).toContain("Transparent areas of overlay cards appear black on this JPEG sheet.");
  });

  it("documents card.words, card.audio, empty card.text, stage metadata, scaled draw limits, and allows overlay fade-in/fade-out", () => {
    const made = makePrompt({
      brief: "", width: 1080, height: 1920, fps: 30, made: 0, inspirations: 0,
      cards: [
        { id: "c1", text: "Synced overlay", seconds: 8, mode: "overlay" },
        { id: "c2", text: "", seconds: 0.4, mode: "overlay", note: "neon red squiggle meme circle" },
      ],
    });
    expect(made.system).toContain("card.seconds");
    expect(made.system).toContain('"words":[{"w":"word"');
    expect(made.system).toContain('"audio":{"rms":[0.2],"bass":[0.3],"beats":[0.8],"fps":30}');
    expect(made.system).toContain("may be empty for pure graphics");
    expect(made.system).toContain("scaled draw limit");
    expect(made.system).toContain("fade or ease in/out cleanly from 0 opacity");
    expect(made.system).not.toContain("within 20 seconds");
    expect(made.user).toContain('c2 (0.4 s) [overlay]: "" (direction: neon red squiggle meme circle)');
  });

  it("gates Reel UI safe-band strictly to vertical short_talking edits and injects visual style guidance for non-Reel formats", () => {
    for (const format of ["youtube_long", "documentary", "podcast_interview", "vlog_pov", "screen_demo", "visualizer_graphic"] as const) {
      const policy = resolveEditPolicy({ policy: { format } });
      // Even on a vertical 1080x1920 frame, non-short_talking formats must not get Reel UI safe-band phrasing
      const made = makePrompt({ ...frame(1080, 1920), policy, made: 0, inspirations: 0 });
      const look = lookPrompt({ ...frame(1080, 1920), policy, script: "", columns: true, pictures: 0 });
      expect(made.system, format).not.toContain("Words stay between");
      expect(made.system, format).not.toContain("reel's buttons");
      expect(look.system, format).not.toContain("reel's buttons");
      const planned = planPrompt({ lines, brief: "", policy });
      expect(planned.system, format).not.toContain("reel");
    }

    // Explicit short_talking on vertical DOES keep Reel safe-band
    expect(makePrompt({ ...frame(1080, 1920), policy: resolveEditPolicy({ policy: { format: "short_talking" } }), made: 0, inspirations: 0 }).system).toContain(band);

    // Style guidance adapts to format/brief/notes
    expect(makePrompt({ ...frame(1920, 1080), policy: resolveEditPolicy({ policy: { format: "documentary" } }), made: 0, inspirations: 0 }).system).toContain("editorial lower-third");
    expect(makePrompt({ ...frame(1920, 1080), policy: resolveEditPolicy({ policy: { format: "visualizer_graphic" } }), made: 0, inspirations: 0 }).system).toContain("card.audio ({ rms, bass, beats, fps })");
    expect(makePrompt({
      ...frame(1920, 1080),
      policy: resolveEditPolicy({ policy: { format: "vlog_pov" } }),
      made: 0,
      inspirations: 0,
      cards: [{ id: "c1", text: "", seconds: 0.3, mode: "overlay", note: "hand-drawn meme squiggle arrow" }],
    }).system).toContain("Style focus (meme_squiggle): snappy reaction graphics, hand-drawn squiggles");
    expect(makePrompt({
      ...frame(1920, 1080),
      policy: resolveEditPolicy({ policy: { format: "screen_demo" } }),
      made: 0,
      inspirations: 0,
    }).system).toContain("Style focus (data_chart): crisp animated charts");
  });
});
