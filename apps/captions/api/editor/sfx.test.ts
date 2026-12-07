import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { EditPlan } from "../../contracts/edit-plan";
import type { TimelineSource } from "../../contracts/editor";
import { exportGaps } from "./carry";
import { toOtio } from "./otio";
import { placeSfx, SFX_DB, SFX_GAP_S, SFX_MAX_CUE_S, sfxGainDb, sfxMoments, typeOf, type SfxSound } from "./sfx";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-sfx-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-sfx-test-secret";
const { planTimeline } = await import("./plan");

const sound = (id: string, type: SfxSound["type"], durS = 1.5): SfxSound => ({
  type,
  src: { versionId: id, name: id, fps: 30, tc: 0, dur: Math.round(durS * 30), w: 0, h: 0 },
});
const FPS = 30;

describe("a sound's type", () => {
  it("is its tag when the tag is one of the types, else a word of its file name", () => {
    expect(typeOf(["whoosh"], "Pop 01", 3)).toBe("whoosh");
    expect(typeOf(["sound effect"], "Soft Whoosh 03", 3)).toBe("whoosh");
    expect(typeOf([], "metal_hit-2", 3)).toBe("hit");
    expect(typeOf([], "whitewash", 3)).toBeNull();
    expect(typeOf([], "rain on a roof", 3)).toBeNull();
  });
});

