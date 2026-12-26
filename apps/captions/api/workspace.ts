import { Hono, type Context } from "hono";
import type { AuthVars } from "./auth";
import { isPluginGateId, isRetiredAppId, isTool, type PluginGateId, type Tool } from "../contracts/tools";
import { INVITE_DAYS, type Member, type MemberView, type WorkspaceView } from "../contracts/workspaces";
import { pluginDefaultOff } from "./lib/plugin";
import {
  canManage,
  createInvite,
  invitesOf,
  memberIn,
  memberRbacRole,
  removeMember,
  renameWorkspace,
  revokeInvite,
  updateInvite,
  setSignInWith,
  setTeamAi,
  teamSpentThisMonth,
  spentThisMonth,
  updateMember,
  workspaceOf,
  workspacesOf,
  type WorkspaceAccessGrant,
  type WorkspaceMember,
  type WorkspaceRbacRole,
} from "./lib/workspaces";
import { findUser, isWorkspaceRbacRole, type SessionUser, type UserRecord } from "./users";
import { EMAIL_RE, mailOn, sendMail } from "./lib/mail";
import { originOf } from "./sign-in";
import { inviteTarget, ownedProjects } from "./lib/workshop/workspace";
import { WORKSPACE_HEADER } from "./lib/workspace-scope";

/** The ids in a request's `workspaces` that are the owner's own workspaces (brands), optionally limited to an admin's allowed set. */
async function brandsFrom(asked: unknown, owner: string, allowed?: Set<string>): Promise<string[] | undefined> {
  if (!Array.isArray(asked)) return undefined;
  const mine = new Set((await ownedProjects(owner)).map((p) => p.id));
  return [
    ...new Set(
      asked.filter((id): id is string => typeof id === "string" && mine.has(id) && (!allowed || allowed.has(id))),
    ),
  ];
}

/** Filters a request's `workspaceRoles` to brands owned by `owner`, preventing non-owner admins from granting admin/owner or unowned brands. */
async function brandRolesFrom(
  asked: unknown,
  owner: string,
  by: WorkspaceRbacRole = "owner",
  allowed?: Set<string>,
): Promise<Record<string, WorkspaceAccessGrant> | undefined> {
  if (asked === undefined) return undefined;
  if (!asked || typeof asked !== "object" || Array.isArray(asked)) throw new Error("workspaceRoles must be an object");
  const mine = new Set((await ownedProjects(owner)).map((p) => p.id));
  const out: Record<string, WorkspaceAccessGrant> = {};
  for (const [id, v] of Object.entries(asked as Record<string, unknown>)) {
    if (!mine.has(id)) continue;
    if (allowed && !allowed.has(id)) continue;
    if (typeof v === "string") {
      if (!isWorkspaceRbacRole(v) || v === "owner") throw new Error("Invalid workspace role");
      if (by !== "owner" && v === "admin") throw new Error("Only the owner can assign admin role");
      out[id] = { role: v };
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      const g = v as { role?: unknown; off?: unknown; read?: unknown };
      if (!isWorkspaceRbacRole(g.role) || g.role === "owner") throw new Error("Invalid workspace role");
      if (by !== "owner" && g.role === "admin") throw new Error("Only the owner can assign admin role");
      out[id] = {
        role: g.role,
        ...(Array.isArray(g.off) ? { off: g.off.filter((t): t is Tool | PluginGateId => typeof t === "string" && (isTool(t) || isPluginGateId(t))) } : {}),
        ...(Array.isArray(g.read) ? { read: g.read.filter(isTool) } : {}),
      };
    } else {
      throw new Error("Invalid workspace role grant");
    }
  }
  return out;
}

/**
 * Settings → Team (contracts/workspaces.ts): the team, its members, invite links and each member's AI. The owner
 * (and workspace admins) manages; a member sees who is in it and their own AI. boot.ts mounts it at /api/workspace,
 * in hosted mode only.
 */
export const workspaceApp = new Hono<{ Variables: AuthVars }>();

