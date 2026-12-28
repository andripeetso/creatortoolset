import { questionIdeas, type AdReport, type AdResult, type Audience, type RecentPost, type GridPost, type Sample, type TrialStats } from "../../../contracts/social";
import { appFor } from "./platforms";
import { META_VERSION } from "../instagram/graph";
import type { StoredAccount } from "./store";

interface Edge<T> {
  data: T[];
  paging?: { cursors?: { after?: string }; next?: string };
}
interface Author {
  id?: string;
  username?: string;
}
interface Comment {
  id: string;
  text?: string;
  message?: string;
  timestamp?: string;
  created_time?: string;
  from?: Author;
  username?: string;
}
interface Media extends Comment {
  caption?: string;
  permalink?: string;
  permalink_url?: string;
  comments?: Edge<Comment>;
}
export interface Inbound {
  id: string;
  post: string;
  at: number;
  text: string;
}

export const problem = (e: unknown) => (e instanceof Error ? e.message : "Could not reach Meta.");
const reconnect = "Sign in again in Settings → Social accounts and check the permissions.";
async function graph<T>(token: string | undefined, path: string, query: Record<string, string>, body?: object): Promise<T> {
  if (!token) throw new Error(reconnect);
  const url = "https://graph.facebook.com/" + META_VERSION + "/" + path + "?" + new URLSearchParams(query);
  const r = await fetch(url, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).catch(() => {
    throw new Error(body ? "Send unconfirmed. Check your inbox." : "Could not reach Meta.");
  });
  const value = (await r.json().catch(() => null)) as (T & { error?: { code?: number } }) | null;
  if (!r.ok || !value || value.error) {
    const code = value?.error?.code ?? r.status;
    throw new Error("Meta returned " + code + ". " + (code === 4 || code === 17 || code === 429 ? "Try again later." : reconnect));
  }
  return value;
}

// Follow only a cursor, never a response URL with an access token.
async function pages<T>(
  token: string | undefined,
  path: string,
  query: Record<string, string>,
  { first, done, strict, signal }: { first?: Edge<T>; done?: (rows: T[]) => boolean; strict?: boolean; signal?: AbortSignal } = {},
) {
  signal?.throwIfAborted();
  let page = first ?? (await graph<Edge<T>>(token, path, query));
  const items = [...page.data];
  const seen = new Set<string>();
  while (!done?.(page.data) && page.paging?.next) {
    const after = page.paging.cursors?.after;
    if (!after || seen.has(after)) {
      if (strict) throw new Error("Meta stopped returning older posts. Refresh to try again.");
      break;
    }
    signal?.throwIfAborted();
    seen.add(after);
    page = await graph<Edge<T>>(token, path, { ...query, after });
    items.push(...page.data);
  }
  return items;
}

const isIg = (a: StoredAccount) => a.platform === "instagram";
const pageId = async (a: StoredAccount) => (isIg(a) ? (await graph<{ id: string }>(a.token, "me", { fields: "id" })).id : a.platformId);
const mediaPath = (a: StoredAccount) => a.platformId + (isIg(a) ? "/media" : "/posts");
/** The grid uses the latest page. Calendar dates use all pages within [from, until). */
export async function instagramGrid(a: StoredAccount, range?: { from: number; until: number; signal: AbortSignal }): Promise<GridPost[]> {
  if (!isIg(a)) throw new Error("Choose an Instagram account.");
  type Tile = Media & {
    media_type: string;
    media_product_type: string;
    thumbnail_url?: string;
    media_url?: string;
    is_shared_to_feed?: boolean;
  };
  const fields = "id,caption,permalink,timestamp,media_type,media_product_type,thumbnail_url,media_url,is_shared_to_feed";
  const feed = range
    ? await pages<Tile>(a.token, mediaPath(a), {
        fields, limit: "100", since: String(Math.floor(range.from / 1000) - 1), until: String(Math.ceil(range.until / 1000)),
      }, { strict: true, signal: range.signal })
    : (await graph<Edge<Tile>>(a.token, mediaPath(a), { fields, limit: "50" })).data;
  return feed.flatMap((p): GridPost[] => {
    const at = Date.parse(p.timestamp ?? "");
    if (!p.permalink?.startsWith("https://") || !Number.isFinite(at) || p.media_product_type === "STORY") return [];
    if (range && (at < range.from || at >= range.until)) return [];
    const cover = p.thumbnail_url || (p.media_type === "VIDEO" ? undefined : p.media_url);
    return [{
      id: p.id,
      at,
      title: p.caption?.slice(0, 110) || "Instagram post",
      cover: cover?.startsWith("https://") ? cover : undefined,
      url: p.permalink,
      shared: p.media_product_type === "REELS" ? p.is_shared_to_feed : true,
      ...(range && { caption: p.caption, kind: p.media_product_type === "REELS" ? "Reel" : p.media_type === "CAROUSEL_ALBUM" ? "Carousel" : "Post" }),
    }];
  });
}

