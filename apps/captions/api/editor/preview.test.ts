import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Timeline } from "../../contracts/editor";
import { ffmpegCommand } from "../ffmpeg-runtime";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-preview-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-preview-test-secret";

// the subject tracker as it is, so a test can make it fail once
vi.mock("./subject", async (actual) => {
  const real = await actual<typeof import("./subject")>();
  return { ...real, followPicked: vi.fn(real.followPicked) };
});
const subject = await import("./subject");

vi.mock("./audio-qc", async (actual) => {
  const real = await actual<typeof import("./audio-qc")>();
  return { ...real, analyzeAudioQc: vi.fn(real.analyzeAudioQc) };
});
const audioQcMod = await import("./audio-qc");

const { blobs, libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const { readMeta, setApproval } = await import("../review");
const { emptyTracks } = await import("./timeline");
const { AI_NOTE, clipsOf, createEdit, cutByHand, HAND_NOTE, handCut, readDraft, readEdit, readFiled, readStep, saveDraft, saveEdit } = await import("./store");
const { applyEdits } = await import("./edits");
const { keepUpright, piecesOf, previewSeconds, previewSize, previewStep, renderPreview, shotFilter } = await import("./preview");
const { checkRender } = await import("../library/media/probe");
const { tick } = await import("./worker");

const fixture = path.join(dir, "Tiny Acrobatics take.mp4");
const ffprobe = (file: string, ...args: string[]) =>
  execFileSync(ffmpegCommand().replace(/ffmpeg$/, "ffprobe"), ["-v", "error", ...args, file], { encoding: "utf8" }).trim();
/** One grey frame of `file` as raw bytes. */
const frame = (file: string, n: number) =>
  execFileSync(ffmpegCommand(), ["-v", "error", "-i", file, "-vf", `select=eq(n\\,${n})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"]);

/** How loud `file` is from second `a` to `b` (0..1; silence is 0). */
const loud = (file: string, a: number, b: number) => {
  const raw = execFileSync(ffmpegCommand(), ["-v", "error", "-i", file, "-ac", "1", "-ar", "8000", "-f", "s16le", "-"]);
  const pcm = new Int16Array(raw.buffer, raw.byteOffset, raw.length >> 1).subarray(Math.round(a * 8000), Math.round(b * 8000));
  return Math.sqrt(pcm.reduce((n, v) => n + v * v, 0) / Math.max(1, pcm.length)) / 32768;
};

/** Two shots of the same source frames, 15 frames each: the second punched in and tilted. */
const timeline = (): Timeline => {
  const t: Timeline = {
    name: "Hook v1",
    fps: 30,
    width: 360,
    height: 640,
    sources: { ver_a: { versionId: "ver_a", name: "Take", fps: 30, tc: 0, dur: 90, w: 360, h: 640 } },
    tracks: emptyTracks(),
    markers: [],
  };
  t.tracks.V1.items = [
    { src: "ver_a", in: 10, len: 15, rec: 0, link: "c1" },
    { src: "ver_a", in: 10, len: 15, rec: 15, link: "c2", zoom: 1.5, tilt: 40 },
  ];
  t.tracks.A1.items = t.tracks.V1.items.map(({ src, in: i, len, rec, link }) => ({ src, in: i, len, rec, link }));
  return t;
};

/** A solid blue clip: a B-roll cutaway over his shot shows as one colour, his picture never does. */
const blue = path.join(dir, "Tiny Acrobatics cover.mp4");

beforeAll(async () => {
  execFileSync(ffmpegCommand(), [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "testsrc=duration=3:size=360x640:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", fixture,
  ]);
  execFileSync(ffmpegCommand(), [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=blue:s=360x640:r=30:d=3",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", blue,
  ]);
  const d = libraryDb();
  d.exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'mem-a', 'A', 'local', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_a', 'lib_a', 'video', 'Take', 'mem-a', 0);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at)
      VALUES ('ver_a', 'ast_a', 1, 'libraries/lib_a/v/ver_a/source', 1, 'sha-a', 'ready', 'mem-a', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_b', 'lib_a', 'video', 'Cover', 'mem-a', 0);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at)
      VALUES ('ver_b', 'ast_b', 1, 'libraries/lib_a/v/ver_b/source', 1, 'sha-b', 'ready', 'mem-a', 0);
  `);
  const copy = path.join(dir, "copy.mp4");
  execFileSync("cp", [fixture, copy]);
  await blobs.put("libraries/lib_a/v/ver_a/source", copy);
  const copyB = path.join(dir, "copy-b.mp4");
  execFileSync("cp", [blue, copyB]);
  await blobs.put("libraries/lib_a/v/ver_b/source", copyB);
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("AI Editor preview", () => {
  it("scales a 4K vertical timeline to 1080x1920 and keeps a zoomed shot's picture inside the frame", () => {
    expect(previewSize({ width: 2160, height: 3840 })).toEqual({ w: 1080, h: 1920, k: 0.5 });
    expect(shotFilter(timeline(), timeline().tracks.V1.items[0]!)).toBe("scale=360:640,crop=360:640:0:0,pad=360:640:0:0:black,setsar=1,fps=30/1,format=yuv420p");
    // 1.5x: 540x960, centred then moved up 40 px: the crop starts 90 px in and 160 + 40 px down
    expect(shotFilter(timeline(), timeline().tracks.V1.items[1]!)).toMatch(/^scale=540:960,crop=360:640:90:200,pad=360:640:0:0:black,/);
  });

  it("renders as long as the timeline to the frame, and a punched-in shot differs from the same frames wide", async () => {
    const out = path.join(dir, "render.mp4");
    await renderPreview(timeline(), { ver_a: fixture }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(30);
    const audioS = Number(ffprobe(out, "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0"));
    expect(Math.abs(audioS - 1)).toBeLessThanOrEqual(1 / 30 + 0.025); // an AAC frame of padding at most
    expect(frame(out, 5).equals(frame(out, 20))).toBe(false);
    // the check previewStep runs on the joined file passes it, and fails one asked to be longer
    expect(previewSeconds(timeline())).toBe(1);
    expect(await checkRender(out, { duration: previewSeconds(timeline()), sound: true })).toEqual({ ok: true });
    expect(await checkRender(out, { duration: 2, sound: true })).toEqual({ ok: false, why: "Video is 1.0 s short" });
  }, 60_000);

  it("holds the last frame if a clip runs slightly past its source EOF instead of failing short", async () => {
    const t = timeline();
    // fixture is 3.0 s (90 frames at 30 fps); schedule 12 frames past EOF (in: 72, len: 30 -> ends at 102)
    t.tracks.V1.items = [{ src: "ver_a", in: 72, len: 30, rec: 0, link: "c1" }];
    t.tracks.A1.items = [{ src: "ver_a", in: 72, len: 30, rec: 0, link: "c1" }];
    const out = path.join(dir, "past-eof.mp4");
    await renderPreview(t, { ver_a: fixture }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(30);
    expect(await checkRender(out, { duration: previewSeconds(t), sound: true })).toEqual({ ok: true });
  }, 60_000);

  it("a take with no picture renders black under its voice, and a cutaway over it shows", async () => {
    const voice = path.join(dir, "Tiny Acrobatics voice.wav");
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=3", voice]);
    const t = timeline();
    t.sources = { voice: { versionId: "voice", name: "Voice", fps: 30, tc: 0, dur: 90, w: 0, h: 0 }, ver_b: { versionId: "ver_b", name: "Cover", fps: 30, tc: 0, dur: 90, w: 360, h: 640 } };
    t.tracks.V1.items = [{ src: "voice", in: 0, len: 30, rec: 0, link: "c1" }];
    t.tracks.A1.items = [{ src: "voice", in: 0, len: 30, rec: 0, link: "c1" }];
    t.tracks.V2.items = [{ src: "ver_b", in: 0, len: 15, rec: 15 }];
    const out = path.join(dir, "no-picture.mp4");
    await renderPreview(t, { voice, ver_b: blue }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(30);
    expect(ffprobe(out, "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0")).toBe("360,640");
    const audioS = Number(ffprobe(out, "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0"));
    expect(Math.abs(audioS - 1)).toBeLessThanOrEqual(1 / 30 + 0.025);
    // black where nothing lies over the voice (grey 16 is video black), the blue clip where the cutaway is
    expect(frame(out, 5).every((b) => b <= 20)).toBe(true);
    expect(frame(out, 25).every((b) => b > 20)).toBe(true);
  }, 60_000);

  it("holds a frozen shot's first frame to its end, as the editor's Freeze Frame plays it", async () => {
    const t = timeline();
    t.tracks.V1.items = [{ src: "ver_a", in: 10, len: 15, rec: 0, link: "c1" }, { src: "ver_a", in: 25, len: 15, rec: 15, link: "c2", freeze: true }];
    t.tracks.A1.items = t.tracks.V1.items.map(({ src, in: i, len, rec, link }) => ({ src, in: i, len, rec, link }));
    const out = path.join(dir, "freeze.mp4");
    await renderPreview(t, { ver_a: fixture }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(30);
    const apart = (a: number, b: number) => { const x = frame(out, a); const y = frame(out, b); return x.reduce((s, v, i) => s + Math.abs(v - y[i]), 0) / x.length; };
    expect(apart(15, 29)).toBeLessThan(0.5); // held
    expect(apart(0, 14)).toBeGreaterThan(1); // the shot before it plays on
  }, 60_000);

  it("turns an HDR clip into normal video beside a normal one, and labels the whole draft normal", async () => {
    const green = (file: string, color: string) =>
      execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x30C030:s=360x640:r=30:d=1", "-vf", `setparams=${color}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
    const hdr = path.join(dir, "Tiny Acrobatics hlg.mp4");
    const sdr = path.join(dir, "Tiny Acrobatics green.mp4");
    green(hdr, "color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc");
    green(sdr, "color_primaries=bt709:color_trc=bt709:colorspace=bt709");
    const src = (versionId: string) => ({ versionId, name: versionId, fps: 30, tc: 0, dur: 30, w: 360, h: 640 });
    const t: Timeline = { name: "Mixed", fps: 30, width: 360, height: 640, sources: { ver_h: src("ver_h"), ver_s: src("ver_s") }, tracks: emptyTracks(), markers: [] };
    t.tracks.V1.items = [{ src: "ver_h", in: 0, len: 10, rec: 0 }, { src: "ver_s", in: 0, len: 10, rec: 10 }];
    const out = path.join(dir, "mixed-hdr.mp4");
    await renderPreview(t, { ver_h: hdr, ver_s: sdr }, out);
    // the draft took the first clip's HDR label before, so the player showed the normal clip as HDR
    expect(ffprobe(out, "-select_streams", "v", "-show_entries", "stream=color_transfer,color_primaries,color_space", "-of", "csv=p=0")).toBe("bt709,bt709,bt709");
    const red = (n: number) => execFileSync(ffmpegCommand(), ["-v", "error", "-i", out, "-vf", `select=eq(n\\,${n}),crop=2:2`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])[0]!;
    // the same green in both files: passed through as it was, the HDR clip would read exactly as the normal one
    expect(red(15) - red(5)).toBeGreaterThan(20);

    // a planned edit draws blurred, inset and split pictures outside shotFilter: each HDR picture there is converted too
    const planned: Timeline = { ...t, name: "Mixed plan", plan: { kind: "hard edit" }, tracks: emptyTracks() };
    planned.tracks.V1.items = [
      { src: "ver_s", in: 0, len: 6, rec: 0 },
      { src: "ver_h", in: 0, len: 6, rec: 6, frame: "blur", zoom: 0.5 },
      { src: "ver_h", in: 6, len: 6, rec: 12, frame: "inset", zoom: 0.5 },
      { src: "ver_s", in: 6, len: 6, rec: 18, split: [{ src: "ver_h", in: 12 }] },
    ];
    const plannedOut = path.join(dir, "mixed-hdr-plan.mp4");
    await renderPreview(planned, { ver_h: hdr, ver_s: sdr }, plannedOut);
    // red at the middle of the frame (y = 0.5) or of the split's lower half (y = 0.75)
    const at = (n: number, y = 0.5) =>
      execFileSync(ffmpegCommand(), ["-v", "error", "-i", plannedOut, "-vf", `select=eq(n\\,${n}),crop=2:2:iw/2:ih*${y}`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])[0]!;
    const normal = at(3);
    for (const [n, y] of [[9, 0.5], [15, 0.5], [21, 0.75]] as const) expect(normal - at(n, y), `frame ${n}`).toBeGreaterThan(20);
    // the split's normal half stays as it was: a converted one is 20 and more off (above). FFmpeg before 7 changes a
    // picture's colour form beside an HDR one by its own default matrix, a shade off (9 on 6.1), so not held to 6
    expect(Math.abs(normal - at(21, 0.25))).toBeLessThanOrEqual(12);
  }, 60_000);

  it("fades a shot from and to black as the editor's player does (to 9/255), and a gap on V1 stays black for its length", async () => {
    const white = path.join(dir, "Tiny Acrobatics white.mp4");
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=white:s=360x640:r=30:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", white]);
    const t: Timeline = { name: "Fades", fps: 30, width: 360, height: 640, sources: { ver_w: { versionId: "ver_w", name: "White", fps: 30, tc: 0, dur: 90, w: 360, h: 640 } }, tracks: emptyTracks(), markers: [] };
    t.tracks.V1.items = [{ src: "ver_w", in: 0, len: 20, rec: 0, fade_in: 10, fade_out: 4 }, { src: "ver_w", in: 0, len: 10, rec: 30 }];
    const out = path.join(dir, "fades.mp4");
    await renderPreview(t, { ver_w: white }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(40);
    const mean = (n: number) => { const b = frame(out, n); return b.reduce((x, y) => x + y, 0) / b.length; };
    const black = mean(0);
    const full = mean(15);
    expect(full - black).toBeGreaterThan(150);
    // the player's opacity at clip frame k: k / fade_in, then (len - k) / fade_out (src/lib/nle/picture.ts)
    for (const [n, alpha] of [[5, 0.5], [8, 0.8], [17, 0.75], [19, 0.25]] as const) expect(Math.abs(mean(n) - (black + (full - black) * alpha))).toBeLessThanOrEqual(9);
    expect(Math.abs(mean(25) - black)).toBeLessThanOrEqual(9); // the gap
    expect(Math.abs(mean(35) - full)).toBeLessThanOrEqual(9);
  }, 60_000);

  it("mixes the music on A2 with the sound effects, at their levels and fades; a muted track and a clip switched off are not heard", async () => {
    const { sfxMix } = await import("./plan-render");
    const t = timeline();
    t.tracks.A2.items = [{ src: "ver_a", in: 0, len: 30, rec: 0, gainDb: -12, fade_in: 15 }];
    t.tracks.A3.items = [{ src: "ver_a", in: 0, len: 10, rec: 5, enabled: false }];
    const files = { ver_a: fixture };
    const m = sfxMix(t, files, 1, "[0:a]", ["A2", "A3"])!;
    expect(m.inputs.filter((x) => x === "-i")).toHaveLength(1);
    expect(m.filter).toContain("volume=-12dB,afade=t=in:st=0:d=0.500000,adelay=0");
    t.tracks.A2.mute = true;
    expect(sfxMix(t, files, 1, "[0:a]", ["A2", "A3"])).toBeNull();
    // a planned edit mixes A3 alone (its song on A2 is its own)
    t.tracks.A2.mute = false;
    expect(sfxMix(t, files, 1, "[0:a]")).toBeNull();
  });

  it("splits a shot where a cutaway lies over it, and trims a cutaway to the shot", async () => {
    const { overlaySpans, pathExpr } = await import("./preview");
    const shot = { src: "A", in: 0, len: 30, rec: 0 };
    expect(piecesOf(shot, [])).toEqual([{ at: 0, frames: 30 }]);
    const cut = { src: "B", in: 0, len: 10, rec: 10 };
    expect(piecesOf(shot, [cut])).toEqual([{ at: 0, frames: 10 }, { at: 10, frames: 10, cut }, { at: 20, frames: 10 }]);
    const late = { src: "B", in: 0, len: 50, rec: 25 };
    expect(piecesOf(shot, [late])).toEqual([{ at: 0, frames: 25 }, { at: 25, frames: 5, cut: late }]);

    // overlaySpans preserves opaque cutaway base beneath a higher-track PiP, stacks multiple PiPs bottom-to-top, and skips audio-only/missing files
    const t = timeline();
    t.sources.ver_b = { versionId: "ver_b", name: "Cutaway", fps: 30, tc: 0, dur: 90, w: 360, h: 640 };
    t.sources.ver_c = { versionId: "ver_c", name: "PiP", fps: 30, tc: 0, dur: 90, w: 360, h: 640 };
    t.sources.ver_aud = { versionId: "ver_aud", name: "AudioOnly", fps: 30, tc: 0, dur: 90, w: 0, h: 0 };
    t.tracks.V2.items = [{ src: "ver_b", in: 0, len: 20, rec: 5 }];
    t.tracks.V3 = { name: "Video 3", items: [{ src: "ver_c", in: 0, len: 10, rec: 10, zoom: 0.4 }] };
    t.tracks.V4 = { name: "Video 4", items: [{ src: "ver_aud", in: 0, len: 30, rec: 0 }, { src: "ver_missing", in: 0, len: 30, rec: 0 }] };
    const spans = overlaySpans(t, { ver_a: fixture, ver_b: blue, ver_c: blue, ver_aud: fixture });
    expect(spans).toEqual([
      { rec: 5, len: 5, base: t.tracks.V2.items[0], overs: [] },
      { rec: 10, len: 10, base: t.tracks.V2.items[0], overs: [t.tracks.V3.items[0]] },
      { rec: 20, len: 5, base: t.tracks.V2.items[0], overs: [] },
    ]);

    // pathExpr scales filter time by clip speed
    expect(pathExpr([{ t: 0, x: 0.2 }, { t: 2, x: 0.8 }], 0.5, 2)).toContain("(t*2+0.5)");
  });

  it("a clip filmed upright stays upright under a card: its quarter-turn tag never reaches the draft", async () => {
    // a phone held upright films lying-down pictures with a quarter-turn tag
    const wide = path.join(dir, "Tiny Acrobatics wide.mp4");
    const upright = path.join(dir, "Tiny Acrobatics upright.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=3:size=640x360:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", wide,
    ]);
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-display_rotation", "90", "-i", wide, "-c", "copy", upright]);
    const turn = ["-select_streams", "v:0", "-show_entries", "stream=width,height:stream_side_data=rotation", "-of", "csv=p=0"];
    expect(ffprobe(upright, ...turn).replace(/\s+/g, ",")).toMatch(/^640,360,-?90$/);
    // a card that opens late (one keyframe, read from its ninth second): the take's first frame waits for it
    const card = path.join(dir, "Tiny Acrobatics card.mp4");
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=duration=10:size=360x640:rate=30", "-c:v", "libx264", "-g", "300", "-pix_fmt", "yuv420p", card]);
    const t = timeline();
    t.sources = {
      ver_u: { versionId: "ver_u", name: "Upright", fps: 30, tc: 0, dur: 90, w: 360, h: 640 },
      card: { versionId: "card", name: "Card", fps: 30, tc: 0, dur: 300, w: 360, h: 640 },
    };
    t.tracks.V1.items = [{ src: "ver_u", in: 0, len: 15, rec: 0, link: "c1" }];
    t.tracks.A1.items = [{ src: "ver_u", in: 0, len: 15, rec: 0, link: "c1" }];
    t.tracks.V2.items = [{ src: "card", in: 270, len: 15, rec: 0, fade_in: 5 }];
    const out = path.join(dir, "upright.mp4");
    await renderPreview(t, { ver_u: upright, card }, out);
    expect(ffprobe(out, ...turn).replace(/\s+/g, ",")).toBe("360,640");

    // and a finished draft that carries a turn tag all the same loses it, its picture untouched
    const tagged = path.join(dir, "tagged.mp4");
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-display_rotation", "90", "-i", out, "-c", "copy", tagged]);
    expect(await keepUpright(tagged)).toBe(true);
    expect(ffprobe(tagged, ...turn).replace(/\s+/g, ",")).toBe("360,640");
    expect(await keepUpright(tagged)).toBe(false);
    expect(frame(out, 5).equals(frame(tagged, 5))).toBe(true);
  }, 60_000);

  it("draws a cutaway from its own clip over his shot, and his voice runs under it", async () => {
    const t = timeline();
    t.sources.ver_b = { versionId: "ver_b", name: "Cover", fps: 30, tc: 0, dur: 90, w: 360, h: 640 };
    t.tracks.V2.items = [{ src: "ver_b", in: 0, len: 10, rec: 20 }];
    const out = path.join(dir, "cutaway.mp4");
    await renderPreview(t, { ver_a: fixture, ver_b: blue }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(30);
    // one colour is the blue clip: the picture of his take (a test pattern) is never one colour
    const uniform = (b: Buffer) => new Set(b).size === 1;
    expect(uniform(frame(out, 25))).toBe(true);
    expect(uniform(frame(out, 5))).toBe(false);
    expect(uniform(frame(out, 19))).toBe(false);
    const audioS = Number(ffprobe(out, "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0"));
    expect(Math.abs(audioS - 1)).toBeLessThanOrEqual(1 / 30 + 0.025);
  }, 60_000);

  it("a cutaway smaller than the frame (an intro's reaction) sits in its corner over his picture, which plays around it", async () => {
    const t = timeline();
    t.sources.ver_b = { versionId: "ver_b", name: "Cover", fps: 30, tc: 0, dur: 90, w: 360, h: 640 };
    // a third of the frame, 120x213, in the bottom-left corner
    t.tracks.V2.items = [{ src: "ver_b", in: 0, len: 10, rec: 20, zoom: 0.33, pan: -110, tilt: -200 }];
    expect(shotFilter(t, t.tracks.V2.items[0]!, undefined, undefined, 0, true)).toMatch(/format=yuva420p,pad=360:640:11:\d+:black@0/);
    const out = path.join(dir, "reaction.mp4");
    await renderPreview(t, { ver_a: fixture, ver_b: blue }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(30);
    const f = frame(out, 25);
    const at = (x: number, y: number) => f[y * 360 + x]!;
    const blueGrey = frame(blue, 0)[0]!;
    expect(Math.abs(at(60, 520) - blueGrey)).toBeLessThanOrEqual(3); // inside the corner: the reaction
    // around it, his picture as it is without the reaction (never a black frame the corner sits in)
    const plain = path.join(dir, "reaction-none.mp4");
    await renderPreview(timeline(), { ver_a: fixture }, plain);
    const g = frame(plain, 25);
    for (const [x, y] of [[300, 100], [200, 300], [300, 600], [20, 300]] as const) expect(Math.abs(at(x, y) - g[y * 360 + x]!)).toBeLessThanOrEqual(12);
  }, 60_000);

  it("an edit's intro is kept only with clips the person may read, and its clips count as the edit's", async () => {
    const e = (await createEdit("mem-a", { name: "Reaction reel", sources: ["ver_a"], intro: { source: "ver_b", reaction: "ver_a", corner: "top-right", seconds: 1, extra: 1 } }))!;
    expect(e.intro).toEqual({ source: "ver_b", reaction: "ver_a", corner: "top-right", seconds: 3 }); // at least 3 s
    expect(clipsOf(e)).toContain("ver_b");
    expect((await createEdit("mem-a", { name: "Elsewhere", sources: ["ver_a"], intro: { source: "ver_nope" } }))!.intro).toBeUndefined();
    expect((await createEdit("mem-a", { name: "Bad corner", sources: ["ver_a"], intro: { source: "ver_b", corner: "middle" } }))!.intro).toEqual({ source: "ver_b" });
  });

  it("files the preview in Review, marks it made from the footage, and a re-run is the same video's next version", async () => {
    const e = (await createEdit("mem-a", { name: "Hook", sources: ["ver_a"] }))!;
    await saveDraft(e.id, "v1", { timeline: timeline(), notes: [] });
    const d = libraryDb();
    let clock = 10 ** 13;
    const run = async (kind = "preview") => {
      enqueueJob(d, "mem-a", `${e.id}:v1`, kind, "mem-a", true, "edit_jobs");
      // the file step waits for Review to read the new version: the clock moves on past each deferral
      for (let i = 0; i < 400; i++) {
        const left = d.prepare("SELECT 1 FROM edit_jobs WHERE edit_id = ? AND state IN ('queued', 'running')").get(e.id);
        if (!left) break;
        await tick((clock += 60_000));
        await new Promise((r) => setTimeout(r, 50));
      }
      return d.prepare("SELECT kind, state, error FROM edit_jobs WHERE edit_id = ? ORDER BY id").all(e.id);
    };
    expect(await run()).toEqual([
      { kind: "preview", state: "done", error: null },
      { kind: "file", state: "done", error: null },
    ]);
    const filed = readStep(e.id, "review")!.v1!;
    const m = (await readMeta(filed.assetId))!;
    expect(m).toMatchObject({ owner: "mem-a", name: "Hook v1" });
    expect(m.versions.map((v) => [v.n, v.status])).toEqual([[1, "ready"]]);
    expect(d.prepare("SELECT source_version_id, note FROM derived_from WHERE version_id = ?").all(m.versions[0]!.versionId!)).toEqual([
      { source_version_id: "ver_a", note: "editor" },
    ]);

    // approved (or sent back), the next cut filed waits for review again
    await setApproval(filed.assetId, "approved", "mem-a");
    await run();
    const again = (await readMeta(filed.assetId))!;
    expect(again.approval.status).toBe("needs_review");
    expect(readStep(e.id, "review")!.v1).toEqual({ assetId: filed.assetId, n: 2, by: "mem-a" });
    expect(again.versions.map((v) => v.n)).toEqual([1, 2]);

    // each version is marked as this draft's, has the draft's timeline under its player, and keeps the timeline it was rendered from
    expect(again.versions[1]).toMatchObject({ draft: { edit: e.id, name: "v1" }, timelineFile: "v1-2.view.json" });
    expect(readFiled(e.id, filed.assetId, 2)).toEqual({ variant: "v1", timeline: timeline() });
    expect(readFiled(e.id, "../../etc", 2)).toBeNull();

    // timeline edits cut into that timeline render as the next version: the second shot out leaves half a second,
    // and rejecting v2 before filing v3 resets approval back to needs_review
    await setApproval(filed.assetId, "rejected", "mem-a");
    const cut = applyEdits(readFiled(e.id, filed.assetId, 2)!.timeline, [{ key: "V1:15", label: "Second shot", remove: true }]);
    await saveDraft(e.id, "v1", { timeline: cut, notes: [] });
    expect((await run("post")).map((j) => j.state)).toEqual(["done", "done", "done"]);
    const thirdMeta = (await readMeta(filed.assetId))!;
    expect(thirdMeta.approval.status).toBe("needs_review");
    const third = thirdMeta.versions[2]!;
    expect(third).toMatchObject({ n: 3, status: "ready", timelineFile: "v1-3.view.json" });
    expect(Math.abs(third.duration - 0.5)).toBeLessThanOrEqual(1 / 30 + 0.03);
    expect(readDraft(e.id, "v1")!.timeline.tracks.V1.items).toHaveLength(1);
  }, 180_000);

  it("a subject clicked in Review that the tracker fails on: the window stays on the click, the note says why, the cut is rendered and filed", async () => {
    vi.mocked(subject.followPicked).mockRejectedValueOnce(new Error("CUDA out of memory"));
    const made = (await createEdit("mem-a", { name: "Picked hook", sources: ["ver_a"] }))!;
    const t = timeline();
    t.tracks.V1.items[0]!.crop = { subject: { t: 0.5, x: 0.4, y: 0.5 } };
    await saveDraft(made.id, "v1", { timeline: t, notes: [] });
    await previewStep({ edit: readEdit(made.id)!, job: { id: 0, actor: "mem-a" } as never, variant: "v1", signal: new AbortController().signal });
    expect(readDraft(made.id, "v1")!.notes).toEqual([`${subject.HELD_NOTE} (CUDA out of memory)`]);
    const filed = readStep(made.id, "review")!.v1!;
    expect((await readMeta(filed.assetId))!.versions[0]!.draft).toMatchObject({ edit: made.id, name: "v1" });

    // raw program output (tracebacks, paths) is sanitized before entering draft.notes
    vi.mocked(subject.followPicked).mockRejectedValueOnce(new Error("Traceback (most recent call last):\n  File \"/opt/sam2.py\", line 1\nRuntimeError: boom"));
    await previewStep({ edit: readEdit(made.id)!, job: { id: 0, actor: "mem-a" } as never, variant: "v1", signal: new AbortController().signal });
    expect(readDraft(made.id, "v1")!.notes).toEqual([`${subject.HELD_NOTE} (Could not follow the picked subject)`]);

    // when followPicked modifies a hand-cut draft's timeline, AI_NOTE (framing) supersedes HAND_NOTE so the hand cut stays restorable
    await saveDraft(made.id, "v1", { timeline: t, notes: [HAND_NOTE] });
    const tracked = structuredClone(t);
    tracked.tracks.V1.items[0]!.path = [{ t: 0, x: 0.6 }];
    vi.mocked(subject.followPicked).mockResolvedValueOnce(tracked);
    await previewStep({ edit: readEdit(made.id)!, job: { id: 0, actor: "mem-a" } as never, variant: "v1", signal: new AbortController().signal });
    const after = readDraft(made.id, "v1")!;
    expect(after.notes).toContain(`${AI_NOTE} (framing)`);
    expect(cutByHand(after)).toBe(false);
    expect(handCut(made.id, "v1", after)).not.toBeNull();
  }, 120_000);

  it("a teammate's version is filed in the Review of the edit's workspace, marked with who asked for it", async () => {
    const made = (await createEdit("mem-a", { name: "Team hook", sources: ["ver_a"] }))!;
    await saveEdit({ ...made, createdBy: "mem-b" }); // a member's edit in mem-a's workspace
    await saveDraft(made.id, "v1", { timeline: timeline(), notes: [] });
    await previewStep({ edit: readEdit(made.id)!, job: { actor: "mem-c" } as never, variant: "v1", signal: new AbortController().signal });
    const filed = readStep(made.id, "review")!.v1!;
    expect(filed.by).toBe("mem-c");
    const m = (await readMeta(filed.assetId))!;
    expect(m.owner).toBe("mem-a");
    expect(m.versions[0]!.draft).toMatchObject({ edit: made.id, name: "v1", by: "mem-c" });
  }, 60_000);

  it("plays a voice clip at its own place, linked or not, and runs on past the last shot for a cutaway or a sound", async () => {
    const t = timeline();
    t.sources.ver_b = { versionId: "ver_b", name: "Cover", fps: 30, tc: 0, dur: 90, w: 360, h: 640 };
    // the first shot moved out of the frame and unlinked from its voice; the second's voice slid half a second late
    t.tracks.V1.items = [{ src: "ver_a", in: 0, len: 15, rec: 0, pan: 5000 }, { src: "ver_a", in: 0, len: 30, rec: 15, link: "c2" }];
    t.tracks.A1.items = [{ src: "ver_a", in: 0, len: 15, rec: 0 }, { src: "ver_a", in: 0, len: 15, rec: 30, link: "c2" }];
    t.tracks.V2.items = [{ src: "ver_b", in: 0, len: 15, rec: 45 }];
    const out = path.join(dir, "apart.mp4");
    await renderPreview(t, { ver_a: fixture, ver_b: blue }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(60);
    expect(previewSeconds(t)).toBe(2);
    expect(loud(out, 0.1, 0.4)).toBeGreaterThan(0.02);
    expect(loud(out, 0.6, 0.9)).toBeLessThan(0.002);
    expect(loud(out, 1.1, 1.4)).toBeGreaterThan(0.02);
    expect(loud(out, 1.6, 1.9)).toBeLessThan(0.002);
    expect(frame(out, 5).every((b) => b <= 20)).toBe(true); // nothing of the moved shot shows
    expect(new Set(frame(out, 50)).size).toBe(1); // the cutaway, past the last shot
    expect(frame(out, 50)[0]).toBeGreaterThan(20);

    // a timeline of sound alone is black under it
    t.tracks.V1.items = [];
    t.tracks.V2.items = [];
    const sound = path.join(dir, "sound-only.mp4");
    await renderPreview(t, { ver_a: fixture }, sound);
    expect(Number(ffprobe(sound, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(45);
    expect(loud(sound, 1.1, 1.4)).toBeGreaterThan(0.02);
  }, 60_000);

  it("a voice that ends before its picture leaves the next shot's sound in place, and a voice clip of a file with no sound is silence", async () => {
    // 3 s of picture with 1 s of sound
    const short = path.join(dir, "Tiny Acrobatics short sound.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=3:size=360x640:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", short,
    ]);
    const t = timeline();
    t.sources.ver_b = { versionId: "ver_b", name: "Cover", fps: 30, tc: 0, dur: 90, w: 360, h: 640 };
    t.tracks.V1.items = [
      { src: "ver_a", in: 30, len: 30, rec: 0, link: "c1" }, // its sound ends where it starts
      { src: "ver_a", in: 0, len: 15, rec: 30, link: "c2" },
      { src: "ver_b", in: 0, len: 15, rec: 45, link: "c3" }, // the blue clip has no sound
    ];
    t.tracks.A1.items = t.tracks.V1.items.map(({ src, in: i, len, rec, link }) => ({ src, in: i, len, rec, link }));
    const out = path.join(dir, "short-sound.mp4");
    await renderPreview(t, { ver_a: short, ver_b: blue }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(60);
    expect(loud(out, 0.2, 0.8)).toBeLessThan(0.002);
    expect(loud(out, 1.1, 1.4)).toBeGreaterThan(0.02);
    expect(loud(out, 1.6, 1.9)).toBeLessThan(0.002);
    expect(await checkRender(out, { duration: previewSeconds(t), sound: true })).toEqual({ ok: true });
  }, 60_000);

  it("reads a clip that is on a computer as its proxy when one is here, and names the clip when none is", async () => {
    const { measurable, readable } = await import("./media");
    const d = libraryDb();
    d.exec(`
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_m', 'lib_a', 'video', 'Away', 'mem-a', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, mac_path)
        VALUES ('ver_m', 'ast_m', 1, 'mac:ver_m', 1, 'sha-m', 'ready', 'mem-a', 0, '/Volumes/Footage/Away.mp4');
    `);
    await expect(readable("ver_m", "mac:ver_m")).rejects.toThrow("/Volumes/Footage/Away.mp4 is on a computer and was not uploaded");
    // stale proxy row pointing to a missing blob falls through cleanly in both readable and measurable
    d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('ver_m', 'proxy', 'libraries/lib_a/v/ver_m/missing-proxy.mp4', 1)").run();
    await expect(readable("ver_m", "mac:ver_m")).rejects.toThrow("/Volumes/Footage/Away.mp4 is on a computer and was not uploaded");
    await expect(measurable("ver_m", "mac:ver_m")).rejects.toThrow("/Volumes/Footage/Away.mp4 is on a computer and was not uploaded");
    d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('ver_a', 'proxy', 'libraries/lib_a/v/ver_a/missing-proxy.mp4', 1)").run();
    expect(await measurable("ver_a", "libraries/lib_a/v/ver_a/source")).toMatch(/source$/);
    d.prepare("DELETE FROM derivatives WHERE version_id IN ('ver_m', 'ver_a') AND kind = 'proxy'").run();

    const copy = path.join(dir, "copy-m.mp4");
    execFileSync("cp", [blue, copy]);
    await blobs.put("libraries/lib_a/v/ver_m/proxy.mp4", copy);
    d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('ver_m', 'proxy', 'libraries/lib_a/v/ver_m/proxy.mp4', 1)").run();
    expect(await readable("ver_m", "mac:ver_m")).toMatch(/proxy\.mp4$/);
  });

  it("joins segments from a VFR / non-standard-timescale recording with uniform 90 kHz timescale and monotonic timestamps", async () => {
    // a 1000 Hz timescale clip (as screen/OBS MKV/MP4 recordings produce) cut into 3 segments
    const vfr = path.join(dir, "Tiny Acrobatics vfr.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=4:size=360x640:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-vf", "setpts=PTS+0.123/TB",
      "-video_track_timescale", "1000",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", vfr,
    ]);
    const t = timeline();
    t.tracks.V1.items = [
      { src: "ver_a", in: 5, len: 15, rec: 0, link: "c1" },
      { src: "ver_a", in: 30, len: 15, rec: 15, link: "c2" },
      { src: "ver_a", in: 60, len: 15, rec: 30, link: "c3", zoom: 1.15 },
    ];
    t.tracks.A1.items = t.tracks.V1.items.map(({ src, in: i, len, rec, link }) => ({ src, in: i, len, rec, link }));
    const out = path.join(dir, "vfr-joined.mp4");
    await renderPreview(t, { ver_a: vfr }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(45);
    expect(ffprobe(out, "-select_streams", "v:0", "-show_entries", "stream=time_base", "-of", "csv=p=0")).toBe("1/90000");
    const pts = ffprobe(out, "-select_streams", "v:0", "-show_entries", "frame=pts", "-of", "default=noprint_wrappers=1:nokey=1")
      .split("\n")
      .filter(Boolean)
      .map(Number);
    expect(pts).toHaveLength(45);
    for (let i = 1; i < pts.length; i++) expect(pts[i]! - pts[i - 1]!).toBe(3000);
    expect(await checkRender(out, { duration: previewSeconds(t), sound: true })).toEqual({ ok: true });
  }, 60_000);

  it("renders extensionless library still blobs (dur: 0, mediaKind: image) on V1 and V2 without -loop 1", async () => {
    const stillPng = path.join(dir, "still-source.png");
    const stillBlob = path.join(dir, "source");
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=360x640:d=1", "-frames:v", "1", stillPng]);
    execFileSync("cp", [stillPng, stillBlob]);
    const t: Timeline = {
      name: "Still v1",
      fps: 30,
      width: 360,
      height: 640,
      sources: {
        ver_a: { versionId: "ver_a", name: "Take", fps: 30, tc: 0, dur: 90, w: 360, h: 640 },
        ver_still: { versionId: "ver_still", name: "Slide", fps: 30, tc: 0, dur: 0, w: 360, h: 640, mediaKind: "image" },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    t.tracks.V1.items = [
      { src: "ver_still", in: 0, len: 15, rec: 0 },
      { src: "ver_a", in: 0, len: 15, rec: 15 },
    ];
    t.tracks.V2.items = [{ src: "ver_still", in: 0, len: 10, rec: 20 }];
    const out = path.join(dir, "still-blob.mp4");
    await renderPreview(t, { ver_a: fixture, ver_still: stillBlob }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(30);
    expect(await checkRender(out, { duration: previewSeconds(t), sound: false })).toEqual({ ok: true });
  }, 60_000);

  it("treats full-frame alpha sources as composited overlays in overlaySpans and returns libvpx-vp9 decoder args for alpha WebM", async () => {
    const { alphaDecoderArgs, overlaySpans } = await import("./preview");
    const t = timeline();
    t.sources.ver_b = { versionId: "ver_b", name: "Cutaway", fps: 30, tc: 0, dur: 90, w: 360, h: 640 };
    t.sources.card_alpha = { versionId: "card_alpha", name: "Overlay", fps: 30, tc: 0, dur: 30, w: 360, h: 640, file: "cards/v1/c1.webm", alpha: true };
    t.tracks.V2.items = [{ src: "ver_b", in: 0, len: 10, rec: 5 }];
    // full-frame (zoom omitted / zoom: 1) alpha overlay on V3 spans both V1-only (0..5, 15..20) and V2 cutaway (5..15)
    t.tracks.V3 = { name: "Video 3", items: [{ src: "card_alpha", in: 0, len: 20, rec: 0, zoom: 1 }] };
    const spans = overlaySpans(t, { ver_a: fixture, ver_b: blue, card_alpha: "/tmp/c1.webm" });
    expect(spans).toEqual([
      { rec: 0, len: 5, overs: [t.tracks.V3.items[0]] },
      { rec: 5, len: 10, base: t.tracks.V2.items[0], overs: [t.tracks.V3.items[0]] },
      { rec: 15, len: 5, overs: [t.tracks.V3.items[0]] },
    ]);
    expect(alphaDecoderArgs(t.sources.card_alpha, "/tmp/c1.webm")).toEqual(["-c:v", "libvpx-vp9"]);
    expect(alphaDecoderArgs(t.sources.card_alpha, "/tmp/C1.WEBM")).toEqual(["-c:v", "libvpx-vp9"]);
    expect(alphaDecoderArgs(t.sources.card_alpha, "/tmp/c1.mp4")).toEqual([]);
    expect(alphaDecoderArgs(t.sources.ver_b, "/tmp/c1.webm")).toEqual([]);
    expect(alphaDecoderArgs(undefined, "/tmp/c1.webm")).toEqual([]);
  });

  it("seeks mid-clip into a transparent WebM overlay (overOff > 0) spanning a V1 cut and composites V3 alpha over an opaque V2 cutaway", async () => {
    const cyan = path.join(dir, "alpha-cyan.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=0x00ffff:s=360x640:r=30:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", cyan,
    ]);
    // 2s transparent WebM: red center box for t < 1s, bright green center box for t >= 1s
    const animWebm = path.join(dir, "alpha-anim.webm");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i",
      "color=c=black@0:s=360x640:r=30:d=2,format=rgba,drawbox=x=130:y=270:w=100:h=100:color=0xff0000@1:t=fill:replace=1:enable='lt(t,1)',drawbox=x=130:y=270:w=100:h=100:color=0x00ff00@1:t=fill:replace=1:enable='gte(t,1)',format=yuva420p",
      "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", animWebm,
    ]);
    const rgbAt = (file: string, n: number, x: number, y: number) => {
      const rgb = execFileSync(ffmpegCommand(), ["-v", "error", "-i", file, "-vf", `select=eq(n\\,${n})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
      const i = (y * 360 + x) * 3;
      return [rgb[i]!, rgb[i + 1]!, rgb[i + 2]!] as const;
    };

    // (a) Mid-clip WebM alpha seek (overOff > 0) spanning a V1 cut (blue 0..29 -> cyan 30..59)
    const tSeek: Timeline = {
      name: "Alpha seek",
      fps: 30,
      width: 360,
      height: 640,
      sources: {
        ver_b: { versionId: "ver_b", name: "Blue", fps: 30, tc: 0, dur: 90, w: 360, h: 640 },
        ver_c: { versionId: "ver_c", name: "Cyan", fps: 30, tc: 0, dur: 60, w: 360, h: 640 },
        ov_anim: { versionId: "ov_anim", name: "Anim", fps: 30, tc: 0, dur: 60, w: 360, h: 640, file: "cards/v1/anim.webm", alpha: true },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    tSeek.tracks.V1.items = [
      { src: "ver_b", in: 0, len: 30, rec: 0 },
      { src: "ver_c", in: 0, len: 30, rec: 30 },
    ];
    tSeek.tracks.V3 = { name: "Video 3", items: [{ src: "ov_anim", in: 0, len: 60, rec: 0, zoom: 1 }] };
    const outSeek = path.join(dir, "alpha-seek.mp4");
    await renderPreview(tSeek, { ver_b: blue, ver_c: cyan, ov_anim: animWebm }, outSeek);
    expect(Number(ffprobe(outSeek, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(60);
    // Frame 15 (shot 1): blue corner, red center
    const [c1r, c1g, c1b] = rgbAt(outSeek, 15, 20, 20);
    expect(c1b).toBeGreaterThan(180);
    expect(c1r).toBeLessThan(40);
    expect(c1g).toBeLessThan(40);
    const [m1r, m1g, m1b] = rgbAt(outSeek, 15, 180, 320);
    expect(m1r).toBeGreaterThan(180);
    expect(m1g).toBeLessThan(40);
    expect(m1b).toBeLessThan(40);
    // Frame 45 (shot 2, overOff = 1.0s): cyan corner, green center (proves mid-clip alpha seek!)
    const [c2r, c2g, c2b] = rgbAt(outSeek, 45, 20, 20);
    expect(c2r).toBeLessThan(40);
    expect(c2g).toBeGreaterThan(180);
    expect(c2b).toBeGreaterThan(180);
    const [m2r, m2g, m2b] = rgbAt(outSeek, 45, 180, 320);
    expect(m2g).toBeGreaterThan(180);
    expect(m2r).toBeLessThan(40);
    expect(m2b).toBeLessThan(40);

    // (b) Stacked opaque V2 cutaway (cyan at 10..19) + transparent V3 WebM overlay (red box 0..29) over V1 (blue)
    const tStack: Timeline = {
      ...tSeek,
      name: "Alpha stack",
      tracks: emptyTracks(),
    };
    tStack.tracks.V1.items = [{ src: "ver_b", in: 0, len: 30, rec: 0 }];
    tStack.tracks.V2.items = [{ src: "ver_c", in: 0, len: 10, rec: 10 }];
    tStack.tracks.V3 = { name: "Video 3", items: [{ src: "ov_anim", in: 0, len: 30, rec: 0, zoom: 1 }] };
    const outStack = path.join(dir, "alpha-stack.mp4");
    await renderPreview(tStack, { ver_b: blue, ver_c: cyan, ov_anim: animWebm }, outStack);
    // Frame 5: V1 blue corner + V3 red center
    const [s5r, s5g, s5b] = rgbAt(outStack, 5, 20, 20);
    expect(s5b).toBeGreaterThan(180);
    expect(s5r).toBeLessThan(40);
    expect(s5g).toBeLessThan(40);
    // Frame 15: V2 opaque cyan corner + V3 transparent red center composited on top
    const [s15cr, s15cg, s15cb] = rgbAt(outStack, 15, 20, 20);
    expect(s15cr).toBeLessThan(40);
    expect(s15cg).toBeGreaterThan(180);
    expect(s15cb).toBeGreaterThan(180);
    const [s15mr, s15mg, s15mb] = rgbAt(outStack, 15, 180, 320);
    expect(s15mr).toBeGreaterThan(180);
    expect(s15mg).toBeLessThan(40);
    expect(s15mb).toBeLessThan(40);
  }, 90_000);

  it("premultiplies an alpha: true WebM placed directly on V1 onto black instead of dropping the alpha plane", async () => {
    // Fully transparent red background (alpha=0), opaque red top box (alpha=1), semi-transparent red center box (alpha=0.5)
    const semiWebm = path.join(dir, "alpha-v1-semi.webm");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i",
      "color=c=0xff0000@0:s=360x640:r=30:d=1,format=rgba,drawbox=x=100:y=40:w=160:h=80:color=0xff0000@1:t=fill:replace=1,drawbox=x=100:y=240:w=160:h=160:color=0xff0000@0.5:t=fill:replace=1,format=yuva420p",
      "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", semiWebm,
    ]);
    const t: Timeline = {
      name: "Alpha V1",
      fps: 30,
      width: 360,
      height: 640,
      sources: {
        ov_v1: { versionId: "ov_v1", name: "Alpha V1", fps: 30, tc: 0, dur: 30, w: 360, h: 640, file: "cards/v1/v1.webm", alpha: true },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    t.tracks.V1.items = [{ src: "ov_v1", in: 0, len: 15, rec: 0 }];
    expect(shotFilter(t, t.tracks.V1.items[0]!)).toContain("format=rgba,premultiply=inplace=1,format=yuv420p");

    const out = path.join(dir, "alpha-v1.mp4");
    await renderPreview(t, { ov_v1: semiWebm }, out);
    const rgb = execFileSync(ffmpegCommand(), ["-v", "error", "-i", out, "-vf", "select=eq(n\\,7)", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    const px = (x: number, y: number) => {
      const i = (y * 360 + x) * 3;
      return [rgb[i]!, rgb[i + 1]!, rgb[i + 2]!] as const;
    };
    // Fully transparent red (alpha=0) blends onto black -> pure black (not bright red!)
    const [tr, tg, tb] = px(20, 20);
    expect(tr).toBeLessThan(20);
    expect(tg).toBeLessThan(20);
    expect(tb).toBeLessThan(20);
    // Opaque red (alpha=1) stays bright red
    const [or, og, ob] = px(180, 80);
    expect(or).toBeGreaterThan(190);
    expect(og).toBeLessThan(40);
    expect(ob).toBeLessThan(40);
    // Semi-transparent red (alpha=0.5) blends onto black -> ~half red (not full 255 red!)
    const [sr, sg, sb] = px(180, 320);
    expect(sr).toBeGreaterThan(85);
    expect(sr).toBeLessThan(165);
    expect(sg).toBeLessThan(35);
    expect(sb).toBeLessThan(35);
  }, 60_000);
});

describe("saidWords", () => {
  it("says what the look before Review left in the chat's words, capped for long lists, nothing when the cut passed", async () => {
    const { saidWords } = await import("./preview");
    expect(saidWords([])).toBe("");
    expect(saidWords([{ n: 37, why: "same fight again, ends early" }])).toBe("Notes on this draft: shot 37 (same fight again, ends early).");
    expect(saidWords([{ n: 3, why: "dark" }, { n: 5, why: "shaky" }, { n: 9, why: "too long" }, { n: 0, why: "The look could not be made" }]))
      .toBe("Notes on this draft: shot 3 (dark), shot 5 (shaky) and shot 9 (too long). The look could not be made.");
    expect(saidWords([{ n: 1, why: "a" }, { n: 2, why: "b" }, { n: 3, why: "c" }, { n: 4, why: "d" }]))
      .toBe("Notes on this draft: shot 1 (a), shot 2 (b), shot 3 (c) and shot 4 (d).");
    const many = Array.from({ length: 14 }, (_, i) => ({ n: i + 1, why: `note ${i + 1}` }));
    expect(saidWords(many)).toBe("Notes on this draft: shot 1 (note 1), shot 2 (note 2), shot 3 (note 3), and 11 more shots — see Review for details.");
    expect(saidWords([{ n: 0, why: "The look could not be made" }])).toBe("The look could not be made.");
  });
});

describe("scrub GOPs and Review peaks/local metadata", () => {
  it("encodes 1-second keyframes in renderPreview for responsive scrubbing", async () => {
    const t = timeline();
    // 2 seconds at 30 fps = 60 frames -> at 1s GOP (30 frames), keyframes at ~0s and ~1s
    t.tracks.V1.items = [
      { src: "ver_a", in: 0, len: 30, rec: 0, link: "c1" },
      { src: "ver_a", in: 30, len: 30, rec: 30, link: "c2" },
    ];
    t.tracks.A1.items = t.tracks.V1.items.map(({ src, in: i, len, rec, link }) => ({ src, in: i, len, rec, link }));
    const out = path.join(dir, "gop-2s.mp4");
    await renderPreview(t, { ver_a: fixture }, out);
    const keyPts = ffprobe(out, "-select_streams", "v:0", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0")
      .split(/\r?\n/)
      .map((line) => line.trim().split(","))
      .filter(([, flags]) => flags?.includes("K"))
      .map(([pts]) => Number(pts))
      .filter((n) => Number.isFinite(n));
    expect(keyPts.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < keyPts.length; i++) {
      expect(keyPts[i]! - keyPts[i - 1]!).toBeLessThanOrEqual(1.1);
    }
  }, 60_000);

  it("fileInReview writes peaks.json alongside the filed version and persists local/localDeviceId", async () => {
    const { existsSync, copyFileSync } = await import("node:fs");
    const { fileInReview, previewFile } = await import("./preview");
    const e = (await createEdit("mem-a", { name: "Peaks check", sources: ["ver_a"] }))!;
    const t = timeline();
    const out = previewFile(e.id, "v1");
    mkdirSync(path.dirname(out), { recursive: true });
    copyFileSync(fixture, out);
    await fileInReview(e, "v1", t, [], undefined, { local: "/Users/alice/Peaks.mp4", localDeviceId: "mac-local-1" });
    const filed = readStep(e.id, "review")?.v1;
    expect(filed).toBeDefined();
    const meta = await readMeta(filed!.assetId);
    expect(meta?.versions[0]?.local).toBe("/Users/alice/Peaks.mp4");
    expect(meta?.versions[0]?.localDeviceId).toBe("mac-local-1");
    const peaksFile = path.join(dir, "review", filed!.assetId, `v${filed!.n}`, "peaks.json");
    expect(existsSync(peaksFile)).toBe(true);
  }, 60_000);
});

describe("WS-13: Edj v2 parity, keyframes, transitions, compositing, and chunking", () => {
  type RItem = import("./preview").RenderItem;
  type TItem = Timeline["tracks"]["V1"]["items"][number];
  const v2 = (it: RItem): TItem => it as unknown as TItem;
  const rgbAt = (file: string, n: number, x: number, y: number, w = 360) => {
    const rgb = execFileSync(ffmpegCommand(), ["-v", "error", "-i", file, "-vf", `select=eq(n\\,${n})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    const i = (y * w + x) * 3;
    return [rgb[i]!, rgb[i + 1]!, rgb[i + 2]!] as const;
  };

  it("advertises Edj v2 parity in rendersOf and passes handCheck for v2 keys, trans, crop, flip, rot, opacity, norm_db", async () => {
    const { RENDERS_EDJ, rendersOf } = await import("./preview");
    const { handCheck } = await import("../../src/lib/nle/check");
    const { toNle } = await import("../../src/lib/nle/draft");

    expect(RENDERS_EDJ).toBe(2);
    const t = timeline();
    t.tracks.V1.items = [
      v2({ src: "ver_a", in: 0, len: 20, rec: 0, rot: 10, flip: "h", opacity: 0.9 }),
      v2({ src: "ver_a", in: 20, len: 20, rec: 20, trans: { type: "dissolve", len: 8, at: "center" }, crop: [0.1, 0, 0.1, 0] }),
    ];
    t.tracks.A2.items = [
      v2({
        src: "ver_a",
        in: 0,
        len: 40,
        rec: 0,
        norm_db: -3,
        keys: { gain_db: [[0, 0, "linear"], [20, -18, "linear"]] },
      }),
    ];
    const caps = rendersOf(t);
    expect(caps.edj_version).toBe(2);
    expect(caps.tracks.V1).toEqual(expect.arrayContaining(["zoom", "pan", "tilt", "rot", "opacity", "speed", "fade_in", "fade_out", "enabled", "flip", "crop", "freeze", "hidden"]));
    expect(caps.tracks.V9).toEqual(expect.arrayContaining(["rot", "opacity", "flip", "crop"]));
    expect(caps.tracks.A2).toEqual(expect.arrayContaining(["gain_db", "speed", "fade_in", "fade_out", "enabled", "mute"]));
    expect(caps.tracks.A9).toEqual(expect.arrayContaining(["gain_db", "mute"]));
    expect(handCheck(toNle(t), caps)).toEqual([]);
  });

  it("never lets transparent, faded, cropped, rotated, blended, keyframed, shifted, or letterboxed V2 clips occlude V1", async () => {
    const { isOpaqueFullFrame, overlaySpans } = await import("./preview");
    const t = timeline();
    t.sources.ver_b = { versionId: "ver_b", name: "Full", fps: 30, tc: 0, dur: 90, w: 360, h: 640 };
    t.sources.ver_wide = { versionId: "ver_wide", name: "Wide", fps: 30, tc: 0, dur: 90, w: 640, h: 360 };
    t.sources.ver_alpha = { versionId: "ver_alpha", name: "Alpha", fps: 30, tc: 0, dur: 90, w: 360, h: 640, alpha: true };

    // Matching-aspect opaque full-frame clip IS opaque
    expect(isOpaqueFullFrame(t, { src: "ver_b", in: 0, len: 15, rec: 0 })).toBe(true);

    // Every non-occluding property must return false
    const nonOpaque: RItem[] = [
      { src: "ver_alpha", in: 0, len: 15, rec: 0 },
      { src: "ver_b", in: 0, len: 15, rec: 0, opacity: 0.7 },
      { src: "ver_b", in: 0, len: 15, rec: 0, fade_in: 8 },
      { src: "ver_b", in: 0, len: 15, rec: 0, fade_out: 8 },
      { src: "ver_b", in: 0, len: 15, rec: 0, crop: [0.25, 0, 0, 0] },
      { src: "ver_b", in: 0, len: 15, rec: 0, rot: 12 },
      { src: "ver_b", in: 0, len: 15, rec: 0, blend_mode: "screen" },
      { src: "ver_b", in: 0, len: 15, rec: 0, keys: { zoom: [[0, 1, "linear"], [15, 1.4, "linear"]] } },
      { src: "ver_b", in: 0, len: 15, rec: 0, pan: 20 },
      { src: "ver_wide", in: 0, len: 15, rec: 0, zoom: 1 },
    ];
    for (const item of nonOpaque) {
      expect(isOpaqueFullFrame(t, item)).toBe(false);
    }

    // Verify overlaySpans routes a faded full-frame V2 clip into `overs`, not `base`
    t.tracks.V2.items = [{ src: "ver_b", in: 0, len: 15, rec: 0, fade_in: 10 }];
    const spans = overlaySpans(t, { ver_a: fixture, ver_b: blue });
    expect(spans).toHaveLength(1);
    expect(spans[0]!.base).toBeUndefined();
    expect(spans[0]!.overs).toHaveLength(1);
  });

  it("compiles 220 keyframes into a balanced O(log N) tree and audibly ducks A2 music via keys.gain_db", async () => {
    const { keyExpr } = await import("./preview");
    const keys = Array.from({ length: 220 }, (_, i) => [i * 3, (i % 2) * -12, "linear"] as [number, number, "linear"]);
    const expr = keyExpr(keys, 0, 30);
    // Measure max nesting depth of `if(` in the compiled expression
    let depth = 0;
    let maxDepth = 0;
    for (const ch of expr) {
      if (ch === "(") {
        depth++;
        if (depth > maxDepth) maxDepth = depth;
      } else if (ch === ")") {
        depth--;
      }
    }
    expect(maxDepth).toBeLessThan(20);

    // Real render: 2s silent V1 + A2 sine wave ducked from 0 dB (0..0.9s) to -24 dB (1.0..2.0s)
    const tone = path.join(dir, "duck-tone.wav");
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=660:d=3", tone]);
    const t: Timeline = {
      name: "Ducking",
      fps: 30,
      width: 360,
      height: 640,
      sources: {
        ver_b: { versionId: "ver_b", name: "Blue", fps: 30, tc: 0, dur: 90, w: 360, h: 640 },
        music: { versionId: "music", name: "Tone", fps: 30, tc: 0, dur: 90, w: 0, h: 0 },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    t.tracks.V1.items = [{ src: "ver_b", in: 0, len: 60, rec: 0 }];
    t.tracks.A2.items = [
      v2({
        src: "music",
        in: 0,
        len: 60,
        rec: 0,
        keys: {
          gain_db: [
            [0, 0, "linear"],
            [24, 0, "linear"],
            [30, -24, "linear"],
            [60, -24, "linear"],
          ],
        },
      }),
    ];
    const out = path.join(dir, "duck-out.mp4");
    await renderPreview(t, { ver_b: blue, music: tone }, out);
    const loudPart = loud(out, 0.1, 0.7);
    const duckedPart = loud(out, 1.2, 1.8);
    expect(loudPart).toBeGreaterThan(0.05);
    expect(loudPart / Math.max(duckedPart, 1e-6)).toBeGreaterThan(4);
  }, 60_000);

  it("renders V2 opacity, 4-edge crop, blend_mode, alpha fade_in, and animated zoom keyframes over V1", async () => {
    const red = path.join(dir, "ws13-red.mp4");
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0xff0000:s=360x640:r=30:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", red]);
    const baseTl = (): Timeline => ({
      name: "V2 FX",
      fps: 30,
      width: 360,
      height: 640,
      sources: {
        ver_b: { versionId: "ver_b", name: "Blue", fps: 30, tc: 0, dur: 90, w: 360, h: 640 },
        ver_r: { versionId: "ver_r", name: "Red", fps: 30, tc: 0, dur: 90, w: 360, h: 640 },
      },
      tracks: emptyTracks(),
      markers: [],
    });

    // 1. Opacity 0.5: red over blue -> purple (~127, 0, ~127)
    const tOp = baseTl();
    tOp.tracks.V1.items = [{ src: "ver_b", in: 0, len: 15, rec: 0 }];
    tOp.tracks.V2.items = [v2({ src: "ver_r", in: 0, len: 15, rec: 0, opacity: 0.5 })];
    const outOp = path.join(dir, "ws13-op.mp4");
    await renderPreview(tOp, { ver_b: blue, ver_r: red }, outOp);
    const [or, og, ob] = rgbAt(outOp, 7, 180, 320);
    expect(or).toBeGreaterThan(80);
    expect(ob).toBeGreaterThan(80);
    expect(og).toBeLessThan(40);

    // 2. 4-edge crop (left half cropped away): left is V1 blue, right is V2 red
    const tCrop = baseTl();
    tCrop.tracks.V1.items = [{ src: "ver_b", in: 0, len: 15, rec: 0 }];
    tCrop.tracks.V2.items = [v2({ src: "ver_r", in: 0, len: 15, rec: 0, crop: [0.5, 0, 0, 0] })];
    const outCrop = path.join(dir, "ws13-crop.mp4");
    await renderPreview(tCrop, { ver_b: blue, ver_r: red }, outCrop);
    const [lr, , lb] = rgbAt(outCrop, 7, 60, 320);
    const [rr, , rb] = rgbAt(outCrop, 7, 300, 320);
    expect(lb).toBeGreaterThan(180);
    expect(lr).toBeLessThan(40);
    expect(rr).toBeGreaterThan(180);
    expect(rb).toBeLessThan(40);

    // 3. blend_mode "screen" (red over blue -> bright magenta)
    const tBlend = baseTl();
    tBlend.tracks.V1.items = [{ src: "ver_b", in: 0, len: 15, rec: 0 }];
    tBlend.tracks.V2.items = [v2({ src: "ver_r", in: 0, len: 15, rec: 0, blend_mode: "screen" })];
    const outBlend = path.join(dir, "ws13-blend.mp4");
    await renderPreview(tBlend, { ver_b: blue, ver_r: red }, outBlend);
    const [br, bg, bb] = rgbAt(outBlend, 7, 180, 320);
    expect(br).toBeGreaterThan(180);
    expect(bb).toBeGreaterThan(180);
    expect(bg).toBeLessThan(40);

    // 4. Alpha fade_in over V1 blue: frame 0 is blue, frame 15 is red
    const tFade = baseTl();
    tFade.tracks.V1.items = [{ src: "ver_b", in: 0, len: 20, rec: 0 }];
    tFade.tracks.V2.items = [{ src: "ver_r", in: 0, len: 20, rec: 0, fade_in: 12 }];
    const outFade = path.join(dir, "ws13-fade.mp4");
    await renderPreview(tFade, { ver_b: blue, ver_r: red }, outFade);
    const [f0r, , f0b] = rgbAt(outFade, 0, 180, 320);
    const [f15r, , f15b] = rgbAt(outFade, 15, 180, 320);
    expect(f0b).toBeGreaterThan(180);
    expect(f0r).toBeLessThan(40);
    expect(f15r).toBeGreaterThan(180);
    expect(f15b).toBeLessThan(40);

    // 5. Animated zoom keyframes on V2 red (0.5 -> 1.0) over V1 blue: corner is blue at frame 0, red at frame 28
    const tKey = baseTl();
    tKey.tracks.V1.items = [{ src: "ver_b", in: 0, len: 30, rec: 0 }];
    tKey.tracks.V2.items = [v2({ src: "ver_r", in: 0, len: 30, rec: 0, keys: { zoom: [[0, 0.5, "linear"], [29, 1.0, "linear"]] } })];
    const outKey = path.join(dir, "ws13-keys.mp4");
    await renderPreview(tKey, { ver_b: blue, ver_r: red }, outKey);
    const [k0r, , k0b] = rgbAt(outKey, 0, 20, 20);
    const [k28r, , k28b] = rgbAt(outKey, 28, 20, 20);
    expect(k0b).toBeGreaterThan(180);
    expect(k0r).toBeLessThan(40);
    expect(k28r).toBeGreaterThan(180);
    expect(k28b).toBeLessThan(40);
  }, 120_000);

  it("renders V1 dissolve and dip_black transitions with audio acrossfade and exact timeline frame count", async () => {
    const redA = path.join(dir, "ws13-tr-red.mp4");
    const greenA = path.join(dir, "ws13-tr-green.mp4");
    const blueA = path.join(dir, "ws13-tr-blue.mp4");
    for (const [f, c, freq] of [
      [blueA, "0x0000ff", 330],
      [redA, "0xff0000", 440],
      [greenA, "0x00ff00", 550],
    ] as const) {
      execFileSync(ffmpegCommand(), [
        "-v", "error", "-y",
        "-f", "lavfi", "-i", `color=c=${c}:s=360x640:r=30:d=3`,
        "-f", "lavfi", "-i", `sine=f=${freq}:d=3`,
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", f,
      ]);
    }
    const t: Timeline = {
      name: "Transitions",
      fps: 30,
      width: 360,
      height: 640,
      sources: {
        b: { versionId: "b", name: "Blue", fps: 30, tc: 0, dur: 90, w: 360, h: 640 },
        r: { versionId: "r", name: "Red", fps: 30, tc: 0, dur: 90, w: 360, h: 640 },
        g: { versionId: "g", name: "Green", fps: 30, tc: 0, dur: 90, w: 360, h: 640 },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    t.tracks.V1.items = [
      { src: "b", in: 10, len: 30, rec: 0, link: "c1" },
      v2({ src: "r", in: 10, len: 30, rec: 30, link: "c2", trans: { type: "dissolve", len: 12, at: "center" } }),
      v2({ src: "g", in: 10, len: 30, rec: 60, link: "c3", trans: { type: "dip_black", len: 12, at: "center" } }),
    ];
    t.tracks.A1.items = t.tracks.V1.items.map(({ src, in: i, len, rec, link }) => ({ src, in: i, len, rec, link }));
    const out = path.join(dir, "ws13-trans.mp4");
    await renderPreview(t, { b: blueA, r: redA, g: greenA }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(90);
    // Mid-dissolve at cut 30: both red and blue present
    const [dr, , db] = rgbAt(out, 30, 180, 320);
    expect(dr).toBeGreaterThan(70);
    expect(db).toBeGreaterThan(70);
    // dip_black window (frames 54..66) hits pure black in the dip before fading up to green
    const [kr, kg, kb] = rgbAt(out, 57, 180, 320);
    expect(kr).toBeLessThan(15);
    expect(kg).toBeLessThan(15);
    expect(kb).toBeLessThan(15);
    const [, gg] = rgbAt(out, 70, 180, 320);
    expect(gg).toBeGreaterThan(200);
  }, 90_000);

  it("renders Ken Burns zoom keyframes + fade_in/fade_out on an extensionless still image blob", async () => {
    const stillBlob = path.join(dir, "ws13-kenburns-blob");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=360x640:r=1:d=1",
      "-frames:v", "1", "-f", "image2", "-c:v", "png", stillBlob,
    ]);
    const t: Timeline = {
      name: "Ken Burns",
      fps: 30,
      width: 360,
      height: 640,
      sources: {
        img: { versionId: "img", name: "Slide", fps: 30, tc: 0, dur: 0, w: 360, h: 640, mediaKind: "image" },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    t.tracks.V1.items = [
      v2({
        src: "img",
        in: 0,
        len: 30,
        rec: 0,
        fade_in: 6,
        fade_out: 6,
        keys: { zoom: [[0, 1.0, "linear"], [29, 1.5, "linear"]] },
      }),
    ];
    const out = path.join(dir, "ws13-kenburns.mp4");
    await renderPreview(t, { img: stillBlob }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(30);
    const f0 = frame(out, 0);
    const f10 = frame(out, 10);
    const f22 = frame(out, 22);
    const mean = (b: Buffer) => b.reduce((a, v) => a + v, 0) / b.length;
    expect(mean(f0)).toBeLessThan(20);
    expect(mean(f10)).toBeGreaterThan(40);
    // Zoom changes pixel content between frame 10 and frame 22
    let diff = 0;
    for (let i = 0; i < f10.length; i++) diff += Math.abs(f10[i]! - f22[i]!);
    expect(diff / f10.length).toBeGreaterThan(5);
  }, 60_000);

  it("batches 24 clips into <= 3 chunks (respecting transition boundaries) and renders exact total frames", async () => {
    const { CHUNK_CLIPS, planRenderChunks } = await import("./preview");
    expect(CHUNK_CLIPS).toBe(12);

    const syntheticPieces = Array.from({ length: 24 }, (_, i) => ({
      v: { src: "ver_a", in: 0, len: 5, rec: i * 5 },
      at: i * 5,
      frames: 5,
      overs: [],
      tailPad: i === 11 ? 2 : 0,
      headPad: i === 12 ? 2 : 0,
      ...(i === 12 ? { transFromPrev: { type: "dissolve" as const, len: 4 } } : {}),
    }));
    const chunks = planRenderChunks(syntheticPieces);
    expect(chunks.length).toBeLessThanOrEqual(3);
    // No chunk may start with a piece that has transFromPrev (transition boundary stays intact)
    for (const c of chunks) expect(c[0]!.transFromPrev).toBeUndefined();

    // Real 24-clip renderPreview
    const t: Timeline = {
      name: "24 Clips",
      fps: 30,
      width: 360,
      height: 640,
      sources: {
        ver_a: { versionId: "ver_a", name: "Take", fps: 30, tc: 0, dur: 90, w: 360, h: 640 },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    t.tracks.V1.items = Array.from({ length: 24 }, (_, i) => ({
      src: "ver_a",
      in: (i % 6) * 10,
      len: 5,
      rec: i * 5,
      link: `c${i}`,
    }));
    t.tracks.A1.items = t.tracks.V1.items.map(({ src, in: inn, len, rec, link }) => ({ src, in: inn, len, rec, link }));
    const out = path.join(dir, "ws13-24clips.mp4");
    await renderPreview(t, { ver_a: fixture }, out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(120);
    expect(await checkRender(out, { duration: previewSeconds(t), sound: true })).toEqual({ ok: true });
  }, 120_000);

  it("opacityFilters emits uppercase T (not lowercase t) in FFmpeg geq alpha expression", async () => {
    const { opacityFilters } = await import("./preview");
    const item = {
      src: "ver_a",
      in: 0,
      len: 30,
      rec: 0,
      keys: { opacity: [[0, 0.2, "linear"], [29, 0.9, "linear"]] as [number, number, "linear"][] },
    };
    const overlayGeq = opacityFilters(item, true, 0, 30, [0, 1]).find((f) => f.startsWith("geq="));
    expect(overlayGeq).toBeDefined();
    expect(overlayGeq).toContain("a='alpha(X,Y)*");
    expect(overlayGeq).toContain("T*30");
    expect(overlayGeq).not.toMatch(/[^A-Za-z]t[^A-Za-z]/);

    const v1Geq = opacityFilters(item, false, 0, 30, [0, 1]).find((f) => f.startsWith("geq="));
    expect(v1Geq).toBeDefined();
    expect(v1Geq).toContain("geq=r='r(X,Y)*");
    expect(v1Geq).toContain("T");
    expect(v1Geq).not.toMatch(/[^A-Za-z]t[^A-Za-z]/);
  });

  it("editLeaves never blocks while unblurred (marks asFilmed and queues blur in background) and marks blurred once rendered", async () => {
    const { editLeaves, facesOf } = await import("./preview");
    const db = libraryDb();
    db.exec(`
      INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at)
        VALUES ('lib_blur_gate', 'mem-a', 'BlurLib', 'local', '{"blurFaces":true}', 0);
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at, blur)
        VALUES ('ast_blur_gate', 'lib_blur_gate', 'video', 'Private Face', 'mem-a', 0, 'yes');
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at)
        VALUES ('ver_blur_gate', 'ast_blur_gate', 1, 'k_blur', 100, 'sha_blur', 'ready', 'mem-a', 0);
    `);
    const e = (await createEdit("mem-a", { name: "Blur Gate Test", sources: ["ver_blur_gate"] }))!;
    expect(editLeaves(e.id, "v1")).toEqual({ ok: true, mark: "asFilmed" });
    // the assistant is told which clip shows faces as filmed, and that its blurred copy is still to come
    const tlOf = { sources: { ver_blur_gate: { name: "Private Face" } } } as never;
    expect(facesOf(tlOf)).toMatchObject({ pictures: 1, asFilmed: [{ asset: "ast_blur_gate", name: "Private Face", waiting: true }] });
    // Once a blurred render exists for the clip, editLeaves marks the cut as blurred
    db.exec(`
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, blurred_of, state, created_by, created_at)
        VALUES ('ver_blur_done', 'ast_blur_gate', 2, 'k_blur_done', 100, 'sha_blur_done', 'sha_blur', 'ready', 'mem-a', 1);
    `);
    expect(editLeaves(e.id, "v1")).toEqual({ ok: true, mark: "blurred" });
    expect(facesOf(tlOf).asFilmed).toEqual([]);
  });

  it("runs deterministic analyzeAudioQc before fileInReview on direct renders (bypassing critiqueStep) and surfaces SFX_SPIKE/CLIPPING (REM-20)", async () => {
    const { AUDIO_QC_NOTE } = await import("./preview");
    const db = libraryDb();
    // Create a clean 8 s -16 LUFS voice clip + a loud 0.6 s SFX burst that triggers SFX_SPIKE
    const voiceFile = path.join(dir, "qc-voice.mp4");
    const spikeFile = path.join(dir, "qc-spike.wav");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=8:size=160x90:rate=25",
      "-f", "lavfi", "-i", "aevalsrc=sin(2*PI*440*t)|sin(2*PI*440*t):s=48000:d=8",
      "-af", "volume=-15.5dB",
      "-ac", "2", "-ar", "48000",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest",
      voiceFile,
    ]);
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "aevalsrc=sin(2*PI*1000*t)|sin(2*PI*1000*t):s=48000:d=0.6",
      "-af", "volume=-1.5dB",
      "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le",
      spikeFile,
    ]);
    db.exec(`
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_qc_v', 'lib_a', 'video', 'QC Voice', 'mem-a', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at)
        VALUES ('ver_qc_v', 'ast_qc_v', 1, 'libraries/lib_a/v/ver_qc_v/source', 1, 'sha-qcv', 'ready', 'mem-a', 0);
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_qc_s', 'lib_a', 'audio', 'QC Spike', 'mem-a', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at)
        VALUES ('ver_qc_s', 'ast_qc_s', 1, 'libraries/lib_a/v/ver_qc_s/source', 1, 'sha-qcs', 'ready', 'mem-a', 0);
    `);
    await blobs.put("libraries/lib_a/v/ver_qc_v/source", voiceFile);
    await blobs.put("libraries/lib_a/v/ver_qc_s/source", spikeFile);

    const e = (await createEdit("mem-a", { name: "Pre-file Audio QC", sources: ["ver_qc_v", "ver_qc_s"] }))!;
    const tl: Timeline = {
      name: "Pre-file Audio QC",
      fps: 25,
      width: 160,
      height: 90,
      sources: {
        ver_qc_v: { versionId: "ver_qc_v", name: "QC Voice", fps: 25, tc: 0, dur: 200, w: 160, h: 90 },
        ver_qc_s: { versionId: "ver_qc_s", name: "QC Spike", fps: 25, tc: 0, dur: 15, w: 0, h: 0, mediaKind: "audio" },
      },
      tracks: {
        ...emptyTracks(),
        V1: { name: "V1", items: [{ src: "ver_qc_v", in: 0, len: 200, rec: 0, link: "c1" }] },
        A1: { name: "A1", items: [{ src: "ver_qc_v", in: 0, len: 200, rec: 0, link: "c1" }] },
        A3: { name: "A3", items: [{ src: "ver_qc_s", in: 0, len: 15, rec: 100, gainDb: 0 }] },
      },
      markers: [],
    };
    // No `due` flag: simulates a direct /render or /cut bypassing critiqueStep
    await saveDraft(e.id, "v1", { timeline: tl, notes: [] });
    await previewStep({
      edit: e,
      variant: "v1",
      signal: new AbortController().signal,
      job: {
        id: 1,
        library_id: "lib_a",
        version_id: `${e.id}:v1`,
        kind: "preview",
        state: "running",
        actor: "mem-a",
        attempts: 1,
        run_after: 0,
        lease_until: null,
        error: null,
      },
    });

    const after = readDraft(e.id, "v1")!;
    // Direct non-due render auto-fixes SFX_SPIKE on A3, re-renders, and clears the issue before filing in Review
    expect(after.timeline.tracks.A3.items[0]!.gainDb!).toBeLessThan(0);
    expect(after.notes.some((n) => /Audio QC auto-fix/i.test(n))).toBe(true);
    expect(after.notes.some((n) => n.startsWith(AUDIO_QC_NOTE) && /SFX_SPIKE|CLIPPING/.test(n))).toBe(false);
    const rev = readStep(e.id, "review")?.v1;
    expect(rev).toBeDefined();

    // Seed an unfixed prior Audio QC failure, then simulate a subsequent render where audio QC is unchecked:
    // the prior failure must NOT be wiped or marked ok
    await saveDraft(e.id, "v1", {
      ...after,
      critique: { ok: false, fails: [{ n: 0, why: "Audio QC (CLIPPING): True peak +0.5 dBTP exceeds ceiling" }], round: 1 },
    });
    vi.mocked(audioQcMod.analyzeAudioQc).mockResolvedValueOnce({
      integratedLufs: null,
      truePeakDbtp: null,
      maxShortTermLufs: null,
      maxMomentaryLufs: null,
      lraLu: null,
      sampled: false,
      unchecked: true,
      error: "ebur128 timed out",
      issues: [],
    });
    await previewStep({
      edit: e,
      variant: "v1",
      signal: new AbortController().signal,
      job: {
        id: 2,
        library_id: "lib_a",
        version_id: `${e.id}:v1`,
        kind: "preview",
        state: "running",
        actor: "mem-a",
        attempts: 1,
        run_after: 0,
        lease_until: null,
        error: null,
      },
    });
    const afterUnchecked = readDraft(e.id, "v1")!;
    expect(afterUnchecked.notes.some((n) => n === `${AUDIO_QC_NOTE}unchecked (ebur128 timed out)`)).toBe(true);
    expect(afterUnchecked.critique?.ok).toBe(false);
    expect(afterUnchecked.critique?.fails.some((f) => f.n === 0 && /Audio QC \((SFX_SPIKE|CLIPPING)\)/.test(f.why))).toBe(true);
  }, 60_000);

  it("produces deterministic shotFilter output for frame: blur across repeated calls and respects pan/tilt", () => {
    const tl: Timeline = {
      name: "Blur Deterministic",
      fps: 30,
      width: 1080,
      height: 1920,
      sources: {
        land: { versionId: "land", name: "Landscape", fps: 30, tc: 0, dur: 90, w: 1920, h: 1080 },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    const centered = { src: "land", in: 0, len: 30, rec: 0, frame: "blur" as const };
    const f1 = shotFilter(tl, centered);
    const f2 = shotFilter(tl, centered);
    expect(f1).toBe(f2);
    expect(f1).toContain("overlay=x=0:y=");
    expect(f1).not.toContain("(W-w)/2");

    const shiftedDown = shotFilter(tl, { ...centered, pan: 50, tilt: -50 });
    const shiftedUp = shotFilter(tl, { ...centered, pan: 50, tilt: 50 });
    expect(shiftedDown).not.toBe(f1);
    const yCentered = Number(/overlay=x=\d+:y=(\d+)/.exec(f1)?.[1]);
    const yDown = Number(/overlay=x=\d+:y=(\d+)/.exec(shiftedDown)?.[1]);
    const yUp = Number(/overlay=x=\d+:y=(\d+)/.exec(shiftedUp)?.[1]);
    expect(Number.isFinite(yCentered)).toBe(true);
    expect(yDown).toBeGreaterThan(yCentered);
    expect(yUp).toBeLessThan(yCentered);
  });

  it("renders frame: blur with non-black blurred cover bars (including batched chunks) and frame: letterbox with 2.39:1 black bars", async () => {
    const brightLandscape = path.join(dir, "bright-landscape.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=#e09040:s=320x180:r=25:d=1.2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p",
      brightLandscape,
    ]);

    // 1. Portrait 180x320 timeline with TWO batched frame: "blur" clips -> unique split pad labels + non-black blurred top/bottom bars
    const blurTl: Timeline = {
      name: "Blur Frame Preview",
      fps: 25,
      width: 180,
      height: 320,
      sources: {
        land: { versionId: "land", name: "Landscape", fps: 25, tc: 0, dur: 30, w: 320, h: 180 },
      },
      tracks: {
        ...emptyTracks(),
        V1: {
          name: "V1",
          items: [
            { src: "land", in: 0, len: 10, rec: 0, frame: "blur" },
            { src: "land", in: 10, len: 10, rec: 10, frame: "blur" },
          ],
        },
      },
      markers: [],
    };
    const blurOut = path.join(dir, "blur-frame-out.mp4");
    await renderPreview(blurTl, { land: brightLandscape }, blurOut);
    const { w: bw, h: bh } = previewSize(blurTl);
    const blurGray = frame(blurOut, 2);
    // Top bar (rows 4..20, outside the centered 16:9 picture inside 9:16) must be visibly lit blurred cover, NOT black
    let topSum = 0;
    let topCount = 0;
    for (let y = 4; y < 20; y++) {
      for (let x = 0; x < bw; x++) {
        topSum += blurGray[y * bw + x]!;
        topCount++;
      }
    }
    expect(topSum / topCount).toBeGreaterThan(40);
    // Second clip in the same chunk also rendered cleanly
    expect(frame(blurOut, 14).length).toBe(bw * bh);

    // 2. Landscape 320x180 timeline with frame: "letterbox" -> black 2.39:1 top/bottom bars + bright center
    const lbTl: Timeline = {
      name: "Letterbox Frame Preview",
      fps: 25,
      width: 320,
      height: 180,
      sources: {
        land: { versionId: "land", name: "Landscape", fps: 25, tc: 0, dur: 30, w: 320, h: 180 },
      },
      tracks: {
        ...emptyTracks(),
        V1: {
          name: "V1",
          items: [{ src: "land", in: 0, len: 10, rec: 0, frame: "letterbox" }],
        },
      },
      markers: [],
    };
    const lbOut = path.join(dir, "letterbox-frame-out.mp4");
    await renderPreview(lbTl, { land: brightLandscape }, lbOut);
    const { w: lw, h: lh } = previewSize(lbTl);
    const lbGray = frame(lbOut, 2);
    let barSum = 0;
    let barCount = 0;
    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < lw; x++) {
        barSum += lbGray[y * lw + x]!;
        barCount++;
      }
    }
    let midSum = 0;
    let midCount = 0;
    for (let y = Math.floor(lh / 2) - 5; y < Math.floor(lh / 2) + 5; y++) {
      for (let x = 0; x < lw; x++) {
        midSum += lbGray[y * lw + x]!;
        midCount++;
      }
    }
    expect(barSum / barCount).toBeLessThan(25);
    expect(midSum / midCount).toBeGreaterThan(80);
  }, 45_000);

  it("re-queues sound step instead of filing raw un-enhanced audio when pre-file Audio QC attenuates a voiced edit", async () => {
    const edit = (await createEdit("mem-a", { name: "Voice Stems QC Fix", sources: ["ver_a"] }))!;
    const withVoice = { ...edit, voice: { fx: "nvidia" as const } };
    await saveEdit(withVoice);
    const tl = timeline();
    await saveDraft(withVoice.id, "v1", { timeline: tl, notes: [] });

    vi.mocked(audioQcMod.analyzeAudioQc).mockResolvedValueOnce({
      integratedLufs: -12,
      truePeakDbtp: 0.6,
      maxShortTermLufs: -10,
      maxMomentaryLufs: -9,
      lraLu: 4,
      sampled: false,
      issues: [{ code: "CLIPPING", detail: "True peak +0.6 dBTP exceeds -1.0 dBTP ceiling" }],
      unchecked: false,
    });

    await previewStep({
      edit: withVoice,
      variant: "v1",
      job: { id: 901, workspace_id: "mem-a", version_id: `${withVoice.id}:v1`, kind: "preview", actor: "mem-a" } as never,
      signal: new AbortController().signal,
    });

    // Draft timeline must have the attenuated A1 gain saved
    const afterDraft = readDraft(withVoice.id, "v1")!;
    expect(afterDraft.timeline.tracks.A1.items[0]?.gainDb).toBeLessThan(0);

    // Must NOT have filed raw un-enhanced audio into Review
    expect(readStep(withVoice.id, "review")).toBeNull();

    // Must have enqueued a sound job so enhanced voice stems rebuild with the new gain
    const soundJob = libraryDb()
      .prepare("SELECT kind, state FROM edit_jobs WHERE version_id = ? AND kind = 'sound' ORDER BY id DESC LIMIT 1")
      .get(`${withVoice.id}:v1`) as { kind: string; state: string } | undefined;
    expect(soundJob?.kind).toBe("sound");
    expect(soundJob?.state).toBe("queued");
    expect(afterDraft.audioQcRetried).toBe(true);
  }, 45_000);

  it("drives full tick() pipeline without premature file crash and caps sound re-queue to once under persistent CLIPPING", async () => {
    const edit = (await createEdit("mem-a", { name: "Voice Stems Full Tick", sources: ["ver_a"] }))!;
    const withVoice = { ...edit, brief: "add subtle background music" };
    await saveEdit(withVoice);
    await saveDraft(withVoice.id, "v1", { timeline: timeline(), notes: [] });

    const clippingQc = {
      integratedLufs: -12,
      truePeakDbtp: 0.6,
      maxShortTermLufs: -10,
      maxMomentaryLufs: -9,
      lraLu: 4,
      sampled: false,
      issues: [{ code: "CLIPPING" as const, detail: "True peak +0.6 dBTP exceeds -1.0 dBTP ceiling" }],
      unchecked: false,
    };
    // Both first and second preview renders report CLIPPING to verify one-shot audioQcRetried guard
    const qcCallsBefore = vi.mocked(audioQcMod.analyzeAudioQc).mock.calls.length;
    vi.mocked(audioQcMod.analyzeAudioQc).mockResolvedValueOnce(clippingQc).mockResolvedValueOnce(clippingQc);

    const d = libraryDb();
    let clock = 2 * 10 ** 13;
    enqueueJob(d, "mem-a", `${withVoice.id}:v1`, "preview", "mem-a", true, "edit_jobs");
    for (let i = 0; i < 400; i++) {
      const left = d.prepare("SELECT 1 FROM edit_jobs WHERE edit_id = ? AND state IN ('queued', 'running')").get(withVoice.id);
      if (!left) break;
      await tick((clock += 60_000));
      await new Promise((r) => setTimeout(r, 40));
    }

    // enqueueJob reuses the (version_id, kind) row for preview, so we see preview, sound, file all done,
    // and analyzeAudioQc ran exactly twice (initial preview -> sound -> retry preview -> file).
    const jobs = d
      .prepare("SELECT kind, state, error FROM edit_jobs WHERE edit_id = ? ORDER BY id")
      .all(withVoice.id) as Array<{ kind: string; state: string; error: string | null }>;
    expect(jobs).toEqual([
      { kind: "preview", state: "done", error: null },
      { kind: "sound", state: "done", error: null },
      { kind: "file", state: "done", error: null },
    ]);
    expect(vi.mocked(audioQcMod.analyzeAudioQc).mock.calls.length - qcCallsBefore).toBe(2);
    expect(readStep(withVoice.id, "review")?.v1?.assetId).toBeTruthy();
    expect(readDraft(withVoice.id, "v1")?.audioQcRetried).toBeUndefined();
  }, 60_000);

  it("fixAudioIssues CLIPPING falls back to A1 when non-voice clips are already clamped at -40 dB", async () => {
    const { fixAudioIssues } = await import("./critique");
    const tl = timeline();
    tl.tracks.A2 = {
      name: "Music",
      items: [{ src: "ver_a", in: 0, len: 30, rec: 0, gainDb: -40 }],
    };
    const fixed = fixAudioIssues(tl, {
      integratedLufs: -12,
      truePeakDbtp: 0.5,
      maxShortTermLufs: -10,
      maxMomentaryLufs: -9,
      lraLu: 4,
      sampled: false,
      issues: [{ code: "CLIPPING", detail: "True peak +0.5 dBTP exceeds -1.0 dBTP ceiling" }],
      unchecked: false,
    });
    expect(fixed.changed).toBe(true);
    expect(fixed.timeline.tracks.A2?.items[0]?.gainDb).toBe(-40);
    expect(fixed.timeline.tracks.A1.items[0]?.gainDb).toBeLessThan(0);
  });

  it("resumes fade_in and fade_out seamlessly mid-fade when a shot is split by a cutaway", async () => {
    const { fadeFilter } = await import("./preview");
    // Piece starting at frame k=15 of a 30-frame fade_in (50% through): shifts PTS by +0.5s around full 1.0s fade
    const midInV = fadeFilter({ len: 60, fade_in: 30 }, 15, 45, 30, false);
    expect(midInV).toEqual([
      "setpts=PTS-STARTPTS+0.500000/TB",
      "fade=t=in:st=0:d=1.000000",
      "setpts=PTS-STARTPTS,fps=30/1",
    ]);
    // Audio mid-fade-out: fade_out=30 on len=60 starts at clip frame 30 (1.0s); piece at k=45 (1.5s) is 50% through
    const midOutA = fadeFilter({ len: 60, fade_out: 30 }, 45, 15, 30, true);
    expect(midOutA).toEqual([
      "asetpts=PTS-STARTPTS+1.500000/TB",
      "afade=t=out:st=1.000000:d=1.000000",
      "asetpts=PTS-STARTPTS",
    ]);
    // Piece starting at clip start (k=0) preserves direct frame-based fade without extra setpts
    expect(fadeFilter({ len: 60, fade_in: 30 }, 0, 15, 30, false)).toEqual(["fade=t=in:s=0:n=30"]);
    // Head-padded piece (k < 0): fade_in starts at -k frames / -k/fps seconds, fade_out shifts right by -k, and fade_in=0 emits nothing
    expect(fadeFilter({ len: 60, fade_in: 15, fade_out: 15 }, -10, 70, 30, false)).toEqual([
      "fade=t=in:s=10:n=15",
      "fade=t=out:s=55:n=15",
    ]);
    expect(fadeFilter({ len: 60, fade_in: 15, fade_out: 15 }, -10, 70, 30, true)).toEqual([
      "afade=t=in:st=0.333333:d=0.500000",
      "afade=t=out:st=1.833333:d=0.500000",
    ]);
    expect(fadeFilter({ len: 60, fade_in: 0, fade_out: 15 }, -10, 70, 30, false)).toEqual(["fade=t=out:s=55:n=15"]);
    expect(fadeFilter({ len: 60, fade_in: 15 }, -20, 15, 30, false)).toEqual([]);

    // End-to-end render: white V1 clip with 20-frame fade_in (0..19) split by a 10-frame V2 cutaway at frames 0..9.
    // At frame 10 (50% into V1's fade_in), V1 must resume at ~50% brightness, NOT jump straight to full white!
    const white = path.join(dir, "mid-fade-white.mp4");
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=white:s=360x640:r=30:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", white]);
    const t: Timeline = {
      name: "Mid Fade Split",
      fps: 30,
      width: 360,
      height: 640,
      sources: {
        ver_w: { versionId: "ver_w", name: "White", fps: 30, tc: 0, dur: 60, w: 360, h: 640 },
        ver_b: { versionId: "ver_b", name: "Cover", fps: 30, tc: 0, dur: 90, w: 360, h: 640 },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    t.tracks.V1.items = [{ src: "ver_w", in: 0, len: 30, rec: 0, fade_in: 20 }];
    t.tracks.V2.items = [{ src: "ver_b", in: 0, len: 10, rec: 0 }];
    const out = path.join(dir, "mid-fade-split.mp4");
    await renderPreview(t, { ver_w: white, ver_b: blue }, out);
    const mean = (n: number) => {
      const b = frame(out, n);
      return b.reduce((x, y) => x + y, 0) / b.length;
    };
    const full = mean(25);
    // Frame 10 is 10/20 = 50% fade_in (~125); frame 15 is 15/20 = 75% (~180); frame 25 is 100% (~235)
    expect(mean(10)).toBeGreaterThan(105);
    expect(mean(10)).toBeLessThan(150);
    expect(mean(15)).toBeGreaterThan(mean(10) + 35);
    expect(full).toBeGreaterThan(mean(15) + 35);
  }, 60_000);

  it("omits duplicate inner fps before tpad in buildVisualChain for a mid-fade keyed clip", async () => {
    const { buildVisualChain, fadeFilter } = await import("./preview");
    const tl = timeline();
    const keyedItem = {
      src: "ver_a",
      in: 0,
      len: 60,
      rec: 0,
      fade_in: 30,
      keys: { zoom: [[0, 1, "linear"], [59, 1.3, "linear"]] as [number, number, "linear"][] },
    };

    // Default fadeFilter keeps trailing fps for callers without a downstream tpad+fps
    expect(fadeFilter(keyedItem, 15, 45, 30, false)).toEqual([
      "setpts=PTS-STARTPTS+0.500000/TB",
      "fade=t=in:st=0:d=1.000000",
      "setpts=PTS-STARTPTS,fps=30/1",
    ]);
    // With omitTrailingFps, fadeFilter omits the trailing fps
    const omitted = fadeFilter(keyedItem, 15, 45, 30, false, false, { omitTrailingFps: true });
    expect(omitted).toEqual([
      "setpts=PTS-STARTPTS+0.500000/TB",
      "fade=t=in:st=0:d=1.000000",
      "setpts=PTS-STARTPTS",
    ]);

    // buildVisualChain emits setpts=PTS-STARTPTS directly before tpad, with only the outer fps after tpad
    for (const fadeArgs of [omitted, fadeFilter(keyedItem, 15, 45, 30, false)]) {
      const chain = buildVisualChain("0:v", "out_v", tl, keyedItem, {
        prep: "setpts=PTS-STARTPTS",
        frames: 45,
        from: 0.5,
        speed: 1,
        clear: false,
        prefix: "k0",
        fadeArgs,
      });
      const overlayLine = chain[2]!;
      expect(overlayLine).toContain(",setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=1,fps=30/1,trim=end_frame=45");
      expect(overlayLine).not.toContain("fps=30/1,tpad=");
      expect(overlayLine.match(/fps=30\/1/g)).toHaveLength(1);
    }
  });
});



