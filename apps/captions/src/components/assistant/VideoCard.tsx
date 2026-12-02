import { useEffect, useState, type MouseEvent } from "react";
import { useNavigate } from "react-router";
import { ArrowRight, ArrowUpRight, Loader2, RotateCcw, Trash2, X } from "lucide-react";
import type { AssistantMedia, CutState } from "@contracts/assistant";
import type { DiscardCutResult } from "@contracts/editor";
import { usePlayFrom, type Local } from "@/lib/play-here";
import "@/lib/one-player";
import { undoable } from "@/lib/undo";
import type { ReviewView } from "@/lib/review";

type Cut = NonNullable<AssistantMedia["cut"]>;

/** Parse `/editor/<editId>/<variant>` from a cut's editor link. */
function editorRef(href?: string): { editId: string; variant?: string } | null {
  if (!href) return null;
  const m = /^\/editor\/([^/?#]+)(?:\/([^/?#]+))?/.exec(href);
  return m ? { editId: m[1]!, variant: m[2] } : null;
}

/** Restore just the Editor side of a discarded cut. */
async function restoreDiscardedEdit(discarded: DiscardCutResult): Promise<void> {
  if (discarded.mode === "edit") {
    await fetch(`/api/editor/${encodeURIComponent(discarded.editId)}/restore`, { method: "POST" });
  } else if (discarded.variant) {
    await fetch(`/api/editor/${encodeURIComponent(discarded.editId)}/versions/${encodeURIComponent(discarded.variant)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trashed: false }),
    });
  }
}

/** Move a cut's Editor edit/variant and Review video to trash; checks Editor first so a 403 never leaves a half-delete. */
async function trashCut(cut: Pick<Cut, "asset" | "editor">): Promise<DiscardCutResult | null> {
  const ed = editorRef(cut.editor);
  let discarded: DiscardCutResult | null = null;
  if (ed) {
    const er = await fetch(`/api/editor/${encodeURIComponent(ed.editId)}/discard`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ed.variant ? { variant: ed.variant } : {}),
    });
    if (!er.ok && er.status !== 404) {
      const j = (await er.json().catch(() => null)) as { error?: string } | null;
      throw new Error(j?.error || "Could not move edit to trash");
    }
    if (er.ok) discarded = (await er.json().catch(() => null)) as DiscardCutResult | null;
  }
  const r = await fetch(`/api/review/assets/${encodeURIComponent(cut.asset)}`, { method: "DELETE" });
  if (!r.ok && r.status !== 404) {
    if (discarded) await restoreDiscardedEdit(discarded).catch(() => {});
    const j = (await r.json().catch(() => null)) as { error?: string } | null;
    throw new Error(j?.error || "Could not move draft to trash");
  }
  return discarded;
}

/** Undo of trashCut: restore the Review video and its Editor edit/variant. */
async function untrashCut(cut: Pick<Cut, "asset">, discarded: DiscardCutResult | null): Promise<void> {
  const r = await fetch(`/api/review/trash/${encodeURIComponent(cut.asset)}/restore`, { method: "POST" });
  if (!r.ok && r.status !== 404) {
    const j = (await r.json().catch(() => null)) as { error?: string } | null;
    throw new Error(j?.error || "Could not restore draft");
  }
  if (discarded) await restoreDiscardedEdit(discarded);
}

/** Set approval status on that Review video and version. Returns Finals error if any on approve. */
export async function setCutApproval(cut: Pick<Cut, "asset" | "n">, status: "approved" | "rejected" | "needs_review"): Promise<string | undefined> {
  const r = await fetch(`/api/review/assets/${cut.asset}/approval`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status, version: cut.n }),
  });
  const j = (await r.json().catch(() => null)) as { error?: string; finals?: { error?: string } } | null;
  if (!r.ok) {
    const fallback = status === "approved" ? "Could not approve" : status === "rejected" ? "Could not reject" : "Could not restore";
    throw new Error(j?.error || fallback);
  }
  return j?.finals?.error;
}

/** Approve on that Review video and version. The answer is why it did not go to Finals, when it did not (an owner's Approve sends it there). */
export const approveCut = (cut: Pick<Cut, "asset" | "n">): Promise<string | undefined> => setCutApproval(cut, "approved");

const btn = "rounded-full px-3 py-1.5 text-center text-xs font-medium transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)] disabled:opacity-60";
const outline = "whitespace-nowrap border hover:border-[color-mix(in_srgb,var(--tint)_50%,transparent)] hover:text-[var(--tint)]";
const primary = "bg-[var(--tint)] text-white hover:opacity-90";

/** A ready cut's own buttons: Open in Review, Open in Editor (that version's timeline), a next-pass button when another pass waits, Reject, and Trash. Final approval stays in Review. */
function CutButtons({
  media,
  cut,
  state,
  open,
  onReject,
  onDelete,
  rejecting,
  rejectError,
}: {
  media: AssistantMedia;
  cut: Cut;
  state?: CutState;
  open: (e: MouseEvent, href: string) => void;
  onReject?: () => void;
  onDelete?: () => void;
  rejecting: boolean;
  rejectError: string;
}) {
  const [passState, setPassState] = useState<"idle" | "busy" | "done">("idle");
  const [passError, setPassError] = useState("");
  const startNext = async () => {
    setPassState("busy");
    setPassError("");
    try {
      await approveCut(cut);
      setPassState("done");
    } catch (e) {
      setPassState("idle");
      setPassError((e as Error).message);
    }
  };
  const error = passError || rejectError;
  return (
    <div className="space-y-1 px-3 pb-2.5">
      <div className="flex flex-wrap gap-2">
        <a href={media.href} onClick={(e) => open(e, media.href)} className={`${btn} ${cut.next ? `shrink-0 ${outline}` : `flex-1 whitespace-nowrap ${primary}`}`}>
          Open in Review
        </a>
        {cut.editor && (
          <a href={cut.editor} onClick={(e) => open(e, cut.editor!)} className={`${btn} ${cut.next ? "shrink-0" : "flex-1"} ${outline}`}>
            Open in Editor
          </a>
        )}
        {cut.next && (
          <button type="button" disabled={passState !== "idle" || rejecting} onClick={() => void startNext()} className={`${btn} ${primary} flex min-w-0 flex-1 basis-28 items-center justify-center gap-1`}>
            <span className="truncate">{passState === "done" ? `Adding ${cut.next}` : `Add ${cut.next}`}</span>
            {passState !== "done" && <ArrowRight className="size-3.5 shrink-0" aria-hidden />}
          </button>
        )}
        {onReject && state !== "approved" && (
          <button
            type="button"
            disabled={rejecting || passState === "busy"}
            onClick={onReject}
            title="Reject this draft"
            className={`${btn} shrink-0 flex items-center justify-center gap-1 whitespace-nowrap border text-muted-foreground transition-colors hover:border-rose-500/50 hover:text-rose-600 dark:hover:text-rose-400`}
          >
            <X className="size-3.5 shrink-0" aria-hidden />
            <span>Reject</span>
          </button>
        )}
        {onDelete && state !== "approved" && (
          <button
            type="button"
            disabled={rejecting || passState === "busy"}
            onClick={onDelete}
            aria-label="Move to trash"
            title="Move draft and edit to trash"
            className={`${btn} shrink-0 flex items-center justify-center border px-2 text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive`}
          >
            <Trash2 className="size-3.5 shrink-0" aria-hidden />
          </button>
        )}
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/** A ready cut's version as Review has it, for its file on this computer (`local`, managers only); ?quiet marks nothing seen. */
async function cutLocal(cut: Cut): Promise<Local | undefined> {
  const r = await fetch(`/api/review/assets/${cut.asset}?quiet`);
  const view = r.ok ? ((await r.json()) as ReviewView) : null;
  const v = view?.asset.versions.find((x) => x.n === cut.n);
  return v?.local ? { path: v.local, bytes: v.bytes } : undefined;
}

/** One card's player: a ready cut plays from its file on this computer when it is here (lib/play-here.ts), else as sent. */
function CardVideo({ media: v }: { media: AssistantMedia }) {
  const play = usePlayFrom(v.src, v.cut && (() => cutLocal(v.cut!)));
  return (
    <video
      src={play.src}
      onError={play.onError}
      poster={v.poster}
      controls
      playsInline
      preload="metadata"
      className="mx-auto block max-h-80 max-w-full bg-black"
    />
  );
}

const clock = (s: number) => `${Math.floor(Math.round(s) / 60)}:${String(Math.round(s) % 60).padStart(2, "0")}`;

const COLLAPSED = new Set<CutState>(["replaced", "updating", "rejected", "removed"]);

function CutCard({ media: v, open }: { media: AssistantMedia; open: (e: MouseEvent, href: string) => void }) {
  const cut = v.cut!;
  const [override, setOverride] = useState<"active" | "rejected" | "removed" | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setOverride(undefined);
  }, [cut.state]);

  const state: CutState | undefined = override === "active" ? undefined : (override ?? cut.state);
  const collapsed = !!state && COLLAPSED.has(state);

  const reject = async () => {
    setBusy(true);
    setError("");
    try {
      await setCutApproval(cut, "rejected");
      setOverride("rejected");
      setExpanded(false);
      undoable("rejected", () => setCutApproval(cut, "needs_review").then(() => setOverride("active")));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const restore = async () => {
    setBusy(true);
    setError("");
    try {
      await setCutApproval(cut, "needs_review");
      setOverride("active");
      setExpanded(false);
      undoable("restored", () => setCutApproval(cut, "rejected").then(() => setOverride("rejected")));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const prev = state === "rejected" ? "rejected" : "active";
    setBusy(true);
    setError("");
    try {
      const discarded = await trashCut(cut);
      setOverride("removed");
      setExpanded(false);
      undoable("moved to trash", () => untrashCut(cut, discarded).then(() => setOverride(prev)));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (collapsed) {
    const struck = state === "rejected" || state === "removed" || !!cut.rejected;
    const latestHref = cut.latest ? `/review/${cut.asset}?v=${cut.latest}` : v.href;
    const chipBtn = "rounded-full border border-border/80 bg-background/80 px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)] disabled:opacity-60";
    return (
      <li data-cut-state={state} className="overflow-hidden rounded-xl border border-border/70 bg-muted/35 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200">
        <div className="flex items-center gap-2.5 px-3 py-2">
          {v.poster && (
            <img src={v.poster} alt="" className="h-10 w-8 shrink-0 rounded-md bg-black/80 object-cover opacity-65" />
          )}
          <div className="min-w-0 flex-1">
            {state === "removed" ? (
              <p className="truncate text-xs font-medium text-muted-foreground line-through" title={v.title}>{v.title}</p>
            ) : (
              <a href={v.href} onClick={(e) => open(e, v.href)} className={`block truncate text-xs font-medium text-muted-foreground hover:underline ${struck ? "line-through" : ""}`} title={v.title}>
                {v.title}
              </a>
            )}
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs">
              {state === "updating" && (
                <>
                  {cut.rejected && (
                    <>
                      <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400">
                        <span className="size-1.5 rounded-full bg-rose-500" aria-hidden />
                        Rejected
                      </span>
                      <span className="text-muted-foreground" aria-hidden>·</span>
                    </>
                  )}
                  <span className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-400">
                    <Loader2 className="size-3 shrink-0 motion-safe:animate-spin" aria-hidden />
                    Making Draft {cut.n + 1}
                  </span>
                </>
              )}
              {state === "replaced" && (
                <a href={latestHref} onClick={(e) => open(e, latestHref)} className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground hover:underline">
                  <span>Replaced by Draft {cut.latest}</span>
                  <ArrowUpRight className="size-3 shrink-0" aria-hidden />
                </a>
              )}
              {state === "rejected" && (
                <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400">
                  <span className="size-1.5 rounded-full bg-rose-500" aria-hidden />
                  Rejected
                </span>
              )}
              {state === "removed" && <span className="text-muted-foreground">In trash</span>}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {state === "rejected" && (
              <>
                <button type="button" disabled={busy} onClick={() => void restore()} className={`${chipBtn} inline-flex items-center gap-1`}>
                  <RotateCcw className="size-3 shrink-0" aria-hidden />
                  <span>Restore</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void remove()}
                  aria-label="Move to trash"
                  title="Move draft and edit to trash"
                  className={`${chipBtn} inline-flex items-center gap-1 hover:border-destructive/50 hover:text-destructive`}
                >
                  <Trash2 className="size-3 shrink-0" aria-hidden />
                  <span>Delete</span>
                </button>
              </>
            )}
            {state !== "removed" && (
              <button type="button" onClick={() => setExpanded((x) => !x)} className={chipBtn}>
                {expanded ? "Hide" : "Show"}
              </button>
            )}
          </div>
        </div>
        {error && <p className="px-3 pb-2 text-xs text-destructive">{error}</p>}
        {expanded && state !== "removed" && (
          <div className="border-t border-border/60 bg-background/60">
            <CardVideo media={v} />
            <div className="flex flex-wrap gap-2 px-3 py-2">
              <a href={v.href} onClick={(e) => open(e, v.href)} className={`${btn} flex-1 whitespace-nowrap ${outline}`}>
                Open in Review
              </a>
              {cut.editor && (
                <a href={cut.editor} onClick={(e) => open(e, cut.editor!)} className={`${btn} flex-1 ${outline}`}>
                  Open in Editor
                </a>
              )}
            </div>
          </div>
        )}
      </li>
    );
  }

  return (
    <li data-cut-state={state ?? "active"} className="overflow-hidden rounded-xl border border-border bg-background/60 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-300">
      <CardVideo media={v} />
      <div className="flex items-center gap-2 px-3 py-2">
        <a href={v.href} onClick={(e) => open(e, v.href)} className="min-w-0 flex-1 truncate text-sm font-medium text-foreground hover:underline" title={v.title}>
          {v.title}
        </a>
        {state === "changes" && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-orange-500/10 px-2 py-0.5 text-[11px] font-medium text-orange-600 dark:text-orange-400">
            <span className="size-1.5 rounded-full bg-orange-500" aria-hidden />
            Changes requested
          </span>
        )}
        {state === "approved" && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
            <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />
            Approved
          </span>
        )}
        {v.duration ? <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{clock(v.duration)}</span> : null}
      </div>
      <CutButtons media={v} cut={cut} state={state} open={open} onReject={() => void reject()} onDelete={() => void remove()} rejecting={busy} rejectError={error} />
    </li>
  );
}

/**
 * The videos a reply shows (show_video, a ready cut): a small player each; the title and Open go to its page, the dock
 * stays open. A ready cut has its buttons under it (CutButtons) instead of Open, and collapses when replaced, updating,
 * rejected or trashed.
 */
export function VideoCards({ media }: { media?: AssistantMedia[] }) {
  const navigate = useNavigate();
  if (!media?.length) return null;
  const open = (e: MouseEvent, href: string) => {
    // a modified click still opens a tab
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(href);
  };
  return (
    <ul className="my-1.5 space-y-2">
      {media.map((v) =>
        v.cut ? (
          <CutCard key={v.id} media={v} open={open} />
        ) : (
          <li key={v.id} className="overflow-hidden rounded-xl border border-border bg-background/60 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-300">
            <CardVideo media={v} />
            <div className="flex items-center gap-2 px-3 py-2">
              <a href={v.href} onClick={(e) => open(e, v.href)} className="min-w-0 flex-1 truncate text-sm font-medium text-foreground hover:underline" title={v.title}>
                {v.title}
              </a>
              {v.duration ? <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{clock(v.duration)}</span> : null}
              <a
                href={v.href}
                onClick={(e) => open(e, v.href)}
                className="flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors hover:border-[color-mix(in_srgb,var(--tint)_50%,transparent)] hover:text-[var(--tint)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)]"
              >
                Open <ArrowUpRight className="size-3" aria-hidden />
              </a>
            </div>
          </li>
        ),
      )}
    </ul>
  );
}
