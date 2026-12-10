import { describe, expect, it, vi } from "vitest";
import type { Item, Timeline, TimelineSource } from "../../contracts/editor";
import { TIMELINE_MODES } from "../../contracts/work-prefs";
import type { KeyedItem } from "./bed";
import { fitted, panLimit, tiltLimit } from "./framing";
import { arrangeTimelineSections, mixTimelineAudio, reframeTimeline } from "./intent";
import { SFX_ANTISTACK_SAME_S, SFX_TRACKS } from "./sfx";
import { editorAgentTools } from "../mcp-tools/editor-agent";
import { TOOL_DOMAIN_MAP } from "../mcp-tools/index";
import { annotationsOf, LABELLED, listToolsForSession } from "../mcp";

const src = (id: string, name: string, overrides: Partial<TimelineSource> = {}): TimelineSource => ({
  versionId: id,
  name,
  fps: 30,
  tc: 0,
  dur: 3000,
  w: 1920,
  h: 1080,
  ...overrides,
});

function makeTimeline(overrides: Partial<Timeline> = {}): Timeline {
  return {
    name: "v1",
    fps: 30,
    width: 1080,
    height: 1920,
    sources: {
      cam1: src("cam1", "Cam 1"),
    },
    tracks: {
      V1: { name: "Speaker", items: [] },
      V2: { name: "B-roll", items: [] },
      A1: { name: "Voice", items: [] },
      A2: { name: "Music", items: [] },
      A3: { name: "Sound effects", items: [] },
    },
    markers: [],
    ...overrides,
  };
}

describe("reframeTimeline", () => {
  it("reframes 150 16:9 clips inside 9:16 with mode='fill' in one call with zero out-of-bounds pan/tilt", () => {
    const v1Items: Item[] = Array.from({ length: 150 }, (_, idx) => ({
      src: "cam1",
      in: idx * 15,
      len: 15,
      rec: idx * 15,
      // Intentionally extreme pan/tilt to verify strict clamping
      pan: idx % 2 === 0 ? 9999 : -9999,
      tilt: 5000,
    }));
    const tl = makeTimeline({
      tracks: {
        V1: { name: "Speaker", items: v1Items },
        V2: { name: "B-roll", items: [] },
        A1: { name: "Voice", items: [] },
        A2: { name: "Music", items: [] },
        A3: { name: "Sound effects", items: [] },
      },
    });
    const snapshot = JSON.stringify(tl);

    const res = reframeTimeline(tl, { mode: "fill" });

    expect(res.updated).toBe(150);
    expect(res.skipped).toBe(0);
    expect(res.timeline.tracks.V1.items).toHaveLength(150);
    expect(JSON.stringify(tl)).toBe(snapshot);

    const f = fitted(tl.sources.cam1!, tl.width, tl.height);
    for (const item of res.timeline.tracks.V1.items) {
      expect(item.zoom).toBeGreaterThan(3.1);
      const zoom = item.zoom ?? 1;
      const pLim = panLimit(f.w, tl.width, zoom);
      const tLim = tiltLimit(f.h, tl.height, zoom);
      expect(Math.abs(item.pan ?? 0)).toBeLessThanOrEqual(pLim);
      expect(Math.abs(item.tilt ?? 0)).toBeLessThanOrEqual(tLim);
      expect(item.frame).toBeUndefined();
    }
  });

  it("supports fit, blur_bg, and letterbox modes and strips stale zoom/pan/tilt/path", () => {
    const tl = makeTimeline({
      tracks: {
        V1: {
          name: "Speaker",
          items: [{ src: "cam1", in: 0, len: 90, rec: 0, zoom: 2.5, pan: 200, tilt: 100, path: [{ t: 0, x: 0.2 }] }],
        },
        V2: { name: "B-roll", items: [] },
        A1: { name: "Voice", items: [] },
        A2: { name: "Music", items: [] },
        A3: { name: "Sound effects", items: [] },
      },
    });

    for (const [mode, expectedFrame] of [
      ["fit", "fit"],
      ["blur_bg", "blur"],
      ["letterbox", "letterbox"],
    ] as const) {
      const res = reframeTimeline(tl, { mode });
      expect(res.updated).toBe(1);
      const item = res.timeline.tracks.V1.items[0]!;
      expect(item.frame).toBe(expectedFrame);
      expect(item.zoom).toBeUndefined();
      expect(item.pan).toBeUndefined();
      expect(item.tilt).toBeUndefined();
      expect(item.path).toBeUndefined();
    }
  });

  it("attaches face-tracking paths from tl.reframe when faceTrack is enabled and respects faceTrack=false", () => {
    const tl = makeTimeline({
      reframe: {
        cam1: {
          auto: [
            { t: 0, x: 0.25 },
            { t: 2, x: 0.75 },
          ],
          speakers: {},
        },
      },
      tracks: {
        V1: { name: "Speaker", items: [{ src: "cam1", in: 0, len: 90, rec: 0 }] },
        V2: { name: "B-roll", items: [] },
        A1: { name: "Voice", items: [] },
        A2: { name: "Music", items: [] },
        A3: { name: "Sound effects", items: [] },
      },
    });

    const withTrack = reframeTimeline(tl, { mode: "fill", faceTrack: true });
    expect(withTrack.timeline.tracks.V1.items[0]!.path?.length).toBeGreaterThanOrEqual(2);

    const withoutTrack = reframeTimeline(tl, { mode: "fill", faceTrack: false });
    expect(withoutTrack.timeline.tracks.V1.items[0]!.path).toBeUndefined();
  });

  it("clamps portrait-in-landscape eyeline tilt strictly within tiltLimit and skips audio-only sources", () => {
    const tl = makeTimeline({
      width: 1920,
      height: 1080,
      sources: {
        portrait: src("portrait", "Portrait Cam", { w: 1080, h: 1920 }),
        audioOnly: src("audioOnly", "Audio", { w: 0, h: 0, mediaKind: "audio" }),
      },
      tracks: {
        V1: {
          name: "Speaker",
          items: [
            { src: "portrait", in: 0, len: 60, rec: 0 },
            { src: "audioOnly", in: 0, len: 60, rec: 60 },
          ],
        },
        V2: { name: "B-roll", items: [{ src: "portrait", in: 0, len: 30, rec: 0 }] },
        A1: { name: "Voice", items: [] },
        A2: { name: "Music", items: [] },
        A3: { name: "Sound effects", items: [] },
      },
    });

    const res = reframeTimeline(tl, { mode: "fill", tracks: ["V1", "V2"], eyeline: { portrait: 0.2 } });
    expect(res.updated).toBe(2);
    expect(res.skipped).toBe(1);
    const v1 = res.timeline.tracks.V1.items[0]!;
    const f = fitted(tl.sources.portrait!, tl.width, tl.height);
    expect(Math.abs(v1.tilt ?? 0)).toBeLessThanOrEqual(tiltLimit(f.h, tl.height, v1.zoom ?? 1));
    expect(v1.tilt).not.toBe(0);
  });

  it("clears stale crop and spatial keyframes (zoom/pan/tilt) while preserving non-spatial keys", () => {
    const keyedItem = {
      src: "cam1",
      in: 0,
      len: 90,
      rec: 0,
      crop: [0.1, 0.1, 0.1, 0.1],
      keys: {
        zoom: [[0, 1.2], [90, 1.5]],
        pan: [[0, -100], [90, 100]],
        tilt: [[0, 20], [90, -20]],
        opacity: [[0, 0], [30, 1]],
      },
    } as unknown as KeyedItem;
    const tl = makeTimeline({
      width: 1080,
      height: 1920,
      sources: { cam1: src("cam1", "Cam 1", { w: 1920, h: 1080 }) },
      tracks: {
        V1: { name: "Speaker", items: [keyedItem] },
        V2: { name: "B-roll", items: [] },
        A1: { name: "Voice", items: [] },
        A2: { name: "Music", items: [] },
        A3: { name: "Sound effects", items: [] },
      },
    });

    const res = reframeTimeline(tl, { mode: "fit" });
    const out = res.timeline.tracks.V1.items[0] as KeyedItem;
    expect(out.crop).toBeUndefined();
    expect(out.keys?.zoom).toBeUndefined();
    expect(out.keys?.pan).toBeUndefined();
    expect(out.keys?.tilt).toBeUndefined();
    expect(out.keys?.opacity).toEqual([[0, 0], [30, 1]]);
  });
});

