import { describe, expect, it } from "vitest";
import type { Timeline } from "../../../contracts/editor";
import { emptyTracks } from "../timeline";
import { anchorOf, cardWindow, placeAt, placeCards, type CardClip } from "./place";

/** A 30 fps cut of shots of one 30 fps take: each `in` is where the shot starts in the take. */
const cut = (shots: { rec: number; in: number; len?: number }[], fps = 30, sfps = fps): Timeline => {
  const t: Timeline = {
    name: "t", fps, width: 1080, height: 1920, markers: [], tracks: emptyTracks(),
    sources: { A: { versionId: "A", name: "Take", fps: sfps, tc: 0, dur: 3000, w: 1080, h: 1920 } },
  };
  for (const s of shots) t.tracks.V1.items.push({ src: "A", in: s.in, len: s.len ?? 30, rec: s.rec });
  return t;
};

const cardClip = (key: string, at: { from: number; to: number }, fps = 30): CardClip => ({
  key,
  text: key,
  line: null,
  at,
  source: { versionId: key, name: key, fps, tc: 0, dur: Math.round((at.to - at.from) * fps), w: 1080, h: 1920, file: `cards/v1/${key}.mp4` },
});

describe("a card asked for over seconds", () => {
  it("stays on the footage it started on when a shot before it goes", () => {
    const anchor = anchorOf(cut([{ rec: 0, in: 0 }, { rec: 30, in: 300, len: 60 }]), 1.5); // frame 45: 15 frames into the take's frame 300
    // the first shot is gone: the second moves up to frame 0
    expect(placeAt(cut([{ rec: 0, in: 300, len: 60 }]), { from: 1.5, to: 2.5 }, anchor)).toEqual({ from: 0.5, to: 1.5 });
  });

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

  it("mixed 24 fps clip on 30 fps and 60 fps timelines self-anchors without off-by-one (including last frame 59)", () => {
    // 24 fps clip on 60 fps timeline: frame 59 of 60
    const tl60 = cut([{ rec: 0, in: 0, len: 60 }], 60, 24);
    const anchor59 = anchorOf(tl60, 59 / 60);
    expect(anchor59).toEqual({ src: "A", in: 23 }); // < 24, never lands on 24
    // self-anchor on unchanged timeline keeps at unchanged
    const at59 = { from: 59 / 60, to: 2.5 };
    expect(placeAt(tl60, at59, anchor59)).toEqual(at59);
    // and when the shot moves later on the timeline, anchor still finds the shot
    const moved60 = cut([{ rec: 0, in: 500, len: 120 }, { rec: 120, in: 0, len: 60 }, { rec: 180, in: 700, len: 120 }], 60, 24);
    const shifted60 = placeAt(moved60, at59, anchor59);
    expect(shifted60.from).toBeCloseTo((120 + 58) / 60, 5);

    // 24 fps clip on 30 fps timeline: frame 29 of 30
    const tl30 = cut([{ rec: 0, in: 0, len: 30 }], 30, 24);
    const anchor29 = anchorOf(tl30, 29 / 30);
    expect(anchor29).toEqual({ src: "A", in: 23 });
    const at29 = { from: 29 / 30, to: 2.5 };
    expect(placeAt(tl30, at29, anchor29)).toEqual(at29);
  });

  it("head-trim on anchor shot snaps start to i.rec with remaining duration clamped to cutEnd", () => {
    const before = cut([{ rec: 0, in: 0, len: 300 }], 30); // 10 s
    const at = { from: 1.0, to: 5.0 }; // source frames 30..150
    const anchor = anchorOf(before, at.from);
    expect(anchor).toEqual({ src: "A", in: 30 });
    // head trimmed by 2 s (60 frames): shot now starts at source frame 60, 8 s long
    const afterHeadTrim = cut([{ rec: 0, in: 60, len: 240 }], 30);
    expect(placeAt(afterHeadTrim, at, anchor)).toEqual({ from: 0, to: 3.0 });
    // head trimmed + short tail (only 2 s left total): clamped to cutEnd (2.0 s)
    const afterBothTrims = cut([{ rec: 0, in: 60, len: 60 }], 30);
    expect(placeAt(afterBothTrims, at, anchor)).toEqual({ from: 0, to: 2.0 });
  });

  it("tail-trim clamping caps shifted card to cutEnd instead of overrunning", () => {
    const before = cut([{ rec: 0, in: 0, len: 60 }, { rec: 60, in: 300, len: 120 }], 30); // 6 s total
    const at = { from: 3.0, to: 6.0 };
    const anchor = anchorOf(before, at.from); // in: 330
    // shot 1 deleted, shot 2 trimmed to 3 s (90 frames): card shifts to 1.0..4.0 -> clamped to 1.0..3.0
    const after = cut([{ rec: 0, in: 300, len: 90 }], 30);
    expect(placeAt(after, at, anchor)).toEqual({ from: 1.0, to: 3.0 });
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

describe("cardWindow with whole: true", () => {
  it("spans all split V1 items of a line up to the next marker, caps at 30 s, and floors at 1.2 s", () => {
    const tl = cut([
      { rec: 0, in: 0, len: 24 },       // L1: 0.8 s (< 1.2 s min)
      { rec: 24, in: 24, len: 150 },    // L2 part 1: 5 s
      { rec: 174, in: 174, len: 150 },  // L2 part 2: 5 s (split long segment -> 10 s total)
      { rec: 324, in: 324, len: 500 },  // L3 part 1: ~16.7 s
      { rec: 824, in: 824, len: 600 },  // L3 part 2: 20 s (36.7 s total -> capped at 30 s = 900 frames)
    ], 30);
    tl.markers = [
      { rec: 0, name: "L1", color: "BLUE", note: "" },
      { rec: 24, name: "L2", color: "BLUE", note: "" },
      { rec: 324, name: "L3", color: "BLUE", note: "" },
    ];
    expect(cardWindow(tl, "L1", true)).toBeNull();
    expect(cardWindow(tl, "L2", true)).toEqual({ rec: 24, len: 300 });
    expect(cardWindow(tl, "L3", true)).toEqual({ rec: 324, len: 900 });
  });
});
