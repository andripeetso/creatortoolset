import { spawn } from "node:child_process";
import { ffmpegCommand } from "../ffmpeg-runtime";
import { probe } from "../library/media/probe";
import { ffmpegSlot } from "../library/media/run";

/**
 * Finding recordings' sound in one another, over ffmpeg PCM: matchPair says where one file's sound sits in another
 * (a mic against the camera, or two takes), and voiceChannel says which channel of a recorder file is the voice mic
 * (or "stereo" when both L and R carry independent speech, e.g. a 2-mic split-channel podcast recorder).
 * matchPair streams the longer file in bounded chunks so multi-hour shoots stay well within RAM limits.
 */

/** The rate matchPair works at: 8 kHz is enough for speech and keeps a long track small. */
export const SYNC_RATE = 8000;
/** Schema version for cached audio-sync pairs in analysis.json: bump when matchPair/pairsToTry changes so stale pairs recompute. */
export const PAIRS_VERSION = 3;
/** Default bounded chunk length (seconds) for streaming matchPair correlations (~3.2 MB PCM / ~16 MB FFT per chunk). */
export const MATCH_CHUNK_S = 100;
const WINDOWS = 5; // windows of the shorter file, spread evenly across it
const WIN_S = 20; // seconds per window (less when the shorter file is short)
const AGREE_S = 0.05; // windows within 50 ms of each other count as one offset
const MIN_AGREE = 3;

export interface PairMatch {
  /** Seconds into `b` at `a`'s 0 s (negative when `a` starts after `b` does). */
  offset_s: number;
  /** The weakest agreeing window's normalised correlation: true pairs score high, wrong pairs scatter low. */
  score: number;
}

/** Mono float32 samples of `file`'s first audio stream (or of one `ac` layout), read through the server's ffmpeg limit. */
function decode(
  file: string,
  o: { rate: number; ac: number; start?: number; dur?: number; af?: string; signal?: AbortSignal },
): Promise<Float32Array> {
  const args = ["-v", "error", "-nostdin"];
  if (o.start !== undefined) args.push("-ss", o.start.toFixed(3), "-t", (o.dur ?? 0).toFixed(3));
  args.push("-i", file, "-vn", "-ac", String(o.ac), "-ar", String(o.rate));
  if (o.af) args.push("-af", o.af);
  args.push("-f", "f32le", "pipe:1");
  return ffmpegSlot(
    () =>
      new Promise((resolve, reject) => {
        const p = spawn(ffmpegCommand(), args, { signal: o.signal });
        const chunks: Buffer[] = [];
        let err = "";
        p.stdout.on("data", (d: Buffer) => chunks.push(d));
        p.stderr.on("data", (d) => (err = (err + d.toString()).slice(-2000)));
        p.on("error", reject);
        p.on("close", (code) => {
          if (code !== 0) return reject(new Error(err.trim() || `ffmpeg exited ${code}`));
          const b = Buffer.concat(chunks);
          resolve(new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength - (b.byteLength % 4))));
        });
      }),
  );
}

/**
 * Streams mono float32 PCM from `file` in overlapping bounded chunks of at most `maxChunk` samples (retaining `overlap`
 * samples from the tail of each chunk into the next), so multi-hour files never load whole into RAM.
 */
