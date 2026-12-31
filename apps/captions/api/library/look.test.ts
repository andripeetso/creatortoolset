import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { ffmpegCommand } from "../ffmpeg-runtime";

import type { InferenceSession } from "onnxruntime-node";

const mediaRunOverride = vi.hoisted(() => ({
  runMediaTool: null as (typeof import("./media/run").runMediaTool) | null,
}));
vi.mock("./media/run", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./media/run")>();
  return {
    ...actual,
    runMediaTool: (...args: Parameters<typeof actual.runMediaTool>) =>
      mediaRunOverride.runMediaTool ? mediaRunOverride.runMediaTool(...args) : actual.runMediaTool(...args),
  };
});

const cutsOverride = vi.hoisted(() => ({
  cutModel: null as (() => Promise<InferenceSession | null>) | null,
}));
vi.mock("./cuts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cuts")>();
  return {
    ...actual,
    cutModel: () => (cutsOverride.cutModel ? cutsOverride.cutModel() : actual.cutModel()),
  };
});

import { ffmpegSlot, runMediaTool, withSignal } from "./media/run";
import { blurOf, cameraOf, lookPrompt, measuresOf, parseShowinfoPtsLine, pictureHash, projOf, qualityOf, readPicture, SAME_PICTURE_BITS, samePicture, SHAKE_BURST_BAD, SHAKE_OK, shiftOf, shotsOf, stretchSheetsSequential, zoomOf, type PictureRead } from "./look";
import { MIGRATIONS } from "./schema";
import { setUserLine, storeStretches, stretchesOf } from "./stretches";

describe("picture hash", () => {
  const frame = (f: (x: number, y: number) => number) => Uint8Array.from({ length: 72 }, (_, i) => f(i % 9, Math.floor(i / 9)));
  it("the same picture, a little brighter, is the same; another picture is not", () => {
    const a = frame((x, y) => (x * 23 + y * 7) % 251);
    const brighter = frame((x, y) => Math.min(255, ((x * 23 + y * 7) % 251) + 3));
    const other = frame((x, y) => (x * 61 + y * 97 + 13) % 241);
    expect(samePicture(pictureHash(a), pictureHash(brighter))).toBe(true);
    expect(samePicture(pictureHash(a), pictureHash(other))).toBe(false);
  });
  it(`up to ${SAME_PICTURE_BITS} bits apart is the same picture (a still scene, 0-3 measured); 5 is another moment (one fight's, 6-11 measured)`, () => {
    expect(SAME_PICTURE_BITS).toBe(4);
    expect(samePicture("0000000000000000", "000000000000000f")).toBe(true);
    expect(samePicture("0000000000000000", "100000000000000f")).toBe(false);
  });
  it("an empty or broken hash is never the same", () => {
    expect(samePicture("", "")).toBe(false);
    expect(samePicture("zz", "0000000000000000")).toBe(false);
  });
});

describe("stretchesOf", () => {
  it("reads in order, and the person's own line wins", () => {
    const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
    mkdirSync(scratch, { recursive: true });
    const db = new DatabaseSync(path.join(mkdtempSync(path.join(scratch, "stretches-")), "l.db"));
    db.exec("PRAGMA foreign_keys = OFF");
    for (const m of MIGRATIONS) db.exec(m);
    const add = db.prepare("INSERT INTO stretches (version_id, seg, a, b, motion, action, clear, tags, text, ph, source, stamp, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)");
    add.run("v1", 1, 6, 12, 0.9, 5, 1, '["fight","boss"]', "a boss fight", "00ff00ff00ff00ff", "ai", "s1");
    add.run("v1", 0, 0, 6, 0.1, 0, 0, '["menu"]', "character select", "ffffffffffffffff", "ai", "s1");
    add.run("v1", 0, 0, 6, 0.1, 0, 0, "[]", "his own line", null, "user", null);
    const got = stretchesOf(db, "v1");
    expect(got.map((s) => [s.seg, s.text, s.source])).toEqual([
      [0, "his own line", "user"],
      [1, "a boss fight", "ai"],
    ]);
    expect(got[1]).toMatchObject({ action: 5, clear: true, tags: ["fight", "boss"], stamp: "s1" });
  });
});

