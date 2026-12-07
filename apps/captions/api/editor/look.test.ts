import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";
import { BUILT_IN_BUNDLE, type Item, type Timeline } from "../../contracts/editor";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(scratch, "editor-look-"));
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

const { extractOverlayPng, framingFilter, itemNeedsFraming, LOOK_MAX, lookAt, lookNotes, lookTimes, sheetsOf, spreadTimes, tileLabel, verifiedCompositedMp4, visibleAt } = await import("./look");
const { previewFile, previewSigPath, renderPreview, timelineSignature } = await import("./preview");
const { editDir, saveDraft, saveEdit } = await import("./store");
const { writeServerWork } = await import("../work/server-work");
const { isStillFile } = await import("../work/tasks/review");

const item = (src: string, rec: number, len: number, inF = 0, extra: Partial<Item> = {}): Item =>
  ({ src, in: inF, len, rec, ...extra }) as Item;

/** A 25 fps timeline: a speaker on V1, cutaways on V2, a card (an edit's own file) on V1 */
function timeline(): Timeline {
  return {
    name: "t",
    fps: 25,
    width: 1920,
    height: 1080,
    sources: {
      clip: { name: "Interview", fps: 25, versionId: "clip", tc: 0, dur: 2000, w: 1920, h: 1080 },
      broll: { name: "Harbour", fps: 50, versionId: "broll", tc: 0, dur: 1000, w: 1920, h: 1080 },
      card: { name: "Title card", fps: 25, versionId: "card", tc: 0, dur: 250, w: 1920, h: 1080, file: "cards/a.mp4" },
    },
    tracks: {
      V1: { name: "V1", items: [item("clip", 0, 100, 500), item("card", 100, 50)] },
      V2: { name: "V2", items: [item("broll", 40, 30, 200)] },
      A1: { name: "A1", items: [] },
      A2: { name: "A2", items: [] },
      A3: { name: "A3", items: [] },
    },
    markers: [],
  } as unknown as Timeline;
}

describe("visibleAt", () => {
  it("shows the speaker where nothing is on V2", () => {
    const v = visibleAt(timeline(), 1);
    expect(v?.key).toBe("V1:0");
    expect(v?.src).toBe("clip");
    // 1 s in: source frame 500 + 25 = 525, at 25 fps
    expect(v?.inS).toBeCloseTo(21, 5);
  });

  it("shows a cutaway on V2 over the speaker it covers", () => {
    const v = visibleAt(timeline(), 40 / 25 + 0.2);
    expect(v?.key).toBe("V2:40");
    expect(v?.src).toBe("broll");
    // a 50 fps source: item.in 200 is 4 s in, plus 0.2 s into the cut
    expect(v?.inS).toBeCloseTo(4.2, 5);
  });

  it("returns to the speaker when the cutaway ends, and shows a card on V1 after the speaker", () => {
    const tl = timeline();
    expect(visibleAt(tl, 70 / 25)?.key).toBe("V1:0");
    expect(visibleAt(tl, 100 / 25)?.key).toBe("V1:100");
    expect(visibleAt(tl, 100 / 25)?.src).toBe("card");
  });

  it("is undefined where nothing plays", () => {
    expect(visibleAt(timeline(), 200)).toBeUndefined();
  });

  it("skips disabled items on V2 and V1", () => {
    const tl = timeline();
    tl.tracks.V2.items[0]!.enabled = false;
    // V2 cutaway is disabled -> falls through to V1 speaker
    expect(visibleAt(tl, 40 / 25 + 0.2)?.key).toBe("V1:0");

    // Disable V1 speaker too -> gap
    tl.tracks.V1.items[0]!.enabled = false;
    expect(visibleAt(tl, 1)).toBeUndefined();
    expect(visibleAt(tl, 40 / 25 + 0.2)).toBeUndefined();
    // Enabled card on V1 still plays
    expect(visibleAt(tl, 100 / 25)?.key).toBe("V1:100");
  });

  it("skips V2 when the V2 track is hidden", () => {
    const tl = timeline();
    tl.tracks.V2.hidden = true;
    expect(visibleAt(tl, 40 / 25 + 0.2)?.key).toBe("V1:0");
    expect(visibleAt(tl, 40 / 25 + 0.2)?.src).toBe("clip");
    // lookTimes also ignores hidden V2: only V1 speaker (0-4 s) and card (4-6 s) = 4 frames
    expect(lookTimes(tl)).toHaveLength(4);
  });

  it("skips audio-only V2 sources (w: 0, h: 0) so they do not occlude V1", () => {
    const tl = timeline();
    tl.sources.sfx = { name: "Swoosh", fps: 25, versionId: "sfx", tc: 0, dur: 100, w: 0, h: 0, mediaKind: "audio" };
    tl.tracks.V2.items = [item("sfx", 40, 30, 0)];
    expect(visibleAt(tl, 40 / 25 + 0.2)?.key).toBe("V1:0");
    expect(visibleAt(tl, 40 / 25 + 0.2)?.src).toBe("clip");
  });

  it("holds item.in without advancing when freeze is true", () => {
    const tl = timeline();
    tl.tracks.V1.items = [item("clip", 0, 100, 125, { freeze: true })];
    tl.tracks.V2.items = [];
    // 125 / 25 = 5.0 s at both t=0 and t=2.4 s
    expect(visibleAt(tl, 0)?.inS).toBeCloseTo(5, 5);
    expect(visibleAt(tl, 2.4)?.inS).toBeCloseTo(5, 5);
  });

  it("scales elapsed source time by item.speed and clamps to source bounds", () => {
    const tl = timeline();
    tl.sources.short = { name: "Short", fps: 25, versionId: "short", tc: 0, dur: 100, w: 1920, h: 1080 };
    tl.tracks.V2.items = [];
    // speed 2x starting at source frame 25 (1.0 s), source dur = 100 frames (last frame at 99/25 = 3.96 s)
    tl.tracks.V1.items = [item("short", 0, 100, 25, { speed: 2 })];
    // at t = 1.0 s: 1.0 + 1.0 * 2 = 3.0 s
    expect(visibleAt(tl, 1)?.inS).toBeCloseTo(3, 5);
    // at t = 2.0 s: 1.0 + 2.0 * 2 = 5.0 s -> clamped to (100 - 1) / 25 = 3.96 s
    expect(visibleAt(tl, 2)?.inS).toBeCloseTo(99 / 25, 5);

    // speed 0.5x starting at source frame 25 (1.0 s)
    tl.tracks.V1.items = [item("short", 0, 100, 25, { speed: 0.5 })];
    // at t = 2.0 s: 1.0 + 2.0 * 0.5 = 2.0 s
    expect(visibleAt(tl, 2)?.inS).toBeCloseTo(2, 5);
  });

  it("returns inS = 0 for still image sources", () => {
    const tl = timeline();
    tl.sources.still = { name: "Slide", fps: 25, versionId: "still", tc: 0, dur: 0, w: 1920, h: 1080, mediaKind: "image", file: "cards/slide.png" };
    tl.tracks.V1.items = [item("still", 0, 100, 0)];
    tl.tracks.V2.items = [];
    expect(visibleAt(tl, 2)?.inS).toBe(0);
  });

  it("walks past alpha overlays to the opaque clip underneath and records active overlays, or returns the overlay over a gap", () => {
    const tl = timeline();
    tl.sources.ov = { name: "Callout", fps: 25, versionId: "ov", tc: 0, dur: 100, w: 1920, h: 1080, file: "cards/v1/ov.webm", alpha: true };
    tl.tracks.V3 = { name: "Video 3", items: [item("ov", 20, 40, 0), item("ov", 160, 25, 0)] };
    // At frame 25 (1.0 s): V3 alpha sits over V1 speaker (V2 starts at 40)
    const overV1 = visibleAt(tl, 1);
    expect(overV1?.key).toBe("V1:0");
    expect(overV1?.src).toBe("clip");
    expect(overV1?.overlays).toEqual(["V3:20"]);
    // At frame 45 (1.8 s): V3 alpha sits over V2 opaque cutaway
    const overV2 = visibleAt(tl, 45 / 25);
    expect(overV2?.key).toBe("V2:40");
    expect(overV2?.src).toBe("broll");
    expect(overV2?.overlays).toEqual(["V3:20"]);
    // At frame 165 (6.6 s): V3 alpha sits over a gap (V1 ends at 150) -> returns overlay itself
    const overGap = visibleAt(tl, 165 / 25);
    expect(overGap?.key).toBe("V3:160");
    expect(overGap?.src).toBe("ov");
    expect(overGap?.overlays).toBeUndefined();
  });
});