describe("mixTimelineAudio", () => {
  it("moves misplaced 0 dB SFX off A2 onto A3..A9, anti-stacks collisions, clamps gains, and ducks A2 music", () => {
    const tl = makeTimeline({
      sources: {
        voice: src("voice", "Host Mic", { w: 0, h: 0, mediaKind: "audio" }),
        song: src("song", "Chill BGM Track", { w: 0, h: 0, mediaKind: "audio", dur: 9000 }),
        whoosh: src("whoosh", "Fast Whoosh SFX", { w: 0, h: 0, mediaKind: "audio", dur: 45 }),
        pop: src("pop", "UI Pop", { w: 0, h: 0, mediaKind: "audio", dur: 30 }),
        hit: src("hit", "Impact Hit", { w: 0, h: 0, mediaKind: "audio", dur: 30 }),
      },
      tracks: {
        V1: { name: "Speaker", items: [] },
        V2: { name: "B-roll", items: [] },
        A1: {
          name: "Voice",
          items: [
            { src: "voice", in: 0, len: 90, rec: 30, gainDb: 28 },
            { src: "voice", in: 90, len: 90, rec: 210, gainDb: -80 },
          ],
        },
        A2: {
          name: "Music",
          items: [
            { src: "song", in: 0, len: 360, rec: 0, gainDb: 0 },
            // Misplaced 0 dB SFX on A2
            { src: "whoosh", in: 0, len: 30, rec: 60, gainDb: 0 },
          ],
        },
        A3: {
          name: "Sound effects",
          items: [
            // Same-lane collision (< 0.25s = 8 frames apart at 30fps)
            { src: "pop", in: 0, len: 20, rec: 120, gainDb: 0 },
            { src: "hit", in: 0, len: 20, rec: 122, gainDb: 0 },
          ],
        },
      },
    });
    const snapshot = JSON.stringify(tl);

    const res = mixTimelineAudio(tl, { preset: "voice_first" });
    expect(JSON.stringify(tl)).toBe(snapshot);

    // 1. Misplaced SFX moved off A2, music kept on A2
    expect(res.timeline.tracks.A2.items).toHaveLength(1);
    expect(res.timeline.tracks.A2.items[0]!.src).toBe("song");
    expect(res.sfxRerouted).toBeGreaterThanOrEqual(2); // whoosh from A2 + colliding hit from A3

    // 2. All SFX normalized to voice_first (-12 dB) & no identical-lane collisions < 0.25s
    const minGap = Math.ceil(SFX_ANTISTACK_SAME_S * tl.fps);
    let totalSfx = 0;
    for (const tid of SFX_TRACKS) {
      const items = res.timeline.tracks[tid]?.items ?? [];
      totalSfx += items.length;
      for (let i = 0; i < items.length; i++) {
        expect(items[i]!.gainDb).toBe(-12);
        if (i > 0) {
          expect(items[i]!.rec - items[i - 1]!.rec).toBeGreaterThanOrEqual(minGap);
        }
      }
    }
    expect(totalSfx).toBe(3);
    expect(res.sfxNormalized).toBe(3);

    // 3. Extreme A1 gains clamped to [-60, 12]
    expect(res.timeline.tracks.A1.items[0]!.gainDb).toBe(12);
    expect(res.timeline.tracks.A1.items[1]!.gainDb).toBe(-60);

    // 4. A2 music has dynamic duckKeyframes ducking to preset musicDb (-20 dB) under speech
    const bed = res.timeline.tracks.A2.items[0] as KeyedItem;
    expect(res.duckPoints).toBeGreaterThan(0);
    expect(bed.keys?.gain_db?.length).toBe(res.duckPoints);
    const minDuckDb = Math.min(...(bed.keys?.gain_db ?? []).map((k) => k[1]));
    expect(minDuckDb).toBe(-20);
  });

  it("nudges SFX spacing >= 0.25s when all 7 SFX lanes are occupied at the same frame", () => {
    const tl = makeTimeline({
      sources: { pop: src("pop", "Pop SFX", { w: 0, h: 0, mediaKind: "audio", dur: 30 }) },
      tracks: {
        V1: { name: "Speaker", items: [] },
        V2: { name: "B-roll", items: [] },
        A1: { name: "Voice", items: [] },
        A2: { name: "Music", items: [] },
        A3: {
          name: "Sound effects",
          items: Array.from({ length: 8 }, () => ({ src: "pop", in: 0, len: 15, rec: 60, gainDb: 0 })),
        },
      },
    });

    const res = mixTimelineAudio(tl, { preset: "punchy" });
    const minGap = Math.ceil(SFX_ANTISTACK_SAME_S * tl.fps);
    let count = 0;
    for (const tid of SFX_TRACKS) {
      const items = res.timeline.tracks[tid]?.items ?? [];
      count += items.length;
      for (let i = 0; i < items.length; i++) {
        expect(items[i]!.gainDb).toBe(-8);
        if (i > 0) expect(items[i]!.rec - items[i - 1]!.rec).toBeGreaterThanOrEqual(minGap);
      }
    }
    expect(count).toBe(8);
  });

  it("is idempotent on repeated preset calls, restores baseline when switching back, and keeps music stings on A2", () => {
    const tl = makeTimeline({
      sources: {
        jingle: src("jingle", "Holiday Jingle 5s", { w: 0, h: 0, mediaKind: "audio", dur: 150 }),
        taggedMusic: src("taggedMusic", "Outro Button", { w: 0, h: 0, mediaKind: "audio", dur: 120, soundKind: "music" }),
        hit: src("hit", "Impact Hit", { w: 0, h: 0, mediaKind: "audio", dur: 30 }),
      },
      tracks: {
        V1: { name: "Speaker", items: [] },
        V2: { name: "B-roll", items: [] },
        A1: { name: "Voice", items: [] },
        A2: {
          name: "Music",
          items: [
            { src: "jingle", in: 0, len: 150, rec: 0, gainDb: -16 },
            { src: "taggedMusic", in: 0, len: 120, rec: 150, gainDb: 0 },
          ],
        },
        A3: {
          name: "Sound effects",
          // Intentional custom SFX gain (-10 dB): punchy (+4 vs voice_first) -> -6 dB
          items: [{ src: "hit", in: 0, len: 20, rec: 60, gainDb: -10 }],
        },
      },
    });

    const first = mixTimelineAudio(tl, { preset: "punchy", duckMusic: false });
    expect(first.timeline.audioMixPreset).toBe("punchy");
    expect(first.timeline.tracks.A3.items[0]!.gainDb).toBe(-6);
    // Both 5s jingle and soundKind: "music" clips stay on A2
    expect(first.timeline.tracks.A2.items.map((i) => i.src)).toEqual(["jingle", "taggedMusic"]);

    // Second call with the same preset must not stack another +4 dB delta
    const second = mixTimelineAudio(first.timeline, { preset: "punchy", duckMusic: false });
    expect(second.timeline.audioMixPreset).toBe("punchy");
    expect(second.timeline.tracks.A3.items[0]!.gainDb).toBe(-6);

    // Switching back to voice_first restores the original -10 dB tier
    const back = mixTimelineAudio(second.timeline, { preset: "voice_first", duckMusic: false });
    expect(back.timeline.audioMixPreset).toBe("voice_first");
    expect(back.timeline.tracks.A3.items[0]!.gainDb).toBe(-10);
  });

  it("clears stale A2 keys.gain_db when called with duckMusic: false", () => {
    const tl = makeTimeline({
      sources: {
        voice: src("voice", "Host", { w: 0, h: 0, mediaKind: "audio" }),
        song: src("song", "BGM", { w: 0, h: 0, mediaKind: "audio", dur: 900 }),
      },
      tracks: {
        V1: { name: "Speaker", items: [] },
        V2: { name: "B-roll", items: [] },
        A1: { name: "Voice", items: [{ src: "voice", in: 0, len: 120, rec: 30 }] },
        A2: { name: "Music", items: [{ src: "song", in: 0, len: 300, rec: 0, gainDb: -12 }] },
        A3: { name: "Sound effects", items: [] },
      },
    });
    const ducked = mixTimelineAudio(tl, { preset: "voice_first", duckMusic: true });
    expect((ducked.timeline.tracks.A2.items[0] as KeyedItem).keys?.gain_db?.length).toBeGreaterThan(0);

    const unducked = mixTimelineAudio(ducked.timeline, { preset: "cinematic", duckMusic: false });
    const bed = unducked.timeline.tracks.A2.items[0] as KeyedItem;
    expect(bed.keys?.gain_db).toBeUndefined();
    expect(bed.gainDb).toBe(-16);
  });
});

