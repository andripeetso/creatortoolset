import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Timeline } from "../../contracts/editor";
import { toNle } from "../../src/lib/nle/draft";
import type { NativeEditorBundle } from "./native-session";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-native-session-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-native-session-test-secret";

const PROJECT_ID = "11111111-0000-4000-8000-000000000001";
mkdirSync(path.join(dir, "workshop", "projects"), { recursive: true });
writeFileSync(
  path.join(dir, "workshop", "projects", `${PROJECT_ID}.json`),
  JSON.stringify({ id: PROJECT_ID, owner: "maker", name: "Main Brand", createdAt: 1, updatedAt: 1 }),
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
          { username: "teammate", role: "member", ai: "own", budgetUsd: 0, joinedAt: 0, workspaces: [PROJECT_ID] },
        ],
      },
    ],
    invites: [],
    spend: {},
  }),
);

const { createUser, findUser, setOff, setRead } = await import("../users");
const app = (await import("../boot")).default;
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { libraryDb } = await import("../library/db");
const { newEditChat } = await import("../assistant");
const { readDraft, saveDraft, saveFiled, saveStep } = await import("./store");
const { emptyTracks } = await import("./timeline");

const cookies: Record<string, string> = {};
async function login(username: string) {
  setOff(createUser(username, "password123", { role: "user" }), []);
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "password123" }),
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

const sampleTimeline = (name: string): Timeline => ({
  name,
  fps: 25,
  width: 1080,
  height: 1920,
  sources: {
    ver_a1: { versionId: "ver_a1", name: "Take 1", fps: 25, tc: 0, dur: 250, w: 1080, h: 1920 },
  },
  tracks: {
    ...emptyTracks(),
    V1: { name: "V1", items: [{ src: "ver_a1", in: 0, len: 100, rec: 0, link: "c1" }] },
    A1: { name: "A1", items: [{ src: "ver_a1", in: 0, len: 100, rec: 0, link: "c1" }] },
  },
  markers: [],
});

