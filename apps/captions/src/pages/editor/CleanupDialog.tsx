import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";
import type { CleanupEdit, CleanupReason, CleanupView, EditorTrashList } from "@contracts/editor";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { bytesLabel } from "@/components/settings/KeptRows";
import { confirmDialog } from "@/lib/dialogs";
import { deleteEditForever, emptyEditorTrash, getEditorCleanup, listEditorTrash, restoreEdit, runEditorCleanup } from "@/lib/editor";
import { timeAgo } from "@/lib/exports";
import { useCachedLoad } from "@/lib/local-cache";
import { restoreReviewAsset } from "@/lib/review";
import { undoable } from "@/lib/undo";
import { cn } from "@/lib/utils";

const ABANDONED = new Set<CleanupReason>(["rejected", "failed", "stopped", "no_draft"]);

const REASON_LABEL: Record<CleanupReason, string> = {
  rejected: "Rejected",
  failed: "Failed",
  stopped: "Stopped",
  no_draft: "No draft",
  draft: "Draft",
  review: "In review",
  approved: "Approved",
};

const REASON_TONE: Record<CleanupReason, string> = {
  rejected: "bg-rose-500/10 text-rose-600 dark:text-rose-400",
  failed: "bg-red-500/10 text-red-600 dark:text-red-400",
  stopped: "bg-zinc-500/15 text-zinc-500",
  no_draft: "bg-zinc-500/15 text-zinc-500",
  draft: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  review: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
  approved: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
};

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Bulk cleanup dialog for Editor: pre-selects abandoned edits (rejected, failed, stopped, no draft), shows exact disk
 * usage including Review drafts, lets you pick/unpick any edit, move to trash (with Undo) or delete forever, and empty
 * existing Editor trash on the spot.
 */