async function streamChunks(
  file: string,
  o: { rate: number; af?: string; signal?: AbortSignal },
  maxChunk: number,
  overlap: number,
  onChunk: (samples: Float32Array, chunkStart: number) => void,
): Promise<number> {
  const args = ["-v", "error", "-nostdin", "-i", file, "-vn", "-ac", "1", "-ar", String(o.rate)];
  if (o.af) args.push("-af", o.af);
  args.push("-f", "f32le", "pipe:1");
  return ffmpegSlot(async () => {
    const p = spawn(ffmpegCommand(), args, { signal: o.signal, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err = (err + d.toString()).slice(-2000)));
    const done = new Promise<number | null>((resolve, reject) => {
      p.on("error", reject);
      p.on("close", resolve);
    });
    const buf = new Float32Array(maxChunk);
    let fill = 0;
    let chunkStart = 0;
    let totalSamples = 0;
    let carry = Buffer.alloc(0);
    const keep = Math.max(0, Math.min(overlap, maxChunk - 1));
    const flush = (final: boolean) => {
      if (fill === 0) return;
      onChunk(buf.subarray(0, fill), chunkStart);
      if (final) {
        fill = 0;
        return;
      }
      const nextKeep = Math.min(keep, fill);
      const advance = fill - nextKeep;
      if (nextKeep > 0) buf.copyWithin(0, advance, fill);
      chunkStart += advance;
      fill = nextKeep;
    };
    for await (const raw of p.stdout as AsyncIterable<Buffer>) {
      const merged = carry.length ? Buffer.concat([carry, raw]) : raw;
      const wholeBytes = merged.length - (merged.length % 4);
      carry = wholeBytes < merged.length ? Buffer.from(merged.subarray(wholeBytes)) : Buffer.alloc(0);
      const sampleCount = wholeBytes >> 2;
      if (sampleCount === 0) continue;
      // Copy through a DataView-safe aligned view (Buffer byteOffset may not be 4-byte aligned)
      const incoming = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) incoming[i] = merged.readFloatLE(i * 4);
      totalSamples += sampleCount;
      let off = 0;
      while (off < sampleCount) {
        const take = Math.min(maxChunk - fill, sampleCount - off);
        buf.set(incoming.subarray(off, off + take), fill);
        fill += take;
        off += take;
        if (fill === maxChunk) flush(false);
      }
    }
    const code = await done;
    if (code !== 0) throw new Error(err.trim() || `ffmpeg exited ${code}`);
    if (fill > 0 && (chunkStart === 0 || fill > keep)) flush(true);
    return totalSamples;
  });
}

export const TWIDDLE_CACHE_MAX = 8;
const twiddleCache = new Map<number, { n: number; cs: Float64Array; sn: Float64Array }>();

/** cos and sin of 2πk/n for k < n/2, from a bounded LRU cache: a recurrence drifts over a 2^25-point transform. */
export function twiddles(n: number) {
  const hit = twiddleCache.get(n);
  if (hit) {
    twiddleCache.delete(n);
    twiddleCache.set(n, hit);
    return hit;
  }
  const cs = new Float64Array(n >> 1);
  const sn = new Float64Array(n >> 1);
  for (let k = 0; k < n >> 1; k++) {
    cs[k] = Math.cos((2 * Math.PI * k) / n);
    sn[k] = Math.sin((2 * Math.PI * k) / n);
  }
  const entry = { n, cs, sn };
  twiddleCache.set(n, entry);
  if (twiddleCache.size > TWIDDLE_CACHE_MAX) {
    const oldest = twiddleCache.keys().next().value;
    if (oldest !== undefined) twiddleCache.delete(oldest);
  }
  return entry;
}

