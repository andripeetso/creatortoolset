import { localZone, publisherClock } from "./PublisherClock";
import { occupiedMinutes } from "@contracts/posting-times";
import type { CalendarPost, TrialStats } from "@contracts/social";

const pad = (n: number) => String(n).padStart(2, "0");
export const dayKey = (d: Date) => [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join("-");
export const thumb = (id: string) => "/api/library/media/" + encodeURIComponent(id) + "/thumb";
export const calendarCover = (p: CalendarPost) => p.instagram ? p.instagram.cover : thumb(p.versionId);
export const withRelease = (post: CalendarPost, released?: boolean): CalendarPost =>
  post.trial && released !== undefined && !post.trialStatus?.released
    ? { ...post, trialStatus: { ...post.trialStatus, released } } : post;
export const calendarKind = (p: CalendarPost) =>
  p.trialStatus?.released ? "Public" : p.instagram?.kind ?? (p.trial ? "Trial" : p.platform === "instagram" ? "Regular Reel" : "");

export function trialReleases(p: CalendarPost) {
  if (!p.trialStatus) return [];
  const { released, crossposted } = p.trialStatus;
  const trial = p.instagram?.kind === "Likely trial" ? "Likely trial" : "Trial";
  return [
    {
      platform: "instagram" as const,
      active: released,
      label: released === undefined ? "Unknown" : released ? "Public" : trial,
      detail: released === undefined ? "Instagram release unknown" : released ? "Public on Instagram" : trial + " on Instagram",
    },
    {
      platform: "facebook" as const,
      active: crossposted,
      label: crossposted === undefined ? "Unknown" : crossposted ? "Shared" : "Not shared",
      detail: crossposted === undefined ? "Facebook via Instagram · Unknown"
        : crossposted ? "Shared to Facebook through Instagram" : "Not shared to Facebook through Instagram",
    },
  ];
}

export const trialDetails = (p: CalendarPost) => trialReleases(p).map(r => r.detail);

export const calendarSource = (p: CalendarPost) =>
  p.instagram ? (p.mobile ? "Instagram · Phone" : "Instagram import") : p.mobile ? "Publisher · Mobile" : "Publisher";

// The same Reel can arrive from both Publisher and the Instagram feed, or on overlapping pages.
export function mergeHistory(local: CalendarPost[], imported: CalendarPost[]) {
  const seen = new Map<string, CalendarPost>();
  const keys = (p: CalendarPost) => [p.mediaId, p.url?.split(/[?#]/)[0]?.replace(/\/$/, "")]
    .filter(Boolean).map(value => p.account + "/" + value);
  const extra = imported.filter(p => {
    if (!p.instagram) return false;
    const aliases = keys(p);
    if (aliases.some(k => seen.has(k))) return false;
    for (const key of aliases) seen.set(key, p);
    return true;
  });
  const matched = new Set<CalendarPost>();
  const posts = local.map(p => {
    const remote = keys(p).map(key => seen.get(key)).find(Boolean);
    if (remote) matched.add(remote);
    // Keep Publisher's file and schedule. A missing history entry leaves both answers unknown.
    return p.trial && p.state === "done" ? { ...p, trialStatus: remote?.trialStatus ?? p.trialStatus ?? {} } : p;
  });
  return [...posts, ...extra.filter(p => !matched.has(p))].sort((a, b) => a.at - b.at);
}

export const status = {
  scheduled: "Scheduled",
  running: "Publishing",
  done: "Published",
  failed: "Failed",
  cancelled: "Cancelled",
  unconfirmed: "Check account",
};

export function needsAttention(p: CalendarPost, now: number) {
  return (p.state === "done" && !!p.error) || p.state === "failed" || p.state === "unconfirmed" || (p.state === "scheduled" && p.at < now);
}

// Only suggest times repeated on different days. A queue describes habits, not audience performance.
export function usualTimes(posts: CalendarPost[], account: string, zone = localZone) {
  const clock = publisherClock(zone);
  const days = new Map<string, Set<string>>();
  for (const p of posts) {
    if (p.account !== account || !p.revision || (p.state !== "scheduled" && p.state !== "done")) continue;
    const slot = clock.time(p.at);
    if (!days.has(slot)) days.set(slot, new Set());
    days.get(slot)!.add(clock.key(p.at));
  }
  return [...days]
    .filter(([, dates]) => dates.size > 1)
    .sort((a, b) => b[1].size - a[1].size)
    .slice(0, 2)
    .map(([slot]) => slot)
    .sort();
}

export function fillSlots(
  start: string,
  times: string[],
  count: number,
  posts: CalendarPost[],
  account: string,
  now: number,
  zone = localZone,
) {
  const clock = publisherClock(zone);
  const slots: number[] = [];
  const hours = [...new Set(times)].sort();
  const date = new Date(start + "T12:00");
  if (dayKey(date) !== start || !hours.length || hours.some((t) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t))) return slots;
  const taken = occupiedMinutes(posts, account);
  // Step in civil calendar days, so a clock change never shifts later posts.
  if (start < clock.key(now)) return slots;
  while (slots.length < count && date.getFullYear() <= 9999) {
    for (const hour of hours) {
      const d = clock.instant(dayKey(date) + "T" + hour);
      if (d > now && !taken.has(Math.floor(+d / 60000))) slots.push(+d);
      if (slots.length === count) break;
    }
    date.setDate(date.getDate() + 1);
  }
  return slots;
}

export function trialRates(stats: TrialStats) {
  const rate = (count?: number) =>
    stats.reach && stats.reach > 0 && count !== undefined ? Math.round((count * 10000) / stats.reach) / 10 : undefined;
  return { ...stats, saveRate: rate(stats.saved), shareRate: rate(stats.shares) };
}

export function postsByDay(posts: CalendarPost[], keyFor: (at: number) => string) {
  const days = new Map<string, CalendarPost[]>();
  for (const post of posts) {
    const key = keyFor(post.at);
    if (!days.has(key)) days.set(key, []);
    days.get(key)!.push(post);
  }
  return days;
}
