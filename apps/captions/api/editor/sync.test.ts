import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ffmpegCommand } from "../ffmpeg-runtime";
import { SYNC_RATE, STRONG_SCORE, matchPair, pairsToTry, rollsOf, voiceChannel, voiceChannelArgs } from "./sync";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-sync-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-sync-test-secret";

const { readEnergy } = await import("./analyze");

/** Seeded white noise: each seed is a different sound, so two takes with different seeds never match. */
function noise(seed: number, seconds: number, rate = SYNC_RATE): Float32Array {
  const x = new Float32Array(Math.round(seconds * rate));
  let s = seed | 0 || 1;
  for (let i = 0; i < x.length; i++) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    x[i] = ((s >>> 0) / 4294967296) * 2 - 1;
  }
  return x;
}

/** A recorder file: each channel's samples written as 16-bit WAV at `rate`. */
function wav(name: string, channels: Float32Array[], rate = SYNC_RATE): string {
  const file = path.join(dir, name);
  const n = channels[0]!.length;
  const inter = new Float32Array(n * channels.length);
  channels.forEach((c, ch) => {
    for (let i = 0; i < n; i++) inter[i * channels.length + ch] = c[i]!;
  });
  execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "f32le", "-ar", String(rate), "-ac", String(channels.length), "-i", "pipe:0", "-c:a", "pcm_s16le", file], {
    input: Buffer.from(inter.buffer),
  });
  return file;
}

/** Talk, pause, talk: a tone gated by a square wave. */
function talk(rate: number, seconds: number, freq = 180, gateHz = 0.7): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => {
    const t = i / rate;
    return Math.sin(2 * Math.PI * freq * t) * (Math.sin(2 * Math.PI * gateHz * t) > 0 ? 1 : 0);
  });
}

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("matchPair", () => {
  let long: Float32Array;
  beforeAll(() => {
    long = noise(1, 60);
  });

  it("matches a pair whose sound starts 15 s later in the other file, and the offset flips with the order", async () => {
    const b = wav("long.wav", [long]);
    const a = wav("clip.wav", [long.subarray(15 * SYNC_RATE, 35 * SYNC_RATE)]);
    const m = await matchPair(a, b);
    expect(m).not.toBeNull();
    expect(m!.offset_s).toBeCloseTo(15, 2);
    expect(m!.score).toBeGreaterThan(0.9);
    expect((await matchPair(b, a))!.offset_s).toBeCloseTo(-15, 2);
  });

  it("streams in bounded overlapping chunks and produces the same match as full-buffer correlation", async () => {
    const b = wav("long-stream.wav", [long]);
    const a = wav("clip-stream.wav", [long.subarray(27 * SYNC_RATE, 45 * SYNC_RATE)]);
    const full = await matchPair(a, b);
    const chunked = await matchPair(a, b, undefined, { chunkS: 10 });
    expect(full).not.toBeNull();
    expect(chunked).not.toBeNull();
    expect(chunked!.offset_s).toBeCloseTo(full!.offset_s, 2);
    expect(chunked!.score).toBeGreaterThan(0.85);
    const flipped = await matchPair(b, a, undefined, { chunkS: 10 });
    expect(flipped).not.toBeNull();
    expect(flipped!.offset_s).toBeCloseTo(-27, 2);
  });

  it("rejects unrelated pairs", async () => {
    const b = wav("long.wav", [long]);
    const a = wav("other.wav", [noise(2, 20)]);
    expect(await matchPair(a, b)).toBeNull();
  });

  it("rejects separate retakes that share a brief loud burst or speech cadence", async () => {
    // Two separate takes with independent audio plus a brief identical clap/burst in the middle
    const take1 = noise(10, 20).map((v) => v * 0.15);
    const take2 = noise(11, 20).map((v) => v * 0.15);
    const burst = noise(12, 0.2).map((v) => v * 0.9);
    take1.set(burst, 5 * SYNC_RATE);
    take2.set(burst, 11 * SYNC_RATE);
    expect(await matchPair(wav("retake1.wav", [take1]), wav("retake2.wav", [take2]))).toBeNull();
  });
});

