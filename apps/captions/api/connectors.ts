import { Hono } from "hono";
import { escHtml, plainPage } from "./lib/plain-page";
import type { Context } from "hono";
import { getSessionUser, sessionOf, type AuthVars } from "./auth";
import { env } from "./lib/env";
import { hasKey } from "./my-keys";
import { LOGINS, PLATFORMS, type ConnectorsView, type OwnInstagram, type LoginKind, type SocialPlatform, type SocialVideo } from "../contracts/connectors";
import { accountsFromGrant, finishLogin, freshToken, loginUrl, pullAccount, refreshGrant } from "./lib/connectors/platforms";
import { checkLinkedPages, publishingAccounts } from "./lib/connectors/linked-page";
import { issuerFor, loginsHere, serviceRedeem, serviceRefresh, serviceStart, viaService, type Issuer } from "./lib/connectors/signin-service";
import { sessionSources } from "./lib/connectors/provider";
import { printPosts } from "./lib/connectors/prints";
import { findAccount, newState, patchAccount, publicAccount, readConnectors, removeAccount, saveAccounts, type StoredAccount } from "./lib/connectors/store";
import { publicApifyStatus, readApify } from "./lib/instagram/apify";
import { mineUsesGraph } from "./lib/instagram/graph";
import { addLoginAccount, allAccounts } from "./instagram";
import { accountProjects, getWorkspace, syncInstagramPrimary } from "./lib/workshop/workspace";
import { currentWorkspaceId } from "./lib/workspace-scope";
import { announce } from "./lib/sync";
import { findUser, listUsers, LOCAL_USER, type SessionUser } from "./users";
import { originOf } from "./sign-in";

/**
 * Settings → Connectors: each person connects their own social accounts. Logins (Meta, Google,
 * TikTok) read their own numbers through our registered apps; anything else is read by handle on their own Apify
 * token, so we never pay for anyone's scraping. Tokens stay in $DATA_DIR/connectors/<user>.json.
 */
export const connectorsApp = new Hono<{ Variables: AuthVars }>();

const KINDS: LoginKind[] = ["meta", "google", "tiktok"];
const STATE_MS = 15 * 60_000;
const states = new Map<string, { user: string; kind: LoginKind; issuer: Issuer; projectId?: string; verifier?: string; at: number; back: string; want?: SocialPlatform; reconnect?: string }>();
type Fresh = Parameters<typeof saveAccounts>[1][number];
/** Different platforms can finish in separate tabs. Show one picker at a time, oldest first. */
const picks = new Map<string, { id: string; user: string; at: number; platform?: SocialPlatform; projectId?: string; options: Fresh[] }>();
const slot = (user: string, projectId?: string, platform?: SocialPlatform) => JSON.stringify([user, projectId, platform]);
const pickOf = (user: string, projectId?: string, all = false, id?: string) => {
  for (const p of picks.values()) {
    if (p.user === user && (all || p.projectId === projectId) && (!id || p.id === id) && Date.now() - p.at < STATE_MS) return p;
  }
};
const destination = async (c: Context<{ Variables: AuthVars }>) => c.req.query("projectId") || await currentWorkspaceId(c.get("user"));
const accountKey = (a: Fresh) => `${a.platform}:${a.platformId}`;

async function moved(user: string, account: StoredAccount) {
  if (account.platform !== "instagram" || !account.analyzerId) return;
  await syncInstagramPrimary(user, account.key);
  announce(user, "workshop");
  announce(user, "instagram");
}

const nobody = (u: SessionUser) => u.role === "visitor";

/** Where a login sends people back: PUBLIC_ORIGIN in production (the apps register this exact URL), else this host. */
function redirectFor(c: Context, kind: LoginKind): string {
  return `${originOf(c)}/api/connectors/callback/${kind}`;
}

