import { Hono, type Context } from "hono";
import path from "node:path";
import type { CleanupEdit, CleanupReason, CleanupView, DiscardCutResult, TrashedEdit, VersionMark } from "../../contracts/editor";
import type { AuthVars } from "../auth";
import { dirBytes } from "../kept";
import { env } from "../lib/env";
import { emitEvent } from "../lib/events";
import { inProjectOf, projectOf } from "../lib/project-of";
import { listWorkspaceId } from "../lib/workspace-scope";
import { purgeReviewAsset, readMetaSync, trashAsset } from "../review";
import type { SessionUser } from "../users";
import { allEdits, draftNames, editDir, editRole, jobsOf, mayRename, ownerOf, purgeEdit, readEdit, readStep, saveEdit, type EditMeta } from "./store";
import { stopEdit } from "./worker";

/**
 * Editor cleanup & trash routes, mounted at /api/editor before /:id:
 *   GET    /cleanup       → workspace edits categorized for cleanup (abandoned first) with disk sizes, plus trash totals
 *   POST   /cleanup       → trash or permanently delete chosen edits (and optionally their filed Review drafts)
 *   GET    /trash         → trashed edits in the current workspace, newest first
 *   DELETE /trash         → empty the current workspace's Editor trash permanently
 *   DELETE /trash/:id     → permanently delete one trashed edit
 *   POST   /:id/discard   → discard one cut from chat (trashes whole edit if single-version, else only that variant)
 */

export const editorCleanupApp = new Hono<{ Variables: AuthVars }>();

type C = Context<{ Variables: AuthVars }>;
const notFound = (c: C) => c.json({ error: "Not found", code: "not_found" }, 404);
const NOT_YOURS = { error: "Only the edit's maker or the workspace's owner renames it or moves it to the trash", code: "forbidden" } as const;
const MAX_BATCH = 500;

const REASON_ORDER: Record<CleanupReason, number> = {
  rejected: 0,
  failed: 1,
  stopped: 2,
  no_draft: 3,
  review: 4,
  approved: 5,
};