/** Only the signed-in profile's own Reel can supply a repost. Never accept a download URL from the client. */
export async function ownReel(a: StoredAccount, id: string) {
  if (!isIg(a) || !/^\d+$/.test(id)) throw new Error("Choose an Instagram Reel.");
  const reel = await graph<Media & { owner?: { id?: string }; media_product_type?: string; media_url?: string }>(
    a.token, id, { fields: "id,owner,media_product_type,media_url,caption" },
  );
  if (reel.id !== id || reel.owner?.id !== a.platformId || reel.media_product_type !== "REELS")
    throw new Error("This Reel does not belong to the selected Instagram account.");
  if (!reel.media_url?.startsWith("https://")) throw new Error("Instagram did not provide the video. Choose the original in Finals.");
  return { url: reel.media_url, caption: reel.caption ?? "" };
}

export async function reelVisibility(a: StoredAccount, id: string) {
  if (!isIg(a) || !/^\d+$/.test(id)) throw new Error("Choose an Instagram Reel.");
  const reel = await graph<{ owner?: { id?: string }; is_shared_to_feed?: boolean }>(
    a.token, id, { fields: "owner,is_shared_to_feed" },
  );
  if (reel.owner?.id !== a.platformId) throw new Error("Check the selected Instagram account.");
  return reel.is_shared_to_feed;
}

export async function trialMedia(a: StoredAccount, signal?: AbortSignal, since?: number) {
  return pages<Media & { media_product_type?: string; thumbnail_url?: string; is_shared_to_feed?: boolean }>(
    a.token, mediaPath(a),
    { fields: "id,caption,permalink,timestamp,media_product_type,thumbnail_url,is_shared_to_feed", limit: "100", ...(since && { since: String(Math.floor(since / 1000)) }) },
    { strict: true, signal },
  );
}

export async function facebookVideos(page: StoredAccount, signal?: AbortSignal, since?: number) {
  return pages<{ description?: string; permalink_url?: string }>(
    page.token, page.platformId + "/videos", { fields: "description,permalink_url", limit: "100", ...(since && { since: String(Math.floor(since / 1000)) }) },
    { strict: true, signal },
  );
}

export async function recent(a: StoredAccount): Promise<RecentPost[]> {
  const posts = await graph<Edge<Media>>(a.token, mediaPath(a), {
    fields: isIg(a) ? "id,caption,permalink" : "id,message,permalink_url",
    limit: "25",
  });
  return posts.data.map((p) => ({ id: p.id, title: (p.caption || p.message || p.id).slice(0, 110), url: p.permalink ?? p.permalink_url }));
}

function mine(a: StoredAccount, c: Comment) {
  return c.from?.id === a.platformId || (c.username ?? c.from?.username)?.toLowerCase() === a.handle.toLowerCase();
}

