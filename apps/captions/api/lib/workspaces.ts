import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { env } from "./env";
import { INVITE_DAYS, TEAM_AI_TOOLS, type AiRoute, type Invite, type InviteInput, type Member, type Workspace, type WorkspaceRole } from "../../contracts/workspaces";
import {
  SIGNIN_NAME,
  WORKSPACE_RBAC_ROLES,
  findUser,
  isWorkspaceRbacRole,
  listUsers,
  type SignInProvider,
  type WorkspacePermissions,
  type WorkspaceRbacRole,
} from "../users";
import { pluginDefaultOff } from "./plugin";
import { registerTeamsLookup } from "./sync";
import type { PluginGateId, Tool } from "../../contracts/tools";
import { isPluginGateId, isRetiredAppId, isTool } from "../../contracts/tools";
import type { JobId } from "../../contracts/providers";

export { WORKSPACE_RBAC_ROLES, isWorkspaceRbacRole, type WorkspacePermissions, type WorkspaceRbacRole };

/**
 * Teams & multi-workspace RBAC (contracts/workspaces.ts).
 * $DATA_DIR/workspaces.json {
 *   workspaces,
 *   invites (token sha256),
 *   spend { "<user>": { "<YYYY-MM>": usd } },
 *   workspaceSpend { "<workspaceId>": { "<YYYY-MM>": { "<user>": usd } } }
 * }.
 *
 * First load on a server that has accounts but no file: a team of one, the first admin (ADMIN_USERNAME first) its
 * owner. Other accounts join by invite, never by an update. Comped: it is the server owner's own team.
 *
 * Decision: owning a team grants nothing on the platform. The platform role (users.ts) alone decides admin routes,
 * the server's keys, and who may use the server's providers; canManage() here is the workspace role only.
 * Per-workspace roles (owner | admin | editor | reviewer | viewer) and per-workspace off/read tool permissions live
 * on the workspace membership — never mutating global users.json on invite or member update.
 */

const FILE = () => path.join(env.dataDir, "workspaces.json");
const DAY = 86_400_000;
const PROJECT_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export type AnyWorkspaceRole = WorkspaceRole | WorkspaceRbacRole;

export interface WorkspaceAccessGrant {
  role: WorkspaceRbacRole;
  off?: (Tool | PluginGateId)[];
  read?: Tool[];
}

export interface WorkspaceMember extends Member {
  /** Fine-grained role for this team/workspace (`owner | admin | editor | reviewer | viewer`). */
  rbacRole?: WorkspaceRbacRole;
  /** Per-client-workspace (brand/projectId) role & tool overrides. */
  workspaceRoles?: Record<string, WorkspaceAccessGrant>;
  /** Workspace-scoped disabled tools/plugin gates (stored on membership, never mutating global users.json). */
  off?: (Tool | PluginGateId)[];
  /** Workspace-scoped read-only tools (stored on membership, never mutating global users.json). */
  read?: Tool[];
}

interface StoredInvite extends Invite {
  tokenHash: string;
  /** when somebody joined with it: kept (as an expired one is), so the link can say it was used */
  usedAt?: number;
  rbacRole?: WorkspaceRbacRole;
  workspaceRoles?: Record<string, WorkspaceAccessGrant>;
}

interface Store {
  workspaces: Workspace[];
  invites: StoredInvite[];
  spend: Record<string, Record<string, number>>;
  workspaceSpend?: Record<string, Record<string, Record<string, number>>>;
}

const ROLE_RANK: Record<WorkspaceRbacRole, number> = {
  viewer: 0,
  reviewer: 1,
  editor: 2,
  admin: 3,
  owner: 4,
};

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const month = (t = Date.now()) => new Date(t).toISOString().slice(0, 7);

const cleanOff = (list: unknown[]): (Tool | PluginGateId)[] =>
  [...new Set(list.filter((t): t is Tool | PluginGateId => typeof t === "string" && (isTool(t) || isPluginGateId(t) || isRetiredAppId(t))))];
const cleanRead = (list: unknown[]): Tool[] => [...new Set(list.filter(isTool))];

function migrate(): Store {
  const accounts = listUsers();
  const admins = accounts.filter((u) => u.role === "admin");
  if (!admins.length) return { workspaces: [], invites: [], spend: {}, workspaceSpend: {} };
  const owner = admins.find((u) => u.username === env.adminUsername) ?? admins[0]!;
  const now = Date.now();
  const member = (username: string, role: WorkspaceRole): WorkspaceMember => ({
    username,
    role,
    ...(role === "owner" ? { rbacRole: "owner" } : {}),
    ai: "own",
    budgetUsd: 0,
    joinedAt: now,
  });
  return {
    workspaces: [
      {
        id: randomUUID(),
        name: "Team",
        plan: "team",
        comped: true,
        createdAt: now,
        members: [member(owner.username, "owner")],
      },
    ],
    invites: [],
    spend: {},
    workspaceSpend: {},
  };
}

/** Set when the file didn't parse: every call refuses until the file is put back and the server restarted. */
let broken: string | null = null;

