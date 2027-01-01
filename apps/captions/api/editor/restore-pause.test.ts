import { expect, it } from "vitest";
import type { NleTimeline } from "../../src/lib/nle/model";
import { restorePause } from "./restore-pause";

function cut(): NleTimeline {
  const items = [0, 60, 120].map((start, n) => ({ src: "take", rec: 25 * n, len: 25, in: start, link: String(n) }));
  return {
    timeline: { fps: 25 },
    sources: { take: { fps: 30, dur: 150 } },
    tracks: {
      V1: { items }, A1: { items: structuredClone(items) },
      V2: { items: [{ src: "take", rec: 50, in: 5, len: 10 }] },
    },
    markers: [{ frame: 50, name: "Landing" }],
  };
}

it("restores two gaps by source frame, keeping links, overlays and markers in sync", () => {
  const first = restorePause(cut(), { src: "take", next_in: 60 })!;
  expect(first.markers?.[0].frame).toBe(75);
  const both = restorePause(first, { src: "take", prev_out: 90, next_in: 120 })!;
  for (const track of ["V1", "A1"]) {
    expect(both.tracks[track].items.map(i => [i.rec, i.len])).toEqual([[0, 50], [50, 50], [100, 25]]);
  }
  expect(both.tracks.V2.items[0].rec).toBe(100);
  expect(both.markers?.[0].frame).toBe(100);
  expect(restorePause(both, { src: "take", next_in: 120 })).toBeNull();
});

it("keeps a changed left trim unless the caller asks to restore the current gap", () => {
  const tl = cut();
  for (const track of ["V1", "A1"]) {
    tl.tracks[track].items[0].len = 15;
    for (const item of tl.tracks[track].items.slice(1)) item.rec -= 10;
  }
  expect(restorePause(tl, { src: "take", prev_out: 30, next_in: 60 })).toBeNull();
  expect(restorePause(tl, { src: "take", next_in: 60 })?.tracks.V1.items[0].len).toBe(50);
});

it("restores matching unlinked audio without relinking and identifies ambiguous or locked audio", () => {
  const tl = cut();
  for (const track of ["V1", "A1"]) for (const item of tl.tracks[track].items) delete item.link;
  const restore = (onConflict?: (message: string) => void) => restorePause(tl, { src: "take", prev_out: 30, next_in: 60 }, onConflict);
  const out = restore()!;
  expect(out.tracks.A1.items).toEqual(out.tracks.V1.items);
  expect(out.tracks.A1.items[0].link).toBeUndefined();
  tl.tracks.A1.locked = true;
  expect(restore()).toBeNull();
  tl.tracks.A1.locked = false;
  tl.tracks.A1.items[0].in = 3;
  let message = "";
  expect(restore(m => { message = m; })).toBeNull();
  expect(message).toContain("A1");
  expect(tl.tracks.V1.items[0].len).toBe(25);
});

it("leaves a locked linked clip and a stale join untouched", () => {
  const tl = cut();
  expect(restorePause(tl, { src: "take", next_in: 60, rec: 50 })).toBeNull();
  tl.tracks.A1.locked = true;
  expect(restorePause(tl, { src: "take", next_in: 60 })).toBeNull();
  expect(tl.tracks.V1.items[0].len).toBe(25);
});