describe("lookTimes and spreadTimes", () => {
  it("takes two frames of each shot the viewer sees, in order", () => {
    const tl = timeline();
    const times = lookTimes(tl);
    // shots: speaker 0-1.6 s, cutaway 1.6-2.8 s, speaker 2.8-4 s, card 4-6 s: two frames each
    expect(times).toHaveLength(8);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(times.every((t) => t >= 0)).toBe(true);
  });

  it("keeps each look time on its own frame at 30 fps and 24 fps", () => {
    for (const fps of [30, 24] as const) {
      const tl = { ...timeline(), fps } as unknown as Timeline;
      const times = lookTimes(tl);
      expect(times.length).toBeGreaterThan(0);
      for (const t of times) {
        expect(Math.abs(t * fps - Math.round(t * fps))).toBeLessThan(1e-9);
        expect(visibleAt(tl, t)).toBeDefined();
      }
    }
  });

  it("spreads a long list evenly to the cap and keeps the endpoints", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i);
    const picked = spreadTimes(xs, LOOK_MAX);
    expect(picked).toHaveLength(LOOK_MAX);
    expect(picked[0]).toBe(0);
    expect(picked.at(-1)).toBe(99);
  });

  it("leaves a short list as it is", () => {
    expect(spreadTimes([1, 2, 3], 24)).toEqual([1, 2, 3]);
  });

  it("does not merge underlying V1 cuts beneath a spanning transparent overlay", () => {
    const tl = timeline();
    tl.sources.ov = { name: "Callout", fps: 25, versionId: "ov", tc: 0, dur: 225, w: 1920, h: 1080, file: "cards/v1/ov.webm", alpha: true };
    tl.tracks.V1.items = [item("clip", 0, 75, 0), item("clip", 75, 75, 100), item("card", 150, 75, 0)];
    tl.tracks.V2.items = [];
    tl.tracks.V3 = { name: "Video 3", items: [item("ov", 0, 225, 0)] };
    const times = lookTimes(tl);
    // 3 underlying V1 shots (0..3 s, 3..6 s, 6..9 s) -> 2 frames each = 6 frames
    expect(times).toHaveLength(6);
    const keys = times.map((t) => visibleAt(tl, t)?.key);
    expect(keys).toEqual(["V1:0", "V1:0", "V1:75", "V1:75", "V1:150", "V1:150"]);
    expect(times.every((t) => visibleAt(tl, t)?.overlays?.[0] === "V3:0")).toBe(true);
  });

  it("densely samples long animated cards up to LOOK_MAX instead of only 2 frames per card", () => {
    const tl = timeline();
    tl.fps = 30;
    tl.sources.c1 = { name: "Card 1", fps: 30, versionId: "c1", tc: 0, dur: 450, w: 1080, h: 1920, file: "cards/v1/c1.webm" };
    tl.sources.c2 = { name: "Card 2", fps: 30, versionId: "c2", tc: 0, dur: 360, w: 1080, h: 1920, file: "cards/v1/c2.webm" };
    tl.sources.c3 = { name: "Card 3", fps: 30, versionId: "c3", tc: 0, dur: 270, w: 1080, h: 1920, file: "cards/v1/c3.webm" };
    tl.sources.c4 = { name: "Card 4", fps: 30, versionId: "c4", tc: 0, dur: 420, w: 1080, h: 1920, file: "cards/v1/c4.webm" };
    tl.tracks.V1.items = [];
    tl.tracks.V2.items = [item("c1", 0, 450, 0), item("c2", 450, 360, 0), item("c3", 810, 270, 0), item("c4", 1080, 420, 0)];
    const times = lookTimes(tl);
    expect(times.length).toBeGreaterThan(8);
    expect(times.length).toBeLessThanOrEqual(LOOK_MAX);
    // Catches both opening (~0.25s) and middle of Card 3 (27..36s)
    expect(times[0]!).toBeLessThan(0.5);
    expect(times.some((t) => t >= 30 && t <= 33)).toBe(true);
  });

  it("preserves short-shot coverage in mixed cuts when long cards share a capped frame budget", () => {
    const tl = timeline();
    tl.fps = 30;
    tl.sources.cam = { name: "Cam", fps: 30, versionId: "cam", tc: 0, dur: 1200, w: 1080, h: 1920 };
    tl.sources.c1 = { name: "Card 1", fps: 30, versionId: "c1", tc: 0, dur: 450, w: 1080, h: 1920, file: "cards/v1/c1.webm" };
    tl.sources.c2 = { name: "Card 2", fps: 30, versionId: "c2", tc: 0, dur: 450, w: 1080, h: 1920, file: "cards/v1/c2.webm" };
    // 10 short 2s shots (0..20s) followed by 2 long 15s animated cards (20..50s)
    tl.tracks.V1.items = Array.from({ length: 10 }, (_, i) => item("cam", i * 60, 60, i * 60));
    tl.tracks.V2.items = [item("c1", 600, 450, 0), item("c2", 1050, 450, 0)];

    const times = lookTimes(tl, 24);
    expect(times).toHaveLength(24);
    // Every short shot retains its 2 frames instead of being crowded out by dense sampling of the 15s cards
    const shortShotTimes = times.filter((t) => t < 20);
    expect(shortShotTimes).toHaveLength(20);
    expect(times.filter((t) => t >= 20 && t < 35)).toHaveLength(2);
    expect(times.filter((t) => t >= 35)).toHaveLength(2);
  });
});


describe("tileLabel", () => {
  it("names the time, the track key and the clip at its clock, marking a card", () => {
    const tl = timeline();
    expect(tileLabel(tl, 1, visibleAt(tl, 1))).toBe("1.00 s · V1:0 · Interview at 0:21");
    expect(tileLabel(tl, 1.8, visibleAt(tl, 1.8))).toBe("1.80 s · V2:40 · Harbour at 0:04");
    expect(tileLabel(tl, 1.8, visibleAt(tl, 1.8))).not.toContain("card");
    expect(tileLabel(tl, 100 / 25, visibleAt(tl, 100 / 25))).toBe("4.00 s · V1:100 · Title card at 0:00 · card");
  });

  it("notes active alpha overlays in the tile label", () => {
    const tl = timeline();
    tl.sources.ov = { name: "Callout", fps: 25, versionId: "ov", tc: 0, dur: 100, w: 1920, h: 1080, file: "cards/v1/ov.webm", alpha: true };
    tl.tracks.V3 = { name: "Video 3", items: [item("ov", 20, 40, 0)] };
    expect(tileLabel(tl, 1, visibleAt(tl, 1))).toBe("1.00 s · V1:0 · Interview at 0:21 + overlay V3:20");
  });

  it("says a gap where nothing plays", () => {
    expect(tileLabel(timeline(), 200, undefined)).toBe("200.00 s · gap");
  });
});

