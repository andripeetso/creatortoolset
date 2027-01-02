import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Edit, EditSummary, Timeline } from "../../contracts/editor";
import { toNle } from "../../src/lib/nle/draft";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-routes-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-routes-test-secret";

const SHARED_PROJECT_ID = "22222222-0000-4000-8000-000000000002";
mkdirSync(path.join(dir, "workshop", "projects"), { recursive: true });
writeFileSync(
  path.join(dir, "workshop", "projects", `${SHARED_PROJECT_ID}.json`),
  JSON.stringify({ id: SHARED_PROJECT_ID, owner: "maker", name: "Shared Brand", createdAt: 1, updatedAt: 1 }),
);
writeFileSync(
  path.join(dir, "workspaces.json"),
  JSON.stringify({
    workspaces: [
      {
        id: "maker",
        name: "Maker Team",
        plan: "team",
        comped: false,
        createdAt: 0,
        members: [
          { username: "maker", role: "owner", ai: "own", budgetUsd: 0, joinedAt: 0 },
          { username: "teammate", role: "member", ai: "own", budgetUsd: 0, joinedAt: 0, workspaces: [SHARED_PROJECT_ID] },
        ],
      },
    ],
    invites: [],
    spend: {},
  }),
);

vi.mock("../assistant", async (real) => {
  const m = await real<typeof import("../assistant")>();
  return {
    ...m,
    canStartEditTurn: vi.fn(m.canStartEditTurn),
    startEditTurn: vi.fn(m.startEditTurn),
  };
});

const { createUser, findUser, newApiKey, setOff, setRead } = await import("../users");
const { canStartEditTurn, startEditTurn } = await import("../assistant");
const app = (await import("../boot")).default;
// A loaded plug-in that replaces /api/editor answers the root itself, so these tests (which drive the built-in root) run only without one.
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { storageFilePath } = await import("../lib/storage");
const { libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const { NeedsKey } = await import("../library/transcribe");
const { STEPS, tick } = await import("./worker");
const { editDir, readDraft, readStep, saveDraft, saveFiled, saveStep } = await import("./store");
const { emptyTracks } = await import("./timeline");
const { readCards, saveCards } = await import("./cards/state");

const cookies: Record<string, string> = {};
async function login(username: string) {
  setOff(createUser(username, "password1", { role: "user" }), []);
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "password1" }),
  });
  cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
}
const call = (user: string, method: string, url: string, body?: unknown) =>
  app.request(url, {
    method,
    headers: { cookie: cookies[user]!, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const json = async <T = any>(r: Response | Promise<Response>): Promise<T> => (await r).json() as Promise<T>;
const create = (user: string, sources: string[], extra: object = {}) => call(user, "POST", "/api/editor", { name: "Hook test", sources, ...extra });
const jobState = (id: number) => libraryDb().prepare("SELECT state, error FROM edit_jobs WHERE id = ?").get(id) as { state: string; error: string | null };
/** Runs queued steps until the queue is empty. */
const drain = async () => {
  while (await tick(10 ** 13));
};

beforeAll(async () => {
  for (const u of ["maker", "other"]) await login(u);
  libraryDb().exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_a', 'maker', 'A', 'local', '{"upload":"all"}', 0), ('lib_b', 'other', 'B', 'local', '{}', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES
      ('ast_a1', 'lib_a', 'video', 'Take 1', 'maker', 0, NULL), ('ast_a2', 'lib_a', 'video', 'Take 2', 'maker', 0, NULL),
      ('ast_t', 'lib_a', 'video', 'Old', 'maker', 0, 1), ('ast_b', 'lib_b', 'video', 'Theirs', 'other', 0, NULL);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES
      ('ver_a1', 'ast_a1', 1, 'k1', 1, 'x1', 'ready', 'maker', 0), ('ver_a2', 'ast_a2', 1, 'k2', 1, 'x2', 'ready', 'maker', 0),
      ('ver_t', 'ast_t', 1, 'k3', 1, 'x3', 'ready', 'maker', 0), ('ver_b', 'ast_b', 1, 'k4', 1, 'x4', 'ready', 'other', 0);
    INSERT INTO collections (id, library_id, name, kind, created_at) VALUES ('col_b', 'lib_b', 'B-roll', 'manual', 0);
  `);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(rootReplaced)("AI Editor: edits and who sees them", () => {
  it("refuses footage the creator can't read, from another account, or across two: 404 like a missing one", async () => {
    expect((await create("maker", ["ver_t"])).status).toBe(404); // in the trash
    expect((await create("maker", ["ver_b"])).status).toBe(404); // another account's library
    expect((await create("maker", ["ver_a1", "ver_b"])).status).toBe(404);
    expect((await create("maker", ["ver_nope"])).status).toBe(404);
    expect((await create("maker", ["ver_a1"], { brollCollectionId: "col_b" })).status).toBe(404);
    expect((await create("maker", [])).status).toBe(404);
  });

  it("makes an edit with clamped settings and lists it for its creator only", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1", "ver_a2"], { versions: 25, targetS: -5 }));
    const e = await json<Edit>(call("maker", "GET", `/api/editor/${id}`));
    expect(e).toMatchObject({ name: "Hook test", sources: ["ver_a1", "ver_a2"], versions: 20, targetS: 0, workspaceId: "maker", jobs: [] });

    const names = async (user: string) => (await json<EditSummary[]>(call(user, "GET", "/api/editor"))).map((s) => s.createdBy).sort();
    expect(await names("maker")).toEqual(["maker"]);
    expect(await names("other")).toEqual([]);
    expect((await call("other", "GET", `/api/editor/${id}`)).status).toBe(404);
  });

  it("an edit carries the language spoken in it: set, changed, cleared back to the person's; a word that is no code is ignored", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"], { languages: ["et", "et"] }));
    const get = async () => (await json<Edit>(call("maker", "GET", `/api/editor/${id}`))).languages;
    expect(await get()).toEqual(["et"]);
    await call("maker", "PATCH", `/api/editor/${id}`, { languages: ["Estonian"] });
    expect(await get()).toEqual(["et"]);
    await call("maker", "PATCH", `/api/editor/${id}`, { languages: ["fi"] });
    expect(await get()).toEqual(["fi"]);
    await call("maker", "PATCH", `/api/editor/${id}`, { languages: null });
    expect(await get()).toEqual([]);
    // once analyze has run, changing the spoken language re-queues analyze so the footage is read in that language
    enqueueJob(libraryDb(), "maker", `${id}:`, "analyze", "maker", false, "edit_jobs");
    libraryDb().prepare("UPDATE edit_jobs SET state = 'done' WHERE edit_id = ? AND kind = 'analyze'").run(id);
    const after = await json<Edit>(call("maker", "PATCH", `/api/editor/${id}`, { languages: ["fi"] }));
    expect(after.jobs).toMatchObject([{ kind: "analyze", state: "queued" }]);
    // patching the same language again does not re-queue a done analyze
    libraryDb().prepare("UPDATE edit_jobs SET state = 'done' WHERE edit_id = ? AND kind = 'analyze'").run(id);
    const same = await json<Edit>(call("maker", "PATCH", `/api/editor/${id}`, { languages: ["fi"] }));
    expect(same.jobs).toMatchObject([{ kind: "analyze", state: "done" }]);
    // changing language while analyze is already running stops it and queues it again
    libraryDb().prepare("UPDATE edit_jobs SET state = 'running' WHERE edit_id = ? AND kind = 'analyze'").run(id);
    const mid = await json<Edit>(call("maker", "PATCH", `/api/editor/${id}`, { languages: ["sv"] }));
    expect(mid.jobs).toMatchObject([{ kind: "analyze", state: "queued" }]);
  });

  it("the creator runs, stops and deletes an edit; nobody else reaches it", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    expect((await call("other", "POST", `/api/editor/${id}/run`, {})).status).toBe(404);
    expect((await call("other", "PATCH", `/api/editor/${id}`, { name: "x" })).status).toBe(404);
    const ran = await json<Edit>(call("maker", "POST", `/api/editor/${id}/run`, {}));
    expect(ran.jobs).toMatchObject([{ kind: "analyze", variant: "", state: "queued" }]);
    expect((await call("other", "POST", `/api/editor/${id}/stop`)).status).toBe(404);
    const stopped = await json<Edit>(call("maker", "POST", `/api/editor/${id}/stop`));
    expect(stopped.jobs).toMatchObject([{ state: "failed", error: "Stopped" }]);
    // the list says it was stopped, so Home does not call it a failure
    expect((await json<EditSummary[]>(call("maker", "GET", "/api/editor"))).find((s) => s.id === id)?.last).toEqual({ id: expect.any(Number), kind: "analyze", state: "failed", stopped: true });
    expect((await call("maker", "DELETE", `/api/editor/${id}`)).status).toBe(200);
    expect((await call("maker", "GET", `/api/editor/${id}`)).status).toBe(404);
  });

  it("the creator sets a source's eye line; nobody else can, a source not in the edit is 404, a y off the picture 400", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    expect((await json<Edit>(call("maker", "GET", `/api/editor/${id}`))).eyeline).toEqual({});
    expect((await json<Edit>(call("maker", "PUT", `/api/editor/${id}/eyeline/ver_a1`, { y: 0.3 }))).eyeline).toEqual({ ver_a1: 0.3 });
    expect((await call("other", "PUT", `/api/editor/${id}/eyeline/ver_a1`, { y: 0.4 })).status).toBe(404);
    expect((await call("maker", "PUT", `/api/editor/${id}/eyeline/ver_a2`, { y: 0.4 })).status).toBe(404);
    expect((await call("maker", "PUT", `/api/editor/${id}/eyeline/ver_a1`, { y: 1.5 })).status).toBe(400);
    expect((await call("maker", "GET", `/api/editor/${id}/drafts/v1`)).status).toBe(404);
  });

  it("PUT lines changes a version's takes and order and redrafts only it, with no AI; a take the line lacks is 400", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    const t = (first: number, score: number) => ({ first, last: first, score });
    const lines = [
      { id: "L1", text: "we roll", takes: [t(1, 1), t(3, 0.8)] },
      { id: "L2", text: "join us", takes: [t(2, 1), t(4, 0.7)] },
    ];
    const plans = [
      { name: "v1", title: "A", lines: [{ line: "L1", take: t(1, 1) }, { line: "L2", take: t(2, 1) }] },
      { name: "v2", title: "B", lines: [{ line: "L1", take: t(3, 0.8) }, { line: "L2", take: t(4, 0.7) }] },
    ];
    await saveStep(id, "plan", { lines, plans, notes: [] });
    await saveStep(id, "analysis", { sentences: [{ n: 1, src: "ver_a1", text: "we roll", s: 0.5, e: 1, w0: 0, w1: 1 }], notes: [] });
    expect(await json(call("maker", "GET", `/api/editor/${id}/sentences`))).toMatchObject([{ n: 1, s: 0.5 }]);

    const body = { plans: [{ name: "v2", lines: [{ line: "L2", take: { first: 2, last: 2 } }, { line: "L1", take: { first: 3, last: 3 } }] }] };
    expect((await call("other", "PUT", `/api/editor/${id}/lines`, body)).status).toBe(404);
    expect((await call("maker", "PUT", `/api/editor/${id}/lines`, { plans: [{ name: "v2", lines: [{ line: "L1", take: { first: 2, last: 2 } }] }] })).status).toBe(400);
    expect((await call("maker", "PUT", `/api/editor/${id}/lines`, { plans: [{ name: "v9", lines: body.plans[0]!.lines }] })).status).toBe(400);
    const e = await json<Edit>(call("maker", "PUT", `/api/editor/${id}/lines`, body));
    expect(e.plans[0]).toEqual(plans[0]);
    expect(e.plans[1]!.lines).toEqual([{ line: "L2", take: t(2, 1) }, { line: "L1", take: t(3, 0.8) }]);
    expect(e.jobs.map((j) => [j.kind, j.variant, j.state])).toEqual([["draft", "v2", "queued"]]);
    expect(readStep(id, "plan")!.plans[1]!.title).toBe("B");
  });

  it("POST drafts/:name/review queues the version's preview for the creator only; no draft is 404", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/review`)).status).toBe(404);
    await saveDraft(id, "v1", { timeline: {} as never, notes: [] });
    expect((await call("other", "POST", `/api/editor/${id}/drafts/v1/review`)).status).toBe(404);
    const e = await json<Edit>(call("maker", "POST", `/api/editor/${id}/drafts/v1/review`));
    expect(e.jobs.map((j) => [j.kind, j.variant, j.state])).toEqual([["preview", "v1", "queued"]]);
    expect(e.previews).toEqual({});
    await call("maker", "POST", `/api/editor/${id}/stop`);
  });

  it("POST drafts/:name/cut cuts Review's timeline edits into the draft and queues its next version; the edits as made, or none", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    await call("maker", "POST", `/api/editor/${id}/stop`);
    const tracks = emptyTracks();
    for (const k of [0, 1, 2]) {
      tracks.V1.items.push({ src: "ver_a1", in: k * 100, len: 30, rec: k * 30, link: `c${k}` });
      tracks.A1.items.push({ src: "ver_a1", in: k * 100, len: 30, rec: k * 30, link: `c${k}` });
    }
    const timeline = { name: "Hook v1", fps: 30, width: 1080, height: 1920, tracks, markers: [], sources: { ver_a1: { versionId: "ver_a1", name: "Take", fps: 30, tc: 0, dur: 900, w: 1080, h: 1920 } } };
    await saveDraft(id, "v1", { timeline, notes: ["A note the draft step wrote"] });
    const cut = (body: object, user = "maker") => call(user, "POST", `/api/editor/${id}/drafts/v1/cut`, body);
    const edits = [{ key: "V1:30", label: "Second line", remove: true }, { key: "V1:60", label: "Third line", head: -10 }];
    // not filed in Review yet, then filed as version 2 of its Review video
    expect((await cut({ asset: "rev-1", n: 2, edits })).status).toBe(409);
    await saveStep(id, "review", { v1: { assetId: "rev-1", n: 2 } });
    expect(await json(cut({ asset: "rev-1", n: 2, edits }))).toMatchObject({ code: "conflict", error: expect.stringContaining("filed before") });
    await saveFiled(id, "rev-1", 2, { variant: "v1", timeline });
    expect((await cut({ asset: "rev-1", n: 2, edits }, "other")).status).toBe(404);
    // an older version's edits, no edits, and an edit that can't be made change nothing
    expect((await cut({ asset: "rev-1", n: 1, edits })).status).toBe(409);
    expect((await cut({ asset: "rev-1", n: 2, edits: [] })).status).toBe(400);
    const refused = await cut({ asset: "rev-1", n: 2, edits: [...edits, { key: "V1:0", label: "First shot", head: 60 }] });
    expect(refused.status).toBe(400);
    expect((await json(refused)).error).toBe("First shot: no more footage there");
    expect(readDraft(id, "v1")!.timeline.tracks.V1.items).toHaveLength(3);

    const e = await json<Edit>(cut({ asset: "rev-1", n: 2, edits }));
    expect(e.jobs.filter((j) => j.state === "queued").map((j) => [j.kind, j.variant])).toEqual([["post", "v1"]]);
    const d = readDraft(id, "v1")!;
    expect(d.timeline.tracks.V1.items.map((i) => [i.rec, i.len, i.in])).toEqual([[0, 30, 0], [30, 20, 210]]);
    expect(d.notes).toEqual(["A note the draft step wrote", "Cut by hand in Review: 2 timeline edits on version 2 (Second line on V1: taken out with its voice, what follows moves up; Third line on V1: 10 f off the start)"]);
    // while that version is being made, a second cut waits
    expect(await json(cut({ asset: "rev-1", n: 2, edits }))).toMatchObject({ code: "conflict", error: "This version is still being made" });
    await call("maker", "POST", `/api/editor/${id}/stop`);
  });

  it("export refuses a version whose newest post step did not finish, and takes it again once post is done", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a2"]));
    await saveDraft(id, "v1", { timeline: { sources: { ver_a2: {} }, tracks: {}, markers: [], fps: 25, width: 1080, height: 1920, name: "v1" } as never, notes: [] });
    enqueueJob(libraryDb(), "ws", `${id}:v1`, "post", "maker", true, "edit_jobs");
    libraryDb().prepare("UPDATE edit_jobs SET state = 'failed' WHERE edit_id = ? AND kind = 'post'").run(id);
    const refused = await call("maker", "GET", `/api/editor/${id}/drafts/v1/export?format=otio`);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe("Post-processing did not finish on this version: run it again before exporting");
    // nor is a preview made from the older copies (it would be filed in Review as this cut)
    const { previewStep } = await import("./preview");
    const { readEdit } = await import("./store");
    await expect(previewStep({ edit: readEdit(id)!, variant: "v1", signal: new AbortController().signal } as never)).rejects.toThrow("Post-processing did not finish");
    libraryDb().prepare("UPDATE edit_jobs SET state = 'done' WHERE edit_id = ? AND kind = 'post'").run(id);
    // past the hold (this fixture's source has no file, so the export itself goes no further)
    expect((await call("maker", "GET", `/api/editor/${id}/drafts/v1/export?format=otio`)).status).not.toBe(409);
  });

  it("export reads the footage again: a source trashed since is 404, no links or download URLs made", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a2"]));
    await saveDraft(id, "v1", { timeline: { sources: { ver_a2: {} } } as never, notes: [] });
    libraryDb().prepare("UPDATE assets SET trashed_at = 1 WHERE id = 'ast_a2'").run();
    try {
      expect((await call("maker", "GET", `/api/editor/${id}/drafts/v1/export?format=otio`)).status).toBe(404);
      expect((await call("other", "GET", `/api/editor/${id}/drafts/v1/export`)).status).toBe(404);
    } finally {
      libraryDb().prepare("UPDATE assets SET trashed_at = NULL WHERE id = 'ast_a2'").run();
    }
  });

  it("is 403 for an account with the AI Editor switched off", async () => {
    findUser("other")!.off = ["editor"];
    const res = await call("other", "GET", "/api/editor");
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({ code: "TOOL_ACCESS" });
    findUser("other")!.off = [];
  });

  it("set to Read, the AI Editor opens but refuses every change (READ_ONLY)", async () => {
    findUser("other")!.read = ["editor"];
    try {
      expect((await call("other", "GET", "/api/editor")).status).toBe(200);
      const res = await call("other", "POST", "/api/editor", { sources: ["ver_a1"] });
      expect(res.status).toBe(403);
      expect(await json(res)).toMatchObject({ code: "READ_ONLY" });
    } finally {
      findUser("other")!.read = [];
    }
  });
});

