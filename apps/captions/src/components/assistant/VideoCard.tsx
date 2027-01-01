import { useEffect, useState, type MouseEvent } from "react";
import { useLocation, useNavigate } from "react-router";
import { ArrowRight, ArrowUpRight, Check, ChevronDown, ChevronRight, Loader2, MessageSquareText, Play, RotateCcw, Trash2, X } from "lucide-react";
import type { AssistantMedia, CutState } from "@contracts/assistant";
import type { DiscardCutResult } from "@contracts/editor";
import { isSymbolicUnmaterialized } from "@contracts/closed-manifest";
import { MaterializeConfirmDialog } from "@/components/MaterializeConfirmDialog";
import { useChatMode, washTo } from "@/lib/chat-mode";
import type { MaterializeTarget } from "@/lib/materialize";
import { undoable } from "@/lib/undo";
import { useFeedback } from "@/lib/review-feedback";
import { Openings } from "./Openings";
import { FeedbackComments } from "./FeedbackComments";

type Cut = NonNullable<AssistantMedia["cut"]>;
type Stage = "review" | "editor" | null;

/** Parse `/editor/<editId>/<variant>` from a cut's editor link. */
function editorRef(href?: string): { editId: string; variant?: string } | null {
  if (!href) return null;
  const m = /^\/editor\/([^/?#]+)(?:\/([^/?#]+))?/.exec(href);
  return m ? { editId: m[1]!, variant: m[2] } : null;
}

/** Whether the current router location points at `href` (every query param in `href` must match). */
function matchesHref(pathname: string, search: string, href?: string): boolean {
  if (!href?.startsWith("/")) return false;
  const u = new URL(href, "http://local");
  if (u.pathname !== pathname) return false;
  if (!u.search) return true;
  const cur = new URLSearchParams(search);
  for (const [k, v] of u.searchParams) if (cur.get(k) !== v) return false;
  return true;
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

const btn = "rounded-full px-2.5 py-1 text-center text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)] disabled:opacity-60";
const outline = "whitespace-nowrap border border-border bg-background/80 text-foreground hover:bg-muted";
const primary = "bg-[var(--tint)] text-white hover:opacity-90";

const clock = (s: number) => `${Math.floor(Math.round(s) / 60)}:${String(Math.round(s) % 60).padStart(2, "0")}`;

/** Compact non-playable video poster thumbnail: clicking the card opens the video on the single stage on the right. */
function CardThumb({ poster, duration, wide = false, muted = false }: { poster?: string; duration?: number; wide?: boolean; muted?: boolean }) {
  return (
    <span
      className={`relative flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-gradient-to-br from-zinc-800 to-zinc-950 ${
        wide ? "h-10 w-14" : "h-12 w-10"
      } ${muted ? "opacity-65" : ""}`}
    >
      {poster && <img src={poster} alt="" className="size-full object-cover" />}
      <span className="absolute flex size-5 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-[2px]" aria-hidden>
        <Play className="size-2.5 translate-x-[0.5px] fill-current" />
      </span>
      {duration ? (
        <span className="absolute right-0.5 bottom-0.5 rounded bg-black/75 px-1 py-0.5 text-[9.5px] font-semibold leading-none text-white tabular-nums">
          {clock(duration)}
        </span>
      ) : null}
    </span>
  );
}

function splitCutTitle(title: string, fallbackDraft?: string): { name: string; draft?: string } {
  const at = title.lastIndexOf(" · Draft ");
  if (at < 0) return { name: title, draft: fallbackDraft };
  return { name: title.slice(0, at), draft: title.slice(at + 3) };
}

/**
 * A cut's title with its draft ("Draft 2 · Version A", contracts draftName) set apart as a tag: drafts tell apart at a
 * glance, and a narrow chat cuts the name short, never the draft.
 */
function CutTitle({ title, struck = false }: { title: string; struck?: boolean }) {
  const { name, draft } = splitCutTitle(title);
  if (!draft) return <span className={`min-w-0 truncate ${struck ? "line-through" : ""}`}>{name}</span>;
  return (
    <>
      <span className={`min-w-0 truncate ${struck ? "line-through" : ""}`}>{name}</span>
      <span className={`shrink-0 rounded-md bg-foreground/10 px-1.5 py-px text-[11px] font-semibold tabular-nums ${struck ? "opacity-75" : ""}`}>{draft}</span>
    </>
  );
}

/** Live indicator showing this card is currently loaded on the right stage (Review or Editor). */
function StageBadge({ stage }: { stage: Stage }) {
  if (stage === "review") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--workspace-tint)_16%,transparent)] px-2 py-0.5 text-[11px] font-semibold text-[var(--workspace-tint)] dark:text-white">
        <span className="size-1.5 rounded-full bg-[var(--workspace-tint)]" aria-hidden />
        Viewing
      </span>
    );
  }
  if (stage === "editor") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-semibold text-sky-600 dark:text-sky-400">
        <span className="size-1.5 rounded-full bg-sky-500" aria-hidden />
        Editing
      </span>
    );
  }
  return <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
}

