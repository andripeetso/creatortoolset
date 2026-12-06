import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FootageIndex, IndexSource } from "../../contracts/edit-plan";
import { defaultPolicyFor, type Timeline } from "../../contracts/editor";
import { ffmpegCommand } from "../ffmpeg-runtime";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-junk-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-junk-test-secret";

const { focusOf, frameClassify, frameJunk, hudOf, isJunk, isScreenUi, isStaticUiShot, junkOf, looks, readPicture, shotsOf } = await import("./index");
const { junkAt, lastLook, placeShots, repairPlan, shotPool } = await import("./plan");
const { shotFilter } = await import("./preview");
const { blobs, libraryDb } = await import("../library/db");

/**
 * Real junk (dark blackouts, flat/lens-cap frames, explicit AI junk) never becomes a shot, while screen recordings,
 * white documents, UI panels, and static slides/maps are classified neutrally (`screen_ui` / `static_shot`) rather
 * than discarded as junk — only excluded by high-motion montage policies (`montage_music` / `full_cover`).
 * Clips are drawn here, frame by frame, as grey video.
 */
const W = 320;
const H = 144;
const N = 250; // 10 s at 25 fps
const at = (f: string) => path.join(dir, f);
const signal = new AbortController().signal;

function video(file: string, frame: (i: number, px: Uint8Array) => void) {
  const buf = Buffer.alloc(W * H * N);
  for (let i = 0; i < N; i++) frame(i, buf.subarray(i * W * H, (i + 1) * W * H));
  execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${W}x${H}`, "-r", "25", "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", file], { input: buf });
}

const land = (x: number, y: number) => 110 + 12 * Math.sin(x / 23) + 10 * Math.sin(y / 17 + x / 41) + 14 * Math.sin(x / 3.1) * Math.sin(y / 2.7);
/** a camera over scrolling land, a hero fighting on the left for 5 s and then on the right, the game's skill buttons
 * still in the bottom-right corner; `panel`: the lower part of the frame a still panel of buttons too */
const world = (panel = false, dim = 1) => (i: number, px: Uint8Array) => {
  const hero = (i < N / 2 ? 80 : 210) + Math.round(12 * Math.sin(i / 2));
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let v = land(x + i / 4, y);
      // the hero and the sparks of the fight: stripes that never sit still
      if (x >= hero && x < hero + 30 && y >= 40 && y < 100) v = ((y + x + 5 * i) >> 2) % 2 ? 250 : 5;
      if ((x >= 280 && y >= 112) || (panel && y >= 55)) v = Math.floor((x + y) / 3) % 2 ? 250 : 10;
      px[y * W + x] = Math.max(0, Math.min(255, Math.round(v * dim)));
    }
};

const sources: Record<string, IndexSource> = {};
async function index(name: string) {
  const read = await readPicture(at(`${name}.mp4`), 25, signal);
  const src: IndexSource = { id: name, title: name, dur: N / 25, fps: 25, w: W, h: H, speech: false, shots: shotsOf(read, N / 25), hud: hudOf(read) };
  sources[name] = src;
  return src;
}

beforeAll(async () => {
  video(at("world.mp4"), world());
  video(at("dark.mp4"), world(false, 0.1));
  video(at("hud.mp4"), world(true));
  // a map: parchment with roads and names on it, held still
  video(at("map.mp4"), (_i, px) => {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) px[y * W + x] = (y % 12 === 3 && x % 40 < 28) || Math.abs(y - x / 3 - 20) < 1 ? 60 : Math.round(190 + 6 * Math.sin(x / 9) * Math.sin(y / 7));
  });
  for (const k of ["world", "dark", "hud", "map"]) await index(k);
}, 120_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("junk vs neutral screen_ui / static_shot classification", () => {
  it("flags dark blackouts as junk, classifies a still map neutrally (static_shot) instead of junk, and keeps world footage clean", async () => {
    expect(sources.dark!.shots.every((x) => x.junk === "dark")).toBe(true);
    expect(sources.map!.shots.every((x) => !x.junk)).toBe(true);
    expect(sources.map!.shots.every((x) => isStaticUiShot(x))).toBe(true);
    expect(sources.world!.shots.some((x) => x.junk)).toBe(false);
    expect(shotPool(sources.dark!, 8)).toEqual([]);
    // By default (e.g., screen demo / documentary / slides), static shots stay in the pool
    expect(shotPool(sources.map!, 8).length).toBeGreaterThan(0);
    // High-motion montage policies exclude static/UI shots cleanly
    expect(shotPool(sources.map!, 8, "", { format: "montage_music", brollPolicy: "full_cover" })).toEqual([]);
    expect(shotPool(sources.world!, 8).length).toBeGreaterThan(0);
    expect(await frameJunk(at("dark.mp4"), 5, sources.dark!, [9, 16], { x: 0.5, y: 0.5 })).toBe("dark");
    expect(await frameJunk(at("world.mp4"), 5, sources.world!, [9, 16], { x: 0.5, y: 0.5 })).toBe("");
  });

  it("classifies flat UI panels as screen_ui (not junk), keeps cartoons untagged, and honors explicit AI junk marks", () => {
    const page = new Float32Array(64 * 36).fill(60);
    for (let x = 4; x < 40; x++) page[4 * 64 + x] = 200;
    for (let y = 20; y < 36; y++) for (let x = 30; x < 64; x++) page[y * 64 + x] = (x * 37 + y * 91) % 255;
    const greyNavyLook = looks(page, 64, 36, new Float32Array(64 * 36).fill(10));
    const cartoonLook = looks(page, 64, 36, new Float32Array(64 * 36).fill(80));
    expect(junkOf(greyNavyLook)).toBe(""); // grey-navy UI panels are NOT junk
    expect(isScreenUi(greyNavyLook)).toBe(true); // classified neutrally as screen_ui
    expect(junkOf(cartoonLook)).toBe("");
    expect(isScreenUi(cartoonLook)).toBe(false); // a cartoon's flat colours
    expect(isJunk({ desc: "junk: map of the world" })).toBe(true);
    expect(isJunk({ desc: "a knight fights two skeletons" })).toBe(false);
    // Legacy cached "ui" / "still" junk labels are never discarded as junk
    expect(isJunk({ junk: "ui" })).toBe(false);
    expect(isJunk({ junk: "still" })).toBe(false);
    expect(isJunk({ junk: "dark" })).toBe(true);
    expect(isJunk({ junk: "flat" })).toBe(true);
  });

  it("moves a planned shot off dark junk, keeps static/UI shots by default, and excludes them under montage_music policy", () => {
    // Dark blackout is always moved to action
    const darkIdx: FootageIndex = { sources: [sources.dark!, sources.world!] };
    const darkRes = repairPlan(
      { kind: "hard edit", lead: "sources", shots: [{ at: 0, dur: 1.5, src: { source: "S1", inS: 3 } }] },
      { index: darkIdx, targetS: 0, size: { w: 1080, h: 1920, fps: 25 }, fixedSize: true, gen: [], brief: "" },
    );
    expect(junkAt(sources.dark!, 3, 1.5)).toBe(true);
    expect(darkRes.plan.shots[0]!.src).toMatchObject({ source: "world" });

    // Static/UI map is preserved in default / screen_demo mode
    const mapIdx: FootageIndex = { sources: [sources.map!, sources.world!] };
    expect(junkAt(sources.map!, 3, 1.5)).toBe(false);
    const keepRes = repairPlan(
      { kind: "screen demo", lead: "sources", shots: [{ at: 0, dur: 1.5, src: { source: "S1", inS: 3 } }] },
      { index: mapIdx, targetS: 0, size: { w: 1080, h: 1920, fps: 25 }, fixedSize: true, gen: [], brief: "" },
    );
    expect(keepRes.plan.shots[0]!.src).toMatchObject({ source: "map" });

    // Under montage_music / full_cover policy, static/UI map is moved off to action
    const montagePolicy = defaultPolicyFor("montage_music");
    expect(junkAt(sources.map!, 3, 1.5, montagePolicy)).toBe(true);
    const montageRes = repairPlan(
      { kind: "hard edit", lead: "sources", shots: [{ at: 0, dur: 1.5, src: { source: "S1", inS: 3 } }] },
      { index: mapIdx, targetS: 0, size: { w: 1080, h: 1920, fps: 25 }, fixedSize: true, gen: [], brief: "", policy: montagePolicy },
    );
    expect(montageRes.plan.shots[0]!.src).toMatchObject({ source: "world" });
    expect(montageRes.notes.join(" ")).toMatch(/map, a menu, a loading screen or a dark stretch/);
  });

  it("never discards sunlit rooms or white document/screen recordings as junk, while tagging documents neutrally as screen_ui", async () => {
    const still = (file: string, fill: (x: number, y: number) => number) => {
      const buf = Buffer.alloc(W * H * 5);
      for (let i = 0; i < 5; i++) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) buf[i * W * H + y * W + x] = Math.max(0, Math.min(255, Math.round(fill(x, y))));
      execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${W}x${H}`, "-r", "25", "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", file], { input: buf });
    };
    // ~30% bright white sunlit wall + textured room below
    still(at("sunlit.mp4"), (x, y) => (y < 44 ? 232 : land(x, y) + ((x + y) % 5) * 18));
    // dense dark text lines on a pure white page (~75% pure white): screen recording / document
    still(at("doc.mp4"), (x, y) => (y % 6 === 2 && x > 20 && x < W - 20 ? 30 : 250));
    expect(await frameJunk(at("sunlit.mp4"), 0.1, { w: W, h: H }, null)).toBe("");
    expect(await frameJunk(at("doc.mp4"), 0.1, { w: W, h: H }, null)).toBe("");
    const docClass = await frameClassify(at("doc.mp4"), 0.1, { w: W, h: H }, null);
    expect(docClass.junk).toBe("");
    expect(docClass.tags).toContain("screen_ui");
  });

  it("lastLook skips flawed stretches in the same source and never jumps to an unrelated clip when none are clean", async () => {
    // 10 s clip: 0-2 s dark (triggers lastLook), 2-10 s bright world
    const drawBright = world();
    const drawDark = world(false, 0.1);
    video(at("mixed.mp4"), (i, px) => (i < 50 ? drawDark(i, px) : drawBright(i, px)));
    const db = libraryDb();
    db.exec("INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_j', 'j', 'J', 'local', 0)");
    for (const [id, file] of [["ver_mixed", at("mixed.mp4")], ["ver_other", at("world.mp4")]] as const) {
      db.prepare("INSERT OR IGNORE INTO assets (id, library_id, kind, title, created_by, created_at) VALUES (?, 'lib_j', 'video', ?, 'j', 0)").run(`a_${id}`, id);
      const key = `libraries/lib_j/v/${id}/source`;
      db.prepare("INSERT OR IGNORE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES (?, ?, 1, ?, 1, ?, 'ready', 'j', 0)").run(id, `a_${id}`, key, `sha-${id}`);
      const copy = `${file}.blob`;
      execFileSync("cp", [file, copy]);
      await blobs.put(key, copy);
    }
    const otherSrc: IndexSource = { id: "ver_other", title: "Other", dur: 10, fps: 25, w: W, h: H, speech: false, sound: true, shots: [{ a: 0, b: 10, motion: 0.5, action: 4, clear: true }] };
    // 2-6 s is shaky; 6-10 s is clean -> lastLook must skip shaky 2-6 s and pick clean 6-10 s in the same source
    const mixedWithClean: IndexSource = {
      id: "ver_mixed",
      title: "Mixed",
      dur: 10,
      fps: 25,
      w: W,
      h: H,
      speech: false,
      sound: true,
      shots: [
        { a: 0, b: 2, motion: 0.1, action: 1, clear: false },
        { a: 2, b: 6, motion: 0.5, action: 3, clear: true, flaws: ["shaky"] },
        { a: 6, b: 10, motion: 0.5, action: 3, clear: true },
      ],
    };
    const plan1 = { kind: "story", w: W, h: H, fps: 25, lead: { type: "sources" as const }, shots: [{ at: 0, dur: 2, src: { source: "ver_mixed", inS: 0 }, frame: "fit" as const }] };
    const moved1 = await lastLook(plan1, { sources: [mixedWithClean, otherSrc] }, signal);
    expect(moved1).toBe(1);
    expect(plan1.shots[0]!.src).toEqual({ source: "ver_mixed", inS: 6 });

    // when all other stretches of ver_mixed are flawed, lastLook keeps the planned shot rather than jumping to ver_other
    const mixedAllFlawed: IndexSource = {
      ...mixedWithClean,
      shots: [
        { a: 0, b: 2, motion: 0.1, action: 1, clear: false },
        { a: 2, b: 6, motion: 0.5, action: 3, clear: true, flaws: ["shaky"] },
        { a: 6, b: 10, motion: 0.5, action: 3, clear: true, flaws: ["blurry"] },
      ],
    };
    const plan2 = { kind: "story", w: W, h: H, fps: 25, lead: { type: "sources" as const }, shots: [{ at: 0, dur: 2, src: { source: "ver_mixed", inS: 0 }, frame: "fit" as const }] };
    const moved2 = await lastLook(plan2, { sources: [mixedAllFlawed, otherSrc] }, signal);
    expect(moved2).toBe(0);
    expect(plan2.shots[0]!.src).toEqual({ source: "ver_mixed", inS: 0 });
  });
});

