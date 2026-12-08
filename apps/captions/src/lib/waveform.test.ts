import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_BYTES,
  MAX_CACHE_ENTRIES,
  PEAKS_PER_SECOND,
  heightOf,
  holdWaves,
  idleLevels,
  levels,
  levelsOf,
  loudest,
  peakRate,
  peaks,
  scaleOf,
  serverWaveUrl,
  waveLevels,
  wavePath,
  wavePeaks,
} from "./waveform";

describe("waveform levels", () => {
  it("keeps each bucket's loudest sample and its loudness, over every channel", () => {
    const rate = PEAKS_PER_SECOND * 4;
    const left = new Float32Array([0.5, -0.5, 0.5, -0.5, 0, 0, 0, 0.1]);
    const right = new Float32Array([0.5, -0.5, 0.5, -0.5, 0, 0, 0, -0.9]);
    const lv = levelsOf([left, right], rate);
    expect(Array.from(lv.peak).map((v) => +v.toFixed(2))).toEqual([0.5, 0.9]);
    expect(lv.rms[0]).toBeCloseTo(0.5, 5);
    expect(lv.rms[1]).toBeCloseTo(Math.sqrt((0.01 + 0.81) / 8), 5);
  });

  it("a song mastered loud still shows its beats: the scale runs from its peak down to its quiet floor", () => {
    // a beat every 10 buckets at -8 dB loudness, -18 dB between, every peak near the top
    const n = 600;
    const lv = {
      peak: new Float32Array(n).fill(0.95),
      rms: Float32Array.from({ length: n }, (_, i) => (i % 10 < 3 ? 0.4 : 0.125)),
    };
    const s = scaleOf(lv);
    const beat = heightOf(0.4, s);
    const between = heightOf(0.125, s);
    expect(heightOf(0.95, s)).toBe(1);
    expect(beat - between).toBeGreaterThan(0.4);
    expect(between).toBeGreaterThanOrEqual(0);
    expect(heightOf(0, s)).toBe(0);
  });

  it("scales large buffers in O(N) via histogram with accurate beat contrast", () => {
    const n = 100_000;
    const peak = new Float32Array(n).fill(0.9);
    const rms = new Float32Array(n);
    for (let i = 0; i < n; i++) rms[i] = i % 10 < 2 ? 0.5 : 0.05;
    const s = scaleOf({ peak, rms });
    expect(s.top).toBeCloseTo(20 * Math.log10(0.9), 2);
    expect(heightOf(0.5, s) - heightOf(0.05, s)).toBeGreaterThan(0.5);
  });
});

