import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DraftHistoryEntry, Timeline } from "../../contracts/editor";
import { ToolError, type Args, type ToolContext } from "../mcp-tools/types";

vi.mock("../ai-complete", async (real) => {
  const m = await real<typeof import("../ai-complete")>();
  return { ...m, aiFor: vi.fn(() => ({ only: ["mac"] })) };
});
vi.mock("../ai-vision", () => ({
  completeVisionWithFallback: vi.fn(),
}));

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-agent-e2e-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-agent-e2e-test-secret";
process.env.ELEVENLABS_API_KEY = "";
delete process.env.ANTHROPIC_API_KEY;

const { completeVisionWithFallback } = await import("../ai-vision");
const { createUser, findUser, setOff } = await import("../users");
const app = (await import("../boot")).default;
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { ffmpegCommand } = await import("../ffmpeg-runtime");
const { libraryDb } = await import("../library/db");
const { ensureLibrary } = await import("../library/access");
const { indexAsset } = await import("../library/query");
const { saveMyKey } = await import("../my-keys");
const { sourcePath } = await import("../review");
const { createAnimation } = await import("./animation-styles");
const { readCards } = await import("./cards/state");
const { draftView, timelineDiff } = await import("./edits");
const { jobsOf, readDraft, readEdit, readStep, saveDraft, saveFiled, saveStep, unreadNote } = await import("./store");
const { emptyTracks } = await import("./timeline");
const { STEPS, tick } = await import("./worker");
const { editorAgentTools } = await import("../mcp-tools/editor-agent");

let cookie = "";
let libId = "";

const call = (method: string, url: string, body?: unknown) =>
  app.request(url, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- route answers read loosely
const json = async <T = any>(r: Response | Promise<Response>): Promise<T> => (await r).json() as Promise<T>;

/** Real Hono-backed ToolContext matching api/mcp.ts apiOf so MCP handlers hit real routes & SQLite. */
function realToolCtx(): ToolContext {
  const api = async (urlPath: string, method = "GET", body?: unknown): Promise<Response> => {
    const r = await call(method, urlPath, body);
    if (r.status === 404) throw new ToolError("Not found, or not this account's.");
    if (!r.ok) {
      const j = (await r.json().catch(() => null)) as { error?: string } | null;
      throw new ToolError(j?.error || `${urlPath} answered ${r.status}`);
    }
    return r;
  };
  return {
    user: findUser("maker")!,
    origin: "http://test",
    api,
    json: async <T = Args>(urlPath: string, method = "GET", body?: unknown) => (await (await api(urlPath, method, body)).json()) as T,
    sure: async () => {},
    notTheirs: async () => false,
  };
}

/** Generates a valid PCM 16-bit mono WAV buffer in memory (zero network, zero subprocess). */
function makeWavBuffer(durationS: number, freqHz = 440, sampleRate = 8000): Uint8Array {
  const samples = Math.max(1, Math.round(durationS * sampleRate));
  const dataBytes = samples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 16000);
    view.setInt16(44 + i * 2, sample, true);
  }
  return new Uint8Array(buf);
}

/** Builds a valid talking-head timeline with `clips` consecutive 1-second (30f) segments at 30 fps. */
function makeTimeline(opts: { name?: string; clips?: number; clipLen?: number; src?: string } = {}): Timeline {
  const src = opts.src ?? "ver_talk1";
  const clips = opts.clips ?? 3;
  const clipLen = opts.clipLen ?? 30;
  const tracks = emptyTracks();
  for (let k = 0; k < clips; k++) {
    const rec = k * clipLen;
    const inF = k * 100;
    tracks.V1.items.push({ src, in: inF, len: clipLen, rec, link: `c${k}` });
    tracks.A1.items.push({ src, in: inF, len: clipLen, rec, link: `c${k}` });
  }
  return {
    name: opts.name ?? "E2E v1",
    fps: 30,
    width: 1080,
    height: 1920,
    tracks,
    markers: [],
    sources: {
      [src]: { versionId: src, name: "Talk 1", fps: 30, tc: 0, dur: 900, w: 1080, h: 1920 },
    },
  };
}

