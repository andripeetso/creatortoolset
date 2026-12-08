// Off-main-thread WebCodecs frame decoder worker (used by frames.ts when Worker + createImageBitmap + VideoDecoder are
// available). Demuxes over Range reads with mediabunny, decodes frames with VideoDecoder, converts each decoded
// VideoFrame into a transferable ImageBitmap (closing the VideoFrame immediately), and transfers the ImageBitmap back
// to the page thread so WebGL texture uploads never stall on main-thread decoding.

import { ALL_FORMATS, EncodedPacketSink, Input, UrlSource, type EncodedPacket } from "mediabunny";
import { firstMissing, lastAtOrBefore, type FrameWorkerIn, type FrameWorkerOut } from "./frames";

const REACH_S = 1;
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

type Goal = { lo: number; hi: number; group: boolean; grouped: boolean; done: boolean };

interface WorkerScope {
  onmessage: ((ev: { data: FrameWorkerIn }) => void) | null;
  postMessage(msg: FrameWorkerOut, transfer?: Transferable[]): void;
}

const scope = globalThis as unknown as WorkerScope;
const send = (msg: FrameWorkerOut, transfer?: Transferable[]) => scope.postMessage(msg, transfer);

let closed = false;
let failed = false;
let ready = false;
let input: { dispose(): void } | null = null;
let sink: EncodedPacketSink | null = null;
let cfg: VideoDecoderConfig | null = null;
let dec: VideoDecoder | null = null;
let fps = 25;
let keptUs: number[] = [];
let goal: Goal | null = null;
let side: Goal | null = null;
let last: EncodedPacket | null = null;
let runStart = -Infinity;
let eof = false;
let running = false;

function disposeAll() {
  closed = true;
  ready = false;
  try {
    dec?.close();
  } catch {
    // closed already
  }
  dec = null;
  input?.dispose();
  input = null;
  sink = null;
  keptUs = [];
}

function fail(fallback = false) {
  if (failed || closed) return;
  failed = true;
  disposeAll();
  send({ type: fallback ? "fallback" : "failed" });
}

function pick(): Goal | null {
  for (const g of [goal, side]) if (g && !g.done) return g;
  return null;
}

function hasAt(t: number): boolean {
  const i = lastAtOrBefore(keptUs, t * 1e6 + 1);
  return i >= 0 && t * 1e6 - keptUs[i] < 0.5e6 / fps;
}

function superseded(g: Goal): boolean {
  const cur = pick();
  if (!cur || cur === g) return false;
  const need = firstMissing(keptUs, cur.lo, cur.hi, fps);
  return need !== null && need < runStart;
}

function decoder(): VideoDecoder {
  if (!dec) {
    dec = new VideoDecoder({
      output: (frame) => {
        const us = frame.timestamp;
        if (closed || failed) {
          frame.close();
          return;
        }
        void createImageBitmap(frame).then(
          (bitmap) => {
            frame.close();
            if (closed || failed) {
              bitmap.close();
              return;
            }
            const idx = lastAtOrBefore(keptUs, us);
            if (idx < 0 || keptUs[idx] !== us) keptUs.splice(idx + 1, 0, us);
            send({ type: "frame", us, bitmap }, [bitmap]);
          },
          () => {
            frame.close();
            // Some engines cannot convert certain VideoFrame formats to ImageBitmap; fall back seamlessly.
            fail(true);
          },
        );
      },
      error: () => fail(false),
    });
  }
  return dec;
}

