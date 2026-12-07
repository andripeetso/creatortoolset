import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { AlertCircle } from "lucide-react";
import type { Timeline } from "@contracts/editor";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  EditorLoader,
  EditorLoaderCard,
  EditorLoaderShell,
  EditorMiniTimeline,
} from "@/pages/editor/EditorLoader";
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

const PHASE_TITLE: Record<Phase, string> = {
  confirm: MATERIALIZE_TITLE,
  running: "Preparing for the Editor",
  error: "Could not prepare for the Editor",
};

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
  const alreadyRunningRef = useRef(alreadyRunning);
  alreadyRunningRef.current = alreadyRunning;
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
    if (alreadyRunningRef.current) {
      void start();
    } else {
      cancel();
      setPhase("confirm");
      setProgress("");
      setError("");
    }
    return cancel;
  }, [active, targetKey, start, cancel]);

  useEffect(() => {
    if (active && targetRef.current && alreadyRunning && phase === "confirm" && !abortRef.current) {
      void start();
    }
  }, [active, alreadyRunning, phase, start]);

  return { phase, progress, error, start, cancel };
}

export interface MaterializeConfirmDialogProps {
  open: boolean;
  target: MaterializeTarget | null;
  alreadyRunning?: boolean;
  editName?: string;
  draftLabel?: string;
  onClose: () => void;
  onReady: (editorHref: string) => void;
}

export function MaterializeConfirmDialog({
  open,
  target,
  alreadyRunning,
  editName,
  draftLabel,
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
          <DialogTitle>{PHASE_TITLE[phase]}</DialogTitle>
          {phase === "confirm" && <DialogDescription>{MATERIALIZE_BODY}</DialogDescription>}
          {phase === "running" && (
            <DialogDescription>
              Building editable video, graphic, and audio tracks for the Editor.
            </DialogDescription>
          )}
          {phase === "error" && (
            <DialogDescription>
              We could not finish preparing this version for the Editor.
            </DialogDescription>
          )}
        </DialogHeader>

        {phase === "running" && (
          <EditorLoaderCard
            stage="materializing"
            detail={progress || undefined}
            editName={editName}
            draftLabel={draftLabel}
          />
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
  editName?: string;
  draftLabel?: string;
  timeline?: Timeline | null;
  onReady: (editorHref: string) => void;
}

/**
 * Full-viewport Editor studio gate shown on direct `/editor/:id/:draft` navigation when a draft is
 * still symbolic. Uses EditorLoader directly while running so materializing -> starting -> preparing
 * transitions without swapping loader UIs.
 */
export function MaterializeGuardCard({
  target,
  alreadyRunning,
  backHref,
  backLabel = "Back",
  editName,
  draftLabel,
  timeline,
  onReady,
}: MaterializeGuardCardProps) {
  const { phase, progress, error, start } = useMaterializeFlow({
    active: true,
    target,
    alreadyRunning,
    onReady,
  });

  const backLink = (
    <Button
      asChild
      size={phase === "running" ? "sm" : "default"}
      variant="outline"
      className="border-white/15 bg-transparent text-zinc-200 hover:bg-white/[0.08] hover:text-white"
    >
      <Link to={backHref}>{backLabel}</Link>
    </Button>
  );

  if (phase === "running") {
    return (
      <EditorLoader
        stage="materializing"
        detail={progress || undefined}
        editName={editName}
        draftLabel={draftLabel}
        timeline={timeline}
        footer={backLink}
      />
    );
  }

  return (
    <EditorLoaderShell
      role="region"
      ariaLabel={PHASE_TITLE[phase]}
      cardClassName="max-w-md px-6 py-5"
    >
      <EditorMiniTimeline animated={false} />

      <div className="space-y-1.5">
        <h2 className="text-base font-semibold tracking-tight text-zinc-100">{PHASE_TITLE[phase]}</h2>
        <p className="text-sm leading-relaxed text-zinc-400">
          {phase === "error"
            ? "We could not finish preparing this version for the Editor."
            : MATERIALIZE_BODY}
        </p>
      </div>

      {phase === "error" && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-sm text-red-300"
        >
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1 break-words">{error}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {backLink}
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
    </EditorLoaderShell>
  );
}