describe("where sounds go", () => {
  it("keeps sounds at least about one every 2 s, never the same file twice in a row, and each sound's type", () => {
    const sounds = [sound("w1", "whoosh"), sound("w2", "whoosh"), sound("t1", "transition")];
    const moments = Array.from({ length: 41 }, (_, i) => ({ at: i * 0.5, prio: 1, types: ["whoosh", "transition"] as const }));
    const placed = placeSfx(moments, sounds, FPS, 30 * FPS);
    expect(placed.length).toBeGreaterThan(3);
    for (let i = 1; i < placed.length; i++) {
      expect(placed[i]!.rec - placed[i - 1]!.rec).toBeGreaterThanOrEqual(SFX_GAP_S * FPS);
      expect(placed[i]!.sound.versionId).not.toBe(placed[i - 1]!.sound.versionId);
    }
    expect(placed.every((p) => ["w1", "w2", "t1"].includes(p.sound.versionId))).toBe(true);
  });

  it("gives the higher-priority moment the slot when two are too close", () => {
    const placed = placeSfx(
      [{ at: 1, prio: 1, types: ["transition"] }, { at: 2, prio: 4, types: ["hit"] }],
      [sound("hit", "hit"), sound("tr", "transition")],
      FPS,
      10 * FPS,
    );
    expect(placed.map((p) => [p.rec, p.sound.versionId])).toEqual([[60, "hit"]]);
  });

  it("matches the type to the moment: a pop-in takes a pop, never a whoosh", () => {
    expect(placeSfx([{ at: 1, prio: 3, types: ["pop", "click", "ding"] }], [sound("w", "whoosh")], FPS, 10 * FPS)).toEqual([]);
    const placed = placeSfx([{ at: 1, prio: 3, types: ["pop", "click", "ding"] }], [sound("w", "whoosh"), sound("p", "pop")], FPS, 10 * FPS);
    expect(placed.map((p) => p.sound.versionId)).toEqual(["p"]);
  });

  it("does not repeat a single sound back to back", () => {
    const placed = placeSfx(
      [{ at: 1, prio: 1, types: ["hit"] }, { at: 4, prio: 1, types: ["hit"] }],
      [sound("h", "hit")],
      FPS,
      10 * FPS,
    );
    expect(placed.map((p) => p.rec)).toEqual([30]);
  });

  it("trims a sound to SFX_MAX_S and to the cut's end", () => {
    const [long] = placeSfx([{ at: 1, prio: 1, types: ["hit"] }], [sound("h", "hit", 5)], FPS, 10 * FPS);
    expect(long!.len).toBe(2 * FPS);
    const [end] = placeSfx([{ at: 3.5, prio: 1, types: ["hit"] }], [sound("h", "hit", 5)], FPS, 4 * FPS);
    expect(end!.len).toBe(Math.round(0.5 * FPS));
  });

  it("supports per-cue maxS up to 30 s for risers, swells, ambiences, and drones without truncating at 2 s", () => {
    const [riser] = placeSfx([{ at: 0, prio: 3, types: ["riser"] }], [sound("r1", "riser", 6)], FPS, 40 * FPS);
    expect(riser!.len).toBe(6 * FPS);
    const [drone] = placeSfx([{ at: 0, prio: 2, types: ["transition"], maxS: 25 }], [sound("d1", "transition", 28)], FPS, 40 * FPS);
    expect(drone!.len).toBe(25 * FPS);
    const [capped] = placeSfx([{ at: 0, prio: 2, types: ["riser"], maxS: 60 }], [sound("r2", "riser", 45)], FPS, 60 * FPS);
    expect(capped!.len).toBe(SFX_MAX_CUE_S * FPS);
  });

  it("layers overlapping cues cleanly across A3..A9 (e.g. 6 s riser + 0.3 s impact hit + simultaneous swell)", () => {
    const sounds = [sound("r1", "riser", 6), sound("h1", "hit", 0.3), sound("w1", "whoosh", 1.2)];
    const placed = placeSfx(
      [
        { at: 0, prio: 3, types: ["riser"], maxS: 6 },
        { at: 5.8, prio: 4, types: ["hit"], maxS: 0.3 },
        { at: 5.8, prio: 2, types: ["whoosh"], layer: true },
      ],
      sounds,
      FPS,
      15 * FPS,
    );
    expect(placed.map((p) => [p.sound.versionId, p.track, p.rec, p.len])).toEqual([
      ["r1", "A3", 0, 6 * FPS],
      ["h1", "A4", Math.round(5.8 * FPS), Math.round(0.3 * FPS)],
      ["w1", "A5", Math.round(5.8 * FPS), Math.round(1.2 * FPS)],
    ]);
  });

  it("scales SFX gain per policy sfxStyle (none, subtle, cinematic, punchy_shortform) and honors per-cue gainDb", () => {
    const sounds = [sound("h1", "hit", 0.5), sound("p1", "pop", 0.5)];
    const moments = [
      { at: 1, prio: 4, types: ["hit"] as const },
      { at: 4, prio: 3, types: ["pop"] as const },
    ];
    expect(placeSfx(moments, sounds, FPS, 10 * FPS, { style: "none" })).toEqual([]);
    expect(sfxGainDb({ style: "none", type: "hit" })).toBeNull();

    const subtle = placeSfx(moments, sounds, FPS, 10 * FPS, { style: "subtle" });
    const cinematic = placeSfx(moments, sounds, FPS, 10 * FPS, { style: "cinematic" });
    const punchy = placeSfx(moments, sounds, FPS, 10 * FPS, { style: "punchy_shortform" });
    expect(subtle.every((p) => p.gainDb < SFX_DB)).toBe(true);
    expect(cinematic[0]!.gainDb).toBeGreaterThan(cinematic[1]!.gainDb); // hit louder than pop in cinematic
    expect(punchy.every((p) => p.gainDb > SFX_DB)).toBe(true);

    const [custom] = placeSfx([{ at: 1, prio: 4, types: ["hit"], gainDb: -4 }], sounds, FPS, 10 * FPS, { style: "subtle" });
    expect(custom!.gainDb).toBe(-4);
  });

  it("onset-aligns sounds with onsetS and anti-stacks colliding same-type card-cue moments", () => {
    const sounds: SfxSound[] = [
      { ...sound("p1", "pop", 0.6), onsetS: 0.1 },
      sound("p2", "pop", 0.6),
      sound("h1", "hit", 0.5),
    ];
    const placed = placeSfx(
      [
        { at: 2.0, prio: 5, types: ["pop"], kind: "pop", label: "gift lands", source: "card-cue" },
        { at: 2.08, prio: 5, types: ["pop"], kind: "pop", label: "stacked dup", source: "card-cue" },
        { at: 2.0, prio: 5, types: ["hit"], kind: "impact", label: "distinct layer", source: "card-cue" },
      ],
      sounds,
      FPS,
      10 * FPS,
    );
    expect(placed).toHaveLength(2);
    const pop = placed.find((p) => p.sound.versionId === "p1")!;
    const hit = placed.find((p) => p.sound.versionId === "h1")!;
    // Onset-aligned 0.1 s earlier (60 - 3 = 57 frames)
    expect(pop.rec).toBe(57);
    expect(pop.kind).toBe("pop");
    expect(pop.label).toBe("gift lands");
    expect(hit.track).toBe("A4");
  });
});

