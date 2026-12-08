import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Timeline } from "../../contracts/editor";
import { ffmpegCommand } from "../ffmpeg-runtime";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-voice-mix-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-voice-mix-test-secret";
process.env.CT_LOCAL = "1"; // This Mac: the stems task runs here at once, the server being the person's own computer
const { cleanVoice, readDraft, saveDraft, saveStep } = await import("./store");
const { emptyTracks } = await import("./timeline");
const {
  extractUsedAudioRanges,
  mapSourceOffset,
  meanKeyGainDb,
  pickOf,
  RANGE_PAD_S,
  rangesCover,
  shareOf,
  soundDue,
  soundStep,
  stemKey,
  stemsFor,
  stemsKey,
  stemsPlan,
  usedSourceRanges,
  voiceGroups,
  VOICE_NOTE,
} = await import("./voice-mix");
const { withMix } = await import("./preview");
await import("../work/tasks/enhance"); // registers the stems task (work/task-kinds.ts loads it with the worker)
type EditMeta = import("./store").EditMeta;
type StepContext = import("./engine").StepContext;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const FPS = 30;
const ff = (...args: string[]) => execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-y", ...args]);
/** The loudest sample of a file's sound, in dB (-91 or lower: silence). */
const peak = (file: string) => {
  const err = spawnSync(ffmpegCommand(), ["-hide_banner", "-i", file, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr;
  return Number(/max_volume: (-?[\d.]+|-inf) dB/.exec(err)?.[1]?.replace("-inf", "-200") ?? NaN);
};
const { probe } = await import("../library/media/probe");
const seconds = async (file: string) => (await probe(file)).duration;

/** A finished Audio Enhancer session on disk: its levelled original silent, its enhanced voice a tone, so the mix says which it plays. */
function session(id: string) {
  const s = path.join(dir, "enhance", id);
  mkdirSync(s, { recursive: true });
  ff("-f", "lavfi", "-t", "4", "-i", "anullsrc=r=48000:cl=mono", "-c:a", "aac", path.join(s, "source.m4a"));
  ff("-f", "lavfi", "-t", "4", "-i", "sine=f=440:r=48000", "-c:a", "aac", path.join(s, "enhanced.m4a"));
  writeFileSync(path.join(s, "meta.json"), JSON.stringify({ id, name: "Take", owner: "maker", hasVideo: false, duration: 4, bytes: 1, status: "done", engine: "nvidia", chain: ["nvidia"], progress: 1, createdAt: 0, updatedAt: 0 }));
}

/** 2.5 s cut: the take on V1 and its voice on A1 from 0.5 s (a gap of black and silence before it). */
function cut(): Timeline {
  const tracks = emptyTracks();
  tracks.V1.items = [{ src: "rec", in: 15, rec: 15, len: 60, link: "a" }];
  tracks.A1.items = [{ src: "rec", in: 15, rec: 15, len: 60, link: "a" }];
  return { name: "v1", fps: FPS, width: 1080, height: 1920, sources: { rec: { versionId: "rec", name: "Take 1", fps: FPS, tc: 0, dur: 120, w: 1920, h: 1080 } }, tracks, markers: [] };
}
const BUNDLE = { designSystem: "plain", grade: "none", voiceMix: "level", sfxSet: "none" };
const edit = (voice?: EditMeta["voice"]) =>
  ({ id: "6f0c2c7e-1b1a-4c3e-9d4e-0a1b2c3d4e5f", name: "Hook", sources: ["rec"], brief: "", bundle: BUNDLE, createdBy: "maker", workspaceId: "maker", ...(voice ? { voice } : {}) }) as unknown as EditMeta;
const ctx = (e: EditMeta): StepContext => ({ edit: e, variant: "v1", job: { actor: "maker" } as StepContext["job"], signal: new AbortController().signal });

describe("an edit's voice, picked", () => {
  it("is as recorded until an enhancer is picked; a recording's own pick and share only count under the edit's", () => {
    expect(pickOf(undefined, "rec")).toBe("off");
    expect(pickOf({ fx: "off", per: { rec: "nvidia" } }, "rec")).toBe("off");
    expect(pickOf({ fx: "adobespeech", per: { rec: "nvidia" } }, "rec")).toBe("nvidia");
    expect(pickOf({ fx: "adobespeech", per: { rec: "off" } }, "rec")).toBe("off");
    expect(shareOf({ fx: "nvidia", mix: { rec: 0.4 } }, "rec")).toBe(0.4);
    expect(shareOf({ fx: "nvidia" }, "rec")).toBe(1);
    expect(shareOf({ fx: "nvidia", per: { rec: "off" }, mix: { rec: 0.4 } }, "rec")).toBe(0);
  });

  it("is cleaned from a body: an id, picks that are ids, shares in steps of 0.05", () => {
    expect(cleanVoice({ fx: "nvidia", per: { a: "off", b: "Bad!", c: 3 }, mix: { a: 0.42, b: 7, c: "x" } })).toEqual({ fx: "nvidia", per: { a: "off" }, mix: { a: 0.4, b: 1 } });
    expect(cleanVoice({ fx: "../x" })).toBeUndefined();
    expect(cleanVoice("nvidia")).toBeUndefined();
    expect(cleanVoice({ fx: "off" })).toEqual({ fx: "off" });
  });

  it("plays the recordings of the voice track (none when it is muted, never a card), and its parts change with the sound or the voice", () => {
    const tl = cut();
    tl.tracks.A1.items.push({ src: "rec2", in: 0, rec: 80, len: 10 }, { src: "rec", in: 0, rec: 95, len: 5, enabled: false });
    expect(voiceGroups(tl)).toEqual(["rec", "rec2"]);
    expect(voiceGroups({ ...tl, tracks: { ...tl.tracks, A1: { ...tl.tracks.A1, mute: true } } })).toEqual([]);
    expect(stemKey("rec")).toMatch(/^[0-9a-f]{8}$/);
    const k = stemsKey(tl, { fx: "nvidia" });
    expect(stemsKey(tl, { fx: "nvidia", mix: { rec: 0.5 } })).not.toBe(k);
    expect(stemsKey({ ...tl, tracks: { ...tl.tracks, V1: { ...tl.tracks.V1, items: [] } } }, { fx: "nvidia" })).toBe(k); // the picture alone: same parts
    expect(voiceGroups({ ...tl, plan: { kind: "reel" } })).toEqual([]); // a planned cut's render mixes its own sound
  });

  it("sends an edit to the sound step only with a voice picked or made, a bed asked for, or the library's sound effects", () => {
    expect(soundDue({ brief: "" })).toBe(false);
    expect(soundDue({ voice: { fx: "off" } })).toBe(false);
    expect(soundDue({ voice: { fx: "off", per: { a: "nvidia" } } })).toBe(true);
    expect(soundDue({ voice: { fx: "nvidia" }, plan: true })).toBe(true);
    expect(soundDue({ song: "s1" })).toBe(true);
    expect(soundDue({ song: "s1", plan: true })).toBe(false);
  });
});

describe("range-only voice enhancement for long raw recordings", () => {
  it("coalesces padded (+2 s) used ranges for a 60-minute recording with 3 minutes used, and keeps full-clip for short or high-coverage files", () => {
    const tracks = emptyTracks();
    // Two nearby clips at 100-160 s and 163-220 s (gap 3 s <= 2*2 s pad -> coalesced), plus a third clip at 1800-1860 s
    tracks.A1.items = [
      { src: "hour", in: 100 * FPS, rec: 0, len: 60 * FPS },
      { src: "hour", in: 163 * FPS, rec: 60 * FPS, len: 57 * FPS },
      { src: "hour", in: 1800 * FPS, rec: 117 * FPS, len: 60 * FPS },
    ];
    const tl: Timeline = {
      name: "v1",
      fps: FPS,
      width: 1920,
      height: 1080,
      sources: { hour: { versionId: "hour", name: "Hour Raw", fps: FPS, tc: 0, dur: 3600 * FPS, w: 1920, h: 1080 } },
      tracks,
      markers: [],
    };
    const plan = usedSourceRanges(tl, "hour");
    expect(plan.fullClip).toBe(false);
    expect(plan.sourceS).toBe(3600);
    expect(plan.ranges).toEqual([
      { startS: 100 - RANGE_PAD_S, endS: 220 + RANGE_PAD_S, packedStartS: 0 },
      { startS: 1800 - RANGE_PAD_S, endS: 1860 + RANGE_PAD_S, packedStartS: 124 },
    ]);
    expect(plan.totalS).toBe(188); // ~3.1 min instead of 60 min
    expect(rangesCover(plan.ranges, [[100, 160], [1800, 1860]])).toBe(true);
    expect(rangesCover(plan.ranges, [[2500, 2520]])).toBe(false);

    // Offset mapping into packed audio file
    expect(mapSourceOffset(100, plan.ranges)).toBeCloseTo(2, 4);
    expect(mapSourceOffset(163, plan.ranges)).toBeCloseTo(65, 4);
    expect(mapSourceOffset(1800, plan.ranges)).toBeCloseTo(126, 4);

    // Short clip (<= 120 s) keeps fullClip: true
    expect(usedSourceRanges(cut(), "rec").fullClip).toBe(true);

    // Long file with >= 75% coverage keeps fullClip: true
    const highCovTracks = emptyTracks();
    highCovTracks.A1.items = [{ src: "long", in: 0, rec: 0, len: 250 * FPS }];
    const highCovTl: Timeline = {
      ...tl,
      sources: { long: { versionId: "long", name: "Long", fps: FPS, tc: 0, dur: 300 * FPS, w: 1920, h: 1080 } },
      tracks: highCovTracks,
    };
    expect(usedSourceRanges(highCovTl, "long").fullClip).toBe(true);
  });

  it("extracts coalesced used ranges via ffmpeg and maps clip source offsets transparently in stemsPlan", async () => {
    // 14 s synthetic WAV; extract two non-contiguous ranges [1..3 s] and [10..12 s] -> 4 s packed WAV
    const rawWav = path.join(dir, "long-raw.wav");
    ff("-f", "lavfi", "-t", "14", "-i", "sine=f=440:r=48000", "-c:a", "pcm_s16le", rawWav);
    const ranges = [
      { startS: 1, endS: 3, packedStartS: 0 },
      { startS: 10, endS: 12, packedStartS: 2 },
    ];
    const trimmed = path.join(dir, "trimmed-ranges.wav");
    await extractUsedAudioRanges(rawWav, ranges, trimmed);
    expect(await seconds(trimmed)).toBeCloseTo(4, 1);
    expect(peak(trimmed)).toBeGreaterThan(-30);

    // stemsPlan maps clip `in` offsets transparently through `made[src][fx].ranges`
    const tracks = emptyTracks();
    tracks.A1.items = [
      { src: "rec", in: Math.round(1.5 * FPS), rec: 0, len: 1 * FPS },
      { src: "rec", in: Math.round(10.5 * FPS), rec: 1 * FPS, len: 1 * FPS },
    ];
    const tl: Timeline = {
      name: "v1",
      fps: FPS,
      width: 1080,
      height: 1920,
      sources: { rec: { versionId: "rec", name: "Raw", fps: FPS, tc: 0, dur: 14 * FPS, w: 1920, h: 1080 } },
      tracks,
      markers: [],
    };
    const made = { rec: { nvidia: { original: "/s/orig.m4a", enhanced: "/s/nv.m4a", ranges } } };
    const plan = (await stemsPlan(edit({ fx: "nvidia" }), "v1", tl, ["rec"], made))!;
    expect(plan.parts[0]!.clips.map((c) => [c.at, c.from, c.dur])).toEqual([
      [0, 0.5, 1],
      [1, 2.5, 1],
    ]);
    expect(plan.parts[1]!.clips.map((c) => [c.at, c.from, c.dur])).toEqual([
      [0, 0.5, 1],
      [1, 2.5, 1],
    ]);
  });
});

describe("the voice's parts, planned", () => {
  const made = { rec: { nvidia: { original: "/s/orig.m4a", enhanced: "/s/nv.m4a" }, elevenlabs: { original: "/s/orig2.m4a", enhanced: "/s/el.m4a" } } };
  it("lays each recording's clips at their place in seconds; the edit's slot plays the recording's own pick; the mix weighs the edit's", async () => {
    const tl = cut();
    tl.tracks.A1.items[0]!.gainDb = -3;
    const p = (await stemsPlan(edit({ fx: "elevenlabs", per: { rec: "nvidia" }, mix: { rec: 0.25 } }), "v1", tl, ["rec"], made))!;
    const key = stemKey("rec");
    expect(p.parts.map((x) => x.name)).toEqual([`${key}.original.m4a`, `${key}.elevenlabs.m4a`, `${key}.nvidia.m4a`, "rest.m4a"]);
    const file = (part: number) => p.files[p.parts[part]!.clips[0]!.file];
    expect([file(0), file(1), file(2)]).toEqual(["/s/orig.m4a", "/s/nv.m4a", "/s/nv.m4a"]);
    expect(p.parts[0]!.clips[0]).toMatchObject({ at: 0.5, from: 0.5, dur: 2, gainDb: -3 });
    expect(p.parts[3]!.clips).toEqual([]);
    expect(p.mix).toEqual({ [`${key}.original.m4a`]: 0.75, [`${key}.elevenlabs.m4a`]: 0.25, "rest.m4a": 1 });
    expect(p.set).toEqual({ groups: [{ key, label: "Take 1", mix: 0.25 }], fx: ["elevenlabs", "nvidia"], voice: "elevenlabs", duration: 2.5 });
    // Off: the recordings as they are; nothing to choose between until each recording has a voice made
    expect((await stemsPlan(edit(), "v1", tl, ["rec"], made))!.mix).toEqual({ [`${key}.original.m4a`]: 1, "rest.m4a": 1 });
    expect(await stemsPlan(edit({ fx: "nvidia" }), "v1", tl, ["rec", "rec2"], made)).toBeNull();
  });
});

describe("the sound step: a voice made through the Audio Enhancer, in parts for Review", () => {
  beforeAll(async () => {
    session("sess-test-1");
    await saveDraft(edit().id, "v1", { timeline: cut(), notes: [] }); // makes the edit's folder
    await saveStep(edit().id, "voice", { rec: { nvidia: "sess-test-1" } });
  });

  it("files the parts and plays their mix: the enhanced voice at its share, the recording as it is under Off", async () => {
    const tl = cut();
    const e = edit({ fx: "nvidia" });
    await saveDraft(e.id, "v1", { timeline: tl, notes: [`${VOICE_NOTE}an older line`] });
    await soundStep(ctx(e));
    expect(readDraft(e.id, "v1")!.notes).toEqual([]);
    const got = (await stemsFor(e, "v1", tl))!;
    const key = stemKey("rec");
    expect(got.set).toEqual({ groups: [{ key, label: "Take 1", mix: 1 }], fx: ["nvidia"], voice: "nvidia", duration: 2.5 });
    for (const f of ["rest.m4a", `${key}.original.m4a`, `${key}.nvidia.m4a`, "mix.m4a"]) expect(existsSync(path.join(got.dir, f))).toBe(true);
    expect(await seconds(path.join(got.dir, "mix.m4a"))).toBeCloseTo(2.5, 1);
    expect(peak(path.join(got.dir, `${key}.nvidia.m4a`))).toBeGreaterThan(-30);
    expect(peak(path.join(got.dir, "mix.m4a"))).toBeGreaterThan(-30);
    // another voice: these parts are no longer this cut's
    expect(await stemsFor(edit({ fx: "nvidia", mix: { rec: 0.5 } }), "v1", tl)).toBeNull();

    // Off: the parts stay (Review can still offer NVIDIA), and the cut plays the recording as it is
    const off = edit({ fx: "off" });
    await soundStep(ctx(off));
    const o = (await stemsFor(off, "v1", tl))!;
    expect(o.set.voice).toBe("off");
    expect(o.set.fx).toEqual(["nvidia"]);
    expect(peak(path.join(o.dir, "mix.m4a"))).toBeLessThan(-80);
  });

  it("swaps a rendered preview's sound for the mix, the picture copied as it is", async () => {
    const e = edit({ fx: "nvidia" });
    await soundStep(ctx(e));
    const got = (await stemsFor(e, "v1", cut()))!;
    const video = path.join(dir, "preview.mp4");
    ff("-f", "lavfi", "-t", "2.5", "-i", "color=c=black:s=64x64:r=30", "-f", "lavfi", "-t", "2.5", "-i", "anullsrc=r=48000:cl=stereo", "-c:v", "libx264", "-c:a", "aac", "-shortest", video);
    expect(peak(video)).toBeLessThan(-80);
    await withMix(video, got.dir);
    expect(peak(video)).toBeGreaterThan(-30);
    expect(await seconds(video)).toBeCloseTo(2.5, 1);
  });

  it("clamps out-of-range mapSourceOffset and stemsPlan clip durations against packed audio bounds", async () => {
    const { mapSourceOffset } = await import("./voice-mix");
    const ranges = [{ startS: 100, endS: 110, packedStartS: 0 }];
    // Inside range maps cleanly; outside range clamps to nearest packed boundary instead of returning raw 1800s
    expect(mapSourceOffset(104, ranges)).toBe(4);
    expect(mapSourceOffset(1800, ranges)).toBe(10);
    expect(mapSourceOffset(5, ranges)).toBe(0);

    const tl = cut();
    // Request a clip starting near the end of the 10s packed range with 5s length -> clamped so from + dur <= 10
    tl.tracks.A1.items = [{ src: "rec", in: Math.round(108 * 30), len: Math.round(5 * 30), rec: 0, link: "c1" }];
    const made = { rec: { nvidia: { original: "/nonexistent/orig.wav", enhanced: "/nonexistent/enh.wav", ranges } } };
    const plan = (await stemsPlan(edit({ fx: "nvidia" }), "v1", tl, ["rec"], made))!;
    const enhPart = plan.parts.find((p) => p.name.endsWith(".nvidia.m4a"))!;
    expect(enhPart.clips[0]!.from).toBe(8);
    expect(enhPart.clips[0]!.dur).toBe(2);
  });

  it("integrates meanKeyGainDb exactly across hold keyframes and ignores NaN entries", () => {
    expect(
      meanKeyGainDb(
        [
          [0, -20, "hold"],
          [50, 0, "hold"],
          [100, 0, "hold"],
        ],
        0,
        100,
      ),
    ).toBeCloseTo(-10, 6);

    // Non-finite keyframe values are skipped; all-NaN returns 0
    expect(
      meanKeyGainDb(
        [
          [0, -20, "hold"],
          [Number.NaN, -50, "linear"],
          [25, Number.NaN, "hold"],
          [50, 0, "hold"],
          [100, 0, "hold"],
        ],
        0,
        100,
      ),
    ).toBeCloseTo(-10, 6);
    expect(meanKeyGainDb([[Number.NaN, Number.NaN, "hold"]], 0, 100)).toBe(0);
  });

  it("preserves dynamic keys.gain_db on A1 voice stems instead of flattening to a static gainDb", async () => {
    const tl = cut();
    const item = tl.tracks.A1.items[0]! as typeof tl.tracks.A1.items[number] & {
      norm_db?: number;
      keys?: { gain_db?: [number, number, "linear" | "ease" | "hold"][] };
    };
    item.norm_db = 12;
    item.keys = {
      gain_db: [
        [15, 0, "linear"],
        [45, -6, "linear"],
        [75, 0, "linear"],
      ],
    };
    const made = { rec: { nvidia: { original: "/s/orig.m4a", enhanced: "/s/nv.m4a" } } };
    const plan = (await stemsPlan(edit({ fx: "nvidia" }), "v1", tl, ["rec"], made))!;
    const enhClip = plan.parts.find((p) => p.name.endsWith(".nvidia.m4a"))!.clips[0]!;
    expect(enhClip.gainKeys).toEqual(item.keys.gain_db);
    expect(enhClip.normDb).toBeUndefined();
    expect(enhClip.inFrame).toBe(15);
  });

  it("levels stems and mix.m4a together to STEMS_TARGET_LUFS (-14 LUFS) so Review live mix matches final loudness", async () => {
    const { STEMS_TARGET_LUFS } = await import("./voice-mix");
    const { parseEbur128Output } = await import("./audio-qc");
    expect(STEMS_TARGET_LUFS).toBe(-14);

    const tl = cut();
    const made = { rec: { nvidia: { original: "/s/orig.m4a", enhanced: "/s/nv.m4a" } } };
    const plan = (await stemsPlan(edit({ fx: "nvidia" }), "v1", tl, ["rec"], made))!;
    expect(plan.targetLufs).toBe(-14);

    // Measure the rendered mix.m4a and active nvidia stem produced by soundStep:
    // the raw fixture tone is ~ -24 dB, so leveling must bring both to ~ -14 LUFS and match each other
    const e = edit({ fx: "nvidia" });
    await soundStep(ctx(e));
    const got = (await stemsFor(e, "v1", tl))!;
    const key = stemKey("rec");
    const measureLufs = (file: string) => {
      const err = spawnSync(ffmpegCommand(), ["-hide_banner", "-i", file, "-af", "ebur128=peak=true", "-f", "null", "-"], { encoding: "utf8" }).stderr;
      return parseEbur128Output(err).integratedLufs;
    };
    const mixLufs = measureLufs(path.join(got.dir, "mix.m4a"));
    const stemLufs = measureLufs(path.join(got.dir, `${key}.nvidia.m4a`));
    expect(mixLufs).not.toBeNull();
    expect(stemLufs).not.toBeNull();
    expect(mixLufs!).toBeGreaterThan(-16);
    expect(mixLufs!).toBeLessThan(-12);
    expect(Math.abs(mixLufs! - stemLufs!)).toBeLessThan(0.5);
  });
});