function load(): Store {
  let raw: string;
  try {
    raw = readFileSync(FILE(), "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    const s = migrate();
    if (s.workspaces.length) persist(s);
    return s;
  }
  try {
    const s = JSON.parse(raw) as Partial<Store>;
    return {
      workspaces: s.workspaces ?? [],
      invites: s.invites ?? [],
      spend: s.spend ?? {},
      workspaceSpend: s.workspaceSpend ?? {},
    };
  } catch {
    // never migrate over a file we can't read: keep a copy beside it and refuse
    const copy = `${FILE()}.corrupt-${Date.now()}`;
    renameSync(FILE(), copy);
    broken = `workspaces.json didn't parse and was kept as ${path.basename(copy)}: put it back and restart the server`;
    throw new Error(broken);
  }
}

let writeChain: Promise<void> = Promise.resolve();
/** Wait for queued saves before tearing down the workspace directory. */
export const pendingWorkspaceWrites = () => writeChain;

function persist(s: Store = store()): void {
  const json = JSON.stringify(s, null, 2);
  writeChain = writeChain.then(async () => {
    try {
      await mkdir(env.dataDir, { recursive: true });
      const tmp = `${FILE()}.tmp-${process.pid}`;
      await writeFile(tmp, json);
      await rename(tmp, FILE());
    } catch (e) {
      console.error("[workspaces] failed to persist workspaces.json:", e);
    }
  });
}

// loaded on first use: users.json must be read first (the migration reads it)
let cache: Store | null = null;
const store = (): Store => {
  if (broken) throw new Error(broken);
  return (cache ??= load());
};

/** Reads the owner field of a Workshop project file synchronously (used for solo/owner RBAC checks). */
function projectFileOwner(projectId: string): string | null {
  if (!PROJECT_ID_RE.test(projectId)) return null;
  try {
    const p = JSON.parse(readFileSync(path.join(env.dataDir, "workshop", "projects", `${projectId}.json`), "utf-8")) as { owner?: unknown };
    return typeof p.owner === "string" && p.owner ? p.owner : null;
  } catch {
    return null;
  }
}

/** All team workspaces an account owns or belongs to (owned first, preserving order). */
export function workspacesOf(username: string): Workspace[] {
  const mine = store().workspaces.filter((w) => w.members.some((m) => m.username === username));
  const owned = mine.filter((w) => w.members.some((m) => m.username === username && m.role === "owner"));
  const joined = mine.filter((w) => !owned.includes(w));
  return [...owned, ...joined];
}

/**
 * The workspace an account works in.
 * With `workspaceId`: resolves the specific team workspace matching `workspaceId` (either directly by `w.id` or by a
 * shared/owned client workspace id inside that team). Without `workspaceId`: the first team it owns, else the first it joined.
 */
export function workspaceOf(username: string, workspaceId?: string): Workspace | null {
  const mine = workspacesOf(username);
  if (!mine.length) return null;
  if (workspaceId) {
    const direct = mine.find((w) => w.id === workspaceId);
    if (direct) return direct;
    const byBrand = mine.find((w) => {
      const m = memberIn(w, username);
      if (!m) return false;
      if (m.workspaces?.includes(workspaceId) || !!m.workspaceRoles?.[workspaceId]) return true;
      if (m.role === "owner" && projectFileOwner(workspaceId) === username) return true;
      return false;
    });
    if (byBrand) return byBrand;
    return null;
  }
  return mine[0] ?? null;
}

/** Create a new team workspace owned by `ownerUsername` (supports non-admin owners and multi-team accounts). */
export function createWorkspace(
  ownerUsername: string,
  name: string,
  opts: { plan?: "free" | "team"; comped?: boolean; id?: string } = {},
): Workspace {
  const n = name.trim().slice(0, 60);
  if (!n) throw new Error("Enter a team name.");
  const id = opts.id && PROJECT_ID_RE.test(opts.id) ? opts.id : randomUUID();
  if (workspaceById(id)) throw new Error("Workspace already exists");
  const now = Date.now();
  const ownerMember: WorkspaceMember = { username: ownerUsername, role: "owner", rbacRole: "owner", ai: "own", budgetUsd: 0, joinedAt: now };
  const w: Workspace = {
    id,
    name: n,
    plan: opts.plan ?? "team",
    comped: opts.comped ?? false,
    createdAt: now,
    members: [ownerMember],
  };
  store().workspaces.push(w);
  persist();
  return w;
}

export const memberIn = (w: Workspace, username: string): WorkspaceMember | null =>
  (w.members.find((m) => m.username === username) as WorkspaceMember | undefined) ?? null;

/** Effective RBAC role of a member record in a team or specific client workspace. */
export function memberRbacRole(m: WorkspaceMember, clientWorkspaceId?: string): WorkspaceRbacRole {
  if (m.role === "owner") return "owner";
  if (clientWorkspaceId && m.workspaceRoles?.[clientWorkspaceId]) return m.workspaceRoles[clientWorkspaceId]!.role;
  if (m.rbacRole && isWorkspaceRbacRole(m.rbacRole)) return m.rbacRole;
  return "editor";
}

export const canManage = (role: AnyWorkspaceRole | undefined): boolean => role === "owner" || role === "admin";

/** A member of someone else's team (an admin account too): adds footage, never deletes the owner's (owner, 2026-11-17). */
export const isTeamMember = (username: string): boolean => {
  try {
    const w = workspaceOf(username);
    return !!w && memberIn(w, username)?.role === "member";
  } catch {
    return false; // a workspaces.json that did not parse must not stop sign-in (auth.ts asks here); the routes still refuse
  }
};

/**
 * The effective RBAC role (`owner | admin | editor | reviewer | viewer`) of `username` in `workspaceId`
 * (which may be a team id from workspaces.json OR a client/brand Workshop project id). Null if not a member.
 */
export function workspaceRoleOf(username: string, workspaceId: string): WorkspaceRbacRole | null {
  if (!username || !workspaceId) return null;
  let best: WorkspaceRbacRole | null = null;
  const pick = (r: WorkspaceRbacRole) => {
    if (!best || ROLE_RANK[r] > ROLE_RANK[best]) best = r;
  };
  for (const w of workspacesOf(username)) {
    const m = memberIn(w, username);
    if (!m) continue;
    if (w.id === workspaceId) {
      pick(memberRbacRole(m));
      continue;
    }
    const grant = m.workspaceRoles?.[workspaceId];
    if (grant) {
      pick(m.role === "owner" ? "owner" : grant.role);
      continue;
    }
    if (m.workspaces?.includes(workspaceId)) {
      pick(memberRbacRole(m, workspaceId));
      continue;
    }
    if (m.role === "owner" && projectFileOwner(workspaceId) === username) {
      pick("owner");
    }
  }
  if (!best && projectFileOwner(workspaceId) === username) {
    return "owner";
  }
  return best;
}

/** Whether `username` holds at least `minRole` in `workspaceId` (`viewer < reviewer < editor < admin < owner`). */
export function hasWorkspaceRole(username: string, workspaceId: string, minRole: WorkspaceRbacRole): boolean {
  const role = workspaceRoleOf(username, workspaceId);
  return role !== null && ROLE_RANK[role] >= ROLE_RANK[minRole];
}

/** Whether `username` is an owner or admin of `workspaceId`. */
export const canManageWorkspace = (username: string, workspaceId: string): boolean =>
  hasWorkspaceRole(username, workspaceId, "admin");

/**
 * Per-workspace role and tool permissions (`off`/`read`) for `username` in `workspaceId`.
 * Read from workspace membership (never mutating global users.json). Null when not a member.
 */
export function workspacePermissionsOf(username: string, workspaceId: string): WorkspacePermissions | null {
  const role = workspaceRoleOf(username, workspaceId);
  if (!role) return null;
  let off: (Tool | PluginGateId)[] | undefined;
  let read: Tool[] | undefined;
  for (const w of workspacesOf(username)) {
    const m = memberIn(w, username);
    if (!m) continue;
    const direct = w.id === workspaceId;
    const grant = m.workspaceRoles?.[workspaceId];
    const listed = m.workspaces?.includes(workspaceId);
    if (!direct && !grant && !listed) continue;
    const mOff = grant?.off ?? m.off;
    const mRead = grant?.read ?? m.read;
    if (mOff) off = [...new Set([...(off ?? []), ...mOff])];
    if (mRead) read = [...new Set([...(read ?? []), ...mRead])];
  }
  return { role, ...(off ? { off } : {}), ...(read ? { read } : {}) };
}

/**
 * All accounts with access to `workspaceId` (a team id or client/brand project id) and their effective RBAC role.
 * Useful for sync fan-out, review permissions, and workspace management.
 */
export function workspaceMembersOf(workspaceId: string): Array<{ username: string; role: WorkspaceRbacRole; teamId?: string }> {
  if (!workspaceId) return [];
  const byUser = new Map<string, { username: string; role: WorkspaceRbacRole; teamId?: string }>();
  const record = (username: string, role: WorkspaceRbacRole, teamId?: string) => {
    const cur = byUser.get(username);
    if (!cur || ROLE_RANK[role] > ROLE_RANK[cur.role]) byUser.set(username, { username, role, ...(teamId ? { teamId } : {}) });
  };
  const projOwner = projectFileOwner(workspaceId);
  if (projOwner) record(projOwner, "owner");
  for (const w of store().workspaces) {
    if (w.id === workspaceId) {
      for (const m of w.members as WorkspaceMember[]) record(m.username, memberRbacRole(m), w.id);
      continue;
    }
    const owner = w.members.find((m) => m.role === "owner")?.username;
    for (const m of w.members as WorkspaceMember[]) {
      if (m.workspaceRoles?.[workspaceId]) {
        record(m.username, m.role === "owner" ? "owner" : m.workspaceRoles[workspaceId]!.role, w.id);
      } else if (m.workspaces?.includes(workspaceId)) {
        record(m.username, memberRbacRole(m, workspaceId), w.id);
      } else if (m.role === "owner" && owner && projOwner === owner) {
        record(m.username, "owner", w.id);
      }
    }
  }
  return [...byUser.values()];
}

/** The owner username of client/brand workspace `clientWorkspaceId` that `username` belongs to, or null. */
export function workspaceOwnerFor(username: string, clientWorkspaceId: string): string | null {
  if (!clientWorkspaceId) return null;
  for (const w of workspacesOf(username)) {
    const m = memberIn(w, username);
    if (!m) continue;
    if (w.id === clientWorkspaceId || m.workspaces?.includes(clientWorkspaceId) || m.workspaceRoles?.[clientWorkspaceId]) {
      return w.members.find((x) => x.role === "owner")?.username ?? null;
    }
  }
  const projOwner = projectFileOwner(clientWorkspaceId);
  return projOwner === username ? username : null;
}

export function renameWorkspace(w: Workspace, name: string): void {
  const n = name.trim().slice(0, 60);
  if (!n) throw new Error("Enter a team name.");
  w.name = n;
  persist();
}

/**
 * Settings → Team: everyone signs in with one or more of Google, Apple and GitHub, not a password. The owner turns it on
 * only with one of them linked to their own account, so the rule can't lock them out (auth.ts ruleFor enforces it: a
 * member needs any one of the allowed providers linked).
 */
export function setSignInWith(w: Workspace, owner: string, list: unknown[]): void {
  const want = (["google", "apple", "github"] as const).filter((p) => list.includes(p));
  if (want.length && !findUser(owner)?.identities?.some((i) => want.some((p) => p === i.provider))) {
    const names = want.map((p) => SIGNIN_NAME[p]);
    throw new Error(`Add your own ${names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0]} sign-in first, in Settings → Account`);
  }
  if (want.length) w.signInWith = [...want];
  else delete w.signInWith;
  persist();
}

/** Check the team being joined, which need not be the account's first team. */
export function inviteSignInProblem(w: Workspace, identities: { provider: SignInProvider }[] = []): string | null {
  const allowed = w.signInWith;
  if (!allowed?.length || identities.some(({ provider }) => allowed.includes(provider))) return null;
  return `This team requires ${allowed.map((p) => SIGNIN_NAME[p]).join(" or ")}. The invite is still open.`;
}

const isAi = (x: unknown): x is AiRoute => x === "own" || x === "budget";
const budget = (x: unknown): number => {
  const n = typeof x === "number" && Number.isFinite(x) ? x : 0;
  if (n < 0 || n > 10_000) throw new Error("Enter a budget from $0 to $10,000 a month.");
  return Math.round(n * 100) / 100;
};

/**
 * Settings → Team, the owner: the team's monthly limit on the server's AI key (null = none, 0 = no spending) and the
 * tools that may use it (null = all). Values on the team record, never constants, so a plan can set them later.
 */
export function setTeamAi(w: Workspace, patch: { budgetUsd?: unknown; aiTools?: unknown }): void {
  if (patch.budgetUsd === null) delete w.budgetUsd;
  else if (patch.budgetUsd !== undefined) {
    if (typeof patch.budgetUsd !== "number") throw new Error("Enter a budget from $0 to $10,000 a month.");
    w.budgetUsd = budget(patch.budgetUsd);
  }
  if (patch.aiTools === null) delete w.aiTools;
  else if (patch.aiTools !== undefined) {
    if (!Array.isArray(patch.aiTools)) throw new Error("Tools is a list");
    w.aiTools = TEAM_AI_TOOLS.filter((t) => (patch.aiTools as unknown[]).includes(t));
  }
  persist();
}

/** Validates and cleans a workspaceRoles map (`clientWorkspaceId -> { role, off?, read? }`). */
function cleanWorkspaceRoles(raw: unknown, by?: AnyWorkspaceRole): Record<string, WorkspaceAccessGrant> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("workspaceRoles must be an object");
  const out: Record<string, WorkspaceAccessGrant> = {};
  for (const [wsId, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!PROJECT_ID_RE.test(wsId)) continue;
    if (typeof v === "string") {
      if (!isWorkspaceRbacRole(v) || v === "owner") throw new Error("Invalid workspace role");
      if (by !== undefined && by !== "owner" && v === "admin") throw new Error("Only the owner can assign admin role");
      out[wsId] = { role: v };
      continue;
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Invalid workspace role grant");
    const g = v as { role?: unknown; off?: unknown; read?: unknown };
    if (!isWorkspaceRbacRole(g.role) || g.role === "owner") throw new Error("Invalid workspace role");
    if (by !== undefined && by !== "owner" && g.role === "admin") throw new Error("Only the owner can assign admin role");
    out[wsId] = {
      role: g.role,
      ...(Array.isArray(g.off) ? { off: cleanOff(g.off) } : {}),
      ...(Array.isArray(g.read) ? { read: cleanRead(g.read) } : {}),
    };
  }
  return out;
}

/** Removing a workspace also removes the role that would otherwise still grant it. */
function setWorkspaces(person: WorkspaceMember | StoredInvite, ids: string[]) {
  person.workspaces = ids;
  if (!person.workspaceRoles) return;
  const keep = new Set(ids);
  const next = Object.fromEntries(Object.entries(person.workspaceRoles).filter(([id]) => keep.has(id)));
  if (Object.keys(next).length) person.workspaceRoles = next;
  else delete person.workspaceRoles;
}

/** Change a member's AI route, budget, role or per-workspace permissions. `by`: owner or admin. */
export function updateMember(
  w: Workspace,
  username: string,
  by: AnyWorkspaceRole,
  patch: {
    ai?: unknown;
    budgetUsd?: unknown;
    scripts?: unknown;
    workspaces?: string[];
    rbacRole?: unknown;
    workspaceRoles?: unknown;
    off?: (Tool | PluginGateId)[];
    read?: Tool[];
  },
  actorUsername?: string,
): WorkspaceMember {
  const m = memberIn(w, username);
  if (!m) throw new Error("Not a member");
  if (!canManage(by)) throw new Error("Only the owner changes the team");
  if (by !== "owner") {
    if (actorUsername && actorUsername === username) throw new Error("Admins cannot modify their own membership");
    if (m.role === "owner" || memberRbacRole(m) === "admin") throw new Error("Only the owner changes owners or admins");
  }
  if (patch.ai !== undefined) {
    if (!isAi(patch.ai)) throw new Error("AI is own or budget");
    m.ai = patch.ai;
  }
  if (patch.budgetUsd !== undefined) m.budgetUsd = budget(patch.budgetUsd);
  if (patch.scripts !== undefined) {
    if (typeof patch.scripts !== "boolean") throw new Error("Scripts is on or off");
    m.scripts = patch.scripts;
  }
  if (patch.rbacRole !== undefined) {
    if (!isWorkspaceRbacRole(patch.rbacRole)) throw new Error("Role must be owner, admin, editor, reviewer, or viewer");
    if ((patch.rbacRole === "owner" || patch.rbacRole === "admin") && by !== "owner") {
      throw new Error("Only the owner can assign owner or admin role");
    }
    if (m.role !== "owner") m.rbacRole = patch.rbacRole;
  }
  if (patch.workspaceRoles !== undefined) {
    const cleaned = cleanWorkspaceRoles(patch.workspaceRoles, by);
    m.workspaceRoles = Object.keys(cleaned).length ? cleaned : undefined;
    if (!m.workspaceRoles) delete m.workspaceRoles;
    // Keep m.workspaces in sync with workspaceRoles when workspaces wasn't explicitly cleared
    if (patch.workspaces === undefined && m.workspaceRoles) {
      m.workspaces = [...new Set([...(m.workspaces ?? []), ...Object.keys(m.workspaceRoles)])];
    }
  }
  if (patch.workspaces !== undefined) setWorkspaces(m, patch.workspaces);
  if (patch.off !== undefined) {
    m.off = cleanOff(patch.off);
  }
  if (patch.read !== undefined) {
    m.read = cleanRead(patch.read);
  }
  persist();
  return m;
}

/**
 * Assign, update, or remove (grant = null) a member's per-client-workspace RBAC role & tool permissions
 * without mutating global users.json.
 */
export function setMemberWorkspaceRole(
  w: Workspace,
  username: string,
  by: AnyWorkspaceRole,
  clientWorkspaceId: string,
  grant: WorkspaceAccessGrant | null,
  actorUsername?: string,
): WorkspaceMember {
  const m = memberIn(w, username);
  if (!m) throw new Error("Not a member");
  if (!canManage(by)) throw new Error("Only the owner or admin changes workspace roles");
  if (by !== "owner") {
    if (actorUsername && actorUsername === username) throw new Error("Admins cannot modify their own membership");
    if (m.role === "owner" || memberRbacRole(m) === "admin") throw new Error("Only the owner changes owners or admins");
  }
  if (!PROJECT_ID_RE.test(clientWorkspaceId)) throw new Error("Invalid workspace id");
  if (grant === null) {
    if (m.workspaceRoles) {
      delete m.workspaceRoles[clientWorkspaceId];
      if (!Object.keys(m.workspaceRoles).length) delete m.workspaceRoles;
    }
    if (m.workspaces) m.workspaces = m.workspaces.filter((id) => id !== clientWorkspaceId);
  } else {
    if (!isWorkspaceRbacRole(grant.role)) throw new Error("Invalid workspace role");
    if ((grant.role === "owner" || grant.role === "admin") && by !== "owner") {
      throw new Error("Only the owner can assign owner or admin role");
    }
    m.workspaceRoles = {
      ...(m.workspaceRoles ?? {}),
      [clientWorkspaceId]: {
        role: grant.role,
        ...(grant.off ? { off: cleanOff(grant.off) } : {}),
        ...(grant.read ? { read: cleanRead(grant.read) } : {}),
      },
    };
    m.workspaces = [...new Set([...(m.workspaces ?? []), clientWorkspaceId])];
  }
  persist();
  return m;
}

/**
 * All shared client/brand workspaces granted to `username` across EVERY team they belong to.
 */
export function sharedWithAll(username: string): Array<{ teamId: string; owner: string; ids: string[] }> {
  const out: Array<{ teamId: string; owner: string; ids: string[] }> = [];
  for (const w of workspacesOf(username)) {
    const m = memberIn(w, username);
    const owner = w.members.find((x) => x.role === "owner")?.username;
    if (!m || m.role === "owner" || !owner) continue;
    const ids = [...new Set([...(m.workspaces ?? []), ...Object.keys(m.workspaceRoles ?? {})])];
    if (ids.length) out.push({ teamId: w.id, owner, ids });
  }
  return out;
}

/**
 * The owner's workspaces (brands) this account was given as a member: the owner, and the ids (checked against the owner's
 * own when they are set, workspace.ts; a deleted one drops out where they are read). Null for an owner or a non-member.
 */
export function sharedWith(username: string): { owner: string; ids: string[] } | null {
  const w = workspaceOf(username);
  const m = w && memberIn(w, username);
  const owner = w?.members.find((x) => x.role === "owner")?.username;
  if (m && m.role !== "owner" && owner) {
    const ids = [...new Set([...(m.workspaces ?? []), ...Object.keys(m.workspaceRoles ?? {})])];
    if (ids.length) return { owner, ids };
  }
  // If the account also belongs to another team with shared workspaces (multi-team), return the first shared grant
  const first = sharedWithAll(username)[0];
  return first ? { owner: first.owner, ids: first.ids } : null;
}

/** The owner whose Workshop scripts this member may read (their grant is on), else null. Only that read is granted. */
export function scriptsOwnerFor(username: string): string | null {
  for (const w of workspacesOf(username)) {
    const m = memberIn(w, username);
    if (!m || m.role === "owner" || m.scripts !== true) continue;
    const owner = w.members.find((x) => x.role === "owner")?.username;
    if (owner) return owner;
  }
  return null;
}

/** Add an account as a member on its own AI (an account a platform admin makes in Admin → Users joins their workspace). */
export function addMember(
  w: Workspace,
  username: string,
  opts: {
    rbacRole?: WorkspaceRbacRole;
    ai?: AiRoute;
    budgetUsd?: number;
    workspaces?: string[];
    workspaceRoles?: Record<string, WorkspaceAccessGrant>;
    off?: (Tool | PluginGateId)[];
    read?: Tool[];
  } = {},
): WorkspaceMember {
  const existing = memberIn(w, username);
  if (existing) return existing;
  const workspaces = [
    ...new Set([...(opts.workspaces ?? []), ...Object.keys(opts.workspaceRoles ?? {})]),
  ];
  const m: WorkspaceMember = {
    username,
    role: "member",
    ...(opts.rbacRole && opts.rbacRole !== "owner" ? { rbacRole: opts.rbacRole } : {}),
    ai: opts.ai ?? "own",
    budgetUsd: budget(opts.budgetUsd ?? 0),
    ...(workspaces.length ? { workspaces } : {}),
    ...(opts.workspaceRoles && Object.keys(opts.workspaceRoles).length ? { workspaceRoles: cleanWorkspaceRoles(opts.workspaceRoles) } : {}),
    ...(opts.off ? { off: cleanOff(opts.off) } : {}),
    ...(opts.read ? { read: cleanRead(opts.read) } : {}),
    joinedAt: Date.now(),
  };
  w.members.push(m);
  persist();
  return m;
}

/** Take a member out (the account stays: it is the person's own). Nobody removes the owner. */
export function removeMember(w: Workspace, username: string, by: AnyWorkspaceRole, actorUsername?: string): void {
  const m = memberIn(w, username);
  if (!m) throw new Error("Not a member");
  if (!canManage(by)) throw new Error("Only the owner changes the team");
  if (m.role === "owner") throw new Error("The owner cannot be removed");
  if (by !== "owner") {
    if (actorUsername && actorUsername === username) throw new Error("Admins cannot remove themselves");
    if (memberRbacRole(m) === "admin") throw new Error("Only the owner removes admins");
  }
  w.members = w.members.filter((x) => x !== m);
  persist();
}

/** A team this account owns while other people are in it: it can't be deleted until ownership moves (no transfer yet). */
export function ownedTeamWithMembers(username: string): Workspace | null {
  return store().workspaces.find((w) => w.members.some((m) => m.username === username && m.role === "owner") && w.members.length > 1) ?? null;
}

/** An account was deleted: out of every workspace (a team it alone was in goes with it), its invites and spend gone. */
export function forgetAccount(username: string): void {
  const s = store();
  const busy = ownedTeamWithMembers(username);
  if (busy) throw new Error(`${username} owns ${busy.name}, which has other members: remove them first`);
  for (const w of s.workspaces) w.members = w.members.filter((m) => m.username !== username);
  s.workspaces = s.workspaces.filter((w) => w.members.length > 0);
  s.invites = s.invites.filter((i) => i.createdBy !== username);
  delete s.spend[username];
  if (s.workspaceSpend) {
    for (const months of Object.values(s.workspaceSpend)) {
      for (const users of Object.values(months)) delete users[username];
    }
  }
  persist();
}

/** A new invite link, always for a member: the token is returned once and kept hashed. */
export function createInvite(
  w: Workspace,
  by: { username: string; role: AnyWorkspaceRole },
  input: Partial<InviteInput> & { rbacRole?: WorkspaceRbacRole; workspaceRoles?: Record<string, WorkspaceAccessGrant> },
): { invite: Invite; token: string } {
  if (!canManage(by.role)) throw new Error("Only the owner invites people");
  const ai = input.ai ?? "own";
  if (!isAi(ai)) throw new Error("AI is own or budget");
  if (input.rbacRole !== undefined && (!isWorkspaceRbacRole(input.rbacRole) || input.rbacRole === "owner")) {
    throw new Error("Role must be admin, editor, reviewer, or viewer");
  }
  if (input.rbacRole === "admin" && by.role !== "owner") {
    throw new Error("Only the owner can invite admins");
  }
  const workspaceRoles = input.workspaceRoles ? cleanWorkspaceRoles(input.workspaceRoles, by.role) : undefined;
  const workspaces = [...new Set([...(input.workspaces ?? []), ...Object.keys(workspaceRoles ?? {})])];
  const token = randomBytes(20).toString("hex");
  const now = Date.now();
  store().invites = store().invites.filter((i) => i.expiresAt > now - 30 * DAY); // expired ones stay a month, then go
  const invite: StoredInvite = {
    id: randomUUID(),
    workspaceId: w.id,
    ai,
    budgetUsd: budget(input.budgetUsd ?? 0),
    createdBy: by.username,
    createdAt: now,
    expiresAt: now + INVITE_DAYS * DAY,
    tokenHash: sha256(token),
    ...(input.email ? { email: input.email } : {}),
    off: pluginDefaultOff(), // what a new membership starts with
    scripts: false,
    ...(workspaces.length ? { workspaces } : {}),
    ...(input.rbacRole ? { rbacRole: input.rbacRole } : {}),
    ...(workspaceRoles && Object.keys(workspaceRoles).length ? { workspaceRoles } : {}),
  };
  store().invites.push(invite);
  persist();
  return { invite: publicInvite(invite), token };
}

const publicInvite = (i: StoredInvite): Invite => {
  const { tokenHash, usedAt, ...rest } = i;
  void tokenHash;
  void usedAt;
  return rest;
};

/** Open invites of a workspace (expired and used ones are left out). */
export function invitesOf(w: Workspace): Invite[] {
  const now = Date.now();
  return store().invites.filter((i) => i.workspaceId === w.id && !i.usedAt && i.expiresAt > now).map(publicInvite);
}

export function revokeInvite(w: Workspace, id: string): boolean {
  const s = store();
  const before = s.invites.length;
  s.invites = s.invites.filter((i) => !(i.id === id && i.workspaceId === w.id && !i.usedAt));
  if (s.invites.length === before) return false;
  persist();
  return true;
}

const closedReason = (i: StoredInvite) =>
  i.usedAt
    ? "This invite link was already used. Ask for a new one."
    : i.expiresAt <= Date.now()
      ? "This invite link has expired. Ask for a new one."
      : null;

/** The invite behind a link, and why it lets nobody in any more (`closed`); null when there is none (or its workspace is gone). */
export function inviteByToken(token: string): { invite: Invite; workspace: Workspace; used: boolean; closed: string | null } | null {
  const hash = sha256(token);
  const i = store().invites.find((x) => x.tokenHash === hash);
  const w = i && workspaceById(i.workspaceId);
  if (!i || !w) return null;
  return { invite: publicInvite(i), workspace: w, used: !!i.usedAt, closed: closedReason(i) };
}

export const workspaceById = (id: string): Workspace | null => store().workspaces.find((w) => w.id === id) ?? null;

/** What an invited person gets once they join (the owner/admin sets it on the pending invite; `off` is checked by the route). */
export function updateInvite(
  w: Workspace,
  id: string,
  patch: {
    off?: (Tool | PluginGateId)[];
    read?: Tool[];
    scripts?: boolean;
    workspaces?: string[];
    rbacRole?: WorkspaceRbacRole;
    workspaceRoles?: Record<string, WorkspaceAccessGrant>;
  },
  by?: AnyWorkspaceRole,
): boolean {
  const i = store().invites.find((x) => x.id === id && x.workspaceId === w.id);
  // The route awaited the owner's workspace files. Someone may have joined in the meantime.
  if (!i || closedReason(i)) return false;
  if (patch.off) i.off = patch.off;
  if (patch.read) i.read = patch.read;
  if (patch.scripts !== undefined) i.scripts = patch.scripts;
  if (patch.rbacRole !== undefined) {
    if (!isWorkspaceRbacRole(patch.rbacRole) || patch.rbacRole === "owner") throw new Error("Invalid role");
    if (patch.rbacRole === "admin" && by !== undefined && by !== "owner") {
      throw new Error("Only the owner can assign admin role");
    }
    i.rbacRole = patch.rbacRole;
  }
  if (patch.workspaceRoles !== undefined) {
    i.workspaceRoles = cleanWorkspaceRoles(patch.workspaceRoles, by);
    if (patch.workspaces === undefined && Object.keys(i.workspaceRoles).length) {
      i.workspaces = [...new Set([...(i.workspaces ?? []), ...Object.keys(i.workspaceRoles)])];
    }
  }
  if (patch.workspaces !== undefined) setWorkspaces(i, patch.workspaces);
  persist();
  return true;
}

/**
 * Use an invite: the account joins with the invite's AI route, per-workspace role, tool switches (`off`/`read`)
 * and scripts stored on the workspace membership — never mutating global users.json. The link works once; a member who
 * opens one (the owner trying their own link) uses nothing up.
 */
export function acceptInvite(token: string, username: string): Workspace {
  const hash = sha256(token);
  const stored = store().invites.find((x) => x.tokenHash === hash);
  const workspace = stored && workspaceById(stored.workspaceId);
  if (!stored || !workspace) throw new Error("This invite link is not valid. Ask for a new one.");
  if (memberIn(workspace, username)) return workspace;
  const closed = closedReason(stored);
  if (closed) throw new Error(closed);
  const problem = inviteSignInProblem(workspace, findUser(username)?.identities);
  if (problem) throw new Error(problem);
  const member: WorkspaceMember = {
    username,
    role: "member",
    ...(stored.rbacRole ? { rbacRole: stored.rbacRole } : {}),
    ai: stored.ai,
    budgetUsd: stored.budgetUsd,
    joinedAt: Date.now(),
    ...(stored.scripts ? { scripts: true } : {}),
    ...(stored.workspaces?.length ? { workspaces: stored.workspaces } : {}),
    ...(stored.workspaceRoles && Object.keys(stored.workspaceRoles).length ? { workspaceRoles: stored.workspaceRoles } : {}),
    ...(stored.off?.length ? { off: cleanOff(stored.off) } : {}),
    ...(stored.read?.length ? { read: cleanRead(stored.read) } : {}),
  };
  workspace.members.push(member);
  stored.usedAt = Date.now();
  persist();
  return workspace;
}

/* ---- per-user and per-workspace AI spend tracking + atomic budget reservations ---- */

/** API spend this month (UTC), dollars (account-wide). */
export const spentThisMonth = (username: string): number => store().spend[username]?.[month()] ?? 0;

/** API spend this month (UTC), dollars, scoped to a specific workspace (optionally for one user). */
export function workspaceSpentThisMonth(workspaceId: string, username?: string): number {
  const byUser = store().workspaceSpend?.[workspaceId]?.[month()];
  if (!byUser) return 0;
  if (username !== undefined) return byUser[username] ?? 0;
  return Object.values(byUser).reduce((sum, v) => sum + v, 0);
}

/** An API answer billed to a member's budget (and optionally tracked per workspace). */
export function addSpend(username: string, usd: number, workspaceId?: string): void {
  if (!(usd > 0)) return;
  const s = store();
  const m = month();
  const mine = (s.spend[username] ??= {});
  mine[m] = (mine[m] ?? 0) + usd;
  for (const k of Object.keys(mine).sort().slice(0, -12)) delete mine[k]; // a year
  if (workspaceId) {
    const wsRoot = (s.workspaceSpend ??= {});
    const wsMonths = (wsRoot[workspaceId] ??= {});
    const wsUsers = (wsMonths[m] ??= {});
    wsUsers[username] = (wsUsers[username] ?? 0) + usd;
    for (const k of Object.keys(wsMonths).sort().slice(0, -12)) delete wsMonths[k];
  }
  persist();
}

/** What the whole team spent this month: the sum of its members, or workspace-specific ledger when higher. */
export const teamSpentThisMonth = (w: Workspace): number => {
  const memberSum = w.members.reduce((sum, m) => sum + spentThisMonth(m.username), 0);
  const wsTotal = workspaceSpentThisMonth(w.id);
  return Math.max(memberSum, wsTotal);
};

interface ActiveReservation {
  id: string;
  workspaceId: string;
  teamId?: string;
  username: string;
  usd: number;
  createdAt: number;
}

const RESERVATION_TTL_MS = 15 * 60_000;
const activeReservations = new Map<string, ActiveReservation>();

function pruneReservations(now = Date.now()): void {
  for (const [id, r] of activeReservations) {
    if (now - r.createdAt > RESERVATION_TTL_MS) activeReservations.delete(id);
  }
}

/** Active uncommitted reserved spend in a workspace or team (optionally filtered to one user). */
export function reservedSpend(workspaceId: string, username?: string): number {
  pruneReservations();
  let total = 0;
  for (const r of activeReservations.values()) {
    if (r.workspaceId !== workspaceId && r.teamId !== workspaceId) continue;
    if (username !== undefined && r.username !== username) continue;
    total += r.usd;
  }
  return total;
}

export interface BudgetReservation {
  id: string;
  workspaceId: string;
  username: string;
  reservedUsd: number;
  commit(actualUsd: number): void;
  release(): void;
}

export type ReserveBudgetResult =
  | { ok: true; reservation: BudgetReservation }
  | { ok: false; reason: "member budget" | "team budget" | "invalid"; leftUsd: number };

/**
 * Atomically checks and reserves `estimatedUsd` against both the member's monthly cap and the workspace's monthly cap.
 * Synchronous (no await between check and hold), preventing concurrent calls from racing past budget limits.
 * Call `reservation.commit(actualUsd)` when the API call finishes or `reservation.release()` if it fails.
 */
export function reserveBudget(workspaceId: string, username: string, estimatedUsd: number): ReserveBudgetResult {
  if (!Number.isFinite(estimatedUsd) || estimatedUsd < 0) return { ok: false, reason: "invalid", leftUsd: 0 };
  pruneReservations();
  const w = workspaceById(workspaceId) ?? workspaceOf(username, workspaceId);
  const m = w && memberIn(w, username);
  const scopeId = w?.id ?? workspaceId;

  // Check member monthly budget (when member is on a budget route)
  if (m && m.ai === "budget") {
    const used = Math.max(spentThisMonth(username), workspaceSpentThisMonth(workspaceId, username)) + reservedSpend(scopeId, username);
    const left = m.budgetUsd - used;
    if (left < estimatedUsd || m.budgetUsd <= 0) {
      return { ok: false, reason: "member budget", leftUsd: Math.max(0, left) };
    }
  }

  // Check workspace/team monthly budget (when configured on the workspace)
  if (w && w.budgetUsd !== undefined) {
    const used = Math.max(teamSpentThisMonth(w), workspaceSpentThisMonth(workspaceId)) + reservedSpend(w.id);
    const left = w.budgetUsd - used;
    if (left < estimatedUsd || w.budgetUsd <= 0) {
      return { ok: false, reason: "team budget", leftUsd: Math.max(0, left) };
    }
  }

  const id = randomUUID();
  activeReservations.set(id, { id, workspaceId, ...(w ? { teamId: w.id } : {}), username, usd: estimatedUsd, createdAt: Date.now() });
  let done = false;
  const reservation: BudgetReservation = {
    id,
    workspaceId,
    username,
    reservedUsd: estimatedUsd,
    commit(actualUsd: number) {
      if (done) return;
      done = true;
      activeReservations.delete(id);
      if (actualUsd > 0) addSpend(username, actualUsd, workspaceId);
    },
    release() {
      if (done) return;
      done = true;
      activeReservations.delete(id);
    },
  };
  return { ok: true, reservation };
}

/**
 * Whether this account's call may run on the server's or workspace's key, past its own budget: the tool is one the team
 * allows, and the team's monthly limit has money left. The words say what stops it; null = it may.
 */
export function teamRefusal(username: string, job: JobId, workspaceId?: string): "tool" | "team budget" | null {
  if (job === "workshop") return "tool";
  const w = workspaceId ? (workspaceById(workspaceId) ?? workspaceOf(username, workspaceId)) : workspaceOf(username);
  if (!w) return null;
  if (w.aiTools && !w.aiTools.includes(job)) return "tool";
  if (w.budgetUsd !== undefined && w.budgetUsd - (teamSpentThisMonth(w) + reservedSpend(w.id)) <= 0) return "team budget";
  return null;
}

/**
 * A member's monthly API budget, when that is their AI route: what is left this month (≤ 0 = used up).
 * Null = no budget route (their own AI, or not in a workspace).
 */
export function budgetLeft(username: string, workspaceId?: string): number | null {
  const w = workspaceId ? (workspaceById(workspaceId) ?? workspaceOf(username, workspaceId)) : workspaceOf(username);
  const m = w && memberIn(w, username);
  if (!m || m.ai !== "budget") return null;
  const held = w ? reservedSpend(w.id, username) : 0;
  return m.budgetUsd - (spentThisMonth(username) + held);
}

registerTeamsLookup((username) => {
  if (!cache && !existsSync(FILE())) return [];
  return workspacesOf(username);
});
