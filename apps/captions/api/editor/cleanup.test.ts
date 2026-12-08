import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import { BUILT_IN_BUNDLE, type CleanupView, type DiscardCutResult, type EditorTrashList } from "../../contracts/editor";
import type { AuthVars } from "../auth";

const dir = mkdtempSync(path.join(tmpdir(), "editor-cleanup-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-cleanup-test-secret";

const { editorApp } = await import("./routes");
const { reviewApp, readMetaSync } = await import("../review");
const { libraryDb } = await import("../library/db");
const { editDir, readEdit, saveDraft, saveEdit, saveStep } = await import("./store");
const { emptyTracks } = await import("./timeline");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const app = new Hono<{ Variables: AuthVars }>();
app.use("*", async (c, next) => {
  const who = c.req.header("x-who") ?? "maker";
  c.set("user", { username: who, role: "user", displayName: who } as never);
  return next();
});
app.route("/api/editor", editorApp);
app.route("/api/review", reviewApp);

const req = (url: string, method = "GET", body?: unknown, who = "maker") =>
  app.request(url, {
    method,
    headers: { "x-who": who, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

function seedReviewAsset(opts: { owner?: string; name: string; approval: string; editId: string; bytes?: number; trashed?: boolean }) {
  const id = randomUUID();
  const root = opts.trashed ? path.join(dir, "review", "trash", id) : path.join(dir, "review", id);
  mkdirSync(path.join(root, "v1"), { recursive: true });
  writeFileSync(path.join(root, "v1", "source"), Buffer.alloc(opts.bytes ?? 1500, 1));
  writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({
      id,
      name: opts.name,
      owner: opts.owner ?? "maker",
      createdAt: 1000,
      updatedAt: 1000,
      ...(opts.trashed ? { deletedAt: 1500 } : {}),
      approval: { status: opts.approval },
      versions: [{ n: 1, filename: "v1.mp4", size: opts.bytes ?? 1500, status: "ready", uploadedAt: 1000, draft: { edit: opts.editId, name: "v1" } }],
      links: [],
    }),
  );
  return id;
}

async function seedEdit(opts: {
  id?: string;
  name: string;
  owner?: string;
  createdBy?: string;
  projectId?: string;
  trashedAt?: number;
  drafts?: string[];
  bytes?: number;
  job?: { variant?: string; state: "failed" | "stopped" | "running" | "done" };
  review?: { approval: string; bytes?: number; trashed?: boolean };
}) {
  const id = opts.id ?? randomUUID();
  const owner = opts.owner ?? "maker";
  await saveEdit({
    id,
    name: opts.name,
    workspaceId: owner,
    ...(opts.projectId ? { projectId: opts.projectId } : {}),
    createdBy: opts.createdBy ?? owner,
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
  for (const d of opts.drafts ?? ["v1"]) {
    await saveDraft(id, d, {
      timeline: { name: opts.name, fps: 30, width: 360, height: 640, sources: {}, tracks: emptyTracks(), markers: [] },
      notes: [],
    });
  }
  if (opts.job) {
    const state = opts.job.state === "stopped" ? "failed" : opts.job.state;
    const err = opts.job.state === "stopped" ? "Stopped" : opts.job.state === "failed" ? "Boom" : null;
    libraryDb()
      .prepare("INSERT INTO edit_jobs (library_id, version_id, kind, state, error, actor) VALUES (?, ?, 'draft', ?, ?, ?)")
      .run(owner, `${id}:${opts.job.variant ?? "v1"}`, state, err, owner);
  }
  let reviewId: string | undefined;
  if (opts.review) {
    reviewId = seedReviewAsset({ owner, name: opts.name, approval: opts.review.approval, editId: id, bytes: opts.review.bytes, trashed: opts.review.trashed });
    await saveStep(id, "review", { v1: { assetId: reviewId, n: 1, by: owner } });
  }
  return { id, reviewId };
}

describe("Editor cleanup, trash, and chat cut discard", () => {
  it("classifies abandoned vs hand-cut drafts, leaves already-trashed Review drafts untouched, cleans up, and empties trash", async () => {
    const rej = await seedEdit({ name: "Tiny Acrobatics — Rejected", bytes: 4000, review: { approval: "rejected", bytes: 2000 } });
    const rejTrashedReview = await seedEdit({ name: "Tiny Acrobatics — Review Already Trashed", bytes: 1200, review: { approval: "rejected", bytes: 1800, trashed: true } });
    const fail = await seedEdit({ name: "Tiny Acrobatics — Failed", bytes: 3000, job: { state: "failed" } });
    const stop = await seedEdit({ name: "Tiny Acrobatics — Stopped", bytes: 1000, job: { state: "stopped" } });
    const empty = await seedEdit({ name: "Tiny Acrobatics — No Draft", drafts: [], bytes: 500 });
    const handCut = await seedEdit({ name: "Tiny Acrobatics — Hand Cut", drafts: ["v1"], bytes: 900 });
    const ok = await seedEdit({ name: "Tiny Acrobatics — Approved", bytes: 2500, review: { approval: "approved", bytes: 1800 } });
    const bin = await seedEdit({ name: "Tiny Acrobatics — Already Binned", bytes: 5000, trashedAt: 1500 });

    // GET /cleanup categorizes abandoned first, keeps local hand-cut drafts as 'draft' (not 'no_draft'), and reports trash summary
    const res = await req("/api/editor/cleanup");
    expect(res.status).toBe(200);
    const view = (await res.json()) as CleanupView;
    expect(view.items.map((i) => [i.id, i.reason])).toEqual([
      [rej.id, "rejected"],
      [rejTrashedReview.id, "rejected"],
      [fail.id, "failed"],
      [stop.id, "stopped"],
      [empty.id, "no_draft"],
      [handCut.id, "draft"],
      [ok.id, "approved"],
    ]);
    expect(view.items[0]!.bytes).toBeGreaterThanOrEqual(4000);
    expect(view.items[0]!.reviewBytes).toBeGreaterThanOrEqual(2000);
    expect(view.items[0]!.reviewIds).toEqual([rej.reviewId]);
    // Already-trashed Review draft is not counted in GET /cleanup
    expect(view.items[1]!.reviewIds).toEqual([]);
    expect(view.items[1]!.reviewBytes).toBe(0);
    expect(view.trash.count).toBe(1);
    expect(view.trash.bytes).toBeGreaterThanOrEqual(5000);

    // Permanent cleanup on rejTrashedReview deletes the edit, but does NOT touch the already-trashed Review draft it hid in GET /cleanup
    const hardWithBinned = await req("/api/editor/cleanup", "POST", { ids: [rejTrashedReview.id], withReview: true, permanent: true });
    expect(hardWithBinned.status).toBe(200);
    expect(await hardWithBinned.json()).toMatchObject({ ok: true, removed: 1, reviewRemoved: 0, permanent: true });
    expect(existsSync(editDir(rejTrashedReview.id))).toBe(false);
    expect(readMetaSync(rejTrashedReview.reviewId!)?.deletedAt).toBeTruthy();

    // Soft cleanup moves chosen edits + their live Review drafts to trash
    const soft = await req("/api/editor/cleanup", "POST", { ids: [rej.id, stop.id], withReview: true, permanent: false });
    expect(soft.status).toBe(200);
    expect(await soft.json()).toMatchObject({ ok: true, removed: 2, reviewRemoved: 1, permanent: false });
    expect(readEdit(rej.id)?.trashedAt).toBeTruthy();
    expect(readEdit(stop.id)?.trashedAt).toBeTruthy();
    expect(readMetaSync(rej.reviewId!)?.deletedAt).toBeTruthy();
    // Approved & hand-cut edits untouched
    expect(readEdit(handCut.id)?.trashedAt).toBeUndefined();
    expect(readEdit(ok.id)?.trashedAt).toBeUndefined();
    expect(readMetaSync(ok.reviewId!)?.deletedAt).toBeUndefined();

    // Permanent cleanup removes edit folder + edit_jobs from disk immediately
    const hard = await req("/api/editor/cleanup", "POST", { ids: [fail.id], withReview: true, permanent: true });
    expect(hard.status).toBe(200);
    expect(existsSync(editDir(fail.id))).toBe(false);
    expect(libraryDb().prepare("SELECT 1 FROM edit_jobs WHERE edit_id = ?").get(fail.id)).toBeUndefined();

    // GET /trash lists trashed edits with server keepDays; DELETE /trash/:id purges one; DELETE /trash empties the rest
    const trashRes = await req("/api/editor/trash");
    expect(trashRes.status).toBe(200);
    const trashed = (await trashRes.json()) as EditorTrashList;
    expect(trashed.keepDays).toBe(14);
    expect(trashed.items.map((t) => t.id).sort()).toEqual([bin.id, rej.id, stop.id].sort());

    expect((await req(`/api/editor/trash/${bin.id}`, "DELETE")).status).toBe(200);
    expect(existsSync(editDir(bin.id))).toBe(false);

    const emptied = await req("/api/editor/trash", "DELETE");
    expect(emptied.status).toBe(200);
    expect(await emptied.json()).toEqual({ ok: true, purged: 2 });
    expect(existsSync(editDir(rej.id))).toBe(false);
    expect(existsSync(editDir(stop.id))).toBe(false);

    // Review DELETE /trash empties Review trash in one call (both rej and rejTrashedReview)
    const reviewEmptied = await req("/api/review/trash", "DELETE");
    expect(reviewEmptied.status).toBe(200);
    expect(await reviewEmptied.json()).toEqual({ ok: true, purged: 2 });
    expect(readMetaSync(rej.reviewId!)).toBeNull();
    expect(readMetaSync(rejTrashedReview.reviewId!)).toBeNull();
  });

  it("POST /:id/discard keeps the edit alive when siblings exist on disk or are still running", async () => {
    const one = await seedEdit({ name: "Tiny Acrobatics — Single", drafts: ["v1"] });
    const two = await seedEdit({ name: "Tiny Acrobatics — Pair", drafts: ["v1", "v2"] });
    const runningSibling = await seedEdit({ name: "Tiny Acrobatics — Sibling Running", drafts: ["v1"], job: { variant: "v2", state: "running" } });

    // Multi-version edit: discards only v1, keeping edit alive for v2
    const rMulti = await req(`/api/editor/${two.id}/discard`, "POST", { variant: "v1" });
    expect(rMulti.status).toBe(200);
    expect((await rMulti.json()) as DiscardCutResult).toEqual({ mode: "variant", editId: two.id, variant: "v1" });
    expect(readEdit(two.id)?.trashedAt).toBeUndefined();
    expect(readEdit(two.id)?.marks?.v1?.trashedAt).toBeTruthy();

    // Sibling still generating (not drafted yet): discards only v1 and does not stop or trash v2's edit
    const rSibling = await req(`/api/editor/${runningSibling.id}/discard`, "POST", { variant: "v1" });
    expect(rSibling.status).toBe(200);
    expect((await rSibling.json()) as DiscardCutResult).toEqual({ mode: "variant", editId: runningSibling.id, variant: "v1" });
    expect(readEdit(runningSibling.id)?.trashedAt).toBeUndefined();
    expect(readEdit(runningSibling.id)?.marks?.v1?.trashedAt).toBeTruthy();

    // Single-version edit with no sibling running: trashes the entire edit
    const rOne = await req(`/api/editor/${one.id}/discard`, "POST", { variant: "v1" });
    expect(rOne.status).toBe(200);
    expect((await rOne.json()) as DiscardCutResult).toEqual({ mode: "edit", editId: one.id });
    expect(readEdit(one.id)?.trashedAt).toBeTruthy();

    // Another user cannot discard someone else's edit
    expect((await req(`/api/editor/${two.id}/discard`, "POST", { variant: "v2" }, "stranger")).status).toBe(404);

    // Edit with an approved Draft 1 cannot be discarded via /discard
    const approved = await seedEdit({ name: "Tiny Acrobatics — Approved", drafts: ["v1"], review: { approval: "approved" } });
    expect((await req(`/api/editor/${approved.id}/discard`, "POST", { variant: "v1" })).status).toBe(409);
    expect(readEdit(approved.id)?.trashedAt).toBeUndefined();

    // Edit with multiple drafts in Review (e.g. rejected Draft 2 after Draft 1) cannot be discarded via /discard
    const multiDraft = await seedEdit({ name: "Tiny Acrobatics — Multi Draft", drafts: ["v1"], review: { approval: "rejected" } });
    const metaPath = path.join(dir, "review", multiDraft.reviewId!, "meta.json");
    const meta = JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(metaPath, "utf8")));
    meta.versions.push({ n: 2, filename: "v2.mp4", size: 1500, status: "ready", uploadedAt: 2000, draft: { edit: multiDraft.id, name: "v1" } });
    writeFileSync(metaPath, JSON.stringify(meta));
    expect((await req(`/api/editor/${multiDraft.id}/discard`, "POST", { variant: "v1" })).status).toBe(409);
    expect(readEdit(multiDraft.id)?.trashedAt).toBeUndefined();

    // Single rejected Draft 1 is still discardable
    const singleRejected = await seedEdit({ name: "Tiny Acrobatics — Single Rejected", drafts: ["v1"], review: { approval: "rejected" } });
    expect((await req(`/api/editor/${singleRejected.id}/discard`, "POST", { variant: "v1" })).status).toBe(200);
    expect(readEdit(singleRejected.id)?.trashedAt).toBeTruthy();
  });

  it("scopes DELETE /api/editor/trash strictly to the requested workspace and ignores unknown projectId", async () => {
    const owner = "multiws";
    const projectsDir = path.join(dir, "workshop", "projects");
    mkdirSync(projectsDir, { recursive: true });
    const seedWorkspace = (name: string) => {
      const id = randomUUID();
      const now = Date.now();
      writeFileSync(path.join(projectsDir, `${id}.json`), JSON.stringify({ id, owner, name, createdAt: now, updatedAt: now }));
      return id;
    };
    const wsA = seedWorkspace("Tiny Acrobatics A");
    const wsB = seedWorkspace("Tiny Acrobatics B");

    const binA = await seedEdit({ owner, projectId: wsA, name: "Trashed A", trashedAt: 1000 });
    const binB = await seedEdit({ owner, projectId: wsB, name: "Trashed B", trashedAt: 2000 });

    // Unknown/stale projectId must purge 0 (never fall back to wiping all workspaces)
    const stale = await req("/api/editor/trash?projectId=does-not-exist", "DELETE", undefined, owner);
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ ok: true, purged: 0 });
    expect(existsSync(editDir(binA.id))).toBe(true);
    expect(existsSync(editDir(binB.id))).toBe(true);

    // Valid projectId purges only that workspace's trash, leaving the other workspace intact
    const onlyA = await req(`/api/editor/trash?projectId=${wsA}`, "DELETE", undefined, owner);
    expect(onlyA.status).toBe(200);
    expect(await onlyA.json()).toEqual({ ok: true, purged: 1 });
    expect(existsSync(editDir(binA.id))).toBe(false);
    expect(existsSync(editDir(binB.id))).toBe(true);
  });

  it("enforces per-edit workspace RBAC on cleanup, trash, and discard across mixed viewer/editor workspaces", async () => {
    const { addMember, createWorkspace, setMemberWorkspaceRole } = await import("../lib/workspaces");
    const { createUser } = await import("../users");
    createUser("rbowner", "password1");
    createUser("rbmember", "password1");
    const projectsDir = path.join(dir, "workshop", "projects");
    mkdirSync(projectsDir, { recursive: true });
    const wsViewer = randomUUID();
    const wsEditor = randomUUID();
    writeFileSync(path.join(projectsDir, `${wsViewer}.json`), JSON.stringify({ id: wsViewer, owner: "rbowner", name: "Tiny Acrobatics Viewer", createdAt: 1, updatedAt: 1 }));
    writeFileSync(path.join(projectsDir, `${wsEditor}.json`), JSON.stringify({ id: wsEditor, owner: "rbowner", name: "Tiny Acrobatics Editor", createdAt: 1, updatedAt: 1 }));

    const team = createWorkspace("rbowner", "Tiny Acrobatics RBAC Team");
    addMember(team, "rbmember", { workspaces: [wsViewer, wsEditor] });
    setMemberWorkspaceRole(team, "rbmember", "owner", wsViewer, { role: "viewer" });
    setMemberWorkspaceRole(team, "rbmember", "owner", wsEditor, { role: "editor" });

    const viewerLive = await seedEdit({ owner: "rbowner", createdBy: "rbmember", projectId: wsViewer, name: "Viewer Live", job: { state: "failed" } });
    const editorLive = await seedEdit({ owner: "rbowner", createdBy: "rbmember", projectId: wsEditor, name: "Editor Live", job: { state: "failed" } });
    const viewerBin = await seedEdit({ owner: "rbowner", createdBy: "rbmember", projectId: wsViewer, name: "Viewer Bin", trashedAt: 1200 });
    const editorBin = await seedEdit({ owner: "rbowner", createdBy: "rbmember", projectId: wsEditor, name: "Editor Bin", trashedAt: 1300 });

    // GET /cleanup hides viewer-only edits in wsViewer and lists writable edits in wsEditor
    const viewerViewRes = await req(`/api/editor/cleanup?projectId=${wsViewer}`, "GET", undefined, "rbmember");
    expect(viewerViewRes.status).toBe(200);
    const viewerView = (await viewerViewRes.json()) as CleanupView;
    expect(viewerView.items.map((i) => i.id)).toEqual([]);
    expect(viewerView.trash.count).toBe(0);

    const editorViewRes = await req(`/api/editor/cleanup?projectId=${wsEditor}`, "GET", undefined, "rbmember");
    expect(editorViewRes.status).toBe(200);
    const editorView = (await editorViewRes.json()) as CleanupView;
    expect(editorView.items.map((i) => i.id)).toContain(editorLive.id);
    expect(editorView.items.map((i) => i.id)).not.toContain(viewerLive.id);
    expect(editorView.trash.count).toBe(1);

    // POST /cleanup, POST /:id/discard, and DELETE /trash/:id reject viewer-only workspace edits with 403 READ_ONLY
    const postViewer = await req("/api/editor/cleanup", "POST", { ids: [viewerLive.id] }, "rbmember");
    expect(postViewer.status).toBe(403);
    expect(await postViewer.json()).toMatchObject({ code: "READ_ONLY" });

    const discardViewer = await req(`/api/editor/${viewerLive.id}/discard`, "POST", { variant: "v1" }, "rbmember");
    expect(discardViewer.status).toBe(403);
    expect(await discardViewer.json()).toMatchObject({ code: "READ_ONLY" });

    const delViewerBin = await req(`/api/editor/trash/${viewerBin.id}`, "DELETE", undefined, "rbmember");
    expect(delViewerBin.status).toBe(403);
    expect(await delViewerBin.json()).toMatchObject({ code: "READ_ONLY" });

    // DELETE /trash?projectId=wsViewer rejects with 403 READ_ONLY; DELETE /trash?projectId=wsEditor purges only writable editorBin!
    expect((await req(`/api/editor/trash?projectId=${wsViewer}`, "DELETE", undefined, "rbmember")).status).toBe(403);
    const editorDel = await req(`/api/editor/trash?projectId=${wsEditor}`, "DELETE", undefined, "rbmember");
    expect(editorDel.status).toBe(200);
    expect(await editorDel.json()).toEqual({ ok: true, purged: 1 });
    expect(existsSync(editDir(viewerBin.id))).toBe(true);
    expect(existsSync(editDir(editorBin.id))).toBe(false);
  });
});