describe("a video file's waveform", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("is read only while nothing plays, one file at a time, stopped by playback and shared by URL", async () => {
    const asked: string[] = [];
    const aborts: string[] = [];
    vi.stubGlobal("requestIdleCallback", (f: () => void) => setTimeout(f, 0));
    vi.stubGlobal("fetch", (u: string, o: RequestInit) => new Promise((done, fail) => {
      asked.push(u);
      o.signal?.addEventListener("abort", () => (aborts.push(u), fail(new DOMException("stopped", "AbortError"))));
      setTimeout(() => done({ ok: true, headers: new Headers({ "content-length": "8" }), arrayBuffer: async () => new ArrayBuffer(8) }), 30);
    }));
    vi.stubGlobal("OfflineAudioContext", class {
      decodeAudioData = async () => ({ numberOfChannels: 1, sampleRate: 8000, getChannelData: () => new Float32Array(80).fill(0.5) });
    });
    const tick = () => new Promise((done) => setTimeout(done, 5));
    const release = holdWaves();
    const a = idleLevels("/tiny/a.mov", 100);
    const b = idleLevels("/tiny/b.mov", 100);
    await tick();
    expect(asked).toEqual([]); // playing: nothing read
    release();
    await tick();
    expect(asked).toEqual(["/tiny/a.mov"]); // one at a time
    const again = holdWaves(); // playback starts: the read stops
    await tick();
    expect(aborts).toEqual(["/tiny/a.mov"]);
    again();
    expect((await a).peak[0]).toBeCloseTo(0.5);
    expect(asked).toEqual(["/tiny/a.mov", "/tiny/a.mov", "/tiny/b.mov"].slice(0, asked.length));
    await b;
    expect(asked).toEqual(["/tiny/a.mov", "/tiny/a.mov", "/tiny/b.mov"]);
    // the same file's levels for anyone else, not read again
    expect(await levels("/tiny/a.mov")).toBe(await a);
    expect(asked).toHaveLength(3);
  });

  it("caps downloads by Content-Length and by streamed bytes when Content-Length is missing", async () => {
    vi.stubGlobal("OfflineAudioContext", class {
      decodeAudioData = async () => ({ numberOfChannels: 1, sampleRate: 8000, getChannelData: () => new Float32Array(80).fill(0.4) });
    });
    // Content-Length above default 30 MB cap
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      headers: new Headers({ "content-length": String(DEFAULT_MAX_BYTES + 1) }),
      arrayBuffer: async () => new ArrayBuffer(8),
    })));
    await expect(peaks("/cap/too-big-header.mp4")).rejects.toThrow("too big");

    // No Content-Length, streaming chunks exceed explicit 16-byte cap
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(stream, { status: 200 })));
    await expect(peaks("/cap/too-big-stream.mp4", 16)).rejects.toThrow("too big");
    expect(cancelled).toBe(true);
  });

  it("evicts least-recently-used entries once the cache exceeds MAX_CACHE_ENTRIES", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: string) => {
      asked.push(u);
      return { ok: true, headers: new Headers({ "content-length": "8" }), arrayBuffer: async () => new ArrayBuffer(8) };
    }));
    vi.stubGlobal("OfflineAudioContext", class {
      decodeAudioData = async () => ({ numberOfChannels: 1, sampleRate: 8000, getChannelData: () => new Float32Array(80).fill(0.3) });
    });
    for (let i = 0; i < MAX_CACHE_ENTRIES; i++) {
      await levels(`/lru/${i}.mp4`);
    }
    // touch /lru/0.mp4 so /lru/1.mp4 becomes the oldest
    await levels("/lru/0.mp4");
    expect(asked.filter((u) => u === "/lru/0.mp4")).toHaveLength(1);
    // adding one more evicts /lru/1.mp4, keeps /lru/0.mp4
    await levels("/lru/extra.mp4");
    await levels("/lru/0.mp4");
    expect(asked.filter((u) => u === "/lru/0.mp4")).toHaveLength(1);
    await levels("/lru/1.mp4");
    expect(asked.filter((u) => u === "/lru/1.mp4")).toHaveLength(2);
  });

  it("loads server /peaks JSON with custom perSecond rate and preserves it in loudest and wavePath", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ perSecond: 25, peaks: [0.1, 0.8, 0.4, 0.9, 0.2] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const p = await wavePeaks("/api/review/assets/a1/v/1/peaks");
    expect(peakRate(p)).toBe(25);
    expect(p.length).toBe(5);
    // cached on repeat
    expect(await wavePeaks("/api/review/assets/a1/v/1/peaks")).toBe(p);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // loudest preserves the 25 peaks/sec rate
    const mixed = loudest([p, p]);
    expect(peakRate(mixed)).toBe(25);
    // wavePath maps seconds using 25 peaks/sec (0..0.2s spans all 5 peaks)
    const { d, n } = wavePath(p, 0, 0.2, 50);
    expect(n).toBe(5);
    expect(d.startsWith("M0,")).toBe(true);
    expect(d.endsWith("Z")).toBe(true);
  });

  it("re-queues cleanly on quick hold+release during active fetch or pending idle callback without poisoning cache or deadlocking", async () => {
    const asked: string[] = [];
    const idleCallbacks: Array<() => void> = [];
    vi.stubGlobal("requestIdleCallback", (f: () => void) => {
      idleCallbacks.push(f);
      return idleCallbacks.length;
    });
    vi.stubGlobal("OfflineAudioContext", class {
      decodeAudioData = async () => ({ numberOfChannels: 1, sampleRate: 8000, getChannelData: () => new Float32Array(80).fill(0.6) });
    });

    // Case 1: hold+release while later() callback is still pending (must not deadlock queue)
    vi.stubGlobal("fetch", vi.fn(async (u: string) => {
      asked.push(u);
      return { ok: true, headers: new Headers({ "content-length": "8" }), arrayBuffer: async () => new ArrayBuffer(8) };
    }));
    const pendingPromise = idleLevels("/race/pending-idle.mov", 100);
    const releasePending = holdWaves();
    releasePending(); // released BEFORE first idle callback runs
    while (idleCallbacks.length) {
      const cb = idleCallbacks.shift()!;
      cb();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect((await pendingPromise).peak[0]).toBeCloseTo(0.6);
    expect(asked).toEqual(["/race/pending-idle.mov"]);

    // Case 2: hold+release during active fetch, where fetch rejects AFTER release() already ran
    let firstFetchAttempt = true;
    vi.stubGlobal("fetch", (u: string, o: RequestInit) => new Promise((done, fail) => {
      asked.push(u);
      if (firstFetchAttempt) {
        firstFetchAttempt = false;
        o.signal?.addEventListener("abort", () => {
          // reject on a later tick, after release() has already decremented holds to 0
          setTimeout(() => fail(new DOMException("stopped", "AbortError")), 10);
        });
        return;
      }
      done({ ok: true, headers: new Headers({ "content-length": "8" }), arrayBuffer: async () => new ArrayBuffer(8) });
    }));
    const quickPromise = idleLevels("/race/quick-scrub.mov", 100);
    // run idle callback so fetch starts
    idleCallbacks.shift()!();
    const releaseQuick = holdWaves();
    releaseQuick(); // holds is now 0 BEFORE fetch's abort rejection arrives
    await new Promise((r) => setTimeout(r, 25));
    while (idleCallbacks.length) {
      const cb = idleCallbacks.shift()!;
      cb();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect((await quickPromise).peak[0]).toBeCloseTo(0.6);
    expect(asked.filter((u) => u === "/race/quick-scrub.mov")).toHaveLength(2);
  });

  it("permanently skips URLs that exceeded the byte cap without re-fetching", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      headers: new Headers({ "content-length": String(DEFAULT_MAX_BYTES + 10) }),
      arrayBuffer: async () => new ArrayBuffer(8),
    }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("requestIdleCallback", (f: () => void) => setTimeout(f, 0));

    await expect(peaks("/cap/permanent-skip.mp4")).rejects.toThrow("too big");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Repeat calls via peaks(), levels(), and idleLevels() must reject immediately with zero fetches
    await expect(peaks("/cap/permanent-skip.mp4")).rejects.toThrow("too big");
    await expect(levels("/cap/permanent-skip.mp4")).rejects.toThrow("too big");
    await expect(idleLevels("/cap/permanent-skip.mp4")).rejects.toThrow("too big");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("derives server waveform/peaks endpoints from media URLs and supports duration-based peaks JSON", async () => {
    expect(serverWaveUrl("/api/library/media/v123/play", "/custom/wave")).toBe("/custom/wave");
    expect(serverWaveUrl("/api/library/media/v123/play")).toBe("/api/library/media/v123/wave");
    expect(serverWaveUrl("/api/library/media/v123/play?t=1")).toBe("/api/library/media/v123/wave?t=1");
    expect(serverWaveUrl("/api/review/assets/a1/v/2/play?c=9")).toBe("/api/review/assets/a1/v/2/peaks?c=9");
    expect(serverWaveUrl("/api/projects/p1/clips/c1/video?ready=1")).toBe("/api/projects/p1/clips/c1/peaks?ready=1");
    expect(serverWaveUrl("blob:local")).toBeNull();
    expect(serverWaveUrl("/raw/file.mp4")).toBeNull();
    expect(serverWaveUrl(null)).toBeNull();

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ duration: 2, peaks: [0.2, 0.4, 0.8, 0.6] }), { status: 200 })));
    const lvl = await waveLevels("/api/projects/p1/clips/c1/peaks");
    expect(lvl.perSecond).toBe(2);
    expect(lvl.peak.length).toBe(4);
    expect(peakRate(lvl.peak)).toBe(2);
  });
});

