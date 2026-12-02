import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { AssistantChat, ChatCleanupEdit } from "@contracts/assistant";
import { bytesLabel } from "@/components/settings/KeptRows";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { getChatCleanup } from "@/lib/assistant";
import { CLEANUP_REASON_LABEL, CLEANUP_REASON_TONE, restoreEdit, runEditorCleanup } from "@/lib/editor";
import { restoreReviewAsset } from "@/lib/review";
import { undoable } from "@/lib/undo";
import { cn } from "@/lib/utils";

/** Edits pre-checked for trash: unapproved, unshared, not running, and not referenced in another chat. */
export const defaultTrashIds = (edits: readonly ChatCleanupEdit[]): string[] =>
  edits
    .filter((e) => e.reason !== "approved" && !e.shared && !e.running && !e.inOtherChat)
    .map((e) => e.id);

export function DeleteChatDialog({
  chat,
  title,
  onClose,
  onDelete,
}: {
  chat: AssistantChat | null;
  title: string;
  onClose: () => void;
  onDelete: (chat: AssistantChat) => Promise<void>;
}) {
  const [edits, setEdits] = useState<ChatCleanupEdit[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reqIdRef = useRef(0);
  const masterRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const reqId = ++reqIdRef.current;
    if (!chat) {
      setEdits(null);
      setPicked(new Set());
      setLoading(false);
      setBusy(false);
      setError("");
      return;
    }
    setEdits(null);
    setPicked(new Set());
    setLoading(true);
    setBusy(false);
    setError("");
    void getChatCleanup(chat.id).then((res) => {
      if (reqId !== reqIdRef.current) return;
      const list = res.ok ? res.data.edits : [];
      setEdits(list);
      setPicked(new Set(defaultTrashIds(list)));
      setLoading(false);
    });
  }, [chat]);

  const list = edits ?? [];
  const selectedItems = useMemo(() => list.filter((e) => picked.has(e.id)), [list, picked]);
  const selectedBytes = useMemo(
    () => selectedItems.reduce((sum, e) => sum + e.bytes + e.reviewBytes, 0),
    [selectedItems],
  );
  const allChecked = list.length > 0 && selectedItems.length === list.length;
  const someChecked = selectedItems.length > 0 && selectedItems.length < list.length;

  useEffect(() => {
    if (masterRef.current) masterRef.current.indeterminate = someChecked;
  }, [someChecked]);

  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleAll = () => setPicked(allChecked ? new Set() : new Set(list.map((e) => e.id)));

  const confirm = async () => {
    if (!chat || loading || busy) return;
    setBusy(true);
    setError("");
    try {
      if (selectedItems.length > 0) {
        const res = await runEditorCleanup({
          ids: selectedItems.map((e) => e.id),
          withReview: true,
          permanent: false,
        });
        if (res.trashedEditIds.length || res.trashedReviewIds.length) {
          undoable(
            "moved to trash",
            async () => {
              await Promise.all([
                ...res.trashedEditIds.map((id) => restoreEdit(id).catch(() => {})),
                ...res.trashedReviewIds.map((id) => restoreReviewAsset(id).catch(() => {})),
              ]);
            },
            res.trashedEditIds.length || res.trashedReviewIds.length,
          );
        }
      }
      await onDelete(chat);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!chat} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className={cn("flex max-h-[85dvh] flex-col gap-3", list.length > 0 ? "max-w-lg" : "max-w-md")}>
        <DialogHeader>
          <DialogTitle>Delete "{title}"?</DialogTitle>
          <DialogDescription>The chat and its pictures are deleted.</DialogDescription>
        </DialogHeader>

        {loading && (
          <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            Checking generated edits…
          </div>
        )}

        {!loading && list.length > 0 && (
          <div className="flex min-h-0 flex-col gap-2">
            <label className="flex cursor-pointer items-center justify-between gap-2 text-sm font-medium text-foreground">
              <span className="flex items-center gap-2">
                <input
                  ref={masterRef}
                  type="checkbox"
                  checked={allChecked}
                  disabled={busy}
                  onChange={toggleAll}
                  className="size-4 rounded border-border accent-[var(--tint)]"
                />
                Also move generated edits to trash
              </span>
              <span className="text-xs font-normal tabular-nums text-muted-foreground">
                {selectedItems.length > 0
                  ? `${selectedItems.length} of ${list.length} · ${bytesLabel(selectedBytes)}`
                  : "None selected"}
              </span>
            </label>

            <div className="min-h-0 max-h-60 overflow-y-auto rounded-lg border border-border">
              <ul className="divide-y divide-border/70">
                {list.map((item) => {
                  const total = item.bytes + item.reviewBytes;
                  return (
                    <li key={item.id}>
                      <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm transition-colors hover:bg-muted/50">
                        <input
                          type="checkbox"
                          checked={picked.has(item.id)}
                          disabled={busy}
                          onChange={() => toggle(item.id)}
                          className="size-4 rounded border-border accent-[var(--tint)]"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium text-foreground">{item.name}</p>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                            <span
                              className={cn(
                                "inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium",
                                item.running ? "bg-sky-500/10 text-sky-600 dark:text-sky-400" : CLEANUP_REASON_TONE[item.reason],
                              )}
                            >
                              {item.running ? "Running" : CLEANUP_REASON_LABEL[item.reason]}
                            </span>
                            {item.shared && (
                              <span className="inline-flex rounded-full bg-violet-500/10 px-2 py-0.5 text-[11px] font-medium text-violet-600 dark:text-violet-400">
                                Shared link
                              </span>
                            )}
                            {item.inOtherChat && (
                              <span className="inline-flex rounded-full bg-zinc-500/15 px-2 py-0.5 text-[11px] font-medium text-zinc-500">
                                In another chat
                              </span>
                            )}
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
            </div>

            <p className="text-xs text-muted-foreground">
              Source footage in Media Library is kept. Trashed items can be restored from Trash.
            </p>
          </div>
        )}

        {error && <p className="text-sm text-destructive">{error}</p>}

        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" disabled={loading || busy} onClick={() => void confirm()}>
            {busy ? (
              <>
                <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                Deleting…
              </>
            ) : selectedItems.length > 0 ? (
              "Delete & move to trash"
            ) : (
              "Delete"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
