import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Timeline, TimelineSource } from "../../contracts/editor";
import type { JobRow } from "../library/jobs";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "broll-ai-"));
process.env.APP_SECRET = "broll-ai-secret";

vi.mock("../ai-complete", async () => {
  const m = await vi.importActual<typeof import("../ai-complete")>("../ai-complete");
  return { ...m, aiFor: vi.fn(m.aiFor), completeWithFallback: vi.fn(m.completeWithFallback) };
});

const { aiFor, completeWithFallback } = await import("../ai-complete");
const { applyBrollPicks, brollDirectorPrompt, collectWindows, loadClipCards, parseBrollPicks, directBroll } = await import("./broll-ai");
const { brollStep } = await import("./broll");
const { emptyTracks } = await import("./timeline");
const { createUser } = await import("../users");
const { libraryDb } = await import("../library/db");
const { createEdit, readDraft, saveDraft } = await import("./store");

const src = (id: string, name: string, w = 1080, h = 1920, dur = 250, fps = 25): TimelineSource => ({
  versionId: id,
  name,
  fps,
  tc: 0,
  dur,
  w,
  h,
});

function talkingTimeline(): Timeline {
  const a1 = src("spk_1", "Speaker take", 1080, 1920, 600, 25);
  const tracks = emptyTracks();
  tracks.V1.items = [
    { src: "spk_1", in: 0, len: 100, rec: 0 },
    { src: "spk_1", in: 100, len: 100, rec: 100 },
    { src: "spk_1", in: 200, len: 100, rec: 200 },
    { src: "spk_1", in: 300, len: 100, rec: 300 },
  ];
  tracks.A1.items = [
    { src: "spk_1", in: 0, len: 100, rec: 0 },
    { src: "spk_1", in: 100, len: 100, rec: 100 },
    { src: "spk_1", in: 200, len: 100, rec: 200 },
    { src: "spk_1", in: 300, len: 100, rec: 300 },
  ];
  return {
    name: "Talk v1",
    fps: 25,
    width: 1080,
    height: 1920,
    sources: { spk_1: a1 },
    tracks,
    markers: [
      { rec: 0, name: "L1", color: "Blue", note: "Most owners buy squeaky crates and cages for the holidays." },
      { rec: 100, name: "L2", color: "Blue", note: "So the rolling, twisting and pushing up just don't happen." },
      { rec: 200, name: "L3", color: "Blue", note: "Tiny Acrobatics shows owners daily floor drills for their puppy." },
      { rec: 300, name: "L4", color: "Blue", note: "Visit tinyacrobatics.com today." },
    ],
  };
}

