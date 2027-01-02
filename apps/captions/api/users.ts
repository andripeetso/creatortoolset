import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { env, serverKind } from "./lib/env";
import { ownerName } from "./owner-profile";
import { TOOLS, isPluginGateId, isRetiredAppId, isTool, type PluginGateId, type Tool } from "../contracts/tools";
import { pluginDefaultOff } from "./lib/plugin";
import { announce } from "./lib/sync";
import { revokeAccount } from "./lib/clients";

export { isTool, type Tool };

/**
 * File-based user accounts, matching the app's file-based project
 * storage: $DATA_DIR/users.json. Scrypt-hashed passwords, a role that
 * decides every permission (see applyRole), and lightweight usage
 * counters.
 *
 * Bootstrapping: when APP_SECRET is set and no admin exists, an
 * "admin" account (ADMIN_USERNAME to override) is created with
 * APP_SECRET as its password — existing single-password deployments
 * keep working, the password just gains a username.
 */

export interface UserUsage {
  logins: number;
  projectsCreated: number;
  cloudRuns: number;
  cloudSeconds: number;
  aiRuns: number; // AI caption-cadence passes
  renders: number;
  enhanceRuns: number; // audio enhancement jobs
  lastActiveAt: number; // epoch ms, 0 = never
}

export type SignInProvider = "apple" | "google" | "github";
/** A sign-in provider's name as people see it. */
export const SIGNIN_NAME: Record<SignInProvider, string> = { apple: "Apple", google: "Google", github: "GitHub" };
/** Whether a value names a provider this server knows (a route's :kind, a request body). */
export const isSignInProvider = (v: unknown): v is SignInProvider => typeof v === "string" && Object.hasOwn(SIGNIN_NAME, v);
export interface Identity {
  provider: SignInProvider;
  sub: string;
  email: string;
  /** The name the provider gave (Settings → Account shows it with the address). */
  name?: string;
  /** The provider's picture URL (Google's `picture`, GitHub's `avatar_url`); Apple gives none. Refreshed on each sign-in. */
  picture?: string;
  linkedAt: number;
}

export interface UserRecord {
  username: string;
  salt: string;
  hash: string;
  role: Role;
  cloud: boolean; // cloud transcription and AI in Caption Studio (every account)
  /** Apps and plug-in gates switched off for this account (users.json; a new user account starts with the plug-ins' defaults). */
  off: (Tool | PluginGateId)[];
  /** Apps this account may open but not change (Settings → Team → Access: Read); unset = none. boot.ts WRITE_GATES enforces it. */
  read?: Tool[];
  /** sha256 of the Review key: a script or AI reads Review and resolves comments as this user. */
  apiKeyHash?: string;
  /** sha256 of the Full key: a script or AI does what this account does on the site, except Admin, AI settings and paired Macs (boot.ts). */
  fullKeyHash?: string;
  /** Google / Apple accounts that sign in to this account; linked by the hosted site's sign-in routes (a team's rule reads them). */
  identities?: Identity[];
  /** What the Settings page shows of each key it can't show again: when it was made, its last 4 characters, when it was last used. */
  keyInfo?: Partial<Record<KeyLevel, { at: number; last4: string; usedAt?: number }>>;
  /** Full keys made for one AI app each (Settings → Headless access): several live at once, each turned off on its own. */
  aiKeys?: AiKey[];
  /** What the app calls the person (Settings → Account); unset = the username. */
  displayName?: string;
  /** The name typed at sign-in once the person changed it. `username` stays the id that files are filed under, so a new sign-in name moves nothing. */
  login?: string;
  /** The sign-in code (Settings → Account, lib/sign-in-code.ts): asked after the password on every other browser and device. */
  code?: SignInCode;
  /** Signed into the cookie with the password hash once set: a new one signs every other browser out. Never set = the cookie as before. */
  session?: string;
  createdAt: number;
  usage: UserUsage;
}