async function view(c: Context<{ Variables: AuthVars }>): Promise<ConnectorsView> {
  const user = c.get("user");
  const apify = publicApifyStatus(await readApify(user.username));
  const projectId = await destination(c);
  const all = c.req.query("all") === "1";
  const here = (a: { projectId?: string }) => all || a.projectId === projectId;
  const accounts = publishingAccounts(user.username);
  const pick = pickOf(user.username, projectId, all);
  return {
    // known without asking the sign-in service: it is asked when the person presses Add (/apps/:kind), never for a list
    logins: loginsHere(),
    viaService: viaService(),
    instagram: (await ownInstagram(user.username)).filter(here),
    apify: { configured: apify.configured, valid: apify.valid },
    youtubeKey: hasKey(user, "YOUTUBE_API_KEY"),
    accounts: accounts.filter(here).map(publicAccount),
    // Only Settings needs to offer an explicit move. Other workspaces' posts and reports stay out of this view.
    ...(!all && c.req.query("manage") === "1" ? { elsewhere: accounts.filter((a) => !here(a) && a.via === "login").map(
      ({ key, platform, platformId, projectId, handle, name, avatar }) => ({ key, platform, platformId, projectId, handle, name, avatar }),
    ) } : {}),
    ...(pick ? { choose: { id: pick.id, platform: pick.platform, projectId: pick.projectId, options: pick.options.map(({ platform, platformId, handle, name, avatar, stats }) => ({ platform, platformId, handle, name, avatar, followers: stats?.followers })) } } : {}),
    extras: { sessions: sessionSources() },
  };
}

/** The person's own Instagram in the Analyzer: the account marked Mine and each one a project links as its Instagram. */
async function ownInstagram(username: string): Promise<OwnInstagram[]> {
  const links = await accountProjects(username);
  return (await allAccounts())
    .filter((a) => a.owner === username && (a.mine || links.has(a.id)))
    .map((a) => ({ id: a.id, handle: a.username, followers: a.counts.followers, mine: !!a.mine, signedIn: mineUsesGraph(a), projectId: links.get(a.id) }));
}

connectorsApp.get("/", async (c) => c.json(await view(c)));

/**
 * Is this platform's sign-in on, asked when a person presses Add: this server's own app (.env; the keys never leave it)
 * answers at once, else the sign-in service is asked whether it offers the platform.
 */
connectorsApp.get("/apps/:kind", async (c) => {
  const kind = c.req.param("kind") as LoginKind;
  if (nobody(c.get("user"))) return c.json({ error: "Sign in to add a social account" }, 403);
  if (!KINDS.includes(kind)) return c.json({ error: "Unknown sign-in" }, 404);
  return c.json({ on: !!(await issuerFor(kind)) });
});

/** TikTok's "verify URL ownership" file, at the site's root (boot.ts mounts this before the app). .env: TIKTOK_VERIFY_FILE + TIKTOK_VERIFY_CONTENT. */
export function tiktokVerifyFile(name: string): string | null {
  const file = process.env.TIKTOK_VERIFY_FILE?.trim();
  const content = process.env.TIKTOK_VERIFY_CONTENT?.trim();
  return file && content && file === name ? content : null;
}

/** GET opens sign-in. POST gives the app the same one-use URL to copy, so another browser needs no session here. */
connectorsApp.on(["GET", "POST"], "/login/:kind", async (c) => {
  const user = c.get("user");
  const kind = c.req.param("kind") as LoginKind;
  if (nobody(user)) return c.json({ error: "Sign in to add a social account" }, 403);
  if (!KINDS.includes(kind)) return c.json({ error: "Unknown sign-in" }, 404);
  const issuer = await issuerFor(kind);
  if (!issuer) return c.json({ error: `${LOGINS.find((l) => l.id === kind)!.label} sign-in is not set up on this server` }, 409);
  const state = newState();
  // the service's start page, or the platform's own login with this server's app
  const { url, verifier } = issuer === "service" ? serviceStart(kind, redirectFor(c, kind), state) : loginUrl(kind, redirectFor(c, kind), state);
  for (const [k, v] of states) if (Date.now() - v.at > STATE_MS) states.delete(k);
  for (const [k, v] of picks) if (Date.now() - v.at > STATE_MS) picks.delete(k);
  const rawBack = c.req.query("back");
  const back = rawBack && /^\/(?![/\\])/.test(rawBack) ? rawBack : "/settings/connectors";
  // a new account goes to the workspace the sign-in was started in, when that is one of this person's
  const asked = c.req.query("projectId");
  if (asked && !(await getWorkspace(user)).projects.some((p) => p.id === asked)) return c.json({ error: "Workspace not found" }, 404);
  const projectId = asked || await currentWorkspaceId(user);
  // the row's Add that started it: only that platform's accounts are added (a Meta sign-in returns Pages and Instagram both)
  const want = PLATFORMS.find((p) => p.id === c.req.query("platform") && p.login === kind)?.id;
  const reconnect = c.req.query("reconnect");
  if (reconnect) {
    const account = findAccount(user.username, reconnect);
    if (!account || account.platform !== want || account.projectId !== projectId) return c.json({ error: "Account not found in this workspace" }, 404);
  }
  states.set(state, { user: user.username, kind, issuer, projectId, verifier, at: Date.now(), back, want, reconnect });
  c.header("Cache-Control", "no-store");
  return c.req.method === "POST" ? c.json({ url }) : c.redirect(url);
});

