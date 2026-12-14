import { describe, expect, it } from "vitest";
import type { Timeline } from "../../contracts/editor";
import { branchTimeline } from "./branch";

function sampleTimeline(): Timeline {
  return {
    name: "Tiny Acrobatics Feature",
    fps: 30,
    width: 1920,
    height: 1080,
    sources: {
      cam_a: { name: "cam_a.mp4", versionId: "ver_cam_a", fps: 60, tc: 0, dur: 12000, w: 1920, h: 1080 },
      broll_1: { name: "broll_1.mp4", versionId: "ver_broll_1", fps: 30, tc: 0, dur: 3000, w: 3840, h: 2160 },
      music_1: { name: "bed.wav", versionId: "ver_music_1", fps: 30, tc: 0, dur: 9000, w: 0, h: 0, mediaKind: "audio" },
      unused_src: { name: "unused.mp4", versionId: "ver_unused", fps: 30, tc: 0, dur: 300, w: 1920, h: 1080 },
    },
    tracks: {
      V1: {
        name: "Speaker",
        items: [
          {
            src: "cam_a",
            rec: 0,
            len: 300, // 0..10s
            in: 60, // 1s at 60fps
            link: "L1",
            fade_in: 10,
            fade_out: 12,
            keys: { zoom: [[60, 1, "ease"], [660, 1.2, "ease"]] },
          },
          {
            src: "cam_a",
            rec: 300,
            len: 300, // 10..20s
            in: 1200,
            link: "L2",
            speed: 1.5,
          },
        ],
      },
      V2: {
        name: "B-roll",
        items: [
          {
            src: "broll_1",
            rec: 60, // 2..6s
            len: 120,
            in: 30,
            zoom: 1.1,
            pan: 0.05,
            keys: { opacity: [[30, 0, "linear"], [45, 1, "ease"]] },
          },
        ],
      },
      A1: {
        name: "Voice",
        items: [
          {
            src: "cam_a",
            rec: 0,
            len: 300,
            in: 60,
            link: "L1",
            gainDb: -2,
          },
          {
            src: "cam_a",
            rec: 300,
            len: 300,
            in: 1200,
            link: "L2",
            speed: 1.5,
          },
        ],
      },
      A2: {
        name: "Music",
        items: [
          {
            src: "music_1",
            rec: 0,
            len: 600,
            in: 0,
            gainDb: -18,
            keys: { gain_db: [[0, -18, "linear"], [300, -12, "ease"]] },
          },
        ],
      },
      A3: { name: "SFX", items: [] },
    },
    markers: [
      { rec: 0, name: "Intro", color: "BLUE", note: "Opening beat" },
      { rec: 150, name: "Key Point", color: "GREEN", note: "Core takeaway" },
      { rec: 420, name: "Climax", color: "RED", note: "Big reveal" },
    ],
    speakers: [
      { rec: 0, len: 300, speaker: 1 },
      { rec: 300, len: 300, speaker: 2 },
    ],
  };
}

