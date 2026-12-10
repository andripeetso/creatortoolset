import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { BarChart3, ChevronDown, Gauge, X } from "lucide-react";
import { Link } from "react-router";
import { planAlert, putAwayTill, type PlanAlert } from "@/lib/limits";
import { useProviders } from "@/lib/providers";
import { undoable } from "@/lib/undo";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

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
 * In the bar on top of every page, beside the account: a compact limit pill while an AI plan is used up or nearly (lib/limits.ts
 * planAlert). Nothing while every plan has room. It opens a small menu: the Usage page's Limits, and Dismiss, which puts
 * the line away till that plan resets (lib/limits.ts putAwayTill). The AI to move work to is the button beside it
 * (DefaultAiButton). On a phone it is an amber dot on the account button's corner, taking no room in the bar, so the bar keeps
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
    store({ ...kept, [a.key]: putAwayTill(a, at) });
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
            className="flex items-center gap-2 rounded-md border border-border bg-transparent px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-accent data-[state=open]:bg-accent"
          >
            <Gauge className="size-3.5 shrink-0 text-amber-500" aria-hidden />
            <span className="min-w-0 flex-1 leading-tight">
              <span className="block truncate text-xs font-medium text-foreground">{what}</span>
              {resets && <span className="block truncate text-[11px] text-muted-foreground">{resets}</span>}
            </span>
          </button>
        ) : (
          <button
            type="button"
            data-plan-pill
            title={alert.full}
            className="flex h-7 max-w-72 items-center gap-1.5 rounded-md border border-border bg-transparent px-2 text-xs text-foreground outline-none transition-colors hover:bg-accent data-[state=open]:bg-accent max-sm:absolute max-sm:-right-1.5 max-sm:-top-1.5 max-sm:z-10 max-sm:size-5 max-sm:justify-center max-sm:border-0 max-sm:bg-transparent max-sm:p-0 max-sm:hover:bg-transparent"
          >
            <span aria-hidden className="size-2.5 shrink-0 rounded-full bg-amber-500 ring-2 ring-background sm:hidden" />
            <Gauge aria-hidden className="hidden size-3.5 shrink-0 text-amber-500 sm:block" />
            {/* a phone shows the dot alone; the words stay for a screen reader; max-sm:sr-only keeps truncate intact on sm+ */}
            <span className="min-w-0 truncate max-sm:sr-only">{what}</span>
            <ChevronDown aria-hidden className="hidden size-3 shrink-0 text-muted-foreground sm:block" />
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent
        side={stacked ? "top" : "bottom"}
        align={stacked ? "start" : "end"}
        collisionPadding={8}
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="w-auto min-w-64 max-w-80 p-1"
      >
        <div className="flex items-start gap-2 px-2 py-1.5">
          <Gauge className="mt-0.5 size-3.5 shrink-0 text-amber-500" aria-hidden />
          <div className="min-w-0 leading-snug">
            <p className="text-xs font-medium text-foreground">{what}</p>
            {resets && <p className="mt-0.5 text-[11px] text-muted-foreground">{resets}</p>}
          </div>
        </div>
        <div className="-mx-1 my-1 h-px bg-border" />
        <Link
          to="/usage?view=limits"
          onClick={() => setOpen(false)}
          className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-xs text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
        >
          <BarChart3 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span>See limits</span>
        </Link>
        <button
          type="button"
          title="Hide this until the plan resets"
          onClick={() => dismiss(alert)}
          className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-xs text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground"
        >
          <X className="size-3.5 shrink-0" aria-hidden />
          <span>Dismiss</span>
        </button>
      </PopoverContent>
    </Popover>
  );
}
