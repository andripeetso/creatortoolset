import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ffmpegCommand } from "../ffmpeg-runtime";
import { analyzeAudioQc, audioQcSampleWindows, mapSampledTimestamp, parseEbur128Output } from "./audio-qc";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-audio-qc-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeEbur128Stderr(opts: {
  i: number;
  lra: number;
  peak: string | number;
  frames?: { t: number; m?: number; s: number; i?: number; lra?: number; ftpk?: string; tpk?: string }[];
}): string {
  const lines = (opts.frames ?? []).map(
    (f) =>
      `[Parsed_ebur128_0 @ 0x1] t: ${f.t.toFixed(6)}   TARGET:-23 LUFS    M: ${(f.m ?? f.s).toFixed(1)} S: ${f.s.toFixed(1)}     I: ${(f.i ?? opts.i).toFixed(1)} LUFS       LRA:   ${(f.lra ?? opts.lra).toFixed(1)} LU  FTPK: ${f.ftpk ?? `${opts.peak}`} dBFS  TPK: ${f.tpk ?? `${opts.peak}`} dBFS`,
  );
  lines.push(
    "[Parsed_ebur128_0 @ 0x1] Summary:",
    "",
    "  Integrated loudness:",
    `    I:         ${opts.i.toFixed(1)} LUFS`,
    `    Threshold: ${(opts.i - 10).toFixed(1)} LUFS`,
    "",
    "  Loudness range:",
    `    LRA:         ${opts.lra.toFixed(1)} LU`,
    "    Threshold: -34.0 LUFS",
    "    LRA low:   -18.0 LUFS",
    "    LRA high:  -12.0 LUFS",
    "",
    "  True peak:",
    `    Peak:      ${typeof opts.peak === "number" ? opts.peak.toFixed(1) : opts.peak} dBFS`,
  );
  return lines.join("\n");
}