describe.skipIf(rootReplaced)("AI Editor: the worker", () => {
  it("parks a step that names no account, and a whole-edit B-roll step (no draft) does nothing and is done", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    enqueueJob(libraryDb(), "maker", `${id}:`, "broll", null, false, "edit_jobs");
    await drain();
    const [job] = (await json<Edit>(call("maker", "GET", `/api/editor/${id}`))).jobs;
    expect(job).toMatchObject({ state: "needs_key", error: expect.stringMatching(/names no account/) });

    await call("maker", "POST", `/api/editor/${id}/run`, { from: "broll" }); // as the creator now
    await drain();
    expect(jobState(job!.id)).toEqual({ state: "done", error: null });
  });

  it("runs a step as the creator, queues the next one, parks on a missing key, and Retry queues it again", async () => {
    const seen: string[] = [];
    const real = { ...STEPS };
    STEPS.analyze = async ({ job }) => void seen.push(`analyze:${job.actor}`);
    STEPS.script = async () => {
      throw new NeedsKey("Add your Anthropic key in Settings → API keys");
    };
    try {
      const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
      await call("maker", "POST", `/api/editor/${id}/run`, { from: "analyze" });
      await drain();
      const jobs = (await json<Edit>(call("maker", "GET", `/api/editor/${id}`))).jobs;
      expect(seen).toEqual(["analyze:maker"]);
      expect(jobs.map((j) => [j.kind, j.state])).toEqual([["analyze", "done"], ["script", "needs_key"]]);
      expect(jobs[1]!.error).toMatch(/Anthropic key/);

      const retried = await json<Edit>(call("maker", "POST", `/api/editor/${id}/jobs/${jobs[1]!.id}/retry`));
      expect(retried.jobs[1]!.state).toBe("queued");
    } finally {
      Object.assign(STEPS, real);
      await drain();
    }
  });

  it("checks the footage again at every step: a source trashed since fails the step", async () => {
    const real = STEPS.analyze;
    STEPS.analyze = async () => {};
    try {
      const { id } = await json<{ id: string }>(create("maker", ["ver_a2"]));
      libraryDb().prepare("UPDATE assets SET trashed_at = 1 WHERE id = 'ast_a2'").run();
      await call("maker", "POST", `/api/editor/${id}/run`, {});
      await drain();
      expect((await json<Edit>(call("maker", "GET", `/api/editor/${id}`))).jobs[0]).toMatchObject({ state: "failed", error: expect.stringMatching(/cannot be read by this account/) });
    } finally {
      STEPS.analyze = real!;
      libraryDb().prepare("UPDATE assets SET trashed_at = NULL WHERE id = 'ast_a2'").run();
    }
  });
});

