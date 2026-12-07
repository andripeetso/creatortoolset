import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Timeline } from "../../contracts/editor";
import type { ItemEdit, TimelineView } from "../../contracts/edit-timeline";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-revise-symbolic-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-revise-symbolic-secret";

vi.mock("../assistant", async (real) => {
  const m = await real<typeof import("../assistant")>();
  return {
    ...m,
    canStartEditTurn: vi.fn(() => false),
    startEditTurn: vi.fn(() => null),
  };
});

const { createUser, setOff } = await import("../users");
const { canStartEditTurn, startEditTurn } = await import("../assistant");
const app = (await import("../boot")).default;
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { libraryDb } = await import("../library/db");
const { readDraft, readEdit, saveDraft, saveFiled, saveStep } = await import("./store");
const { emptyTracks } = await import("./timeline");
const { compileSymbolicDeltas, formatSymbolicDeltasPrompt } = await import("./revise");

const sampleView: TimelineView = {
  name: "Closed Draft v1",
  fps: 25,
  duration: 250,
  width: 1080,
  height: 1920,
  symbolic: {
    generator: "closed_pipeline",
    materialized: false,
    manifestRef: "manifests/v1.json",
  },
  tracks: [
    {
      id: "V1",
      name: "Video 1",
      items: [
        { key: "V1:0", track: "V1", rec: 0, len: 100, label: "Hook", symbolId: "sym_scene_1", symbolKind: "scene", baked: true },
        { key: "V1:100", track: "V1", rec: 100, len: 150, label: "Body", symbolId: "sym_scene_2", symbolKind: "scene", baked: true },
      ],
    },
    {
      id: "V2",
      name: "B-roll",
      items: [
        { key: "V2:50", track: "V2", rec: 50, len: 60, label: "City skyline", symbolId: "sym_broll_1", symbolKind: "broll", baked: true },
      ],
    },
    {
      id: "A2",
      name: "Music",
      items: [
        { key: "A2:0", track: "A2", rec: 0, len: 250, label: "Lo-fi beat", symbolId: "sym_music_1", symbolKind: "music", baked: true },
      ],
    },
  ],
  markers: [],
  words: [],
  flags: [],
};