/** In-place radix-2 FFT over (re, im), length a power of two; `inv` runs the inverse, scaled by 1/n. */
function fft(re: Float64Array, im: Float64Array, inv: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  const { cs, sn } = twiddles(n);
  const sign = inv ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let j = 0; j < half; j++) {
        const wr = cs[j * step]!;
        const wi = sign * sn[j * step]!;
        const a = i + j;
        const b = a + half;
        const vr = re[b]! * wr - im[b]! * wi;
        const vi = re[b]! * wi + im[b]! * wr;
        re[b] = re[a]! - vr;
        im[b] = im[a]! - vi;
        re[a] = re[a]! + vr;
        im[a] = im[a]! + vi;
      }
    }
  }
  if (inv) for (let i = 0; i < n; i++) {
    re[i] = re[i]! / n;
    im[i] = im[i]! / n;
  }
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** The `p`-th percentile of a sorted list, interpolated between neighbours as numpy does. */
function percentile(sorted: number[], p: number): number {
  const at = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

/** Minimum normalized cross-correlation score for a window match (and for cached pairs in rollsOf). */
export const MIN_SCORE = 0.25;
/** Stronger cross-correlation score required to pair two cameras whose clocks are > APART_S apart (or missing clocks). */
export const STRONG_SCORE = 0.55;
/** Minimum peak-to-background-RMS ratio so broadband/ambient noise or repeated takes cannot produce flat false peaks. */
const MIN_SHARPNESS = 6;

/**
 * Where `a`'s sound sits in `b`, or null. Five windows of the shorter file are correlated against the longer one in
 * bounded streamed FFT chunks using normalized cross-correlation; at least 3 of 5 windows must exceed MIN_SCORE, stand
 * clearly above the background correlation floor (MIN_SHARPNESS), and agree on the offset within 50 ms.
 * Band-passed to 100-4000 Hz, the speech band, before matching.
 */
export async function matchPair(a: string, b: string, signal?: AbortSignal, opts?: { chunkS?: number }): Promise<PairMatch | null> {
  const band = { rate: SYNC_RATE, ac: 1, af: "highpass=f=100,lowpass=f=4000", signal };
  const [pa, pb] = await Promise.all([probe(a).catch(() => null), probe(b).catch(() => null)]);
  let durA = pa?.duration ?? 0;
  let durB = pb?.duration ?? 0;
  // Fallback when duration is missing from container metadata
  let prefetchedA: Float32Array | null = null;
  let prefetchedB: Float32Array | null = null;
  if (!(durA > 0) || !(durB > 0)) {
    prefetchedA = await decode(a, band);
    prefetchedB = await decode(b, band);
    durA = prefetchedA.length / SYNC_RATE;
    durB = prefetchedB.length / SYNC_RATE;
  }
  const flip = durA > durB;
  const shortFile = flip ? b : a;
  const longFile = flip ? a : b;
  const shortDur = flip ? durB : durA;
  const longDur = flip ? durA : durB;
  const shortPrefetched = flip ? prefetchedB : prefetchedA;
  if (shortDur < 3 || longDur < 3) return null;

  const shortLenEst = Math.round(shortDur * SYNC_RATE);
  const win = Math.floor(Math.min(WIN_S, shortDur * 0.3) * SYNC_RATE);
  if (win < SYNC_RATE) return null;

  const chunkS = Math.max(WIN_S * 0.5, opts?.chunkS ?? MATCH_CHUNK_S);
  const maxChunkSamples = Math.max(win * 2, Math.round(chunkS * SYNC_RATE));

  // Extract the 5 query windows from the shorter file without loading a multi-hour shorter file whole into RAM.
  const queries: { s: number; c: Float32Array; cn: number }[] = [];
  if (shortPrefetched || shortDur <= Math.max(60, chunkS)) {
    const A = shortPrefetched ?? (await decode(shortFile, band));
    if (A.length < 3 * SYNC_RATE) return null;
    const actualWin = Math.floor(Math.min(WIN_S, (A.length / SYNC_RATE) * 0.3) * SYNC_RATE);
    for (let k = 0; k < WINDOWS; k++) {
      const s = Math.max(0, Math.floor((A.length * (k + 1)) / (WINDOWS + 1) - actualWin / 2));
      if (s + actualWin > A.length) continue;
      const c = A.subarray(s, s + actualWin);
      let cn = 0;
      for (let j = 0; j < c.length; j++) cn += c[j]! * c[j]!;
      if (cn > 1e-9) queries.push({ s, c, cn });
    }
  } else {
    const winDurS = win / SYNC_RATE;
    for (let k = 0; k < WINDOWS; k++) {
      const s = Math.max(0, Math.floor((shortLenEst * (k + 1)) / (WINDOWS + 1) - win / 2));
      const cRaw = await decode(shortFile, { ...band, start: s / SYNC_RATE, dur: winDurS });
      if (cRaw.length < win) continue;
      const c = cRaw.subarray(0, win);
      let cn = 0;
      for (let j = 0; j < win; j++) cn += c[j]! * c[j]!;
      if (cn > 1e-9) queries.push({ s, c, cn });
    }
  }
  if (queries.length < MIN_AGREE) return null;
  const qWin = queries[0]!.c.length;

  // Pick one power-of-two FFT size for every streamed chunk so query FFTs are computed only once.
  const longEst = Math.ceil(longDur * SYNC_RATE) + 1024;
  const effectiveMaxChunk = Math.min(maxChunkSamples, Math.max(qWin * 2, longEst));
  const n = 1 << Math.ceil(Math.log2(effectiveMaxChunk + qWin));
  const exclude = Math.round(AGREE_S * SYNC_RATE);

  const prepped = queries.map((q) => {
    const qr = new Float64Array(n);
    const qi = new Float64Array(n);
    qr.set(q.c);
    fft(qr, qi, false);
    return {
      s: q.s,
      cn: q.cn,
      qr,
      qi,
      bestScore: -Infinity,
      bestPos: -1,
      totalSq: 0,
      totalN: 0,
      bestPeakSq: 0,
      bestPeakN: 0,
    };
  });

  const FBr = new Float64Array(n);
  const FBi = new Float64Array(n);
  const cr = new Float64Array(n);
  const ci = new Float64Array(n);
  const B2 = new Float64Array(effectiveMaxChunk + 1);
  const norm = new Float64Array(effectiveMaxChunk + 1);

  const processChunk = (B: Float32Array, chunkStart: number) => {
    const m = B.length;
    if (m < qWin) return;
    FBr.fill(0);
    FBi.fill(0);
    FBr.set(B);
    fft(FBr, FBi, false);
    B2[0] = 0;
    for (let i = 0; i < m; i++) B2[i + 1] = B2[i]! + B[i]! * B[i]!;
    const maxLag = m - qWin;
    for (const q of prepped) {
      for (let i = 0; i < n; i++) {
        const r = FBr[i]! * q.qr[i]! + FBi[i]! * q.qi[i]!;
        ci[i] = FBi[i]! * q.qr[i]! - FBr[i]! * q.qi[i]!;
        cr[i] = r;
      }
      fft(cr, ci, true);
      let localPos = -1;
      let localBest = -Infinity;
      for (let lag = 0; lag <= maxLag; lag++) {
        const bn = B2[lag + qWin]! - B2[lag]!;
        const sc = bn > 1e-9 ? cr[lag]! / Math.sqrt(q.cn * bn) : 0;
        norm[lag] = sc;
        q.totalSq += sc * sc;
        q.totalN++;
        if (sc > localBest) {
          localBest = sc;
          localPos = lag;
        }
      }
      if (localPos >= 0 && localBest > q.bestScore) {
        let peakSq = 0;
        let peakN = 0;
        const lo = Math.max(0, localPos - exclude);
        const hi = Math.min(maxLag, localPos + exclude);
        for (let lag = lo; lag <= hi; lag++) {
          const v = norm[lag]!;
          peakSq += v * v;
          peakN++;
        }
        q.bestScore = localBest;
        q.bestPos = chunkStart + localPos;
        q.bestPeakSq = peakSq;
        q.bestPeakN = peakN;
      }
    }
  };

  if (prefetchedA && prefetchedB) {
    const longBuf = flip ? prefetchedA : prefetchedB;
    const overlap = qWin - 1;
    for (let off = 0; off < longBuf.length; ) {
      const end = Math.min(longBuf.length, off + effectiveMaxChunk);
      processChunk(longBuf.subarray(off, end), off);
      if (end >= longBuf.length) break;
      off = end - overlap;
    }
  } else {
    await streamChunks(longFile, band, effectiveMaxChunk, qWin - 1, processChunk);
  }

  const hits: { o: number; score: number }[] = [];
  for (const q of prepped) {
    if (q.bestPos < 0 || q.bestScore < MIN_SCORE) continue;
    const bgN = Math.max(0, q.totalN - q.bestPeakN);
    const bgSq = Math.max(0, q.totalSq - q.bestPeakSq);
    const bgRms = bgN > 0 ? Math.sqrt(bgSq / bgN) : 0;
    if (bgRms > 0 && q.bestScore / bgRms < MIN_SHARPNESS) continue;
    hits.push({ o: (q.bestPos - q.s) / SYNC_RATE, score: q.bestScore });
  }
  if (hits.length < MIN_AGREE) return null;
  const agreeing = (h: { o: number }) => hits.filter((g) => Math.abs(g.o - h.o) <= AGREE_S).length;
  const best = hits.reduce((x, h) => (agreeing(h) > agreeing(x) ? h : x));
  const agree = hits.filter((h) => Math.abs(h.o - best.o) <= AGREE_S);
  if (agree.length < MIN_AGREE) return null;
  const off = median(agree.map((h) => h.o));
  return {
    offset_s: Math.round((flip ? -off : off) * 1e4) / 1e4,
    score: Math.round(Math.min(...agree.map((h) => h.score)) * 1e3) / 1e3,
  };
}

/** Result of inspecting a recording's stereo channels: one dominant voice mic (0 or 1), independent dual-mic stereo ("stereo"), or mono/identical (null). */
export type VoiceChannel = 0 | 1 | "stereo" | null;

/** FFmpeg channel selection args for a detected VoiceChannel: preserves stereo for dual-mic recorders instead of deleting one speaker. */
export const voiceChannelArgs = (ch: VoiceChannel): string[] =>
  ch === "stereo" ? ["-ac", "2"] : ch === null ? ["-ac", "1"] : ["-af", `pan=mono|c0=c${ch}`];

const DUAL_MIN_SPEECH_DB = -30;
const DUAL_MAX_CORR = 0.45;
const DEAD_CHANNEL_DB = -38;
const QUIET_CHANNEL_DIFF_DB = 18;

/**
 * Inspects a recorder file's channels across three 20 s windows:
 * - `null`: mono or identical stereo pair (correlation > 0.9 on every window).
 * - `"stereo"`: independent dual-channel speech (both L and R have speech energy > -30 dB, neither is dead/noise-only
 *   or > 18 dB quieter, and cross-channel correlation |r| < 0.45 — typical of 2-mic split-channel podcast/interview recorders).
 * - `0 | 1`: single dominant voice mic (either the other channel is genuinely dead/noise-only < -38 dB or > 18 dB quieter,
 *   or both channels carry the same correlated voice and one mic is closer with a wider speech-to-floor dynamic range).
 */
export async function voiceChannel(file: string, signal?: AbortSignal): Promise<VoiceChannel> {
  const { duration } = await probe(file);
  const same: number[] = [];
  const absCorr: number[] = [];
  const ranges = [0, 0];
  const peakSpeechDb = [-Infinity, -Infinity];
  for (const at of [0.2, 0.5, 0.8]) {
    const x = await decode(file, { rate: 16000, ac: 2, start: Math.max(0, duration * at - 10), dur: 20, signal });
    const frames = x.length >> 1;
    if (frames < 16000) continue;
    const ch = [new Float64Array(frames), new Float64Array(frames)];
    for (let i = 0; i < frames; i++) {
      ch[0]![i] = x[2 * i]!;
      ch[1]![i] = x[2 * i + 1]!;
    }
    const r = correlation(ch[0]!, ch[1]!);
    same.push(r);
    // When one channel is silent during a turn-taking window (NaN correlation), treat overlap correlation as 0.
    absCorr.push(Number.isFinite(r) ? Math.abs(r) : 0);
    for (const c of [0, 1] as const) {
      const db: number[] = [];
      for (let f = 0; f + 320 <= frames; f += 320) {
        let sq = 0;
        for (let i = f; i < f + 320; i++) sq += ch[c]![i]! ** 2;
        db.push(20 * Math.log10(Math.sqrt(sq / 320) + 1e-9));
      }
      db.sort((p, q) => p - q);
      const p95 = percentile(db, 95);
      const p10 = percentile(db, 10);
      if (p95 > peakSpeechDb[c]!) peakSpeechDb[c] = p95;
      ranges[c]! += p95 - p10;
    }
  }
  // a stereo pair of one mic is one sound; NaN (a silent channel) is not "the same"
  if (!same.length || same.every((c) => c > 0.9)) return null;

  const loudDb = Math.max(peakSpeechDb[0]!, peakSpeechDb[1]!);
  const quietDb = Math.min(peakSpeechDb[0]!, peakSpeechDb[1]!);
  const deadOrTooQuiet = quietDb < DEAD_CHANNEL_DB || loudDb - quietDb > QUIET_CHANNEL_DIFF_DB;
  if (deadOrTooQuiet) {
    if (Math.abs(peakSpeechDb[1]! - peakSpeechDb[0]!) > 1) return peakSpeechDb[1]! > peakSpeechDb[0]! ? 1 : 0;
    return ranges[1]! > ranges[0]! ? 1 : 0;
  }

  const meanAbsCorr = absCorr.reduce((acc, v) => acc + v, 0) / absCorr.length;
  if (peakSpeechDb[0]! > DUAL_MIN_SPEECH_DB && peakSpeechDb[1]! > DUAL_MIN_SPEECH_DB && meanAbsCorr < DUAL_MAX_CORR) {
    return "stereo";
  }

  return ranges[1]! > ranges[0]! ? 1 : 0;
}

function correlation(x: Float64Array, y: Float64Array): number {
  const n = x.length;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += x[i]!;
    my += y[i]!;
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i]! - mx;
    const dy = y[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxy / Math.sqrt(sxx * syy);
}

/** A camera take's other recordings of the same moment: the separate mic under it, and a second camera (its angle). */
export interface Roll {
  /** `offset_s`: seconds into the mic at the camera's 0 s */
  mic?: { id: string; offset_s: number };
  /** `offset_s`: seconds into the angle at the camera's 0 s */
  angles?: { id: string; offset_s: number }[];
}

/** One source as pairing reads it: whether it has a picture, and when it was recorded and for how long (seconds). */
export interface PairSource {
  id: string;
  picture: boolean;
  capturedAt?: number;
  duration: number;
}

/** Clock-overlap tolerance (seconds): pairs within this need MIN_SCORE; pairs farther apart (e.g. mis-set camera clocks or multi-hour shoots) are still compared and accepted when audio correlation >= STRONG_SCORE. */
export const APART_S = 3600;

function clocksNear(a: PairSource, b: PairSource): boolean {
  return (
    a.capturedAt !== undefined &&
    b.capturedAt !== undefined &&
    a.capturedAt / 1000 < b.capturedAt / 1000 + b.duration + APART_S &&
    b.capturedAt / 1000 < a.capturedAt / 1000 + a.duration + APART_S
  );
}

/**
 * The pairs whose sound is compared, the camera first: clock-overlapping camera takes first, then far/unknown-clock
 * camera pairs (so mis-set camera clocks and multi-hour shoots can still sync on a strong audio peak), then each
 * sound-only recording against each camera take. Order is deterministic regardless of input order.
 */
export function pairsToTry(srcs: PairSource[]): [string, string][] {
  const cams = srcs.filter((s) => s.picture).sort((a, b) => (a.capturedAt ?? Infinity) - (b.capturedAt ?? Infinity) || a.id.localeCompare(b.id));
  const mics = srcs.filter((s) => !s.picture).sort((a, b) => a.id.localeCompare(b.id));
  const nearPairs: [string, string][] = [];
  const farPairs: [string, string][] = [];
  for (let i = 0; i < cams.length; i++) {
    for (let j = i + 1; j < cams.length; j++) {
      const pair: [string, string] = [cams[i]!.id, cams[j]!.id];
      if (clocksNear(cams[i]!, cams[j]!)) nearPairs.push(pair);
      else farPairs.push(pair);
    }
  }
  return [...nearPairs, ...farPairs, ...cams.flatMap((c) => mics.map((m): [string, string] => [c.id, m.id]))];
}

/**
 * The rolls of an edit's sources, from the pairs that matched (matchPair(camera, other), keyed "a~b"): each camera take
 * with its angles (a later camera take whose sound is the same moment) and its mic (the first sound-only recording found
 * in it). One long mic or wide camera can be under several takes. A camera that is another's angle has no roll of its
 * own: its lines are the other's. Camera pairs whose clocks are > APART_S apart (or missing) require STRONG_SCORE.
 */
export function rollsOf(srcs: PairSource[], matched: Record<string, PairMatch | null>): { rolls: Record<string, Roll>; under: Set<string> } {
  const byId = new Map(srcs.map((s) => [s.id, s]));
  const rolls: Record<string, Roll> = {};
  const under = new Set<string>();
  for (const [a, b] of pairsToTry(srcs)) {
    const m = matched[`${a}~${b}`];
    const sa = byId.get(a);
    const sb = byId.get(b);
    if (!m || !sa || !sb || under.has(a)) continue;
    const minNeeded = sa.picture && sb.picture && !clocksNear(sa, sb) ? STRONG_SCORE : MIN_SCORE;
    if (m.score < minNeeded) continue;
    const r = rolls[a] ?? {};
    if (!sb.picture) {
      if (r.mic) continue;
      r.mic = { id: b, offset_s: m.offset_s };
    } else {
      // a camera with angles of its own stays a camera
      if (rolls[b]) continue;
      (r.angles ??= []).push({ id: b, offset_s: m.offset_s });
    }
    rolls[a] = r;
    under.add(b);
  }
  return { rolls, under };
}