export function CleanupDialog({
  open,
  onOpenChange,
  projectId,
  onChanged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId?: string | null;
  onChanged: () => void;
}) {
  const [data, setData] = useState<CleanupView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [withReview, setWithReview] = useState(true);
  const [permanent, setPermanent] = useState(false);
  const [busy, setBusy] = useState(false);
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError("");
    try {
      const view = await getEditorCleanup(projectId);
      if (reqId !== reqIdRef.current) return;
      setData(view);
      setPicked(new Set(view.items.filter((i) => ABANDONED.has(i.reason) && !i.running).map((i) => i.id)));
    } catch (e) {
      if (reqId !== reqIdRef.current) return;
      setError(errText(e));
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (!open) {
      reqIdRef.current++;
      return;
    }
    setPermanent(false);
    void load();
  }, [open, load]);

  const items = data?.items ?? [];
  const abandonedIds = useMemo(() => items.filter((i) => ABANDONED.has(i.reason) && !i.running).map((i) => i.id), [items]);
  const unapprovedIds = useMemo(() => items.filter((i) => i.reason !== "approved" && !i.running).map((i) => i.id), [items]);
  const selectableIds = useMemo(() => items.filter((i) => !i.running).map((i) => i.id), [items]);

  const selectedItems = useMemo(() => items.filter((i) => picked.has(i.id)), [items, picked]);
  const selectedBytes = useMemo(
    () => selectedItems.reduce((sum, i) => sum + i.bytes + (withReview ? i.reviewBytes : 0), 0),
    [selectedItems, withReview],
  );

  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const clearSelected = async () => {
    if (!selectedItems.length) return;
    if (permanent) {
      const ok = await confirmDialog({
        title: `Delete ${selectedItems.length} ${selectedItems.length === 1 ? "edit" : "edits"} forever?`,
        body: `This frees ${bytesLabel(selectedBytes)} now and cannot be undone.`,
        ok: `Delete ${bytesLabel(selectedBytes)}`,
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await runEditorCleanup({ ids: selectedItems.map((i) => i.id), withReview, permanent });
      onChanged();
      if (!res.permanent && (res.trashedEditIds.length || res.trashedReviewIds.length)) {
        const editCount = res.trashedEditIds.length;
        const label = `${editCount} ${editCount === 1 ? "edit" : "edits"} moved to trash`;
        undoable(label, async () => {
          await Promise.all([
            ...res.trashedEditIds.map((id) => restoreEdit(id).catch(() => {})),
            ...res.trashedReviewIds.map((id) => restoreReviewAsset(id).catch(() => {})),
          ]);
          onChanged();
        });
      } else if (res.permanent) {
        toast(`Deleted ${res.removed} ${res.removed === 1 ? "edit" : "edits"} (${bytesLabel(selectedBytes)})`);
      }
      onOpenChange(false);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const emptyTrashNow = async () => {
    if (!data?.trash.count) return;
    const ok = await confirmDialog({
      title: `Empty Editor trash (${data.trash.count} ${data.trash.count === 1 ? "edit" : "edits"})?`,
      body: `This frees ${bytesLabel(data.trash.bytes)} now and cannot be undone.`,
      ok: `Delete ${bytesLabel(data.trash.bytes)}`,
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    try {
      await emptyEditorTrash(projectId);
      toast(`Emptied Editor trash (${bytesLabel(data.trash.bytes)})`);
      onChanged();
      await load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] max-w-xl flex-col gap-3">
        <div>
          <DialogTitle>Clean up drafts</DialogTitle>
          <DialogDescription>Clear rejected, stopped, failed, or unused edits and free disk space.</DialogDescription>
        </div>

        {error && <p className="text-sm text-destructive">{error}</p>}

        {loading && !data ? (
          <div className="flex items-center justify-center py-10 text-sm text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" /> Scanning drafts…
          </div>
        ) : (
          <>
            {items.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-xs text-muted-foreground">Select:</span>
                <button
                  type="button"
                  onClick={() => setPicked(new Set(abandonedIds))}
                  className="rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                >
                  Abandoned ({abandonedIds.length})
                </button>
                <button
                  type="button"
                  onClick={() => setPicked(new Set(unapprovedIds))}
                  className="rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                >
                  All unapproved ({unapprovedIds.length})
                </button>
                <button
                  type="button"
                  onClick={() => setPicked(new Set(selectableIds))}
                  className="rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                >
                  All ({selectableIds.length})
                </button>
                <button
                  type="button"
                  onClick={() => setPicked(new Set())}
                  className="rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                >
                  None
                </button>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-border">
              {items.length === 0 ? (
                <p className="px-4 py-8 text-center text-sm text-muted-foreground">No edits to clean up in this workspace.</p>
              ) : (
                <ul className="divide-y divide-border/70">
                  {items.map((item: CleanupEdit) => {
                    const checked = picked.has(item.id);
                    const total = item.bytes + (withReview ? item.reviewBytes : 0);
                    return (
                      <li key={item.id}>
                        <label
                          className={cn(
                            "flex cursor-pointer items-center gap-3 px-3 py-2 text-sm transition-colors hover:bg-muted/50",
                            item.running && "cursor-not-allowed opacity-55",
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!!item.running || busy}
                            onChange={() => toggle(item.id)}
                            className="size-4 rounded border-border accent-[var(--tint)]"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-medium text-foreground">{item.name}</p>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                              <span className={cn("inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium", REASON_TONE[item.reason])}>
                                {item.running ? "Running" : REASON_LABEL[item.reason]}
                              </span>
                              <span>{day(item.updatedAt)}</span>
                              {item.reviewIds.length > 0 && (
                                <span>· {item.reviewIds.length} in Review</span>
                              )}
                            </div>
                          </div>
                          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                            {bytesLabel(total)}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {items.length > 0 && (
              <div className="space-y-1.5 text-xs text-muted-foreground">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={withReview}
                    disabled={busy}
                    onChange={(e) => setWithReview(e.target.checked)}
                    className="size-3.5 rounded border-border accent-[var(--tint)]"
                  />
                  <span>Also remove their Review drafts</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={permanent}
                    disabled={busy}
                    onChange={(e) => setPermanent(e.target.checked)}
                    className="size-3.5 rounded border-border accent-destructive"
                  />
                  <span>Delete forever to free disk space immediately</span>
                </label>
              </div>
            )}

            {data && data.trash.count > 0 && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs">
                <span className="text-muted-foreground">
                  Editor trash holds {data.trash.count} {data.trash.count === 1 ? "edit" : "edits"} ({bytesLabel(data.trash.bytes)})
                </span>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void emptyTrashNow()} className="h-7 text-xs">
                  <Trash2 className="size-3.5" /> Empty trash
                </Button>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                variant={permanent ? "destructive" : "default"}
                disabled={busy || selectedItems.length === 0}
                onClick={() => void clearSelected()}
              >
                {busy && <Loader2 className="size-3.5 animate-spin" />}
                {selectedItems.length === 0
                  ? permanent
                    ? "Delete forever"
                    : "Move to trash"
                  : permanent
                    ? `Delete ${selectedItems.length} forever (${bytesLabel(selectedBytes)})`
                    : `Move ${selectedItems.length} to trash (${bytesLabel(selectedBytes)})`}
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Deleted Editor edits (/editor?trash=1): restore one, delete one forever, or Empty trash. */
export function EditorTrashView({
  projectId,
  editable,
  onChanged,
}: {
  projectId?: string | null;
  editable: boolean;
  onChanged: () => void;
}) {
  const trash = useCachedLoad<EditorTrashList>(
    `/api/editor/trash${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
    () => listEditorTrash(projectId),
  );
  const items = trash.data ? (Array.isArray(trash.data) ? trash.data : trash.data.items) : null;
  const keepDays = trash.data && !Array.isArray(trash.data) ? trash.data.keepDays : undefined;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const totalBytes = useMemo(() => (items ?? []).reduce((n, x) => n + x.bytes, 0), [items]);

  const run = async (change: Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await change;
      await trash.refresh();
      onChanged();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!items) {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-20 rounded-xl border border-border bg-muted/40" />
        ))}
      </div>
    );
  }

  const retentionText =
    keepDays !== undefined
      ? `Edits in the trash are deleted after ${keepDays} ${keepDays === 1 ? "day" : "days"}.`
      : "Edits in the trash are deleted automatically.";

  return (
    <div className="space-y-4">
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {items.length
            ? `${retentionText} ${items.length} ${items.length === 1 ? "edit" : "edits"} (${bytesLabel(totalBytes)}).`
            : "No deleted edits"}
        </p>
        {editable && items.length > 0 && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              void confirmDialog({
                title: "Empty Editor trash?",
                body: `Every edit in the trash is deleted forever (${bytesLabel(totalBytes)}).`,
                ok: "Empty trash",
                danger: true,
              }).then((yes) => {
                if (yes) void run(emptyEditorTrash(projectId));
              });
            }}
          >
            <Trash2 className="size-3.5" /> Empty trash
          </Button>
        )}
      </div>

      {items.length > 0 && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((e) => (
            <div key={e.id} className="flex items-center gap-2 rounded-xl border border-border bg-background/60 px-3.5 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-foreground">{e.name}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Deleted {timeAgo(e.trashedAt)} · {bytesLabel(e.bytes)}
                </p>
              </div>
              {editable && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    className="h-7 text-xs"
                    onClick={() => void run(restoreEdit(e.id))}
                  >
                    <Undo2 className="size-3.5" /> Restore
                  </Button>
                  <button
                    type="button"
                    disabled={busy}
                    title="Delete forever"
                    aria-label="Delete forever"
                    onClick={() => {
                      void confirmDialog({
                        title: `Delete “${e.name}” forever?`,
                        body: `This frees ${bytesLabel(e.bytes)} now and cannot be undone.`,
                        ok: "Delete forever",
                        danger: true,
                      }).then((yes) => {
                        if (yes) void run(deleteEditForever(e.id));
                      });
                    }}
                    className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"
                  >
                    <Trash2 className="size-4" />
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