/**
 * One member as a view. The name is read from the member's account (its display name, read-only: nothing is stored
 * here). Per-workspace `off` and `read` live on the workspace membership (falling back to legacy account fields when unset).
 * Someone who may not manage sees the name and the role, not spend, activity or ticks.
 */
export function memberView(
  m: Member | WorkspaceMember,
  acct: Pick<UserRecord, "displayName" | "usage" | "off" | "read"> | null,
  full: boolean,
  spentUsd: number,
): MemberView {
  const wm = m as WorkspaceMember;
  const name = acct?.displayName || undefined;
  return full
    ? {
        ...m,
        name,
        spentUsd,
        lastActiveAt: acct?.usage.lastActiveAt ?? 0,
        off: wm.off ?? acct?.off ?? [],
        read: wm.read ?? acct?.read ?? [],
      }
    : { username: m.username, name, role: m.role, ai: "own", budgetUsd: 0, joinedAt: m.joinedAt, spentUsd: 0, lastActiveAt: 0, off: [], read: [] };
}

function requestedTeamId(c: Context<{ Variables: AuthVars }>): string | undefined {
  return c.req.query("workspaceId") || c.req.header(WORKSPACE_HEADER) || undefined;
}

function resolveTeam(username: string, requested?: string) {
  return (requested ? workspaceOf(username, requested) : null) ?? workspaceOf(username);
}

async function viewFor(u: SessionUser, teamId?: string): Promise<WorkspaceView | null> {
  const w = resolveTeam(u.username, teamId);
  const me = w && memberIn(w, u.username);
  if (!w || !me) return null;
  const manager = canManage(memberRbacRole(me));
  const ownerName = w.members.find((x) => x.role === "owner")?.username ?? u.username;
  const members: MemberView[] = w.members.map((m) => {
    const full = manager || m.username === u.username;
    return memberView(m, findUser(m.username), full, full ? spentThisMonth(m.username) : 0);
  });
  return {
    workspace: { id: w.id, name: w.name, plan: w.plan, comped: w.comped, createdAt: w.createdAt, signInWith: w.signInWith, budgetUsd: w.budgetUsd, aiTools: w.aiTools },
    ...(manager ? { spentUsd: teamSpentThisMonth(w) } : {}),
    me: me.role,
    members,
    invites: manager ? invitesOf(w) : [],
    seats: w.members.filter((m) => m.role !== "owner").length,
    ...(manager ? { mail: mailOn(), brands: (await ownedProjects(ownerName)).map((p) => ({ id: p.id, name: p.name })) } : {}),
  };
}

/** The asker's workspace and effective RBAC role, when they may manage it (owner or admin); else the error response. */
function managed(c: Context<{ Variables: AuthVars }>) {
  const u = c.get("user");
  const teamId = requestedTeamId(c);
  const w = resolveTeam(u.username, teamId);
  const me = w && memberIn(w, u.username);
  if (!w || !me) return { error: c.json({ error: "No team" }, 404) };
  const role = memberRbacRole(me);
  if (!canManage(role)) return { error: c.json({ error: "Only the owner manages the team" }, 403) };
  const ownerUsername = w.members.find((x) => x.role === "owner")?.username ?? u.username;
  return { w, me, role, ownerUsername, u };
}

const bad = (c: Context, e: unknown) => c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
const body = async (c: Context): Promise<Record<string, unknown>> => {
  const b = await c.req.json().catch(() => null);
  return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
};

workspaceApp.get("/", async (c) => c.json(await viewFor(c.get("user"), requestedTeamId(c))));

/** All team workspaces this account owns or belongs to (multi-team support). */
workspaceApp.get("/all", (c) => {
  const u = c.get("user");
  return c.json(
    workspacesOf(u.username).map((w) => {
      const me = memberIn(w, u.username);
      return {
        id: w.id,
        name: w.name,
        plan: w.plan,
        role: me ? memberRbacRole(me) : "viewer",
        legacyRole: me?.role ?? "member",
        workspaces: me?.workspaces ?? [],
        ...(me?.workspaceRoles ? { workspaceRoles: me.workspaceRoles } : {}),
      };
    }),
  );
});

