/**
 * Waveforms for the timelines' audio lanes: an audio file's loudest sample (`peak`) and its loudness (`rms`) in every
 * 1/600 s, 0..1, decoded once per URL (at 8 kHz: enough for peaks, light on memory). 600 a second is the editor's
 * closest zoom, so each px column has its own value there; a 5 min song takes about 1.4 MB.
 */
export const PEAKS_PER_SECOND = 600;
/** Default ceiling for full-file WebAudio decodes (30 MB) so long videos never OOM WKWebView or browser tabs. */
export const DEFAULT_MAX_BYTES = 30 * 1024 * 1024;
/** Bounded LRU entry cap for decoded waveform levels. */
export const MAX_CACHE_ENTRIES = 20;

export interface Levels {
  peak: Float32Array;
  rms: Float32Array;
  /** samples per second of peak/rms (defaults to PEAKS_PER_SECOND when omitted) */
  perSecond?: number;
}

const cache = new Map<string, Promise<Levels>>();
const peakRates = new WeakMap<Float32Array, number>();
/** Bounded permanent skip cache for URLs that already exceeded a byte cap (avoids repeated 30 MB re-fetches). */
const MAX_TOO_BIG_ENTRIES = 200;
const tooBigLimit = new Map<string, number>();

export class TooBigError extends Error {
  constructor() {
    super("too big");
    this.name = "TooBigError";
  }
}

function noteTooBig(url: string, limit: number): void {
  const prev = tooBigLimit.get(url) ?? 0;
  if (tooBigLimit.has(url)) tooBigLimit.delete(url);
  tooBigLimit.set(url, Math.max(prev, limit));
  while (tooBigLimit.size > MAX_TOO_BIG_ENTRIES) {
    const oldest = tooBigLimit.keys().next().value;
    if (oldest !== undefined) tooBigLimit.delete(oldest);
  }
}

function isKnownTooBig(url: string, maxBytes?: number): boolean {
  const limit = maxBytes ?? DEFAULT_MAX_BYTES;
  const known = tooBigLimit.get(url);
  return known !== undefined && known >= limit;
}

/** Sample rate (peaks/sec) of a Float32Array returned by peaks(), wavePeaks(), or loudest(). */
export const peakRate = (data: Float32Array): number => peakRates.get(data) ?? PEAKS_PER_SECOND;

function cacheGet(url: string): Promise<Levels> | undefined {
  const hit = cache.get(url);
  if (hit) {
    cache.delete(url);
    cache.set(url, hit);
  }
  return hit;
}

/** Reads a fetch response into an ArrayBuffer while enforcing a hard byte cap even when Content-Length is missing. */
export async function readCappedBuffer(res: Response, limit: number, stop: AbortController): Promise<ArrayBuffer> {
  const declared = res.headers?.get?.("content-length") ?? null;
  if (declared !== null) {
    const len = Number(declared);
    if (!Number.isFinite(len) || len > limit) {
      stop.abort();
      throw new TooBigError();
    }
  }
  if (!res.body?.getReader) {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > limit) {
      stop.abort();
      throw new TooBigError();
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => {});
        stop.abort();
        throw new TooBigError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out.buffer;
}

/** A file's levels: fetched and decoded. `maxBytes`: defaults to DEFAULT_MAX_BYTES so huge videos are never read whole. */
async function read(url: string, maxBytes: number | undefined, stop: AbortController, low = false): Promise<Levels> {
  const limit = maxBytes ?? DEFAULT_MAX_BYTES;
  if (isKnownTooBig(url, limit)) throw new TooBigError();
  // the Mac app's local files answer any page (Access-Control-Allow-Origin *), which WebKit refuses with credentials
  const res = await fetch(url, { credentials: url.startsWith("ctlocal:") ? "omit" : "include", signal: stop.signal, ...(low ? { priority: "low" as const } : {}) });
  if (!res.ok) throw new Error(`${res.status}`);
  let buf: ArrayBuffer;
  try {
    buf = await readCappedBuffer(res, limit, stop);
  } catch (e) {
    if (e instanceof TooBigError) noteTooBig(url, limit);
    throw e;
  }
  const audio = await new OfflineAudioContext(1, 1, 8000).decodeAudioData(buf);
  return levelsOf(Array.from({ length: audio.numberOfChannels }, (_, c) => audio.getChannelData(c)), audio.sampleRate);
}

