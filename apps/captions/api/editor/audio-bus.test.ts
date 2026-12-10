import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Timeline } from "../../contracts/editor";
import { ffmpegCommand } from "../ffmpeg-runtime";
import { analyzeAudioQc } from "./audio-qc";
import { MASTER_LIMITER_FILTER, VOICE_TARGET_LUFS, voiceBusGainDb, voiceBusPreFilter } from "./audio-bus";
import { fixAudioIssues } from "./critique";
import { renderPlanPreview } from "./plan-render";
import { renderPreview } from "./preview";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "ct-audio-bus-test-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function measureSliceViaQc(mp4Path: string, startS: number, durS: number): Promise<number> {
  const slice = path.join(dir, `slice-${startS.toFixed(2)}-${durS.toFixed(2)}-${Math.random().toString(36).slice(2, 6)}.wav`);
  execFileSync(ffmpegCommand(), [
    "-v", "error", "-y",
    "-ss", startS.toFixed(3),
    "-t", durS.toFixed(3),
    "-i", mp4Path,
    "-vn", "-c:a", "pcm_s16le",
    slice,
  ]);
  const qc = await analyzeAudioQc(slice, { hasAudioClips: true });
  expect(qc.integratedLufs).not.toBeNull();
  return qc.integratedLufs!;
}

describe("audio-bus unit helpers", () => {
  it("computes clamped linear voice gain toward -16 LUFS and skips silence", () => {
    expect(VOICE_TARGET_LUFS).toBe(-16);
    expect(voiceBusGainDb(-31)).toBe(15);
    expect(voiceBusGainDb(-16)).toBe(0);
    expect(voiceBusGainDb(-45)).toBe(24); // clamped at +24 dB
    expect(voiceBusGainDb(2)).toBe(-12); // clamped at -12 dB
    expect(voiceBusGainDb(-70)).toBe(0); // silence floor
    expect(voiceBusGainDb(null)).toBe(0);
    expect(voiceBusPreFilter(true, 15)).toEqual({ bed: "[vbus]", pre: "[0:a]volume=15.00dB[vbus]" });
    expect(voiceBusPreFilter(true, 0)).toEqual({ bed: "[0:a]", pre: null });
    expect(MASTER_LIMITER_FILTER).toContain("alimiter");
  });
});

