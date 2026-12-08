// The viewer's second picture source: a file's frames decoded here (WebCodecs, demuxed by mediabunny over Range reads)
// and kept as textures on the graphics card (gl-stage.ts keep), so a frame seen or about to be seen is drawn at once,
// with no seek. A file this decoder refuses stays on its <video> element (NlePlayer), silently, for the session.
// Off unless `localStorage["nle.frames"] === "1"` (frameSourceOn).

import { ALL_FORMATS, EncodedPacketSink, Input, UrlSource, type EncodedPacket } from "mediabunny";
import type { KeptPicture } from "./gl-stage";

/** The development switch (no on-screen text): "1" turns the frame source on. */
export function frameSourceOn(): boolean {
  try {
    return globalThis.localStorage?.getItem("nle.frames") === "1";
  } catch {
    return false;
  }
}

/** Default byte budget over every file's kept frames (about 380 frames at 960×540), sized for a 16 GB machine. */
export const FRAME_BUDGET = 768 * 1024 * 1024;
export const FRAME_BUDGET_MIN = 128 * 1024 * 1024;
export const FRAME_BUDGET_MAX = 1536 * 1024 * 1024;

/**
 * Adapts the frame-cache byte budget to available device memory hints (`navigator.deviceMemory` in GB when exposed),
 * clamped to `[FRAME_BUDGET_MIN, FRAME_BUDGET_MAX]`, keeping `FRAME_BUDGET` as the default on 16 GB machines and
 * browsers that do not expose `deviceMemory`.
 */
export function adaptiveFrameBudget(opts?: { deviceMemory?: number }): number {
  const mem =
    opts && "deviceMemory" in opts
      ? opts.deviceMemory
      : typeof navigator !== "undefined"
        ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
        : undefined;
  if (typeof mem !== "number" || !Number.isFinite(mem) || mem <= 0) return FRAME_BUDGET;
  const scaled = Math.round(FRAME_BUDGET * (mem / 16));
  return Math.max(FRAME_BUDGET_MIN, Math.min(FRAME_BUDGET_MAX, scaled));
}

/** how far ahead of the last decoded frame a wanted frame may be before the decoder starts again at a keyframe */
const REACH_S = 1;
/** Main-thread fallback time-slice budget (ms) when off-main-thread worker decoding is unavailable or disabled. */
const SLICE_MS = 4;
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** A decoded frame accepted by the host GPU uploader: VideoFrame on the main thread or ImageBitmap from the worker. */
export type DecodedFrame = VideoFrame | ImageBitmap;

export type FrameWorkerIn =
  | { type: "open"; url: string; maxSide: number }
  | { type: "ask"; lo: number; hi: number; group: boolean }
  | { type: "prefetch"; lo: number; hi: number }
  | { type: "evict"; us: number }
  | { type: "dispose" };

export type FrameWorkerOut =
  | { type: "ready"; fps: number; turn: number; kw: number; kh: number }
  | { type: "frame"; us: number; bitmap: ImageBitmap }
  | { type: "failed" }
  | { type: "fallback" }
  | { type: "disposed" };

