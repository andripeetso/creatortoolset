import { Hono } from "hono";
import { createHash, randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { createSocket } from "node:dgram";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { env, keepsOverRestart, hasTeam, isCloud, serverKind } from "./lib/env";
import { viewAsTarget } from "./lib/view-as";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { COOKIE_TTL_MS, issueSession, resolveToken, revokeSession, sessionById, STANDARD, type ClientMetadata, type SessionRow } from "./lib/clients";
import {
  LOCAL_USER,
  type SessionUser,
  type KeyLevel,
  type UserRecord,
  type SignInProvider,
  bumpUsage,
  createUser,
  shownName,
  findByLogin,
  findUser,
  unlinkIdentity,
  pictureOf,
  aiKeysOf,
  apiKeysOf,
  dropAiKey,
  newAiKey,
  dropApiKey,
  newApiKey,
  setDisplayName,
  setPassword,
  setSignInCode,
  passwordProblem,
  SIGNIN_NAME,
  isSignInProvider,
  isAiAppKey,
  userForApiKey,
  verifyPassword,
  viewOnlyIn,
  listUsers,
} from "./users";
import { INVITE_TOKEN_RE, type InviteInfo } from "../contracts/workspaces";
import { acceptInvite, hasWorkspaceRole, inviteByToken, inviteSignInProblem, isTeamMember, memberIn, workspaceOf } from "./lib/workspaces";
import { tunnelHostname } from "./connect/state";
import { originOf } from "./sign-in";
import { inviteTarget } from "./lib/workshop/workspace";
import { ticketUser } from "./media-ticket";
import { checkCode, clearTries, codeRequired, confirmSecret, mintStep, newSecret, spendStep, stepFor, waitFor, wrongTry } from "./lib/sign-in-code";
import { escHtml, plainPage } from "./lib/plain-page";

/**
 * Account login for public hosting. When APP_SECRET is set, every /api
 * route requires a per-user auth cookie; the client shows a login
 * screen until it succeeds. When APP_SECRET is unset (local use),
 * everything stays open and requests run as a local admin.
 *
 * Cookie: the token of the sign-in's own session (lib/clients.ts, a `browser-cookie` row). Each sign-in is a row:
 * listed in Settings → Computers, revoked by itself, and all of an account's go when its password changes.
 */
export const authApp = new Hono();

/** Hono context vars set by the auth middleware in boot.ts. */
/** `clientSession`: the id of the request's session (lib/clients.ts): a paired device's token, or a sign-in's cookie. */
export type AuthVars = { user: SessionUser; clientSession?: string };

const COOKIE = "cap_auth";
const MAX_AGE = COOKIE_TTL_MS / 1000; // the cookie lasts as long as its session

// One login across subdomains: COOKIE_DOMAIN (e.g. .example.com) sets the cookie on the parent domain so every
// subdomain sees the same session. Unset = a cookie for the exact host only.
const domainAttr = () => (env.cookieDomain ? `; Domain=${env.cookieDomain}` : "");

/** What a one-time link, code or step is made over: the password hash, plus the session stamp once the sign-in code made one (users.ts). A change to either ends them. */
const stamp = (u: UserRecord) => (u.session ? `${u.hash}:${u.session}` : u.hash);

/**
 * The sign-in the cookie carries: its session's row and the account. A browser can hold several cookies by this name
 * (an old one for the parent domain, a newer one for this host) and sends all of them: the first that still works is
 * the session, so an old one never hides a new sign-in. A paired device's token is never read from a cookie: in one it
 * would count as the account itself.
 */
export function cookieSession(cookieHeader: string | undefined): { user: SessionUser; row: SessionRow } | null {
  for (const m of (cookieHeader ?? "").matchAll(new RegExp(`(?:^|;\\s*)${COOKIE}=(cts_[A-Za-z0-9_-]{43})(?=\\s*(?:;|$))`, "g"))) {
    const r = resolveToken(m[1]);
    if (!r.ok || r.row.method !== "browser-cookie") continue;
    const user = findUser(r.row.subject);
    if (user) return { user: sessionOf(user), row: r.row };
  }
  return null;
}

export function getSessionUser(
  cookieHeader: string | undefined,
): SessionUser | null {
  if (!env.appSecret) return LOCAL_USER;
  return cookieSession(cookieHeader)?.user ?? null;
}

export const sessionOf = (user: UserRecord): SessionUser => ({
  username: user.username,
  name: shownName(user),
  role: user.role,
  cloud: user.cloud,
  off: user.role === "admin" ? [] : user.off,
  read: user.role === "admin" ? [] : (user.read ?? []),
});

/**
 * The assistant's job tokens (api/assistant.ts): one per turn, `ctj_…`, 65 min sliding expiry,
 * refreshed on relay heartbeats, tool calls and output via touchJobTokens and revoked when its turn ends. Accepted
 * by boot.ts on /api/mcp alone; the tools it reaches run as its account through `innerCall`. Never a Full key:
 * rotating that would break the account's claude.ai connector.
 * A real server keeps each in its own file, DATA_DIR/job-tokens/<the token's SHA-256>.json, and reads it there: an
 * answer still being written when the server restarts keeps its tools (lib/mac-claude.ts), and the two processes of
 * a deploy's reload see the same tokens and never write over each other. No file holds a token that works. A dev
 * server keeps them in memory (it shares its data folder with a real one: keepsOverRestart).
 */
export const JOB_TOKEN_MS = 65 * 60_000;
type Job = { username: string; turn: string; expires: number };
const inMemory = new Map<string, Job>();
const jobsDir = () => path.join(env.dataDir, "job-tokens");
const jobFile = (key: string) => path.join(jobsDir(), `${key}.json`);
const jobKey = (authorization: string | undefined): string | null => {
  const token = /^Bearer (ctj_[a-f0-9]{48})$/.exec(authorization ?? "")?.[1];
  return token ? createHash("sha256").update(token).digest("hex") : null;
};
const readJob = (file: string): Job | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as Job;
  } catch {
    return undefined; // no such token
  }
};