/** Files a draft version in Review (both editor store and Review disk metadata + timeline view). */
async function fileInReviewFixture(editId: string, variant: string, timeline: Timeline, n = 1, assetId = randomUUID(), notes?: string[]) {
  const prev = readStep(editId, "review") ?? {};
  await saveStep(editId, "review", { ...prev, [variant]: { assetId, n } });
  await saveFiled(editId, assetId, n, { variant, timeline, ...(notes ? { notes } : {}) });

  const vDir = path.join(dir, "review", assetId, `v${n}`);
  mkdirSync(vDir, { recursive: true });
  writeFileSync(path.join(vDir, "timeline"), JSON.stringify(draftView(timeline)));
  const metaFile = path.join(dir, "review", assetId, "meta.json");
  let versions: Record<string, unknown>[] = [];
  try {
    versions = (JSON.parse(readFileSync(metaFile, "utf8")) as { versions?: Record<string, unknown>[] }).versions ?? [];
  } catch {
    /* first version */
  }
  const durS = Math.max(1, ...timeline.tracks.V1.items.map((i) => (i.rec + i.len) / timeline.fps));
  versions = [
    ...versions.filter((v) => v.n !== n),
    {
      n,
      name: `${variant}_v${n}.mp4`,
      mime: "video/mp4",
      bytes: 1024,
      duration: durS,
      fps: timeline.fps,
      width: timeline.width,
      height: timeline.height,
      status: "ready",
      progress: 100,
      timelineFile: "draft.view.json",
      draft: { edit: editId, name: variant },
      createdAt: Date.now(),
    },
  ];
  writeFileSync(
    metaFile,
    JSON.stringify({
      id: assetId,
      name: timeline.name,
      owner: "maker",
      versions,
      approval: { status: "needs_review" },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }),
  );
  return { assetId, n };
}

/** Seeds a ready video asset + version in `maker`'s Media Library with optional B-roll metadata & FTS indexing. */
function seedVideoAsset(opts: {
  assetId: string;
  versionId: string;
  title: string;
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  roll?: "a" | "b";
  filedRoll?: "a" | "b";
  description?: string;
  tags?: string[];
}) {
  const db = libraryDb();
  const probe = JSON.stringify({
    duration: opts.duration ?? 30,
    width: opts.width ?? 1080,
    height: opts.height ?? 1920,
    fps: opts.fps ?? 30,
    rotation: 0,
    format: "mov,mp4",
    vcodec: "h264",
    pixFmt: "yuv420p",
    acodec: "aac",
  });
  db.prepare(
    `INSERT INTO assets (id, library_id, kind, title, current_version_id, roll, filed_roll, created_by, created_at)
     VALUES (?, ?, 'video', ?, ?, ?, ?, 'maker', ?)`,
  ).run(opts.assetId, libId, opts.title, opts.versionId, opts.roll ?? null, opts.filedRoll ?? null, Date.now());
  db.prepare(
    `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
     VALUES (?, ?, 1, ?, 1024, ?, ?, 'ready', 'maker', ?)`,
  ).run(opts.versionId, opts.assetId, `key_${opts.versionId}`, `sha_${opts.versionId}`, probe, Date.now());
  if (opts.description) {
    db.prepare(`INSERT INTO descriptions (version_id, source, text, roll, created_at) VALUES (?, 'ai', ?, ?, ?)`).run(
      opts.versionId,
      opts.description,
      opts.roll ?? null,
      Date.now(),
    );
  }
  for (const tag of opts.tags ?? []) {
    db.prepare(`INSERT OR IGNORE INTO asset_tags (asset_id, tag) VALUES (?, ?)`).run(opts.assetId, tag);
  }
  indexAsset(db, opts.assetId);
}

const createEditApi = async (sources: string[], extra: Record<string, unknown> = {}) => {
  const res = await call("POST", "/api/editor", { name: "Agent E2E", sources, ...extra });
  expect(res.status).toBe(200);
  return (await json<{ id: string }>(res)).id;
};

const drain = async () => {
  while (await tick(10 ** 13));
};