const kept = (url: string, p: Promise<Levels>) => {
  if (cache.has(url)) cache.delete(url);
  cache.set(url, p);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  p.catch(() => {
    if (cache.get(url) === p) cache.delete(url);
  });
  return p;
};

/** `maxBytes`: ceiling for full-file download/decode (defaults to DEFAULT_MAX_BYTES). */
export function levels(url: string, maxBytes?: number): Promise<Levels> {
  if (isKnownTooBig(url, maxBytes)) return Promise.reject(new TooBigError());
  return cacheGet(url) ?? kept(url, read(url, maxBytes, new AbortController()));
}

/** Pre-computed waveform JSON ({ perSecond, peaks } or { duration, peaks }) from the server: ~2-16 KB, instant, no full-file decode. */
export function waveLevels(url: string): Promise<Levels> {
  return cacheGet(url) ?? kept(url, (async () => {
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) throw new Error(`${res.status}`);
    const data = (await res.json()) as { perSecond?: number; duration?: number; peaks?: number[] };
    const rawRate = Number(data?.perSecond);
    const dur = Number(data?.duration);
    const peaks = Array.isArray(data?.peaks) ? data.peaks : [];
    const perSecond = rawRate > 0 ? rawRate : dur > 0 && peaks.length ? peaks.length / dur : 0;
    if (!(perSecond > 0) || !peaks.length) throw new Error("empty wave");
    const peak = Float32Array.from(peaks, (v) => (Number.isFinite(v) && v > 0 ? v : 0));
    peakRates.set(peak, perSecond);
    const rms = Float32Array.from(peak, (v) => v * 0.7);
    return { peak, rms, perSecond };
  })());
}

/** Pre-computed waveform peaks alone (~2-16 KB JSON from /peaks or /wave, never decodes the full media file). */
export const wavePeaks = (url: string): Promise<Float32Array> => waveLevels(url).then((l) => l.peak);

/**
 * Resolves a lightweight server-computed waveform/peaks endpoint for a media URL when available:
 * prefers an explicit `waveUrl`, otherwise derives `/wave` for library media `/play` URLs and `/peaks`
 * for Review `/v/:n/play` or Caption Studio `/clips/:clipId/video` URLs. Returns null for local/blob/other URLs.
 */
export function serverWaveUrl(url: string | null | undefined, explicit?: string | null): string | null {
  if (explicit) return explicit;
  if (!url || url.startsWith("blob:") || url.startsWith("ctlocal:")) return null;
  if (/\/api\/library\/media\/[^/]+\/play(\?|$)/.test(url)) return url.replace(/\/play(\?|$)/, "/wave$1");
  if (/\/v\/\d+\/play(\?|$)/.test(url)) return url.replace(/\/play(\?|$)/, "/peaks$1");
  if (/\/clips\/[^/]+\/video(\?|$)/.test(url)) return url.replace(/\/video(\?|$)/, "/peaks$1");
  return null;
}

// A video file's levels are read only while nothing plays: one file at a time, at low priority, stopped when playback
// starts and read again after. Shared with levels() by URL, so a proxy URL from urlOf is simply what gets read.
type Job = { url: string; maxBytes?: number; done: (l: Levels) => void; fail: (e: unknown) => void };
const queue: Job[] = [];
let holds = 0;
let reading: { stop: AbortController; held: boolean } | null = null;
const waiting: (() => void)[] = [];
const holdListeners = new Set<() => void>();
/** While something plays or the playhead is scrubbed: a promise for when it stops (null: nothing does). The timeline's
 *  pictures wait on it too (nle/thumbs.ts). */
export const whenIdle = (): Promise<void> | null => (holds ? new Promise((r) => waiting.push(r)) : null);
/** Subscribe to holdWaves() activation so background media decoders (thumbs.ts) can abort immediately when playback starts. */
export function onHold(fn: () => void): () => void {
  holdListeners.add(fn);
  return () => void holdListeners.delete(fn);
}
const later = (f: () => void) => (typeof requestIdleCallback === "function" ? requestIdleCallback(f, { timeout: 2000 }) : setTimeout(f, 200));