describe("arrangeTimelineSections", () => {
  function make4SectionTimeline(): Timeline {
    return makeTimeline({
      sources: {
        cam1: src("cam1", "Cam 1"),
        broll: src("broll", "Demo B-Roll"),
        sfx: src("sfx", "Pop SFX", { w: 0, h: 0, mediaKind: "audio", dur: 30 }),
        song: src("song", "Background Music", { w: 0, h: 0, mediaKind: "audio", dur: 3000 }),
      },
      markers: [
        { rec: 0, name: "Intro", color: "BLUE", note: "Hook opening" },
        { rec: 90, name: "Problem", color: "RED", note: "Pain point" },
        { rec: 210, name: "Demo", color: "GREEN", note: "Product walkthrough" },
        { rec: 360, name: "Outro", color: "PURPLE", note: "Call to action" },
      ],
      tracks: {
        V1: {
          name: "Speaker",
          items: [
            { src: "cam1", in: 0, len: 90, rec: 0, link: "s1" },
            { src: "cam1", in: 90, len: 120, rec: 90, link: "s2" },
            { src: "cam1", in: 210, len: 150, rec: 210, link: "s3" },
            { src: "cam1", in: 360, len: 60, rec: 360, link: "s4" },
          ],
        },
        A1: {
          name: "Voice",
          items: [
            { src: "cam1", in: 0, len: 90, rec: 0, link: "s1" },
            { src: "cam1", in: 90, len: 120, rec: 90, link: "s2" },
            { src: "cam1", in: 210, len: 150, rec: 210, link: "s3" },
            { src: "cam1", in: 360, len: 60, rec: 360, link: "s4" },
          ],
        },
        V2: {
          name: "B-roll",
          items: [
            // Inside Demo (+30f after Demo start)
            { src: "broll", in: 0, len: 60, rec: 240 },
          ],
        },
        A2: {
          name: "Music",
          items: [
            // Continuous full-timeline music bed
            { src: "song", in: 0, len: 420, rec: 0, gainDb: -18 },
          ],
        },
        A3: {
          name: "Sound effects",
          items: [
            // Inside Demo (+30f after Demo start)
            { src: "sfx", in: 0, len: 15, rec: 240, gainDb: -12 },
          ],
        },
      },
    });
  }

  it("reorders 4 marker sections in lockstep across V1, A1, V2, A3, and markers with 0-frame AV drift", () => {
    const tl = make4SectionTimeline();
    const snapshot = JSON.stringify(tl);

    const res = arrangeTimelineSections(tl, ["Demo", "Intro", "Outro", "Problem"]);
    expect(JSON.stringify(tl)).toBe(snapshot);
    expect(res.sectionsMoved).toBe(4);
    expect(res.durationS).toBe(14); // 420 frames / 30fps

    // Markers in new order: Demo(0, len 150), Intro(150, len 90), Outro(240, len 60), Problem(300, len 120)
    expect(res.timeline.markers.map((m) => [m.name, m.rec])).toEqual([
      ["Demo", 0],
      ["Intro", 150],
      ["Outro", 240],
      ["Problem", 300],
    ]);

    // V1 and A1 move with exact 0-frame drift
    const v1 = res.timeline.tracks.V1.items;
    const a1 = res.timeline.tracks.A1.items;
    expect(v1.map((i) => [i.link, i.rec, i.len])).toEqual([
      ["s3", 0, 150],
      ["s1", 150, 90],
      ["s4", 240, 60],
      ["s2", 300, 120],
    ]);
    expect(a1.map((i) => [i.link, i.rec, i.len])).toEqual(v1.map((i) => [i.link, i.rec, i.len]));

    // V2 overlay and A3 SFX inside Demo stayed at exact +30f offset from Demo's new start (0 + 30 = 30)
    expect(res.timeline.tracks.V2.items).toHaveLength(1);
    expect(res.timeline.tracks.V2.items[0]!.rec).toBe(30);
    expect(res.timeline.tracks.A3.items).toHaveLength(1);
    expect(res.timeline.tracks.A3.items[0]!.rec).toBe(30);

    // Continuous A2 music bed remains intact (1 unsplit item)
    expect(res.timeline.tracks.A2.items).toHaveLength(1);
    expect(res.timeline.tracks.A2.items[0]).toMatchObject({ src: "song", rec: 0, len: 420 });
  });

  it("matches case-insensitively by substring/note and appends unmentioned sections in original order", () => {
    const tl = make4SectionTimeline();
    const res = arrangeTimelineSections(tl, ["walkthrough", "OUTRO"]);
    expect(res.timeline.markers.map((m) => m.name)).toEqual(["Demo", "Outro", "Intro", "Problem"]);
  });

  it("throws a clear error when markers are missing or zero sections match", () => {
    const tl = make4SectionTimeline();
    expect(() => arrangeTimelineSections(tl, [])).toThrow(/at least one section/i);
    expect(() => arrangeTimelineSections(tl, ["Nonexistent"])).toThrow(/No timeline markers matched/i);
    expect(() => arrangeTimelineSections(makeTimeline(), ["Intro"])).toThrow(/no markers/i);
  });

  it("preserves intentional per-cue SFX gain tiers via relative preset delta and writes canonical gain_db (REM-18)", () => {
    const tl = makeTimeline();
    tl.sources.sfx_hit = { versionId: "sfx_hit", name: "Impact Hit", fps: 30, tc: 0, dur: 30, w: 0, h: 0 };
    tl.sources.sfx_riser = { versionId: "sfx_riser", name: "Subtle Riser", fps: 30, tc: 0, dur: 60, w: 0, h: 0 };
    tl.sources.sfx_raw = { versionId: "sfx_raw", name: "Pop Raw", fps: 30, tc: 0, dur: 20, w: 0, h: 0 };
    tl.tracks.A3 = {
      name: "SFX",
      items: [
        { src: "sfx_hit", in: 0, len: 30, rec: 0, gainDb: -7 },
        { src: "sfx_riser", in: 0, len: 60, rec: 60, gain_db: -14 } as unknown as Item,
        { src: "sfx_raw", in: 0, len: 20, rec: 150 },
      ],
    };
    // cinematic sfxDb = -10 vs voice_first -12 -> delta = +2 dB
    const res = mixTimelineAudio(tl, { preset: "cinematic", duckMusic: false, cleanTracks: false });
    const items = res.timeline.tracks.A3.items as Array<Item & { gain_db?: number }>;
    const hit = items.find((i) => i.src === "sfx_hit")!;
    const riser = items.find((i) => i.src === "sfx_riser")!;
    const raw = items.find((i) => i.src === "sfx_raw")!;
    expect(hit.gainDb).toBe(-5);
    expect(hit.gain_db).toBe(-5);
    expect(riser.gainDb).toBe(-12);
    expect(riser.gain_db).toBe(-12);
    expect(raw.gainDb).toBe(-10);
    expect(raw.gain_db).toBe(-10);
  });

  it("recomputes A2 ducking keyframes against post-reorder speech intervals and shifts path keyframes on split items (REM-18)", () => {
    const tl = makeTimeline({
      sources: {
        cam: { versionId: "cam", name: "Camera", fps: 30, tc: 0, dur: 1200, w: 1920, h: 1080 },
        song: { versionId: "song", name: "Music Bed", fps: 30, tc: 0, dur: 1200, w: 0, h: 0 },
      },
      markers: [
        { rec: 0, name: "SilentBroll", color: "BLUE", note: "" },
        { rec: 150, name: "Talking", color: "GREEN", note: "" },
      ],
      tracks: {
        V1: {
          name: "V1",
          items: [
            // Single V1 clip spanning BOTH sections [0..300) with a reframe path so arrange splits it at frame 150 (5.0s)
            {
              src: "cam",
              in: 0,
              len: 300,
              rec: 0,
              path: [
                { t: 0, x: 0.2 },
                { t: 5, x: 0.5 },
                { t: 8, x: 0.9 },
              ],
            },
          ],
        },
        V2: { name: "V2", items: [] },
        // Speech ONLY in "Talking" [150..300)
        A1: { name: "A1", items: [{ src: "cam", in: 150, len: 150, rec: 150 }] },
        A2: { name: "A2", items: [{ src: "song", in: 0, len: 300, rec: 0, gainDb: -10 }] },
        A3: { name: "A3", items: [] },
      },
    });
    // First mix to generate initial ducking keyframes around speech at [150..300)
    const mixed = mixTimelineAudio(tl, { preset: "voice_first", duckMusic: true });
    const preDuck = (mixed.timeline.tracks.A2.items[0] as Item & { keys?: { gain_db?: [number, number][] } }).keys?.gain_db ?? [];
    expect(preDuck.length).toBeGreaterThan(0);
    // Before arrange, speech starts at frame 150 -> ducked keyframes are near >= 145
    const preDuckedFrames = preDuck.filter(([, db]) => db < -15).map(([f]) => f);
    expect(Math.min(...preDuckedFrames)).toBeGreaterThanOrEqual(140);

    // Arrange: move "Talking" [150..300) before "SilentBroll" [0..150) -> speech is now at [0..150)
    const arranged = arrangeTimelineSections(mixed.timeline, ["Talking", "SilentBroll"]);
    const postDuck = (arranged.timeline.tracks.A2.items[0] as Item & { keys?: { gain_db?: [number, number][] } }).keys?.gain_db ?? [];
    expect(postDuck.length).toBeGreaterThan(0);
    // After arrange, A2 ducking is now active from frame 0 (under the moved speech), NOT stuck at frame 150!
    const postDuckedFrames = postDuck.filter(([, db]) => db < -15).map(([f]) => f);
    expect(Math.min(...postDuckedFrames)).toBeLessThanOrEqual(5);
    expect(Math.max(...postDuckedFrames)).toBeLessThanOrEqual(155);

    // Split V1 clip: the piece that came from [150..300) (now at rec=0) has its path shifted by -5.0s!
    const movedSecondHalf = arranged.timeline.tracks.V1.items.find((i) => i.rec === 0)!;
    expect(movedSecondHalf.in).toBe(150);
    expect(movedSecondHalf.path).toBeDefined();
    expect(movedSecondHalf.path![0]).toMatchObject({ t: 0, x: 0.5 });
    expect(movedSecondHalf.path!.some((p) => Math.abs(p.t - 3) < 0.01 && Math.abs(p.x - 0.9) < 0.01)).toBe(true);
  });

  it("clears stale A2 keys.gain_db when speechSpans is empty and clears tl.reframe when switching V1 away from fill", () => {
    const tl = makeTimeline({
      reframe: { mode: "speaker", aspect: "9:16" } as unknown as Timeline["reframe"],
      sources: {
        cam: { versionId: "cam", name: "Camera", fps: 30, tc: 0, dur: 600, w: 1920, h: 1080 },
        song: { versionId: "song", name: "Music", fps: 30, tc: 0, dur: 600, w: 0, h: 0 },
      },
      tracks: {
        V1: { name: "V1", items: [{ src: "cam", in: 0, len: 180, rec: 0, frame: "fill" }] },
        V2: { name: "V2", items: [] },
        A1: { name: "A1", items: [] },
        A2: {
          name: "A2",
          items: [
            {
              src: "song",
              in: 0,
              len: 180,
              rec: 0,
              gainDb: -12,
              keys: {
                gain_db: [
                  [0, -12, "linear"],
                  [60, -24, "linear"],
                  [120, -12, "linear"],
                ],
              },
            } as unknown as Item,
          ],
        },
        A3: { name: "A3", items: [] },
      },
    });

    // No A1 speech spans -> stale ducking keyframes on A2 must be stripped
    const mixed = mixTimelineAudio(tl, { preset: "voice_first", duckMusic: true });
    const a2Item = mixed.timeline.tracks.A2.items[0] as Item & { keys?: { gain_db?: unknown } };
    expect(a2Item.keys?.gain_db).toBeUndefined();

    // Switching V1 away from "fill" to "fit" -> stale tl.reframe metadata must be cleared
    const reframed = reframeTimeline(tl, { mode: "fit", tracks: ["V1"] });
    expect(reframed.timeline.tracks.V1.items[0]!.frame).toBe("fit");
    expect(reframed.timeline.reframe).toBeUndefined();
  });

  it("calibrates music and SFX gains from measuredLufs so loud and quiet tracks hit the same target LUFS", () => {
    const tl = makeTimeline({
      sources: {
        voice: { versionId: "voice", name: "voice.wav", fps: 30, tc: 0, dur: 900, w: 0, h: 0 },
        loudSong: { versionId: "loudSong", name: "Loud Track.mp3", fps: 30, tc: 0, dur: 900, w: 0, h: 0, soundKind: "music" },
        quietSong: { versionId: "quietSong", name: "Quiet Ambient.mp3", fps: 30, tc: 0, dur: 900, w: 0, h: 0, soundKind: "music" },
        pop: { versionId: "pop", name: "pop.wav", fps: 30, tc: 0, dur: 30, w: 0, h: 0, soundKind: "effect" },
      },
      tracks: {
        V1: { name: "V1", items: [] },
        V2: { name: "V2", items: [] },
        A1: { name: "Voice", items: [{ src: "voice", in: 0, len: 300, rec: 0 }] },
        A2: {
          name: "Music",
          items: [
            { src: "loudSong", in: 0, len: 300, rec: 0 },
            { src: "quietSong", in: 0, len: 300, rec: 300 },
          ],
        },
        A3: { name: "SFX", items: [{ src: "pop", in: 0, len: 15, rec: 60 }] },
      },
    });

    const res = mixTimelineAudio(tl, {
      preset: "voice_first",
      duckMusic: false,
      measuredLufs: { loudSong: -9, quietSong: -24, pop: -10 },
    });

    // voice_first targets -32 LUFS for music -> loud (-9) gets -23 dB, quiet (-24) gets -8 dB
    expect(res.timeline.tracks.A2.items[0]!.gainDb).toBe(-23);
    expect(res.timeline.tracks.A2.items[1]!.gainDb).toBe(-8);
    // voice_first targets -24 LUFS for SFX -> pop (-10) gets -14 dB
    expect(res.timeline.tracks.A3.items[0]!.gainDb).toBe(-14);
    expect(res.lufsCalibrated).toBe(3);
  });

  it("recognizes music clips placed on A3..A9, calibrating them as music and ducking under A1 speech instead of boosting to SFX level", () => {
    const tl = makeTimeline({
      sources: {
        voice: { versionId: "voice", name: "voice.wav", fps: 30, tc: 0, dur: 900, w: 0, h: 0 },
        game: { versionId: "game", name: "screen.mp4", fps: 30, tc: 0, dur: 900, w: 1920, h: 1080 },
        song: { versionId: "song", name: "Theme Song.mp3", fps: 30, tc: 0, dur: 900, w: 0, h: 0, mediaKind: "audio" },
      },
      tracks: {
        V1: { name: "V1", items: [{ src: "game", in: 0, len: 900, rec: 0 }] },
        V2: { name: "V2", items: [] },
        A1: { name: "Voice", items: [{ src: "voice", in: 0, len: 300, rec: 150 }] },
        A2: { name: "Game", items: [{ src: "game", in: 0, len: 900, rec: 0, gainDb: -18 }] },
        A3: { name: "Sound", items: [{ src: "song", in: 0, len: 900, rec: 0 }] },
      },
    });

    const res = mixTimelineAudio(tl, {
      preset: "voice_first",
      duckMusic: true,
      cleanTracks: false,
      measuredLufs: { song: -9 },
    });

    const a3Song = res.timeline.tracks.A3.items[0] as Item & { keys?: { gain_db?: [number, number, string?][] } };
    // Must be calibrated as music (-23 dB ducked / -15 dB open), NOT boosted to SFX (-12 dB)!
    expect(a3Song.keys?.gain_db?.length).toBeGreaterThan(0);
    const keyVals = a3Song.keys!.gain_db!.map((k) => k[1]);
    expect(Math.min(...keyVals)).toBe(-23);
    expect(Math.max(...keyVals)).toBe(-15);
    expect(res.duckPoints).toBeGreaterThan(0);
  });

  it("leaves guest/second speech tracks on A3 untouched, clears stale norm_db on LUFS calibration, and ducks quiet songs without flipping sign", () => {
    const tl = makeTimeline({
      sources: {
        host: { versionId: "host", name: "host.wav", fps: 30, tc: 0, dur: 900, w: 0, h: 0, mediaKind: "audio" },
        guest: { versionId: "guest", name: "guest.wav", fps: 30, tc: 0, dur: 900, w: 0, h: 0, mediaKind: "audio" },
        loudSong: { versionId: "loudSong", name: "Song.mp3", fps: 30, tc: 0, dur: 900, w: 0, h: 0, soundKind: "music" },
        quietSong: { versionId: "quietSong", name: "Quiet.mp3", fps: 30, tc: 0, dur: 900, w: 0, h: 0, soundKind: "music" },
        pop: { versionId: "pop", name: "pop.wav", fps: 30, tc: 0, dur: 15, w: 0, h: 0, soundKind: "effect" },
      },
      tracks: {
        V1: { name: "V1", items: [] },
        V2: { name: "V2", items: [] },
        A1: { name: "Host", items: [{ src: "host", in: 0, len: 300, rec: 150 }] },
        A2: {
          name: "Music",
          items: [
            { src: "loudSong", in: 0, len: 450, rec: 0, norm_db: -14 } as unknown as Item,
            { src: "quietSong", in: 0, len: 450, rec: 450 },
            { src: "pop", in: 0, len: 15, rec: 60 },
          ],
        },
        A3: { name: "Guest", items: [{ src: "guest", in: 0, len: 600, rec: 0, gainDb: 0 }] },
      },
    });

    const res = mixTimelineAudio(tl, {
      preset: "voice_first",
      duckMusic: true,
      cleanTracks: true,
      measuredLufs: { loudSong: -9, quietSong: -36, pop: -10 },
    });

    // 1. Guest voice on A3 must NOT be treated as music or ducked, and misplaced pop must route to A4 (not A3)
    const guestItem = res.timeline.tracks.A3.items[0] as Item & { keys?: { gain_db?: unknown } };
    expect(guestItem.gainDb).toBe(0);
    expect(guestItem.keys?.gain_db).toBeUndefined();
    expect(res.timeline.tracks.A4?.items.some((i) => i.src === "pop")).toBe(true);

    // 2. Stale norm_db on loudSong must be cleared so gainFilter doesn't double-apply -14 + -23
    const loudItem = res.timeline.tracks.A2.items.find((i) => i.src === "loudSong") as Item & { norm_db?: number };
    expect(loudItem.norm_db).toBeUndefined();

    // 3. Quiet -36 LUFS song under voice_first (-32 LUFS ducked, -24 LUFS open) gets +4 dB ducked / +12 dB open (never inverted)
    const quietItem = res.timeline.tracks.A2.items.find((i) => i.src === "quietSong") as Item & { keys?: { gain_db?: [number, number, string?][] } };
    expect(quietItem.keys?.gain_db?.length).toBeGreaterThan(0);
    const qVals = quietItem.keys!.gain_db!.map((k) => k[1]);
    expect(Math.min(...qVals)).toBe(4);
    expect(Math.max(...qVals)).toBe(12);
  });
});