/** One expanded read for the recent feed. A rule pinned to a post follows it after it leaves the feed. */
export async function comments(a: StoredAccount, pinned: string[], since?: number): Promise<Inbound[]> {
  const fields = isIg(a) ? "id,text,timestamp,from,username" : "id,message,created_time,from";
  // Instagram returns newest first and does not accept a timestamp filter.
  const time = since && !isIg(a) ? Math.floor(since / 1000) : 0;
  const expansion = "id,comments.limit(50)" + (time ? ".since(" + time + ")" : "") + "{" + fields + "}";
  const feed = await graph<Edge<Media>>(a.token, mediaPath(a), { fields: expansion, limit: "25" });
  const posts = new Map(feed.data.map((p) => [p.id, p]));
  for (const id of pinned) if (!posts.has(id)) posts.set(id, { id });
  const result = new Map<string, Inbound>();
  for (const post of posts.values()) {
    if (!post.comments && !pinned.includes(post.id)) continue;
    const query = { fields, limit: "50", ...(time ? { since: String(time) } : {}) };
    const rows = since
      ? await pages<Comment>(
          a.token,
          post.id + "/comments",
          query,
          {
            first: post.comments,
            done: (batch) => isIg(a) && batch.some((c) => Date.parse(c.timestamp ?? "") < since),
          },
        )
      : (post.comments?.data ?? []);
    for (const c of rows) {
      const text = (c.text ?? c.message ?? "").trim();
      const at = Date.parse(c.timestamp ?? c.created_time ?? "");
      if (!text || !c.id || mine(a, c) || (since && !(at >= since))) continue;
      result.set(c.id, { id: c.id, post: post.id, text, at });
    }
  }
  return [...result.values()];
}

const needsServerSetup = (a: StoredAccount) => a.issuer !== "service" && !appFor("meta")?.configId && process.env.META_SOCIAL !== "1";
export async function replySender(a: StoredAccount) {
  const page = await pageId(a);
  return async (comment: string, text: string) => {
    const result = await graph<{ message_id?: string }>(a.token, page + "/messages", {}, { recipient: { comment_id: comment }, message: { text } });
    if (!result.message_id) throw new Error("Send unconfirmed. Check your inbox.");
  };
}

async function messages(a: StoredAccount): Promise<string[]> {
  const page = await pageId(a);
  const inbox = await graph<Edge<{ messages?: Edge<Comment> }>>(a.token, page + "/conversations", {
    platform: isIg(a) ? "instagram" : "messenger",
    fields: "id,messages.limit(50){id,from,message,created_time}",
    limit: "25",
  });
  return inbox.data.flatMap((t) =>
    (t.messages?.data ?? []).flatMap((m) => (m.from?.id && m.from.id !== page && !mine(a, m) && m.message ? [m.message] : [])),
  );
}

export async function audience(a: StoredAccount): Promise<Audience> {
  const [feed, inbox] = await Promise.allSettled([comments(a, []), messages(a)]);
  const samples: Sample[] = [];
  const warnings: string[] = [];
  if (feed.status === "fulfilled") for (const c of feed.value) samples.push({ source: "comment", text: c.text });
  else warnings.push("Comments · " + problem(feed.reason));
  if (inbox.status === "fulfilled") for (const text of inbox.value) samples.push({ source: "message", text });
  else warnings.push("Messages · " + (a.messaging === false && needsServerSetup(a)
    ? "Turn on Meta social permissions on the server before signing in again."
    : problem(inbox.reason)));
  return {
    topics: questionIdeas(samples),
    warnings,
    comments: feed.status === "fulfilled" ? feed.value.length : null,
    messages: inbox.status === "fulfilled" ? inbox.value.length : null,
  };
}

