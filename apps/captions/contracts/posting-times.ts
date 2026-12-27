import { instantOf, validTimezone, wallOf } from "./automations";

export type WeeklySlot = { weekday: number; time: string };
export type PostingTimes = { account: string; timezone: string; slots: WeeklySlot[]; revision: string };

export function validTimes({ timezone, slots, revision }: PostingTimes): boolean {
  return (
    typeof revision === "string" &&
    typeof timezone === "string" &&
    validTimezone(timezone) &&
    Array.isArray(slots) &&
    slots.every(
      (s) =>
        s &&
        Number.isInteger(s.weekday) &&
        s.weekday >= 0 &&
        s.weekday <= 6 &&
        typeof s.time === "string" &&
        /^([01]\d|2[0-3]):[0-5]\d$/.test(s.time),
    ) &&
    new Set(slots.map((s) => s.weekday + s.time)).size === slots.length
  );
}

type Booking = { account: string; at: number; id: string; state?: string };
export function occupiedMinutes(posts: Booking[], account: string, except?: string) {
  return new Set(
    posts
      .filter((p) => p.account === account && p.id !== except && p.state !== "cancelled" && p.state !== "failed")
      .map((p) => Math.floor(p.at / 60000)),
  );
}

const day = 86400000;
// Walk the account's own calendar. Skip nonexistent wall times and use a repeated hour only once.
export function slotsBetween({ timezone, slots }: PostingTimes, from: number, until: number): number[] {
  if (!slots.length || !(from < until) || !Number.isFinite(from + until)) return [];
  const last = wallOf(until, timezone);
  const result: number[] = [];
  for (let date = Math.floor(wallOf(from, timezone) / day) * day; date <= last; date += day) {
    const weekday = new Date(date).getUTCDay();
    for (const slot of slots) {
      if (slot.weekday !== weekday) continue;
      const wall = date + (Number(slot.time.slice(0, 2)) * 60 + Number(slot.time.slice(3))) * 60000;
      const at = instantOf(wall, timezone);
      if (at >= from && at < until && wallOf(at, timezone) === wall) result.push(at);
    }
  }
  return result.sort((a, b) => a - b);
}

export function openings(schedule: PostingTimes, from: number, count: number, occupied: Set<number>) {
  const result: number[] = [];
  if (!Number.isFinite(from) || !Number.isSafeInteger(count) || count <= 0 || !validTimes(schedule) || !schedule.slots.length) return result;
  for (let start = from; result.length < count && start < Date.UTC(10000, 0); start += 7 * day) {
    for (const at of slotsBetween(schedule, start, start + 7 * day)) {
      if (!occupied.has(Math.floor(at / 60000))) result.push(at);
      if (result.length === count) break;
    }
  }
  return result;
}