function pump() {
  if (holds || reading || !queue.length) return;
  const current = (reading = { stop: new AbortController(), held: false });
  later(() => {
    const job = queue.shift();
    if (holds || !job || current.held || current.stop.signal.aborted) {
      if (job) queue.unshift(job);
      if (reading === current) reading = null;
      if (!holds && queue.length) pump();
      return;
    }
    read(job.url, job.maxBytes, current.stop, true).then(job.done, (e) => {
      // stopped for playback/scrub (even if released before fetch rejected): back to the front, read again once idle
      if (current.held && !(e instanceof TooBigError)) queue.unshift(job);
      else job.fail(e);
    }).finally(() => {
      if (reading === current) reading = null;
      pump();
    });
  });
}

/** A video file's levels, read when nothing plays (see above). */
export function idleLevels(url: string, maxBytes?: number): Promise<Levels> {
  if (isKnownTooBig(url, maxBytes)) return Promise.reject(new TooBigError());
  return cacheGet(url) ?? kept(url, new Promise<Levels>((done, fail) => {
    queue.push({ url, maxBytes, done, fail });
    pump();
  }));
}

/** Playback running, or a scrub: the waveform reads stop until the returned function is called. */
export function holdWaves(): () => void {
  holds++;
  if (reading) {
    reading.held = true;
    reading.stop.abort();
  }
  for (const fn of holdListeners) fn();
  let once = false;
  return () => {
    if (once) return;
    once = true;
    holds--;
    if (!holds) for (const f of waiting.splice(0)) f();
    pump();
  };
}

/** The peaks alone (Review's waveforms). */
export const peaks = (url: string, maxBytes?: number): Promise<Float32Array> => levels(url, maxBytes).then((l) => l.peak);

/** The loudest of the channels' samples and their loudness (root mean square) in each 1/PEAKS_PER_SECOND s. */
export function levelsOf(channels: Float32Array[], rate: number): Levels {
  const step = rate / PEAKS_PER_SECOND;
  const len = channels[0]?.length ?? 0;
  const n = Math.ceil(len / step);
  const peak = new Float32Array(n);
  const rms = new Float32Array(n);
  for (const d of channels) {
    for (let i = 0; i < d.length; i++) {
      const k = Math.floor(i / step);
      const v = d[i];
      if (Math.abs(v) > peak[k]) peak[k] = Math.abs(v);
      rms[k] += v * v;
    }
  }
  for (let k = 0; k < n; k++) {
    const count = (Math.min(len, Math.ceil((k + 1) * step)) - Math.ceil(k * step)) * channels.length;
    rms[k] = Math.sqrt(rms[k] / Math.max(1, count));
  }
  return { peak, rms };
}

export const peaksOf = (channels: Float32Array[], rate: number): Float32Array => levelsOf(channels, rate).peak;

/** Several recordings on one lane (two mics): the louder at each moment. */
export function loudest(list: Float32Array[]): Float32Array {
  const out = new Float32Array(Math.max(0, ...list.map((l) => l.length)));
  for (const l of list) for (let i = 0; i < l.length; i++) if (l[i] > out[i]) out[i] = l[i];
  if (list.length) {
    const rate = peakRate(list[0]);
    if (rate !== PEAKS_PER_SECOND) peakRates.set(out, rate);
  }
  return out;
}

/**
 * An SVG path of `data` from second `from` to `to`, mirrored around 0, in a
 * `0 -1 n 2` box (it stretches with the zoom; no redraw). Long spans are
 * thinned to about 4000 points, each the loudest it stands for.
 */
export function wavePath(data: Float32Array, from: number, to: number, peak: number): { d: string; n: number } {
  const rate = peakRate(data);
  const a = Math.max(0, Math.floor(from * rate));
  const b = Math.min(data.length, Math.ceil(to * rate));
  const n = Math.max(1, b - a);
  const per = Math.max(1, Math.ceil(n / 4000));
  const top: string[] = [];
  const bottom: string[] = [];
  for (let i = a; i < b; i += per) {
    let v = 0;
    for (let j = i; j < Math.min(b, i + per); j++) v = Math.max(v, data[j]);
    const y = Math.min(1, Math.sqrt(v / (peak || 1))).toFixed(3); // sqrt: quiet words still show
    top.push(`${i - a},${-y}`);
    bottom.push(`${i - a},${y}`);
  }
  return { d: top.length ? `M${top.join("L")}L${bottom.reverse().join("L")}Z` : "", n };
}

