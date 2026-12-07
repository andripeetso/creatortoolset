import { describe, expect, it } from "vitest";
import type { Timeline, TimelineSource } from "../../contracts/editor";
import type { TimedWord } from "../library/transcribe";
import { emptyTracks } from "./timeline";
import {
  formatRhythmForPrompt,
  rhythmReport,
  rhythmicCoverWindows,
  speechPhrases,
  timelineWords,
  visualShots,
} from "./rhythm";

const src = (id: string, name: string, w = 1080, h = 1920, dur = 900, fps = 30): TimelineSource => ({
  versionId: id,
  name,
  fps,
  tc: 0,
  dur,
  w,
  h,
});

function voiceOnlyTimeline(durFrames = 600, fps = 30): Timeline {
  const vo = src("vo_1", "Voiceover", 0, 0, durFrames, fps);
  const tracks = emptyTracks();
  tracks.V1.items = [{ src: "vo_1", in: 0, len: durFrames, rec: 0 }];
  tracks.A1.items = [{ src: "vo_1", in: 0, len: durFrames, rec: 0 }];
  return {
    name: "Tiny Acrobatics promo",
    fps,
    width: 1080,
    height: 1920,
    sources: { vo_1: vo },
    tracks,
    markers: [],
  };
}

/** Synthesize a realistic 20 s Tiny Acrobatics voiceover transcript with pauses and punctuation. */
function sampleSpoken(): TimedWord[] {
  const sentences: [string[], number][] = [
    [["Most", "puppies", "do", "not", "need", "more", "toys."], 0.36],
    [["They", "outgrow", "them", "in", "weeks,"], 0.24],
    [["and", "the", "floor", "mats", "sit", "in", "the", "closet."], 0.42],
    [["Instead,", "watch", "what", "five", "minutes", "of", "play", "builds."], 0.34],
    [["Balance,", "grip,", "and", "real", "body", "control."], 0.38],
    [["Tiny", "Acrobatics", "turns", "everyday", "rugs", "into", "a", "playground."], 0.40],
    [["Start", "your", "first", "drill", "today."], 0.0],
  ];
  const out: TimedWord[] = [];
  let t = 0.1;
  for (const [words, pause] of sentences) {
    for (const w of words) {
      const dur = 0.22 + Math.min(0.18, w.length * 0.018);
      out.push({ w, s: Number(t.toFixed(3)), e: Number((t + dur).toFixed(3)) });
      t += dur + 0.05;
    }
    t += pause;
  }
  return out;
}