describe("branchTimeline (atomic multi-track range branching)", () => {
  it("slices reordered non-contiguous ranges (cold-open hook + main beat) across all tracks while preserving raw sources, speed, and EDJ v2 keys", () => {
    const parent = sampleTimeline();
    // Cold-open hook from 14s..16s (frames 420..480), followed by main beat 3s..8s (frames 90..240)
    const res = branchTimeline(parent, {
      ranges: [
        { start_s: 14, end_s: 16 },
        { start_s: 3, end_s: 8 },
      ],
      title: "Cold Open Short",
    });

    expect(res.durationS).toBe(7); // 2s + 5s
    expect(res.reframe).toBe("keep");
    expect(Object.keys(res.timeline.sources).sort()).toEqual(["broll_1", "cam_a", "music_1"]);
    expect(res.timeline.sources.unused_src).toBeUndefined();
    expect(res.timeline.sources.cam_a?.versionId).toBe("ver_cam_a");

    // V1: range 0 (14..16s, speed 1.5 on 60fps source) placed at rec=0, len=60; trimHead = 420-300 = 120 tl frames = 4s -> 4 * 1.5 * 60 = 360 src frames
    const v1 = res.timeline.tracks.V1.items;
    expect(v1).toHaveLength(2);
    expect(v1[0]!.rec).toBe(0);
    expect(v1[0]!.len).toBe(60);
    expect(v1[0]!.in).toBe(1200 + 360);
    expect(v1[0]!.speed).toBe(1.5);
    expect(v1[0]!.link).toBe("L2_r0");

    // V1 range 1 (3..8s, 60fps source) placed at rec=60, len=150; trimHead = 90 tl frames = 3s -> 180 src frames
    expect(v1[1]!.rec).toBe(60);
    expect(v1[1]!.len).toBe(150);
    expect(v1[1]!.in).toBe(60 + 180);
    expect(v1[1]!.keys).toEqual({ zoom: [[60, 1, "ease"], [660, 1.2, "ease"]] });
    // Head and tail were both trimmed, so fades on the sliced boundaries were cleared
    expect(v1[1]!.fade_in).toBeUndefined();
    expect(v1[1]!.fade_out).toBeUndefined();
    expect(v1[1]!.link).toBe("L1_r1");

    // A1 stays in frame-exact lockstep with V1
    const a1 = res.timeline.tracks.A1.items;
    expect(a1.map((i) => ({ rec: i.rec, len: i.len, in: i.in, link: i.link }))).toEqual([
      { rec: 0, len: 60, in: 1560, link: "L2_r0" },
      { rec: 60, len: 150, in: 240, link: "L1_r1" },
    ]);

    // V2 B-roll overlapped range 1 on 3s..6s (frames 90..180 -> rec 60, len 90, in 30 + 30 = 60)
    const v2 = res.timeline.tracks.V2.items;
    expect(v2).toHaveLength(1);
    expect(v2[0]!.rec).toBe(60);
    expect(v2[0]!.len).toBe(90);
    expect(v2[0]!.in).toBe(60);
    expect(v2[0]!.keys).toEqual({ opacity: [[30, 0, "linear"], [45, 1, "ease"]] });

    // A2 music carries both sliced segments with EDJ v2 gain_db keys intact
    expect(res.timeline.tracks.A2.items).toHaveLength(2);
    expect(res.timeline.tracks.A2.items[0]!.keys).toEqual({ gain_db: [[0, -18, "linear"], [300, -12, "ease"]] });

    // Markers re-timed into branched order: Climax (420 -> 0), Key Point (150 -> 60 + 60 = 120)
    expect(res.timeline.markers.map((m) => [m.name, m.rec])).toEqual([
      ["Climax", 0],
      ["Key Point", 120],
    ]);

    // Speakers re-timed
    expect(res.timeline.speakers).toEqual([
      { rec: 0, len: 60, speaker: 2 },
      { rec: 60, len: 150, speaker: 1 },
    ]);
  });

  it("defaults to cover reframe when aspect changes from 16:9 to 9:16, and honors reframe='keep' and tracks filter", () => {
    const parent = sampleTimeline();
    const vertical = branchTimeline(parent, {
      ranges: [{ start_s: 0, end_s: 5 }],
      width: 1080,
      height: 1920,
    });
    expect(vertical.reframe).toBe("cover");
    expect(vertical.timeline.width).toBe(1080);
    expect(vertical.timeline.height).toBe(1920);
    // 16:9 source filling 9:16 canvas gets zoom > 1
    expect((vertical.timeline.tracks.V1.items[0]!.zoom ?? 1)).toBeGreaterThan(2);

    const kept = branchTimeline(parent, {
      ranges: [{ start_s: 0, end_s: 5 }],
      width: 1080,
      height: 1920,
      reframe: "keep",
      tracks: ["V1", "A1"],
    });
    expect(kept.reframe).toBe("keep");
    expect(kept.timeline.tracks.V1.items[0]!.keys?.zoom).toEqual([[60, 1, "ease"], [660, 1.2, "ease"]]);
    expect(kept.timeline.tracks.V2.items).toHaveLength(0);
    expect(kept.timeline.tracks.A2.items).toHaveLength(0);
  });

  it("rejects empty or inverted ranges", () => {
    const parent = sampleTimeline();
    expect(() => branchTimeline(parent, { ranges: [] })).toThrow(/non-empty/);
    expect(() => branchTimeline(parent, { ranges: [{ start_s: 5, end_s: 5 }] })).toThrow(/Invalid range/);
  });
});
