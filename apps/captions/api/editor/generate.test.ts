import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GenSpec } from "../../contracts/edit-plan";
import { ffmpegCommand } from "../ffmpeg-runtime";
import { extractAudioEnvelope, generateClip, isPngBlank, renderCardsOnServer, styleFor, styles } from "./generate";

const W = 90;
const H = 160;
const dir = mkdtempSync(path.join(tmpdir(), "gen-test-"));
const ids = styles().map((s) => s.id);
process.env.FFMPEG_CONCURRENCY = "6";

/** Every frame of a clip as RGB bytes. */
function frames(file: string, w = W, h = H): Buffer[] {
  const raw = execFileSync(ffmpegCommand(), ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], {
    maxBuffer: 1 << 28,
  });
  const size = w * h * 3;
  return Array.from({ length: raw.length / size }, (_, i) => raw.subarray(i * size, (i + 1) * size));
}

const mean = (f: Buffer, ch?: number) => {
  let s = 0;
  let n = 0;
  for (let i = ch ?? 0; i < f.length; i += ch === undefined ? 1 : 3) (s += f[i]!), n++;
  return s / n;
};
const spread = (f: Buffer) => {
  const m = mean(f);
  let v = 0;
  for (const x of f) v += (x - m) ** 2;
  return Math.sqrt(v / f.length);
};
const diff = (a: Buffer, b: Buffer) => {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += Math.abs(a[i]! - b[i]!);
  return d / a.length;
};

const clip = async (spec: Partial<GenSpec> & { style: string }) =>
  frames((await generateClip({ seconds: 1, ...spec, params: { w: W, h: H, ...spec.params } }, dir)).path);

