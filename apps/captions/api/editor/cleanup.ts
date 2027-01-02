import { Hono, type Context } from "hono";
import path from "node:path";
import type { CleanupEdit, CleanupReason, CleanupView, DiscardCutResult, EditorTrashList, TrashedEdit, VersionMark } from "../../contracts/editor";
import type { AuthVars } from "../auth";
import { dirBytes } from "../kept";
import { env } from "../lib/env";
import { emitEvent } from "../lib/events";
import { inProjectOf, projectOf } from "../lib/project-of";
import { announce } from "../lib/sync";
import { currentWorkspaceId } from "../lib/workspace-scope";
import { workspacePermissionsOf } from "../lib/workspaces";
import { latestDecision } from "../review-decisions";
import { purgeReviewAsset, readMetaSync, trashAsset } from "../review";
import { mayChange, mayUse, type SessionUser } from "../users";
import { allEdits, draftNames, editDir, editRole, editWorkspacePerms, jobsOf, mayRename, ownerOf, purgeEdit, readEdit, readStep, saveEdit, type EditMeta } from "./store";
import { stopEdit, trashDays } from "./worker";

/**
 * Editor cleanup & trash routes, mounted at /api/editor before /:id:
 *   GET    /cleanup       → workspace edits categorized for cleanup (abandoned first) with disk sizes, plus trash totals
 *   POST   /cleanup       → trash or permanently delete chosen edits (and optionally their live Review drafts)
 *   GET    /trash         → trashed edits in the current workspace, newest first, plus keepDays
 *   DELETE /trash         → empty the current workspace's Editor trash permanently
 *   DELETE /trash/:id     → permanently delete one trashed edit
 *   POST   /:id/discard   → discard one cut from chat (trashes whole edit if single-version and no sibling is running, else only that variant)
 */

export const editorCleanupApp = new Hono<{ Variables: AuthVars }>();

type C = Context<{ Variables: AuthVars }>;
type ReviewMeta = NonNullable<ReturnType<typeof readMetaSync>>;
type WorkspaceScope = { kind: "all" } | { kind: "none" } | { kind: "one"; id: string };

const notFound = (c: C) => c.json({ error: "Not found", code: "not_found" }, 404);
const NOT_YOURS = { error: "Only the edit's maker or the workspace's owner renames it or moves it to the trash", code: "forbidden" } as const;
const TOOL_OFF = { error: "This app isn't switched on for your account", code: "TOOL_ACCESS" } as const;
const READ_ONLY_ERR = { error: "AI Editor is read-only for your account", code: "READ_ONLY" } as const;
const MAX_BATCH = 500;
const safeUser = (u: SessionUser): SessionUser => (Array.isArray(u.off) ? u : { ...u, off: [] });

const REASON_ORDER: Record<CleanupReason, number> = {
  rejected: 0,
  failed: 1,
  stopped: 2,
  no_draft: 3,
  draft: 4,
  review: 5,
  approved: 6,
};

