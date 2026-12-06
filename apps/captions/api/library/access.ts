import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { env } from "../lib/env";
import { pluginMainSource, pluginUploadsTo } from "../lib/plugin";
import { announce } from "../lib/sync";
import { allSharedProjects, inProjectOf } from "../lib/project-of";
import { ownedProject, sharedHere, workspaceScope } from "../lib/workshop/workspace";
import { currentWorkspaceId } from "../lib/workspace-scope";
import { findUser, listUsers, LOCAL_USER, mayChange, mayUse, type SessionUser } from "../users";
import { blobs, libraryDb, newLibrarySettings } from "./db";
import { memberIn, workspaceById, workspacePermissionsOf, workspacesOf } from "../lib/workspaces";
import { actionCard, LIBRARY_WORDS, quickSetup, type ActionNeeded } from "../../contracts/library";
import { libraryBase, THIS_COMPUTER } from "../../contracts/storage";
import { isOnline, listDevices } from "../lib/devices";
import type { LibrarySource } from "../../contracts/library-source";
import { assetRef, canSee, mainSource } from "./sources";

let before: Record<string, string> | null = null;
/**
 * The id an account's libraries (libraries.workspace_id) and AI Editor edits (workspaceId) carry: its username. An
 * install from before keeps the id it already had: the one in $DATA_DIR/workspaces.json it owned (read once).
 */
export function homeOf(username: string): string {
  if (!before) {
    before = {};
    try {
      const s = JSON.parse(readFileSync(path.join(env.dataDir, "workspaces.json"), "utf-8")) as { workspaces?: { id: string; members: { username: string; role: string }[] }[] };
      for (const w of s.workspaces ?? []) for (const m of w.members) if (m.role === "owner") before[m.username] ??= w.id;
    } catch {
      /* a fresh install */
    }
  }
  return before[username] ?? username;
}

/**
 * Tells the library's account that it changed, for a save outside a request (the worker, a watch folder): its open
 * Media Library and Finals pages refetch (api/lib/sync.ts). A request's own write is announced already.
 */
export function libraryChanged(libraryId: string): void {
  const row = libraryDb().prepare("SELECT workspace_id FROM libraries WHERE id = ?").get(libraryId) as { workspace_id: string } | undefined;
  if (!row) return;
  announce(accountOf(row.workspace_id) ?? row.workspace_id, "library");
}

/** The account whose libraries and AI Editor edits carry this id (homeOf), or null. */
export function accountOf(workspaceId: string): string | null {
  return [...listUsers().map((u) => u.username), LOCAL_USER.username].find((u) => homeOf(u) === workspaceId) ?? null;
}

/** Which of the account's libraries are in a workspace (inProjectOf), and its id: `projectId`, else the one this request works in. */
const scopeOf = async (username: string, projectId?: string) => {
  const user = { username } as SessionUser;
  const id = projectId ?? (await currentWorkspaceId(user));
  return { keep: await inProjectOf(user, id), id };
};

type LibraryRow = { id: string; name: string; storage_kind: string; settings: string };

/** The account's libraries `keep` holds, oldest first, but one tagged with workspace `exact` before any that is the
 *  workspace's only by falling to its first brand (from before workspaces, or tagged with a workspace that is gone). */
function librariesIn(username: string, keep: ((own?: string) => boolean) | null, exact?: string): LibraryRow[] {
  const rows = libraryDb()
    .prepare("SELECT id, name, storage_kind, settings, json_extract(settings, '$.projectId') AS ws FROM libraries WHERE workspace_id = ? ORDER BY created_at, id")
    .all(homeOf(username)) as (LibraryRow & { ws: string | null })[];
  return rows.filter((r) => !keep || keep(r.ws ?? undefined)).sort((a, b) => Number(!!exact && b.ws === exact) - Number(!!exact && a.ws === exact));
}