describe("voiceChannel", () => {
  const rate = 16000;
  const speech = talk(rate, 60);
  // the close mic hears the talker loudly over a quiet floor; the room mic hears the same talk late and
  // quiet over a loud floor, so its gaps are never silent
  const floorA = noise(3, 60, rate);
  const floorB = noise(4, 60, rate);
  const close = speech.map((x, i) => x * 0.3 + floorA[i]! * 0.0005);
  const room = speech.map((_, i) => speech[(i - 400 + speech.length) % speech.length]! * 0.2 + floorB[i]! * 0.02);

  it("picks the closest mic's channel, whichever side it is on", async () => {
    expect(await voiceChannel(wav("close-left.wav", [close, room], rate))).toBe(0);
    expect(await voiceChannel(wav("close-right.wav", [room, close], rate))).toBe(1);
  });

  it("detects independent dual-channel stereo podcast mics and preserves stereo instead of dropping one speaker", async () => {
    // Speaker A on L (180 Hz, 0.7 Hz cadence) and Speaker B on R (293 Hz, 1.13 Hz cadence): both > -30 dB, |r| ~ 0
    const spA = talk(rate, 60, 180, 0.7).map((x, i) => x * 0.3 + floorA[i]! * 0.001);
    const spB = talk(rate, 60, 293, 1.13).map((x, i) => x * 0.28 + floorB[i]! * 0.001);
    expect(await voiceChannel(wav("dual-podcast.wav", [spA, spB], rate))).toBe("stereo");
    expect(voiceChannelArgs("stereo")).toEqual(["-ac", "2"]);
    expect(voiceChannelArgs(0)).toEqual(["-af", "pan=mono|c0=c0"]);
    expect(voiceChannelArgs(null)).toEqual(["-ac", "1"]);

    // Turn-taking dual-channel interview: Speaker A talks in first half of windows, Speaker B in second half
    const turnL = Float32Array.from({ length: 60 * rate }, (_, i) => {
      const t = i / rate;
      const on = Math.floor(t / 15) % 2 === 0;
      return on ? 0.3 * Math.sin(2 * Math.PI * 195 * t) : 0;
    });
    const turnR = Float32Array.from({ length: 60 * rate }, (_, i) => {
      const t = i / rate;
      const on = Math.floor(t / 15) % 2 === 1;
      return on ? 0.28 * Math.sin(2 * Math.PI * 265 * t) : 0;
    });
    expect(await voiceChannel(wav("dual-turn-taking.wav", [turnL, turnR], rate))).toBe("stereo");
  });

  it("still picks the dominant channel when the other channel is dead/noise-only or > 18 dB quieter", async () => {
    const deadNoise = floorB.map((v) => v * 0.001); // ~ -60 dB noise floor (< -38 dB)
    expect(await voiceChannel(wav("dead-right.wav", [close, deadNoise], rate))).toBe(0);
    expect(await voiceChannel(wav("dead-left.wav", [deadNoise, close], rate))).toBe(1);

    // Right channel is 24 dB quieter than left (> 18 dB gap)
    const veryQuiet = talk(rate, 60, 293, 1.13).map((v) => v * 0.015);
    expect(await voiceChannel(wav("quiet-right.wav", [close, veryQuiet], rate))).toBe(0);
  });

  it("is null for one channel and for two channels carrying the same sound", async () => {
    expect(await voiceChannel(wav("mono.wav", [close], rate))).toBeNull();
    expect(await voiceChannel(wav("same.wav", [close, close], rate))).toBeNull();
  });

  it("the energy read takes the voice channel alone, not a mix of the two", async () => {
    // left silent, right a 0.5 tone for 0-1 s and 2-3 s: the mix would read half as loud
    const tone = Float32Array.from({ length: 3 * SYNC_RATE }, (_, i) => (i >= SYNC_RATE && i < 2 * SYNC_RATE ? 0 : 0.5 * Math.sin((2 * Math.PI * 440 * i) / SYNC_RATE)));
    const e = await readEnergy(wav("stereo-tone.wav", [new Float32Array(tone.length), tone]));
    expect(e[50]).toBeCloseTo(0.5 / Math.SQRT2, 2);
  });
});