describe("the crop follows the action, off the HUD", () => {
  it("tracks the hero across a wide picture", () => {
    const early = focusOf(sources.world!, 1, 4, 9, 16);
    const late = focusOf(sources.world!, 6.5, 9.5, 9, 16);
    expect(early.x).toBeLessThan(0.4);
    expect(late.x).toBeGreaterThan(0.6);
    expect(early.ok && late.ok).toBe(true);
    // at the very edge of a picture this wide (a phone's skill buttons sit there), no window fills the frame
    const edge = { w: W, h: H, hud: [], shots: [{ a: 0, b: 10, motion: 1, moves: { cols: [...Array(15).fill(0), 1], rows: Array(9).fill(1 / 9) } }] };
    expect(focusOf(edge, 2, 6, 9, 16).ok).toBe(false);
  });

  it("finds the still skill buttons and never fills the frame with a window that is mostly HUD", () => {
    const hud = sources.world!.hud!;
    expect(hud[7 * 16 + 14] && hud[7 * 16 + 15] && hud[8 * 16 + 14] && hud[8 * 16 + 15]).toBe(1);
    expect(hud.slice(3 * 16, 6 * 16).filter(Boolean).length / 48).toBeLessThan(0.25);
    expect(focusOf(sources.hud!, 3, 5, 9, 16).ok).toBe(false);
    const shots = [{ at: 0, dur: 1.5, src: { source: "hud", inS: 3 } }, { at: 1.5, dur: 1.5, src: { source: "world", inS: 1.5 } }];
    placeShots(shots, { sources: [sources.hud!, sources.world!] }, 1080, 1920);
    expect(shots[0]).toMatchObject({ frame: "blur" });
    expect(shots[1]!).not.toHaveProperty("frame");
    expect((shots[1] as { focus?: { x: number } }).focus!.x).toBeLessThan(0.4);
  });

  it("draws the crop where the plan put it, and as before without one", () => {
    const tl = { name: "t", fps: 25, width: 1080, height: 1920, sources: { s: { versionId: "s", name: "s", fps: 25, tc: 0, dur: 250, w: 2348, h: 1080 } } } as unknown as Timeline;
    const item = { src: "s", in: 0, len: 25, rec: 0, zoom: 1920 / (1080 * (1080 / 2348)) };
    const plain = shotFilter(tl, item);
    expect(shotFilter(tl, { ...item, focus: { x: 0.5, y: 0.5 } })).toBe(plain);
    const right = shotFilter(tl, { ...item, focus: { x: 0.9, y: 0.5 } }).match(/crop=\d+:\d+:(\d+):/)![1]!;
    const middle = plain.match(/crop=\d+:\d+:(\d+):/)![1]!;
    expect(Number(right)).toBeGreaterThan(Number(middle));
  });
});
