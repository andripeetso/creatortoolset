import { describe, expect, it } from "vitest";
import type { Timeline } from "../../contracts/editor";
import { BROLL_NOTE, placeBroll } from "./broll";
import { away, baseline, facePresenceRatio, gazeWanted, MIN_FACE_PRESENCE, onScreen, parseGaze, stretches, subtract, type GazeSample } from "./lookaway";
import { emptyTracks } from "./timeline";

const ahead: GazeSample = [2, -3, 0.5];
const turned: GazeSample = [20, -3, 0.5];
const reading: GazeSample = [2, 7, 0.5];

describe("look-aways", () => {
  it("reads each take against its own straight-ahead pose: a run of four away samples or more is a look-away", () => {
    // samples 6 frames apart: 0..3 ahead, 4..8 turned (5), 9 ahead, 10..12 reading (only 3), 13 ahead, 14..17 no face (4)
    const samples = [...Array(4).fill(ahead), ...Array(5).fill(turned), ahead, ...Array(3).fill(reading), ahead, ...Array(4).fill(null), ...Array(10).fill(ahead)];
    expect(baseline(samples)).toEqual([2, -3, 0.5]);
    expect(stretches({ fps: 25, step: 6, samples })).toEqual([[24, 49], [84, 103]]);
    // the eyes alone leaving the lens count too
    expect(stretches({ fps: 25, step: 6, samples: [...Array(10).fill(ahead), ...Array(4).fill([2, -3, 0.7])] })).toEqual([[60, 79]]);
    // a take with no face anywhere: nothing tells where its lens is
    expect(stretches({ fps: 25, step: 6, samples: Array(10).fill(null) })).toEqual([]);
  });

  it("flags full-take and majority-take phone reading without false-flagging a slightly high or angled camera", () => {
    const down: GazeSample = [2, -24, 0.5];
    // 100% looking down at phone: entire take is one look-away stretch
    expect(stretches({ fps: 25, step: 6, samples: Array(10).fill(down) })).toEqual([[0, 55]]);
    // >50% looking down (samples 0..5 down, 6..9 straight ahead): flags 0..5, NOT the straight-ahead glances 6..9
    expect(stretches({ fps: 25, step: 6, samples: [...Array(6).fill(down), ...Array(4).fill(ahead)] })).toEqual([[0, 31]]);
    // slightly high tripod (-14° pitch) or mild 3/4 framing (16° yaw) still calibrates to its own median (0% look-away)
    expect(stretches({ fps: 25, step: 6, samples: Array(10).fill([4, -14, 0.5] as GazeSample) })).toEqual([]);
    expect(stretches({ fps: 25, step: 6, samples: Array(10).fill([16, -4, 0.5] as GazeSample) })).toEqual([]);
  });

  it("maps a take's look-aways onto the cut through the shots that show them", () => {
    const tracks = emptyTracks();
    tracks.V1.items = [
      { src: "a", in: 100, len: 50, rec: 0 },
      { src: "a", in: 400, len: 60, rec: 50 },
    ];
    const tl: Timeline = { name: "t", fps: 30, width: 1080, height: 1920, sources: { a: { versionId: "a", name: "A", fps: 60, tc: 0, dur: 9000, w: 1080, h: 1920 } }, tracks, markers: [] };
    // a at 60 fps on a 30 fps cut: a source frame is half a timeline frame
    expect(onScreen(tl, { a: [[120, 160], [380, 420], [700, 800]] })).toEqual([[10, 30], [50, 60]]);
    expect(subtract([[0, 100]], [[10, 20], [90, 120]])).toEqual([[0, 10], [20, 90]]);
  });

  it("takes only samples from a computer", () => {
    expect(parseGaze({ fps: 25, step: 6, samples: [ahead, null] })).toEqual({ fps: 25, step: 6, samples: [ahead, null] });
    expect(parseGaze({ fps: 25, step: 6, samples: [[1, 2]] })).toBeNull();
    expect(parseGaze({ fps: 0, step: 6, samples: [] })).toBeNull();
    expect(parseGaze({ fps: 25, step: 1.5, samples: [] })).toBeNull();
    expect(parseGaze(null)).toBeNull();
  });

  it("never flags POV, walking, or screen-demo footage with low face presence (< 0.6) as look-away", () => {
    // 4 face samples + 16 null (POV / hands / scenery): 20% face presence (< 0.6)
    const povSamples: (GazeSample | null)[] = [...Array(4).fill(ahead), ...Array(16).fill(null)];
    expect(facePresenceRatio(povSamples)).toBeLessThan(MIN_FACE_PRESENCE);
    expect(stretches({ fps: 25, step: 6, samples: povSamples })).toEqual([]);

    // Even 55% face presence (11 face, 9 null) is below MIN_FACE_PRESENCE and returns []
    const borderline: (GazeSample | null)[] = [...Array(11).fill(ahead), ...Array(9).fill(null)];
    expect(facePresenceRatio(borderline)).toBeCloseTo(0.55, 2);
    expect(stretches({ fps: 25, step: 6, samples: borderline })).toEqual([]);

    // away() explicitly supports treatMissingAsAway: false for non-talking-head shots
    expect(away(null, ahead, { treatMissingAsAway: false })).toBe(false);
    expect(away(null, ahead)).toBe(true);
  });

  it("disables look-away detection completely when policy.lookawayCover is false (e.g. off-axis interview / podcast)", () => {
    const down: GazeSample = [2, -24, 0.5];
    const samples = Array(12).fill(down);
    expect(stretches({ fps: 25, step: 6, samples })).toEqual([[0, 67]]);
    expect(stretches({ fps: 25, step: 6, samples }, { lookawayCover: false })).toEqual([]);

    const tracks = emptyTracks();
    tracks.V1.items = [{ src: "a", in: 0, len: 100, rec: 0 }];
    const tl: Timeline = { name: "interview", fps: 25, width: 1920, height: 1080, sources: { a: { versionId: "a", name: "Interview", fps: 25, tc: 0, dur: 500, w: 1920, h: 1080 } }, tracks, markers: [] };
    expect(onScreen(tl, { a: [[10, 60]] }, { lookawayCover: false })).toEqual([]);
    expect(gazeWanted(tl, { lookawayCover: false })).toEqual([]);
  });
});