/** The authenticator app's secret (hex), the recovery codes' sha256, and the last 30-second step that signed in. */
export interface SignInCode {
  secret: string;
  recovery: string[];
  lastStep: number;
}

/**
 * Apps: every one is on for an account unless switched off (contracts/tools.ts). The role only says who is an admin.
 */

export type Role = "admin" | "team" | "user";
export const isRole = (r: unknown): r is Role =>
  r === "admin" || r === "team" || r === "user";

export function applyRole(user: UserRecord, role: Role): UserRecord {
  user.role = role;
  user.cloud = true;
  return user;
}

/** Fine-grained per-workspace RBAC roles (stored on workspace membership, never mutating global users.json). */
export type WorkspaceRbacRole = "owner" | "admin" | "editor" | "reviewer" | "viewer";
export const WORKSPACE_RBAC_ROLES: readonly WorkspaceRbacRole[] = ["owner", "admin", "editor", "reviewer", "viewer"];
export const isWorkspaceRbacRole = (r: unknown): r is WorkspaceRbacRole =>
  typeof r === "string" && (WORKSPACE_RBAC_ROLES as readonly string[]).includes(r);

/** Per-workspace role and tool permissions for an account inside one workspace. */
export interface WorkspacePermissions {
  role: WorkspaceRbacRole;
  off?: (Tool | PluginGateId)[];
  read?: Tool[];
}

/** Whether a workspace RBAC role may mutate content for `tool` (reviewers may comment/approve in review; viewers are read-only). */
export const canWorkspaceRoleWrite = (role: WorkspaceRbacRole, tool?: Tool): boolean =>
  role === "owner" || role === "admin" || role === "editor" || (role === "reviewer" && tool === "review");

/** What request handlers see — never includes credentials. */
export interface SessionUser {
  username: string;
  /** The display name (accounts only). */
  name?: string;
  role: Role | "visitor";
  cloud: boolean;
  off: (Tool | PluginGateId)[];
  /** apps it may open but not change (UserRecord.read) */
  read?: Tool[];
  /** a sign-in in a plain browser (viewOnlyIn), or an admin viewing as another account: it reads and changes nothing, an admin's too */
  viewOnly?: true;
}

/**
 * A plain browser, by what it says of itself: each one names Safari or Firefox (Chrome and Edge say "Safari/" too),
 * and the system web view the Mac app's window and the iPhone app's pages are drawn in names neither.
 */
export const plainBrowser = (userAgent: string | undefined): boolean => /(?:Safari|Firefox)\//.test(userAgent ?? "");

/** The browser is for viewing (AGENTS.md): on a server that asks for a sign-in, an account in a plain browser is view-only. */
export const viewOnlyIn = <U extends SessionUser | null>(user: U, userAgent: string | undefined): U =>
  user && env.appSecret && plainBrowser(userAgent) ? { ...user, viewOnly: true as const } : user;

/** An app or a plug-in gate is on unless switched off on the account (non-admin) or workspace membership. */
export const mayUse = (user: SessionUser, tool: Tool | PluginGateId, ws?: WorkspacePermissions | null): boolean => {
  if (user.role !== "admin" && user.off.includes(tool)) return false;
  if (ws?.off?.includes(tool)) return false;
  return true;
};

/** The app is on and writable for this account (and workspace role/permissions when supplied). A `viewOnly` sign-in (a plain browser, view-as) stays read-only. */
export const mayChange = (
  user: Pick<SessionUser, "role" | "off" | "read" | "viewOnly">,
  tool: Tool,
  ws?: WorkspacePermissions | null,
): boolean => {
  if (user.viewOnly) return false;
  if (user.role !== "admin" && (user.off.includes(tool) || user.read?.includes(tool))) return false;
  if (ws) {
    if (!canWorkspaceRoleWrite(ws.role, tool)) return false;
    if (ws.off?.includes(tool) || ws.read?.includes(tool)) return false;
  }
  return true;
};