describe("compileSymbolicDeltas & formatSymbolicDeltasPrompt", () => {
  it("compiles delete, trim_head, trim_tail, mute, gain, speed, reorder, move, and comments with symbolId metadata", () => {
    const edits: ItemEdit[] = [
      { key: "V1:0", label: "Hook", head: -10, tail: 15, speed: 1.25 },
      { key: "V1:100", label: "Body", reorder: 0 },
      { key: "V2:50", label: "City skyline", remove: true },
      { key: "A2:0", label: "Lo-fi beat", off: true, gain: -6 },
      { key: "V2:120", label: "Lower third", move: -20 },
    ];
    const comments = [
      { time: 2.0, text: "Swap this skyline shot for a close-up", anchor: { track: "V2", rec: 50, len: 60 } },
      { t: 4.5, text: "Tighten pacing here" },
      { key: "V1:0", text: "Punchier opening line" },
    ];

    const deltas = compileSymbolicDeltas(sampleView, edits, comments);

    expect(deltas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ symbolId: "sym_scene_1", key: "V1:0", track: "V1", label: "Hook", action: "trim_head", deltaFrames: -10, atFrame: 0 }),
        expect.objectContaining({ symbolId: "sym_scene_1", key: "V1:0", track: "V1", label: "Hook", action: "trim_tail", deltaFrames: 15, atFrame: 100 }),
        expect.objectContaining({ symbolId: "sym_scene_1", key: "V1:0", track: "V1", label: "Hook", action: "speed", rate: 1.25 }),
        expect.objectContaining({ symbolId: "sym_scene_2", key: "V1:100", track: "V1", label: "Body", action: "reorder", toFrame: 0 }),
        expect.objectContaining({ symbolId: "sym_broll_1", key: "V2:50", track: "V2", label: "City skyline", action: "delete", atFrame: 50, deltaFrames: 60 }),
        expect.objectContaining({ symbolId: "sym_music_1", key: "A2:0", track: "A2", label: "Lo-fi beat", action: "mute" }),
        expect.objectContaining({ symbolId: "sym_music_1", key: "A2:0", track: "A2", label: "Lo-fi beat", action: "gain", gainDb: -6 }),
        expect.objectContaining({ key: "V2:120", track: "V2", label: "Lower third", action: "reorder", deltaFrames: -20 }),
        expect.objectContaining({ symbolId: "sym_broll_1", key: "V2:50", track: "V2", action: "comment", atFrame: 50, text: "Swap this skyline shot for a close-up" }),
        expect.objectContaining({ key: "timeline:113", track: "timeline", action: "comment", atFrame: 113, text: "Tighten pacing here" }),
        expect.objectContaining({ symbolId: "sym_scene_1", key: "V1:0", track: "V1", action: "comment", atFrame: 0, text: "Punchier opening line" }),
      ]),
    );
  });

  it("formats concise structured prompt instructions referencing manifestRef and symbolIds", () => {
    expect(formatSymbolicDeltasPrompt([])).toBe("");

    const deltas = compileSymbolicDeltas(
      sampleView,
      [
        { key: "V1:0", label: "Hook", head: -12 },
        { key: "V2:50", label: "City skyline", remove: true },
        { key: "A2:0", label: "Lo-fi beat", gain: -4.5 },
      ],
      [{ time: 3, text: "Add a subtle riser" }],
    );

    const prompt = formatSymbolicDeltasPrompt(deltas, "manifests/v1.json");
    expect(prompt).toContain("manifests/v1.json");
    expect(prompt).toContain("symbol=sym_scene_1");
    expect(prompt).toContain("TRIM_HEAD -12f");
    expect(prompt).toContain("symbol=sym_broll_1");
    expect(prompt).toContain("DELETE");
    expect(prompt).toContain("symbol=sym_music_1");
    expect(prompt).toContain("GAIN -4.5 dB");
    expect(prompt).toContain("COMMENT @frame 75");
    expect(prompt).toContain("Add a subtle riser");
  });
});

