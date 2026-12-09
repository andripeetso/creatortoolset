import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ffmpegCommand } from "../../ffmpeg-runtime";
import { makeThumb } from "./thumb";
import { browserPlayable, countryAt, looksLikeSong, probe, parseProbe } from "./probe";
import { ffmpegSlot, processesGone, runMediaTool, spawnKillable, withSignal } from "./run";
import { makeProxy, needsProxy } from "./proxy";
import { makeWave } from "./wave";
import { makeSprite } from "./sprite";
import { SPRITE_FRAMES, SPRITE_SIDE } from "../../../contracts/library";

// Fixtures are generated at run time, one second each, in scratch. Nothing large is committed.
const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "library-media-"));
const ff = (args: string[]) => execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "pipe" });
const encoders = (() => {
  try {
    return execFileSync(ffmpegCommand(), ["-hide_banner", "-encoders"], { encoding: "utf8" });
  } catch {
    return "";
  }
})();
const hevcOk = /libx265|hevc_videotoolbox/.test(encoders);

const h264 = path.join(dir, "h264.mp4");
const hevc = path.join(dir, "hevc.mp4");
const sine = path.join(dir, "sine.m4a");
const tallinn = path.join(dir, "tallinn.mp4");

beforeAll(() => {
  // GPS-style and creation-time tags, as a phone writes them
  ff(["-f", "lavfi", "-i", "testsrc=duration=1:size=320x240:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    "-metadata", "creation_time=2024-01-02T03:04:05Z", "-metadata", "location=+12.3456+056.7890/", h264]);
  if (hevcOk) {
    ff(["-f", "lavfi", "-i", "testsrc=duration=1:size=320x240:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-c:v", "libx265", "-tag:v", "hvc1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", hevc]);
  }
  ff(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac", sine]);
  ff(["-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-metadata", "location=+59.4370+024.7536/", tallinn]);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("probe", () => {
  it("gives duration, size and codecs of the fixture", async () => {
    const p = await probe(h264);
    expect(p.duration).toBeGreaterThan(0.9);
    expect(p.duration).toBeLessThan(1.2);
    expect(p).toMatchObject({ width: 320, height: 240, vcodec: "h264", acodec: "aac", pixFmt: "yuv420p" });
    expect(browserPlayable(p)).toBe(true);
    // the same file in AV1 gets a proxy: it plays only where a chip decodes it
    expect(needsProxy({ ...p, vcodec: "av1" })).toBe(true);
    // WebM/VP9/Opus is NOT universally browser-playable (fails on Safari/iOS/macOS AVFoundation) -> always needs a proxy
    expect(browserPlayable({ ...p, format: "matroska,webm", vcodec: "vp9", acodec: "opus" })).toBe(false);
    expect(browserPlayable({ ...p, format: "matroska", vcodec: "vp9", acodec: "opus" })).toBe(false);
    expect(browserPlayable({ ...p, format: "matroska", vcodec: "vp9", acodec: "" })).toBe(false);
    expect(browserPlayable({ ...p, format: "webm", vcodec: "vp9", acodec: "opus" })).toBe(false);
    expect(needsProxy({ ...p, format: "webm", vcodec: "vp9", acodec: "opus" })).toBe(true);
    expect(needsProxy({ ...p, format: "webm", vcodec: "", acodec: "opus" })).toBe(true);
    expect(needsProxy({ ...p, format: "matroska,webm", vcodec: "vp9" })).toBe(true);
    // HDR H.264/MP4 also needs a tonemapped SDR proxy
    expect(browserPlayable({ ...p, colorTransfer: "arib-std-b67" })).toBe(false);
    expect(needsProxy({ ...p, colorTransfer: "smpte2084" })).toBe(true);
  });

  it("distinguishes real .mkv from .webm via EBML DocType even when both hold VP9/VP8", async () => {
    const codec = /libvpx-vp9/.test(encoders) ? "libvpx-vp9" : /libvpx\b/.test(encoders) ? "libvpx" : null;
    if (!codec) return;
    const mkv = path.join(dir, "silent-vp.mkv");
    const webm = path.join(dir, "silent-vp.webm");
    ff(["-f", "lavfi", "-i", "testsrc=duration=0.5:size=160x120:rate=15", "-c:v", codec, "-pix_fmt", "yuv420p", mkv]);
    ff(["-f", "lavfi", "-i", "testsrc=duration=0.5:size=160x120:rate=15", "-c:v", codec, "-pix_fmt", "yuv420p", webm]);
    const pm = await probe(mkv);
    const pw = await probe(webm);
    expect(pm.format).toBe("matroska");
    expect(browserPlayable(pm)).toBe(false);
    expect(needsProxy(pm)).toBe(true);
    expect(pw.format).toBe("webm");
    expect(browserPlayable(pw)).toBe(false);
    expect(needsProxy(pw)).toBe(true);
  });

  it("a recording that was never finished gets its length from its frames", async () => {
    const out = path.join(dir, "cut.mkv");
    // written to a pipe, ffmpeg can't go back and write the length: what a recorder that crashed leaves
    writeFileSync(out, ff(["-f", "lavfi", "-i", "testsrc=duration=1:size=320x240:rate=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-f", "matroska", "pipe:1"]));
    expect(parseProbe(JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", out], { encoding: "utf8" }))).duration).toBe(0);
    expect((await probe(out)).duration).toBe(1);
  });

  it("stores no GPS and no tags, and reads the capture time from creation_time", async () => {
    const raw = execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", h264], { encoding: "utf8" });
    expect(raw).toMatch(/12\.3456/); // the fixture really carries a location
    const stored = JSON.stringify(await probe(h264));
    expect(stored).not.toMatch(/location|12\.3456|056\.7890/);
    expect((await probe(h264)).capturedAt).toBe(Date.parse("2024-01-02T03:04:05Z"));
  });

  it("keeps the country a clip was filmed in, never its coordinates", async () => {
    const stored = JSON.stringify(await probe(tallinn));
    expect(JSON.parse(stored).country).toBe("EE");
    expect(stored).not.toMatch(/59\.43|24\.75|location/);
    expect((await probe(h264)).country).toBe(""); // the other fixture is out at sea
    expect((await probe(sine)).country).toBe("");
  });

  it("finds the country offline: inland, on a beach, in an enclave, either side of 180°, and none at sea", async () => {
    const at = (lat: number, lon: number) => countryAt(lat, lon);
    expect(await at(59.437, 24.7536)).toBe("EE"); // Tallinn
    expect(await at(-29.31, 27.48)).toBe("LS"); // Maseru, inside South Africa's hole
    expect(await at(-26.2, 28.04)).toBe("ZA");
    expect(await at(-22.9711, -43.1822)).toBe("BR"); // a beach
    expect(await at(34.0083, -118.4987)).toBe("US"); // a pier
    expect(await at(43.695, 7.265)).toBe("FR");
    expect(await at(43.9356, 12.4473)).toBe("SM"); // San Marino, inside Italy
    expect(await at(-18.14, 178.44)).toBe("FJ");
    expect(await at(66.16, -169.8)).toBe("RU"); // Russia west of 180°
    expect(await at(30, -40)).toBe(""); // the Atlantic
  });

  it("reads the rotation as clockwise degrees: display matrix -90 is 90, the old rotate tag is taken as is", () => {
    const video = (extra: object) => ({ format: { format_name: "mov,mp4" }, streams: [{ codec_type: "video", ...extra }] });
    expect(parseProbe(video({ side_data_list: [{ rotation: -90 }] })).rotation).toBe(90);
    expect(parseProbe(video({ side_data_list: [{ rotation: 90 }] })).rotation).toBe(270);
    expect(parseProbe(video({ tags: { rotate: "270" } })).rotation).toBe(270);
    expect(parseProbe(video({})).rotation).toBe(0);
  });

  it("reads the filming date from the iPhone tag over creation_time (an edited or sent file's write time)", () => {
    const tags = (t: object) => parseProbe({ format: { format_name: "mov,mp4", tags: t }, streams: [{ codec_type: "video" }] });
    const sent = tags({ creation_time: "2026-10-31T21:56:21.000000Z", "com.apple.quicktime.creationdate": "2026-10-30T19:07:57Z" });
    expect(sent.capturedAt).toBe(Date.parse("2026-10-30T19:07:57Z"));
    const local = tags({ creation_time: "2026-11-04T15:30:52.000000Z", "com.apple.quicktime.creationdate": "2026-11-04T09:30:52-0600" });
    expect([local.capturedAt, local.tz]).toEqual([Date.parse("2026-11-04T15:30:52Z"), -360]);
    expect(tags({ creation_time: "2024-01-02T03:04:05Z" }).capturedAt).toBe(Date.parse("2024-01-02T03:04:05Z"));
  });

  it("an iPhone HEIC's size is its tile grid's, not one 512 px tile's", () => {
    const tile = { codec_type: "video", codec_name: "hevc", width: 512, height: 512 };
    const grid = (w: number, h: number, main: number) => ({ type: "Tile Grid", disposition: { default: main }, components: [{ width: w, height: h }] });
    const photo = parseProbe({ format: { format_name: "mov,mp4" }, streams: [tile, tile], stream_groups: [grid(2016, 1512, 0), grid(4032, 3024, 1)] });
    expect(photo).toMatchObject({ width: 4032, height: 3024 });
  });

  it("a song's album art is a cover, not video; a real picture stream wins over a cover", () => {
    const art = { codec_type: "video", codec_name: "mjpeg", disposition: { attached_pic: 1 } };
    const song = parseProbe({ format: { format_name: "mp3" }, streams: [{ codec_type: "audio", codec_name: "mp3" }, art] });
    expect(song).toMatchObject({ vcodec: "mjpeg", cover: true, acodec: "mp3" });
    const film = parseProbe({ format: { format_name: "mov,mp4" }, streams: [art, { codec_type: "video", codec_name: "h264", disposition: { attached_pic: 0 } }] });
    expect(film.vcodec).toBe("h264");
    expect(film.cover).toBeUndefined();
  });
});

describe("start timecode", () => {
  it("keeps a timecode-shaped tag from the video stream or a timecode track, and nothing else", () => {
    const tc = (streams: object[], format: object = {}) => parseProbe({ format: { format_name: "mov", ...format }, streams: streams as never[] }).timecode;
    expect(tc([{ codec_type: "video", tags: { timecode: "01:00:00:00" } }])).toBe("01:00:00:00");
    expect(tc([{ codec_type: "video" }, { codec_type: "data", tags: { timecode: "10:20:30;15" } }])).toBe("10:20:30;15");
    expect(tc([{ codec_type: "video", tags: { timecode: "soon" } }], { tags: { timecode: "1:2" } })).toBeUndefined();
  });

  it("reads the timecode ffmpeg wrote", async () => {
    const out = path.join(dir, "tc.mov");
    ff(["-f", "lavfi", "-i", "testsrc=duration=0.2:size=64x64:rate=25", "-timecode", "01:02:03:04", "-c:v", "libx264", "-pix_fmt", "yuv420p", out]);
    expect((await probe(out)).timecode).toBe("01:02:03:04");
  });
});

describe("ffmpeg", () => {
  it("a picture never waits for a long run that already started", async () => {
    delete process.env.FFMPEG_CONCURRENCY;
    let free!: () => void;
    const long = ffmpegSlot(() => new Promise<void>((r) => (free = r))); // a 46-minute transcript holds the one slot
    const picture = ffmpegSlot(async () => "drawn", true);
    expect(await Promise.race([picture, new Promise((r) => setTimeout(() => r("waiting"), 300))])).toBe("drawn");
    free();
    await long;
  });

  it("aborts immediately while queued in a saturated ffmpegSlot without waiting for the active holder", async () => {
    const prevHeavy = process.env.FFMPEG_CONCURRENCY;
    const prevFast = process.env.FFMPEG_FAST_CONCURRENCY;
    process.env.FFMPEG_CONCURRENCY = "1";
    process.env.FFMPEG_FAST_CONCURRENCY = "1";
    let releaseHeavy!: () => void;
    let releaseFast!: () => void;
    const heavyHeld = ffmpegSlot(() => new Promise<void>((r) => (releaseHeavy = r)), false);
    const fastHeld = ffmpegSlot(() => new Promise<void>((r) => (releaseFast = r)), true);
    const raceNotHung = <T>(p: Promise<T>) =>
      Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("blocked on saturated slot")), 400))]);
    try {
      // Explicit signal on heavy pool
      const acHeavy = new AbortController();
      const heavyErr = new Error("heavy waiter aborted");
      let heavyWorkRan = false;
      const heavyWaiter = ffmpegSlot(async () => {
        heavyWorkRan = true;
      }, false, acHeavy.signal);
      setTimeout(() => acHeavy.abort(heavyErr), 20);
      await expect(raceNotHung(heavyWaiter)).rejects.toBe(heavyErr);
      expect(heavyWorkRan).toBe(false);

      // Ambient jobSignal via withSignal on fast pool
      const acFast = new AbortController();
      const fastErr = new Error("fast waiter aborted");
      let fastWorkRan = false;
      const fastWaiter = withSignal(acFast.signal, () =>
        ffmpegSlot(async () => {
          fastWorkRan = true;
        }, true),
      );
      setTimeout(() => acFast.abort(fastErr), 20);
      await expect(raceNotHung(fastWaiter)).rejects.toBe(fastErr);
      expect(fastWorkRan).toBe(false);

      // runMediaTool queued on a saturated heavy pool resolves aborted: true immediately when aborted
      const acTool = new AbortController();
      const toolWaiter = runMediaTool(["-version"], { soon: false, signal: acTool.signal });
      setTimeout(() => acTool.abort(new Error("tool waiter aborted")), 20);
      expect(await raceNotHung(toolWaiter)).toEqual({
        code: null,
        stdout: Buffer.alloc(0),
        stderr: "",
        timedOut: false,
        aborted: true,
      });

      // Slot accounting remains healthy after queued waiters abort: releasing holders lets subsequent work run immediately
      releaseHeavy();
      releaseFast();
      await Promise.all([heavyHeld, fastHeld]);
      expect(await raceNotHung(ffmpegSlot(async () => "ok-heavy", false))).toBe("ok-heavy");
      expect(await raceNotHung(ffmpegSlot(async () => "ok-fast", true))).toBe("ok-fast");
    } finally {
      releaseHeavy?.();
      releaseFast?.();
      await Promise.allSettled([heavyHeld, fastHeld]);
      if (prevHeavy === undefined) delete process.env.FFMPEG_CONCURRENCY;
      else process.env.FFMPEG_CONCURRENCY = prevHeavy;
      if (prevFast === undefined) delete process.env.FFMPEG_FAST_CONCURRENCY;
      else process.env.FFMPEG_FAST_CONCURRENCY = prevFast;
    }
  });

  it("cleans alive registry when spawnKillable fails with ENOENT on a non-existent binary", async () => {
    const p = spawnKillable("tiny-acrobatics-nonexistent-binary-xyz", []);
    const err = await new Promise<NodeJS.ErrnoException>((resolve) => {
      p.once("error", resolve);
    });
    expect(err.code).toBe("ENOENT");
    expect(await processesGone(50)).toBe(true);
  });

  it("handles runMediaTool with captureStdout: false cleanly via ignored stdout without stalling on large output", async () => {
    // Emit >256 KB of raw video to stdout (exceeding OS pipe buffer) with captureStdout: false; stdio 'ignore' prevents pipe stall
    const res = await runMediaTool(
      ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=0.5:size=320x240:rate=10", "-f", "rawvideo", "pipe:1"],
      { soon: true, captureStdout: false, timeoutMs: 10_000 },
    );
    expect(res.code).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.aborted).toBe(false);
    expect(res.stdout.length).toBe(0);
  });

  it("runScrubbedMediaTool, picturesOf, and sheetHashes track children in processesGone and hold heavyMediaSlot until close", async () => {
    const { chmodSync } = await import("node:fs");
    const { heavyMediaSlot, runScrubbedMediaTool } = await import("./run");
    const { picturesOf } = await import("../pictures");
    const { sheetHashes } = await import("../shots");

    const stubDir = mkdtempSync(path.join(dir, "scrub-slot-"));
    const modeFile = path.join(stubDir, "mode");
    const readyFile = path.join(stubDir, "ready");
    const exitedFile = path.join(stubDir, "exited");
    const termedFile = path.join(stubDir, "termed");
    const scriptFile = path.join(stubDir, "trap.mjs");
    const stubBin = path.join(stubDir, "fake-ffmpeg.sh");
    writeFileSync(
      scriptFile,
      `import { readFileSync, writeFileSync } from "node:fs";
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
if (mode === "sleep") {
  writeFileSync(${JSON.stringify(readyFile)}, "1");
  setTimeout(() => process.exit(1), 400);
} else {
  process.on("SIGTERM", () => {
    writeFileSync(${JSON.stringify(termedFile)}, "1");
    setTimeout(() => {
      writeFileSync(${JSON.stringify(exitedFile)}, "1");
      process.exit(0);
    }, 600);
  });
  writeFileSync(${JSON.stringify(readyFile)}, "1");
  setInterval(() => {}, 1000);
}
`,
    );
    writeFileSync(stubBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptFile)} "$@"\n`);
    chmodSync(stubBin, 0o755);

    // bounded: a stub that never gets there fails this test, and the finally below gives FFMPEG_PATH back to the next ones
    const waitFor = async (file: string) => {
      for (const end = Date.now() + 10_000; !existsSync(file); ) {
        if (Date.now() > end) throw new Error(`the stub never wrote ${path.basename(file)}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const waitReady = () => waitFor(readyFile);

    const prevPath = process.env.FFMPEG_PATH;
    const prevConc = process.env.FFMPEG_CONCURRENCY;
    process.env.FFMPEG_PATH = stubBin;
    process.env.FFMPEG_CONCURRENCY = "1";
    try {
      // 1a) runScrubbedMediaTool holds heavyMediaSlot across SIGTERM grace period until 'close' on abort
      writeFileSync(modeFile, "trap");
      rmSync(readyFile, { force: true });
      rmSync(exitedFile, { force: true });
      rmSync(termedFile, { force: true });
      const ac = new AbortController();
      let waiterEntered = false;
      let caught: unknown;
      const scrubbed = runScrubbedMediaTool(["-i", "none"], { workdir: stubDir, timeoutMs: 5_000, signal: ac.signal }).then(
        () => undefined,
        (e: unknown) => {
          caught = e;
        },
      );
      await waitReady();
      expect(await processesGone(10)).toBe(false);

      const waiter = heavyMediaSlot(async () => {
        waiterEntered = true;
        expect(existsSync(exitedFile)).toBe(true);
        expect(await processesGone(0)).toBe(true);
      });

      ac.abort(new Error("scrubbed-aborted"));
      // told to stop, and inside its 600ms shutdown delay: the child is still alive and the slot must remain held
      await waitFor(termedFile);
      expect(waiterEntered).toBe(false);
      expect(existsSync(exitedFile)).toBe(false);
      expect(await processesGone(10)).toBe(false);

      await Promise.all([scrubbed, waiter]);
      expect(waiterEntered).toBe(true);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe("scrubbed-aborted");

      // 1b) runScrubbedMediaTool also holds heavyMediaSlot across SIGTERM grace period on timeoutMs
      rmSync(readyFile, { force: true });
      rmSync(exitedFile, { force: true });
      rmSync(termedFile, { force: true });
      let timeoutWaiterEntered = false;
      let timeoutCaught: unknown;
      // long enough for the stub to start on a loaded machine: one stopped before it listens for SIGTERM dies at once
      const timedOut = runScrubbedMediaTool(["-i", "none"], { workdir: stubDir, timeoutMs: 1_000 }).then(
        () => undefined,
        (e: unknown) => {
          timeoutCaught = e;
        },
      );
      await waitReady();
      // past the timeout (the stub was told to stop) and inside its 600ms shutdown delay
      await waitFor(termedFile);
      const timeoutWaiter = heavyMediaSlot(async () => {
        timeoutWaiterEntered = true;
        expect(existsSync(exitedFile)).toBe(true);
        expect(await processesGone(0)).toBe(true);
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(timeoutWaiterEntered).toBe(false);
      expect(existsSync(exitedFile)).toBe(false);
      await Promise.all([timedOut, timeoutWaiter]);
      expect(timeoutWaiterEntered).toBe(true);
      expect(timeoutCaught).toBeInstanceOf(Error);
      expect((timeoutCaught as Error).message).toMatch(/timed out/);

      // 2) picturesOf and sheetHashes register spawned processes in alive until close
      writeFileSync(modeFile, "sleep");
      rmSync(readyFile, { force: true });
      const picPromise = picturesOf(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), ["null"]).catch(() => []);
      await waitReady();
      expect(await processesGone(10)).toBe(false);
      await picPromise;
      expect(await processesGone(50)).toBe(true);

      rmSync(readyFile, { force: true });
      const hashPromise = sheetHashes(path.join(stubDir, "missing.jpg"), 1, true);
      await waitReady();
      expect(await processesGone(10)).toBe(false);
      await hashPromise;
      expect(await processesGone(50)).toBe(true);
    } finally {
      if (prevPath === undefined) delete process.env.FFMPEG_PATH;
      else process.env.FFMPEG_PATH = prevPath;
      if (prevConc === undefined) delete process.env.FFMPEG_CONCURRENCY;
      else process.env.FFMPEG_CONCURRENCY = prevConc;
      rmSync(stubDir, { recursive: true, force: true });
    }
  });
});

describe("songs", () => {
  const sound = (tags: Record<string, string>, streams: object[] = [{ codec_type: "audio", codec_name: "mp3" }]) => parseProbe({ format: { duration: "200", tags }, streams });
  it("are known by an artist or album on a sound, or by a song's name", () => {
    expect(looksLikeSong("track 1", sound({ ARTIST: "Northlight" }))).toBe(true);
    expect(looksLikeSong("Somewhere I Belong (Official Music Video) [4K UPGRADE]", sound({}))).toBe(true);
    expect(looksLikeSong("Song name (Lyrics)", sound({}))).toBe(true);
    expect(looksLikeSong("voice memo", sound({ title: "New Recording" }))).toBe(false);
    // a filmed video with an artist tag is not a song
    expect(looksLikeSong("gameplay-1", sound({ artist: "me" }, [{ codec_type: "video", codec_name: "h264" }, { codec_type: "audio", codec_name: "aac" }]))).toBe(false);
  });
});

describe("thumb", () => {
  it("writes a 480 px wide JPEG", async () => {
    const out = path.join(dir, "thumb.jpg");
    await makeThumb(h264, out, 1);
    expect(existsSync(out)).toBe(true);
    expect((await probe(out)).width).toBe(480);
    expect(existsSync(`${out}.part.jpg`)).toBe(false);
  });

  it("reads a photo (one frame: any -ss writes nothing)", async () => {
    const photo = path.join(dir, "photo.jpg");
    const out = path.join(dir, "photo-thumb.jpg");
    ff(["-f", "lavfi", "-i", "testsrc=size=1600x1200", "-frames:v", "1", photo]);
    await makeThumb(photo, out, (await probe(photo)).duration);
    expect((await probe(out)).width).toBe(480);
  });
});

describe("proxy", () => {
  it("is not needed for a browser-playable source", async () => {
    expect(needsProxy(await probe(h264))).toBe(false);
  });

  it("a sound file plays as it is when its sound does, else gets an AAC copy of its sound only", async () => {
    const wav = path.join(dir, "song.wav");
    const mp3 = path.join(dir, "song.mp3");
    ff(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", wav]);
    ff(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", mp3]);
    expect(needsProxy(await probe(mp3))).toBe(false);
    expect(needsProxy({ ...(await probe(mp3)), format: "ogg", acodec: "vorbis" })).toBe(true);
    expect(needsProxy(await probe(wav))).toBe(true);
    const out = path.join(dir, "song-proxy.mp4");
    await makeProxy(wav, out, true);
    expect(await probe(out)).toMatchObject({ acodec: "aac", vcodec: "" });
  });

  it("keeps every sound track, so the transcript hears the same one from the proxy, at the same times", async () => {
    // track 1 a silent mono guide, track 2 the voice in stereo and marked the default: ffmpeg's own pick (the
    // transcript's, the sound levels': the default track, then the most channels) is track 2
    const two = path.join(dir, "two-tracks.mov");
    ff(["-f", "lavfi", "-i", "testsrc=duration=2:size=1280x720:rate=30", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-f", "lavfi", "-i", "sine=frequency=440:duration=2:sample_rate=48000",
      "-filter_complex", "[2:a]aformat=channel_layouts=stereo[v]", "-map", "0:v", "-map", "1:a", "-map", "[v]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-disposition:a:0", "0", "-disposition:a:1", "default", "-t", "2", two]);
    const out = path.join(dir, "two-proxy.mp4");
    await makeProxy(two, out);
    const channels = (f: string) => execFileSync("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=channels", "-of", "csv=p=0", f], { encoding: "utf8" }).trim().split("\n");
    expect(channels(out)).toEqual(channels(two));
    // the transcript's own cut of the sound (library/transcribe.ts, DEVICE_AUDIO)
    const heard = (f: string) => {
      const pcm = execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-i", f, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"], { maxBuffer: 1 << 24 });
      const x = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4);
      return { n: x.length, rms: Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length) };
    };
    const [a, b] = [heard(two), heard(out)];
    expect(a.rms).toBeGreaterThan(0.05); // the voice, not the silent guide
    expect(b.rms).toBeGreaterThan(0.05);
    // the same length to a few ms (AAC's own frame), so a cut measured on the proxy lands on the original's times
    expect(Math.abs(a.n - b.n) / 16000).toBeLessThan(0.03);
    const [pa, pb] = [await probe(two), await probe(out)];
    expect(Math.abs(pa.duration - pb.duration)).toBeLessThan(0.05);
    expect(pb).toMatchObject({ height: 720, width: 1280 });
  });

  it.skipIf(!hevcOk)("is needed for HEVC and makes H.264 without upscaling", async () => {
    const src = await probe(hevc);
    expect(needsProxy(src)).toBe(true);
    const out = path.join(dir, "proxy.mp4");
    // the 320x240 fixture's H.264 copy is no smaller than its HEVC source, so no proxy is kept (UNIFIED-PRD §4.1 rule 3)
    expect(await makeProxy(hevc, out)).toBe(false);
    expect(existsSync(out)).toBe(false);
    // with keepIfLarger, an unplayable source keeps its playable MP4 copy even when larger
    expect(await makeProxy(hevc, out, false, "standard", 0, true)).toBe(true);
    expect(existsSync(out)).toBe(true);
    expect(browserPlayable(await probe(out))).toBe(true);
  });

  it("with keepIfLarger, keeps a browser-playable MP4 for a low-bitrate MKV whose proxy is larger than the source", async () => {
    const mkv = path.join(dir, "static.mkv");
    ff(["-f", "lavfi", "-i", "color=c=green:s=320x240:r=30:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", mkv]);
    const p = await probe(mkv);
    expect(browserPlayable(p)).toBe(false);
    const out = path.join(dir, "static-proxy.mp4");
    expect(await makeProxy(mkv, out, false, "standard", p.duration, true)).toBe(true);
    expect(existsSync(out)).toBe(true);
    expect(browserPlayable(await probe(out))).toBe(true);
  });
});