function setJob(key: string, job: Job): void {
  if (!keepsOverRestart()) return void inMemory.set(key, job);
  mkdirSync(jobsDir(), { recursive: true, mode: 0o700 });
  const tmp = `${jobFile(key)}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(job), { mode: 0o600 });
  renameSync(tmp, jobFile(key));
}
function dropJob(key: string): void {
  inMemory.delete(key);
  if (!keepsOverRestart()) return;
  try {
    unlinkSync(jobFile(key));
  } catch {
    // gone already: another process of this server ended the same turn
  }
}
/** Every token there is, by its key. */
function allJobs(): Array<[string, Job]> {
  if (!keepsOverRestart()) return [...inMemory];
  let names: string[] = [];
  try {
    names = readdirSync(jobsDir());
  } catch {
    return []; // none was ever made
  }
  return names.flatMap((name) => {
    const job = /^[a-f0-9]{64}\.json$/.test(name) ? readJob(path.join(jobsDir(), name)) : undefined;
    return job ? [[name.slice(0, 64), job] as [string, Job]] : [];
  });
}
/** The token's job while it lasts. */
function jobOf(authorization: string | undefined): Job | undefined {
  const key = jobKey(authorization);
  const job = !key ? undefined : keepsOverRestart() ? readJob(jobFile(key)) : inMemory.get(key);
  return job && job.expires > Date.now() ? job : undefined;
}

// Expired credentials cannot authorize a call. Keep the hash of a recoverable
// turn so only its authenticated relay can renew it when it reconnects.
let recoverable: ((job: Job) => boolean) | undefined;
export function onRecoverableJob(check: (job: Job) => boolean): void { recoverable = check; }

export function mintJobToken(username: string, turn: string): string {
  const now = Date.now();
  for (const [k, v] of allJobs()) if (v.expires <= now && !recoverable?.(v)) dropJob(k);
  const token = `ctj_${randomBytes(24).toString("hex")}`;
  setJob(jobKey(`Bearer ${token}`)!, { username, turn, expires: now + JOB_TOKEN_MS });
  return token;
}

/** The turn ended: its token stops working. By turn, since after a restart nothing here knows the token itself. */
export function revokeJobTokens(turn: string): void {
  touched.delete(turn);
  for (const [k, v] of allJobs()) if (v.turn === turn) dropJob(k);
}

/** An active turn keeps its token, including during long tools and approvals. Asked every few seconds, written once a minute. */
const touched = new Map<string, number>();
export function touchJobTokens(turn: string): void {
  const now = Date.now();
  if (now - (touched.get(turn) ?? 0) < 60_000) return;
  touched.set(turn, now);
  for (const [k, v] of allJobs()) if (v.turn === turn) setJob(k, { ...v, expires: now + JOB_TOKEN_MS });
}

/**
 * A chat's run that a Mac keeps past its reply (for work its AI left running) goes on using that reply's token. The
 * tokens of `from` (the chat's earlier replies) become `to`'s, the reply being written now, and last as long as a new
 * one: the tools the run calls then act for the reply that is open, not one that has ended.
 */
export function moveJobTokens(from: Set<string>, to: string): void {
  const now = Date.now();
  for (const [k, v] of allJobs()) if (from.has(v.turn) && v.expires > now) setJob(k, { ...v, turn: to, expires: now + JOB_TOKEN_MS });
}

/** The turn a job token was made for: the assistant's reply id (a scheduled run's reply too). */
export const jobTurn = (authorization: string | undefined): string | null => jobOf(authorization)?.turn ?? null;

export function jobTokenUser(authorization: string | undefined): SessionUser | null {
  const job = jobOf(authorization);
  if (!job) return null;
  const user = findUser(job.username);
  return user ? sessionOf(user) : null;
}

/** The account an in-process MCP tool call runs as (mcp.ts sets it around each call; boot.ts reads it). Outside a tool call it is empty. */
export const innerCall = new AsyncLocalStorage<SessionUser>();

/**
 * `Authorization: Bearer ctk_…` from a script or AI, at one key level (boot.ts decides what each reaches). `path`: the
 * route asked for. A key an AI app got by signing in opens the MCP route and nothing else: the app only ever speaks
 * MCP, and whoever holds a copy of such a key (the Connect broker keeps one to pass requests on) can do no more with it
 * than the app can. The tools' own calls run as the account (innerCall), so they are not held by this.
 */
export function getApiKeyUser(authorization: string | undefined, level: KeyLevel = "review", path?: string): SessionUser | null {
  const key = /^Bearer (ctk_[a-f0-9]{48})$/.exec(authorization ?? "")?.[1];
  if (key && path !== undefined && path !== "/api/mcp" && isAiAppKey(key)) return null;
  const user = key ? userForApiKey(key, level) : null;
  return user && sessionOf(user);
}

const toPublic = (u: SessionUser) => ({
  username: u.username,
  name: u.name ?? u.username,
  role: u.role,
  cloud: u.cloud || u.role === "admin",
  off: u.off,
  read: u.read ?? [],
  ...(u.viewOnly ? { viewOnly: true as const } : {}),
});

const appMade = new Map<string, boolean>();
/**
 * On the server on a Mac: the account's password is still the one the Mac app made (APP_SECRET, shown to nobody). The
 * person has no password to sign in with, change or protect with a code, and signing out would leave a sign-in page
 * they can't pass. Kept per password hash: the check is a slow hash, and /api/auth/check asks on every page.
 */
export function passwordIsAppMade(user: UserRecord): boolean {
  if (serverKind() !== "mac" || !env.appSecret) return false;
  let made = appMade.get(user.hash);
  if (made === undefined) appMade.set(user.hash, (made = verifyPassword(user, env.appSecret)));
  return made;
}

/** Login count for real accounts — lets the client spot a first login. */
const withLogins = (who: SessionUser, c: Context, u = viewOnlyIn(who, c.req.header("user-agent"))) => ({
  ...toPublic(u),
  ...(findUser(u.username) && passwordIsAppMade(findUser(u.username)!) ? { noPassword: true as const } : {}),
  logins: findUser(u.username)?.usage.logins ?? null,
  picture: findUser(u.username) ? pictureOf(findUser(u.username)!) : null,
  // a team member (an admin account too): the pages hide what deletes the owner's footage, which the server refuses them.
  // Teams are hosted only: elsewhere workspaces.json would be made from users.json just to answer this
  ...(hasTeam() && isTeamMember(u.username) ? { member: true as const } : {}),
  // an install without sign-in has one fixed session user: its saved display name comes from its account record
  ...(u.name ? {} : findUser(u.username)?.displayName ? { name: findUser(u.username)!.displayName } : {}),
});

// kind: what this server is (lib/env.ts serverKind); the web shows team, admin and join screens on a Server or Cloud. While a
// platform admin is viewing as an account (view-as, admin.ts), `user` is that account and `viewedBy` the admin.
authApp.get("/check", (c) => {
  // a phone's web view is signed in by its session's media ticket (media-ticket.ts), never by a cookie of its own
  const session = getSessionUser(c.req.header("cookie")) ?? ticketUser(c);
  const viewed = isCloud() && session?.role === "admin" ? viewAsTarget(c.req.header("cookie")) : null;
  const user = viewed ? sessionOf(viewed) : session;
  return c.json({
    required: !!env.appSecret,
    authed: !!user,
    user: user ? withLogins(user, c) : null,
    kind: serverKind(),
    viewedBy: viewed && session ? session.username : null,
    // a team that signs in with Google / Apple, and this account has neither linked yet: link one before anything else
    mustLink: user ? (ruleFor(user.username)?.missing ?? null) : null,
  });
});

// each wrong try also buys a delay; the lock (lib/sign-in-code.ts) stops a guesser
/** The wait after a wrong try. Its tests swap `wait` to read the delay asked for, where they sat each one out. */
export const wrongTryPause = { wait: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)) };

/**
 * No passwords on a hosted server where every account signs in with Google, Apple or GitHub: a password there is only
 * one more thing to guess. A server with any account that has no linked sign-in keeps them for everyone.
 */
export const passwordsOff = (): boolean => {
  if (!hasTeam() || !env.appSecret) return false;
  const all = listUsers();
  return all.length > 0 && all.every((u) => !!u.identities?.length);
};
export const PASSWORDS_OFF = "This server signs in with Google, Apple or GitHub only";

authApp.post("/login", async (c) => {
  if (!env.appSecret) return c.json({ ok: true, user: toPublic(LOCAL_USER) });
  if (passwordsOff()) return c.json({ error: PASSWORDS_OFF }, 403);
  let username = "";
  let password = "";
  try {
    ({ username = "", password = "" } = await c.req.json<{
      username?: string;
      password?: string;
    }>());
  } catch {
    /* fall through to failed compare */
  }
  username = username.trim().toLowerCase();
  const user = username ? findByLogin(username) : null;
  // the lock is per account (a name no account has is held the same way); this Mac's own window is never held or counted
  const mac = fromThisMac(c);
  const key = user?.username ?? `?${username}`;
  const from = clientAddress(c);
  if (!mac && waitFor(key, from)) return locked(c, key, from);
  if (!user || !password || !verifyPassword(user, password)) {
    await wrongTryPause.wait(Math.min((mac ? 1 : wrongTry(key, from)) * 250, 2000));
    return c.json({ error: "Wrong username or password" }, 401);
  }
  // after the password: a wrong guess from the LAN costs its delay and says nothing about the account
  if (password === env.appSecret && localOnly(c)) return c.json({ error: NO_PASSWORD_YET }, 403);
  // checked after the password too, so a wrong guess learns nothing about the team
  const rule = ruleFor(user.username);
  if (rule && !rule.missing) return c.json({ error: `Your team signs in with ${rule.allowed.map(providerLabel).join(" or ")}: use that button`, code: "SIGNIN_RULE" }, 403);
  if (!mac && (user.code || codeRequired())) return codeStep(c, user);
  clearTries(key, from);
  bumpUsage(user.username, { logins: 1 });
  setLoginCookie(c, user);
  return c.json({
    ok: true,
    user: withLogins(sessionOf(user), c),
  });
});

export const providerLabel = (p: SignInProvider) => SIGNIN_NAME[p];

/**
 * The team's sign-in rule for this account (Settings → Team, `Workspace.signInWith`): the providers it must sign in
 * with, and `missing` = it has none of them linked yet, so boot.ts lets it reach only /api/auth until it links one.
 */
export function ruleFor(username: string): { allowed: SignInProvider[]; missing: SignInProvider[] | null } | null {
  const allowed: SignInProvider[] = workspaceOf(username)?.signInWith ?? [];
  if (!allowed.length) return null;
  const linked = findUser(username)?.identities?.some((i) => allowed.includes(i.provider));
  return { allowed, missing: linked ? null : allowed };
}

/**
 * The cookie's Secure flag: when the request came in over HTTPS (the URL, or X-Forwarded-Proto from a proxy in
 * front). A phone on plain http over the LAN would drop a Secure cookie; a forged header only costs its sender.
 */
export const secureAttr = (c: Context) => {
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0].trim() || new URL(c.req.url).protocol.replace(":", "");
  return proto.toLowerCase() === "https" ? "; Secure" : "";
};

/**
 * A new sign-in for the account, as its cookie (`cap_auth=<its session's token>`). `app`: the iPhone app's own
 * (/api/auth/app), a phone's or a tablet's session. Any other sign-in's kind stays unknown: what a browser says of itself
 * (its User-Agent) is kept for the list to show and never decides anything.
 */
export const sessionCookieFor = (username: string, app: boolean, client: Partial<ClientMetadata> = {}): string | null => {
  const user = findUser(username);
  if (!user) return null;
  // `desktop`: only a route says it (the Mac app's sign-ins: through the account, and its window's at /api/auth/app), never a browser
  const deviceType = app ? (client.deviceType === "tablet" ? "tablet" : "mobile") : client.deviceType === "desktop" ? "desktop" : "unknown";
  return `${COOKIE}=${issueSession({ subject: user.username, scopes: [...STANDARD], cookie: true, client: { ...client, deviceType } }).token}`;
};

export const setLoginCookie = (c: Context, user: UserRecord, app = false, client: Partial<ClientMetadata> = {}) => {
  // this browser signs in again: the sign-in it held is replaced, never left listed beside the new one
  const held = cookieSession(c.req.header("cookie"));
  if (held) revokeSession(held.row.id, () => true);
  const userAgent = c.req.header("user-agent")?.slice(0, 200);
  const value = sessionCookieFor(user.username, app, { ...client, ipAddress: clientAddress(c), ...(userAgent ? { userAgent } : {}) })!;
  c.header("Set-Cookie", `${value}; HttpOnly; Path=/; Max-Age=${MAX_AGE}; SameSite=Lax${secureAttr(c)}${domainAttr()}`);
};

const OWN_LOGIN_MS = 10 * 60_000;
const ownLogins = new Map<string, { token: string; until: number }>();
/**
 * The cookie's value for a call this server makes as an account to a service that asks back who it is (GET
 * /api/auth/check): a session of its own, ten minutes, made again when it is nearly over or was revoked, never listed.
 */
export function ownLogin(user: UserRecord, now = Date.now()): string {
  const kept = ownLogins.get(user.username);
  if (kept && kept.until - now > 60_000 && resolveToken(kept.token, now).ok) return kept.token;
  const { token, row } = issueSession({ subject: user.username, scopes: [...STANDARD], cookie: true, own: true, ttlMs: OWN_LOGIN_MS, client: { deviceType: "bot" }, now });
  ownLogins.set(user.username, { token, until: row.expiresAt });
  return token;
}

/** Whether the request's cookie is the iPhone app's own sign-in for this user (/api/auth/app), never a browser's. */
export const isAppSession = (cookieHeader: string | undefined, username: string): boolean => {
  const row = cookieSession(cookieHeader)?.row;
  return row?.subject === username && (row.client.deviceType === "mobile" || row.client.deviceType === "tablet");
};

/**
 * Whether the request is the iPhone app's own: a session whose link was made for a phone or a tablet (the link's
 * kind, auth-clients.ts), or the app's own sign-in (/api/auth/app). The request's session decides alone, as the account
 * gate answers it, so a Mac's, a bot's or a browser's never counts, whatever cookie it sends.
 */
export const isPhoneSession = (c: Context<{ Variables: AuthVars }>, username: string): boolean => {
  const id = c.get("clientSession");
  if (!id) return isAppSession(c.req.header("cookie"), username);
  const row = sessionById(id);
  return row?.subject === username && (row.client.deviceType === "mobile" || row.client.deviceType === "tablet");
};

/**
 * A server on this Mac (CT_LOCAL=1) signs in from another device (a phone, the LAN) only once its owner chose a
 * password: until then the account's password is APP_SECRET, which only the Mac app knows, and that account signs in
 * from this Mac alone. The socket's address decides, never a header (a LAN client writes those itself).
 */
const isLoopback = (c: Context) => {
  const a = peerOf(c);
  return a === "::1" || /^127\./.test(a);
};
/** The socket's address, an IPv4-mapped one as plain IPv4. Empty with no socket (tests): not loopback. */
const peerOf = (c: Context) => {
  try {
    return (getConnInfo(c).remote.address ?? "").replace(/^::ffff:(?=\d+\.)/, "");
  } catch {
    return "";
  }
};
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd][0-9a-f]{2}:)/i;
/** IPv6 by its /64: one network hands out a whole /64, so its addresses count as one. */
const per64 = (a: string) => {
  if (!a.includes(":")) return a;
  const [head = "", tail] = a.toLowerCase().replace(/%.*$/, "").split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const all = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `${all.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":")}::/64`;
};
/**
 * Who a wrong password or code counts against (the lock, lib/sign-in-code.ts). The socket's address, unless the socket
 * is a proxy on this computer (cloudflared, nginx, Caddy) or, off the Mac app's server, on its private network (the
 * Docker kit's Caddy): then the address that proxy wrote. Through this Mac's tunnel that is Cloudflare's
 * CF-Connecting-IP (Cloudflare sets it and drops a caller's own), else the tunnel counts as one address; behind any
 * other proxy it is the last X-Forwarded-For entry, the one the nearest proxy added (Caddy writes the header fresh;
 * nginx appends to it). A caller that reaches the socket itself is its own address whatever it sends, and one behind a
 * proxy can only put entries before the proxy's.
 */