let loudQuiet = "";
let short = "";
beforeAll(() => {
  // a beat that is loud for a second, then 30 dB quieter for a second
  loudQuiet = path.join(dir, "loud-quiet.wav");
  execFileSync(ffmpegCommand(), [
    "-v", "error", "-y", "-f", "lavfi", "-i",
    "aevalsrc=exprs='0.9*sin(2*PI*(50+80*exp(-30*mod(t,0.25)))*mod(t,0.25))*exp(-8*mod(t,0.25))+0.3*sin(2*PI*330*t)+0.2*sin(2*PI*1800*t)*sin(2*PI*2700*t)':s=44100:d=2",
    "-af", "volume='if(lt(t,1),1,0.03)':eval=frame", "-ac", "2", loudQuiet,
  ]);
  short = path.join(dir, "short.wav");
  execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=220:d=0.5", short]);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("generated clips", () => {
  it("offers at least eight styles, each with a line to choose by", () => {
    expect(new Set(ids).size).toBeGreaterThanOrEqual(8);
    for (const s of styles()) expect(s.line.length).toBeGreaterThan(20);
  });

  it("free words land on the nearest style and never throw", () => {
    expect(styleFor("festival visualizations").id).toBe("shapes");
    expect(styleFor("music video visualization").id).toBe("spectrum");
    expect(styleFor("abstract animation").id).toBe("plasma");
    expect(styleFor("PLASMA").id).toBe("plasma");
    expect(styleFor("mandelbrot zoom").id).toBe("fractal");
    for (const w of ["", "zz", "a calm northern sky", "????", "1080p"]) expect(ids).toContain(styleFor(w).id);
  });

  it("every style draws a moving, not flat, picture with no sound, at the length asked", async () => {
    await Promise.all(
      ids.map(async (style) => {
        const fs = await clip({ style, seed: 3 });
        expect(fs.length, style).toBe(30);
        expect(spread(fs[15]!), style).toBeGreaterThan(8);
        expect(diff(fs[3]!, fs[27]!), style).toBeGreaterThan(1);
      }),
    );
  }, 120_000);

  it("draws a landscape frame too", async () => {
    const style = ids[0]!;
    const r = await generateClip({ style, seconds: 0.5, seed: 5, params: { w: H, h: W } }, dir);
    const fs = frames(r.path, H, W);
    expect(fs.length, style).toBe(15);
    expect(spread(fs[10]!), style).toBeGreaterThan(8);
  }, 120_000);

  it("the same seed gives the same frames, another seed others", async () => {
    const style = ids[0]!;
    const [a, b, c] = await Promise.all([clip({ style, seed: 7 }), clip({ style, seed: 7 }), clip({ style, seed: 8 })]);
    expect(a.every((f, i) => f.equals(b[i]!)), style).toBe(true);
    expect(diff(a[20]!, c[20]!), style).toBeGreaterThan(0.5);
  }, 180_000);

  it("the palette sets the colours", async () => {
    const style = ids[0]!;
    const [red, blue] = await Promise.all([
      clip({ style, seed: 2, palette: ["#000000", "#ff2000"] }),
      clip({ style, seed: 2, palette: ["#000000", "#0020ff"] }),
    ]);
    const avg = (fs: Buffer[], ch: number) => fs.reduce((s, f) => s + mean(f, ch), 0) / fs.length;
    expect(avg(red, 0), style).toBeGreaterThan(avg(red, 2) + 2);
    expect(avg(blue, 2), style).toBeGreaterThan(avg(blue, 0) + 2);
  }, 120_000);

  it("with a sound, each style is brighter while it is loud than while it is quiet", async () => {
    await Promise.all(
      ids.map(async (style) => {
        const fs = await clip({ style, seconds: 2, seed: 4, audio: loudQuiet });
        const avg = (a: number, b: number) => fs.slice(a, b).reduce((s, f) => s + mean(f), 0) / (b - a);
        expect(avg(10, 28), style).toBeGreaterThan(avg(42, 60) * 1.1);
      }),
    );
  }, 120_000);

  it("audioStartS picks where in the sound the clip starts", async () => {
    const style = ids[0]!;
    const [fromLoud, fromQuiet] = await Promise.all([
      clip({ style, seconds: 0.8, seed: 4, audio: loudQuiet, audioStartS: 0.1 }),
      clip({ style, seconds: 0.8, seed: 4, audio: loudQuiet, audioStartS: 1.1 }),
    ]);
    const avg = (fs: Buffer[]) => fs.slice(8).reduce((s, f) => s + mean(f), 0) / (fs.length - 8);
    expect(avg(fromLoud), style).toBeGreaterThan(avg(fromQuiet) * 1.1);
  }, 120_000);

  it("a sound shorter than the clip leaves it full length; bad colours are dropped, not fatal", async () => {
    const r = await generateClip(
      { style: "radial", seconds: 2, audio: short, palette: ["red", "#12345", "#00ff88"], params: { w: W, h: H, fps: 24 } },
      dir,
    );
    expect(r).toMatchObject({ w: W, h: H, fps: 24, seconds: 2 });
    expect(frames(r.path).length).toBe(48);
  }, 60_000);

  it("refuses a sound that is not a file here", async () => {
    await expect(generateClip({ style: "spectrum", seconds: 1, audio: "https://example.com/a.mp3" }, dir)).rejects.toThrow(
      /not a file/,
    );
  });

  it("an abort stops the render and leaves nothing behind", async () => {
    const out = mkdtempSync(path.join(dir, "abort-"));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 400);
    await expect(generateClip({ style: "plasma", seconds: 30, params: { w: 1080, h: 1920 } }, out, ac.signal)).rejects.toThrow();
    expect(readdirSync(out)).toEqual([]);
  }, 60_000);

  it("generates an alpha WebM VP9 (yuva420p) audio-reactive visualizer with transparent background and opaque bars (WS-11)", async () => {
    const r = await generateClip(
      { style: "spectrum", seconds: 0.6, seed: 9, audio: loudQuiet, audioStartS: 0.1, alpha: true, params: { w: W, h: H, fps: 15 } },
      dir,
    );
    expect(r.path.endsWith(".webm")).toBe(true);
    expect(r.alpha).toBe(true);
    const ffprobe = ffmpegCommand().replace(/ffmpeg$/, "ffprobe");
    const info = execFileSync(ffprobe, [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=codec_name:stream_tags=alpha_mode", "-of", "csv=p=0", r.path,
    ], { encoding: "utf8" }).trim();
    expect(info).toContain("vp9");
    expect(info).toContain(",1");

    // Decode with libvpx-vp9 to verify alpha channel has both transparent background and opaque active visualizer pixels
    const rgba = execFileSync(ffmpegCommand(), [
      "-v", "error", "-c:v", "libvpx-vp9", "-i", r.path,
      "-vf", "select=eq(n\\,4)", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-",
    ], { maxBuffer: 1 << 24 });
    expect(rgba.length).toBe(W * H * 4);
    let transparent = 0;
    let opaque = 0;
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i]! < 16) transparent++;
      if (rgba[i]! > 128) opaque++;
    }
    expect(transparent).toBeGreaterThan(W * H * 0.1);
    expect(opaque).toBeGreaterThan(20);
  }, 60_000);

  it("extractAudioEnvelope returns normalized rms/bass/beats arrays matching loud vs quiet sections (WS-11)", async () => {
    const env = await extractAudioEnvelope(loudQuiet, 30, 0, 2);
    expect(env).not.toBeNull();
    expect(env!.fps).toBe(30);
    expect(env!.rms.length).toBeGreaterThanOrEqual(55);
    expect(env!.bass.length).toBe(env!.rms.length);
    expect(env!.beats.length).toBe(env!.rms.length);
    for (let i = 0; i < env!.rms.length; i++) {
      expect(env!.rms[i]).toBeGreaterThanOrEqual(0);
      expect(env!.rms[i]).toBeLessThanOrEqual(1);
      expect(env!.bass[i]).toBeGreaterThanOrEqual(0);
      expect(env!.bass[i]).toBeLessThanOrEqual(1);
      expect(env!.beats[i]).toBeGreaterThanOrEqual(0);
      expect(env!.beats[i]).toBeLessThanOrEqual(1);
    }
    const avg = (arr: number[], a: number, b: number) => arr.slice(a, b).reduce((s, x) => s + x, 0) / Math.max(1, b - a);
    expect(avg(env!.rms, 3, 25)).toBeGreaterThan(avg(env!.rms, 35, 55) * 3);
    expect(avg(env!.bass, 3, 25)).toBeGreaterThan(avg(env!.bass, 35, 55) * 3);
  }, 30_000);

  it("renderCardsOnServer renders transparent WebM + 3 PNG stills in both canvas fallback and headless browser modes (WS-11)", async () => {
    const env = await extractAudioEnvelope(loudQuiet, 15, 0, 0.4);
    const script = `function kitFrame(t, card) {
      const s = document.getElementById("stage");
      const rms = (card.audio && card.audio.rms && card.audio.rms[Math.min(card.audio.rms.length - 1, Math.floor(t * card.audio.fps))]) || 0.5;
      const barH = Math.round(20 + rms * 80);
      s.innerHTML = '<svg width="' + card.width + '" height="' + card.height + '" viewBox="0 0 ' + card.width + ' ' + card.height + '">'
        + '<rect x="15" y="' + (card.height - barH - 10) + '" width="60" height="' + barH + '" rx="8" fill="#ff2e63"/>'
        + '</svg>';
    }`;
    const draw = {
      width: 90,
      height: 160,
      fps: 15,
      script,
      cards: [
        {
          id: "c1",
          seconds: 0.2,
          transparent: true,
          content: {
            id: "c1",
            text: "",
            line: "",
            mode: "overlay" as const,
            seconds: 0.2,
            width: 90,
            height: 160,
            fps: 15,
            words: [],
            ...(env ? { audio: env } : {}),
          },
        },
      ],
    };

    // 1. Force pure-Node @napi-rs/canvas + ffmpeg fallback
    const fbDir = mkdtempSync(path.join(dir, "srv-fb-"));
    const fb = await renderCardsOnServer(draw, fbDir, undefined, { forceFallback: true });
    expect(fb.error).toBeUndefined();
    expect(fb.engine).toBe("canvas-fallback");
    expect(fb.arrived).toEqual(["c1"]);
    const fbWebm = path.join(fbDir, "c1.webm");
    expect(existsSync(fbWebm)).toBe(true);
    expect(readFileSync(fbWebm).subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true);
    for (const k of ["first", "middle", "last"]) {
      const p = path.join(fbDir, `c1.${k}.png`);
      expect(existsSync(p)).toBe(true);
      expect(readFileSync(p).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    }

    // 2. Default mode (Playwright headless Chromium when installed, or graceful fallback)
    const pwDir = mkdtempSync(path.join(dir, "srv-pw-"));
    const pw = await renderCardsOnServer(draw, pwDir);
    expect(pw.error).toBeUndefined();
    expect(["playwright", "canvas-fallback"]).toContain(pw.engine);
    expect(pw.arrived).toEqual(["c1"]);
    const pwWebm = path.join(pwDir, "c1.webm");
    expect(existsSync(pwWebm)).toBe(true);
    expect(readFileSync(pwWebm).subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true);
    // Verify alpha channel has both transparent background and opaque SVG bar
    const rgba = execFileSync(ffmpegCommand(), [
      "-v", "error", "-c:v", "libvpx-vp9", "-i", pwWebm,
      "-vf", "select=eq(n\\,1)", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-",
    ], { maxBuffer: 1 << 24 });
    let transparent = 0;
    let opaque = 0;
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i]! < 16) transparent++;
      if (rgba[i]! > 128) opaque++;
    }
    expect(transparent).toBeGreaterThan(90 * 160 * 0.2);
    expect(opaque).toBeGreaterThan(50);
  }, 60_000);

  it("isPngBlank detects solid-black opaque PNGs and empty transparent PNGs while passing visible frames", async () => {
    const { createCanvas } = await import("@napi-rs/canvas");
    const c = createCanvas(32, 32);
    const ctx = c.getContext("2d");

    // Empty transparent canvas
    const emptyPng = c.toBuffer("image/png");
    expect(await isPngBlank(emptyPng, true)).toBe(true);

    // Solid black opaque canvas
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, 32, 32);
    const blackPng = c.toBuffer("image/png");
    expect(await isPngBlank(blackPng, false)).toBe(true);

    // Painted visible rectangle
    ctx.fillStyle = "#ff4466";
    ctx.fillRect(10, 10, 12, 12);
    const litPng = c.toBuffer("image/png");
    expect(await isPngBlank(litPng, false)).toBe(false);
    expect(await isPngBlank(litPng, true)).toBe(false);
  });

  it("renderCardsOnServer rejects a Playwright card script that paints nothing", async () => {
    const out = mkdtempSync(path.join(dir, "srv-blank-"));
    const res = await renderCardsOnServer(
      {
        width: 90,
        height: 160,
        fps: 10,
        script: "function kitFrame() {}",
        cards: [
          {
            id: "c1",
            seconds: 0.2,
            transparent: false,
            content: { id: "c1", text: "", line: "", mode: "cutaway", seconds: 0.2, width: 90, height: 160, fps: 10, words: [] },
          },
        ],
      },
      out,
    );
    if (res.engine === "playwright") {
      expect(res.arrived).toEqual([]);
      expect(res.error).toBe("Card 1 of 1 drew nothing.");
      expect(existsSync(path.join(out, "c1.mp4"))).toBe(false);
    }
  }, 60_000);
});
