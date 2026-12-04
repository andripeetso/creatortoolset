import { describe, expect, it } from "vitest";
import type { Timeline } from "../../../contracts/editor";
import { emptyTracks } from "../timeline";
import { anchorOf, placeAt } from "./place";

/** A 30 fps cut of 30-frame shots of one 30 fps take: each `in` is where the shot starts in the take. */
const cut = (shots: { rec: number; in: number }[]): Timeline => {
  const t: Timeline = {
    name: "t", fps: 30, width: 1080, height: 1920, markers: [], tracks: emptyTracks(),
    sources: { A: { versionId: "A", name: "Take", fps: 30, tc: 0, dur: 900, w: 1080, h: 1920 } },
  };
  for (const s of shots) t.tracks.V1.items.push({ src: "A", in: s.in, len: 30, rec: s.rec });
  return t;
};

describe("a card asked for over seconds", () => {
  it("stays on the footage it started on when a shot before it goes", () => {
    const anchor = anchorOf(cut([{ rec: 0, in: 0 }, { rec: 30, in: 300 }]), 1.5); // frame 45: 15 frames into the take's frame 300
    // the first shot is gone: the second moves up to frame 0
    expect(placeAt(cut([{ rec: 0, in: 300 }]), { from: 1.5, to: 2.5 }, anchor)).toEqual({ from: 0.5, to: 1.5 });
  });

  it("keeps its seconds when that footage is gone", () => {
    const anchor = anchorOf(cut([{ rec: 0, in: 0 }, { rec: 30, in: 300 }]), 1.5);
    expect(placeAt(cut([{ rec: 0, in: 0 }]), { from: 1.5, to: 2.5 }, anchor)).toEqual({ from: 1.5, to: 2.5 });
  });
});
