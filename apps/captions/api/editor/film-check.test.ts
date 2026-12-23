import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { comparePictures, listed, parseAudioMetrics, summarizeIssues } from "../../public/helper/film-check.mjs";
import { ffmpegCommand } from "../ffmpeg-runtime";

// Two passes over the same moving patterns. A contrast shift keeps their
// search keys identical but puts the average distance above the replay limit.
function passes(frames: number, exactTail = 0) {
  const stride = 24 * 16;
  const bytes = new Uint8Array(frames * stride * 2);
  let seed = 13;
  for (let i = 0; i < frames; i++) {
    const cells: number[] = Array.from({ length: 48 }, (_, k) => k < 24 ? -1 : 1);
    for (let j = 47; j > 0; j--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const r = Math.floor(seed / 2 ** 32 * (j + 1));
      [cells[j], cells[r]] = [cells[r]!, cells[j]!];
    }
    for (let y = 0; y < 16; y++) for (let x = 0; x < 24; x++) {
      const sign = cells[Math.floor((y + 0.5) * 6 / 16) * 8 + Math.floor(x / 3)]!;
      const offset = i * stride + y * 24 + x;
      bytes[offset] = 128 + sign * 64;
      bytes[offset + frames * stride] = 128 + sign * (i < frames - exactTail ? 70 : 64);
    }
  }
  return bytes;
}

it("skips rejected overlaps in a long sequence but still finds a replay at the end", () => {
  const clean = comparePictures(passes(4200));
  expect(clean.matches).toEqual([]);
  expect(clean.still).toEqual([]);
  expect(clean.still_ratio).toBe(0);
  const replay = comparePictures(passes(60, 6)).matches;
  expect(replay).toEqual([{ from_s: 6, at_s: 16, duration_s: 4 }]);
});

it("detects sustained frozen and near-static stretches while ignoring black runs and brief holds", () => {
  const stride = 24 * 16;
  // 18 frozen frames (3s) + 12 black frames (2s) + 18 near-static frames (3s, subtle drift) + 6 short static frames (1s)
  const total = 18 + 12 + 18 + 6;
  const bytes = new Uint8Array(total * stride);
  // Segment 1: frozen (frames 0..17, value 140)
  for (let i = 0; i < 18; i++) bytes.fill(140, i * stride, (i + 1) * stride);
  // Segment 2: black (frames 18..29, value 0)
  // Segment 3: near-static (frames 30..47, ~0.4 mean pixel delta per frame like a tiny zoompan)
  for (let i = 0; i < 18; i++) {
    const base = (30 + i) * stride;
    bytes.fill(100, base, base + stride);
    for (let k = 0; k < stride; k++) {
      if ((k + i) % 3 === 0) bytes[base + k] = 101;
    }
  }
  // Segment 4: brief 1s hold after a hard cut (frames 48..53, value 220) — below 2.0s threshold
  for (let i = 48; i < 54; i++) bytes.fill(220, i * stride, (i + 1) * stride);

  const res = comparePictures(bytes);
  expect(res.black).toEqual([{ at_s: 3, duration_s: 2 }]);
  expect(res.still).toHaveLength(2);
  expect(res.still[0]).toMatchObject({ at_s: 0, duration_s: 3, kind: "frozen", avg_delta: 0 });
  expect(res.still[1]).toMatchObject({ at_s: 5, duration_s: 3, kind: "near_static" });
  expect(res.still[1]!.avg_delta).toBeGreaterThan(0.15);
  expect(res.still[1]!.avg_delta).toBeLessThan(0.9);
  expect(res.still_ratio).toBeCloseTo(36 / 54, 2);
});

