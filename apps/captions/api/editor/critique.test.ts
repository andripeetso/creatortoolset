import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditPlan } from "../../contracts/edit-plan";
import type { Timeline } from "../../contracts/editor";
import { ffmpegCommand } from "../ffmpeg-runtime";
import type { JobRow } from "../library/jobs";

// the person's AI: the look and the fix are the test's answers
vi.mock("../ai-complete", async (real) => {
  const m = await real<typeof import("../ai-complete")>();
  return { ...m, aiFor: vi.fn(() => ({ only: ["mac"] })), completeWithFallback: vi.fn() };
});
vi.mock("../ai-vision", () => ({ completeVisionWithFallback: vi.fn() }));

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-critique-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-critique-test-secret";

const { completeWithFallback } = await import("../ai-complete");
const { completeVisionWithFallback } = await import("../ai-vision");
const { MacClaudeError } = await import("../lib/mac-claude");
const { blobs, libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const { NeedsKey } = await import("../library/transcribe");
const { readMeta } = await import("../review");
const { critiquePrompt, critiqueStep, described, parseCritique, pictureShots, sampleShotFrames, shotFrames, talkLines, withFlaws } = await import("./critique");
const { nextFor, placeOf } = await import("./engine");
const { keepBeats, shotLog } = await import("./index");
const { fixPlannedCut } = await import("./plan-fix");
const { previewFile } = await import("./preview");
const { addFeedback, createEdit, readDraft, readEdit, readStep, saveDraft, saveEdit, saveStep } = await import("./store");
const { draftStep, emptyTracks } = await import("./timeline");
const { NEXT, tick } = await import("./worker");

const db = () => libraryDb();
const ph = (seed: string) => createHash("sha256").update(seed).digest("hex").slice(0, 16);
const NOTE = "No walking around town.\nKeep the jump!";
const TOWN = "walking through town, nothing happens";

/** Two made-up recordings with sound, 10 s each, described every 2 s by the library. */
const FILES = [
  { v: "ver_a", title: "Tiny Acrobatics arena", src: "testsrc", line: (k: number) => ({ action: 4, tags: ["fight"], text: `a rider fights at the gate, part ${k}` }) },
  { v: "ver_b", title: "Tiny Acrobatics town", src: "testsrc2", line: (k: number) => ({ action: 1, tags: ["walk", "town"], text: `a person walks through town, part ${k}` }) },
];

/** The cut the AI planned: three shots of 1 s, the middle one the town walk. */
const PLAN: EditPlan = {
  kind: "hard edit",
  w: 320,
  h: 180,
  fps: 30,
  lead: { type: "sources" },
  shots: [
    { at: 0, dur: 1, src: { source: "ver_a", inS: 0 }, sound: "full", why: "the jump" },
    { at: 1, dur: 1, src: { source: "ver_b", inS: 2 }, fx: [{ type: "punch", at: 0.2, amount: 1.2 }], sound: "full", why: "town scenery" },
    { at: 2, dur: 1, src: { source: "ver_a", inS: 6 }, sound: "full", why: "the landing" },
  ],
};

let clock = 10 ** 13;
/** Queues `kind` for the edit's v1 and runs the worker until nothing is left to run now (the file step waits for Review, a limit far longer). */
async function run(e: { id: string; workspaceId: string }, kind: string) {
  enqueueJob(db(), e.workspaceId, `${e.id}:v1`, kind, "mem-a", true, "edit_jobs");
  for (let i = 0; i < 400; i++) {
    if (!db().prepare("SELECT 1 FROM edit_jobs WHERE edit_id = ? AND (state = 'running' OR (state = 'queued' AND run_after <= ?))").get(e.id, clock + 60_000)) break;
    await tick((clock += 60_000));
    await new Promise((r) => setTimeout(r, 50));
  }
  return db().prepare("SELECT kind, state, error FROM edit_jobs WHERE edit_id = ? ORDER BY id").all(e.id);
}

/** Runs draft -> broll -> post -> preview for v1 and stops right before critique runs. */
async function renderDraftPreview(e: { id: string; workspaceId: string }) {
  enqueueJob(db(), e.workspaceId, `${e.id}:v1`, "draft", "mem-a", true, "edit_jobs");
  for (let i = 0; i < 400; i++) {
    const next = db().prepare("SELECT kind FROM edit_jobs WHERE edit_id = ? AND state = 'queued' AND run_after <= ? ORDER BY id LIMIT 1").get(e.id, clock + 60_000) as { kind: string } | undefined;
    if (!next || next.kind === "critique") break;
    await tick((clock += 60_000));
    await new Promise((r) => setTimeout(r, 50));
  }
}

const fakeCritiqueJob = (e: { id: string; workspaceId: string }, attempts = 1): JobRow => ({
  id: 999,
  library_id: e.workspaceId,
  version_id: `${e.id}:v1`,
  kind: "critique",
  state: "running",
  attempts,
  run_after: 0,
  lease_until: null,
  actor: "mem-a",
  error: null,
});

/** A planned edit of both recordings, its plan written as the plan step writes it, with a note and a style. */
async function planned() {
  const e = (await createEdit("mem-a", { name: "Tiny Acrobatics hard edit", sources: ["ver_a", "ver_b"] }))!;
  await saveEdit({ ...e, brief: "A hard edit, 3 seconds", style: { id: "s1", name: "Hard edit", notes: "Cut on every beat.", pace: "tight" } as never });
  await addFeedback(e.id, [{ at: 1, from: "chat", by: "mem-a", text: NOTE }]);
  await saveStep(e.id, "shots", { v1: { plan: PLAN, notes: [] } });
  await saveStep(e.id, "plan", { lines: [], plans: [{ name: "v1", title: "Hard edit", lines: [] }], notes: [], at: 1 });
  return readEdit(e.id)!;
}

/** What the look is asked, and how many pictures it is shown; `answers` in turn. */
let looks: { user: string; images: string[] }[] = [];
let answers: unknown[] = [];
let fixes: string[] = [];
let fixAnswer: unknown = undefined;
const doneAll = (kinds: string[]) => kinds.map((kind) => ({ kind, state: "done", error: null }));

beforeAll(async () => {
  db().exec("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'mem-a', 'A', 'local', 0)");
  for (const f of FILES) {
    const file = path.join(dir, `${f.v}.mp4`);
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", `${f.src}=duration=10:size=320x180:rate=30`, "-f", "lavfi", "-i", "sine=frequency=440:duration=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]);
    const probe = JSON.stringify({ duration: 10, width: 320, height: 180, fps: 30, rotation: 0, format: "mov", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" });
    db().prepare("INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES (?, 'lib_a', 'video', ?, 'mem-a', 0)").run(`a_${f.v}`, f.title);
    db().prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES (?, ?, 1, ?, 1, ?, ?, 'ready', 'mem-a', 0)").run(f.v, `a_${f.v}`, `libraries/lib_a/v/${f.v}/source`, `s_${f.v}`, probe);
    await blobs.put(`libraries/lib_a/v/${f.v}/source`, file);
  }
  const q = db().prepare("INSERT INTO stretches (version_id, seg, a, b, motion, action, clear, tags, text, ph, source, stamp, created_at) VALUES (?, ?, ?, ?, 0.5, ?, 1, ?, ?, ?, 'ai', ?, 0)");
  // each file's lines under the stamp the library writes them with (shots.ts lookStamp)
  for (const f of FILES) {
    const stamp = await shotLog.stamp(f.v);
    for (let k = 0; k < 5; k++) q.run(f.v, k, k * 2, k * 2 + 2, f.line(k).action, JSON.stringify(f.line(k).tags), f.line(k).text, ph(`${f.v}:${k}`), stamp);
  }
  shotLog.first = () => {};
  shotLog.redo = () => false;
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(() => {
  looks = [];
  answers = [];
  fixes = [];
  fixAnswer = undefined;
  vi.mocked(completeVisionWithFallback).mockImplementation(async (_s, user, images, _sig, parse) => {
    looks.push({ user, images: images.map((i) => i.jpegBase64) });
    const a = answers[looks.length - 1] ?? { ok: true, fails: [] };
    if (a instanceof Error) throw a;
    return { value: parse(JSON.stringify(a)), provider: "mac" };
  });
  vi.mocked(completeWithFallback).mockImplementation(async (_s, user, _sig, parse) => {
    fixes.push(user);
    if (fixAnswer instanceof Error) throw fixAnswer;
    const reply = fixAnswer ?? { plans: [{ shots: [{ keep: 1 }, { src: "S1", in: 3, dur: 2.5, fx: [], why: "the fight at the gate" }, { keep: 3 }] }] };
    return parse(JSON.stringify(reply));
  });
});

describe("the look at a planned cut before Review", () => {
  it("a cut that passes costs one look and is filed as before, with nothing named on it", async () => {
    const e = await planned();
    expect(await run(e, "draft")).toEqual(doneAll(["draft", "broll", "post", "preview", "critique", "file"]));
    expect(looks).toHaveLength(1);
    expect(fixes).toHaveLength(0);
    // one sheet: three shots, two frames each, from the rendered cut
    expect(looks[0]!.images).toHaveLength(1);
    expect(looks[0]!.images[0]!.startsWith("/9j/")).toBe(true);
    const u = looks[0]!.user;
    expect(u).toContain("Brief:\nA hard edit, 3 seconds");
    expect(u).toContain(`The person's own words on earlier versions, word for word, oldest first (the newest says what they want now):\n- In chat: ${JSON.stringify(NOTE)}`);
    expect(u).toContain('Editing style "Hard edit", in the author\'s own words:\nCut on every beat.');
    expect(u).toContain('2. 1.00–2.00 s · "Tiny Acrobatics town" at 0:02 · a1 clear · walk, town · a person walks through town, part 1 · picked: town scenery');
    expect(u).toContain("picture 1 holds shots 1–3");
    expect(critiquePrompt({ brief: "", notes: [], style: "", shots: Array.from({ length: 9 }, (_, k) => `${k + 1}.`), sheets: 2, seconds: 9, song: false }).user).toContain("picture 2 holds shot 9.");
    expect(critiquePrompt({ brief: "", notes: [], style: "", shots: ["1."], sheets: 1, seconds: 3, song: false, rhythm: "5 visual shots · FLAT PACING" }).user).toContain("Measured pacing & rhythm: 5 visual shots · FLAT PACING");
    const v = (await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions;
    expect(v.map((x) => x.n)).toEqual([1]);
    expect(v[0]!.draft).toEqual({ edit: e.id, name: "v1", by: "mem-a" });
    expect(readDraft(e.id, "v1")).toMatchObject({ critique: { ok: true, fails: [], round: 1 } });
    expect(readDraft(e.id, "v1")!.due).toBeUndefined();
  }, 120_000);

  it("round 1 failure silently self-fixes once before Review, then round 2 files ONLY v1 (never Draft 2)", async () => {
    const e = await planned();
    await renderDraftPreview(e);
    answers = [
      { ok: false, flow: "middle shot breaks the action pace", fails: [{ n: 2, why: TOWN, fix: "replace", want: "arena fight action" }] },
      { ok: true, fails: [] },
    ];

    // Round 1: fails -> runs 1 silent self-fix, writes round: 2 to shots.json, queues draft, does NOT file in Review
    await critiqueStep({ edit: e, job: fakeCritiqueJob(e), variant: "v1", signal: new AbortController().signal });
    expect(looks).toHaveLength(1);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toContain("Narrative flow issue: middle shot breaks the action pace");
    expect(fixes[0]).toContain("S2 @ 2.00–3.00s (DO NOT REUSE)");
    expect(fixes[0]).toContain("[fix: replace]");
    expect(fixes[0]).toContain("[want: arena fight action]");
    expect(fixes[0]).not.toContain("S2 0:02.0–0:04.0");
    // shots.json updated with round: 2 and replaced shot 2, preserving kind/w/h/fps/lead
    const saved = readStep(e.id, "shots")!.v1!;
    expect(saved.round).toBe(2);
    expect(saved.plan.kind).toBe(PLAN.kind);
    expect([saved.plan.w, saved.plan.h, saved.plan.fps]).toEqual([PLAN.w, PLAN.h, PLAN.fps]);
    expect(saved.plan.lead).toEqual(PLAN.lead);
    expect(saved.plan.shots[1]!.src).toEqual({ source: "ver_a", inS: 3 });
    expect(saved.notes.at(-1)).toBe("Fixed before Review: updated 1 failing shot");
    // NOT filed in Review yet, and draft is queued for re-render
    expect(readStep(e.id, "review")).toBeNull();
    const draftJob = db().prepare("SELECT state FROM edit_jobs WHERE edit_id = ? AND kind = 'draft'").get(e.id) as { state: string } | undefined;
    expect(draftJob?.state).toBe("queued");

    // Re-render the fixed draft through the real draftPlan -> broll -> post -> preview pipeline and verify due: 2
    await renderDraftPreview(e);
    expect(readDraft(e.id, "v1")!.due).toBe(2);
    await critiqueStep({ edit: e, job: fakeCritiqueJob(e), variant: "v1", signal: new AbortController().signal });
    expect(looks).toHaveLength(2);
    expect(fixes).toHaveLength(1);
    const d2 = readDraft(e.id, "v1")!;
    expect(d2.due).toBeUndefined();
    expect(d2.critique).toEqual({ ok: true, fails: [], round: 2 });
    // Review has ONLY ONE version (n: 1), never Draft 2!
    const v = (await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions;
    expect(v.map((x) => x.n)).toEqual([1]);
    expect(v[0]!.draft).toEqual({ edit: e.id, name: "v1", by: "mem-a" });
  }, 120_000);

  it("a preview whose file never reached the server stays on the server, renders again, then runs the look and files it", async () => {
    const e = await planned();
    await draftStep({ edit: e, job: { actor: "mem-a" } as never, variant: "v1", signal: new AbortController().signal });
    // an older Mac app reported preview done without uploading previews/v1.mp4
    enqueueJob(db(), e.workspaceId, `${e.id}:v1`, "preview", "mem-a", true, "edit_jobs");
    db().prepare("UPDATE edit_jobs SET state = 'done' WHERE edit_id = ? AND kind = 'preview'").run(e.id);
    const file = previewFile(e.id, "v1");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "");
    expect(placeOf({ kind: "critique", version_id: `${e.id}:v1` })).toBe("computer");
    rmSync(file);
    expect(placeOf({ kind: "critique", version_id: `${e.id}:v1` })).toBe("server");
    expect(await run(e, "critique")).toEqual(doneAll(["preview", "critique", "file"]));
    expect(looks).toHaveLength(1);
    expect(readDraft(e.id, "v1")!.due).toBeUndefined();
    expect((await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions.map((x) => x.n)).toEqual([1]);
  }, 120_000);

  it("when self-fix fails (NeedsKey or usage limit), round 1 is filed immediately with 'Not fixed before Review'", async () => {
    const e1 = await planned();
    answers = [{ ok: false, fails: [{ n: 2, why: TOWN }] }];
    fixAnswer = new NeedsKey("No AI connected");
    expect(await run(e1, "draft")).toEqual(doneAll(["draft", "broll", "post", "preview", "critique", "file"]));
    expect(looks).toHaveLength(1);
    expect(fixes).toHaveLength(1);
    const line1 = "Not fixed before Review: No AI connected";
    const v1 = (await readMeta(readStep(e1.id, "review")!.v1!.assetId))!.versions;
    expect(v1.map((x) => x.n)).toEqual([1]);
    expect(v1[0]!.draft).toEqual({ edit: e1.id, name: "v1", by: "mem-a", fails: [{ n: 2, why: TOWN, at: 1, dur: 1 }, { n: 0, why: line1 }] });
    expect(readDraft(e1.id, "v1")!.unchecked).toBe(line1);
    expect(readDraft(e1.id, "v1")!.due).toBeUndefined();
  }, 120_000);

  it("when self-fix returns an unchanged plan, round 1 is filed immediately without re-queuing draft", async () => {
    const e = await planned();
    answers = [{ ok: false, fails: [{ n: 2, why: TOWN }] }];
    fixAnswer = { plans: [{ shots: [{ keep: 1 }, { keep: 2 }, { keep: 3 }] }] };
    expect(await run(e, "draft")).toEqual(doneAll(["draft", "broll", "post", "preview", "critique", "file"]));
    expect(looks).toHaveLength(1);
    expect(fixes).toHaveLength(1);
    expect(readStep(e.id, "shots")!.v1!.round).toBeUndefined();
    const v = (await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions;
    expect(v.map((x) => x.n)).toEqual([1]);
    expect(v[0]!.draft).toEqual({ edit: e.id, name: "v1", by: "mem-a", fails: [{ n: 2, why: TOWN, at: 1, dur: 1 }] });
  }, 120_000);

  it("a cut the person saved (not the AI's) is never looked at: its preview is filed as before", async () => {
    expect(nextFor("preview", {}, NEXT)).toEqual(["file"]);
    expect(nextFor("preview", {}, NEXT, [], true)).toEqual(["critique"]);
    const e = (await createEdit("mem-a", { name: "Tiny Acrobatics talk", sources: ["ver_a"] }))!;
    const t: Timeline = { name: "Talk v1", fps: 30, width: 320, height: 180, sources: { ver_a: { versionId: "ver_a", name: "Talk", fps: 30, tc: 0, dur: 300, w: 320, h: 180 } }, tracks: emptyTracks(), markers: [] };
    t.tracks.V1.items = [{ src: "ver_a", in: 0, len: 30, rec: 0, link: "c1" }];
    t.tracks.A1.items = [{ src: "ver_a", in: 0, len: 30, rec: 0, link: "c1" }];
    await saveDraft(e.id, "v1", { timeline: t, notes: [] });
    expect(await run(e, "preview")).toEqual(doneAll(["preview", "file"]));
    expect(looks).toHaveLength(0);
  }, 120_000);

  it("a usage limit during the look never holds the cut: it is filed at once, with one line saying it was not looked at and why", async () => {
    const e = await planned();
    const until = clock + 10 ** 9;
    answers = [Object.assign(new MacClaudeError("Your Claude plan's 5-hour limit is reached; it resets 5pm.", "limit"), { limited: { until } })];
    expect(await run(e, "draft")).toEqual(doneAll(["draft", "broll", "post", "preview", "critique", "file"]));
    expect(looks).toHaveLength(1);
    const line = "Not checked before Review: Your Claude plan's 5-hour limit is reached; it resets 5pm";
    const v = (await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions;
    expect(v).toHaveLength(1);
    // the line rides where the failing shots are named, as shot 0: no shot's own
    expect(v[0]!.draft).toEqual({ edit: e.id, name: "v1", by: "mem-a", fails: [{ n: 0, why: line }] });
    const d = readDraft(e.id, "v1")!;
    expect([d.due, d.critique, d.unchecked]).toEqual([undefined, undefined, line]);
  }, 120_000);
  it("a timeout during the look is terminal (D7): files in Review immediately without retries", async () => {
    const e = await planned();
    answers = [new MacClaudeError("Claude took over 5 minutes", "timeout")];
    expect(await run(e, "draft")).toEqual(doneAll(["draft", "broll", "post", "preview", "critique", "file"]));
    expect(looks).toHaveLength(1);
    const line = "Not checked before Review: Claude took over 5 minutes";
    const v = (await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions;
    expect(v).toHaveLength(1);
    expect(v[0]!.draft).toEqual({ edit: e.id, name: "v1", by: "mem-a", fails: [{ n: 0, why: line }] });
    const d = readDraft(e.id, "v1")!;
    expect([d.due, d.critique, d.unchecked]).toEqual([undefined, undefined, line]);
  }, 120_000);
});

describe("the look at a cut around speech before Review", () => {
  it("is looked at shot by shot with what is said, skips audio-only V1 as speaker, and names render problems on it", async () => {
    const e = (await createEdit("mem-a", { name: "Tiny Acrobatics talk", sources: ["ver_a"] }))!;
    const src = { versionId: "ver_a", name: "Tiny Acrobatics arena", fps: 30, tc: 0, dur: 300, w: 320, h: 180 };
    // the last shot is a take with no picture (as a recorder's is): the render ends on black, and audio-only V1 is not reported as a speaker shot
    const t: Timeline = { name: "Talk v1", fps: 30, width: 320, height: 180, sources: { ver_a: src, ver_b: { ...src, versionId: "ver_b", name: "Recorder", w: 0, h: 0 } }, tracks: emptyTracks(), markers: [] };
    const shots = [["ver_a", 0], ["ver_a", 100], ["ver_b", 0]] as const;
    t.tracks.V1.items = shots.map(([s, i], k) => ({ src: s, in: i, len: 30, rec: 30 * k, link: `c${k + 1}` }));
    t.tracks.A1.items = shots.map(([s, i], k) => ({ src: s, in: i, len: 30, rec: 30 * k, link: `c${k + 1}` }));
    await saveDraft(e.id, "v1", { timeline: t, notes: [], due: 1 });
    expect(await run(e, "preview")).toEqual(doneAll(["preview", "critique", "file"]));
    expect(looks).toHaveLength(1);
    expect(looks[0]!.user).toContain('1. 0.00–1.00 s · speaker · "Tiny Acrobatics arena" at 0:00');
    expect(looks[0]!.user).toContain('2. 1.00–2.00 s · speaker · "Tiny Acrobatics arena" at 0:03');
    expect(looks[0]!.user).not.toContain('speaker · "Recorder"');
    const black = { n: 2, why: "the video ends on black", at: 1, dur: 1 };
    const v = (await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions;
    expect(v[0]!.draft).toEqual({ edit: e.id, name: "v1", by: "mem-a", fails: [black] });
    expect(readDraft(e.id, "v1")).toMatchObject({ critique: { ok: false, fails: [black] } });
  }, 120_000);

  it("reads the shots its picture shows: a cutaway over the speaker plays where it lies, and audio-only V1 is never reported as speaker", async () => {
    const { pictureShots } = await import("./critique");
    const t: Timeline = { name: "t", fps: 30, width: 320, height: 180, sources: { a: { versionId: "a", name: "A", fps: 60, tc: 0, dur: 9000, w: 320, h: 180 } }, tracks: emptyTracks(), markers: [] };
    t.tracks.V1.items = [{ src: "a", in: 0, len: 15, rec: 0 }, { src: "a", in: 30, len: 75, rec: 15 }];
    // the cutaway runs over his cut at 0.5 s: one shot, 1 s long
    t.tracks.V2.items = [{ src: "b", in: 30, len: 30, rec: 10 }];
    const r = (x: number) => Math.round(x * 1000) / 1000;
    expect(pictureShots(t).map((s) => ({ ...s, at: r(s.at), dur: r(s.dur), inS: r(s.inS) }))).toEqual([
      { at: 0, dur: 0.333, src: "a", inS: 0, cutaway: false },
      { at: 0.333, dur: 1, src: "b", inS: 1, cutaway: true },
      { at: 1.333, dur: 1.667, src: "a", inS: 1.333, cutaway: false },
    ]);

    // audio-only V1 (w=0, h=0 or mediaKind="audio"): uncovered segments are omitted while B-roll cutaways still appear
    const audioOnly: Timeline = {
      name: "audio",
      fps: 30,
      width: 1080,
      height: 1920,
      sources: {
        vo: { versionId: "vo", name: "Voiceover", fps: 30, tc: 0, dur: 300, w: 0, h: 0, mediaKind: "audio" },
        broll: { versionId: "broll", name: "B-roll", fps: 30, tc: 0, dur: 300, w: 1080, h: 1920 },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    audioOnly.tracks.V1.items = [{ src: "vo", in: 0, len: 90, rec: 0 }];
    audioOnly.tracks.V2.items = [{ src: "broll", in: 0, len: 30, rec: 30 }];
    expect(pictureShots(audioOnly)).toEqual([{ at: 1, dur: 1, src: "broll", inS: 0, cutaway: true }]);
  });

  it("round 1 failure on a talking-head cutaway self-fixes before Review and files ONE clean v1 on round 2", async () => {
    const e = (await createEdit("mem-a", { name: "Tiny Acrobatics talk fix", sources: ["ver_a"] }))!;
    const aSrc = { versionId: "ver_a", name: "Speaker", fps: 30, tc: 0, dur: 300, w: 320, h: 180 };
    const bSrc = { versionId: "ver_b", name: "Wrong B-roll", fps: 30, tc: 0, dur: 300, w: 320, h: 180 };
    const t: Timeline = { name: "Talk v1", fps: 30, width: 320, height: 180, sources: { ver_a: aSrc, ver_b: bSrc }, tracks: emptyTracks(), markers: [] };
    t.tracks.V1.items = [{ src: "ver_a", in: 0, len: 90, rec: 0, link: "c1" }];
    t.tracks.A1.items = [{ src: "ver_a", in: 0, len: 90, rec: 0, link: "c1" }];
    // 1.0s cutaway at 1.0–2.0s -> pictureShots: 1=speaker(0-1), 2=cutaway(1-2), 3=speaker(2-3)
    t.tracks.V2.items = [{ src: "ver_b", in: 0, len: 30, rec: 30 }];
    await saveDraft(e.id, "v1", { timeline: t, notes: [], due: 1 });
    answers = [
      { ok: false, fails: [{ n: 2, why: "contradicts what is being said", fix: "drop" }] },
      { ok: true, fails: [] },
    ];
    expect(await run(e, "preview")).toEqual(doneAll(["preview", "critique", "post", "file"]));
    expect(looks).toHaveLength(2);
    const saved = readDraft(e.id, "v1")!;
    expect(saved.timeline.tracks.V2.items).toHaveLength(0);
    expect(saved.due).toBeUndefined();
    expect(saved.critique).toEqual({ ok: true, fails: [], round: 2 });
    const v = (await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions;
    expect(v.map((x) => x.n)).toEqual([1]);
    expect(v[0]!.draft).toEqual({ edit: e.id, name: "v1", by: "mem-a" });
  }, 120_000);
});

describe("the look's parts", () => {
  it("shows both sides of a documentary cut even when the page moves again after the cut", async () => {
    const { defaultPolicyFor } = await import("../../contracts/editor");
    const { selectCritiqueShots } = await import("./critique");
    const shots = Array.from({ length: 80 }, (_, i) => ({
      at: i * 3, dur: 3, src: { source: i >= 20 && i <= 23 ? "page" : String(i), inS: 0 },
    }));
    const selected = selectCritiqueShots(shots, { fps: 30, maxShots: 10, policy: defaultPolicyFor("documentary") });
    expect(selected).toHaveLength(10);
    expect(selected).toEqual(expect.arrayContaining([21, 22]));
    const plan = { fps: 30, shots: selected.map(i => shots[i]!) };
    const normal = sampleShotFrames(plan);
    const edges = sampleShotFrames({ ...plan, compareCuts: true });
    expect(edges.counts).toEqual(normal.counts);
    const join = selected.indexOf(22) * 2;
    expect(edges.frames.slice(join - 1, join + 1)).toEqual([1979, 1980]);
    expect(normal.frames).not.toContain(1980);
  });

  it("keeps the normal sample across skipped shots and compares adjacent timeline clips by source ID", () => {
    const shots = [0, 6, 9].map(at => ({ at, dur: 3, src: "speaker" }));
    const sampled = sampleShotFrames({ fps: 10, shots, compareCuts: true });
    expect(sampled.frames).toEqual([8, 21, 68, 89, 90, 111]);
  });

  it("takes two frames inside every multi-frame shot and one frame for a 1-frame shot, always later than the one before", () => {
    const f = shotFrames({ fps: 30, shots: [{ at: 0, dur: 1 }, { at: 1, dur: 0.2 }, { at: 1.2, dur: 1 / 30 }, { at: 1.2 + 1 / 30, dur: 10 }] as EditPlan["shots"] });
    expect(f).toEqual([8, 21, 32, 33, 36, 67, 306]);
    // a 1-frame shot at the end of a cut stays within its single frame instead of pushing past the end
    expect(shotFrames({ fps: 30, shots: [{ at: 0, dur: 1 / 30 }] as EditPlan["shots"] })).toEqual([0]);
  });

  it("densely samples long animated cards inside the Vision tile budget while preserving 2-frame short shots", () => {
    // Short shots (<= 4.5s) keep exact classic 2-frame behavior
    const shortShots = [{ at: 0, dur: 1 }, { at: 1, dur: 3 }, { at: 4, dur: 4.5 }];
    const shortSample = sampleShotFrames({ fps: 30, shots: shortShots });
    expect(shortSample.counts).toEqual([2, 2, 2]);
    expect(shortSample.frames).toEqual(shotFrames({ fps: 30, shots: shortShots }));

    // 4 long animated cards (15s, 12s, 9s, 14s = 50s): samples interior beats (~every 2s) within 64-tile cap
    const cards = [{ at: 0, dur: 15 }, { at: 15, dur: 12 }, { at: 27, dur: 9 }, { at: 36, dur: 14 }];
    const sampled = sampleShotFrames({ fps: 30, shots: cards }, 64);
    expect(sampled.counts.every((c) => c >= 5)).toBe(true);
    expect(sampled.frames.length).toBe(sampled.counts.reduce((a, b) => a + b, 0));
    expect(sampled.frames.length).toBeLessThanOrEqual(64);
    // Strictly increasing and catches both opening (~0.25s) and middle beats (e.g. ~31s inside 27..36s Card 3)
    for (let i = 1; i < sampled.frames.length; i++) expect(sampled.frames[i]!).toBeGreaterThan(sampled.frames[i - 1]!);
    const timesS = sampled.frames.map((f) => f / 30);
    expect(timesS[0]!).toBeLessThan(0.5);
    expect(timesS.some((t) => t >= 30 && t <= 32.5)).toBe(true);

    // Dense critiquePrompt emits exact per-sheet tile maps with shot numbers and timestamps
    const { user, system } = critiquePrompt({
      brief: "Papercraft video",
      notes: [],
      style: "",
      shots: cards.map((c, i) => `${i + 1}. ${c.at.toFixed(2)}–${(c.at + c.dur).toFixed(2)} s · animated card · "Card ${i + 1}"`),
      sheets: Math.ceil(sampled.frames.length / 16),
      seconds: 50,
      song: false,
      tileCounts: sampled.counts,
      tileTimes: timesS,
    });
    expect(user).toContain("picture 1 holds shot 1 (tiles 1–");
    expect(user).toContain("shot 3 (tiles");
    expect(user).toContain("Longer shots and animated cards have multiple evenly-spaced tiles");
    expect(system).toContain("do NOT call a card frozen if its frames clearly progress");
  });

  it("tags non-frozen edit-owned card clips as animated card in pictureShots and talkLines", () => {
    const tl = {
      name: "Cards",
      fps: 30,
      width: 1080,
      height: 1920,
      sources: {
        spk: { versionId: "spk", name: "Speaker", fps: 30, tc: 0, dur: 600, w: 1080, h: 1920 },
        c1: { versionId: "c1", name: "Card 1", fps: 30, tc: 0, dur: 300, w: 1080, h: 1920, file: "cards/v1/c1.webm" },
        b1: { versionId: "b1", name: "B-roll", fps: 30, tc: 0, dur: 150, w: 1080, h: 1920 },
      },
      tracks: {
        ...emptyTracks(),
        V1: { name: "V1", items: [{ src: "spk", in: 0, len: 600, rec: 0 }] },
        V2: { name: "V2", items: [{ src: "c1", in: 0, len: 300, rec: 0 }, { src: "b1", in: 0, len: 150, rec: 300 }] },
      },
      markers: [],
    };
    const shots = pictureShots(tl);
    expect(shots[0]?.animated).toBe(true);
    expect(shots[1]?.animated).toBeUndefined();
    expect(shots[2]?.animated).toBeUndefined();
    const lines = talkLines(shots, { spk: "Speaker", c1: "Card 1", b1: "B-roll" }, () => "");
    expect(lines[0]).toContain("· animated card ·");
    expect(lines[1]).toContain("· cutaway ·");
    expect(lines[2]).toContain("· speaker ·");
  });

  it("reads only shots of the cut, each once with a reason, and passes when none is named", () => {
    expect(parseCritique('{"ok": false, "fails": [{"n": 3, "why": "dull"}, {"n": 3, "why": "again"}, {"n": 9, "why": "no such shot"}, {"n": 1, "why": " "}, {"n": 2, "why": "dark"}]}', 4, 1)).toEqual({
      ok: false,
      fails: [{ n: 2, why: "dark" }, { n: 3, why: "dull" }],
      round: 1,
    });
    expect(parseCritique('{"ok": false, "fails": []}', 4, 2)).toEqual({ ok: true, fails: [], round: 2 });
    // given the shots, each named one keeps its place in the cut, for Review's timeline
    expect(parseCritique('{"fails": [{"n": 2, "why": "dark"}]}', [{ at: 0, dur: 1 }, { at: 1, dur: 1.5 }], 1).fails).toEqual([{ n: 2, why: "dark", at: 1, dur: 1.5 }]);
  });

  it("parses optional flow, fix, and want while keeping minimal JSON free of undefined keys", () => {
    const rich = parseCritique(
      JSON.stringify({
        ok: false,
        flow: "  jumps   backwards\n  between beats  ",
        fails: [
          { n: 2, why: "shaky drop", fix: "drop", want: "  remove   tail " },
          { n: 1, why: "jump cut", fix: "reorder", want: "move after wide shot" },
          { n: 3, why: "blurry", fix: "invalid_fix", want: "   " },
        ],
      }),
      [{ at: 0, dur: 1 }, { at: 1, dur: 1 }, { at: 2, dur: 1 }],
      1,
    );
    expect(rich).toEqual({
      ok: false,
      flow: "jumps backwards between beats",
      fails: [
        { n: 1, why: "jump cut", at: 0, dur: 1, fix: "reorder", want: "move after wide shot" },
        { n: 2, why: "shaky drop", at: 1, dur: 1, fix: "drop", want: "remove tail" },
        { n: 3, why: "blurry", at: 2, dur: 1 },
      ],
      round: 1,
    });
    expect("fix" in rich.fails[2]!).toBe(false);
    expect("want" in rich.fails[2]!).toBe(false);

    const minimal = parseCritique('{"ok": false, "flow": "  ", "fails": [{"n": 2, "why": "dark"}]}', 3, 1);
    expect(minimal).toEqual({ ok: false, fails: [{ n: 2, why: "dark" }], round: 1 });
    expect("flow" in minimal).toBe(false);
    expect("fix" in minimal.fails[0]!).toBe(false);
    expect("want" in minimal.fails[0]!).toBe(false);
  });

  it("a shot of footage measured as badly taken fails for it, unless the AI named it already", () => {
    const shown = [{ a: 0, b: 2, motion: 0.5, flaws: ["blurry"] }, undefined, { a: 4, b: 6, motion: 0.5, flaws: ["too dark", "shaky"] }, { a: 6, b: 8, motion: 0.5, quality: 0.9 }];
    expect(withFlaws({ ok: false, fails: [{ n: 3, why: "dull" }], round: 1 }, shown, [{ at: 0, dur: 1 }])).toEqual({
      ok: false,
      fails: [{ n: 1, why: "blurry", at: 0, dur: 1 }, { n: 3, why: "dull" }],
      round: 1,
    });
    expect(withFlaws({ ok: true, fails: [], round: 1 }, [undefined, { a: 0, b: 1, motion: 0 }])).toEqual({ ok: true, fails: [], round: 1 });
  });

  it("asks one judgement of the whole cut, with no notes or style when there are none", () => {
    const { system, user } = critiquePrompt({ brief: "", notes: [], style: "", shots: ["1. 0.00–1.00 s · x"], sheets: 1, seconds: 1, song: true });
    // no workspace context: the prompt is what it was
    expect(critiquePrompt({ brief: "", workspace: " ", notes: [], style: "", shots: ["1. 0.00–1.00 s · x"], sheets: 1, seconds: 1, song: true }).user).toBe(user);
    expect(user).not.toContain("workspace");
    expect(user).not.toContain("own words");
    expect(user).toContain("The cut: 1.0 s, 1 shots, cut to a song.");
    expect(system).toContain('"fails"');
  });

  it("treats flow-only ok:false critiques as failing, self-fixes narrative flow, and surfaces unfixed flow notes in Review", async () => {
    const flow = "opening and closing play out of chronological order";
    expect(parseCritique(JSON.stringify({ ok: false, flow, fails: [] }), 3, 1)).toEqual({ ok: false, flow, fails: [], round: 1 });
    // Round 1 flow-only failure triggers self-fix and writes the narrative-flow note
    const e = await planned();
    fixAnswer = { plans: [{ shots: [{ keep: 3 }, { keep: 2 }, { keep: 1 }] }] };
    const fixed = await fixPlannedCut(e, "mem-a", "v1", { plan: PLAN, notes: [] }, { ok: false, flow, fails: [], round: 1 }, new AbortController().signal);
    expect(fixed).not.toBeNull();
    expect(fixed!.notes.at(-1)).toBe("Fixed before Review: improved narrative flow");

    // Round 2 flow-only failure files v1 with shot-0 Narrative flow note in Review
    const e2 = await planned();
    await saveStep(e2.id, "shots", { v1: { plan: PLAN, notes: [], round: 2 } });
    await renderDraftPreview(e2);
    answers = [{ ok: false, flow, fails: [] }];
    await critiqueStep({ edit: e2, job: fakeCritiqueJob(e2), variant: "v1", signal: new AbortController().signal });
    const v = (await readMeta(readStep(e2.id, "review")!.v1!.assetId))!.versions;
    expect(v.map((x) => x.n)).toEqual([1]);
    expect(v[0]!.draft).toEqual({ edit: e2.id, name: "v1", by: "mem-a", fails: [{ n: 0, why: `Narrative flow: ${flow}` }] });
  }, 120_000);

  it("blocks banned failed ranges and non-reorder keeps in self-fix while allowing reorder keeps", async () => {
    const e = await planned();
    // AI changes shot 3 but tries to keep failed shot 2 (ver_b @ 2..3s) AND explicitly re-pick the banned range: neither survives
    fixAnswer = {
      plans: [
        {
          shots: [
            { keep: 1 },
            { keep: 2 },
            { src: "S2", in: 2.0, dur: 1.0, why: "sneaky banned reuse" },
          ],
        },
      ],
    };
    const fixed = await fixPlannedCut(
      e,
      "mem-a",
      "v1",
      { plan: PLAN, notes: [] },
      { ok: false, fails: [{ n: 2, why: TOWN, fix: "replace" }], round: 1 },
      new AbortController().signal,
    );
    expect(fixed).not.toBeNull();
    for (const s of fixed!.plan.shots) {
      if ("source" in s.src && s.src.source === "ver_b") {
        expect(s.src.inS >= 3 || s.src.inS + s.dur <= 2).toBe(true);
      }
    }

    // When fix === "reorder", keeping/moving the shot IS allowed and its range is not marked DO NOT REUSE
    fixes = [];
    fixAnswer = { plans: [{ shots: [{ keep: 2 }, { keep: 1 }, { keep: 3 }] }] };
    const reordered = await fixPlannedCut(
      e,
      "mem-a",
      "v1",
      { plan: PLAN, notes: [] },
      { ok: false, fails: [{ n: 2, why: "wrong position", fix: "reorder" }], round: 1 },
      new AbortController().signal,
    );
    expect(reordered).not.toBeNull();
    expect(fixes[0]).not.toContain("DO NOT REUSE");
    expect(reordered!.plan.shots[0]!.src).toEqual({ source: "ver_b", inS: 2 });
  });

  it("song-led self-fix loads cached SongBeats, includes beats & filming chronology in prompt, and snaps cuts to the song", async () => {
    // Give ver_b an earlier capturedAt than ver_a so S1/S2 are out of chronological order
    const t0 = Date.UTC(2026, 6, 1, 10, 0, 0);
    const setCap = (v: string, capturedAt: number) => {
      const row = db().prepare("SELECT probe FROM asset_versions WHERE id = ?").get(v) as { probe: string };
      db().prepare("UPDATE asset_versions SET probe = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(row.probe), capturedAt }), v);
    };
    setCap("ver_a", t0 + 120_000);
    setCap("ver_b", t0);
    // Insert a song version + cached beats
    const songProbe = JSON.stringify({ duration: 30, width: 0, height: 0, fps: 0, rotation: 0, format: "mp3", vcodec: "", acodec: "aac" });
    db().prepare("INSERT OR REPLACE INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('a_ver_song', 'lib_a', 'audio', 'Drive Track', 'mem-a', 0)").run();
    db().prepare("INSERT OR REPLACE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES ('ver_song', 'a_ver_song', 1, 'libraries/lib_a/v/ver_song/source', 1, 's_song', ?, 'ready', 'mem-a', 0)").run(songProbe);
    const beats = Array.from({ length: 40 }, (_, k) => k * 0.5);
    await keepBeats("ver_song", {
      source: "ver_song",
      startS: 0,
      bpm: 120,
      beats,
      downbeats: beats.filter((_, k) => k % 4 === 0),
      strong: beats.filter((_, k) => k % 4 === 0),
      sections: [{ a: 0, b: 20, energy: 0.8 }],
    });

    const e = await planned();
    const songPlan: EditPlan = { ...PLAN, lead: { type: "song", source: "ver_song", startS: 1.0 } };
    fixAnswer = {
      plans: [{ shots: [{ keep: 1 }, { src: "S1", in: 4, dur: 1.12, why: "gate fight" }, { keep: 3 }] }],
    };
    const fixed = await fixPlannedCut(
      e,
      "mem-a",
      "v1",
      { plan: songPlan, notes: [] },
      { ok: false, fails: [{ n: 2, why: TOWN, fix: "replace" }], round: 1 },
      new AbortController().signal,
    );
    expect(fixed).not.toBeNull();
    expect(fixes[0]).toContain('Song "Drive Track" leads, from 1.0 s of it: 120 bpm');
    expect(fixes[0]).toContain("Beats (seconds in the edit):");
    expect(fixes[0]).toContain("Filming order (earliest first): S2 (+0:00) → S1 (+2:00)");
    expect(fixed!.plan.lead).toEqual({ type: "song", source: "ver_song", startS: 1.0 });
    // Cuts land on or 0–2 frames before song beats (0.5 s grid at 30 fps)
    const beatFrames = beats.map((b) => Math.round((b - 1.0) * 30)).filter((f) => f > 0);
    for (const s of fixed!.plan.shots.slice(1)) {
      const f = Math.round(s.at * 30);
      expect(beatFrames.some((bf) => bf - f >= 0 && bf - f <= 2)).toBe(true);
    }
  });

  it("includes measured camera movement in described() and instructs critique to catch camera-movement clashes", () => {
    expect(described({ action: 2, clear: true, camera: "dolly-out", tags: ["cafe"], desc: "pulling back from counter" })).toBe(
      " · a2 clear · dolly-out · cafe · pulling back from counter",
    );
    expect(described({ camera: "pan-left", desc: "wide shot of street" })).toBe(" · pan-left · wide shot of street");
    const { system } = critiquePrompt({ brief: "Short reel", notes: [], style: "", shots: ["1. 0.00–2.00 s · S1 · dolly-out"], sheets: 1, seconds: 2, song: false });
    expect(system).toMatch(/camera-movement clashes/i);
  });

  it("critiqueOnly failure records unchecked, clears critiqueOnly and stale critique, and never files a duplicate Review version", async () => {
    const { AiProviderError } = await import("../ai-complete");
    const e = await planned();
    // First run completes and files Review v1 with a passing critique
    expect(await run(e, "draft")).toEqual(doneAll(["draft", "broll", "post", "preview", "critique", "file"]));
    const revBefore = (await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions;
    expect(revBefore.map((x) => x.n)).toEqual([1]);
    expect(readDraft(e.id, "v1")!.critique).toMatchObject({ ok: true });

    // Now trigger on-demand critiqueOnly when vision fails with non-retryable AUTH error
    const cur = readDraft(e.id, "v1")!;
    await saveDraft(e.id, "v1", { ...cur, critiqueOnly: true });
    looks = [];
    answers = [new AiProviderError("Invalid API key", "AUTH", false)];

    await critiqueStep({ edit: e, job: fakeCritiqueJob(e, 1), variant: "v1", signal: new AbortController().signal });
    expect(looks).toHaveLength(1);
    const after = readDraft(e.id, "v1")!;
    expect(after.critiqueOnly).toBeUndefined();
    expect(after.critique).toBeUndefined();
    expect(after.unchecked).toBe("Not checked before Review: Invalid API key");
    // Review still has ONLY version 1 (never filed a duplicate version)
    const revAfter = (await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions;
    expect(revAfter.map((x) => x.n)).toEqual([1]);
  }, 120_000);

  it("records explicit unchecked reason when critiqueStep runs with !due && !critiqueOnly and no existing critique", async () => {
    const e = await planned();
    await renderDraftPreview(e);
    const cur = readDraft(e.id, "v1")!;
    const { due: _d, critique: _c, unchecked: _u, ...plain } = cur;
    await saveDraft(e.id, "v1", plain);

    await critiqueStep({ edit: e, job: fakeCritiqueJob(e, 1), variant: "v1", signal: new AbortController().signal });
    const after = readDraft(e.id, "v1")!;
    expect(after.critique).toBeUndefined();
    expect(after.unchecked).toBe("Not checked before Review: critique was not due for this cut");
  }, 120_000);

  it("caps long-form vision review at <=4 sheets (<=32 shots), preserving opening/closing shots and anomalies", async () => {
    const { MAX_VISION_SHEETS, MAX_VISION_SHOTS, cutSheets, selectCritiqueShots } = await import("./critique");
    const shots = Array.from({ length: 120 }, (_, i) => ({ at: i * 5, dur: 5 }));
    const shown = shots.map((_, i) => (i === 56 ? { a: 0, b: 5, motion: 0.5, flaws: ["blurry"] } : undefined));
    const found = [{ rec: 88 * 5 * 30 + 15, why: "a flash" }];
    const picked = selectCritiqueShots(shots, { shown, found, fps: 30 });
    expect(picked.length).toBeLessThanOrEqual(MAX_VISION_SHOTS);
    expect(picked.length).toBe(MAX_VISION_SHOTS);
    // Opening 3, closing 3, and flagged anomalies (56 from shown flaws, 88 from found flash) are all included in ascending 0-based order
    for (const must of [0, 1, 2, 56, 88, 117, 118, 119]) {
      expect(picked).toContain(must);
    }
    for (let i = 1; i < picked.length; i++) {
      expect(picked[i]!).toBeGreaterThan(picked[i - 1]!);
    }

    // cutSheets enforces maxSheets hard cap even when handed > 32 shots (80 frames = 40 shots -> 4 sheets max)
    const video = path.join(dir, "long-sheets.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=s=160x90:r=10:d=10",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", video,
    ]);
    const frames = Array.from({ length: 80 }, (_, k) => k);
    const outDir = mkdtempSync(path.join(dir, "sheets-cap-"));
    const sheets = await cutSheets(video, frames, true, outDir);
    expect(sheets.length).toBeLessThanOrEqual(MAX_VISION_SHEETS);
    expect(sheets.length).toBe(MAX_VISION_SHEETS);
  }, 60_000);

  it("applies EditPolicy rules in critiqueSystem, withFlaws, and renderChecks (documentary, vlog POV, visualizer, allowFadeToBlack)", async () => {
    const { defaultPolicyFor } = await import("../../contracts/editor");
    const { critiqueSystem, exemptFlaw, renderChecks } = await import("./critique");

    const doc = defaultPolicyFor("documentary");
    const vlog = defaultPolicyFor("vlog_pov");
    const vis = defaultPolicyFor("visualizer_graphic");

    expect(critiqueSystem(doc)).toMatch(/long .*holds/i);
    expect(critiqueSystem(doc)).toMatch(/fade-to-black/i);
    expect(critiqueSystem(doc)).toMatch(/moody|low-light/i);
    expect(critiqueSystem(doc)).toContain("during each narration pause");
    expect(critiqueSystem(doc)).toContain("framing reset");
    expect(critiqueSystem(doc)).toContain("interrupt reading");
    expect(critiqueSystem(doc)).toContain("same visible action across different takes");
    expect(critiqueSystem(doc)).toContain("audio evidence");
    expect(critiqueSystem(vlog)).not.toContain("during each narration pause");
    expect(critiqueSystem(vlog)).toMatch(/handheld|POV/i);
    expect(critiqueSystem(vlog)).toMatch(/ambient/i);
    expect(critiqueSystem(vis)).toMatch(/speech-free visualizer|do NOT expect spoken dialogue/i);

    const shortPolicy = defaultPolicyFor("short_talking");
    // Policy-aware flaw exemptions in withFlaws
    expect(exemptFlaw("too dark", doc)).toBe(true);
    expect(exemptFlaw("blurry", doc)).toBe(false);
    expect(exemptFlaw("shaky", vlog)).toBe(true);
    expect(exemptFlaw("too dark", shortPolicy)).toBe(false);
    expect(exemptFlaw("shaky", shortPolicy)).toBe(false);

    const shown = [
      { a: 0, b: 2, motion: 0.5, flaws: ["too dark"] },
      { a: 2, b: 4, motion: 0.5, flaws: ["shaky"] },
      { a: 4, b: 6, motion: 0.5, flaws: ["blurry"] },
    ];
    const shortRes = withFlaws({ ok: true, fails: [], round: 1 }, shown, [{ at: 0, dur: 2 }, { at: 2, dur: 2 }, { at: 4, dur: 2 }], shortPolicy);
    expect(shortRes.fails.map((f) => [f.n, f.why])).toEqual([[1, "too dark"], [2, "shaky"], [3, "blurry"]]);
    const docRes = withFlaws({ ok: true, fails: [], round: 1 }, shown, [{ at: 0, dur: 2 }, { at: 2, dur: 2 }, { at: 4, dur: 2 }], doc);
    expect(docRes.fails.map((f) => [f.n, f.why])).toEqual([[2, "shaky"], [3, "blurry"]]);
    const vlogRes = withFlaws({ ok: true, fails: [], round: 1 }, shown, [{ at: 0, dur: 2 }, { at: 2, dur: 2 }, { at: 4, dur: 2 }], vlog);
    expect(vlogRes.fails.map((f) => [f.n, f.why])).toEqual([[3, "blurry"]]);

    // renderChecks: intentional fade-to-black (pictured V1 covers end) is exempted when policy.qaRules.allowFadeToBlack is true,
    // while an audio-only missing-picture tail is STILL caught
    const fadeFile = path.join(dir, "fade-end.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=blue:s=160x90:r=30:d=1",
      "-f", "lavfi", "-i", "color=black:s=160x90:r=30:d=1",
      "-filter_complex", "[0][1]concat=n=2:v=1[v]",
      "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", fadeFile,
    ]);
    const picturedTl: Timeline = {
      name: "doc",
      fps: 30,
      width: 160,
      height: 90,
      sources: { v: { versionId: "v", name: "V", fps: 30, tc: 0, dur: 300, w: 160, h: 90 } },
      tracks: { ...emptyTracks(), V1: { name: "V1", items: [{ src: "v", in: 0, len: 60, rec: 0 }] } },
      markers: [],
    };
    expect((await renderChecks(picturedTl, fadeFile, {}, undefined, shortPolicy)).some((f) => f.why === "the video ends on black")).toBe(true);
    expect((await renderChecks(picturedTl, fadeFile, {}, undefined, doc)).some((f) => f.why === "the video ends on black")).toBe(false);

    // Missing-picture audio-only tail is still flagged even under documentary allowFadeToBlack
    const missingPicTl: Timeline = {
      ...picturedTl,
      sources: {
        ...picturedTl.sources,
        vo: { versionId: "vo", name: "VO", fps: 30, tc: 0, dur: 300, w: 0, h: 0, mediaKind: "audio" },
      },
      tracks: {
        ...emptyTracks(),
        V1: { name: "V1", items: [{ src: "v", in: 0, len: 30, rec: 0 }, { src: "vo", in: 0, len: 30, rec: 30 }] },
      },
    };
    expect((await renderChecks(missingPicTl, fadeFile, {}, undefined, doc)).some((f) => f.why === "the video ends on black")).toBe(true);
  }, 60_000);

  it("integrates Audio QC into renderChecks and keeps failing round-1 AI cuts in private staging while running auto-fix", async () => {
    const { renderChecks } = await import("./critique");
    const { isStagingQaDue } = await import("./engine");

    // Staging QA gate helper & nextFor preserve human /cut (due unset / 0) while gating AI drafts (due 1 / 2)
    expect(isStagingQaDue(null)).toBe(false);
    expect(isStagingQaDue({})).toBe(false);
    expect(isStagingQaDue({ due: 1 })).toBe(true);
    expect(isStagingQaDue({ due: 2 })).toBe(true);
    expect(isStagingQaDue({ critiqueOnly: true })).toBe(true);
    expect(nextFor("preview", {}, NEXT, [], 0)).toEqual(["file"]);
    expect(nextFor("preview", {}, NEXT, [], 1)).toEqual(["critique"]);
    expect(nextFor("preview", {}, NEXT, [], 2)).toEqual(["critique"]);

    // renderChecks detects clipping/too-loud audio on disk and includes concrete repair advice
    const clippedFile = path.join(dir, "clipped-audio-qc.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=blue:s=160x90:r=30:d=3",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
      "-af", "volume=+12dB",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clippedFile,
    ]);
    const audioTl: Timeline = {
      name: "clipped",
      fps: 30,
      width: 160,
      height: 90,
      sources: { v: { versionId: "v", name: "V", fps: 30, tc: 0, dur: 300, w: 160, h: 90 } },
      tracks: {
        ...emptyTracks(),
        V1: { name: "V1", items: [{ src: "v", in: 0, len: 90, rec: 0 }] },
        A1: { name: "A1", items: [{ src: "v", in: 0, len: 90, rec: 0 }] },
      },
      markers: [],
    };
    const found = await renderChecks(audioTl, clippedFile, {});
    expect(found.some((f) => /Audio QC \[(CLIPPING|TOO_LOUD)\]/.test(f.why) && /true-peak limiting/i.test(f.why))).toBe(true);

    // Round-1 AI cut whose preview fails Audio QC (even when Vision critique returns ok: true) stays in private staging
    // (previews/), triggers round-1 self-fix (round: 2), and does NOT file in Review until round 2 finishes
    const e = await planned();
    await renderDraftPreview(e);
    // Replace staged preview with the clipping render to trigger deterministic Audio QC failure in round 1
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-i", previewFile(e.id, "v1"),
      "-af", "volume=+18dB",
      "-c:v", "copy", "-c:a", "aac",
      `${previewFile(e.id, "v1")}.hot.mp4`,
    ]);
    const { renameSync } = await import("node:fs");
    renameSync(`${previewFile(e.id, "v1")}.hot.mp4`, previewFile(e.id, "v1"));

    answers = [{ ok: true, fails: [] }];
    await critiqueStep({ edit: e, job: fakeCritiqueJob(e), variant: "v1", signal: new AbortController().signal });
    // Kept in private staging: NOT filed in Review yet; audio-only fast path attenuates tracks directly without invoking fixPlannedCut LLM
    expect(readStep(e.id, "review")).toBeNull();
    expect(fixes).toHaveLength(0);
    const fixedDraft = readDraft(e.id, "v1")!;
    expect(fixedDraft.due).toBe(2);
    expect(fixedDraft.notes.some((n) => /Audio QC auto-fix/i.test(n))).toBe(true);
    expect(fixedDraft.timeline.tracks.A1.items.some((i) => (i.gainDb ?? 0) < 0)).toBe(true);
  }, 120_000);

  it("shifts keys.gain_db on ducked A2 music clips when fixAudioIssues attenuates or boosts music", async () => {
    const { fixAudioIssues } = await import("./critique");
    const tl: Timeline = {
      name: "Ducked A2",
      fps: 30,
      width: 160,
      height: 90,
      sources: {
        song: { versionId: "song", name: "Song", fps: 30, tc: 0, dur: 180, w: 0, h: 0 },
      },
      tracks: {
        ...emptyTracks(),
        A2: {
          name: "A2",
          items: [
            {
              src: "song",
              in: 0,
              len: 180,
              rec: 0,
              gainDb: -12,
              keys: {
                gain_db: [
                  [0, -12, "linear"],
                  [30, -24, "linear"],
                  [90, -24, "linear"],
                  [120, -12, "linear"],
                ],
              },
            } as unknown as Timeline["tracks"]["A2"]["items"][number],
          ],
        },
      },
      markers: [],
    };
    const res = fixAudioIssues(tl, {
      integratedLufs: -12,
      truePeakDbtp: 2.0,
      maxShortTermLufs: -11,
      maxMomentaryLufs: -10,
      lraLu: 4,
      sampled: false,
      issues: [{ code: "CLIPPING", detail: "True peak +2.0 dBTP" }],
    });
    expect(res.changed).toBe(true);
    const a2 = res.timeline.tracks.A2.items[0] as Timeline["tracks"]["A2"]["items"][number] & {
      keys?: { gain_db?: [number, number, string?][] };
    };
    expect(a2.gainDb).toBeCloseTo(-17, 1);
    expect(a2.keys?.gain_db?.map(([, db]) => db)).toEqual([-17, -29, -29, -17]);
  });

  it("fixAudioIssues skips speech tracks on A3..A9 during SFX_SPIKE and only attenuates non-speech SFX", async () => {
    const { fixAudioIssues } = await import("./critique");
    const tl: Timeline = {
      name: "Guest Speech Safe",
      fps: 30,
      width: 1080,
      height: 1920,
      sources: {
        host: { versionId: "host", name: "host.wav", fps: 30, tc: 0, dur: 180, w: 0, h: 0 },
        guest: { versionId: "guest", name: "guest.wav", fps: 30, tc: 0, dur: 180, w: 0, h: 0 },
        pop: { versionId: "pop", name: "pop.wav", fps: 30, tc: 0, dur: 15, w: 0, h: 0 },
      },
      tracks: {
        ...emptyTracks(),
        A1: { name: "Host", items: [{ src: "host", in: 0, len: 180, rec: 0, gainDb: 0 }] },
        A3: { name: "Guest", items: [{ src: "guest", in: 0, len: 180, rec: 0, gainDb: 0 }] },
        A4: { name: "SFX", items: [{ src: "pop", in: 0, len: 15, rec: 60, gainDb: 0 }] },
      },
      markers: [],
    };
    const res = fixAudioIssues(tl, {
      integratedLufs: -16,
      truePeakDbtp: -1.5,
      maxShortTermLufs: -4,
      maxMomentaryLufs: -2,
      lraLu: 5,
      sampled: false,
      issues: [{ code: "SFX_SPIKE", detail: "Spike at 2s", atS: 2.0 }],
    });
    expect(res.changed).toBe(true);
    expect(res.timeline.tracks.A3.items[0]!.gainDb).toBe(0); // Guest voice untouched!
    expect(res.timeline.tracks.A4!.items[0]!.gainDb!).toBeLessThan(0); // SFX attenuated!
  });

  it("holds a talking-cut round-1 draft with SFX_SPIKE before Review, attenuates offending A3 clip, and queues round-2 preview (REM-08)", async () => {
    const e = (await createEdit("mem-a", { name: "Talking SFX Spike", sources: ["ver_a"] }))!;
    const tl: Timeline = {
      name: "Talking Spike",
      fps: 30,
      width: 160,
      height: 90,
      sources: {
        v: { versionId: "v", name: "V", fps: 30, tc: 0, dur: 240, w: 160, h: 90 },
        sfx: { versionId: "sfx", name: "Pop", fps: 30, tc: 0, dur: 18, w: 0, h: 0 },
      },
      tracks: {
        ...emptyTracks(),
        V1: { name: "V1", items: [{ src: "v", in: 0, len: 240, rec: 0, link: "L1" }] },
        A1: { name: "A1", items: [{ src: "v", in: 0, len: 240, rec: 0, link: "L1" }] },
        A3: { name: "A3", items: [{ src: "sfx", in: 0, len: 18, rec: 120, gainDb: 0 }] },
      },
      markers: [],
    };
    await saveDraft(e.id, "v1", { timeline: tl, notes: [], due: 1 });
    const prev = previewFile(e.id, "v1");
    mkdirSync(path.dirname(prev), { recursive: true });
    // Real FFmpeg preview with -16 LUFS steady stereo tone + loud 0.6 s stereo SFX spike at t = 4.0 s
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=#224466:s=160x90:r=30:d=8",
      "-f", "lavfi", "-i", "aevalsrc=sin(2*PI*440*t)|sin(2*PI*440*t):s=48000:d=8",
      "-f", "lavfi", "-i", "aevalsrc=sin(2*PI*1000*t)|sin(2*PI*1000*t):s=48000:d=0.6",
      "-filter_complex",
      "[1:a]volume=-15.5dB[bg];[2:a]volume=-1.5dB,adelay=4000:all=1[sp];[bg][sp]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.841:attack=5:release=50:level=disabled[a]",
      "-map", "0:v", "-map", "[a]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest",
      prev,
    ]);

    answers = [{ ok: true, fails: [] }];
    await critiqueStep({ edit: e, job: fakeCritiqueJob(e), variant: "v1", signal: new AbortController().signal });

    // Held back before Review: not filed yet, A3 clip attenuated, due bumped to 2, preview queued
    expect(readStep(e.id, "review")).toBeNull();
    const repaired = readDraft(e.id, "v1")!;
    expect(repaired.due).toBe(2);
    expect(repaired.timeline.tracks.A3.items[0]!.gainDb!).toBeLessThan(0);
    expect(repaired.notes.some((n) => /Audio QC auto-fix/i.test(n))).toBe(true);
    const queued = db()
      .prepare("SELECT kind FROM edit_jobs WHERE version_id = ? ORDER BY id DESC LIMIT 1")
      .get(`${e.id}:v1`) as { kind: string } | undefined;
    expect(queued?.kind).toBe("preview");
  }, 60_000);

  it("densely samples an 8s animated card end-to-end in critiqueStep without flagging a false static stretch", async () => {
    const e = (await createEdit("mem-a", { name: "Animated Card Critique", sources: ["ver_a"] }))!;
    const tl: Timeline = {
      name: "Animated Card Cut",
      fps: 30,
      width: 160,
      height: 90,
      sources: {
        vo: { versionId: "vo", name: "Voiceover", fps: 30, tc: 0, dur: 240, w: 0, h: 0, mediaKind: "audio" },
        card1: { versionId: "card1", name: "Card 1", fps: 30, tc: 0, dur: 240, w: 160, h: 90, file: "cards/v1/card1.webm" },
      },
      tracks: {
        ...emptyTracks(),
        V2: { name: "V2", items: [{ src: "card1", in: 0, len: 240, rec: 0 }] },
        A1: { name: "A1", items: [{ src: "vo", in: 0, len: 240, rec: 0 }] },
      },
      markers: [],
    };
    await saveDraft(e.id, "v1", { timeline: tl, notes: [], due: 1 });
    const prev = previewFile(e.id, "v1");
    mkdirSync(path.dirname(prev), { recursive: true });
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=s=160x90:r=30:d=8",
      "-f", "lavfi", "-i", "aevalsrc=sin(2*PI*440*t)|sin(2*PI*440*t):s=48000:d=8",
      "-filter_complex", "[1:a]volume=-15.5dB[a]",
      "-map", "0:v", "-map", "[a]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest",
      prev,
    ]);

    answers = [{ ok: true, fails: [] }];
    await critiqueStep({ edit: e, job: fakeCritiqueJob(e), variant: "v1", signal: new AbortController().signal });

    expect(looks).toHaveLength(1);
    expect(looks[0]!.images).toHaveLength(1);
    expect(looks[0]!.user).toContain("· animated card ·");
    expect(looks[0]!.user).toMatch(/picture 1 holds shot 1 \(tiles 1–([3-9]|1[0-2])\b/);
    expect(looks[0]!.user).not.toContain("long static stretch");
  }, 60_000);
});