describe("speech-synced rhythm engine (rhythm.ts)", () => {
  it("timelineWords maps trimmed, sped-up, and split A1 items onto timeline seconds", () => {
    const tl = voiceOnlyTimeline(300, 30);
    // Clip 1: source 1s..4s at 1.5x speed -> 2s on timeline (0..60f)
    // Clip 2: source 6s..9s at 1x speed -> 3s on timeline (60..150f)
    tl.tracks.A1.items = [
      { src: "vo_1", in: 30, len: 60, rec: 0, speed: 1.5 },
      { src: "vo_1", in: 180, len: 90, rec: 60 },
      { src: "vo_1", in: 270, len: 30, rec: 150, enabled: false },
    ];
    const spoken: Record<string, TimedWord[]> = {
      vo_1: [
        { w: "before", s: 0.2, e: 0.6 },
        { w: "Tiny", s: 1.0, e: 1.6 },
        { w: "jumps", s: 2.5, e: 3.1 },
        { w: "clean", s: 6.5, e: 7.0 },
        { w: "muted", s: 9.1, e: 9.4 },
      ],
    };
    const words = timelineWords(tl, spoken);
    expect(words.map((w) => w.w)).toEqual(["Tiny", "jumps", "clean"]);
    expect(words[0]!.at).toBeCloseTo(0, 2);
    expect(words[0]!.end).toBeCloseTo(0.4, 2); // 0.6 / 1.5
    expect(words[1]!.at).toBeCloseTo(1.0, 2); // (2.5 - 1.0) / 1.5
    expect(words[2]!.at).toBeCloseTo(2.5, 2); // 2.0 + (6.5 - 6.0)
  });

  it("speechPhrases splits on breath pauses and sentence punctuation", () => {
    const spoken = sampleSpoken();
    const tl = voiceOnlyTimeline(Math.ceil((spoken.at(-1)!.e + 0.5) * 30), 30);
    const words = timelineWords(tl, { vo_1: spoken });
    const phrases = speechPhrases(words, tl.tracks.V1.items[0]!.len / tl.fps);
    expect(phrases.length).toBeGreaterThanOrEqual(6);
    expect(phrases[0]!.text).toBe("Most puppies do not need more toys.");
    expect(phrases[0]!.pauseAfter).toBeGreaterThanOrEqual(0.35);
    expect(phrases.at(-1)!.text).toBe("Start your first drill today.");
  });

  it("rhythmicCoverWindows covers every frame, never cuts mid-word, runs snappier in the hook, and avoids flat metronomic runs", () => {
    const spoken = sampleSpoken();
    const totalF = Math.ceil((spoken.at(-1)!.e + 0.4) * 30);
    const tl = voiceOnlyTimeline(totalF, 30);

    const slots = rhythmicCoverWindows(tl, { vo_1: spoken }, 15);
    expect(slots).not.toBeNull();
    expect(slots!.length).toBeGreaterThanOrEqual(5);

    // 1) Exact contiguous coverage from 0 to totalF
    expect(slots![0]!.rec).toBe(0);
    for (let i = 1; i < slots!.length; i++) {
      expect(slots![i]!.rec).toBe(slots![i - 1]!.rec + slots![i - 1]!.len);
    }
    expect(slots!.at(-1)!.rec + slots!.at(-1)!.len).toBe(totalF);

    // 2) No internal cut slices through the middle of a spoken word
    const words = timelineWords(tl, { vo_1: spoken });
    for (let i = 1; i < slots!.length; i++) {
      const cutS = slots![i]!.rec / tl.fps;
      const sliced = words.find((w) => cutS > w.at + 0.08 && cutS < w.end - 0.08);
      expect(sliced, `cut at ${cutS.toFixed(2)}s sliced "${sliced?.w}"`).toBeUndefined();
    }

    // 3) Hook cuts (<5s) average snappier than the body, and durations vary (no flat run)
    const durs = slots!.map((s) => s.len / tl.fps);
    expect(Math.max(...durs) - Math.min(...durs)).toBeGreaterThan(0.4);
    const hookDurs = slots!.filter((s) => s.rec / tl.fps < 5).map((s) => s.len / tl.fps);
    expect(hookDurs.reduce((a, b) => a + b, 0) / hookDurs.length).toBeLessThanOrEqual(2.5);

    // 4) Feeding those cover windows onto V2 produces zero flatRuns and zero midWordCuts in rhythmReport
    tl.sources.b1 = src("b1", "B-roll 1", 1080, 1920, 600, 30);
    tl.sources.b2 = src("b2", "B-roll 2", 1080, 1920, 600, 30);
    tl.tracks.V2.items = slots!.map((s, idx) => ({
      src: idx % 2 === 0 ? "b1" : "b2",
      in: 0,
      len: s.len,
      rec: s.rec,
    }));
    const rep = rhythmReport(tl, { vo_1: spoken });
    expect(rep.flatRuns).toEqual([]);
    expect(rep.midWordCuts).toEqual([]);
  });

  it("rhythmReport flags metronomic flat pacing, mid-word visual cuts, and long static stretches", () => {
    const tl = voiceOnlyTimeline(540, 30); // 18 s
    tl.sources.c1 = src("c1", "Cut 1", 1080, 1920, 300, 30);
    tl.sources.c2 = src("c2", "Cut 2", 1080, 1920, 300, 30);
    // 5 identical 2.4s (72f) cuts = 12s, followed by a 6s static hold
    tl.tracks.V2.items = [
      { src: "c1", in: 0, len: 72, rec: 0 },
      { src: "c2", in: 0, len: 72, rec: 72 },
      { src: "c1", in: 0, len: 72, rec: 144 },
      { src: "c2", in: 0, len: 72, rec: 216 },
      { src: "c1", in: 0, len: 72, rec: 288 },
      { src: "c2", in: 0, len: 180, rec: 360 },
    ];
    const spoken: Record<string, TimedWord[]> = {
      vo_1: [
        { w: "acrobatics", s: 2.1, e: 2.75 }, // cut at 2.4s slices right through "acrobatics"
        { w: "drills", s: 4.5, e: 5.1 }, // cut at 4.8s slices right through "drills"
      ],
    };

    const rep = rhythmReport(tl, spoken);
    expect(rep.flatRuns).toHaveLength(1);
    expect(rep.flatRuns[0]!.count).toBe(5);
    expect(rep.midWordCuts.map((m) => m.word)).toEqual(["acrobatics", "drills"]);
    expect(rep.staticStretches).toHaveLength(1);
    expect(rep.staticStretches[0]!.durS).toBeCloseTo(6, 1);
    expect(rep.summary).toContain("FLAT PACING");
    expect(rep.summary).toContain("mid-word visual cuts");
    expect(rep.summary).toContain("long static stretch");

    const promptBlock = formatRhythmForPrompt(rep);
    expect(promptBlock).toContain("Rhythm check:");
    expect(promptBlock).toContain("Spoken beat sheet");
    expect(promptBlock).toContain("acrobatics");
  });

  it("visualShots treats transparent alpha V3 overlays as non-blocking over V2", () => {
    const tl = voiceOnlyTimeline(180, 30);
    tl.sources.base = src("base", "Base", 1080, 1920, 300, 30);
    tl.sources.badge = { ...src("badge", "Paper Badge", 1080, 1920, 90, 30), alpha: true } as TimelineSource;
    tl.tracks.V2.items = [{ src: "base", in: 0, len: 180, rec: 0 }];
    tl.tracks.V3 = { name: "Overlays", items: [{ src: "badge", in: 0, len: 60, rec: 60 }] };
    const shots = visualShots(tl);
    expect(shots).toHaveLength(1);
    expect(shots[0]!.src).toBe("base");
    expect(shots[0]!.durS).toBeCloseTo(6, 2);
  });

  it("rhythmicCoverWindows handles overlapping word timestamps and separate A1 voiceover tracks cleanly", () => {
    const tl = voiceOnlyTimeline(360, 30); // 12 s
    tl.sources.vo_a1 = src("vo_a1", "Separate Mic", 0, 0, 360, 30);
    tl.tracks.V1.items = []; // A1-only voiceover without matching V1 item
    tl.tracks.A1.items = [{ src: "vo_a1", in: 0, len: 360, rec: 0 }];
    // Overlapping word alignments (common in Whisper/Deepgram) mixed with real pauses
    const words: TimedWord[] = [
      { w: "First", s: 0.1, e: 0.6 },
      { w: "overlap", s: 0.45, e: 1.0 }, // overlaps First by 0.15s
      { w: "beat.", s: 1.05, e: 1.5 },
      { w: "Second", s: 1.85, e: 2.3 },
      { w: "slurred", s: 2.1, e: 2.7 }, // overlaps Second by 0.2s
      { w: "phrase.", s: 2.75, e: 3.2 },
      { w: "Third", s: 3.6, e: 4.1 },
      { w: "clean", s: 4.15, e: 4.6 },
      { w: "pause.", s: 4.65, e: 5.2 },
      { w: "Fourth", s: 5.65, e: 6.2 },
      { w: "phrase", s: 6.25, e: 6.8 },
      { w: "holds", s: 6.85, e: 7.4 },
      { w: "steady.", s: 7.45, e: 8.1 },
      { w: "Final", s: 8.6, e: 9.2 },
      { w: "landing", s: 9.25, e: 10.0 },
      { w: "here.", s: 10.05, e: 10.8 },
    ];
    const slots = rhythmicCoverWindows(tl, { vo_a1: words }, 15);
    expect(slots).not.toBeNull();
    expect(slots!.length).toBeGreaterThanOrEqual(4);
    expect(slots![0]!.rec).toBe(0);
    expect(slots!.at(-1)!.rec + slots!.at(-1)!.len).toBe(360);
    // No internal cut slices inside any word
    for (let i = 1; i < slots!.length; i++) {
      const cutS = slots![i]!.rec / tl.fps;
      const sliced = words.find((w) => cutS > w.s + 0.08 && cutS < w.e - 0.08);
      expect(sliced, `cut at ${cutS.toFixed(2)}s sliced "${sliced?.w}"`).toBeUndefined();
    }
  });

  it("rhythmReport honors EditPolicy allowLongHolds and allowBeatMetronome, and speechPhrases handles multilingual punctuation", async () => {
    const { defaultPolicyFor } = await import("../../contracts/editor-policy");
    const tl = voiceOnlyTimeline(540, 30); // 18s
    tl.sources.c1 = src("c1", "Cut 1", 1080, 1920, 300, 30);
    tl.sources.c2 = src("c2", "Cut 2", 1080, 1920, 300, 30);
    // 5 identical 2.4s (72f) cuts + 1 long 6s static hold
    tl.tracks.V2.items = [
      { src: "c1", in: 0, len: 72, rec: 0 },
      { src: "c2", in: 0, len: 72, rec: 72 },
      { src: "c1", in: 0, len: 72, rec: 144 },
      { src: "c2", in: 0, len: 72, rec: 216 },
      { src: "c1", in: 0, len: 72, rec: 288 },
      { src: "c2", in: 0, len: 180, rec: 360 },
    ];

    // documentary allows long holds (no staticStretches) while still noting flat pacing
    const docRep = rhythmReport(tl, {}, defaultPolicyFor("documentary"));
    expect(docRep.staticStretches).toEqual([]);
    expect(docRep.flatRuns).toHaveLength(1);

    // montage_music allows beat-synced metronomic cuts (no flatRuns)
    const montageRep = rhythmReport(tl, {}, defaultPolicyFor("montage_music"));
    expect(montageRep.flatRuns).toEqual([]);
    expect(montageRep.staticStretches).toHaveLength(1);

    // visualizer_graphic allows both long holds and regular rhythmic motion
    const vizRep = rhythmReport(tl, {}, defaultPolicyFor("visualizer_graphic"));
    expect(vizRep.flatRuns).toEqual([]);
    expect(vizRep.staticStretches).toEqual([]);

    // Multilingual punctuation (Japanese 。 / Arabic ؟ / French !) splits phrases cleanly without English pivot words
    const multiWords = [
      { w: "今日は", at: 0.1, end: 0.4 },
      { w: "晴れています。", at: 0.45, end: 0.9 },
      { w: "هل", at: 1.0, end: 1.25 },
      { w: "أنت", at: 1.3, end: 1.55 },
      { w: "مستعد؟", at: 1.6, end: 2.0 },
      { w: "Allons-y!", at: 2.1, end: 2.6 },
    ];
    const phrases = speechPhrases(multiWords, 3.0);
    expect(phrases.map((p) => p.text)).toEqual(["今日は 晴れています。", "هل أنت مستعد؟", "Allons-y!"]);
  });

  it("does not falsely flag active animated cards as staticStretches, while still flagging frozen/baked/camera holds and honoring A4..A9 SFX", () => {
    const tl = voiceOnlyTimeline(1500, 30); // 50s cut with 4 long animated cards (15s, 12s, 9s, 14s)
    tl.sources.card1 = { ...src("card1", "Card 1", 1080, 1920, 450, 30), file: "cards/v1/card1.webm" };
    tl.sources.card2 = { ...src("card2", "Card 2", 1080, 1920, 360, 30), file: "cards/v1/card2.webm" };
    tl.sources.card3 = { ...src("card3", "Card 3", 1080, 1920, 270, 30), file: "cards/v1/card3.webm" };
    tl.sources.card4 = { ...src("card4", "Card 4", 1080, 1920, 420, 30), file: "cards/v1/card4.webm" };
    tl.tracks.V2.items = [
      { src: "card1", in: 0, len: 450, rec: 0 },
      { src: "card2", in: 0, len: 360, rec: 450 },
      { src: "card3", in: 0, len: 270, rec: 810 },
      { src: "card4", in: 0, len: 420, rec: 1080 },
    ];
    expect(rhythmReport(tl).staticStretches).toEqual([]);

    // Frozen card, baked plate, or still image MUST still be flagged as a static stretch
    const tlFrozen = voiceOnlyTimeline(240, 30); // 8s
    tlFrozen.sources.card1 = { ...src("card1", "Frozen Card", 1080, 1920, 240, 30), file: "cards/v1/card1.webm" };
    tlFrozen.tracks.V2.items = [{ src: "card1", in: 0, len: 240, rec: 0, freeze: true }];
    expect(rhythmReport(tlFrozen).staticStretches).toHaveLength(1);

    const tlBaked = voiceOnlyTimeline(240, 30); // 8s
    tlBaked.sources.plate = { ...src("plate", "Baked Plate", 1080, 1920, 240, 30), file: "baked/v1/plate.mp4" };
    tlBaked.tracks.V2.items = [{ src: "plate", in: 0, len: 240, rec: 0 }];
    expect(rhythmReport(tlBaked).staticStretches).toHaveLength(1);

    // SFX stacked on A4 (not only A3) splits an 8s camera hold into two 4s stretches (< 5s threshold)
    const tlSfxA4 = voiceOnlyTimeline(240, 30); // 8s
    tlSfxA4.sources.cam = src("cam", "Camera", 1080, 1920, 240, 30);
    tlSfxA4.sources.pop = src("pop", "Pop", 0, 0, 15, 30);
    tlSfxA4.tracks.V2.items = [{ src: "cam", in: 0, len: 240, rec: 0 }];
    tlSfxA4.tracks.A4 = { name: "SFX 2", items: [{ src: "pop", in: 0, len: 15, rec: 120 }] };
    expect(rhythmReport(tlSfxA4).staticStretches).toEqual([]);
  });

  it("still flags a static stretch when an animated card on V2 is occluded by an opaque static clip on V3, while allowing a visible V3 alpha animated overlay", () => {
    // Animated card spans 0..12s on V2, but an opaque static B-roll clip on V3 covers 2..10s (8s hold)
    const tlOccluded = voiceOnlyTimeline(360, 30); // 12s
    tlOccluded.sources.card = { ...src("card", "Card", 1080, 1920, 360, 30), file: "cards/v1/card.webm" };
    tlOccluded.sources.broll = src("broll", "Static B-roll", 1080, 1920, 240, 30);
    tlOccluded.tracks.V2.items = [{ src: "card", in: 0, len: 360, rec: 0 }];
    tlOccluded.tracks.V3 = { name: "V3", items: [{ src: "broll", in: 0, len: 240, rec: 60 }] };
    const occludedRep = rhythmReport(tlOccluded);
    expect(occludedRep.staticStretches).toHaveLength(1);
    expect(occludedRep.staticStretches[0]!.from).toBeCloseTo(2, 2);
    expect(occludedRep.staticStretches[0]!.to).toBeCloseTo(10, 2);

    // Visible transparent alpha animated overlay on V3 above static V1 clip still counts as visible motion
    const tlAlphaOverlay = voiceOnlyTimeline(240, 30); // 8s
    tlAlphaOverlay.sources.cam = src("cam", "Camera", 1080, 1920, 240, 30);
    tlAlphaOverlay.sources.ov = { ...src("ov", "Animated Overlay", 1080, 1920, 240, 30), file: "cards/v1/ov.webm", alpha: true };
    tlAlphaOverlay.tracks.V1.items = [{ src: "cam", in: 0, len: 240, rec: 0 }];
    tlAlphaOverlay.tracks.V3 = { name: "V3", items: [{ src: "ov", in: 0, len: 240, rec: 0 }] };
    expect(rhythmReport(tlAlphaOverlay).staticStretches).toEqual([]);
  });
});