it("parses structured audio_metrics (including unclosed EOF silence) and flags mid-video gaps plus long muted intros/outros", () => {
  const stderr = [
    "[silencedetect @ 0x1] silence_start: 0.000",
    "[silencedetect @ 0x1] silence_end: 0.600 | silence_duration: 0.600",
    "[silencedetect @ 0x1] silence_start: 14.100",
    "[silencedetect @ 0x1] silence_end: 15.050 | silence_duration: 0.950",
    "[silencedetect @ 0x1] silence_start: 17.800",
    "[Parsed_ebur128_1 @ 0x2] t: 10.0  M: -18.0 S: -17.5     I: -19.2 LUFS",
    "Summary:",
    "  Integrated loudness:",
    "    I:         -24.3 LUFS",
    "    Threshold: -35.0 LUFS",
    "  True peak:",
    "    Peak:       -0.4 dBFS",
  ].join("\n");

  const metrics = parseAudioMetrics(stderr, 20);
  expect(metrics.integrated_lufs).toBe(-24.3);
  expect(metrics.true_peak_dbfs).toBe(-0.4);
  expect(metrics.silences).toEqual([
    { start_s: 0, end_s: 0.6, duration_s: 0.6 },
    { start_s: 14.1, end_s: 15.05, duration_s: 0.95 },
    { start_s: 17.8, end_s: 20, duration_s: 2.2 },
  ]);

  const issues = summarizeIssues({
    pictures: { samples: 120, fps: 6, matches: [], black: [], still: [{ at_s: 4, duration_s: 3.5, avg_delta: 0.32, kind: "near_static" }], still_ratio: 0.175 },
    audioMetrics: metrics,
    durationS: 20,
  });
  expect(issues.some(i => i.includes("near_static") && i.includes("18%"))).toBe(true);
  expect(issues.some(i => i.includes("14.1s–15.05s"))).toBe(true);
  expect(issues.some(i => i.includes("17.8s–20s"))).toBe(true);
  expect(issues.some(i => i.includes("0s–0.6s"))).toBe(false);
  expect(issues.some(i => i.includes("-0.4 dBFS"))).toBe(true);
  expect(issues.some(i => i.includes("-24.3 LUFS"))).toBe(true);

  const mutedIntroIssues = summarizeIssues({
    audioMetrics: { integrated_lufs: -17, true_peak_dbfs: -2, silences: [{ start_s: 0, end_s: 6, duration_s: 6 }] },
    durationS: 30,
  });
  expect(mutedIntroIssues.some(i => i.includes("0s–6s"))).toBe(true);
});

it("emits structured audio_metrics and issues from film-check.mjs CLI on a static clip with mid-video silence", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ct-film-check-"));
  const clip = path.join(dir, "sample.mp4");
  // 4s static blue video with 1s tone -> 1.2s silence -> 1.8s tone
  execFileSync(ffmpegCommand(), [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x2266aa:s=320x240:d=4:r=25",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=4,volume='if(between(t,1.0,2.2),0,0.4)':eval=frame",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    clip,
  ]);
  const helper = path.resolve(import.meta.dirname, "../../public/helper/film-check.mjs");
  const report = JSON.parse(execFileSync(process.execPath, [helper, clip], { encoding: "utf8" })) as {
    pictures: { still: Array<{ kind: string; duration_s: number }>; still_ratio: number };
    audio_metrics: { integrated_lufs: number | null; silences: Array<{ start_s: number; duration_s: number }> };
    issues: string[];
  };
  expect(report.pictures.still.length).toBeGreaterThan(0);
  expect(report.pictures.still[0]!.kind).toBe("frozen");
  expect(report.audio_metrics.integrated_lufs).not.toBeNull();
  expect(report.audio_metrics.silences.some(s => s.start_s >= 0.9 && s.duration_s >= 0.9)).toBe(true);
  expect(report.issues.some(i => i.includes("Frozen/near-static"))).toBe(true);
  expect(report.issues.some(i => i.includes("Silence gap(s)"))).toBe(true);
});

it("says how many repeats there are when it lists only some", () => {
  const matches = Array.from({ length: 14 }, (_, i) => ({ from_s: i, at_s: i + 60, duration_s: 1 }));
  const [issue] = summarizeIssues({ pictures: { samples: 1, fps: 6, matches, black: [], still: [], still_ratio: 0 } });
  expect(issue).toContain("14 in total: 60s repeats 0s");
  expect(issue).toContain("and 2 more");
  expect(listed([1], String)).toBe("1 in total: 1");
});