describe("pre-mix A1 normalization & anti-pumping real FFmpeg integration (REM-04 & REM-08)", () => {
  it("calibrates -31 LUFS A1 voice to -16 LUFS before amix without post-SFX pumping in both preview.ts and plan-render.ts", async () => {
    const fps = 30;
    const durS = 5;
    const frames = durS * fps;

    // 1. Quiet -31 LUFS speech proxy (0 dBFS 440 Hz tone attenuated by -28 dB -> ~ -31 LUFS) with simple blue video
    const voiceMp4 = path.join(dir, "voice-quiet.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", `color=c=#224466:s=320x180:r=${fps}:d=${durS}`,
      "-f", "lavfi", "-i", `aevalsrc=sin(2*PI*440*t):s=48000:d=${durS}`,
      "-af", "volume=-28dB",
      "-ac", "2", "-ar", "48000",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest",
      voiceMp4,
    ]);
    const rawVoiceQc = await analyzeAudioQc(voiceMp4, { hasAudioClips: true });
    expect(rawVoiceQc.integratedLufs!).toBeLessThan(-28);
    expect(rawVoiceQc.integratedLufs!).toBeGreaterThan(-34);

    // 2. Music bed at -12 LUFS (placed on A2 at -18 dB so it sits comfortably under -16 LUFS voice)
    const musicWav = path.join(dir, "music.wav");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", `aevalsrc=sin(2*PI*220*t):s=48000:d=${durS}`,
      "-af", "volume=-9dB",
      "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le",
      musicWav,
    ]);

    // 3. Hot 200 ms SFX pop at -6 dBFS (placed on A3 at t = 2.0 s)
    const sfxWav = path.join(dir, "pop.wav");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "aevalsrc=sin(2*PI*1200*t):s=48000:d=0.2",
      "-af", "volume=-6dB",
      "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le",
      sfxWav,
    ]);

    const tl: Timeline = {
      name: "Audio Bus Test",
      fps,
      width: 320,
      height: 180,
      sources: {
        voice: { versionId: "v1", name: "voice.mp4", fps, tc: 0, dur: frames, w: 320, h: 180 },
        music: { versionId: "m1", name: "music.wav", fps, tc: 0, dur: frames, w: 0, h: 0 },
        sfx: { versionId: "s1", name: "pop.wav", fps, tc: 0, dur: 6, w: 0, h: 0 },
      },
      tracks: {
        V1: { name: "V1", items: [{ src: "voice", in: 0, len: frames, rec: 0, link: "L1" }] },
        V2: { name: "V2", items: [] },
        A1: { name: "A1", items: [{ src: "voice", in: 0, len: frames, rec: 0, link: "L1" }] },
        A2: { name: "A2", items: [{ src: "music", in: 0, len: frames, rec: 0, gainDb: -18 }] },
        A3: { name: "A3", items: [{ src: "sfx", in: 0, len: 6, rec: 2 * fps, gainDb: -6 }] },
      },
      markers: [],
    };
    const files = { voice: voiceMp4, music: musicWav, sfx: sfxWav };

    // Test both preview.ts AND plan-render.ts
    for (const [label, renderFn] of [
      ["preview.ts", (out: string) => renderPreview(tl, files, out)],
      ["plan-render.ts", (out: string) => renderPlanPreview(tl, files, out)],
    ] as const) {
      const out = path.join(dir, `out-${label.replace(/\./g, "-")}.mp4`);
      await renderFn(out);

      const qc = await analyzeAudioQc(out, { durationS: durS, hasAudioClips: true });
      expect(qc.unchecked, label).toBeUndefined();
      expect(qc.integratedLufs, label).not.toBeNull();
      expect(qc.integratedLufs!, label).toBeGreaterThanOrEqual(-17.5);
      expect(qc.integratedLufs!, label).toBeLessThanOrEqual(-14.5);
      expect(qc.truePeakDbtp!, label).toBeLessThanOrEqual(-1.0);

      // Voice level in the 1 s immediately following the 2.0-2.2 s SFX pop must NOT pump/dip > 1.5 dB
      const beforeLufs = await measureSliceViaQc(out, 0.5, 1.0);
      const afterLufs = await measureSliceViaQc(out, 2.3, 1.0);
      expect(Math.abs(afterLufs - beforeLufs), `${label}: before=${beforeLufs}, after=${afterLufs}`).toBeLessThanOrEqual(1.5);
    }
  }, 45_000);

  it("fixAudioIssues attenuates offending A3 SFX clip so re-render clears SFX_SPIKE", async () => {
    const fps = 30;
    const durS = 8;
    const frames = durS * fps;

    const voiceMp4 = path.join(dir, "voice-clean.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", `color=c=#224466:s=160x90:r=${fps}:d=${durS}`,
      "-f", "lavfi", "-i", `aevalsrc=sin(2*PI*440*t)|sin(2*PI*440*t):s=48000:d=${durS}`,
      "-af", "volume=-15.5dB",
      "-ac", "2", "-ar", "48000",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest",
      voiceMp4,
    ]);

    // Loud 0.6 s stereo SFX burst (~ -2 LUFS, +14 LU above -16 LUFS voice) that triggers SFX_SPIKE on round 1
    const loudSfx = path.join(dir, "loud-sfx.wav");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "aevalsrc=sin(2*PI*1000*t)|sin(2*PI*1000*t):s=48000:d=0.6",
      "-af", "volume=-1.5dB",
      "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le",
      loudSfx,
    ]);

    const tl: Timeline = {
      name: "Spike Auto-Fix Test",
      fps,
      width: 160,
      height: 90,
      sources: {
        voice: { versionId: "v1", name: "voice.mp4", fps, tc: 0, dur: frames, w: 160, h: 90 },
        sfx: { versionId: "s1", name: "loud-sfx.wav", fps, tc: 0, dur: 18, w: 0, h: 0 },
      },
      tracks: {
        V1: { name: "V1", items: [{ src: "voice", in: 0, len: frames, rec: 0, link: "L1" }] },
        V2: { name: "V2", items: [] },
        A1: { name: "A1", items: [{ src: "voice", in: 0, len: frames, rec: 0, link: "L1" }] },
        A2: { name: "A2", items: [] },
        A3: { name: "A3", items: [{ src: "sfx", in: 0, len: 18, rec: 4 * fps, gainDb: 0 }] },
      },
      markers: [],
    };
    const files = { voice: voiceMp4, sfx: loudSfx };

    const round1Out = path.join(dir, "round1-spike.mp4");
    await renderPreview(tl, files, round1Out);
    const qc1 = await analyzeAudioQc(round1Out, { durationS: durS, hasAudioClips: true });
    expect(qc1.issues.some((i) => i.code === "SFX_SPIKE")).toBe(true);

    const fixed = fixAudioIssues(tl, qc1);
    expect(fixed.changed).toBe(true);
    expect(fixed.timeline.tracks.A3.items[0]!.gainDb!).toBeLessThan(0);

    const round2Out = path.join(dir, "round2-fixed.mp4");
    await renderPreview(fixed.timeline, files, round2Out);
    const qc2 = await analyzeAudioQc(round2Out, { durationS: durS, hasAudioClips: true });
    expect(qc2.issues).toEqual([]);
  }, 45_000);

  it("calibrates unlinked A1 voice (separate voice file over screen recording) to -16 LUFS BEFORE mixing music on A3", async () => {
    const fps = 30;
    const durS = 5;
    const frames = durS * fps;

    // 1. Silent screen-capture video on V1 (no link to A1)
    const screenMp4 = path.join(dir, "screen-silent.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", `color=c=#112233:s=320x180:r=${fps}:d=${durS}`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an",
      screenMp4,
    ]);

    // 2. Separate quiet -31 LUFS voice recording on A1 (unlinked from V1, no link id)
    const voiceWav = path.join(dir, "voice-separate-quiet.wav");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", `aevalsrc=sin(2*PI*440*t):s=48000:d=${durS}`,
      "-af", "volume=-28dB",
      "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le",
      voiceWav,
    ]);

    // 3. Quietly mixed music bed on A3 (~ -9 LUFS source at -23 dB -> plays at ~ -32 LUFS)
    const musicWav = path.join(dir, "music-hot-master.wav");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", `aevalsrc=sin(2*PI*220*t):s=48000:d=${durS}`,
      "-af", "volume=-6dB",
      "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le",
      musicWav,
    ]);

    // Only voice plays in [0..3s]; voice stops at 3s and music continues alone in [3..5s] so we can measure BOTH stems in the final mix!
    const tl: Timeline = {
      name: "Unlinked Voice Bus Test",
      fps,
      width: 320,
      height: 180,
      sources: {
        screen: { versionId: "sc1", name: "screen.mp4", fps, tc: 0, dur: frames, w: 320, h: 180 },
        voice: { versionId: "vo1", name: "voice.wav", fps, tc: 0, dur: frames, w: 0, h: 0 },
        music: { versionId: "mu1", name: "song.wav", fps, tc: 0, dur: frames, w: 0, h: 0 },
      },
      tracks: {
        V1: { name: "V1", items: [{ src: "screen", in: 0, len: frames, rec: 0 }] },
        V2: { name: "V2", items: [] },
        A1: { name: "Voice", items: [{ src: "voice", in: 0, len: 3 * fps, rec: 0 }] },
        A2: { name: "Game", items: [] },
        A3: { name: "Music", items: [{ src: "music", in: 0, len: frames, rec: 0, gainDb: -23 }] },
      },
      markers: [],
    };
    const files = { screen: screenMp4, voice: voiceWav, music: musicWav };

    for (const [label, renderFn] of [
      ["preview.ts", (out: string) => renderPreview(tl, files, out)],
      ["plan-render.ts", (out: string) => renderPlanPreview(tl, files, out)],
    ] as const) {
      const out = path.join(dir, `unlinked-${label.replace(/\./g, "-")}.mp4`);
      await renderFn(out);

      // Voice section [0.5..2.5s] must be calibrated to ~ -16 LUFS
      const voiceSectionLufs = await measureSliceViaQc(out, 0.5, 2.0);
      expect(voiceSectionLufs, `${label} voice`).toBeGreaterThanOrEqual(-18);
      expect(voiceSectionLufs, `${label} voice`).toBeLessThanOrEqual(-14);

      // Music-only tail [3.3..4.8s] must stay ~ -32 LUFS (NOT boosted alongside the voice!)
      const musicTailLufs = await measureSliceViaQc(out, 3.3, 1.5);
      expect(musicTailLufs, `${label} music tail`).toBeLessThanOrEqual(-28);
      expect(voiceSectionLufs - musicTailLufs, `${label} voice-over-music separation`).toBeGreaterThanOrEqual(12);
    }
  }, 45_000);
});