describe("lookNotes", () => {
  it("returns no notes when there are no active transforms, grades, or plan overlays", () => {
    const tl = timeline();
    expect(lookNotes(tl, tl.tracks.V1.items, { bundle: BUILT_IN_BUNDLE })).toEqual([]);
    // identity zoom/pan/tilt do not trigger false warnings
    expect(lookNotes(tl, [item("clip", 0, 100, 0, { zoom: 1, pan: 0, tilt: 0 })], { bundle: BUILT_IN_BUNDLE })).toEqual([]);
  });

  it("discloses active transforms, colour grades, plan overlays, and transparent overlays", () => {
    const tl = timeline();
    expect(lookNotes(tl, [item("clip", 0, 100, 0, { zoom: 1.25 })])).toEqual([
      "Raw source frames: active zoom/reframe/crop are not composited in quick look.",
    ]);
    expect(lookNotes(tl, [item("clip", 0, 100, 0, { crop: { x: 0.3 } })])[0]).toContain("zoom/reframe/crop");
    expect(lookNotes(tl, [item("clip", 0, 100, 0, { path: [{ t: 0, x: 0.5 }] })])[0]).toContain("zoom/reframe/crop");
    expect(lookNotes(tl, [item("clip", 0, 100, 0)], { bundle: { ...BUILT_IN_BUNDLE, grade: "warm-film" } })[0]).toContain("colour grade");
    const planned = { ...tl, plan: { kind: "recap", texts: [{ at: 0, dur: 2, text: "Hello" }] } };
    expect(lookNotes(planned, [item("clip", 0, 100, 0, { pan: 40 })])[0]).toContain("zoom/reframe/crop");
    expect(lookNotes(planned, [item("clip", 0, 100, 0, { pan: 40 })])[0]).toContain("plan text overlays");
    tl.sources.ov = { name: "Callout", fps: 25, versionId: "ov", tc: 0, dur: 100, w: 1920, h: 1080, file: "cards/v1/ov.webm", alpha: true };
    expect(lookNotes(tl, [item("clip", 0, 100, 0), item("ov", 20, 40, 0)])).toEqual([
      "Raw source frames: active transparent overlays are not composited in quick look.",
    ]);
    expect(lookNotes(tl, [item("clip", 0, 100, 0), item("ov", 20, 40, 0)], undefined, { uncompositedOverlays: false })).toEqual([]);
  });
});

describe("sheetsOf", () => {
  it("draws up to 24 tiles to a sheet, and labels them", async () => {
    const pic = createCanvas(320, 180);
    const g = pic.getContext("2d");
    g.fillStyle = "#3366aa";
    g.fillRect(0, 0, 320, 180);
    const jpg = await pic.encode("jpeg", 80);
    const cells = Array.from({ length: 25 }, (_, i) => ({ label: `${i} s · V1:0`, jpg, gap: i === 24 }));
    const sheets = await sheetsOf(cells);
    expect(sheets).toHaveLength(2);
    const first = await loadImage(Buffer.from(sheets[0]!, "base64"));
    // 4 across of 256 px, 6 down of 276 px (a 20 px label bar over each picture)
    expect([first.width, first.height]).toEqual([1024, 1656]);
    const second = await loadImage(Buffer.from(sheets[1]!, "base64"));
    expect([second.width, second.height]).toEqual([1024, 276]);
  });

  it("composites RGBA PNG overlays onto each tile box while keeping transparent areas showing the base frame", async () => {
    const base = createCanvas(320, 180);
    const bg = base.getContext("2d");
    bg.fillStyle = "#0044cc";
    bg.fillRect(0, 0, 320, 180);
    const jpg = await base.encode("jpeg", 95);

    const ov = createCanvas(320, 180);
    const og = ov.getContext("2d");
    og.fillStyle = "#ff0000";
    og.fillRect(100, 40, 120, 100);
    const overlayPng = await ov.encode("png");

    const sheets = await sheetsOf([{ label: "1.00 s · V1:0 + overlay V3:0", jpg, overlays: [overlayPng] }]);
    expect(sheets).toHaveLength(1);
    const img = await loadImage(Buffer.from(sheets[0]!, "base64"));
    const probe = createCanvas(img.width, img.height);
    const pg = probe.getContext("2d");
    pg.drawImage(img, 0, 0);
    const px = (x: number, y: number) => Array.from(pg.getImageData(x, y, 1, 1).data);
    // Tile 0 sits at x=0..256, label y=0..20, image box y=20..276 (16:9 letterboxed to height 144 centered vertically: y=76..220)
    const [cr, , cb] = px(12, 90); // top-left corner of image: base blue shows through transparent overlay
    expect(cb!).toBeGreaterThan(150);
    expect(cr!).toBeLessThan(60);
    const [mr, , mb] = px(128, 148); // center of image: opaque red overlay composited on top
    expect(mr!).toBeGreaterThan(180);
    expect(mb!).toBeLessThan(60);
  });

  it("preserves aspect ratios of a 16:9 base and 9:16 overlay fitted inside a 9:16 timeline frame", async () => {
    const base = createCanvas(320, 180);
    const bg = base.getContext("2d");
    bg.fillStyle = "#0044cc";
    bg.fillRect(0, 0, 320, 180);
    const jpg = await base.encode("jpeg", 95);

    // 9:16 overlay: opaque red top & bottom bands, transparent middle band so the 16:9 blue base shows through
    const ov = createCanvas(180, 320);
    const og = ov.getContext("2d");
    og.fillStyle = "#ff0000";
    og.fillRect(0, 0, 180, 80);
    og.fillRect(0, 240, 180, 80);
    const overlayPng = await ov.encode("png");

    const sheets = await sheetsOf(
      [{ label: "0.50 s · V1:0 + overlay V3:0", jpg, overlays: [overlayPng] }],
      { width: 1080, height: 1920 },
    );
    expect(sheets).toHaveLength(1);
    const img = await loadImage(Buffer.from(sheets[0]!, "base64"));
    const probe = createCanvas(img.width, img.height);
    const pg = probe.getContext("2d");
    pg.drawImage(img, 0, 0);
    const px = (x: number, y: number) => Array.from(pg.getImageData(x, y, 1, 1).data);
    // 9:16 frame fitted into 256×256 is 144×256 centered at x ∈ [56, 200], y ∈ [20, 276].
    // Outside the 9:16 frame box (left/right pillarboxes) must stay black — overlay is NOT stretched horizontally
    const [lr, lg, lb] = px(20, 40);
    expect(lr!).toBeLessThan(20);
    expect(lg!).toBeLessThan(20);
    expect(lb!).toBeLessThan(20);
    const [rr, rg, rb] = px(236, 250);
    expect(rr!).toBeLessThan(20);
    expect(rg!).toBeLessThan(20);
    expect(rb!).toBeLessThan(20);
    // Inside 9:16 frame box above the 16:9 letterboxed base: red 9:16 top band preserves full 9:16 height
    const [tr, tg, tb] = px(128, 45);
    expect(tr!).toBeGreaterThan(180);
    expect(tg!).toBeLessThan(50);
    expect(tb!).toBeLessThan(50);
    // Center of tile (inside 16:9 base and transparent overlay middle): blue base shows through
    const [cr, , cb] = px(128, 148);
    expect(cb!).toBeGreaterThan(150);
    expect(cr!).toBeLessThan(60);
  });
});