describe.skipIf(rootReplaced)("Editor: projects, versions and the timeline page", () => {
  const take = (n: number) => ({ versionId: "ver_a1", name: "Take", fps: 30, tc: 0, dur: 900 + n, w: 1080, h: 1920 });
  const cutOf = () => {
    const tracks = emptyTracks();
    for (const k of [0, 1]) {
      tracks.V1.items.push({ src: "ver_a1", in: k * 100, len: 30, rec: k * 30, link: `c${k}` });
      tracks.A1.items.push({ src: "ver_a1", in: k * 100, len: 30, rec: k * 30, link: `c${k}` });
    }
    return { name: "Tiny v1", fps: 30, width: 1080, height: 1920, tracks, markers: [], sources: { ver_a1: take(0) } };
  };
  const made = async (name = "Tiny cartwheel") => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"], { name }));
    await call("maker", "POST", `/api/editor/${id}/stop`);
    return id;
  };
  const stopAll = (id: string) => call("maker", "POST", `/api/editor/${id}/stop`);
  const queued = (e: Edit) => e.jobs.filter((j) => j.state === "queued").map((j) => [j.kind, j.variant]);

  it("files the versions of one video into one project folder when they are made; the list counts versions and shows the newest still", async () => {
    const a = await made("Tiny Flip");
    const b = await made("Tiny Flip 25s v2");
    const { read } = await import("../folders");
    const d = await read("editor", "maker");
    expect(d.items[a]).toBeTruthy();
    expect(d.items[b]).toBe(d.items[a]);
    // (cut from the same take as the other edits here, so they all share that video's folder: projects.test.ts names it)
    await saveDraft(a, "v1", { timeline: cutOf(), notes: [] });
    await saveDraft(a, "v2", { timeline: cutOf(), notes: [] });
    await saveStep(a, "review", { v1: { assetId: "rev-old", n: 1 }, v2: { assetId: "rev-new", n: 3 } });
    await saveFiled(a, "rev-old", 1, { variant: "v1", timeline: cutOf() });
    await new Promise((r) => setTimeout(r, 15));
    await saveFiled(a, "rev-new", 3, { variant: "v2", timeline: cutOf() });
    const row = async () => (await json<EditSummary[]>(call("maker", "GET", "/api/editor"))).find((s) => s.id === a)!;
    expect(await row()).toMatchObject({ versionCount: 2, still: { asset: "rev-new", n: 3 } });
    // a deleted version is off the count and the still; Undo brings it back
    expect(await json(call("maker", "PATCH", `/api/editor/${a}/versions/v2`, { trashed: true }))).toEqual({ v2: { trashedAt: expect.any(Number) } });
    expect(await row()).toMatchObject({ versionCount: 1, still: { asset: "rev-old", n: 1 } });
    expect(await json(call("maker", "PATCH", `/api/editor/${a}/versions/v2`, { trashed: false }))).toEqual({});
  });

  it("renames a version (\"\" takes the name off), refuses others and a version that is not there; GET shows the marks", async () => {
    const id = await made();
    await saveDraft(id, "v1", { timeline: cutOf(), notes: [] });
    expect((await call("maker", "PATCH", `/api/editor/${id}/versions/v4`, { label: "x" })).status).toBe(404);
    expect((await call("other", "PATCH", `/api/editor/${id}/versions/v1`, { label: "x" })).status).toBe(404);
    expect((await call("maker", "PATCH", `/api/editor/${id}/versions/v1`, { label: 5 })).status).toBe(400);
    expect(await json(call("maker", "PATCH", `/api/editor/${id}/versions/v1`, { label: "  Hook first  " }))).toEqual({ v1: { label: "Hook first" } });
    expect((await json<Edit>(call("maker", "GET", `/api/editor/${id}`))).marks).toEqual({ v1: { label: "Hook first" } });
    expect(await json(call("maker", "PATCH", `/api/editor/${id}/versions/v1`, { label: "" }))).toEqual({});
  });

  it("duplicates a version as the next free one, named its copy, and makes its post-processing and preview; no draft is 404", async () => {
    const id = await made();
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/duplicate`)).status).toBe(404);
    await saveDraft(id, "v1", { timeline: cutOf(), notes: ["a note"], due: 1 });
    await saveDraft(id, "v2", { timeline: cutOf(), notes: [] });
    await call("maker", "PATCH", `/api/editor/${id}/versions/v1`, { label: "Hook first" });
    expect((await call("other", "POST", `/api/editor/${id}/drafts/v1/duplicate`)).status).toBe(404);
    const res = await call("maker", "POST", `/api/editor/${id}/drafts/v1/duplicate`);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ name: "v3" });
    expect(readDraft(id, "v3")).toEqual({ timeline: { ...cutOf(), name: "Tiny v3" }, notes: ["a note"] });
    const e = await json<Edit>(call("maker", "GET", `/api/editor/${id}`));
    expect(e.marks?.v3).toEqual({ label: "Hook first copy" });
    expect(queued(e)).toEqual([["post", "v3"]]);
    // the list's Open timeline opens the version written last, not the highest number
    const newest = async () => (await json<EditSummary[]>(call("maker", "GET", "/api/editor"))).find((x) => x.id === id)?.newest;
    expect(await newest()).toBe("v3");
    utimesSync(path.join(dir, "editor", id, "drafts", "v1.json"), new Date(), new Date(Date.now() + 60_000));
    expect(await newest()).toBe("v1");
    await stopAll(id);
  });

  it("a cut made by hand that a run replaced is kept: the draft says so and restore brings it back; a cut in Review never starts from the one before it", async () => {
    const id = await made();
    const hand = { timeline: cutOf(), notes: ["Cut by hand on the timeline: the whole timeline saved"] };
    await saveDraft(id, "v1", hand);
    const draft = () => json<{ handCut: number | null }>(call("maker", "GET", `/api/editor/${id}/drafts/v1`));
    const restore = (user = "maker") => call(user, "POST", `/api/editor/${id}/drafts/v1/restore`);
    // the person's own cut still: nothing to restore
    expect((await draft()).handCut).toBeNull();
    expect((await restore()).status).toBe(404);
    // Review has the cut before the hand one, whose own render never got there: an edit made in Review is refused, not cut into the old one
    await saveStep(id, "review", { v1: { assetId: "rev-h", n: 1 } });
    await saveFiled(id, "rev-h", 1, { variant: "v1", timeline: { ...cutOf(), name: "Before" } });
    const inReview = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cut`, { asset: "rev-h", n: 1, edits: [{ key: "V1:30", label: "Second line", remove: true }] });
    expect(inReview.status).toBe(409);
    expect(readDraft(id, "v1")).toEqual(hand);
    // a run's draft takes its place, and a later step of the run saves that one again
    await saveDraft(id, "v1", { timeline: { ...cutOf(), name: "The run's" }, notes: [], due: 1 });
    await saveDraft(id, "v1", { ...readDraft(id, "v1")!, notes: ["a note"] });
    expect((await draft()).handCut).toBe(1);
    expect((await restore("other")).status).toBe(404);
    expect(queued(await json<Edit>(restore()))).toEqual([["post", "v1"]]);
    expect(readDraft(id, "v1")).toEqual(hand);
    expect((await restore()).status).toBe(409);
    await stopAll(id);
    expect((await draft()).handCut).toBeNull();
  });

  it("a run drafts the planned versions and takes away the ones no longer planned, never one the person cut by hand, named or copied", async () => {
    const id = await made();
    const { draftStep } = await import("./timeline");
    const { draftNames, readEdit } = await import("./store");
    await saveStep(id, "plan", { lines: [], plans: [{ name: "v1", title: "A", lines: [] }], notes: [] });
    await saveDraft(id, "v2", { timeline: cutOf(), notes: [] });
    await saveDraft(id, "v3", { timeline: cutOf(), notes: ["Cut by hand on the timeline: the whole timeline saved"] });
    await saveDraft(id, "v4", { timeline: cutOf(), notes: [] });
    await call("maker", "PATCH", `/api/editor/${id}/versions/v4`, { label: "Hook first copy" });
    await draftStep({ edit: readEdit(id)!, job: { actor: "maker" } as never, variant: "", signal: new AbortController().signal });
    expect(draftNames(id)).toEqual(["v3", "v4"]);
    await stopAll(id);
  });

  it("the timeline page: a draft's view and the Review version it is; edits cut in without a Review version; a changed draft renders as it is", async () => {
    const id = await made();
    const timeline = cutOf();
    await saveDraft(id, "v1", { timeline, notes: ["Cut by hand in Review: 1 timeline edit on version 1"] });
    const draft = async () => json<{ view: { tracks: { id: string; items: { key: string }[] }[] }; filed: unknown }>(call("maker", "GET", `/api/editor/${id}/drafts/v1`));
    let d = await draft();
    expect(d.view.tracks.find((t) => t.id === "V1")!.items.map((i) => i.key)).toEqual(["V1:0", "V1:30"]);
    expect(d.filed).toBeNull();
    await saveStep(id, "review", { v1: { assetId: "33333333-0000-4000-8000-0000000000a1", n: 2 } });
    await saveFiled(id, "33333333-0000-4000-8000-0000000000a1", 2, { variant: "v1", timeline });
    expect((await draft()).filed).toEqual({ assetId: "33333333-0000-4000-8000-0000000000a1", n: 2 });
    // Review has that cut as approved: changing the cut says so there at once, not when the next draft lands
    const metaFile = path.join(dir, "review", "33333333-0000-4000-8000-0000000000a1", "meta.json");
    mkdirSync(path.dirname(metaFile), { recursive: true });
    writeFileSync(metaFile, JSON.stringify({ id: "33333333-0000-4000-8000-0000000000a1", name: "Tiny Acrobatics", owner: "maker", createdAt: 1, updatedAt: 1, approval: { status: "approved" }, versions: [], links: [] }));
    const cut = (body: object) => call("maker", "POST", `/api/editor/${id}/drafts/v1/cut`, body);
    // the draft is what Review has: nothing to render without edits
    expect((await cut({ edits: [] })).status).toBe(400);
    const e = await json<Edit>(cut({ edits: [{ key: "V1:30", label: "Second line", remove: true }] }));
    expect(queued(e)).toEqual([["post", "v1"]]);
    expect((JSON.parse(readFileSync(metaFile, "utf8")) as { approval: { status: string } }).approval.status).toBe("changes");
    const after = readDraft(id, "v1")!;
    expect(after.timeline.tracks.V1.items.map((i) => i.rec)).toEqual([0]);
    const handNotes = ["Cut by hand in Review: 1 timeline edit on version 1", "Cut by hand on the timeline: 1 timeline edit (Second line on V1: taken out with its voice, what follows moves up)"];
    expect(after.notes).toEqual(handNotes);
    expect(await json(cut({ edits: [] }))).toMatchObject({ error: "This version is still being made" });
    await stopAll(id);
    // changed since Review: no edits renders it as it is, with no new revision
    expect((await draft()).filed).toBeNull();
    expect(queued(await json<Edit>(cut({ edits: [] })))).toEqual([["post", "v1"]]);
    expect(readDraft(id, "v1")!.notes).toEqual(handNotes);
    await stopAll(id);
    // an AI key's cut (a chat's editor_cut) is noted as the AI's; the last five cut notes stay, other notes too
    const cuts = [1, 2, 3, 4, 5].map((k) => `Cut by hand on the timeline: cut ${k}`);
    await saveDraft(id, "v1", { ...readDraft(id, "v1")!, notes: ["a note", ...cuts] });
    const byKey = await app.request(`/api/editor/${id}/drafts/v1/cut`, {
      method: "POST",
      headers: { authorization: `Bearer ${newApiKey(findUser("maker")!, "full")}`, "content-type": "application/json" },
      body: JSON.stringify({ edits: [{ key: "V1:0", label: "First line", head: -10 }] }),
    });
    expect(byKey.status).toBe(200);
    expect(readDraft(id, "v1")!.notes).toEqual(["a note", ...cuts.slice(1), "Cut by the AI on the timeline: 1 timeline edit (First line on V1: 10 f off the start)"]);
    await stopAll(id);
  });

  it("an empty timeline: an edit with no footage and v1; a clip as the editor lays it, with its sound or none", async () => {
    libraryDb().prepare("UPDATE asset_versions SET probe = ? WHERE id = 'ver_a1'").run(JSON.stringify({ duration: 2, width: 1920, height: 1080, fps: 25, rotation: 0, format: "mp4", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" }));
    const res = await call("maker", "POST", "/api/editor/empty", { name: "Tiny blank" });
    expect(res.status).toBe(201);
    const { id, draft } = (await res.json()) as { id: string; draft: string };
    expect(draft).toBe("v1");
    const e = await json<Edit>(call("maker", "GET", `/api/editor/${id}`));
    expect(e).toMatchObject({ name: "Tiny blank", sources: [], drafts: ["v1"], jobs: [], workspaceId: "maker", handMade: true });
    // the list says its card opens the timeline: made by hand, and which version
    expect((await json<EditSummary[]>(call("maker", "GET", "/api/editor"))).find((x) => x.id === id)).toMatchObject({ handMade: true, newest: "v1", versionCount: 1 });
    expect(readDraft(id, "v1")!.timeline).toMatchObject({ fps: 25, width: 1080, height: 1920, sources: {} });
    const clip = (c: string, user = "maker") => call(user, "GET", `/api/editor/${id}/clips/${c}`);
    expect((await clip("ver_b")).status).toBe(404); // another workspace's
    expect((await clip("ver_a1", "other")).status).toBe(404);
    expect((await clip("ver_a2")).status).toBe(409); // no probe yet
    expect(await json(clip("ver_a1"))).toEqual({ source: { versionId: "ver_a1", name: "Take 1", fps: 25, tc: 0, dur: 50, w: 1920, h: 1080 }, sound: true });
  });

  it("the editor's whole timeline: judged, kept with every field it doesn't know; unsupported versions and tracks refused", async () => {
    const id = await made();
    const timeline = { ...cutOf(), speakers: [{ rec: 0, len: 30, speaker: 1 }] };
    // gain on a picture clip: not drawn, but the draft came with it, so it stays
    Object.assign(timeline.tracks.V1.items[0]!, { gainDb: -3, zoom: 1.2, fx: [{ kind: "shake" }] });
    await saveDraft(id, "v1", { timeline, notes: [] });
    const { rendersOf } = await import("./preview");
    const gotDraft = await json<{ renders: unknown; size?: { w: number; h: number }; rhythm?: string }>(call("maker", "GET", `/api/editor/${id}/drafts/v1`));
    expect(gotDraft.renders).toEqual(rendersOf(timeline));
    expect(gotDraft.size).toMatchObject({ w: 1080, h: 1920 });
    expect(typeof gotDraft.rhythm).toBe("string");
    expect(gotDraft.rhythm!.length).toBeGreaterThan(0);
    expect(rendersOf(timeline).edj_version).toBe(2);
    expect(rendersOf(timeline).tracks.V1).toContain("rot");
    const { toNle } = await import("../../src/lib/nle/draft");
    const nle = toNle(timeline as never);
    nle.tracks.V1.items[1]!.len = 20; // a trim
    nle.tracks.V1.items[0]!.mine = "kept";
    const put = (tl: unknown, user = "maker") => call(user, "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: tl });
    expect((await put(nle, "other")).status).toBe(404);
    expect((await put({})).status).toBe(400);
    // unknown future edj_version and unrendered tracks are still refused, never saved down
    expect(await json(put({ ...nle, edj_version: 7 }))).toMatchObject({ error: expect.stringContaining("version 7") });
    const v10 = structuredClone(nle);
    v10.tracks.V10 = { items: [{ src: "ver_a1", rec: 0, in: 0, len: 10 }] };
    expect((await json(put(v10))).error).toContain("Not in this server's renders yet: V10");
    const over = structuredClone(nle);
    over.tracks.V1.items[1]!.rec = 10;
    expect((await json(put(over))).error).toContain("starts on top of the clip before it on V1");
    expect(readDraft(id, "v1")!.timeline).toEqual(timeline);
    // clips new to the draft: another workspace's is refused, one of this workspace's not probed yet waits
    expect((await put({ ...nle, sources: { ...nle.sources, ver_b: { name: "Theirs" } } })).status).toBe(400);
    expect((await put({ ...nle, sources: { ...nle.sources, ver_a2: { name: "Take 2" } } })).status).toBe(409);

    nle.tracks.V1.items[0]!.fade_in = 5; // drawn by the renders
    // invalid negative/sub-frame values are still refused, never coerced to 1 frame
    const badLen = structuredClone(nle);
    Object.assign(badLen.tracks.V1.items[1]!, { rec: badLen.tracks.V1.items[1]!.rec + 0.4, len: 0 });
    expect((await put(badLen)).status).toBe(400);
    // an older editor's fraction of a frame is snapped, never refused — including near the source's end
    const fraction = structuredClone(nle);
    Object.assign(fraction.tracks.V1.items[1]!, { rec: fraction.tracks.V1.items[1]!.rec + 0.4, len: 19.4, in: fraction.tracks.V1.items[1]!.in + 0.3 });
    const e = await json<Edit>(put(fraction));
    expect(queued(e)).toEqual([["post", "v1"]]);
    const d = readDraft(id, "v1")!;
    expect(d.timeline.speakers).toEqual(timeline.speakers);
    expect(d.timeline.tracks.V1.items[0]).toEqual({ ...timeline.tracks.V1.items[0], mine: "kept", fade_in: 5 });
    expect(d.timeline.tracks.V1.items[1]!.len).toBe(20);
    expect(d.timeline.tracks.V1.items[1]).toMatchObject({ rec: timeline.tracks.V1.items[1]!.rec, in: timeline.tracks.V1.items[1]!.in });
    expect(d.notes).toEqual(["Cut by hand on the timeline: the whole timeline saved"]);
    expect(await json(put(nle))).toMatchObject({ code: "conflict", error: "This version is still being made" });
    await stopAll(id);
    // a new library clip: its rate, length and size come from the library, and it joins the edit's footage
    libraryDb().prepare("UPDATE asset_versions SET probe = ? WHERE id = 'ver_a2'").run(JSON.stringify({ duration: 4, width: 1920, height: 1080, fps: 25, rotation: 0, format: "mp4", vcodec: "h264", pixFmt: "yuv420p" }));
    // a picture with no sound: the bin lays it with no voice clip
    expect((await json(call("maker", "GET", `/api/editor/${id}/clips/ver_a2`))).sound).toBe(false);
    const added = structuredClone(nle);
    added.sources.ver_a2 = { versionId: "ver_a2", name: "Take 2", fps: 30, dur: 1 };
    added.tracks.V2!.items.push({ src: "ver_a2", rec: 0, in: 0, len: 25 });
    expect((await put(added)).status).toBe(200);
    expect(readDraft(id, "v1")!.timeline.sources.ver_a2).toMatchObject({ versionId: "ver_a2", name: "Take 2", fps: 25, dur: 100, w: 1920, h: 1080 });
    expect((await json<Edit>(call("maker", "GET", `/api/editor/${id}`))).sources).toEqual(["ver_a1", "ver_a2"]);
    await stopAll(id);
    // 25 fps clip on 30 fps timeline trimmed to source tail: rounding in up would exceed dur (150), including 3-decimal round3 values (11.667)
    const tail = structuredClone(nle);
    tail.sources.ver_a1 = { ...tail.sources.ver_a1!, fps: 25, dur: 150 };
    tail.tracks.V1.items = [
      { src: "ver_a1", rec: 0, in: 15.6, len: 161 },
      { src: "ver_a1", rec: 161, in: 11.667, len: 166 },
    ];
    expect((await put(tail)).status).toBe(200);
    expect(readDraft(id, "v1")!.timeline.tracks.V1.items[0]).toMatchObject({ rec: 0, in: 15, len: 161 });
    expect(readDraft(id, "v1")!.timeline.tracks.V1.items[1]).toMatchObject({ rec: 161, in: 11, len: 166 });
    await stopAll(id);
  });

  it("restore takes an edit out of the trash, for its maker only", async () => {
    const id = await made();
    expect((await call("maker", "POST", `/api/editor/${id}/restore`)).status).toBe(404); // not in the trash
    await call("maker", "DELETE", `/api/editor/${id}`);
    expect((await call("other", "POST", `/api/editor/${id}/restore`)).status).toBe(404);
    expect((await call("maker", "POST", `/api/editor/${id}/restore`)).status).toBe(200);
    expect((await call("maker", "GET", `/api/editor/${id}`)).status).toBe(200);
  });

  it("POST /empty with sources lays probed clips end to end on v1 and skips unprobed ones", async () => {
    libraryDb()
      .prepare("UPDATE asset_versions SET probe = ? WHERE id = 'ver_a1'")
      .run(JSON.stringify({ duration: 3, width: 1080, height: 1920, fps: 30, rotation: 0, format: "mp4", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" }));
    libraryDb()
      .prepare("UPDATE asset_versions SET probe = ? WHERE id = 'ver_a2'")
      .run(JSON.stringify({ duration: 2, width: 1920, height: 1080, fps: 25, rotation: 0, format: "mp4", vcodec: "h264", pixFmt: "yuv420p" }));
    const res = await call("maker", "POST", "/api/editor/empty", { name: "All clips", sources: ["ver_a1", "ver_a2"] });
    expect(res.status).toBe(201);
    const made = await json<{ id: string; draft: string; placed: number }>(res);
    expect(made).toMatchObject({ draft: "v1", placed: 2 });
    const tl = readDraft(made.id, "v1")!.timeline;
    expect(tl).toMatchObject({ fps: 30, width: 1080, height: 1920 });
    expect(tl.tracks.V1.items).toEqual([
      { src: "ver_a1", in: 0, len: 90, rec: 0, link: "c1" },
      { src: "ver_a2", in: 0, len: 60, rec: 90 },
    ]);
    expect(tl.tracks.A1.items).toEqual([{ src: "ver_a1", in: 0, len: 90, rec: 0, link: "c1" }]);
    // another account's clip is refused
    expect((await call("maker", "POST", "/api/editor/empty", { sources: ["ver_b"] })).status).toBe(404);
    // clips still waiting for probe return 409 instead of opening an empty timeline
    libraryDb().prepare("UPDATE asset_versions SET probe = NULL WHERE id = 'ver_a2'").run();
    expect((await call("maker", "POST", "/api/editor/empty", { sources: ["ver_a2"] })).status).toBe(409);
    // a still image (duration: 0, 1920x1080) is now placed on V1 with a 4s default duration (mediaKind: "image")
    libraryDb().prepare("UPDATE asset_versions SET probe = ? WHERE id = 'ver_a2'").run(JSON.stringify({ duration: 0, width: 1920, height: 1080, fps: 0, rotation: 0, format: "png", vcodec: "png", pixFmt: "rgb24" }));
    const stillRes = await call("maker", "POST", "/api/editor/empty", { sources: ["ver_a2"] });
    expect(stillRes.status).toBe(201);
    const stillMade = await json<{ id: string; placed: number }>(stillRes);
    expect(stillMade.placed).toBe(1);
    const stillTl = readDraft(stillMade.id, "v1")!.timeline;
    expect(stillTl.sources.ver_a2?.mediaKind).toBe("image");
    expect(stillTl.tracks.V1.items[0]?.len).toBe(stillTl.fps * 4);
    // an empty/corrupt file with no duration and no dimensions still returns 400 alone, and skipped: 1 beside a valid clip
    libraryDb().prepare("UPDATE asset_versions SET probe = ? WHERE id = 'ver_a2'").run(JSON.stringify({ duration: 0, width: 0, height: 0, fps: 0, rotation: 0, format: "bin", vcodec: "", pixFmt: "" }));
    expect((await call("maker", "POST", "/api/editor/empty", { sources: ["ver_a2"] })).status).toBe(400);
    expect(await json(await call("maker", "POST", "/api/editor/empty", { sources: ["ver_a1", "ver_a2"] }))).toMatchObject({ placed: 1, skipped: 1 });
  });

  it("POST /:id/proxies queues proxies for heavy/unplayable clips, skips playable/proxied ones, and reports pending", async () => {
    const db = libraryDb();
    db.exec(`
      INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at) VALUES
        ('ast_4k', 'lib_a', 'video', 'OBS 4K', 'ver_4k', 'maker', 0, NULL),
        ('ast_mkv', 'lib_a', 'video', 'Capture', 'ver_mkv', 'maker', 0, NULL),
        ('ast_hd', 'lib_a', 'video', 'HD H264', 'ver_hd', 'maker', 0, NULL),
        ('ast_hasp', 'lib_a', 'video', 'Has Proxy', 'ver_hasp', 'maker', 0, NULL);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe) VALUES
        ('ver_4k', 'ast_4k', 1, 'k4k', 1000, 'x4k', 'ready', 'maker', 0, '{"duration":5,"width":3840,"height":2160,"fps":30,"rotation":0,"format":"mov,mp4","vcodec":"h264","pixFmt":"yuv420p","acodec":"aac"}'),
        ('ver_mkv', 'ast_mkv', 1, 'kmkv', 1000, 'xmkv', 'ready', 'maker', 0, '{"duration":5,"width":1920,"height":1080,"fps":30,"rotation":0,"format":"matroska,webm","vcodec":"h264","pixFmt":"yuv420p","acodec":"aac"}'),
        ('ver_hd', 'ast_hd', 1, 'khd', 1000, 'xhd', 'ready', 'maker', 0, '{"duration":5,"width":1920,"height":1080,"fps":30,"rotation":0,"format":"mov,mp4","vcodec":"h264","pixFmt":"yuv420p","acodec":"aac"}'),
        ('ver_hasp', 'ast_hasp', 1, 'khasp', 1000, 'xhasp', 'ready', 'maker', 0, '{"duration":5,"width":3840,"height":2160,"fps":30,"rotation":0,"format":"mov,mp4","vcodec":"hevc","pixFmt":"yuv420p10le","acodec":"aac"}');
      INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES
        ('ver_hasp', 'proxy', 'p/ver_hasp.mp4', 100);
    `);
    const { id } = await json<{ id: string }>(create("maker", ["ver_4k", "ver_hd", "ver_hasp"]));
    await saveDraft(id, "v1", {
      timeline: {
        name: "Hook v1", fps: 30, width: 1080, height: 1920, tracks: emptyTracks(), markers: [],
        sources: {
          ver_4k: { versionId: "ver_4k", name: "OBS 4K", fps: 30, tc: 0, dur: 150, w: 3840, h: 2160 },
          ver_mkv: { versionId: "ver_mkv", name: "Capture", fps: 30, tc: 0, dur: 150, w: 1920, h: 1080 },
          card_1: { versionId: "card_1", name: "Card", fps: 30, tc: 0, dur: 30, w: 1080, h: 1920, file: "cards/1" },
        },
      },
      notes: [],
    });
    // another user gets 404
    expect((await call("other", "POST", `/api/editor/${id}/proxies`, {})).status).toBe(404);
    // default collects edit sources + draft non-own-file sources; queues 4K + MKV, skips 1080p H264 + already-proxied + own-file card
    const first = await json<{ queued: string[]; pending: string[] }>(call("maker", "POST", `/api/editor/${id}/proxies`, {}));
    expect(first.queued.sort()).toEqual(["ver_4k", "ver_mkv"]);
    expect(first.pending.sort()).toEqual(["ver_4k", "ver_mkv"]);
    // calling again while active reports them pending without re-queueing
    const again = await json<{ queued: string[]; pending: string[] }>(call("maker", "POST", `/api/editor/${id}/proxies`, { versions: ["ver_4k", "ver_mkv"] }));
    expect(again).toEqual({ queued: [], pending: ["ver_4k", "ver_mkv"], light: [], failed: [], proxied: [], playable: ["ver_4k", "ver_mkv"] });
    // the same read by GET, for someone who may only read the edit: the draft's library clips, nothing queued
    expect(await json(call("maker", "GET", `/api/editor/${id}/proxies?draft=v1`))).toEqual({ queued: [], pending: ["ver_4k", "ver_mkv"], light: [], failed: [], proxied: ["ver_hasp"], playable: ["ver_4k", "ver_mkv", "ver_hd", "ver_hasp"] });
    // once ver_4k gets a proxy and ver_mkv fails, check: true reports neither pending, says which failed and does NOT re-queue it
    db.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('ver_4k', 'proxy', 'p/ver_4k.mp4', 100)").run();
    db.prepare("UPDATE jobs SET state = 'done' WHERE version_id = 'ver_4k' AND kind = 'proxy'").run();
    db.prepare("UPDATE jobs SET state = 'failed', error = 'bad' WHERE version_id = 'ver_mkv' AND kind = 'proxy'").run();
    const checked = await json<{ queued: string[]; pending: string[] }>(call("maker", "POST", `/api/editor/${id}/proxies`, { versions: ["ver_4k", "ver_mkv"], check: true }));
    expect(checked).toEqual({ queued: [], pending: [], light: [], failed: ["ver_mkv"], proxied: ["ver_4k"], playable: ["ver_4k", "ver_mkv"] });
    expect((db.prepare("SELECT state FROM jobs WHERE version_id = 'ver_mkv' AND kind = 'proxy'").get() as { state: string }).state).toBe("failed");
    // oversized version lists are rejected with 400
    const tooMany = Array.from({ length: 201 }, (_, i) => `ver_${i}`);
    expect((await call("maker", "POST", `/api/editor/${id}/proxies`, { versions: tooMany })).status).toBe(400);
    // left-hidden assets are excluded
    db.exec(`
      INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at, left_hidden_at) VALUES
        ('ast_hidden', 'lib_a', 'video', 'Hidden 4K', 'ver_hidden', 'maker', 0, NULL, 123);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe) VALUES
        ('ver_hidden', 'ast_hidden', 1, 'khidden', 1000, 'xhidden', 'ready', 'maker', 0, '{"duration":5,"width":3840,"height":2160,"fps":30,"rotation":0,"format":"mov,mp4","vcodec":"h264","pixFmt":"yuv420p","acodec":"aac"}');
    `);
    expect(await json<{ queued: string[]; pending: string[] }>(call("maker", "POST", `/api/editor/${id}/proxies`, { versions: ["ver_hidden"] }))).toEqual({ queued: [], pending: [], light: [], failed: [], proxied: [], playable: [] });
  });

  it("POST /:id/feedback reports byHand when plan.json is absent; draftStep keeps a version with a restorable handCut", async () => {
    const { id } = await json<{ id: string }>(call("maker", "POST", "/api/editor/empty", { name: "Hand first" }));
    await saveDraft(id, "v1", { timeline: cutOf(), notes: ["Cut by hand on the timeline: the whole timeline saved"] });
    const fb = await json<Edit & { byHand?: string[]; queued: boolean }>(call("maker", "POST", `/api/editor/${id}/feedback`, { text: "Tighter opening" }));
    expect(fb.byHand).toEqual(["v1"]);
    // the note queued a run: with versions and a first step, it is no longer a timeline only cut by hand
    expect(fb.handMade).toBeUndefined();
    // while a whole-edit job is queued, /restore is refused with 409 instead of racing the run
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/restore`)).status).toBe(409);
    await stopAll(id);

    // draftStep preserves a version whose current draft is AI-made but has a restorable handCut revision
    const { draftStep } = await import("./timeline");
    const { draftNames, readEdit } = await import("./store");
    await saveStep(id, "plan", { lines: [], plans: [{ name: "v1", title: "A", lines: [] }], notes: [] });
    await saveDraft(id, "v3", { timeline: cutOf(), notes: ["Cut by hand on the timeline: the whole timeline saved"] });
    await saveDraft(id, "v3", { timeline: cutOf(), notes: ["Cut by the AI (B-roll)"], due: 1 });
    await draftStep({ edit: readEdit(id)!, job: { actor: "maker" } as never, variant: "", signal: new AbortController().signal });
    expect(draftNames(id)).toContain("v3");
    await stopAll(id);
  });

  it("saveCutDraft attributes a paired device's bearer session as Cut by hand, not Cut by the AI", async () => {
    const id = await made();
    await saveDraft(id, "v1", { timeline: cutOf(), notes: [] });
    const { issueSession } = await import("../lib/clients");
    const { token } = issueSession({ subject: "maker", scopes: ["read", "write"], client: { label: "iPhone", deviceType: "mobile" } });
    const res = await app.request(`/api/editor/${id}/drafts/v1/cut`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ edits: [{ key: "V1:0", label: "First line", head: -5 }] }),
    });
    expect(res.status).toBe(200);
    expect(readDraft(id, "v1")!.notes.at(-1)).toMatch(/^Cut by hand on the timeline:/);
    await stopAll(id);
  });

  it("POST /empty omits skipped stills and sub-1-frame clips from edit.sources", async () => {
    const db = libraryDb();
    db.prepare("UPDATE asset_versions SET probe = ? WHERE id = 'ver_a1'").run(
      JSON.stringify({ duration: 3, width: 1080, height: 1920, fps: 30, rotation: 0, format: "mp4", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" }),
    );
    // 0.01 s at 60 fps -> dur=1 at 60 fps -> floor(1 * 30 / 60) = 0 frames at 30 fps timeline
    db.prepare("UPDATE asset_versions SET probe = ? WHERE id = 'ver_a2'").run(
      JSON.stringify({ duration: 0.01, width: 1080, height: 1920, fps: 60, rotation: 0, format: "mp4", vcodec: "h264", pixFmt: "yuv420p" }),
    );
    const res = await call("maker", "POST", "/api/editor/empty", { name: "Skip tiny", sources: ["ver_a1", "ver_a2"] });
    expect(res.status).toBe(201);
    const made = await json<{ id: string; placed: number; skipped: number }>(res);
    expect(made).toMatchObject({ placed: 1, skipped: 1 });
    expect((await json<Edit>(call("maker", "GET", `/api/editor/${made.id}`))).sources).toEqual(["ver_a1"]);
  });

  it("draft-local sources save without queueing post, block export/review with 409, prevent smuggling, and resume post once relinked", async () => {
    const db = libraryDb();
    db.prepare("UPDATE asset_versions SET probe = ? WHERE id = 'ver_a1'").run(
      JSON.stringify({ duration: 10, width: 1920, height: 1080, fps: 30, rotation: 0, format: "mp4", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" }),
    );
    const { id } = await json<{ id: string }>(call("maker", "POST", "/api/editor/empty", { name: "Instant local edit" }));
    const sf = storageFilePath(dir, "maker");
    mkdirSync(path.dirname(sf), { recursive: true });
    writeFileSync(
      sf,
      JSON.stringify({
        schemaVersion: 3,
        folders: [{ id: "f-desktop", role: "footage", workspace: "*", origin: { device: "mac-1", path: "/Users/maker/Desktop" } }],
      }),
    );

    const localTimeline = {
      timeline: { name: "Instant local edit v1", fps: 30, width: 1920, height: 1080 },
      sources: {
        local_abc: {
          versionId: "local_abc",
          name: "Raw take",
          path: "Raw take.mov",
          fps: 30,
          tc: 0,
          dur: 300,
          w: 1920,
          h: 1080,
          local: true,
          localPath: "/Users/maker/Desktop/Raw take.mov",
          localSize: 4096,
          mediaKind: "video" as const,
        },
        local_still: {
          versionId: "local_still",
          name: "Title card",
          path: "Title card.png",
          fps: 30,
          tc: 0,
          dur: 0,
          w: 1920,
          h: 1080,
          local: true,
          localSize: 1024,
          mediaKind: "image" as const,
        },
      },
      tracks: {
        ...emptyTracks(),
        V1: {
          name: "Speaker",
          items: [
            { src: "local_abc", in: 0, len: 90, rec: 0 },
            { src: "local_still", in: 0, len: 150, rec: 90 },
          ],
        },
      },
      markers: [],
    };

    // 1. Saving draft with local sources succeeds, omits local_* from edit.sources, and queues no post job
    const savedLocal = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: localTimeline });
    expect(savedLocal.status).toBe(200);
    const editAfterLocal = await json<Edit>(savedLocal);
    expect(editAfterLocal).toMatchObject({ queued: false, staged: true, local_unprocessed: true });
    expect(editAfterLocal.sources).toEqual([]);
    expect(editAfterLocal.jobs.filter((j) => j.kind === "post")).toEqual([]);
    const persisted = readDraft(id, "v1")!;
    expect(persisted.timeline.sources.local_abc).toMatchObject({ local: true, localPath: "/Users/maker/Desktop/Raw take.mov", mediaKind: "video" });
    expect(persisted.timeline.sources.local_still).toMatchObject({ local: true, dur: 0, mediaKind: "image" });

    // 2. Export, Review, Cut, Voice, version-scoped Jobs, and Sent-back refuse unprocessed local clips with 409 local_unprocessed
    const exp = await call("maker", "GET", `/api/editor/${id}/drafts/v1/export?format=otio`);
    expect(exp.status).toBe(409);
    expect(await json(exp)).toMatchObject({ code: "local_unprocessed" });
    const rev = await call("maker", "POST", `/api/editor/${id}/drafts/v1/review`);
    expect(rev.status).toBe(409);
    expect(await json(rev)).toMatchObject({ code: "local_unprocessed" });
    const voice = await call("maker", "POST", `/api/editor/${id}/drafts/v1/voice`, { voice: "clean" });
    expect(voice.status).toBe(409);
    expect(await json(voice)).toMatchObject({ code: "local_unprocessed" });
    const cut = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cut`, { edits: [] });
    expect(cut.status).toBe(409);
    expect(await json(cut)).toMatchObject({ code: "local_unprocessed" });
    const jobPost = await call("maker", "POST", `/api/editor/${id}/jobs`, { kind: "preview", variant: "v1" });
    expect(jobPost.status).toBe(409);
    expect(await json(jobPost)).toMatchObject({ code: "local_unprocessed" });
    const back = await call("maker", "POST", `/api/editor/${id}/drafts/v1/sent-back`, { name: "x.otio", text: "{}" });
    expect(back.status).toBe(409);
    expect(await json(back)).toMatchObject({ code: "local_unprocessed" });

    // 2b. Owner sees localPath on GET /drafts/v1; another account gets 404 (teammate redaction is covered in shared-edits.test.ts)
    const ownerDraft = await json<{ timeline: { sources: Record<string, { localPath?: string }> } }>(
      await call("maker", "GET", `/api/editor/${id}/drafts/v1`),
    );
    expect(ownerDraft.timeline.sources.local_abc?.localPath).toBe("/Users/maker/Desktop/Raw take.mov");
    expect((await call("other", "GET", `/api/editor/${id}/drafts/v1`)).status).toBe(404);

    // 3. Smuggling guards: dropping local: true on an unknown key is 400, and client-supplied s.file is rejected/stripped
    const smuggled = structuredClone(localTimeline);
    delete (smuggled.sources.local_abc as { local?: boolean }).local;
    const badSave = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: smuggled });
    expect(badSave.status).toBe(400);

    const fileSmuggle = structuredClone(localTimeline);
    (fileSmuggle.sources.local_abc as unknown as { file?: string }).file = "../../etc/passwd";
    const strippedSave = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: fileSmuggle });
    expect(strippedSave.status).toBe(200);
    expect(readDraft(id, "v1")!.timeline.sources.local_abc?.file).toBeUndefined();

    // localPath hygiene: non-media paths and `..` traversal are stripped, while owner valid media NLE paths are accepted for metadata
    const pathSmuggle = structuredClone(localTimeline);
    pathSmuggle.sources.local_still = { ...pathSmuggle.sources.local_still, localPath: "/etc/passwd" } as typeof pathSmuggle.sources.local_still & { localPath: string };
    const strippedPathSave = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: pathSmuggle });
    expect(strippedPathSave.status).toBe(200);
    expect(readDraft(id, "v1")!.timeline.sources.local_still?.localPath).toBeUndefined();

    const traversalSmuggle = structuredClone(localTimeline);
    traversalSmuggle.sources.local_still = { ...traversalSmuggle.sources.local_still, localPath: "/Users/maker/Desktop/../secret.mp4" } as typeof traversalSmuggle.sources.local_still & { localPath: string };
    const strippedTraversalSave = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: traversalSmuggle });
    expect(strippedTraversalSave.status).toBe(200);
    expect(readDraft(id, "v1")!.timeline.sources.local_still?.localPath).toBeUndefined();

    const ownerMediaPath = structuredClone(localTimeline);
    ownerMediaPath.sources.local_still = { ...ownerMediaPath.sources.local_still, localPath: "/Users/maker/Movies/Outside.mp4" } as typeof ownerMediaPath.sources.local_still & { localPath: string };
    const acceptedOwnerSave = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: ownerMediaPath });
    expect(acceptedOwnerSave.status).toBe(200);
    expect(readDraft(id, "v1")!.timeline.sources.local_still?.localPath).toBe("/Users/maker/Movies/Outside.mp4");

    // 4. Relink local clips to real library versions (including a still image asset) -> saves, queues post, unblocks export
    db.exec(`
      INSERT OR IGNORE INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at)
        VALUES ('ast_img1', 'lib_a', 'image', 'Title card', 'ver_img1', 'maker', 0, NULL);
      INSERT OR IGNORE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe)
        VALUES ('ver_img1', 'ast_img1', 1, 'kimg1', 1024, 'ximg1', 'ready', 'maker', 0, '{"duration":0,"width":1920,"height":1080,"fps":0,"rotation":0,"format":"png"}');
    `);
    const imgClip = await call("maker", "GET", `/api/editor/${id}/clips/ver_img1`);
    expect(imgClip.status).toBe(200);
    expect(await json(imgClip)).toMatchObject({
      source: { versionId: "ver_img1", dur: 0, w: 1920, h: 1080, mediaKind: "image" },
      sound: false,
    });

    // Replacing the last local placeholder should not require processing the discarded file.
    const swap = (rec: number, expected_src: string, src: string) =>
      call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { replacements: [{ track: "V1", rec, expected_src, src }] });
    expect(await json(await swap(0, "local_abc", "ver_a1"))).toMatchObject({ queued: false, staged: true, local_unprocessed: true });
    expect(await json(await swap(90, "local_still", "ver_img1"))).toMatchObject({ queued: true });
    expect(Object.keys(readDraft(id, "v1")!.timeline.sources).sort()).toEqual(["ver_a1", "ver_img1"]);
    await stopAll(id);

    const relinked = {
      ...localTimeline,
      sources: {
        ver_a1: { versionId: "ver_a1", name: "Take 1", fps: 30, tc: 0, dur: 300, w: 1920, h: 1080, mediaKind: "video" as const },
        ver_img1: { versionId: "ver_img1", name: "Title card", fps: 30, tc: 0, dur: 0, w: 1920, h: 1080, mediaKind: "image" as const },
      },
      tracks: {
        ...emptyTracks(),
        V1: {
          name: "Speaker",
          items: [
            { src: "ver_a1", in: 0, len: 90, rec: 0 },
            { src: "ver_img1", in: 0, len: 150, rec: 90 },
          ],
        },
      },
    };
    const savedRelinked = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: relinked });
    expect(savedRelinked.status).toBe(200);
    const editAfterRelink = await json<Edit>(savedRelinked);
    expect(editAfterRelink.sources.sort()).toEqual(["ver_a1", "ver_img1"]);
    expect(editAfterRelink.jobs.some((j) => j.kind === "post" && j.variant === "v1")).toBe(true);
    await stopAll(id);
  });

  it("PATCH /:id animation queues cards (even with steps), and POST /:id/run broll/cards validates draft and local sources", async () => {
    const a1 = await json<{ id: string }>(call("maker", "POST", "/api/editor/animation-styles", { name: "Paper Cards" }));
    const a2 = await json<{ id: string }>(call("maker", "POST", "/api/editor/animation-styles", { name: "Bold Cards" }));
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    const baseTl = {
      name: "v",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: { ver_a1: { versionId: "ver_a1", name: "Take 1", fps: 25, tc: 0, dur: 100, w: 1080, h: 1920 } },
      tracks: { ...emptyTracks(), V1: { name: "Speaker", items: [{ src: "ver_a1", in: 0, len: 100, rec: 0 }] } },
      markers: [],
    };
    await saveDraft(id, "v1", { timeline: baseTl, notes: [] });
    await saveDraft(id, "v2", { timeline: baseTl, notes: [] });

    // 1. PATCH animation alone queues cards on all live drafts
    const p1 = await json<Edit>(call("maker", "PATCH", `/api/editor/${id}`, { animation: a1.id }));
    expect(p1.jobs.filter((j) => j.kind === "cards" && j.state === "queued").map((j) => j.variant).sort()).toEqual(["v1", "v2"]);
    await stopAll(id);

    // 2. PATCH animation + steps together still queues cards first (not only post)
    const p2 = await json<Edit>(call("maker", "PATCH", `/api/editor/${id}`, { animation: a2.id, steps: [{ id: "face", values: {} }] }));
    expect(p2.jobs.filter((j) => j.kind === "cards" && j.state === "queued").map((j) => j.variant).sort()).toEqual(["v1", "v2"]);
    await stopAll(id);

    // 3. POST /run from broll with a specific live draft queues only that draft
    const r1 = await json<Edit>(call("maker", "POST", `/api/editor/${id}/run`, { from: "broll", draft: "v1" }));
    expect(r1.jobs.filter((j) => j.kind === "broll" && j.state === "queued").map((j) => j.variant)).toEqual(["v1"]);
    await stopAll(id);

    // 4. POST /run from broll with an unknown draft returns 404 and queues nothing
    const rBad = await call("maker", "POST", `/api/editor/${id}/run`, { from: "broll", draft: "v9" });
    expect(rBad.status).toBe(404);
    const afterBad = await json<Edit>(call("maker", "GET", `/api/editor/${id}`));
    expect(afterBad.jobs.filter((j) => j.kind === "broll" && j.state === "queued")).toEqual([]);

    // 5. POST /run from cards on a draft with unprocessed local sources returns 409 local_unprocessed
    const localTl = {
      ...baseTl,
      sources: { local_x: { versionId: "local_x", name: "Raw", fps: 25, tc: 0, dur: 100, w: 1080, h: 1920, local: true as const } },
      tracks: { ...emptyTracks(), V1: { name: "Speaker", items: [{ src: "local_x", in: 0, len: 100, rec: 0 }] } },
    };
    await saveDraft(id, "v1", { timeline: localTl, notes: [] });
    const rLoc = await call("maker", "POST", `/api/editor/${id}/run`, { from: "cards", draft: "v1" });
    expect(rLoc.status).toBe(409);
    expect(await json(rLoc)).toMatchObject({ code: "local_unprocessed" });
  });
});



