import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Gauge } from "lucide-react";
import { Link } from "react-router";
import { planAlert, type PlanAlert } from "@/lib/limits";
import { useProviders } from "@/lib/providers";
import { undoable } from "@/lib/undo";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { JobAiSwitcher } from "@/components/settings/JobAiPicker";

/** The plan lines put away on this device, each by its key (lib/limits.ts PlanAlert) till the time kept with it. */
const KEY = "plan-limit.dismissed";
const CHANGED = "ct-plan-limit-dismissed";
const stored = () => {
  try {
    return localStorage.getItem(KEY) ?? "{}";
  } catch {
    return "{}";
  }
};
const store = (next: Record<string, number>) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // no storage here: the line stays
  }
  window.dispatchEvent(new Event(CHANGED));
};
// both pills (the bar's and the chat list's) and every other window follow one Dismiss
const watch = (cb: () => void) => {
  window.addEventListener(CHANGED, cb);
  window.addEventListener("storage", cb);
  return () => {
    window.removeEventListener(CHANGED, cb);
    window.removeEventListener("storage", cb);
  };
};

/**
 * In the bar on top of every page, beside the account: an amber line while an AI plan is used up or nearly (lib/limits.ts
 * planAlert). Nothing while every plan has room. It opens a small menu: the Default AI, to move work to another one right
 * there; the Usage page's Limits; and Dismiss, which puts the line away till that plan resets (a day where the reset time
 * is not known). On a phone it is an amber dot on the account button's corner, taking no room in the bar, so the bar keeps
 * its one row (AppBar puts the two in one box).
 */
export function PlanLimitPill({ stacked }: { stacked?: boolean } = {}) {
  const view = useProviders().data;
  const [now, setNow] = useState(() => Date.now());
  const [open, setOpen] = useState(false);
  const raw = useSyncExternalStore(watch, stored);
  const dismissed = useMemo(() => {
    try {
      return (JSON.parse(raw) ?? {}) as Record<string, number>;
    } catch {
      return {};
    }
  }, [raw]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000); // "resets in 2h 5m" counts down
    return () => clearInterval(t);
  }, []);
  const alert = view ? planAlert(view, now, dismissed) : null;
  if (!alert) return null;
  const dismiss = (a: PlanAlert) => {
    const at = Date.now();
    const kept = Object.fromEntries(Object.entries(dismissed).filter(([, till]) => till > at));
    // a line still shown past its reset time (a reading not read again yet) goes for a day, as one with no reset time does
    store({ ...kept, [a.key]: a.until && a.until > at ? a.until : at + 24 * 3600_000 });
    setOpen(false);
    undoable("dismissed", () => store(kept));
  };
  // what is used up on one line, when it resets under it ("Resets in 3d 17h"); a reset the AI said as a span is counted down in `text` only
  const [what, reset] = (alert.full.startsWith(alert.text) ? alert.full : alert.text).split(/ · (?=resets )/);
  const resets = reset && reset[0]!.toUpperCase() + reset.slice(1);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {stacked ? (
          // the chat list's foot is narrow: two lines
          <button
            type="button"
            data-plan-pill
            title={alert.full}
            className="flex items-center gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-left transition-colors hover:bg-amber-500/15"
          >
            <Gauge className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
            <span className="min-w-0 leading-tight">
              <span className="block truncate text-xs font-medium">{what}</span>
              {resets && <span className="block truncate text-[11px] text-muted-foreground">{resets}</span>}
            </span>
          </button>
        ) : (
          <button
            type="button"
            data-plan-pill
            title={alert.full}
            className="flex h-8 max-w-72 items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 text-xs font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300 max-sm:absolute max-sm:-right-1.5 max-sm:-top-1.5 max-sm:z-10 max-sm:size-5 max-sm:justify-center max-sm:border-0 max-sm:bg-transparent max-sm:p-0 max-sm:hover:bg-transparent"
          >
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-amber-500 max-sm:size-2.5 max-sm:ring-2 max-sm:ring-background" />
            {/* a phone shows the dot alone; the words stay for a screen reader */}
            <span className="sr-only truncate sm:not-sr-only">{alert.text}</span>
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent side={stacked ? "top" : "bottom"} align={stacked ? "start" : "end"} className="w-80 space-y-3 p-3">
        <div className="flex items-start gap-2.5">
          <Gauge className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          <p className="min-w-0 text-sm leading-snug">
            <span className="block font-medium">{what}</span>
            {resets && <span className="block text-xs text-muted-foreground">{resets}</span>}
          </p>
        </div>
        {/* the picker draws nothing for an account with no AI of its own to change: its heading goes with it */}
        <div className="hidden space-y-1 has-[button]:block">
          <p className="text-xs text-muted-foreground">Default AI</p>
          <JobAiSwitcher label="Default AI" compact={false} align={stacked ? "start" : "end"} />
        </div>
        <div className="flex justify-end gap-1.5">
          <Button asChild size="xs" variant="ghost">
            <Link to="/usage?view=limits" onClick={() => setOpen(false)}>
              See limits
            </Link>
          </Button>
          <Button size="xs" variant="outline" title="Hide this until the plan resets" onClick={() => dismiss(alert)}>
            Dismiss
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
