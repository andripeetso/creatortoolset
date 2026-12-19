import { DRIVERS, type LimitWindow, type LimitsIdentity, type ProvidersView } from "@contracts/providers";
import { limitResetAt } from "@contracts/plans";

/**
 * The plan-limit numbers behind Settings → Usage → Plan limits. Pure: every figure comes from the latest readings and `now`,
 * so nothing here keeps history.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A window at or under this share left is amber, in Settings → Usage and in the bar on top of every page. */
export const LOW = 20;

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** Percent of the window left, to the nearest whole percent. */
export const leftOf = (used: number) => Math.round(100 - clamp(used, 0, 100));

/** "2d 4h", "3h 5m", "41m". */
export function formatDuration(ms: number): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** "resets in 2h 5m", "resets now", "resets in under a minute"; null when the window has no reset. */
export function resetsIn(w: LimitWindow, now: number): string | null {
  if (w.resetsAt === undefined) return null;
  if (w.resetsAt <= now) return "resets now";
  if (w.resetsAt - now < MINUTE) return "resets in under a minute";
  return `resets in ${formatDuration(w.resetsAt - now)}`;
}

export const identityKey = (i: LimitsIdentity) => `${i.device}\n${i.driver}\n${i.label}`;

/**
 * One window as it counts for its login now. A Claude login whose weekly is used up can't spend its session, so its
 * session reads used until the weekly comes back, or the session if it is still running past the weekly.
 */
export function countedWindow(identity: LimitsIdentity, reported: LimitWindow, now: number): LimitWindow {
  const spent =
    reported.kind === "session"
      ? identity.windows.find(
          (w) =>
            w.usedPercent >= 100 &&
            (identity.driver === "claude" ? w.id === "seven_day" : identity.driver === "codex" && w.kind === "weekly"),
        )
      : undefined;
  if (!spent) return reported;

  const weeklyReset = spent.resetsAt ?? null;
  const sessionReset = reported.resetsAt ?? null;
  const cutoff = Math.max(now, identity.at);
  // A stale or missing clock cannot tell when the blocked quota becomes usable, so the session shows used with no reset.
  const clockOk = weeklyReset !== null && sessionReset !== null && weeklyReset > cutoff && sessionReset > cutoff;
  const resetsAt = clockOk ? (sessionReset > weeklyReset && reported.usedPercent >= 100 ? sessionReset : weeklyReset) : undefined;
  const { windowMs: _length, resetsAt: _reset, ...rest } = reported;
  void _length;
  void _reset;
  return { ...rest, usedPercent: 100, ...(resetsAt !== undefined ? { resetsAt } : {}) };
}

/**
 * When a Claude login can run again after a usage limit, in Usage's words ("resets in 2h 9m"): the latest reset among its
 * windows that are used up, since every one of them has to come back. Null when no reading shows a used-up window, or one
 * of them has no reset time. ponytail: Claude logins only; Codex limits are not needed by a scheduled task.
 */
export function claudeLimitReset(limits: LimitsIdentity[], now: number): string | null {
  const used = limits.filter((i) => i.driver === "claude").flatMap((i) => i.windows).filter((w) => w.usedPercent >= 100);
  if (used.length === 0 || used.some((w) => w.resetsAt === undefined)) return null;
  const latest = used.reduce((a, b) => ((b.resetsAt ?? 0) > (a.resetsAt ?? 0) ? b : a));
  return resetsIn(latest, now);
}

/**
 * The sentence for a login with no usable reading, or null. `customEndpoint`: the Mac reports that this Claude folder sends
 * its requests to a custom endpoint (ANTHROPIC_BASE_URL), which has no claude.ai plan to read.
 */
export function noticeOf(i: LimitsIdentity, customEndpoint = false): string | null {
  if (i.state === "no_login") {
    if (i.driver === "codex") return "No ChatGPT sign-in in this account folder.";
    if (i.driver === "antigravity") return "No Antigravity sign-in on this Mac.";
    return customEndpoint
      ? "This account folder sends its requests to another address than Claude's, so it has no plan limits."
      : "No Claude sign-in in this account folder.";
  }
  if (i.state === "signed_out") return "Signed out in this account folder.";
  if (i.state === "error") return `Could not read the limits${i.error ? ` (${i.error})` : ""}.`;
  return i.windows.length === 0 ? "No limits reported." : null;
}

