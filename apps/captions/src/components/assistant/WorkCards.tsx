import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { Check, CircleStop, Link2, Loader2, X } from "lucide-react";
import type { AssistantMessage, AssistantWork } from "@contracts/assistant";
import type { Edit } from "@contracts/editor";
import { getEdit } from "@/lib/editor";
import { editLiveStatus } from "@/lib/editor-pipeline";
import { useCachedLoad } from "@/lib/local-cache";
import { cn } from "@/lib/utils";
import { WORK_ICONS } from "./work-icons";


/** Extract an edit id from a running edit card (`edit:<id>`, `edit:<id>:...`, or `cut:<id>:...`). */
function runningEditId(w: AssistantWork): string | null {
  if (w.kind !== "edit" || w.status !== "running") return null;
  const m = /^(?:edit|cut):([^:]+)/.exec(w.id);
  return m?.[1] ?? null;
}

function RunningEditCard({ w, editId, open }: { w: AssistantWork; editId: string; open: (e: React.MouseEvent) => void }) {
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const edit = useCachedLoad<Edit>(`/api/editor/${editId}`, () => getEdit(editId), { own: true });
  const live = editLiveStatus(edit.data);
  const statusText = live ? [live.headline, live.shortCounter, live.subtitle].filter(Boolean).join(" · ") : w.detail;
  const Icon = WORK_ICONS[w.kind] ?? Link2;

  const stop = async () => {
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

  return (
    <li className="motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-300">
      <div className="rounded-xl border border-border bg-background/60 transition-colors hover:bg-muted">
        <div className="flex items-center gap-2 pr-2.5">
          <a
            href={w.href}
            onClick={open}
            className={cn(
              "flex min-w-0 flex-1 items-center gap-2.5 px-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)]",
              live?.stages.length ? "pt-2 pb-1.5" : "py-2",
            )}
            title={statusText ? `${w.title} — ${statusText}` : "Open"}
          >
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <Icon className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-foreground">{w.title}</span>
              {statusText && (
                <span
                  aria-live="polite"
                  className={cn(
                    "block truncate text-xs tabular-nums",
                    live?.mode === "sheet" ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground",
                  )}
                >
                  {statusText}
                </span>
              )}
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
        {live && live.stages.length > 0 && (
          <ol className="grid auto-cols-fr grid-flow-col gap-1 px-3 pb-2" aria-label="Edit progress">
            {live.stages.map((s) => (
              <li
                key={s.key}
                title={s.label}
                aria-label={`${s.label}: ${s.state}`}
                aria-current={s.state === "active" || s.state === "waiting" ? "step" : undefined}
                className={cn(
                  "relative h-1 overflow-hidden rounded-full",
                  s.state === "done"
                    ? "bg-emerald-500"
                    : s.state === "active"
                      ? "bg-[color-mix(in_srgb,var(--tint)_25%,transparent)]"
                      : s.state === "waiting"
                        ? "bg-amber-500"
                        : s.state === "failed"
                          ? "bg-red-500"
                          : s.state === "stopped"
                            ? "bg-zinc-400/60"
                            : "bg-zinc-500/20",
                )}
              >
                {s.state === "active" &&
                  (live.activePct !== null ? (
                    <div
                      className="absolute inset-y-0 left-0 rounded-full bg-[var(--tint)] transition-[width] duration-500"
                      style={{ width: `${live.activePct}%` }}
                    />
                  ) : (
                    <div className="absolute inset-y-0 w-1/3 rounded-full bg-[var(--tint)] motion-safe:animate-[processing-progress-shimmer_1.6s_ease-in-out_infinite] motion-reduce:left-1/3 motion-reduce:animate-pulse" />
                  ))}
              </li>
            ))}
          </ol>
        )}
      </div>
      {error && <p className="mt-1 px-1 text-xs text-destructive">{error}</p>}
    </li>
  );
}

/** Work the chat's AI left running on the user's computer: it has no page to open, and a Stop while it runs. */
function BackgroundCard({ w }: { w: AssistantWork }) {
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const Icon = WORK_ICONS[w.kind];
  const stop = async () => {
    setStopping(true);
    setError("");
    const r = await fetch(`/api/assistant/background/${encodeURIComponent(w.id.slice("background:".length))}/stop`, { method: "POST" }).catch(() => null);
    if (r?.ok) return;
    setStopping(false);
    setError(((await r?.json().catch(() => null)) as { error?: string } | null)?.error || "Could not stop it");
  };
  return (
    <li className="motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-300">
      <div className="flex items-center gap-2.5 rounded-xl border border-border bg-background/60 px-3 py-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Icon className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{w.status === "running" ? w.title : "Background work"}</span>
          {w.detail && <span className="block truncate text-xs text-muted-foreground">{w.detail}</span>}
          {w.status === "running" && w.started && (
            <span className="block text-xs tabular-nums text-muted-foreground">
              <WorkingFor since={w.started} changed={w.changed ?? w.started} />
            </span>
          )}
          {(w.status === "stopped" || w.status === "failed") && (
            <span className="block text-xs text-muted-foreground">Work started separately may still be running.</span>
          )}
        </span>
        {w.status === "running" && (
          <button
            type="button"
            disabled={stopping}
            onClick={() => void stop()}
            className="shrink-0 rounded-full border border-border bg-background px-2.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)] disabled:opacity-60"
            title="Stop this work"
          >
            {stopping ? "Stopping" : "Stop"}
          </button>
        )}
        <Status status={w.status} />
      </div>
      {error && <p className="mt-1 px-1 text-xs text-destructive">{error}</p>}
    </li>
  );
}

function WorkCardRow({ w }: { w: AssistantWork }) {
  const navigate = useNavigate();
  const Icon = WORK_ICONS[w.kind] ?? Link2;
  const external = /^https?:\/\//.test(w.href);
  const editId = runningEditId(w);

  const open = (e: React.MouseEvent) => {
    // in the app: move there with the dock still open (a modified click still opens a tab)
    if (external || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(w.href);
  };

  if (editId) return <RunningEditCard w={w} editId={editId} open={open} />;
  if (w.kind === "background") return <BackgroundCard w={w} />;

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
  const seen = new Set<string>();
  for (const m of [...messages].reverse()) {
    for (const v of m.media ?? []) {
      const id = /^\/editor\/([^/?#]+)/.exec(v.cut?.editor ?? "")?.[1];
      if (id) served.add(id);
    }
    for (const w of m.work ?? []) {
      const sig = `${w.id}\0${w.status}\0${w.detail ?? ""}`;
      if (seen.has(sig)) {
        hidden.add(w);
        continue;
      }
      seen.add(sig);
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
export function WorkingFor({ since, compact = false, changed }: { since: number; compact?: boolean; changed?: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  // the server's clock and this one can differ: never below zero
  const ms = Math.max(0, now - since);
  const m = Math.floor(ms / 60_000);
  if (changed && now - changed >= 30_000)
    return <>{duration(ms)} · Waiting for an update · Last change {duration(now - changed)} ago</>;
  return <>{!compact || m < 1 ? duration(ms) : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`}</>;
}