/**
 * The account's libraries in one workspace, oldest first: `projectId`, else the one this request works in. A library is
 * a workspace's by its settings.projectId; one from before workspaces is the first brand's (project-of.ts). Every one of
 * the account's for a person with no workspace, or a `projectId` that is not theirs ("" too).
 */
export async function librariesHere(username: string, projectId?: string): Promise<LibraryRow[]> {
  // a workspace the team's owner gave this person (Settings → Team): the owner's libraries there, to look at (givenLibrary)
  const given = await givenIn(username, projectId);
  if (given) return librariesIn(given.owner, await inProjectOf({ username: given.owner } as SessionUser, given.id), given.id);
  const { keep, id } = await scopeOf(username, projectId);
  return librariesIn(username, keep, id);
}

/**
 * The workspace `projectId` names (else the one this request works in) when any team's owner gave it to this account:
 * whose it is. Its library is that owner's for every member, so a member opening it first never makes one of their own.
 * Null for a workspace of the account's own, or none.
 */
async function givenIn(username: string, projectId?: string): Promise<{ owner: string; id: string } | null> {
  if (projectId === undefined) {
    const scoped = workspaceScope.getStore()?.id;
    if (scoped) {
      const p = (await allSharedProjects(username)).find((x) => x.id === scoped);
      if (p) return { owner: p.owner, id: p.id };
    }
    return sharedHere({ username } as SessionUser);
  }
  const p = (await allSharedProjects(username)).find((x) => x.id === projectId);
  return p ? { owner: p.owner, id: p.id } : null;
}

/** Resolves the granted client workspace id for a given library, or null if not granted. */
async function givenLibraryProject(username: string, libraryId: string): Promise<string | null> {
  const account = findUser(username);
  if (account && !mayUse(account, "media")) return null;
  const row = libraryDb().prepare("SELECT workspace_id, json_extract(settings, '$.projectId') AS ws FROM libraries WHERE id = ?").get(libraryId) as
    | { workspace_id: string; ws: string | null }
    | undefined;
  if (!row) return null;
  for (const p of await allSharedProjects(username)) {
    if (homeOf(p.owner) === row.workspace_id && (await inProjectOf({ username: p.owner } as SessionUser, p.id))?.(row.ws ?? undefined)) return p.id;
  }
  return null;
}

/**
 * Whether the library is a team owner's, in a workspace the owner gave this account (Settings → Team → Access).
 */
export async function givenLibrary(username: string, libraryId: string): Promise<boolean> {
  return (await givenLibraryProject(username, libraryId)) !== null;
}

/**
 * Whether `libraryId` is marked `sharedAcrossOrg: true` in its settings JSON (e.g. a central agency Stock B-roll /
 * SFX / Music / Brand Kit library that any client workspace in the same org may reference).
 */
export function isOrgSharedLibrary(libraryId: string): boolean {
  const row = libraryDb()
    .prepare("SELECT json_extract(settings, '$.sharedAcrossOrg') AS shared FROM libraries WHERE id = ?")
    .get(libraryId) as { shared: unknown } | undefined;
  return row?.shared === 1 || row?.shared === true || row?.shared === "true";
}

/** Marks or unmarks a library as `sharedAcrossOrg` in its settings JSON. Returns true if the library exists. */
export function setLibrarySharedAcrossOrg(libraryId: string, shared: boolean): boolean {
  const res = shared
    ? libraryDb()
        .prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.sharedAcrossOrg', json('true')) WHERE id = ?")
        .run(libraryId)
    : libraryDb()
        .prepare("UPDATE libraries SET settings = json_remove(COALESCE(settings, '{}'), '$.sharedAcrossOrg') WHERE id = ?")
        .run(libraryId);
  return Number(res.changes) > 0;
}

/**
 * Whether `user` may reference clips/assets from `libraryId` while working in `targetWorkspaceId`:
 * - If `libraryId` is `sharedAcrossOrg: true`: allowed for the library's owner and any member of the owner's org/teams,
 *   from ANY client workspace (outsiders remain blocked).
 * - If `libraryId` is private (not `sharedAcrossOrg`): allowed only if `user` owns or has access to it AND (when
 *   `targetWorkspaceId` is specified) the library belongs to `targetWorkspaceId` (Client B's private library is blocked
 *   from Client A even if the same agency/user has access to both).
 */