describe("parseEbur128Output", () => {

  it("flags CLIPPING when truePeakDbtp > -1.0 and captures peak timestamp across stereo channels", () => {
    const stderr = makeEbur128Stderr({
      i: -13.5,
      lra: 4.8,
      peak: 0.4,
      frames: [
        { t: 3.2, s: -14.0, ftpk: "-2.0 -1.8" },
        { t: 7.45, s: -12.1, ftpk: "-1.4 +0.4" },
        { t: 9.0, s: -13.8, ftpk: "-2.5 -2.2" },
      ],
    });
    const report = parseEbur128Output(stderr, { hasAudioClips: true });
    expect(report.truePeakDbtp).toBe(0.4);
    expect(report.issues).toHaveLength(1);
    expect(report.issues[0]).toMatchObject({
      code: "CLIPPING",
      atS: 7.45,
    });
    expect(report.issues[0]!.detail).toMatch(/true-peak limiting/i);
  });

  it("flags TOO_LOUD when integratedLufs > -10.5", () => {
    const stderr = makeEbur128Stderr({
      i: -8.2,
      lra: 3.1,
      peak: -1.2,
      frames: [{ t: 4.0, s: -7.9, ftpk: "-1.2" }],
    });
    const report = parseEbur128Output(stderr, { hasAudioClips: true });
    expect(report.issues.map((x) => x.code)).toEqual(["TOO_LOUD"]);
    expect(report.issues[0]!.detail).toContain("-8.2 LUFS");
  });

  it("flags TOO_QUIET when -60 < integratedLufs < -22.0 and respects boundaries", () => {
    const quiet = parseEbur128Output(
      makeEbur128Stderr({
        i: -26.4,
        lra: 4.0,
        peak: -15.0,
        frames: [{ t: 4.0, s: -25.1, ftpk: "-15.0" }],
      }),
      { hasAudioClips: true },
    );
    expect(quiet.issues.map((x) => x.code)).toEqual(["TOO_QUIET"]);
    expect(quiet.issues[0]!.detail).toContain("-26.4 LUFS");

    // Boundary: exactly -22.0 LUFS is acceptable
    const borderline = parseEbur128Output(
      makeEbur128Stderr({
        i: -22.0,
        lra: 4.0,
        peak: -10.0,
        frames: [{ t: 4.0, s: -21.0, ftpk: "-10.0" }],
      }),
      { hasAudioClips: true },
    );
    expect(borderline.issues).toEqual([]);
  });

  it("flags SILENT only when hasAudioClips is true and integratedLufs is null or <= -60", () => {
    const silentStderr = makeEbur128Stderr({
      i: -70.0,
      lra: 0.0,
      peak: "-inf",
      frames: [{ t: 3.5, s: -172.3, ftpk: "-inf -inf", tpk: "-inf -inf" }],
    });
    const withClips = parseEbur128Output(silentStderr, { hasAudioClips: true });
    expect(withClips.integratedLufs).toBe(-70.0);
    expect(withClips.truePeakDbtp).toBeNull();
    expect(withClips.maxShortTermLufs).toBeNull();
    expect(withClips.issues.map((x) => x.code)).toEqual(["SILENT"]);

    const withoutClips = parseEbur128Output(silentStderr, { hasAudioClips: false });
    expect(withoutClips.issues).toEqual([]);

    const unmeasurable = parseEbur128Output("", { hasAudioClips: true });
    expect(unmeasurable.issues.map((x) => x.code)).toEqual(["SILENT"]);
  });

  it("ignores Sample peak section when True peak is present and maps sampled timestamps back to media time", () => {
    const windows = audioQcSampleWindows(2040);
    const stderr = [
      "[Parsed_ebur128_0 @ 0x1] t: 25.000000 TARGET:-23 LUFS M: -6.0 S: -5.0 I: -16.0 LUFS LRA: 8.0 LU FTPK: +0.2 dBFS TPK: +0.2 dBFS",
      "[Parsed_ebur128_0 @ 0x1] Summary:",
      "  Integrated loudness:",
      "    I:         -16.0 LUFS",
      "  Loudness range:",
      "    LRA:         8.0 LU",
      "  Sample peak:",
      "    Peak:       -2.0 dBFS",
      "  True peak:",
      "    Peak:        0.2 dBFS",
    ].join("\n");
    const report = parseEbur128Output(stderr, { hasAudioClips: true, sampled: true, windows });
    expect(report.sampled).toBe(true);
    expect(report.truePeakDbtp).toBe(0.2);
    expect(report.issues.map((x) => x.code)).toEqual(["CLIPPING", "SFX_SPIKE"]);
    // concat t = 25s -> 15s (first edge window) + 10s into interior window 0
    const expectedAtS = windows[1]!.startS + 10;
    expect(report.issues[0]!.atS).toBeCloseTo(expectedAtS, 2);
    expect(report.issues[1]!.atS).toBeCloseTo(expectedAtS, 2);
  });
});

describe("long-video sampling window calculation", () => {
  it("returns empty windows for <= 600s videos (full-file pass)", () => {
    expect(audioQcSampleWindows(0)).toEqual([]);
    expect(audioQcSampleWindows(-10)).toEqual([]);
    expect(audioQcSampleWindows(Number.NaN)).toEqual([]);
    expect(audioQcSampleWindows(300)).toEqual([]);
    expect(audioQcSampleWindows(600)).toEqual([]);
  });

  it("computes first 15s + 5 evenly-spaced 30s windows + last 15s for a 34-min vlog (2040s)", () => {
    const windows = audioQcSampleWindows(2040);
    expect(windows).toHaveLength(7);
    expect(windows[0]).toEqual({ startS: 0, durationS: 15 });
    expect(windows[6]).toEqual({ startS: 2025, durationS: 15 });
    const interior = windows.slice(1, 6);
    expect(interior.every((w) => w.durationS === 30)).toBe(true);
    // Strictly ascending and non-overlapping within [0, 2040]
    for (let i = 0; i < windows.length; i++) {
      expect(windows[i]!.startS).toBeGreaterThanOrEqual(0);
      expect(windows[i]!.startS + windows[i]!.durationS).toBeLessThanOrEqual(2040);
      if (i > 0) {
        expect(windows[i]!.startS).toBeGreaterThanOrEqual(windows[i - 1]!.startS + windows[i - 1]!.durationS);
      }
    }
    const totalSampledS = windows.reduce((sum, w) => sum + w.durationS, 0);
    expect(totalSampledS).toBe(180);

    // Timestamp mapping across edges and interior windows
    expect(mapSampledTimestamp(5.5, windows)).toBe(5.5);
    expect(mapSampledTimestamp(15 + 12.25, windows)).toBeCloseTo(windows[1]!.startS + 12.25, 2);
    expect(mapSampledTimestamp(165 + 7.5, windows)).toBeCloseTo(2025 + 7.5, 2);
    expect(mapSampledTimestamp(999, windows)).toBe(2040);
  });
});