describe("still image detection & lookAt integration", () => {
  it("detects still image extensions and explicit still flag", () => {
    expect(isStillFile("/tmp/slide.png")).toBe(true);
    expect(isStillFile("/tmp/photo.JPG")).toBe(true);
    expect(isStillFile("/tmp/img.webp")).toBe(true);
    expect(isStillFile("/tmp/pic.heic")).toBe(true);
    expect(isStillFile("/tmp/blob", true)).toBe(true);
    expect(isStillFile("/tmp/video.mp4")).toBe(false);
  });

  it.skipIf(!hasFfmpeg)("extracts still image frames at non-zero timeline time, routes edit workspace, and returns transform notes", async () => {
    const editId = randomUUID();
    const projectId = "ws-look-test";
    // Restrict server video work to ONLY this edit's workspace to verify lookAt passes edit.projectId (not null)
    writeServerWork({ on: true, projectIds: [projectId] });

    const cardDir = path.join(editDir(editId), "cards");
    mkdirSync(cardDir, { recursive: true });
    const pngCanvas = createCanvas(320, 180);
    const ctx = pngCanvas.getContext("2d");
    ctx.fillStyle = "#e63946";
    ctx.fillRect(0, 0, 320, 180);
    writeFileSync(path.join(cardDir, "still.png"), await pngCanvas.encode("png"));

    await saveEdit({
      id: editId,
      workspaceId: "tester",
      projectId,
      createdBy: "tester",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      name: "Still look test",
      brief: "",
      script: "",
      versions: 1,
      targetS: 0,
      brollCollectionId: null,
      framing: { punch: 1 },
      flags: {},
      sources: [],
      bundle: BUILT_IN_BUNDLE,
    });

    const tl: Timeline = {
      name: "still-cut",
      fps: 25,
      width: 1920,
      height: 1080,
      sources: {
        still: { name: "Title Slide", fps: 25, versionId: "still", tc: 0, dur: 0, w: 320, h: 180, mediaKind: "image", file: "cards/still.png" },
      },
      tracks: {
        V1: { name: "V1", items: [item("still", 0, 100, 0, { zoom: 1.3 })] },
        V2: { name: "V2", items: [] },
        A1: { name: "A1", items: [] },
        A2: { name: "A2", items: [] },
        A3: { name: "A3", items: [] },
      },
      markers: [],
    };
    await saveDraft(editId, "v1", { timeline: tl, notes: [] });

    // Sample at t = 2.0 s (non-zero timeline time): must succeed without failing on `-ss 2`
    const res = await lookAt(editId, "v1", { actor: "tester", times: [2] });
    expect(res.note).toBeUndefined();
    expect(res.images).toHaveLength(1);
    expect(res.tiles).toHaveLength(1);
    expect(res.tiles[0]!.key).toBe("V1:0");
    expect(res.source).toBe("staged_framed");
    expect(res.notes).toBeUndefined();

    // Direct REVIEW_FRAME call on a .png with at: 5 and NO explicit still flag still succeeds via extension detection
    const { startTask, dropTask } = await import("../work/tasks");
    const { REVIEW_FRAME } = await import("../work/tasks/review");
    const out = path.join(cardDir, "direct-still.jpg");
    try {
      const r = await startTask(REVIEW_FRAME, "test:still-ext", "tester", projectId, {
        at: 5,
        width: 128,
        src: path.join(cardDir, "still.png"),
        out,
      });
      expect(r.state).toBe("done");
    } finally {
      dropTask(REVIEW_FRAME, "test:still-ext");
    }

    // Aborted signal short-circuits cleanly without extracting frames
    const ac = new AbortController();
    ac.abort();
    const aborted = await lookAt(editId, "v1", { actor: "tester", times: [2], signal: ac.signal });
    expect(aborted.tiles).toHaveLength(1);
    expect(aborted.note).toContain("1 of 1 frames not made");
  });

  it("dispatches Mac-local-only clips to REVIEW_FRAME with clipId/versionId/paths instead of dropping them", async () => {
    const { libraryDb } = await import("../library/db");
    const { pairDevice, setDeviceWork, touchDevice, listDevices } = await import("../lib/devices");
    const { claimTask } = await import("../work/tasks");
    const { WORK_V } = await import("../../contracts/work");
    const { REVIEW_FRAME } = await import("../work/tasks/review");

    writeServerWork({ on: false });
    const pc = pairDevice("macuser", "Studio Mac");
    setDeviceWork(pc.device.id, { v: WORK_V, steps: [], tasks: [REVIEW_FRAME] });
    touchDevice(pc.device.id);
    const liveDevice = listDevices((d) => d.id === pc.device.id)[0]!;

    const db = libraryDb();
    const libId = `lib_${randomUUID().slice(0, 8)}`;
    const assetId = `ast_${randomUUID().slice(0, 8)}`;
    const verId = `ver_${randomUUID().slice(0, 8)}`;
    const macPath = "/Users/macuser/Movies/mac-only.mov";
    db.prepare("INSERT INTO libraries (id, name, workspace_id, storage_kind, created_at) VALUES (?, 'Mac Lib', 'macuser', 'local', 1)").run(libId);
    db.prepare("INSERT INTO assets (id, library_id, title, kind, created_by, created_at) VALUES (?, ?, 'Mac Clip', 'video', 'macuser', 1)").run(assetId, libId);
    db.prepare(
      "INSERT INTO asset_versions (id, asset_id, n, source_key, mac_path, mac_device, bytes, sha256, state, created_by, created_at) VALUES (?, ?, 1, ?, ?, ?, 1024, 'abc', 'ready', 'macuser', 1)",
    ).run(verId, assetId, `mac:${verId}`, macPath, pc.device.id);

    const editId = randomUUID();
    await saveEdit({
      id: editId,
      workspaceId: "macuser",
      projectId: "ws-mac",
      createdBy: "macuser",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      name: "Mac look test",
      brief: "",
      script: "",
      versions: 1,
      targetS: 0,
      brollCollectionId: null,
      framing: { punch: 1 },
      flags: {},
      sources: [verId],
      bundle: BUILT_IN_BUNDLE,
    });
    const tl: Timeline = {
      name: "mac-cut",
      fps: 25,
      width: 1920,
      height: 1080,
      sources: {
        [verId]: { name: "Mac Clip", fps: 25, versionId: verId, tc: 0, dur: 500, w: 1920, h: 1080 },
      },
      tracks: {
        V1: { name: "V1", items: [item(verId, 0, 100, 25)] },
        V2: { name: "V2", items: [] },
        A1: { name: "A1", items: [] },
        A2: { name: "A2", items: [] },
        A3: { name: "A3", items: [] },
      },
      markers: [],
    };
    await saveDraft(editId, "v1", { timeline: tl, notes: [] });

    const ac = new AbortController();
    // Kick off lookAt in background, let it enqueue the REVIEW_FRAME task, then claim it on the paired Mac and inspect input
    const pending = lookAt(editId, "v1", { actor: "macuser", times: [1], signal: ac.signal });
    let claimed: ReturnType<typeof claimTask> = null;
    for (let i = 0; i < 40 && !claimed; i++) {
      await new Promise((r) => setTimeout(r, 25));
      claimed = claimTask(liveDevice);
    }
    ac.abort();
    const res = await pending;

    expect(claimed).not.toBeNull();
    expect(claimed!.task.kind).toBe(REVIEW_FRAME);
    expect(claimed!.localAllowed).toEqual({ src: macPath });
    expect(claimed!.input).toMatchObject({
      src: "",
      clipId: verId,
      versionId: verId,
      device: pc.device.id,
      paths: { src: macPath },
      at: 2,
    });
    // Mac-local clip was NOT rejected with "on a computer and was not uploaded"
    expect(res.note ?? "").not.toContain("was not uploaded");
  });

  it.skipIf(!hasFfmpeg)("composites WebM VP9+alpha overlays onto base frames in lookAt and clears the transparent-overlay warning", async () => {
    const { execFileSync } = await import("node:child_process");
    const editId = randomUUID();
    const projectId = "ws-alpha-look-test";
    writeServerWork({ on: true, projectIds: [projectId] });

    const cardDir = path.join(editDir(editId), "cards", "v1");
    mkdirSync(cardDir, { recursive: true });

    // Create a 1s blue base MP4 and a 1s VP9+alpha WebM overlay with an opaque red center box on transparent background
    const baseMp4 = path.join(cardDir, "base.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x0044cc:s=320x180:d=1:r=25", "-pix_fmt", "yuv420p", baseMp4]);

    const ovPng = path.join(cardDir, "ov-src.png");
    const ovCanvas = createCanvas(320, 180);
    const og = ovCanvas.getContext("2d");
    og.fillStyle = "#ff0000";
    og.fillRect(100, 40, 120, 100);
    writeFileSync(ovPng, await ovCanvas.encode("png"));

    const ovWebm = path.join(cardDir, "ov.webm");
    execFileSync("ffmpeg", [
      "-v", "error", "-y",
      "-loop", "1", "-i", ovPng,
      "-t", "1", "-r", "25",
      "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0",
      ovWebm,
    ]);

    await saveEdit({
      id: editId,
      workspaceId: "tester",
      projectId,
      createdBy: "tester",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      name: "Alpha look test",
      brief: "",
      script: "",
      versions: 1,
      targetS: 0,
      brollCollectionId: null,
      framing: { punch: 1 },
      flags: {},
      sources: [],
      bundle: BUILT_IN_BUNDLE,
    });

    const tl: Timeline = {
      name: "alpha-cut",
      fps: 25,
      width: 320,
      height: 180,
      sources: {
        base: { name: "Base", fps: 25, versionId: "base", tc: 0, dur: 25, w: 320, h: 180, file: "cards/v1/base.mp4" },
        ov: { name: "Overlay", fps: 25, versionId: "ov", tc: 0, dur: 25, w: 320, h: 180, file: "cards/v1/ov.webm", alpha: true },
      },
      tracks: {
        V1: { name: "V1", items: [item("base", 0, 25, 0)] },
        V2: { name: "V2", items: [] },
        V3: { name: "V3", items: [item("ov", 0, 25, 0)] },
        A1: { name: "A1", items: [] },
        A2: { name: "A2", items: [] },
        A3: { name: "A3", items: [] },
      },
      markers: [],
    };
    await saveDraft(editId, "v1", { timeline: tl, notes: [] });

    const res = await lookAt(editId, "v1", { actor: "tester", times: [0.5] });
    expect(res.note).toBeUndefined();
    expect(res.notes).toBeUndefined(); // transparent overlay WAS composited, so no raw-frame warning
    expect(res.tiles).toHaveLength(1);
    expect(res.tiles[0]!.label).toContain("+ overlay V3:0");
    expect(res.images).toHaveLength(1);

    // Inspect decoded sheet pixels: corner stays blue (V1 base), center turns red (V3 alpha overlay)
    const img = await loadImage(Buffer.from(res.images[0]!, "base64"));
    const probe = createCanvas(img.width, img.height);
    const pg = probe.getContext("2d");
    pg.drawImage(img, 0, 0);
    const px = (x: number, y: number) => Array.from(pg.getImageData(x, y, 1, 1).data);
    const [cr, , cb] = px(12, 90);
    expect(cb!).toBeGreaterThan(140);
    expect(cr!).toBeLessThan(70);
    const [mr, , mb] = px(128, 148);
    expect(mr!).toBeGreaterThan(170);
    expect(mb!).toBeLessThan(70);
  });

  it("extractOverlayPng fails fast without spawning ffmpeg when deadline has already expired", async () => {
    const start = Date.now();
    await expect(extractOverlayPng("/nonexistent/overlay.webm", 0, false, undefined, Date.now() - 1000)).rejects.toThrow("Timed out");
    expect(Date.now() - start).toBeLessThan(150);
  });

  it.skipIf(!hasFfmpeg)("reports transparent overlays in res.notes when base frame fails or an alpha overlay cannot be extracted locally", async () => {
    const editId = randomUUID();
    const projectId = "ws-alpha-fail-test";
    writeServerWork({ on: true, projectIds: [projectId] });

    const cardDir = path.join(editDir(editId), "cards", "v1");
    mkdirSync(cardDir, { recursive: true });
    const okPng = path.join(cardDir, "base.png");
    const c = createCanvas(320, 180);
    const g = c.getContext("2d");
    g.fillStyle = "#0044cc";
    g.fillRect(0, 0, 320, 180);
    writeFileSync(okPng, await c.encode("png"));

    await saveEdit({
      id: editId,
      workspaceId: "tester",
      projectId,
      createdBy: "tester",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      name: "Alpha fail look test",
      brief: "",
      script: "",
      versions: 1,
      targetS: 0,
      brollCollectionId: null,
      framing: { punch: 1 },
      flags: {},
      sources: [],
      bundle: BUILT_IN_BUNDLE,
    });

    // Case 1: base frame fails (missing file) while an active alpha overlay sits on V3
    const tlBaseFail: Timeline = {
      name: "base-fail",
      fps: 25,
      width: 320,
      height: 180,
      sources: {
        missingBase: { name: "Missing Base", fps: 25, versionId: "missingBase", tc: 0, dur: 25, w: 320, h: 180, file: "cards/v1/nope.mp4" },
        ov: { name: "Overlay", fps: 25, versionId: "ov", tc: 0, dur: 25, w: 320, h: 180, file: "cards/v1/base.png", alpha: true },
      },
      tracks: {
        V1: { name: "V1", items: [item("missingBase", 0, 25, 0)] },
        V2: { name: "V2", items: [] },
        V3: { name: "V3", items: [item("ov", 0, 25, 0)] },
        A1: { name: "A1", items: [] },
        A2: { name: "A2", items: [] },
        A3: { name: "A3", items: [] },
      },
      markers: [],
    };
    await saveDraft(editId, "v1", { timeline: tlBaseFail, notes: [] });
    const baseFailRes = await lookAt(editId, "v1", { actor: "tester", times: [0.5] });
    expect(baseFailRes.notes?.join(" ") ?? "").toContain("transparent overlays");

    // Case 2: base frame succeeds, but alpha overlay file cannot be extracted locally
    const tlOvFail: Timeline = {
      ...tlBaseFail,
      sources: {
        base: { name: "Base", fps: 25, versionId: "base", tc: 0, dur: 0, w: 320, h: 180, mediaKind: "image", file: "cards/v1/base.png" },
        missingOv: { name: "Missing Overlay", fps: 25, versionId: "missingOv", tc: 0, dur: 25, w: 320, h: 180, file: "cards/v1/missing.webm", alpha: true },
      },
      tracks: {
        ...tlBaseFail.tracks,
        V1: { name: "V1", items: [item("base", 0, 25, 0)] },
        V3: { name: "V3", items: [item("missingOv", 0, 25, 0)] },
      },
    };
    await saveDraft(editId, "v1", { timeline: tlOvFail, notes: [] });
    const ovFailRes = await lookAt(editId, "v1", { actor: "tester", times: [0.5] });
    expect(ovFailRes.notes?.join(" ") ?? "").toContain("transparent overlays");

    // Case 3: aborted signal on a tile with an alpha overlay
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await lookAt(editId, "v1", { actor: "tester", times: [0.5], signal: ac.signal });
    expect(abortedRes.notes?.join(" ") ?? "").toContain("transparent overlays");
  });
});