describe("B-roll covers the look-aways edge to edge", () => {
  /** His shots at 0, 90, 180, 300 (30 fps); the CTA line from 300. */
  function cut(): Timeline {
    const tracks = emptyTracks();
    tracks.V1.items = [0, 90, 180, 300].map((rec, k, all) => ({ src: "talk", in: rec, len: (all[k + 1] ?? 360) - rec, rec }));
    return {
      name: "t", fps: 30, width: 1080, height: 1920, tracks,
      sources: { talk: { versionId: "talk", name: "Talk", fps: 30, tc: 0, dur: 1000, w: 1080, h: 1920 } },
      markers: [0, 300].map((rec, n) => ({ rec, name: `L${n + 1}`, color: "BLUE", note: "" })),
    };
  }
  const pool = ["c1", "c2", "c3"].map((id) => ({ versionId: id, name: id, fps: 30, tc: 0, dur: 600, w: 1920, h: 1080 }));
  const covered = (tl: Timeline, a: number, b: number) => {
    for (let f = a; f < b; f++) if (!tl.tracks.V2.items.some((i) => i.rec <= f && f < i.rec + i.len)) return false;
    return true;
  };

  it("covers every look-away outside the hook and the CTA, with no sliver of face beside a cutaway", () => {
    const tl = cut();
    // without look-aways: the usual cutaways (one per shot, ending on his cuts)
    const plain = placeBroll(tl, pool).timeline.tracks.V2.items.map((i) => [i.rec, i.rec + i.len]);
    expect(plain).toEqual([[44, 90], [114, 180], [228, 300]]);
    // eyes off the lens at 95..125: the cutaway at 114 covers its end, its start would leave a sliver of face after 90
    const { timeline, notes } = placeBroll(tl, pool, [[95, 125], [20, 30], [310, 340]]);
    expect(covered(timeline, 95, 125)).toBe(true);
    // edge to edge: the cover starts on his cut at 90 and runs into the next cutaway
    expect(timeline.tracks.V2.items.map((i) => [i.rec, i.rec + i.len])).toEqual([[44, 90], [90, 114], [114, 180], [228, 300]]);
    // no clip moment used twice
    const used = timeline.tracks.V2.items.map((i) => `${i.src}:${i.in}`);
    expect(new Set(used).size).toBe(used.length);
    expect(notes).toEqual([`${BROLL_NOTE}the eyes leave the lens in the hook or the call to action, kept on the face: 0.7–1.0 s, 10.3–11.3 s`]);
  });

  it("a long look-away is covered in shots no longer than the longest cutaway; one no clip can cover is noted", () => {
    // one long shot of him, the CTA from 590
    const tl = cut();
    tl.tracks.V1.items = [{ src: "talk", in: 0, len: 600, rec: 0 }];
    tl.markers = [0, 590].map((rec, n) => ({ rec, name: `L${n + 1}`, color: "BLUE", note: "" }));
    const { timeline } = placeBroll(tl, pool, [[100, 400]]);
    expect(covered(timeline, 100, 400)).toBe(true);
    const cover = timeline.tracks.V2.items.filter((i) => i.rec < 400);
    expect(cover.map((i) => [i.rec, i.len])).toEqual([[100, 60], [160, 60], [220, 60], [280, 60], [340, 60]]);
    const left = placeBroll(tl, [{ ...pool[0]!, dur: 50 }], [[100, 400]]);
    expect(left.notes).toContain(`${BROLL_NOTE}no clip is left to cover the eyes off the lens at 3.3–13.3 s`);
  });

  it("a cover snapped onto a speaker cut never starts inside the hook", () => {
    const tl = cut();
    tl.tracks.V1.items = [{ src: "talk", in: 0, len: 40, rec: 0 }, { src: "talk", in: 40, len: 320, rec: 40 }];
    // eyes off from 50, a cut at 40 (inside the 44-frame hook) within snapping reach
    const { timeline } = placeBroll(tl, pool, [[50, 120]]);
    expect(Math.min(...timeline.tracks.V2.items.map((i) => i.rec))).toBeGreaterThanOrEqual(44);
    expect(covered(timeline, 50, 120)).toBe(true);
  });
});