async function body(c: C): Promise<Record<string, unknown>> {
  const b = (await c.req.json().catch(() => null)) as unknown;
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

async function workspaceFilter(c: C): Promise<string | undefined> {
  const user = c.get("user");
  const want = await listWorkspaceId(user, c.req.query("projectId"));
  return want && (await inProjectOf(user, want)) ? want : undefined;
}

async function projectMapper(): Promise<(e: EditMeta) => Promise<string | undefined>> {
  const ofs = new Map<string, ((own?: string) => string) | null>();
  return async (e: EditMeta) => {
    const owner = ownerOf(e);
    if (!ofs.has(owner)) ofs.set(owner, await projectOf({ username: owner } as SessionUser));
    return ofs.get(owner)?.(e.projectId);
  };
}

/** Unique filed Review asset ids for an edit. */
function filedAssetsOf(editId: string): string[] {
  const filed = readStep(editId, "review") ?? {};
  return [...new Set(Object.values(filed).map((p) => p.assetId))];
}

function classifyEdit(editId: string, reviewAssetIds: string[]): { reason: CleanupReason; running: boolean } {
  const jobs = jobsOf(editId);
  const running = jobs.some((j) => j.state === "queued" || j.state === "running");
  const metas = reviewAssetIds.map((id) => readMetaSync(id)).filter((m): m is NonNullable<typeof m> => !!m);
  const live = metas.filter((m) => !m.deletedAt);

  if (!running && metas.length > 0 && (live.length === 0 || live.every((m) => m.approval?.status === "rejected"))) {
    return { reason: "rejected", running };
  }
  if (live.some((m) => m.approval?.status === "approved")) return { reason: "approved", running };
  if (live.length > 0 || running) return { reason: "review", running };

  const last = jobs.at(-1);
  if (last?.state === "failed") return { reason: last.error === "Stopped" ? "stopped" : "failed", running };
  return { reason: "no_draft", running };
}

editorCleanupApp.get("/cleanup", async (c) => {
  const user = c.get("user");
  const only = await workspaceFilter(c);
  const mapProject = await projectMapper();
  const items: CleanupEdit[] = [];
  let trashCount = 0;
  let trashBytes = 0;

  for (const e of allEdits()) {
    const projectId = await mapProject(e);
    if (only && projectId !== only) continue;

    if (e.trashedAt) {
      const role = await editRole(user.username, { ...e, trashedAt: undefined });
      if (!role || !mayRename(user.username, e, role)) continue;
      trashCount++;
      trashBytes += await dirBytes(editDir(e.id));
      continue;
    }

    const role = await editRole(user.username, e);
    if (!role || !mayRename(user.username, e, role)) continue;

    const allReviews = filedAssetsOf(e.id);
    const { reason, running } = classifyEdit(e.id, allReviews);
    const reviewIds = allReviews.filter((aid) => {
      const m = readMetaSync(aid);
      return !!m && !m.deletedAt && (m.owner === user.username || user.role === "admin");
    });
    const bytes = await dirBytes(editDir(e.id));
    let reviewBytes = 0;
    for (const aid of reviewIds) {
      reviewBytes += await dirBytes(path.join(env.dataDir, "review", aid));
    }
    items.push({
      id: e.id,
      name: e.name,
      updatedAt: e.updatedAt,
      bytes,
      reviewBytes,
      reason,
      reviewIds,
      ...(running ? { running: true as const } : {}),
    });
  }

  items.sort(
    (a, b) =>
      REASON_ORDER[a.reason] - REASON_ORDER[b.reason] ||
      b.bytes + b.reviewBytes - (a.bytes + a.reviewBytes) ||
      b.updatedAt - a.updatedAt,
  );
  const view: CleanupView = { items, trash: { count: trashCount, bytes: trashBytes } };
  return c.json(view);
});

editorCleanupApp.post("/cleanup", async (c) => {
  const user = c.get("user");
  const b = await body(c);
  if (!Array.isArray(b.ids) || b.ids.length === 0 || b.ids.length > MAX_BATCH || !b.ids.every((x) => typeof x === "string")) {
    return c.json({ error: "Select at least one edit to clear", code: "invalid" }, 400);
  }
  const withReview = b.withReview !== false;
  const permanent = b.permanent === true;
  const ids = [...new Set(b.ids as string[])];

  let removed = 0;
  let reviewRemoved = 0;
  const trashedEditIds: string[] = [];
  const trashedReviewIds: string[] = [];

  for (const id of ids) {
    const e = readEdit(id);
    if (!e || e.trashedAt) continue;
    const role = await editRole(user.username, e);
    if (!role || !mayRename(user.username, e, role)) continue;

    const reviewIds = withReview ? filedAssetsOf(e.id) : [];
    stopEdit(e.id);
    if (permanent) {
      await purgeEdit(e.id);
    } else {
      await saveEdit({ ...e, trashedAt: Date.now() });
      trashedEditIds.push(e.id);
    }
    emitEvent("editor.changed", { edit: e.id });
    removed++;

    for (const aid of reviewIds) {
      const m = readMetaSync(aid);
      if (!m || (m.owner !== user.username && user.role !== "admin")) continue;
      if (permanent) {
        if (await purgeReviewAsset(aid)) reviewRemoved++;
      } else if (!m.deletedAt) {
        if (await trashAsset(aid)) {
          reviewRemoved++;
          trashedReviewIds.push(aid);
        }
      }
    }
  }

  return c.json({ ok: true, removed, reviewRemoved, permanent, trashedEditIds, trashedReviewIds });
});

editorCleanupApp.get("/trash", async (c) => {
  const user = c.get("user");
  const only = await workspaceFilter(c);
  const mapProject = await projectMapper();
  const out: TrashedEdit[] = [];

  for (const e of allEdits()) {
    if (!e.trashedAt) continue;
    const role = await editRole(user.username, { ...e, trashedAt: undefined });
    if (!role || !mayRename(user.username, e, role)) continue;
    const projectId = await mapProject(e);
    if (only && projectId !== only) continue;
    const names = draftNames(e.id).filter((n) => !e.marks?.[n]?.trashedAt);
    out.push({
      id: e.id,
      name: e.name,
      trashedAt: e.trashedAt,
      bytes: await dirBytes(editDir(e.id)),
      versionCount: names.length,
    });
  }

  out.sort((a, b) => b.trashedAt - a.trashedAt);
  return c.json(out);
});

editorCleanupApp.delete("/trash", async (c) => {
  const user = c.get("user");
  const only = await workspaceFilter(c);
  const mapProject = await projectMapper();
  let purged = 0;

  for (const e of allEdits()) {
    if (!e.trashedAt) continue;
    const role = await editRole(user.username, { ...e, trashedAt: undefined });
    if (!role || !mayRename(user.username, e, role)) continue;
    const projectId = await mapProject(e);
    if (only && projectId !== only) continue;
    stopEdit(e.id);
    await purgeEdit(e.id);
    purged++;
  }

  return c.json({ ok: true, purged });
});

editorCleanupApp.delete("/trash/:id", async (c) => {
  const user = c.get("user").username;
  const e = readEdit(c.req.param("id"));
  const role = e?.trashedAt ? await editRole(user, { ...e, trashedAt: undefined }) : null;
  if (!e || !role) return notFound(c);
  if (!mayRename(user, e, role)) return c.json(NOT_YOURS, 403);
  stopEdit(e.id);
  await purgeEdit(e.id);
  return c.json({ ok: true });
});

/** Discard a cut from chat: trashes the edit if it has no other active versions, else hides only that variant. */
editorCleanupApp.post("/:id/discard", async (c) => {
  const user = c.get("user").username;
  const e = readEdit(c.req.param("id"));
  const role = await editRole(user, e);
  if (!e || !role) return notFound(c);
  if (!mayRename(user, e, role)) return c.json(NOT_YOURS, 403);
  const b = await body(c);
  const variant = typeof b.variant === "string" ? b.variant.trim() : "";
  const active = draftNames(e.id).filter((n) => !e.marks?.[n]?.trashedAt);

  if (variant && active.includes(variant) && active.length > 1) {
    const m: VersionMark = { ...e.marks?.[variant], trashedAt: Date.now() };
    await saveEdit({ ...e, marks: { ...e.marks, [variant]: m } });
    emitEvent("editor.changed", { edit: e.id });
    const out: DiscardCutResult = { mode: "variant", editId: e.id, variant };
    return c.json(out);
  }

  stopEdit(e.id);
  await saveEdit({ ...e, trashedAt: Date.now() });
  emitEvent("editor.changed", { edit: e.id });
  const out: DiscardCutResult = { mode: "edit", editId: e.id };
  return c.json(out);
});
