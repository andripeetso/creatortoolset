import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";
import { BUILT_IN_BUNDLE, type Item, type Timeline } from "../../contracts/editor";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(scratch, "editor-look-"));
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

const { LOOK_MAX, lookAt, lookNotes, lookTimes, sheetsOf, spreadTimes, tileLabel, visibleAt } = await import("./look");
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
});

describe("tileLabel", () => {
  it("names the time, the track key and the clip at its clock, marking a card", () => {
    const tl = timeline();
    expect(tileLabel(tl, 1, visibleAt(tl, 1))).toBe("1.00 s · V1:0 · Interview at 0:21");
    expect(tileLabel(tl, 1.8, visibleAt(tl, 1.8))).toBe("1.80 s · V2:40 · Harbour at 0:04");
    expect(tileLabel(tl, 1.8, visibleAt(tl, 1.8))).not.toContain("card");
    expect(tileLabel(tl, 100 / 25, visibleAt(tl, 100 / 25))).toBe("4.00 s · V1:100 · Title card at 0:00 · card");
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

  it("discloses active transforms, colour grades, and plan overlays", () => {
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
    expect(res.notes).toEqual(["Raw source frames: active zoom/reframe/crop are not composited in quick look."]);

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
});
