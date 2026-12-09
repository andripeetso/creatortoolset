import { useEffect, useState } from "react";
import { Gauge } from "lucide-react";
import type { AssistantMessage } from "@contracts/assistant";
import { limitChat, snoozeChat } from "@/lib/assistant";
import { cn } from "@/lib/utils";

/** "17:30", "tomorrow at 17:30", "15 Nov 17:30": when a limit resets, as the banner says it. */
export function upcoming(at: number, now = Date.now()): string {
  const time = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = (t: number) => {
    const d = new Date(t);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
  };
  const days = day(at) - day(now);
  if (days === 0) return time;
  if (days === 1) return `tomorrow at ${time}`;
  return `${new Date(at).toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

/** The banner's line: "Resumes 17:30" when the chat carries on by itself (a snooze past the reset is when), else "Resets 17:30". */
export function limitLineOf(limit: NonNullable<AssistantMessage["limit"]>, snoozed: number | undefined, now = Date.now()): string {
  if (!limit.until) return "Reset time unavailable; retry manually";
  const at = limit.resume && snoozed && snoozed > limit.until ? snoozed : limit.until;
  return `${limit.resume ? "Resumes" : "Resets"} ${upcoming(at, now)}`;
}

/** limitMessage's sentence (contracts/plans.ts): whose plan, which window, and when it resets as the AI said it. */
const SAID = /^Your (.+?) plan's (.+?) is reached(?:; it resets (.+?))?\.$/;

/** "Antigravity limit reached", "Claude weekly limit reached"; "Usage limit reached" when the words don't say whose. */
const limitTitle = (said: string): string => {
  const m = SAID.exec(said.trim());
  return m ? `${m[1]} ${m[2]} reached` : "Usage limit reached";
};

/**
 * A reply a usage limit stopped, as the chat shows it: a card saying whose plan is used up and when it resets. `said` is
 * the limit sentence ("Your Antigravity plan's weekly limit is reached; it resets …"), or a provider's own notice kept
 * as a reply before such notices became limits (contracts/plans.ts isLimitNotice).
 */
export function LimitNotice({ said, until }: { said: string; until?: number | null }) {
  const m = SAID.exec(said.trim());
  const when = until ? `${until > Date.now() ? "Resets" : "Reset"} ${upcoming(until)}` : m?.[3] ? `Resets ${m[3]}` : null;
  return (
    <div role="status" className="flex w-fit max-w-full items-center gap-3 rounded-xl border bg-muted/40 py-2 pr-4 pl-2">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-amber-500/15 text-amber-600 dark:text-amber-400">
        <Gauge className="size-4" aria-hidden />
      </span>
      <span className="min-w-0 leading-snug">
        <span className="block truncate text-sm font-medium">{limitTitle(said)}</span>
        {when && <span className="block truncate text-xs text-muted-foreground">{when}</span>}
      </span>
    </div>
  );
}

/**
 * Over the message box while the chat's newest reply is one a usage limit stopped: when the limit resets, and whether the
 * chat carries on by itself then ("Resume at reset" / "Cancel auto-resume", api/assistant.ts) or is put away till then
 * ("Snooze until reset" / "Wake now"). The server says it again on every change (sync), so nothing here is kept.
 */
export function LimitBanner({ chat, limit, snoozed, said = "" }: { chat: string; limit: NonNullable<AssistantMessage["limit"]>; snoozed?: number; said?: string }) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [, tick] = useState(0);
  const passed = !!limit.until && limit.until <= Date.now();
  // the reset comes while the banner is up: Snooze can't wait for a time gone by
  useEffect(() => {
    if (!limit.until || passed) return;
    const t = window.setTimeout(() => tick((n) => n + 1), Math.min(limit.until - Date.now() + 50, 2 ** 31 - 1));
    return () => window.clearTimeout(t);
  }, [limit.until, passed]);
  const act = async (call: () => Promise<{ ok: boolean; error?: string }>, what: string) => {
    setPending(true);
    setFailed(null);
    const r = await call();
    setPending(false);
    if (!r.ok) setFailed(`${what}: ${r.error ?? "not saved"}`);
  };
  const button = "shrink-0 rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-amber-500/15 disabled:pointer-events-none disabled:opacity-50";
  // the buttons go under the words when the chat is too narrow for both on one line, so neither is cut short
  return (
    <div role="alert" className="mx-4 -mb-4 rounded-t-2xl border border-b-0 border-amber-300/70 bg-amber-50 px-3 pt-2 pb-6 motion-safe:animate-in motion-safe:fade-in dark:border-amber-400/25 dark:bg-amber-400/10">
      <div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
        <span className="flex min-w-40 flex-1 items-center gap-2.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-amber-500/15 text-amber-600 dark:text-amber-400">
            <Gauge className="size-3.5" aria-hidden />
          </span>
          <span className="min-w-0 leading-tight">
            <span className="block truncate text-xs font-medium">{limitTitle(said)}</span>
            <span className={cn("block truncate text-[11px]", failed ? "text-destructive" : "text-muted-foreground")}>{failed ?? limitLineOf(limit, snoozed)}</span>
          </span>
        </span>
        {limit.until && (
          <span className="flex shrink-0 items-center gap-1">
            <button type="button" className={button} disabled={pending} onClick={() => void act(() => limitChat(chat, !limit.resume), "Could not change auto-resume")}>
              {pending ? "Saving…" : limit.resume ? "Cancel auto-resume" : "Resume at reset"}
            </button>
            <button
              type="button"
              className={button}
              disabled={pending || (!snoozed && passed)}
              onClick={() => void act(() => snoozeChat(chat, snoozed ? null : limit.until!), "Could not snooze chat")}
            >
              {pending ? "Saving…" : snoozed ? "Wake now" : "Snooze until reset"}
            </button>
          </span>
        )}
      </div>
    </div>
  );
}