/** Brand ids a non-owner admin is restricted to managing, or undefined when unrestricted (owner or unscoped admin). */
function allowedBrandsFor(me: WorkspaceMember, role: WorkspaceRbacRole): Set<string> | undefined {
  if (role === "owner") return undefined;
  const scoped = [...(me.workspaces ?? []), ...Object.keys(me.workspaceRoles ?? {})];
  return scoped.length ? new Set(scoped) : undefined;
}

workspaceApp.patch("/", async (c) => {
  const m = managed(c);
  if (m.error) return m.error;
  if (m.role !== "owner") return c.json({ error: "Only the owner manages team settings" }, 403);
  const b = await body(c);
  try {
    if (typeof b.name === "string") renameWorkspace(m.w, b.name);
    if (Array.isArray(b.signInWith)) setSignInWith(m.w, m.ownerUsername, b.signInWith);
    if ("budgetUsd" in b || "aiTools" in b) setTeamAi(m.w, { budgetUsd: b.budgetUsd, aiTools: b.aiTools });
  } catch (e) {
    return bad(c, e);
  }
  return c.json(await viewFor(m.u, m.w.id));
});

workspaceApp.post("/invites", async (c) => {
  const m = managed(c);
  if (m.error) return m.error;
  const b = await body(c);
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  if (email && !EMAIL_RE.test(email)) return c.json({ error: "Enter a valid email address." }, 400);
  if (email && !mailOn()) return c.json({ error: "Email is not set up on this server" }, 400);
  const allowedBrands = allowedBrandsFor(m.me, m.role);
  let made: ReturnType<typeof createInvite>;
  try {
    made = createInvite(
      m.w,
      { username: m.u.username, role: m.role },
      {
        ...b,
        email: email || undefined,
        workspaces: await brandsFrom(b.workspaces, m.ownerUsername, allowedBrands),
        ...(b.rbacRole !== undefined ? { rbacRole: b.rbacRole as WorkspaceRbacRole } : {}),
        ...(b.workspaceRoles !== undefined ? { workspaceRoles: await brandRolesFrom(b.workspaceRoles, m.ownerUsername, m.role, allowedBrands) } : {}),
      },
    );
  } catch (e) {
    return bad(c, e);
  }
  if (email) {
    const from = findUser(m.u.username)?.displayName || m.u.username;
    const link = `${originOf(c)}/join/${made.token}`;
    const server = new URL(originOf(c)).host;
    const what = await inviteTarget(m.ownerUsername, made.invite.workspaces, server);
    const where = what === server ? server : `${what} on ${server}`;
    try {
      await sendMail(
        email,
        `${from} invited you to ${what} on Creator Toolset`,
        `${from} invited you to work in ${where}.\n\n` +
          `Your invite (it works for ${INVITE_DAYS} days):\n${link}\n\n` +
          `New to Creator Toolset?\n` +
          `1. Download the app: https://creatortoolset.com/download\n` +
          `2. Open the invite link above and choose Open in the app, or paste the link into the app's Add server.\n` +
          `The app then adds ${server} and opens ${what === server ? "it" : what} for you: there is nothing else to set up.\n\n` +
          `Rather use a browser? Open the invite link and join there.\n`,
      );
    } catch (e) {
      revokeInvite(m.w, made.invite.id); // not sent: no link left behind that nobody has
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
    }
  }
  return c.json(made);
});

/** The apps a request's `off` asks for. A plug-in's default-off gates only a platform admin switches: anyone else's request leaves them as `had`. */
function offFrom(asked: unknown[], had: (Tool | PluginGateId)[], admin: boolean): (Tool | PluginGateId)[] {
  const want = asked.filter((t): t is Tool | PluginGateId => typeof t === "string" && (isTool(t) || isPluginGateId(t)));
  const guarded = pluginDefaultOff();
  // a retired app id (not in the request, not an app any more) keeps its entry too
  const keep = (t: Tool | PluginGateId) => (isRetiredAppId(t) || (guarded.includes(t) && !admin) ? had.includes(t) : want.includes(t));
  return [...new Set([...want, ...had])].filter(keep);
}