export function clientAddress(c: Context): string {
  const peer = peerOf(c);
  const tunnel = tunnelHostname();
  let a = peer;
  if (isLoopback(c) && tunnel && hostOf(c) === tunnel.toLowerCase()) a = c.req.header("cf-connecting-ip")?.trim() || "tunnel";
  else if (isLoopback(c) || (process.env.TRUST_PROXY === "1" && serverKind() !== "mac" && PRIVATE.test(peer)))
    a = c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() || peer;
  return per64(a.slice(0, 64));
}
/**
 * A request that came through this computer's tunnel (api/connect). cloudflared dials this server from loopback, so the
 * socket says "local"; the tunnel's own headers and its hostname say otherwise. A LAN client can write these headers
 * too, which only makes it count as remote: fail closed.
 */
export const viaTunnel = (c: Context) => {
  const tunnel = tunnelHostname();
  return !!c.req.header("cf-connecting-ip") || !!c.req.header("cf-ray") || (!!tunnel && hostOf(c) === tunnel.toLowerCase());
};
/** The Host the request was addressed to, without port (the request URL is built from it). */
const hostOf = (c: Context) => new URL(c.req.url).hostname.toLowerCase();
/**
 * Whether this request is held to the "own computer" password rule: a server on someone's own computer (CT_LOCAL=1, or
 * one that runs its own tunnel) reached from anywhere but itself. A hosted server is never: there APP_SECRET is the
 * operator's own password, and a CDN in front of it (Cloudflare) puts the same headers on every request as our tunnel.
 */
