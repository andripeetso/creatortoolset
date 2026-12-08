import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ffmpegCommand } from "../ffmpeg-runtime";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-index-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-index-test-secret";

// the person's AI: a stand-in that answers every numbered shot, counting the calls
const calls: { user: string; images: number }[] = [];
vi.mock("../ai-complete", async (orig) => ({ ...(await orig<typeof import("../ai-complete")>()), aiFor: () => ({}) }));
vi.mock("../ai-vision", () => ({
  completeVisionWithFallback: async (_s: string, user: string, images: unknown[], _sig: unknown, parse: (t: string) => unknown) => {
    calls.push({ user, images: images.length });
    const nums = [...user.matchAll(/(\d+) \(\d+:\d\d–/g)].map((m) => m[1]!);
    const shots = Object.fromEntries(nums.map((n) => [n, `shot ${n}`]));
    return { value: parse(JSON.stringify({ shots, ...(user.includes('"story"') ? { story: "Tiny Acrobatics warm up." } : {}) })), provider: "test" };
  },
}));

const { blobs, libraryDb } = await import("../library/db");
const { beatsOf, decodeMono, describeShots, indexSources, readPicture, shotsOf, songBeats, contactSheet } = await import("./index");

const ff = (args: string[]) => execFileSync(ffmpegCommand(), ["-v", "error", "-y", ...args]);
const at = (f: string) => path.join(dir, f);
const signal = new AbortController().signal;

/** Video parts back to back (each a lavfi source and its length), 25 fps, one H.264 file. */
function clip(out: string, parts: [string, number][], look = "") {
  const ins = parts.flatMap(([src, d]) => ["-t", String(d), "-f", "lavfi", "-i", `${src}=s=320x180:r=25`]);
  const graph =
    parts.map((_, i) => `[${i}:v]setsar=1,format=yuv420p[v${i}]`).join(";") + ";" + parts.map((_, i) => `[v${i}]`).join("") + `concat=n=${parts.length}:v=1:a=0${look}`;
  ff([...ins, "-filter_complex", graph, "-c:v", "libx264", "-preset", "veryfast", "-g", "250", at(out)]);
}

/** A click track: a short 1 kHz burst on every beat, every fourth one louder, as a WAV (no encoder delay). */
function clicks(out: string, bpm: number, seconds: number, bed = "0") {
  const T = 60 / bpm;
  const expr = `${bed}+if(lt(mod(t\\,${T})\\,0.015)\\,if(lt(mod(t\\,${4 * T})\\,0.015)\\,0.9\\,0.3)*sin(2*PI*1000*t)*exp(-200*mod(t\\,${T}))\\,0)`;
  ff(["-f", "lavfi", "-i", `aevalsrc=${expr}:s=22050:d=${seconds}`, at(out)]);
}

const nearest = (xs: number[], t: number) => xs.reduce((b, x) => (Math.abs(x - t) < Math.abs(b - t) ? x : b), Infinity);

const CUTS: [string, number][] = [
  ["testsrc2", 2],
  ["mandelbrot", 1.5],
  ["smptebars", 2],
  ["testsrc2", 2],
];

beforeAll(() => {
  clip("cuts.mp4", CUTS);
  // the same at a quarter of the light: night footage
  clip("cuts-dark.mp4", CUTS, ",lutyuv=y=16+(val-16)/4:u=128+(val-128)/4:v=128+(val-128)/4");
  clip("still-moving.mp4", [
    ["smptebars", 3],
    ["testsrc2", 3],
  ]);
  clip("still.mp4", [["smptebars", 3]]);
  clicks("click100.wav", 100, 30);
  clicks("click128.wav", 128, 30);
  // the same clicks over a steady 60 Hz bass as loud as the quiet clicks, and a little noise
  clicks("click128-bed.wav", 128, 30, "0.3*sin(2*PI*60*t)+0.02*(random(0)-0.5)");
  // a kick on every beat at 120 bpm and a louder, busier hi-hat on every off-beat (noise bursts): the beats are the kicks
  ff(["-f", "lavfi", "-i", "aevalsrc=if(lt(mod(t\\,0.5)\\,0.12)\\,0.8*sin(2*PI*55*t)*exp(-30*mod(t\\,0.5))\\,0)+if(between(mod(t\\,0.5)\\,0.25\\,0.29)\\,0.6*(random(0)-0.5)*exp(-80*(mod(t\\,0.5)-0.25))\\,0):s=22050:d=30", at("kick-hats.wav")]);
  // 12 s quiet then 12 s loud, a beat in both
  ff(["-f", "lavfi", "-i", "aevalsrc=if(lt(t\\,12)\\,0.03\\,0.6)*(0.5*sin(2*PI*220*t)+if(lt(mod(t\\,0.5)\\,0.02)\\,sin(2*PI*1500*t)\\,0)):s=22050:d=24", at("quiet-loud.wav")]);
}, 120_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("shots", () => {
  for (const file of ["cuts.mp4", "cuts-dark.mp4"])
  it(`finds every hard cut within 2 frames (${file})`, async () => {
    const shots = shotsOf(await readPicture(at(file), 25, signal), 7.5);
    expect(shots.map((s) => s.a)).toHaveLength(4);
    const off = [0, 2, 3.5, 5.5].map((want, i) => Math.round(Math.abs(shots[i]!.a - want) * 25 * 100) / 100);
    console.log(`cuts off by ${off.join(", ")} frames`);
    for (const f of off) expect(f).toBeLessThanOrEqual(2);
    expect(shots.at(-1)!.b).toBe(7.5);
  });

  it("orders motion: still bars below a moving pattern, and a still source reads near 0", async () => {
    const [still, moving] = shotsOf(await readPicture(at("still-moving.mp4"), 25, signal), 6);
    expect(still!.motion).toBeLessThan(0.1);
    expect(moving!.motion).toBe(1);
    expect(shotsOf(await readPicture(at("still.mp4"), 25, signal), 3)[0]!.motion).toBeLessThan(0.1);
  });

  it("splits a long take into 4–8 s pieces", () => {
    // 30 s at 25 fps with no cut, the picture changing most at 13 s
    const n = 750;
    const step = new Float32Array(n).fill(0.01);
    const lag = new Float32Array(n).fill(0.02);
    for (let i = 320; i < 340; i++) lag[i] = 0.2;
    const shots = shotsOf({ fps: 25, step, cut: step, lag }, 30);
    for (const s of shots) expect(s.b - s.a).toBeGreaterThanOrEqual(4 - 1e-9), expect(s.b - s.a).toBeLessThanOrEqual(8 + 1e-9);
    expect(shots.some((s) => Math.abs(s.a - 13) < 0.5)).toBe(true);
  });
});

describe("song", () => {
  for (const [bpm, file] of [[128, "click128-bed.wav"]] as const)
    it(`reads ${file}: tempo, beats, accents`, async () => {
      const s = await songBeats(at(file), 0, signal);
      const T = 60 / bpm;
      expect(Math.abs(s.bpm - bpm)).toBeLessThanOrEqual(1);
      const want = Array.from({ length: Math.floor(30 / T) }, (_, k) => k * T);
      let worst = 0;
      for (const b of s.beats) worst = Math.max(worst, Math.abs(nearest(want, b) - b));
      expect(worst).toBeLessThanOrEqual(0.02);
      expect(s.beats.length).toBeGreaterThanOrEqual(want.length - 2);
      const accents = want.filter((_, k) => k % 4 === 0);
      for (const a of accents.slice(1, -1)) expect(Math.abs(nearest(s.strong, a) - a)).toBeLessThanOrEqual(0.02);
      for (const t of s.strong) expect(Math.abs(nearest(accents, t) - t)).toBeLessThanOrEqual(0.02); // no quiet click is strong
      for (const d of s.downbeats) expect(Math.abs(nearest(accents, d) - d)).toBeLessThanOrEqual(0.02);
    });

  it("puts the beats on the kick, not on louder hi-hats between them", async () => {
    const s = await songBeats(at("kick-hats.wav"), 0, signal);
    expect(Math.abs(s.bpm - 120)).toBeLessThanOrEqual(1);
    for (const t of s.beats) expect(Math.abs(t / 0.5 - Math.round(t / 0.5)) * 0.5).toBeLessThanOrEqual(0.03);
  });

  it("keeps the song's own time from a later start", async () => {
    const s = await songBeats(at("click128.wav"), 1, signal);
    const T = 60 / 128;
    expect(s.beats[0]!).toBeGreaterThanOrEqual(1);
    for (const b of s.beats) expect(Math.abs(b / T - Math.round(b / T)) * T).toBeLessThanOrEqual(0.02);
  });

  it("splits quiet then loud into two sections", async () => {
    const x = await decodeMono(at("quiet-loud.wav"), 0, signal);
    const { sections } = beatsOf(x, "quiet-loud.wav", 0);
    expect(sections).toHaveLength(2);
    expect(Math.abs(sections[0]!.b - 12)).toBeLessThanOrEqual(1);
    expect(sections[0]!.energy).toBeLessThan(0.2);
    expect(sections[1]!.energy).toBe(1);
  });
});

describe("index and descriptions", () => {
  async function seed(id: string, title: string, file: string, probe: object, description?: string) {
    const key = `libraries/lib_a/v/${id}/source`;
    copyFileSync(at(file), at(`${id}-${file}`)); // the store takes the file it is given
    await blobs.put(key, at(`${id}-${file}`));
    const d = libraryDb();
    d.prepare("INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES (?, 'lib_a', 'video', ?, 'mem-a', 0)").run(`a-${id}`, title);
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES (?, ?, 1, ?, 1, ?, ?, 'ready', 'mem-a', 0)").run(
      id,
      `a-${id}`,
      key,
      `sha-${id}`,
      JSON.stringify(probe),
    );
    if (description) d.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at) VALUES (?, 'user', ?, NULL, 0)").run(id, description);
  }
  const probe = { width: 320, height: 180, fps: 25, rotation: 0, format: "mov,mp4,m4a,3gp,3g2,mj2", vcodec: "h264", pixFmt: "yuv420p", acodec: "" };

  it("indexes, describes in one call, and asks nothing the second time", async () => {
    libraryDb().exec("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'mem-a', 'A', 'local', 0)");
    await seed("ver_cuts", "Tiny Acrobatics warm-up", "cuts.mp4", { ...probe, duration: 7.5 });
    await seed("ver_still", "Bars", "still.mp4", { ...probe, duration: 3 }, "Colour bars on a screen.");
    const index = await indexSources({ sources: ["ver_cuts", "ver_still"] }, signal);
    expect(index.sources.map((s) => s.shots.length)).toEqual([4, 1]);
    expect(index.sources[0]).toMatchObject({ dur: 7.5, fps: 25, w: 320, h: 180, speech: false });

    const looked = await describeShots(index, { actor: "mem-a", story: true }, signal);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.images).toBe(1); // the bars took the library's words: only the cut clip's sheet went
    expect(looked.sources[0]!.shots.map((s) => s.desc)).toEqual(["shot 1", "shot 2", "shot 3", "shot 4"]);
    expect(looked.sources[1]!.shots[0]!.desc).toBe("Colour bars on a screen.");
    expect(looked.story).toBe("Tiny Acrobatics warm up.");

    const again = await describeShots(await indexSources({ sources: ["ver_cuts", "ver_still"] }, signal), { actor: "mem-a" }, signal);
    expect(calls).toHaveLength(1);
    expect(again.sources[0]!.shots[2]!.desc).toBe("shot 3");
  });

  it("looks again at a source it described under another workspace context, once", async () => {
    const before = calls.length;
    const index = () => indexSources({ sources: ["ver_cuts"] }, signal);
    // described above with no workspace context: the workspace has instructions now
    const looked = await describeShots(await index(), { actor: "mem-a", workspace: "Workspace: Tiny Acrobatics" }, signal);
    expect(calls.length - before).toBe(1);
    expect(looked.sources[0]!.shots.every((s) => s.desc)).toBe(true);
    await describeShots(await index(), { actor: "mem-a", workspace: "Workspace: Tiny Acrobatics" }, signal);
    expect(calls.length - before).toBe(1);
  });

  it("asks about a source past the sheet cap once, and never again", async () => {
    await seed("ver_long", "Tiny Acrobatics long take", "cuts.mp4", { ...probe, duration: 7.5 });
    const shots = Array.from({ length: 200 }, (_, i) => ({ a: (i * 7.5) / 200, b: ((i + 1) * 7.5) / 200, motion: 0.5 }));
    const index = { sources: [{ id: "ver_long", title: "Tiny Acrobatics long take", dur: 7.5, fps: 25, w: 320, h: 180, speech: false, shots }] };
    const before = calls.length;
    const looked = await describeShots(index, { actor: "mem-a" }, signal);
    expect(calls.length - before).toBe(2); // 8 sheets of 16, 6 to a call
    expect(looked.sources[0]!.shots.filter((x) => x.desc)).toHaveLength(128);
    await describeShots(looked, { actor: "mem-a" }, signal);
    expect(calls.length - before).toBe(2);
  }, 120_000);

  it("waits for a source the library has not read yet, or whose words are being made", async () => {
    const { Waiting } = await import("./analyze");
    const { enqueueJob } = await import("../library/jobs");
    await seed("ver_unread", "Unread", "still.mp4", { ...probe, duration: 3 });
    libraryDb().prepare("UPDATE asset_versions SET probe = NULL, state = 'processing' WHERE id = 'ver_unread'").run();
    await expect(indexSources({ sources: ["ver_unread"] }, signal)).rejects.toBeInstanceOf(Waiting);
    await seed("ver_hearing", "Hearing", "still.mp4", { ...probe, duration: 3 });
    enqueueJob(libraryDb(), "lib_a", "ver_hearing", "transcribe", "mem-a", true);
    await expect(indexSources({ sources: ["ver_hearing"] }, signal)).rejects.toBeInstanceOf(Waiting);
  });

  it("draws a contact sheet", async () => {
    const out = at("sheet.jpg");
    await contactSheet(at("cuts.mp4"), [1, 2.7, 4.5, 6.5, 7], true, out);
    const size = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", out]).toString().trim();
    expect(size).toBe(`${4 * 264},${2 * 152}`);
  });

  it("paginates describeShots past MAX_SHEETS when allSheets is requested without discarding earlier shots", async () => {
    const { MAX_ALL_SHEETS } = await import("./index");
    expect(MAX_ALL_SHEETS).toBeGreaterThan(8);
    // 200 undescribed shots = ceil(200/16) = 13 contact sheets = ceil(13/6) = 3 vision calls
    const shots = Array.from({ length: 200 }, (_, i) => ({ a: (i * 7.5) / 200, b: ((i + 1) * 7.5) / 200, motion: 0.5 }));
    const index = { sources: [{ id: "ver_long", title: "Tiny Acrobatics long take", dur: 7.5, fps: 25, w: 320, h: 180, speech: false, shots }] };
    const before = calls.length;
    const full = await describeShots(index, { actor: "mem-a", allSheets: true }, signal);
    expect(calls.length - before).toBe(3);
    expect(full.sources[0]!.shots.filter((x) => x.desc)).toHaveLength(200);
    expect(full.sources[0]!.shots[0]!.desc).toBe("shot 1");
    expect(full.sources[0]!.shots[199]!.desc).toBe("shot 8");
    // Second allSheets call uses the cache and makes zero new calls
    await describeShots(full, { actor: "mem-a", allSheets: true }, signal);
    expect(calls.length - before).toBe(3);
  }, 120_000);

  it("detects onset peaks in a quiet intro before a loud chorus via local sliding-window normalization", async () => {
    const { peaksOf } = await import("./index");
    // Envelope rate is SR / HOP = 22050 / 256 (~86.13 Hz): 12s quiet intro (0.05) + 12s loud chorus (1.0) at 120 BPM
    const envRate = 22050 / 256;
    const total = Math.round(24 * envRate);
    const flux = new Float32Array(total);
    for (let t = 0.5; t < 23.8; t += 0.5) {
      const i = Math.round(t * envRate);
      const amp = t < 12 ? 0.05 : 1.0;
      if (i < total) flux[i] = amp;
      if (i + 1 < total) flux[i + 1] = amp * 0.4;
    }
    const peakTimes = peaksOf(flux).map((f) => f / envRate);
    const introPeaks = peakTimes.filter((t) => t >= 0.4 && t <= 11.6);
    const chorusPeaks = peakTimes.filter((t) => t >= 12.4 && t <= 23.6);
    // Global threshold would miss every 0.05 intro click next to 1.0 chorus clicks;
    // local sliding-window normalization preserves beats in both quiet intro and loud chorus.
    expect(introPeaks.length).toBeGreaterThanOrEqual(18);
    expect(chorusPeaks.length).toBeGreaterThanOrEqual(20);
    for (const t of introPeaks) {
      expect(Math.abs(t * 2 - Math.round(t * 2))).toBeLessThan(0.08);
    }
  });
});
