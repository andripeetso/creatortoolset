import { describe, expect, it } from "vitest";
import type { Item, Timeline } from "../../contracts/editor";
import {
  blocksInRange,
  decodeLoudnessBlocks,
  decodeSoundMap,
  formatAudioClipTag,
  gatedLufs,
  summarizeTimelineSound,
} from "./audio-view";
import type { SourceSound } from "./sound";

/** Encodes `count` constant BS.1770 400 ms block energies at `lufs` as base64 float32 (matching SourceSound.blocks). */
function encodeConstantLufs(lufs: number, count = 40): string {
  const energy = 10 ** ((lufs + 0.691) / 10);
  const arr = new Float32Array(count);
  arr.fill(energy);
  return Buffer.from(arr.buffer).toString("base64");
}

function makeTimeline(tracks: Timeline["tracks"], sources: Timeline["sources"]): Timeline {
  return {
    name: "Audio View Test",
    fps: 30,
    width: 1920,
    height: 1080,
    sources,
    tracks,
    markers: [],
  };
}

describe("audio-view: BS.1770 decoding, per-clip LUFS tags, and mix balance summary", () => {
  it("decodes float32 loudness blocks, slices by played range, and computes exact gated LUFS", () => {
    const b64 = encodeConstantLufs(-24.5, 50);
    const decoded = decodeLoudnessBlocks(b64);
    expect(decoded.length).toBe(50);
    expect(gatedLufs(decoded)).toBeCloseTo(-24.5, 1);

    const sub = blocksInRange(decoded, 1.0, 2.0);
    expect(sub.length).toBe(17); // [1.0..2.6] at 10 blocks/s
    expect(gatedLufs(sub)).toBeCloseTo(-24.5, 1);

    // Silence blocks below -70 LUFS gate return -Infinity
    expect(gatedLufs([0, 0, 0])).toBe(-Infinity);
  });

  it("formats per-clip gain, ducking range, and measured playing LUFS accurately", () => {
    const tl = makeTimeline(
      {
        V1: { name: "V1", items: [] },
        V2: { name: "V2", items: [] },
        A1: { name: "Voice", items: [{ src: "voice", in: 0, len: 90, rec: 0, gainDb: 12 }] },
        A2: {
          name: "Music",
          items: [
            {
              src: "song",
              in: 0,
              len: 90,
              rec: 0,
              gainDb: -10,
              keys: {
                gain_db: [
                  [0, -10, "linear"],
                  [15, -22, "linear"],
                  [75, -22, "linear"],
                  [90, -10, "linear"],
                ],
              },
            } as Item,
          ],
        },
        A3: { name: "SFX", items: [{ src: "pop", in: 0, len: 6, rec: 30, gainDb: -8 }] },
      },
      {
        voice: { versionId: "voice", name: "voice.wav", fps: 30, tc: 0, dur: 90, w: 0, h: 0 },
        song: { versionId: "song", name: "song.mp3", fps: 30, tc: 0, dur: 90, w: 0, h: 0 },
        pop: { versionId: "pop", name: "pop.wav", fps: 30, tc: 0, dur: 6, w: 0, h: 0 },
      },
    );
    const sound: Record<string, SourceSound> = {
      voice: { blocks: encodeConstantLufs(-32, 40) },
      song: { blocks: encodeConstantLufs(-9, 40) },
      pop: { blocks: "", shortLufs: -12 },
    };
    const decoded = decodeSoundMap(sound);

    expect(formatAudioClipTag(tl, tl.tracks.A1.items[0]!, decoded, sound)).toBe("[gain +12 dB, src -32.0 → plays -20.0 LUFS]");
    expect(formatAudioClipTag(tl, tl.tracks.A2.items[0]!, decoded, sound)).toBe("[gain -22..-10 dB ducked, src -9.0 → plays -31.0..-19.0 LUFS]");
    expect(formatAudioClipTag(tl, tl.tracks.A3.items[0]!, decoded, sound)).toBe("[gain -8 dB, src -12.0 → plays -20.0 LUFS]");
  });

  it("flags a balance warning when an overlapping track (e.g. loud music on A3) sits too close to or louder than voice", () => {
    const tl = makeTimeline(
      {
        V1: { name: "V1", items: [{ src: "screen", in: 0, len: 120, rec: 0 }] },
        V2: { name: "V2", items: [] },
        A1: { name: "Voice", items: [{ src: "voice", in: 0, len: 120, rec: 0, gainDb: 12 }] },
        A2: { name: "Game", items: [{ src: "screen", in: 0, len: 120, rec: 0, gainDb: -18 }] },
        A3: { name: "Sound", items: [{ src: "song", in: 0, len: 120, rec: 0, gainDb: -10 }] },
      },
      {
        screen: { versionId: "screen", name: "screen.mov", fps: 30, tc: 0, dur: 120, w: 1920, h: 1080 },
        voice: { versionId: "voice", name: "voice.wav", fps: 30, tc: 0, dur: 120, w: 0, h: 0 },
        song: { versionId: "song", name: "song.mp3", fps: 30, tc: 0, dur: 120, w: 0, h: 0 },
      },
    );
    const sound: Record<string, SourceSound> = {
      voice: { blocks: encodeConstantLufs(-32, 50) }, // plays -20 LUFS -> render voice bus +4 dB -> -16.0 LUFS
      screen: { blocks: encodeConstantLufs(-16, 50) }, // plays -34 LUFS -> 18 LU under voice (clean)
      song: { blocks: encodeConstantLufs(-9, 50) }, // plays -19 LUFS -> only 3 LU under voice (TOO LOUD!)
    };
    const decoded = decodeSoundMap(sound);
    const lines = summarizeTimelineSound(tl, sound, decoded);
    const joined = lines.join("\n");

    expect(joined).toContain('A1 ("Voice"): raw -32.0 LUFS, clips -20.0 LUFS → render voice bus +4 dB → -16.0 LUFS');
    expect(joined).toContain('A2 ("Game"): plays -34.0 LUFS (18.0 LU under voice)');
    expect(joined).toContain('A3 ("Sound"): plays -19.0 LUFS (3.0 LU under voice)');
    expect(joined).toContain('Balance warning: A3 ("Sound") plays at -19.0 LUFS over speech while A1 voice renders at -16.0 LUFS');
    expect(joined).not.toContain('Balance warning: A2');
  });

  it("reports no balance warning when music is properly ducked under voice and surfaces measuring status cleanly", () => {
    const tl = makeTimeline(
      {
        V1: { name: "V1", items: [] },
        V2: { name: "V2", items: [] },
        A1: { name: "Voice", items: [{ src: "voice", in: 0, len: 120, rec: 0 }] },
        A2: {
          name: "Music",
          items: [
            {
              src: "song",
              in: 0,
              len: 120,
              rec: 0,
              gainDb: -15,
              keys: {
                gain_db: [
                  [0, -23, "linear"],
                  [90, -23, "linear"],
                  [120, -15, "linear"],
                ],
              },
            } as Item,
          ],
        },
        A3: { name: "SFX", items: [{ src: "pending", in: 0, len: 30, rec: 0, gainDb: -12 }] },
      },
      {
        voice: { versionId: "voice", name: "voice.wav", fps: 30, tc: 0, dur: 120, w: 0, h: 0 },
        song: { versionId: "song", name: "song.mp3", fps: 30, tc: 0, dur: 120, w: 0, h: 0 },
        pending: { versionId: "pending", name: "sfx.wav", fps: 30, tc: 0, dur: 30, w: 0, h: 0 },
      },
    );
    const sound: Record<string, SourceSound> = {
      voice: { blocks: encodeConstantLufs(-16, 50) },
      song: { blocks: encodeConstantLufs(-9, 50) }, // -32 LUFS ducked / -24 LUFS open -> 16 LU under voice
      pending: { line: "Measuring the sound" },
    };
    const decoded = decodeSoundMap(sound);

    expect(formatAudioClipTag(tl, tl.tracks.A3.items[0]!, decoded, sound)).toBe("[gain -12 dB, measuring…]");
    const lines = summarizeTimelineSound(tl, sound, decoded);
    const joined = lines.join("\n");
    expect(joined).toContain('A2 ("Music"): plays -32.0 LUFS ducked / -24.0 LUFS open (16.0 LU under voice)');
    expect(joined).not.toContain("Balance warning");
    expect(joined).toContain("Some audio sources are being measured right now");
  });
});
