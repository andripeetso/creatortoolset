import { describe, expect, it } from "vitest";
import { defaultTrackName, type Timeline, type VideoOverlayTrackId } from "../../../contracts/editor";
import { emptyTracks } from "../timeline";
import { anchorOf, cardWindow, clipSpeed, placeAt, placeCards, type CardClip } from "./place";
import type { CardMode } from "./state";

/** A 30 fps cut of shots of one 30 fps take: each `in` is where the shot starts in the take. */
const cut = (shots: { rec: number; in: number; len?: number; speed?: number }[], fps = 30, sfps = fps): Timeline => {
  const t: Timeline = {
    name: "t", fps, width: 1080, height: 1920, markers: [], tracks: emptyTracks(),
    sources: { A: { versionId: "A", name: "Take", fps: sfps, tc: 0, dur: 3000, w: 1080, h: 1920 } },
  };
  for (const s of shots) t.tracks.V1.items.push({ src: "A", in: s.in, len: s.len ?? 30, rec: s.rec, ...(s.speed === undefined ? {} : { speed: s.speed }) });
  return t;
};

const cardClip = (
  key: string,
  at: { from: number; to: number },
  fps = 30,
  opts: { mode?: CardMode; track?: VideoOverlayTrackId } = {},
): CardClip => {
  const ext = opts.mode === "overlay" ? "webm" : "mp4";
  return {
    key,
    text: key,
    line: null,
    at,
    ...(opts.mode ? { mode: opts.mode } : {}),
    ...(opts.track ? { track: opts.track } : {}),
    source: {
      versionId: key,
      name: key,
      fps,
      tc: 0,
      dur: Math.round((at.to - at.from) * fps),
      w: 1080,
      h: 1920,
      file: `cards/v1/${key}.${ext}`,
      ...(opts.mode === "overlay" ? { alpha: true as const } : {}),
    },
  };
};

describe("a card asked for over seconds", () => {

  it("keeps its seconds when that footage is gone", () => {
    const anchor = anchorOf(cut([{ rec: 0, in: 0 }, { rec: 30, in: 300 }]), 1.5);
    expect(placeAt(cut([{ rec: 0, in: 0 }]), { from: 1.5, to: 2.5 }, anchor)).toEqual({ from: 1.5, to: 2.5 });
  });

  it("zero-edit placement at to === dur ({ from: 18.05, to: 30.0 } at 30 fps) does not drift past cutEnd", () => {
    const tl = cut([{ rec: 0, in: 0, len: 900 }], 30);
    const at = { from: 18.05, to: 30.0 };
    const anchor = anchorOf(tl, at.from);
    expect(anchor).toBeDefined();
    const placedAt = placeAt(tl, at, anchor);
    expect(placedAt).toEqual(at);
    const laid = placeCards(tl, [cardClip("card-c1", placedAt, 30)]);
    expect(laid.notes).toEqual([]);
    expect(laid.timeline.tracks.V2.items).toEqual([{ src: "card-c1", in: 0, len: 358, rec: 542 }]);
  });

  it("places range cards on voice-only timelines (no V1 items) and tolerates 1-frame rounding at cutEnd", () => {
    const voiceOnly: Timeline = {
      name: "voice", fps: 30, width: 1080, height: 1920, markers: [], tracks: emptyTracks(),
      sources: { V: { versionId: "V", name: "Voice", fps: 30, tc: 0, dur: 300, w: 0, h: 0 } },
    };
    voiceOnly.tracks.A1.items.push({ src: "V", in: 0, len: 300, rec: 0 });
    const laid = placeCards(voiceOnly, [cardClip("card-c1", { from: 1.0, to: 10.0 }, 30)]);
    expect(laid.notes).toEqual([]);
    expect(laid.timeline.tracks.V2.items).toEqual([{ src: "card-c1", in: 0, len: 270, rec: 30 }]);

    // 1-frame rounding tolerance at cutEnd (301 rounds to 300)
    const slightOver = placeCards(voiceOnly, [cardClip("card-c1", { from: 1.0, to: 301 / 30 }, 30)]);
    expect(slightOver.notes).toEqual([]);
    expect(slightOver.timeline.tracks.V2.items).toEqual([{ src: "card-c1", in: 0, len: 270, rec: 30 }]);
  });
});

