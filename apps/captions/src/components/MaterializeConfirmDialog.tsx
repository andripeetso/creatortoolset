import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { AlertCircle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  formatProgress,
  isAbortError,
  startMaterialize,
  waitForMaterialize,
  type MaterializeResponse,
  type MaterializeTarget,
} from "@/lib/materialize";

export const MATERIALIZE_TITLE = "Prepare this video for the Editor?";
export const MATERIALIZE_BODY =
  "This version is currently in Map view. To open it in the Editor, we'll split it into editable video, graphic, and audio tracks. Any special effects not natively supported yet will be preserved as editable overlay clips.";

type Phase = "confirm" | "running" | "error";

function targetKeyOf(target: MaterializeTarget | null): string {
  if (!target) return "";
  return target.kind === "draft"
    ? `draft:${target.editId}:${target.variant}`
    : `review:${target.assetId}:${target.version}`;
}

function resolveEditorHref(res: MaterializeResponse, target: MaterializeTarget): string {
  if (res.editorHref) return res.editorHref;
  const editId = res.editId ?? (target.kind === "draft" ? target.editId : "");
  const variant = res.variant ?? (target.kind === "draft" ? target.variant : "");
  return editId && variant ? `/editor/${encodeURIComponent(editId)}/${encodeURIComponent(variant)}` : "";
}

function useMaterializeFlow({
  active,
  target,
  alreadyRunning,
  onReady,
}: {
  active: boolean;
  target: MaterializeTarget | null;
  alreadyRunning?: boolean;
  onReady: (editorHref: string) => void;
}) {
  const [phase, setPhase] = useState<Phase>(() => (alreadyRunning ? "running" : "confirm"));
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");

  const abortRef = useRef<AbortController | null>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const targetRef = useRef(target);
  targetRef.current = target;
  const targetKey = targetKeyOf(target);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const start = useCallback(async () => {
    const current = targetRef.current;
    if (!current) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setPhase("running");
    setProgress("");
    setError("");
    try {
      const started = await startMaterialize(current, ac.signal);
      if (ac.signal.aborted) return;
      const initialProgress = formatProgress(started.progress);
      if (initialProgress) setProgress(initialProgress);
      if (started.status === "ready") {
        const href = resolveEditorHref(started, current);
        if (!href) throw new Error("Could not determine the Editor link for this version.");
        onReadyRef.current(href);
        return;
      }
      if (started.status === "failed") {
        setError(started.error || "Could not prepare this video for the Editor.");
        setPhase("error");
        return;
      }
      const editId = started.editId ?? (current.kind === "draft" ? current.editId : "");
      const variant = started.variant ?? (current.kind === "draft" ? current.variant : "");
      if (!editId || !variant) {
        throw new Error("Could not track materialization progress.");
      }
      const done = await waitForMaterialize(editId, variant, {
        signal: ac.signal,
        onProgress: (line) => {
          if (!ac.signal.aborted && line) setProgress(line);
        },
      });
      if (ac.signal.aborted) return;
      if (done.status === "ready") {
        const href = done.editorHref || resolveEditorHref(started, current) || `/editor/${encodeURIComponent(editId)}/${encodeURIComponent(variant)}`;
        onReadyRef.current(href);
        return;
      }
      setError(done.error || "Could not prepare this video for the Editor.");
      setPhase("error");
    } catch (err) {
      if (ac.signal.aborted || isAbortError(err)) return;
      setError(err instanceof Error ? err.message : String(err));
      setPhase("error");
    }
  }, []);

  useEffect(() => {
    if (!active || !targetRef.current) {
      cancel();
      return;
    }
    if (alreadyRunning) {
      void start();
    } else {
      cancel();
      setPhase("confirm");
      setProgress("");
      setError("");
    }
    return cancel;
  }, [active, targetKey, alreadyRunning, start, cancel]);

  return { phase, progress, error, start, cancel };
}

