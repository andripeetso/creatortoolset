import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { importTimeline, TimelineError } from "../contracts/timeline-import";

// The AI Editor's hand-over packages (OTIO, FCP 7 XML, FCPXML and one EDL per video track, written from a draft)
// read back through Review's parser. The fixtures are sample exports of one draft. What Review must see, from the draft:
//   V1 TALENT      talk.mp4 0+100, talk.mp4 100+100
//   V2 B-ROLL      bro.mov 100+50
//   V3 MOTION GFX  card.mov 20+30, g_%05d.png 60+3 (an image sequence: a missing reference in the adapters)
//   V4 CAPTIONS    L01.mov 0+50, disabled (the track is off)
//   A1 VO          talk.mp4 0+100 (gain +2 dB, linked to V1's first clip)
// Review draws V tracks top down and lists them before A tracks (V4 V3 V2 V1 A1).
const FIX = path.resolve(import.meta.dirname, "fixtures/handover");
const read = (rel: string) => readFileSync(path.join(FIX, rel), "utf8");

type Shape = [string, [number, number, string, "on" | "off"][]][];
const shape = (v: ReturnType<typeof importTimeline>): Shape =>
  v.tracks.map((t) => [
    t.id,
    t.items.map((i) => [i.rec, i.len, i.label, /disabled/.test(i.detail ?? "") ? "off" : "on"]),
  ]);


// The source-in each format's first V1 clip (talk.mp4 at in 10) must read back as, from its own detail text.

describe("hand-over packages through Review's timeline import", () => {

  it("EDL: one file per video track; each reads back as its own V1 with the cut", () => {
    const edl = (n: string) => importTimeline(`${n}.edl`, read(`edl/Tiny_V1A_D1.${n}.edl`), 25);
    expect(shape(edl("V1"))).toEqual([["V1", [[0, 100, "talk.mp4", "on"], [100, 100, "talk.mp4", "on"]]]]);
    expect(shape(edl("V2"))).toEqual([["V1", [[100, 50, "bro.mov", "on"]]]]);
    expect(shape(edl("V3"))).toEqual([["V1", [[20, 30, "card.mov", "on"], [60, 3, "g_%05d.png", "on"]]]]);
  });

  it("refuses a file that isn't one of the hand-over formats", () => {
    expect(() => importTimeline("notes.txt", "hello")).toThrow(TimelineError);
  });
});

// The packages name their files relative to the package (media/talk.mp4): no file to play, but where each clip starts in
// it and its media room are there, the same in every format (talk.mp4 at in 10 of 500 frames, 100 long).
it("hand-over packages: the talent clip's place in its file, in every format", () => {
  for (const [name, rel] of [["Tiny_V1A_D1.otio", "otio-resolve"], ["Tiny_V1A_D1.xml", "fcp7-premiere"], ["Tiny_V1A_D1.fcpxml", "fcpx-final-cut"]]) {
    const v = importTimeline(name, read(`${rel}/${name}`));
    const first = (id: string) => v.tracks.find((t) => t.id === id)!.items[0];
    expect(first("V1"), name).toMatchObject({ ins: 0.4, before: 10, after: 390 });
    expect(first("V1").src, name).toBeUndefined();
    expect(first("A1").ins, name).toBe(0.4);
  }
});