/** Minimal Worker interface so callers/tests can inject a custom worker implementation. */
export interface FrameWorkerLike {
  onmessage: ((ev: { data: FrameWorkerOut }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  postMessage(msg: FrameWorkerIn): void;
  terminate(): void;
}

export interface FrameSourceOptions {
  /** Offload demux + WebCodecs decoding to a module Web Worker when supported (default: true). */
  useWorker?: boolean;
  /** Optional custom worker factory (primarily for tests). */
  createWorker?: () => FrameWorkerLike | null;
}

/** True when this environment supports off-main-thread WebCodecs decoding with transferable ImageBitmaps. */
export function canUseFrameWorker(): boolean {
  return typeof Worker === "function" && typeof createImageBitmap === "function" && typeof VideoDecoder === "function";
}

function defaultCreateWorker(): FrameWorkerLike | null {
  try {
    return new Worker(new URL("./frames-worker.ts", import.meta.url), { type: "module" }) as unknown as FrameWorkerLike;
  } catch {
    return null;
  }
}

/** Index of the last value ≤ `x` in a sorted array, −1 when there is none. */
export function lastAtOrBefore(sorted: readonly number[], x: number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (sorted[m] <= x) {
      ans = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return ans;
}

/**
 * The first moment in [lo, hi] (seconds into the file, one frame period apart) that no kept frame shows, or null. A frame
 * shows from its own time for one frame period; `us` are the kept frames' times in µs, sorted.
 */
export function firstMissing(us: readonly number[], lo: number, hi: number, fps: number): number | null {
  const step = 1 / fps;
  for (let t = lo; t <= hi + 1e-9; t += step) {
    const i = lastAtOrBefore(us, t * 1e6 + 1);
    if (i < 0 || t * 1e6 - us[i] >= 1.5 * step * 1e6) return t;
  }
  return null;
}

/** The kept frames to let go, to get under `budget` bytes: the farthest from the playhead first. Indices into `items`. */
export function pickEvictions(items: { bytes: number; dist: number }[], budget: number): number[] {
  let total = items.reduce((s, x) => s + x.bytes, 0);
  const out: number[] = [];
  for (const i of items.map((_, i) => i).sort((a, b) => items[b].dist - items[a].dist)) {
    if (total <= budget) break;
    out.push(i);
    total -= items[i].bytes;
  }
  return out;
}

/** What a source needs from the viewer: how a decoded frame is kept on the card, the size to keep it at, and a redraw. */
export type FrameHost = {
  keep: (frame: DecodedFrame, turn: number, w: number, h: number) => KeptPicture | null;
  /** the longest side a kept frame is kept at, device px (the viewer draws it no bigger) */
  maxSide: () => number;
  /** a frame was kept: the viewer draws again */
  changed: () => void;
};

/** A stretch of frames the viewer wants (seconds into the file). `group`: then the keyframe group it is in, once kept. */
type Goal = { lo: number; hi: number; group: boolean; grouped: boolean; done: boolean };

export class FrameSource {
  /** true once this file is left to its <video> element for good (no decoder for it, or a demux or decode error) */
  failed = false;
  /** opened: the frames can be asked for */
  ready = false;
  /** seconds into the file the viewer last asked for: eviction keeps what is near it */
  focus = 0;
  bytes = 0;
  private closed = false;
  private input: { dispose(): void } | null = null;
  private sink: EncodedPacketSink | null = null;
  private cfg: VideoDecoderConfig | null = null;
  private dec: VideoDecoder | null = null;
  private turn = 0;
  private kw = 0;
  private kh = 0;
  private fps = 25;
  /** the kept frames' times in µs, sorted, and their textures by time */
  private us: number[] = [];
  private pics = new Map<number, KeptPicture>();
  private goal: Goal | null = null;
  /** a cut's first half second, decoded once the goal is kept */
  private side: Goal | null = null;
  /** the last packet fed to the decoder, and the keyframe the current run started from */
  private last: EncodedPacket | null = null;
  private runStart = -Infinity;
  private eof = false;
  private running = false;
  private worker: FrameWorkerLike | null = null;
  private settleOpen: (() => void) | null = null;

  readonly url: string;
  private host: FrameHost;
  private opts: FrameSourceOptions;

  constructor(url: string, host: FrameHost, opts: FrameSourceOptions = {}) {
    this.url = url;
    this.host = host;
    this.opts = opts;
  }

  /** True while this source is actively decoding on a background Web Worker. */
  get usingWorker(): boolean {
    return this.worker !== null;
  }

  async open(): Promise<void> {
    const wantsWorker = this.opts.useWorker !== false && (!!this.opts.createWorker || canUseFrameWorker());
    if (wantsWorker) {
      const ok = await this.openWorker();
      if (ok || this.closed || this.failed) return;
    }
    await this.openMainThread();
  }

  private openWorker(): Promise<boolean> {
    let w: FrameWorkerLike | null = null;
    try {
      w = this.opts.createWorker ? this.opts.createWorker() : defaultCreateWorker();
    } catch {
      return Promise.resolve(false);
    }
    if (!w) return Promise.resolve(false);
    this.worker = w;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.settleOpen = null;
        resolve(ok);
      };
      this.settleOpen = () => done(false);
      const fallback = () => {
        this.stopWorker();
        if (!settled) {
          done(false);
          return;
        }
        if (this.closed || this.failed) return;
        this.ready = false;
        void this.openMainThread().then(() => {
          if (this.ready && !this.closed && !this.failed && (this.goal || this.side) && !this.running) void this.run();
        });
      };
      w.onerror = () => fallback();
      w.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg || this.closed) {
          if (msg?.type === "frame") msg.bitmap.close();
          return;
        }
        if (msg.type === "ready") {
          this.fps = msg.fps;
          this.turn = msg.turn;
          this.kw = msg.kw;
          this.kh = msg.kh;
          this.ready = true;
          done(true);
        } else if (msg.type === "frame") {
          this.gotDecoded(msg.us, msg.bitmap);
        } else if (msg.type === "failed") {
          this.stopWorker();
          this.fail();
          done(true);
        } else if (msg.type === "fallback") {
          fallback();
        }
      };
      try {
        w.postMessage({ type: "open", url: this.url, maxSide: this.host.maxSide() });
      } catch {
        fallback();
      }
    });
  }

  private async openMainThread(): Promise<void> {
    try {
      if (typeof VideoDecoder === "undefined") throw new Error("no WebCodecs");
      const input = new Input({
        source: new UrlSource(this.url, { requestInit: { credentials: this.url.startsWith("ctlocal:") ? "omit" : "include" } }),
        formats: ALL_FORMATS,
      });
      this.input = input;
      const track = await input.getPrimaryVideoTrack();
      const cfg = await track?.getDecoderConfig();
      if (!track || !cfg) throw new Error("no video track");
      // a config the decoder refuses (H.264 above level 5.2 in WebKit) stays on the element
      const sup = await VideoDecoder.isConfigSupported(cfg);
      if (!sup.supported) throw new Error("config refused");
      this.cfg = sup.config ?? cfg;
      this.fps = (await track.computePacketStats(100)).averagePacketRate || 25;
      this.turn = track.rotation;
      // the upright size: the coded size turned as the rotation says
      const [dw, dh] = [track.displayWidth, track.displayHeight];
      const [uw, uh] = this.turn % 180 ? [dh, dw] : [dw, dh];
      const s = Math.min(1, this.host.maxSide() / Math.max(uw, uh));
      [this.kw, this.kh] = [Math.max(1, Math.round(uw * s)), Math.max(1, Math.round(uh * s))];
      this.sink = new EncodedPacketSink(track);
      this.ready = true;
    } catch {
      this.fail();
    }
  }

  /** The kept frame at or before `t` (seconds into the file), and whether it is the frame to show at `t` (not the one before). */
  at(t: number): { pic: KeptPicture; us: number; exact: boolean } | null {
    const i = lastAtOrBefore(this.us, t * 1e6 + 1000);
    if (i < 0) return null;
    const us = this.us[i];
    return { pic: this.pics.get(us)!, us, exact: t * 1e6 - us < (1.5e6 / this.fps) };
  }

  /** The viewer wants the frames of [lo, hi] now. `group`: and the keyframe group they are in, once they are kept (at rest). */
  ask(lo: number, hi: number, group = false) {
    this.focus = lo;
    this.want(lo, hi, group, false);
  }

  /** A cut's first frames: decoded once what is asked for is kept. */
  prefetch(lo: number, hi: number) {
    this.want(lo, hi, false, true);
  }

  /** Every kept frame: its time's distance from the focus and its size, for the budget. */
  kept(): { us: number; bytes: number; dist: number }[] {
    return this.us.map((us) => ({ us, bytes: this.pics.get(us)!.w * this.pics.get(us)!.h * 4, dist: Math.abs(us / 1e6 - this.focus) }));
  }

  /** Lets go of one kept frame (the budget). */
  evict(us: number) {
    const pic = this.pics.get(us);
    if (!pic) return;
    this.bytes -= pic.w * pic.h * 4;
    pic.free();
    this.pics.delete(us);
    this.us.splice(this.us.indexOf(us), 1);
    this.worker?.postMessage({ type: "evict", us });
  }

  dispose() {
    this.closed = true;
    this.stopWorker();
    this.settleOpen?.();
    this.clear();
    try {
      this.dec?.close();
    } catch {
      // closed already
    }
    this.dec = null;
    this.input?.dispose();
    this.input = null;
    this.ready = false;
  }

  private stopWorker() {
    const w = this.worker;
    if (!w) return;
    this.worker = null;
    w.onerror = null;
    // frames the worker sent before the dispose are still queued here: close them until its "disposed" ack (sent last),
    // then terminate. The timeout is for a worker that never answers; terminate() ends delivery, so it must come after.
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      try {
        w.terminate();
      } catch {
        // ignore
      }
    };
    const timer = setTimeout(end, 500);
    w.onmessage = (ev) => {
      if (ev.data?.type === "frame") ev.data.bitmap.close();
      else if (ev.data?.type === "disposed") end();
    };
    try {
      w.postMessage({ type: "dispose" });
    } catch {
      end();
    }
  }

  private want(lo: number, hi: number, group: boolean, side: boolean) {
    if (!this.ready || this.closed) return;
    const cur = side ? this.side : this.goal;
    if (cur && cur.lo === lo && cur.hi === hi && cur.group === group) return;
    const g: Goal = { lo, hi, group, grouped: false, done: false };
    if (side) this.side = g;
    else this.goal = g;
    if (this.worker) {
      this.worker.postMessage(side ? { type: "prefetch", lo, hi } : { type: "ask", lo, hi, group });
      return;
    }
    if (!this.running) void this.run();
  }

  private fail() {
    this.failed = true;
    this.ready = false;
    this.dispose();
    this.failed = true;
  }

  private clear() {
    for (const us of [...this.us]) this.evict(us);
  }

  private pick(): Goal | null {
    for (const g of [this.goal, this.side]) if (g && !g.done) return g;
    return null;
  }

  private decoder(): VideoDecoder {
    if (!this.dec) this.dec = new VideoDecoder({ output: (f) => this.got(f), error: () => this.fail() });
    return this.dec;
  }

  private got(f: VideoFrame) {
    this.gotDecoded(f.timestamp, f);
  }

  private gotDecoded(us: number, frame: DecodedFrame) {
    const pic = this.closed ? null : this.host.keep(frame, this.turn, this.kw, this.kh);
    frame.close();
    if (!pic) {
      if (!this.closed) this.worker?.postMessage({ type: "evict", us });
      return;
    }
    const old = this.pics.get(us);
    if (old) old.free();
    else this.us.splice(lastAtOrBefore(this.us, us) + 1, 0, us);
    this.pics.set(us, pic);
    this.bytes += pic.w * pic.h * 4 - (old ? old.w * old.h * 4 : 0);
    this.host.changed();
  }

  private async run() {
    this.running = true;
    try {
      while (!this.closed && !this.failed) {
        const g = this.pick();
        if (!g) break;
        const need = firstMissing(this.us, g.lo, g.hi, this.fps);
        if (need === null) {
          // the exact frames are kept: at rest, the keyframe group they are in fills next
          if (g.group && !g.grouped) {
            g.grouped = true;
            await this.widen(g);
          } else g.done = true;
          continue;
        }
        if (this.last && this.dec?.state === "configured" && need >= this.runStart && need <= this.last.timestamp + REACH_S) await this.feed(need, g);
        else await this.reset(need, g);
        // at the end of the file, or decoded well past it and still missing: no frame is there
        if (this.eof || (this.last && this.last.timestamp > need + 32 / this.fps && !this.hasAt(need))) g.done = true;
        await tick();
      }
    } catch {
      this.fail();
    } finally {
      this.running = false;
    }
  }

  /** From the keyframe group of `g`'s start to the next keyframe. */
  private async widen(g: Goal) {
    const k = (await this.sink!.getKeyPacket(g.lo)) ?? (await this.sink!.getFirstKeyPacket());
    if (!k) return;
    const nk = await this.sink!.getNextKeyPacket(k);
    g.lo = k.timestamp;
    if (nk) g.hi = nk.timestamp - 1e-6;
  }

  /** Starts again at the keyframe before `need`: the decoder is reset (what it held is dropped), then fed on from there. */
  private async reset(need: number, g: Goal) {
    const sink = this.sink!;
    const key = (await sink.getKeyPacket(need)) ?? (await sink.getFirstKeyPacket());
    if (!key) {
      g.done = true;
      return;
    }
    const dec = this.decoder();
    if (dec.state !== "unconfigured") dec.reset();
    dec.configure(this.cfg!);
    this.eof = false;
    this.runStart = key.timestamp;
    this.last = key;
    dec.decode(key.toEncodedVideoChunk());
    await this.feed(need, g);
  }

  /**
   * Feeds packets on from the last one past `need` (a B-frame comes out once the frames after it are in), then waits for
   * the output. No flush mid-stream: WebKit then refuses the next delta frame ("Key frame is required"), so a flush is only
   * at the end of the file.
   */
  private async feed(need: number, g: Goal) {
    const dec = this.decoder();
    let slice = performance.now();
    let n = 0;
    while (!this.closed) {
      // a newer ask that wants an earlier frame, or one far on: this run is no use to it (reset, below)
      if (++n % 8 === 0 && this.superseded(g)) break;
      const nx = await this.sink!.getNextPacket(this.last!);
      if (!nx) {
        this.eof = true;
        break;
      }
      dec.decode(nx.toEncodedVideoChunk());
      this.last = nx;
      if (nx.timestamp > need + 8 / this.fps) break;
      while (dec.decodeQueueSize > 8 && !this.closed) await tick();
      if (performance.now() - slice > SLICE_MS) {
        await tick();
        slice = performance.now();
      }
    }
    if (this.eof && !this.closed && dec.state === "configured") await dec.flush();
    // a stopped, exact ask waits for its frame; a window (playing, a cut's look-ahead) goes on decoding meanwhile
    if (g.lo === g.hi) await this.settle(need);
  }

  /** Waits (at most a fifth of a second) for the frame at `t` to be shown by the decoder. */
  private async settle(t: number) {
    const at = performance.now();
    while (!this.closed && performance.now() - at < 200 && !this.hasAt(t)) await tick();
  }

  private hasAt(t: number): boolean {
    const i = lastAtOrBefore(this.us, t * 1e6 + 1);
    return i >= 0 && t * 1e6 - this.us[i] < 0.5e6 / this.fps;
  }

  /**
   * A newer ask wants a frame before this run's keyframe: this run is no use to it. Not one ahead of it: a run that aborts
   * for every step forward (playing, 10 s keyframes) would start again at its keyframe each time and never get there.
   */
  private superseded(g: Goal): boolean {
    const cur = this.pick();
    if (!cur || cur === g) return false;
    const need = firstMissing(this.us, cur.lo, cur.hi, this.fps);
    return need !== null && need < this.runStart;
  }
}

