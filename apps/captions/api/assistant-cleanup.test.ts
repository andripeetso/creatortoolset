import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ChatCleanupView } from "../contracts/assistant";
import { BUILT_IN_BUNDLE } from "../contracts/editor";

const dir = mkdtempSync(path.join(tmpdir(), "assistant-cleanup-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "assistant-cleanup-test-secret";

const { createUser } = await import("./users");
const app = (await import("./boot")).default;
const { pairDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");
const { noteWork } = await import("./assistant");
const { fileOf: assistantFileOf } = await import("./assistant-files");
const { editDir, saveDraft, saveEdit, saveStep } = await import("./editor/store");
const { emptyTracks } = await import("./editor/timeline");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const json = (body: unknown, extra: Record<string, string> = {}) => ({
  headers: { "content-type": "application/json", ...extra },
  body: JSON.stringify(body),
});

async function setupUser(name: string) {
  createUser(name, "password1");
  const mac = pairDevice(name, `${name}'s Mac`);
  await saveSettings(
    { ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] },
    name,
  );
  const login = await app.request("/api/auth/login", { method: "POST", ...json({ username: name, password: "password1" }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  return { cookie };
}

function seedReview(opts: { owner: string; name: string; approval?: string; shared?: boolean; editId: string; bytes?: number }) {
  const id = randomUUID();
  const root = path.join(dir, "review", id);
  mkdirSync(path.join(root, "v1"), { recursive: true });
  writeFileSync(path.join(root, "v1", "source"), Buffer.alloc(opts.bytes ?? 1500, 1));
  writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({
      id,
      name: opts.name,
      owner: opts.owner,
      createdAt: 1000,
      updatedAt: 1000,
      ...(opts.approval ? { approval: { status: opts.approval } } : {}),
      ...(opts.shared ? { share: { token: randomUUID(), enabled: true, download: false } } : {}),
      versions: [{ n: 1, filename: "v1.mp4", size: opts.bytes ?? 1500, status: "ready", uploadedAt: 1000, draft: { edit: opts.editId, name: "v1" } }],
      links: [],
    }),
  );
  return id;
}

async function seedEdit(opts: {
  owner: string;
  name: string;
  bytes?: number;
  trashedAt?: number;
  review?: { approval?: string; shared?: boolean; bytes?: number };
}) {
  const id = randomUUID();
  await saveEdit({
    id,
    name: opts.name,
    workspaceId: opts.owner,
    createdBy: opts.owner,
    sources: [],
    brief: "",
    script: "",
    versions: 1,
    targetS: 0,
    brollCollectionId: null,
    framing: { punch: 0 },
    flags: {},
    bundle: { ...BUILT_IN_BUNDLE },
    createdAt: 1000,
    updatedAt: 2000,
    ...(opts.trashedAt ? { trashedAt: opts.trashedAt } : {}),
  });
  if (opts.bytes) writeFileSync(path.join(editDir(id), "render.mp4"), Buffer.alloc(opts.bytes, 2));
  await saveDraft(id, "v1", {
    timeline: { name: opts.name, fps: 30, width: 360, height: 640, sources: {}, tracks: emptyTracks(), markers: [] },
    notes: [],
  });
  let reviewId: string | undefined;
  if (opts.review) {
    reviewId = seedReview({ owner: opts.owner, name: opts.name, ...opts.review, editId: id });
    await saveStep(id, "review", { v1: { assetId: reviewId, n: 1, by: opts.owner } });
  }
  return { id, reviewId };
}

async function uploadChatFile(cookie: string, name: string, size = 1024) {
  const start = (await (
    await app.request("/api/assistant/files", { method: "POST", ...json({ name, mime: "video/mp4", size }, { cookie }) })
  ).json()) as { id: string; partSize: number };
  await app.request(`/api/assistant/files/${start.id}/parts/1`, {
    method: "POST",
    headers: {
      cookie,
      "upload-length": String(size),
      "upload-part-size": String(start.partSize),
      "content-length": String(size),
      "content-type": "application/octet-stream",
    },
    body: Buffer.alloc(size, 3),
  });
  const done = await app.request(`/api/assistant/files/${start.id}/complete`, { method: "POST", headers: { cookie } });
  expect(done.status).toBe(200);
  return start.id;
}

describe("Chat delete cleanup preview and upload pruning", () => {
  it("lists only live edits created in the chat with shared and inOtherChat flags", async () => {
    const ana = await setupUser("ana");
    const bob = await setupUser("bob");

    const draft = await seedEdit({ owner: "ana", name: "Video 1", bytes: 4000, review: { bytes: 2000 } });
    const shared = await seedEdit({ owner: "ana", name: "Video 2 Shared", bytes: 3000, review: { shared: true, bytes: 1500 } });
    const approved = await seedEdit({ owner: "ana", name: "Video 3 Approved", bytes: 2500, review: { approval: "approved", bytes: 1000 } });
    const branched = await seedEdit({ owner: "ana", name: "Video 4 Shared Across Chats", bytes: 2000 });
    const retriedOnly = await seedEdit({ owner: "ana", name: "Old Edit Only Retried", bytes: 5000 });
    const alreadyTrashed = await seedEdit({ owner: "ana", name: "Already Trashed", bytes: 1000, trashedAt: 1500 });
    const bobsEdit = await seedEdit({ owner: "bob", name: "Bob's Edit", bytes: 1000 });

    const chatA = ((await (await app.request("/api/assistant/chats", { method: "POST", headers: { cookie: ana.cookie } })).json()) as { id: string }).id;
    expect((await app.request(`/api/assistant/chats/${chatA}/turn`, { method: "POST", ...json({ text: "Cut these videos" }, { cookie: ana.cookie }) })).status).toBe(202);
    const viewA = (await (await app.request(`/api/assistant/chats/${chatA}`, { headers: { cookie: ana.cookie } })).json()) as { messages: Array<{ id: string }> };
    const replyA = viewA.messages.at(-1)!.id;

    noteWork("ana", replyA, { id: `edit:${draft.id}:new`, kind: "edit", title: "Video 1", href: `/editor/${draft.id}`, status: "done" });
    noteWork("ana", replyA, { id: `edit:${shared.id}:new`, kind: "edit", title: "Video 2 Shared", href: `/editor/${shared.id}`, status: "done" });
    noteWork("ana", replyA, { id: `edit:${approved.id}:new`, kind: "edit", title: "Video 3 Approved", href: `/editor/${approved.id}`, status: "done" });
    noteWork("ana", replyA, { id: `edit:${branched.id}:new`, kind: "edit", title: "Video 4", href: `/editor/${branched.id}`, status: "done" });
    noteWork("ana", replyA, { id: `edit:${retriedOnly.id}:retry`, kind: "edit", title: "Old Edit", href: `/editor/${retriedOnly.id}`, status: "done" });
    noteWork("ana", replyA, { id: `edit:${alreadyTrashed.id}:new`, kind: "edit", title: "Already Trashed", href: `/editor/${alreadyTrashed.id}`, status: "done" });
    noteWork("ana", replyA, { id: `edit:${bobsEdit.id}:new`, kind: "edit", title: "Bob's Edit", href: `/editor/${bobsEdit.id}`, status: "done" });

    // A second chat also references `branched`
    const chatB = ((await (await app.request("/api/assistant/chats", { method: "POST", headers: { cookie: ana.cookie } })).json()) as { id: string }).id;
    expect((await app.request(`/api/assistant/chats/${chatB}/turn`, { method: "POST", ...json({ text: "Tweak Video 4" }, { cookie: ana.cookie }) })).status).toBe(202);
    const viewB = (await (await app.request(`/api/assistant/chats/${chatB}`, { headers: { cookie: ana.cookie } })).json()) as { messages: Array<{ id: string }> };
    noteWork("ana", viewB.messages.at(-1)!.id, { id: `edit:${branched.id}:cut`, kind: "edit", title: "Video 4", href: `/editor/${branched.id}`, status: "done" });

    expect((await app.request("/api/assistant/chats/missing-id/cleanup", { headers: { cookie: ana.cookie } })).status).toBe(404);

    const res = await app.request(`/api/assistant/chats/${chatA}/cleanup`, { headers: { cookie: ana.cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ChatCleanupView;
    const byId = new Map(body.edits.map((e) => [e.id, e]));

    expect([...byId.keys()].sort()).toEqual([draft.id, shared.id, approved.id, branched.id].sort());
    expect(byId.get(draft.id)).toMatchObject({
      reason: "review",
      reviewIds: [draft.reviewId],
    });
    expect(byId.get(draft.id)!.shared).toBeUndefined();
    expect(byId.get(draft.id)!.inOtherChat).toBeUndefined();
    expect(byId.get(draft.id)!.bytes).toBeGreaterThanOrEqual(4000);
    expect(byId.get(draft.id)!.reviewBytes).toBeGreaterThanOrEqual(2000);
    expect(byId.get(shared.id)).toMatchObject({ shared: true });
    expect(byId.get(approved.id)).toMatchObject({ reason: "approved" });
    expect(byId.get(branched.id)).toMatchObject({ inOtherChat: true });
  });

  it("removes unreferenced chat uploads on delete while keeping uploads shared with a branched chat", async () => {
    const zoe = await setupUser("zoe");
    const fileKept = await uploadChatFile(zoe.cookie, "kept.mp4");
    const fileDropped = await uploadChatFile(zoe.cookie, "dropped.mp4");

    const chat1 = ((await (await app.request("/api/assistant/chats", { method: "POST", headers: { cookie: zoe.cookie } })).json()) as { id: string }).id;
    expect(
      (await app.request(`/api/assistant/chats/${chat1}/turn`, { method: "POST", ...json({ text: "Clip 1", files: [fileKept] }, { cookie: zoe.cookie }) })).status,
    ).toBe(202);
    const v1 = (await (await app.request(`/api/assistant/chats/${chat1}`, { headers: { cookie: zoe.cookie } })).json()) as { messages: Array<{ id: string }> };
    const userMsg1 = v1.messages[0]!.id;

    // Branch chat1 at the first user message so `fileKept` is referenced by both chats
    const branchRes = await app.request(`/api/assistant/chats/${chat1}/branch`, {
      method: "POST",
      ...json({ from: userMsg1 }, { cookie: zoe.cookie }),
    });
    expect(branchRes.status).toBe(200);

    // Chat 2 has its own upload that no other chat references
    const chat2 = ((await (await app.request("/api/assistant/chats", { method: "POST", headers: { cookie: zoe.cookie } })).json()) as { id: string }).id;
    expect(
      (await app.request(`/api/assistant/chats/${chat2}/turn`, { method: "POST", ...json({ text: "Clip 2", files: [fileDropped] }, { cookie: zoe.cookie }) })).status,
    ).toBe(202);

    expect(existsSync(assistantFileOf("zoe", fileKept))).toBe(true);
    expect(existsSync(assistantFileOf("zoe", fileDropped))).toBe(true);

    expect((await app.request(`/api/assistant/past/${chat1}`, { method: "DELETE", headers: { cookie: zoe.cookie } })).status).toBe(200);
    expect((await app.request(`/api/assistant/past/${chat2}`, { method: "DELETE", headers: { cookie: zoe.cookie } })).status).toBe(200);

    // Give fire-and-forget removeFile a moment to finish
    await new Promise((r) => setTimeout(r, 80));

    expect(existsSync(assistantFileOf("zoe", fileKept))).toBe(true);
    expect(existsSync(assistantFileOf("zoe", fileDropped))).toBe(false);
  });

  it("deletes the currently open chat directly via DELETE /past/:id", async () => {
    const sam = await setupUser("sam");
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Only chat" }, { cookie: sam.cookie }) })).status).toBe(202);
    const open = (await (await app.request("/api/assistant", { headers: { cookie: sam.cookie } })).json()) as { id: string; messages: unknown[] };
    expect(open.messages.length).toBeGreaterThan(0);

    const del = await app.request(`/api/assistant/past/${open.id}`, { method: "DELETE", headers: { cookie: sam.cookie } });
    expect(del.status).toBe(200);
    const after = (await del.json()) as { id: string; messages: unknown[] };
    expect(after.id).not.toBe(open.id);
    expect(after.messages).toEqual([]);
  });
});