describe("speed-aware anchors", () => {
  it("clipSpeed returns positive finite speed or falls back to 1", () => {
    expect(clipSpeed({})).toBe(1);
    expect(clipSpeed({ speed: 0 })).toBe(1);
    expect(clipSpeed({ speed: -2 })).toBe(1);
    expect(clipSpeed({ speed: Number.NaN })).toBe(1);
    expect(clipSpeed({ speed: Number.POSITIVE_INFINITY })).toBe(1);
    expect(clipSpeed({ speed: 0.5 })).toBe(0.5);
    expect(clipSpeed({ speed: 2 })).toBe(2);
  });

  it("anchors and shifts cards on 2x sped-up V1 clips (including head-trim)", () => {
    // Shot 1: 1 s normal; Shot 2: 4 s timeline at 2x speed (consumes 240 source frames starting at 300)
    const before = cut([
      { rec: 0, in: 0, len: 30 },
      { rec: 30, in: 300, len: 120, speed: 2 },
    ], 30);
    // Card at 2.0..4.0 s is 1.0 s into Shot 2 -> 60 source frames past in=300 => in=360
    const at = { from: 2.0, to: 4.0 };
    const anchor = anchorOf(before, at.from);
    expect(anchor).toEqual({ src: "A", in: 360 });
    expect(placeAt(before, at, anchor)).toEqual(at);

    // Shot 1 deleted -> Shot 2 moves to rec=0; card moves to 1.0..3.0 s
    const moved = cut([{ rec: 0, in: 300, len: 120, speed: 2 }], 30);
    expect(placeAt(moved, at, anchor)).toEqual({ from: 1.0, to: 3.0 });

    // Head-trim Shot 2 by 1.5 s of timeline (90 source frames -> in=390, len=75 = 2.5 s)
    // Trim past anchor (390 - 360 = 30 source frames = 0.5 s at 2x) -> remaining duration is 1.5 s
    const trimmed = cut([{ rec: 0, in: 390, len: 75, speed: 2 }], 30);
    expect(placeAt(trimmed, at, anchor)).toEqual({ from: 0, to: 1.5 });
  });
});

