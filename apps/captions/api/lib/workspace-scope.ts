import type { MiddlewareHandler } from "hono";
import type { SessionUser } from "../users";
import { allSharedProjects, inProjectOf } from "./project-of";
import { workspacesOf } from "./workspaces";
import { getWorkspace, matchesOwnedProject, ownedProjects, workspaceScope } from "./workshop/workspace";

export { workspaceScope };

/**
 * Each workspace is kept apart, every tool alike. The app sends the workspace its window is in with every request
 * (X-CT-Workspace, src/lib/sync.ts), and this runs the request inside it: getWorkspace(), resolveProjectId() and
 * currentProject() answer that workspace for everything the request does. A chat's own workspace (set by mcp.ts for its
 * tools) wins over the header. A request without the header (a phone, an API key, a <video src>) gets the stored one.
 */
export const WORKSPACE_HEADER = "x-ct-workspace";

export const inRequestWorkspace: MiddlewareHandler = (c, next) => {
  const id = c.req.header(WORKSPACE_HEADER);
  if (!id || workspaceScope.getStore() !== undefined) return next();
  return workspaceScope.run({ id }, next);
};

/** Checks whether `id` is a valid workspace (owned project, shared project across any team, or team workspace) for `user`. */
async function canAccessWorkspace(user: SessionUser, id: string): Promise<boolean> {
  if (await matchesOwnedProject(id, user)) return true;
  const [own, shared] = await Promise.all([ownedProjects(user.username), allSharedProjects(user.username)]);
  if (own.some((p) => p.id === id) || shared.some((p) => p.id === id)) return true;
  return workspacesOf(user.username).some((w) => w.id === id);
}

/**
 * Explicitly named workspace (`asked` or X-CT-Workspace / workspaceScope), verified against the user's owned &
 * multi-team shared workspaces. Returns undefined when no explicit workspace was supplied or it is unauthorized
 * (never silently guesses a shared client workspace).
 */
export async function explicitWorkspaceId(user: SessionUser, asked?: string): Promise<string | undefined> {
  const id = asked ?? workspaceScope.getStore()?.id;
  if (!id) return undefined;
  return (await canAccessWorkspace(user, id)) ? id : undefined;
}

/** The workspace this request works in; undefined for a person with no workspace. Honors explicit X-CT-Workspace across all teams. */
export const currentWorkspaceId = async (user: SessionUser): Promise<string | undefined> => {
  const scoped = workspaceScope.getStore()?.id;
  if (scoped && (await canAccessWorkspace(user, scoped))) return scoped;
  return (await getWorkspace(user)).currentProjectId ?? undefined;
};

/**
 * The workspace a list answers for when its caller names none: the one this request works in (the app's header, a
 * chat's tools), so no list answers every workspace's by default. A caller with neither (a phone, an API key) has no
 * workspace to answer for and gets them all, as before.
 */
export const listWorkspaceId = async (user: SessionUser, asked?: string): Promise<string | undefined> =>
  asked ?? (workspaceScope.getStore() ? await currentWorkspaceId(user) : undefined);

/**
 * Which of the person's things are in the workspace this request works in, by the thing's own `projectId`: one made
 * before it had one belongs to the first brand (project-of.ts). null when nothing is kept apart (no workspace yet).
 * A view filter inside one account: a thing opened by its id still opens.
 */
export async function inCurrentWorkspace(user: SessionUser): Promise<((own?: string) => boolean) | null> {
  return inProjectOf(user, await currentWorkspaceId(user));
}