/** A thing an account owns (a project, clip, document, export, post): its owner sees it, and so does an admin. */
export const canSee = (thing: { owner?: string }, user: Pick<SessionUser, "username" | "role">): boolean =>
  user.role === "admin" || thing.owner === user.username;

/** Stand-in identity when auth is disabled (no APP_SECRET, local use). */
export const LOCAL_USER: SessionUser = {
  username: "local",
  role: "admin",
  cloud: true,
  off: [],
};

/**
 * Someone with no session on a public share link (Review, Workshop, Media Library, Video Notes): not an account,
 * every app off, so the share routes are all it reaches (boot.ts).
 */
export const VISITOR: SessionUser = {
  username: "visitor",
  role: "visitor",
  cloud: false,
  off: [...TOOLS],
};

export const USERNAME_RE = /^[a-z0-9][a-z0-9_-]{1,23}$/;

const USERS_FILE = path.join(env.dataDir, "users.json");

const emptyUsage = (): UserUsage => ({
  logins: 0,
  projectsCreated: 0,
  cloudRuns: 0,
  cloudSeconds: 0,
  aiRuns: 0,
  renders: 0,
  enhanceRuns: 0,
  lastActiveAt: 0,
});

/** users.json as it is now; null when it can't be read (none yet, or half a file). */
function readUsers(): UserRecord[] | null {
  try {
    const parsed = JSON.parse(readFileSync(USERS_FILE, "utf-8"));
    if (!Array.isArray(parsed.users)) return null;
    return parsed.users.map((u: UserRecord & { enhance?: boolean }) => {
      // unknown ids stay: a plug-in's gate keeps its switch while the plug-in is not loaded, and a retired app id keeps its switch
      const user = { ...u, off: (u.off ?? []).filter((t) => isTool(t) || isPluginGateId(t) || isRetiredAppId(t)), usage: { ...emptyUsage(), ...(u.usage ?? {}) } };
      delete user.enhance; // the flag the app switches replaced
      return applyRole(user, u.role);
    });
  } catch {
    return null;
  }
}

const users: UserRecord[] = readUsers() ?? [];

/** Each account as this process last read or wrote it: a field that differs from it was changed here. */
let seen = new Map<string, UserRecord>(users.map((u) => [u.username, structuredClone(u)]));

const GONE_DIR = path.join(env.dataDir, "users-deleted");
/** Whether this account was deleted here (deleteUser leaves the mark): an account merely unknown to a process is not. */
export const wasDeleted = (username: string): boolean => existsSync(path.join(GONE_DIR, path.basename(username)));

/**
 * Two server processes share users.json while one takes over from the other (the no-downtime swap). Before each
 * write the file is read again: accounts made there come in, a deleted one (its mark) goes, and of an account both
 * know, only the fields this process changed itself are written over what is in the file.
 */
function mergeFromFile(): void {
  const disk = readUsers();
  if (!disk) return;
  const onDisk = new Map(disk.map((u) => [u.username, u]));
  for (let i = users.length - 1; i >= 0; i--) {
    const mine = users[i]! as unknown as Record<string, unknown>;
    const theirs = onDisk.get(mine.username as string) as unknown as Record<string, unknown> | undefined;
    const base = seen.get(mine.username as string) as unknown as Record<string, unknown> | undefined;
    if (!theirs) {
      if (wasDeleted(mine.username as string)) users.splice(i, 1);
      continue;
    }
    if (!base) continue; // made here, never written yet
    for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs), ...Object.keys(base)])) {
      if (JSON.stringify(mine[k]) !== JSON.stringify(base[k])) continue;
      if (k in theirs) mine[k] = theirs[k];
      else delete mine[k];
    }
  }
  for (const u of disk) if (!seen.has(u.username) && !wasDeleted(u.username) && !users.some((x) => x.username === u.username)) users.push(u);
}

// serialize writes so concurrent bumps can't interleave the tmp file
let writeChain: Promise<void> = Promise.resolve();