const trialCache = new WeakMap<StoredAccount, Map<string, TrialStats>>();
export async function trialStats(a: StoredAccount, id: string, refresh = false): Promise<TrialStats> {
  const results = trialCache.get(a) ?? new Map<string, TrialStats>();
  trialCache.set(a, results);
  const previous = results.get(id);
  if (!refresh && previous?.checkedAt && Date.now() - previous.checkedAt < 60000) return previous;
  try {
    const metrics = await graph<Edge<{ name: string; values: { value: number }[] }>>(a.token, id + "/insights", {
      metric: "views,reach,shares,saved,ig_reels_avg_watch_time",
    });
    const val = (key: string) => metrics.data.find((x) => x.name === key)?.values?.[0]?.value;
    const result = { id, checkedAt: Date.now(), views: val("views"), reach: val("reach"), saved: val("saved"), shares: val("shares"), watchMs: val("ig_reels_avg_watch_time") };
    results.set(id, result);
    return result;
  } catch (e) {
    return { ...previous, id, error: problem(e) };
  }
}

type Action = { action_type: string; value: string };
function purchases(rows: Action[] | undefined) {
  // Meta can report the same conversion under multiple names.
  for (const key of ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase", "onsite_conversion.purchase"]) {
    const value = rows?.find((x) => x.action_type === key)?.value;
    if (value !== undefined) return Number(value);
  }
}
interface Insight {
  ad_id: string;
  ad_name: string;
  impressions: string;
  account_currency: string;
  spend: string;
  actions?: Action[];
  action_values?: Action[];
}
interface Ad {
  id: string;
  creative?: {
    video_id?: string;
    effective_instagram_media_id?: string;
    effective_object_story_id?: string;
    actor_id?: string;
    instagram_user_id?: string;
    object_story_spec?: { page_id?: string; video_data?: { video_id?: string } };
  };
}
export async function adReport(a: StoredAccount): Promise<AdReport> {
  const token = a.adsToken;
  if (!token) throw new Error(needsServerSetup(a)
    ? "Ad reporting needs access on the server. Turn on Meta social permissions before signing in again."
    : "Ad reporting needs permission to read ads. " + reconnect);
  const accounts = await pages<{ id: string; name: string }>(token, "me/adaccounts", { fields: "id,name", limit: "100" });
  const rows: AdResult[] = [];
  const warnings: string[] = [];
  const page = await pageId(a);
  for (const account of accounts) {
    try {
      const insights = await pages<Insight>(token, account.id + "/insights", {
        fields: "ad_id,ad_name,spend,account_currency,impressions,actions,action_values",
        level: "ad",
        date_preset: "last_30d",
        limit: "100",
      });
      if (!insights.length) continue;
      const creatives = new Map<string, Ad["creative"]>();
      for (let i = 0; i < insights.length; i += 50) {
        const batch = await graph<Record<string, Ad>>(token, "", {
          ids: insights
            .slice(i, i + 50)
            .map((x) => x.ad_id)
            .join(","),
          fields: "creative{video_id,actor_id,instagram_user_id,object_story_spec,effective_instagram_media_id,effective_object_story_id}",
        });
        for (const ad of Object.values(batch)) creatives.set(ad.id, ad.creative);
      }
      for (const row of insights) {
        const ad = creatives.get(row.ad_id);
        if (
          !ad ||
          !(
            ad.actor_id === page ||
            ad.object_story_spec?.page_id === page ||
            ad.effective_object_story_id?.startsWith(page + "_") ||
            (isIg(a) && ad.instagram_user_id === a.platformId)
          )
        )
          continue;
        rows.push({
          id: row.ad_id,
          name: row.ad_name,
          account: account.name,
          currency: row.account_currency,
          spend: Number(row.spend),
          impressions: Number(row.impressions),
          purchases: purchases(row.actions) ?? 0,
          value: purchases(row.action_values),
          video: ad.video_id ?? ad.object_story_spec?.video_data?.video_id,
          mediaId: ad.effective_instagram_media_id,
        });
      }
    } catch (e) {
      warnings.push(account.name + " · " + problem(e));
    }
  }
  return { rows: rows.sort((a, b) => b.purchases - a.purchases), warnings };
}