describe("wave", () => {
  it("gives ten peaks a second for the sine fixture", async () => {
    const out = path.join(dir, "wave.json");
    await makeWave(sine, out, true);
    const w = JSON.parse(readFileSync(out, "utf8")) as { perSecond: number; peaks: number[] };
    expect(w.perSecond).toBe(10);
    expect(w.peaks.length).toBeGreaterThanOrEqual(9);
    expect(w.peaks.length).toBeLessThanOrEqual(11);
    expect(Math.min(...w.peaks.slice(0, 8))).toBeGreaterThan(0.05);
  });

  it("writes an empty list for a file with no audio", async () => {
    const out = path.join(dir, "wave-none.json");
    await makeWave(h264, out, false);
    expect(JSON.parse(readFileSync(out, "utf8")).peaks).toEqual([]);
  });
});

describe("sprite", () => {
  // the mean grey of frame `i` of a strip, 0 to 255
  // a 16:9 clip's frames are SPRITE_SIDE × 144
  const [W, H] = [SPRITE_SIDE, 144];
  const grey = (file: string, i: number) => {
    const raw = execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-i", file, "-vf", `crop=${W}:${H}:${i * W}:0,scale=1:1:flags=area,format=gray`, "-f", "rawvideo", "-"]);
    return raw[0]!;
  };

  it("lays the frames across the clip side by side, in time order, and leaves no parts behind", async () => {
    // dark for the first second, light for the second: the strip's first half is dark, its second half light
    const clip = path.join(dir, "dark-light.mp4");
    ff(["-f", "lavfi", "-i", "color=c=black:s=320x180:r=25:d=2,geq=lum='if(lt(T,1),20,230)':cb=128:cr=128", "-c:v", "libx264", "-g", "50", "-pix_fmt", "yuv420p", clip]);
    const out = path.join(dir, "sprite.jpg");
    await makeSprite(clip, out, 2);
    expect(await probe(out)).toMatchObject({ width: W * SPRITE_FRAMES, height: H });
    expect(grey(out, 0)).toBeLessThan(60);
    expect(grey(out, SPRITE_FRAMES / 2 - 1)).toBeLessThan(60);
    expect(grey(out, SPRITE_FRAMES / 2)).toBeGreaterThan(180);
    expect(grey(out, SPRITE_FRAMES - 1)).toBeGreaterThan(180);
    expect(readFileSync(out).length).toBeLessThan(150_000);
    expect(readdirSync(dir).filter((f) => /^sprite\.jpg\.|\.part\./.test(f))).toEqual([]);
  });

  it("keeps an upright 10-bit clip's frames upright", async () => {
    const clip = path.join(dir, "upright10.mp4");
    ff(["-f", "lavfi", "-i", "testsrc=duration=2:size=360x640:rate=25", "-c:v", "libx264", "-pix_fmt", "yuv420p10le", clip]);
    const out = path.join(dir, "upright-sprite.jpg");
    await makeSprite(clip, out, 2);
    expect(await probe(out)).toMatchObject({ width: 144 * SPRITE_FRAMES, height: SPRITE_SIDE });
  });

  it("a clip of a second, and one whose picture ends before its sound, still get every frame", async () => {
    const clip = path.join(dir, "short-picture.mp4");
    ff(["-f", "lavfi", "-i", "testsrc=duration=1:size=320x240:rate=30", "-f", "lavfi", "-i", "sine=duration=1.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip]);
    for (const [src, length] of [[h264, (await probe(h264)).duration], [clip, (await probe(clip)).duration]] as const) {
      const out = path.join(dir, `short-${path.basename(src)}.jpg`);
      await makeSprite(src, out, length);
      const { width, height } = await probe(out);
      expect([width / SPRITE_FRAMES, height]).toContain(SPRITE_SIDE);
      expect(Number.isInteger(width / SPRITE_FRAMES)).toBe(true);
    }
  });

  it("refuses a clip with no length", async () => {
    await expect(makeSprite(h264, path.join(dir, "none.jpg"), 0)).rejects.toThrow(/length/);
  });
});

describe("WS-03 media, multi-track, HDR & song classification", () => {
  it("preserves < 1 fps timelapse frame rates and records audioStreams and HDR color metadata", () => {
    const tl = parseProbe({
      format: { format_name: "mov,mp4", duration: "120" },
      streams: [{ codec_type: "video", codec_name: "h264", avg_frame_rate: "1/5", width: 1920, height: 1080 }],
    });
    expect(tl.fps).toBe(0.2);

    const multi = parseProbe({
      format: { format_name: "mov,mp4", duration: "60" },
      streams: [
        { codec_type: "video", codec_name: "hevc", pix_fmt: "yuv420p10le", color_transfer: "arib-std-b67", color_primaries: "bt2020", color_space: "bt2020nc" },
        { codec_type: "audio", codec_name: "aac" },
        { codec_type: "audio", codec_name: "aac" },
      ],
    });
    expect(multi.audioStreams).toBe(2);
    expect(multi).toMatchObject({ colorTransfer: "arib-std-b67", colorPrimaries: "bt2020", colorSpace: "bt2020nc" });
  });

  it("does not misclassify videos or long podcast audio (>8 min) as songs", () => {
    const video = parseProbe({
      format: { format_name: "mov,mp4", duration: "300", tags: { artist: "Host" } },
      streams: [
        { codec_type: "video", codec_name: "h264" },
        { codec_type: "audio", codec_name: "aac" },
      ],
    });
    expect(video.song).toBeUndefined();
    expect(looksLikeSong("Interview Ep 12 ft. Alice", video)).toBe(false);
    expect(looksLikeSong("Product Demo (Official Video)", video)).toBe(false);

    const longPodcast = parseProbe({
      format: { format_name: "mp3", duration: "1800", tags: { artist: "Creator Podcast", album: "Season 2" } },
      streams: [{ codec_type: "audio", codec_name: "mp3" }],
    });
    expect(longPodcast.song).toBeUndefined();
    expect(looksLikeSong("Episode 42", longPodcast)).toBe(false);

    const shortPodcast = parseProbe({
      format: { format_name: "mp3", duration: "240", tags: { artist: "Host", genre: "Podcast" } },
      streams: [{ codec_type: "audio", codec_name: "mp3" }],
    });
    expect(shortPodcast.song).toBeUndefined();
  });

  it("reads EBML DocType located beyond the first 128 bytes", async () => {
    const { ebmlDocType } = await import("./probe");
    // Construct an EBML header with a 200-byte Void element (0xEC) before DocType (0x4282 = "webm")
    const voidData = Buffer.alloc(200, 0x00);
    // Void element: ID 0xEC, 2-byte VINT size (0x4000 | 200)
    const voidEl = Buffer.concat([Buffer.from([0xec, 0x40 | (200 >> 8), 200 & 0xff]), voidData]);
    // DocType element: ID 0x42 0x82, 1-byte VINT size (0x84 = 4), "webm"
    const docEl = Buffer.concat([Buffer.from([0x42, 0x82, 0x84]), Buffer.from("webm", "ascii")]);
    const body = Buffer.concat([voidEl, docEl]);
    const ebml = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x40 | (body.length >> 8), body.length & 0xff]), body]);
    const file = path.join(dir, "padded-header.webm");
    writeFileSync(file, ebml);
    expect(await ebmlDocType(file)).toBe("webm");
  });

  it("mixes multi-track audio in makeWave so track 2 sound produces non-zero peaks", async () => {
    const dual = path.join(dir, "dual-wave.mp4");
    const out = path.join(dir, "dual-wave.json");
    ff([
      "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=1",
      "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=1",
      "-map", "0:v:0", "-map", "1:a:0", "-map", "2:a:0",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", dual,
    ]);
    expect((await probe(dual)).audioStreams).toBe(2);
    await makeWave(dual, out, true);
    const w = JSON.parse(readFileSync(out, "utf8")) as { peaks: number[] };
    expect(Math.max(...w.peaks)).toBeGreaterThan(0.1);
  });

  it("tonemaps HDR (HLG) clips in makeProxy and makeThumb, and thumbnails 16-bit PNG stills cleanly", async () => {
    const hdrClip = path.join(dir, "hlg.mp4");
    ff([
      "-f", "lavfi", "-i", "testsrc=size=320x180:rate=25:duration=1",
      "-vf", "format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc",
      "-c:v", "libx264", "-pix_fmt", "yuv420p10le",
      "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc",
      hdrClip,
    ]);
    const hp = await probe(hdrClip);
    expect(hp.colorTransfer).toBe("arib-std-b67");
    expect(browserPlayable(hp)).toBe(false);
    expect(needsProxy(hp)).toBe(true);

    const hdrProxy = path.join(dir, "hlg-proxy.mp4");
    expect(await makeProxy(hdrClip, hdrProxy, false, "standard", 1, true)).toBe(true);
    const pp = await probe(hdrProxy);
    expect(pp.pixFmt).toBe("yuv420p");
    expect(pp.colorTransfer).toBe("bt709");

    const hdrThumb = path.join(dir, "hlg-thumb.jpg");
    await makeThumb(hdrClip, hdrThumb, 1);
    expect(existsSync(hdrThumb)).toBe(true);
    expect((await probe(hdrThumb)).width).toBe(480);

    // 16-bit RGB PNG still -> 8-bit JPEG thumbnail via -pix_fmt yuvj420p
    const png16 = path.join(dir, "still16.png");
    ff(["-f", "lavfi", "-i", "testsrc=size=320x240:duration=0.1", "-frames:v", "1", "-pix_fmt", "rgb48be", png16]);
    const pngThumb = path.join(dir, "still16-thumb.jpg");
    await makeThumb(png16, pngThumb, 0);
    expect(existsSync(pngThumb)).toBe(true);
    expect((await probe(pngThumb)).width).toBe(480);
  });
});