/**
 * The platform's (or the sign-in service's) way back. Mounted before the account gate (boot.ts): the Mac app opens a
 * sign-in in the computer's browser (platforms refuse sign-in inside an app's web view), where this server's session
 * cookie is not. The state names the account that started it (single use, 15 minutes), so the account is saved for
 * that person either way; a browser without their session gets a page that sends them back to the app.
 */
export const connectorsCallbackApp = new Hono();

connectorsCallbackApp.get("/callback/:kind", async (c) => {
  const st = states.get(c.req.query("state") ?? "");
  const kind = c.req.param("kind") as LoginKind;
  // the browser that started it has the person's session: back to Settings with the result; any other gets a page
  // (an own computer with no sign-in opens Settings in any browser)
  const who = getSessionUser(c.req.header("cookie"));
  const here = !env.appSecret || (st ? who?.username === st.user : !!who);
  const to = st?.back ?? "/settings/connectors";
  const page = (html: string, status: 200 | 400 | 403 = 200) => {
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "frame-ancestors 'none'");
    c.header("Cache-Control", "no-store");
    return c.html(html, status);
  };
  const back = (q: string) => {
    if (here) return c.redirect(`${to}${to.includes("?") ? "&" : "?"}${q}`);
    const p = new URLSearchParams(q);
    if (p.get("pick")) return page(plainPage("Choose an account", "Choose which account to add in Creator Toolset. This tab can be closed."));
    return p.get("connected") ? page(plainPage("Connected", "The account is in Settings → Social accounts. This tab can be closed.")) : page(plainPage("Not connected", escHtml(p.get("error") ?? "")), 400);
  };
  if (!st || st.kind !== kind || Date.now() - st.at > STATE_MS) return back(`error=${encodeURIComponent("The sign-in expired")}`);
  if (env.appSecret && who && who.username !== st.user) {
    return page(plainPage("Not connected", "This sign-in was started by another account."), 403);
  }
  const user = st.user;
  states.delete(c.req.query("state")!);
  const denied = c.req.query("error_description") || c.req.query("error");
  if (denied) return back(`error=${encodeURIComponent(denied)}`);
  try {
    // through the service the platform's code was swapped on the site: this install redeems its ticket with the verifier
    const got = st.issuer === "service" ? await accountsFromGrant(kind, await serviceRedeem(c.req.query("ticket") ?? "", st.verifier!)) : await finishLogin(kind, c.req.query("code") ?? "", redirectFor(c, kind), st.verifier);
    // connectedAt is this sign-in's moment, also for an account that was connected before: the page that started it
    // (often in another window: the Mac app sends the sign-in to the computer's browser) knows by it that it finished
    const fresh = got.map((a) => ({ ...a, connectedAt: Date.now(), issuer: st.issuer, loginStatus: "connected" as const, pullError: undefined, ...(st.projectId ? { projectId: st.projectId } : {}) }));
    // A Meta grant can include Pages and Instagram accounts in several workspaces. Do not write or
    // start a pull for any of them until the requested platform and the person's choice are known.
    const options = fresh.filter((a) => (!st.want || a.platform === st.want) && (!st.reconnect || accountKey(a) === st.reconnect));
    if (!options.length) {
      if (st.want === "instagram") throw new Error("Instagram account not found. Sign in again and select both the professional Instagram account and its linked Facebook Page in Meta.");
      if (st.want === "facebook") throw new Error("Facebook Page not found. Sign in again and choose Edit previous settings in Meta to select the Page.");
      throw new Error(`${PLATFORMS.find((p) => p.id === st.want)?.label ?? "Social"} account not found in this sign-in`);
    }
    const elsewhere = options.some((a) => {
      const old = findAccount(user, accountKey(a));
      return old && old.projectId !== st.projectId;
    });
    if (st.reconnect && (elsewhere || !findAccount(user, st.reconnect))) throw new Error("Account changed. Try again.");
    const key = slot(user, st.projectId, st.want);
    if (elsewhere || new Set(options.map((a) => a.platform)).size < options.length) {
      picks.set(key, { user, id: newState(), at: Date.now(), platform: st.want, projectId: st.projectId, options });
      announce(user, "connectors");
      return back("pick=1");
    }
    if (!st.reconnect) picks.delete(key);
    const saved = saveAccounts(user, options);
    announce(user, "connectors");
    for (const a of saved) void pullOne(user, a.key);
    return back(`connected=${saved.length}`);
  } catch (e) {
    return back(`error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}`);
  }
});

