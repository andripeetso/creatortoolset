import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { ArrowUpRight, Check, Loader2, MessageSquarePlus, Pencil, Play, Trash2, X } from "lucide-react";
import { useChatMode, washTo } from "@/lib/chat-mode";
import { confirmDialog } from "@/lib/dialogs";
import { reviewApi, timecode, type ReviewComment, type ReviewView } from "@/lib/review";
import { useFeedback } from "@/lib/review-feedback";

export interface FeedbackCommentsProps {
  asset: string;
  n: number;
  href: string;
  /** Live comment count hint from the parent card/bar so the list refetches when comments are added elsewhere. */
  countHint?: number;
  /** Optional drawer header title or control (e.g. video picker dropdown). */
  title?: ReactNode;
  /** Optional status text shown alongside the header title. */
  statusLabel?: string;
  /** Compact header (status + close only) when the parent bar already names the active video. */
  compactHeader?: boolean;
  /** Close handler for the FeedbackBar drawer. */
  onClose?: () => void;
  /** Comments a chat message already took to the AI (the view's `openNotes.told`): each says so. */
  sent?: ReadonlySet<string>;
}

const sortThreads = (list: ReviewComment[], n: number) =>
  list
    .filter((c) => !c.parentId && c.version === n)
    .sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity) || a.createdAt - b.createdAt);

const commentSummary = (c: ReviewComment): string =>
  c.text || (c.drawing?.length ? "Frame drawing" : c.refs?.length ? `${c.refs.length} attachment${c.refs.length === 1 ? "" : "s"}` : "Timeline note");

const revealPage = () => {
  const cm = useChatMode.getState();
  if (cm.on && (!cm.page || cm.bare)) washTo({ page: true, bare: false });
};

/**
 * Interactive list of timecoded Review comments for one cut version, shared by FeedbackBar and CutCard.
 * Uses the open Review page's live list when viewing that video (instant seek, zero fetch), else fetches ?quiet.
 */