describe("multi-track overlay placement", () => {
  it("places overlay cards on V3 by default without wiping V2 B-roll, while V2 cutaways still wipe overlapping V2 B-roll", () => {
    const tl = cut([{ rec: 0, in: 0, len: 300 }], 30);
    tl.sources.B = { versionId: "B", name: "B-roll", fps: 30, tc: 0, dur: 300, w: 1080, h: 1920 };
    tl.tracks.V2.items = [
      { src: "B", in: 0, len: 120, rec: 30 },   // 1..5 s on V2 (overlaps 2..4 s)
      { src: "B", in: 180, len: 30, rec: 210 }, // 7..8 s on V2 (non-overlapping)
    ];

    // Overlay on V3 over 2..4 s leaves both V2 B-roll items completely untouched
    const withOverlay = placeCards(tl, [cardClip("card-c1", { from: 2, to: 4 }, 30, { mode: "overlay" })]);
    expect(withOverlay.notes).toEqual([]);
    expect(withOverlay.timeline.tracks.V2.items).toEqual(tl.tracks.V2.items);
    expect(withOverlay.timeline.tracks.V3).toEqual({
      name: defaultTrackName("V3"),
      items: [{ src: "card-c1", in: 0, len: 60, rec: 60 }],
    });

    // Cutaway on V2 over 2..4 s wipes overlapping V2 B-roll and keeps non-overlapping B-roll
    const withCutaway = placeCards(tl, [cardClip("card-c2", { from: 2, to: 4 }, 30, { mode: "cutaway" })]);
    expect(withCutaway.notes).toEqual([]);
    expect(withCutaway.timeline.tracks.V2.items).toEqual([
      { src: "card-c2", in: 0, len: 60, rec: 60 },
      { src: "B", in: 180, len: 30, rec: 210 },
    ]);

    // Explicit overlay on V2 overlapping B-roll is rejected (never stacks two items on the same track)
    const overlayOnV2Blocked = placeCards(tl, [cardClip("card-c3", { from: 2, to: 4 }, 30, { mode: "overlay", track: "V2" })]);
    expect(overlayOnV2Blocked.notes).toEqual(["no room for “card-c3” in this cut"]);
    expect(overlayOnV2Blocked.timeline.tracks.V2.items).toEqual(tl.tracks.V2.items);

    // Explicit overlay on V2 in a free gap (5..6.5 s, between B-roll 1..5 s and 7..8 s) succeeds non-destructively
    const overlayOnV2Free = placeCards(tl, [cardClip("card-c3", { from: 5, to: 6.5 }, 30, { mode: "overlay", track: "V2" })]);
    expect(overlayOnV2Free.notes).toEqual([]);
    expect(overlayOnV2Free.timeline.tracks.V2.items).toEqual([
      { src: "B", in: 0, len: 120, rec: 30 },
      { src: "card-c3", in: 0, len: 45, rec: 150 },
      { src: "B", in: 180, len: 30, rec: 210 },
    ]);
  });

  it("allows simultaneous overlays on V3 and V4, rejects same-track card and non-card overlaps, strips stale cards from V2..V9, and sorts per track", () => {
    const tl = cut([{ rec: 0, in: 0, len: 300 }], 30);
    tl.sources["card-old"] = { versionId: "card-old", name: "Old", fps: 30, tc: 0, dur: 60, w: 1080, h: 1920, file: "cards/v1/old.webm", alpha: true };
    tl.sources.G = { versionId: "G", name: "Graphic", fps: 30, tc: 0, dur: 300, w: 1080, h: 1920 };
    tl.tracks.V3 = { name: defaultTrackName("V3"), items: [{ src: "card-old", in: 0, len: 60, rec: 0 }, { src: "G", in: 0, len: 30, rec: 240 }] };
    tl.tracks.V4 = { name: defaultTrackName("V4"), items: [{ src: "card-old", in: 0, len: 60, rec: 30 }] };

    const laid = placeCards(tl, [
      cardClip("card-c2", { from: 5, to: 7 }, 30, { mode: "overlay", track: "V3" }),
      cardClip("card-c1", { from: 1, to: 3 }, 30, { mode: "overlay", track: "V3" }),
      cardClip("card-c3", { from: 1, to: 3 }, 30, { mode: "overlay", track: "V4" }), // simultaneous with c1 on V4: allowed
      cardClip("card-c4", { from: 2, to: 4 }, 30, { mode: "overlay", track: "V3" }), // overlaps c1 on V3: rejected
      cardClip("card-c5", { from: 7.5, to: 9.5 }, 30, { mode: "overlay", track: "V3" }), // overlaps non-card G (8..9s) on V3: rejected
      cardClip("card-c6", { from: 7.5, to: 9.5 }, 30, { mode: "cutaway", track: "V3" }), // cutaway on V3 overlapping G: also rejected
    ]);

    expect(laid.notes).toEqual([
      "no room for “card-c4” in this cut",
      "no room for “card-c5” in this cut",
      "no room for “card-c6” in this cut",
    ]);
    // Previous own cards stripped from both V3 and V4; non-card G kept on V3; items sorted by rec
    expect(laid.timeline.sources["card-old"]).toBeUndefined();
    expect(laid.timeline.tracks.V3?.items).toEqual([
      { src: "card-c1", in: 0, len: 60, rec: 30 },
      { src: "card-c2", in: 0, len: 60, rec: 150 },
      { src: "G", in: 0, len: 30, rec: 240 },
    ]);
    expect(laid.timeline.tracks.V4?.items).toEqual([
      { src: "card-c3", in: 0, len: 60, rec: 30 },
    ]);
  });
});