describe.skipIf(rootReplaced)("AI Editor: a start over while a run is going", () => {
  it("editor_rebuild's note is refused with 409 while a run is going, and kept out of the edit until it can start the version", async () => {
    const { id } = await json<{ id: string }>(call("maker", "POST", "/api/editor/empty", { name: "Busy" }));
    enqueueJob(libraryDb(), "maker", `${id}:`, "analyze", "maker", false, "edit_jobs");
    const res = await call("maker", "POST", `/api/editor/${id}/feedback`, { text: "Start again", rebuild: true });
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({ error: expect.stringContaining("Wait for the run to finish, then call editor_rebuild again") });
    expect((await json<Edit & { feedback?: unknown[] }>(call("maker", "GET", `/api/editor/${id}`))).feedback ?? []).toHaveLength(0);
    await call("maker", "POST", `/api/editor/${id}/stop`);
  });
});

describe.skipIf(rootReplaced)("AI Editor: history, restore, revise guards, and timeline card sync", () => {
  const sampleTl = (len = 150, v2: Timeline["tracks"]["V2"]["items"] = [], extraSources: Timeline["sources"] = {}): Timeline => ({
    name: "Cut v1",
    fps: 30,
    width: 1080,
    height: 1920,
    sources: {
      ver_a1: { versionId: "ver_a1", name: "Take 1", fps: 30, tc: 0, dur: 300, w: 1080, h: 1920 },
      ...extraSources,
    },
    tracks: {
      ...emptyTracks(),
      V1: { name: "Speaker", items: [{ src: "ver_a1", in: 0, len, rec: 0, link: "c1" }] },
      A1: { name: "Voice", items: [{ src: "ver_a1", in: 0, len, rec: 0, link: "c1" }] },
      V2: { name: "B-roll", items: v2 },
    },
    markers: [],
  });

  const settle = (id: string) =>
    void libraryDb().prepare("UPDATE edit_jobs SET state = 'failed', error = 'Stopped' WHERE edit_id = ? AND state IN ('queued', 'running')").run(id);
  const queuedKinds = (id: string) =>
    (libraryDb().prepare("SELECT kind FROM edit_jobs WHERE edit_id = ? AND state = 'queued' ORDER BY id").all(id) as { kind: string }[]).map((r) => r.kind);

  it("GET /history and POST /restore work by rev and by reviewVersion and return restored metadata", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    const tl1 = sampleTl(150);
    const tl2 = sampleTl(90);
    await saveDraft(id, "v1", { timeline: tl1, notes: ["initial"] });
    await saveStep(id, "review", { v1: { assetId: "rev_hist1", n: 1 } });
    await saveFiled(id, "rev_hist1", 1, { variant: "v1", timeline: tl1 });
    await saveDraft(id, "v1", { timeline: tl2, notes: ["shorter"] }); // rotates tl1 to r1

    const histRes = await call("maker", "GET", `/api/editor/${id}/drafts/v1/history`);
    expect(histRes.status).toBe(200);
    const hist = await json<{ history: { kind: string; rev?: number; reviewVersion?: number; assetId?: string }[] }>(histRes);
    expect(hist.history.some((h) => h.kind === "revision" && h.rev === 1)).toBe(true);
    expect(hist.history.some((h) => h.kind === "review" && h.reviewVersion === 1 && h.assetId === "rev_hist1")).toBe(true);

    // Restore by rev (staged)
    const byRev = await call("maker", "POST", `/api/editor/${id}/drafts/v1/restore`, { rev: 1, render: false });
    expect(byRev.status).toBe(200);
    expect(byRev.headers.get("etag")).toBe('"rev-3"');
    expect(await json(byRev)).toMatchObject({ restored: true, rev: 3, restoredFromRev: 1, staged: true, queued: false });
    expect(readDraft(id, "v1")!.timeline.tracks.V1.items[0]!.len).toBe(150);

    // Restore by reviewVersion (rendered)
    const byReview = await call("maker", "POST", `/api/editor/${id}/drafts/v1/restore`, { reviewVersion: 1, render: true });
    expect(byReview.status).toBe(200);
    expect(await json(byReview)).toMatchObject({ restored: true, reviewVersion: 1, queued: true });
    expect(queuedKinds(id)).toEqual(["post"]);
    settle(id);
  });

  it("POST /revise enforces read-only Review 403, skips fast path for drawn/ref/reply-only comments, and rolls back via markDraft without rotating an extra revision", async () => {
    const seedRevise = async (assetId: string, comments: unknown[]) => {
      const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
      const tl = sampleTl(150);
      await saveDraft(id, "v1", { timeline: tl, notes: [] });
      await saveStep(id, "review", { v1: { assetId, n: 1 } });
      await saveFiled(id, assetId, 1, { variant: "v1", timeline: tl });
      const revDir = path.join(dir, "review", assetId);
      mkdirSync(revDir, { recursive: true });
      writeFileSync(path.join(revDir, "comments.json"), JSON.stringify(comments));
      return id;
    };

    const editPlugin = { "timeline-edits": { edits: [{ key: "V1:0", label: "Shot 1", tail: -30 }] } };

    // 1. Read-only Review user gets 403 READ_ONLY
    const roId = await seedRevise("rev_ro", [{ id: "c1", version: 1, t: 0.5, text: "", author: "Reviewer", plugins: editPlugin, createdAt: 1000 }]);
    const maker = findUser("maker")!;
    setRead(maker, ["review"]);
    try {
      const roRes = await call("maker", "POST", `/api/editor/${roId}/drafts/v1/revise`, {});
      expect(roRes.status).toBe(403);
      expect(await json(roRes)).toMatchObject({ code: "READ_ONLY" });
    } finally {
      setRead(maker, []);
    }

    // 2. Pure timeline-edits-only comment (no text, drawing, refs, or replies) takes fast path ("step" -> queues "post")
    const fastId = await seedRevise("rev_fast", [{ id: "c1", version: 1, t: 0.5, text: "", author: "Reviewer", plugins: editPlugin, createdAt: 1000 }]);
    const fastRes = await call("maker", "POST", `/api/editor/${fastId}/drafts/v1/revise`, {});
    expect(fastRes.status).toBe(200);
    expect(await json(fastRes)).toMatchObject({ revisedBy: "step" });
    expect(queuedKinds(fastId)).toEqual(["post"]);
    expect(readDraft(fastId, "v1")!.timeline.tracks.V1.items[0]!.len).toBe(120);
    settle(fastId);

    // 3. Drawing-only, ref-only, and reply-only comments with empty text MUST skip the fast path (fall through to "revise" job)
    const cases: [string, unknown[]][] = [
      ["rev_drawn", [{ id: "c1", version: 1, t: 0.5, text: "", author: "Reviewer", drawing: [{ color: "#f00", points: [[0.1, 0.1], [0.5, 0.5]] }], plugins: editPlugin, createdAt: 1000 }]],
      ["rev_refs", [{ id: "c1", version: 1, t: 0.5, text: "", author: "Reviewer", refs: [{ id: "r1", name: "ref.jpg", mime: "image/jpeg", bytes: 10, kind: "image" }], plugins: editPlugin, createdAt: 1000 }]],
      ["rev_reply", [
        { id: "c1", version: 1, t: 0.5, text: "", author: "Reviewer", plugins: editPlugin, createdAt: 1000 },
        { id: "c2", version: 1, parentId: "c1", text: "Actually make it warmer", author: "Reviewer", createdAt: 1500 },
      ]],
    ];
    for (const [assetId, cmList] of cases) {
      const cid = await seedRevise(assetId, cmList);
      const res = await call("maker", "POST", `/api/editor/${cid}/drafts/v1/revise`, {});
      expect(res.status, assetId).toBe(200);
      const body = await json<Edit & { revisedBy?: string }>(res);
      expect(body.revisedBy, assetId).toBeUndefined();
      expect(queuedKinds(cid), assetId).toEqual(["revise"]);
      // Draft remains unmodified when falling through to revise job
      expect(readDraft(cid, "v1")!.timeline.tracks.V1.items[0]!.len, assetId).toBe(150);
      settle(cid);
    }

    // 4. Rollback when startEditTurn returns null restores draft via markDraft (no extra .r2.json created)
    const rbId = await seedRevise("rev_rb", [{ id: "c1", version: 1, t: 0.5, text: "Also tighten pacing", author: "Reviewer", plugins: editPlugin, createdAt: 1000 }]);
    vi.mocked(canStartEditTurn).mockReturnValueOnce(true);
    vi.mocked(startEditTurn).mockReturnValueOnce(null);
    const rbRes = await call("maker", "POST", `/api/editor/${rbId}/drafts/v1/revise`, {});
    expect(rbRes.status).toBe(200);
    expect(queuedKinds(rbId)).toEqual(["revise"]);
    expect(readDraft(rbId, "v1")!.timeline.tracks.V1.items[0]!.len).toBe(150);
    const revs = readdirSync(path.join(editDir(rbId), "drafts")).filter((f) => /^v1\.r\d+\.json$/.test(f)).sort();
    // saveCutDraft created v1.r1.json, and markDraft rollback MUST NOT rotate a bogus v1.r2.json
    expect(revs).toEqual(["v1.r1.json"]);
    settle(rbId);
  });

  it("an AI tool's cut of a version in Review makes the person's own hand edits on its open comments with its own, once, and answers them", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    const tl = sampleTl(150);
    await saveDraft(id, "v1", { timeline: tl, notes: [] });
    await saveStep(id, "review", { v1: { assetId: "rev_hand", n: 1 } });
    await saveFiled(id, "rev_hand", 1, { variant: "v1", timeline: tl });
    const file = path.join(dir, "review", "rev_hand", "comments.json");
    mkdirSync(path.dirname(file), { recursive: true });
    const hand = (edit: object) => ({ "timeline-edits": { edits: [{ key: "V1:0", label: "Shot 1", ...edit }] } });
    writeFileSync(file, JSON.stringify([
      { id: "c1", version: 1, t: 0.5, text: "", author: "Maker", plugins: hand({ tail: -30 }), createdAt: 1000 },
      { id: "c2", version: 1, t: 1, text: "And make it warmer", author: "Maker", plugins: hand({ head: -10 }), createdAt: 2000 },
    ]));
    const cut = (body: object) => call("maker", "POST", `/api/editor/${id}/drafts/v1/cut`, body);
    const { innerCall } = await import("../auth");
    const asTool = (body: object) => innerCall.run({ user: "maker" } as never, () => cut(body));
    // the person's own cut in Review makes what it sends and nothing else: with no edits there is nothing to make
    expect((await cut({ asset: "rev_hand", n: 1, edits: [], render: false })).status).toBe(400);

    const made = await json<{ handNotes: string[]; notes: string[] }>(asTool({ asset: "rev_hand", n: 1, edits: [], render: false }));
    expect(made.handNotes).toEqual([expect.stringMatching(/^Made with this cut, as the user made them by hand in Review: .*Do not make them again\.$/)]);
    expect(readDraft(id, "v1")!.timeline.tracks.V1.items[0]!.len).toBe(110);
    expect(readDraft(id, "v1")!.notes.at(-1)).toContain("the user's own 1 from Review on version 1, as they made them");
    const after = JSON.parse(readFileSync(file, "utf8")) as { id: string; parentId?: string; resolved?: boolean; text: string }[];
    // the comment that was only its edits is done; the one with words too is answered and stays open
    expect(after.filter((x) => !x.parentId).map((x) => [x.id, !!x.resolved])).toEqual([["c1", true], ["c2", false]]);
    expect(after.filter((x) => x.parentId).map((x) => [x.parentId, x.text])).toEqual([["c1", "Made your timeline edits. In the next version."], ["c2", "Made your timeline edits. In the next version."]]);
    // the draft has moved on from the filed cut: nothing of theirs is made a second time
    expect((await asTool({ edits: [], render: false })).status).toBe(400);
    expect(readDraft(id, "v1")!.timeline.tracks.V1.items[0]!.len).toBe(110);
  });

  it("PUT /timeline syncs CardsState when a V2 card clip is deleted and strips localPath for non-owner workspace members", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    const tlWithCard = sampleTl(150, [{ src: "card-c1", in: 0, len: 60, rec: 30 }]);
    tlWithCard.sources["card-c1"] = {
      versionId: "card-c1",
      name: "Card 1",
      fps: 30,
      tc: 0,
      dur: 60,
      w: 1080,
      h: 1920,
      file: "cards/v1/c1.mp4",
      sound: false,
    };
    await saveDraft(id, "v1", { timeline: tlWithCard, notes: [] });
    await saveCards(id, "v1", {
      style: "anim_1",
      calls: 2,
      draws: 1,
      done: true,
      width: 1080,
      height: 1920,
      fps: 30,
      drawn: ["c1"],
      placed: ["c1"],
      liked: ["c1"],
      cards: [{ id: "c1", text: "Card 1", seconds: 2, at: { from: 1, to: 3 }, anchor: { src: "ver_a1", in: 30 } }],
    });

    // Save timeline via PUT /timeline with V2 card-c1 deleted
    const nle = toNle(tlWithCard);
    nle.tracks.V2.items = [];
    delete nle.sources["card-c1"];
    const putRes = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: nle });
    expect(putRes.status).toBe(200);
    expect(readCards(id, "v1")).toMatchObject({ cards: [], drawn: [], placed: [], liked: [] });
    settle(id);

    // Non-owner workspace member's localPath on PUT /timeline is stripped/ignored
    await login("teammate");
    const shared = await json<{ id: string }>(call("maker", "POST", "/api/editor/empty", { name: "Shared Local", projectId: SHARED_PROJECT_ID }));
    const nleMember = toNle(readDraft(shared.id, "v1")!.timeline);
    nleMember.sources.local_tm = {
      versionId: "local_tm",
      name: "Teammate.mp4",
      path: "Teammate.mp4",
      fps: 25,
      tc: 0,
      dur: 150,
      w: 1080,
      h: 1920,
      local: true,
      localPath: "/Users/teammate/Movies/Teammate.mp4",
      mediaKind: "video",
    };
    nleMember.tracks.V1.items = [{ src: "local_tm", in: 0, len: 100, rec: 0 }];
    const memberPut = await call("teammate", "PUT", `/api/editor/${shared.id}/drafts/v1/timeline`, { timeline: nleMember });
    expect(memberPut.status).toBe(200);
    expect(readDraft(shared.id, "v1")!.timeline.sources.local_tm?.localPath).toBeUndefined();
  });

  it("PUT /timeline preserves server-owned alpha and rev on file sources and strips client-smuggled alpha/rev", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    const tl = sampleTl(150);
    tl.sources["card-ov1"] = {
      versionId: "card-ov1",
      name: "Overlay 1",
      fps: 30,
      tc: 0,
      dur: 60,
      w: 1080,
      h: 1920,
      file: "cards/v1/ov1.webm",
      alpha: true,
      rev: 3,
      sound: false,
    };
    tl.sources["card-opaque"] = {
      versionId: "card-opaque",
      name: "Cutaway 1",
      fps: 30,
      tc: 0,
      dur: 60,
      w: 1080,
      h: 1920,
      file: "cards/v1/c1.mp4",
      rev: 1,
      sound: false,
    };
    tl.tracks.V2.items = [{ src: "card-opaque", in: 0, len: 60, rec: 0 }];
    tl.tracks.V3 = { name: "Video 3", items: [{ src: "card-ov1", in: 0, len: 60, rec: 30 }] };
    await saveDraft(id, "v1", { timeline: tl, notes: [] });

    const nle = toNle(tl);
    // Client omits file/alpha/rev on the alpha overlay card, and tries to smuggle alpha/rev onto opaque card & library source
    delete nle.sources["card-ov1"]!.file;
    delete nle.sources["card-ov1"]!.alpha;
    delete nle.sources["card-ov1"]!.rev;
    nle.sources["card-opaque"]!.alpha = true;
    nle.sources["card-opaque"]!.rev = 99;
    nle.sources["ver_a1"]!.alpha = true;
    nle.sources["ver_a1"]!.rev = 7;

    const res = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: nle });
    expect(res.status).toBe(200);
    const saved = readDraft(id, "v1")!.timeline.sources;
    expect(saved["card-ov1"]).toMatchObject({ file: "cards/v1/ov1.webm", alpha: true, rev: 3 });
    expect(saved["card-opaque"]).toMatchObject({ file: "cards/v1/c1.mp4", rev: 1 });
    expect(saved["card-opaque"]?.alpha).toBeUndefined();
    expect(saved["ver_a1"]?.alpha).toBeUndefined();
    expect(saved["ver_a1"]?.rev).toBeUndefined();
    settle(id);
  });

  it("supports mode/policy persistence, direct mode auto-seeding + /run 409 guard, and 500-source cap (WS-07)", async () => {
    const db = libraryDb();
    // Create 55 ready library sources to prove the old 50-source cap is raised to 500
    const manyIds: string[] = [];
    for (let i = 0; i < 55; i++) {
      const aid = `ast_many_${i}`;
      const vid = `ver_many_${i}`;
      manyIds.push(vid);
      db.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at) VALUES (?, 'lib_a', 'video', ?, ?, 'maker', 0, NULL)").run(aid, `Clip ${i}`, vid);
      db.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe) VALUES (?, ?, 1, ?, 100, ?, 'ready', 'maker', 0, ?)").run(
        vid,
        aid,
        `k_${i}`,
        `h_${i}`,
        JSON.stringify({ duration: 2, width: 1920, height: 1080, fps: 30, rotation: 0, format: "mp4", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" }),
      );
    }
    const bigRes = await call("maker", "POST", "/api/editor", { name: "Vlog 55", sources: manyIds, mode: "plan", policy: { format: "vlog_pov", chronology: "preserve" } });
    expect(bigRes.status).toBe(200);
    const { id: bigId } = await json<{ id: string }>(bigRes);
    const bigEdit = await json<Edit>(call("maker", "GET", `/api/editor/${bigId}`));
    expect(bigEdit.sources).toHaveLength(55);
    expect(bigEdit.mode).toBe("plan");
    expect(bigEdit.policy).toMatchObject({ format: "vlog_pov", chronology: "preserve" });

    // > 500 sources is refused with 400
    const tooMany = Array.from({ length: 501 }, (_, i) => `ver_x_${i}`);
    expect((await call("maker", "POST", "/api/editor", { name: "Too many", sources: tooMany })).status).toBe(400);

    // PATCH /:id merges and clears policy and updates mode
    const patched = await json<Edit>(call("maker", "PATCH", `/api/editor/${bigEdit.id}`, { mode: "script", policy: { brollPolicy: "none" } }));
    expect(patched.mode).toBe("script");
    expect(patched.policy).toMatchObject({ format: "vlog_pov", brollPolicy: "none" });
    const cleared = await json<Edit>(call("maker", "PATCH", `/api/editor/${bigEdit.id}`, { policy: null }));
    expect(cleared.policy).toBeUndefined();

    // Direct mode allows empty sources, seeds v1 draft immediately, and guards POST /:id/run for pipeline steps with 409
    const directRes = await call("maker", "POST", "/api/editor", { name: "Direct cut", mode: "direct", policy: { format: "youtube_long" } });
    expect(directRes.status).toBe(200);
    const { id: directId } = await json<{ id: string }>(directRes);
    const direct = await json<Edit>(call("maker", "GET", `/api/editor/${directId}`));
    expect(direct.mode).toBe("direct");
    expect(direct.drafts).toEqual(["v1"]);
    expect(readDraft(direct.id, "v1")).toBeTruthy();
    for (const step of ["analyze", "script", "draft"]) {
      const r = await call("maker", "POST", `/api/editor/${direct.id}/run`, { from: step });
      expect(r.status).toBe(409);
    }
  });

  it("POST /empty places audio-only clips on A1 and PUT /timeline with compose: true normalizes, repairs, and stages (WS-07)", async () => {
    const db = libraryDb();
    db.exec(`
      INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at) VALUES
        ('ast_vid16', 'lib_a', 'video', 'Intro 16:9', 'ver_vid16', 'maker', 0, NULL),
        ('ast_img', 'lib_a', 'image', 'Logo PNG', 'ver_img', 'maker', 0, NULL),
        ('ast_aud', 'lib_a', 'audio', 'Voiceover WAV', 'ver_aud', 'maker', 0, NULL),
        ('ast_mus', 'lib_a', 'audio', 'Music Bed', 'ver_mus', 'maker', 0, NULL);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe) VALUES
        ('ver_vid16', 'ast_vid16', 1, 'kv16', 1000, 'hv16', 'ready', 'maker', 0, '{"duration":5,"width":1920,"height":1080,"fps":30,"rotation":0,"format":"mp4","vcodec":"h264","pixFmt":"yuv420p","acodec":"aac"}'),
        ('ver_img', 'ast_img', 1, 'kimg', 500, 'himg', 'ready', 'maker', 0, '{"duration":0,"width":1920,"height":1080,"fps":0,"rotation":0,"format":"png","vcodec":"png","pixFmt":"rgba"}'),
        ('ver_aud', 'ast_aud', 1, 'kaud', 500, 'haud', 'ready', 'maker', 0, '{"duration":4,"width":0,"height":0,"fps":0,"rotation":0,"format":"wav","vcodec":"","pixFmt":"","acodec":"pcm_s16le"}'),
        ('ver_mus', 'ast_mus', 1, 'kmus', 500, 'hmus', 'ready', 'maker', 0, '{"duration":10,"width":0,"height":0,"fps":0,"rotation":0,"format":"mp3","vcodec":"","pixFmt":"","acodec":"mp3"}');
    `);

    // Audio-only POST /empty places clip on A1
    const audioEmpty = await call("maker", "POST", "/api/editor/empty", { name: "Audio only", sources: ["ver_aud"] });
    expect(audioEmpty.status).toBe(201);
    const ae = await json<{ id: string; placed: number }>(audioEmpty);
    expect(ae.placed).toBe(1);
    expect(readDraft(ae.id, "v1")!.timeline.tracks.A1.items).toHaveLength(1);
    expect(readDraft(ae.id, "v1")!.timeline.tracks.V1.items).toHaveLength(0);

    // Blank timeline -> compose: true shorthand PUT with auto source lookup, overlap/duration/fade repair, and render: false staging
    const blankRes = await call("maker", "POST", "/api/editor/empty", { name: "Composed 16:9", mode: "direct" });
    expect(blankRes.status).toBe(201);
    const { id } = await json<{ id: string }>(blankRes);

    const composeRes = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, {
      compose: true,
      render: false,
      timeline: {
        width: 1920,
        height: 1080,
        fps: 30,
        tracks: {
          V1: [
            { src: "ver_vid16", in: 0, rec: 0, len: 9999, fade_in: 10 }, // exceeds 5s (150f) -> clamped to 150
          ],
          V2: [
            { src: "ver_img", rec: 15, opacity: 0.75, fade_in: 80, fade_out: 80 }, // default 4s (120f) -> fades clamped to sum <= 120
          ],
          A1: [
            { src: "ver_aud", rec: 10, len: 90 }, // L-cut voiceover
          ],
          A2: [
            { src: "ver_mus", rec: 0, len: 150, gainDb: -16 },
          ],
        },
      },
    });
    expect(composeRes.status).toBe(200);
    const composedEdit = await json<Edit & { staged?: boolean }>(composeRes);
    expect(composedEdit.staged).toBe(true);
    expect(composedEdit.jobs.filter((j) => j.state === "queued")).toHaveLength(0);

    const saved = readDraft(id, "v1")!.timeline;
    expect(saved).toMatchObject({ width: 1920, height: 1080, fps: 30 });
    expect(saved.tracks.V1.items[0]).toMatchObject({ src: "ver_vid16", rec: 0, len: 150, fade_in: 10 });
    expect(saved.tracks.V2.items[0]).toMatchObject({ src: "ver_img", rec: 15, len: 120 });
    expect((saved.tracks.V2.items[0] as { opacity?: number }).opacity).toBe(0.75);
    expect((saved.tracks.V2.items[0]!.fade_in ?? 0) + (saved.tracks.V2.items[0]!.fade_out ?? 0)).toBeLessThanOrEqual(120);
    expect(saved.tracks.A1.items[0]).toMatchObject({ src: "ver_aud", rec: 10, len: 90 });
    expect(saved.tracks.A2.items[0]).toMatchObject({ src: "ver_mus", rec: 0, len: 150, gainDb: -16 });
    expect(saved.sources.ver_img?.mediaKind).toBe("image");

    // Legacy non-compose PUT /timeline still enforces strict handCheck validation (e.g. out-of-range duration)
    const badNle = toNle(saved);
    badNle.tracks.V1!.items[0]!.len = 9999;
    const legacyBad = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: badNle });
    expect(legacyBad.status).toBe(400);

    // a start in seconds lands on the sound file's own frames (30 a second), whatever the timeline's rate
    const compose60 = (A1: object[]) => call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { compose: true, render: false, timeline: { fps: 60, tracks: { A1 } } });
    expect((await compose60([{ src: "ver_aud", in_s: 1.5, rec: 0, len: 60 }])).status).toBe(200);
    expect(readDraft(id, "v1")!.timeline.tracks.A1.items[0]).toMatchObject({ src: "ver_aud", in: 45, len: 60 });
    // a start past the end of the file (one counted at the timeline's rate) is refused, not saved as a sliver of silence
    const pastEnd = await compose60([{ src: "ver_aud", in: 180, rec: 0, len: 60 }]);
    expect(pastEnd.status).toBe(400);
    expect((await json<{ error: string }>(pastEnd)).error).toContain("starts 6.00 s into Voiceover WAV, which is 4.00 s long");
    expect(readDraft(id, "v1")!.timeline.tracks.A1.items[0]).toMatchObject({ in: 45, len: 60 });
  });

  it("end-to-end WS-07 flow: blank timeline -> timeline_compose -> editor_patch (V1 reorder + V2 framing + A1 L-cut) with zero 409s", async () => {
    const { editorAgentTools } = await import("../mcp-tools/editor-agent");
    const { ToolError } = await import("../mcp-tools/types");
    const db = libraryDb();
    db.exec(`
      INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at) VALUES
        ('ast_e2e_v1a', 'lib_a', 'video', 'Shot A', 'ver_e2e_v1a', 'maker', 0, NULL),
        ('ast_e2e_v1b', 'lib_a', 'video', 'Shot B', 'ver_e2e_v1b', 'maker', 0, NULL),
        ('ast_e2e_png', 'lib_a', 'image', 'Graphic PNG', 'ver_e2e_png', 'maker', 0, NULL),
        ('ast_e2e_vo',  'lib_a', 'audio', 'VO Clip', 'ver_e2e_vo', 'maker', 0, NULL),
        ('ast_e2e_bgm', 'lib_a', 'audio', 'BGM Track', 'ver_e2e_bgm', 'maker', 0, NULL);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe) VALUES
        ('ver_e2e_v1a', 'ast_e2e_v1a', 1, 'ke1', 1000, 'he1', 'ready', 'maker', 0, '{"duration":4,"width":1920,"height":1080,"fps":30,"rotation":0,"format":"mp4","vcodec":"h264","pixFmt":"yuv420p","acodec":"aac"}'),
        ('ver_e2e_v1b', 'ast_e2e_v1b', 1, 'ke2', 1000, 'he2', 'ready', 'maker', 0, '{"duration":4,"width":1920,"height":1080,"fps":30,"rotation":0,"format":"mp4","vcodec":"h264","pixFmt":"yuv420p","acodec":"aac"}'),
        ('ver_e2e_png', 'ast_e2e_png', 1, 'ke3', 500,  'he3', 'ready', 'maker', 0, '{"duration":0,"width":1920,"height":1080,"fps":0,"rotation":0,"format":"png","vcodec":"png","pixFmt":"rgba"}'),
        ('ver_e2e_vo',  'ast_e2e_vo',  1, 'ke4', 500,  'he4', 'ready', 'maker', 0, '{"duration":4,"width":0,"height":0,"fps":0,"rotation":0,"format":"wav","vcodec":"","pixFmt":"","acodec":"pcm_s16le"}'),
        ('ver_e2e_bgm', 'ast_e2e_bgm', 1, 'ke5', 500,  'he5', 'ready', 'maker', 0, '{"duration":10,"width":0,"height":0,"fps":0,"rotation":0,"format":"mp3","vcodec":"","pixFmt":"","acodec":"mp3"}');
    `);

    // 1. Create a blank direct-mode edit via POST /api/editor/empty
    const blankRes = await call("maker", "POST", "/api/editor/empty", { name: "E2E Direct 16:9", mode: "direct" });
    expect(blankRes.status).toBe(201);
    const { id } = await json<{ id: string }>(blankRes);

    // Wire a ToolContext directly to the real Hono app as "maker"
    const ctx = {
      user: { username: "maker", role: "user", off: [], read: [], cloud: false },
      origin: "http://test",
      api: (p: string, m = "GET", b?: unknown) => call("maker", m, p, b),
      json: async <T = Record<string, unknown>>(p: string, m = "GET", b?: unknown): Promise<T> => {
        const r = await call("maker", m, p, b);
        const data = (await r.json().catch(() => ({}))) as { error?: string };
        if (!r.ok) throw new ToolError(data.error ?? `HTTP ${r.status}`);
        return data as T;
      },
      sure: async () => {},
      notTheirs: async () => false,
    };

    // 2. Compose full multi-track 16:9 timeline (V1 video x2, V2 still PNG with opacity + fade_in, A1 L-cut VO, A2 music with gain_db)
    const composed = (await editorAgentTools.handlers.timeline_compose!(
      {
        edit: id,
        version: "v1",
        render: false,
        timeline: {
          width: 1920,
          height: 1080,
          fps: 30,
          tracks: {
            V1: [
              { src: "ver_e2e_v1a", in: 0, rec: 0, len: 60 },
              { src: "ver_e2e_v1b", in: 0, rec: 60, len: 60 },
            ],
            V2: [{ src: "ver_e2e_png", in: 0, rec: 15, len: 45, opacity: 0.7, fade_in: 10 }],
            A1: [{ src: "ver_e2e_vo", in: 0, rec: 10, len: 80 }],
            A2: [{ src: "ver_e2e_bgm", in: 0, rec: 0, len: 120, gain_db: -18 }],
          },
        },
      },
      ctx as never,
    )) as { staged?: boolean; tracks?: Record<string, number> };
    expect(composed.staged).toBe(true);

    // 3. Patch with unified primitives: V1 reorder (move Shot B to slot 0), V2 zoom/pan/rot, and A1 L-cut shift
    const patched = (await editorAgentTools.handlers.editor_patch!(
      {
        edit: id,
        version: "v1",
        render: false,
        edits: [
          { key: "V1:60", reorder: 0 },
          { key: "V2:15", zoom: 1.4, pan: 80, rot: 5 },
          { key: "A1:10", move: 10 },
        ],
      },
      ctx as never,
    )) as { staged?: boolean; changed?: string[] };
    expect(patched.staged).toBe(true);
    expect(patched.changed?.length).toBeGreaterThan(0);

    // 4. Verify persisted draft timeline has expected tracks, V1 order, V2 framing/opacity/fade, A1 shift, and A2 music
    const finalTl = readDraft(id, "v1")!.timeline;
    expect(finalTl).toMatchObject({ width: 1920, height: 1080, fps: 30 });
    expect(finalTl.tracks.V1.items.map((i) => [i.src, i.rec, i.len])).toEqual([
      ["ver_e2e_v1b", 0, 60],
      ["ver_e2e_v1a", 60, 60],
    ]);
    const v2 = finalTl.tracks.V2.items[0] as unknown as Record<string, unknown>;
    // REM-17: V2 overlay sat inside ver_e2e_v1a ([0..60) -> [60..120) after V1 reorder), so it moves +60 to rec 75
    expect(v2).toMatchObject({ src: "ver_e2e_png", rec: 75, len: 45, opacity: 0.7, fade_in: 10, zoom: 1.4, pan: 80, rot: 5 });
    expect(finalTl.tracks.A1.items[0]).toMatchObject({ src: "ver_e2e_vo", rec: 20, len: 80 });
    expect(finalTl.tracks.A2.items[0]).toMatchObject({ src: "ver_e2e_bgm", rec: 0, len: 120, gainDb: -18 });
  });

  it("resets stale cards.done when re-rendering via /cut with undrawn cards", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    libraryDb().prepare("UPDATE edit_jobs SET state = 'failed', error = 'Stopped' WHERE edit_id = ? AND state IN ('queued', 'running')").run(id);
    const tl: Timeline = {
      name: "Card retry cut",
      fps: 30,
      width: 1080,
      height: 1920,
      sources: {
        ver_a1: { versionId: "ver_a1", name: "Take 1", fps: 30, tc: 0, dur: 300, w: 1080, h: 1920 },
        "card:c1": { versionId: "card:c1", name: "Intro card", fps: 30, tc: 0, dur: 60, w: 1080, h: 1920 },
      },
      tracks: {
        ...emptyTracks(),
        V1: { name: "Speaker", items: [{ src: "ver_a1", in: 0, len: 150, rec: 0, link: "k1" }] },
        A1: { name: "Voice", items: [{ src: "ver_a1", in: 0, len: 150, rec: 0, link: "k1" }] },
        V2: { name: "B-roll", items: [{ src: "card:c1", in: 0, len: 60, rec: 0 }] },
      },
      markers: [],
    };
    await saveDraft(id, "v1", { timeline: tl, notes: [] });
    await saveCards(id, "v1", {
      style: "default",
      cards: [{ id: "c1", text: "Hello", seconds: 2, at: { from: 0, to: 2 } }],
      drawn: [],
      liked: [],
      done: true,
      note: "timed out making animation cards",
      calls: 2,
      draws: 1,
    });

    const res = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cut`, {
      edits: [{ kind: "trim", track: "V1", rec: 0, end: 120 }],
      render: true,
    });
    expect(res.status).toBe(200);
    const after = readCards(id, "v1");
    expect(after?.done).toBe(false);
    expect(after?.note).toBeUndefined();
    expect(after?.calls).toBe(0);
    const queued = (libraryDb().prepare("SELECT kind FROM edit_jobs WHERE edit_id = ? AND state = 'queued'").all(id) as { kind: string }[]).map((r) => r.kind);
    expect(queued).toEqual(["cards"]);
  });

  it("resets stale cards.done when retrying a failed cards job or running cards via /run and /jobs", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    const db = libraryDb();
    db.prepare("UPDATE edit_jobs SET state = 'failed', error = 'Stopped' WHERE edit_id = ? AND state IN ('queued', 'running')").run(id);
    const tl: Timeline = {
      name: "Card direct retry",
      fps: 30,
      width: 1080,
      height: 1920,
      sources: { ver_a1: { versionId: "ver_a1", name: "Take 1", fps: 30, tc: 0, dur: 300, w: 1080, h: 1920 } },
      tracks: {
        ...emptyTracks(),
        V1: { name: "Speaker", items: [{ src: "ver_a1", in: 0, len: 150, rec: 0, link: "k1" }] },
        A1: { name: "Voice", items: [{ src: "ver_a1", in: 0, len: 150, rec: 0, link: "k1" }] },
      },
      markers: [],
    };
    await saveDraft(id, "v1", { timeline: tl, notes: [] });
    const seedStale = () =>
      saveCards(id, "v1", {
        style: "default",
        cards: [{ id: "c1", text: "Hello", seconds: 2, at: { from: 0, to: 2 } }],
        drawn: [],
        liked: [],
        done: true,
        note: "timed out making animation cards",
        calls: 2,
        draws: 1,
      });

    // 1. POST /:id/jobs/:jobId/retry on a failed cards job clears stale done
    await seedStale();
    db.prepare("INSERT INTO edit_jobs (library_id, version_id, kind, state, actor, error) VALUES ('lib_a', ?, 'cards', 'failed', 'maker', 'timed out')").run(`${id}:v1`);
    const jobRow = db.prepare("SELECT id FROM edit_jobs WHERE edit_id = ? AND kind = 'cards'").get(id) as { id: number };
    const rRetry = await call("maker", "POST", `/api/editor/${id}/jobs/${jobRow.id}/retry`);
    expect(rRetry.status).toBe(200);
    expect(readCards(id, "v1")?.done).toBe(false);
    expect(readCards(id, "v1")?.note).toBeUndefined();

    // 2. POST /:id/run { from: "cards" } clears stale done
    await seedStale();
    const rRun = await call("maker", "POST", `/api/editor/${id}/run`, { from: "cards", draft: "v1" });
    expect(rRun.status).toBe(200);
    expect(readCards(id, "v1")?.done).toBe(false);

    // 3. POST /:id/jobs { kind: "cards", variant: "v1" } clears stale done
    db.prepare("UPDATE edit_jobs SET state = 'done' WHERE edit_id = ? AND state IN ('queued', 'running')").run(id);
    await seedStale();
    const rJob = await call("maker", "POST", `/api/editor/${id}/jobs`, { kind: "cards", variant: "v1" });
    expect(rJob.status).toBe(201);
    expect(readCards(id, "v1")?.done).toBe(false);
  });

  it("queues range previews for a computer, supports cancellation and keeps them separate from the render queue", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    settle(id);
    await saveDraft(id, "v1", { timeline: sampleTl(120), notes: [] });
    const url = `/api/editor/${id}/drafts/v1/range-preview`;
    const range = { in_s: 0.25, out_s: 0.5 };
    const { readServerWork, writeServerWork } = await import("../work/server-work");
    const work = readServerWork();
    const previous = process.env.CT_SERVER;
    try {
      process.env.CT_SERVER = "server";
      writeServerWork({ on: false });
      const queued = await json(call("maker", "POST", url, range));
      expect(queued).toMatchObject({ state: "queued", filed: false });
      const status = url + "/" + queued.artifact;
      expect((await call("other", "GET", status)).status).toBe(404);
      expect(await json(call("maker", "GET", status))).toMatchObject({ state: "queued" });
      expect(await json(call("maker", "DELETE", status))).toMatchObject({ state: "cancelled" });
      expect((await call("maker", "GET", status)).status).toBe(404);
      process.env.CT_SERVER = "mac";
      expect((await call("other", "POST", url, range)).status).toBe(404);
      expect((await call("maker", "POST", url, {})).status).toBe(400);
      expect(queuedKinds(id)).toEqual([]);
      expect(readDraft(id, "v1")?.due).toBeUndefined();
    } finally {
      writeServerWork(work ?? { on: false });
      if (previous === undefined) delete process.env.CT_SERVER;
      else process.env.CT_SERVER = previous;
    }
  });

  it("serves an authenticated planned range from server work and a computer without filing in Review", async () => {
    const { execFileSync } = await import("node:child_process");
    const { ffmpegCommand } = await import("../ffmpeg-runtime");
    const { pairDevice } = await import("../lib/devices");
    const { client } = await import("../work/computer");
    const { readServerWork, writeServerWork } = await import("../work/server-work");
    const { runTaskJob } = await import("../work/tasks");
    const { WORK_V } = await import("../../contracts/work");
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    settle(id);
    const t = sampleTl(30);
    t.plan = { kind: "hard edit" };
    t.width = 160; t.height = 90;
    Object.assign(t.sources.ver_a1!, { file: "chart.mp4", w: 160, h: 90 });
    execFileSync(ffmpegCommand(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=2",
      "-f", "lavfi", "-i", "sine=f=440:d=2", "-c:v", "libx264", "-c:a", "aac", path.join(editDir(id), "chart.mp4")]);
    await saveDraft(id, "v1", { timeline: t, notes: [] });
    const rev = readDraft(id, "v1")!.rev;
    const url = "/api/editor/" + id + "/drafts/v1/range-preview";
    const work = readServerWork();
    const previous = process.env.CT_SERVER;
    try {
      process.env.CT_SERVER = "server";
      writeServerWork({ on: true });
      const range = { in_s: 0.2, out_s: 0.8 };
      const done = await json(call("maker", "POST", url, range));
      expect(done).toMatchObject({ state: "ready", coverage: { frames: 18, has_audio: true }, filed: false });
      expect(done.path).toBeUndefined();
      expect((await call("other", "GET", done.playback)).status).toBe(404);
      const byteRange = await app.request(done.playback, { headers: { cookie: cookies.maker!, range: "bytes=0-7" } });
      expect(byteRange.status).toBe(206);
      expect((await byteRange.arrayBuffer()).byteLength).toBe(8);
      const report = await json(call("maker", "POST", "/api/editor/render-check", { edit: id, version: "v1", artifact: done.artifact, timestamps: [0.1] }));
      expect(report).toMatchObject({ timeline_offset_s: 0.2, frames: [{ timeS: 0.1 }] });
      expect(report.path).toBeUndefined();

      writeServerWork({ on: false });
      const pc = pairDevice("maker", "Preview computer");
      const options = { server: "http://server.test", token: pc.token, beatMs: 100,
        fetch: (u: string, i?: RequestInit) => Promise.resolve(app.request(u, i)) };
      const c = client(options);
      const queued = await json(call("maker", "POST", url, range));
      expect(queued.state).toBe("queued");
      const claim = async () => (await c.post<{ task: import("../../contracts/work").TaskPackage }>("work/claim",
        { v: WORK_V, steps: [], tasks: ["edit-range"] })).task;
      const job = await claim();
      expect(job.task.kind).toBe("edit-range");
      expect(await runTaskJob(job, c, options)).toBe("done");
      const remote = await json(call("maker", "GET", url + "/" + queued.artifact));
      expect(remote).toMatchObject({ state: "ready", coverage: done.coverage });
      expect(remote.path).toBeUndefined();
      expect(readDraft(id, "v1")!.rev).toBe(rev);
      expect(queuedKinds(id)).toEqual([]);
      expect(readStep(id, "review")).toBeNull();
      const stale = await json(call("maker", "POST", url, range));
      const staleJob = await claim();
      await saveDraft(id, "v1", { timeline: t, notes: ["changed"] });
      expect(await runTaskJob(staleJob, c, options)).not.toBe("done");
      expect((await call("maker", "GET", url + "/" + stale.artifact + "/video")).status).toBe(404);
    } finally {
      writeServerWork(work ?? { on: false });
      if (previous === undefined) delete process.env.CT_SERVER;
      else process.env.CT_SERVER = previous;
    }
  }, 120_000);

  it("POST /render supports stage: true (due: 1) for round-1 self-fix staging while keeping manual renders non-blocking (REM-20)", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    settle(id);
    await saveDraft(id, "v1", { timeline: sampleTl(120), notes: [] });

    // Default manual render leaves due unset
    const manualRes = await call("maker", "POST", `/api/editor/${id}/drafts/v1/render`, {});
    expect(manualRes.status).toBe(200);
    expect(readDraft(id, "v1")?.due).toBeUndefined();
    settle(id);

    // AI-initiated staged render sets due: 1 so previewStep pauses before Review for round-1 critique/self-fix
    const stagedRes = await call("maker", "POST", `/api/editor/${id}/drafts/v1/render`, { stage: true });
    expect(stagedRes.status).toBe(200);
    expect(await json(stagedRes)).toMatchObject({ stage: true });
    expect(readDraft(id, "v1")?.due).toBe(1);
    settle(id);

    // MCP editor_render tool forwards stage: true to POST /render
    const { editorAgentTools } = await import("../mcp-tools/editor-agent");
    const mockJson = vi.fn(async (url: string, method?: string, body?: unknown) => {
      if (method === "POST") return { id, name: "Stage Test", step: "post", ...(body as object) };
      return { id, name: "Stage Test", drafts: ["v1"], previews: {}, flags: {} };
    });
    const out = await editorAgentTools.handlers.editor_render!(
      { edit: id, version: "v1", stage: true },
      { json: mockJson, origin: "http://localhost:4310" } as never,
    );
    expect(mockJson).toHaveBeenCalledWith(`/api/editor/${id}/drafts/v1/render`, "POST", { stage: true });
    expect(out).toMatchObject({ id, draft: "v1", queued: true, stage: true });

    // Manual POST /render (default stage: false) clears a stranded due: 1 left by an earlier staged render
    const unstageRes = await call("maker", "POST", `/api/editor/${id}/drafts/v1/render`, {});
    expect(unstageRes.status).toBe(200);
    expect(readDraft(id, "v1")?.due).toBeUndefined();
    settle(id);

    // Stopping an edit while a staged render is queued also clears due: 1 so future critiques/renders aren't blocked
    const stagedAgain = await call("maker", "POST", `/api/editor/${id}/drafts/v1/render`, { stage: true });
    expect(stagedAgain.status).toBe(200);
    expect(readDraft(id, "v1")?.due).toBe(1);
    const stopRes = await call("maker", "POST", `/api/editor/${id}/stop`);
    expect(stopRes.status).toBe(200);
    expect(readDraft(id, "v1")?.due).toBeUndefined();

    // AI tool render without explicit stage preserves an already-set due: 1, while explicit stage: false clears it
    const stagedForTool = await call("maker", "POST", `/api/editor/${id}/drafts/v1/render`, { stage: true });
    expect(stagedForTool.status).toBe(200);
    expect(readDraft(id, "v1")?.due).toBe(1);
    settle(id);
    const { innerCall } = await import("../auth");
    const render = (args: { stage?: boolean }) => editorAgentTools.handlers.editor_render!(
      { edit: id, version: "v1", ...args },
      {
        origin: "http://localhost",
        json: async (url: string, method = "GET", body?: unknown) => {
          const res = await innerCall.run({ user: "maker" } as never, () => call("maker", method, url, body));
          expect(res.status).toBe(200);
          return json(res);
        },
      } as never,
    );
    expect(await render({})).toMatchObject({ stage: true });
    expect(readDraft(id, "v1")?.due).toBe(1);
    settle(id);
    expect(await render({ stage: false })).not.toMatchObject({ stage: true });
    expect(readDraft(id, "v1")?.due).toBeUndefined();
    settle(id);

    // POST /symbolic-map accepts generator: "render_sandbox"
    const symMapRes = await call("maker", "POST", `/api/editor/${id}/drafts/v1/symbolic-map`, {
      generator: "render_sandbox",
      durationFrames: 120,
      symbols: [],
    });
    expect(symMapRes.status).toBe(200);
    expect(readDraft(id, "v1")?.symbolic?.generator).toBe("render_sandbox");
  });

  it("populates soundKind from library tags in libraryClips so tagged short music stings stay on A2", async () => {
    const db = libraryDb();
    db.exec(`
      INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at) VALUES
        ('ast_sting_m', 'lib_a', 'audio', 'Outro Button', 'ver_sting_m', 'maker', 0, NULL);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe) VALUES
        ('ver_sting_m', 'ast_sting_m', 1, 'k_sting_m', 500, 'h_sting_m', 'ready', 'maker', 0, '{"duration":3,"width":0,"height":0,"fps":0,"rotation":0,"format":"wav","vcodec":"","pixFmt":"","acodec":"pcm_s16le"}');
      INSERT INTO asset_tags (asset_id, tag, source) VALUES ('ast_sting_m', 'music', 'user');
    `);
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    settle(id);
    await saveDraft(id, "v1", { timeline: sampleTl(120), notes: [] });

    const cutRes = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cut`, {
      render: false,
      sources: ["ver_sting_m"],
      edits: [{ key: "A2:new1", label: "Outro Button", add: { track: "A2", src: "ver_sting_m", in: 0, rec: 0, len: 90 } }],
    });
    expect(cutRes.status).toBe(200);
    const saved = readDraft(id, "v1")!.timeline;
    expect(saved.sources.ver_sting_m?.soundKind).toBe("music");
    expect(saved.tracks.A2.items.some((i) => i.src === "ver_sting_m")).toBe(true);
    expect(saved.tracks.A3.items.some((i) => i.src === "ver_sting_m")).toBe(false);
  });

  it("GET /:id/drafts/:name/history supports cursor pagination and rejects invalid cursors", async () => {
    const { id } = await json<{ id: string }>(create("maker", ["ver_a1"]));
    settle(id);
    for (let i = 1; i <= 7; i++) {
      await saveDraft(id, "v1", { timeline: sampleTl(30 * i), notes: [`Rev ${i}`] });
    }
    // 6 archived revisions (r1..r6)
    const bad = await call("maker", "GET", `/api/editor/${id}/drafts/v1/history?cursor=not-valid`);
    expect(bad.status).toBe(400);

    const seen: number[] = [];
    let cursor: string | null = null;
    for (let step = 0; step < 5; step++) {
      const url = cursor
        ? `/api/editor/${id}/drafts/v1/history?limit=2&cursor=${encodeURIComponent(cursor)}`
        : `/api/editor/${id}/drafts/v1/history?limit=2`;
      const res = await call("maker", "GET", url);
      expect(res.status).toBe(200);
      const body = await json<{ history: { kind: string; rev?: number }[]; nextCursor: string | null; hasMore: boolean }>(res);
      seen.push(...body.history.map((h) => h.rev!));
      cursor = body.nextCursor;
      if (!body.hasMore) break;
    }
    expect(seen).toEqual([6, 5, 4, 3, 2, 1]);
    expect(cursor).toBeNull();
  });

  it("enforces per-edit workspace RBAC across mixed workspaces, keeps GET /:id/clips/:clip side-effect free, and applies merged limit on GET /history", async () => {
    const { setMemberWorkspaceRole, workspaceById } = await import("../lib/workspaces");
    const { setCurrentProjectId } = await import("../lib/workshop/workspace");

    if (!cookies["teammate"]) await login("teammate");
    const wsEditor = "22222222-0000-4000-8000-000000000099";
    writeFileSync(
      path.join(dir, "workshop", "projects", `${wsEditor}.json`),
      JSON.stringify({ id: wsEditor, owner: "maker", name: "Tiny Acrobatics Editable Brand", createdAt: 1, updatedAt: 1 }),
    );
    const team = workspaceById("maker")!;
    // teammate is viewer on SHARED_PROJECT_ID and editor (with media read-only) on wsEditor
    setMemberWorkspaceRole(team, "teammate", "owner", SHARED_PROJECT_ID, { role: "viewer" });
    setMemberWorkspaceRole(team, "teammate", "owner", wsEditor, { role: "editor", read: ["media"] });

    libraryDb().exec(`
      INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES
        ('lib_shared_v', 'maker', 'Shared Viewer Lib', 'local', '{"upload":"all","projectId":"${SHARED_PROJECT_ID}"}', 0),
        ('lib_shared_e', 'maker', 'Shared Editor Lib', 'local', '{"upload":"all","projectId":"${wsEditor}"}', 0);
      INSERT OR IGNORE INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES
        ('ast_sv1', 'lib_shared_v', 'video', 'Tiny Acrobatics Viewer Clip', 'maker', 0, NULL),
        ('ast_se1', 'lib_shared_e', 'video', 'Tiny Acrobatics Editor Clip', 'maker', 0, NULL),
        ('ast_sfx_ro', 'lib_shared_e', 'audio', 'Tiny Acrobatics Pop', 'maker', 0, NULL);
      INSERT OR IGNORE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, probe, created_by, created_at) VALUES
        ('ver_sv1', 'ast_sv1', 1, 'k_sv1', 1, 'x_sv1', 'ready', '{"duration":4,"width":1080,"height":1920,"fps":30,"acodec":"aac","vcodec":"h264"}', 'maker', 0),
        ('ver_se1', 'ast_se1', 1, 'k_se1', 1, 'x_se1', 'ready', '{"duration":4,"width":1080,"height":1920,"fps":30,"acodec":"aac","vcodec":"h264"}', 'maker', 0),
        ('ver_sfx_ro', 'ast_sfx_ro', 1, 'k_sfx_ro', 1, 'x_sfx_ro', 'ready', '{"duration":1.2,"width":0,"height":0,"fps":0,"acodec":"aac","vcodec":"","onsetS":0.04,"activeRmsDbfs":-16.5}', 'maker', 0);
    `);

    const viewerEdit = (await json<{ id: string }>(create("maker", ["ver_sv1"], { projectId: SHARED_PROJECT_ID }))).id;
    const editorEdit = (await json<{ id: string }>(create("maker", ["ver_se1"], { projectId: wsEditor }))).id;
    settle(viewerEdit);
    settle(editorEdit);
    await saveDraft(viewerEdit, "v1", { timeline: sampleTl(90), notes: [] });
    await saveDraft(editorEdit, "v1", { timeline: sampleTl(90), notes: [] });
    await saveStep(viewerEdit, "review", { v1: { assetId: "rev_viewer", n: 1 } });

    // 1. Active workspace = SHARED_PROJECT_ID (viewer): editing editorEdit (wsEditor) and POST /empty in wsEditor still SUCCEED!
    await setCurrentProjectId(findUser("teammate")!, SHARED_PROJECT_ID);
    const cutEditorOk = await call("teammate", "POST", `/api/editor/${editorEdit}/drafts/v1/cut`, {
      render: false,
      edits: [{ key: "V1:0", tail: -15 }],
    });
    expect(cutEditorOk.status).toBe(200);
    const emptyInEditorWs = await call("teammate", "POST", "/api/editor/empty", { name: "Tiny Acrobatics Empty", projectId: wsEditor });
    expect(emptyInEditorWs.status).toBe(201);

    // Media is read-only for teammate in wsEditor -> POST /:id/sfx returns 403 READ_ONLY
    const sfxBlocked = await call("teammate", "POST", `/api/editor/${editorEdit}/sfx`, { prompt: "whoosh" });
    expect(sfxBlocked.status).toBe(403);
    expect(await json(sfxBlocked)).toMatchObject({ code: "READ_ONLY" });

    // 2. Active workspace = wsEditor (editor): mutating viewerEdit (SHARED_PROJECT_ID) is STILL blocked with 403 READ_ONLY!
    await setCurrentProjectId(findUser("teammate")!, wsEditor);
    const cutViewerBlocked = await call("teammate", "POST", `/api/editor/${viewerEdit}/drafts/v1/cut`, {
      render: false,
      edits: [{ key: "V1:0", tail: -15 }],
    });
    expect(cutViewerBlocked.status).toBe(403);
    expect(await json(cutViewerBlocked)).toMatchObject({ code: "READ_ONLY" });

    const answersViewerBlocked = await call("teammate", "POST", `/api/editor/${viewerEdit}/drafts/v1/answers`, {
      answers: [{ id: "c1", reply: "Fixed" }],
    });
    expect(answersViewerBlocked.status).toBe(403);
    expect(await json(answersViewerBlocked)).toMatchObject({ code: "READ_ONLY" });

    // Trashed edit in viewer workspace cannot be restored when owner/member lacks write access on that workspace
    const memberViewerTrash = await json<{ id: string; draft: string }>(
      call("maker", "POST", "/api/editor/empty", { name: "Tiny Acrobatics Trashed", projectId: SHARED_PROJECT_ID }),
    );
    expect((await call("maker", "DELETE", `/api/editor/${memberViewerTrash.id}`)).status).toBe(200);
    const restoreViewerBlocked = await call("teammate", "POST", `/api/editor/${memberViewerTrash.id}/restore`);
    expect(restoreViewerBlocked.status).toBe(403);
    expect(await json(restoreViewerBlocked)).toMatchObject({ code: "READ_ONLY" });

    // 3. GET /:id/clips/:clip returns stored audio metrics and never mutates asset_versions.probe when metrics are absent
    const rawUnmeasured = '{"duration":1.5,"width":0,"height":0,"fps":0,"acodec":"aac","vcodec":""}';
    libraryDb().exec(`
      INSERT OR IGNORE INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES
        ('ast_sfx_plain', 'lib_shared_e', 'audio', 'Tiny Acrobatics Click', 'maker', 0, NULL);
      INSERT OR IGNORE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, probe, created_by, created_at) VALUES
        ('ver_sfx_plain', 'ast_sfx_plain', 1, 'k_missing_file', 1, 'x_sfx_plain', 'ready', '${rawUnmeasured}', 'maker', 0);
    `);
    const measuredClip = await call("teammate", "GET", `/api/editor/${editorEdit}/clips/ver_sfx_ro`);
    expect(measuredClip.status).toBe(200);
    expect(await json(measuredClip)).toMatchObject({ onsetS: 0.04, activeRmsDbfs: -16.5 });

    const plainClip = await call("teammate", "GET", `/api/editor/${editorEdit}/clips/ver_sfx_plain`);
    expect(plainClip.status).toBe(200);
    const probeAfter = (libraryDb().prepare("SELECT probe FROM asset_versions WHERE id = 'ver_sfx_plain'").get() as { probe: string }).probe;
    expect(probeAfter).toBe(rawUnmeasured);

    // 4. GET /:id/drafts/:name/history?limit=3 returns 3 merged entries (not 6) when both revisions and Review snapshots exist
    for (let i = 1; i <= 4; i++) {
      await saveDraft(editorEdit, "v1", { timeline: sampleTl(30 * i), notes: [`Merged rev ${i}`] });
      await saveFiled(editorEdit, "ast_hist_merge", i, { variant: "v1", timeline: sampleTl(30 * i), notes: [`Merged filed ${i}`] });
    }
    const mergedPage = await call("maker", "GET", `/api/editor/${editorEdit}/drafts/v1/history?limit=3`);
    expect(mergedPage.status).toBe(200);
    const mergedBody = await json<{ history: unknown[]; hasMore: boolean; nextCursor: string | null }>(mergedPage);
    expect(mergedBody.history).toHaveLength(3);
    expect(mergedBody.hasMore).toBe(true);
    expect(typeof mergedBody.nextCursor).toBe("string");

    // 5. POST /:id/branch blocks cross-workspace target_edit and allocates distinct s1/s2 slots under parallel calls
    const sourceTl = sampleTl(150);
    await saveDraft(editorEdit, "v1", { timeline: sourceTl, notes: ["branch source"] });

    const crossWorkspaceTarget = await json<{ id: string }>(
      call("maker", "POST", "/api/editor/empty", { name: "Other Workspace Target", projectId: SHARED_PROJECT_ID }),
    );
    const crossBranch = await call("maker", "POST", `/api/editor/${editorEdit}/branch`, {
      from_version: "v1",
      ranges: [{ start_s: 0, end_s: 2 }],
      target_edit: crossWorkspaceTarget.id,
    });
    expect(crossBranch.status).toBe(400);
    expect((await json<{ error: string }>(crossBranch)).error).toMatch(/same workspace/i);

    const [b1Res, b2Res] = await Promise.all([
      call("maker", "POST", `/api/editor/${editorEdit}/branch`, { from_version: "v1", ranges: [{ start_s: 0, end_s: 2 }], title: "Short A" }),
      call("maker", "POST", `/api/editor/${editorEdit}/branch`, { from_version: "v1", ranges: [{ start_s: 2, end_s: 4 }], title: "Short B" }),
    ]);
    expect(b1Res.status).toBe(200);
    expect(b2Res.status).toBe(200);
    const b1 = await json<{ draft: string }>(b1Res);
    const b2 = await json<{ draft: string }>(b2Res);
    expect([b1.draft, b2.draft].sort()).toEqual(["s1", "s2"]);
    expect(readDraft(editorEdit, "s1")).not.toBeNull();
    expect(readDraft(editorEdit, "s2")).not.toBeNull();

    // 6. On Team Server (CT_SERVER=server), POST /api/editor/render-check omits raw server disk path
    const { execFileSync } = await import("node:child_process");
    const { ffmpegCommand } = await import("../ffmpeg-runtime");
    const { previewFile, previewSigPath, timelineSignature } = await import("./preview");
    const prevServer = process.env.CT_SERVER;
    try {
      const mp4 = previewFile(editorEdit, "s1");
      mkdirSync(path.dirname(mp4), { recursive: true });
      execFileSync(ffmpegCommand(), [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc=size=160x90:rate=25:duration=1.5",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
        mp4,
      ]);
      process.env.CT_SERVER = "server";
      const sig = previewSigPath(editorEdit, "s1");
      writeFileSync(sig, timelineSignature(readDraft(editorEdit, "s1")!.timeline));
      const qcRes = await call("maker", "POST", "/api/editor/render-check", { edit: editorEdit, version: "s1" });
      expect(qcRes.status).toBe(200);
      const qcBody = await json<Omit<import("./pack").LocalRenderCheckResult, "path"> & { saved: boolean; path?: string }>(qcRes);
      expect(qcBody.version).toBe("s1");
      expect(qcBody.saved).toBe(true);
      expect(qcBody.path).toBeUndefined();
      const details = "/api/editor/" + editorEdit + "/drafts/s1/insight";
      const preferences = "/api/editor/" + editorEdit + "/editing-preferences";
      const saved = await json(call("maker", "GET", details));
      expect(saved.evidence).toMatchObject({ current: true, revision: saved.revision });
      expect(saved.evidence.identity).toBeUndefined();
      expect((await call("maker", "PUT", preferences, { before: "", text: "Keep the wide shot" })).status).toBe(200);
      expect((await call("maker", "PUT", preferences, { before: "", text: "Stale" })).status).toBe(409);
      expect((await json(call("maker", "GET", details))).preferences).toBe("Keep the wide shot");
      const { readEdit } = await import("./store");
      const { insight, editReminder, checkSummary } = await import("./insight");
      const summary = checkSummary(saved.revision, { ...qcBody, path: mp4,
        issues: ["Picture repetition could not be checked.", "SCRIPT_COVERAGE: missing private words"] });
      expect(summary.explanations).toEqual(["Picture repetition could not be checked.", "The timeline words do not match the expected script."]);
      expect((await insight(readEdit(editorEdit)!, "s1", "another"))?.preferences).toBe("");
      expect(await editReminder("maker", "unrelated", editorEdit)).toBe("");
      expect(await editReminder("maker", wsEditor, editorEdit, "/editor/" + editorEdit + "/s1")).toContain("Keep the wide shot");
      expect((await json(call("teammate", "GET", details))).preferences).toBe("");
      expect((await call("maker", "PUT", preferences, { before: "Keep the wide shot", text: "" })).status).toBe(200);
      const longNote = "A".repeat(4000) + "Private ending";
      await call("maker", "PUT", preferences, { before: "", text: longNote });
      const excerpt = await editReminder("maker", wsEditor, editorEdit, "/editor/" + editorEdit + "/s1");
      expect(excerpt).toContain("editor_guide");
      expect(excerpt).not.toContain("Private ending");
      expect((await json(call("maker", "GET", details))).preferences).toBe(longNote);
      const persist = vi.spyOn(await import("./insight"), "recordCheck").mockRejectedValueOnce(new Error("Disk full"));
      try {
        const fresh = await json(call("maker", "POST", "/api/editor/render-check",
          { edit: editorEdit, version: "s1", summaryOnly: true, timestamps: [0.5] }));
        expect(fresh.saved).toBe(false);
        expect(fresh.evidence.frameSeconds).toEqual([0.5]);
        expect(fresh.evidence.current).toBe(false);
        expect((await json(call("maker", "GET", details))).evidence.frameSeconds).toEqual([]);
      } finally { persist.mockRestore(); }
      writeFileSync(sig, "a previous draft");
      expect((await json(call("maker", "GET", details))).evidence.current).toBe(false);
      expect((await call("maker", "POST", "/api/editor/render-check", { edit: editorEdit, version: "s1" })).status).toBe(400);
      expect((await call("maker", "POST", `/api/editor/${editorEdit}/evaluate`, { version: "s1" })).status).toBe(400);
    } finally {
      if (prevServer === undefined) delete process.env.CT_SERVER;
      else process.env.CT_SERVER = prevServer;
    }
  });
});
