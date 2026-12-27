import type { CalendarPost, TrialStats } from "@contracts/social";

const pad = (n: number) => String(n).padStart(2, "0");
export const dayKey = (d: Date) => [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join("-");
export const time = (d: Date) => pad(d.getHours()) + ":" + pad(d.getMinutes());
export const zone = Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll("_", " ");
export const thumb = (id: string) => "/api/library/media/" + encodeURIComponent(id) + "/thumb";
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
export function usualTimes(posts: CalendarPost[], account: string) {
  const days = new Map<string, Set<string>>();
  for (const p of posts) {
    if (p.account !== account || !p.revision || (p.state !== "scheduled" && p.state !== "done")) continue;
    const d = new Date(p.at);
    const slot = time(d);
    if (!days.has(slot)) days.set(slot, new Set());
    days.get(slot)!.add(dayKey(d));
  }
  return [...days]
    .filter(([, dates]) => dates.size > 1)
    .sort((a, b) => b[1].size - a[1].size)
    .slice(0, 2)
    .map(([slot]) => slot)
    .sort();
}

export function occupiedMinutes(posts: CalendarPost[], account: string) {
  return new Set(posts.filter((p) => p.account === account && p.state !== "cancelled" && p.state !== "failed").map((p) => Math.floor(p.at / 60000)));
}

export function fillSlots(start: string, times: string[], count: number, posts: CalendarPost[], account: string, now: number) {
  const slots: number[] = [];
  const hours = [...new Set(times)].sort();
  const date = new Date(start + "T12:00");
  if (dayKey(date) !== start || !hours.length || hours.some((t) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t))) return slots;
  const taken = occupiedMinutes(posts, account);
  // Step in local calendar days, so a clock change never shifts later posts.
  const today = new Date(now);
  if (start < dayKey(today)) return slots;
  while (slots.length < count && date.getFullYear() <= 9999) {
    for (const hour of hours) {
      const d = new Date(dayKey(date) + "T" + hour);
      if (+d > now && time(d) === hour && !taken.has(Math.floor(+d / 60000))) slots.push(+d);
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

export function postsByDay(posts: CalendarPost[]) {
  const days = new Map<string, CalendarPost[]>();
  for (const post of posts) {
    const key = dayKey(new Date(post.at));
    if (!days.has(key)) days.set(key, []);
    days.get(key)!.push(post);
  }
  return days;
}
