import { describe, expect, it } from "vitest";
import type { Item, Timeline, TimelineSource } from "../../contracts/editor";
import { placeCards } from "./cards/place";
import { fillZoom } from "./framing";
import { shotFilter } from "./preview";
import { emptyTracks, noPicture } from "./timeline";
import { BROLL_NOTE, COVER_SHOT_FRAMES, coverWindows, freeStart, placeBroll, placeCover, rulesAt, saidUnder, windowsOf } from "./broll";

const src = (versionId: string, dur: number): TimelineSource => ({ versionId, name: versionId, fps: 30, tc: 0, dur, w: 1080, h: 1920 });

/** A 30 fps fixture: his shots at 0, 90, 180 and a last shot (the CTA line starts at 300). */
function fixture(speaker: Item[], markers: number[]): Timeline {
  const tracks = emptyTracks();
  tracks.V1.items = speaker.map((i) => ({ ...i, src: "talk" }));
  return {
    name: "fixture",
    fps: 30,
    width: 1080,
    height: 1920,
    sources: { talk: src("talk", 1000) },
    tracks,
    markers: markers.map((rec, n) => ({ rec, name: `L${n + 1}`, color: "BLUE", note: "" })),
  };
}

const shots: Item[] = [
  { src: "talk", in: 0, len: 90, rec: 0 },
  { src: "talk", in: 90, len: 90, rec: 90 },
  { src: "talk", in: 180, len: 120, rec: 180 },
  { src: "talk", in: 300, len: 60, rec: 300 },
];