describe("analyzeAudioQc integration and graceful degradation", () => {
  it("passes a clean -14 LUFS mp4 and catches clipping/too-loud and silent mp4s", async () => {
    const cleanMp4 = path.join(dir, "clean.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=black:s=160x90:r=10:d=4",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-af", "loudnorm=I=-14:TP=-1.5:LRA=11",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", cleanMp4,
    ]);
    const clean = await analyzeAudioQc(cleanMp4, { durationS: 4, hasAudioClips: true });
    expect(clean.sampled).toBe(false);
    expect(clean.integratedLufs).not.toBeNull();
    expect(clean.issues).toEqual([]);

    const hotMp4 = path.join(dir, "hot.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=black:s=160x90:r=10:d=4",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-af", "volume=+12dB",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", hotMp4,
    ]);
    const hot = await analyzeAudioQc(hotMp4, { durationS: 4, hasAudioClips: true });
    expect(hot.issues.some((x) => x.code === "CLIPPING" || x.code === "TOO_LOUD")).toBe(true);

    const silentMp4 = path.join(dir, "silent.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=black:s=160x90:r=10:d=4",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", silentMp4,
    ]);
    const silentWithClips = await analyzeAudioQc(silentMp4, { durationS: 4, hasAudioClips: true });
    expect(silentWithClips.issues.map((x) => x.code)).toEqual(["SILENT"]);
    const silentNoClips = await analyzeAudioQc(silentMp4, { durationS: 4, hasAudioClips: false });
    expect(silentNoClips.issues).toEqual([]);

    const videoOnlyMp4 = path.join(dir, "video-only.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=blue:s=160x90:r=10:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", videoOnlyMp4,
    ]);
    expect((await analyzeAudioQc(videoOnlyMp4, { durationS: 2, hasAudioClips: false })).issues).toEqual([]);
    expect((await analyzeAudioQc(videoOnlyMp4, { durationS: 2, hasAudioClips: true })).issues.map((x) => x.code)).toEqual(["SILENT"]);
  }, 30_000);

  it("detects a 150 ms transient SFX pop below the -1.0 dBTP clipping ceiling with accurate timestamp (REM-07)", async () => {
    const popMp4 = path.join(dir, "transient-pop.mp4");
    // 8 s steady stereo -16 LUFS tone + a 150 ms loud stereo SFX pop (~ -1.5 dBTP, below -1.0 dBTP clipping) at t = 4.0 s
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=black:s=160x90:r=10:d=8",
      "-f", "lavfi", "-i", "aevalsrc=sin(2*PI*440*t)|sin(2*PI*440*t):s=48000:d=8",
      "-f", "lavfi", "-i", "aevalsrc=sin(2*PI*1200*t)|sin(2*PI*1200*t):s=48000:d=0.15",
      "-filter_complex",
      "[1:a]volume=-15.5dB[bg];[2:a]volume=-1.8dB,adelay=4000:all=1[pop];[bg][pop]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.841:attack=1:release=20:level=disabled[a]",
      "-map", "0:v", "-map", "[a]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest",
      popMp4,
    ]);
    const report = await analyzeAudioQc(popMp4, { durationS: 8, hasAudioClips: true });
    expect(report.unchecked).toBeUndefined();
    expect(report.truePeakDbtp!).toBeLessThanOrEqual(-1.0);
    const spike = report.issues.find((i) => i.code === "SFX_SPIKE");
    expect(spike).toBeDefined();
    expect(spike!.atS).toBeDefined();
    expect(Math.abs(spike!.atS! - 4.0)).toBeLessThanOrEqual(0.35);
  }, 30_000);

  it("flags a stretch with no sound at all in the middle of a video, and says where", async () => {
    // a voice clip muted under its running picture: sound, 4 s of none, sound again
    const gapMp4 = path.join(dir, "gap.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=black:s=160x90:r=10:d=9",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=9",
      "-af", "volume=0.2,volume=0:enable='between(t,3,7)'",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", gapMp4,
    ]);
    const gap = (await analyzeAudioQc(gapMp4, { durationS: 9, hasAudioClips: true })).issues.find((i) => i.code === "DEAD_AIR");
    expect(gap).toBeDefined();
    expect(Math.abs(gap!.atS! - 3)).toBeLessThanOrEqual(0.6);
    expect(gap!.detail).toMatch(/No sound at all for [34]\.\d s from 0:0[23]/);
    // a video with sound all the way has none
    expect((await analyzeAudioQc(path.join(dir, "clean.mp4"), { durationS: 4, hasAudioClips: true })).issues).toEqual([]);
  }, 30_000);

  it("reports unchecked: true with error on missing, corrupt, or aborted media instead of silent pass", async () => {
    const missing = await analyzeAudioQc(path.join(dir, "does-not-exist.mp4"), { hasAudioClips: true });
    expect(missing.unchecked).toBe(true);
    expect(missing.error).toMatch(/not found/i);
    expect(missing.issues).toEqual([]);

    const corruptPath = path.join(dir, "corrupt.mp4");
    execFileSync("sh", ["-c", `printf "not-a-valid-mp4-container" > "${corruptPath}"`]);
    const corrupt = await analyzeAudioQc(corruptPath, { hasAudioClips: true });
    expect(corrupt.unchecked).toBe(true);
    expect(corrupt.error).toBeTruthy();

    const ac = new AbortController();
    ac.abort();
    const aborted = await analyzeAudioQc(path.join(dir, "clean.mp4"), { hasAudioClips: true, signal: ac.signal });
    expect(aborted.unchecked).toBe(true);
    expect(aborted.error).toMatch(/aborted/i);
  });

  it("computes speechVsBed separation in dB from momentary loudness samples without extra passes", () => {
    const lines = [
      // Bed-only stretch 0.6..2.0 s at -32 LUFS
      "t: 0.6 TARGET:-23 LUFS M: -32.0 S: -32.0 I: -32.0 LUFS LRA: 1.0 LU FTPK: -26.0 dBFS TPK: -26.0 dBFS",
      "t: 1.0 TARGET:-23 LUFS M: -32.0 S: -32.0 I: -32.0 LUFS LRA: 1.0 LU FTPK: -26.0 dBFS TPK: -26.0 dBFS",
      "t: 1.4 TARGET:-23 LUFS M: -32.0 S: -32.0 I: -32.0 LUFS LRA: 1.0 LU FTPK: -26.0 dBFS TPK: -26.0 dBFS",
      "t: 1.8 TARGET:-23 LUFS M: -32.0 S: -32.0 I: -32.0 LUFS LRA: 1.0 LU FTPK: -26.0 dBFS TPK: -26.0 dBFS",
      // Speech stretch 2.5..4.5 s at -16 LUFS
      "t: 2.6 TARGET:-23 LUFS M: -16.0 S: -18.0 I: -18.0 LUFS LRA: 6.0 LU FTPK: -3.0 dBFS TPK: -3.0 dBFS",
      "t: 3.0 TARGET:-23 LUFS M: -16.0 S: -17.0 I: -17.0 LUFS LRA: 6.0 LU FTPK: -3.0 dBFS TPK: -3.0 dBFS",
      "t: 3.4 TARGET:-23 LUFS M: -16.0 S: -16.5 I: -16.5 LUFS LRA: 6.0 LU FTPK: -3.0 dBFS TPK: -3.0 dBFS",
      "t: 3.8 TARGET:-23 LUFS M: -16.0 S: -16.0 I: -16.0 LUFS LRA: 6.0 LU FTPK: -3.0 dBFS TPK: -3.0 dBFS",
      "Summary:",
      "  Integrated loudness:",
      "    I:         -16.5 LUFS",
      "  True peak:",
      "    Peak:       -3.0 dBFS",
    ].join("\n");
    const rep = parseEbur128Output(lines, { hasAudioClips: true, speechSpans: [[2.5, 4.5]] });
    expect(rep.speechVsBed).toBeDefined();
    expect(rep.speechVsBed!.speechLufs).toBeCloseTo(-16, 1);
    expect(rep.speechVsBed!.bedLufs).toBeCloseTo(-32, 1);
    expect(rep.speechVsBed!.separationDb).toBeCloseTo(16, 1);
    expect(rep.speechVsBed!.speechSamples).toBe(4);
    expect(rep.speechVsBed!.bedSamples).toBe(4);
  });
});

