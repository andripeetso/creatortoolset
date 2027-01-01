import type { CalendarPost, RankedTrial, TrialRanking } from "../../contracts/social";
import { facebookVideos, trialMedia } from "../lib/connectors/social";
import type { StoredAccount } from "../lib/connectors/store";
import type { CatalogItem } from "../lib/instagram/types";
import { catalogItemFromGraph, fetchMineSharedToFeed, fetchMineInsights, withGraphCreds } from "../lib/instagram/graph";

const captionKey = (text?: string) => text?.trim().replace(/\s+/g, " ").toLowerCase();
const https = (url?: string) => url?.startsWith("https://") ? url : undefined;

export async function trialRanking(ig: StoredAccount, pages: StoredAccount[], posts: CalendarPost[], signal?: AbortSignal,
  previous?: TrialRanking, catalog: CatalogItem[] = [], incremental = false): Promise<TrialRanking> {
  if (!ig.token) throw new Error("Reconnect Instagram to import trials.");
  const warnings: string[] = [];
  // Read the plain media edge first. Nested insights can silently drop older posts.
  const syncedAt = Date.now();
  const since = incremental && previous?.syncedAt ? previous.syncedAt - 86400000 : undefined;
  const media = await trialMedia(ig, signal, since);
  const trials = new Map<string, RankedTrial>();
  const observed = new Map<string, boolean>();
  const publicIds = new Set<string>();
  const idsByCode = new Map<string, string>();
  if (catalog.some(item => !item.graphId)) {
    for (const m of media) {
      const code = catalogItemFromGraph({ ...m })?.shortcode;
      if (code) idsByCode.set(code, m.id);
    }
  }
  for (const item of catalog) {
    const id = item.graphId || idsByCode.get(item.shortcode);
    if (!id || item.kind !== "reel") continue;
    if (item.visibility === "public" && item.visibilityBasis === "grid") publicIds.add(id);
    if (item.visibility !== "trial") continue;
    trials.set(id, {
      id, title: item.captionPreview || "Instagram Reel", caption: item.caption,
      at: item.takenAt, url: https(item.url), inferred: true, facebook: "unmatched",
      lifetime: item.insights?.views,
    });
  }
  for (const old of previous?.rows ?? []) {
    trials.set(old.id, { ...old, facebook: "unmatched", reason: undefined, facebookUrl: undefined });
  }
  const facebook = new Map<string, CalendarPost>();
  for (const p of posts) {
    if (p.platform !== "facebook" || p.state === "failed" || p.state === "cancelled") continue;
    if (facebook.get(p.versionId)?.state !== "done") facebook.set(p.versionId, p);
  }
  for (const p of posts) {
    if (p.account !== ig.key || !p.trial || p.state !== "done" || !p.mediaId) continue;
    const fb = facebook.get(p.versionId);
    trials.set(p.mediaId, {
      ...trials.get(p.mediaId), inferred: false, id: p.mediaId, caption: p.caption, title: p.label.replace(/\.mp4$/i, ""), at: p.finishedAt ?? p.at, url: https(p.url),
      facebook: !fb ? "unmatched" : fb.state === "done" ? "shared" : "review",
      reason: fb && (fb.state === "done" ? "Published on Facebook" : fb.state === "scheduled" ? "Scheduled on Facebook" : "Check Facebook delivery"),
      facebookUrl: https(fb?.url),
    });
  }
  let unknown = 0;
  for (const m of media) {
    if (m.media_product_type !== "REELS") continue;
    const known = trials.get(m.id);
    if (typeof m.is_shared_to_feed === "boolean") observed.set(m.id, m.is_shared_to_feed);
    if (!known && (publicIds.has(m.id) || m.is_shared_to_feed !== false)) {
      if (m.is_shared_to_feed === undefined) unknown++;
      continue;
    }
    trials.set(m.id, {
      ...(known ?? {
        id: m.id, title: m.caption?.trim().split("\n")[0]?.slice(0, 140) || "Instagram Reel",
        at: Date.parse(m.timestamp ?? "") || 0, inferred: true, facebook: "unmatched",
      }),
      caption: m.caption ?? known?.caption, cover: https(m.thumbnail_url), url: https(m.permalink) ?? known?.url,
    });
  }
  if (unknown) warnings.push("Instagram supplied no feed status for " + unknown + " other Reels.");
  const rows = [...trials.values()];
  const dates = { syncedAt, fullAt: since ? previous?.fullAt : syncedAt };
  if (!rows.length) return { rows, warnings, ...dates };
  // Sample new trials frequently. Older history is reconciled by the daily full pass.
  const active = rows.filter(r => !r.released && !publicIds.has(r.id) && r.at >= syncedAt - 7 * 86400000);
  const older = since ? active.filter(r => !observed.has(r.id)).map(r => r.id) : [];
  const ids = (since ? active : rows).map(r => r.id);
  const [[metrics, flags], histories] = await Promise.all([
    withGraphCreds({ token: ig.token, userId: ig.platformId }, () =>
      Promise.all([
        fetchMineInsights(ids, { facebook: "withViews", signal }),
        fetchMineSharedToFeed(older, { signal }),
      ])),
    Promise.allSettled(pages.map((page) => facebookVideos(page, signal, since))),
  ]);
  const matches = new Map<string, string | undefined>();
  for (const result of histories) {
    if (result.status !== "fulfilled") continue;
    for (const video of result.value) {
      const key = captionKey(video.description);
      if (key) matches.set(key, https(video.permalink_url));
    }
  }
  const incomplete = !pages.length || histories.some((r) => r.status === "rejected");
  if (incomplete) {
    // A successful recent page cannot repair a missing older page.
    if (pages.length) dates.fullAt = 0;
    warnings.push("Facebook history is incomplete. Check the connected Pages before sharing.");
  }
  for (const row of rows) {
    const stats = metrics.get(row.id);
    const feed = observed.get(row.id) ?? flags.get(row.id);
    row.released = row.released || publicIds.has(row.id) || feed === true;
    row.crossposted = stats?.crossposted ?? row.crossposted;
    if (row.released && !row.observedAt) row.views = undefined;
    row.lifetime = stats?.views ?? row.lifetime;
    if (!row.released && feed === false && stats?.views !== undefined) {
      row.views = stats.views;
      row.observedAt = syncedAt;
    }
    row.facebookViews = stats?.facebookViews ?? row.facebookViews;
    const key = captionKey(row.caption);
    if (key && matches.has(key)) row.captionMatch = matches.get(key) ?? "";
    else if (!since && !incomplete) row.captionMatch = undefined;
    if (row.facebook === "shared") continue;
    if (row.crossposted) {
      row.facebook = "shared";
      row.reason ??= "Shared through Instagram";
    } else if (row.facebookViews && row.facebook === "unmatched") {
      row.facebook = "review";
      row.reason = "Facebook views may include recommendations";
    } else if (row.captionMatch !== undefined && row.facebook === "unmatched") {
      row.facebook = "review";
      row.reason = "Same caption on Facebook";
      row.facebookUrl = row.captionMatch || undefined;
    } else if (row.facebook === "unmatched" && (incomplete || !key || (row.crossposted === undefined && row.facebookViews === undefined))) {
      row.facebook = "review";
      row.reason = incomplete ? "Incomplete Page history" : !key ? "No caption to compare" : "Facebook views unavailable";
    }
  }
  if (rows.some((r) => r.views === undefined)) warnings.push("Reels without a trial snapshot appear last. Lifetime views are shown separately.");
  rows.sort((a, b) => (b.views ?? -1) - (a.views ?? -1) || b.at - a.at);
  return { rows, warnings, ...dates };
}
