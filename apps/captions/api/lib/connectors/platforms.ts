import { recordService } from "../service-usage";
import { createHash, randomBytes } from "node:crypto";
import type { LoginKind, SocialPlatform, SocialPost, SocialStats, SocialVideo } from "../../../contracts/connectors";
import { apifyRun } from "../instagram/apify";
import { nextAccountDaily } from "../instagram/account-insights";
import { businessDiscoveryOn, fetchBusinessDiscovery, fetchMineAccountStats, fetchMineCatalog, fetchMineProfile, META_VERSION, withGraphCreds } from "../instagram/graph";
import { keyFor } from "../../my-keys";
import { readerFor, registerReader } from "./provider";
import { mergeSnapshots, type AccountDay, type StoredAccount, type VideoSnapshot } from "./store";

/**
 * The logins and the pulls.
 * Endpoints checked 2026-11-06 against Meta (Graph v27.0, Facebook Login manual flow), Google (OAuth web server
 * flow, YouTube Data v3, YouTube Analytics v2) and TikTok (Login Kit v2, Display API). A login needs its app on
 * our side: META_APP_ID/SECRET, GOOGLE_CLIENT_ID/SECRET, TIKTOK_CLIENT_KEY/SECRET. Without one the login is hidden
 * and the platform is still readable by handle through the user's own Apify token.
 */

/** The Meta Graph API version every Meta call uses (connector logins, pulls and the Instagram Graph reader). */
export { META_VERSION };
const META = `https://graph.facebook.com/${META_VERSION}`;
const TIMEOUT = 60_000;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const time = (v: unknown): number => {
  const n = typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(str(v));
  return Number.isFinite(n) ? n : 0;
};

export function appFor(kind: LoginKind): { id: string; secret: string; configId?: string } | null {
  const [id, secret] =
    kind === "meta" ? [process.env.META_APP_ID, process.env.META_APP_SECRET] : kind === "google" ? [process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET] : [process.env.TIKTOK_CLIENT_KEY, process.env.TIKTOK_CLIENT_SECRET];
  if (!id?.trim() || !secret?.trim()) return null;
  // a Business-type Meta app names its permissions in a configuration (META_CONFIG_ID) instead of scopes
  const configId = kind === "meta" ? (process.env.META_CONFIG_ID?.trim() || process.env.META_LOGIN_CONFIG_ID?.trim()) : "";
  return { id: id.trim(), secret: secret.trim(), ...(configId ? { configId } : {}) };
}

async function getJson(url: string | URL, init?: RequestInit): Promise<Rec> {
  const res = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(TIMEOUT) });
  const body = (await res.json().catch(() => ({}))) as Rec;
  if (!res.ok || (isRec(body.error) && body.error.code !== "ok")) {
    const e = isRec(body.error) ? str(body.error.message) || str(body.error.code) : str(body.error_description) || str(body.error);
    throw new Error(e || `HTTP ${res.status}`, { cause: isRec(body.error) ? body.error.code : undefined });
  }
  return body;
}

const form = (params: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(params),
});

/* ---- starting a login ---- */

const META_SCOPES = ["pages_show_list", "pages_read_engagement", "pages_read_user_content", "read_insights", "business_management", "instagram_basic", "instagram_manage_insights", "instagram_manage_comments"];
/** Asked for only with META_PUBLISH=1: Meta refuses the whole sign-in when its app doesn't have them. */
const META_PUBLISH_SCOPES = ["instagram_content_publish", "pages_manage_posts"];
const YOUTUBE_UPLOAD = "https://www.googleapis.com/auth/youtube.upload";
const GOOGLE_SCOPES = [YOUTUBE_UPLOAD, "https://www.googleapis.com/auth/youtube.readonly", "https://www.googleapis.com/auth/yt-analytics.readonly"];
const TIKTOK_SCOPES = ["user.info.basic", "user.info.profile", "user.info.stats", "video.list"];

/** The login page to send the user to, and the PKCE verifier to keep with the state (TikTok). */
export function loginUrl(kind: LoginKind, redirect: string, state: string): { url: string; verifier?: string } {
  const app = appFor(kind);
  if (!app) throw new Error("This sign-in is not set up on the server");
  if (kind === "meta") {
    const u = new URL(`https://www.facebook.com/${META_VERSION}/dialog/oauth`);
    // a Business-type app's "Facebook Login for Business" names its permissions in a configuration (config_id), not scope
    const extra = process.env.META_SOCIAL === "1" ? ["instagram_manage_messages", "pages_messaging", "pages_manage_metadata", "ads_read"] : [];
    const which = app.configId ? { config_id: app.configId } : { scope: [...META_SCOPES, ...extra, ...(process.env.META_PUBLISH === "1" ? META_PUBLISH_SCOPES : [])].join(",") };
    Object.entries({ client_id: app.id, redirect_uri: redirect, state, ...which, response_type: "code" }).forEach(([k, v]) => u.searchParams.set(k, v));
    return { url: u.toString() };
  }
  if (kind === "google") {
    const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    Object.entries({ client_id: app.id, redirect_uri: redirect, state, scope: GOOGLE_SCOPES.join(" "), response_type: "code", access_type: "offline", prompt: "select_account consent", include_granted_scopes: "true" }).forEach(([k, v]) =>
      u.searchParams.set(k, v),
    );
    return { url: u.toString() };
  }
  // TikTok's docs disagree on PKCE for web; sending it is accepted either way (hex SHA-256, their desktop rule)
  const verifier = randomBytes(32).toString("hex");
  const u = new URL("https://www.tiktok.com/v2/auth/authorize/");
  Object.entries({ client_key: app.id, redirect_uri: redirect, state, scope: TIKTOK_SCOPES.join(","), response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("hex"), code_challenge_method: "S256" }).forEach(([k, v]) =>
    u.searchParams.set(k, v),
  );
  return { url: u.toString(), verifier };
}

