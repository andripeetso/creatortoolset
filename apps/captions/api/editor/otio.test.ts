import { describe, expect, it } from "vitest";
import type { Timeline } from "../../contracts/editor";
import { emptyTracks } from "./timeline";
import { otioText, toOtio } from "./otio";

interface OtioRationalTime {
  OTIO_SCHEMA: "RationalTime.1";
  rate: number;
  value: number;
}

interface OtioTransition {
  OTIO_SCHEMA: "Transition.1";
  metadata: Record<string, unknown>;
  name: string;
  transition_type: string;
  in_offset: OtioRationalTime;
  out_offset: OtioRationalTime;
}

interface OtioTrack {
  OTIO_SCHEMA: "Track.1";
  name: string;
  kind: "Video" | "Audio";
  children: Array<{ OTIO_SCHEMA: string } & Record<string, unknown>>;
}

interface OtioTimeline {
  OTIO_SCHEMA: "Timeline.1";
  tracks: { children: OtioTrack[] };
}

function assertValidTransition1(t: OtioTransition, expectedRate: number) {
  expect(Object.keys(t)).toEqual(["OTIO_SCHEMA", "metadata", "name", "transition_type", "in_offset", "out_offset"]);
  expect(t.OTIO_SCHEMA).toBe("Transition.1");
  expect(t.metadata).toEqual({});
  expect(t.name).toBe("Cross Dissolve");
  expect(t.transition_type).toBe("SMPTE_Dissolve");

  for (const offset of [t.in_offset, t.out_offset]) {
    expect(Object.keys(offset)).toEqual(["OTIO_SCHEMA", "rate", "value"]);
    expect(offset.OTIO_SCHEMA).toBe("RationalTime.1");
    expect(offset.rate).toBe(expectedRate);
    expect(Number.isFinite(offset.value)).toBe(true);
    expect(offset.value).toBeGreaterThanOrEqual(0);
  }
}

function makeTimeline(fps: number, items: Timeline["tracks"]["V1"]["items"]): Timeline {
  const tl: Timeline = {
    name: "Tiny Acrobatics Dissolve",
    fps,
    width: 1080,
    height: 1920,
    sources: {
      camA: { versionId: "camA", name: "Take A", fps, tc: 0, dur: 600, w: 1920, h: 1080 },
      camB: { versionId: "camB", name: "Take B", fps, tc: 0, dur: 600, w: 1920, h: 1080 },
    },
    tracks: emptyTracks(),
    markers: [],
  };
  tl.tracks.V1.items.push(...items);
  return tl;
}

const files = { camA: "/footage/take-a.mov", camB: "/footage/take-b.mov" };

describe("OTIO Transition.1 schema conformance", () => {
  it("emits a golden OpenTimelineIO Transition.1 centred on the cut between two clips", () => {
    const tl = makeTimeline(25, [
      { src: "camA", in: 0, len: 50, rec: 0 },
      { src: "camB", in: 0, len: 50, rec: 50, enter: "dissolve" },
    ]);
    const doc = toOtio(tl, files) as OtioTimeline;
    const v1 = doc.tracks.children.find((t) => t.kind === "Video")!;
    expect(v1.children.map((c) => c.OTIO_SCHEMA)).toEqual(["Clip.2", "Transition.1", "Clip.2"]);

    const tr = v1.children[1] as unknown as OtioTransition;
    assertValidTransition1(tr, 25);
    expect(tr).toEqual({
      OTIO_SCHEMA: "Transition.1",
      metadata: {},
      name: "Cross Dissolve",
      transition_type: "SMPTE_Dissolve",
      in_offset: { OTIO_SCHEMA: "RationalTime.1", rate: 25, value: 4 },
      out_offset: { OTIO_SCHEMA: "RationalTime.1", rate: 25, value: 4 },
    });

    // Resolve-compatible decimal serialization in otioText
    const text = otioText(doc);
    expect(JSON.parse(text)).toEqual(doc);
    expect(text).toContain(
      [
        '            "OTIO_SCHEMA": "Transition.1",',
        '            "metadata": {},',
        '            "name": "Cross Dissolve",',
        '            "transition_type": "SMPTE_Dissolve",',
        '            "in_offset": {',
        '              "OTIO_SCHEMA": "RationalTime.1",',
        '              "rate": 25.0,',
        '              "value": 4.0',
        "            },",
        '            "out_offset": {',
        '              "OTIO_SCHEMA": "RationalTime.1",',
        '              "rate": 25.0,',
        '              "value": 4.0',
        "            }",
      ].join("\n"),
    );
  });

  it("sets in_offset to 0 on a timeline-opening dissolve fade-in and preserves matching NTSC rate", () => {
    const tl = makeTimeline(29.97, [{ src: "camA", in: 0, len: 60, rec: 0, enter: "dissolve" }]);
    const doc = toOtio(tl, files) as OtioTimeline;
    const v1 = doc.tracks.children.find((t) => t.kind === "Video")!;
    expect(v1.children.map((c) => c.OTIO_SCHEMA)).toEqual(["Transition.1", "Clip.2"]);

    const tr = v1.children[0] as unknown as OtioTransition;
    assertValidTransition1(tr, 29.97);
    expect(tr.in_offset.value).toBe(0);
    expect(tr.out_offset.value).toBe(9);
  });

  it("clamps Transition.1 offsets to adjacent clip durations so short clips never emit invalid offsets", () => {
    const tl = makeTimeline(30, [
      { src: "camA", in: 0, len: 2, rec: 0 },
      { src: "camB", in: 0, len: 1, rec: 2, enter: "dissolve" },
    ]);
    const doc = toOtio(tl, files) as OtioTimeline;
    const v1 = doc.tracks.children.find((t) => t.kind === "Video")!;
    const tr = v1.children[1] as unknown as OtioTransition;
    assertValidTransition1(tr, 30);
    expect(tr.in_offset.value).toBeLessThanOrEqual(2);
    expect(tr.out_offset.value).toBeLessThanOrEqual(1);
    expect(tr.in_offset.value + tr.out_offset.value).toBeGreaterThan(0);
  });

  it("never emits Transition.1 on audio tracks", () => {
    const tl = makeTimeline(25, [{ src: "camA", in: 0, len: 50, rec: 0 }]);
    tl.tracks.A1.items.push({ src: "camA", in: 0, len: 50, rec: 0, enter: "dissolve" });
    const doc = toOtio(tl, files) as OtioTimeline;
    const a1 = doc.tracks.children.find((t) => t.kind === "Audio")!;
    expect(a1.children.map((c) => c.OTIO_SCHEMA)).toEqual(["Clip.2"]);
  });
});