let cookie = "";
const call = (method: string, url: string, body?: unknown) =>
  app.request(url, {
    method,
    headers: { cookie, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const stubTimeline = (): Timeline => ({
  name: "Closed Draft v1",
  fps: 25,
  width: 1080,
  height: 1920,
  sources: {
    ver_a1: { versionId: "ver_a1", name: "Take 1", fps: 25, tc: 0, dur: 500, w: 1080, h: 1920 },
  },
  tracks: {
    ...emptyTracks(),
    V1: { name: "V1", items: [{ src: "ver_a1", in: 0, len: 250, rec: 0 }] },
    A1: { name: "A1", items: [{ src: "ver_a1", in: 0, len: 250, rec: 0 }] },
  },
  markers: [],
});

beforeAll(async () => {
  setOff(createUser("maker", "password1", { role: "user" }), []);
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "maker", password: "password1" }),
  });
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  libraryDb().exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_s', 'maker', 'S', 'local', '{"upload":"all"}', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES ('ast_s1', 'lib_s', 'video', 'Take 1', 'maker', 0, NULL);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('ver_a1', 'ast_s1', 1, 'k1', 1, 'x1', 'ready', 'maker', 0);
  `);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(rootReplaced)("Symbolic draft routes (/cut 409 guard & /revise symbolic compilation)", () => {
  it("returns HTTP 409 SYMBOLIC_DRAFT on POST /cut for unmaterialized symbolic drafts, but allows materialized drafts", async () => {
    const createRes = await call("POST", "/api/editor", { name: "Symbolic Cut Guard", sources: ["ver_a1"] });
    const { id } = (await createRes.json()) as { id: string };
    const tl = stubTimeline();

    await saveDraft(id, "v1", {
      timeline: tl,
      notes: [],
      symbolic: { generator: "closed_pipeline", materialized: false, manifestRef: "manifests/v1.json" },
    });

    const blocked = await call("POST", `/api/editor/${id}/drafts/v1/cut`, {
      edits: [{ key: "V1:0", label: "Hook", tail: -25 }],
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({
      error: "This version is in Map view. Apply edits with AI Revise, or click Open in Editor to split into editable tracks first.",
      code: "SYMBOLIC_DRAFT",
    });

    // Once materialized, /cut proceeds normally
    await saveDraft(id, "v1", {
      timeline: tl,
      notes: [],
      symbolic: { generator: "closed_pipeline", materialized: true, manifestRef: "manifests/v1.json" },
    });
    const allowed = await call("POST", `/api/editor/${id}/drafts/v1/cut`, {
      edits: [{ key: "V1:0", label: "Hook", tail: -25 }],
      render: false,
    });
    expect(allowed.status).toBe(200);
    expect(readDraft(id, "v1")!.timeline.tracks.V1.items[0]!.len).toBe(225);
  });

  it("POST /revise compiles SymbolicDelta[] against Review TimelineView, records structured feedback, and does not mutate the symbolic draft via applyEdits", async () => {
    const createRes = await call("POST", "/api/editor", { name: "Symbolic Revise", sources: ["ver_a1"] });
    const { id } = (await createRes.json()) as { id: string };
    const tl = stubTimeline();
    const assetId = "rev_sym_1";

    await saveDraft(id, "v1", {
      timeline: tl,
      notes: [],
      symbolic: { generator: "closed_pipeline", materialized: false, manifestRef: "manifests/v1.json" },
    });
    await saveStep(id, "review", { v1: { assetId, n: 1 } });
    await saveFiled(id, assetId, 1, { variant: "v1", timeline: tl });

    // Write the symbolic Review TimelineView (as filed by fileTimelineView)
    const revV1Dir = path.join(dir, "review", assetId, "v1");
    mkdirSync(revV1Dir, { recursive: true });
    writeFileSync(path.join(revV1Dir, "timeline"), JSON.stringify(sampleView));

    vi.mocked(canStartEditTurn).mockReturnValueOnce(true);
    vi.mocked(startEditTurn).mockReturnValueOnce("chat_sym_1");

    const res = await call("POST", `/api/editor/${id}/drafts/v1/revise`, {
      asset: assetId,
      n: 1,
      symbolic: true,
      edits: [
        { key: "V1:0", label: "Hook", tail: -15 },
        { key: "V2:50", label: "City skyline", remove: true },
      ],
      note: "Make the opening snappier",
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { chatId?: string; revisedBy?: string; deltas?: Array<{ symbolId?: string; action: string }> };
    expect(body.revisedBy).toBe("chat");
    expect(body.chatId).toBe("chat_sym_1");
    expect(body.deltas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ symbolId: "sym_scene_1", action: "trim_tail", deltaFrames: -15 }),
        expect.objectContaining({ symbolId: "sym_broll_1", action: "delete" }),
        expect.objectContaining({ action: "comment", text: "Make the opening snappier" }),
      ]),
    );

    // Draft timeline was NOT mutated via raw applyEdits
    expect(readDraft(id, "v1")!.timeline.tracks.V1.items[0]!.len).toBe(250);

    // Structured symbolic feedback was attached to the edit
    const savedEdit = readEdit(id)!;
    const fb = savedEdit.feedback?.at(-1)?.text ?? "";
    expect(fb).toContain("manifests/v1.json");
    expect(fb).toContain("symbol=sym_scene_1");
    expect(fb).toContain("symbol=sym_broll_1");
    expect(fb).toContain("Make the opening snappier");

    // startEditTurn received the symbolic prompt
    expect(vi.mocked(startEditTurn)).toHaveBeenCalledWith(
      "maker",
      expect.objectContaining({ id }),
      expect.stringContaining("symbol=sym_scene_1"),
      expect.any(Boolean),
      undefined,
    );

    // Security regression: foreign asset ID must be rejected with 403
    const idorRes = await call("POST", `/api/editor/${id}/drafts/v1/revise`, {
      asset: "victim_other_asset",
      n: 1,
      symbolic: true,
      edits: [{ key: "V1:0", label: "Hook", tail: -10 }],
    });
    expect(idorRes.status).toBe(403);
  });
});