export interface MaterializeConfirmDialogProps {
  open: boolean;
  target: MaterializeTarget | null;
  alreadyRunning?: boolean;
  onClose: () => void;
  onReady: (editorHref: string) => void;
}

export function MaterializeConfirmDialog({
  open,
  target,
  alreadyRunning,
  onClose,
  onReady,
}: MaterializeConfirmDialogProps) {
  const isOpen = open && target !== null;
  const { phase, progress, error, start, cancel } = useMaterializeFlow({
    active: isOpen,
    target,
    alreadyRunning,
    onReady,
  });

  const handleClose = () => {
    cancel();
    onClose();
  };

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(next) => {
        if (!next) handleClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{MATERIALIZE_TITLE}</DialogTitle>
          {phase === "confirm" && <DialogDescription>{MATERIALIZE_BODY}</DialogDescription>}
          {phase === "running" && (
            <DialogDescription>Splitting into editable tracks…</DialogDescription>
          )}
          {phase === "error" && (
            <DialogDescription>
              We could not finish preparing this version for the Editor.
            </DialogDescription>
          )}
        </DialogHeader>

        {phase === "running" && (
          <div className="flex items-center gap-2.5 rounded-md border border-border/70 bg-muted/40 px-3 py-2.5 text-sm">
            <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-foreground">Splitting into editable tracks…</p>
              {progress && <p className="mt-0.5 truncate text-xs text-muted-foreground">{progress}</p>}
            </div>
          </div>
        )}

        {phase === "error" && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
            <p className="min-w-0 flex-1 break-words">{error}</p>
          </div>
        )}

        <DialogFooter>
          {phase === "confirm" && (
            <>
              <Button type="button" variant="outline" onClick={handleClose}>
                Cancel
              </Button>
              <Button type="button" onClick={() => void start()}>
                Prepare &amp; Open in Editor
              </Button>
            </>
          )}
          {phase === "running" && (
            <Button type="button" variant="outline" onClick={handleClose}>
              Cancel
            </Button>
          )}
          {phase === "error" && (
            <>
              <Button type="button" variant="outline" onClick={handleClose}>
                Keep watching in Review
              </Button>
              <Button type="button" onClick={() => void start()}>
                Retry
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface MaterializeGuardCardProps {
  target: MaterializeTarget;
  alreadyRunning?: boolean;
  backHref: string;
  backLabel?: string;
  onReady: (editorHref: string) => void;
}

/** Centered interstitial guard card shown on direct `/editor/:id/:draft` navigation when a draft is still symbolic. */
export function MaterializeGuardCard({
  target,
  alreadyRunning,
  backHref,
  backLabel = "Back",
  onReady,
}: MaterializeGuardCardProps) {
  const { phase, progress, error, start } = useMaterializeFlow({
    active: true,
    target,
    alreadyRunning,
    onReady,
  });

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <div className="w-full max-w-md space-y-4 rounded-xl border border-border bg-card p-6 text-card-foreground shadow-sm">
        <div className="space-y-1.5">
          <h2 className="text-lg font-semibold tracking-tight">{MATERIALIZE_TITLE}</h2>
          <p className="text-sm text-muted-foreground">{MATERIALIZE_BODY}</p>
        </div>

        {phase === "running" && (
          <div className="flex items-center gap-2.5 rounded-md border border-border/70 bg-muted/40 px-3 py-2.5 text-sm">
            <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-foreground">Splitting into editable tracks…</p>
              {progress && <p className="mt-0.5 truncate text-xs text-muted-foreground">{progress}</p>}
            </div>
          </div>
        )}

        {phase === "error" && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
            <p className="min-w-0 flex-1 break-words">{error}</p>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button asChild type="button" variant="outline">
            <Link to={backHref}>{backLabel}</Link>
          </Button>
          {phase === "confirm" && (
            <Button type="button" onClick={() => void start()}>
              Prepare &amp; Open in Editor
            </Button>
          )}
          {phase === "error" && (
            <Button type="button" onClick={() => void start()}>
              Retry
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