export function FeedbackComments({ asset, n, href, countHint, title, statusLabel, compactHeader, onClose, sent }: FeedbackCommentsProps) {
  const navigate = useNavigate();
  const current = useFeedback((s) => s.current);
  const rev = useFeedback((s) => s.rev);
  const added = useFeedback((s) => s.added);
  const feedbackOn = useFeedback((s) => s.on);
  const isCurrent = !!current && current.asset === asset && current.n === n;
  const justAddedId = added && added.asset === asset && added.n === n ? added.id : null;
  const itemRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const editBoxRef = useRef<HTMLTextAreaElement>(null);
  const key = `${asset}:${n}`;

  const [fetched, setFetched] = useState<{ key: string; list: ReviewComment[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);

  useEffect(() => {
    setEditing(null);
  }, [key]);

  useEffect(() => {
    if (isCurrent) return;
    let dead = false;
    setLoading(true);
    setError("");
    fetch(`/api/review/assets/${encodeURIComponent(asset)}?quiet`)
      .then((r) => (r.ok ? (r.json() as Promise<ReviewView>) : Promise.reject(new Error("Could not load comments"))))
      .then((view) => {
        if (!dead) setFetched({ key, list: sortThreads(view.comments, n) });
      })
      .catch((e: unknown) => {
        if (!dead) setError(e instanceof Error ? e.message : "Could not load comments");
      })
      .finally(() => {
        if (!dead) setLoading(false);
      });
    return () => {
      dead = true;
    };
  }, [asset, n, key, isCurrent, countHint, rev]);

  const comments = isCurrent ? current.comments : (fetched?.key === key ? fetched.list : []);
  const api = reviewApi(`/api/review/assets/${encodeURIComponent(asset)}`);

  useEffect(() => {
    if (!justAddedId) return;
    itemRefs.current.get(justAddedId)?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [justAddedId, comments.length]);

  useEffect(() => {
    if (!editing) return;
    itemRefs.current.get(editing.id)?.scrollIntoView?.({ block: "nearest" });
    const el = editBoxRef.current;
    if (el) {
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }
  }, [editing?.id]);

  const jumpTo = (c: ReviewComment) => {
    revealPage();
    if (isCurrent) {
      current.focus(c);
      return;
    }
    const sep = href.includes("?") ? "&" : "?";
    navigate(`${href}${sep}c=${encodeURIComponent(c.id)}`);
  };

  const openFeedback = () => {
    revealPage();
    useFeedback.setState({ on: true });
    if (!isCurrent) navigate(href);
  };

  const updateList = (fn: (list: ReviewComment[]) => ReviewComment[]) => {
    if (isCurrent) {
      current.patch(fn);
    } else {
      setFetched((cur) => (cur?.key === key ? { key, list: fn(cur.list) } : cur));
    }
    useFeedback.setState((s) => ({ rev: s.rev + 1 }));
  };

  const startEdit = (c: ReviewComment) => {
    if (busyId === c.id) return;
    setError("");
    setEditing({ id: c.id, text: c.text });
  };

  const cancelEdit = () => {
    editBoxRef.current?.blur();
    setEditing(null);
  };

  const saveEdit = async (c: ReviewComment) => {
    if (!editing || editing.id !== c.id || busyId === c.id) return;
    const next = editing.text.trim();
    if (!next) return;
    if (next === c.text.trim()) {
      cancelEdit();
      return;
    }
    editBoxRef.current?.blur();
    setBusyId(c.id);
    setError("");
    try {
      const updated = await api.editComment(c.id, { text: next });
      updateList((list) =>
        list.map((x) => (x.id === c.id ? { ...x, ...updated, text: updated?.text ?? next, editedAt: updated?.editedAt ?? Date.now() } : x)),
      );
      setEditing(null);
    } catch (e) {
      setError((e as Error).message || "Could not update comment");
    } finally {
      setBusyId(null);
    }
  };

  const toggleResolved = async (c: ReviewComment) => {
    setBusyId(c.id);
    setError("");
    const next = !c.resolved;
    try {
      await api.editComment(c.id, { resolved: next });
      updateList((list) => list.map((x) => (x.id === c.id ? { ...x, resolved: next } : x)));
    } catch (e) {
      setError((e as Error).message || "Could not update comment");
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (c: ReviewComment) => {
    if (!(await confirmDialog({ title: "Delete this comment?", body: "Its replies are deleted too.", ok: "Delete", danger: true, deleting: true }))) return;
    setBusyId(c.id);
    setError("");
    try {
      await api.deleteComment(c.id);
      updateList((list) => list.filter((x) => x.id !== c.id && x.parentId !== c.id));
    } catch (e) {
      setError((e as Error).message || "Could not delete comment");
    } finally {
      setBusyId(null);
    }
  };

  const hasHeader = !!title || !!compactHeader;

  return (
    <div className="text-xs text-foreground">
      {compactHeader ? (
        <div className="flex items-center justify-between gap-2 border-b border-border/50 px-2.5 py-1 text-[11px] text-muted-foreground">
          <span
            key={justAddedId ? `pop-${added?.at}` : "status"}
            className={justAddedId ? "ct-feedback-pop font-medium text-foreground" : undefined}
          >
            {statusLabel ?? `${comments.length} comment${comments.length === 1 ? "" : "s"}`}
          </span>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Hide feedback list"
              title="Hide feedback list"
              className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <span>Hide</span>
              <X className="size-3" aria-hidden />
            </button>
          )}
        </div>
      ) : title ? (
        <div className="flex items-center gap-1.5 border-b border-border/60 px-2.5 py-1.5">
          <div className="min-w-0 flex-1">{title}</div>
          {statusLabel && <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">{statusLabel}</span>}
          {!(isCurrent && feedbackOn) && (
            <button
              type="button"
              onClick={openFeedback}
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[color-mix(in_srgb,var(--workspace-tint)_14%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--workspace-tint)] hover:bg-[color-mix(in_srgb,var(--workspace-tint)_22%,transparent)] dark:text-white"
              title="Comment on this video"
            >
              <MessageSquarePlus className="size-3" aria-hidden />
              <span>Comment</span>
            </button>
          )}
          {!isCurrent && (
            <button
              type="button"
              onClick={() => {
                revealPage();
                navigate(href);
              }}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-border/80 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground"
              title="Open in Review"
            >
              <span>Open</span>
              <ArrowUpRight className="size-3" aria-hidden />
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Hide feedback list"
              title="Hide feedback list"
              className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
        </div>
      ) : null}

      {loading && !comments.length ? (
        <div className="flex items-center gap-1.5 px-2.5 py-2 text-muted-foreground">
          <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden />
          <span>Loading feedback…</span>
        </div>
      ) : comments.length === 0 ? (
        <div className="flex items-center justify-between gap-2 px-2.5 py-2 text-muted-foreground">
          <span>No comments on this video yet.</span>
          {!hasHeader && (
            <button
              type="button"
              onClick={openFeedback}
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[color-mix(in_srgb,var(--workspace-tint)_14%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--workspace-tint)] hover:bg-[color-mix(in_srgb,var(--workspace-tint)_22%,transparent)] dark:text-white"
            >
              <MessageSquarePlus className="size-3" aria-hidden />
              <span>Add comment</span>
            </button>
          )}
        </div>
      ) : (
        <ul className="max-h-48 divide-y divide-border/50 overflow-y-auto">
          {comments.map((c) => {
            const busy = busyId === c.id;
            const isNew = justAddedId === c.id;
            const isEditing = editing?.id === c.id;
            const tc = c.t !== undefined ? `${timecode(c.t, 0)}${c.tEnd !== undefined ? `–${timecode(c.tEnd, 0)}` : ""}` : null;
            return (
              <li
                key={c.id}
                ref={(el) => {
                  if (el) itemRefs.current.set(c.id, el);
                  else itemRefs.current.delete(c.id);
                }}
                className={`group flex items-start gap-2 px-2.5 py-1.5 hover:bg-muted/40 ${
                  isNew ? "ct-feedback-land motion-reduce:bg-[color-mix(in_srgb,var(--workspace-tint)_12%,transparent)]" : ""
                }`}
              >
                <button
                  type="button"
                  onClick={() => jumpTo(c)}
                  title={isCurrent ? "Jump to this frame" : "Open video at this comment"}
                  className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded bg-[color-mix(in_srgb,var(--workspace-tint)_14%,transparent)] px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-[var(--workspace-tint)] hover:bg-[color-mix(in_srgb,var(--workspace-tint)_24%,transparent)] dark:text-white"
                >
                  <Play className="size-2.5 fill-current" aria-hidden />
                  <span>{tc ?? "Note"}</span>
                </button>
                {isEditing ? (
                  <div className="min-w-0 flex-1 space-y-1">
                    <textarea
                      ref={editBoxRef}
                      value={editing.text}
                      disabled={busy}
                      rows={2}
                      aria-label="Edit comment text"
                      onChange={(e) => setEditing((cur) => (cur?.id === c.id ? { ...cur, text: e.target.value } : cur))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          e.stopPropagation();
                          void saveEdit(c);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          cancelEdit();
                        }
                      }}
                      className="[field-sizing:content] max-h-32 w-full resize-none rounded border border-[var(--workspace-tint)] bg-background px-1.5 py-1 text-xs leading-snug text-foreground outline-none"
                    />
                    <div className="flex items-center justify-end gap-1">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={cancelEdit}
                        className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={busy || !editing.text.trim()}
                        onClick={() => void saveEdit(c)}
                        className="rounded bg-[var(--workspace-tint)] px-2 py-0.5 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-50"
                      >
                        {busy ? "Saving…" : "Save"}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => jumpTo(c)}
                      onDoubleClick={c.mine ? () => startEdit(c) : undefined}
                      title={c.mine ? "Jump to frame (double-click to edit)" : undefined}
                      className={`min-w-0 flex-1 text-left leading-snug ${c.resolved ? "text-muted-foreground line-through" : "text-foreground"}`}
                    >
                      <span className="line-clamp-2 break-words">
                        {commentSummary(c)}
                        {c.editedAt && <span className="ml-1 text-[10px] text-muted-foreground">(edited)</span>}
                        {sent?.has(c.id) && <span className="ml-1 text-[10px] text-muted-foreground" title="Already sent to the assistant with a message">(sent)</span>}
                      </span>
                      {c.anchor && (
                        <span className="mt-0.5 block truncate text-[10px] text-muted-foreground">
                          Clip: {c.anchor.label}
                        </span>
                      )}
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5">
                      {isNew && (
                        <span className="mr-0.5 inline-flex items-center gap-0.5 rounded-full bg-[var(--workspace-tint)] px-1.5 py-0.5 text-[10px] font-semibold text-white">
                          <Check className="size-2.5" aria-hidden />
                          <span>Added</span>
                        </span>
                      )}
                      {c.mine && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => startEdit(c)}
                          aria-label="Edit comment"
                          title="Edit comment"
                          className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                        >
                          <Pencil className="size-3" aria-hidden />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void toggleResolved(c)}
                        aria-label={c.resolved ? "Reopen comment" : "Resolve comment"}
                        title={c.resolved ? "Reopen comment" : "Mark resolved"}
                        className={`rounded p-1 transition-colors disabled:opacity-50 ${
                          c.resolved
                            ? "text-emerald-600 hover:bg-muted dark:text-emerald-400"
                            : "text-muted-foreground hover:bg-muted hover:text-emerald-600 dark:hover:text-emerald-400"
                        }`}
                      >
                        <Check className="size-3" aria-hidden />
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void remove(c)}
                        aria-label="Delete comment"
                        title="Delete comment"
                        className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-destructive disabled:opacity-50"
                      >
                        <Trash2 className="size-3" aria-hidden />
                      </button>
                    </div>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {!hasHeader && comments.length > 0 && (
        <div className="flex items-center justify-end gap-1.5 border-t border-border/50 px-2.5 py-1">
          <button
            type="button"
            onClick={openFeedback}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--workspace-tint)] hover:bg-[color-mix(in_srgb,var(--workspace-tint)_12%,transparent)] dark:text-white"
          >
            <MessageSquarePlus className="size-3" aria-hidden />
            <span>Add comment in Review</span>
          </button>
        </div>
      )}

      {error && <p className="border-t border-border/50 px-2.5 py-1 text-[11px] text-destructive">{error}</p>}
    </div>
  );
}