type NewAccount = Omit<StoredAccount, "key" | "connectedAt">;

/* ---- the steps that need the app's secret: a login's code for its tokens, and renewing them ---- */

/** A platform's token answer, the fields the accounts are made from. Meta's is already the long-lived user token. */
export interface Grant {
  access_token: string;
  scope?: string;
  refresh_token?: string;
  expires_in?: number;
  /** TikTok's id for the user. */
  open_id?: string;
}

const grantOf = (t: Rec): Grant => ({
  access_token: str(t.access_token),
  ...(str(t.scope) ? { scope: str(t.scope) } : {}),
  ...(str(t.refresh_token) ? { refresh_token: str(t.refresh_token) } : {}),
  ...(num(t.expires_in) !== undefined ? { expires_in: num(t.expires_in) } : {}),
  ...(str(t.open_id) ? { open_id: str(t.open_id) } : {}),
});

/** The login's code for its tokens, with this server's own app. */
export async function exchangeCode(kind: LoginKind, code: string, redirect: string, verifier?: string): Promise<Grant> {
  const app = appFor(kind);
  if (!app) throw new Error("This sign-in is not set up on the server");
  if (kind === "meta") {
    const short = await getJson(`${META}/oauth/access_token?${new URLSearchParams({ client_id: app.id, client_secret: app.secret, redirect_uri: redirect, code })}`);
    return grantOf(await getJson(`${META}/oauth/access_token?${new URLSearchParams({ grant_type: "fb_exchange_token", client_id: app.id, client_secret: app.secret, fb_exchange_token: str(short.access_token) })}`));
  }
  if (kind === "google") return grantOf(await getJson("https://oauth2.googleapis.com/token", form({ client_id: app.id, client_secret: app.secret, code, grant_type: "authorization_code", redirect_uri: redirect })));
  return grantOf(await getJson("https://open.tiktokapis.com/v2/oauth/token/", form({ client_key: app.id, client_secret: app.secret, code, grant_type: "authorization_code", redirect_uri: redirect, ...(verifier ? { code_verifier: verifier } : {}) })));
}

/** New tokens for a login's refresh token, with this server's own app (Google: an hour; TikTok: two hours and a new refresh token every time). */
export async function refreshGrant(kind: "google" | "tiktok", refresh: string): Promise<Grant> {
  const app = appFor(kind);
  if (!app) throw new Error("The sign-in's app is not on this server");
  if (kind === "google") return grantOf(await getJson("https://oauth2.googleapis.com/token", form({ client_id: app.id, client_secret: app.secret, refresh_token: refresh, grant_type: "refresh_token" })));
  return grantOf(await getJson("https://open.tiktokapis.com/v2/oauth/token/", form({ client_key: app.id, client_secret: app.secret, grant_type: "refresh_token", refresh_token: refresh })));
}

/* ---- finishing a login: the accounts its tokens give (no secret needed from here on) ---- */

export async function finishLogin(kind: LoginKind, code: string, redirect: string, verifier?: string): Promise<NewAccount[]> {
  return accountsFromGrant(kind, await exchangeCode(kind, code, redirect, verifier));
}

/** Follow only the cursor, never a returned URL (which may include credentials). */
async function* metaRows(token: string, edge: string, fields: string, signal: AbortSignal, first?: Rec) {
  const query = new URLSearchParams({ limit: "100" });
  if (fields) query.set("fields", fields);
  const seen = new Set<string>();
  for (;;) {
    const result = first ?? await getJson(`${META}/${edge}?${query}`, { headers: { Authorization: `Bearer ${token}` }, signal });
    first = undefined;
    if (!Array.isArray(result.data) || !result.data.every(isRec)) throw new Error("Incomplete Meta response");
    yield* result.data as Rec[];
    const paging = result.paging;
    if (paging == null) return;
    if (!isRec(paging)) throw new Error("Incomplete Meta pagination");
    if (!paging.next) return;
    const after = (isRec(paging.cursors) && str(paging.cursors.after)) || new URL(str(paging.next)).searchParams.get("after");
    if (!after || seen.has(after)) throw new Error("Incomplete Meta pagination");
    seen.add(after);
    query.set("after", after);
  }
}

/** An unavailable or malformed permission list cannot establish that a scope was revoked. */
async function metaPermissions(token: string, signal: AbortSignal) {
  const granted = new Set<string>();
  let listed = false;
  for await (const p of metaRows(token, "me/permissions", "", signal)) {
    if (typeof p.permission !== "string" || !p.permission || !["granted", "declined", "expired"].includes(str(p.status))) return;
    listed = true;
    if (p.status === "granted") granted.add(p.permission);
  }
  return listed ? granted : undefined;
}

const pageTasks = (p: Rec) => Array.isArray(p.tasks) && p.tasks.every((task) => typeof task === "string")
  ? p.tasks.map((task) => task.replace(/^PROFILE_PLUS_/, "")) : undefined;