function persist(): void {
  writeChain = writeChain.then(async () => {
    try {
      // read, merged and taken at once: nothing changes the accounts in between
      mergeFromFile();
      const snapshot = JSON.stringify({ users }, null, 2);
      seen = new Map((JSON.parse(snapshot) as { users: UserRecord[] }).users.map((u) => [u.username, u]));
      await mkdir(env.dataDir, { recursive: true });
      const tmp = `${USERS_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      await writeFile(tmp, snapshot);
      await rename(tmp, USERS_FILE);
    } catch (e) {
      console.error("[users] failed to persist users.json:", e);
    }
  });
}

const hashPassword = (password: string, salt: string) =>
  scryptSync(password, salt, 32).toString("hex");

export function findUser(username: string): UserRecord | null {
  const name = username.toLowerCase();
  return users.find((u) => u.username === name) ?? null;
}

export function findByIdentity(provider: SignInProvider, sub: string): UserRecord | null {
  return users.find((u) => u.identities?.some((i) => i.provider === provider && i.sub === sub)) ?? null;
}

/** Links a Google / Apple account for signing in; one per provider per account, and never to two accounts. */
export function linkIdentity(user: UserRecord, who: Omit<Identity, "linkedAt">): void {
  const other = findByIdentity(who.provider, who.sub);
  if (other && other !== user) throw new Error(`That ${SIGNIN_NAME[who.provider]} account already signs in to another account here`);
  user.identities = [...(user.identities ?? []).filter((i) => i.provider !== who.provider), { ...who, linkedAt: Date.now() }];
  persist();
}

/** The picture the account shows: the first linked sign-in that gives one (none: the initial). */
export function pictureOf(user: UserRecord): string | null {
  return user.identities?.find((i) => i.picture)?.picture ?? null;
}

/** A sign-in again: the provider's current picture URL is kept with that identity (only the URL is stored). */
export function refreshPicture(user: UserRecord, who: { provider: SignInProvider; sub: string; picture?: string }): void {
  const i = user.identities?.find((x) => x.provider === who.provider && x.sub === who.sub);
  if (!i || (i.picture ?? "") === (who.picture ?? "")) return;
  if (who.picture) i.picture = who.picture;
  else delete i.picture;
  persist();
}

export function unlinkIdentity(user: UserRecord, provider: SignInProvider): void {
  user.identities = (user.identities ?? []).filter((i) => i.provider !== provider);
  if (!user.identities.length) delete user.identities;
  persist();
}

/** The account a sign-in name opens: its chosen sign-in name, else the username of an account that never chose one. */
export function findByLogin(name: string): UserRecord | null {
  const n = name.trim().toLowerCase();
  return users.find((u) => (u.login ?? u.username) === n) ?? null;
}

/**
 * What the app calls a person: the name they typed (Settings → Account), else their account's own name. On the server
 * on a Mac the owner's account and its name ("admin") were made by the Mac app, so the owner is called by the name their
 * Creator Toolset account gave (owner-profile.ts), else by this Mac's own user's (CT_OWNER_NAME, set by the Mac app):
 * nobody is called by a name they never chose. Every place that prints a person's name reads it here.
 */
export function shownName(user: UserRecord): string {
  const ofThisMac = user.role === "admin" && serverKind() === "mac" && (ownerName() || process.env.CT_OWNER_NAME?.trim().slice(0, 60));
  return user.displayName || ofThisMac || user.username;
}

/** Settings → Account: what the app calls the person. Empty = the name shownName gives without one. */
export function setDisplayName(user: UserRecord, name: string): void {
  // eslint-disable-next-line no-control-regex
  const n = name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
  if (n) user.displayName = n;
  else delete user.displayName;
  persist();
}

/** Settings → Account: a new sign-in name. The username underneath stays, so nothing filed under it moves. */
export function setLogin(user: UserRecord, name: string): void {
  const n = name.trim().toLowerCase();
  if (n === (user.login ?? user.username)) return;
  if (!USERNAME_RE.test(n)) throw new Error("2–24 characters: lowercase letters, digits, - and _");
  if (n === "workspace" || n === VISITOR.username) throw new Error(`"${n}" is reserved`);
  if (users.some((u) => u !== user && (u.username === n || (u.login ?? u.username) === n))) throw new Error("That name is taken");
  if (n === user.username) delete user.login;
  else user.login = n;
  persist();
}

export function verifyPassword(user: UserRecord, password: string): boolean {
  const attempt = Buffer.from(hashPassword(password, user.salt), "hex");
  const actual = Buffer.from(user.hash, "hex");
  return attempt.length === actual.length && timingSafeEqual(attempt, actual);
}

export function createUser(
  username: string,
  password: string,
  opts: { role?: Role; bootstrap?: boolean } = {},
): UserRecord {
  const name = username.toLowerCase();
  if (!USERNAME_RE.test(name)) throw new Error("Invalid username");
  // "workspace" names the admins' AI providers and their devices (contracts/providers.ts); "visitor" the share-link visitor
  if (name === "workspace" || name === VISITOR.username) throw new Error(`"${name}" is reserved`);
  if (findUser(name) || users.some((u) => u.login === name)) throw new Error("Username already taken");
  // bootstrap must never lock the deployment out over a short APP_SECRET
  if (!opts.bootstrap && password.length < 6) {
    throw new Error("Password must be at least 6 characters");
  }
  const salt = randomBytes(16).toString("hex");
  const role = opts.role ?? "user";
  const user = applyRole(
    {
      username: name,
      salt,
      hash: hashPassword(password, salt),
      role: "user",
      cloud: false,
      // a plug-in's default-off gates start switched off for every account but an admin's, team invites included (plugin.ts gates.defaultOff)
      off: role === "admin" ? [] : pluginDefaultOff(),
      createdAt: Date.now(),
      usage: emptyUsage(),
    },
    role,
  );
  users.push(user);
  rmSync(path.join(GONE_DIR, name), { force: true }); // a name used again is a new account
  persist();
  return user;
}

/** A password a person sets or changes (accounts made by code keep createUser's floor; existing passwords keep working). */
export const PASSWORD_MIN = 10;
export const passwordProblem = (password: string) => (password.length < PASSWORD_MIN ? `Password must be at least ${PASSWORD_MIN} characters` : null);

export function setPassword(user: UserRecord, password: string): void {
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  user.salt = randomBytes(16).toString("hex");
  user.hash = hashPassword(password, user.salt); // also rotates auth cookies
  persist();
  revokeAccount(user.username); // and signs out its phones
}

/** The sign-in code on (`code`) or off (null). `signOut`: a new session stamp, so every other browser signs in again. */
export function setSignInCode(user: UserRecord, code: SignInCode | null, signOut = false): void {
  if (code) user.code = code;
  else delete user.code;
  if (signOut) user.session = randomBytes(16).toString("hex");
  persist();
  if (signOut) revokeAccount(user.username);
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Changes an account's role. The last admin can't be demoted. */
export function setRole(user: UserRecord, role: Role): void {
  if (user.role === "admin" && role !== "admin" && adminCount() <= 1) throw new Error("Can't demote the last admin");
  applyRole(user, role);
  persist();
}

/** Switches apps and plug-in gates off for an account (Admin → Users, or the team owner for a member). */
export function setOff(user: UserRecord, off: (Tool | PluginGateId)[]): void {
  user.off = [...new Set(off)].filter((t) => isTool(t) || isPluginGateId(t) || isRetiredAppId(t));
  persist();
}

/** Sets which apps an account may only read (Settings → Team → Access). */
export function setRead(user: UserRecord, read: unknown[]): void {
  user.read = [...new Set(read.filter(isTool))];
  persist();
}

/** Removes an account from users.json. Its other data goes with it at the caller (admin.ts). */
export function deleteUser(username: string): boolean {
  const i = users.findIndex((u) => u.username === username);
  if (i < 0) return false;
  users.splice(i, 1);
  // the mark that lets the other process, and the sweep (retention.ts), tell deleted from not known yet
  mkdirSync(GONE_DIR, { recursive: true });
  writeFileSync(path.join(GONE_DIR, path.basename(username)), String(Date.now()));
  persist();
  revokeAccount(username);
  return true;
}

/** AI access keys come in two levels: "review" (Review) and "full" (headless: everything the account does). */
export type KeyLevel = "review" | "full";

/** A fresh key of that level, shown once and stored hashed; the old one of the same level stops working. */
export function newApiKey(user: UserRecord, level: KeyLevel = "review"): string {
  const key = `ctk_${randomBytes(24).toString("hex")}`;
  if (level === "full") user.fullKeyHash = sha256(key);
  else user.apiKeyHash = sha256(key);
  user.keyInfo = { ...user.keyInfo, [level]: { at: Date.now(), last4: key.slice(-4) } };
  persist();
  return key;
}

/** A Full key made for one AI app: its own name, so connecting a second AI never turns off the first one's key. */
export interface AiKey {
  id: string;
  name: string;
  hash: string;
  at: number;
  last4: string;
  usedAt?: number;
  /** made by an AI app's sign-in (api/oauth.ts), not by Install: a name it chose itself never touches Install's keys */
  oauth?: true;
  /** the OAuth client (the AI app's registration) that signed in: its next sign-in replaces this key, other clients' keys stay */
  client?: string;
  /** when it stops working (a sign-in's key: OAUTH_KEY_MS, the app signs in again); unset = never */
  expires?: number;
}

/** A sign-in's key lasts 90 days: the AI app has no refresh token, so it signs in again once it has expired. */
const OAUTH_KEY_MS = 90 * 24 * 3600_000;

/** A new Full key for one AI app (`name` is what the page lists, e.g. "Claude Code"); shown once, stored hashed. */
export function newAiKey(user: UserRecord, name: string, oauth = false, replaceKeyId?: string, client?: string): { id: string; key: string } {
  const key = `ctk_${randomBytes(24).toString("hex")}`;
  const id = randomBytes(6).toString("hex");
  const norm = name.trim().slice(0, 60).trim() || "AI app";
  const now = Date.now();
  const same = (k: AiKey) => k.name === norm && !!k.oauth === oauth;
  // Install / sign-in: a key of the same OAuth client goes; another client's key stays until it expires. A key without a
  // client keeps the old rule: an unused (or expired) key of the same name goes. replaceKeyId rotates exactly one key.
  const kept =
    replaceKeyId !== undefined
      ? (user.aiKeys ?? []).filter((k) => k.id !== replaceKeyId)
      : (user.aiKeys ?? []).filter((k) =>
          client !== undefined && k.client !== undefined
            ? k.client !== client && (!k.expires || k.expires > now)
            : !same(k) || (Boolean(k.usedAt) && (!k.expires || k.expires > now)),
        );
  user.aiKeys = [...kept, { id, name: norm, hash: sha256(key), at: now, last4: key.slice(-4), ...(oauth ? { oauth: true as const, expires: now + OAUTH_KEY_MS } : {}), ...(client !== undefined ? { client } : {}) }];
  persist();
  return { id, key };
}

export function dropAiKey(user: UserRecord, id: string): void {
  user.aiKeys = (user.aiKeys ?? []).filter((k) => k.id !== id);
  persist();
}

/** Whether this key is one an AI app got by signing in (api/oauth.ts) or through Connect (api/connect/routes.ts). Such a key speaks MCP only (auth.ts getApiKeyUser). */
export const isAiAppKey = (key: string, names?: readonly string[]): boolean => {
  const hash = sha256(key);
  return users.some((u) => u.aiKeys?.some((k) => k.hash === hash && k.oauth && (!names || names.includes(k.name))));
};

/** The AI apps' keys as the page lists them: never the hash. */
export const aiKeysOf = (user: UserRecord) => (user.aiKeys ?? []).map(({ hash: _hash, ...k }) => k);

/** Turns a key off; making a new one is the only way back. */
export function dropApiKey(user: UserRecord, level: KeyLevel): void {
  if (level === "full") delete user.fullKeyHash;
  else delete user.apiKeyHash;
  if (user.keyInfo) delete user.keyInfo[level];
  persist();
}

/** The keys an account has: on, and what is known about each (keys made before 2026-11-06 know nothing). */
export function apiKeysOf(user: UserRecord): Record<KeyLevel, { at?: number; last4?: string; usedAt?: number } | null> {
  const of = (level: KeyLevel, hash?: string) => (hash ? { ...user.keyInfo?.[level] } : null);
  return { review: of("review", user.apiKeyHash), full: of("full", user.fullKeyHash) };
}

export function userForApiKey(key: string, level: KeyLevel = "review"): UserRecord | null {
  const hash = sha256(key);
  // an AI app's own key is a Full key, so it opens what Review does too
  const named = users.find((u) => u.aiKeys?.some((k) => k.hash === hash));
  if (named) {
    const k = named.aiKeys!.find((x) => x.hash === hash)!;
    // an expired sign-in key answers like an unknown one: boot.ts sends the AI app its sign-in challenge
    if (k.expires && k.expires <= Date.now()) return null;
    if (Date.now() - (k.usedAt ?? 0) > ACTIVE_WRITE_INTERVAL) {
      k.usedAt = Date.now();
      persist();
    }
    return named;
  }
  const user = users.find((u) => (level === "full" ? u.fullKeyHash : u.apiKeyHash) === hash) ?? null;
  // last used, saved at most once a minute
  const info = user?.keyInfo?.[level];
  if (user && Date.now() - (info?.usedAt ?? 0) > ACTIVE_WRITE_INTERVAL) {
    user.keyInfo = { ...user.keyInfo, [level]: { at: info?.at ?? 0, last4: info?.last4 ?? "", usedAt: Date.now() } };
    persist();
    // a new Full key's first use ticks setup's "your AI has Creator Toolset" (api/setup.ts haveFor)
    if (level === "full" && (info?.usedAt ?? 0) < (info?.at ?? 0)) announce(user.username, "setup");
  }
  return user;
}

export function adminCount(): number {
  return users.filter((u) => u.role === "admin").length;
}

export function listUsers(): UserRecord[] {
  return users;
}

/** Tells every admin's open windows that a topic changed: for what every admin is shown (the team's AI, an admin's computer). */
export function announceAdmins(topic: string): void {
  for (const u of users) if (u.role === "admin") announce(u.username, topic);
}

export function bumpUsage(
  username: string,
  patch: Partial<Omit<UserUsage, "lastActiveAt">>,
): void {
  const user = findUser(username);
  if (!user) return; // LOCAL_USER or a just-deleted account
  for (const [k, v] of Object.entries(patch)) {
    const key = k as keyof UserUsage;
    user.usage[key] = (user.usage[key] || 0) + (v || 0);
  }
  user.usage.lastActiveAt = Date.now();
  persist();
}

// lastActiveAt is touched on every authed request — only hit the disk
// when the stored value is more than a minute stale
const ACTIVE_WRITE_INTERVAL = 60_000;

export function touchActive(username: string): void {
  const user = findUser(username);
  if (!user) return;
  const now = Date.now();
  if (now - user.usage.lastActiveAt < ACTIVE_WRITE_INTERVAL) return;
  user.usage.lastActiveAt = now;
  persist();
}

/* bootstrap: guarantee an admin exists whenever auth is active */
if (env.appSecret && adminCount() === 0) {
  const name = USERNAME_RE.test(env.adminUsername)
    ? env.adminUsername
    : "admin";
  const existing = findUser(name);
  if (existing) {
    applyRole(existing, "admin");
    persist();
    console.log(`[users] promoted "${name}" to admin`);
  } else {
    createUser(name, env.appSecret, { role: "admin", bootstrap: true });
    console.log(
      `[users] created admin account "${name}" (password = APP_SECRET)`,
    );
  }
}