describe("timelineSignature + composited / staged_framed lookAt", () => {
  it("timelineSignature is deterministic (key-order invariant) and sensitive to framing, timing, source, grade, opacity, mute, and canvas", () => {
    const base = timeline();
    const sigBase = timelineSignature(base);
    expect(sigBase).toMatch(/^[a-f0-9]{64}$/);

    // Same timeline with reversed object key order -> identical digest
    const reordered: Timeline = {
      markers: [],
      tracks: {
        A3: base.tracks.A3,
        A2: base.tracks.A2,
        A1: base.tracks.A1,
        V2: base.tracks.V2,
        V1: {
          items: base.tracks.V1.items.map((it) => ({ rec: it.rec, len: it.len, in: it.in, src: it.src })),
          name: base.tracks.V1.name,
        },
      },
      sources: {
        card: base.sources.card,
        broll: base.sources.broll,
        clip: base.sources.clip,
      },
      height: base.height,
      width: base.width,
      fps: base.fps,
      name: base.name,
    } as unknown as Timeline;
    expect(timelineSignature(reordered)).toBe(sigBase);

    const mutate = (fn: (t: Timeline) => void) => {
      const clone = structuredClone(base);
      fn(clone);
      return timelineSignature(clone);
    };

    expect(mutate((t) => { t.width = 1080; })).not.toBe(sigBase);
    expect(mutate((t) => { t.height = 1920; })).not.toBe(sigBase);
    expect(mutate((t) => { t.fps = 30; })).not.toBe(sigBase);
    expect(mutate((t) => { t.tracks.V1.items[0]!.rec = 5; })).not.toBe(sigBase);
    expect(mutate((t) => { t.tracks.V1.items[0]!.in = 510; })).not.toBe(sigBase);
    expect(mutate((t) => { t.tracks.V1.items[0]!.len = 90; })).not.toBe(sigBase);
    expect(mutate((t) => { t.tracks.V1.items[0]!.src = "broll"; })).not.toBe(sigBase);
    expect(mutate((t) => { t.sources.clip!.rev = 2; })).not.toBe(sigBase);
    expect(mutate((t) => { t.tracks.V1.items[0]!.zoom = 1.25; })).not.toBe(sigBase);
    expect(mutate((t) => { t.tracks.V1.items[0]!.pan = 0.2; })).not.toBe(sigBase);
    expect(mutate((t) => { t.tracks.V1.items[0]!.tilt = -0.15; })).not.toBe(sigBase);
    type ExtendedItem = Omit<Item, "crop"> & { crop?: Item["crop"] | [number, number, number, number]; fit?: string; grade?: unknown; opacity?: number; mute?: boolean };
    const ext = (t: Timeline) => t.tracks.V1.items[0] as unknown as ExtendedItem;
    expect(mutate((t) => { ext(t).crop = [0.1, 0, 0, 0]; })).not.toBe(sigBase);
    expect(mutate((t) => { ext(t).fit = "contain"; })).not.toBe(sigBase);
    expect(mutate((t) => { ext(t).grade = { exposure: 0.4 }; })).not.toBe(sigBase);
    expect(mutate((t) => { ext(t).opacity = 0.7; })).not.toBe(sigBase);
    expect(mutate((t) => { ext(t).mute = true; })).not.toBe(sigBase);
    expect(mutate((t) => { t.tracks.V1.mute = true; })).not.toBe(sigBase);
  });

  it("framingFilter and itemNeedsFraming recognize zoom/pan/tilt/crop/fit transforms", () => {
    const tl = timeline();
    expect(itemNeedsFraming(item("clip", 0, 50))).toBe(false);
    expect(itemNeedsFraming(item("clip", 0, 50, 0, { zoom: 1.5 }))).toBe(true);
    expect(itemNeedsFraming(item("clip", 0, 50, 0, { pan: 0.25 }))).toBe(true);
    expect(itemNeedsFraming(item("clip", 0, 50, 0, { tilt: -0.2 }))).toBe(true);
    expect(itemNeedsFraming(item("clip", 0, 50, 0, { crop: [0.1, 0, 0.1, 0] } as unknown as Partial<Item>))).toBe(true);
    expect(itemNeedsFraming(item("clip", 0, 50, 0, { fit: "contain" } as unknown as Partial<Item>))).toBe(true);
    const vf = framingFilter(tl, item("clip", 0, 50, 0, { zoom: 2, pan: 0.5, tilt: -0.5 }), 0, { tile: 320 });
    expect(vf).toContain("scale=");
    expect(vf).toContain("crop=");
    expect(vf).toContain("pad=320:180:");
  });

  it.skipIf(!hasFfmpeg)(
    "renderPreview writes .sig, lookAt uses composited preview when .sig matches, rejects stale preview after mutation, and supports filed Review MP4",
    async () => {
      const editId = randomUUID();
      const projectId = "ws-composited-look";
      writeServerWork({ on: true, projectIds: [projectId] });

      // Create a solid blue source still
      const cardDir = path.join(editDir(editId), "cards");
      mkdirSync(cardDir, { recursive: true });
      const bluePng = path.join(cardDir, "blue.png");
      const c = createCanvas(320, 180);
      const g = c.getContext("2d");
      g.fillStyle = "#0033ff";
      g.fillRect(0, 0, 320, 180);
      writeFileSync(bluePng, await c.encode("png"));

      await saveEdit({
        id: editId,
        workspaceId: "tester",
        projectId,
        createdBy: "tester",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        name: "Composited look test",
        brief: "",
        script: "",
        versions: 1,
        targetS: 0,
        brollCollectionId: null,
        framing: { punch: 1 },
        flags: {},
        sources: [],
        bundle: BUILT_IN_BUNDLE,
      });

      const tl: Timeline = {
        name: "comp-cut",
        fps: 25,
        width: 320,
        height: 180,
        sources: {
          still: { name: "Blue Slide", fps: 25, versionId: "still", tc: 0, dur: 0, w: 320, h: 180, mediaKind: "image", file: "cards/blue.png" },
        },
        tracks: {
          V1: { name: "V1", items: [item("still", 0, 50, 0, { grade: { exposure: 0.2 } } as Partial<Item>)] },
          V2: { name: "V2", items: [] },
          A1: { name: "A1", items: [] },
          A2: { name: "A2", items: [] },
          A3: { name: "A3", items: [] },
        },
        markers: [],
      };
      await saveDraft(editId, "v1", { timeline: tl, notes: [] });

      // 1) renderPreview writes preview.mp4 AND matching preview.sig atomically
      const prevOut = previewFile(editId, "v1");
      const sigOut = previewSigPath(editId, "v1");
      mkdirSync(path.dirname(prevOut), { recursive: true });
      await renderPreview(tl, { still: bluePng }, prevOut);
      expect(existsSync(prevOut)).toBe(true);
      expect(existsSync(sigOut)).toBe(true);
      expect(readFileSync(sigOut, "utf8").trim()).toBe(timelineSignature(tl));
      expect(verifiedCompositedMp4(editId, "v1", tl)).toBe(prevOut);

      // Overwrite preview.mp4 with a distinctive solid-GREEN MP4 while keeping matching .sig
      // so we can prove lookAt extracted from the composited MP4 rather than the blue source still.
      const greenProc = spawnSync("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=#00ee00:s=320x180:d=2:r=25",
        "-pix_fmt", "yuv420p", "-c:v", "libx264", prevOut,
      ]);
      expect(greenProc.status).toBe(0);

      const sampleCenterRgb = async (jpegBase64: string) => {
        const img = await loadImage(Buffer.from(jpegBase64, "base64"));
        const sc = createCanvas(img.width, img.height);
        const sg = sc.getContext("2d");
        sg.drawImage(img, 0, 0);
        // Tile 0 sits at x=[0..256), y=[20..276); 16:9 frame box is 256x144 centered at y=76..220
        const px = sg.getImageData(128, 148, 1, 1).data;
        return { r: px[0]!, g: px[1]!, b: px[2]! };
      };

      // 2) Matching .sig -> lookAt reads composited preview.mp4 (GREEN), source: "composited", no raw-frame notes
      const compRes = await lookAt(editId, "v1", { actor: "tester", times: [0.5] });
      expect(compRes.source).toBe("composited");
      expect(compRes.notes).toBeUndefined();
      expect(compRes.images).toHaveLength(1);
      const greenPx = await sampleCenterRgb(compRes.images[0]!);
      expect(greenPx.g).toBeGreaterThan(170);
      expect(greenPx.b).toBeLessThan(80);

      // 3) Mutate draft.json with render: false (zoom changes -> .sig mismatch) -> NEVER reads stale green MP4
      const mutatedTl: Timeline = structuredClone(tl);
      mutatedTl.tracks.V1.items[0]!.zoom = 1.4;
      await saveDraft(editId, "v1", { timeline: mutatedTl, notes: [] });
      expect(verifiedCompositedMp4(editId, "v1", mutatedTl)).toBeNull();

      const staleFallback = await lookAt(editId, "v1", { actor: "tester", times: [0.5] });
      expect(staleFallback.source).toBe("staged_framed");
      const bluePx = await sampleCenterRgb(staleFallback.images[0]!);
      expect(bluePx.b).toBeGreaterThan(170);
      expect(bluePx.g).toBeLessThan(90);

      // 4) Missing .sig even with original timeline -> also refuses preview.mp4
      await saveDraft(editId, "v1", { timeline: tl, notes: [] });
      rmSync(sigOut, { force: true });
      expect(verifiedCompositedMp4(editId, "v1", tl)).toBeNull();

      // 5) Filed Review MP4 matching filedAs -> lookAt extracts from Review MP4 as source: "composited"
      const { saveFiled, saveStep } = await import("./store");
      const { sourcePath } = await import("../review");
      const filedAssetId = `rev_${randomUUID().slice(0, 8)}`;
      const filedVideo = sourcePath(filedAssetId, 1);
      mkdirSync(path.dirname(filedVideo), { recursive: true });
      const redProc = spawnSync("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=#ee0000:s=320x180:d=2:r=25",
        "-pix_fmt", "yuv420p", "-c:v", "libx264", "-f", "mp4", filedVideo,
      ]);
      expect(redProc.status).toBe(0);
      rmSync(prevOut, { force: true });
      await saveFiled(editId, filedAssetId, 1, { variant: "v1", timeline: tl });
      await saveStep(editId, "review", { v1: { assetId: filedAssetId, n: 1 } });

      expect(verifiedCompositedMp4(editId, "v1", tl)).toBe(filedVideo);
      const filedRes = await lookAt(editId, "v1", { actor: "tester", times: [0.5] });
      expect(filedRes.source).toBe("composited");
      expect(filedRes.notes).toBeUndefined();
      const redPx = await sampleCenterRgb(filedRes.images[0]!);
      expect(redPx.r).toBeGreaterThan(170);
      expect(redPx.b).toBeLessThan(80);
    },
    30_000,
  );

  it.skipIf(!hasFfmpeg)(
    "staged_framed applies zoom, pan, tilt, and 4-edge crop accurately to extracted frames",
    async () => {
      const editId = randomUUID();
      const projectId = "ws-framed-look";
      writeServerWork({ on: true, projectIds: [projectId] });

      // 4-quadrant image (320x180):
      // top-left: RED (#ff0000), top-right: GREEN (#00ff00)
      // bottom-left: BLUE (#0000ff), bottom-right: YELLOW (#ffff00)
      const cardDir = path.join(editDir(editId), "cards");
      mkdirSync(cardDir, { recursive: true });
      const quadPng = path.join(cardDir, "quad.png");
      const c = createCanvas(320, 180);
      const g = c.getContext("2d");
      g.fillStyle = "#ff0000";
      g.fillRect(0, 0, 160, 90);
      g.fillStyle = "#00ff00";
      g.fillRect(160, 0, 160, 90);
      g.fillStyle = "#0000ff";
      g.fillRect(0, 90, 160, 90);
      g.fillStyle = "#ffff00";
      g.fillRect(160, 90, 160, 90);
      writeFileSync(quadPng, await c.encode("png"));

      await saveEdit({
        id: editId,
        workspaceId: "tester",
        projectId,
        createdBy: "tester",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        name: "Framing look test",
        brief: "",
        script: "",
        versions: 1,
        targetS: 0,
        brollCollectionId: null,
        framing: { punch: 1 },
        flags: {},
        sources: [],
        bundle: BUILT_IN_BUNDLE,
      });

      const runWith = async (extra: Partial<Item>) => {
        const tl: Timeline = {
          name: "frame-cut",
          fps: 25,
          width: 320,
          height: 180,
          sources: {
            quad: { name: "Quad", fps: 25, versionId: "quad", tc: 0, dur: 0, w: 320, h: 180, mediaKind: "image", file: "cards/quad.png" },
          },
          tracks: {
            V1: { name: "V1", items: [item("quad", 0, 50, 0, extra)] },
            V2: { name: "V2", items: [] },
            A1: { name: "A1", items: [] },
            A2: { name: "A2", items: [] },
            A3: { name: "A3", items: [] },
          },
          markers: [],
        };
        await saveDraft(editId, "v1", { timeline: tl, notes: [] });
        const res = await lookAt(editId, "v1", { actor: "tester", times: [0.5] });
        expect(res.source).toBe("staged_framed");
        expect(res.notes).toBeUndefined();
        const img = await loadImage(Buffer.from(res.images[0]!, "base64"));
        const sc = createCanvas(img.width, img.height);
        const sg = sc.getContext("2d");
        sg.drawImage(img, 0, 0);
        // Tile 0 sits at x=[0..256), y=[20..276); 16:9 frame box is 256x144 centered at y=76..220
        const fw = 256;
        const fh = 144;
        const fy0 = 20 + (256 - fh) / 2;
        const pxAt = (fx: number, fy: number) => {
          const d = sg.getImageData(Math.floor(fw * fx), Math.floor(fy0 + fh * fy), 1, 1).data;
          return { r: d[0]!, g: d[1]!, b: d[2]! };
        };
        return { img, pxAt };
      };

      // zoom=2, pan=+160, tilt=-90 moves top-left RED quadrant into center of 320x180 canvas
      const topLeft = await runWith({ zoom: 2, pan: 160, tilt: -90 });
      const tlCenter = topLeft.pxAt(0.5, 0.5);
      expect(tlCenter.r).toBeGreaterThan(180);
      expect(tlCenter.g).toBeLessThan(70);
      expect(tlCenter.b).toBeLessThan(70);

      // zoom=2, pan=-160, tilt=+90 moves bottom-right YELLOW quadrant into center
      const botRight = await runWith({ zoom: 2, pan: -160, tilt: 90 });
      const brCenter = botRight.pxAt(0.5, 0.5);
      expect(brCenter.r).toBeGreaterThan(180);
      expect(brCenter.g).toBeGreaterThan(180);
      expect(brCenter.b).toBeLessThan(70);

      // 4-edge crop [left=0.5, top=0.5, right=0, bottom=0] masks out left & top halves (black), leaving bottom-right YELLOW intact
      const cropped = await runWith({ crop: [0.5, 0.5, 0, 0] } as unknown as Partial<Item>);
      const topLeftCropped = cropped.pxAt(0.25, 0.25);
      expect(topLeftCropped.r).toBeLessThan(30);
      expect(topLeftCropped.g).toBeLessThan(30);
      expect(topLeftCropped.b).toBeLessThan(30);
      const botRightKept = cropped.pxAt(0.75, 0.75);
      expect(botRightKept.r).toBeGreaterThan(180);
      expect(botRightKept.g).toBeGreaterThan(180);
      expect(botRightKept.b).toBeLessThan(70);
    },
    30_000,
  );

  it("invalidates verifiedCompositedMp4 when edit.bundle.grade, CDL grade, or voice mix stems change (REM-19)", async () => {
    const editId = randomUUID();
    const baseEdit = {
      id: editId,
      workspaceId: "tester",
      projectId: "ws-grade-cache",
      createdBy: "tester",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      name: "Grade cache invalidation test",
      brief: "",
      script: "",
      versions: 1,
      targetS: 0,
      brollCollectionId: null,
      framing: { punch: 1 },
      flags: {},
      sources: [],
      bundle: { ...BUILT_IN_BUNDLE, grade: "none" },
    };
    await saveEdit(baseEdit);

    const tl: Timeline = {
      name: "grade-cache",
      fps: 25,
      width: 320,
      height: 180,
      sources: { a: { versionId: "a", name: "A", fps: 25, tc: 0, dur: 250, w: 320, h: 180 } },
      tracks: {
        V1: { name: "V1", items: [item("a", 0, 50)] },
        V2: { name: "V2", items: [] },
        A1: { name: "A1", items: [] },
        A2: { name: "A2", items: [] },
        A3: { name: "A3", items: [] },
      },
      markers: [],
    };
    const prev = previewFile(editId, "v1");
    mkdirSync(path.dirname(prev), { recursive: true });
    writeFileSync(prev, "fake-mp4");
    writeFileSync(previewSigPath(editId, "v1"), `${timelineSignature(tl)}\n`);

    // Baseline: matches
    expect(verifiedCompositedMp4(editId, "v1", tl)).toBe(prev);

    // Changing edit.bundle.grade immediately invalidates verifiedCompositedMp4
    await saveEdit({ ...baseEdit, bundle: { ...BUILT_IN_BUNDLE, grade: "Warm Film" } });
    expect(verifiedCompositedMp4(editId, "v1", tl)).toBeNull();

    // Writing signature with bundleGrade + CDL restores hit; changing CDL invalidates it again
    const cdl1 = { slope: [1.1, 1, 0.9] as [number, number, number], offset: [0, 0, 0] as [number, number, number], power: [1, 1, 1] as [number, number, number], saturation: 1.05 };
    const cdl2 = { slope: [1.2, 1, 0.85] as [number, number, number], offset: [0, 0, 0] as [number, number, number], power: [1, 1, 1] as [number, number, number], saturation: 1.1 };
    writeFileSync(previewSigPath(editId, "v1"), `${timelineSignature(tl, { grade: cdl1, bundleGrade: "Warm Film" })}\n`);
    expect(verifiedCompositedMp4(editId, "v1", tl, { grade: cdl1, bundleGrade: "Warm Film" })).toBe(prev);
    expect(verifiedCompositedMp4(editId, "v1", tl, { grade: cdl2, bundleGrade: "Warm Film" })).toBeNull();

    // Changing voice mix stem signature also invalidates verifiedCompositedMp4
    writeFileSync(previewSigPath(editId, "v1"), `${timelineSignature(tl, { grade: cdl1, bundleGrade: "Warm Film", mix: { voice: "nvidia", key: "k1" } })}\n`);
    expect(verifiedCompositedMp4(editId, "v1", tl, { grade: cdl1, bundleGrade: "Warm Film", mix: { voice: "nvidia", key: "k1" } })).toBe(prev);
    expect(verifiedCompositedMp4(editId, "v1", tl, { grade: cdl1, bundleGrade: "Warm Film", mix: { voice: "elevenlabs", key: "k2" } })).toBeNull();
  });

  it.skipIf(!hasFfmpeg)(
    "keeps V1 visible underneath a 50% opacity or zoomed-out PiP V2 overlay in visibleAt and staged_framed lookAt (REM-19)",
    async () => {
      const editId = randomUUID();
      const projectId = "ws-pip-opacity-test";
      writeServerWork({ on: true, projectIds: [projectId] });

      const cardDir = path.join(editDir(editId), "cards");
      mkdirSync(cardDir, { recursive: true });
      const bgPng = path.join(cardDir, "bg-blue.png");
      const fgPng = path.join(cardDir, "fg-red.png");

      // Pure blue V1 background and pure red opaque V2 foreground (non-alpha)
      const bgC = createCanvas(320, 180);
      const bgG = bgC.getContext("2d");
      bgG.fillStyle = "#0000ff";
      bgG.fillRect(0, 0, 320, 180);
      writeFileSync(bgPng, bgC.toBuffer("image/png"));

      const fgC = createCanvas(320, 180);
      const fgG = fgC.getContext("2d");
      fgG.fillStyle = "#ff0000";
      fgG.fillRect(0, 0, 320, 180);
      writeFileSync(fgPng, fgC.toBuffer("image/png"));

      await saveEdit({
        id: editId,
        workspaceId: "tester",
        projectId,
        createdBy: "tester",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        name: "PiP and Opacity look test",
        brief: "",
        script: "",
        versions: 1,
        targetS: 0,
        brollCollectionId: null,
        framing: { punch: 1 },
        flags: {},
        sources: [],
        bundle: BUILT_IN_BUNDLE,
      });

      const makeTl = (v2Extra: Partial<Item>): Timeline => ({
        name: "pip-opacity",
        fps: 25,
        width: 320,
        height: 180,
        sources: {
          bg: { name: "BG", fps: 25, versionId: "bg", tc: 0, dur: 0, w: 320, h: 180, mediaKind: "image", file: "cards/bg-blue.png" },
          fg: { name: "FG", fps: 25, versionId: "fg", tc: 0, dur: 0, w: 320, h: 180, mediaKind: "image", file: "cards/fg-red.png" },
        },
        tracks: {
          V1: { name: "V1", items: [item("bg", 0, 50)] },
          V2: { name: "V2", items: [item("fg", 0, 50, 0, v2Extra)] },
          A1: { name: "A1", items: [] },
          A2: { name: "A2", items: [] },
          A3: { name: "A3", items: [] },
        },
        markers: [],
      });

      // 1. 50% opacity V2 must NOT hide V1
      const semiTl = makeTl({ opacity: 0.5 } as Partial<Item>);
      expect(visibleAt(semiTl, 0.5)).toMatchObject({ key: "V1:0", overlays: ["V2:0"] });
      await saveDraft(editId, "v1", { timeline: semiTl, notes: [] });
      const semiRes = await lookAt(editId, "v1", { actor: "tester", times: [0.5] });
      expect(semiRes.source).toBe("staged_framed");
      const semiImg = await loadImage(Buffer.from(semiRes.images[0]!, "base64"));
      const sc1 = createCanvas(semiImg.width, semiImg.height);
      const sg1 = sc1.getContext("2d");
      sg1.drawImage(semiImg, 0, 0);
      const midPx = sg1.getImageData(128, 20 + 128, 1, 1).data;
      // Red blended at 50% over Blue -> purple (both R and B present > 80)
      expect(midPx[0]!).toBeGreaterThan(80);
      expect(midPx[2]!).toBeGreaterThan(80);

      // 2. Zoomed-out PiP (zoom: 0.4) V2 must NOT hide V1 around edges
      const pipTl = makeTl({ zoom: 0.4 });
      expect(visibleAt(pipTl, 0.5)).toMatchObject({ key: "V1:0", overlays: ["V2:0"] });
      await saveDraft(editId, "v1", { timeline: pipTl, notes: [] });
      const pipRes = await lookAt(editId, "v1", { actor: "tester", times: [0.5] });
      expect(pipRes.source).toBe("staged_framed");
      const pipImg = await loadImage(Buffer.from(pipRes.images[0]!, "base64"));
      const sc2 = createCanvas(pipImg.width, pipImg.height);
      const sg2 = sc2.getContext("2d");
      sg2.drawImage(pipImg, 0, 0);
      // Corner of frame box (x=10, y=90) shows V1 blue; center (x=128, y=148) shows V2 red PiP
      const cornerPx = sg2.getImageData(10, 90, 1, 1).data;
      const centerPx = sg2.getImageData(128, 20 + 128, 1, 1).data;
      expect(cornerPx[2]!).toBeGreaterThan(180);
      expect(cornerPx[0]!).toBeLessThan(60);
      expect(centerPx[0]!).toBeGreaterThan(180);
      expect(centerPx[2]!).toBeLessThan(60);

      // 3. Alpha source with keyframed keys.opacity (and no static opacity) still routes through framingFilter
      const keyOpacityTl: Timeline = {
        ...makeTl({ keys: { opacity: [[0, 0.5], [2, 0.5]] } } as Partial<Item>),
        sources: {
          bg: { name: "BG", fps: 25, versionId: "bg", tc: 0, dur: 0, w: 320, h: 180, mediaKind: "image", file: "cards/bg-blue.png" },
          fg: { name: "FG", fps: 25, versionId: "fg", tc: 0, dur: 0, w: 320, h: 180, mediaKind: "image", alpha: true, file: "cards/fg-red.png" },
        },
      };
      await saveDraft(editId, "v1", { timeline: keyOpacityTl, notes: [] });
      const keyRes = await lookAt(editId, "v1", { actor: "tester", times: [0.5] });
      expect(keyRes.source).toBe("staged_framed");
      const keyImg = await loadImage(Buffer.from(keyRes.images[0]!, "base64"));
      const sc3 = createCanvas(keyImg.width, keyImg.height);
      const sg3 = sc3.getContext("2d");
      sg3.drawImage(keyImg, 0, 0);
      const keyPx = sg3.getImageData(128, 20 + 128, 1, 1).data;
      // Red blended at keyframed 50% over Blue -> purple (both R and B present > 80)
      expect(keyPx[0]!).toBeGreaterThan(80);
      expect(keyPx[2]!).toBeGreaterThan(80);
    },
    30_000,
  );
});

