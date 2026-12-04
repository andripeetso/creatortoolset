import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { Check, CircleStop, Link2, Loader2, X } from "lucide-react";
import type { AssistantMessage, AssistantWork } from "@contracts/assistant";
import { cn } from "@/lib/utils";
import { WORK_ICONS } from "./work-icons";


/** Extract an edit id from a running edit card (`edit:<id>`, `edit:<id>:...`, or `cut:<id>:...`). */
function runningEditId(w: AssistantWork): string | null {
  if (w.kind !== "edit" || w.status !== "running") return null;
  const m = /^(?:edit|cut):([^:]+)/.exec(w.id);
  return m?.[1] ?? null;
}

function WorkCardRow({ w }: { w: AssistantWork }) {
  const navigate = useNavigate();
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (w.status !== "running") {
      setStopping(false);
      setError("");
    }
  }, [w.status]);
  const Icon = WORK_ICONS[w.kind] ?? Link2;
  const external = /^https?:\/\//.test(w.href);
  const editId = runningEditId(w);

  const stop = async () => {
    if (!editId) return;
    setStopping(true);
    setError("");
    try {
      const r = await fetch(`/api/editor/${encodeURIComponent(editId)}/stop`, { method: "POST" });
      if (!r.ok) {
        const j = (await r.json().catch(() => null)) as { error?: string } | null;
        throw new Error(j?.error || "Could not stop edit");
      }
    } catch (e) {
      setStopping(false);
      setError((e as Error).message);
    }
  };

  const open = (e: React.MouseEvent) => {
    // in the app: move there with the dock still open (a modified click still opens a tab)
    if (external || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(w.href);
  };

  if (editId) {
    return (
      <li className="motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-300">
        <div className="flex items-center gap-2 rounded-xl border border-border bg-background/60 pr-2.5 transition-colors hover:bg-muted">
          <a
            href={w.href}
            onClick={open}
            className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)]"
            title="Open"
          >
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <Icon className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-foreground">{w.title}</span>
              {w.detail && <span className="block truncate text-xs text-muted-foreground">{w.detail}</span>}
            </span>
          </a>
          <button
            type="button"
            disabled={stopping}
            onClick={() => void stop()}
            className="shrink-0 rounded-full border border-border bg-background px-2.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)] disabled:opacity-60"
            title="Stop edit"
          >
            {stopping ? "Stopping" : "Stop"}
          </button>
          <Status status={w.status} />
        </div>
        {error && <p className="mt-1 px-1 text-xs text-destructive">{error}</p>}
      </li>
    );
  }

  return (
    <li className="motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-300">
      <a
        href={w.href}
        {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
        onClick={open}
        className="flex items-center gap-2.5 rounded-xl border border-border bg-background/60 px-3 py-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)]"
        title={external ? "Open in a new tab" : "Open"}
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Icon className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{w.title}</span>
          {w.detail && <span className="block truncate text-xs text-muted-foreground">{w.detail}</span>}
        </span>
        <Status status={w.status} />
      </a>
    </li>
  );
}

/**
 * The finished edit cards whose draft shows in the same reply or a later one: the draft card took their place (it
 * opens Review and the Editor), so the chat shows one card for it, not two.
 */
export function servedWork(messages: AssistantMessage[]): Set<AssistantWork> {
  const hidden = new Set<AssistantWork>();
  const served = new Set<string>();
  for (const m of [...messages].reverse()) {
    for (const v of m.media ?? []) {
      const id = /^\/editor\/([^/?#]+)/.exec(v.cut?.editor ?? "")?.[1];
      if (id) served.add(id);
    }
    for (const w of m.work ?? []) {
      const id = w.kind === "edit" && w.status === "done" ? /^(?:edit|cut):([^:]+)/.exec(w.id)?.[1] : undefined;
      if (id && served.has(id)) hidden.add(w);
    }
  }
  return hidden;
}

/** What the reply started or opened (a Workshop session, an edit, a link): a card each, the whole card opens it. `hidden`: servedWork. */
export function WorkCards({ work: all, hidden, className }: { work?: AssistantWork[]; hidden?: Set<AssistantWork>; className?: string }) {
  const work = all?.filter((w) => !hidden?.has(w));
  if (!work?.length) return null;
  return (
    <ul className={cn("my-1.5 space-y-1.5", className)}>
      {work.map((w) => (
        <WorkCardRow key={w.id} w={w} />
      ))}
    </ul>
  );
}

function Status({ status }: { status: AssistantWork["status"] }) {
  if (status === "running") return <Loader2 className="size-4 shrink-0 text-[var(--tint)] motion-safe:animate-spin" aria-label="Running" />;
  if (status === "failed") return <X className="size-4 shrink-0 text-destructive" aria-label="Failed" />;
  if (status === "stopped") return <CircleStop className="size-4 shrink-0 text-muted-foreground" aria-label="Stopped" />;
  return <Check className="size-4 shrink-0 text-emerald-500" aria-label="Done" />;
}

/** "35s", "1m 3s", "1h 2m 5s": how long a reply worked, zero parts left out. */
export function duration(ms: number) {
  const t = Math.max(0, Math.floor(ms / 1000));
  if (t < 60) return `${t}s`;
  const parts = [Math.floor(t / 3600), Math.floor((t % 3600) / 60), t % 60];
  return parts.flatMap((n, i) => (n ? [`${n}${"hms"[i]}`] : [])).join(" ");
}

/** How long it has been working, ticking: "1m 3s" at the top of a reply, `compact` "57s", "4m", "1h 5m" in Earlier chats. */
export function WorkingFor({ since, compact = false }: { since: number; compact?: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  // the server's clock and this one can differ: never below zero
  const ms = Math.max(0, now - since);
  const m = Math.floor(ms / 60_000);
  return <>{!compact || m < 1 ? duration(ms) : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`}</>;
}
