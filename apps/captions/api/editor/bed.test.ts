import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Item, Timeline, TimelineSource } from "../../contracts/editor";
import type { SfxSound } from "./sfx";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-bed-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-bed-test-secret";
const { asksMusic, BED_BASE_DB, BED_DB, cutEnd, cutMoments, duckKeyframes, layBed, laySfx, laySound, MUSIC_NOTE, SFX_NOTE, speechSpansOf } = await import("./bed");
const { SFX_DB } = await import("./sfx");
const { emptyTracks } = await import("./timeline");
type EditMeta = import("./store").EditMeta;
type KeyedItem = import("./bed").KeyedItem;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const FPS = 30;
const src = (id: string, durS: number, w = 1920, file?: string): TimelineSource => ({ versionId: id, name: id, fps: FPS, tc: 0, dur: Math.round(durS * FPS), w, h: w ? 1080 : 0, ...(file ? { file } : {}) });
const it_ = (s: string, rec: number, len: number): Item => ({ src: s, in: 0, rec, len });

/** A 20 s cut around speech: the speaker on V1 and A1, B-roll at 4-6 s and 6-8 s (one run), a card at 12 s, B-roll to the end. */
function cut(): Timeline {
  const tracks = emptyTracks();
  tracks.V1.items = [{ ...it_("rec", 0, 20 * FPS), link: "a" }];
  tracks.A1.items = [{ ...it_("rec", 0, 20 * FPS), link: "a" }];
  tracks.V2.items = [it_("b1", 4 * FPS, 2 * FPS), it_("b2", 6 * FPS + 1, 2 * FPS), it_("card", 12 * FPS, FPS), it_("b3", 17 * FPS, 3 * FPS)];
  return { name: "v1", fps: FPS, width: 1080, height: 1920, sources: { rec: src("rec", 30), b1: src("b1", 5), b2: src("b2", 5), b3: src("b3", 5), card: src("card", 1, 1080, "cards/v1/c1.mov") }, tracks, markers: [] };
}
const sound = (id: string, type: SfxSound["type"], durS = 1.5): SfxSound => ({ type, src: src(id, durS, 0) });

