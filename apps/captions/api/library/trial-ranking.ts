import type { CalendarPost, RankedTrial, TrialRanking } from "../../contracts/social";
import { facebookVideos, trialMedia } from "../lib/connectors/social";
import type { StoredAccount } from "../lib/connectors/store";
import { fetchMineInsights, withGraphCreds } from "../lib/instagram/graph";

const captionKey = (text?: string) => text?.trim().replace(/\s+/g, " ").toLowerCase();
const https = (url?: string) => url?.startsWith("https://") ? url : undefined;

export async function trialRanking(ig: StoredAccount, pages: StoredAccount[], posts: CalendarPost[], signal?: AbortSignal): Promise<TrialRanking> {
  if (!ig.token) throw new Error("Reconnect Instagram to import trials.");
  const warnings: string[] = [];
  // Read the plain media edge first. Nested insights can silently drop older posts.
  const media = await trialMedia(ig, signal);
  const trials = new Map<string, RankedTrial>();
  const captions = new Map<string, string>();
  const facebook = new Map<string, CalendarPost>();
  for (const p of posts) {
    if (p.platform !== "facebook" || p.state === "failed" || p.state === "cancelled") continue;
    if (facebook.get(p.versionId)?.state !== "done") facebook.set(p.versionId, p);
  }
  for (const p of posts) {
    if (p.account !== ig.key || !p.trial || p.state !== "done" || !p.mediaId) continue;
    const fb = facebook.get(p.versionId);
    trials.set(p.mediaId, {
      id: p.mediaId, title: p.label.replace(/\.mp4$/i, ""), at: p.finishedAt ?? p.at, url: https(p.url),
      facebook: !fb ? "unmatched" : fb.state === "done" ? "shared" : "review",
      reason: fb && (fb.state === "done" ? "Published on Facebook" : fb.state === "scheduled" ? "Scheduled on Facebook" : "Check Facebook delivery"),
      facebookUrl: https(fb?.url),
    });
    captions.set(p.mediaId, p.caption);
  }
  let unknown = 0;
  for (const m of media) {
    if (m.media_product_type !== "REELS") continue;
    const known = trials.get(m.id);
    if (!known && m.is_shared_to_feed !== false) {
      if (m.is_shared_to_feed === undefined) unknown++;
      continue;
    }
    if (m.caption) captions.set(m.id, m.caption);
    trials.set(m.id, {
      ...(known ?? {
        id: m.id, title: m.caption?.trim().split("\n")[0]?.slice(0, 140) || "Instagram Reel",
        at: Date.parse(m.timestamp ?? "") || 0, inferred: true, facebook: "unmatched",
      }),
      cover: https(m.thumbnail_url), url: https(m.permalink) ?? known?.url,
    });
  }
  if (unknown) warnings.push("Instagram supplied no feed status for " + unknown + " other Reels.");
  const rows = [...trials.values()];
  if (!rows.length) return { rows, warnings };
  const [metrics, histories] = await Promise.all([
    withGraphCreds({ token: ig.token, userId: ig.platformId }, () =>
      fetchMineInsights([...trials.keys()], { includeFacebookViews: true, signal })),
    Promise.allSettled(pages.map((page) => facebookVideos(page, signal))),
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
  if (incomplete) warnings.push("Facebook history is incomplete. Check the connected Pages before sharing.");
  for (const row of rows) {
    const stats = metrics.get(row.id);
    row.views = stats?.views;
    const key = captionKey(captions.get(row.id));
    if (row.facebook === "shared") continue;
    if (stats?.facebookViews) {
      row.facebook = "shared";
      row.reason = "Facebook views recorded";
    } else if (key && matches.has(key)) {
      row.facebook = "review";
      row.reason = "Same caption on Facebook";
      row.facebookUrl = matches.get(key);
    } else if (row.facebook === "unmatched" && (incomplete || !key || stats?.facebookViews === undefined)) {
      row.facebook = "review";
      row.reason = incomplete ? "Incomplete Page history" : !key ? "No caption to compare" : "Facebook views unavailable";
    }
  }
  if (rows.some((r) => r.views === undefined)) warnings.push("Some Instagram views are unavailable. Those Reels appear last.");
  rows.sort((a, b) => (b.views ?? -1) - (a.views ?? -1) || b.at - a.at);
  return { rows, warnings };
}