describe("how a shot is taken", () => {
  const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(path.join(scratch, "quality-"));
  /** 3 s of a busy test picture, 25 a second, through `vf` (the same crop for every take, so they differ only by it) */
  const take = async (name: string, vf: string) => {
    const file = path.join(dir, `${name}.mp4`);
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=704x396:r=25:d=3", "-vf", vf, "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", file]);
    const read = await readPicture(file, 25);
    return qualityOf(read, 0, read.step.length);
  };
  const still = "crop=640:360:32:18";

  it("names a blurry, a dark and a shaky take, and a good one not, scored below it", async () => {
    const good = await take("good", still);
    const blurry = await take("blurry", `${still},gblur=sigma=4`);
    const dark = await take("dark", `${still},lutyuv=y=val*0.25`);
    const shaky = await take("shaky", "crop=640:360:32+28*sin(2*PI*t*4.3):18+16*sin(2*PI*t*6.1+1)");
    expect(good.flaws).toBeUndefined();
    expect(blurry.flaws).toEqual(["blurry"]);
    expect(dark.flaws).toContain("too dark");
    expect(shaky.flaws).toEqual(["shaky"]);
    for (const bad of [blurry, dark, shaky]) expect(bad.quality!).toBeLessThan(good.quality!);
  }, 60_000);

  it("reads a move of the whole picture to a tenth of a pixel, and a frame without detail as unknown", () => {
    const W = 160;
    const H = 90;
    const pic = (dx: number) => Float32Array.from({ length: W * H }, (_, i) => 128 + 50 * Math.sin(((i % W) + dx) / 5) + 50 * Math.cos(Math.floor(i / W) / 7));
    const [x, y] = shiftOf(pic(0), pic(-2.5), W, H);
    expect(x * W).toBeCloseTo(2.5, 0);
    expect(Math.abs(y * H)).toBeLessThan(0.2);
    expect(blurOf(new Uint8Array(W * H).fill(90), W, H)).toBe(-1);
  });

  it("flags a steady stretch with a sustained violent camera-drop tail as shaky", () => {
    const fps = 30;
    const n = 180; // 6 s: 4.5 s steady + 1.5 s violent camera-drop tail
    const shift = new Float32Array(n * 2);
    for (let i = 135; i < n; i++) {
      shift[2 * i] = i % 2 === 0 ? 0.012 : -0.012;
      shift[2 * i + 1] = i % 2 === 0 ? 0.008 : -0.008;
    }
    const read: PictureRead = {
      fps,
      step: new Float32Array(n),
      cut: new Float32Array(n),
      lag: new Float32Array(n),
      hi: new Float32Array(n).fill(0.8),
      blur: new Float32Array(Math.ceil((n / fps) * 2)).fill(0.3),
      shift,
    };
    const m = measuresOf(read, 0, n)!;
    expect(m.shake).toBeLessThan(SHAKE_OK); // whole-shot median alone stays steady
    expect(m.shakeBurst).toBeGreaterThanOrEqual(SHAKE_BURST_BAD);
    const q = qualityOf(read, 0, n);
    expect(q.flaws).toEqual(["shaky"]);
    expect(q.quality!).toBeLessThanOrEqual(0.5);
  });

  it("does not flag a single-frame spike or a smooth pan as shaky", () => {
    const fps = 30;
    const n = 150; // 5 s
    const makeRead = (shift: Float32Array): PictureRead => ({
      fps,
      step: new Float32Array(n),
      cut: new Float32Array(n),
      lag: new Float32Array(n),
      hi: new Float32Array(n).fill(0.8),
      blur: new Float32Array(Math.ceil((n / fps) * 2)).fill(0.3),
      shift,
    });
    // single-frame displacement glitch (shift +0.04 on frame 75, -0.04 on frame 76 -> 3 consecutive large jolts)
    const spike = new Float32Array(n * 2);
    spike[2 * 75] = 0.04;
    spike[2 * 76] = -0.04;
    expect(qualityOf(makeRead(spike), 0, n)).toEqual({ quality: 1 });

    // smooth pan with gentle 0.4 s ramp-in and ramp-out
    const pan = new Float32Array(n * 2);
    for (let i = 1; i < n; i++) {
      const ramp = Math.min(1, i / 12, (n - i) / 12);
      pan[2 * i] = 0.015 * ramp;
    }
    expect(qualityOf(makeRead(pan), 0, n)).toEqual({ quality: 1 });
  });

  it("blends DOVER-Mobile quality scores when present and runs end-to-end when DOVER_MODEL_PATH is configured", async () => {
    const { doverScoreFrom } = await import("./cuts");
    expect(doverScoreFrom(0.15, -0.02)).toBeGreaterThan(doverScoreFrom(0.05, -0.14));
    const fps = 30;
    const n = 90;
    const base: PictureRead = {
      fps,
      step: new Float32Array(n),
      cut: new Float32Array(n),
      lag: new Float32Array(n),
      hi: new Float32Array(n).fill(0.8),
      blur: new Float32Array(6).fill(0.25),
      shift: new Float32Array(n * 2),
    };
    const high = qualityOf({ ...base, dover: new Float32Array(12).fill(0.86) }, 0, n);
    const low = qualityOf({ ...base, dover: new Float32Array(12).fill(0.28) }, 0, n);
    expect(high.quality!).toBeGreaterThan(low.quality!);

    if (process.env.DOVER_MODEL_PATH) {
      const sharpFile = path.join(dir, "dover-sharp.mp4");
      const softFile = path.join(dir, "dover-soft.mp4");
      execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=25:d=2", "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", sharpFile]);
      execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=25:d=2", "-vf", "gblur=sigma=6", "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", softFile]);
      const [rSharp, rSoft] = [await readPicture(sharpFile, 25), await readPicture(softFile, 25)];
      expect(rSharp.dover?.length).toBeGreaterThan(0);
      expect(rSoft.dover?.length).toBeGreaterThan(0);
      expect(measuresOf(rSharp, 0, rSharp.step.length)?.dover!).toBeGreaterThan(measuresOf(rSoft, 0, rSoft.step.length)?.dover!);
      expect(qualityOf(rSharp, 0, rSharp.step.length).quality!).toBeGreaterThan(qualityOf(rSoft, 0, rSoft.step.length).quality!);
    }
  }, 60_000);

  it("is kept with the stretch, also under the person's own line", () => {
    const db = new DatabaseSync(path.join(dir, "l.db"));
    db.exec("PRAGMA foreign_keys = OFF");
    for (const m of MIGRATIONS) db.exec(m);
    storeStretches(db, "v1", [
      { a: 0, b: 4, motion: 0.2, quality: 0.3, flaws: ["blurry"], camera: "dolly-out" },
      { a: 4, b: 8, motion: 0.5, camera: "pan-right" },
    ]);
    expect(setUserLine(db, "v1", 0, "the jump")).toBe(true);
    expect(stretchesOf(db, "v1").map((x) => [x.text, x.quality, x.flaws, x.camera])).toEqual([
      ["the jump", 0.3, ["blurry"], "dolly-out"],
      ["", null, [], "pan-right"],
    ]);
  });

  it("classifies dolly-in, dolly-out, pans, tilts, static and handheld from 2D warped frames without confusing pan for dolly", () => {
    const W = 160;
    const H = 90;
    const fps = 25;
    const n = 50; // 2 s
    const zLag = Math.max(1, Math.round(0.25 * fps));
    // Rich 2D textured scene with both horizontal and vertical features at multiple frequencies
    const scene = (x: number, y: number) =>
      128 +
      42 * Math.sin(x * 0.23 + 0.4) * Math.cos(y * 0.19 - 0.2) +
      35 * Math.sin(x * 0.51 - y * 0.37) +
      28 * Math.cos(x * 0.13 + y * 0.43);
    const render = (scale: number, ox: number, oy: number) => {
      const f = new Float32Array(W * H);
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          const sx = (x - W / 2) / scale + W / 2 + ox;
          const sy = (y - H / 2) / scale + H / 2 + oy;
          f[y * W + x] = Math.max(0, Math.min(255, scene(sx, sy)));
        }
      return f;
    };
    const run = (pose: (t: number) => { scale: number; ox: number; oy: number }) => {
      const shift = new Float32Array(n * 2);
      const zoom = new Float32Array(n);
      const ring: { cols: Float64Array; rows: Float64Array; cx: number; cy: number }[] = [];
      let prev: Float32Array | null = null;
      let cumX = 0;
      let cumY = 0;
      for (let i = 0; i < n; i++) {
        const { scale, ox, oy } = pose(i / fps);
        const f = render(scale, ox, oy);
        const [cols, rows] = projOf(f, W, H);
        const [dx, dy] = prev ? shiftOf(prev, f, W, H) : [0, 0];
        shift[2 * i] = dx;
        shift[2 * i + 1] = dy;
        cumX += dx;
        cumY += dy;
        const back = ring.length >= zLag ? ring[ring.length - zLag]! : undefined;
        zoom[i] = back ? zoomOf(back.cols, back.rows, cols, rows, Math.round((cumX - back.cx) * W), Math.round((cumY - back.cy) * H)) : 0;
        ring.push({ cols, rows, cx: cumX, cy: cumY });
        if (ring.length > zLag + 1) ring.shift();
        prev = f;
      }
      const read: PictureRead = { fps, step: new Float32Array(n), cut: new Float32Array(n), lag: new Float32Array(n), shift, zoom };
      return cameraOf(read, 0, n).camera;
    };

    expect(run((t) => ({ scale: 1 + 0.14 * t, ox: 0, oy: 0 }))).toBe("dolly-in");
    expect(run((t) => ({ scale: 1.3 - 0.14 * t, ox: 0, oy: 0 }))).toBe("dolly-out");
    // Camera panning right moves sampling window +ox (scene moves left in frame)
    expect(run((t) => ({ scale: 1, ox: 18 * t, oy: 0 }))).toBe("pan-right");
    expect(run((t) => ({ scale: 1, ox: -18 * t, oy: 0 }))).toBe("pan-left");
    // Camera tilting down moves sampling window +oy (scene moves up in frame)
    expect(run((t) => ({ scale: 1, ox: 0, oy: 12 * t }))).toBe("tilt-down");
    expect(run((t) => ({ scale: 1, ox: 0, oy: -12 * t }))).toBe("tilt-up");
    expect(run(() => ({ scale: 1, ox: 0, oy: 0 }))).toBe("static");
    expect(run((t) => ({ scale: 1, ox: 3.5 * Math.sin(2 * Math.PI * 1.5 * t), oy: 2.5 * Math.cos(2 * Math.PI * 1.5 * t) }))).toBe("handheld");

    // 30 fps tripod shot with ±0.12 px/frame sub-pixel noise stays static (never mislabeled handheld)
    const n30 = 90;
    const noisy = new Float32Array(n30 * 2);
    for (let i = 1; i < n30; i++) {
      const sgn = i % 2 === 0 ? 1 : -1;
      noisy[2 * i] = (sgn * 0.12) / W;
      noisy[2 * i + 1] = (-sgn * 0.12) / H;
    }
    expect(cameraOf({ fps: 30, step: new Float32Array(n30), cut: new Float32Array(n30), lag: new Float32Array(n30), shift: noisy }, 0, n30).camera).toBe("static");
  });

  it("reads pan-right end-to-end through ffmpeg readPicture and shotsOf", async () => {
    const file = path.join(dir, "cam-pan.mp4");
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=800x450:r=25:d=3", "-vf", "crop=640:360:min(160\\,50*t):45", "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", file]);
    const read = await readPicture(file, 25);
    expect(shotsOf(read, 3)[0]?.camera).toBe("pan-right");
  }, 60_000);
});