describe("AI-directed B-roll (broll-ai)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps candidate order and duplicates, sharing search text but not stretches across versions", () => {
    expect(loadClipCards([])).toEqual([]);
    libraryDb().exec(`
      INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('cards', 'ws', 'Clips', 'local', 0);
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES
        ('roll', 'cards', 'video', 'Roll', 'owner', 0),
        ('jump', 'cards', 'video', 'Jump', 'owner', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES
        ('roll1', 'roll', 1, 'a', 1, 'a', 'ready', 'owner', 0),
        ('roll2', 'roll', 2, 'b', 1, 'b', 'ready', 'owner', 0),
        ('jump1', 'jump', 1, 'c', 1, 'c', 'ready', 'owner', 0);
      INSERT INTO search_assets (asset_id, library_id, tags, description) VALUES ('roll', 'cards', ' mat ', ' Floor roll ');
      INSERT INTO stretches (version_id, seg, source, a, b, motion, action, text, created_at) VALUES
        ('roll2', 0, 'ai', 1, 3, 0, 2, 'Original', 0),
        ('roll2', 0, 'user', 1, 3, 0, 4, 'Quick roll', 0),
        ('jump1', 0, 'ai', 0, 2, 0, 3, 'Jump up', 0);
    `);

    const cards = loadClipCards([
      src("roll2", "Second"), src("jump1", "Unindexed"), src("missing", "Missing"), src("roll1", "First"), src("roll2", "Repeat"),
    ]);
    const roll = { id: "roll2", tags: "mat", description: "Floor roll", stretches: ["1-3s [a4]: Quick roll"] };
    expect(cards).toMatchObject([
      { ...roll, title: "Second" },
      { id: "jump1", tags: "", description: "", stretches: ["0-2s [a3]: Jump up"] },
      { id: "missing", tags: "", description: "", stretches: [] },
      { ...roll, id: "roll1", stretches: [] },
      { ...roll, title: "Repeat" },
    ]);
  });

  it("prompt surfaces orientation mismatch, animation style headroom, negation guidance, and user feedback", () => {
    const tl = talkingTimeline();
    const { windows } = collectWindows(tl, [], false, () => "");
    expect(windows.length).toBeGreaterThanOrEqual(2);

    const { system, user } = brollDirectorPrompt({
      tl,
      cover: false,
      hasAnimation: true,
      brief: "Holiday promo for Tiny Acrobatics.",
      script: "Most owners buy squeaky crates. Rolling just doesn't happen.",
      notes: [{ at: 1, from: "chat", by: "ana", text: "Never use hound plank clips." }],
      windows,
      clips: [
        { id: "v_land", title: "Seated Stretch Demo", w: 1920, h: 1080, durS: 6, tags: "stretch, gif", description: "Animated stretch", stretches: [], clean: true },
        { id: "v_pup", title: "Puppy Rolling Floor", w: 1080, h: 1920, durS: 10, tags: "puppy, floor", description: "Puppy rolling on a floor mat", stretches: ["2-6s: puppy rolls on mat"], clean: true },
      ],
      hints: new Map([[1, ["v_land"]]]),
    });

    expect(system).toMatch(/negation/i);
    expect(system).toMatch(/"clip": null/i);
    expect(user).toContain("1080x1920 (portrait)");
    expect(user).toContain("Animation style attached: yes");
    expect(user).toContain("Never use hound plank clips.");
    expect(user).toContain("landscape, 6.0s, orientation mismatch");
    expect(user).toContain("2-6s: puppy rolls on mat");
  });

  it("parseBrollPicks resolves C# tags, nulls, atS, and drops invalid ids", () => {
    const clipByTag = new Map([
      ["C1", "ver_pup"],
      ["C2", "ver_land"],
    ]);
    const picks = parseBrollPicks(
      JSON.stringify({
        picks: [
          { w: 1, clip: null, why: "negated line, stay on speaker" },
          { w: 2, clip: "c1", atS: 3.5, why: "shows puppy on floor" },
          { w: 3, clip: "C999" },
          { w: 99, clip: "C1" },
        ],
      }),
      3,
      clipByTag,
    );
    expect(picks.get(1)).toEqual({ w: 1, clip: null, why: "negated line, stay on speaker" });
    expect(picks.get(2)).toEqual({ w: 2, clip: "ver_pup", atS: 3.5, why: "shows puppy on floor" });
    expect(picks.get(3)).toEqual({ w: 3, clip: null });
    expect(picks.has(99)).toBe(false);
  });

  it("applyBrollPicks leaves null windows on speaker, honors atS, applies coverZoom, and keeps V1 untouched", () => {
    const tl = talkingTimeline();
    const pool = [
      src("v_pup", "Puppy Floor", 1080, 1920, 300, 25),
      src("v_land", "Wide Floor Play", 1920, 1080, 300, 25),
    ];
    const { windows } = collectWindows(tl, [], false, () => "");
    expect(windows.length).toBeGreaterThanOrEqual(3);

    const picks = new Map([
      [1, { w: 1, clip: null, why: "no crate footage" }],
      [2, { w: 2, clip: null, why: "negated rolling line" }],
      [3, { w: 3, clip: "v_pup", atS: 4, why: "solution line shows puppy on floor" }],
    ]);
    const res = applyBrollPicks(tl, pool, windows, picks, [], false);
    expect(res).not.toBeNull();
    expect(res!.timeline.tracks.V1.items).toEqual(tl.tracks.V1.items);
    expect(res!.timeline.tracks.V2.items).toHaveLength(1);
    expect(res!.timeline.tracks.V2.items[0]?.src).toBe("v_pup");
    expect(res!.timeline.tracks.V2.items[0]?.in).toBe(100); // 4s * 25fps
    expect(res!.notes.some((n) => n.includes("kept 2 beats on the speaker"))).toBe(true);

    // Landscape clip in vertical timeline gets coverZoom so no black bars appear
    const landRes = applyBrollPicks(tl, pool, windows, new Map([[3, { w: 3, clip: "v_land" }]]), [], false);
    expect(landRes).not.toBeNull();
    expect(landRes!.timeline.tracks.V2.items[0]?.zoom).toBeGreaterThan(3);
  });

  it("applyBrollPicks in cover mode fills null picks so no frame is ever black", () => {
    const tl = talkingTimeline();
    tl.sources.spk_1!.w = 0;
    tl.sources.spk_1!.h = 0;
    const pool = [src("v_pup", "Puppy Floor", 1080, 1920, 600, 25)];
    const { windows } = collectWindows(tl, [], true, () => "");
    const picks = new Map(windows.map((w) => [w.index, { w: w.index, clip: null }]));
    const res = applyBrollPicks(tl, pool, windows, picks, [], true);
    expect(res).not.toBeNull();
    const covered = res!.timeline.tracks.V2.items.reduce((n, i) => n + i.len, 0);
    expect(covered).toBe(400);

    // When a cover clip is shorter than a window and leaves a gap, applyBrollPicks returns null so brollStep falls back to placeCover with real rank + said
    const shortPool = [src("v_short", "Short Clip", 1080, 1920, 20, 25)];
    expect(applyBrollPicks(tl, shortPool, windows, picks, [], true)).toBeNull();
  });

  it("brollStep uses the AI director when an AI route is configured and leaves negated beats on the speaker", async () => {
    createUser("dir_user", "pw123456");

    const db = libraryDb();
    const probe = JSON.stringify({ duration: 12, fps: 25, width: 1080, height: 1920, hasAudio: false });
    const spkProbe = JSON.stringify({ duration: 24, fps: 25, width: 1080, height: 1920, hasAudio: true });
    db.exec(`
      INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_dir', 'dir_user', 'Lib', 'local', 0);
      INSERT INTO collections (id, library_id, parent_id, name, kind, query, created_at, created_by) VALUES ('col_dir', 'lib_dir', NULL, 'B-roll', 'manual', NULL, 0, 'dir_user');
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES
        ('ast_spk', 'lib_dir', 'video', 'Speaker', 'dir_user', 0),
        ('ast_b1', 'lib_dir', 'video', 'Puppy Floor Play', 'dir_user', 0),
        ('ast_b2', 'lib_dir', 'video', 'Hound Plank Drills', 'dir_user', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, probe, created_by, created_at) VALUES
        ('ver_spk', 'ast_spk', 1, 'k0', 1, 'x0', 'ready', '${spkProbe}', 'dir_user', 0),
        ('ver_b1', 'ast_b1', 1, 'k1', 1, 'x1', 'ready', '${probe}', 'dir_user', 0),
        ('ver_b2', 'ast_b2', 1, 'k2', 1, 'x2', 'ready', '${probe}', 'dir_user', 0);
      UPDATE assets SET current_version_id = 'ver_spk' WHERE id = 'ast_spk';
      UPDATE assets SET current_version_id = 'ver_b1' WHERE id = 'ast_b1';
      UPDATE assets SET current_version_id = 'ver_b2' WHERE id = 'ast_b2';
      INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES ('col_dir', 'ast_b1', 0, 'dir_user'), ('col_dir', 'ast_b2', 1, 'dir_user');
    `);

    const edit = (await createEdit("dir_user", { sources: ["ver_spk"], brollCollectionId: "col_dir", brief: "Tiny Acrobatics promo" }))!;
    const tl = talkingTimeline();
    tl.sources = { ver_spk: src("ver_spk", "Speaker", 1080, 1920, 600, 25) };
    for (const i of tl.tracks.V1.items) i.src = "ver_spk";
    for (const i of tl.tracks.A1.items) i.src = "ver_spk";
    await saveDraft(edit.id, "v1", { timeline: tl, notes: [] });

    vi.mocked(aiFor).mockReturnValueOnce({ only: ["anthropic"], apiKey: "test", mac: { label: "Editor B-roll" } });
    vi.mocked(completeWithFallback).mockImplementationOnce(async (_system, userText, _signal, parse) => {
      const pupTag = userText.match(/(C\d+) \[[^\]]+\] "Puppy Floor Play"/)?.[1] ?? "C1";
      return parse(
        JSON.stringify({
          picks: [
            { w: 1, clip: null, why: "no crate footage" },
            { w: 2, clip: null, why: "rolling and pushing up are negated here" },
            { w: 3, clip: pupTag, atS: 2, why: "solution line shows puppy on floor" },
          ],
        }),
      );
    });

    const job: JobRow = {
      id: 1,
      library_id: edit.workspaceId,
      version_id: `${edit.id}:v1`,
      kind: "broll",
      state: "running",
      attempts: 1,
      run_after: 0,
      lease_until: null,
      error: null,
      actor: "dir_user",
    };

    await brollStep({ edit, job, variant: "v1", signal: new AbortController().signal });

    const saved = readDraft(edit.id, "v1")!;
    expect(saved.timeline.tracks.V2.items).toHaveLength(1);
    expect(saved.timeline.tracks.V2.items[0]?.src).toBe("ver_b1");
    expect(saved.timeline.tracks.V2.items[0]?.in).toBe(50); // 2s * 25fps
    expect(saved.timeline.tracks.V2.items.some((i) => i.src === "ver_b2")).toBe(false);

    // Direct call with no AI configured returns null (graceful fallback)
    vi.mocked(aiFor).mockReturnValueOnce({ off: "No AI connected" });
    const fallback = await directBroll({
      edit,
      actor: "nobody_without_ai",
      tl,
      pool: [src("ver_b1", "Puppy Floor Play")],
      aways: [],
      cover: false,
      rank: () => ["ver_b1"],
      said: () => "",
      opts: {},
    });
    expect(fallback).toBeNull();

    // Clearing broll_folder strips stale non-card V2 cutaways and prunes unused sources, while keeping drawn .file cards
    const withCard = structuredClone(saved.timeline);
    withCard.sources["card-c1"] = { versionId: "card-c1", name: "Card 1", fps: 25, tc: 0, dur: 50, w: 1080, h: 1920, file: "cards/v1/c1.mp4" };
    withCard.tracks.V2.items.push({ src: "card-c1", in: 0, len: 50, rec: 50 });
    await saveDraft(edit.id, "v1", { timeline: withCard, notes: saved.notes });

    await brollStep({ edit: { ...edit, brollCollectionId: null }, job, variant: "v1", signal: new AbortController().signal });
    const cleared = readDraft(edit.id, "v1")!;
    expect(cleared.timeline.tracks.V2.items.map((i) => i.src)).toEqual(["card-c1"]);
    expect(cleared.timeline.sources["ver_b1"]).toBeUndefined();
    expect(cleared.timeline.sources["card-c1"]).toBeDefined();
    expect(cleared.due).toBe(1);
  });

  it("brollDirectorPrompt includes window durations, hook tag, motion energy, and speech-synced cover windows", () => {
    const tl = talkingTimeline();
    tl.sources.spk_1!.w = 0;
    tl.sources.spk_1!.h = 0;
    const spoken = {
      spk_1: [
        { w: "Most", s: 0.1, e: 0.4 },
        { w: "puppies", s: 0.45, e: 0.85 },
        { w: "love", s: 0.9, e: 1.2 },
        { w: "drills.", s: 1.25, e: 1.7 },
        { w: "Watch", s: 2.1, e: 2.45 },
        { w: "this", s: 2.5, e: 2.8 },
        { w: "floor", s: 2.85, e: 3.25 },
        { w: "roll.", s: 3.3, e: 3.8 },
        { w: "Tiny", s: 4.3, e: 4.7 },
        { w: "Acrobatics", s: 4.75, e: 5.4 },
        { w: "builds", s: 5.45, e: 5.85 },
        { w: "strength.", s: 5.9, e: 6.5 },
        { w: "Try", s: 7.0, e: 7.3 },
        { w: "it", s: 7.35, e: 7.55 },
        { w: "at", s: 7.6, e: 7.8 },
        { w: "home", s: 7.85, e: 8.2 },
        { w: "every", s: 8.25, e: 8.6 },
        { w: "single", s: 8.65, e: 9.1 },
        { w: "morning", s: 9.15, e: 9.7 },
        { w: "starting", s: 10.2, e: 10.8 },
        { w: "right", s: 10.85, e: 11.2 },
        { w: "now.", s: 11.25, e: 11.8 },
      ],
    };
    const { windows } = collectWindows(tl, [], true, () => "", spoken);
    expect(windows.length).toBeGreaterThanOrEqual(4);
    const { system, user } = brollDirectorPrompt({
      tl,
      cover: true,
      hasAnimation: true,
      brief: "Paper cutout animation style for Tiny Acrobatics.",
      script: "",
      notes: [],
      windows,
      clips: [
        { id: "v_pup", title: "Puppy Floor", w: 1080, h: 1920, durS: 8, tags: "puppy", description: "Floor play", stretches: ["1-5s [a4]: energetic roll"], clean: true },
      ],
      inAll: 340,
      hints: new Map(),
    });
    // the list is a part of what the edit can use, and says so
    expect(user).toContain("Candidate clips (1 of the 340 this edit can use");
    expect(system).toMatch(/visual rhythm and momentum/i);
    expect(user).toMatch(/W1 \([\d.]+-[\d.]+s, [\d.]+s, hook\)/);
    expect(user).toContain("[a4]: energetic roll");
    expect(user).toContain("animated cards/overlays will layer over this voiceover cut");
  });

  it("keeps V1 shots in timeline order with shared asset descriptions and per-cut stretches", async () => {
    const { loadV1ShotContext } = await import("./broll-ai");
    const tl = talkingTimeline();
    tl.tracks.V1.items = [];
    expect(loadV1ShotContext(tl)).toEqual([]);
    libraryDb().exec(`
      INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('shots', 'ws', 'Shots', 'local', 0);
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES
        ('demo', 'shots', 'video', 'Demo', 'owner', 0),
        ('intro', 'shots', 'video', 'Intro', 'owner', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES
        ('demo1', 'demo', 1, 'd1', 1, 'd1', 'ready', 'owner', 0),
        ('demo2', 'demo', 2, 'd2', 1, 'd2', 'ready', 'owner', 0),
        ('intro1', 'intro', 1, 'i1', 1, 'i1', 'ready', 'owner', 0);
      INSERT INTO search_assets (asset_id, library_id, description) VALUES
        ('demo', 'shots', 'Old'), ('demo', 'shots', ' Floor demo '), ('demo', 'shots', ' ');
      INSERT INTO stretches (version_id, seg, source, a, b, motion, action, text, created_at) VALUES
        ('demo2', 0, 'ai', 0, 1, 0, 2, 'Roll', 0),
        ('intro1', 0, 'ai', 0, 1, 0, 2, 'Wave', 0);
    `);
    tl.tracks.V1.items = [
      { src: "demo2", rec: 100, in: 25, len: 25 },
      { src: "intro1", rec: 0, in: 0, len: 25 },
      { src: "demo2", rec: 25, in: 0, len: 25 },
      { src: "missing", rec: 50, in: 0, len: 25 },
      { src: "demo1", rec: 75, in: 0, len: 25 },
    ];
    expect(loadV1ShotContext(tl)).toMatchObject([
      { src: "intro1", description: "", stretches: ["Wave"] },
      { src: "demo2", description: "Floor demo", stretches: ["Roll"] },
      { src: "missing", description: "", stretches: [] },
      { src: "demo1", description: "Floor demo", stretches: [] },
      { src: "demo2", description: "Floor demo", stretches: [] },
    ]);
  });

  it("ai_sparse mode surfaces V1 visual context, parses/applies sparse picks while preserving drawn cards, and never falls back to carpet-bombing", async () => {
    const {
      BROLL_SPARSE_SYSTEM,
      applySparseBrollPicks,
      parseSparseBrollPicks,
    } = await import("./broll-ai");
    const { defaultPolicyFor } = await import("../../contracts/editor-policy");

    const ytPolicy = defaultPolicyFor("youtube_long");
    expect(ytPolicy.brollPolicy).toBe("ai_sparse");

    const tl = talkingTimeline();
    tl.width = 1920;
    tl.height = 1080;

    // 1. Prompt uses BROLL_SPARSE_SYSTEM and surfaces V1 shot visual context so jokes/reveals are never covered
    const { system, user } = brollDirectorPrompt({
      tl,
      cover: false,
      hasAnimation: false,
      brief: "Long-form YouTube workshop tour with visual gags.",
      script: "",
      notes: [],
      windows: [],
      clips: [
        { id: "v_shop", title: "Workshop Wide", w: 1920, h: 1080, durS: 10, tags: "workshop", description: "Woodshop wide shot", stretches: ["0-6s: lathe spinning"], clean: true },
      ],
      hints: new Map(),
      policy: ytPolicy,
      v1Shots: [
        { fromS: 0, toS: 4, src: "spk_1", name: "Intro Gag", description: "Host drops coffee mug in slow-mo", stretches: ["host drops mug and stares at camera"] },
        { fromS: 4, toS: 16, src: "spk_1", name: "Workshop Talk", description: "Host explains lathe setup", stretches: ["host talking at bench"] },
      ],
      timelineDurS: 16,
      timelineBeats: [
        { atS: 0, endS: 4, text: "Every morning starts smooth." },
        { atS: 8, endS: 12, text: "Here is the custom lathe we built." },
      ],
    });
    expect(system).toBe(BROLL_SPARSE_SYSTEM);
    expect(system).toMatch(/NEVER cover visual jokes/i);
    expect(user).toContain("edit format: youtube_long");
    expect(user).toContain("Primary footage on V1");
    expect(user).toContain("Host drops coffee mug in slow-mo");
    expect(user).toContain("host drops mug and stares at camera");
    expect(user).toContain("Timeline spoken beats");

    // 2. parseSparseBrollPicks validates bounds, drops overlaps and short fragments, and resolves tags
    const clipByTag = new Map([["C1", "ver_b1"]]);
    const parsed = parseSparseBrollPicks(
      JSON.stringify({
        picks: [
          { startS: 8.0, endS: 10.5, clip: "c1", atS: 1.0, why: "shows the lathe" },
          { startS: 9.0, endS: 11.5, clip: "C1", why: "overlapping pick should be dropped" },
          { startS: 12.0, endS: 12.2, clip: "C1", why: "too short" },
          { startS: 13.0, endS: 15.0, clip: "C99", why: "unknown clip" },
        ],
      }),
      16,
      clipByTag,
      0.8,
    );
    expect(parsed).toEqual([{ startS: 8, endS: 10.5, clip: "ver_b1", atS: 1, why: "shows the lathe" }]);

    // 3. applySparseBrollPicks preserves drawn .file cards and handles empty picks cleanly
    const withCard = structuredClone(tl);
    withCard.sources["card-c1"] = { versionId: "card-c1", name: "Lower Third", fps: 25, tc: 0, dur: 50, w: 1920, h: 1080, file: "cards/v1/c1.mp4" };
    withCard.tracks.V2.items = [{ src: "card-c1", in: 0, len: 50, rec: 25 }];
    const pool = [src("ver_b1", "Workshop Wide", 1920, 1080, 300, 25)];

    const placed = applySparseBrollPicks(withCard, pool, parsed, { policy: ytPolicy });
    expect(placed.timeline.tracks.V2.items.map((i) => i.src)).toEqual(["card-c1", "ver_b1"]);
    expect(placed.timeline.tracks.V2.items[1]).toMatchObject({ rec: 200, len: 63, in: 25 });

    const emptyPlaced = applySparseBrollPicks(withCard, pool, [], { policy: ytPolicy });
    expect(emptyPlaced.timeline.tracks.V2.items.map((i) => i.src)).toEqual(["card-c1"]);
    expect(emptyPlaced.notes[0]).toContain("kept primary footage uncovered");

    // 4. brollStep in ai_sparse mode NEVER falls back to carpet-bombing placeBroll when AI is unavailable
    const edit = (await createEdit("dir_user", {
      sources: ["ver_spk"],
      brollCollectionId: "col_dir",
      brief: "YouTube deep dive workshop essay",
      policy: ytPolicy,
    }))!;
    const ytTl = talkingTimeline();
    ytTl.width = 1920;
    ytTl.height = 1080;
    ytTl.sources = { ver_spk: src("ver_spk", "Speaker", 1920, 1080, 600, 25) };
    for (const i of ytTl.tracks.V1.items) i.src = "ver_spk";
    for (const i of ytTl.tracks.A1.items) i.src = "ver_spk";
    await saveDraft(edit.id, "v1", { timeline: ytTl, notes: [] });

    vi.mocked(aiFor).mockReturnValueOnce({ off: "No AI connected" });
    const job: JobRow = {
      id: 2,
      library_id: edit.workspaceId,
      version_id: `${edit.id}:v1`,
      kind: "broll",
      state: "running",
      attempts: 1,
      run_after: 0,
      lease_until: null,
      error: null,
      actor: "dir_user",
    };
    await brollStep({ edit, job, variant: "v1", signal: new AbortController().signal });
    const savedNoAi = readDraft(edit.id, "v1")!;
    expect(savedNoAi.timeline.tracks.V2.items).toEqual([]);
    expect(savedNoAi.notes.some((n) => n.includes("kept primary footage uncovered"))).toBe(true);

    // 4b. brollStep in ai_sparse mode WITH AI connected passes V1 visual context from SQLite and places only sparse pick
    const db = libraryDb();
    db.exec(`
      INSERT OR REPLACE INTO search_assets (asset_id, title, tags, description) VALUES ('ast_spk', 'Speaker', 'vlog', 'Host drops coffee mug as visual gag');
      INSERT OR REPLACE INTO stretches (version_id, seg, source, a, b, text, motion, action, quality, flaws, created_at) VALUES ('ver_spk', 0, 'ai', 0, 4, 'host spills mug laughing', 0, 3, 0.9, NULL, 0);
    `);
    vi.mocked(aiFor).mockReturnValueOnce({ only: ["anthropic"], apiKey: "test", mac: { label: "Editor B-roll" } });
    vi.mocked(completeWithFallback).mockImplementationOnce(async (sysText, userText, _signal, parse) => {
      expect(sysText).toBe(BROLL_SPARSE_SYSTEM);
      expect(userText).toContain("Host drops coffee mug as visual gag");
      expect(userText).toContain("host spills mug laughing");
      const tag = userText.match(/(C\d+) \[[^\]]+\] "Puppy Floor Play"/)?.[1] ?? "C1";
      return parse(JSON.stringify({ picks: [{ startS: 9.0, endS: 11.0, clip: tag, atS: 1.0, why: "illustrates drill" }] }));
    });
    await brollStep({ edit, job, variant: "v1", signal: new AbortController().signal });
    const savedSparse = readDraft(edit.id, "v1")!;
    expect(savedSparse.timeline.tracks.V2.items).toHaveLength(1);
    expect(savedSparse.timeline.tracks.V2.items[0]).toMatchObject({ src: "ver_b1", rec: 225, len: 50, in: 25 });

    // 5. brollStep with policy.brollPolicy === "none" (vlog_pov) skips B-roll completely even with a B-roll folder
    const vlogEdit = (await createEdit("dir_user", {
      sources: ["ver_spk"],
      brollCollectionId: "col_dir",
      brief: "POV vlog",
      policy: defaultPolicyFor("vlog_pov"),
    }))!;
    await saveDraft(vlogEdit.id, "v1", { timeline: ytTl, notes: [] });
    await brollStep({ edit: vlogEdit, job: { ...job, version_id: `${vlogEdit.id}:v1` }, variant: "v1", signal: new AbortController().signal });
    expect(readDraft(vlogEdit.id, "v1")!.timeline.tracks.V2.items).toEqual([]);
  });
});