describe("B-roll placement (code rules, no model)", () => {
  it("the rules scale from 25 fps to the timeline's rate", () => {
    expect(rulesAt(25)).toEqual({ hook: 37, min: 30, max: 60, gap: 20, snap: 12 });
    expect(rulesAt(30)).toEqual({ hook: 44, min: 36, max: 72, gap: 24, snap: 14 });
  });

  it("the shortest cutaway placed is QA's minimum (1.2 s) at every rate, and one frame less is under it", () => {
    for (const fps of [24, 25, 26, 30, 60]) {
      const min = rulesAt(fps).min;
      expect(min / fps).toBeGreaterThanOrEqual(1.2);
      expect((min - 1) / fps).toBeLessThan(1.2);
    }
  });

  it("lays a cutaway over the speaker track, V1 untouched", () => {
    const tl = fixture(shots, [0, 300]);
    const pool = [src("broll_a", 1000)];
    const { timeline, notes } = placeBroll(tl, pool);
    expect(timeline.tracks.V2.items.length).toBeGreaterThan(0);
    expect(timeline.tracks.V1).toEqual(tl.tracks.V1);
    expect(notes).toEqual([]);
  });

  it("no cut in the hook or the CTA", () => {
    const tl = fixture(shots, [0, 300]);
    const r = rulesAt(30);
    for (const i of placeBroll(tl, [src("broll_a", 1000)]).timeline.tracks.V2.items) {
      expect(i.rec).toBeGreaterThanOrEqual(r.hook);
      expect(i.rec + i.len).toBeLessThanOrEqual(300);
    }
  });

  it("every cutaway is min..max frames long, and his face is at least the face gap between two", () => {
    const tl = fixture(shots, [0, 300]);
    const r = rulesAt(30);
    const items = placeBroll(tl, [src("broll_a", 1000)]).timeline.tracks.V2.items;
    for (const i of items) {
      expect(i.len).toBeGreaterThanOrEqual(r.min);
      expect(i.len).toBeLessThanOrEqual(r.max);
    }
    for (let k = 1; k < items.length; k++) expect(items[k]!.rec - (items[k - 1]!.rec + items[k - 1]!.len)).toBeGreaterThanOrEqual(r.gap);
  });

  it("ends each cutaway on one of his cuts", () => {
    const tl = fixture(shots, [0, 300]);
    const cuts = new Set([0, 90, 180, 300, 360]);
    for (const i of placeBroll(tl, [src("broll_a", 1000)]).timeline.tracks.V2.items) expect(cuts.has(i.rec + i.len)).toBe(true);
  });

  it("never uses a moment of a clip twice, and a clip too short for the cut is skipped", () => {
    const tl = fixture(shots, [0, 300]);
    const pool = [src("short", 40), src("broll_a", 1000)];
    const items = placeBroll(tl, pool).timeline.tracks.V2.items;
    expect(items.every((i) => i.src === "broll_a")).toBe(true);
    const ranges = items.map((i) => [i.in, i.in + Math.round((i.len * 30) / 30)] as [number, number]).sort((a, b) => a[0] - b[0]);
    for (let k = 1; k < ranges.length; k++) expect(ranges[k]![0]).toBeGreaterThanOrEqual(ranges[k - 1]![1]);
  });

  it("with no usable clip, the cut gets no cutaway and a note says why", () => {
    const tl = fixture(shots, [0, 300]);
    const { timeline, notes } = placeBroll(tl, [src("short", 10)]);
    expect(timeline.tracks.V2.items).toEqual([]);
    expect(notes[0]).toContain(BROLL_NOTE);
  });

  it("a shot longer than the maximum keeps its cut and starts later", () => {
    const tl = fixture([{ src: "talk", in: 0, len: 200, rec: 0 }], [0, 150]);
    expect(windowsOf(tl)).toEqual([{ rec: 150 - rulesAt(30).max, len: rulesAt(30).max }]);
  });

  it("keeps horizontal and mismatched-aspect clips usable and crops them to fill the frame with no black bars", () => {
    const wide = { ...src("wide", 2000), w: 1920, h: 1080 };
    const tall = src("tall", 2000);
    const tl = fixture(shots, [0, 300]);
    const minFill = fillZoom(wide, tl.width, tl.height);

    // placeBroll: horizontal clip that matches best is kept and zoomed to fill; same-aspect clip needs no zoom
    const { timeline } = placeBroll(tl, [wide, tall], [], () => ["wide"]);
    const wideItem = timeline.tracks.V2.items.find((i) => i.src === "wide");
    const tallItem = timeline.tracks.V2.items.find((i) => i.src === "tall");
    expect(wideItem?.zoom).toBeGreaterThanOrEqual(minFill);
    expect(shotFilter(timeline, wideItem!)).toContain("crop=1080:1920:");
    expect(shotFilter(timeline, wideItem!)).toContain("pad=1080:1920:0:0:black");
    expect(tallItem?.zoom).toBeUndefined();

    // coverAways: look-away cover using a horizontal clip is also zoomed to fill (3 regular + 1 look-away)
    const away = placeBroll(tl, [wide], [[95, 125]]).timeline;
    expect(away.tracks.V2.items).toHaveLength(4);
    expect(away.tracks.V2.items.every((i) => (i.zoom ?? 1) >= minFill)).toBe(true);

    // placeCover: horizontal clip stays usable and fills the frame
    const cover = placeCover(tl, [wide, tall], () => ["wide"]).timeline;
    const coverWide = cover.tracks.V2.items.find((i) => i.src === "wide");
    expect(coverWide?.zoom).toBeGreaterThanOrEqual(minFill);
  });

  it("freeStart finds the first clear stretch of a clip", () => {
    expect(freeStart([[0, 53]], 60, 1000)).toBe(53);
    expect(freeStart([[0, 53], [53, 100]], 60, 150)).toBeNull();
    expect(freeStart([], 60, 59)).toBeNull();
  });

  it("picks cutaways that match what is spoken instead of blindly taking clips[0]", () => {
    const tl = fixture(shots, [0, 90, 180, 300]);
    tl.markers[0]!.note = "Roll out the blue mat";
    tl.markers[1]!.note = "Skip the foam ramp";
    tl.markers[2]!.note = "Stacking wooden blocks";
    const pool = [src("newest_unrelated", 1000), src("ramp_clip", 1000), src("blocks_clip", 1000), src("mat_clip", 1000)];
    const rank = (text: string) =>
      /mat/.test(text) ? ["mat_clip"] : /ramp/.test(text) ? ["ramp_clip"] : /blocks/.test(text) ? ["blocks_clip"] : [];
    const items = placeBroll(tl, pool, [], rank).timeline.tracks.V2.items;
    expect(items.map((i) => i.src)).toEqual(["mat_clip", "ramp_clip", "blocks_clip"]);
  });

  it("coverAways does not reset to clips[0] and repeat it when unused clips exist", () => {
    const tl = fixture(shots, [0, 300]);
    const pool = [src("c0", 1000), src("c1", 1000), src("c2", 1000), src("c3", 1000)];
    // 3 regular windows use c0, c1, c2; the look-away cover at 90..114 must take unused c3, not repeat c0
    const items = placeBroll(tl, pool, [[95, 125]]).timeline.tracks.V2.items;
    expect(items).toHaveLength(4);
    expect(new Set(items.map((i) => i.src))).toEqual(new Set(["c0", "c1", "c2", "c3"]));
  });

  it("places multiple cutaways across a long speaker shot and covers a long closing line before its final 4 s CTA", () => {
    // 12 s opening shot (0..360) + 10 s closing shot (360..660), CTA marker at 360 (10 s before end)
    const tl = fixture(
      [
        { src: "talk", in: 0, len: 360, rec: 0 },
        { src: "talk", in: 360, len: 300, rec: 360 },
      ],
      [0, 360],
    );
    const r = rulesAt(30);
    const wins = windowsOf(tl);
    // 12 s opening shot gets 3 cutaways ending on frame 360, all after the hook
    const firstShot = wins.filter((w) => w.rec + w.len <= 360);
    expect(firstShot).toHaveLength(3);
    expect(firstShot[0]!.rec).toBeGreaterThanOrEqual(r.hook);
    expect(firstShot.at(-1)!.rec + firstShot.at(-1)!.len).toBe(360);
    // 10 s closing line (360..660) reserves only the final 4 s (540..660) for CTA and puts B-roll in 360..540
    const closing = wins.filter((w) => w.rec >= 360);
    expect(closing.length).toBeGreaterThanOrEqual(2);
    expect(closing.at(-1)!.rec + closing.at(-1)!.len).toBe(540);
    for (let k = 1; k < wins.length; k++) expect(wins[k]!.rec - (wins[k - 1]!.rec + wins[k - 1]!.len)).toBeGreaterThanOrEqual(r.gap);
  });

  it("demotes all-flawed clips below clean B-roll and skips flawed stretches inside partially clean clips", () => {
    const tl = fixture(shots, [0, 90, 180, 300]);
    tl.markers[0]!.note = "Roll out the blue mat";
    tl.markers[1]!.note = "Balance on the foam ramp";
    tl.markers[2]!.note = "Stacking wooden blocks";
    const pool = [src("blurry_mat", 900), src("partial_ramp", 900), src("clean_a", 900), src("clean_b", 900)];
    const rank = (t: string) => (/mat/.test(t) ? ["blurry_mat"] : /ramp/.test(t) ? ["partial_ramp"] : []);
    const quality = new Map([
      ["blurry_mat", { clean: false, score: 0.2, good: [] as [number, number][], bad: [[0, 30]] as [number, number][] }],
      ["partial_ramp", { clean: true, score: 0.9, good: [[6, 20]] as [number, number][], bad: [[0, 6]] as [number, number][] }],
      ["clean_a", { clean: true, score: 0.95, good: [[0, 30]] as [number, number][], bad: [] as [number, number][] }],
      ["clean_b", { clean: true, score: 0.85, good: [[0, 30]] as [number, number][], bad: [] as [number, number][] }],
    ]);
    // Even though startAt points at 2 s (inside partial_ramp's flawed 0..6 s opening) and blurry_mat matches "mat":
    // blurry_mat is never picked while clean clips exist, and partial_ramp starts inside its clean 6..20 s stretch (>= frame 180)
    const items = placeBroll(tl, pool, [], rank, undefined, {
      startAt: (_t, id) => (id === "partial_ramp" ? 2 : undefined),
      quality,
    }).timeline.tracks.V2.items;
    expect(items.map((i) => i.src)).not.toContain("blurry_mat");
    const ramp = items.find((i) => i.src === "partial_ramp");
    expect(ramp).toBeDefined();
    expect(ramp!.in).toBeGreaterThanOrEqual(180);
  });
});