async function body(c: C): Promise<Record<string, unknown>> {
  const b = (await c.req.json().catch(() => null)) as unknown;
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

/**
 * Workspace scope for cleanup and trash operations.
 * An explicit unknown/stale `projectId` resolves to `none` (matches zero edits) instead of falling back to all workspaces;
 * an omitted `projectId` scopes to the user's current workspace when they have one.
 */
async function resolveWorkspaceScope(c: C): Promise<WorkspaceScope> {
  const user = c.get("user");
  const asked = c.req.query("projectId");
  if (asked !== undefined && asked !== "") {
    return (await inProjectOf(user, asked)) ? { kind: "one", id: asked } : { kind: "none" };
  }
  const cur = await currentWorkspaceId(user);
  return cur && (await inProjectOf(user, cur)) ? { kind: "one", id: cur } : { kind: "all" };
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

function classifyEdit(edit: EditMeta, metas: ReviewMeta[]): { reason: CleanupReason; running: boolean } {
  const jobs = jobsOf(edit.id);
  const running = jobs.some((j) => j.state === "queued" || j.state === "running");
  const live = metas.filter((m) => !m.deletedAt);

  if (!running && metas.length > 0 && (live.length === 0 || live.every((m) => latestDecision(m)?.status === "rejected"))) {
    return { reason: "rejected", running };
  }
  if (live.some((m) => latestDecision(m)?.status === "approved")) return { reason: "approved", running };
  if (live.length > 0 || running) return { reason: "review", running };

  const last = jobs.at(-1);
  if (last?.state === "failed") return { reason: last.error === "Stopped" ? "stopped" : "failed", running };
  const hasDraft = draftNames(edit.id).some((n) => !edit.marks?.[n]?.trashedAt);
  return { reason: hasDraft ? "draft" : "no_draft", running };
}

/** Trashed edits the caller may view/delete in the requested workspace scope. */
async function trashedEditsFor(c: C, scope: WorkspaceScope, requireWrite: boolean): Promise<EditMeta[]> {
  if (scope.kind === "none") return [];
  const user = safeUser(c.get("user"));
  const mapProject = scope.kind === "one" ? await projectMapper() : null;
  const out: EditMeta[] = [];

  for (const e of allEdits()) {
    if (!e.trashedAt) continue;
    const role = await editRole(user.username, { ...e, trashedAt: undefined });
    if (!role || !mayRename(user.username, e, role)) continue;
    if (scope.kind === "one" && (await mapProject!(e)) !== scope.id) continue;
    const { perms } = await editWorkspacePerms(user.username, e);
    if (!mayUse(user, "editor", perms)) continue;
    if (requireWrite && !mayChange(user, "editor", perms)) continue;
    out.push(e);
  }
  return out;
}

const sortCleanup = <T extends CleanupEdit>(items: T[]): T[] =>
  items.sort(
    (a, b) =>
      REASON_ORDER[a.reason] - REASON_ORDER[b.reason] ||
      b.bytes + b.reviewBytes - (a.bytes + a.reviewBytes) ||
      b.updatedAt - a.updatedAt,
  );

async function inspectLiveEdit(user: SessionUser, e: EditMeta): Promise<{ item: CleanupEdit; shared: boolean }> {
  const metas = filedAssetsOf(e.id)
    .map((id) => readMetaSync(id))
    .filter((m): m is ReviewMeta => !!m);
  const { reason, running } = classifyEdit(e, metas);
  const live = metas.filter((m) => !m.deletedAt);
  const reviewIds = live
    .filter((m) => m.owner === user.username || user.role === "admin")
    .map((m) => m.id);
  const shared = live.some((m) => m.share?.enabled);
  const bytes = await dirBytes(editDir(e.id));
  let reviewBytes = 0;
  for (const aid of reviewIds) {
    reviewBytes += await dirBytes(path.join(env.dataDir, "review", aid));
  }
  return {
    item: {
      id: e.id,
      name: e.name,
      updatedAt: e.updatedAt,
      bytes,
      reviewBytes,
      reason,
      reviewIds,
      ...(running ? { running: true as const } : {}),
    },
    shared,
  };
}

/** Inspect specific live edits the caller may trash (used by chat delete cleanup preview). */
export async function inspectEditsForCleanup(
  rawUser: SessionUser,
  ids: readonly string[],
): Promise<Array<CleanupEdit & { shared?: true }>> {
  const user = safeUser(rawUser);
  const items: Array<CleanupEdit & { shared?: true }> = [];
  for (const id of new Set(ids)) {
    const e = readEdit(id);
    if (!e || e.trashedAt) continue;
    const role = await editRole(user.username, e);
    if (!role || !mayRename(user.username, e, role)) continue;
    const { perms } = await editWorkspacePerms(user.username, e);
    if (!mayUse(user, "editor", perms) || !mayChange(user, "editor", perms)) continue;
    const { item, shared } = await inspectLiveEdit(user, e);
    items.push(shared ? { ...item, shared: true } : item);
  }
  return sortCleanup(items);
}

editorCleanupApp.get("/cleanup", async (c) => {
  const user = safeUser(c.get("user"));
  const scope = await resolveWorkspaceScope(c);
  if (scope.kind === "one") {
    const scopePerms = workspacePermissionsOf(user.username, scope.id);
    if (!mayUse(user, "editor", scopePerms)) return c.json(TOOL_OFF, 403);
  }
  if (scope.kind === "none") {
    const empty: CleanupView = { items: [], trash: { count: 0, bytes: 0 } };
    return c.json(empty);
  }

  const mapProject = scope.kind === "one" ? await projectMapper() : null;
  const items: CleanupEdit[] = [];
  let trashCount = 0;
  let trashBytes = 0;

  for (const e of allEdits()) {
    // Check access before reading workspace configs for other accounts.
    const role = await editRole(user.username, e.trashedAt ? { ...e, trashedAt: undefined } : e);
    if (!role || !mayRename(user.username, e, role)) continue;
    if (scope.kind === "one" && (await mapProject!(e)) !== scope.id) continue;
    const { perms } = await editWorkspacePerms(user.username, e);
    if (!mayUse(user, "editor", perms) || !mayChange(user, "editor", perms)) continue;

    if (e.trashedAt) {
      trashCount++;
      trashBytes += await dirBytes(editDir(e.id));
      continue;
    }

    items.push((await inspectLiveEdit(user, e)).item);
  }

  const view: CleanupView = { items: sortCleanup(items), trash: { count: trashCount, bytes: trashBytes } };
  return c.json(view);
});

editorCleanupApp.post("/cleanup", async (c) => {
  const user = safeUser(c.get("user"));
  const b = await body(c);
  if (!Array.isArray(b.ids) || b.ids.length === 0 || b.ids.length > MAX_BATCH || !b.ids.every((x) => typeof x === "string")) {
    return c.json({ error: "Select at least one edit to clear", code: "invalid" }, 400);
  }
  const withReview = b.withReview !== false;
  const permanent = b.permanent === true;
  const ids = [...new Set(b.ids as string[])];

  // Validate per-edit workspace RBAC up front so read-only / switched-off members receive 403 without mutating anything.
  const authorized: EditMeta[] = [];
  for (const id of ids) {
    const e = readEdit(id);
    if (!e || e.trashedAt) continue;
    const role = await editRole(user.username, e);
    if (!role || !mayRename(user.username, e, role)) continue;
    const { perms } = await editWorkspacePerms(user.username, e);
    if (!mayUse(user, "editor", perms)) return c.json(TOOL_OFF, 403);
    if (!mayChange(user, "editor", perms)) return c.json(READ_ONLY_ERR, 403);
    authorized.push(e);
  }

  let removed = 0;
  let reviewRemoved = 0;
  const trashedEditIds: string[] = [];
  const trashedReviewIds: string[] = [];
  const reviewOwners = new Set<string>();

  for (const e of authorized) {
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
      // Match GET /cleanup: only touch live Review drafts that were shown and counted in the dialog.
      if (!m || m.deletedAt || (m.owner !== user.username && user.role !== "admin")) continue;
      if (permanent) {
        if (await purgeReviewAsset(aid)) {
          reviewRemoved++;
          reviewOwners.add(m.owner);
        }
      } else if (await trashAsset(aid)) {
        reviewRemoved++;
        trashedReviewIds.push(aid);
        reviewOwners.add(m.owner);
      }
    }
  }

  for (const owner of reviewOwners) announce(owner, "review");

  return c.json({ ok: true, removed, reviewRemoved, permanent, trashedEditIds, trashedReviewIds });
});

editorCleanupApp.get("/trash", async (c) => {
  const user = safeUser(c.get("user"));
  const scope = await resolveWorkspaceScope(c);
  if (scope.kind === "one") {
    const scopePerms = workspacePermissionsOf(user.username, scope.id);
    if (!mayUse(user, "editor", scopePerms)) return c.json(TOOL_OFF, 403);
  }
  const trashed = await trashedEditsFor(c, scope, false);
  const items: TrashedEdit[] = [];

  for (const e of trashed) {
    const names = draftNames(e.id).filter((n) => !e.marks?.[n]?.trashedAt);
    items.push({
      id: e.id,
      name: e.name,
      trashedAt: e.trashedAt!,
      bytes: await dirBytes(editDir(e.id)),
      versionCount: names.length,
    });
  }

  items.sort((a, b) => b.trashedAt - a.trashedAt);
  const res: EditorTrashList = { items, keepDays: trashDays() };
  return c.json(res);
});

editorCleanupApp.delete("/trash", async (c) => {
  const user = safeUser(c.get("user"));
  const scope = await resolveWorkspaceScope(c);
  if (scope.kind === "one") {
    const scopePerms = workspacePermissionsOf(user.username, scope.id);
    if (!mayUse(user, "editor", scopePerms)) return c.json(TOOL_OFF, 403);
    if (!mayChange(user, "editor", scopePerms)) return c.json(READ_ONLY_ERR, 403);
  }
  const candidates = await trashedEditsFor(c, scope, true);
  for (const e of candidates) {
    stopEdit(e.id);
    await purgeEdit(e.id);
  }
  return c.json({ ok: true, purged: candidates.length });
});

editorCleanupApp.delete("/trash/:id", async (c) => {
  const user = safeUser(c.get("user"));
  const e = readEdit(c.req.param("id"));
  const role = e?.trashedAt ? await editRole(user.username, { ...e, trashedAt: undefined }) : null;
  if (!e || !role) return notFound(c);
  const { perms } = await editWorkspacePerms(user.username, e);
  if (!mayUse(user, "editor", perms)) return c.json(TOOL_OFF, 403);
  if (!mayChange(user, "editor", perms)) return c.json(READ_ONLY_ERR, 403);
  if (!mayRename(user.username, e, role)) return c.json(NOT_YOURS, 403);
  stopEdit(e.id);
  await purgeEdit(e.id);
  return c.json({ ok: true });
});

/** Discard a cut from chat: trashes the edit if it has no other active or running versions, else hides only that variant. */
editorCleanupApp.post("/:id/discard", async (c) => {
  const user = safeUser(c.get("user"));
  const e = readEdit(c.req.param("id"));
  const role = await editRole(user.username, e);
  if (!e || !role) return notFound(c);
  const { perms } = await editWorkspacePerms(user.username, e);
  if (!mayUse(user, "editor", perms)) return c.json(TOOL_OFF, 403);
  if (!mayChange(user, "editor", perms)) return c.json(READ_ONLY_ERR, 403);
  if (!mayRename(user.username, e, role)) return c.json(NOT_YOURS, 403);
  const b = await body(c);
  const variant = typeof b.variant === "string" ? b.variant.trim() : "";
  const active = draftNames(e.id).filter((n) => !e.marks?.[n]?.trashedAt);
  const siblingRunning = variant
    ? jobsOf(e.id).some((j) => (j.state === "queued" || j.state === "running") && j.variant && j.variant !== variant)
    : false;
  const hideOnlyVariant = Boolean(variant && ((active.includes(variant) && active.length > 1) || siblingRunning));

  // Protect later and approved drafts on the server too, not only in the chat card UI.
  const filed = readStep(e.id, "review") ?? {};
  const assetIds = hideOnlyVariant
    ? [filed[variant]?.assetId].filter((id): id is string => Boolean(id))
    : [...new Set(Object.values(filed).map((p) => p.assetId))];
  for (const aid of assetIds) {
    const meta = readMetaSync(aid);
    if (!meta || meta.deletedAt) continue;
    const live = meta.versions.filter((v) => !v.removed);
    if (live.length > 1 || live.some((v) => v.n > 1) || latestDecision(meta)?.status === "approved") {
      return c.json({ error: "This edit already has later or approved drafts — reject a draft instead of moving it to trash", code: "conflict" }, 409);
    }
  }

  if (hideOnlyVariant) {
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