/**
 * The one plan line the bar on top of every page shows (PlanLimitPill), or null while every plan has room. A used-up plan
 * first, then the window with the least left at or under LOW. A call that met the limit (the AI's check note, mac-claude.ts)
 * counts until a newer reading of that login says otherwise, so it shows even while Plan limits are off on the Mac.
 * `dismissed` is what the person put away (PlanLimitPill's Dismiss), each by its key till the time kept with it: the next
 * line shows in its place, and a plan put away while low comes back once it is used up.
 */
export interface PlanAlert {
  text: string;
  full: string;
  /** which plan and how far gone, the same from one reading to the next */
  key: string;
  /** when it resets (ms), where that is known */
  until?: number;
}
/**
 * Till when Dismiss puts a line away: its reset, or a day where none is known. An hour over for a reset more than a day
 * off: that one is said in whole hours ("in 3 days, 18 hours") and worked out again from each refused call, so it may
 * then land that much later, and the line would come back for its last hour.
 */
export const putAwayTill = (a: PlanAlert, now: number): number => {
  const till = a.until ?? now + DAY;
  return till - now > DAY ? till + HOUR : till;
};

export function planAlert(view: ProvidersView, now: number, dismissed: Record<string, number> = {}): PlanAlert | null {
  const name = (d: string) => DRIVERS.find((x) => x.id === d)?.label ?? d;
  const isDisabled = (key: string) => {
    const at = key.indexOf(":");
    const scope = at < 0 ? "workspace" : key.slice(0, at);
    const id = at < 0 ? key : key.slice(at + 1);
    const set = scope === "workspace" ? view.workspace?.settings : view.own;
    const inst = set?.instances.find((x) => x.id === id);
    return !!inst && !inst.enabled;
  };
  const put = (key: string) => (dismissed[key] ?? 0) > now;
  let low: (PlanAlert & { left: number }) | null = null;
  for (const i of view.limits) {
    if (i.state !== "ok") continue;
    if (i.instances.length && i.instances.every(isDisabled)) continue;
    for (const raw of i.windows) {
      // its reset has passed and the Mac has not read it again yet (every five minutes, or not while it sleeps): the plan is back
      if (raw.resetsAt !== undefined && raw.resetsAt <= now) continue;
      const w = countedWindow(i, raw, now);
      const left = leftOf(w.usedPercent);
      const key = `${identityKey(i)}\n${w.id}\n${left === 0 ? "out" : "low"}`;
      if (left > LOW || (low && low.left <= left) || put(key)) continue;
      const reset = resetsIn(w, now);
      const text = left === 0 ? `${name(i.driver)} · ${w.label} used up${reset ? ` · ${reset}` : ""}` : `${name(i.driver)} · ${w.label}: ${left}% left`;
      low = { text, full: `${text}${left && reset ? ` · ${reset}` : ""}`, key, until: w.resetsAt, left };
    }
  }
  if (low?.left === 0) return low;
  for (const [key, c] of Object.entries(view.checks ?? {})) {
    if (!c.note || isDisabled(key) || put(key) || view.limits.some((i) => i.instances.includes(key) && i.at > c.at)) continue;
    // "Your Claude plan's weekly limit is reached; it resets 5pm." → "Claude weekly limit reached · resets 5pm"; a reset
    // said as a span ("in 3 days, 18 hours") counts down from the check, and once it has passed the plan is back
    const until = c.resetAt ?? limitResetAt(c.note, c.at);
    if (until !== null && until <= now) continue;
    const m = /^Your (.+?) plan's (.+?) is reached(?:; it resets (.+?))?\.$/.exec(c.note);
    const reset = until !== null ? (until - now < MINUTE ? "resets in under a minute" : `resets in ${formatDuration(until - now)}`) : m?.[3] && `resets ${m[3]}`;
    return { text: m ? `${m[1]} ${m[2]} reached${reset ? ` · ${reset}` : ""}` : c.note, full: c.note, key, until: until ?? undefined };
  }
  return low;
}
