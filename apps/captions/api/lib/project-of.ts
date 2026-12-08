import { readFile } from "node:fs/promises";
import path from "node:path";
import type { SessionUser } from "../users";
import { env } from "./env";
import { mineAccountId } from "./instagram/accounts";
import { sharedWithAll } from "./workspaces";
import type { Project } from "./workshop/types";
import { okId } from "./workshop/validate";
import { ownedProjects, sharedProjects } from "./workshop/workspace";

/**
 * All shared client/brand projects granted to `username` across EVERY team they belong to (multi-team safe).
 * Deduplicated by project id; deleted or mismatched-owner projects drop out.
 */
export async function allSharedProjects(username: string): Promise<Project[]> {
  const base = await sharedProjects(username);
  const seen = new Set(base.map((p) => p.id));
  const out = [...base];
  const projectsDir = path.join(env.dataDir, "workshop", "projects");
  for (const grant of sharedWithAll(username)) {
    for (const id of grant.ids) {
      if (seen.has(id) || !okId(id)) continue;
      try {
        const p = JSON.parse(await readFile(path.join(projectsDir, `${id}.json`), "utf-8")) as Project;
        if (p && p.owner === grant.owner) {
          seen.add(id);
          out.push(p);
        }
      } catch {
        /* project gone or unreadable */
      }
    }
  }
  return out;
}

/**
 * A person's projects, and the one each of their things is in: the project it was made in, or, for a thing with no
 * project of its own (from before it had one, or its project is gone), the user's own first brand's.
 *
 * Multi-client isolation: when an account owns NO projects of its own and belongs to MULTIPLE shared client workspaces,
 * unfiled things NEVER silently fall back to the first shared client workspace (`first = ""`).
 */
async function projectsOf(user: SessionUser): Promise<{ of: (own?: string) => string; ids: Set<string> } | null> {
  const [own, shared] = await Promise.all([ownedProjects(user.username), allSharedProjects(user.username)]);
  if (!own.length && !shared.length) return null;
  const ids = new Set([...own, ...shared].map((p) => p.id));
  let first = "";
  if (own.length) {
    // the stored accounts only (lib/instagram/accounts.ts): everything that keeps workspaces apart reaches this file
    const mine = await mineAccountId(user).catch(() => undefined);
    first = (own.find((p) => mine && p.accountId === mine) ?? [...own].sort((a, b) => a.createdAt - b.createdAt)[0])!.id;
  } else if (shared.length === 1) {
    first = shared[0]!.id;
  }
  // When own.length === 0 && shared.length > 1, first stays "" so unfiled items never silently fall back to Client A.
  return { of: (ownId) => (ownId && ids.has(ownId) ? ownId : first), ids };
}

/** The project each of the person's things is in, by the thing's own `projectId` (above); null with no project. */
export async function projectOf(user: SessionUser): Promise<((own?: string) => string) | null> {
  return (await projectsOf(user))?.of ?? null;
}

/**
 * Which of the person's things are in one of their projects, for a list asked for that project (a video edit, say).
 * null: no project of theirs by that id, so the whole list.
 */
export async function inProjectOf(user: SessionUser, projectId: string | undefined): Promise<((own?: string) => boolean) | null> {
  if (!projectId) return null;
  const p = await projectsOf(user);
  if (!p?.ids.has(projectId)) return null;
  return (own) => p.of(own) === projectId;
}

/**
 * Preloaded shared-workspace grants for a user, avoiding repeated disk reads when checking many items in a list.
 * Equivalent to calling `sharedTo` / `projectOf` per item, loaded fresh once per request.
 */
export interface SharedWorkspaceAccess {
  /** Whether a thing of `owner`'s (by its own `projectId`) is in one of the workspaces granted to this user. */
  has(owner: string, projectId?: string): boolean;
  /** Cached `projectOf` resolver for `owner` (loads on demand for owners not in shared grants, e.g. the caller). */
  projectOf(owner: string): Promise<((own?: string) => string) | null>;
}

/** Loads all workspaces granted to `username` once and preloads each granting owner's project map. */
export async function loadSharedWorkspaceAccess(username: string): Promise<SharedWorkspaceAccess> {
  const shared = await allSharedProjects(username);
  const grantedByOwner = new Map<string, Set<string>>();
  for (const p of shared) {
    let ids = grantedByOwner.get(p.owner);
    if (!ids) {
      ids = new Set();
      grantedByOwner.set(p.owner, ids);
    }
    ids.add(p.id);
  }
  const ownerProjects = new Map<string, Awaited<ReturnType<typeof projectsOf>>>();
  await Promise.all(
    [...grantedByOwner.keys()].map(async (owner) => {
      ownerProjects.set(owner, await projectsOf({ username: owner } as SessionUser));
    }),
  );
  return {
    has(owner: string, projectId?: string): boolean {
      const granted = grantedByOwner.get(owner);
      if (!granted || granted.size === 0) return false;
      const p = ownerProjects.get(owner);
      if (!p) return false;
      const resolved = p.of(projectId);
      return !!resolved && p.ids.has(resolved) && granted.has(resolved);
    },
    async projectOf(owner: string): Promise<((own?: string) => string) | null> {
      if (!ownerProjects.has(owner)) {
        ownerProjects.set(owner, await projectsOf({ username: owner } as SessionUser));
      }
      return ownerProjects.get(owner)?.of ?? null;
    },
  };
}

/**
 * Whether a thing of `owner`'s (by its own `projectId`) is in one of the workspaces any team owner gave this account
 * (Settings → Team → Access). Read fresh across all teams, so taking a workspace away holds at once.
 */
export async function sharedTo(user: SessionUser, owner: string, projectId?: string): Promise<boolean> {
  for (const p of await allSharedProjects(user.username)) {
    if (p.owner === owner && (await inProjectOf({ username: owner } as SessionUser, p.id))?.(projectId)) return true;
  }
  return false;
}