const pageScopes = ["pages_show_list", "pages_manage_posts", "pages_read_engagement"];

/** Some Pages are only reachable through a business portfolio. Its two Page lists paginate independently. */
async function* portfolioPages(token: string, fields: string, signal: AbortSignal) {
  const edges = ["owned_pages", "client_pages"];
  const nested = edges.map((edge) => `${edge}.limit(100){${fields}}`).join(",");
  for await (const business of metaRows(token, "me/businesses", `id,${nested}`, signal)) {
    for (const edge of edges) {
      const pages = business[edge];
      if (pages == null) continue;
      if (!isRec(pages)) throw new Error("Incomplete portfolio response");
      yield* metaRows(token, `${encodeURIComponent(str(business.id))}/${edge}`, fields, signal, pages);
    }
  }
}

async function* metaPages(token: string, fields: string, signal: AbortSignal) {
  yield* metaRows(token, "me/accounts", `${fields},tasks`, signal);
  try {
    yield* portfolioPages(token, `${fields},tasks`, signal);
  } catch (e) {
    // A portfolio that rejects the tasks field can still be connected for analytics.
    if (!(e instanceof Error && e.cause === 100)) throw e;
    yield* portfolioPages(token, fields, signal);
  }
}

/** null means access was denied or the link is gone. An inconclusive lookup leaves the last verified link alone. */
export async function linkedPageForPublishing(token: string, instagramId: string) {
  const signal = AbortSignal.timeout(5_000);
  try {
    const permissions = await metaPermissions(token, signal);
    if (!permissions) return;
    if (!pageScopes.every((scope) => permissions.has(scope))) return null;
    let incomplete = false;
    for await (const p of metaPages(token, "id,instagram_business_account{id},access_token", signal)) {
      const ig = p.instagram_business_account;
      if (!str(p.id) || (ig != null && (!isRec(ig) || !str(ig.id)))) {
        incomplete = true;
        continue;
      }
      if (!isRec(ig) || str(ig.id) !== instagramId) continue;
      const tasks = pageTasks(p);
      if (tasks && !tasks.includes("CREATE_CONTENT")) return null;
      if (tasks && str(p.access_token)) return { id: str(p.id), token: str(p.access_token) };
      incomplete = true; // a second listing of the Page may have both tasks and token
    }
    return incomplete ? undefined : null;
  } catch (e) {
    if (e instanceof Error && e.cause === 190) return null;
    return;
  }
}

export async function accountsFromGrant(kind: LoginKind, t: Grant): Promise<NewAccount[]> {
  if (kind === "meta") {
    const long = t;
    const fields = "id,name,username,access_token,followers_count,picture{url},instagram_business_account{id,username,name,profile_picture_url,followers_count,media_count}";
    const pending = metaPermissions(long.access_token, AbortSignal.timeout(5_000)).catch(() => undefined);
    const pages = new Map<string, Rec>();
    try {
      for await (const page of metaPages(long.access_token, fields, AbortSignal.timeout(TIMEOUT))) {
        const id = str(page.id);
        if (!id || !str(page.access_token)) continue;
        const previous = pages.get(id);
        if (!previous || (!pageTasks(previous) && pageTasks(page))) pages.set(id, page);
      }
    } catch (e) {
      // A portfolio lookup may be unavailable even when direct Page access works.
      if (!pages.size || (e instanceof Error && e.cause === 190)) throw e;
    }
    const permissions = await pending;
    const permission = (allowed: boolean | undefined, ...names: string[]): NewAccount["publishingPermission"] => {
      if (allowed === false || permissions && names.some((name) => !permissions.has(name))) return "missing";
      return allowed && permissions ? "granted" : undefined;
    };
    const out: NewAccount[] = [];
    for (const p of pages.values()) {
      const token = str(p.access_token); // a Page token from a long-lived user token does not expire
      // Login permissions cover the app. Tasks can differ for each Page, and business listings may omit them.
      const tasks = pageTasks(p);
      const adsToken = permissions?.has("ads_read") ? long.access_token : undefined;
      const canCreate = tasks?.includes("CREATE_CONTENT");
      const facebook = permission(canCreate, ...pageScopes);
      const instagram = permission(canCreate || tasks?.includes("MANAGE"), "instagram_content_publish", "instagram_basic", "pages_read_engagement");
      const instagramPublishing = instagram === "missing" ? undefined : {
        token: long.access_token, expiresAt: long.expires_in ? Date.now() + long.expires_in * 1000 : undefined,
      };
      const pic = isRec(p.picture) && isRec(p.picture.data) ? str(p.picture.data.url) : undefined;
      out.push({ platform: "facebook", platformId: str(p.id), handle: str(p.username) || str(p.name), name: str(p.name), avatar: pic, via: "login", token, adsToken, messaging: permissions?.has("pages_messaging"), adReporting: permissions?.has("ads_read"), publishingPermission: facebook, stats: { followers: num(p.followers_count) } });
      const ig = isRec(p.instagram_business_account) ? p.instagram_business_account : null;
      if (ig) out.push({ platform: "instagram", platformId: str(ig.id), handle: str(ig.username), name: str(ig.name), avatar: str(ig.profile_picture_url) || undefined, via: "login", token, adsToken, messaging: permissions?.has("instagram_manage_messages"), adReporting: permissions?.has("ads_read"), instagramPublishing, publishingPermission: instagram, stats: { followers: num(ig.followers_count), posts: num(ig.media_count) } });
    }
    if (!out.length) throw new Error("No Facebook Pages available. Sign in with a profile that manages the Page and select it under “Opt in to current Pages only” in Meta.");
    return out;
  }
  if (kind === "google") {
    const token = t.access_token;
    const ch = await getJson("https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&mine=true", { headers: { Authorization: `Bearer ${token}` } });
    const items = Array.isArray(ch.items) ? ch.items.filter(isRec) : [];
    if (!items.length) throw new Error("The Google account has no YouTube channel");
    const uploading = t.scope?.split(/\s+/).includes(YOUTUBE_UPLOAD);
    return items.map((c) => {
      const sn = isRec(c.snippet) ? c.snippet : {};
      return {
        platform: "youtube" as const,
        platformId: str(c.id),
        handle: str(sn.customUrl).replace(/^@/, "") || str(sn.title),
        name: str(sn.title),
        avatar: isRec(sn.thumbnails) && isRec(sn.thumbnails.default) ? str(sn.thumbnails.default.url) : undefined,
        via: "login" as const,
        token,
        publishingPermission: uploading ? ("granted" as const) : ("missing" as const),
        refresh: t.refresh_token,
        expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000,
      };
    });
  }
  const token = t.access_token;
  const me = await tiktokUser(token);
  return [{ platform: "tiktok", platformId: t.open_id || me.id, handle: me.handle, name: me.name, avatar: me.avatar, via: "login", token, refresh: t.refresh_token, expiresAt: Date.now() + (t.expires_in ?? 7200) * 1000 }];
}

