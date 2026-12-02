import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import { BUILT_IN_BUNDLE, type CleanupView, type DiscardCutResult, type TrashedEdit } from "../../contracts/editor";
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

function seedReviewAsset(opts: { owner?: string; name: string; approval: string; editId: string; bytes?: number }) {
  const id = randomUUID();
  const root = path.join(dir, "review", id);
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
  trashedAt?: number;
  drafts?: string[];
  bytes?: number;
  jobState?: "failed" | "stopped" | "running" | "done";
  review?: { approval: string; bytes?: number };
}) {
  const id = opts.id ?? randomUUID();
  const owner = opts.owner ?? "maker";
  await saveEdit({
    id,
    name: opts.name,
    workspaceId: owner,
    createdBy: owner,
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
  if (opts.jobState) {
    const state = opts.jobState === "stopped" ? "failed" : opts.jobState;
    const err = opts.jobState === "stopped" ? "Stopped" : opts.jobState === "failed" ? "Boom" : null;
    libraryDb()
      .prepare("INSERT INTO edit_jobs (library_id, version_id, kind, state, error, actor) VALUES (?, ?, 'draft', ?, ?, ?)")
      .run(owner, `${id}:v1`, state, err, owner);
  }
  let reviewId: string | undefined;
  if (opts.review) {
    reviewId = seedReviewAsset({ owner, name: opts.name, approval: opts.review.approval, editId: id, bytes: opts.review.bytes });
    await saveStep(id, "review", { v1: { assetId: reviewId, n: 1, by: owner } });
  }
  return { id, reviewId };
}

describe("Editor cleanup, trash, and chat cut discard", () => {
  it("classifies edits, reports sizes and trash totals, cleans up edits + Review drafts, and empties trash", async () => {
    const rej = await seedEdit({ name: "Tiny Acrobatics — Rejected", bytes: 4000, review: { approval: "rejected", bytes: 2000 } });
    const fail = await seedEdit({ name: "Tiny Acrobatics — Failed", bytes: 3000, jobState: "failed" });
    const stop = await seedEdit({ name: "Tiny Acrobatics — Stopped", bytes: 1000, jobState: "stopped" });
    const empty = await seedEdit({ name: "Tiny Acrobatics — No Draft", bytes: 500 });
    const ok = await seedEdit({ name: "Tiny Acrobatics — Approved", bytes: 2500, review: { approval: "approved", bytes: 1800 } });
    const bin = await seedEdit({ name: "Tiny Acrobatics — Already Binned", bytes: 5000, trashedAt: 1500 });

    // GET /cleanup categorizes abandoned first and includes disk + Review bytes and trash summary
    const res = await req("/api/editor/cleanup");
    expect(res.status).toBe(200);
    const view = (await res.json()) as CleanupView;
    expect(view.items.map((i) => [i.id, i.reason])).toEqual([
      [rej.id, "rejected"],
      [fail.id, "failed"],
      [stop.id, "stopped"],
      [empty.id, "no_draft"],
      [ok.id, "approved"],
    ]);
    expect(view.items[0]!.bytes).toBeGreaterThanOrEqual(4000);
    expect(view.items[0]!.reviewBytes).toBeGreaterThanOrEqual(2000);
    expect(view.items[0]!.reviewIds).toEqual([rej.reviewId]);
    expect(view.trash.count).toBe(1);
    expect(view.trash.bytes).toBeGreaterThanOrEqual(5000);

    // Soft cleanup moves chosen edits + their Review drafts to trash
    const soft = await req("/api/editor/cleanup", "POST", { ids: [rej.id, stop.id], withReview: true, permanent: false });
    expect(soft.status).toBe(200);
    expect(await soft.json()).toMatchObject({ ok: true, removed: 2, reviewRemoved: 1, permanent: false });
    expect(readEdit(rej.id)?.trashedAt).toBeTruthy();
    expect(readEdit(stop.id)?.trashedAt).toBeTruthy();
    expect(readMetaSync(rej.reviewId!)?.deletedAt).toBeTruthy();
    // Approved edit and Review video untouched
    expect(readEdit(ok.id)?.trashedAt).toBeUndefined();
    expect(readMetaSync(ok.reviewId!)?.deletedAt).toBeUndefined();

    // Permanent cleanup removes edit folder + edit_jobs from disk immediately
    const hard = await req("/api/editor/cleanup", "POST", { ids: [fail.id], withReview: true, permanent: true });
    expect(hard.status).toBe(200);
    expect(existsSync(editDir(fail.id))).toBe(false);
    expect(libraryDb().prepare("SELECT 1 FROM edit_jobs WHERE edit_id = ?").get(fail.id)).toBeUndefined();

    // GET /trash lists trashed edits, DELETE /trash/:id purges one, DELETE /trash empties the rest
    const trashRes = await req("/api/editor/trash");
    expect(trashRes.status).toBe(200);
    const trashed = (await trashRes.json()) as TrashedEdit[];
    expect(trashed.map((t) => t.id).sort()).toEqual([bin.id, rej.id, stop.id].sort());

    expect((await req(`/api/editor/trash/${bin.id}`, "DELETE")).status).toBe(200);
    expect(existsSync(editDir(bin.id))).toBe(false);

    const emptied = await req("/api/editor/trash", "DELETE");
    expect(emptied.status).toBe(200);
    expect(await emptied.json()).toEqual({ ok: true, purged: 2 });
    expect(existsSync(editDir(rej.id))).toBe(false);
    expect(existsSync(editDir(stop.id))).toBe(false);

    // Review DELETE /trash empties Review trash in one call
    const reviewEmptied = await req("/api/review/trash", "DELETE");
    expect(reviewEmptied.status).toBe(200);
    expect(await reviewEmptied.json()).toEqual({ ok: true, purged: 1 });
    expect(readMetaSync(rej.reviewId!)).toBeNull();
  });

  it("POST /:id/discard trashes the whole edit for a single-version edit, or only the variant when siblings exist", async () => {
    const one = await seedEdit({ name: "Tiny Acrobatics — Single", drafts: ["v1"] });
    const two = await seedEdit({ name: "Tiny Acrobatics — Pair", drafts: ["v1", "v2"] });

    // Multi-version edit: discards only v1, keeping edit alive for v2
    const rMulti = await req(`/api/editor/${two.id}/discard`, "POST", { variant: "v1" });
    expect(rMulti.status).toBe(200);
    expect((await rMulti.json()) as DiscardCutResult).toEqual({ mode: "variant", editId: two.id, variant: "v1" });
    expect(readEdit(two.id)?.trashedAt).toBeUndefined();
    expect(readEdit(two.id)?.marks?.v1?.trashedAt).toBeTruthy();

    // Single-version edit: trashes the entire edit
    const rOne = await req(`/api/editor/${one.id}/discard`, "POST", { variant: "v1" });
    expect(rOne.status).toBe(200);
    expect((await rOne.json()) as DiscardCutResult).toEqual({ mode: "edit", editId: one.id });
    expect(readEdit(one.id)?.trashedAt).toBeTruthy();

    // Another user cannot discard someone else's edit
    expect((await req(`/api/editor/${two.id}/discard`, "POST", { variant: "v2" }, "stranger")).status).toBe(404);
  });
});