describe("MCP intent tool registration and work-prefs schema", () => {
  const intentTools = ["timeline_reframe", "timeline_audio_mix", "timeline_arrange"] as const;

  it("registers all 3 intent tools as core, annotated non-destructive ADDS, with defs/handlers/steps", () => {
    for (const name of intentTools) {
      expect(TOOL_DOMAIN_MAP[name]).toBe("core");
      expect(editorAgentTools.defs.some((d) => d.name === name)).toBe(true);
      expect(typeof editorAgentTools.handlers[name]).toBe("function");
      expect(editorAgentTools.steps?.[name]).toBeTruthy();
      expect(LABELLED.has(name)).toBe(true);
      expect(annotationsOf(name)).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
  });

  it("wires timeline_reframe, timeline_audio_mix, and timeline_arrange handlers to /intent/* routes", async () => {
    const json = vi.fn(async (path: string, method?: string, body?: unknown) => ({
      id: "ed1",
      name: "My Edit",
      rev: 3,
      summary: `ok ${path}`,
      updated: 12,
      skipped: 0,
      sfxNormalized: 4,
      sfxRerouted: 2,
      duckPoints: 8,
      sectionsMoved: 3,
      durationS: 14,
      staged: (body as Record<string, unknown> | undefined)?.render === false,
      _method: method,
    }));
    const ctx = { json, origin: "http://localhost:4310" } as unknown as Parameters<
      NonNullable<typeof editorAgentTools.handlers.timeline_reframe>
    >[1];

    const r1 = await editorAgentTools.handlers.timeline_reframe!(
      { edit: "ed1", version: "v1", mode: "fill", tracks: ["V1", "V2"], render: false },
      ctx,
    );
    expect(json).toHaveBeenCalledWith("/api/editor/ed1/drafts/v1/intent/reframe", "POST", {
      mode: "fill",
      tracks: ["V1", "V2"],
      render: false,
    });
    expect(r1).toMatchObject({ id: "ed1", draft: "v1", updated: 12, staged: true });

    const r2 = await editorAgentTools.handlers.timeline_audio_mix!(
      { edit: "ed1", version: "v1", preset: "punchy", duckMusic: true },
      ctx,
    );
    expect(json).toHaveBeenCalledWith("/api/editor/ed1/drafts/v1/intent/audio-mix", "POST", {
      preset: "punchy",
      duckMusic: true,
    });
    expect(r2).toMatchObject({ sfxNormalized: 4, sfxRerouted: 2, duckPoints: 8 });
    expect(editorAgentTools.work?.("timeline_audio_mix", {}, r2 as Record<string, unknown>)).toBeTruthy();

    const r3 = await editorAgentTools.handlers.timeline_arrange!(
      { edit: "ed1", version: "v1", sections: ["Demo", "Intro"] },
      ctx,
    );
    expect(json).toHaveBeenCalledWith("/api/editor/ed1/drafts/v1/intent/arrange", "POST", {
      sections: ["Demo", "Intro"],
    });
    expect(r3).toMatchObject({ sectionsMoved: 3, durationS: 14 });
  });

  it("exposes timelineMode on set_work_prefs and lists all 3 intent tools in default core session", () => {
    const coreTools = listToolsForSession({});
    for (const name of intentTools) {
      expect(coreTools.some((t) => t.name === name)).toBe(true);
    }
    const allTools = listToolsForSession({ includeAll: true });
    const setPrefs = allTools.find((t) => t.name === "set_work_prefs");
    expect(setPrefs).toBeDefined();
    const props = (setPrefs!.inputSchema as { properties?: Record<string, { enum?: string[] }> }).properties;
    expect(props?.timelineMode?.enum).toEqual([...TIMELINE_MODES]);
  });
});
