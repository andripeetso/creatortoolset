import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlanEffect } from "../../contracts/edit-plan";
import type { Item, Timeline } from "../../contracts/editor";
import { ffmpegCommand } from "../ffmpeg-runtime";

vi.mock("../library/media/run", async (real) => {
  const m = await real<typeof import("../library/media/run")>();
  return { ...m, ffmpeg: vi.fn(m.ffmpeg) };
});

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-plan-render-"));
process.env.DATA_DIR = dir;

const { ffmpeg: ffmpegSpy } = await import("../library/media/run");
const { atempo, dissolveInFilter, renderPlanPreview, safeStretchSpeed, sfxMix, stretchesOf, stretchFilter, TAIL, v2OverlayFilter } = await import("./plan-render");
const { renderPreview, rendersOf } = await import("./preview");
const { emptyTracks } = await import("./timeline");
const { handCheck, NOT_RENDERED } = await import("../../src/lib/nle/check");
const { toNle } = await import("../../src/lib/nle/draft");

const tl = (items: Item[] = []): Timeline => {
  const t: Timeline = {
    name: "Run v1",
    fps: 30,
    width: 320,
    height: 180,
    sources: { game: { versionId: "game", name: "Run", fps: 30, tc: 0, dur: 240, w: 320, h: 180 }, song: { versionId: "song", name: "Song", fps: 30, tc: 0, dur: 300, w: 0, h: 0 } },
    tracks: emptyTracks(),
    markers: [],
    plan: { kind: "hard edit" },
  };
  t.tracks.V1.items = items;
  return t;
};
const shot = (fx: PlanEffect[], over: Partial<Item> = {}): Item => ({ src: "game", in: 0, len: 30, rec: 0, link: "c1", fx, ...over });
const graph = (fx: PlanEffect[], over: Partial<Item> = {}, off = 0) => {
  const i = shot(fx, over);
  return stretchFilter(tl([i]), i, { off, frames: 30, speed: i.speed ?? 1 }, 0);
};
const BASE = "setpts=(PTS-STARTPTS)/1,scale=320:180,crop=320:180:0:0,pad=320:180:0:0:black,setsar=1,fps=30/1,format=yuv420p";

describe("a planned shot's filter graph, per effect", () => {
  it("frames the shot as the timeline does, at its speed, with nothing else when it has no effect", () => {
    expect(graph([])).toBe(`${BASE},${TAIL}`);
    expect(graph([], { speed: 2 })).toMatch(/^setpts=\(PTS-STARTPTS\)\/2,scale=320:180,/);
  });

  it("draws punch, zoom and shake as one scale over time and a crop, in the shot's own time", () => {
    expect(graph([{ type: "punch", at: 0.5, amount: 1.4 }])).toBe(
      `${BASE},scale=w='trunc(320*max(1,(if(between(t+0,0.5,0.8),1.4-0.4*((t+0)-0.5)/0.3,1)))/2)*2':h='trunc(180*max(1,(if(between(t+0,0.5,0.8),1.4-0.4*((t+0)-0.5)/0.3,1)))/2)*2':eval=frame,crop=320:180:x='(iw-ow)/2':y='(ih-oh)/2',copy,${TAIL}`,
    );
    // a later stretch of the shot counts from its own place in it
    expect(graph([{ type: "zoom", at: 0, dur: 1, from: 1, to: 2 }], {}, 0.4)).toContain("if(lt((t+0.4),0),1,if(lt((t+0.4),1),1+1*((t+0.4)-0)/1,2))");
    const shake = graph([{ type: "shake", at: 0.2, dur: 0.3, amount: 0.5 }]);
    expect(shake).toContain("(1.1)");
    expect(shake).toContain("x='(iw-ow)/2+if(between(t+0,0.2,0.5),16*sin((t+0)*83),0)'");
  });

  it("draws flash, glitch, rgb, blur, invert and strobe each over its own window", () => {
    expect(graph([{ type: "flash", at: 0, dur: 0.2 }])).toContain("eq=brightness='if(between(t+0,0,0.2),1-((t+0)-0)/0.2,0)':eval=frame");
    expect(graph([{ type: "flash", at: 0, dur: 0.2, color: "#ff0040" }])).toContain("drawbox=c=0xff0040@0.85:t=fill:enable='between(t+0,0,0.2)'");
    const glitch = graph([{ type: "glitch", at: 0.1, dur: 0.3, amount: 1 }]);
    expect(glitch).toContain("rgbashift=rh=13:bh=-13:gv=7:enable='between(t+0,0.1,0.4)'");
    expect(glitch).toContain("noise=alls=80:allf=t:enable='between(t+0,0.1,0.4)'");
    expect(graph([{ type: "rgb", at: 0, dur: 1, amount: 0.5 }])).toContain("rgbashift=rh=6:bh=-6:gv=0:enable=");
    expect(graph([{ type: "blur", at: 0, dur: 1, amount: 0.5 }])).toContain("gblur=sigma=13:enable='between(t+0,0,1)'");
    expect(graph([{ type: "invert", at: 0.5, dur: 0.25 }])).toContain("negate=enable='between(t+0,0.5,0.75)'");
    expect(graph([{ type: "strobe", at: 0, dur: 1 }])).toContain("negate=enable='between(t+0,0,1)*lt(mod(n,4),2)'");
  });

  it("draws the entry and the texts that fall on it", () => {
    expect(graph([], { enter: "flash" })).toContain("eq=brightness='if(between(t+0,0,0.12)");
    expect(graph([], { enter: "whip" })).toContain("gblur=sigma=40:sigmaV=0.01:enable='between(t+0,0,0.12)'");
    expect(graph([], { enter: "dissolve" })).toContain("fade=t=in:st=0:d=0.3");
    const i = shot([]);
    const withText = stretchFilter(tl([i]), i, { off: 0, frames: 30, speed: 1 }, 2, { font: "/fonts/A.ttf", texts: [{ at: 2.5, dur: 1, text: "GO", place: "top", file: "/t/0.txt" }] });
    expect(withText).toContain("drawtext=fontfile='/fonts/A.ttf':textfile='/t/0.txt':fontsize=13:");
    expect(withText).toContain("y=h*0.12:enable='between(t+2,2.5,3.5)'");
  });

  it("keeps plan texts clear of a reel's buttons on a vertical timeline", () => {
    const i = shot([]);
    const texts = [{ at: 0, dur: 1, text: "GO", place: "top" as const, file: "/t/0.txt" }, { at: 0, dur: 1, text: "NOW", place: "bottom" as const, file: "/t/1.txt" }];
    const at = (t: Timeline) => stretchFilter(t, i, { off: 0, frames: 30, speed: 1 }, 0, { font: "/fonts/A.ttf", texts });
    const upright = Object.assign(tl([i]), { width: 180, height: 320 });
    expect(at(upright)).toContain("y=h*0.14:");
    expect(at(upright)).toContain("y=h*0.65-th:");
    expect(at(tl([i]))).toContain("y=h*0.82-th:");
  });

  it("frames each shot as its frame says, the extra pictures as inputs 2 and 3", () => {
    const t = tl();
    t.sources.wide = { versionId: "wide", name: "Wide", fps: 30, tc: 0, dur: 240, w: 640, h: 180 };
    const g = (over: Partial<Item>, o = {}) => stretchFilter(t, shot([], over), { off: 0, frames: 30, speed: 1 }, 0, o);
    expect(g({ src: "wide", frame: "fit" })).toContain("scale=320:90,crop=320:90:0:0,pad=320:180:0:45:black");
    // a letterbox band of 320/2.39 = 134 rows: 23 black rows above and below
    expect(g({ frame: "letterbox" })).toContain("drawbox=x=0:y=0:w=iw:h=23:c=black:t=fill,drawbox=x=0:y=ih-23:w=iw:h=23:c=black:t=fill");
    expect(g({ src: "wide", frame: "blur" })).toContain("split[pa][pb];[pa]scale=640:180,crop=320:180,gblur=sigma=10,eq=brightness=-0.12[pbg];[pb]scale=320:90[pfg];[pbg][pfg]overlay=x=0:y=45");
    expect(g({ src: "wide", frame: "blur", pan: 20, tilt: 20 })).toContain("overlay=x=20:y=25");
    expect(g({ frame: "inset", zoom: 0.5 }, { under: { w: 320, h: 180 } })).toContain("scale=160:90,pad=iw+4:ih+4:2:2:white,setsar=1,fps=30/1,format=yuv420p[fg];[2:v]setpts=(PTS-STARTPTS)/1,scale=320:180,crop=320:180");
    const split = g({ split: [{ src: "game", in: 30 }, { src: "wide", in: 0 }] });
    // three cells of 60 rows stacked into the frame's 180
    expect(split).toContain("scale=320:180,crop=320:60,setsar=1,fps=30/1,format=yuv420p[c0];[2:v]setpts=(PTS-STARTPTS)/1,scale=320:180,crop=320:60,");
    expect(split).toContain("[3:v]setpts=(PTS-STARTPTS)/1,scale=320:90,crop=320:60,");
    expect(split).toContain("[c0][c1][c2]vstack=inputs=3");
  });

  it("draws reverse, stutter, freeze and zoomblur", () => {
    expect(graph([{ type: "reverse" }])).toMatch(/^trim=duration=1\.0333,reverse,setpts=\(PTS-STARTPTS\)\/1,/);
    // a stutter at 0.5 s of a 0.1 s slice played 3 times: 3 frames looped twice; the freeze after it counts those 6 in
    const g = graph([{ type: "freeze", at: 0.8, dur: 0.2 }, { type: "stutter", at: 0.5, dur: 0.1, amount: 3 }]);
    expect(g).toContain("loop=loop=2:size=3:start=15,loop=loop=6:size=1:start=30,setpts=round(N*1/30/TB)");
    // a later stretch counts from its own place; a loop outside it is not drawn there
    expect(graph([{ type: "freeze", at: 0.2, dur: 0.2 }], {}, 0.4)).not.toContain("loop=");
    const zb = graph([{ type: "zoomblur", at: 0, dur: 0.25, amount: 1 }]);
    expect(zb).toContain("split=3[zb0a][zb0b][zb0c];[zb0b]scale=358:202,crop=320:180[zb0d];[zb0c]scale=396:224,crop=320:180[zb0e];[zb0a][zb0d]blend=all_mode=average:enable='between(t+0,0,0.25)'[zb0f];[zb0f][zb0e]blend=all_mode=average:enable='between(t+0,0,0.25)'");
    expect(zb).toContain("if(between(t+0,0,0.25),1+0.15*(1-((t+0)-0)/0.25),1)");
  });

  it("splits a ramp into steady stretches that play the ramp's source time, and slows sound with atempo", () => {
    const st = stretchesOf({ len: 30, ramp: [{ t: 0, speed: 1 }, { t: 0.5, speed: 0.5 }, { t: 1, speed: 0.5 }] }, 30);
    expect(st.reduce((n, s) => n + s.frames, 0)).toBe(30);
    // the ramp plays 0.375 + 0.25 s of source
    expect(st.reduce((n, s) => n + (s.frames / 30) * s.speed, 0)).toBeCloseTo(0.625, 2);
    expect(stretchesOf({ len: 12, speed: 3 }, 30)).toEqual([{ off: 0, frames: 12, speed: 3 }]);
    expect(atempo(1)).toEqual([]);
    expect(atempo(0.3)).toEqual(["atempo=0.5", "atempo=0.6"]);
    expect(atempo(3)).toEqual(["atempo=3"]);
    expect(atempo(200)).toEqual(["atempo=100", "atempo=2"]);
    expect(atempo(1.00001)).toEqual([]);
    // Near-1 speed must not emit an empty filter clause (`,,`) in sfxMix
    const nearOne = tl([{ src: "game", in: 0, len: 30, rec: 0 }]);
    nearOne.tracks.A3.items = [{ src: "song", in: 0, len: 30, rec: 0, speed: 1.00001 }];
    const mix = sfxMix(nearOne, { song: "/tmp/song.wav" }, 1, "[0:a]", ["A3"])!;
    expect(mix.filter).not.toContain(",,");
  });
});