beforeAll(async () => {
  setOff(createUser("maker", "password1", { role: "user" }), []);
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "maker", password: "password1" }),
  });
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;

  libId = (await ensureLibrary("maker"))!;
  libraryDb().prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.upload', 'all') WHERE id = ?").run(libId);

  seedVideoAsset({ assetId: "ast_talk1", versionId: "ver_talk1", title: "Talk 1", roll: "a", description: "Speaker talking to camera in studio" });
  seedVideoAsset({ assetId: "ast_talk2", versionId: "ver_talk2", title: "Talk 2", roll: "a", description: "Second take talking to camera" });
  seedVideoAsset({
    assetId: "ast_broll_harbour",
    versionId: "ver_broll_harbour",
    title: "Harbour Sailboat",
    duration: 6,
    roll: "b",
    filedRoll: "b",
    description: "Golden sunset sailboat gliding through calm harbour marina water",
    tags: ["harbour", "sailboat", "sunset"],
  });
  seedVideoAsset({
    assetId: "ast_broll_mountain",
    versionId: "ver_broll_mountain",
    title: "Alpine Snowboard",
    duration: 6,
    roll: "b",
    filedRoll: "b",
    description: "Snowboarder carving deep alpine powder down snowy mountain ridge",
    tags: ["mountain", "snowboard", "powder"],
  });

  // Synthetic test token (non-secret format) for ElevenLabs SFX tests
  saveMyKey("maker", "ELEVENLABS_API_KEY", "test-elevenlabs-key-maker");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(completeVisionWithFallback).mockReset();
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(rootReplaced)("Editor V2 + Agent Core E2E Suite", () => {
  it("keeps the chosen output through creation and review even when the source is an interview", async () => {
    const id = await createEditApi(["ver_talk1"], { brief: "Use the podcast interview", mode: "agent", policy: { format: "documentary" } });
    expect(readEdit(id)!.policy?.format).toBe("documentary");
    const result = await editorAgentTools.handlers.editor_view!({ edit: id }, realToolCtx()) as { view: string };
    expect(result.view).toContain("format=documentary");
    expect(result.view).not.toContain("Format defaults");
    expect(jobsOf(id)).toEqual([]);
  });

  it("1. No rogue full script rebuild after feedback (rebuild: false) + patch + job drain; busy 409 guard", async () => {
    const id = await createEditApi(["ver_talk1"], { voice: { fx: "studio" } });
    const tl = makeTimeline({ clips: 3, clipLen: 30 });
    // Fresh analysis + prior script read timestamp so unreadNote() WOULD trigger if a rebuild-eligible note existed
    await saveStep(id, "analysis", { sentences: [], notes: [], sources: ["ver_talk1"] });
    await saveStep(id, "read", { at: Date.now() - 10_000 });
    await saveDraft(id, "v1", { timeline: tl, notes: ["Initial draft"] });
    const { assetId, n } = await fileInReviewFixture(id, "v1", tl, 1);

    // Non-rebuilding feedback note (chat agent path)
    const fbRes = await call("POST", `/api/editor/${id}/feedback`, { text: "Swap take at 0:10", rebuild: false });
    expect(fbRes.status).toBe(200);
    const fb = await json<{ queued: boolean }>(fbRes);
    expect(fb.queued).toBe(false);
    expect(readEdit(id)!.feedback).toEqual([
      expect.objectContaining({ from: "chat", by: "maker", text: "Swap take at 0:10", rebuild: false }),
    ]);
    expect(unreadNote(id)).toBeUndefined();

    // Patch v1 through /cut -> queues post
    const cutRes = await call("POST", `/api/editor/${id}/drafts/v1/cut`, {
      asset: assetId,
      n,
      edits: [{ key: "V1:30", label: "Clip 2", head: -5 }],
    });
    expect(cutRes.status).toBe(200);
    expect(jobsOf(id).map((j) => [j.kind, j.variant, j.state])).toEqual([["post", "v1", "queued"]]);

    // While busy: default feedback (rebuild: true) returns 409 and does NOT save the note
    const busyRebuild = await call("POST", `/api/editor/${id}/feedback`, { text: "Start over" });
    expect(busyRebuild.status).toBe(409);
    expect(readEdit(id)!.feedback!.some((x) => x.text === "Start over")).toBe(false);

    // While busy: rebuild: false still succeeds and saves the note without triggering a rogue rebuild
    const busyNote = await call("POST", `/api/editor/${id}/feedback`, { text: "Also tighten pacing", rebuild: false });
    expect(busyNote.status).toBe(200);
    expect((await json<{ queued: boolean }>(busyNote)).queued).toBe(false);
    expect(readEdit(id)!.feedback!.map((x) => x.text)).toEqual(["Swap take at 0:10", "Also tighten pacing"]);

    // Run real worker tick/queueNext through post -> sound -> preview -> file
    const savedSteps = { post: STEPS.post!, sound: STEPS.sound!, preview: STEPS.preview!, file: STEPS.file! };
    const ran: string[] = [];
    STEPS.post = async ({ variant }) => void ran.push(`post:${variant}`);
    STEPS.sound = async ({ variant }) => void ran.push(`sound:${variant}`);
    STEPS.preview = async ({ variant }) => void ran.push(`preview:${variant}`);
    STEPS.file = async ({ variant }) => void ran.push(`file:${variant}`);
    try {
      await drain();
    } finally {
      Object.assign(STEPS, savedSteps);
    }

    expect(ran).toEqual(["post:v1", "sound:v1", "preview:v1", "file:v1"]);
    const allJobs = jobsOf(id);
    expect(allJobs.some((j) => j.kind === "script" || j.kind === "analyze")).toBe(false);
    expect(allJobs.map((j) => [j.kind, j.state])).toEqual([
      ["post", "done"],
      ["sound", "done"],
      ["preview", "done"],
      ["file", "done"],
    ]);
  });

  it("2. Multi-tool single-turn staging (render: false on /cut + /cards -> /render queues cards; MCP editor_patch + editor_render queues post)", async () => {
    // Part A: HTTP routes staging /cut + /cut + /cards -> /render queues "cards"
    const anim = createAnimation("maker", { name: "E2E Cards", brief: "Clean minimal text cards" });
    if (typeof anim === "string") throw new Error(anim);

    const id = await createEditApi(["ver_talk1"], { animation: anim.id });
    const tl = makeTimeline({ clips: 5, clipLen: 30 }); // 150 frames = 5.0 s
    await saveDraft(id, "v1", { timeline: tl, notes: ["Initial"] });
    const { assetId, n } = await fileInReviewFixture(id, "v1", tl, 1);

    const cut1 = await call("POST", `/api/editor/${id}/drafts/v1/cut`, {
      asset: assetId,
      n,
      edits: [{ key: "V1:60", label: "Clip 3", head: -5 }],
      render: false,
    });
    expect(cut1.status).toBe(200);
    expect((await json<{ staged?: boolean }>(cut1)).staged).toBe(true);
    expect(jobsOf(id)).toEqual([]);

    // Second staged cut succeeds (NO 409) and preserves first cut
    const cut2 = await call("POST", `/api/editor/${id}/drafts/v1/cut`, {
      edits: [{ key: "V1:0", label: "Clip 1", tail: -5 }],
      render: false,
    });
    expect(cut2.status).toBe(200);
    expect((await json<{ staged?: boolean }>(cut2)).staged).toBe(true);
    expect(jobsOf(id)).toEqual([]);

    const stagedV1 = readDraft(id, "v1")!.timeline.tracks.V1.items;
    expect(stagedV1[0]!.len).toBe(25); // Clip 1 tail -5
    expect(stagedV1[2]!.len).toBe(25); // Clip 3 head -5
    expect(stagedV1[2]!.in).toBe(205);

    // Stage planned cards with render: false (NO 409)
    const cardsRes = await call("POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Key takeaway", from: 1.0, to: 3.0 }],
      render: false,
    });
    expect(cardsRes.status).toBe(200);
    expect((await json<{ staged?: boolean }>(cardsRes)).staged).toBe(true);
    expect(jobsOf(id)).toEqual([]);
    expect(readCards(id, "v1")?.cards).toHaveLength(1);

    // POST /render queues "cards" because an undrawn planned card exists
    const renderCards = await call("POST", `/api/editor/${id}/drafts/v1/render`, {});
    expect(renderCards.status).toBe(200);
    expect(jobsOf(id).map((j) => [j.kind, j.variant, j.state])).toEqual([["cards", "v1", "queued"]]);
    await call("POST", `/api/editor/${id}/stop`);

    // Part B: MCP handlers editor_patch(..., render: false) chained + editor_render -> queues "post"
    const id2 = await createEditApi(["ver_talk1"]);
    const tl2 = makeTimeline({ clips: 3, clipLen: 30 });
    await saveDraft(id2, "v1", { timeline: tl2, notes: ["Initial"] });
    await fileInReviewFixture(id2, "v1", tl2, 1);

    const ctx = realToolCtx();
    const p1 = (await editorAgentTools.handlers.editor_patch!(
      { edit: id2, version: "v1", edits: [{ key: "V1:30", label: "Clip 2", head: -6 }], render: false },
      ctx,
    )) as Args;
    expect(p1.staged).toBe(true);
    expect((p1.changed as string[]).length).toBeGreaterThan(0);
    expect(jobsOf(id2)).toEqual([]);

    const p2 = (await editorAgentTools.handlers.editor_patch!(
      { edit: id2, version: "v1", edits: [{ key: "V1:0", label: "Clip 1", tail: -4 }], render: false },
      ctx,
    )) as Args;
    expect(p2.staged).toBe(true);
    expect(jobsOf(id2)).toEqual([]);

    const v1Items2 = readDraft(id2, "v1")!.timeline.tracks.V1.items;
    expect(v1Items2[0]!.len).toBe(26);
    expect(v1Items2[1]!.len).toBe(24);

    const rendered = (await editorAgentTools.handlers.editor_render!({ edit: id2, version: "v1" }, ctx)) as Args;
    expect(rendered.queued).toBe(true);
    expect(jobsOf(id2).map((j) => [j.kind, j.variant, j.state])).toEqual([["post", "v1", "queued"]]);
    await call("POST", `/api/editor/${id2}/stop`);
  });

  it("places the exact ChatGPT effect after a computer finishes it, without a second generation", async () => {
    const { WORK_V } = await import("../../contracts/work");
    const { pairDevice, saveReport, setDeviceWork, touchDevice } = await import("../lib/devices");
    const { claimTask, runTaskJob } = await import("../work/tasks");
    const { client } = await import("../work/computer");
    const sound = await import("../lib/codex-sound");
    const generate = vi.spyOn(sound, "codexSound").mockResolvedValue(Buffer.from(makeWavBuffer(1.8, 320)));
    const id = await createEditApi(["ver_talk1"]);
    const tl = makeTimeline({ clips: 3, clipLen: 30 });
    await saveDraft(id, "v1", { timeline: tl, notes: [] });
    await fileInReviewFixture(id, "v1", tl);
    const request = { prompt: "Single brass coin on a wooden table, dry close Foley, no music or speech", provider: "chatgpt", seconds: 1.8 };
    const route = `/api/editor/${id}/sfx`;
    const pc = pairDevice("maker", "Studio");
    const other = pairDevice("other", "Elsewhere");
    for (const { device } of [other, pc]) {
      saveReport(device.id, { at: Date.now(), drivers: [{ driver: "codex", installed: true, signedIn: device.id === other.device.id }], homes: [] });
      setDeviceWork(device.id, { v: WORK_V, steps: [], tasks: ["chatgpt-sfx"] });
      touchDevice(device.id);
    }
    expect((await json(await call("POST", route, request))).error).toContain("use_file");
    saveReport(pc.device.id, { at: Date.now(), drivers: [{ driver: "codex", installed: true, signedIn: true }], homes: [] });
    expect(await json(await call("POST", route, { ...request, timeout_ms: 1 }))).toEqual({ pending: true });
    expect(claimTask(other.device)).toBeNull();
    const task = claimTask(pc.device);
    expect(task?.task.kind).toBe("chatgpt-sfx");
    const c = client({ server: "http://server.test", token: pc.token, fetch: (url, init) => Promise.resolve(app.request(url, init)) });
    expect(await runTaskJob(task!, c, {})).toBe("done");
    const { versionId } = await json(await call("POST", route, request));
    expect(versionId).toBeTruthy();
    const place = editorAgentTools.handlers.sfx_add!;
    const out = await place({ edit: id, version: "v1", render: false, sounds: [
      { ...request, at: 1 }, { version_id: versionId, at: 1.1, align: "start", gain: -18 },
    ] }, realToolCtx()) as Args;
    expect(out.staged).toBe(true);
    expect(out.sources).toEqual([expect.objectContaining({ key: versionId })]);
    const { tracks, sources } = readDraft(id, "v1")!.timeline;
    expect(sources[versionId]?.soundKind).toBe("effect");
    expect(tracks.A3.items[0]?.src).toBe(versionId);
    expect(tracks.A4?.items[0]).toMatchObject({ src: versionId, rec: 33, gainDb: -18 });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("3. SFX generation is immediately ready/playable/placeable; sfx_add clamps near cut end and reports HTTP 500 without losing sibling SFX", async () => {
    const wav1s = makeWavBuffer(1.0, 440);
    const wav2s = makeWavBuffer(2.0, 660);
    const elevenFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://api.elevenlabs.io/")) throw new Error(`unexpected external fetch: ${url}`);
      const payload = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (payload.text?.includes("broken-500")) {
        return Response.json({ detail: { message: "upstream boom" } }, { status: 500 });
      }
      if (payload.text?.includes("near end")) {
        return new Response(wav2s, { status: 200, headers: { "content-type": "audio/wav" } });
      }
      return new Response(wav1s, { status: 200, headers: { "content-type": "audio/wav" } });
    });
    vi.stubGlobal("fetch", elevenFetch);

    // Part A: POST /:id/sfx -> immediately state='ready' + probe in SQLite -> GET /clips/:id 200 -> POST /cut on A3 200
    const id = await createEditApi(["ver_talk1"]);
    const tl = makeTimeline({ clips: 3, clipLen: 30 }); // 90 frames = 3.0 s
    await saveDraft(id, "v1", { timeline: tl, notes: ["Initial"] });
    await fileInReviewFixture(id, "v1", tl, 1);

    const sfxRes = await call("POST", `/api/editor/${id}/sfx`, { prompt: "crisp whoosh riser", seconds: 1 });
    expect(sfxRes.status).toBe(200);
    const sfx = await json<{ versionId: string; title: string; seconds: number | null }>(sfxRes);
    expect(sfx.versionId).toBeTruthy();
    expect(sfx.seconds).not.toBeNull();
    expect(sfx.seconds!).toBeGreaterThan(0.8);

    const row = libraryDb()
      .prepare("SELECT state, probe FROM asset_versions WHERE id = ?")
      .get(sfx.versionId) as { state: string; probe: string | null } | undefined;
    expect(row?.state).toBe("ready");
    expect(row?.probe).not.toBeNull();
    expect((JSON.parse(row!.probe!) as { duration: number }).duration).toBeGreaterThan(0.8);

    const clipRes = await call("GET", `/api/editor/${id}/clips/${sfx.versionId}`);
    expect(clipRes.status).toBe(200);
    const clip = await json<{ source: { versionId: string; dur: number; fps: number }; sound: boolean }>(clipRes);
    expect(clip.sound).toBe(true);
    expect(clip.source.dur).toBeGreaterThan(0);

    const placeRes = await call("POST", `/api/editor/${id}/drafts/v1/cut`, {
      sources: [sfx.versionId],
      edits: [{ key: "A3:new1", label: "Whoosh", add: { track: "A3", src: sfx.versionId, in: 0, rec: 15, len: Math.min(15, clip.source.dur) }, gain: -12 }],
      render: false,
    });
    expect(placeRes.status).toBe(200);
    const a3Items = readDraft(id, "v1")!.timeline.tracks.A3.items;
    expect(a3Items).toHaveLength(1);
    expect(a3Items[0]).toMatchObject({ src: sfx.versionId, rec: 15, gainDb: -12 });

    // Part B: sfx_add MCP handler near cut end (2.5s of 3.0s cut with 2.0s SFX) + sibling fast HTTP 500 error
    const id2 = await createEditApi(["ver_talk1"]);
    const tl2 = makeTimeline({ clips: 3, clipLen: 30 }); // 90 frames = 3.0 s
    await saveDraft(id2, "v1", { timeline: tl2, notes: ["Initial"] });
    await fileInReviewFixture(id2, "v1", tl2, 1);

    const ctx = realToolCtx();
    const out = (await editorAgentTools.handlers.sfx_add!(
      {
        edit: id2,
        version: "v1",
        sounds: [
          { at: 2.5, prompt: "shimmer chime near end", seconds: 2, gain: -9 },
          { at: 1.0, prompt: "broken-500 metallic clang", seconds: 1 },
        ],
        render: false,
      },
      ctx,
    )) as Args;

    // Fast HTTP 500 is classified as `failed`, NEVER as `not_started` (timeout)
    expect(out.not_started).toBeUndefined();
    expect(out.failed).toEqual([
      expect.objectContaining({
        at: 1.0,
        prompt: "broken-500 metallic clang",
        error: expect.stringMatching(/ElevenLabs|500|upstream/i),
      }),
    ]);

    // Sibling near-end SFX was preserved, clamped to remaining timeline length (<= 90 frames), and patched onto A3
    expect(out.staged).toBe(true);
    expect(out.sounds).toEqual(["shimmer chime near end"]);
    const placedA3 = readDraft(id2, "v1")!.timeline.tracks.A3.items;
    expect(placedA3).toHaveLength(1);
    expect(placedA3[0]!.rec).toBe(75); // 2.5 s * 30 fps
    expect(placedA3[0]!.len).toBeGreaterThan(0);
    expect(placedA3[0]!.rec + placedA3[0]!.len).toBeLessThanOrEqual(90);
    expect(placedA3[0]!.gainDb).toBe(-9);
  });

  it("4. Duplicate V2:new1 keys in a single POST /cut batch keep BOTH B-roll clips on V2", async () => {
    const id = await createEditApi(["ver_talk1"]);
    const tl = makeTimeline({ clips: 5, clipLen: 30 }); // 150 frames
    await saveDraft(id, "v1", { timeline: tl, notes: ["Initial"] });
    const { assetId, n } = await fileInReviewFixture(id, "v1", tl, 1);

    const res = await call("POST", `/api/editor/${id}/drafts/v1/cut`, {
      asset: assetId,
      n,
      sources: ["ver_broll_harbour", "ver_broll_mountain"],
      edits: [
        { key: "V2:new1", label: "Harbour Sailboat", add: { track: "V2", src: "ver_broll_harbour", in: 0, rec: 15, len: 30 } },
        { key: "V2:new1", label: "Alpine Snowboard", add: { track: "V2", src: "ver_broll_mountain", in: 0, rec: 75, len: 30 } },
      ],
      render: false,
    });
    expect(res.status).toBe(200);

    const v2 = readDraft(id, "v1")!.timeline.tracks.V2.items;
    expect(v2).toHaveLength(2);
    expect(v2.map((i) => ({ src: i.src, rec: i.rec, len: i.len }))).toEqual([
      { src: "ver_broll_harbour", rec: 15, len: 30 },
      { src: "ver_broll_mountain", rec: 75, len: 30 },
    ]);
  });

  it("5. GET /api/editor/:id/broll/search without brollCollectionId returns matching library B-roll hits", async () => {
    // Case A: Edit with talking-head source and NO brollCollectionId
    const talkingEditId = await createEditApi(["ver_talk1"]);
    expect(readEdit(talkingEditId)!.brollCollectionId).toBeNull();

    const r1 = await call("GET", `/api/editor/${talkingEditId}/broll/search?q=${encodeURIComponent("sailboat harbour sunset")}`);
    expect(r1.status).toBe(200);
    const b1 = await json<{ hits: { id: string; title: string }[] }>(r1);
    expect(b1.hits.length).toBeGreaterThan(0);
    expect(b1.hits[0]).toMatchObject({ id: "ver_broll_harbour", title: "Harbour Sailboat" });

    // Case B: Empty edit (sources: []) and NO brollCollectionId
    const emptyRes = await call("POST", "/api/editor/empty", { name: "Blank B-roll search" });
    expect(emptyRes.status).toBe(201);
    const emptyId = (await json<{ id: string }>(emptyRes)).id;
    expect(readEdit(emptyId)!.sources).toEqual([]);
    expect(readEdit(emptyId)!.brollCollectionId).toBeNull();

    const r2 = await call("GET", `/api/editor/${emptyId}/broll/search?q=${encodeURIComponent("snowboard alpine mountain")}`);
    expect(r2.status).toBe(200);
    const b2 = await json<{ hits: { id: string; title: string }[] }>(r2);
    expect(b2.hits.length).toBeGreaterThan(0);
    expect(b2.hits[0]).toMatchObject({ id: "ver_broll_mountain", title: "Alpine Snowboard" });
  });

  it("6. Real version history & rollback (v1..v4 -> restore AI rev v3 + restore filed Review version)", async () => {
    const id = await createEditApi(["ver_talk1"]);
    const tl1 = makeTimeline({ name: "Draft v1", clips: 2, clipLen: 30 }); // 2.0 s
    const tl2 = makeTimeline({ name: "Draft v2", clips: 3, clipLen: 30 }); // 3.0 s
    const tl3 = makeTimeline({ name: "Draft v3 AI", clips: 4, clipLen: 30 }); // 4.0 s
    const tl4 = makeTimeline({ name: "Draft v4", clips: 5, clipLen: 30 }); // 5.0 s

    // Save v1 -> overwrite with v2 -> file v2 in Review -> overwrite with v3 (AI cut + transient due/critiqueOnly) -> overwrite with v4
    await saveDraft(id, "v1", { timeline: tl1, notes: ["AI initial draft"] });
    await saveDraft(id, "v1", { timeline: tl2, notes: ["Cut by the AI on the timeline: v2"] });
    const { assetId } = await fileInReviewFixture(id, "v1", tl2, 1, randomUUID(), ["Filed v2 snapshot"]);
    await saveDraft(id, "v1", { timeline: tl3, notes: ["Cut by the AI on the timeline: v3 AI cut"], due: 1, critiqueOnly: true });
    await saveDraft(id, "v1", { timeline: tl4, notes: ["Cut by the AI on the timeline: v4"] });

    // Give distinct mtimes so history ordering is deterministic
    const baseMs = Date.now() - 10_000;
    const dDir = path.join(dir, "editor", id, "drafts");
    utimesSync(path.join(dDir, "v1.r1.json"), new Date(baseMs + 1000), new Date(baseMs + 1000));
    utimesSync(path.join(dDir, "v1.r2.json"), new Date(baseMs + 2000), new Date(baseMs + 2000));
    utimesSync(path.join(dir, "editor", id, "filed", `${assetId}.1.json`), new Date(baseMs + 2500), new Date(baseMs + 2500));
    utimesSync(path.join(dDir, "v1.r3.json"), new Date(baseMs + 3000), new Date(baseMs + 3000));

    const histRes = await call("GET", `/api/editor/${id}/drafts/v1/history`);
    expect(histRes.status).toBe(200);
    const { history } = await json<{ history: DraftHistoryEntry[] }>(histRes);

    const revs = history.filter((h) => h.kind === "revision");
    const reviews = history.filter((h) => h.kind === "review");
    expect(revs.map((r) => r.rev).sort((a, b) => a! - b!)).toEqual([1, 2, 3]);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ kind: "review", assetId, reviewVersion: 1, durationS: 3 });

    const rev3 = revs.find((r) => r.rev === 3)!;
    expect(rev3.handCut).toBe(false); // AI cut, NOT "Cut by hand"
    expect(rev3.durationS).toBe(4);

    // Restore v3 (AI cut revision) with render: false -> exact timeline match & transient due/critiqueOnly stripped
    const resV3 = await call("POST", `/api/editor/${id}/drafts/v1/restore`, { rev: 3, render: false });
    expect(resV3.status).toBe(200);
    expect((await json<{ staged?: boolean }>(resV3)).staged).toBe(true);
    expect(jobsOf(id)).toEqual([]);

    const restoredV3 = readDraft(id, "v1")!;
    expect(restoredV3.timeline).toEqual(tl3);
    expect(restoredV3.due).toBeUndefined();
    expect(restoredV3.critiqueOnly).toBeUndefined();

    // Restore filed Review version 1 with render: false -> exact timeline match to tl2
    const resRev = await call("POST", `/api/editor/${id}/drafts/v1/restore`, { reviewVersion: 1, render: false });
    expect(resRev.status).toBe(200);
    expect((await json<{ staged?: boolean }>(resRev)).staged).toBe(true);
    expect(jobsOf(id)).toEqual([]);
    expect(readDraft(id, "v1")!.timeline).toEqual(tl2);
  });

  it("7. Existing audio gain (-6 dB) and reset (gain: 0) persist through POST /cut and report in timelineDiff / editor_patch", async () => {
    const id = await createEditApi(["ver_talk1"]);
    const tl0 = makeTimeline({ clips: 2, clipLen: 30 });
    await saveDraft(id, "v1", { timeline: tl0, notes: ["Initial"] });
    await fileInReviewFixture(id, "v1", tl0, 1);

    const ctx = realToolCtx();

    // Adjust gain to -6 dB on existing A1:0 via editor_patch -> hits real POST /cut and computes real timelineDiff
    const down = (await editorAgentTools.handlers.editor_patch!(
      { edit: id, version: "v1", edits: [{ key: "A1:0", label: "Voice 1", gain: -6 }], render: false },
      ctx,
    )) as Args;
    expect(down.staged).toBe(true);

    const tlMinus6 = readDraft(id, "v1")!.timeline;
    expect(tlMinus6.tracks.A1.items[0]!.gainDb).toBe(-6);
    expect(down.changed).toEqual(["A1 Talk 1: gain -6 dB"]);
    expect(timelineDiff(tl0, tlMinus6)).toEqual(["A1 Talk 1: gain -6 dB"]);

    // Reset gain to 0 dB via POST /cut directly (verifies cleanEdits does NOT drop gain: 0)
    const resetRes = await call("POST", `/api/editor/${id}/drafts/v1/cut`, {
      edits: [{ key: "A1:0", label: "Voice 1", gain: 0 }],
      render: false,
    });
    expect(resetRes.status).toBe(200);

    const tlZero = readDraft(id, "v1")!.timeline;
    expect(tlZero.tracks.A1.items[0]!.gainDb).toBeUndefined();
    expect(timelineDiff(tlMinus6, tlZero)).toEqual(["A1 Talk 1: gain reset to 0 dB"]);
  });

  it("8. On-demand POST /drafts/:name/critique on a filed draft updates d.critique, clears critiqueOnly, and files ZERO duplicate Review version", async () => {
    const id = await createEditApi(["ver_talk1"]);
    const tl = makeTimeline({ clips: 1, clipLen: 60 }); // 2.0 s single shot
    await saveDraft(id, "v1", { timeline: tl, notes: ["Filed cut"] });
    const { assetId } = await fileInReviewFixture(id, "v1", tl, 1);

    // Generate a tiny real 2-second non-black MP4 with clean -14 LUFS audio at the filed Review video path
    const videoFile = sourcePath(assetId, 1);
    execFileSync(ffmpegCommand(), [
      "-v", "error",
      "-f", "lavfi",
      "-i", "color=c=0x2266cc:s=320x180:d=2:r=30",
      "-f", "lavfi",
      "-i", "sine=frequency=440:duration=2",
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-af", "volume=+6dB",
      "-c:a", "aac",
      "-shortest",
      "-y",
      "-f", "mp4",
      videoFile,
    ]);

    vi.mocked(completeVisionWithFallback).mockImplementation(async (_sys, _usr, images, _sig, parse) => {
      expect(images.length).toBeGreaterThan(0);
      return {
        value: parse(JSON.stringify({ ok: false, fails: [{ n: 1, why: "Framing slightly tight" }] })),
        provider: "mac",
        model: "test-vision",
      } as never;
    });

    const critRes = await call("POST", `/api/editor/${id}/drafts/v1/critique`);
    expect(critRes.status).toBe(200);
    expect(readDraft(id, "v1")!.critiqueOnly).toBe(true);
    expect(jobsOf(id).map((j) => [j.kind, j.variant, j.state])).toEqual([["critique", "v1", "queued"]]);

    // Execute real critiqueStep via worker tick()
    await drain();

    expect(completeVisionWithFallback).toHaveBeenCalledTimes(1);
    const after = readDraft(id, "v1")!;
    expect(after.critiqueOnly).toBeUndefined();
    expect(after.critique).toMatchObject({
      ok: false,
      round: 1,
      fails: [{ n: 1, why: "Framing slightly tight", at: 0, dur: 2 }],
    });

    // ZERO duplicate Review version filed and no extra jobs queued
    expect(readStep(id, "review")).toEqual({ v1: { assetId, n: 1 } });
    const reviewMeta = JSON.parse(readFileSync(path.join(dir, "review", assetId, "meta.json"), "utf8")) as { versions: { n: number }[] };
    expect(reviewMeta.versions).toHaveLength(1);
    expect(jobsOf(id).map((j) => [j.kind, j.state])).toEqual([["critique", "done"]]);
  });
});