describe("lookPrompt", () => {
  it("instructs the rated vision rubric to reject camera-handling / floor / putting-camera-away frames and note framing", () => {
    const rated = lookPrompt(["Picture 1"], false, "", true);
    expect(rated.system).toMatch(/camera handling/i);
    expect(rated.system).toMatch(/putting the camera away/i);
    expect(rated.system).toMatch(/floor/i);
    expect(rated.system).toMatch(/action:\s*0,\s*clear:\s*false/i);
    expect(rated.system).toMatch(/wide, medium, close-up, detail/i);
    expect(rated.system).toMatch(/screen recordings.*never as junk/i);
    const unrated = lookPrompt(["Picture 1"], false, "", false);
    expect(unrated.system).not.toMatch(/putting the camera away/i);
    expect(unrated.system).toMatch(/Never mark screen recordings, desktops, slides/i);
    expect(unrated.system).not.toMatch(/"junk: ui"/i);
  });

  it("never marks screen recordings, slides, or static shots as junk; tags them neutrally while still catching dark/flat blackouts", async () => {
    const { CX, CY, isScreenUi, junkOf, looks } = await import("./look");
    // Desktop / slide frame with flat panels and crisp text lines
    const page = new Float32Array(64 * 36).fill(230);
    for (let x = 4; x < 50; x++) page[4 * 64 + x] = 30;
    for (let y = 18; y < 36; y++) for (let x = 28; x < 64; x++) page[y * 64 + x] = (x * 37 + y * 91) % 255;
    const stats = looks(page, 64, 36, new Float32Array(64 * 36).fill(8));
    expect(junkOf(stats)).toBe("");
    expect(isScreenUi(stats)).toBe(true);
    // Truly dark/flat blackout frames are still caught
    expect(junkOf({ luma: 0.02, detail: 0.05, panels: 0, tint: 0 })).toBe("dark");
    expect(junkOf({ luma: 0.5, detail: 0.005, panels: 0, tint: 0 })).toBe("flat");

    // Static screen recording stretch gets neutral tags, never junk
    const n = 50;
    const uiRead: PictureRead = {
      fps: 25,
      step: new Float32Array(n),
      cut: new Float32Array(n),
      lag: new Float32Array(n), // static
      junk: Array(n).fill(""),
      ui: Array(n).fill(true),
      maps: new Uint8Array(n * CX * CY),
    };
    const [uiShot] = shotsOf(uiRead, 2);
    expect(uiShot!.junk).toBeUndefined();
    expect(uiShot!.tags).toEqual(["screen_ui", "static_shot"]);

    // Dark lens-cap blackout stretch is still marked junk: "dark"
    const darkRead: PictureRead = {
      fps: 25,
      step: new Float32Array(n),
      cut: new Float32Array(n),
      lag: new Float32Array(n),
      junk: Array(n).fill("dark"),
      ui: Array(n).fill(false),
      maps: new Uint8Array(n * CX * CY),
    };
    const [darkShot] = shotsOf(darkRead, 2);
    expect(darkShot!.junk).toBe("dark");
    expect(darkShot!.tags).toBeUndefined();
  });

  it("parses showinfo pts_time values including scientific notation and negative timestamps", () => {
    expect(parseShowinfoPtsLine("[Parsed_showinfo_1 @ 0x1] n:   0 pts:      1 pts_time:1e-05 duration:100")).toBeCloseTo(1e-5, 10);
    expect(parseShowinfoPtsLine("[Parsed_showinfo_1 @ 0x1] n:   1 pts:   -100 pts_time:-0.033333 duration:100")).toBeCloseTo(-0.033333, 6);
    expect(parseShowinfoPtsLine("[Parsed_showinfo_1 @ 0x1] n:   2 pts:  90000 pts_time:3.5E+01 pos:1234")).toBe(35);
    expect(parseShowinfoPtsLine("[Parsed_showinfo_1 @ 0x1] n:   3 pts:    N/A pts_time:N/A duration:100")).toBeNull();
    expect(parseShowinfoPtsLine("no timestamp on this line")).toBeNull();
  });

  it.each([
    ["Unrecognized option '/filter:v'.", ["-/filter:v", "-filter_script:v"]],
    ["Invalid data found when processing input", ["-/filter:v"]],
  ] as const)("only retries with the older filter option for an unsupported flag (%s)", async (message, expected) => {
    const out = path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "sheet.jpg");
    const options: string[] = [];
    mediaRunOverride.runMediaTool = async (args) => {
      options.push(args[args.indexOf("vfr") + 1]!);
      return { code: 1, stdout: Buffer.alloc(0), stderr: message, timedOut: false, aborted: false };
    };
    try {
      await expect(stretchSheetsSequential("clip.mp4", [{ a: 0, b: 3 }], 3, true, [out])).rejects.toThrow(message);
      expect(options).toEqual(expected);
    } finally {
      mediaRunOverride.runMediaTool = null;
    }
  });

  it("rejects sequential sheet decode when ffmpeg emits pts_time:N/A so timestamps are never silently shifted", async () => {
    const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
    mkdirSync(scratch, { recursive: true });
    const outDir = mkdtempSync(path.join(scratch, "look-pts-mismatch-"));
    mediaRunOverride.runMediaTool = async (args, opts) => {
      const outPattern = args.at(-1)!;
      const framesDir = path.dirname(outPattern);
      // Produce 3 PNG frames while showinfo only yields 2 numeric pts_time lines (middle frame is pts_time:N/A)
      for (const n of [1, 2, 3]) writeFileSync(path.join(framesDir, `f_${String(n).padStart(6, "0")}.png`), "png");
      opts?.onStderrChunk?.(
        [
          "[Parsed_showinfo_2 @ 0x1] n:   0 pts:    0 pts_time:0.500 duration:100",
          "[Parsed_showinfo_2 @ 0x1] n:   1 pts:  N/A pts_time:N/A duration:100",
          "[Parsed_showinfo_2 @ 0x1] n:   2 pts: 9000 pts_time:2.500 duration:100",
          "",
        ].join("\n"),
      );
      return { code: 0, stdout: Buffer.alloc(0), stderr: "", timedOut: false, aborted: false };
    };
    try {
      await expect(
        stretchSheetsSequential("clip.mp4", [{ a: 0, b: 3 }], 3, true, [path.join(outDir, "sheet-0.jpg")]),
      ).rejects.toThrow(/PTS count mismatch: parsed 2 timestamps for 3 frames/);
      // Scratch .seq-* workDir is cleaned up in finally
      expect(readdirSync(outDir)).toEqual([]);
    } finally {
      mediaRunOverride.runMediaTool = null;
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("short-circuits pre-aborted jobSignal immediately without waiting on a saturated ffmpegSlot", async () => {
    const prevConc = process.env.FFMPEG_CONCURRENCY;
    process.env.FFMPEG_CONCURRENCY = "1";
    const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
    mkdirSync(scratch, { recursive: true });
    const outDir = mkdtempSync(path.join(scratch, "look-slot-abort-"));
    let releaseSlot!: () => void;
    const held = ffmpegSlot(() => new Promise<void>((r) => (releaseSlot = r)), false);
    const raceNotHung = <T>(p: Promise<T>) =>
      Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("blocked on ffmpegSlot")), 500))]);
    try {
      const preAborted = new AbortController();
      const abortErr = new Error("job cancelled before slot");
      preAborted.abort(abortErr);

      // runMediaTool resolves immediately with aborted: true without waiting on the occupied heavy slot
      const toolRes = await raceNotHung(
        withSignal(preAborted.signal, () => runMediaTool(["-version"], { soon: false })),
      );
      expect(toolRes).toEqual({ code: null, stdout: Buffer.alloc(0), stderr: "", timedOut: false, aborted: true });

      // stretchSheetsSequential also short-circuits before queueing into ffmpegSlot
      await expect(
        raceNotHung(
          withSignal(preAborted.signal, () =>
            stretchSheetsSequential("nonexistent.mp4", [{ a: 0, b: 3 }], 3, true, [path.join(outDir, "sheet-0.jpg")]),
          ),
        ),
      ).rejects.toMatchObject({ name: "AbortError", message: "ffmpeg sequential decode aborted" });

      // readPicture falls back to jobSignal() and short-circuits before cutModel() / ffmpegSlot
      await expect(
        raceNotHung(withSignal(preAborted.signal, () => readPicture("nonexistent.mp4", 25))),
      ).rejects.toBe(abortErr);

      // An initially-active signal that aborts while queued in a saturated ffmpegSlot rejects immediately without calling cutModel()
      const queuedAbort = new AbortController();
      let cutModelCalled = false;
      cutsOverride.cutModel = async () => {
        cutModelCalled = true;
        return null;
      };
      const queuedRead = readPicture("nonexistent.mp4", 25, queuedAbort.signal);
      const queuedErr = new Error("aborted while queued");
      setTimeout(() => queuedAbort.abort(queuedErr), 20);
      await expect(raceNotHung(queuedRead)).rejects.toBe(queuedErr);
      expect(cutModelCalled).toBe(false);
    } finally {
      cutsOverride.cutModel = null;
      releaseSlot();
      await held;
      if (prevConc === undefined) delete process.env.FFMPEG_CONCURRENCY;
      else process.env.FFMPEG_CONCURRENCY = prevConc;
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("drains in-flight cutModel session.run() before calling model.release() when readPicture aborts mid-decode", async () => {
    const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
    mkdirSync(scratch, { recursive: true });
    const outDir = mkdtempSync(path.join(scratch, "look-drain-"));
    const clip = path.join(outDir, "tiny-acrobatics-drain.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=6",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      clip,
    ]);

    const events: string[] = [];
    let runCalls = 0;
    let notifyRunStarted!: () => void;
    const runStarted = new Promise<void>((r) => (notifyRunStarted = r));
    let finishRun!: () => void;
    const runGate = new Promise<void>((r) => (finishRun = r));

    const fakeSession = {
      inputNames: ["input"],
      outputNames: ["one", "many"],
      run: async () => {
        runCalls++;
        events.push("run:start");
        notifyRunStarted();
        await runGate;
        events.push("run:end");
        return {
          one: { data: new Float32Array(100) },
          many: { data: new Float32Array(100) },
        };
      },
      release: async () => {
        events.push("release");
      },
    } as unknown as InferenceSession;

    cutsOverride.cutModel = async () => fakeSession;
    const ac = new AbortController();
    try {
      const pending = readPicture(clip, 25, ac.signal);
      // Wait until the first window is actively inside session.run()
      await runStarted;
      // Abort ffmpeg mid-decode while session.run() is still in flight
      ac.abort(new Error("cancelled mid-decode"));
      // Give ffmpeg error/close handlers time to fire; release() must NOT run while session.run() is pending
      await new Promise((r) => setTimeout(r, 80));
      expect(events).toEqual(["run:start"]);

      // Now let the in-flight inference finish; release() runs strictly afterward and no second window starts
      finishRun();
      await expect(pending).rejects.toThrow();
      expect(events).toEqual(["run:start", "run:end", "release"]);
      expect(runCalls).toBe(1);
    } finally {
      cutsOverride.cutModel = null;
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("closestExtractedFrame selects exact cut frame at >= 50fps instead of bleeding pre-cut frame within 20ms", async () => {
    const { closestExtractedFrame } = await import("./look");
    // 60fps: frame 59 is at 0.983333s (within 0.02s of 1.0s), frame 60 is at 1.000000s (hard cut)
    const frames60 = [
      { file: "f_58.png", pts: 58 / 60 },
      { file: "f_59_pre_cut.png", pts: 59 / 60 },
      { file: "f_60_post_cut.png", pts: 60 / 60 },
      { file: "f_61.png", pts: 61 / 60 },
    ];
    expect(closestExtractedFrame(frames60, 1.0)).toBe("f_60_post_cut.png");

    // 120fps: two pre-cut frames (0.983333s and 0.991667s) both lie within 20ms of target 1.0s
    const frames120 = [
      { file: "f_118_pre.png", pts: 118 / 120 },
      { file: "f_119_pre.png", pts: 119 / 120 },
      { file: "f_120_cut.png", pts: 120 / 120 },
    ];
    expect(closestExtractedFrame(frames120, 1.0)).toBe("f_120_cut.png");

    // End-to-end 60fps sequential contact sheet across a hard black -> white cut at t = 1.0s
    const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
    const outDir = mkdtempSync(path.join(scratch, "look-60fps-cut-"));
    try {
      const clip = path.join(outDir, "tiny-acrobatics-60fps.mp4");
      execFileSync(ffmpegCommand(), [
        "-v", "error", "-y",
        "-f", "lavfi", "-i", "color=c=black:s=160x90:r=60:d=1",
        "-f", "lavfi", "-i", "color=c=white:s=160x90:r=60:d=1",
        "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0",
        "-c:v", "libx264", "-preset", "ultrafast", "-g", "60", "-pix_fmt", "yuv420p",
        clip,
      ]);
      const sheet = path.join(outDir, "sheet.jpg");
      // Stretch 0 ends near 0.983s (extracting the black pre-cut frame at 59/60 = 0.9833s);
      // Stretch 1 starts right at the 1.0s cut ({ a: 1.0, b: 1.0 } -> target 1.0s), which must pick white frame 60/60 = 1.0s
      await stretchSheetsSequential(clip, [{ a: 0, b: 0.99 }, { a: 1.0, b: 1.0 }], 2.0, true, [sheet]);
      // Tile 1 (second column of landscape row 0) starts at x = 3 * (256 + 8) = 792; sample center of its first frame (x = 792 + 132, y = 76)
      const px = execFileSync(ffmpegCommand(), [
        "-v", "error", "-i", sheet,
        "-vf", "crop=16:16:916:68,scale=1:1:flags=area,format=gray",
        "-f", "rawvideo", "pipe:1",
      ]);
      expect(px[0]!).toBeGreaterThan(200);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("readPicture holds heavyMediaSlot and tracks child in processesGone until OS exit on abort", async () => {
    const { chmodSync, existsSync } = await import("node:fs");
    const { processesGone } = await import("./media/run");
    const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
    const stubDir = mkdtempSync(path.join(scratch, "look-abort-slot-"));
    const readyFile = path.join(stubDir, "ready");
    const exitedFile = path.join(stubDir, "exited");
    const scriptFile = path.join(stubDir, "trap.mjs");
    const stubBin = path.join(stubDir, "fake-ffmpeg.sh");
    writeFileSync(
      scriptFile,
      `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  setTimeout(() => {
    writeFileSync(${JSON.stringify(exitedFile)}, "1");
    process.exit(0);
  }, 150);
});
writeFileSync(${JSON.stringify(readyFile)}, "1");
setInterval(() => {}, 1000);
`,
    );
    writeFileSync(stubBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptFile)} "$@"\n`);
    chmodSync(stubBin, 0o755);

    const prevPath = process.env.FFMPEG_PATH;
    const prevConc = process.env.FFMPEG_CONCURRENCY;
    process.env.FFMPEG_PATH = stubBin;
    process.env.FFMPEG_CONCURRENCY = "1";
    cutsOverride.cutModel = async () => null;
    try {
      const ac = new AbortController();
      let slotAcquired = false;
      let caught: unknown;
      const pending = readPicture("/dev/null", 10, ac.signal).then(
        () => undefined,
        (e: unknown) => {
          caught = e;
        },
      );
      while (!existsSync(readyFile)) await new Promise((r) => setTimeout(r, 10));
      expect(await processesGone(10)).toBe(false);

      const nextSlot = ffmpegSlot(async () => {
        slotAcquired = true;
        expect(existsSync(exitedFile)).toBe(true);
        expect(await processesGone(0)).toBe(true);
      }, false);

      ac.abort(new Error("abort-read-picture"));
      // 45ms into the 150ms SIGTERM grace window: child is still alive, so nextSlot must NOT have acquired the slot
      await new Promise((r) => setTimeout(r, 45));
      expect(slotAcquired).toBe(false);
      expect(existsSync(exitedFile)).toBe(false);
      expect(await processesGone(10)).toBe(false);

      await Promise.all([pending, nextSlot]);
      expect(slotAcquired).toBe(true);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe("abort-read-picture");
    } finally {
      cutsOverride.cutModel = null;
      if (prevPath === undefined) delete process.env.FFMPEG_PATH;
      else process.env.FFMPEG_PATH = prevPath;
      if (prevConc === undefined) delete process.env.FFMPEG_CONCURRENCY;
      else process.env.FFMPEG_CONCURRENCY = prevConc;
      rmSync(stubDir, { recursive: true, force: true });
    }
  });
});