const ownComputer = () => serverKind() === "mac" || !!tunnelHostname();
/**
 * The Mac app's own window (or a browser on this Mac) signing in to the server the app runs here: CT_LOCAL=1, not
 * hosted, a loopback socket, addressed to loopback, and nothing that says the request was passed on (the tunnel's
 * headers, a proxy's). Neither the sign-in code nor the lock applies to it. A request through the tunnel, a proxy or
 * the network fails one of these; a relay that adds none of them (one the person sets up on this Mac) can't be told apart.
 */
export const fromThisMac = (c: Context) =>
  serverKind() === "mac" &&
  isLoopback(c) &&
  /^(127\.0\.0\.1|localhost|\[::1\])$/.test(hostOf(c)) &&
  !viaTunnel(c) &&
  !["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "via"].some((h) => c.req.header(h) !== undefined);
const localOnly = (c: Context) => (serverKind() === "mac" && !isLoopback(c)) || (ownComputer() && viaTunnel(c));
const remoteRefused = (c: Context, user: UserRecord) => localOnly(c) && !!env.appSecret && verifyPassword(user, env.appSecret);
// another computer or phone asking for a password this one never set: only the phone app opens it, by its link (a
// browser does nothing with that link, src/lib/pairing.ts)
const NO_PASSWORD_YET = "This computer's password isn't set yet. It opens in the Creator Toolset app on a phone: in Creator Toolset on this computer, open Settings → Computers and use Create link.";

/**
 * One-time sign-in links, for a phone (Setup → Add your phone, as a QR code) or another computer. POST mints one for
 * the account signed in here, with `url`: the address a phone can open this server at (null: it listens on this
 * computer only). GET /api/auth/link/<code> asks to confirm; POST on it signs that browser in and goes home. A code works once, within 60 s, and
 * dies with a password change. Kept in memory only and never logged.
 */
export async function phoneOrigin(c: Context): Promise<string | null> {
  const tunnel = tunnelHostname();
  if (tunnel) return `https://${tunnel}`;
  const url = new URL(c.req.url);
  if (!/^(localhost|127\.[\d.]+|\[::1\])$/.test(url.hostname)) {
    return originOf(c);
  }
  const listen = process.env.HOST;
  if (listen && listen !== "0.0.0.0" && listen !== "::") return null;
  // the port this request came in on is the one the server listens on (a Mac app picks its own)
  const lan = await routeAddress();
  return lan ? `http://${lan}:${url.port || "80"}` : null;
}

/**
 * The address this computer reaches its network by (its default route's), not the first interface found: a VPN or a
 * virtual adapter may come first. A UDP socket connects without sending a packet, so the system picks the address.
 * Null when there is no route.
 */
export function routeAddress(): Promise<string | null> {
  return new Promise((resolve) => {
    const s = createSocket("udp4");
    const done = (a: string | null) => {
      s.close();
      resolve(a);
    };
    s.once("error", () => done(null));
    s.connect(53, "192.0.2.1", () => done(s.address().address));
  });
}
const LINK_TTL = 60_000;
const links = new Map<string, { username: string; hash: string; expiresAt: number }>();

// deprecated (connect/contract.md): pairing links and /oauth/token replace it; removed once the phone app has switched
authApp.post("/link", async (c) => {
  // no sign-in on this server: anyone who can reach it is in, so the address alone is the code
  if (!env.appSecret) return c.json({ url: await phoneOrigin(c), path: null, expiresAt: null });
  const me = signedInAccount(c.req.header("cookie"));
  const user = me && findUser(me.username);
  if (!user) return c.json({ error: "Sign in with an account first" }, 401);
  // an own computer whose password is still the app's secret refuses every other device: no code is made that the
  // scan would only be refused for, and the page asks for the password first (the same answer as "listens here only")
  if (ownComputer() && verifyPassword(user, env.appSecret)) return c.json({ url: null, path: null, expiresAt: null });
  const now = Date.now();
  // one live code per account: a new one ends the older ones, so the codes on screen never stack
  for (const [k, v] of links) if (v.expiresAt <= now || v.username === user.username) links.delete(k);
  const code = randomBytes(32).toString("base64url");
  links.set(code, { username: user.username, hash: stamp(user), expiresAt: now + LINK_TTL });
  return c.json({ url: await phoneOrigin(c), path: `/api/auth/link/${code}`, expiresAt: now + LINK_TTL });
});

// GET only shows whose account the link would sign in (a link someone else sent must not sign this browser in unseen);
// the sign-in is the POST below, which a page on another site can't make (boot.ts sameSiteWrites). The code is used there.
const LINK_USED = "This sign-in link has expired or was used. Ask for a new one.";
authApp.get("/link/:code", (c) => {
  const code = c.req.param("code");
  // an app's own request (an iPhone app before it sent the POST) carries none of the browser headers: Sec-Fetch-Mode
  // (absent on plain HTTP LAN origins), Origin, Referer, Accept: text/html, or a Mozilla/* User-Agent. Any browser
  // navigation or cross-site subresource request hits the confirmation page instead of auto-signing in.
  const browser =
    !!c.req.header("sec-fetch-mode") ||
    !!c.req.header("origin") ||
    !!c.req.header("referer") ||
    /\btext\/html\b/i.test(c.req.header("accept") ?? "") ||
    /\bMozilla\//i.test(c.req.header("user-agent") ?? "");
  if (!browser) return signInByLink(c, code);
  const link = links.get(code);
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  const user = link && link.expiresAt > Date.now() ? findUser(link.username) : null;
  if (!user || stamp(user) !== link!.hash) {
    links.delete(code);
    return c.text(LINK_USED, 410);
  }
  if (remoteRefused(c, user)) return c.text(NO_PASSWORD_YET, 403);
  const name = escHtml(shownName(user));
  // the press sends JSON (a page can't send it cross-site); a page that failed reloads and says why
  const press = `<script>document.forms[0].onsubmit=async(e)=>{e.preventDefault();const r=await fetch(e.target.action,{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});location.replace(r.ok?"/":location.href)}</script>`;
  return c.html(
    plainPage(
      "Sign in here?",
      `This browser will sign in to <b>${name}</b> on ${escHtml(new URL(c.req.url).host)}. Not you? Close this page.`,
      `<form method="post" action="/api/auth/link/${code}"><button type="submit">Sign in</button></form>${press}`,
    ),
  );
});

authApp.post("/link/:code", (c) => signInByLink(c, c.req.param("code")));
function signInByLink(c: Context, code: string) {
  const link = links.get(code);
  links.delete(code); // single use, whatever happens next
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  const user = link && link.expiresAt > Date.now() ? findUser(link.username) : null;
  if (!user || stamp(user) !== link!.hash) return c.text(LINK_USED, 410);
  if (remoteRefused(c, user)) return c.text(NO_PASSWORD_YET, 403);
  bumpUsage(user.username, { logins: 1 });
  setLoginCookie(c, user);
  return c.redirect("/", 302);
}

/**
 * A provider sign-in an app started (sign-in.ts, `app=1`): the sign-in ends on the app's own link with a one-time code,
 * and the app swaps it here for its session, POST /api/auth/app { code, verifier }. The app proves it started that
 * sign-in (PKCE, S256): the start took `challenge` = base64url(sha256(verifier)), so a code caught on its way to the
 * app is useless to anyone else. A code works once (any try that names it uses it up, right or wrong), within 60 s,
 * and dies with a password change. Kept in memory only and never logged. Hosted mode only, like the sign-ins that make
 * the codes. The body must be sent as JSON (Content-Type: application/json): a form on another site cannot send that,
 * so a page elsewhere can't use this route to sign a browser in to an account of its choosing. A body sent any other
 * way is not read at all, so it is refused without touching a code.
 */
export const APP_CHALLENGE = /^[A-Za-z0-9_-]{43}$/; // base64url of a sha256

/** What an app says of its device in a sign-in's body (`client`), for the list in Settings: its name, system, model and version; a tablet or a computer when it says so. */
export function clientSaid(raw: unknown): { words: Partial<ClientMetadata>; tablet: boolean; desktop: boolean } {
  const said = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const words: Partial<ClientMetadata> = {};
  for (const k of ["label", "os", "model", "appVersion"] as const) {
    const v = said[k];
    if (typeof v === "string" && v.trim()) words[k] = v.trim().slice(0, 80);
  }
  return { words, tablet: said.deviceType === "tablet", desktop: said.deviceType === "desktop" };
}
const APP_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const appCodes = new Map<string, { username: string; hash: string; challenge: string; expiresAt: number }>();

export function mintAppCode(user: UserRecord, challenge: string): string {
  const now = Date.now();
  for (const [k, v] of appCodes) if (v.expiresAt <= now) appCodes.delete(k);
  const code = randomBytes(32).toString("base64url");
  appCodes.set(code, { username: user.username, hash: stamp(user), challenge, expiresAt: now + LINK_TTL });
  return code;
}

authApp.post("/app", async (c) => {
  if (!hasTeam()) return c.json({ error: "Not Found" }, 404);
  const asJson = /^application\/json\b/i.test(c.req.header("content-type") ?? "");
  const b = asJson ? ((await c.req.json().catch(() => null)) as { code?: unknown; verifier?: unknown; client?: unknown } | null) : null;
  const code = typeof b?.code === "string" ? b.code : "";
  const verifier = typeof b?.verifier === "string" ? b.verifier : "";
  const hit = appCodes.get(code);
  appCodes.delete(code); // single use, whatever happens next
  c.header("Cache-Control", "no-store");
  const proved = !!hit && hit.expiresAt > Date.now() && APP_VERIFIER.test(verifier) && createHash("sha256").update(verifier).digest("base64url") === hit.challenge;
  const user = proved ? findUser(hit.username) : null;
  // one answer for a wrong, used or expired code and a wrong verifier: it says nothing about which
  if (!user || stamp(user) !== hit!.hash) return c.json({ error: "That sign-in code is used or expired" }, 400);
  bumpUsage(user.username, { logins: 1 });
  const said = clientSaid(b?.client);
  // the Mac app's window signs in here too and says it is a computer: its word only gives up a phone's session, so it is taken
  setLoginCookie(c, user, !said.desktop, { ...said.words, ...(said.desktop ? { deviceType: "desktop" as const } : said.tablet ? { deviceType: "tablet" as const } : {}) });
  return c.json({ ok: true, user: withLogins(sessionOf(user), c) });
});

/**
 * A new password for the account signed in here ({ current, password }). The cookie is signed over the password
 * hash, so this session gets a fresh cookie at once; every other session is signed out.
 */
authApp.post("/password", async (c) => {
  const me = signedInAccount(c.req.header("cookie"));
  const user = me && findUser(me.username);
  if (!user) return c.json({ error: "Sign in with an account first" }, 401);
  const b = await c.req.json<{ current?: unknown; password?: unknown }>().catch(() => ({}) as { current?: unknown; password?: unknown });
  if (typeof b.current !== "string" || !verifyPassword(user, b.current)) return c.json({ error: "The current password is wrong" }, 403);
  try {
    setPassword(user, typeof b.password === "string" ? b.password : "");
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
  setLoginCookie(c, user);
  return c.json({ ok: true });
});

/** The account signed in on this browser. */
const signedInAccount = (cookie: string | undefined) => getSessionUser(cookie);

/** Too many wrong tries in a row: no password or code is looked at until the wait is over (lib/sign-in-code.ts). */
const locked = (c: Context, key: string, from: string) => {
  const min = Math.ceil(waitFor(key, from) / 60_000);
  c.header("Retry-After", String(min * 60));
  return c.json({ error: `Too many wrong tries. Try again in ${min} minute${min === 1 ? "" : "s"}.`, code: "LOCKED" }, 429);
};

/**
 * The password was right and the sign-in code is still to come: no cookie, only a step token for POST /api/auth/code.
 * An app that doesn't know this step shows `error` as the reason it can't sign in.
 */
const codeStep = (c: Context, user: UserRecord) => {
  const setup = !user.code;
  c.header("Cache-Control", "no-store");
  return c.json(
    {
      error: setup
        ? "This server asks for a code from an authenticator app. Set it up in a browser, then sign in here with a link from it."
        : "This account asks for a code from an authenticator app, which this app can't take yet. Sign in with a link from a signed-in computer instead.",
      code: setup ? "CODE_SETUP" : "CODE_NEEDED",
      step: mintStep(user.username, stamp(user), setup),
    },
    401,
  );
};

const accountHere = (c: Context) => {
  const me = env.appSecret ? signedInAccount(c.req.header("cookie")) : null;
  return (me && findUser(me.username)) || null;
};
const bodyOf = (c: Context) => c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
const text = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * The code step after a password (POST /api/auth/code { step, code }): the step token from /login or /ticket and the
 * authenticator's code, or a recovery code once. A wrong code counts toward the lock as a wrong password does; the
 * token stays until it signs in or its 5 minutes are up. A setup token takes the first code of the secret
 * /code/new made for it, switches the code on and answers the recovery codes, once.
 */
authApp.post("/code", async (c) => {
  const b = await bodyOf(c);
  const hit = stepFor(b.step);
  const user = hit && findUser(hit.username);
  c.header("Cache-Control", "no-store");
  if (!user || stamp(user) !== hit.stamp) return c.json({ error: "That sign-in expired. Sign in again.", code: "STEP_EXPIRED" }, 401);
  const from = clientAddress(c);
  if (waitFor(user.username, from)) return locked(c, user.username, from);
  const made = hit.setup && !user.code ? confirmSecret(user.username, text(b.code)) : null;
  const next = made?.code ?? (!hit.setup && user.code ? checkCode(user.code, text(b.code)) : null);
  if (!next) {
    await wrongTryPause.wait(Math.min(wrongTry(user.username, from) * 250, 2000));
    return c.json({ error: "Wrong code" }, 401);
  }
  setSignInCode(user, next, !!made);
  spendStep(text(b.step));
  clearTries(user.username, from);
  bumpUsage(user.username, { logins: 1 });
  setLoginCookie(c, user);
  return c.json({ ok: true, user: withLogins(sessionOf(user), c), ...(made ? { recovery: made.recovery } : {}) });
});

/** Settings → Account: whether the code is on, whether this server asks everyone, and whether this is this Mac's own window. */
authApp.get("/code", (c) => {
  const user = accountHere(c);
  if (!user) return c.json({ error: "Sign in with an account first" }, 401);
  return c.json({ on: !!user.code, required: codeRequired(), mac: fromThisMac(c) });
});

/**
 * A secret to scan (POST /api/auth/code/new): for the account signed in here, or a setup token's account. Never for an
 * account that has a code: switching it off comes first. Kept 10 minutes, until a first code confirms it.
 */
authApp.post("/code/new", async (c) => {
  const b = await bodyOf(c);
  const hit = b.step === undefined ? null : stepFor(b.step);
  const user = b.step === undefined ? accountHere(c) : hit?.setup ? findUser(hit.username) : null;
  if (!user || (hit && stamp(user) !== hit.stamp)) return c.json({ error: "Sign in with an account first" }, 401);
  if (user.code) return c.json({ error: "The sign-in code is on already" }, 409);
  c.header("Cache-Control", "no-store");
  return c.json(newSecret(user.username, `${user.login ?? user.username}@${hostOf(c)}`));
});

/** Switches the code on with the first code of the new secret. Every other browser is signed out; this one keeps going. */
authApp.post("/code/on", async (c) => {
  const user = accountHere(c);
  if (!user) return c.json({ error: "Sign in with an account first" }, 401);
  if (user.code) return c.json({ error: "The sign-in code is on already" }, 409);
  const made = confirmSecret(user.username, text((await bodyOf(c)).code));
  if (!made) return c.json({ error: "Wrong code" }, 400);
  setSignInCode(user, made.code, true);
  setLoginCookie(c, user);
  c.header("Cache-Control", "no-store");
  return c.json({ ok: true, recovery: made.recovery });
});

/** Switches it off with a current code or a recovery code. This Mac's own window needs neither: the way back from a lost phone. */
authApp.post("/code/off", async (c) => {
  const user = accountHere(c);
  if (!user) return c.json({ error: "Sign in with an account first" }, 401);
  if (!user.code) return c.json({ ok: true });
  if (codeRequired()) return c.json({ error: "A sign-in code is required on this server" }, 400);
  if (!fromThisMac(c)) {
    const from = clientAddress(c);
    if (waitFor(user.username, from)) return locked(c, user.username, from);
    if (!checkCode(user.code, text((await bodyOf(c)).code))) {
      wrongTry(user.username, from);
      return c.json({ error: "Wrong code" }, 400);
    }
  }
  setSignInCode(user, null);
  return c.json({ ok: true });
});

/** Settings → Account: the name the app calls you. The username underneath never changes: your files are filed under it. */
authApp.get("/account", (c) => {
  const me = signedInAccount(c.req.header("cookie"));
  const user = me && findUser(me.username);
  if (!user) return c.json({ error: "Sign in with an account first" }, 401);
  const signins = (user.identities ?? []).map((i) => ({ provider: i.provider, email: i.email, name: i.name ?? "", picture: i.picture ?? null }));
  return c.json({
    username: user.username,
    name: user.displayName ?? "",
    login: user.login ?? user.username,
    identities: signins.map((s) => s.provider),
    signins,
    picture: pictureOf(user),
  });
});

authApp.patch("/account", async (c) => {
  const me = signedInAccount(c.req.header("cookie"));
  const user = me && findUser(me.username);
  if (!user) return c.json({ error: "Sign in with an account first" }, 401);
  const b = (await c.req.json().catch(() => ({}))) as { name?: unknown };
  if (typeof b.name === "string") setDisplayName(user, b.name);
  return c.json({ ok: true, user: withLogins(sessionOf(user), c) });
});

/**
 * Invite links, /join/<token> (contracts/workspaces.ts). Hosted mode only: boot.ts mounts this app under /api/auth
 * there. Public, the token is the key. GET says which team; POST joins as the account signed in here, or makes a new
 * account (username + password), signs it in and joins it. A first Google, Apple or GitHub sign-in started on the join
 * page makes the account and joins it too (sign-in.ts finish). A new account starts with the plug-ins' default-off gates
 * (createUser), so a member never gets a plug-in's default-off gate by joining.
 */
export const inviteApp = new Hono();

inviteApp.get("/invite/:token", async (c) => {
  const token = c.req.param("token");
  const found = INVITE_TOKEN_RE.test(token) ? inviteByToken(token) : null;
  if (!found) return c.json({ error: "This invite link is not valid. Ask for a new one." }, 404);
  const me = signedInAccount(c.req.header("cookie"));
  const server = new URL(originOf(c)).host;
  const owner = found.workspace.members.find((m) => m.role === "owner")?.username ?? found.invite.createdBy;
  const target = await inviteTarget(owner, found.invite.workspaces, server);
  const member = !!me && !!memberIn(found.workspace, me.username);
  const missing = me && member ? found.invite.workspaces?.filter((id) => !hasWorkspaceRole(me.username, id, "viewer")) : undefined;
  const info: InviteInfo = {
    workspace: found.workspace.name,
    target,
    server,
    invitedBy: findUser(found.invite.createdBy)?.displayName || found.invite.createdBy,
    expired: found.invite.expiresAt <= Date.now(),
    used: found.used,
    ...(found.workspace.signInWith?.length ? { signInWith: found.workspace.signInWith } : {}),
    signedInAs: me?.username ?? null,
    member,
    ...(missing?.length ? { missingWorkspaces: await inviteTarget(owner, missing, "the workspaces in this invite") } : {}),
    ...(me && !member && inviteSignInProblem(found.workspace, findUser(me.username)?.identities) ? { needsLink: true } : {}),
  };
  return c.json(info);
});

inviteApp.post("/invite/:token", async (c) => {
  const token = c.req.param("token");
  const me = signedInAccount(c.req.header("cookie"));
  let user: UserRecord | null = me ? findUser(me.username) : null;
  // the only await is the body: the invite is checked after it, and nothing awaits between that check and the join,
  // so a revoke or expiry can't land in between and leave a new account signed in that never joins
  const b: { username?: unknown; password?: unknown; name?: unknown } = user ? {} : await c.req.json<{ username?: unknown; password?: unknown; name?: unknown }>().catch(() => ({}));
  const found = INVITE_TOKEN_RE.test(token) ? inviteByToken(token) : null;
  if (!found) return c.json({ error: "This invite link is not valid. Ask for a new one." }, 404);
  if (user && memberIn(found.workspace, user.username)) return c.json({ ok: true, username: user.username });
  if (found.closed) return c.json({ error: found.closed }, 410);
  const signInProblem = inviteSignInProblem(found.workspace, user?.identities);
  if (signInProblem) return c.json({ error: signInProblem }, 403);
  if (!user) {
    if (passwordsOff()) return c.json({ error: PASSWORDS_OFF }, 403);
    const username = typeof b.username === "string" ? b.username.trim().toLowerCase() : "";
    const password = typeof b.password === "string" ? b.password : "";
    try {
      const problem = passwordProblem(password);
      if (problem) throw new Error(problem);
      user = createUser(username, password, { role: found.workspace.plan === "team" ? "team" : "user" });
      if (typeof b.name === "string") setDisplayName(user, b.name); // what the team sees (Settings → Account changes it)
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
    // a server that asks everyone for a sign-in code: the new account signs in with its password and sets one up
    if (!codeRequired()) {
      setLoginCookie(c, user);
      bumpUsage(user.username, { logins: 1 });
    }
  }
  try {
    acceptInvite(token, user.username);
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 410);
  }
  return c.json({ ok: true, username: user.username });
});

/**
 * The account the access-key routes act for. A solo install (no APP_SECRET) has no sign-in and no account record until
 * something writes one: its one account (LOCAL_USER) is made here, so its keys work without sign-in.
 */
function keyAccount(cookie: string | undefined) {
  const session = getSessionUser(cookie);
  if (!session) return null;
  const user = findUser(session.username);
  if (user || env.appSecret) return user;
  return createUser(LOCAL_USER.username, randomBytes(24).toString("base64url"), { role: "admin" });
}

/** This account's AI access keys: which are on, when each was made and last used, its last 4 characters. */
authApp.get("/api-key", (c) => {
  const user = keyAccount(c.req.header("cookie"));
  if (!user) return c.json({ error: "Sign in with an account first" }, 401);
  return c.json({ ...apiKeysOf(user), ai: aiKeysOf(user) });
});

/** Turns one key off: an AI app's (?id=) or a level's (?level=full|review). */
authApp.delete("/api-key", (c) => {
  const user = keyAccount(c.req.header("cookie"));
  if (!user) return c.json({ error: "Sign in with an account first" }, 401);
  const id = c.req.query("id");
  if (id) dropAiKey(user, id);
  else dropApiKey(user, c.req.query("level") === "full" ? "full" : "review");
  return c.json({ ...apiKeysOf(user), ai: aiKeysOf(user) });
});

/** Settings → Account → Sign-ins: disconnects a Google, Apple or GitHub sign-in (hosted only, the one place the page lists them; a team's required provider can't be removed). */
authApp.delete("/identity/:provider", (c) => {
  if (!hasTeam()) return c.json({ error: "Not Found" }, 404);
  const session = getSessionUser(c.req.header("cookie"));
  const user = session && findUser(session.username);
  if (!user) return c.json({ error: "Sign in with an account first" }, 401);
  const provider = c.req.param("provider");
  if (!isSignInProvider(provider)) return c.json({ error: "Unknown sign-in" }, 404);
  const rule = ruleFor(user.username);
  const left = (user.identities ?? []).filter((i) => i.provider !== provider && rule?.allowed.includes(i.provider));
  if (rule?.allowed.includes(provider) && !left.length) {
    return c.json({ error: `Your team signs in with ${rule.allowed.map(providerLabel).join(" or ")}: add another of them first` }, 400);
  }
  unlinkIdentity(user, provider);
  return c.json({ ok: true });
});

/** A new AI access key for this account (body `{ level: "full" }` for the Full key); the old one of that level stops working. */
authApp.post("/api-key", async (c) => {
  const user = keyAccount(c.req.header("cookie"));
  if (!user) return c.json({ error: "Sign in with an account first" }, 401);
  const body = (await c.req.json().catch(() => null)) as { level?: unknown; name?: unknown } | null;
  // `name`: a key of its own for one AI app (Headless access); the others keep working
  if (typeof body?.name === "string") return c.json(newAiKey(user, body.name));
  return c.json({ key: newApiKey(user, body?.level === "full" ? "full" : "review") });
});

authApp.post("/logout", (c) => {
  // this sign-in ends: a copy of its cookie opens nothing. The account's others are listed in Settings → Computers
  const held = cookieSession(c.req.header("cookie"));
  if (held) revokeSession(held.row.id, () => true);
  const secure = secureAttr(c);
  c.header(
    "Set-Cookie",
    `${COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${secure}${domainAttr()}`,
  );
  return c.json({ ok: true });
});
