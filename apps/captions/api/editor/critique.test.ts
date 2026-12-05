import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditPlan, IndexSource } from "../../contracts/edit-plan";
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
const { critiquePrompt, critiqueStep, described, parseCritique, shotFrames, withFlaws } = await import("./critique");
const { nextFor, placeOf } = await import("./engine");
const { keepBeats, shotLog } = await import("./index");
const { fixPlannedCut } = await import("./plan-fix");
const { previewFile } = await import("./preview");
const { addFeedback, createEdit, readDraft, readEdit, readStep, saveDraft, saveEdit, saveStep } = await import("./store");
const { lastLook } = await import("./plan");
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

  it("round 2 failure still files Draft 1 in Review and never queues another draft", async () => {
    const e = await planned();
    await saveStep(e.id, "shots", { v1: { plan: PLAN, notes: [], round: 2 } });
    await renderDraftPreview(e);
    expect(readDraft(e.id, "v1")!.due).toBe(2);
    answers = [{ ok: false, fails: [{ n: 2, why: TOWN }] }];

    await critiqueStep({ edit: e, job: fakeCritiqueJob(e), variant: "v1", signal: new AbortController().signal });
    expect(looks).toHaveLength(1);
    expect(fixes).toHaveLength(0);
    const d = readDraft(e.id, "v1")!;
    expect(d.due).toBeUndefined();
    expect(d.critique).toEqual({ ok: false, fails: [{ n: 2, why: TOWN, at: 1, dur: 1 }], round: 2 });
    // Draft job stays done (not re-queued) and Review has only version 1 with fails named
    const draftJob = db().prepare("SELECT state FROM edit_jobs WHERE edit_id = ? AND kind = 'draft'").get(e.id) as { state: string } | undefined;
    expect(draftJob?.state).toBe("done");
    const v = (await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions;
    expect(v.map((x) => x.n)).toEqual([1]);
    expect(v[0]!.draft).toEqual({ edit: e.id, name: "v1", by: "mem-a", fails: [{ n: 2, why: TOWN, at: 1, dur: 1 }] });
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

    // Usage limit during self-fix also files Round 1 immediately
    looks = [];
    fixes = [];
    const e2 = await planned();
    answers = [{ ok: false, fails: [{ n: 2, why: TOWN }] }];
    fixAnswer = Object.assign(new MacClaudeError("Your Claude plan's 5-hour limit is reached; it resets 5pm.", "limit"), { limited: { until: clock + 10 ** 9 } });
    expect(await run(e2, "draft")).toEqual(doneAll(["draft", "broll", "post", "preview", "critique", "file"]));
    const line2 = "Not fixed before Review: Your Claude plan's 5-hour limit is reached; it resets 5pm";
    const v2 = (await readMeta(readStep(e2.id, "review")!.v1!.assetId))!.versions;
    expect(v2.map((x) => x.n)).toEqual([1]);
    expect(v2[0]!.draft).toEqual({ edit: e2.id, name: "v1", by: "mem-a", fails: [{ n: 2, why: TOWN, at: 1, dur: 1 }, { n: 0, why: line2 }] });
    expect(readDraft(e2.id, "v1")!.unchecked).toBe(line2);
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

  it("the look carries the workspace's context, so it can tell what the footage is of", async () => {
    const file = path.join(dir, "workshop", "projects", "p-tiny.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ id: "p-tiny", owner: "mem-a", name: "Tiny Acrobatics", audience: "", voice: "", cta: "", notes: "A game about riders at a castle gate.", createdAt: 1, updatedAt: 1 }));
    try {
      const e = await planned();
      await run(e, "draft");
      expect(looks[0]!.user).toMatch(/^Brief:\nA hard edit, 3 seconds\n\nThe workspace's setup:\n[\s\S]*A game about riders at a castle gate\.[\s\S]*\n\nThe person's own words/);
    } finally {
      rmSync(file);
    }
  }, 120_000);
});

describe("the look at a cut around speech before Review", () => {
  it("is looked at shot by shot with what is said, and the render's own problems are named on it", async () => {
    const e = (await createEdit("mem-a", { name: "Tiny Acrobatics talk", sources: ["ver_a"] }))!;
    const src = { versionId: "ver_a", name: "Tiny Acrobatics arena", fps: 30, tc: 0, dur: 300, w: 320, h: 180 };
    // the last shot is a take with no picture (as a recorder's is): the render ends on black
    const t: Timeline = { name: "Talk v1", fps: 30, width: 320, height: 180, sources: { ver_a: src, ver_b: { ...src, versionId: "ver_b", name: "Recorder", w: 0, h: 0 } }, tracks: emptyTracks(), markers: [] };
    const shots = [["ver_a", 0], ["ver_a", 100], ["ver_b", 0]] as const;
    t.tracks.V1.items = shots.map(([s, i], k) => ({ src: s, in: i, len: 30, rec: 30 * k, link: `c${k + 1}` }));
    t.tracks.A1.items = shots.map(([s, i], k) => ({ src: s, in: i, len: 30, rec: 30 * k, link: `c${k + 1}` }));
    await saveDraft(e.id, "v1", { timeline: t, notes: [], due: 1 });
    expect(await run(e, "preview")).toEqual(doneAll(["preview", "critique", "file"]));
    expect(looks).toHaveLength(1);
    expect(looks[0]!.user).toContain('1. 0.00–1.00 s · speaker · "Tiny Acrobatics arena" at 0:00');
    expect(looks[0]!.user).toContain('2. 1.00–2.00 s · speaker · "Tiny Acrobatics arena" at 0:03');
    expect(looks[0]!.user).toContain('3. 2.00–3.00 s · speaker · "Recorder" at 0:00');
    const black = { n: 3, why: "the video ends on black", at: 2, dur: 1 };
    const v = (await readMeta(readStep(e.id, "review")!.v1!.assetId))!.versions;
    expect(v[0]!.draft).toEqual({ edit: e.id, name: "v1", by: "mem-a", fails: [black] });
    expect(readDraft(e.id, "v1")).toMatchObject({ critique: { ok: false, fails: [black] } });
  }, 120_000);

  it("reads the shots its picture shows: a cutaway over the speaker plays where it lies", async () => {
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
  it("takes two frames inside every multi-frame shot and one frame for a 1-frame shot, always later than the one before", () => {
    const f = shotFrames({ fps: 30, shots: [{ at: 0, dur: 1 }, { at: 1, dur: 0.2 }, { at: 1.2, dur: 1 / 30 }, { at: 1.2 + 1 / 30, dur: 10 }] as EditPlan["shots"] });
    expect(f).toEqual([8, 21, 32, 33, 36, 67, 306]);
    // a 1-frame shot at the end of a cut stays within its single frame instead of pushing past the end
    expect(shotFrames({ fps: 30, shots: [{ at: 0, dur: 1 / 30 }] as EditPlan["shots"] })).toEqual([0]);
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

  it("the last look never moves a shot onto a picture the cut already shows or onto another source", async () => {
    // a clip with a black middle stretch (2-4 s) surrounded by clean video: lastLook moves a shot on the black stretch
    // to the next clean moment in the same source whose picture is not already shown (never jumping to another source)
    const mixFile = path.join(dir, "ver_mix.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=2:size=320x180:rate=30",
      "-f", "lavfi", "-i", "color=black:duration=2:size=320x180:rate=30",
      "-f", "lavfi", "-i", "testsrc2=duration=6:size=320x180:rate=30",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", mixFile,
    ]);
    db().exec("INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('a_ver_mix', 'lib_a', 'video', 'Mix', 'mem-a', 0)");
    db().exec("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('ver_mix', 'a_ver_mix', 1, 'libraries/lib_a/v/ver_mix/source', 1, 's_mix', 'ready', 'mem-a', 0)");
    await blobs.put("libraries/lib_a/v/ver_mix/source", mixFile);

    const darkFile = path.join(dir, "ver_dark.mp4");
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:duration=10:size=320x180:rate=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", darkFile]);
    db().exec("INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('a_ver_dark', 'lib_a', 'video', 'Dark', 'mem-a', 0)");
    db().exec("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('ver_dark', 'a_ver_dark', 1, 'libraries/lib_a/v/ver_dark/source', 1, 's_dark', 'ready', 'mem-a', 0)");
    await blobs.put("libraries/lib_a/v/ver_dark/source", darkFile);

    const line = (k: number, action: number, picture: string) => ({ a: k * 2, b: k * 2 + 2, motion: 0.5, action, clear: true, ph: ph(picture) });
    const src = (id: string, dur: number, shots: IndexSource["shots"]): IndexSource => ({ id, title: id, dur, fps: 30, w: 320, h: 180, speech: false, sound: true, shots });
    // shot 1 opens on "gate" (0-2 s); shot 2 lands on black (2-4 s); 4-6 s repeats "gate" so lastLook skips it and moves to "jump" (6-8 s)
    const mix = src("ver_mix", 10, [line(0, 3, "gate"), line(1, 1, "black"), line(2, 5, "gate"), line(3, 2, "jump"), line(4, 1, "rest")]);
    const plan: EditPlan = { ...PLAN, shots: [{ at: 0, dur: 1, src: { source: "ver_mix", inS: 0 }, sound: "full" }, { at: 1, dur: 1, src: { source: "ver_mix", inS: 2 }, sound: "full", why: "dark stretch" }] };
    expect(await lastLook(plan, { sources: [mix] })).toBe(1);
    expect(plan.shots[1]!.src).toEqual({ source: "ver_mix", inS: 6 });
    expect(plan.shots[1]!.why).toBeUndefined();

    // when a clip has no clean moment of its own, lastLook keeps it unchanged rather than jumping to an unrelated source
    const arena = src("ver_a", 10, [line(0, 3, "gate"), line(1, 5, "fight"), line(2, 2, "jump")]);
    const allDark = src("ver_dark", 10, [0, 2, 4, 6, 8].map((a) => ({ a, b: a + 2, motion: 0, action: 1, clear: false })));
    const stuck: EditPlan = { ...PLAN, shots: [{ at: 0, dur: 1, src: { source: "ver_a", inS: 0 }, sound: "full" }, { at: 1, dur: 1, src: { source: "ver_dark", inS: 0 }, sound: "full", why: "keep me" }] };
    expect(await lastLook(stuck, { sources: [arena, allDark] })).toBe(0);
    expect(stuck.shots[1]!).toMatchObject({ src: { source: "ver_dark", inS: 0 }, why: "keep me" });
  }, 60_000);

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
});