/** Active-card border and wash when this card is open on the right stage. */
function stageCardClass(stage: Stage, fallback = "border-border bg-background/60"): string {
  if (stage === "review") {
    return "border-[var(--workspace-tint)] bg-[color-mix(in_srgb,var(--workspace-tint)_5%,hsl(var(--background)))]";
  }
  if (stage === "editor") {
    return "border-sky-500/70 bg-sky-500/[0.04]";
  }
  return fallback;
}

/** A ready cut's compact action bar: Open in Review, Open in Editor, start the next pass, Reject, and Trash. */
function CutButtons({
  media,
  cut,
  state,
  stage,
  open,
  openHref,
  onReject,
  onDelete,
  rejecting,
  rejectError,
}: {
  media: AssistantMedia;
  cut: Cut;
  state?: CutState;
  stage: Stage;
  open: (e: MouseEvent, href: string) => void;
  openHref: (href: string) => void;
  onReject?: () => void;
  onDelete?: () => void;
  rejecting: boolean;
  rejectError: string;
}) {
  const [passState, setPassState] = useState<"idle" | "busy" | "done">("idle");
  const [passError, setPassError] = useState("");
  const [materializeOpen, setMaterializeOpen] = useState(false);
  const unmaterializedSymbolic = isSymbolicUnmaterialized(cut.symbolic);
  const materializeTarget: MaterializeTarget | null = unmaterializedSymbolic
    ? (() => {
        const ed = editorRef(cut.editor);
        if (ed?.editId && ed.variant) return { kind: "draft", editId: ed.editId, variant: ed.variant };
        if (cut.symbolic?.editId && cut.symbolic?.variant) {
          return { kind: "draft", editId: cut.symbolic.editId, variant: cut.symbolic.variant };
        }
        return { kind: "review", assetId: cut.asset, version: cut.n };
      })()
    : null;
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
  const showReject = !!onReject && state !== "approved";
  const showDelete = !!onDelete && state !== "approved";
  const reviewBtn =
    stage === "review"
      ? "whitespace-nowrap border border-[color-mix(in_srgb,var(--workspace-tint)_55%,transparent)] bg-[color-mix(in_srgb,var(--workspace-tint)_10%,hsl(var(--background)))] text-foreground"
      : outline;
  const editorBtn =
    stage === "editor"
      ? "whitespace-nowrap border border-sky-500/60 bg-sky-500/10 text-foreground"
      : outline;
  const onEditorClick = (e: MouseEvent) => {
    if (!unmaterializedSymbolic) {
      open(e, cut.editor!);
      return;
    }
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    setMaterializeOpen(true);
  };
  return (
    <div className="space-y-1 border-t border-border/60 px-2.5 py-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <a href={media.href} onClick={(e) => open(e, media.href)} aria-current={stage === "review" ? "page" : undefined} className={`${btn} ${reviewBtn}`}>
          Open in Review
        </a>
        {cut.editor ? (
          <a href={cut.editor!} onClick={onEditorClick} aria-current={stage === "editor" ? "page" : undefined} className={`${btn} ${editorBtn}`}>
            Open in Editor
          </a>
        ) : unmaterializedSymbolic ? (
          <button type="button" onClick={() => setMaterializeOpen(true)} className={`${btn} ${editorBtn}`}>
            Open in Editor
          </button>
        ) : null}
        {cut.next && (
          <button type="button" disabled={passState !== "idle" || rejecting} onClick={() => void startNext()} className={`${btn} ${primary} inline-flex items-center gap-1`}>
            <span className="truncate">{passState === "done" ? `Adding ${cut.next}` : `Add ${cut.next}`}</span>
            {passState !== "done" && <ArrowRight className="size-3 shrink-0" aria-hidden />}
          </button>
        )}
        {(showReject || showDelete) && (
          <div className="ml-auto flex items-center gap-1">
            {showReject && (
              <button
                type="button"
                disabled={rejecting || passState === "busy"}
                onClick={onReject}
                title="Reject this draft"
                className={`${btn} inline-flex items-center justify-center gap-1 border border-border bg-background/80 text-muted-foreground hover:border-rose-500/50 hover:text-rose-600 dark:hover:text-rose-400`}
              >
                <X className="size-3.5 shrink-0" aria-hidden />
                <span>Reject</span>
              </button>
            )}
            {showDelete && (
              <button
                type="button"
                disabled={rejecting || passState === "busy"}
                onClick={onDelete}
                aria-label="Move to trash"
                title="Move draft and edit to trash"
                className={`${btn} inline-flex items-center justify-center gap-1 border border-border bg-background/80 text-muted-foreground hover:border-destructive/50 hover:text-destructive`}
              >
                <Trash2 className="size-3.5 shrink-0" aria-hidden />
                <span>Trash</span>
              </button>
            )}
          </div>
        )}
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {unmaterializedSymbolic && (() => {
        const heading = splitCutTitle(media.title, `Draft ${cut.n}`);
        return (
          <MaterializeConfirmDialog
            open={materializeOpen}
            target={materializeTarget}
            alreadyRunning={Boolean(cut.symbolic?.materializing)}
            editName={heading.name}
            draftLabel={heading.draft}
            onClose={() => setMaterializeOpen(false)}
            onReady={(editorHref) => {
              setMaterializeOpen(false);
              openHref(editorHref);
            }}
          />
        );
      })()}
    </div>
  );
}