/**
 * The scale a file is drawn on, in dB: its loudest peak is the top (1) and its quiet floor (the loudness most of it is
 * louder than) the bottom, so a song mastered loud, whose peaks are all near the top, still shows its beats in the
 * loudness, and a talk with pauses keeps its quiet words. Kept per file.
 * Computed in O(N) with a 512-bin log-dB histogram (-100..+28 dB, 0.25 dB/bin) instead of sorting a full Float32Array.
 */
const HIST_BINS = 512;
const HIST_MIN_DB = -100;
const HIST_STEP_DB = 0.25;
const scales = new WeakMap<Levels, { top: number; range: number }>();
export function scaleOf(lv: Levels): { top: number; range: number } {
  let s = scales.get(lv);
  if (!s) {
    let top = 0;
    for (let i = 0; i < lv.peak.length; i++) if (lv.peak[i] > top) top = lv.peak[i];
    const bins = new Uint32Array(HIST_BINS);
    let count = 0;
    for (let i = 0; i < lv.rms.length; i++) {
      const v = lv.rms[i];
      if (v > 1e-5) {
        const db = 20 * Math.log10(v);
        const b = Math.max(0, Math.min(HIST_BINS - 1, Math.floor((db - HIST_MIN_DB) / HIST_STEP_DB)));
        bins[b]++;
        count++;
      }
    }
    let floorDb = -60; // 20 * log10(1e-3)
    if (count > 0) {
      const target = Math.floor(count * 0.05);
      let acc = 0;
      for (let b = 0; b < HIST_BINS; b++) {
        acc += bins[b];
        if (acc > target) {
          floorDb = HIST_MIN_DB + (b + 0.5) * HIST_STEP_DB;
          break;
        }
      }
    }
    const topDb = 20 * Math.log10(top || 1);
    const range = Math.max(18, Math.min(54, topDb - floorDb));
    scales.set(lv, (s = { top: topDb, range }));
  }
  return s;
}

/** 0..1 for a level on a file's scale. */
export const heightOf = (v: number, s: { top: number; range: number }) =>
  v > 0 ? Math.max(0, Math.min(1, 1 + (20 * Math.log10(v) - s.top) / s.range)) : 0;

/**
 * Seconds `from` to `to` of a file drawn as Resolve draws a waveform, across a canvas `w` × `h` px: per px column, mirrored
 * about the middle, the peaks lighter and the loudness solid over them.
 */
export function drawWave(g: CanvasRenderingContext2D, lv: Levels, from: number, to: number, w: number, h: number, colors: { peak: string; rms: string }) {
  const s = scaleOf(lv);
  const mid = h / 2;
  const rate = lv.perSecond ?? PEAKS_PER_SECOND;
  const per = ((to - from) * rate) / w;
  const col = (x: number) => {
    const a = Math.max(0, Math.floor(from * rate + x * per));
    const b = Math.min(lv.peak.length, Math.max(a + 1, Math.floor(from * rate + (x + 1) * per)));
    let p = 0;
    let q = 0;
    for (let k = a; k < b; k++) {
      if (lv.peak[k] > p) p = lv.peak[k];
      q += lv.rms[k] * lv.rms[k];
    }
    return [heightOf(p, s), heightOf(Math.sqrt(q / Math.max(1, b - a)), s)];
  };
  const cols = Array.from({ length: Math.ceil(w) }, (_, x) => col(x));
  g.fillStyle = colors.peak;
  cols.forEach(([p], x) => p > 0 && g.fillRect(x, mid - p * mid, 1, Math.max(1, 2 * p * mid)));
  g.fillStyle = colors.rms;
  cols.forEach(([, r], x) => r > 0 && g.fillRect(x, mid - r * mid, 1, Math.max(1, 2 * r * mid)));
}