export function canReferenceLibraryFromWorkspace(
  user: Pick<SessionUser, "username" | "role" | "off"> | string,
  libraryId: string,
  targetWorkspaceId?: string | null,
): boolean {
  const username = typeof user === "string" ? user : user.username;
  if (!username) return false;
  const account = typeof user === "string" ? findUser(username) : user;
  if (account && !mayUse(account as SessionUser, "media")) return false;
  const row = libraryDb()
    .prepare("SELECT workspace_id, settings FROM libraries WHERE id = ?")
    .get(libraryId) as { workspace_id: string; settings: string | null } | undefined;
  if (!row) return false;
  let settings: { projectId?: string; sharedAcrossOrg?: boolean } = {};
  try {
    if (row.settings) settings = JSON.parse(row.settings) as { projectId?: string; sharedAcrossOrg?: boolean };
  } catch {
    /* ignore malformed settings */
  }
  const libOwner = accountOf(row.workspace_id) ?? row.workspace_id;
  const owned = row.workspace_id === homeOf(username);

  if (settings.sharedAcrossOrg === true) {
    if (owned) return true;
    return workspacesOf(username).some(
      (w) => w.id === row.workspace_id || w.members.some((m) => m.username === libOwner && m.role === "owner"),
    );
  }

  const libProject = typeof settings.projectId === "string" && settings.projectId ? settings.projectId : undefined;
  // Cross-client private library block: if a target workspace is specified and this private library is tagged for a
  // different workspace, refuse immediately.
  if (targetWorkspaceId && libProject && libProject !== targetWorkspaceId) return false;

  if (owned) return true;
  if (!libProject) return false;

  // Non-owner: must have explicit team/workspace access to this private library's workspace
  for (const w of workspacesOf(username)) {
    const sameOrg = w.id === row.workspace_id || w.members.some((m) => m.username === libOwner && m.role === "owner");
    if (!sameOrg) continue;
    const m = memberIn(w, username);
    if (!m) continue;
    if (m.workspaces?.includes(libProject) || !!m.workspaceRoles?.[libProject]) return true;
  }
  return false;
}

/**
 * The workspace's own local library (`projectId`, else the one this request works in), made silently the first time
 * something needs one (Finals, the Home readiness, the Media Library): "Library". Its id, or null when the account may
 * not use the Media Library.
 */