const COLLAPSED = new Set<CutState>(["replaced", "updating", "rejected", "removed"]);

function CutCard({
  media: v,
  open,
  openHref,
  pathname,
  search,
  pageHidden,
}: {
  media: AssistantMedia;
  open: (e: MouseEvent, href: string) => void;
  openHref: (href: string) => void;
  pathname: string;
  search: string;
  pageHidden: boolean;
}) {
  const cut = v.cut!;
  const current = useFeedback((s) => s.current);
  const [override, setOverride] = useState<"active" | "rejected" | "removed" | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedbackOpen, setFeedbackOpen] = useState(false);

  useEffect(() => {
    setOverride(undefined);
  }, [cut.state]);

  const state: CutState | undefined = override === "active" ? undefined : (override ?? cut.state);
  const collapsed = !!state && COLLAPSED.has(state);
  const isCurrentFeedback = !!current && current.asset === cut.asset && current.n === cut.n;
  const stage: Stage = pageHidden
    ? null
    : cut.editor && matchesHref(pathname, search, cut.editor)
      ? "editor"
      : isCurrentFeedback || matchesHref(pathname, search, v.href)
        ? "review"
        : null;
  const totalComments = isCurrentFeedback ? current.comments.length : (cut.comments ?? 0);
  const openComments = isCurrentFeedback
    ? current.comments.filter((c) => !c.resolved).length
    : (cut.openComments ?? cut.comments ?? 0);

  const reject = async () => {
    setBusy(true);
    setError("");
    try {
      await setCutApproval(cut, "rejected");
      setOverride("rejected");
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
      undoable("restored", () => setCutApproval(cut, "rejected").then(() => setOverride("rejected")));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // the trash takes the whole edit and Review video with every draft in it: only a first draft (replaced cards already hide buttons)
  const trashable = cut.n === 1;
  const remove = async () => {
    const prev = state === "rejected" ? "rejected" : "active";
    setBusy(true);
    setError("");
    try {
      const discarded = await trashCut(cut);
      setOverride("removed");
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
    const activeCollapsed = state !== "removed" ? stage : null;
    return (
      <li
        data-feedback-cut={`${cut.asset}:${cut.n}`}
        data-cut-state={state}
        data-stage={activeCollapsed ?? undefined}
        className={`overflow-hidden rounded-xl border transition-colors motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200 ${stageCardClass(activeCollapsed, "border-border/70 bg-muted/35")}`}
      >
        <div className={`flex items-center gap-2.5 px-2.5 ${state === "removed" ? "py-1.5" : "py-2"}`}>
          {/* a draft in the trash is one thin line: nothing on it opens */}
          {state !== "removed" && (
            <a href={v.href} onClick={(e) => open(e, v.href)} className="shrink-0" title="Open in Review">
              {v.poster ? (
                <img src={v.poster} alt="" className="h-10 w-8 shrink-0 rounded-md bg-black/80 object-cover opacity-70 transition-opacity hover:opacity-100" />
              ) : (
                <span className="flex h-10 w-8 shrink-0 items-center justify-center rounded-md bg-zinc-800/80 text-white/75" aria-hidden>
                  <Play className="size-3 fill-current" />
                </span>
              )}
            </a>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              {state === "removed" ? (
                <>
                  <p className="flex min-w-0 flex-1 items-center gap-1.5 text-xs font-medium text-muted-foreground" title={v.title}>
                    <CutTitle title={v.title} struck />
                  </p>
                  <span className="shrink-0 text-xs text-muted-foreground">In trash</span>
                </>
              ) : (
                <a href={v.href} onClick={(e) => open(e, v.href)} className="flex min-w-0 flex-1 items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:underline" title={v.title}>
                  <CutTitle title={v.title} struck={struck} />
                </a>
              )}
              {activeCollapsed && <StageBadge stage={activeCollapsed} />}
            </div>
            {state !== "removed" && (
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
              </div>
            )}
          </div>
          {state === "rejected" && (
            <div className="flex shrink-0 items-center gap-1.5">
              <button type="button" disabled={busy} onClick={() => void restore()} className={`${chipBtn} inline-flex items-center gap-1`}>
                <RotateCcw className="size-3 shrink-0" aria-hidden />
                <span>Restore</span>
              </button>
              {trashable && (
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
              )}
            </div>
          )}
        </div>
        {error && <p className="px-3 pb-2 text-xs text-destructive">{error}</p>}
      </li>
    );
  }

  return (
    <li
      data-feedback-cut={`${cut.asset}:${cut.n}`}
      data-cut-state={state ?? "active"}
      data-stage={stage ?? undefined}
      className={`overflow-hidden rounded-xl border transition-colors motion-safe:animate-in motion-safe:fade-in motion-safe:duration-300 ${stageCardClass(stage)}`}
    >
      <div className="flex items-center gap-2.5 px-2.5 py-2">
        <a
          href={v.href}
          onClick={(e) => open(e, v.href)}
          title="Open in Review"
          className="shrink-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)]"
        >
          <CardThumb poster={v.poster} duration={v.duration} />
        </a>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <a
              href={v.href}
              onClick={(e) => open(e, v.href)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)]"
              title={v.title}
            >
              <CutTitle title={v.title} />
            </a>
            <StageBadge stage={stage} />
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {totalComments > 0 && (
              <button
                type="button"
                aria-expanded={feedbackOpen}
                onClick={() => setFeedbackOpen((x) => !x)}
                className={
                  openComments > 0
                    ? "inline-flex shrink-0 items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--workspace-tint)_14%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--workspace-tint)] transition-colors hover:bg-[color-mix(in_srgb,var(--workspace-tint)_22%,transparent)] dark:text-white"
                    : "inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 transition-colors hover:bg-emerald-500/15 dark:text-emerald-400"
                }
              >
                {openComments > 0 ? (
                  <MessageSquareText className="size-3 shrink-0" aria-hidden />
                ) : (
                  <Check className="size-3 shrink-0" aria-hidden />
                )}
                <span>{openComments > 0 ? `${openComments} feedback` : `${totalComments} resolved`}</span>
                {feedbackOpen ? <ChevronDown className="size-3 shrink-0 opacity-75" aria-hidden /> : <ChevronRight className="size-3 shrink-0 opacity-75" aria-hidden />}
              </button>
            )}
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
            {!state && totalComments === 0 && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                <span className="size-1.5 rounded-full border border-muted-foreground/60" aria-hidden />
                Needs review
              </span>
            )}
          </div>
        </div>
      </div>
      {feedbackOpen && totalComments > 0 && (
        <div className="mx-2.5 mb-2 overflow-hidden rounded-lg border border-border/80 bg-background">
          <FeedbackComments asset={cut.asset} n={cut.n} href={v.href} countHint={totalComments} />
        </div>
      )}
      <CutButtons media={v} cut={cut} state={state} stage={stage} open={open} openHref={openHref} onReject={() => void reject()} onDelete={trashable ? () => void remove() : undefined} rejecting={busy} rejectError={error} />
    </li>
  );
}

/**
 * The videos a reply shows (show_video, a ready cut): compact stage-switcher cards (never a second player in the chat).
 * Clicking any card opens it on the single stage on the right and highlights whichever video is currently open there.
 */
export function VideoCards({ media }: { media?: AssistantMedia[] }) {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const pageHidden = useChatMode((s) => s.on && (s.bare || !s.page));
  const current = useFeedback((s) => s.current);
  if (!media?.length) return null;
  const openings = media.filter(v => v.opening);
  const openHref = (href: string) => {
    const cm = useChatMode.getState();
    if (cm.on && (!cm.page || cm.bare)) washTo({ page: true, bare: false });
    navigate(href);
  };
  const open = (e: MouseEvent, href: string) => {
    // a modified click still opens a tab
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    openHref(href);
  };
  return (
    <ul className="my-1.5 space-y-2">
      {openings.length > 0 && <Openings clips={openings} />}
      {media.filter(v => !v.opening).map((v) => {
        if (v.cut) return <CutCard key={v.id} media={v} open={open} openHref={openHref} pathname={pathname} search={search} pageHidden={pageHidden} />;
        const stage: Stage = pageHidden
          ? null
          : matchesHref(pathname, search, v.href) || (!!current && current.href === v.href)
            ? "review"
            : null;
        return (
          <li
            key={v.id}
            data-stage={stage ?? undefined}
            className={`overflow-hidden rounded-xl border transition-colors motion-safe:animate-in motion-safe:fade-in motion-safe:duration-300 ${stageCardClass(stage)}`}
          >
            <a
              href={v.href}
              onClick={(e) => open(e, v.href)}
              className="flex items-center gap-2.5 px-2.5 py-2 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--tint)]"
            >
              <CardThumb poster={v.poster} duration={v.duration} wide />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={v.title}>
                    {v.title}
                  </span>
                  <StageBadge stage={stage} />
                </span>
                <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                  {stage === "review" ? "Open on the right" : "Click to open"}
                </span>
              </span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}