/**
 * A login's token, renewed when it is about to run out, by the app that issued it: this server's own, or the sign-in
 * service's (a token one app issued only renews there).
 */
export async function freshToken(a: StoredAccount, renew: (kind: "google" | "tiktok", refresh: string) => Promise<Grant> = refreshGrant): Promise<Pick<StoredAccount, "token" | "refresh" | "expiresAt">> {
  if (!a.expiresAt || a.expiresAt - Date.now() > 5 * 60_000 || !a.refresh) return { token: a.token, refresh: a.refresh, expiresAt: a.expiresAt };
  const kind = a.platform === "youtube" ? "google" : "tiktok";
  const t = await renew(kind, a.refresh);
  return { token: t.access_token, refresh: t.refresh_token || a.refresh, expiresAt: Date.now() + (t.expires_in ?? (kind === "google" ? 3600 : 7200)) * 1000 };
}

/* ---- pulls ---- */

export interface Pulled {
  stats: SocialStats;
  posts: SocialPost[];
  name?: string;
  avatar?: string;
  /** A login's full report set, rows keyed by each report's dimension and metric names (YouTube). A report the platform withholds is absent. */
  reports?: Partial<Record<YtReportId, Rec[]>>;
  /** Every video's analytics (YouTube), kept on the account. Absent when the videos report is withheld. */
  videos?: SocialVideo[];
  /** The account's snapshot history with this pull's day added (TikTok). Replaces the stored history as a whole. */
  snapshots?: VideoSnapshot[];
  /** The account's daily insights with this pull's days added (Instagram login). Replaces the stored history as a whole. */
  daily?: AccountDay[];
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const DAYS = 28;

/**
 * The Page's daily series: Meta metric name → the key it fills in `SocialStats.days`. Each one is its own call, and a
 * series Meta refuses (retired) or has no values for is left out, so its key is missing on the days, never 0.
 */
const PAGE_SERIES = [
  ["page_media_view", "views"],
  ["page_follows", "followersGained"],
  ["page_post_engagements", "engagements"],
  ["page_video_views", "videoViews"],
] as const;

async function tiktokUser(token: string) {
  const fields = "open_id,avatar_url,display_name,username,follower_count,following_count,likes_count,video_count";
  const r = await getJson(`https://open.tiktokapis.com/v2/user/info/?fields=${fields}`, { headers: { Authorization: `Bearer ${token}` } });
  const u = isRec(r.data) && isRec(r.data.user) ? r.data.user : {};
  return {
    id: str(u.open_id),
    handle: str(u.username) || str(u.display_name),
    name: str(u.display_name),
    avatar: str(u.avatar_url) || undefined,
    stats: { followers: num(u.follower_count), following: num(u.following_count), likes: num(u.likes_count), posts: num(u.video_count) } as SocialStats,
  };
}

async function pullFacebook(a: StoredAccount): Promise<Pulled> {
  const q = (p: Record<string, string>) => new URLSearchParams({ ...p, access_token: a.token ?? "" });
  const page = await getJson(`${META}/${a.platformId}?${q({ fields: "name,username,followers_count,picture{url}" })}`);
  const posts = await getJson(`${META}/${a.platformId}/posts?${q({ fields: "id,message,created_time,permalink_url,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)", limit: "50" })}`);
  const until = Math.floor(Date.now() / 1000);
  const days = new Map<string, NonNullable<SocialStats["days"]>[number]>();
  // one metric at a time: Meta retires Page metrics often, and one gone must not lose the others
  for (const [metric, key] of PAGE_SERIES) {
    const r = await getJson(`${META}/${a.platformId}/insights?${q({ metric, period: "day", since: String(until - DAYS * 86400), until: String(until) })}`).catch(() => null);
    for (const row of r && Array.isArray(r.data) ? r.data.filter(isRec) : [])
      for (const v of Array.isArray(row.values) ? row.values.filter(isRec) : []) {
        const n = num(v.value);
        if (n === undefined) continue;
        const day = isoDay(time(v.end_time));
        days.set(day, { ...(days.get(day) ?? { day }), [key]: n });
      }
  }
  const total = (v: unknown) => (isRec(v) && isRec(v.summary) ? num(v.summary.total_count) : undefined);
  return {
    name: str(page.name),
    avatar: isRec(page.picture) && isRec(page.picture.data) ? str(page.picture.data.url) : undefined,
    stats: { followers: num(page.followers_count), days: [...days.values()].sort((x, y) => x.day.localeCompare(y.day)) },
    posts: (Array.isArray(posts.data) ? posts.data.filter(isRec) : []).map((p) => ({
      id: str(p.id),
      url: str(p.permalink_url) || undefined,
      at: time(p.created_time),
      text: str(p.message),
      likes: total(p.reactions),
      comments: total(p.comments),
      shares: isRec(p.shares) ? num(p.shares.count) : undefined,
    })),
  };
}

const isoDuration = (v: string) => {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(v);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : undefined;
};

/** One YouTube Analytics report: the API's dimension and metric names, its sort, and its row limit. */
export interface YtReport {
  dimensions: string[];
  metrics: string[];
  /** A metric or dimension name; a leading "-" sorts descending. */
  sort: string;
  /** Row limit for a ranked report (the API takes up to 200). */
  maxResults?: number;
  /** Rows wanted in all: a ranked report past `maxResults` is paged with startIndex up to this. */
  cap?: number;
}

/** Where the channel's videos report starts: before any channel could have a video, so it covers the whole channel. */
const YT_LIFETIME_START = "2005-01-01";

/**
 * The channel's own report set (`ids=channel==MINE`). Each one is a combination the Analytics API takes for channel
 * reports: a day series sorted by day, or a ranked list with a row limit. Revenue metrics need the monetary scope, so
 * they are not here.
 */
export const YT_REPORTS = {
  day: { dimensions: ["day"], metrics: ["views", "estimatedMinutesWatched", "subscribersGained", "subscribersLost", "likes", "dislikes", "comments", "shares", "averageViewDuration", "averageViewPercentage"], sort: "day" },
  // every video, Shorts and long videos told apart by creatorContentType (paged 200 at a time, up to 500 videos)
  videos: { dimensions: ["video", "creatorContentType"], metrics: ["views", "estimatedMinutesWatched", "averageViewDuration", "averageViewPercentage", "likes", "comments", "shares", "subscribersGained"], sort: "-views", maxResults: 200, cap: 500 },
  traffic: { dimensions: ["insightTrafficSourceType"], metrics: ["views", "estimatedMinutesWatched"], sort: "-views", maxResults: 25 },
  countries: { dimensions: ["country"], metrics: ["views", "estimatedMinutesWatched", "averageViewDuration", "subscribersGained"], sort: "-views", maxResults: 25 },
  devices: { dimensions: ["deviceType"], metrics: ["views", "estimatedMinutesWatched"], sort: "-views", maxResults: 25 },
  subscribed: { dimensions: ["subscribedStatus"], metrics: ["views", "estimatedMinutesWatched", "averageViewDuration"], sort: "-views", maxResults: 25 },
  audience: { dimensions: ["ageGroup", "gender"], metrics: ["viewerPercentage"], sort: "-viewerPercentage", maxResults: 50 },
} satisfies Record<string, YtReport>;
export type YtReportId = keyof typeof YT_REPORTS;

/** One video's audience retention at each point of its length. Asked one video at a time (the `video` filter). */
export const YT_RETENTION: YtReport = { dimensions: ["elapsedVideoTimeRatio"], metrics: ["audienceWatchRatio", "relativeRetentionPerformance"], sort: "elapsedVideoTimeRatio" };

/** The query for one report over [start, end] (YYYY-MM-DD). `from` is the 1-based startIndex, `video` one video's id. */
export function ytReportParams(r: YtReport, start: string, end: string, o: { from?: number; video?: string } = {}): URLSearchParams {
  return new URLSearchParams({
    ids: "channel==MINE",
    startDate: start,
    endDate: end,
    dimensions: r.dimensions.join(","),
    metrics: r.metrics.join(","),
    sort: r.sort,
    ...(r.maxResults ? { maxResults: String(r.maxResults) } : {}),
    ...(o.from && o.from > 1 ? { startIndex: String(o.from) } : {}),
    ...(o.video ? { filters: `video==${o.video}` } : {}),
  });
}

/** A report's rows keyed by name: the API returns each row's dimensions, then its metrics, in the order asked. */
function ytRows(r: YtReport, rep: Rec): Rec[] {
  const cols = [...r.dimensions, ...r.metrics];
  return (Array.isArray(rep.rows) ? rep.rows : []).filter(Array.isArray).map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
}

/** Every row of a report: a ranked one is paged `maxResults` at a time until `cap` rows or a short page. Undefined when the first page is withheld. */
async function ytAllRows(r: YtReport, start: string, end: string, h: RequestInit): Promise<Rec[] | undefined> {
  const size = r.maxResults ?? 0;
  const all: unknown[] = [];
  for (let from = 1; ; from += size) {
    // a later page that fails keeps the rows before it
    const rep = await getJson(`https://youtubeanalytics.googleapis.com/v2/reports?${ytReportParams(r, start, end, { from })}`, h).catch(() => null);
    if (!rep) return from === 1 ? undefined : ytRows(r, { rows: all.slice(0, r.cap ?? all.length) });
    const page = Array.isArray(rep.rows) ? rep.rows : [];
    all.push(...page);
    if (!size || page.length < size || all.length >= (r.cap ?? size)) break;
  }
  return ytRows(r, { rows: all.slice(0, r.cap ?? all.length) });
}

/** YouTube Data API calls: with the channel owner's sign-in (Bearer), or with an API key for public channels. */
type YtAuth = { token: string } | { key: string };
const yt = (path: string, auth: YtAuth) =>
  "key" in auth
    ? getJson(`https://www.googleapis.com/youtube/v3/${path}&key=${encodeURIComponent(auth.key)}`).then((j) => {
        // a list call is 1 unit of the key's daily quota
        void recordService({ service: "YOUTUBE_API_KEY", key: auth.key, label: "Social accounts: public channels", units: 1, unit: "quota units" });
        return j;
      })
    : getJson(`https://www.googleapis.com/youtube/v3/${path}`, { headers: { Authorization: `Bearer ${auth.token}` } });

/** A channel (picked by `select`, e.g. id=… or forHandle=@…) and its 50 newest uploads with their numbers. */
async function ytChannel(select: string, auth: YtAuth): Promise<{ c: Rec; st: Rec; posts: SocialPost[] }> {
  const ch = await yt(`channels?part=snippet,statistics,contentDetails&${select}`, auth);
  const c = Array.isArray(ch.items) && isRec(ch.items[0]) ? ch.items[0] : {};
  const st = isRec(c.statistics) ? c.statistics : {};
  const uploads = isRec(c.contentDetails) && isRec(c.contentDetails.relatedPlaylists) ? str(c.contentDetails.relatedPlaylists.uploads) : "";
  let posts: SocialPost[] = [];
  if (uploads) {
    const list = await yt(`playlistItems?part=snippet&maxResults=50&playlistId=${uploads}`, auth);
    const ids = (Array.isArray(list.items) ? list.items.filter(isRec) : []).map((i) => (isRec(i.snippet) && isRec(i.snippet.resourceId) ? str(i.snippet.resourceId.videoId) : "")).filter(Boolean);
    if (ids.length) {
      const vids = await yt(`videos?part=snippet,statistics,contentDetails&id=${ids.join(",")}`, auth);
      posts = (Array.isArray(vids.items) ? vids.items.filter(isRec) : []).map((v) => {
        const sn = isRec(v.snippet) ? v.snippet : {};
        const s = isRec(v.statistics) ? v.statistics : {};
        return {
          id: str(v.id),
          url: `https://www.youtube.com/watch?v=${str(v.id)}`,
          at: time(sn.publishedAt),
          text: [str(sn.title), str(sn.description).slice(0, 500)].filter(Boolean).join("\n"),
          views: num(s.viewCount),
          likes: num(s.likeCount),
          comments: num(s.commentCount),
          duration: isRec(v.contentDetails) ? isoDuration(str(v.contentDetails.duration)) : undefined,
        };
      });
    }
  }
  return { c, st, posts };
}

async function pullYoutube(a: StoredAccount): Promise<Pulled> {
  const h = { headers: { Authorization: `Bearer ${a.token}` } };
  const { st, posts } = await ytChannel(`id=${a.platformId}`, { token: a.token ?? "" });
  const end = isoDay(Date.now());
  const start = isoDay(Date.now() - DAYS * 86_400_000);
  const reports: Partial<Record<YtReportId, Rec[]>> = {};
  // each report on its own: one the channel can't run is left out (absent, not zero) and the others still come
  await Promise.all(
    (Object.keys(YT_REPORTS) as YtReportId[]).map(async (id) => {
      const rows = await ytAllRows(YT_REPORTS[id], id === "videos" ? YT_LIFETIME_START : start, end, h);
      if (rows) reports[id] = rows;
    }),
  );
  const days = (reports.day ?? []).map((r) => ({ day: str(r.day), views: num(r.views), watchMinutes: num(r.estimatedMinutesWatched), followersGained: num(r.subscribersGained) }));
  const videos: SocialVideo[] | undefined = reports.videos
    ?.map((r) => ({ id: str(r.video), kind: str(r.creatorContentType), views: num(r.views), watchMinutes: num(r.estimatedMinutesWatched), averageViewSeconds: num(r.averageViewDuration), averageViewPercent: num(r.averageViewPercentage), likes: num(r.likes), comments: num(r.comments), shares: num(r.shares), subscribersGained: num(r.subscribersGained) }))
    .filter((v) => v.id);
  // retention for the newest uploads (the channel's upload list is newest first): one call per video, a withheld one has none
  if (videos) {
    await Promise.all(
      posts.filter((p) => p.id).slice(0, 10).map(async (p) => {
        const v = videos.find((x) => x.id === p.id);
        const rep = v ? await getJson(`https://youtubeanalytics.googleapis.com/v2/reports?${ytReportParams(YT_RETENTION, isoDay(p.at), end, { video: p.id })}`, h).catch(() => null) : null;
        if (v && rep) v.retention = ytRows(YT_RETENTION, rep).map((r) => ({ elapsed: num(r.elapsedVideoTimeRatio) ?? 0, watch: num(r.audienceWatchRatio), relative: num(r.relativeRetentionPerformance) }));
      }),
    );
  }
  return { stats: { followers: num(st.subscriberCount), views: num(st.viewCount), posts: num(st.videoCount), days }, posts, reports, videos };
}

async function pullTiktok(a: StoredAccount): Promise<Pulled> {
  const me = await tiktokUser(a.token ?? "");
  const fields = "id,title,video_description,create_time,share_url,view_count,like_count,comment_count,share_count,duration";
  const posts: SocialPost[] = [];
  let cursor: number | undefined;
  for (let page = 0; page < 3; page++) {
    const r = await getJson(`https://open.tiktokapis.com/v2/video/list/?fields=${fields}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${a.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ max_count: 20, ...(cursor ? { cursor } : {}) }),
    });
    const d = isRec(r.data) ? r.data : {};
    for (const v of Array.isArray(d.videos) ? d.videos.filter(isRec) : [])
      posts.push({ id: str(v.id), url: str(v.share_url) || undefined, at: time(v.create_time), text: str(v.video_description) || str(v.title), views: num(v.view_count), likes: num(v.like_count), comments: num(v.comment_count), shares: num(v.share_count), duration: num(v.duration) });
    if (!d.has_more) break;
    cursor = num(d.cursor);
  }
  // today's counts for each post, added to the history the stored account already has
  const day = isoDay(Date.now());
  const rows = posts.filter((p) => p.id).map((p) => ({ day, id: p.id, views: p.views, likes: p.likes, comments: p.comments, shares: p.shares }));
  return { name: me.name, avatar: me.avatar, stats: me.stats, posts, snapshots: mergeSnapshots(a.snapshots, day, rows) };
}

/* ---- by handle, on the user's own Apify token (public numbers) ---- */

export const APIFY_ACTORS: Record<Exclude<SocialPlatform, "instagram">, string> = {
  tiktok: "clockworks~tiktok-scraper",
  x: "apidojo~tweet-scraper",
  youtube: "streamers~youtube-scraper",
  facebook: "apify~facebook-posts-scraper",
};

export function apifyInput(platform: Exclude<SocialPlatform, "instagram">, handle: string): Rec {
  if (platform === "tiktok") return { profiles: [handle], resultsPerPage: 50, profileSorting: "latest" };
  if (platform === "x") return { twitterHandles: [handle], maxItems: 50, sort: "Latest" };
  if (platform === "youtube") return { startUrls: [{ url: `https://www.youtube.com/@${handle}` }], maxResults: 50, maxResultsShorts: 50, maxResultStreams: 0 };
  return { startUrls: [{ url: `https://www.facebook.com/${handle}` }], resultsLimit: 50 };
}

/** One actor item → a post; the profile numbers the actors carry on each item go to stats. */
export function apifyPost(platform: Exclude<SocialPlatform, "instagram">, i: Rec): SocialPost | null {
  if (platform === "tiktok") return { id: str(i.id), url: str(i.webVideoUrl) || undefined, at: time(i.createTimeISO), text: str(i.text), views: num(i.playCount), likes: num(i.diggCount), comments: num(i.commentCount), shares: num(i.shareCount), duration: isRec(i.videoMeta) ? num(i.videoMeta.duration) : undefined };
  if (platform === "x") return { id: str(i.id), url: str(i.url) || undefined, at: time(i.createdAt), text: str(i.text), views: num(i.viewCount), likes: num(i.likeCount), comments: num(i.replyCount), shares: (num(i.retweetCount) ?? 0) + (num(i.quoteCount) ?? 0), saves: num(i.bookmarkCount) };
  if (platform === "youtube") return { id: str(i.id), url: str(i.url) || undefined, at: time(i.date), text: [str(i.title), str(i.text).slice(0, 500)].filter(Boolean).join("\n"), views: num(i.viewCount), likes: num(i.likes), comments: num(i.commentsCount) };
  return { id: str(i.postId), url: str(i.url) || undefined, at: time(i.time), text: str(i.text), views: num(i.viewsCount), likes: num(i.likes), comments: num(i.comments), shares: num(i.shares) };
}

function apifyStats(platform: Exclude<SocialPlatform, "instagram">, items: Rec[]): Pick<Pulled, "stats" | "name" | "avatar"> {
  const first = items[0] ?? {};
  if (platform === "tiktok" && isRec(first.authorMeta)) {
    const m = first.authorMeta;
    return { name: str(m.nickName) || str(m.name), avatar: str(m.avatar) || undefined, stats: { followers: num(m.fans), following: num(m.following), likes: num(m.heart), posts: num(m.video) } };
  }
  if (platform === "x" && isRec(first.author)) {
    const m = first.author;
    return { name: str(m.name), avatar: str(m.profilePicture) || undefined, stats: { followers: num(m.followers), following: num(m.following), posts: num(m.statusesCount) } };
  }
  if (platform === "youtube") return { name: str(first.channelName), stats: { followers: num(first.numberOfSubscribers) } };
  return { name: str(first.pageName), stats: {} };
}

/**
 * A public YouTube channel followed by @handle: through the official YouTube Data API on the person's own key
 * (Settings → API keys, free quota), else on their Apify key. Numbers only the channel's owner sees (watch time,
 * the daily reports) come with its sign-in instead.
 */
async function pullYoutubePublic(a: StoredAccount, username: string): Promise<Pulled> {
  const key = keyFor(username, "YOUTUBE_API_KEY").key;
  if (!key) return pullApify(a, username);
  const handle = a.handle.replace(/^@+/, "");
  const { c, st, posts } = await ytChannel(/^UC[\w-]{22}$/.test(handle) ? `id=${handle}` : `forHandle=${encodeURIComponent(`@${handle}`)}`, { key });
  if (!str(c.id)) throw new Error(`YouTube channel @${handle} not found`);
  const sn = isRec(c.snippet) ? c.snippet : {};
  const avatar = isRec(sn.thumbnails) && isRec(sn.thumbnails.default) ? str(sn.thumbnails.default.url) : "";
  return { stats: { followers: num(st.subscriberCount), views: num(st.viewCount), posts: num(st.videoCount) }, posts, name: str(sn.title) || undefined, avatar: avatar || undefined };
}

async function pullApify(a: StoredAccount, username: string): Promise<Pulled> {
  const platform = a.platform as Exclude<SocialPlatform, "instagram">;
  const items = (await apifyRun(APIFY_ACTORS[platform], apifyInput(platform, a.handle), { username }, "Social accounts: public accounts")).filter(isRec).filter((i) => !i.error);
  if (!items.length) throw new Error(`Nothing found for @${a.handle} on ${platform}`);
  return { ...apifyStats(platform, items), posts: items.map((i) => apifyPost(platform, i)).filter((p): p is SocialPost => !!p && !!p.id) };
}

const IG_LOGIN_MSG = "Needs the Instagram account's sign-in";

/**
 * An Instagram professional account through its Facebook login: recent posts with their insights, the account's numbers
 * and its last 30 days of reach and new follows. The Graph login is the account's own token (never the install's), so
 * no Apify key is needed. Numbers Meta withholds are left out, not zero.
 */
async function pullInstagram(a: StoredAccount): Promise<Pulled> {
  if (!a.token) throw new Error(IG_LOGIN_MSG);
  return withGraphCreds({ token: a.token, userId: a.platformId }, async () => {
    const [profile, media, account] = await Promise.all([fetchMineProfile(), fetchMineCatalog({ cap: 100 }), fetchMineAccountStats()]);
    return {
      name: profile.fullName,
      avatar: profile.profilePic,
      stats: {
        followers: profile.followers,
        following: profile.following,
        posts: profile.posts,
        views: account.totals?.views,
        likes: account.totals?.likes,
        days: account.days.map((d) => ({ day: d.date, reach: d.reach, followersGained: d.newFollows })),
      },
      daily: nextAccountDaily(a.daily, account.days, a.key, Date.now()),
      posts: media.items.map((i) => ({
        id: i.graphId ?? i.shortcode,
        url: i.url,
        at: i.takenAt,
        text: i.caption ?? "",
        kind: i.kind,
        views: i.insights?.views,
        likes: i.counts?.likes,
        comments: i.counts?.comments,
        shares: i.insights?.shares,
        saves: i.insights?.saved,
        // only videos: Instagram also gives a still photo's image URL, which is not a video to compare
        mediaUrl: i.graph?.mediaType?.toUpperCase() === "VIDEO" ? i.graph.mediaUrl : undefined,
      })),
    };
  });
}

/** Another public account by handle through Business Discovery. Registered only while INSTAGRAM_BUSINESS_DISCOVERY=1. */
async function pullInstagramDiscovery(a: StoredAccount): Promise<Pulled> {
  const { profile, items } = await fetchBusinessDiscovery(a.handle);
  return {
    name: profile.fullName,
    avatar: profile.profilePic,
    stats: { followers: profile.followers, following: profile.following, posts: profile.posts },
    posts: items.map((i) => ({
      id: i.graphId ?? i.shortcode,
      url: i.url,
      at: i.takenAt,
      text: i.caption ?? "",
      kind: i.kind,
      likes: i.counts?.likes,
      comments: i.counts?.comments,
    })),
  };
}

/** Read an account's numbers and recent posts through the first reader in the registry that can read it. */
export async function pullAccount(a: StoredAccount, username: string): Promise<Pulled> {
  const reader = readerFor(a);
  if (reader) return reader.pull(a, username);
  throw new Error(a.platform === "instagram" ? IG_LOGIN_MSG : `Cannot read ${a.platform} for this account`);
}

/* The built-in readers: each login platform through its own login, and every other platform by handle on Apify. */
registerReader({ canRead: (a) => a.via === "apify" && a.platform === "youtube", pull: pullYoutubePublic });
registerReader({ canRead: (a) => a.via === "apify" && a.platform !== "instagram", pull: pullApify });
registerReader({ canRead: (a) => a.via === "login" && a.platform === "instagram", pull: pullInstagram });
registerReader({ canRead: (a) => a.via === "login" && a.platform === "facebook", pull: pullFacebook });
registerReader({ canRead: (a) => a.via === "login" && a.platform === "youtube", pull: pullYoutube });
registerReader({ canRead: (a) => a.via === "login" && a.platform === "tiktok", pull: pullTiktok });
registerReader({ canRead: (a) => a.via === "apify" && a.platform === "instagram" && businessDiscoveryOn(), pull: pullInstagramDiscovery });
