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

  it("clamps Transition.1 offsets to adjacent clip durations and prevents back-to-back dissolves from overlapping on short clips", () => {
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

    // Three clips with back-to-back dissolves where middle clip len=6 < 2 * half (half=5 at 30fps):
    // tr1 consumes out_offset=5 from middle clip, leaving at most 1 frame for tr2.in_offset
    const chainTl = makeTimeline(30, [
      { src: "camA", in: 0, len: 30, rec: 0 },
      { src: "camB", in: 0, len: 6, rec: 30, enter: "dissolve" },
      { src: "camA", in: 30, len: 30, rec: 36, enter: "dissolve" },
    ]);
    const chainDoc = toOtio(chainTl, files) as OtioTimeline;
    const chainV1 = chainDoc.tracks.children.find((t) => t.kind === "Video")!;
    expect(chainV1.children.map((c) => c.OTIO_SCHEMA)).toEqual([
      "Clip.2",
      "Transition.1",
      "Clip.2",
      "Transition.1",
      "Clip.2",
    ]);
    const tr1 = chainV1.children[1] as unknown as OtioTransition;
    const tr2 = chainV1.children[3] as unknown as OtioTransition;
    assertValidTransition1(tr1, 30);
    assertValidTransition1(tr2, 30);
    expect(tr1.out_offset.value + tr2.in_offset.value).toBeLessThanOrEqual(6);
  });

  it("never emits Transition.1 on audio tracks", () => {
    const tl = makeTimeline(25, [{ src: "camA", in: 0, len: 50, rec: 0 }]);
    tl.tracks.A1.items.push({ src: "camA", in: 0, len: 50, rec: 0, enter: "dissolve" });
    const doc = toOtio(tl, files) as OtioTimeline;
    const a1 = doc.tracks.children.find((t) => t.kind === "Audio")!;
    expect(a1.children.map((c) => c.OTIO_SCHEMA)).toEqual(["Clip.2"]);
  });

  it("emits real source audio channel counts (mono, multi-channel) and defaults to stereo when omitted", async () => {
    const { parseProbe } = await import("../library/media/probe");
    const { sourceOf } = await import("./timeline");

    const monoProbe = parseProbe({
      format: { duration: "10.0", format_name: "mov" },
      streams: [
        { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "25/1" },
        { codec_type: "audio", codec_name: "aac", channels: 1 },
      ],
    });
    expect(monoProbe.channels).toBe(1);
    const monoSrc = sourceOf("camMono", "Tiny Acrobatics Lav", monoProbe);
    expect(monoSrc.channels).toBe(1);

    const quadProbe = parseProbe({
      format: { duration: "10.0", format_name: "wav" },
      streams: [{ codec_type: "audio", codec_name: "pcm_s24le", channels: 4 }],
    });
    expect(quadProbe.channels).toBe(4);
    expect(sourceOf("recQuad", "Tiny Acrobatics Recorder", quadProbe).channels).toBe(4);

    // Mono audio track -> 1 channel clip and "Audio Type": "Mono"
    const monoTl = makeTimeline(25, [{ src: "camA", in: 0, len: 50, rec: 0 }]);
    monoTl.sources.camA!.channels = 1;
    monoTl.tracks.A1.items.push({ src: "camA", in: 0, len: 50, rec: 0 });
    const monoDoc = toOtio(monoTl, files) as OtioTimeline;
    const monoTrack = monoDoc.tracks.children.find((t) => t.kind === "Audio")! as OtioTrack & { metadata: { Resolve_OTIO: Record<string, unknown> } };
    expect(monoTrack.metadata.Resolve_OTIO["Audio Type"]).toBe("Mono");
    const monoClip = monoTrack.children[0] as unknown as { metadata: { Resolve_OTIO: { Channels: unknown[] } } };
    expect(monoClip.metadata.Resolve_OTIO.Channels).toEqual([{ "Source Track ID": 0, "Source Channel ID": 0 }]);

    // 4-channel audio source -> 4 channel mappings and non-Mono ("Stereo") track fallback
    const quadTl = makeTimeline(25, [{ src: "camA", in: 0, len: 50, rec: 0 }]);
    quadTl.sources.camA!.channels = 4;
    quadTl.tracks.A1.items.push({ src: "camA", in: 0, len: 50, rec: 0 });
    const quadDoc = toOtio(quadTl, files) as OtioTimeline;
    const quadTrack = quadDoc.tracks.children.find((t) => t.kind === "Audio")! as OtioTrack & { metadata: { Resolve_OTIO: Record<string, unknown> } };
    expect(quadTrack.metadata.Resolve_OTIO["Audio Type"]).toBe("Stereo");
    const quadClip = quadTrack.children[0] as unknown as { metadata: { Resolve_OTIO: { Channels: unknown[] } } };
    expect(quadClip.metadata.Resolve_OTIO.Channels).toEqual([
      { "Source Track ID": 0, "Source Channel ID": 0 },
      { "Source Track ID": 0, "Source Channel ID": 1 },
      { "Source Track ID": 0, "Source Channel ID": 2 },
      { "Source Track ID": 0, "Source Channel ID": 3 },
    ]);

    // Omitted channels -> defaults to stereo [0, 1]
    const defTl = makeTimeline(25, [{ src: "camA", in: 0, len: 50, rec: 0 }]);
    defTl.tracks.A1.items.push({ src: "camA", in: 0, len: 50, rec: 0 });
    const defDoc = toOtio(defTl, files) as OtioTimeline;
    const defTrack = defDoc.tracks.children.find((t) => t.kind === "Audio")! as OtioTrack & { metadata: { Resolve_OTIO: Record<string, unknown> } };
    expect(defTrack.metadata.Resolve_OTIO["Audio Type"]).toBe("Stereo");
    const defClip = defTrack.children[0] as unknown as { metadata: { Resolve_OTIO: { Channels: unknown[] } } };
    expect(defClip.metadata.Resolve_OTIO.Channels).toEqual([
      { "Source Track ID": 0, "Source Channel ID": 0 },
      { "Source Track ID": 0, "Source Channel ID": 1 },
    ]);
  });
});