describe("the moments a plan marks", () => {
  const shots = [
    { at: 0, dur: 4, src: { source: "speaker", inS: 0 } },
    { at: 4, dur: 4, src: { source: "broll", inS: 0 }, enter: "whip" as const },
    { at: 8, dur: 4, src: { source: "speaker", inS: 0 }, enter: "flash" as const },
  ];
  it("marks text pop-ins, B-roll in and out, and each shot's entry, but not the first shot's", () => {
    const got = sfxMoments({ shots, texts: [{ at: 1, dur: 1, text: "Hi" }] }, new Set(["broll"]), 12);
    // the text's pop; B-roll in at 4 and out at 8 (a whoosh each); the whip at 4; the flash at 8. Nothing at 0.
    expect(got.map((m) => [m.at, m.types[0]]).sort()).toEqual([
      [1, "pop"],
      [4, "whoosh"],
      [4, "whoosh"],
      [8, "hit"],
      [8, "whoosh"],
    ].sort());
    expect(got.some((m) => m.at === 0)).toBe(false);
  });
});

describe("the timeline's sound effects", () => {
  const plan = {
    kind: "hard edit",
    w: 1920,
    h: 1080,
    fps: FPS,
    lead: { type: "sources" as const },
    texts: [{ at: 1, dur: 1, text: "Tiny Acrobatics" }],
    shots: [
      { at: 0, dur: 4, src: { source: "game", inS: 0 }, sound: "off" as const },
      { at: 4, dur: 4, src: { source: "game", inS: 0 }, sound: "off" as const, enter: "flash" as const },
      { at: 8, dur: 4, src: { source: "game", inS: 0 }, sound: "off" as const, enter: "whip" as const },
    ],
  } satisfies EditPlan;
  const game: TimelineSource = { versionId: "game", name: "Run", fps: FPS, tc: 0, dur: 1800, w: 1920, h: 1080 };
  const sounds = [sound("s_pop", "pop", 0.6), sound("s_hit", "hit", 9), sound("s_whoosh", "whoosh", 1.5)];

  it("places text, flash and whip sounds on A3 at their moments, each sound a source the timeline carries", () => {
    const tl = planTimeline(plan, { game }, "Run v1", { sounds, broll: new Set() });
    expect(tl.tracks.A3.items.map((i) => [i.rec, i.src, i.len, i.gainDb])).toEqual([
      [30, "s_pop", 18, SFX_DB],
      [120, "s_hit", 60, SFX_DB],
      [240, "s_whoosh", 45, SFX_DB],
    ]);
    for (const i of tl.tracks.A3.items) expect(tl.sources[i.src]).toBeDefined();
  });

  it("preserves computed onset trim (p.in) and auto-calibrated gainDb (p.gainDb) in planTimeline", () => {
    const earlyPlan: EditPlan = {
      ...plan,
      texts: [{ at: 0.2, dur: 1, text: "Early Pop" }],
    };
    const calibratedSounds = [
      { ...sound("s_pop_hot", "pop", 1.2), onsetS: 0.5, activeRmsDbfs: -4, peakDbfs: -0.5 },
      { ...sound("s_hit_hot", "hit", 2.0), onsetS: 0.1, activeRmsDbfs: -6, peakDbfs: -1 },
      { ...sound("s_whoosh_hot", "whoosh", 1.5), onsetS: 0.2, activeRmsDbfs: -30, peakDbfs: -18 },
    ];
    const tl = planTimeline(earlyPlan, { game }, "Calibrated v1", { sounds: calibratedSounds, broll: new Set() });
    const popItem = tl.tracks.A3.items.find((i) => i.src === "s_pop_hot");
    expect(popItem).toBeDefined();
    // Moment at 0.2s with 0.5s onset cannot shift before t=0 -> trimmed via item.in > 0
    expect(popItem!.in).toBeGreaterThan(0);
    // Hot -4 dBFS pop is auto-attenuated well below default SFX_DB (-10)
    expect(popItem!.gainDb).not.toBe(SFX_DB);
    expect(popItem!.gainDb!).toBeLessThan(SFX_DB);
  });

  it("places nothing when the sound set is none (no sound choice)", () => {
    const tl = planTimeline(plan, { game }, "Run v1", null);
    expect(tl.tracks.A3.items).toEqual([]);
    expect(Object.keys(tl.sources)).toEqual(["game"]);
  });

  it("carries A3 into OTIO (Resolve) and FCPXML (Final Cut), which the notice does not list as a gap", async () => {
    const { toFcpxml } = await import("./fcpxml");
    const tl = planTimeline(plan, { game }, "Run v1", { sounds, broll: new Set() });
    const files = { game: "/tiny/game.mp4", s_pop: "/tiny/sfx-pop.wav", s_hit: "/tiny/sfx-hit.wav", s_whoosh: "/tiny/sfx-whoosh.wav" };
    expect(JSON.stringify(toOtio(tl, files))).toContain("sfx-whoosh.wav");
    expect(toFcpxml(tl, files)).toContain("sfx-whoosh.wav");
    const gaps = exportGaps(tl);
    expect(gaps.resolve ?? []).not.toContain("sound effects");
    expect(gaps["final-cut"] ?? []).not.toContain("sound effects");
    expect(gaps.premiere ?? []).not.toContain("sound effects");
  });
});

