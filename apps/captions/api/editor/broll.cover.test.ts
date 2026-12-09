import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Line, Sentence, VersionPlan } from "../../contracts/editor";
import type { TimedWord } from "../library/transcribe";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-cover-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-cover-test-secret";

const { libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const { indexAsset } = await import("../library/query");
const { saveTranscript } = await import("../library/transcribe");
const { ENERGY_PER_SECOND, energyFile } = await import("./analyze");
const { NO_COVER, rankByWords } = await import("./broll");
const { nextPass, passesDone } = await import("./passes");
const { createEdit, readDraft, readEdit, saveEdit, saveStep, viewOf } = await import("./store");
const { sourceOf } = await import("./timeline");
const { tick } = await import("./worker");

/** A voice recording with no picture: two sentences, 2 s and 3 s long. */
const words: TimedWord[] = [
  { w: "Roll", s: 0.2, e: 0.6 },
  { w: "the", s: 0.7, e: 0.9 },
  { w: "mat", s: 1.0, e: 1.4 },
  { w: "out.", s: 1.5, e: 2.2 },
  { w: "Then", s: 3.2, e: 3.6 },
  { w: "the", s: 3.7, e: 3.9 },
  { w: "ramp", s: 4.0, e: 4.6 },
  { w: "goes", s: 4.7, e: 5.2 },
  { w: "down.", s: 5.3, e: 6.2 },
];
const sentences: Sentence[] = [
  { n: 1, src: "ver_voice", text: "Roll the mat out.", s: 0.2, e: 2.2, w0: 0, w1: 3 },
  { n: 2, src: "ver_voice", text: "Then the ramp goes down.", s: 3.2, e: 6.2, w0: 4, w1: 8 },
];
const lines: Line[] = [
  { id: "L1", text: "Roll the mat out", takes: [{ first: 1, last: 1, score: 1 }] },
  { id: "L2", text: "Then the ramp goes down", takes: [{ first: 2, last: 2, score: 1 }] },
];
const plans: VersionPlan[] = [{ name: "v1", title: "Only", lines: [{ line: "L1", take: { first: 1, last: 1, score: 1 } }, { line: "L2", take: { first: 2, last: 2, score: 1 } }] }];
const sound = { duration: 7, width: 0, height: 0, fps: 0, rotation: 0, format: "mp3", vcodec: "", pixFmt: "", acodec: "mp3" };
const video = { duration: 20, width: 1080, height: 1920, fps: 30, rotation: 0, format: "mov", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" };

const clips: [string, string, string][] = [
  ["ver_park", "Tiny Acrobatics park", "Children run across the grass in a park"],
  ["ver_ramp", "Tiny Acrobatics ramp", "A foam ramp is pushed down onto the floor"],
  ["ver_mat", "Tiny Acrobatics mat", "Two hands unroll a blue mat"],
];

beforeAll(() => {
  const d = libraryDb();
  d.exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'mem-a', 'A', 'local', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_voice', 'lib_a', 'audio', 'Voice', 'mem-a', 0);
    INSERT INTO collections (id, library_id, parent_id, name, kind, query, created_at, created_by) VALUES ('col_two', 'lib_a', NULL, 'Two clips', 'manual', NULL, 0, 'mem-a');
  `);
  const version = d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES (?, ?, 1, ?, 1, ?, ?, 'ready', 'mem-a', 0)");
  version.run("ver_voice", "ast_voice", "libraries/lib_a/v/ver_voice/source", "sha-voice", JSON.stringify(sound));
  d.prepare("UPDATE assets SET current_version_id = 'ver_voice' WHERE id = 'ast_voice'").run();
  saveTranscript(d, "ver_voice", "deepgram", "en", [], words);
  const energy = new Float32Array(7 * ENERGY_PER_SECOND);
  for (const w of words) energy.fill(0.5, Math.round(w.s * ENERGY_PER_SECOND), Math.round(w.e * ENERGY_PER_SECOND));
  mkdirSync(path.dirname(energyFile("ver_voice")), { recursive: true });
  writeFileSync(energyFile("ver_voice"), energy);
  clips.forEach(([v, title, text], k) => {
    const a = v.replace("ver_", "ast_");
    d.prepare("INSERT INTO assets (id, library_id, kind, title, created_by, created_at, roll) VALUES (?, 'lib_a', 'video', ?, 'mem-a', ?, 'b')").run(a, title, k);
    version.run(v, a, `libraries/lib_a/v/${v}/source`, `sha-${v}`, JSON.stringify(video));
    d.prepare("UPDATE assets SET current_version_id = ? WHERE id = ?").run(v, a);
    d.prepare("INSERT INTO descriptions (version_id, source, text, created_at) VALUES (?, 'ai', ?, 0)").run(v, text);
    indexAsset(d, a);
  });
  // a folder of its own with two of the three
  d.prepare("INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES ('col_two', 'ast_park', 0, 'mem-a'), ('col_two', 'ast_ramp', 1, 'mem-a')").run();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs an edit of the voice from its draft on; the preview fails here (the fixture has no files), the B-roll does not need them. */
async function cut(body: Record<string, unknown> = {}) {
  const e = (await createEdit("mem-a", { sources: ["ver_voice"], ...body }))!;
  await saveStep(e.id, "analysis", { sentences, notes: [] });
  await saveStep(e.id, "plan", { lines, plans, notes: [] });
  enqueueJob(libraryDb(), "mem-a", `${e.id}:`, "draft", "mem-a", true, "edit_jobs");
  while (await tick());
  return { e, jobs: viewOf(readEdit(e.id)!).jobs, tl: readDraft(e.id, "v1")?.timeline };
}
const coveredTo = (items: { rec: number; len: number }[]) => [...items].sort((a, b) => a.rec - b.rec).reduce((at, i) => (i.rec === at ? at + i.len : -1), 0);

describe("AI Editor: an edit of a voice with no picture", () => {
  it("a recording with only cover art counts as sound only", () => {
    expect(sourceOf("v", "Song", { ...video, cover: true })).toMatchObject({ w: 0, h: 0 });
    expect(sourceOf("v", "Voice", sound)).toMatchObject({ w: 0, h: 0, fps: 30, dur: 210 });
  });

  it("ranks a folder's clips by the words a line shares with their title and description; none shared: none named", () => {
    const rank = rankByWords(clips.map(([id]) => ({ id })));
    expect(rank("Roll the mat out")[0]).toBe("ver_mat");
    expect(rank("Then the ramp goes down")[0]).toBe("ver_ramp");
    expect(rank("Subscribe today")).toEqual([]);
    expect(rank("")).toEqual([]);
    // only the clips it was given
    expect(rankByWords([{ id: "ver_park" }])("the ramp and the mat")).toEqual([]);
  });

  it("with no B-roll folder chosen, the whole picture comes from every clip sorted B-roll, each line on the clip that fits its words", async () => {
    const { jobs, tl } = await cut();
    expect(jobs.find((j) => j.kind === "broll")).toMatchObject({ state: "done" });
    const end = Math.max(...tl!.tracks.V1.items.map((i) => i.rec + i.len));
    expect(coveredTo(tl!.tracks.V2.items)).toBe(end);
    expect(tl!.width).toBe(1080);
    expect(tl!.height).toBe(1920);
    const at = (rec: number) => tl!.tracks.V2.items.find((i) => i.rec <= rec && rec < i.rec + i.len)!.src;
    expect(at(0)).toBe("ver_mat");
    expect(at(tl!.markers[1]!.rec)).toBe("ver_ramp");
    // the voice is one spine on V1 and A1, with no punch-in on a picture that is not there
    expect(tl!.tracks.V1.items.every((i) => i.src === "ver_voice" && !i.zoom && !i.tilt)).toBe(true);
  });

  it("with a folder chosen, only its clips are used", async () => {
    const { tl } = await cut({ brollCollectionId: "col_two" });
    expect(new Set(tl!.tracks.V2.items.map((i) => i.src))).toEqual(new Set(["ver_park", "ver_ramp"]));
    expect(coveredTo(tl!.tracks.V2.items)).toBe(Math.max(...tl!.tracks.V1.items.map((i) => i.rec + i.len)));
  });

  it("an edit in passes: the picture is laid with the first cut, which is what is filed, and B-roll is not a pass left to carry on with", async () => {
    const e = (await createEdit("mem-a", { sources: ["ver_voice"] }))!;
    await saveEdit({ ...e, style: { id: "st_1", name: "Tiny passes", notes: "", pace: "tight", passes: true }, brollCollectionId: "col_two" });
    await saveStep(e.id, "analysis", { sentences, notes: [] });
    await saveStep(e.id, "plan", { lines, plans, notes: [] });
    enqueueJob(libraryDb(), "mem-a", `${e.id}:`, "draft", "mem-a", true, "edit_jobs");
    while (await tick());
    const view = viewOf(readEdit(e.id)!);
    expect(view.jobs.map((j) => `${j.kind} ${j.variant}`.trim()).slice(0, 5)).toEqual(["draft", "draft v1", "broll v1", "post v1", "preview v1"]);
    const tl = readDraft(e.id, "v1")!.timeline;
    expect(coveredTo(tl.tracks.V2.items)).toBe(Math.max(...tl.tracks.V1.items.map((i) => i.rec + i.len)));
    expect(passesDone(e.id, "v1")).toEqual(["broll"]);
    expect(nextPass(readEdit(e.id)!, "v1")).toBeNull();
  });

  it("with nothing to show, the B-roll step fails in words and no preview of a black video is made", async () => {
    libraryDb().prepare("UPDATE assets SET roll = NULL WHERE kind = 'video'").run();
    const { jobs } = await cut();
    // parked as Needs setup, not tried again and again: Retry runs it once there is footage
    expect(jobs.find((j) => j.kind === "broll")).toMatchObject({ state: "needs_key", error: NO_COVER });
    expect(jobs.some((j) => j.kind === "preview")).toBe(false);
    libraryDb().prepare("UPDATE assets SET roll = 'b' WHERE kind = 'video'").run();
  });

  it("a talking-head edit matches B-roll to spoken words (including plurals) and excludes own sources and A-roll subfolders", async () => {
    const d = libraryDb();
    // smart B-roll and A-roll folders, plus an A-roll subfolder with a newer misclassified talking take
    d.exec(`
      INSERT INTO collections (id, library_id, parent_id, name, kind, query, created_at, created_by) VALUES
        ('col_b_smart', 'lib_a', NULL, 'B-roll', 'smart', '{"roll":"b"}', 0, 'mem-a'),
        ('col_a_smart', 'lib_a', NULL, 'A-roll', 'smart', '{"roll":"a"}', 0, 'mem-a'),
        ('col_a_sub', 'lib_a', 'col_a_smart', 'ShootA', 'manual', NULL, 0, 'mem-a');
    `);
    const addVid = (v: string, title: string, desc: string, createdAt: number, roll: "a" | "b" = "b") => {
      const a = v.replace("ver_", "ast_");
      d.prepare("INSERT INTO assets (id, library_id, kind, title, created_by, created_at, roll) VALUES (?, 'lib_a', 'video', ?, 'mem-a', ?, ?)").run(a, title, createdAt, roll);
      d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES (?, ?, 1, ?, 1, ?, ?, 'ready', 'mem-a', ?)").run(
        v, a, `libraries/lib_a/v/${v}/source`, `sha-${v}`, JSON.stringify(video), createdAt,
      );
      d.prepare("UPDATE assets SET current_version_id = ? WHERE id = ?").run(v, a);
      d.prepare("INSERT INTO descriptions (version_id, source, text, created_at) VALUES (?, 'ai', ?, 0)").run(v, desc);
      indexAsset(d, a);
    };
    // talking source (misclassified as roll='b') + another video's phone-reading take inside A-roll subfolder (newest!)
    addVid("ver_talk", "Take 1", "Person reads script on mats", 100, "b");
    addVid("ver_other_phone", "Take 2 phone", "Person reads script off phone", 200, "b");
    d.prepare("INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES ('col_a_sub', 'ast_other_phone', 0, 'mem-a')").run();
    const talkWords: TimedWord[] = [
      { w: "Roll", s: 0.2, e: 0.8 }, { w: "out", s: 0.9, e: 1.4 }, { w: "the", s: 1.5, e: 1.8 }, { w: "mats", s: 1.9, e: 2.8 }, { w: "now.", s: 2.9, e: 3.5 },
      { w: "Try", s: 4.0, e: 4.5 }, { w: "it", s: 4.6, e: 5.0 }, { w: "today.", s: 5.1, e: 6.0 },
    ];
    saveTranscript(d, "ver_talk", "deepgram", "en", [], talkWords);
    const energy = new Float32Array(20 * ENERGY_PER_SECOND);
    for (const w of talkWords) energy.fill(0.5, Math.round(w.s * ENERGY_PER_SECOND), Math.round(w.e * ENERGY_PER_SECOND));
    writeFileSync(energyFile("ver_talk"), energy);
    const e = (await createEdit("mem-a", { sources: ["ver_talk"], brollCollectionId: "col_b_smart" }))!;
    await saveStep(e.id, "analysis", {
      sentences: [
        { n: 1, src: "ver_talk", text: "Roll out the mats now.", s: 0.2, e: 3.5, w0: 0, w1: 4 },
        { n: 2, src: "ver_talk", text: "Try it today.", s: 4.0, e: 6.0, w0: 5, w1: 7 },
      ],
      notes: [],
    });
    await saveStep(e.id, "plan", {
      lines: [
        { id: "L1", text: "Roll out the mats now", takes: [{ first: 1, last: 1, score: 1 }] },
        { id: "L2", text: "Try it today", takes: [{ first: 2, last: 2, score: 1 }] },
      ],
      plans: [{ name: "v1", title: "Talking", lines: [{ line: "L1", take: { first: 1, last: 1, score: 1 } }, { line: "L2", take: { first: 2, last: 2, score: 1 } }] }],
      notes: [],
    });
    enqueueJob(d, "mem-a", `${e.id}:`, "draft", "mem-a", true, "edit_jobs");
    while (await tick());
    const tl = readDraft(e.id, "v1")!.timeline;
    const v2Srcs = tl.tracks.V2.items.map((i) => i.src);
    expect(v2Srcs.length).toBeGreaterThan(0);
    // never the edit's own take, never the phone-reading take in A-roll's subfolder, and matches "mats" -> ver_mat!
    expect(v2Srcs).not.toContain("ver_talk");
    expect(v2Srcs).not.toContain("ver_other_phone");
    expect(v2Srcs[0]).toBe("ver_mat");
  });

  it("buildBrollRanker matches by semantic meaning with zero shared words, returns matched start_s, and falls back cleanly on error", async () => {
    const { buildBrollRanker, placeBroll } = await import("./broll");
    const { modelFor } = await import("../library/embed");
    const { dropMyKeys, saveMyKey } = await import("../my-keys");
    const d = libraryDb();
    saveMyKey("mem-a", "OPENAI_API_KEY", "test-embed-key");
    try {
      const put = (vid: string, chunk: number, startS: number, v: number[]) => {
        const f = Float32Array.from(v);
        d.prepare("INSERT OR REPLACE INTO embeddings (version_id, chunk, start_s, model, dims, vec) VALUES (?, ?, ?, ?, ?, ?)").run(
          vid, chunk, startS, modelFor("mem-a"), f.length, new Uint8Array(f.buffer),
        );
      };
      put("ver_park", 0, 0, [1, 0, 0]);
      put("ver_ramp", 0, 0, [0, 1, 0]);
      put("ver_mat", 0, 0, [0, 0, 0.9]);
      put("ver_mat", 1, 14, [0, 0, 1]); // best semantic match is at 14 s inside ver_mat

      // Query shares ZERO lexical words with "Two hands unroll a blue mat", but vector matches ver_mat@14s
      const query = "gymnastics warm up drill";
      const rows = [{ id: "ver_park" }, { id: "ver_ramp" }, { id: "ver_mat" }];
      const { rank, startAt } = await buildBrollRanker(rows, "mem-a", [query], async (texts) => texts.map(() => Float32Array.from([0, 0, 1])));
      expect(rank(query)[0]).toBe("ver_mat");
      expect(startAt(query, "ver_mat")).toBe(14);

      // Verify placeBroll actually cuts at 14 * 30 = frame 420 on a 600-frame (20 s) clip
      const tl = {
        name: "sem",
        fps: 30,
        width: 1080,
        height: 1920,
        sources: { talk: { versionId: "talk", name: "talk", fps: 30, tc: 0, dur: 600, w: 1080, h: 1920 } },
        tracks: {
          V1: { name: "V1", items: [{ src: "talk", in: 0, len: 120, rec: 0 }, { src: "talk", in: 120, len: 60, rec: 120 }] },
          V2: { name: "V2", items: [] },
          A1: { name: "A1", items: [] },
          A2: { name: "A2", items: [] },
          A3: { name: "A3", items: [] },
        },
        markers: [{ rec: 0, name: "L1", color: "BLUE", note: query }, { rec: 120, name: "L2", color: "BLUE", note: "End" }],
      };
      const pool = rows.map((r) => ({ versionId: r.id, name: r.id, fps: 30, tc: 0, dur: 600, w: 1080, h: 1920 }));
      const placed = placeBroll(tl, pool, [], rank, undefined, { startAt });
      expect(placed.timeline.tracks.V2.items[0]).toMatchObject({ src: "ver_mat", in: 420 });

      // Embedding failure gracefully falls back to lexical rankByWords
      const fb = await buildBrollRanker(rows, "mem-a", ["blue mat"], async () => {
        throw new Error("network down");
      });
      expect(fb.rank("blue mat")[0]).toBe("ver_mat");
      expect(fb.startAt("blue mat", "ver_mat")).toBeUndefined();
      // and says so, with what the service answered: the ranking went by words alone
      expect(fb.note).toBe("search by meaning did not run (network down): clips were matched by their words alone");
    } finally {
      dropMyKeys("mem-a");
    }
  });

  it("strips sibling shoot takes, other talking edits' takes, AI talking heads, and transcribed speech takes from smart B-roll, while recursing manual subfolders", async () => {
    const { brollRows } = await import("./broll");
    const d = libraryDb();
    d.exec(`
      INSERT INTO collections (id, library_id, parent_id, name, kind, query, created_at, created_by) VALUES
        ('col_shoot_xmas', 'lib_a', NULL, 'Christmas Shoot', 'manual', NULL, 0, 'mem-a'),
        ('col_manual_root', 'lib_a', NULL, 'B-roll Manual', 'manual', NULL, 0, 'mem-a'),
        ('col_manual_sub', 'lib_a', 'col_manual_root', 'Floor Play', 'manual', NULL, 0, 'mem-a');
    `);
    const addVid = (v: string, title: string, desc: string, createdAt: number, opts?: { roll?: "a" | "b"; filed?: "a" | "b"; aiRoll?: "a" | "b"; aiKind?: string }) => {
      const a = v.replace("ver_", "ast_");
      d.prepare("INSERT INTO assets (id, library_id, kind, title, created_by, created_at, roll, filed_roll) VALUES (?, 'lib_a', 'video', ?, 'mem-a', ?, ?, ?)").run(
        a, title, createdAt, opts?.roll ?? "b", opts?.filed ?? null,
      );
      d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES (?, ?, 1, ?, 1, ?, ?, 'ready', 'mem-a', ?)").run(
        v, a, `libraries/lib_a/v/${v}/source`, `sha-${v}`, JSON.stringify(video), createdAt,
      );
      d.prepare("UPDATE assets SET current_version_id = ? WHERE id = ?").run(v, a);
      d.prepare("INSERT INTO descriptions (version_id, source, text, roll, kind, created_at) VALUES (?, 'ai', ?, ?, ?, 0)").run(
        v, desc, opts?.aiRoll ?? "b", opts?.aiKind ?? null,
      );
      indexAsset(d, a);
    };

    // All newer than ver_mat/ver_park/ver_ramp and all stuck with roll='b':
    addVid("ver_v2_take", "V2 Take", "Speaker reading script", 900);
    addVid("ver_shoot_phone", "Phone Pause", "Speaker staring at phone between takes with toys on floor", 950);
    addVid("ver_v1_take", "V1 Take", "Another video take with toys on floor", 960);
    addVid("ver_ai_head", "Selfie Take", "Man looking at phone with toys on floor", 970, { aiKind: "talking head" });
    addVid("ver_stale_speech", "Stale Speech", "Speaker talking with toys on floor", 980);
    addVid("ver_real_sub_broll", "Foam Mat Roll", "Two hands rolling out a foam mat", 990, { filed: "b" });

    // Put V2 take and Phone Pause in the same manual shoot folder (NOT under A-roll!)
    d.prepare("INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES ('col_shoot_xmas', 'ast_v2_take', 0, 'mem-a'), ('col_shoot_xmas', 'ast_shoot_phone', 1, 'mem-a')").run();
    // Put ver_real_sub_broll inside a nested subfolder of col_manual_root
    d.prepare("INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES ('col_manual_sub', 'ast_real_sub_broll', 0, 'mem-a')").run();
    // Give ver_stale_speech a continuous-speech transcript (pre-fix stale roll='b' row)
    saveTranscript(
      d,
      "ver_stale_speech",
      "deepgram",
      "en",
      [
        { start: 0.2, end: 8.5, text: Array.from({ length: 24 }, (_, i) => `word${i}`).join(" ") },
        { start: 9.0, end: 18.0, text: Array.from({ length: 24 }, (_, i) => `more${i}`).join(" ") },
      ],
      [],
    );
    // Create another talking edit (Video 1) using ver_v1_take (even though ver_v1_take was misclassified as roll='b')
    const v1Edit = (await createEdit("mem-a", { sources: ["ver_v1_take"], script: "Video 1 script line." }))!;
    expect(v1Edit.id).toBeTruthy();

    // 1. Manual folder brollRows recurses into nested subfolders
    expect(brollRows("col_manual_root").map((r) => r.id)).toEqual(["ver_real_sub_broll"]);

    // 2. Smart B-roll run for Video 2 excludes ALL 4 A-roll leaks (shoot sibling, Video 1's take, AI talking head, stale speech)
    // while keeping genuine B-roll that shares an auto shoot folder (shoot IS NOT NULL) with the talking take
    d.exec(`INSERT INTO collections (id, library_id, parent_id, name, kind, shoot, created_at, created_by) VALUES ('col_auto_shoot', 'lib_a', NULL, '2 Dec · Home', 'manual', '{"at":0,"name":"2 Dec · Home"}', 0, 'mem-a')`);
    addVid("ver_sameday_broll", "Same Day Carousel", "Colorful xylophone carousel spinning", 995);
    d.prepare("INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES ('col_auto_shoot', 'ast_v2_take', 0, 'mem-a'), ('col_auto_shoot', 'ast_sameday_broll', 1, 'mem-a')").run();

    const v2Words: TimedWord[] = [
      { w: "Keep", s: 0.2, e: 0.8 }, { w: "the", s: 0.9, e: 1.3 }, { w: "toys", s: 1.4, e: 2.1 }, { w: "xylophone", s: 2.2, e: 2.7 }, { w: "floor.", s: 2.8, e: 3.6 },
      { w: "Join", s: 4.0, e: 4.5 }, { w: "now.", s: 4.6, e: 5.5 },
    ];
    saveTranscript(d, "ver_v2_take", "deepgram", "en", [], v2Words);
    const energy = new Float32Array(20 * ENERGY_PER_SECOND);
    for (const w of v2Words) energy.fill(0.5, Math.round(w.s * ENERGY_PER_SECOND), Math.round(w.e * ENERGY_PER_SECOND));
    writeFileSync(energyFile("ver_v2_take"), energy);
    const v2Edit = (await createEdit("mem-a", { sources: ["ver_v2_take"], brollCollectionId: "col_b_smart" }))!;
    await saveStep(v2Edit.id, "analysis", {
      sentences: [
        { n: 1, src: "ver_v2_take", text: "Keep the toys xylophone floor.", s: 0.2, e: 3.6, w0: 0, w1: 4 },
        { n: 2, src: "ver_v2_take", text: "Join now.", s: 4.0, e: 5.5, w0: 5, w1: 6 },
      ],
      notes: [],
    });
    await saveStep(v2Edit.id, "plan", {
      lines: [
        { id: "L1", text: "Keep the toys xylophone floor", takes: [{ first: 1, last: 1, score: 1 }] },
        { id: "L2", text: "Join now", takes: [{ first: 2, last: 2, score: 1 }] },
      ],
      plans: [{ name: "v1", title: "V2", lines: [{ line: "L1", take: { first: 1, last: 1, score: 1 } }, { line: "L2", take: { first: 2, last: 2, score: 1 } }] }],
      notes: [],
    });
    enqueueJob(d, "mem-a", `${v2Edit.id}:`, "draft", "mem-a", true, "edit_jobs");
    while (await tick());
    const v2Srcs = readDraft(v2Edit.id, "v1")!.timeline.tracks.V2.items.map((i) => i.src);
    expect(v2Srcs.length).toBeGreaterThan(0);
    expect(v2Srcs).toContain("ver_sameday_broll");
    for (const leaked of ["ver_v2_take", "ver_shoot_phone", "ver_v1_take", "ver_ai_head", "ver_stale_speech"]) {
      expect(v2Srcs).not.toContain(leaked);
    }
  });

  it("reads measured stretches quality/flaws from SQLite and avoids dark/blurry/shaky clips and stretches", async () => {
    const { loadBrollQuality, placeBroll } = await import("./broll");
    const d = libraryDb();
    // ver_mat: all stretches flawed (too dark, blurry); ver_ramp: 0..6 s shaky, 6..20 s clean; ver_park: clean
    d.prepare("DELETE FROM stretches WHERE version_id IN ('ver_mat', 'ver_ramp', 'ver_park')").run();
    const put = d.prepare(
      "INSERT INTO stretches (version_id, seg, a, b, motion, action, clear, tags, text, quality, flaws, source, created_at) VALUES (?, ?, ?, ?, 0.2, ?, 1, '[]', ?, ?, ?, 'ai', 0)",
    );
    put.run("ver_mat", 0, 0, 10, 2, "blue mat in dark room", 0.2, JSON.stringify(["too dark", "blurry"]));
    put.run("ver_mat", 1, 10, 20, 0, "junk: black frame", 0.1, null);
    put.run("ver_ramp", 0, 0, 6, 2, "shaky setup", 0.3, JSON.stringify(["shaky"]));
    put.run("ver_ramp", 1, 6, 20, 3, "clean foam ramp", 0.92, null);
    put.run("ver_park", 0, 0, 20, 3, "sunny park", 0.88, null);

    const q = loadBrollQuality([{ id: "ver_mat" }, { id: "ver_ramp" }, { id: "ver_park" }]);
    expect(q.get("ver_mat")).toMatchObject({ clean: false, good: [] });
    expect(q.get("ver_ramp")).toMatchObject({ clean: true, good: [[6, 20]], bad: [[0, 6]] });
    expect(q.get("ver_park")).toMatchObject({ clean: true, score: 0.88 });

    const tl = {
      name: "qual",
      fps: 30,
      width: 1080,
      height: 1920,
      sources: { talk: { versionId: "talk", name: "talk", fps: 30, tc: 0, dur: 600, w: 1080, h: 1920 } },
      tracks: {
        V1: { name: "V1", items: [{ src: "talk", in: 0, len: 120, rec: 0 }, { src: "talk", in: 120, len: 120, rec: 120 }, { src: "talk", in: 240, len: 60, rec: 240 }] },
        V2: { name: "V2", items: [] },
        A1: { name: "A1", items: [] },
        A2: { name: "A2", items: [] },
        A3: { name: "A3", items: [] },
      },
      markers: [
        { rec: 0, name: "L1", color: "BLUE", note: "blue mat" },
        { rec: 120, name: "L2", color: "BLUE", note: "foam ramp" },
        { rec: 240, name: "L3", color: "BLUE", note: "end" },
      ],
    };
    const pool = ["ver_mat", "ver_ramp", "ver_park"].map((id) => ({ versionId: id, name: id, fps: 30, tc: 0, dur: 600, w: 1080, h: 1920 }));
    const rank = rankByWords([{ id: "ver_mat" }, { id: "ver_ramp" }, { id: "ver_park" }]);
    const placed = placeBroll(tl, pool, [], rank, undefined, { quality: q }).timeline.tracks.V2.items;
    expect(placed.map((i) => i.src)).not.toContain("ver_mat");
    const ramp = placed.find((i) => i.src === "ver_ramp");
    expect(ramp?.in).toBeGreaterThanOrEqual(180);

    // Touching clean stretches (0..1.8, 1.8..3.6, 3.6..5.4) with a shaky tail (5.4..7.0) merge into [0, 5.4] so a 2.4 s cutaway fits
    d.prepare("DELETE FROM stretches WHERE version_id = 'ver_ramp'").run();
    put.run("ver_ramp", 0, 0, 1.8, 3, "clean part 1", 0.85, null);
    put.run("ver_ramp", 1, 1.8, 3.6, 3, "clean part 2", 0.92, null);
    put.run("ver_ramp", 2, 3.6, 5.4, 3, "clean part 3", 0.88, null);
    put.run("ver_ramp", 3, 5.4, 7.0, 2, "shaky end", 0.3, JSON.stringify(["shaky"]));
    const mergedQ = loadBrollQuality([{ id: "ver_ramp" }]);
    expect(mergedQ.get("ver_ramp")).toMatchObject({ clean: true, score: 0.92, good: [[0, 5.4]], bad: [[5.4, 7.0]] });
    const mergedPlaced = placeBroll(tl, [{ versionId: "ver_ramp", name: "ver_ramp", fps: 30, tc: 0, dur: 210, w: 1080, h: 1920 }], [], () => ["ver_ramp"], undefined, {
      quality: mergedQ,
    }).timeline.tracks.V2.items;
    expect(mergedPlaced.length).toBeGreaterThan(0);
    expect(mergedPlaced.every((i) => i.in + i.len <= Math.round(5.4 * 30))).toBe(true);
  });
});