/**
 * The frame sources of one viewer: one per file, opened on first ask, shared by every clip of it, and the budget over
 * all their kept frames (evicting the farthest from each file's focus first).
 */
export class FrameBank implements FrameHost {
  private sources = new Map<string, FrameSource>();
  private bytes_ = 0;

  private user: FrameHost;
  private budget: number;
  private readonly minBudget: number;
  private readonly opts: FrameSourceOptions;

  constructor(user: FrameHost, budget = adaptiveFrameBudget(), opts: FrameSourceOptions = {}) {
    this.user = user;
    this.budget = budget;
    this.minBudget = Math.min(budget, FRAME_BUDGET_MIN);
    this.opts = opts;
  }

  /** Active byte budget (may shrink dynamically on GPU/allocation pressure or context loss). */
  get currentBudget(): number {
    return this.budget;
  }

  /** Shrinks the byte budget under GPU/memory pressure (clamped to `minBudget`) and trims kept frames immediately. */
  shrink(factor = 0.5): number {
    const f = Number.isFinite(factor) && factor > 0 && factor < 1 ? factor : 0.5;
    const next = Math.max(this.minBudget, Math.floor(this.budget * f));
    if (next < this.budget) {
      this.budget = next;
      if (this.bytes_ > this.budget) this.trim();
    }
    return this.budget;
  }