/** A voice with no picture, 30 fps: one take on V1 and A1, a marker where each line starts (its note: what is said). */
function spoken(lines: [number, string][], end: number): Timeline {
  const tracks = emptyTracks();
  tracks.V1.items = [{ src: "voice", in: 0, len: end, rec: 0, link: "c1" }];
  tracks.A1.items = [{ src: "voice", in: 0, len: end, rec: 0, link: "c1" }];
  return {
    name: "no picture",
    fps: 30,
    width: 1080,
    height: 1920,
    sources: { voice: { versionId: "voice", name: "voice", fps: 30, tc: 0, dur: 3000, w: 0, h: 0 } },
    tracks,
    markers: lines.map(([rec, note], n) => ({ rec, name: `L${n + 1}`, color: "BLUE", note })),
  };
}

/** The picture's shots end to end from frame 0: where it ends, or -1 at a gap or an overlap. */
const coveredTo = (items: { rec: number; len: number }[]) => [...items].sort((a, b) => a.rec - b.rec).reduce((at, i) => (i.rec === at ? at + i.len : -1), 0);

describe("a cut whose takes have no picture: the B-roll is the whole picture", () => {
  const lines: [number, string][] = [
    [0, "Roll the mat out"],
    [100, "Yes"],
    [120, "Then the ramp goes on the floor"],
    [400, "Try it today"],
  ];

  it("is told by its takes: every one without a picture", () => {
    expect(noPicture(spoken(lines, 600))).toBe(true);
    expect(noPicture(fixture(shots, [0, 300]))).toBe(false);
    expect(noPicture({ ...spoken(lines, 600), tracks: emptyTracks() })).toBe(false);
  });

  it("the shots run from the first frame to the last, cut where a line starts, none longer than the rule or shorter than a cutaway", () => {
    const wins = coverWindows(spoken(lines, 600));
    const r = rulesAt(30);
    expect(coveredTo(wins)).toBe(600);
    for (const w of wins) {
      expect(w.len).toBeLessThanOrEqual((COVER_SHOT_FRAMES * 30) / 25);
      expect(w.len).toBeGreaterThanOrEqual(r.min);
    }
    const starts = wins.map((w) => w.rec);
    expect(starts).toContain(120);
    expect(starts).toContain(400);
    // "Yes" is 20 frames: no shot of its own, the line before it keeps the picture and gains its words
    expect(starts).not.toContain(100);
    expect(wins[0]!.text).toBe("Roll the mat out Yes");
  });

  it("a short first line takes the next line in, and a cut with no markers is still covered", () => {
    const wins = coverWindows(spoken([[0, "Hi"], [10, "Roll the mat out"]], 80));
    expect(wins).toEqual([{ rec: 0, len: 80, text: "Hi Roll the mat out" }]);
    expect(coveredTo(coverWindows(spoken([], 200)))).toBe(200);
  });

  it("covers every frame and leaves the voice as it was", () => {
    const tl = spoken(lines, 600);
    const { timeline, notes } = placeCover(tl, [src("broll_a", 2000), src("broll_b", 2000)]);
    expect(coveredTo(timeline.tracks.V2.items)).toBe(600);
    expect(timeline.tracks.V1).toEqual(tl.tracks.V1);
    expect(timeline.tracks.A1).toEqual(tl.tracks.A1);
    expect(notes).toEqual([]);
    // never the same moment of a clip twice
    for (const id of ["broll_a", "broll_b"]) {
      const used = timeline.tracks.V2.items.filter((i) => i.src === id).sort((a, b) => a.in - b.in);
      used.forEach((i, k) => k && expect(i.in).toBeGreaterThanOrEqual(used[k - 1]!.in + used[k - 1]!.len));
    }
  });

  it("a shot takes the clip whose words fit it, and a clip shown less often goes before one shown more", () => {
    const tl = spoken(lines, 600);
    const rank = (text: string) => (/mat/.test(text) ? ["mat_clip"] : /ramp/.test(text) ? ["ramp_clip", "mat_clip"] : []);
    const { timeline } = placeCover(tl, [src("other", 2000), src("mat_clip", 2000), src("ramp_clip", 2000)], rank);
    const at = (rec: number) => timeline.tracks.V2.items.find((i) => i.rec <= rec && rec < i.rec + i.len)!.src;
    expect(at(0)).toBe("mat_clip");
    expect(at(120)).toBe("ramp_clip");
    // the ramp line is cut into several shots: its second fit, already shown once, comes after the clip that was not
    expect(new Set(timeline.tracks.V2.items.filter((i) => i.rec >= 120 && i.rec < 400).map((i) => i.src))).toContain("mat_clip");
    // no fit for the last line: the clip shown least
    expect(at(400)).toBe("other");
  });

  it("a shot is matched on the words said under it, not on its whole line: one long line gets a clip for each thing it says", () => {
    // one line, 10 s: "mat" is said in its first 3 s, "ramp" from 6 s on (the voice starts 2 s into its recording)
    const tl = spoken([[0, "Roll the mat out then the ramp goes down"]], 300);
    tl.tracks.V1.items = [{ src: "voice", in: 60, len: 300, rec: 0, link: "c1" }];
    const words = { voice: [{ w: "Roll", s: 2.1, e: 2.5 }, { w: "the", s: 2.6, e: 2.8 }, { w: "mat", s: 3, e: 3.6 }, { w: "out", s: 4, e: 4.4 }, { w: "then", s: 7, e: 7.4 }, { w: "ramp", s: 8.2, e: 8.9 }, { w: "down.", s: 11, e: 11.6 }] };
    const said = saidUnder(tl, words);
    expect(said(0, 90)).toBe("Roll the mat out");
    expect(said(150, 150)).toBe("then ramp down.");
    expect(said(90, 60)).toBe("");
    const rank = (text: string) => [...(/mat/.test(text) ? ["mat_clip"] : []), ...(/ramp/.test(text) ? ["ramp_clip"] : [])];
    const pool = [src("mat_clip", 2000), src("ramp_clip", 2000)];
    const at = (t: Timeline, rec: number) => t.tracks.V2.items.find((i) => i.rec <= rec && rec < i.rec + i.len)!.src;
    // by its line alone, every shot fits both clips the same way; by what is said under it, each gets its own
    const fine = placeCover(tl, pool, rank, said).timeline;
    expect(at(fine, 10)).toBe("mat_clip"); // the first of four shots: "Roll the mat out"
    expect(at(fine, 200)).toBe("ramp_clip"); // the third: "then ramp"
    expect(coveredTo(fine.tracks.V2.items)).toBe(300);
  });

  it("with less footage than the video is long, a moment is shown again and said so: still no black frame", () => {
    const tl = spoken(lines, 600);
    const { timeline, notes } = placeCover(tl, [src("short", 50), src("shorter", 20)]);
    expect(coveredTo(timeline.tracks.V2.items)).toBe(600);
    for (const i of timeline.tracks.V2.items) expect(i.in + i.len).toBeLessThanOrEqual(timeline.sources[i.src]!.dur);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^B-roll: the folder has less footage than this video is long: \d+ shots show a moment again$/);
  });

  it("a card takes its place in the picture and the B-roll around it stays: still no black frame", () => {
    const tl = spoken(lines, 600);
    // a voice piece per line, as a draft has them
    tl.tracks.V1.items = [0, 100, 120, 400].map((rec, k, all) => ({ src: "voice", in: rec, len: (all[k + 1] ?? 600) - rec, rec, link: `c${k + 1}` }));
    const covered = placeCover(tl, [src("broll_a", 2000), src("broll_b", 2000)]).timeline;
    const card = { key: "card-1", text: "Ramp down", line: "L3", source: { ...src("card-1", 60), file: "cards/v1/c1.mp4" } };
    const { timeline, notes } = placeCards(covered, [card]);
    expect(notes).toEqual([]);
    expect(timeline.tracks.V2.items.find((i) => i.src === "card-1")).toMatchObject({ rec: 340, len: 60 });
    expect(coveredTo(timeline.tracks.V2.items)).toBe(600);
    // the shot the card cut into carries on after it from the frames it would have shown then
    const before = covered.tracks.V2.items.find((i) => i.rec < 340 && i.rec + i.len > 340)!;
    expect(timeline.tracks.V2.items.find((i) => i.src === before.src && i.rec === before.rec)).toMatchObject({ len: 340 - before.rec, in: before.in });
  });

  it("a folder with no picture in it covers nothing and says why", () => {
    const { timeline, notes } = placeCover(spoken(lines, 600), [{ ...src("sound", 500), w: 0, h: 0 }]);
    expect(timeline.tracks.V2.items).toEqual([]);
    expect(notes).toEqual([`${BROLL_NOTE}no clip with picture in the folder`]);
  });

  it("cuts at a matched moment inside a long clip via opts.startAt, falls back to opts.topic, and prefers same orientation on fallback", () => {
    const tl = fixture(shots, [0, 90, 180, 300]);
    tl.markers[0]!.note = "Roll out the mats";
    tl.markers[1]!.note = "This part matters so much";
    tl.markers[2]!.note = "Another generic thought";
    const landscape: TimelineSource = { ...src("wide_random", 600), w: 3840, h: 2160 };
    const vertical = src("vert_random", 600);
    const longMat = src("long_mat", 3000); // 100 s at 30 fps
    const topicClip = src("topic_clip", 600);

    // 1. startAt jumps straight to 40 s (frame 1200) inside long_mat, and generic windows fall back to opts.topic
    const rank = (t: string) => (t.includes("mats") ? ["long_mat"] : t.includes("foam blocks") ? ["topic_clip"] : []);
    const startAt = (t: string, id: string) => (t.includes("mats") && id === "long_mat" ? 40 : undefined);
    const { timeline: matched } = placeBroll(tl, [landscape, vertical, longMat, topicClip], [], rank, undefined, {
      startAt,
      topic: "foam blocks indoor play",
    });
    expect(matched.tracks.V2.items[0]).toMatchObject({ src: "long_mat", in: 1200 });
    expect(matched.tracks.V2.items[1]!.src).toBe("topic_clip");

    // 2. When neither window text nor topic matches, a vertical timeline prefers vertical over landscape
    const { timeline: fallback } = placeBroll(tl, [landscape, vertical], [], () => []);
    expect(fallback.tracks.V2.items[0]!.src).toBe("vert_random");
  });

  it("never loops a single matched clip while unused B-roll exists, and advances forward chronologically when a small pool must reuse a clip", () => {
    const tl = fixture(shots, [0, 90, 180, 300]);
    tl.markers[0]!.note = "Wooden blocks on the mat";
    tl.markers[1]!.note = "Wooden blocks in the studio";
    tl.markers[2]!.note = "More wooden blocks here";

    // Ranker returns ONLY one matching clip for every single window (e.g. narrow match or topic fallback):
    // must still use all 3 distinct clips instead of repeating clip_a 3 times
    const pool = [src("clip_a", 1000), src("clip_b", 1000), src("clip_c", 1000)];
    const items = placeBroll(tl, pool, [], () => ["clip_a"]).timeline.tracks.V2.items;
    expect(items.map((i) => i.src)).toEqual(["clip_a", "clip_b", "clip_c"]);

    // When a 1-clip pool MUST reuse the same clip after startAt jumped to 10 s (frame 300),
    // the second slice advances forward (>= 300 + len) instead of jumping backwards to frame 0
    const single = placeBroll(tl, [src("only_clip", 1000)], [], () => ["only_clip"], undefined, {
      startAt: () => 10,
    }).timeline.tracks.V2.items;
    expect(single).toHaveLength(3);
    expect(single[0]!.in).toBe(300);
    expect(single[1]!.in).toBeGreaterThanOrEqual(single[0]!.in + single[0]!.len);
    expect(single[2]!.in).toBeGreaterThanOrEqual(single[1]!.in + single[1]!.len);
  });

  it("placeCover reuse fallback keeps clean clips ahead of longer flawed clips and reuses clean stretches", () => {
    const tl = spoken(lines, 300);
    const cleanShort = src("clean_short", 60); // 2 s clean
    const flawedLong = src("flawed_long", 300); // 10 s dark/blurry
    const quality = new Map([
      ["clean_short", { clean: true, score: 0.9, good: [[0, 2]] as [number, number][], bad: [] as [number, number][] }],
      ["flawed_long", { clean: false, score: 0.2, good: [] as [number, number][], bad: [[0, 10]] as [number, number][] }],
    ]);
    const reused = placeCover(tl, [flawedLong, cleanShort], () => [], undefined, { quality }).timeline.tracks.V2.items;
    expect(reused.length).toBeGreaterThan(1);
    expect(reused.every((i) => i.src === "clean_short")).toBe(true);

    // When only one partially clean clip is available and must be reused, repeated shots stay inside its clean stretch
    const partial = src("partial", 300); // 0..6 s shaky, 6..10 s clean
    const partialQ = new Map([
      ["partial", { clean: true, score: 0.9, good: [[6, 10]] as [number, number][], bad: [[0, 6]] as [number, number][] }],
    ]);
    const partialCover = placeCover(tl, [partial], () => [], undefined, { quality: partialQ }).timeline.tracks.V2.items;
    expect(partialCover.length).toBeGreaterThan(2);
    expect(partialCover.every((i) => i.in >= 180)).toBe(true);
  });

  it("placeBroll honors EditPolicy brollPolicy (none, full_cover, talking_head_cadence) and lookawayCover=false", async () => {
    const { defaultPolicyFor, mergeEditPolicy } = await import("../../contracts/editor-policy");
    const tl = fixture(shots, [0, 90, 180, 300]);
    const pool = [src("clip_a", 1000), src("clip_b", 1000)];

    // brollPolicy: "none" (e.g. vlog_pov) places zero B-roll even with a full pool and look-aways
    const noneRes = placeBroll(tl, pool, [[100, 140]], () => ["clip_a"], undefined, { policy: defaultPolicyFor("vlog_pov") });
    expect(noneRes.timeline.tracks.V2.items).toEqual([]);

    // brollPolicy: "full_cover" (e.g. montage_music) covers the entire duration continuously
    const fullRes = placeBroll(tl, pool, [], () => ["clip_a"], undefined, { policy: defaultPolicyFor("montage_music") });
    const totalLen = tl.tracks.V1.items.reduce((n, i) => n + i.len, 0);
    expect(fullRes.timeline.tracks.V2.items.reduce((n, i) => n + i.len, 0)).toBe(totalLen);

    // Custom brollCadence + lookawayCover: false honors extended hookHoldS and ignores look-aways
    const customCadence = mergeEditPolicy(defaultPolicyFor("short_talking"), {
      lookawayCover: false,
      brollCadence: { hookHoldS: 4, ctaHoldS: 3, minS: 1.0, maxS: 2.0, faceHoldS: 1.5 },
    });
    const customRes = placeBroll(tl, pool, [[50, 80]], () => ["clip_a"], undefined, { policy: customCadence });
    expect(customRes.timeline.tracks.V2.items.every((i) => i.rec >= 120)).toBe(true); // 4s * 30fps
    expect(customRes.notes.some((n) => n.includes("eyes leave"))).toBe(false);
  });

  it("placeBroll and placeCover preserve drawn .file cards on V2 even when pool is empty or B-roll reruns", () => {
    const tl = fixture(shots, [0, 90, 180, 300]);
    tl.sources["card-c1"] = { versionId: "card-c1", name: "Card 1", fps: 30, tc: 0, dur: 60, w: 1080, h: 1920, file: "cards/v1/c1.mp4" };
    tl.tracks.V2.items = [{ src: "card-c1", in: 0, len: 60, rec: 90 }];
    const pool = [src("clip_a", 1000), src("clip_b", 1000)];

    // placeBroll with non-empty pool keeps card-c1 and does not overlap [90, 150)
    const brollRes = placeBroll(tl, pool, [], () => ["clip_a"]);
    expect(brollRes.timeline.tracks.V2.items.some((i) => i.src === "card-c1" && i.rec === 90)).toBe(true);
    expect(brollRes.timeline.sources["card-c1"]?.file).toBe("cards/v1/c1.mp4");
    for (const item of brollRes.timeline.tracks.V2.items) {
      if (item.src !== "card-c1") expect(item.rec + item.len <= 90 || item.rec >= 150).toBe(true);
    }

    // placeBroll with empty pool still preserves card-c1
    const emptyBroll = placeBroll(tl, []);
    expect(emptyBroll.timeline.tracks.V2.items).toEqual([{ src: "card-c1", in: 0, len: 60, rec: 90 }]);

    // placeCover with non-empty and empty pool both preserve card-c1
    const coverRes = placeCover(tl, pool);
    expect(coverRes.timeline.tracks.V2.items.some((i) => i.src === "card-c1" && i.rec === 90)).toBe(true);
    const emptyCover = placeCover(tl, []);
    expect(emptyCover.timeline.tracks.V2.items).toEqual([{ src: "card-c1", in: 0, len: 60, rec: 90 }]);
  });
});
