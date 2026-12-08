// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { withKeys, type NleTimeline } from "@/lib/nle/model";
import { NleClock, nleAudio } from "@/lib/nle/audio";
import { NlePlayer, playedPieces, whyNot, type NleFile } from "./NlePlayer";

afterEach(() => vi.unstubAllGlobals());

// a stand-in for the graphics stage (no WebGL in this test page): it keeps a texture for each picture drawn until the
// player lets it go; off, the player draws the 2D way as before
const fake = vi.hoisted(() => {
  const st = { on: false, live: new Set<unknown>(), drawn: [] as unknown[] };
  const painter = () =>
    new Proxy({} as Record<string | symbol, unknown>, {
      get: (t, k) => (k === "drawImage" || k === "blurFill" ? (src: unknown) => void (st.drawn.push(src), st.live.add(src)) : k in t ? t[k] : () => {}),
      set: (t, k, v) => ((t[k] = v), true),
    });
  const stage = () => ({
    canvas: document.createElement("canvas"),
    screen: painter(),
    layer: Object.assign(painter(), { token: document.createElement("canvas") }),
    lost: false,
    tainted: false,
    begin: () => {},
    present: () => {},
    scopes: () => null,
    forget: (src: unknown) => void st.live.delete(src),
    dispose: () => {},
  });
  return Object.assign(st, { stage });
});
vi.mock("@/lib/nle/gl-stage", async (real) => ({ ...(await real<object>()), glStage: () => (fake.on ? fake.stage() : null) }));

// a Tiny Acrobatics cut of one shot whose file is on a drive that isn't connected
const tl: NleTimeline = withKeys({
  timeline: { fps: 25, width: 1080, height: 1920 },
  sources: { a: { fps: 25 } },
  tracks: { V1: { items: [{ src: "a", rec: 0, len: 50, in: 0 }] } },
} as unknown as NleTimeline);

describe("a shot whose file doesn't play here", () => {
  it("draws the line it was given (the drive away) on its frame, not File not found here", async () => {
    const texts: string[] = [];
    const ctx = new Proxy({} as Record<string | symbol, unknown>, {
      get: (t, k) => (k === "fillText" ? (s: string) => void texts.push(s) : k in t ? t[k] : () => {}),
      set: (t, k, v) => ((t[k] = v), true),
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const urlOf = (): NleFile => ({ url: "", why: "Tiny Drive isn't connected" });
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<NlePlayer tl={tl} clock={new NleClock()} rate={1} urlOf={urlOf} nameOf={() => "desktop.mp4"} />));
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(texts).toContain("Media Offline");
    expect(texts).toContain("Tiny Drive isn't connected");
    expect(texts).not.toContain("File not found here");
    act(() => root.unmount());
  });

  it("a Mac file that failed to load asks the app why: 409 disk_away names the drive, 206 means it needs a proxy", async () => {
    vi.stubGlobal("fetch", async () => ({ status: 409, json: async () => ({ state: "disk_away", disk: "Tiny Drive" }) }));
    expect(await whyNot("ctlocal://media/L2E")).toBe("Tiny Drive isn't connected");
    vi.stubGlobal("fetch", async () => ({ status: 206, body: { cancel: () => {} } }));
    expect(await whyNot("ctlocal://media/L2E")).toBe("This format needs a proxy to play here");
    expect(await whyNot("/other/clip.mp4")).toBeUndefined();
  });

  it("a library /play URL inspects the response with a 1-byte Range request to surface real errors", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const stub = (res: Partial<Response>) =>
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        calls.push([url, init]);
        return res;
      });
    stub({ status: 409, json: async () => ({ error: "Not ready", code: "conflict" }) });
    expect(await whyNot("/api/library/media/ver_1/play")).toBe("Proxy isn't ready yet");
    expect(calls.at(-1)?.[1]?.headers).toEqual({ Range: "bytes=0-0" });

    stub({ status: 409, json: async () => ({ error: "The original is on Tiny Mac, not on this server", code: "on_mac" }) });
    expect(await whyNot("/api/library/media/ver_1/play?r=1")).toBe("The original is on Tiny Mac, not on this server");

    stub({ status: 409, json: async () => ({ message: "Upload is off for this workspace.", code: "upload_refused" }) });
    expect(await whyNot("/api/library/media/ver_1/play")).toBe("Upload is off for this workspace.");

    const cancel = vi.fn();
    stub({ status: 206, body: { cancel } as unknown as ReadableStream });
    expect(await whyNot("/api/library/media/ver_1/play")).toBe("This format needs a proxy to play here");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("renders a calm dark Making a proxy banner instead of red Media Offline when preparing is true on a failed clip", async () => {
    const texts: string[] = [];
    const fills: string[] = [];
    let currentFill = "";
    const ctx = new Proxy({} as Record<string | symbol, unknown>, {
      get: (t, k) => {
        if (k === "fillText") return (s: string) => void texts.push(s);
        if (k === "fillRect") return () => void fills.push(currentFill);
        return k in t ? t[k] : () => {};
      },
      set: (t, k, v) => {
        if (k === "fillStyle") currentFill = String(v);
        t[k] = v;
        return true;
      },
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    vi.stubGlobal("fetch", async () => ({ status: 206, body: { cancel: () => {} } }));
    const videos: HTMLVideoElement[] = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (tag === "video") videos.push(el as HTMLVideoElement);
      return el;
    }) as typeof document.createElement);
    let next = null as FrameRequestCallback | null;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => ((next = cb), 1));
    vi.stubGlobal("cancelAnimationFrame", () => void (next = null));
    const urlOf = (): NleFile => ({ url: "/api/library/media/ver_mkv/play", preparing: true });
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<NlePlayer tl={tl} clock={new NleClock()} rate={1} urlOf={urlOf} nameOf={() => "capture.mkv"} />));
    next?.(16);
    expect(videos).toHaveLength(1);
    videos[0]!.dispatchEvent(new Event("error"));
    next?.(32);
    expect(texts).toContain("Making a proxy…");
    expect(texts).toContain("capture.mkv");
    expect(texts).not.toContain("Media Offline");
    expect(fills).toContain("#18181b");
    expect(fills).not.toContain("#8f1414");
    act(() => root.unmount());
    vi.restoreAllMocks();
  });
});