describe("cardWindow with whole: true", () => {
  it("spans all split V1 items of a line up to the next marker, caps at 300 s, and floors at 1.2 s", () => {
    const tl = cut([
      { rec: 0, in: 0, len: 24 },        // L1: 0.8 s (< 1.2 s min)
      { rec: 24, in: 24, len: 150 },     // L2 part 1: 5 s
      { rec: 174, in: 174, len: 150 },   // L2 part 2: 5 s (split long segment -> 10 s total)
      { rec: 324, in: 324, len: 500 },   // L3 part 1: ~16.7 s
      { rec: 824, in: 824, len: 600 },   // L3 part 2: 20 s (36.7 s total -> full 1100 frames, under 300 s cap)
      { rec: 1424, in: 1424, len: 9600 }, // L4: 320 s -> capped at 300 s = 9000 frames
    ], 30);
    tl.markers = [
      { rec: 0, name: "L1", color: "BLUE", note: "" },
      { rec: 24, name: "L2", color: "BLUE", note: "" },
      { rec: 324, name: "L3", color: "BLUE", note: "" },
      { rec: 1424, name: "L4", color: "BLUE", note: "" },
    ];
    expect(cardWindow(tl, "L1", true)).toBeNull();
    expect(cardWindow(tl, "L2", true)).toEqual({ rec: 24, len: 300 });
    expect(cardWindow(tl, "L3", true)).toEqual({ rec: 324, len: 1100 });
    expect(cardWindow(tl, "L4", true)).toEqual({ rec: 1424, len: 9000 });
  });
});

describe("universal motion graphics placement (WS-11)", () => {
  it("places a 0.2 s text-free range overlay and rejects < 0.2 s, while preserving non-card visuals/... sources", () => {
    const tl = cut([{ rec: 0, in: 0, len: 300 }], 30);
    tl.sources["vis_abc"] = { versionId: "vis_abc", name: "Spectrum visual", file: "visuals/v1/vis_abc.webm", fps: 30, tc: 0, dur: 180, w: 1080, h: 1920, alpha: true };
    tl.tracks.V2.items = [{ src: "vis_abc", in: 0, len: 180, rec: 0 }];
    tl.sources["card-old"] = { versionId: "card-old", name: "Old card", file: "cards/v1/old.webm", fps: 30, tc: 0, dur: 60, w: 1080, h: 1920, alpha: true };
    tl.tracks.V3 = { name: defaultTrackName("V3"), items: [{ src: "card-old", in: 0, len: 60, rec: 0 }] };

    const laid = placeCards(tl, [
      cardClip("card-c1", { from: 1.0, to: 1.2 }, 30, { mode: "overlay", track: "V3" }),
      cardClip("card-c2", { from: 2.0, to: 2.1 }, 30, { mode: "overlay", track: "V3" }),
    ]);

    expect(laid.notes).toEqual(["no room for “card-c2” in this cut"]);
    // Non-card visuals/... source and V2 item preserved untouched
    expect(laid.timeline.sources["vis_abc"]).toMatchObject({ file: "visuals/v1/vis_abc.webm", alpha: true });
    expect(laid.timeline.tracks.V2.items).toEqual([{ src: "vis_abc", in: 0, len: 180, rec: 0 }]);
    // Previous card stripped, new 0.2s (6 frames) card placed on V3
    expect(laid.timeline.sources["card-old"]).toBeUndefined();
    expect(laid.timeline.sources["card-c1"]).toMatchObject({ file: "cards/v1/card-c1.webm", alpha: true });
    expect(laid.timeline.tracks.V3?.items).toEqual([{ src: "card-c1", in: 0, len: 6, rec: 30 }]);
  });
});