/** A choice belongs to one workspace and one sign-in. An older window cannot consume a newer choice. */
connectorsApp.on(["POST", "DELETE"], "/choose", async (c) => {
  const user = c.get("user").username;
  const projectId = await destination(c);
  const body = (await c.req.json().catch(() => null)) as { key?: unknown; keys?: unknown; moveFrom?: unknown } | null;
  const id = c.req.query("choice");
  const pending = pickOf(user, projectId, false, id);
  if (!pending) {
    if (id && pickOf(user, projectId)) return c.json({ error: "Sign-in changed. Try again." }, 409);
    return c.req.method === "DELETE" ? c.json({ ok: true }) : c.json({ error: "Account not found" }, 404);
  }
  const key = slot(user, projectId, pending.platform);
  if (c.req.method === "DELETE") {
    picks.delete(key);
    announce(user, "connectors");
    return c.json({ ok: true });
  }
  const many = Array.isArray(body?.keys);
  const wanted = new Set(Array.isArray(body?.keys) ? body.keys : [body?.key]);
  if (!wanted.size) return c.json({ error: "Choose at least one account" }, 400);
  const selected = pending.options.filter((a) => wanted.has(accountKey(a)));
  if (selected.length !== wanted.size) return c.json({ error: "Account not found" }, 404);
  const from = body?.moveFrom;
  if (from !== undefined && (many || !projectId || (from !== null && typeof from !== "string")))
    return c.json({ error: "Choose one account to move" }, 400);
  const saved = saveAccounts(user, selected, from);
  if (!saved.length) return c.json({ error: "Workspace changed. Try again." }, 409);
  picks.delete(key);
  if (from !== undefined) await moved(user, saved[0]!);
  announce(user, "connectors");
  for (const a of saved) void pullOne(user, a.key);
  return many ? c.json({ accounts: saved.map(publicAccount) }, 201) : c.json(publicAccount(saved[0]!), 201);
});

