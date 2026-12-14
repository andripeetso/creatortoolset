import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ffmpegCommand } from "../../ffmpeg-runtime";
import { checkRender, detectVideoAnomalies, isMacPlaceholderProbe, mayHaveAudio, parseVideoAnomalies, pictureSeconds } from "./probe";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "render-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A 64×64 clip at 10 fps, `secs` long, with a tone when `sound`. */
const clip = (name: string, secs: number, sound: boolean) => {
  const out = path.join(dir, name);
  execFileSync(ffmpegCommand(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `testsrc=size=64x64:rate=10:duration=${secs}`,
    ...(sound ? ["-f", "lavfi", "-i", `sine=frequency=440:duration=${secs}`, "-c:a", "aac", "-shortest"] : []),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", out,
  ]);
  return out;
};

describe("checkRender", () => {
  it("passes a good 1 s file", async () => {
    expect(await checkRender(clip("good.mp4", 1, true), { duration: 1, sound: true, fps: 10, width: 64, height: 64 })).toEqual({ ok: true });
  });

  it("fails a file cut short", async () => {
    expect(await checkRender(clip("short.mp4", 0.5, true), { duration: 1, sound: true })).toEqual({ ok: false, why: "Video is 0.5 s short" });
  });

  it("fails a file tagged to play turned, though its size reads right", async () => {
    const turned = (deg: number) => {
      const out = path.join(dir, `turned-${deg}.mp4`);
      execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-y", "-display_rotation", String(deg), "-i", clip("upright.mp4", 1, true), "-c", "copy", out]);
      return out;
    };
    const want = { duration: 1, sound: true, width: 64, height: 64 };
    expect(await checkRender(turned(90), want)).toEqual({ ok: false, why: "Video is turned on its side" });
    expect(await checkRender(turned(180), want)).toEqual({ ok: false, why: "Video is turned upside down" });
  });

  it("fails a silent file when sound is wanted", async () => {
    expect(await checkRender(clip("silent.mp4", 1, false), { duration: 1, sound: true })).toEqual({ ok: false, why: "No sound" });
  });

  it("passes a clip whose sound ends early, measured by its own picture", async () => {
    const out = path.join(dir, "early.mp4");
    execFileSync(ffmpegCommand(), [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=1",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=0.6",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", out,
    ]);
    expect(await pictureSeconds(out)).toBeCloseTo(1, 1);
    expect(await checkRender(out, { duration: 1, sound: true })).toEqual({ ok: true });
  });

  it("fails the wrong frame count", async () => {
    // 1 s at 10 fps read as 30 fps: the length is right, the frames are a third of them
    expect(await checkRender(clip("ten.mp4", 1, false), { duration: 1, sound: false, fps: 30 })).toEqual({ ok: false, why: "Video has 10 frames, not 30" });
  });

  it("fails a file that is not video", async () => {
    const junk = path.join(dir, "junk.mp4");
    writeFileSync(junk, "not a video");
    expect(await checkRender(junk, { duration: 1, sound: false })).toEqual({ ok: false, why: "File could not be read" });
  });

  it("rejects a 100% solid-black video when rejectBlack is enabled, while passing videos that only dip to black in the middle", async () => {
    const black = path.join(dir, "solid-black.mp4");
    execFileSync(ffmpegCommand(), [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=black:s=64x64:r=10:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", black,
    ]);
    expect(await checkRender(black, { duration: 1, sound: true, rejectBlack: true })).toEqual({
      ok: false,
      why: "Video picture is completely black — add footage or animation cards before rendering",
    });
    // A normal video passes rejectBlack on the first sampled frame
    expect(await checkRender(clip("good-visible.mp4", 1, true), { duration: 1, sound: true, rejectBlack: true })).toEqual({ ok: true });
    // A video with a black dip in the middle (0.4..0.6 s) but bright picture before/after still passes
    const dip = path.join(dir, "dip-black.mp4");
    execFileSync(ffmpegCommand(), [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=white:s=64x64:r=10:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-vf", "drawbox=x=0:y=0:w=64:h=64:color=black@1:t=fill:enable='between(t,0.4,0.6)'",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", dip,
    ]);
    expect(await checkRender(dip, { duration: 1, sound: true, rejectBlack: true })).toEqual({ ok: true });
  });
});

describe("Mac placeholder probes", () => {
  it("treats both video (vcodec='mac') and audio-only (vcodec='') Mac placeholders as mayHaveAudio, never real silent probes", () => {
    const macVideo = { format: "", vcodec: "mac", acodec: "" };
    const macAudio = { format: "", vcodec: "", acodec: "" };
    const silentMp4 = { format: "mov,mp4", vcodec: "h264", acodec: "" };
    const silentNoFmt = { format: "", vcodec: "h264", acodec: "" };
    expect(isMacPlaceholderProbe(macVideo)).toBe(true);
    expect(isMacPlaceholderProbe(macAudio)).toBe(true);
    expect(isMacPlaceholderProbe(silentMp4)).toBe(false);
    expect(isMacPlaceholderProbe(silentNoFmt)).toBe(false);
    expect(mayHaveAudio(macVideo)).toBe(true);
    expect(mayHaveAudio(macAudio)).toBe(true);
    expect(mayHaveAudio(silentMp4)).toBe(false);
    expect(mayHaveAudio(silentNoFmt)).toBe(false);
  });
});

describe("video anomaly detection (blackdetect + freezedetect)", () => {
  it("parses blackdetect and freezedetect stderr lines including EOF freezes", () => {
    const sample = [
      "[blackdetect @ 0x1] black_start:1.2 black_end:1.85 black_duration:0.65",
      "[freezedetect @ 0x2] lavfi.freezedetect.freeze_start: 3.1",
      "[freezedetect @ 0x2] lavfi.freezedetect.freeze_duration: 2.4",
      "[freezedetect @ 0x2] lavfi.freezedetect.freeze_end: 5.5",
      "[freezedetect @ 0x2] lavfi.freezedetect.freeze_start: 8.0",
    ].join("\n");
    const rep = parseVideoAnomalies(sample, { durationS: 10, freezeMinS: 1.5 });
    expect(rep.blackFrames).toEqual([{ startS: 1.2, endS: 1.85, durationS: 0.65 }]);
    expect(rep.frozenFrames).toEqual([
      { startS: 3.1, endS: 5.5, durationS: 2.4 },
      { startS: 8, endS: 10, durationS: 2 },
    ]);
  });

  it("detects a mid-clip black segment on a rendered video", async () => {
    const out = path.join(dir, "anomaly-black.mp4");
    execFileSync(ffmpegCommand(), [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=size=128x72:rate=10:duration=3",
      "-vf", "drawbox=x=0:y=0:w=128:h=72:color=black@1:t=fill:enable='between(t,1.0,1.7)'",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", out,
    ]);
    const rep = await detectVideoAnomalies(out, { durationS: 3, blackMinS: 0.25, freezeMinS: 2.5 });
    expect(rep.unchecked).toBeUndefined();
    expect(rep.blackFrames.length).toBeGreaterThanOrEqual(1);
    expect(rep.blackFrames[0]!.startS).toBeGreaterThanOrEqual(0.8);
    expect(rep.blackFrames[0]!.endS).toBeLessThanOrEqual(1.9);
  });
});