describe("a planned edit drawn", () => {
  const game = path.join(dir, "game.mp4");
  const song = path.join(dir, "song.wav");
  const ff = (...args: string[]) => execFileSync(ffmpegCommand(), ["-v", "error", "-y", ...args]);
  const probe = (file: string, ...args: string[]) => execFileSync(ffmpegCommand().replace(/ffmpeg$/, "ffprobe"), ["-v", "error", ...args, file], { encoding: "utf8" }).trim();
  const frame = (file: string, n: number) => execFileSync(ffmpegCommand(), ["-v", "error", "-i", file, "-vf", `select=eq(n\\,${n})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
  const mean = (b: Buffer) => b.reduce((n, x) => n + x, 0) / b.length;
  beforeAll(() => {
    ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=8", "-f", "lavfi", "-i", "sine=f=440:d=8", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", game);
    ff("-f", "lavfi", "-i", "sine=f=880:d=10", song);
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("renders every effect and a ramp to the frame, with the song under it, through the preview's own entry", async () => {
    const items: Item[] = [
      { src: "game", in: 0, len: 15, rec: 0, link: "c1", fx: [{ type: "flash", at: 0, dur: 0.3 }] },
      { src: "game", in: 30, len: 15, rec: 15, link: "c2", fx: [{ type: "punch", at: 0, amount: 1.5 }, { type: "shake", at: 0, dur: 0.5, amount: 1 }] },
      { src: "game", in: 60, len: 15, rec: 30, link: "c3", fx: [{ type: "glitch", at: 0, dur: 0.5, amount: 1 }, { type: "rgb", at: 0, dur: 0.5 }] },
      { src: "game", in: 90, len: 15, rec: 45, link: "c4", fx: [{ type: "blur", at: 0, dur: 0.5, amount: 1 }, { type: "strobe", at: 0, dur: 0.5 }] },
      { src: "game", in: 120, len: 15, rec: 60, link: "c5", fx: [{ type: "invert", at: 0, dur: 0.5 }, { type: "zoom", at: 0, dur: 0.5, from: 1, to: 2 }], enter: "whip" },
      { src: "game", in: 150, len: 30, rec: 75, link: "c6", ramp: [{ t: 0, speed: 2 }, { t: 1, speed: 0.5 }], enter: "dissolve" },
    ];
    const t = tl(items);
    t.tracks.A1.items = [{ src: "game", in: 30, len: 15, rec: 15, link: "c2", gainDb: -12 }];
    t.tracks.A2.items = [{ src: "song", in: 30, len: 105, rec: 0 }];
    t.plan = { kind: "hard edit", texts: [{ at: 0.2, dur: 1, text: "Tiny Acrobatics", place: "middle" }] };
    const out = path.join(dir, "all.mp4");
    await renderPreview(t, { game, song }, out);
    expect(Number(probe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(105);
    expect(Math.abs(Number(probe(out, "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0")) - 3.5)).toBeLessThan(0.06);
    // the flash is white at its start; the inverted shot is darker or lighter than the same frames drawn plainly
    expect(mean(frame(out, 0))).toBeGreaterThan(200);
    const plain = path.join(dir, "plain.mp4");
    await renderPlanPreview(tl([{ src: "game", in: 120, len: 15, rec: 0, link: "c1" }]), { game, song }, plain);
    expect(Math.abs(mean(frame(out, 62)) - mean(frame(plain, 2)))).toBeGreaterThan(10);
  }, 120_000);

  it("draws each frame's geometry: fit, blur, an inset over the shot before, a split, a letterbox", async () => {
    const white = path.join(dir, "white.mp4");
    const black = path.join(dir, "black.mp4");
    ff("-f", "lavfi", "-i", "color=c=white:s=320x180:r=30:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", white);
    ff("-f", "lavfi", "-i", "color=c=black:s=320x180:r=30:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", black);
    const src = (id: string) => ({ versionId: id, name: id, fps: 30, tc: 0, dur: 120, w: 320, h: 180 });
    const of = (width: number, height: number, items: Item[]): Timeline => {
      const t: Timeline = { name: "Frames v1", fps: 30, width, height, sources: { white: src("white"), black: src("black") }, tracks: emptyTracks(), markers: [], plan: { kind: "hard edit" } };
      t.tracks.V1.items = items;
      return t;
    };
    // a tall frame (180x320) of wide footage: fitted it is 180x101
    const tall = path.join(dir, "frames.mp4");
    await renderPlanPreview(
      of(180, 320, [
        { src: "white", in: 0, len: 6, rec: 0, frame: "fit" },
        { src: "white", in: 6, len: 6, rec: 6, frame: "blur" },
        { src: "black", in: 0, len: 6, rec: 12 },
        { src: "white", in: 12, len: 6, rec: 18, frame: "inset", zoom: 0.5 },
        { src: "black", in: 6, len: 6, rec: 24, split: [{ src: "white", in: 18 }, { src: "black", in: 12 }] },
      ]),
      { white, black },
      tall,
    );
    const px = (b: Buffer, w: number, x: number, y: number) => b[y * w + x]!;
    const fit = frame(tall, 3);
    expect(px(fit, 180, 90, 10)).toBeLessThan(30);
    expect(px(fit, 180, 90, 160)).toBeGreaterThan(220);
    // whole over a blurred copy: the band above the picture is lit, not black
    expect(px(frame(tall, 9), 180, 90, 10)).toBeGreaterThan(120);
    // half the width, over the black shot before it
    const inset = frame(tall, 21);
    expect(px(inset, 180, 90, 160)).toBeGreaterThan(220);
    expect(px(inset, 180, 10, 160)).toBeLessThan(30);
    // three cells of 106, 106 and 108 rows: the middle one white
    const split = frame(tall, 27);
    expect(px(split, 180, 90, 50)).toBeLessThan(30);
    expect(px(split, 180, 90, 160)).toBeGreaterThan(220);
    expect(px(split, 180, 90, 270)).toBeLessThan(30);
    const wide = path.join(dir, "letterbox.mp4");
    await renderPlanPreview(of(320, 180, [{ src: "white", in: 0, len: 6, rec: 0, frame: "letterbox" }]), { white, black }, wide);
    const lb = frame(wide, 3);
    expect(px(lb, 320, 160, 8)).toBeLessThan(30);
    expect(px(lb, 320, 160, 90)).toBeGreaterThan(220);
  }, 120_000);

  it("plays a shot backwards, repeats a stutter's slice, holds a freeze, and keeps the shot's length", async () => {
    const run = async (name: string, fx: PlanEffect[]) => {
      const out = path.join(dir, `${name}.mp4`);
      await renderPlanPreview(tl([{ src: "game", in: 30, len: 30, rec: 0, link: "c1", fx }]), { game, song }, out);
      expect(Number(probe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(30);
      return out;
    };
    const diff = (a: Buffer, b: Buffer) => a.reduce((n, x, i) => n + Math.abs(x - b[i]!), 0) / a.length;
    const plain = await run("plain", []);
    // backwards: its first frame is the plain shot's last
    expect(diff(frame(await run("reverse", [{ type: "reverse" }]), 0), frame(plain, 29))).toBeLessThan(diff(frame(plain, 0), frame(plain, 29)) / 3);
    // a 3-frame slice from frame 9 played three times: frame 12 is frame 9 again
    const st = await run("stutter", [{ type: "stutter", at: 0.3, dur: 0.1, amount: 3 }]);
    expect(diff(frame(st, 12), frame(st, 9))).toBeLessThan(diff(frame(plain, 12), frame(plain, 9)) / 2);
    const fr = await run("freeze", [{ type: "freeze", at: 0.2, dur: 0.3 }]);
    expect(diff(frame(fr, 6), frame(fr, 14))).toBeLessThan(diff(frame(plain, 6), frame(plain, 14)) / 2);
    expect(diff(frame(await run("zoomblur", [{ type: "zoomblur", at: 0, dur: 0.5, amount: 1 }]), 2), frame(plain, 2))).toBeGreaterThan(2);
  }, 120_000);

  it("draws the B-roll on V2 over the shots, to the frame at 23.976 fps, in a file like the one with no B-roll", async () => {
    const [black, moving, card] = ["black24.mp4", "moving24.mp4", "card.png"].map((f) => path.join(dir, f));
    ff("-f", "lavfi", "-i", "color=c=black:s=320x180:r=24000/1001:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", black);
    ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=24000/1001:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", moving);
    ff("-f", "lavfi", "-i", "color=c=white:s=320x180", "-frames:v", "1", card);
    const src = (id: string, dur = 72) => ({ versionId: id, name: id, fps: 23.976, tc: 0, dur, w: 320, h: 180 });
    const t: Timeline = { name: "Rolls v1", fps: 23.976, width: 320, height: 180, sources: { black: src("black"), moving: src("moving"), card: src("card", 0), song: tl().sources.song! }, tracks: emptyTracks(), markers: [], plan: { kind: "hard edit" } };
    // shots of 5, 6 and 37 frames: joined, their stamps fall a tick off the frame grid, and a cutaway lost its last frame
    t.tracks.V1.items = [{ src: "black", in: 0, len: 5, rec: 0 }, { src: "black", in: 5, len: 6, rec: 5 }, { src: "black", in: 11, len: 37, rec: 11 }];
    // a clip that fills the frame over frames 12-23, then a still at half size over frames 30-35
    t.tracks.V2.items = [{ src: "moving", in: 6, len: 12, rec: 12 }, { src: "card", in: 0, len: 6, rec: 30, zoom: 0.5 }];
    t.tracks.A2.items = [{ src: "song", in: 0, len: 48, rec: 0 }];
    t.tracks.A3.items = [{ src: "song", in: 0, len: 6, rec: 24 }];
    const files = { black, moving, card, song };
    const SIZE = 320 * 180;
    const frames = (file: string) => {
      const b = execFileSync(ffmpegCommand(), ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 1 << 26 });
      return Array.from({ length: b.length / SIZE }, (_, n) => b.subarray(n * SIZE, (n + 1) * SIZE));
    };
    const diff = (a: Buffer, b: Buffer) => a.reduce((n, x, i) => n + Math.abs(x - b[i]!), 0) / a.length;
    const shape = (file: string) => probe(file, "-select_streams", "v:0", "-show_entries", "stream=codec_name,profile,pix_fmt,r_frame_rate,time_base,color_space,color_range", "-of", "csv=p=0");

    // with the song and a sound effect before them, the B-roll's files are inputs 3 and 4
    const out = path.join(dir, "v2.mp4");
    await renderPreview(t, files, out);
    const got = frames(out);
    const from = frames(moving);
    expect(got).toHaveLength(48);
    expect(Math.abs(Number(probe(out, "-select_streams", "v:0", "-show_entries", "stream=duration", "-of", "csv=p=0")) - (48 * 1001) / 24000)).toBeLessThan(0.02);
    // the shot shows up to the frame before the clip and from the frame after it; each frame between is the clip's own
    expect(mean(got[11]!)).toBeLessThan(30);
    expect(mean(got[24]!)).toBeLessThan(30);
    for (let j = 0; j < 12; j++) {
      const near = [5 + j, 6 + j, 7 + j].map((n) => diff(got[12 + j]!, from[n]!));
      expect(near.indexOf(Math.min(...near)), `frame ${12 + j}`).toBe(1);
    }
    // the still sits in the middle of the shot for its six frames, and the shot shows around it
    const px = (b: Buffer, x: number, y: number) => b[y * 320 + x]!;
    for (const n of [30, 35]) {
      expect(px(got[n]!, 160, 90)).toBeGreaterThan(220);
      expect(px(got[n]!, 20, 20)).toBeLessThan(30);
    }
    expect(px(got[29]!, 160, 90)).toBeLessThan(30);
    expect(px(got[36]!, 160, 90)).toBeLessThan(30);

    // the track hidden: the joined picture is copied, and the file has the same shape
    const hidden = structuredClone(t);
    hidden.tracks.V2.hidden = true;
    const copied = path.join(dir, "v2-hidden.mp4");
    await renderPlanPreview(hidden, files, copied);
    expect(mean(frames(copied)[12]!)).toBeLessThan(30);
    expect(shape(out)).toBe(shape(copied));

    // no song and no sound effect: the B-roll's file is input 1
    const bare = structuredClone(t);
    bare.tracks.A2.items = [];
    bare.tracks.A3.items = [];
    const alone = path.join(dir, "v2-alone.mp4");
    await renderPlanPreview(bare, files, alone);
    const lone = frames(alone);
    expect(lone).toHaveLength(48);
    expect(diff(lone[12]!, from[6]!)).toBeLessThan(diff(lone[12]!, lone[11]!) / 3);
  }, 120_000);

  it("keeps exact frame count and duration for stutter/freeze at 29.97 fps", async () => {
    const ntsc = path.join(dir, "ntsc.mp4");
    ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=30000/1001:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", ntsc);
    const t: Timeline = {
      name: "NTSC v1",
      fps: 29.97,
      width: 320,
      height: 180,
      sources: { ntsc: { versionId: "ntsc", name: "NTSC", fps: 29.97, tc: 0, dur: 120, w: 320, h: 180 } },
      tracks: emptyTracks(),
      markers: [],
      plan: { kind: "hard edit" },
    };
    t.tracks.V1.items = [{ src: "ntsc", in: 0, len: 60, rec: 0, fx: [{ type: "stutter", at: 0.4, dur: 0.1, amount: 3 }, { type: "freeze", at: 1.1, dur: 0.3 }] }];
    const out = path.join(dir, "ntsc-fx.mp4");
    await renderPlanPreview(t, { ntsc }, out);
    expect(Number(probe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(60);
    const dur = Number(probe(out, "-select_streams", "v:0", "-show_entries", "stream=duration", "-of", "csv=p=0"));
    expect(Math.abs(dur - (60 * 1001) / 30000)).toBeLessThan(0.02);
  }, 120_000);

  it("composites a VP9+alpha WebM overlay at rec > 0 over a colored base and premultiplies V1 alpha onto black in renderPlanPreview", async () => {
    const blue = path.join(dir, "plan-blue.mp4");
    const ovWebm = path.join(dir, "plan-ov.webm");
    const semiV1 = path.join(dir, "plan-semi-v1.webm");
    ff("-f", "lavfi", "-i", "color=c=0x0044cc:s=320x180:r=30:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", blue);
    ff(
      "-f", "lavfi", "-i",
      "color=c=black@0:s=320x180:r=30:d=1,format=rgba,drawbox=x=110:y=40:w=100:h=100:color=0xff0000@1:t=fill:replace=1,format=yuva420p",
      "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", ovWebm,
    );
    ff(
      "-f", "lavfi", "-i",
      "color=c=0xff0000@0:s=320x180:r=30:d=1,format=rgba,drawbox=x=110:y=40:w=100:h=100:color=0xff0000@0.5:t=fill:replace=1,format=yuva420p",
      "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", semiV1,
    );
    const rgbAt = (file: string, n: number, x: number, y: number) => {
      const rgb = execFileSync(ffmpegCommand(), ["-v", "error", "-i", file, "-vf", `select=eq(n\\,${n})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
      const i = (y * 320 + x) * 3;
      return [rgb[i]!, rgb[i + 1]!, rgb[i + 2]!] as const;
    };

    // Part 1: VP9+alpha overlay at rec = 15 (> 0) over blue V1 base
    const t: Timeline = {
      name: "Plan Alpha v1",
      fps: 30,
      width: 320,
      height: 180,
      sources: {
        blue: { versionId: "blue", name: "Blue", fps: 30, tc: 0, dur: 60, w: 320, h: 180 },
        ov: { versionId: "ov", name: "Overlay", fps: 30, tc: 0, dur: 30, w: 320, h: 180, file: "cards/v1/ov.webm", alpha: true },
      },
      tracks: emptyTracks(),
      markers: [],
      plan: { kind: "hard edit" },
    };
    t.tracks.V1.items = [{ src: "blue", in: 0, len: 45, rec: 0 }];
    t.tracks.V3 = { name: "Video 3", items: [{ src: "ov", in: 0, len: 20, rec: 15, zoom: 1 }] };
    const out = path.join(dir, "plan-alpha-ov.mp4");
    await renderPlanPreview(t, { blue, ov: ovWebm }, out);
    expect(Number(probe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(45);
    // 1.5s at 30fps with 1s GOP on the v2 overlay pass -> keyframes at ~0s and ~1s for responsive scrubbing
    const keyPts = probe(out, "-select_streams", "v:0", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0")
      .split(/\r?\n/)
      .map((line) => line.trim().split(","))
      .filter(([, flags]) => flags?.includes("K"))
      .map(([pts]) => Number(pts))
      .filter((n) => Number.isFinite(n));
    expect(keyPts.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < keyPts.length; i++) {
      expect(keyPts[i]! - keyPts[i - 1]!).toBeLessThanOrEqual(1.1);
    }
    // Frame 10 (before rec=15): both corner and center show blue base
    const [b10r, , b10b] = rgbAt(out, 10, 160, 90);
    expect(b10b).toBeGreaterThan(150);
    expect(b10r).toBeLessThan(40);
    // Frame 25 (during overlay rec=15..34): corner stays blue, center shows red overlay
    const [c25r, , c25b] = rgbAt(out, 25, 20, 20);
    expect(c25b).toBeGreaterThan(150);
    expect(c25r).toBeLessThan(40);
    const [m25r, m25g, m25b] = rgbAt(out, 25, 160, 90);
    expect(m25r).toBeGreaterThan(180);
    expect(m25g).toBeLessThan(40);
    expect(m25b).toBeLessThan(40);
    // Frame 40 (after overlay ends): center returns to blue base
    const [b40r, , b40b] = rgbAt(out, 40, 160, 90);
    expect(b40b).toBeGreaterThan(150);
    expect(b40r).toBeLessThan(40);

    // Part 2: alpha: true WebM placed directly on V1 premultiplies semi-transparent pixels onto black
    const tV1: Timeline = {
      name: "Plan Alpha V1",
      fps: 30,
      width: 320,
      height: 180,
      sources: {
        semi: { versionId: "semi", name: "Semi", fps: 30, tc: 0, dur: 30, w: 320, h: 180, file: "cards/v1/semi.webm", alpha: true },
      },
      tracks: emptyTracks(),
      markers: [],
      plan: { kind: "hard edit" },
    };
    tV1.tracks.V1.items = [{ src: "semi", in: 0, len: 15, rec: 0 }];
    const outV1 = path.join(dir, "plan-alpha-v1.mp4");
    await renderPlanPreview(tV1, { semi: semiV1 }, outV1);
    // Transparent red background (alpha=0) -> black
    const [tr, tg, tb] = rgbAt(outV1, 7, 20, 20);
    expect(tr).toBeLessThan(20);
    expect(tg).toBeLessThan(20);
    expect(tb).toBeLessThan(20);
    // Semi-transparent red center (alpha=0.5) -> ~half red
    const [sr, sg, sb] = rgbAt(outV1, 7, 160, 90);
    expect(sr).toBeGreaterThan(85);
    expect(sr).toBeLessThan(165);
    expect(sg).toBeLessThan(35);
    expect(sb).toBeLessThan(35);
  }, 120_000);

  it("clamps stretch speeds <= 0 or < 0.05 consistently across setpts, atempo, gainFilter, and srcOff in renderPlanPreview", async () => {
    expect(safeStretchSpeed(0)).toBe(0.05);
    expect(safeStretchSpeed(-0.5)).toBe(0.05);
    expect(safeStretchSpeed(0.01)).toBe(0.05);
    expect(safeStretchSpeed(Number.NaN)).toBe(1);
    expect(safeStretchSpeed(0.5)).toBe(0.5);

    const t = tl([
      {
        src: "game",
        in: 0,
        len: 12,
        rec: 0,
        link: "c1",
        ramp: [
          { t: 0, speed: 0 },
          { t: 0.2, speed: -0.2 },
          { t: 0.4, speed: 0.01 },
        ],
      },
    ]);
    t.tracks.A1.items = [
      {
        src: "game",
        in: 0,
        len: 12,
        rec: 0,
        link: "c1",
        keys: { gain_db: [[0, 0, "linear"], [30, -12, "linear"]] },
      } as unknown as Item,
    ];
    const out = path.join(dir, "clamped-speed.mp4");
    vi.mocked(ffmpegSpy).mockClear();
    await renderPlanPreview(t, { game, song }, out);
    expect(Number(probe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(12);

    const segCalls = vi.mocked(ffmpegSpy).mock.calls
      .map(([args]) => args)
      .filter((args) => args.includes("-af") && args.includes("-filter_complex"));
    expect(segCalls.length).toBeGreaterThanOrEqual(2);

    const expectedAtempo = atempo(0.05).join(",");
    const ssValues: number[] = [];
    for (const args of segCalls) {
      const vf = args[args.indexOf("-filter_complex") + 1]!;
      const af = args[args.indexOf("-af") + 1]!;
      const ss = Number(args[args.indexOf("-ss") + 1]!);
      ssValues.push(ss);
      expect(vf).toContain("setpts=(PTS-STARTPTS)/0.05");
      expect(af).toContain(expectedAtempo);
      expect(af).toContain("t*1.5");
    }
    // srcOff advances by secs(s.frames) * 0.05 on every stretch (never stalls at 0 or goes negative)
    expect(ssValues[0]).toBeCloseTo(0, 5);
    for (let i = 1; i < ssValues.length; i++) {
      expect(ssValues[i]!).toBeGreaterThan(ssValues[i - 1]!);
    }
    expect(ssValues[1]).toBeCloseTo(0.005, 5);
  }, 60_000);
});

describe("the B-roll on V2 of a planned edit", () => {
  const broll = (over: Partial<Item> = {}): Item => ({ src: "game", in: 30, len: 15, rec: 15, ...over });
  const withV2 = (items: Item[]): Timeline => {
    const t = tl([shot([], { len: 90 })]);
    t.sources.card = { versionId: "card", name: "Card", fps: 30, tc: 0, dur: 0, w: 320, h: 180 };
    t.tracks.V2.items = items;
    return t;
  };
  const files = { game: "/f/game.mp4", card: "/f/card.png" };

  it("is nothing to draw when V2 is hidden, empty, all switched off or has no file here", () => {
    const hidden = withV2([broll()]);
    hidden.tracks.V2.hidden = true;
    expect(v2OverlayFilter(hidden, files, 1)).toBeNull();
    expect(v2OverlayFilter(withV2([]), files, 1)).toBeNull();
    expect(v2OverlayFilter(withV2([broll({ enabled: false })]), files, 1)).toBeNull();
    expect(v2OverlayFilter(withV2([broll()]), {}, 1)).toBeNull();
  });

  it("lays two clips over the joined shots, each for exactly its own frames, ungraded, from the input it is told", () => {
    // a still at half size after a clip that fills the frame, given out of order
    const v2 = v2OverlayFilter(withV2([broll({ src: "card", in: 0, rec: 45, zoom: 0.5 }), broll()]), files, 3)!;
    // the clip from its in point, a frame over its length; the still as it is, held by the filter
    expect(v2.inputs).toEqual(["-ss", "1.000000", "-t", "0.533333", "-i", "/f/game.mp4", "-i", "/f/card.png"]);
    expect(v2.filter.split(";")).toEqual([
      "[0:v]fps=30/1[v2b]",
      `[3:v]scale=320:180,crop=320:180:0:0,pad=320:180:0:0:black,setsar=1,fps=30/1,format=yuv420p,trim=end_frame=15,${TAIL},setpts=PTS-STARTPTS+round(0.500000/TB)[v2_0]`,
      "[v2b][v2_0]overlay=eof_action=pass[v2m_0]",
      `[4:v]trim=end_frame=1,tpad=stop=-1:stop_mode=clone,scale=160:90,crop=160:90:0:0,format=yuva420p,pad=320:180:80:45:black@0,setsar=1,fps=30/1,format=yuva420p,trim=end_frame=15,${TAIL.replace("yuv420p", "yuva420p")},setpts=PTS-STARTPTS+round(1.500000/TB)[v2_1]`,
      `[v2m_0][v2_1]overlay=eof_action=pass,${TAIL}[v]`,
    ]);
  });

  it("is in what a planned edit's render draws, so the save takes a clip dragged onto V2", () => {
    const t = withV2([broll()]);
    expect(rendersOf(t).edj_version).toBe(2);
    expect(rendersOf(t).tracks.V2).toEqual(["zoom", "pan", "tilt", "rot", "opacity", "speed", "fade_in", "fade_out", "enabled", "flip", "crop", "freeze", "hidden"]);
    expect(handCheck(toNle(t), rendersOf(t))).toEqual([]);
    // a server that draws no V2 for it refuses the same timeline
    const { V2: _, ...rest } = rendersOf(t).tracks;
    expect(handCheck(toNle(t), { ...rendersOf(t), tracks: rest })).toEqual([`${NOT_RENDERED}: V2`]);
  });

  it("emits -c:v libvpx-vp9 and yuva420p for a full-frame (zoom: 1) alpha WebM overlay", () => {
    const t = tl([shot([], { len: 90 })]);
    t.sources.ov = { versionId: "ov", name: "Overlay", fps: 30, tc: 0, dur: 30, w: 320, h: 180, file: "cards/v1/ov.webm", alpha: true };
    t.tracks.V3 = { name: "Video 3", items: [{ src: "ov", in: 0, len: 15, rec: 15, zoom: 1 }] };
    const v2 = v2OverlayFilter(t, { game: "/f/game.mp4", ov: "/f/ov.webm" }, 2)!;
    expect(v2.inputs).toEqual(["-c:v", "libvpx-vp9", "-ss", "0.000000", "-t", "0.533333", "-i", "/f/ov.webm"]);
    expect(v2.filter).toContain("format=yuva420p");
    expect(v2.filter).toContain(TAIL.replace("yuv420p", "yuva420p"));
  });
});

describe("the sound effects on A3 are heard in the preview", () => {
  const sdir = path.join(dir, "a3");
  const game = path.join(sdir, "game.mp4");
  const beep = path.join(sdir, "beep.wav");
  const ff = (...args: string[]) => execFileSync(ffmpegCommand(), ["-v", "error", "-y", ...args]);
  // the RMS level of the sound in [from, to) seconds, mono
  const level = (file: string, from: number, to: number) => {
    const b = execFileSync(ffmpegCommand(), ["-v", "error", "-ss", String(from), "-t", String(to - from), "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], { maxBuffer: 1 << 26 });
    let sum = 0;
    for (let i = 0; i + 1 < b.length; i += 2) sum += (b.readInt16LE(i) / 32768) ** 2;
    return Math.sqrt(sum / (b.length / 2));
  };
  // one silent 3 s shot, and a 0.5 s beep on A3 at 1 s
  const timeline = (plan: boolean): Timeline => {
    const t: Timeline = {
      name: "Run v1",
      fps: 30,
      width: 320,
      height: 180,
      sources: {
        game: { versionId: "game", name: "Run", fps: 30, tc: 0, dur: 90, w: 320, h: 180 },
        beep: { versionId: "beep", name: "Beep", fps: 30, tc: 0, dur: 15, w: 0, h: 0 },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    t.tracks.V1.items = [{ src: "game", in: 0, len: 90, rec: 0, link: "c1" }];
    t.tracks.A3.items = [{ src: "beep", in: 0, len: 15, rec: 30, gainDb: -12 }];
    if (plan) t.plan = { kind: "hard edit" };
    return t;
  };
  beforeAll(() => {
    mkdirSync(sdir, { recursive: true });
    ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", game);
    ff("-f", "lavfi", "-i", "sine=f=1000:d=0.5", beep);
  }, 60_000);
  afterAll(() => rmSync(sdir, { recursive: true, force: true }));

  it("mixes A3 into a planned cut and into a draft, at its place and nowhere else", async () => {
    for (const plan of [true, false]) {
      const out = path.join(sdir, `${plan ? "plan" : "draft"}.mp4`);
      await renderPreview(timeline(plan), { game, beep }, out);
      expect(level(out, 0.05, 0.9)).toBeLessThan(0.002);
      expect(level(out, 1.05, 1.45)).toBeGreaterThan(0.01);
    }
  }, 120_000);

  it("skips a soundless A2 clip and muted A3 in renderPlanPreview without crashing or loudnorming silence", async () => {
    const t = timeline(true);
    // soundless video file placed on A2, and A3 muted: nothing is heard, loudnorm must be skipped
    t.tracks.A2.items = [{ src: "game", in: 0, len: 90, rec: 0 }];
    t.tracks.A3.mute = true;
    const out = path.join(sdir, "silent-plan.mp4");
    await renderPlanPreview(t, { game, beep }, out);
    expect(level(out, 0.05, 2.5)).toBeLessThan(0.002);
  }, 120_000);

  it("compiles Edj v2 opacity, fade_in, blend_mode, and animated zoom in v2OverlayFilter, and audibly ducks A2 via keys.gain_db in renderPlanPreview", async () => {
    const tFilter = tl([{ src: "game", in: 0, len: 60, rec: 0, link: "c1" }]);
    tFilter.tracks.V2.items = [
      {
        src: "game",
        in: 0,
        len: 30,
        rec: 0,
        opacity: 0.7,
        fade_in: 6,
        blend_mode: "screen",
        keys: { zoom: [[0, 0.8, "linear"], [29, 1.2, "linear"]] },
      } as Item,
    ];
    const v2 = v2OverlayFilter(tFilter, { game: "/f/game.mp4" }, 1)!;
    expect(v2.filter).toContain("fade=t=in");
    expect(v2.filter).toContain("alpha=1");
    expect(v2.filter).toContain("blend=all_mode=screen");
    expect(v2.filter).toContain("alphamerge");
    expect(v2.filter).toContain("eval=frame");

    const tDuck = timeline(true);
    const tone = path.join(sdir, "duck-song.wav");
    ff("-f", "lavfi", "-i", "sine=f=660:d=3", tone);
    tDuck.sources.tone = { versionId: "tone", name: "Song", fps: 30, tc: 0, dur: 90, w: 0, h: 0 };
    tDuck.tracks.A3.items = [];
    tDuck.tracks.A2.items = [
      {
        src: "tone",
        in: 0,
        len: 90,
        rec: 0,
        norm_db: -2,
        keys: {
          gain_db: [
            [0, 0, "linear"],
            [24, 0, "linear"],
            [30, -24, "linear"],
            [89, -24, "linear"],
          ],
        },
      } as unknown as Item,
    ];
    const mix = sfxMix(tDuck, { game, tone }, 1, "[0:a]", ["A2"])!;
    expect(mix.filter).toContain("volume='pow(10,");
    expect(mix.filter).toContain(":eval=frame");

    const out = path.join(sdir, "plan-duck.mp4");
    await renderPlanPreview(tDuck, { game, tone }, out);
    const loudPart = level(out, 0.1, 0.7);
    const duckedPart = level(out, 1.2, 2.0);
    expect(loudPart).toBeGreaterThan(0.05);
    expect(loudPart / Math.max(duckedPart, 1e-6)).toBeGreaterThan(4);
  }, 120_000);

  it("sanitizes flash effect colors to 6-digit hex before interpolating into FFmpeg drawbox", async () => {
    const { stretchFilter } = await import("./plan-render");
    const t = timeline(false);
    const clean = stretchFilter(
      t,
      { src: "game", in: 0, len: 30, rec: 0, fx: [{ type: "flash", at: 0.2, dur: 0.1, color: "#ff00aa" }] },
      { off: 0, frames: 30, speed: 1 },
      0,
    );
    expect(clean).toContain("drawbox=c=0xff00aa@0.85");

    const injected = stretchFilter(
      t,
      { src: "game", in: 0, len: 30, rec: 0, fx: [{ type: "flash", at: 0.2, dur: 0.1, color: "#fff:t=fill,geq=0" }] },
      { off: 0, frames: 30, speed: 1 },
      0,
    );
    expect(injected).toContain("drawbox=c=0xffffff@0.85");
    expect(injected).not.toContain("geq=0");
  });

  it("joins dissolve shots with real xfade + afade instead of dip-to-black while preserving exact frame count, including speed-ramped shots", async () => {
    const { dissolveInFilter: dIn, stretchFilter: sf } = await import("./plan-render");
    const t = timeline(false);
    const itDissolve: Item = { src: "game", in: 0, len: 30, rec: 30, enter: "dissolve" };
    // Standalone/opening dissolve keeps fade-in; crossfade-joined shot omits dip-to-black
    expect(sf(t, itDissolve, { off: 0, frames: 30, speed: 1 }, 1)).toContain("fade=t=in:st=0:d=0.3");
    expect(sf(t, itDissolve, { off: 0, frames: 30, speed: 1 }, 1, { crossfade: true })).not.toContain("fade=t=in");

    const j = dIn({ nextFrames: 15, fps: 30, dissolveFrames: 6 })!;
    expect(j.dissolveFrames).toBe(6);
    expect(j.filter).toContain("loop=loop=6:size=1:start=0");
    expect(j.filter).toContain("xfade=transition=fade:duration=0.200000:offset=0");
    expect(j.filter).toContain("afade=t=in:st=0:d=0.200000:curve=qsin");

    // End-to-end render: white shot (15f) -> speed-ramped grey shot (30f, ramp 0.8 -> 1.4 so stretches.length > 1) with enter: "dissolve"
    // Without whole-shot concat, dissolveInFilter would clamp to the first 0.1s stretch (2f) instead of full 0.3s (9f)!
    const white = path.join(sdir, "xfade-white.mp4");
    const grey = path.join(sdir, "xfade-grey.mp4");
    ff("-f", "lavfi", "-i", "color=c=white:s=320x180:r=30:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", white);
    ff("-f", "lavfi", "-i", "color=c=0x808080:s=320x180:r=30:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", grey);
    const xtl: Timeline = {
      name: "Tiny Acrobatics Dissolve",
      fps: 30,
      width: 320,
      height: 180,
      sources: {
        white: { versionId: "white", name: "White", fps: 30, tc: 0, dur: 60, w: 320, h: 180 },
        grey: { versionId: "grey", name: "Grey", fps: 30, tc: 0, dur: 60, w: 320, h: 180 },
      },
      tracks: emptyTracks(),
      markers: [],
      plan: { kind: "hard edit" },
    };
    xtl.tracks.V1.items = [
      { src: "white", in: 0, len: 15, rec: 0 },
      { src: "grey", in: 0, len: 30, rec: 15, enter: "dissolve", ramp: [{ t: 0, speed: 0.8 }, { t: 1, speed: 1.4 }] },
    ];
    const out = path.join(sdir, "xfade-real.mp4");
    await renderPlanPreview(xtl, { white, grey }, out);
    const nFrames = Number(
      execFileSync(ffmpegCommand().replace(/ffmpeg$/, "ffprobe"), ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", out], { encoding: "utf8" }).trim(),
    );
    expect(nFrames).toBe(45);
    const luma = (n: number) => {
      const b = execFileSync(ffmpegCommand(), ["-v", "error", "-i", out, "-vf", `select=eq(n\\,${n})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
      return b.reduce((a, c) => a + c, 0) / b.length;
    };
    // Frame 10 is white (~235); frame 15..21 dissolves smoothly across stretch boundaries (stretch 0 ends at frame 17!)
    expect(luma(10)).toBeGreaterThan(220);
    expect(luma(15)).toBeGreaterThan(150);
    // Past the first 3-frame stretch boundary (frame 19), a full 9-frame dissolve is still mid-blend (> 145), whereas a 2-frame clamped dissolve would already be flat grey (~128)!
    expect(luma(19)).toBeGreaterThan(145);
    expect(luma(19)).toBeLessThan(luma(15));
    expect(luma(35)).toBeGreaterThan(110);
    expect(luma(35)).toBeLessThan(145);
  }, 60_000);

  it("guards stretchFilter against zero speed, clamps negative sfxMix adelay to 0, and returns null from dissolveInFilter when dissolveFrames < 1", () => {
    const tl: Timeline = {
      name: "Tiny Acrobatics Guard Test",
      fps: 30,
      width: 1080,
      height: 1920,
      sources: {
        a: { versionId: "a", name: "A", fps: 30, tc: 0, dur: 90, w: 1080, h: 1920 },
        sfx: { versionId: "sfx", name: "Whoosh", fps: 30, tc: 0, dur: 30, w: 0, h: 0 },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    const item: Item = { src: "a", in: 0, len: 30, rec: 0 };
    const f = stretchFilter(tl, item, { off: 0, frames: 30, speed: 0 }, 0);
    expect(f).toContain("setpts=(PTS-STARTPTS)/0.05");
    expect(f).not.toContain("/0,");

    tl.tracks.A3.items = [{ src: "sfx", in: 0, len: 15, rec: -9 }];
    const mix = sfxMix(tl, { sfx: "/tmp/whoosh.wav" }, 1, "[bed]")!;
    expect(mix.filter).toContain("adelay=0:all=1");
    expect(mix.filter).not.toContain("adelay=-");

    expect(dissolveInFilter({ nextFrames: 30, fps: 30, dissolveFrames: 0 })).toBeNull();
    expect(dissolveInFilter({ nextFrames: 30, fps: 30, dissolveFrames: -3 })).toBeNull();
    expect(dissolveInFilter({ nextFrames: 30, fps: 30, dissolveFrames: 1 })?.dissolveFrames).toBe(1);
  });

  it("clamps tiny and extreme speeds consistently in sfxMix and v2OverlayFilter", () => {
    const t: Timeline = {
      name: "Speed Clamp Test",
      fps: 30,
      width: 320,
      height: 180,
      sources: {
        game: { versionId: "game", name: "Game", fps: 30, tc: 0, dur: 90, w: 320, h: 180 },
        beep: { versionId: "beep", name: "Beep", fps: 30, tc: 0, dur: 90, w: 0, h: 0 },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    t.tracks.V1.items = [{ src: "game", in: 0, len: 60, rec: 0 }];
    t.tracks.V2.items = [
      { src: "game", in: 0, len: 30, rec: 0, speed: 0.01 },
      { src: "game", in: 0, len: 30, rec: 30, speed: 0 },
    ];
    t.tracks.A3.items = [
      {
        src: "beep",
        in: 0,
        len: 30,
        rec: 0,
        speed: 0.01,
        keys: { gain_db: [[0, 0, "linear"], [30, -12, "linear"]] },
      } as unknown as Item,
      {
        src: "beep",
        in: 0,
        len: 30,
        rec: 30,
        speed: 5000,
        keys: { gain_db: [[0, 0, "linear"], [30, -12, "linear"]] },
      } as unknown as Item,
    ];

    const v2 = v2OverlayFilter(t, { game: "/f/game.mp4" }, 1)!;
    // Both 0.01 and 0 clamp to 0.05 in setpts and input duration trim (Math.ceil(31 * 0.05) = 2 frames = 0.066667s)
    expect(v2.filter).toContain("setpts=(PTS-STARTPTS)/0.05");
    expect(v2.filter).not.toContain("/0.01");
    expect(v2.filter).not.toContain("/0,");
    expect(v2.inputs.filter((x) => x === "0.066667")).toHaveLength(2);

    const mix = sfxMix(t, { beep: "/f/beep.wav" }, 1, "[0:a]", ["A3"])!;
    // Tiny speed 0.01 -> clamped to 0.05 for both atempo and gainFilter (src.fps * 0.05 = 1.5)
    expect(mix.filter).toContain(atempo(0.05).join(","));
    expect(mix.filter).toContain("t*1.5");
    // Extreme speed 5000 -> capped at 1000 for both atempo (100*10) and gainFilter (src.fps * 1000 = 30000)
    expect(mix.filter).toContain("atempo=100,atempo=10");
    expect(mix.filter).toContain("t*30000");
    expect(mix.filter).not.toContain("t*150000");
  });

  it("renders consecutive dissolves in O(N) without re-encoding previous segments", async () => {
    const { dissolveInFilter } = await import("./plan-render");
    const f = dissolveInFilter({ nextFrames: 15, fps: 30, dissolveFrames: 6 })!;
    expect(f.dissolveFrames).toBe(6);
    expect(f.filter).toContain("xfade=transition=fade:duration=0.200000:offset=0");
    expect(f.filter).toContain("afade=t=in:st=0:d=0.200000:curve=qsin");
    expect(dissolveInFilter({ nextFrames: 1, fps: 30 })).toBeNull();
    expect(dissolveInFilter({ nextFrames: 15, fps: 30, dissolveFrames: 0 })).toBeNull();

    const white = path.join(sdir, "seq-white.mp4");
    const grey = path.join(sdir, "seq-grey.mp4");
    const dark = path.join(sdir, "seq-dark.mp4");
    ff("-f", "lavfi", "-i", "color=c=white:s=320x180:r=30:d=2", "-f", "lavfi", "-i", "sine=f=440:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", white);
    ff("-f", "lavfi", "-i", "color=c=0x888888:s=320x180:r=30:d=2", "-f", "lavfi", "-i", "sine=f=660:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", grey);
    ff("-f", "lavfi", "-i", "color=c=0x303030:s=320x180:r=30:d=2", "-f", "lavfi", "-i", "sine=f=880:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", dark);
    const seqTl: Timeline = {
      name: "Tiny Acrobatics Consecutive Dissolve",
      fps: 30,
      width: 320,
      height: 180,
      sources: {
        white: { versionId: "white", name: "White", fps: 30, tc: 0, dur: 60, w: 320, h: 180 },
        grey: { versionId: "grey", name: "Grey", fps: 30, tc: 0, dur: 60, w: 320, h: 180 },
        dark: { versionId: "dark", name: "Dark", fps: 30, tc: 0, dur: 60, w: 320, h: 180 },
      },
      tracks: emptyTracks(),
      markers: [],
      plan: { kind: "hard edit" },
    };
    seqTl.tracks.V1.items = [
      { src: "white", in: 0, len: 15, rec: 0, link: "c1" },
      { src: "grey", in: 0, len: 15, rec: 15, link: "c2", enter: "dissolve" },
      { src: "dark", in: 0, len: 15, rec: 30, link: "c3", enter: "dissolve" },
    ];
    seqTl.tracks.A1.items = [
      { src: "white", in: 0, len: 15, rec: 0, link: "c1" },
      { src: "grey", in: 0, len: 15, rec: 15, link: "c2" },
      { src: "dark", in: 0, len: 15, rec: 30, link: "c3" },
    ];
    const out = path.join(sdir, "seq-dissolve.mp4");
    vi.mocked(ffmpegSpy).mockClear();
    await renderPlanPreview(seqTl, { white, grey, dark }, out);

    // Exact total frame count (45) and audio duration (~1.5s)
    const nFrames = Number(
      execFileSync(ffmpegCommand().replace(/ffmpeg$/, "ffprobe"), ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", out], { encoding: "utf8" }).trim(),
    );
    expect(nFrames).toBe(45);
    const aDur = Number(
      execFileSync(ffmpegCommand().replace(/ffmpeg$/, "ffprobe"), ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0", out], { encoding: "utf8" }).trim(),
    );
    expect(Math.abs(aDur - 1.5)).toBeLessThan(0.06);
    expect(level(out, 0.1, 1.4)).toBeGreaterThan(0.01);

    // Every xfade pass encodes ONLY its own 15-frame shot (never 30 or 45 cumulative frames!)
    const xfadeCalls = vi.mocked(ffmpegSpy).mock.calls
      .map(([args]) => args)
      .filter((args) => args.some((a) => a.endsWith("-xfade.mov")));
    expect(xfadeCalls).toHaveLength(2);
    for (const args of xfadeCalls) {
      expect(args[args.indexOf("-frames:v") + 1]).toBe("15");
    }

    // Both dissolves transition smoothly across white (~235) -> grey (~136) -> dark (~56)
    const luma = (n: number) => {
      const b = execFileSync(ffmpegCommand(), ["-v", "error", "-i", out, "-vf", `select=eq(n\\,${n})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
      return b.reduce((a, c) => a + c, 0) / b.length;
    };
    expect(luma(10)).toBeGreaterThan(220);
    expect(luma(18)).toBeGreaterThan(140);
    expect(luma(18)).toBeLessThan(luma(15));
    expect(luma(26)).toBeGreaterThan(120);
    expect(luma(26)).toBeLessThan(155);
    expect(luma(33)).toBeGreaterThan(75);
    expect(luma(33)).toBeLessThan(luma(30));
    expect(luma(41)).toBeGreaterThan(35);
    expect(luma(41)).toBeLessThan(75);
  }, 60_000);
});