export async function ensureLibrary(username: string, projectId?: string): Promise<string | null> {
  const account = findUser(username);
  if (account && !mayUse(account, "media")) return null;
  const given = await givenIn(username, projectId);
  if (given) return ensureLibrary(given.owner, given.id);
  const { keep, id: ws } = await scopeOf(username, projectId);
  // nothing is awaited between the look and the insert: two pages asking at once never make two
  const found = librariesIn(username, keep, ws)[0];
  if (found) return found.id;
  const id = `lib_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  libraryDb()
    .prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, 'Library', 'local', ?, ?)")
    .run(id, homeOf(username), newLibrarySettings(keep && ws ? { projectId: ws } : {}), Date.now());
  return id;
}

/**
 * "owner" when the library is the account's own (homeOf), else null: a library of another account, or one that does
 * not exist, so callers answer 404, never 403. An account with the Media Library switched off is null too: the
 * Workshop, exports and plug-ins read the library through here, outside the /api/library tool gate (boot.ts).
 */
export function libraryRole(username: string, libraryId: string): "owner" | null {
  const account = findUser(username);
  if (account && !mayUse(account, "media")) return null;
  const row = libraryDb().prepare("SELECT workspace_id FROM libraries WHERE id = ?").get(libraryId) as
    | { workspace_id: string }
    | undefined;
  return row && row.workspace_id === homeOf(username) ? "owner" : null;
}

/**
 * Whether the account may add footage to the library: its own, or the owner's in a workspace the owner gave it with
 * editor/admin/owner role and Media Library writable.
 */
export async function mayAdd(user: SessionUser, libraryId: string): Promise<boolean> {
  const as = await addRole(user.username, libraryId, user);
  return as === "owner" || as === "member";
}

/**
 * How the account may add to the library, the one check every add asks (an upload, Send to Finals, a Review video's
 * copy, a sound effect, a Finals folder): "owner" (its own), "member" (granted workspace with editor/admin role and
 * Media Library writable), "read" (granted, read-only or viewer/reviewer role), else null.
 */
export async function addRole(username: string, libraryId: string, user?: Pick<SessionUser, "role" | "off" | "read">): Promise<"owner" | "member" | "read" | null> {
  if (libraryRole(username, libraryId)) return "owner";
  const who = user ?? findUser(username);
  if (!who) return null;
  const projectId = await givenLibraryProject(username, libraryId);
  if (!projectId) return null;
  const wsPerms = workspacePermissionsOf(username, projectId);
  return mayChange(who, "media", wsPerms) ? "member" : "read";
}

/** Why a member on Read only for the Media Library (Settings → Team → Access) adds nothing to the workspace's library. */
export const READ_ONLY = "The Media Library is Read only for you in this workspace";

/**
 * The workspace this request names (the app's X-CT-Workspace, or a chat's own, which wins: workspaceScope), checked:
 * undefined when it names none (an older app or phone, which goes on as before), null when it names one this account
 * can't see. That one is refused, never answered for another workspace.
 */
export async function askedWorkspace(user: SessionUser): Promise<string | null | undefined> {
  const asked = workspaceScope.getStore()?.id;
  if (!asked) return undefined;
  return (await currentWorkspaceId(user)) === asked ? asked : null;
}

/**
 * Whether this request may add footage to the library as far as workspaces go (owner, 2026-11-16: "Each workspace is its
 * own client"): a request that names a workspace adds only to that workspace's libraries, one that names none as before.
 * Who may add at all stays with mayAdd.
 */
export async function inAskedWorkspace(user: SessionUser, libraryId: string): Promise<boolean> {
  const asked = await askedWorkspace(user);
  if (asked === undefined) return true;
  return asked !== null && (await librariesHere(user.username)).some((l) => l.id === libraryId);
}

/**
 * Whether the account may change this version/asset of the library:
 * - Library owner (`libraryRole` === "owner"), OR
 * - Workspace `editor` / `admin` / `owner` on their assigned client Media Library (when Media Library is writable in that
 *   workspace — viewers and reviewers are refused),
 * subject to source policies (`canSee`).
 */
export async function mayWrite(username: string, libraryId: string, assetId: string, versionId: string): Promise<boolean> {
  const role = libraryRole(username, libraryId);
  if (role) return canSee({ username, role }, assetRef(libraryId, assetId, versionId));
  const projectId = await givenLibraryProject(username, libraryId);
  if (!projectId) return false;
  const wsPerms = workspacePermissionsOf(username, projectId);
  if (!wsPerms) return false;
  const who = findUser(username);
  if (!who || !mayChange(who, "media", wsPerms)) return false;
  return canSee({ username, role: "member", given: true }, assetRef(libraryId, assetId, versionId));
}

/**
 * A version's original as a local file, for an account that may read its library (owner, granted workspace member, or
 * org-shared library member), while the asset is out of the trash. Null otherwise.
 */
export async function versionSource(username: string, versionId: string): Promise<string | null> {
  const v = libraryDb()
    .prepare("SELECT a.id AS asset_id, a.library_id, v.source_key FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL")
    .get(versionId) as { asset_id: string; library_id: string; source_key: string } | undefined;
  if (!v) return null;
  const role = libraryRole(username, v.library_id);
  const viewer = role
    ? { username, role }
    : (await givenLibrary(username, v.library_id)) || (isOrgSharedLibrary(v.library_id) && canReferenceLibraryFromWorkspace(username, v.library_id))
      ? { username, role: "member" as const, given: true as const }
      : null;
  if (!viewer || !(await canSee(viewer, assetRef(v.library_id, v.asset_id, versionId)))) return null;
  return blobs.localCopy(v.source_key).catch(() => null);
}

/**
 * Library clips a chat message names (dragged in from the Media Library), by version id: each one's asset, version and
 * title, while it is in one of the libraries of the workspace this request works in (librariesHere), out of the trash and
 * one the account may see. Null when any is not: a clip from another workspace never reaches the chat's tools.
 */
export async function clipsHere(username: string, versionIds: string[]): Promise<Array<{ id: string; versionId: string; title: string }> | null> {
  const here = new Set((await librariesHere(username)).map((l) => l.id));
  const out: Array<{ id: string; versionId: string; title: string }> = [];
  for (const versionId of versionIds) {
    const v = libraryDb()
      .prepare("SELECT a.id, a.title, a.library_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL")
      .get(versionId) as { id: string; title: string; library_id: string } | undefined;
    if (!v || !here.has(v.library_id)) return null;
    const role = libraryRole(username, v.library_id);
    const viewer = role ? { username, role } : { username, role: "member" as const, given: true as const };
    if (!(await canSee(viewer, assetRef(v.library_id, v.id, versionId)))) return null;
    out.push({ id: v.id, versionId, title: v.title });
  }
  return out;
}

/**
 * Whether a workspace's Media Library is set up (setupAt, on the library its owner keeps: the one librariesHere reads,
 * never the asker's home nor another account's). No projectId: the workspace this request works in, else the asker's
 * own first library. `owner`: the asker sets it up; a
 * member is told it isn't set up, with no button.
 */
export async function mediaReady(username: string, projectId?: string): Promise<{ ready: boolean; owner: boolean; libraryId: string | null }> {
  const cols = "SELECT id, json_extract(settings, '$.setupAt') AS setupAt FROM libraries WHERE";
  const d = libraryDb();
  type Row = { id: string; setupAt: string | null };
  if (projectId === undefined) {
    // the workspace this request works in, read as librariesHere reads it (a given one is its owner's library)
    const here = await currentWorkspaceId({ username } as SessionUser);
    if (here) return mediaReady(username, here);
    const row = d.prepare(`${cols} workspace_id = ? ORDER BY created_at, id LIMIT 1`).get(homeOf(username)) as Row | undefined;
    return settled(row, true, username, undefined);
  }
  const ws = workspaceById(projectId);
  // the owner: of the team, or of the workspace itself (a person's own workspace is in no team)
  const owner = !!ws?.members.some((m) => m.username === username && m.role === "owner") || !!(await ownedProject(projectId, { username } as SessionUser));
  // whose library it is: the owner of a workspace given to the asker, of the team, else the asker's own
  const holder = (await givenIn(username, projectId))?.owner ?? ws?.members.find((m) => m.role === "owner")?.username ?? username;
  // one of the holder's workspaces: the very library librariesIn, ensureLibrary and a folder's scan pick (one from before
  // workspaces is its first brand's), never another account's with the same projectId
  const keep = await inProjectOf({ username: holder } as SessionUser, projectId);
  const first = keep ? librariesIn(holder, keep, projectId)[0] : undefined;
  const row = first
    ? { id: first.id, setupAt: (JSON.parse(first.settings || "{}") as { setupAt?: string }).setupAt ?? null }
    : keep
      ? undefined
      : ((d.prepare(`${cols} workspace_id = ? AND json_extract(settings, '$.projectId') = ? ORDER BY created_at, id LIMIT 1`).get(homeOf(holder), projectId) as Row | undefined) ??
        // a library from before workspaces kept their own: the team's first
        (ws && (d.prepare(`${cols} workspace_id = ? AND json_extract(settings, '$.projectId') IS NULL ORDER BY created_at, id LIMIT 1`).get(homeOf(holder)) as Row | undefined)));
  return settled(row || undefined, owner, username, projectId);
}

/** A library not set up whose workspace a plug-in serves itself is set up now (setupAt written once, as the migration does). */
async function settled(row: { id: string; setupAt: string | null } | undefined, owner: boolean, username: string, projectId: string | undefined) {
  if (row?.setupAt) return { ready: true, owner, libraryId: row.id };
  if (!(await servedByPlugin(username, projectId))) return { ready: false, owner, libraryId: row?.id ?? null };
  if (row) libraryDb().prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.setupAt', ?) WHERE id = ? AND json_extract(settings, '$.setupAt') IS NULL").run(new Date().toISOString(), row.id);
  return { ready: true, owner, libraryId: row?.id ?? null };
}

/**
 * Whether a loaded plug-in serves this workspace's media itself: its uploadsTo names its own store there (a footage
 * catalog), so the core library stays empty by design and needs no setup. A plug-in that refuses the question (no
 * workspace named) does not serve it.
 */
export async function servedByPlugin(username: string, projectId?: string): Promise<boolean> {
  const ask = () => pluginUploadsTo(username);
  try {
    return !!(await (projectId ? workspaceScope.run({ id: projectId }, ask) : ask()));
  } catch {
    return false;
  }
}

/**
 * The plug-in source that is this workspace's Media Library (LibrarySource.main): only in a workspace its plug-in serves
 * itself (its uploadsTo, as servedByPlugin asks), undefined in every other one, whose Media Library is its own. With no
 * workspace named: the request's, else the person's current one. A person with no workspace, or a plug-in that fails to
 * answer, gets the server-wide answer (mainSource).
 */
export async function mainSourceFor(username: string, projectId?: string): Promise<LibrarySource | undefined> {
  const scoped = workspaceScope.getStore()?.id;
  const id = projectId ?? scoped ?? (await currentWorkspaceId({ username } as SessionUser));
  if (!id) return mainSource();
  const ask = () => pluginMainSource(username);
  try {
    return await (id === scoped ? ask() : workspaceScope.run({ id }, ask));
  } catch {
    return mainSource();
  }
}

/** The chat card's setup ask for a workspace whose Media Library is not set up (ActionNeeded), or null when it is.
 *  Quick setup makes the folders on the asker's computer seen last (online first); on a server on the person's own
 *  computer with none paired, on that computer. No computer at all: the card says so. */
export async function setupNeeded(username: string, projectId?: string): Promise<ActionNeeded | null> {
  const m = await mediaReady(username, projectId);
  if (m.ready) return null;
  // the workspace's name from wherever it is known: Settings → Team, else its Workshop project (own or given); never an
  // empty slot in the card ("the Media Library of  to be set up", 11-19)
  const name =
    projectId === undefined
      ? ""
      : workspaceById(projectId)?.name ||
        (await ownedProject(projectId, { username } as SessionUser))?.name ||
        (await allSharedProjects(username)).find((p) => p.id === projectId)?.name ||
        "";
  const libraryId = (m.owner && (m.libraryId ?? (await ensureLibrary(username, projectId)))) || m.libraryId || "";
  const d = listDevices((x) => x.owner === username).sort((a, b) => Number(isOnline(b.id)) - Number(isOnline(a.id)) || (b.lastSeen ?? 0) - (a.lastSeen ?? 0))[0];
  const device = d?.id ?? ((await import("./watch")).watchAllowed(username) ? THIS_COMPUTER : null);
  return actionCard({
    kind: "setup", workspace: projectId ?? "", workspaceName: name || LIBRARY_WORDS.thisWorkspace, owner: m.owner, href: "/library?setup=1", libraryId, device,
    ...(d ? { deviceName: d.name } : device ? { deviceName: "this computer" } : {}),
    defaults: quickSetup(libraryBase(name || "Media Library")),
  });
}