describe("the sound of a cut around speech", () => {
  it("marks a card where it comes in and leaves B-roll cutaways silent", () => {
    const tl = cut();
    expect(cutEnd(tl)).toBe(20 * FPS);
    expect(cutMoments(tl).map((m) => [m.at, m.types[0]])).toEqual([[12, "pop"]]);
    tl.tracks.V2.items[2]!.enabled = false;
    expect(cutMoments(tl)).toEqual([]);
  });

  it("lays the bed on A2 with dynamic gain_db ducking keyframes under speech and fading out", () => {
    const long = layBed(cut(), src("song", 60, 0));
    const bed = long.tracks.A2.items[0] as KeyedItem;
    expect(bed).toEqual({
      src: "song",
      in: 0,
      len: 20 * FPS,
      rec: 0,
      gainDb: BED_BASE_DB,
      fade_out: 45,
      keys: {
        gain_db: [
          [0, BED_DB, "linear"],
          [20 * FPS, BED_DB, "linear"],
        ],
      },
    });
    expect(long.sources.song?.w).toBe(0);
    expect(layBed(cut(), src("song", 10, 0)).tracks.A2.items[0]!.len).toBe(10 * FPS);
    expect(cut().tracks.A2.items).toEqual([]); // the draft it was given is not changed
  });

  it("ducks -12 dB under speech across A1 + speech-tagged A* tracks with 150 ms attack / 400 ms release and swells during silence", () => {
    const tl = cut();
    // Host speaks 2-5 s on A1; silence 5-10 s; Guest speaks 10-14 s on speech-tagged A4; music holds base -10 dB in gaps
    tl.tracks.A1.items = [it_("rec", 2 * FPS, 3 * FPS)];
    tl.tracks.A4 = { name: "Guest Voice", items: [it_("guest", 10 * FPS, 4 * FPS)] };
    tl.tracks.A5 = { name: "SFX Layer", items: [it_("fx", 6 * FPS, 1 * FPS)] }; // non-speech A* track ignored
    tl.sources.guest = src("guest", 10, 0);
    tl.sources.fx = src("fx", 2, 0);

    expect(speechSpansOf(tl)).toEqual([[2 * FPS, 5 * FPS], [10 * FPS, 14 * FPS]]);

    const laid = layBed(tl, src("song", 60, 0));
    const bed = laid.tracks.A2.items[0] as KeyedItem;
    expect(bed.gainDb).toBe(-10);
    // 150 ms at 30 fps = 4.5 frames attack; 400 ms at 30 fps = 12 frames release
    expect(bed.keys?.gain_db).toEqual([
      [55.5, -10, "linear"],
      [60, -22, "linear"],
      [150, -22, "linear"],
      [162, -10, "linear"],
      [295.5, -10, "linear"],
      [300, -22, "linear"],
      [420, -22, "linear"],
      [432, -10, "linear"],
    ]);

    // Policy tuning (podcast_interview ducks deeper: base -12, duck -14 -> -26 dB)
    const pod = layBed(tl, src("song", 60, 0), { policy: { format: "podcast_interview" } });
    const podBed = pod.tracks.A2.items[0] as KeyedItem;
    expect(podBed.gainDb).toBe(-12);
    expect(podBed.keys?.gain_db?.[1]).toEqual([60, -26, "linear"]);

    // Short pause (< attack + release) stays ducked to avoid pumping
    const noPump = duckKeyframes([[60, 120], [130, 200]], { in: 0, len: 300, rec: 0 }, FPS, FPS);
    expect(noPump).toEqual([
      [55.5, -10, "linear"],
      [60, -22, "linear"],
      [200, -22, "linear"],
      [212, -10, "linear"],
    ]);
  });

  it("lays sound effects on A3 at the moments, and layers overlapping cues across A3..A9 respecting sfxStyle", () => {
    const tl = laySfx(cut(), [sound("w1", "whoosh"), sound("w2", "whoosh"), sound("p1", "pop")]);
    expect(tl.tracks.A3.items.map((i) => [i.src, i.rec, i.gainDb])).toEqual([["p1", 12 * FPS, SFX_DB]]);
    expect(Object.keys(tl.sources)).toContain("p1");
    expect(Object.keys(tl.sources)).not.toContain("w1");
    expect(laySfx(cut(), [sound("x", "hit")]).tracks.A3.items).toEqual([]); // no sound of a type a moment takes: none

    // Layered riser (6 s on A3) + impact hit at 5.8 s (on A4) with cinematic gain
    const layered = laySfx(cut(), [sound("r1", "riser", 6), sound("h1", "hit", 0.4)], {
      style: "cinematic",
      moments: [
        { at: 0, prio: 3, types: ["riser"], maxS: 6 },
        { at: 5.8, prio: 4, types: ["hit"], maxS: 0.4 },
      ],
    });
    expect(layered.tracks.A3.items).toEqual([{ src: "r1", in: 0, len: 6 * FPS, rec: 0, gainDb: -14 }]);
    expect(layered.tracks.A4?.items).toEqual([{ src: "h1", in: 0, len: Math.round(0.4 * FPS), rec: Math.round(5.8 * FPS), gainDb: -8 }]);

    // style: "none" skips all SFX
    expect(laySfx(cut(), [sound("w1", "whoosh")], { style: "none" }).tracks.A3.items).toEqual([]);
  });

  it("hears a brief ask for music, and not one that says no music", () => {
    expect(asksMusic("calm music under the voice")).toBe(true);
    expect(asksMusic("pick a song")).toBe(true);
    expect(asksMusic("no music, just the voice")).toBe(false);
    expect(asksMusic("without any song")).toBe(false);
    expect(asksMusic("a tight cut")).toBe(false);
  });

  it("lays each part once: not on a planned cut, not over what is on A2 or A3, not again where its note says it was laid", () => {
    const edit = { sources: ["rec"], brief: "with music under it", bundle: { designSystem: "plain", grade: "none", voiceMix: "level", sfxSet: "library" } } as unknown as EditMeta;
    const planned = { timeline: { ...cut(), plan: { kind: "reel" } }, notes: [] };
    expect(laySound(edit, planned)).toBe(planned);
    const full = cut();
    full.tracks.A2.items = [it_("mine", 0, FPS)];
    full.tracks.A3.items = [it_("pop", 0, 5)];
    const kept = { timeline: full, notes: [] };
    expect(laySound(edit, kept)).toBe(kept);
    // the person took the music and the sound effects out by hand: a later run lays neither again
    const noted = { timeline: cut(), notes: [`${MUSIC_NOTE}: a song`, `${SFX_NOTE}: 3`] };
    expect(laySound(edit, noted)).toBe(noted);
  });

  it("places exact card-cue SFX moments at cardStartS + cue.at (±1 frame) on A3..A9 and prioritizes them over generic card entry", () => {
    const tl = cut();
    // card at 12 s on V2 (cards/v1/c1.mov) with duration extended to 3 s
    tl.tracks.V2.items[2] = it_("card", 12 * FPS, 3 * FPS);
    tl.sources.card = src("card", 3, 1080, "cards/v1/c1.mov");
    const moments = cutMoments(tl, {
      cardCues: { c1: [{ at: 1.42, kind: "pop", label: "gift lands" }] },
    });
    const cueMoment = moments.find((m) => m.source === "card-cue");
    expect(cueMoment).toMatchObject({ at: 13.42, prio: 5, kind: "pop", label: "gift lands", cardId: "c1" });
    // Generic card-entry pop at 12.0 s is replaced by the card's explicit cue
    expect(moments.some((m) => m.at === 12 && m.types[0] === "pop")).toBe(false);

    const laid = laySfx(tl, [sound("w1", "whoosh"), sound("w2", "whoosh"), sound("p1", "pop", 0.5)], {
      cardCues: { c1: [{ at: 1.42, kind: "pop", label: "gift lands" }] },
    });
    const pop = laid.tracks.A3.items.find((i) => i.src === "p1");
    expect(pop).toBeDefined();
    expect(Math.abs(pop!.rec - Math.round((12 + 1.42) * FPS))).toBeLessThanOrEqual(1);
  });

  it("layBed calibrates baseDb and duckDb from measured sourceLufs when available instead of blind -10/-22 dB", () => {
    const loud = layBed(cut(), src("loud", 60, 0), { sourceLufs: -9 });
    const quiet = layBed(cut(), src("quiet", 60, 0), { sourceLufs: -24 });
    const loudBed = loud.tracks.A2.items[0] as unknown as { gainDb: number; keys: { gain_db: [number, number][] } };
    const quietBed = quiet.tracks.A2.items[0] as unknown as { gainDb: number; keys: { gain_db: [number, number][] } };
    // Both target -32 LUFS ducked / -24 LUFS open
    expect(loudBed.gainDb).toBe(-15);
    expect(Math.min(...loudBed.keys.gain_db.map((k) => k[1]))).toBe(-23);
    expect(quietBed.gainDb).toBe(0);
    expect(Math.min(...quietBed.keys.gain_db.map((k) => k[1]))).toBe(-8);
  });
});