describe("rolls: a camera take with its separate mic and second camera", () => {
  const H = 3_600_000;
  const srcs = [
    { id: "cam", picture: true, capturedAt: 0, duration: 60 },
    { id: "osmo", picture: true, capturedAt: 5_000, duration: 60 },
    { id: "far", picture: true, capturedAt: 5 * H, duration: 60 },
    { id: "mic", picture: false, duration: 600 },
  ];

  it("compares clock-overlapping cameras first, then far/mis-set-clock cameras, then each mic with each camera", () => {
    expect(pairsToTry(srcs)).toEqual([
      ["cam", "osmo"],
      ["cam", "far"],
      ["osmo", "far"],
      ["cam", "mic"],
      ["osmo", "mic"],
      ["far", "mic"],
    ]);
    // the same pairs whatever order the sources come in
    expect(pairsToTry([...srcs].reverse())).toEqual(pairsToTry(srcs));
  });

  it("gives a camera the mic and the angle whose sound matched, and marks them as under it", () => {
    const m = (offset_s: number) => ({ offset_s, score: 0.9 });
    const { rolls, under } = rollsOf(srcs, { "cam~mic": m(12.5), "osmo~mic": m(17.5), "far~mic": null, "cam~osmo": m(-5) });
    // the angle, being under the first camera, takes no mic of its own: it plays with the first camera's
    expect(rolls).toEqual({ cam: { mic: { id: "mic", offset_s: 12.5 }, angles: [{ id: "osmo", offset_s: -5 }] } });
    expect([...under].sort()).toEqual(["mic", "osmo"]);
    expect(rollsOf(srcs, {})).toEqual({ rolls: {}, under: new Set() });
    // one long mic under two camera takes: each plays it at its own moment
    expect(rollsOf(srcs, { "cam~mic": m(12.5), "far~mic": m(300) }).rolls).toEqual({ cam: { mic: { id: "mic", offset_s: 12.5 } }, far: { mic: { id: "mic", offset_s: 300 } } });
    // weak cached scores from older sync runs (below MIN_SCORE) are ignored instead of falsely pairing cameras
    expect(rollsOf(srcs, { "cam~osmo": { offset_s: 1.2, score: 0.14 } })).toEqual({ rolls: {}, under: new Set() });
  });

  it("lifts APART_S for mis-set camera clocks when audio correlation >= STRONG_SCORE, and rejects moderate scores", () => {
    // Clock is 5 hours off, weak/moderate correlation (0.40 < STRONG_SCORE) is rejected
    expect(rollsOf(srcs, { "cam~far": { offset_s: 12, score: STRONG_SCORE - 0.15 } })).toEqual({ rolls: {}, under: new Set() });
    // Strong correlation (>= STRONG_SCORE) pairs the mis-set clock camera cleanly as an angle
    const strong = rollsOf(srcs, { "cam~far": { offset_s: 12, score: 0.82 } });
    expect(strong.rolls).toEqual({ cam: { angles: [{ id: "far", offset_s: 12 }] } });
    expect([...strong.under]).toEqual(["far"]);
  });

  it("caches alternating FFT twiddle tables in a bounded LRU map without thrashing", async () => {
    const { twiddles, TWIDDLE_CACHE_MAX } = await import("./sync");
    expect(TWIDDLE_CACHE_MAX).toBe(8);
    // Alternating two FFT sizes returns the exact cached object instances (no rebuilds)
    const a1 = twiddles(256);
    const b1 = twiddles(512);
    expect(twiddles(256)).toBe(a1);
    expect(twiddles(512)).toBe(b1);

    // Explicit LRU eviction check: pin 1024, fill TWIDDLE_CACHE_MAX - 1 other sizes -> 1024 stays; touch others + insert 1 more -> 1024 evicts
    const pinned = twiddles(1024);
    const others = [16, 32, 64, 128, 256, 512, 2048];
    for (const n of others) twiddles(n);
    expect(twiddles(1024)).toBe(pinned);
    for (const n of others) twiddles(n);
    twiddles(4096);
    expect(twiddles(1024)).not.toBe(pinned);
  });
});