describe("real-FFmpeg SFX onset probing and ±1 frame alignment (REM-06)", () => {
  it("probes a whoosh WAV peaking at t = 0.45 s and shifts placeSfx rec earlier so impact lands within ±1 frame of 2.00 s", async () => {
    const { execFileSync } = await import("node:child_process");
    const { ffmpegCommand } = await import("../ffmpeg-runtime");
    const { probe, probeAudioOnsetS } = await import("../library/media/probe");

    // Build a real 1.0 s WAV: 0.40 s silence + 0.10 s loud whoosh burst (0.40..0.50 s, peak center 0.45 s) + 0.50 s silence
    const whooshWav = path.join(dir, "whoosh-delayed.wav");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=0.40",
      "-f", "lavfi", "-i", "sine=frequency=600:sample_rate=48000:duration=0.10",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=0.50",
      "-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]",
      "-map", "[a]", "-c:a", "pcm_s16le",
      whooshWav,
    ]);

    const directOnset = await probeAudioOnsetS(whooshWav, 1.0);
    expect(directOnset).toBeDefined();
    expect(Math.abs(directOnset! - 0.45)).toBeLessThanOrEqual(0.03);

    const probed = await probe(whooshWav);
    expect(probed.onsetS).toBeDefined();
    expect(Math.abs(probed.onsetS! - 0.45)).toBeLessThanOrEqual(0.03);

    const whoosh: SfxSound = {
      type: "whoosh",
      src: { versionId: "whoosh-1", name: "whoosh-delayed.wav", fps: FPS, tc: 0, dur: FPS, w: 0, h: 0 },
      onsetS: probed.onsetS,
    };
    const placed = placeSfx([{ at: 2.0, prio: 3, types: ["whoosh"] }], [whoosh], FPS, 5 * FPS);
    expect(placed).toHaveLength(1);
    const clip = placed[0]!;
    // Peak lands at clip.rec + onsetFrames; must be within ±1 frame of target 2.00 s (frame 60)
    const peakFrame = clip.rec + Math.round(probed.onsetS! * FPS);
    expect(Math.abs(peakFrame - 60)).toBeLessThanOrEqual(1);
    expect(clip.rec / FPS).toBeCloseTo(1.55, 1);
  }, 20_000);

  it("normalizes hot vs quiet real WAV SFX to consistent effective loudness with peak headroom (GAP-09)", async () => {
    const { sfxNormalizationDb } = await import("./sfx");
    const { probe, probeShortAudioMetrics } = await import("../library/media/probe");
    const { ffmpeg } = await import("../library/media/run");
    const hotWav = path.join(dir, "hot-rustle.wav");
    const quietWav = path.join(dir, "quiet-whoosh.wav");
    // FFmpeg lavfi sine defaults to -20 dBFS peak; +10dB => -10 dBFS peak (~-13 dBFS RMS), -2dB => -22 dBFS peak (~-25 dBFS RMS)
    await ffmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.6,volume=+10dB", "-c:a", "pcm_s16le", hotWav]);
    await ffmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.6,volume=-2dB", "-c:a", "pcm_s16le", quietWav]);

    const hotMetrics = await probeShortAudioMetrics(hotWav, 0.6);
    const quietMetrics = await probeShortAudioMetrics(quietWav, 0.6);
    expect(hotMetrics?.activeRmsDbfs).toBeDefined();
    expect(quietMetrics?.activeRmsDbfs).toBeDefined();
    expect(hotMetrics!.activeRmsDbfs! - quietMetrics!.activeRmsDbfs!).toBeGreaterThan(10);

    const hotProbe = await probe(hotWav);
    const quietProbe = await probe(quietWav);
    expect(hotProbe.activeRmsDbfs).toBeDefined();
    expect(quietProbe.activeRmsDbfs).toBeDefined();

    const hotNorm = sfxNormalizationDb(hotProbe.activeRmsDbfs, hotProbe.peakDbfs);
    const quietNorm = sfxNormalizationDb(quietProbe.activeRmsDbfs, quietProbe.peakDbfs);
    expect(hotNorm).toBeLessThan(0);
    expect(quietNorm).toBeGreaterThan(0);

    // Peak headroom protection: a clip peaking at -2 dBFS can receive at most +0.5 dB boost
    expect(sfxNormalizationDb(-28, -2)).toBeLessThanOrEqual(0.5);

    const placed = placeSfx(
      [
        { at: 1.0, prio: 3, types: ["hit"] },
        { at: 4.0, prio: 3, types: ["whoosh"] },
      ],
      [
        {
          type: "hit",
          src: { versionId: "hot-1", name: "hot-rustle.wav", fps: FPS, tc: 0, dur: 18, w: 0, h: 0 },
          activeRmsDbfs: hotProbe.activeRmsDbfs,
          peakDbfs: hotProbe.peakDbfs,
        },
        {
          type: "whoosh",
          src: { versionId: "quiet-1", name: "quiet-whoosh.wav", fps: FPS, tc: 0, dur: 18, w: 0, h: 0 },
          activeRmsDbfs: quietProbe.activeRmsDbfs,
          peakDbfs: quietProbe.peakDbfs,
        },
      ],
      FPS,
      10 * FPS,
    );
    expect(placed).toHaveLength(2);
    const effectiveHot = hotProbe.activeRmsDbfs! + placed[0]!.gainDb;
    const effectiveQuiet = quietProbe.activeRmsDbfs! + placed[1]!.gainDb;
    expect(Math.abs(effectiveHot - effectiveQuiet)).toBeLessThan(1.5);
  }, 20_000);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));