  /** Handles WebGL context loss: drops dead GPU textures and shrinks the budget for recovery. */
  onContextLost(): void {
    this.shrink();
    this.dispose();
  }

  /** Subscribes to `webglcontextlost` on `target` (e.g. a WebGL canvas) and returns an unsubscribe callback. */
  attachContextLost(target: EventTarget): () => void {
    const onLost = () => this.onContextLost();
    target.addEventListener("webglcontextlost", onLost);
    return () => target.removeEventListener("webglcontextlost", onLost);
  }

  /** The file's source once it has opened here; null while it opens, and for good where it can't play (the element then). */
  sourceOf(url: string): FrameSource | null {
    let s = this.sources.get(url);
    if (!s) {
      s = new FrameSource(url, this, this.opts);
      this.sources.set(url, s);
      void s.open();
    }
    return s.ready ? s : null;
  }

  keep(frame: DecodedFrame, turn: number, w: number, h: number) {
    const attempt = (): KeptPicture | null => {
      try {
        return this.user.keep(frame, turn, w, h);
      } catch {
        return null;
      }
    };
    const pic = attempt();
    if (pic) return pic;
    const hadBytes = this.bytes_;
    this.shrink();
    return hadBytes > 0 && this.bytes_ < hadBytes ? attempt() : null;
  }

  maxSide() {
    return this.user.maxSide();
  }

  changed() {
    this.bytes_ = [...this.sources.values()].reduce((n, s) => n + s.bytes, 0);
    if (this.bytes_ > this.budget) this.trim();
    this.user.changed();
  }

  private trim() {
    const items: { s: FrameSource; us: number; bytes: number; dist: number }[] = [];
    for (const s of this.sources.values()) for (const k of s.kept()) items.push({ s, ...k });
    for (const i of pickEvictions(items, this.budget)) items[i].s.evict(items[i].us);
    this.bytes_ = [...this.sources.values()].reduce((n, s) => n + s.bytes, 0);
  }

  /** Every file's frames let go (the graphics card was reset, or the viewer is gone). */
  dispose() {
    for (const s of this.sources.values()) s.dispose();
    this.sources.clear();
    this.bytes_ = 0;
  }
}
