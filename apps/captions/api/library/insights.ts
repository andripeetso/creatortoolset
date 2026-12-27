import { validTimezone, wallOf } from "../../contracts/automations";
import type { PostingHour, ReelTiming, SchedulerInsights } from "../../contracts/insights";
import type { CalendarPost } from "../../contracts/social";
import type { StoredAccount } from "../lib/connectors/store";
import { classifyVisibility, fetchMineCatalog, MINE_CATALOG_CAP, withGraphCreds } from "../lib/instagram/graph";

const day = 86400000;

interface Reel {
  id: string;
  at: number;
  caption: string;
  url?: string;
  views?: number;
  savedAt?: number;
  trial?: boolean;
  itemId?: string;
  versionId?: string;
}
type Measured = Reel & { views: number };

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return (values[mid]! + values[values.length - 1 - mid]!) / 2;
}

function timing(reels: Measured[], timezone: string): ReelTiming {
  const groups = new Map<string, { weekday: number; time: string; values: number[] }>();
  for (const { at, views } of reels) {
    const local = new Date(wallOf(at, timezone));
    const weekday = local.getUTCDay();
    const time = String(local.getUTCHours()).padStart(2, "0") + ":00";
    const key = weekday + time;
    if (!groups.has(key)) groups.set(key, { weekday, time, values: [] });
    groups.get(key)!.values.push(views);
  }
  const hours: PostingHour[] = [];
  for (const { weekday, time, values } of groups.values()) {
    hours.push({
      weekday,
      time,
      samples: values.length,
      medianViews: median(values),
    });
  }
  return { samples: reels.length, medianViews: reels.length ? median(reels.map((r) => r.views)) : undefined, hours };
}

function recommend(group: ReelTiming) {
  if (group.samples < 10) return [];
  return group.hours
    .filter((slot) => slot.samples >= 3 && slot.medianViews > group.medianViews!)
    .sort((a, b) => b.medianViews - a.medianViews || b.samples - a.samples);
}

function opening(caption: string) {
  const words = caption.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return words && words.length >= 5 ? words.slice(0, 5).join(" ") : undefined;
}

// Match on the file even across different Finals pieces. Trials deliberately repeat openings.
function repetition(history: Reel[], scheduled: CalendarPost[]) {
  const files = new Map<string, number>();
  const openings = new Map<string, number>();
  const repeats: SchedulerInsights["repeats"] = [];
  const timeline = [...history, ...scheduled].filter((r) => !r.trial).sort((a, b) => a.at - b.at);
  for (const r of timeline) {
    const start = opening(r.caption);
    const file = r.versionId ? files.get(r.versionId) : undefined;
    const caption = start ? openings.get(start) : undefined;
    const since = r.at - 14 * day;
    const previous = file !== undefined && file >= since ? file : caption;
    if ("state" in r && previous !== undefined && previous >= since) {
      repeats.push({ id: r.id, title: r.title, at: r.at, previous, reason: previous === file ? "video" : "opening" });
    }
    if (r.versionId) files.set(r.versionId, r.at);
    if (start) openings.set(start, r.at);
  }
  return { repeats, files, openings };
}

export async function schedulerInsights(a: StoredAccount, posts: CalendarPost[], timezone = "UTC"): Promise<SchedulerInsights> {
  if (a.platform !== "instagram") throw new Error("Choose an Instagram account.");
  if (!validTimezone(timezone)) throw new Error("Choose a valid time zone.");
  const now = Date.now();
  const since = now - 90 * day;
  const warnings: string[] = [];
  let measuredAt: number | undefined = now;
  let reels: Reel[];
  try {
    if (!a.token) throw new Error();
    const page = await withGraphCreds({ token: a.token, userId: a.platformId }, () => fetchMineCatalog({ cap: MINE_CATALOG_CAP, since }));
    if (page.more) warnings.push("Instagram returned only part of the last 90 days.");
    reels = page.items
      .filter((i) => i.kind === "reel")
      .map((i) => ({
        id: i.graphId ?? i.shortcode,
        at: i.takenAt,
        caption: i.caption ?? "",
        url: i.url,
        views: i.insights?.views,
        trial: i.isSharedToFeed === undefined ? undefined : classifyVisibility(i) === "trial",
      }));
  } catch {
    // Saved connector posts lack the feed flag. Only the scoped publication log can identify their type.
    measuredAt = a.pulledAt;
    reels = (a.posts ?? []).filter((p) => p.kind === "reel").map((p) => ({ id: p.id, at: p.at, caption: p.text, url: p.url, views: p.views }));
    warnings.push("Could not refresh Instagram. Only saved results for Reels posted through Scheduler can be compared.");
  }
  if (a.pulledAt && measuredAt === now) {
    const saved = new Map(a.posts?.filter((p) => p.kind === "reel").map((p) => [p.id, p.views]));
    for (const reel of reels) {
      if (reel.views !== undefined || reel.at > a.pulledAt || saved.get(reel.id) === undefined) continue;
      reel.views = saved.get(reel.id);
      reel.savedAt = a.pulledAt;
    }
  }
  const history = new Map(reels.filter((r) => r.at >= since && r.at <= now).map((r) => [r.id, r]));
  const own = posts.filter((p) => p.account === a.key);
  for (const p of own) {
    const at = p.finishedAt ?? p.at;
    if (p.state !== "done" || at < since || at > now) continue;
    const id = p.mediaId || p.id;
    const reel = history.get(id);
    // A trial can later be shared to followers. Keep its original distribution separate.
    history.set(id, { id, at, caption: p.caption, ...reel, trial: !!p.trial, itemId: p.itemId, versionId: p.versionId });
  }
  const all = [...history.values()];
  const savedAt = all.find((r) => r.savedAt)?.savedAt;
  const age = (r: Reel) => (r.savedAt ?? measuredAt ?? 0) - r.at;
  const mature = all.filter((r) => age(r) >= 2 * day);
  const measured = mature.filter((r): r is Measured => r.trial !== undefined && r.views !== undefined && Number.isFinite(r.views) && r.views >= 0);
  if (measured.length < mature.length) warnings.push("Some Reels are missing view counts or distribution details and are excluded.");
  const publicReels = measured.filter((r) => !r.trial);
  const regular = timing(publicReels, timezone);
  const trials = timing(
    measured.filter((r) => r.trial),
    timezone,
  );
  const { repeats, openings, files } = repetition(
    all.filter((r) => r.trial !== undefined),
    own.filter((p) => p.state === "scheduled"),
  );
  const older = publicReels.filter((r) => age(r) >= 30 * day);
  const recycleBaseline = older.length >= 5 ? median(older.map((r) => r.views)) : undefined;
  const recycle = older
    .filter((r) => {
      const start = opening(r.caption);
      return (
        recycleBaseline !== undefined &&
        r.views > recycleBaseline &&
        (!start || openings.get(start) === r.at) &&
        (!r.versionId || files.get(r.versionId) === r.at)
      );
    })
    .sort((a, b) => b.views - a.views)
    .slice(0, 5);
  return {
    timezone,
    measuredAt,
    savedAt,
    warnings,
    regular,
    trials,
    recommendations: recommend(regular),
    trialRecommendations: recommend(trials),
    repeats,
    recycle,
    recycleBaseline,
    recycleSamples: older.length,
  };
}