/** Add an account by handle, read on the user's own Apify token (public numbers). Instagram handles go to the Analyzer. */
connectorsApp.post("/handles", async (c) => {
  const user = c.get("user");
  if (nobody(user)) return c.json({ error: "Sign in to add a social account" }, 403);
  const body = (await c.req.json().catch(() => null)) as { platform?: unknown; handle?: unknown; projectId?: unknown } | null;
  const platform = PLATFORMS.find((p) => p.id === body?.platform)?.id;
  const handle = typeof body?.handle === "string" ? body.handle.trim().replace(/^@/, "").replace(/^https?:\/\/[^/]+\/@?/, "").replace(/[/?#].*$/, "") : "";
  if (!platform || !/^[\w.-]{1,100}$/.test(handle)) return c.json({ error: "Needs a platform and a handle" }, 400);
  if (platform === "instagram") return c.json({ error: "Instagram handles go in the Content Analyzer" }, 400);
  const projectId = typeof body?.projectId === "string" && body.projectId ? body.projectId : await currentWorkspaceId(user);
  const [a] = saveAccounts(user.username, [{ platform, platformId: handle.toLowerCase(), handle, via: "apify", projectId }]);
  if (!a) return c.json({ error: "This account belongs to another workspace" }, 409);
  void pullOne(user, a!.key);
  return c.json(publicAccount({ ...a!, pulling: true }), 201);
});

connectorsApp.patch("/accounts/:key", async (c) => {
  const user = c.get("user");
  const body = (await c.req.json().catch(() => null)) as { projectId?: unknown; moveFrom?: unknown } | null;
  if (!body || !("projectId" in body)) return c.json({ error: "Nothing to change" }, 400);
  const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined;
  if (body.moveFrom !== undefined && (findAccount(user.username, c.req.param("key"))?.projectId ?? null) !== body.moveFrom)
    return c.json({ error: "Workspace changed. Try again." }, 409);
  const a = patchAccount(user.username, c.req.param("key"), { projectId });
  if (!a) return c.json({ error: "Not found" }, 404);
  await Promise.all([moved(user.username, a), checkLinkedPages(user.username, a.key)]);
  const current = publishingAccounts(user.username).find((account) => account.key === a.key);
  return current ? c.json(publicAccount(current)) : c.json({ error: "Not found" }, 404);
});

connectorsApp.post("/accounts/:key/pull", async (c) => {
  const user = c.get("user");
  const a = findAccount(user.username, c.req.param("key"));
  if (!a) return c.json({ error: "Not found" }, 404);
  void pullOne(user, a.key);
  return c.json(publicAccount({ ...a, pulling: true }));
});

connectorsApp.delete("/accounts/:key", (c) => (removeAccount(c.get("user").username, c.req.param("key")) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404)));

const pulling = new Map<string, StoredAccount>();

/**
 * Read one account now. An Instagram login is also handed to the Analyzer once (its deep view: catalog, comments);
 * the numbers and posts come from the login itself, through the reader registry, with or without the Analyzer.
 */
async function pullOne(user: SessionUser | string, key: string): Promise<void> {
  const name = typeof user === "string" ? user : user.username;
  const a = findAccount(name, key);
  if (!a) return;
  const id = `${name}/${key}`;
  const running = pulling.get(id);
  if (running && running.connectedAt === a.connectedAt && running.token === a.token && running.refresh === a.refresh &&
      (running.projectId === a.projectId || a.refresh)) return;
  pulling.set(id, a);
  if (a.platform === "facebook" || a.platform === "instagram") void checkLinkedPages(name, key);
  // A slower read (or token renewal) from before a reconnect must never overwrite the new sign-in.
  const current = () => {
    const now = findAccount(name, key);
    return pulling.get(id) === a && now?.connectedAt === a.connectedAt && now.projectId === a.projectId;
  };
  try {
    if (a.platform === "instagram" && !a.analyzerId) {
      const rec = typeof user === "string" ? findUser(user) : null;
      const who = typeof user !== "string" ? user : rec ? sessionOf(rec) : user === LOCAL_USER.username ? LOCAL_USER : null;
      const analyzerId = who ? await addLoginAccount(who, a.handle, a.projectId) : undefined;
      if (!current()) return;
      if (analyzerId) {
        const linked = patchAccount(name, key, { analyzerId });
        if (linked) await moved(name, linked);
        if (!current()) return;
      }
    }
    if (a.via === "login" && a.expiresAt && a.expiresAt <= Date.now() && !a.refresh) {
      patchAccount(name, key, { loginStatus: "needs_reconnect", pullError: "Sign-in expired", pulledAt: Date.now() });
      return;
    }
    const fresh = a.via === "login" ? await freshToken(a, a.issuer === "service" ? serviceRefresh : refreshGrant) : {};
    // A move keeps the login. Save its rotated credentials even when the old workspace's read is obsolete.
    const now = findAccount(name, key);
    if (pulling.get(id) !== a || !now || now.connectedAt !== a.connectedAt || now.token !== a.token || now.refresh !== a.refresh) return;
    if (fresh.token !== a.token || fresh.refresh !== a.refresh) patchAccount(name, key, fresh);
    if (now.projectId !== a.projectId) return;
    const got = await pullAccount({ ...a, ...fresh } as StoredAccount, name);
    if (!current()) return;
    patchAccount(name, key, { stats: got.stats, posts: got.posts.sort((x, y) => y.at - x.at).slice(0, 100), ...(got.videos ? { videos: got.videos } : {}), ...(got.snapshots ? { snapshots: got.snapshots } : {}), ...(got.daily ? { daily: got.daily } : {}), name: got.name || a.name, avatar: got.avatar || a.avatar, pulledAt: Date.now(), pullError: undefined, loginStatus: "connected" });
    // the posts' videos are fingerprinted while their media URLs are fresh (in the background, like the Analyzer hand-off)
    void printPosts(name, key);
  } catch (e) {
    if (!current()) return;
    patchAccount(name, key, { pullError: (e instanceof Error ? e.message : String(e)).slice(0, 300), pulledAt: Date.now(), loginStatus: "error" });
  } finally {
    if (pulling.get(id) === a) pulling.delete(id);
    // the numbers (or the reason there are none) are in: the open windows read the list again
    announce(name, "connectors");
  }
}

/** Logins are read every 12 hours (free, official APIs); handles only when asked (each run costs the user's Apify). */
const EVERY_MS = 12 * 60 * 60_000;
export function startConnectorPulls(): void {
  if (process.env.NODE_ENV === "test") return;
  // Check existing connections after an upgrade, even when their analytics were just refreshed.
  const owners = env.appSecret ? listUsers() : [LOCAL_USER];
  for (const u of owners) void checkLinkedPages(u.username);
  setInterval(() => {
    for (const u of listUsers())
      for (const a of readConnectors(u.username).accounts)
        if (a.via === "login" && a.loginStatus !== "needs_reconnect" && Date.now() - (a.pulledAt ?? 0) > EVERY_MS) void pullOne(u.username, a.key);
  }, 60 * 60_000).unref();
}

const KIND_LABEL: Record<string, string> = { SHORTS: "Shorts", VIDEO_ON_DEMAND: "Long videos", LIVE_STREAM: "Live streams" };

/** A channel's every video, grouped by kind (Shorts, long videos, live streams) with the newest videos' retention at 25, 50 and 75% of the length. */
function videosFile(title: string, videos: SocialVideo[]): string {
  const kinds = new Map<string, SocialVideo[]>();
  for (const v of videos) kinds.set(v.kind, [...(kinds.get(v.kind) ?? []), v]);
  const sum = (vs: SocialVideo[], k: "views" | "watchMinutes") => vs.reduce((n, v) => n + (v[k] ?? 0), 0).toLocaleString("en-US");
  const summary = [...kinds].map(([k, vs]) => `${KIND_LABEL[k] ?? k}: ${vs.length} videos, ${sum(vs, "views")} views, ${sum(vs, "watchMinutes")} watch minutes`);
  // the first retention point at or past the share of the video, as the watch ratio (1 = the audience's average)
  const at = (v: SocialVideo, share: number) => v.retention?.find((r) => r.elapsed >= share)?.watch?.toFixed(2) ?? "";
  const rows = videos.map((v) => `| ${KIND_LABEL[v.kind] ?? v.kind} | ${v.views ?? ""} | ${v.watchMinutes ?? ""} | ${v.averageViewSeconds ?? ""} | ${v.averageViewPercent ?? ""} | ${v.likes ?? ""} | ${v.comments ?? ""} | ${v.shares ?? ""} | ${at(v, 0.25)} | ${at(v, 0.5)} | ${at(v, 0.75)} | https://www.youtube.com/watch?v=${v.id} |`);
  return `${title} · every video, all time\n${summary.join("\n")}\n\nRetention columns: the audience watch ratio 25%, 50% and 75% into the video, newest videos only.\n\n| kind | views | watch min | avg view s | avg view % | likes | comments | shares | ret 25% | ret 50% | ret 75% | link |\n|---|---|---|---|---|---|---|---|---|---|---|---|\n${rows.join("\n")}\n`;
}

/** The project's connected channels for the Workshop folder: numbers and recent posts, newest first. */
export function channelFiles(username: string, projectId?: string): Record<string, string> {
  if (!projectId) return {};
  const files: Record<string, string> = {};
  const mine = readConnectors(username).accounts.filter((a) => a.projectId === projectId && a.platform !== "instagram" && (a.posts?.length || a.videos?.length));
  for (const a of mine) {
    const s = a.stats ?? {};
    const head = [s.followers !== undefined ? `${s.followers.toLocaleString("en-US")} followers` : "", s.views !== undefined ? `${s.views.toLocaleString("en-US")} views all time` : "", a.pulledAt ? `read ${new Date(a.pulledAt).toISOString().slice(0, 10)}` : ""].filter(Boolean).join(" · ");
    const base = `channels/${a.platform}-${a.handle.replace(/[^\w.-]/g, "_")}`;
    const title = `# ${PLATFORMS.find((p) => p.id === a.platform)!.label} @${a.handle}${a.name ? ` (${a.name})` : ""}`;
    const rows = (a.posts ?? []).map((p) => `| ${new Date(p.at).toISOString().slice(0, 10)} | ${p.views ?? ""} | ${p.likes ?? ""} | ${p.comments ?? ""} | ${p.shares ?? ""} | ${p.text.replace(/\s+/g, " ").replace(/\|/g, "/").slice(0, 140)} | ${p.url ?? ""} |`);
    if (a.posts?.length) files[`${base}.md`] = `${title}\n${head}\n\n| date | views | likes | comments | shares | text | link |\n|---|---|---|---|---|---|---|\n${rows.join("\n")}\n`;
    if (a.videos?.length) files[`${base}-videos.md`] = videosFile(title, a.videos);
  }
  return files;
}

export type { SocialPlatform };