describe("a picture not ready yet", () => {
  it("keeps the frame drawn last on screen, never paints black over it while the file opens", async () => {
    let fills = 0;
    const ctx = new Proxy({} as Record<string | symbol, unknown>, {
      get: (t, k) => (k === "fillRect" ? () => void fills++ : k in t ? t[k] : () => {}),
      set: (t, k, v) => ((t[k] = v), true),
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    // never loads here: the <video> stays without a frame
    vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(0);
    vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(() => {});
    // the frames run by hand: 30 of them, half a second at 60 Hz
    let next = null as FrameRequestCallback | null;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => ((next = cb), 1));
    vi.stubGlobal("cancelAnimationFrame", () => void (next = null));
    const urlOf = (): NleFile => ({ url: "/tiny/opening.mp4" });
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<NlePlayer tl={tl} clock={new NleClock()} rate={1} urlOf={urlOf} nameOf={() => "opening.mp4"} />));
    for (let i = 0; i < 30; i++) next?.(i * 16);
    expect(fills).toBe(1); // the first frame only (nothing to keep yet)
    act(() => root.unmount());
  });
});

describe("the sound of a clip from a video file", () => {
  it("plays from the file's own element through the engine, never fetching the whole file; a sound file is still read", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: string) => {
      fetched.push(String(u));
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) };
    }));
    const node = () => ({ connect: (n: unknown) => n, disconnect: () => {}, gain: { cancelScheduledValues: () => {}, setValueAtTime: () => {}, linearRampToValueAtTime: () => {} } });
    const routed: unknown[] = [];
    vi.stubGlobal("AudioContext", class {
      state = "running";
      currentTime = 1;
      destination = {};
      resume = async () => {};
      createGain = node;
      createMediaElementSource = (el: unknown) => (routed.push(el), node());
      createBufferSource = () => ({ ...node(), start: () => {}, stop: () => {}, playbackRate: { value: 1 }, buffer: null });
      decodeAudioData = async () => ({ duration: 60 });
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const sources: [string, string][] = [];
    vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement, v: string) {
      sources.push([this.tagName, v]);
    });
    const talk = withKeys({
      timeline: { fps: 25, width: 2160, height: 3840 },
      sources: { cam: { fps: 25 }, song: { fps: 25 } },
      tracks: {
        V1: { items: [{ src: "cam", rec: 0, len: 50, in: 0, link: 1 }] },
        A1: { items: [{ src: "cam", rec: 0, len: 50, in: 0, link: 1 }] },
        A2: { items: [{ src: "song", rec: 0, len: 50, in: 0 }] },
      },
    } as unknown as NleTimeline);
    const urls: Record<string, string> = { cam: "/tiny/IMG_0001.MOV", song: "/tiny/song.m4a" };
    const urlOf = (src: string): NleFile => ({ url: urls[src] });
    const clock = new NleClock();
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<NlePlayer tl={talk} clock={clock} rate={1} urlOf={urlOf} nameOf={() => "IMG_0001"} />));
    expect(clock.sound).toBe(true);
    await act(async () => {
      nleAudio();
      clock.play(1);
      clock.ready();
      clock.tick();
      await new Promise((done) => setTimeout(done, 20));
    });
    expect(fetched).not.toContain("/tiny/IMG_0001.MOV");
    expect(fetched).toContain("/tiny/song.m4a");
    expect(sources).toContainEqual(["AUDIO", "/tiny/IMG_0001.MOV"]);
    expect(routed).toHaveLength(1);
    act(() => root.unmount());
  });
  it("a blend of two files of one recording plays both, each at its share of the clip's gain", () => {
    const voice = withKeys({
      timeline: { fps: 25, width: 1080, height: 1920 },
      sources: { vo: { fps: 25 } },
      tracks: { A1: { items: [{ src: "vo", rec: 0, len: 50, in: 0, gain_db: 6 }] } },
    } as unknown as NleTimeline);
    const g = 10 ** (6 / 20);
    const [a, b, ...rest] = playedPieces(voice, () => ({ url: "/tiny/VO.original.flac", mix: { url: "/tiny/VO.clean.flac", share: 0.25 } }));
    expect(rest).toEqual([]);
    expect([a.url, b.url]).toEqual(["/tiny/VO.original.flac", "/tiny/VO.clean.flac"]);
    expect([a.gain, b.gain].map((x) => Math.round(x * 1000))).toEqual([g * 0.75, g * 0.25].map((x) => Math.round(x * 1000)));
    expect([a.at, a.offset, a.dur]).toEqual([b.at, b.offset, b.dur]);   // laid together, sample for sample
    expect(a.key).not.toBe(b.key);
    expect(playedPieces(voice, () => ({ url: "/tiny/VO.original.flac" })).map((p) => p.gain)).toEqual([g]);
    // each clip asks for its own file: the page may give two clips of one source different ones
    const asked: (string | undefined)[] = [];
    playedPieces(voice, (_src, clip) => (asked.push(clip), { url: "/tiny/VO.original.flac" }));
    expect(asked).toEqual([voice.tracks.A1!.items[0]!._k]);
  });
});

