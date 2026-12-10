import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Item, Timeline } from "../../contracts/editor";
import type { SourceSound } from "./sound";

const tempRoot = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "ct-audio-view-"));
process.env.DATA_DIR = tempRoot;
const { keepLoud } = await import("./analyze");
const { libraryDb } = await import("../library/db");
const { sandboxMusicGainDb } = await import("./sandbox/runtime");
const {
  audioBalanceFindings,
  blocksInRange,
  decodeLoudnessBlocks,
  decodeSoundMap,
  enrichNleStateSound,
  fetchSoundMap,
  formatAudioClipTag,
  gatedLufs,
  readCachedSourceLufs,
  summarizeTimelineSound,
} = await import("./audio-view");
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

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

  it("does not warn on normal short SFX (-20 LUFS) or second speech tracks, warns when SFX exceeds voice, and computes windowed A1 bus gain across the full track", () => {
    const tl = makeTimeline(
      {
        V1: { name: "V1", items: [] },
        V2: { name: "V2", items: [] },
        A1: {
          name: "Host",
          items: [
            { src: "quietVoice", in: 0, len: 300, rec: 0 }, // 0..10s at -28 LUFS
            { src: "loudLaugh", in: 0, len: 60, rec: 300 }, // 10..12s at -18 LUFS
          ],
        },
        A2: { name: "Music", items: [] },
        A3: { name: "SFX", items: [{ src: "whoosh", in: 0, len: 15, rec: 30, gainDb: -8 }] }, // -20 LUFS (4 LU under -16 voice -> OK!)
        A4: { name: "Guest", items: [{ src: "guest", in: 0, len: 300, rec: 0 }] }, // speech track -> never flagged as music
        A5: { name: "LoudSFX", items: [{ src: "boom", in: 0, len: 15, rec: 60, gainDb: 0 }] }, // -12 LUFS (louder than voice -> warn!)
      },
      {
        quietVoice: { versionId: "quietVoice", name: "host.wav", fps: 30, tc: 0, dur: 300, w: 0, h: 0 },
        loudLaugh: { versionId: "loudLaugh", name: "laugh.wav", fps: 30, tc: 0, dur: 60, w: 0, h: 0 },
        whoosh: { versionId: "whoosh", name: "whoosh.wav", fps: 30, tc: 0, dur: 15, w: 0, h: 0, soundKind: "effect" },
        guest: { versionId: "guest", name: "guest.wav", fps: 30, tc: 0, dur: 300, w: 0, h: 0 },
        boom: { versionId: "boom", name: "boom.wav", fps: 30, tc: 0, dur: 15, w: 0, h: 0, soundKind: "effect" },
      },
    );
    const sound: Record<string, SourceSound> = {
      quietVoice: { blocks: encodeConstantLufs(-28, 120) },
      loudLaugh: { blocks: encodeConstantLufs(-18, 30) },
      whoosh: { blocks: "", shortLufs: -12 },
      guest: { blocks: encodeConstantLufs(-17, 120) },
      boom: { blocks: "", shortLufs: -12 },
    };
    const decoded = decodeSoundMap(sound);

    const full = summarizeTimelineSound(tl, sound, decoded).join("\n");
    expect(full).toContain('A4 ("Guest"): plays -17.0 LUFS (speech)');
    expect(full).not.toContain('Balance warning: A3');
    expect(full).not.toContain('Balance warning: A4');
    expect(full).toContain('Balance warning: A5 ("LoudSFX") SFX plays at -12.0 LUFS over speech');

    // Window [10..12s] only contains loudLaugh (-18 LUFS), but full A1 averages ~ -23.7 LUFS (+7.7 dB bus gain), NOT +2 dB
    const windowed = summarizeTimelineSound(tl, sound, decoded, { fromS: 10, toS: 12 }).join("\n");
    expect(windowed).toMatch(/render voice bus \+[6-9](\.\d)? dB/);

    // Flat keyframe + norm_db prints consistent effective gain before norm
    const flatKeyItem = { src: "whoosh", in: 0, len: 15, rec: 0, gainDb: 0, norm_db: -3, keys: { gain_db: [[0, -18, "linear"]] } } as unknown as Item;
    expect(formatAudioClipTag(tl, flatKeyItem, decoded, sound)).toBe("[gain -18 dB + norm -3 dB, src -12.0 → plays -33.0 LUFS]");
  });

  it("readCachedSourceLufs reads cached BS.1770 loudness files and falls back to SQLite probe activeRmsDbfs", async () => {
    const energy = 10 ** ((-11.5 + 0.691) / 10);
    await keepLoud("ver_song_cached", new Float32Array(20).fill(energy));

    const db = libraryDb();
    db.prepare("INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_t', 'ws_t', 'Test', 'local', '{}', 0)").run();
    db.prepare("INSERT OR IGNORE INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES ('ast_t', 'lib_t', 'audio', 'Pop', 'maker', 0, NULL)").run();
    db.prepare("INSERT OR REPLACE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, probe, created_by, created_at) VALUES ('ver_sfx_probe', 'ast_t', 1, 'k_sfx', 1, 'sha', 'ready', ?, 'maker', 0)").run(
      JSON.stringify({ duration: 0.3, activeRmsDbfs: -14.2 }),
    );

    const tl = makeTimeline(
      {
        V1: { name: "V1", items: [] },
        V2: { name: "V2", items: [] },
        A1: { name: "Voice", items: [] },
        A2: { name: "Music", items: [{ src: "ver_song_cached", in: 0, len: 60, rec: 0 }] },
        A3: { name: "SFX", items: [{ src: "ver_sfx_probe", in: 0, len: 9, rec: 0 }, { src: "ver_missing", in: 0, len: 9, rec: 15 }] },
      },
      {
        ver_song_cached: { versionId: "ver_song_cached", name: "song.mp3", fps: 30, tc: 0, dur: 60, w: 0, h: 0 },
        ver_sfx_probe: { versionId: "ver_sfx_probe", name: "pop.wav", fps: 30, tc: 0, dur: 9, w: 0, h: 0 },
        ver_missing: { versionId: "ver_missing", name: "unknown.wav", fps: 30, tc: 0, dur: 9, w: 0, h: 0 },
      },
    );

    const got = await readCachedSourceLufs(tl);
    expect(got.ver_song_cached).toBeCloseTo(-11.5, 1);
    expect(got.ver_sfx_probe).toBe(-14.2);
    expect(got.ver_missing).toBeUndefined();
  });

  it("fetchSoundMap polls only pending sources briefly, enrichNleStateSound attaches LUFS & balance warnings, and audioBalanceFindings flags buried voice", async () => {
    let calls = 0;
    const polled = await fetchSoundMap(
      async (ids) => {
        calls++;
        const out: Record<string, SourceSound> = {};
        for (const id of ids) {
          out[id] = id === "s_cold" && calls === 1 ? { line: "Measuring the sound" } : { blocks: encodeConstantLufs(-9, 20) };
        }
        return out;
      },
      ["s_warm", "s_cold"],
      1500,
    );
    expect(calls).toBe(2);
    expect(polled.s_cold?.blocks).toBeTruthy();

    // nle_state enrichment adds src_lufs, plays_lufs, and sound_mix warnings
    const stateResult: Record<string, unknown> = {
      tracks: {
        A1: { name: "Voice", clips: [{ ref: "A1:1", rec: 0, len: 10, src_key: "ver_v", gain_db: 0 }] },
        A3: { name: "Music", clips: [{ ref: "A3:1", rec: 0, len: 10, src_key: "ver_m", gain_db: -8 }] },
      },
    };
    const sound: Record<string, SourceSound> = {
      ver_v: { blocks: encodeConstantLufs(-18, 40) },
      ver_m: { blocks: encodeConstantLufs(-9, 40) }, // plays -17 LUFS -> 1 LU louder than A1!
    };
    enrichNleStateSound(stateResult, sound, decodeSoundMap(sound));
    const tracks = stateResult.tracks as Record<string, { clips: Record<string, unknown>[] }>;
    expect(tracks.A1!.clips[0]!.src_lufs).toBe(-18);
    expect(tracks.A1!.clips[0]!.plays_lufs).toBe(-18);
    expect(tracks.A3!.clips[0]!.src_lufs).toBe(-9);
    expect(tracks.A3!.clips[0]!.plays_lufs).toBe(-17);
    const mix = stateResult.sound_mix as { tracks: string[]; warnings?: string[] };
    expect(mix.warnings?.length).toBe(1);
    expect(mix.warnings![0]).toContain('A3 ("Music")');

    // Muted track in nle_state is skipped (no false warning)
    const mutedState: Record<string, unknown> = {
      tracks: {
        A1: { name: "Voice", clips: [{ ref: "A1:1", rec: 0, len: 10, src_key: "ver_v", gain_db: 0 }] },
        A2: { name: "Music", mute: true, clips: [{ ref: "A2:1", rec: 0, len: 10, src_key: "ver_m", gain_db: 0 }] },
      },
    };
    enrichNleStateSound(mutedState, sound, decodeSoundMap(sound));
    expect((mutedState.sound_mix as { warnings?: string[] }).warnings).toBeUndefined();

    // sandboxMusicGainDb calibrates linearly with duckUnderVoiceDb, honors explicit gainDb, and falls back when unmeasured
    expect(sandboxMusicGainDb({ hasVoice: true, measuredLufs: -9 })).toBe(-21); // -30 - (-9)
    expect(sandboxMusicGainDb({ hasVoice: true, duckUnderVoiceDb: 0, measuredLufs: -9 })).toBe(-13); // -22 - (-9) (no duck!)
    expect(sandboxMusicGainDb({ hasVoice: true, duckUnderVoiceDb: -4, measuredLufs: -9 })).toBe(-17); // -26 - (-9)
    expect(sandboxMusicGainDb({ hasVoice: false, measuredLufs: -9 })).toBe(-13); // -22 open
    expect(sandboxMusicGainDb({ hasVoice: true, gainDb: -12, duckUnderVoiceDb: -6, measuredLufs: -9 })).toBe(-18); // explicit gain honored
    expect(sandboxMusicGainDb({ hasVoice: true, measuredLufs: null })).toBe(-26); // -18 + -8 fallback

    // audioBalanceFindings picks up cached loudness for Critique / renderChecks
    await keepLoud("ver_bal_voice", new Float32Array(20).fill(10 ** ((-16 + 0.691) / 10)));
    await keepLoud("ver_bal_song", new Float32Array(20).fill(10 ** ((-9 + 0.691) / 10)));
    const balTl = makeTimeline(
      {
        V1: { name: "V1", items: [] },
        V2: { name: "V2", items: [] },
        A1: { name: "Voice", items: [{ src: "ver_bal_voice", in: 0, len: 180, rec: 0 }] },
        A2: { name: "Music", items: [{ src: "ver_bal_song", in: 0, len: 180, rec: 0, gainDb: -8 }] }, // plays -17 LUFS (only 1 LU under voice!)
        A3: { name: "SFX", items: [] },
      },
      {
        ver_bal_voice: { versionId: "ver_bal_voice", name: "v.wav", fps: 30, tc: 0, dur: 180, w: 0, h: 0 },
        ver_bal_song: { versionId: "ver_bal_song", name: "song.mp3", fps: 30, tc: 0, dur: 180, w: 0, h: 0 },
      },
    );
    const findings = await audioBalanceFindings(balTl);
    expect(findings.length).toBe(1);
    expect(findings[0]!.detail).toContain('A2 ("Music")');
  });
});
