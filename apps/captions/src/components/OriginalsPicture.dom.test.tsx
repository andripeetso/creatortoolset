// @vitest-environment happy-dom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReviewPlayPlan } from "@/lib/plugin";
import { useEditSound } from "@/lib/synced-sound";
import { OriginalsPicture } from "./OriginalsPicture";

// When an original can't be played (not found, not allowed, a decode error, a stall), Review plays the finished video as
// before: the original picture layer hides and lets the render show, the original sound hands back to the video's own.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

const plan: ReviewPlayPlan = {
  fps: 25, skips: [], mutes: [], holds: [], cards: [], frames: [],
  picture: [{ src: "ctlocal://media/a", at: 0, frames: 250, offset: 2, x: 0, y: 0, s: 1 }],
  sound: [{ src: "ctlocal://media/vo", at: 0, frames: 250, offset: 0 }],
};

/** A media element that is playing, ready, and whose time runs on by itself (`stuck` = setting its time does nothing). */
function live(el: HTMLMediaElement, opts: { ready?: boolean; stuck?: boolean } = {}) {
  let t = 0;
  Object.defineProperties(el, {
    paused: { get: () => false, configurable: true },
    ended: { get: () => false, configurable: true },
    readyState: { get: () => (opts.ready === false ? 0 : 4), configurable: true },
    playbackRate: { get: () => 1, set: () => {}, configurable: true },
    currentTime: { get: () => t, set: (v: number) => { if (!opts.stuck) t = v; }, configurable: true },
  });
  el.play = () => Promise.resolve();
  el.pause = () => {};
  el.load = () => {};
  return { tick: (d: number) => (t += d) };
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("the original picture falls back to the render", () => {
  async function mount(players: { ready?: boolean; stuck?: boolean }) {
    const render = document.createElement("video");
    const clock = live(render);
    const ref = createRef<HTMLVideoElement>() as { current: HTMLVideoElement | null };
    ref.current = render;
    await act(async () => root.render(<OriginalsPicture video={ref} plan={plan} holding={0} />));
    const [a, b] = [...host.querySelectorAll("video")];
    const runs = [live(a, players), live(b, players)];
    const timer = setInterval(() => {
      clock.tick(0.04);
      runs.forEach((r) => !players.stuck && r.tick(0.04));
    }, 40);
    return { a, b, layer: host.firstElementChild as HTMLDivElement, stop: () => clearInterval(timer) };
  }
  const visible = (v: HTMLVideoElement) => v.style.visibility === "visible";

  it("shows the take while its file plays", async () => {
    const { a, b, layer, stop } = await mount({});
    await wait(200);
    expect(visible(a) || visible(b)).toBe(true);
    expect(layer.style.background).toBe("black");
    stop();
  });

  it("a file that errors hands back to the render for good", async () => {
    const { a, b, layer, stop } = await mount({});
    await wait(200);
    const on = visible(a) ? a : b;
    await act(async () => on.dispatchEvent(new Event("error")));
    await wait(200);
    expect(visible(a) || visible(b)).toBe(false);
    expect(layer.style.background).toBe("transparent");
    stop();
  });

  it("a file that never loads never covers the render", async () => {
    const { a, b, stop } = await mount({ ready: false });
    await wait(200);
    expect(visible(a) || visible(b)).toBe(false);
    stop();
  });

  it("a stall (its picture stops while the clock runs) shows the render until it moves", async () => {
    const { a, b, stop } = await mount({ stuck: true });
    await wait(900);
    expect(visible(a) || visible(b)).toBe(false);
    stop();
  });
});

describe("the original sound falls back to the video's own", () => {
  function Probe({ video, onState }: { video: { current: HTMLVideoElement | null }; onState: (s: { live: boolean; error: string }) => void }) {
    onState(useEditSound(video, plan, 0));
    return null;
  }
  const run = async () => {
    const el = document.createElement("video");
    live(el);
    let state = { live: true, error: "" };
    await act(async () => root.render(<Probe video={{ current: el }} onState={(s) => (state = s)} />));
    await wait(50);
    return state;
  };

  it("no sound engine in this browser: the video keeps its sound", async () => {
    const had = (globalThis as { AudioContext?: unknown }).AudioContext;
    (globalThis as { AudioContext?: unknown }).AudioContext = class { constructor() { throw new Error("blocked"); } };
    try {
      expect(await run()).toEqual({ live: false, error: "blocked" });
    } finally {
      (globalThis as { AudioContext?: unknown }).AudioContext = had;
    }
  });

  it("a recording that won't load: the video keeps its sound", async () => {
    const had = (globalThis as { AudioContext?: unknown }).AudioContext;
    const gain = () => ({ connect: () => {}, gain: { setTargetAtTime: () => {} } });
    (globalThis as { AudioContext?: unknown }).AudioContext = class {
      destination = {};
      currentTime = 0;
      createGain = gain;
      resume = () => Promise.resolve();
      close = () => Promise.resolve();
    };
    const fetched = globalThis.fetch;
    globalThis.fetch = (async () => new Response("", { status: 403 })) as typeof fetch;
    try {
      const s = await run();
      expect(s.live).toBe(false);
      expect(s.error).toContain("403");
    } finally {
      (globalThis as { AudioContext?: unknown }).AudioContext = had;
      globalThis.fetch = fetched;
    }
  });

  it("an oversized (>48 MB) camera container or non-1x speed hands audio back to the video", async () => {
    const had = (globalThis as { AudioContext?: unknown }).AudioContext;
    const gain = () => ({ connect: () => {}, gain: { setTargetAtTime: () => {} } });
    (globalThis as { AudioContext?: unknown }).AudioContext = class {
      destination = {};
      currentTime = 0;
      createGain = gain;
      resume = () => Promise.resolve();
      close = () => Promise.resolve();
    };
    const fetched = globalThis.fetch;
    const bigPlan: ReviewPlayPlan = { ...plan, sound: [{ src: "ctlocal://media/huge-4k-mov", at: 0, frames: 250, offset: 0 }] };
    globalThis.fetch = (async () => new Response("x", { status: 200, headers: { "Content-Length": String(200 * 1024 * 1024) } })) as typeof fetch;
    try {
      const el = document.createElement("video");
      live(el);
      let state = { live: true, error: "" };
      function CappedProbe({ enabled }: { enabled: boolean }) {
        state = useEditSound({ current: el }, bigPlan, 0, enabled);
        return null;
      }
      await act(async () => root.render(<CappedProbe enabled={true} />));
      await wait(50);
      expect(state.live).toBe(false);
      expect(state.error).toContain("too large");

      await act(async () => root.render(<CappedProbe enabled={false} />));
      await wait(20);
      expect(state).toEqual({ live: false, error: "" });
    } finally {
      (globalThis as { AudioContext?: unknown }).AudioContext = had;
      globalThis.fetch = fetched;
    }
  });

  it("reuses an in-flight sound download when the edit plan updates mid-fetch without aborting the replacement", async () => {
    const had = (globalThis as { AudioContext?: unknown }).AudioContext;
    const gain = () => ({ connect: () => {}, gain: { setTargetAtTime: () => {} } });
    (globalThis as { AudioContext?: unknown }).AudioContext = class {
      state = "running";
      destination = {};
      currentTime = 0;
      createGain = gain;
      createBufferSource = () => ({ buffer: null, playbackRate: { value: 1 }, connect: () => {}, start: () => {}, stop: () => {}, disconnect: () => {} });
      decodeAudioData = async () => ({ duration: 12 });
      resume = () => Promise.resolve();
      close = async function (this: { state: string }) { this.state = "closed"; };
    };
    const fetched = globalThis.fetch;
    let resolveFetch!: (r: Response) => void;
    let calls = 0;
    globalThis.fetch = (() => {
      calls++;
      return new Promise<Response>((r) => { resolveFetch = r; });
    }) as typeof fetch;
    try {
      const el = document.createElement("video");
      live(el);
      let state = { live: false, error: "" };
      function EdgeDragProbe({ frames }: { frames: number }) {
        const next: ReviewPlayPlan = { ...plan, sound: [{ src: "ctlocal://media/shared-m4a", at: 0, frames, offset: 0 }] };
        state = useEditSound({ current: el }, next, 0);
        return null;
      }
      await act(async () => root.render(<EdgeDragProbe frames={250} />));
      // Rapid edge drag replaces useEditSound before the first fetch resolves
      await act(async () => root.render(<EdgeDragProbe frames={260} />));
      expect(calls).toBe(1);
      await act(async () => resolveFetch(new Response("audio", { status: 200 })));
      await wait(30);
      expect(state).toEqual({ live: true, error: "" });
    } finally {
      (globalThis as { AudioContext?: unknown }).AudioContext = had;
      globalThis.fetch = fetched;
    }
  });
});