describe("on the graphics stage", () => {
  afterEach(() => {
    fake.on = false;
    fake.live.clear();
    fake.drawn.length = 0;
    vi.restoreAllMocks();
  });
  const byHand = () => {
    let next = null as FrameRequestCallback | null;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => ((next = cb), 1));
    vi.stubGlobal("cancelAnimationFrame", () => void (next = null));
    return (n: number) => {
      for (let i = 0; i < n; i++) next?.(i * 16);
    };
  };

  it("a numbered picture sequence keeps a texture only for the pictures it still holds, however long it plays", async () => {
    fake.on = true;
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(1080);
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(1920);
    const run = byHand();
    const card = withKeys({ timeline: { fps: 25, width: 1080, height: 1920 }, sources: { c: { fps: 25 } }, tracks: { V1: { items: [{ src: "c", rec: 0, len: 400, in: 0 }] } } } as unknown as NleTimeline);
    const urlOf = (): NleFile => ({ url: "/tiny/card/0.png", frame: (n) => `/tiny/card/${n}.png` });
    const clock = new NleClock();
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<NlePlayer tl={card} clock={clock} rate={1} urlOf={urlOf} nameOf={() => "card"} />));
    let most = 0;
    for (let f = 0; f < 300; f++) {
      clock.seek(f / 25);
      run(1);
      most = Math.max(most, [...fake.live].filter((x) => x instanceof HTMLImageElement).length);
    }
    expect(fake.drawn.filter((x) => x instanceof HTMLImageElement).length).toBeGreaterThan(250);
    expect(most).toBeLessThanOrEqual(4);
    act(() => root.unmount());
  });

  it("a clip with a grade or a camera conversion is never shown as its plain <video>; a plain one is", async () => {
    fake.on = true;
    vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
    vi.spyOn(HTMLMediaElement.prototype, "seeking", "get").mockReturnValue(false);
    // this test page's <video> has no size of its own
    for (const [k, v] of [["videoWidth", 1080], ["videoHeight", 1920]] as const) Object.defineProperty(HTMLVideoElement.prototype, k, { get: () => v, configurable: true });
    onTestFinished(() => {
      for (const k of ["videoWidth", "videoHeight"]) Reflect.deleteProperty(HTMLVideoElement.prototype, k);
    });
    vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(() => {});
    const shown = async (item: object, camera?: object, log?: boolean) => {
      const run = byHand();
      const one = withKeys({ timeline: { fps: 25, width: 1080, height: 1920 }, sources: { a: { fps: 25, ...(camera ? { camera } : {}) } }, tracks: { V1: { items: [{ src: "a", rec: 0, len: 50, in: 0, ...item }] } } } as unknown as NleTimeline);
      const box = document.body.appendChild(document.createElement("div"));
      const root = createRoot(box);
      await act(async () => root.render(<NlePlayer tl={one} clock={new NleClock()} rate={1} urlOf={() => ({ url: "/tiny/talk.mp4", log })} nameOf={() => "talk"} />));
      fake.drawn.length = 0;
      run(10);
      const out = { video: [...box.querySelectorAll("video")].some((v) => v.style.visibility === "visible"), drawn: fake.drawn.some((x) => x instanceof HTMLVideoElement) };
      act(() => root.unmount());
      return out;
    };
    expect(await shown({})).toEqual({ video: true, drawn: false });
    expect(await shown({ grade: { sat: 1.3 } })).toEqual({ video: false, drawn: true });
    expect(await shown({}, { curve: "slog3", on: true })).toEqual({ video: false, drawn: true });
    // a file already converted (log: false) is never converted again: with no grade it plays as it is
    expect(await shown({}, { curve: "slog3", on: true }, false)).toEqual({ video: true, drawn: false });
  });

  it("pre-cues the next clip attached hidden in the host, parked paused on its first frame, and holds the previous clip while a cut is still seeking", async () => {
    fake.on = true;
    vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
    for (const [k, v] of [["videoWidth", 1080], ["videoHeight", 1920]] as const) Object.defineProperty(HTMLVideoElement.prototype, k, { get: () => v, configurable: true });
    onTestFinished(() => {
      for (const k of ["videoWidth", "videoHeight"]) Reflect.deleteProperty(HTMLVideoElement.prototype, k);
    });
    const seeking = new WeakMap<HTMLMediaElement, boolean>();
    vi.spyOn(HTMLMediaElement.prototype, "seeking", "get").mockImplementation(function (this: HTMLMediaElement) {
      return seeking.get(this) ?? false;
    });
    const plays: HTMLMediaElement[] = [];
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
      plays.push(this);
    });
    vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(() => {});
    const run = byHand();
    const cut = withKeys({
      timeline: { fps: 25, width: 1080, height: 1920 },
      sources: { a: { fps: 25 }, b: { fps: 25 } },
      tracks: { V1: { items: [{ src: "a", rec: 0, len: 50, in: 0 }, { src: "b", rec: 50, len: 50, in: 250 }] } },
    } as unknown as NleTimeline);
    const urls: Record<string, string> = { a: "/tiny/a.mp4", b: "/tiny/b.mp4" };
    const clock = new NleClock();
    const box = document.body.appendChild(document.createElement("div"));
    const root = createRoot(box);
    await act(async () => root.render(<NlePlayer tl={cut} clock={clock} rate={1} urlOf={(s) => ({ url: urls[s] })} nameOf={(s) => s} />));
    clock.play(1);
    clock.ready();
    clock.seek(1.5); // 0.5 s before the cut to b (in = 250 = 10 s)
    run(2);
    const vids = [...box.querySelectorAll("video")];
    expect(vids).toHaveLength(2);
    const [va, vb] = vids as [HTMLVideoElement, HTMLVideoElement];
    // b is already attached to the host (hidden), parked paused on its exact first frame (10 s), never rolling ahead
    expect(va.style.visibility).toBe("visible");
    expect(vb.style.visibility).toBe("hidden");
    expect(vb.currentTime).toBeCloseTo(10, 2);
    expect(plays).toContain(va);
    expect(plays).not.toContain(vb);
    // at the cut while b is still seeking: keep a visible and never draw the seeking b to the stage
    seeking.set(vb, true);
    fake.drawn.length = 0;
    clock.seek(2.0);
    run(2);
    expect(va.style.visibility).toBe("visible");
    expect(vb.style.visibility).toBe("hidden");
    expect(fake.drawn).toEqual([]);
    // once b finishes seeking: swap cleanly to b
    seeking.set(vb, false);
    run(1);
    expect(vb.style.visibility).toBe("visible");
    expect(va.style.visibility).toBe("hidden");
    // stopped jump to an unparked idle clip (m.aim === null) holds the previous frame until its first seek lands
    clock.stop();
    const curDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
    const times = new WeakMap<HTMLMediaElement, number>();
    vi.spyOn(HTMLMediaElement.prototype, "currentTime", "get").mockImplementation(function (this: HTMLMediaElement) {
      return times.get(this) ?? 0;
    });
    vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation(function (this: HTMLMediaElement, v: number) {
      times.set(this, v);
      seeking.set(this, true);
    });
    seeking.set(va, false);
    clock.seek(0.8);
    run(1);
    expect(seeking.get(va)).toBe(true);
    expect(va.style.visibility).toBe("hidden");
    expect(vb.style.visibility).toBe("visible");
    // once that first seek lands (hadAim is true), a continuous drag seek still shows va immediately
    seeking.set(va, false);
    clock.seek(1.0);
    run(1);
    expect(seeking.get(va)).toBe(true);
    expect(va.style.visibility).toBe("visible");
    // starting playback slightly into a clip parked elsewhere (within SEEK_S) still seeks to the playhead before play()
    seeking.set(vb, false);
    times.set(vb, 10);
    clock.seek(2.0);
    run(1); // parks vb at aim = 10
    seeking.set(vb, false);
    clock.seek(2.4); // 0.4 s into b (want = 10.4, under SEEK_S = 0.6)
    clock.play(1);
    clock.ready();
    run(1);
    expect(times.get(vb)).toBeCloseTo(10.4, 2);
    if (curDesc) Object.defineProperty(HTMLMediaElement.prototype, "currentTime", curDesc);
    act(() => root.unmount());
  });

  it("evicts idle 4K video decoders sooner than 720p decoders by estimated decoder memory", async () => {
    fake.on = true;
    vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
    vi.spyOn(HTMLMediaElement.prototype, "seeking", "get").mockReturnValue(false);
    vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(() => {});
    const runWith = async (w: number, h: number) => {
      for (const [k, v] of [["videoWidth", w], ["videoHeight", h]] as const) Object.defineProperty(HTMLVideoElement.prototype, k, { get: () => v, configurable: true });
      const run = byHand();
      const seq = withKeys({
        timeline: { fps: 25, width: 1080, height: 1920 },
        sources: {
          a: { fps: 25, w, h },
          b: { fps: 25, w, h },
          c: { fps: 25, w, h },
          d: { fps: 25, w, h },
        },
        tracks: {
          V1: {
            items: [
              { src: "a", rec: 0, len: 25, in: 0 },
              { src: "b", rec: 25, len: 25, in: 0 },
              { src: "c", rec: 50, len: 25, in: 0 },
              { src: "d", rec: 75, len: 25, in: 0 },
            ],
          },
        },
      } as unknown as NleTimeline);
      const clock = new NleClock();
      const box = document.body.appendChild(document.createElement("div"));
      const root = createRoot(box);
      await act(async () => root.render(<NlePlayer tl={seq} clock={clock} rate={1} urlOf={(s) => ({ url: `/tiny/${s}.mp4` })} nameOf={(s) => s} />));
      for (const t of [0.2, 1.2, 2.2, 3.2]) {
        clock.seek(t);
        run(2);
      }
      const open = box.querySelectorAll("video").length;
      act(() => root.unmount());
      box.remove();
      for (const k of ["videoWidth", "videoHeight"]) Reflect.deleteProperty(HTMLVideoElement.prototype, k);
      return open;
    };
    const kept4k = await runWith(3840, 2160);
    const kept720 = await runWith(1280, 720);
    expect(kept4k).toBeLessThanOrEqual(2);
    expect(kept720).toBe(4);
  });
});