async function openUrl(url: string, maxSide: number) {
  try {
    if (typeof VideoDecoder === "undefined" || typeof createImageBitmap !== "function") {
      fail(true);
      return;
    }
    const inp = new Input({
      source: new UrlSource(url, { requestInit: { credentials: url.startsWith("ctlocal:") ? "omit" : "include" } }),
      formats: ALL_FORMATS,
    });
    input = inp;
    const track = await inp.getPrimaryVideoTrack();
    const c = await track?.getDecoderConfig();
    if (!track || !c) throw new Error("no video track");
    const sup = await VideoDecoder.isConfigSupported(c);
    if (!sup.supported) throw new Error("config refused");
    cfg = sup.config ?? c;
    fps = (await track.computePacketStats(100)).averagePacketRate || 25;
    const turn = track.rotation;
    const [dw, dh] = [track.displayWidth, track.displayHeight];
    const [uw, uh] = turn % 180 ? [dh, dw] : [dw, dh];
    const s = Math.min(1, maxSide / Math.max(uw, uh));
    const [kw, kh] = [Math.max(1, Math.round(uw * s)), Math.max(1, Math.round(uh * s))];
    sink = new EncodedPacketSink(track);
    if (closed) return;
    ready = true;
    send({ type: "ready", fps, turn, kw, kh });
    if (goal || side) void run();
  } catch {
    fail(false);
  }
}

async function widen(g: Goal) {
  const k = (await sink!.getKeyPacket(g.lo)) ?? (await sink!.getFirstKeyPacket());
  if (!k) return;
  const nk = await sink!.getNextKeyPacket(k);
  g.lo = k.timestamp;
  if (nk) g.hi = nk.timestamp - 1e-6;
}

async function reset(need: number, g: Goal) {
  const key = (await sink!.getKeyPacket(need)) ?? (await sink!.getFirstKeyPacket());
  if (!key) {
    g.done = true;
    return;
  }
  const d = decoder();
  if (d.state !== "unconfigured") d.reset();
  d.configure(cfg!);
  eof = false;
  runStart = key.timestamp;
  last = key;
  d.decode(key.toEncodedVideoChunk());
  await feed(need, g);
}

async function feed(need: number, g: Goal) {
  const d = decoder();
  let n = 0;
  while (!closed && !failed) {
    if (++n % 8 === 0 && superseded(g)) break;
    const nx = await sink!.getNextPacket(last!);
    if (!nx) {
      eof = true;
      break;
    }
    d.decode(nx.toEncodedVideoChunk());
    last = nx;
    if (nx.timestamp > need + 8 / fps) break;
    while (d.decodeQueueSize > 8 && !closed && !failed) await tick();
  }
  if (eof && !closed && !failed && d.state === "configured") await d.flush();
  if (g.lo === g.hi) {
    const at = performance.now();
    while (!closed && !failed && performance.now() - at < 200 && !hasAt(need)) await tick();
  }
}

async function run() {
  if (running) return;
  running = true;
  try {
    while (!closed && !failed && ready) {
      const g = pick();
      if (!g) break;
      const need = firstMissing(keptUs, g.lo, g.hi, fps);
      if (need === null) {
        if (g.group && !g.grouped) {
          g.grouped = true;
          await widen(g);
        } else g.done = true;
        continue;
      }
      if (last && dec?.state === "configured" && need >= runStart && need <= last.timestamp + REACH_S) await feed(need, g);
      else await reset(need, g);
      if (eof || (last && last.timestamp > need + 32 / fps && !hasAt(need))) g.done = true;
      await tick();
    }
  } catch {
    fail(false);
  } finally {
    running = false;
  }
}

function want(lo: number, hi: number, group: boolean, isSide: boolean) {
  if (closed || failed) return;
  const cur = isSide ? side : goal;
  if (cur && cur.lo === lo && cur.hi === hi && cur.group === group) return;
  const g: Goal = { lo, hi, group, grouped: false, done: false };
  if (isSide) side = g;
  else goal = g;
  if (ready && !running) void run();
}

scope.onmessage = (ev) => {
  const msg = ev.data;
  if (msg.type === "open") void openUrl(msg.url, msg.maxSide);
  else if (msg.type === "ask") want(msg.lo, msg.hi, msg.group, false);
  else if (msg.type === "prefetch") want(msg.lo, msg.hi, false, true);
  else if (msg.type === "evict") {
    const idx = keptUs.indexOf(msg.us);
    if (idx >= 0) keptUs.splice(idx, 1);
  } else if (msg.type === "dispose") {
    disposeAll();
    send({ type: "disposed" });
  }
};