const INVITE_CLOSED = "This invite is no longer open. If the person joined, change their access under Members.";

workspaceApp.patch("/invites/:id", async (c) => {
  const m = managed(c);
  if (m.error) return m.error;
  const b = await body(c);
  const invite = invitesOf(m.w).find((i) => i.id === c.req.param("id"));
  if (!invite) return c.json({ error: INVITE_CLOSED }, 404);
  if (b.scripts !== undefined && typeof b.scripts !== "boolean") return c.json({ error: "Scripts is on or off" }, 400);
  const allowedBrands = allowedBrandsFor(m.me, m.role);
  try {
    const saved = updateInvite(
      m.w,
      invite.id,
      {
        ...(Array.isArray(b.off) ? { off: offFrom(b.off, invite.off ?? [], m.u.role === "admin") } : {}),
        ...(Array.isArray(b.read) ? { read: (b.read as unknown[]).filter(isTool) } : {}),
        ...(typeof b.scripts === "boolean" ? { scripts: b.scripts } : {}),
        ...(b.rbacRole !== undefined ? { rbacRole: b.rbacRole as WorkspaceRbacRole } : {}),
        ...(b.workspaceRoles !== undefined ? { workspaceRoles: await brandRolesFrom(b.workspaceRoles, m.ownerUsername, m.role, allowedBrands) } : {}),
        workspaces: await brandsFrom(b.workspaces, m.ownerUsername, allowedBrands),
      },
      m.role,
    );
    if (!saved) return c.json({ error: INVITE_CLOSED }, 409);
  } catch (e) {
    return bad(c, e);
  }
  return c.json(await viewFor(m.u, m.w.id));
});

workspaceApp.delete("/invites/:id", (c) => {
  const m = managed(c);
  if (m.error) return m.error;
  return revokeInvite(m.w, c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: INVITE_CLOSED }, 404);
});

workspaceApp.patch("/members/:username", async (c) => {
  const m = managed(c);
  if (m.error) return m.error;
  const name = c.req.param("username");
  const existing = memberIn(m.w, name);
  if (m.role !== "owner") {
    if (name === m.u.username) return c.json({ error: "Admins cannot modify their own membership" }, 403);
    if (existing && (existing.role === "owner" || memberRbacRole(existing) === "admin")) {
      return c.json({ error: "Only the owner changes owners or admins" }, 403);
    }
  }
  const b = await body(c);
  const allowedBrands = allowedBrandsFor(m.me, m.role);
  try {
    const acct = findUser(name);
    const hadOff = existing?.off ?? acct?.off ?? [];
    updateMember(
      m.w,
      name,
      m.role,
      {
        ai: b.ai,
        budgetUsd: b.budgetUsd,
        scripts: b.scripts,
        rbacRole: b.rbacRole,
        ...(b.workspaceRoles !== undefined ? { workspaceRoles: await brandRolesFrom(b.workspaceRoles, m.ownerUsername, m.role, allowedBrands) } : {}),
        workspaces: await brandsFrom(b.workspaces, m.ownerUsername, allowedBrands),
        ...(Array.isArray(b.off) ? { off: offFrom(b.off, hadOff, m.u.role === "admin") } : {}),
        ...(Array.isArray(b.read) ? { read: (b.read as unknown[]).filter(isTool) } : {}),
      },
      m.u.username,
    );
  } catch (e) {
    return bad(c, e);
  }
  return c.json(await viewFor(m.u, m.w.id));
});

workspaceApp.delete("/members/:username", async (c) => {
  const m = managed(c);
  if (m.error) return m.error;
  const name = c.req.param("username");
  if (m.role !== "owner") {
    if (name === m.u.username) return c.json({ error: "Admins cannot remove themselves" }, 403);
    const existing = memberIn(m.w, name);
    if (existing && (existing.role === "owner" || memberRbacRole(existing) === "admin")) {
      return c.json({ error: "Only the owner removes owners or admins" }, 403);
    }
  }
  try {
    removeMember(m.w, name, m.role, m.u.username);
  } catch (e) {
    return bad(c, e);
  }
  return c.json(await viewFor(m.u, m.w.id));
});