beforeAll(async () => {
  for (const u of ["maker", "teammate", "other"]) await login(u);
  const probe = JSON.stringify({ duration: 10, fps: 25, width: 1080, height: 1920, acodec: "aac" });
  libraryDb().exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES
      ('lib_a', 'maker', 'Main Footage', 'local', '{"upload":"all","projectId":"${PROJECT_ID}"}', 0),
      ('lib_b', 'other', 'Other Lib', 'local', '{}', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES
      ('ast_a1', 'lib_a', 'video', 'Take 1', 'maker', 0, NULL),
      ('ast_b1', 'lib_b', 'video', 'Other Take', 'other', 0, NULL);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, probe, created_by, created_at) VALUES
      ('ver_a1', 'ast_a1', 1, 'k1', 1, 'x1', 'ready', '${probe}', 'maker', 0),
      ('ver_b1', 'ast_b1', 1, 'k2', 1, 'x2', 'ready', '${probe}', 'other', 0);
  `);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(rootReplaced)("GET /api/editor/:id/drafts/:name/native-bundle", () => {
  it("hydrates edit metadata, projectId, draft, versions, plans, takesIndex, chatId, and libraries in one round-trip", async () => {
    const { id } = await json<{ id: string }>(
      call("maker", "POST", "/api/editor", { name: "Launch Cut", sources: ["ver_a1"], projectId: PROJECT_ID }),
    );
    const tl1 = sampleTimeline("Launch Cut v1");
    const tl2 = sampleTimeline("Launch Cut v2");
    const tl3 = sampleTimeline("Launch Cut v3");
    await saveDraft(id, "v1", { timeline: tl1, notes: ["first cut"] });
    await saveDraft(id, "v2", { timeline: tl2, notes: [] });
    await saveDraft(id, "v3", { timeline: tl3, notes: [] });
    const plans = [
      { name: "v1", title: "Version A", lines: [{ line: "L1", take: { first: 1, last: 1, score: 0.95 } }] },
      { name: "v2", title: "Version B", lines: [] },
    ];
    await saveStep(id, "plan", {
      lines: [
        { id: "L1", text: "We built something fast", takes: [{ first: 1, last: 1, score: 0.95 }, { first: 2, last: 2, score: 0.8 }] },
        { id: "L2", text: "Try it today", takes: [{ first: 3, last: 3, score: 0.9 }] },
      ],
      plans,
      notes: [],
    });
    await saveStep(id, "review", { v1: { assetId: "rev_1", n: 2 } });
    await saveFiled(id, "rev_1", 2, { variant: "v1", timeline: tl1 });
    // Trash v3 and give v2 a custom label
    await call("maker", "PATCH", `/api/editor/${id}/versions/v3`, { trashed: true });
    await call("maker", "PATCH", `/api/editor/${id}/versions/v2`, { label: "Hook Punch" });

    // Before chat is bound
    const res1 = await call("maker", "GET", `/api/editor/${id}/drafts/v1/native-bundle`);
    expect(res1.status).toBe(200);
    const b1 = await json<NativeEditorBundle>(res1);
    expect(b1.editId).toBe(id);
    expect(b1.editName).toBe("Launch Cut");
    expect(b1.draftName).toBe("v1");
    expect(b1.title).toBe("Version A");
    expect(b1.workspaceId).toBe("maker");
    expect(b1.projectId).toBe(PROJECT_ID);
    expect(b1.readOnly).toBe(false);
    expect(b1.chatId).toBeNull();
    expect(b1.draft.timeline.name).toBe("Launch Cut v1");
    expect(b1.draft.filed).toEqual({ assetId: "rev_1", n: 2 });
    expect(b1.draft.renders).toBeDefined();
    expect(b1.draft.handCut).toBeNull();
    expect(b1.versions).toEqual([
      { name: "v1", title: "Version A", active: true, filed: { assetId: "rev_1", n: 2 } },
      { name: "v2", title: "Hook Punch", active: false, filed: null },
    ]);
    expect(b1.plans).toEqual(plans);
    expect(b1.takesIndex).toEqual([
      { lineId: "L1", text: "We built something fast", takeCount: 2 },
      { lineId: "L2", text: "Try it today", takeCount: 1 },
    ]);
    expect(b1.libraries).toEqual([{ id: "lib_a", name: "Main Footage" }]);

    // After binding an assistant chat to this edit
    const chatId = newEditChat("maker", id, "Launch Cut");
    const b2 = await json<NativeEditorBundle>(call("maker", "GET", `/api/editor/${id}/drafts/v2/native-bundle`));
    expect(b2.chatId).toBe(chatId);
    expect(b2.draftName).toBe("v2");
    expect(b2.title).toBe("Hook Punch");
    expect(b2.plans).toEqual(plans);
    expect(b2.versions.find((v) => v.name === "v2")?.active).toBe(true);
    expect(b2.versions.find((v) => v.name === "v1")?.active).toBe(false);
  });

  it("returns empty takesIndex and plans when no plan exists (hand-made empty edit)", async () => {
    const made = await json<{ id: string; draft: string }>(
      call("maker", "POST", "/api/editor/empty", { name: "Hand Cut", projectId: PROJECT_ID }),
    );
    const res = await call("maker", "GET", `/api/editor/${made.id}/drafts/${made.draft}/native-bundle`);
    expect(res.status).toBe(200);
    const b = await json<NativeEditorBundle>(res);
    expect(b.projectId).toBe(PROJECT_ID);
    expect(b.plans).toEqual([]);
    expect(b.takesIndex).toEqual([]);
    expect(b.versions).toEqual([{ name: "v1", title: "v1", active: true, filed: null }]);
    expect(b.draft.filed).toBeNull();
  });

  it("strips file_path/proxy_path/thumb_path for ALL users and strips localPath for non-owner workspace members", async () => {
    const { id } = await json<{ id: string }>(
      call("maker", "POST", "/api/editor", { name: "Path Hygiene Cut", sources: ["ver_a1"], projectId: PROJECT_ID }),
    );
    const pollutedTl = sampleTimeline("Path Hygiene v1");
    // Simulate a legacy or client-polluted draft on disk carrying Mac cache paths on both library & local sources
    (pollutedTl.sources.ver_a1 as unknown as Record<string, unknown>).file_path = "/Users/maker/Library/Caches/original.mov";
    (pollutedTl.sources.ver_a1 as unknown as Record<string, unknown>).filePath = "/Users/maker/Library/Caches/original2.mov";
    (pollutedTl.sources.ver_a1 as unknown as Record<string, unknown>).proxy_path = "/Users/maker/Library/Caches/proxy.mp4";
    (pollutedTl.sources.ver_a1 as unknown as Record<string, unknown>).proxyPath = "/Users/maker/Library/Caches/proxy2.mp4";
    (pollutedTl.sources.ver_a1 as unknown as Record<string, unknown>).thumb_path = "/Users/maker/Library/Caches/thumb.jpg";
    (pollutedTl.sources.ver_a1 as unknown as Record<string, unknown>).thumbPath = "/Users/maker/Library/Caches/thumb2.jpg";
    pollutedTl.sources.local_clip1 = {
      versionId: "local_clip1",
      name: "B-Roll.mov",
      fps: 25,
      tc: 0,
      dur: 120,
      w: 1080,
      h: 1920,
      local: true,
      localPath: "/Users/maker/Desktop/B-Roll.mov",
      localSize: 4096,
      mediaKind: "video",
      file_path: "/Users/maker/Desktop/B-Roll.mov",
      proxy_path: "/Users/maker/Library/Caches/broll-proxy.mp4",
      thumb_path: "/Users/maker/Library/Caches/broll-thumb.jpg",
    } as unknown as Timeline["sources"][string];
    await saveDraft(id, "v1", { timeline: pollutedTl, notes: [] });

    // Owner: cache paths MUST be stripped on both library & local sources, while localPath stays for owner
    const ownerRes = await call("maker", "GET", `/api/editor/${id}/drafts/v1/native-bundle`);
    expect(ownerRes.status).toBe(200);
    const ownerBundle = await json<NativeEditorBundle>(ownerRes);
    const ownerLib = ownerBundle.draft.timeline.sources.ver_a1 as unknown as Record<string, unknown>;
    const ownerLocal = ownerBundle.draft.timeline.sources.local_clip1 as unknown as Record<string, unknown>;
    for (const key of ["file_path", "filePath", "proxy_path", "proxyPath", "thumb_path", "thumbPath"]) {
      expect(ownerLib).not.toHaveProperty(key);
      expect(ownerLocal).not.toHaveProperty(key);
    }
    expect(ownerLocal.localPath).toBe("/Users/maker/Desktop/B-Roll.mov");

    // Non-owner workspace member: cache paths AND localPath MUST all be stripped
    const memberRes = await call("teammate", "GET", `/api/editor/${id}/drafts/v1/native-bundle`);
    expect(memberRes.status).toBe(200);
    const memberBundle = await json<NativeEditorBundle>(memberRes);
    const memberLib = memberBundle.draft.timeline.sources.ver_a1 as unknown as Record<string, unknown>;
    const memberLocal = memberBundle.draft.timeline.sources.local_clip1 as unknown as Record<string, unknown>;
    for (const key of ["file_path", "filePath", "proxy_path", "proxyPath", "thumb_path", "thumbPath"]) {
      expect(memberLib).not.toHaveProperty(key);
      expect(memberLocal).not.toHaveProperty(key);
    }
    expect(memberLocal).not.toHaveProperty("localPath");
  });

  it("PUT /api/editor/:id/drafts/:name/timeline strips file_path, filePath, proxy_path, proxyPath, thumb_path, thumbPath from saved drafts", async () => {
    const { id } = await json<{ id: string }>(
      call("maker", "POST", "/api/editor", { name: "Save Hygiene Cut", sources: ["ver_a1"], projectId: PROJECT_ID }),
    );
    const baseTl = sampleTimeline("Save Hygiene v1");
    await saveDraft(id, "v1", { timeline: baseTl, notes: [] });

    const nle = toNle(baseTl);
    nle.sources.ver_a1 = {
      ...nle.sources.ver_a1,
      file_path: "/Users/maker/cache/ver_a1.mov",
      filePath: "/Users/maker/cache/ver_a1_camel.mov",
      proxy_path: "/Users/maker/cache/ver_a1_proxy.mp4",
      proxyPath: "/Users/maker/cache/ver_a1_proxy_camel.mp4",
      thumb_path: "/Users/maker/cache/ver_a1_thumb.jpg",
      thumbPath: "/Users/maker/cache/ver_a1_thumb_camel.jpg",
    };
    nle.sources.local_drop1 = {
      versionId: "local_drop1",
      name: "Clip.mov",
      path: "Clip.mov",
      fps: 25,
      tc: 0,
      dur: 100,
      w: 1080,
      h: 1920,
      local: true,
      localPath: "/Users/maker/Movies/Clip.mov",
      localSize: 2048,
      mediaKind: "video",
      file_path: "/Users/maker/Movies/Clip.mov",
      filePath: "/Users/maker/Movies/Clip2.mov",
      proxy_path: "/Users/maker/cache/local_proxy.mp4",
      proxyPath: "/Users/maker/cache/local_proxy2.mp4",
      thumb_path: "/Users/maker/cache/local_thumb.jpg",
      thumbPath: "/Users/maker/cache/local_thumb2.jpg",
    };

    const putRes = await call("maker", "PUT", `/api/editor/${id}/drafts/v1/timeline`, { timeline: nle });
    expect(putRes.status).toBe(200);

    // Check saved draft directly on disk
    const saved = readDraft(id, "v1")!;
    const savedLib = saved.timeline.sources.ver_a1 as unknown as Record<string, unknown>;
    const savedLocal = saved.timeline.sources.local_drop1 as unknown as Record<string, unknown>;
    for (const key of ["file_path", "filePath", "proxy_path", "proxyPath", "thumb_path", "thumbPath"]) {
      expect(savedLib).not.toHaveProperty(key);
      expect(savedLocal).not.toHaveProperty(key);
    }
    expect(savedLocal.localPath).toBe("/Users/maker/Movies/Clip.mov");

    // Check GET /drafts/:name also strips localPath for non-owner member
    const memberDraftRes = await call("teammate", "GET", `/api/editor/${id}/drafts/v1`);
    expect(memberDraftRes.status).toBe(200);
    const memberDraft = await json<{ timeline: Timeline }>(memberDraftRes);
    expect(memberDraft.timeline.sources.local_drop1).not.toHaveProperty("localPath");
  });

  it("enforces the same auth and workspace visibility checks as GET /drafts/:name and reports readOnly", async () => {
    const { id } = await json<{ id: string }>(
      call("maker", "POST", "/api/editor", { name: "Private Cut", sources: ["ver_a1"], projectId: PROJECT_ID }),
    );
    await saveDraft(id, "v1", { timeline: sampleTimeline("Private Cut v1"), notes: [] });

    // Unauthenticated
    expect((await app.request(`/api/editor/${id}/drafts/v1/native-bundle`)).status).toBe(401);
    // Another user
    expect((await call("other", "GET", `/api/editor/${id}/drafts/v1/native-bundle`)).status).toBe(404);
    // Missing draft
    expect((await call("maker", "GET", `/api/editor/${id}/drafts/v9/native-bundle`)).status).toBe(404);

    // Read-only account gets 200 with readOnly: true
    const maker = findUser("maker")!;
    setRead(maker, ["editor"]);
    try {
      const res = await call("maker", "GET", `/api/editor/${id}/drafts/v1/native-bundle`);
      expect(res.status).toBe(200);
      const b = await json<NativeEditorBundle>(res);
      expect(b.readOnly).toBe(true);
    } finally {
      setRead(maker, []);
    }

    // Per-workspace RBAC: workspace viewer gets readOnly: true, and workspace off: ["editor"] gets 403 TOOL_ACCESS
    const { setMemberWorkspaceRole, workspaceById } = await import("../lib/workspaces");
    const team = workspaceById("maker")!;
    setMemberWorkspaceRole(team, "teammate", "owner", PROJECT_ID, { role: "viewer" });
    try {
      const viewerRes = await call("teammate", "GET", `/api/editor/${id}/drafts/v1/native-bundle`);
      expect(viewerRes.status).toBe(200);
      expect((await json<NativeEditorBundle>(viewerRes)).readOnly).toBe(true);

      setMemberWorkspaceRole(team, "teammate", "owner", PROJECT_ID, { role: "editor", off: ["editor"] });
      const offRes = await call("teammate", "GET", `/api/editor/${id}/drafts/v1/native-bundle`);
      expect(offRes.status).toBe(403);
      expect(await json(offRes)).toMatchObject({ code: "TOOL_ACCESS" });
    } finally {
      setMemberWorkspaceRole(team, "teammate", "owner", PROJECT_ID, { role: "editor" });
    }
  });
});
