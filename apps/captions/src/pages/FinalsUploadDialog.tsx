import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Check, Film, FolderKanban, Image as ImageIcon, Layers, Loader2, Plus, Search, UploadCloud, X } from "lucide-react";
import type { Piece, PieceKind } from "@contracts/library";
import { Button } from "@/components/ui/button";
import { backdropClose } from "@/components/ui/dialog";
import { KindTile } from "@/components/workshop/KindTile";
import { byName, canCopyFinal, defaultPieceId, mediaKindOf, uploadProjectFinalFile } from "@/components/workshop/AddFinalDialog";
import { addPieceItem, createPiece, getAsset, uploadFile } from "@/lib/library";
import { deviceHere } from "@/lib/onMac";
import { thisMacBridge } from "@/lib/thisMac";
import { getSessionFinals, listSessions, putFinal, SESSION_STATUSES, sessionPath, type SessionFinalPiece, type SessionFinals, type SessionRow } from "@/lib/workshop";
import { cn } from "@/lib/utils";
import { KIND_BADGE, KIND_LABEL, TYPE_CHOICES, typeOf } from "./FinalsPage";

type UploadTarget = "project" | "piece" | "new";
type FileStage = "queued" | "copying" | "uploading" | "adding" | "done" | "error";

interface StagedFile {
  id: string;
  file: File;
  media: "video" | "image" | "other";
  stage: FileStage;
  pct: number;
  error?: string;
}

const statusLabel = new Map(SESSION_STATUSES.map((s) => [s.id, s.label]));
const stemOf = (name: string) => name.replace(/\.[^.]+$/, "").trim();
const fileKey = (f: File) => `${f.name}:${f.size}:${f.lastModified}`;
const pctOf = (file: File, bytes: number) => (file.size ? Math.min(100, Math.round((bytes / file.size) * 100)) : 0);

const formatBytes = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

function stageFiles(files: File[], existing: StagedFile[] = []): StagedFile[] {
  const seen = new Set(existing.map((item) => fileKey(item.file)));
  const added: StagedFile[] = [];
  for (const file of files) {
    const k = fileKey(file);
    if (seen.has(k)) continue;
    seen.add(k);
    const media = mediaKindOf(file);
    added.push({
      id: `${k}:${Math.random().toString(36).slice(2, 7)}`,
      file,
      media,
      stage: media === "other" ? "error" : "queued",
      pct: 0,
      error: media === "other" ? "Not a video or image" : undefined,
    });
  }
  return [...existing, ...added].sort((a, b) => byName(a.file.name, b.file.name));
}

export interface FinalsUploadDialogProps {
  libraryId: string;
  finalsId: string | null;
  pieces: Piece[];
  initialFiles?: File[];
  onClose: () => void;
  onUploaded: () => void;
  onOpenPiece?: (pieceId: string) => void;
  onOpenSession?: (path: string) => void;
}

/**
 * Upload modal launched from the main Finals page (button or file drop).
 * Lets the user pick where the files go (a Content Workshop project & its piece type, an existing Finals piece,
 * or a new Finals piece), review every staged file in natural name order, and follow per-file progress.
 */
export function FinalsUploadDialog({
  libraryId,
  finalsId,
  pieces,
  initialFiles = [],
  onClose,
  onUploaded,
  onOpenPiece,
  onOpenSession,
}: FinalsUploadDialogProps) {
  const [target, setTarget] = useState<UploadTarget>("project");
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [projectSearch, setProjectSearch] = useState("");
  const [sessionId, setSessionId] = useState<string>("");
  const [sessionFinals, setSessionFinals] = useState<SessionFinals | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [docId, setDocId] = useState<string | undefined>(undefined);

  const [pieceSearch, setPieceSearch] = useState("");
  const [pieceId, setPieceId] = useState<string>(() => (pieces.length ? pieces[pieces.length - 1]!.id : ""));

  const [newLabel, setNewLabel] = useState(() => {
    const first = stageFiles(initialFiles).find((f) => f.media !== "other");
    return first ? stemOf(first.file.name) : "";
  });
  const [labelTouched, setLabelTouched] = useState(false);
  const [newKind, setNewKind] = useState<PieceKind | null>(null);

  const [queue, setQueue] = useState<StagedFile[]>(() => stageFiles(initialFiles));
  const [over, setOver] = useState(false);
  const [phase, setPhase] = useState<"staging" | "uploading" | "done">("staging");
  const [resultPieceId, setResultPieceId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fileInput = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Load Content Workshop projects once when the dialog opens
  useEffect(() => {
    let live = true;
    listSessions().then(
      (all) => {
        if (!live) return;
        setSessions(all.filter((s) => !s.readOnly));
      },
      (e) => {
        if (!live) return;
        setSessionsError(e instanceof Error ? e.message : String(e));
        setSessions([]);
      },
    );
    return () => {
      live = false;
    };
  }, []);

  // When a Workshop project is picked, inspect its piece tabs and Finals link status
  useEffect(() => {
    if (!sessionId) {
      setSessionFinals(null);
      setDocId(undefined);
      setSessionLoading(false);
      return;
    }
    let live = true;
    setSessionLoading(true);
    setSessionFinals(null);
    setError(null);
    void (async () => {
      try {
        const device = thisMacBridge() ? await deviceHere() : undefined;
        const f = await getSessionFinals(sessionId, device);
        if (!live) return;
        setSessionFinals(f);
        setDocId(defaultPieceId(f.pieces ?? []));
      } catch (e) {
        if (!live) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (live) setSessionLoading(false);
      }
    })();
    return () => {
      live = false;
    };
  }, [sessionId]);

  // Cancel in-flight requests if the dialog unmounts
  useEffect(() => () => abortRef.current?.abort(), []);

  const sortedPieces = useMemo(() => [...pieces].reverse(), [pieces]);
  const busy = phase === "uploading";
  const validFiles = useMemo(() => queue.filter((q) => q.media !== "other"), [queue]);
  const doneCount = useMemo(() => queue.filter((q) => q.stage === "done").length, [queue]);
  const errorCount = useMemo(() => queue.filter((q) => q.stage === "error").length, [queue]);

  const sessionPieces = sessionFinals?.pieces ?? [];
  const pickedDoc = sessionPieces.find((p) => p.id === docId) ?? sessionPieces[0];
  const selectedSession = sessions?.find((s) => s.id === sessionId) ?? null;
  const selectedPiece = pieces.find((p) => p.id === pieceId) ?? sortedPieces[0] ?? null;

  const canUpload =
    !busy &&
    validFiles.length > 0 &&
    ((target === "project" && !!sessionId && !!sessionFinals && !sessionLoading && !!sessionFinals.libraryId) ||
      (target === "piece" && !!selectedPiece) ||
      (target === "new" && newLabel.trim().length > 0));

  const addFiles = (incoming: File[]) => {
    if (!incoming.length || busy) return;
    setQueue((prev) => {
      const next = stageFiles(incoming, phase === "done" ? [] : prev);
      if (!labelTouched && !newLabel.trim()) {
        const first = next.find((f) => f.media !== "other");
        if (first) setNewLabel(stemOf(first.file.name));
      }
      return next;
    });
    if (phase === "done") {
      setPhase("staging");
      setResultPieceId(null);
      setError(null);
    }
  };

  const removeQueued = (id: string) => {
    if (busy) return;
    setQueue((prev) => prev.filter((item) => item.id !== id));
  };

  const updateRow = (id: string, patch: Partial<StagedFile>) =>
    setQueue((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));

  const startUpload = async () => {
    if (!canUpload) return;
    const ctl = new AbortController();
    abortRef.current = ctl;
    const { signal } = ctl;
    setPhase("uploading");
    setError(null);
    setResultPieceId(null);

    const items = queue.filter((item) => item.media !== "other");
    setQueue((prev) => prev.map((row) => (row.media === "other" ? row : { ...row, stage: "queued", pct: 0, error: undefined })));

    let succeeded = 0;

    try {
      if (target === "project" && sessionFinals) {
        const targetLibraryId = sessionFinals.libraryId ?? libraryId;
        const targetFinalsId = sessionFinals.finalsId ?? finalsId ?? undefined;
        const canCopy = canCopyFinal(sessionFinals, sessionPieces.length);
        const uploaded: Array<{ row: StagedFile; assetId: string }> = [];

        // Phase 1: copy/upload all valid files so earlier files probe in parallel while later ones transfer
        for (const row of items) {
          if (signal.aborted) return;
          try {
            const assetId = await uploadProjectFinalFile(row.file, {
              libraryId: targetLibraryId,
              finals: sessionFinals,
              finalsId: targetFinalsId,
              canCopy,
              signal,
              onStage: (s) => updateRow(row.id, { stage: s === "copy" ? "copying" : s === "link" ? "adding" : "uploading", pct: 0 }),
              onBytes: (bytes) => updateRow(row.id, { pct: pctOf(row.file, bytes) }),
            });
            if (signal.aborted) return;
            if (assetId === null) {
              updateRow(row.id, { stage: "done", pct: 100 });
              succeeded++;
            } else {
              uploaded.push({ row, assetId });
              updateRow(row.id, { stage: "adding", pct: 100 });
            }
          } catch (e) {
            if (signal.aborted) return;
            updateRow(row.id, { stage: "error", error: e instanceof Error ? e.message : String(e) });
          }
        }

        // Phase 2: link each uploaded asset into the chosen project piece
        for (const { row, assetId } of uploaded) {
          if (signal.aborted) return;
          updateRow(row.id, { stage: "adding", pct: 100 });
          try {
            const linked = await putFinal(sessionId, assetId, { docId: pickedDoc?.id, signal });
            if (signal.aborted) return;
            if (linked?.pieceId) setResultPieceId(linked.pieceId);
            updateRow(row.id, { stage: "done", pct: 100 });
            succeeded++;
          } catch (e) {
            if (signal.aborted) return;
            updateRow(row.id, { stage: "error", error: e instanceof Error ? e.message : String(e) });
          }
        }
      } else {
        // Target is an existing Finals piece OR a brand-new Finals piece (created only once the first file uploads)
        let destPieceId = target === "piece" ? (selectedPiece?.id ?? "") : "";
        let destCollectionId = target === "piece" ? (selectedPiece?.collectionId ?? finalsId ?? undefined) : (finalsId ?? undefined);
        if (destPieceId) setResultPieceId(destPieceId);

        for (const row of items) {
          if (signal.aborted) return;
          let versionId: string;
          try {
            updateRow(row.id, { stage: "uploading", pct: 0 });
            const up = await uploadFile(
              libraryId,
              row.file,
              (bytes) => updateRow(row.id, { pct: pctOf(row.file, bytes) }),
              destCollectionId,
              undefined,
              { signal, finals: true },
            );
            if (signal.aborted) return;
            const assetId = up.assetId ?? up.duplicateOf;
            if (!assetId) throw new Error(`Could not upload ${row.file.name}`);
            updateRow(row.id, { stage: "adding", pct: 100 });
            const asset = await getAsset(libraryId, assetId);
            if (signal.aborted) return;
            versionId = asset.versionId;
          } catch (e) {
            if (signal.aborted) return;
            updateRow(row.id, { stage: "error", error: e instanceof Error ? e.message : String(e) });
            continue;
          }

          if (!destPieceId) {
            const created = await createPiece(libraryId, {
              label: newLabel.trim(),
              finals: true,
              kind: newKind,
            });
            destPieceId = created.id;
            destCollectionId = created.collectionId ?? destCollectionId;
            setResultPieceId(destPieceId);
          }

          try {
            await addPieceItem(libraryId, destPieceId, versionId);
            if (signal.aborted) return;
            updateRow(row.id, { stage: "done", pct: 100 });
            succeeded++;
          } catch (e) {
            if (signal.aborted) return;
            updateRow(row.id, { stage: "error", error: e instanceof Error ? e.message : String(e) });
          }
        }
      }

      if (signal.aborted) return;
      setPhase("done");
    } catch (e) {
      if (signal.aborted) return;
      setError(e instanceof Error ? e.message : String(e));
      setPhase("staging");
    } finally {
      if (abortRef.current === ctl) abortRef.current = null;
      if (succeeded > 0) onUploaded();
    }
  };

  const handleClose = useCallback(() => {
    abortRef.current?.abort();
    onClose();
  }, [onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('[role="menu"], [role="alertdialog"]')) return;
      e.preventDefault();
      handleClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleClose]);

  const resetForMore = () => {
    setQueue([]);
    setPhase("staging");
    setError(null);
    setResultPieceId(null);
    if (target === "new") {
      setNewLabel("");
      setLabelTouched(false);
    }
  };

  const destinationSummary =
    target === "project"
      ? selectedSession
        ? sessionPieces.length > 1 && pickedDoc
          ? `${selectedSession.title} · ${pickedDoc.title}`
          : selectedSession.title
        : "Choose a project"
      : target === "piece"
        ? (selectedPiece?.label ?? "Choose a piece")
        : newLabel.trim() || "New piece";

  const modal = (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/50" onPointerDown={backdropClose(handleClose)} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="finals-upload-title"
        data-slot="dialog-content"
        className="relative z-10 flex max-h-[88dvh] w-full max-w-[calc(100%-2rem)] flex-col gap-4 overflow-hidden rounded-lg border bg-background p-6 shadow-lg sm:max-w-xl"
        onDragOver={(e) => {
          if (!Array.from(e.dataTransfer.types).includes("Files")) return;
          e.preventDefault();
          e.stopPropagation();
          if (!busy) setOver(true);
        }}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(false)}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          e.stopPropagation();
          setOver(false);
          addFiles([...e.dataTransfer.files]);
        }}
      >
        <button
          type="button"
          onClick={handleClose}
          aria-label="Close"
          className="absolute top-4 right-4 rounded-xs p-1 opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" />
        </button>
        <div className="pr-8">
          <h2 id="finals-upload-title" className="text-lg leading-none font-semibold">
            Upload to Finals
          </h2>
          <p className="mt-1 text-xs text-zinc-500">
            Choose where these files belong, then drop or browse videos and images.
          </p>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pr-0.5">
          {/* Step 1: Destination */}
          <div className="flex flex-col gap-2.5">
            <span className="text-xs font-medium text-zinc-500">Upload to</span>
            <div role="tablist" aria-label="Upload destination" className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: "project", label: "Project", icon: FolderKanban, disabled: false },
                  { id: "piece", label: "Existing piece", icon: Layers, disabled: pieces.length === 0 },
                  { id: "new", label: "New piece", icon: Plus, disabled: false },
                ] as const
              ).map(({ id, label, icon: Icon, disabled }) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={target === id}
                  disabled={busy || disabled}
                  onClick={() => {
                    setTarget(id);
                    setError(null);
                  }}
                  className={cn(
                    "flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors disabled:opacity-40",
                    target === id
                      ? "border-violet-500 bg-violet-600/15"
                      : "border-zinc-500/25 text-zinc-500 hover:border-zinc-400/60",
                  )}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{label}</span>
                </button>
              ))}
            </div>

            {target === "project" && (
              <ProjectDestination
                sessions={sessions}
                sessionsError={sessionsError}
                search={projectSearch}
                onSearch={setProjectSearch}
                sessionId={sessionId}
                onSelectSession={setSessionId}
                sessionLoading={sessionLoading}
                sessionFinals={sessionFinals}
                sessionPieces={sessionPieces}
                pickedDoc={pickedDoc}
                onPickDoc={setDocId}
                onSwitchToNew={() => setTarget("new")}
                busy={busy}
              />
            )}

            {target === "piece" && (
              <PieceDestination
                pieces={sortedPieces}
                search={pieceSearch}
                onSearch={setPieceSearch}
                selectedId={selectedPiece?.id ?? ""}
                onSelect={setPieceId}
                busy={busy}
              />
            )}

            {target === "new" && (
              <NewPieceDestination
                label={newLabel}
                onLabel={(v) => {
                  setLabelTouched(true);
                  setNewLabel(v);
                }}
                kind={newKind}
                onKind={setNewKind}
                busy={busy}
              />
            )}
          </div>

          {/* Step 2: Files */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-zinc-500">
                {phase === "uploading"
                  ? `Uploading ${Math.min(doneCount + 1, validFiles.length)} of ${validFiles.length}`
                  : phase === "done"
                    ? `Uploaded ${doneCount} of ${validFiles.length}${errorCount ? ` · ${errorCount} failed` : ""}`
                    : queue.length
                      ? `Files (${validFiles.length} ready)`
                      : "Files"}
              </span>
              {!busy && queue.length > 0 && phase === "staging" && (
                <div className="flex items-center gap-1">
                  <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => fileInput.current?.click()}>
                    Add more
                  </Button>
                  <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-xs text-zinc-500" onClick={() => setQueue([])}>
                    Clear
                  </Button>
                </div>
              )}
            </div>

            <input
              ref={fileInput}
              type="file"
              multiple
              accept="video/*,image/*"
              hidden
              disabled={busy}
              onChange={(e) => {
                addFiles([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />

            {queue.length === 0 ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => fileInput.current?.click()}
                className={cn(
                  "flex flex-col items-center gap-1.5 rounded-xl border border-dashed px-4 py-7 text-center text-sm transition-colors hover:border-violet-500/60",
                  over ? "border-violet-500 bg-violet-600/10" : "border-zinc-500/35",
                )}
              >
                <UploadCloud className="h-6 w-6 text-zinc-500" />
                <span className="font-medium">Drop videos or images here</span>
                <span className="text-xs text-zinc-500">or click to browse — drop multiple files at once</span>
              </button>
            ) : (
              <UploadQueueList queue={queue} phase={phase} over={over} onRemove={removeQueued} />
            )}
          </div>

          {error && <p className="text-xs text-red-500">{error}</p>}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-500/20 pt-3">
          <span className="min-w-0 flex-1 truncate text-xs text-zinc-500">{destinationSummary}</span>
          <div className="flex items-center gap-2">
            {phase === "done" ? (
              <>
                <Button type="button" size="sm" variant="ghost" onClick={resetForMore}>
                  Upload more
                </Button>
                {resultPieceId && onOpenPiece && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      onClose();
                      onOpenPiece(resultPieceId);
                    }}
                  >
                    Open piece
                  </Button>
                )}
                {target === "project" && sessionId && onOpenSession && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      onClose();
                      onOpenSession(sessionPath(sessionId));
                    }}
                  >
                    Open project
                  </Button>
                )}
                <Button type="button" size="sm" onClick={handleClose}>
                  Done
                </Button>
              </>
            ) : (
              <>
                <Button type="button" size="sm" variant="ghost" onClick={handleClose}>
                  Cancel
                </Button>
                <Button type="button" size="sm" disabled={!canUpload} onClick={() => void startUpload()}>
                  {busy ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> Uploading…
                    </>
                  ) : (
                    validFiles.length === 0 ? "Upload" : validFiles.length === 1 ? "Upload 1 file" : `Upload ${validFiles.length} files`
                  )}
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}

function ProjectDestination({
  sessions,
  sessionsError,
  search,
  onSearch,
  sessionId,
  onSelectSession,
  sessionLoading,
  sessionFinals,
  sessionPieces,
  pickedDoc,
  onPickDoc,
  onSwitchToNew,
  busy,
}: {
  sessions: SessionRow[] | null;
  sessionsError: string | null;
  search: string;
  onSearch: (v: string) => void;
  sessionId: string;
  onSelectSession: (id: string) => void;
  sessionLoading: boolean;
  sessionFinals: SessionFinals | null;
  sessionPieces: SessionFinalPiece[];
  pickedDoc: SessionFinalPiece | undefined;
  onPickDoc: (id: string) => void;
  onSwitchToNew: () => void;
  busy: boolean;
}) {
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = sessions ?? [];
    return q ? list.filter((s) => s.title.toLowerCase().includes(q)) : list;
  }, [sessions, search]);

  return (
    <div className="flex flex-col gap-2">
      {sessionsError && <p className="text-xs text-red-500">{sessionsError}</p>}
      {sessions === null ? (
        <p className="flex items-center gap-1.5 text-xs text-zinc-500">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading projects…
        </p>
      ) : sessions.length === 0 ? (
        <p className="rounded-lg border border-zinc-500/20 px-3 py-2 text-xs text-zinc-500">
          No Content Workshop projects yet. Switch to <button type="button" className="underline" onClick={onSwitchToNew}>New piece</button> to upload directly to Finals.
        </p>
      ) : (
        <>
          {sessions.length > 5 && (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                type="search"
                aria-label="Filter projects"
                placeholder="Search projects…"
                value={search}
                disabled={busy}
                onChange={(e) => onSearch(e.target.value)}
                className="w-full rounded-md border border-zinc-500/30 bg-transparent py-1.5 pl-8 pr-2.5 text-xs outline-none focus:border-violet-500"
              />
            </div>
          )}
          <div role="listbox" aria-label="Content Workshop projects" className="max-h-36 overflow-y-auto rounded-lg border border-zinc-500/25 divide-y divide-zinc-500/15">
            {filtered.length === 0 ? (
              <p className="px-3 py-2.5 text-xs text-zinc-500">No matching projects</p>
            ) : (
              filtered.map((s) => {
                const active = s.id === sessionId;
                return (
                  <button
                    key={s.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    disabled={busy}
                    onClick={() => onSelectSession(s.id)}
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors disabled:opacity-50",
                      active ? "bg-violet-600/15 font-medium" : "hover:bg-zinc-500/10",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{s.title || "Untitled project"}</span>
                    {s.status && (
                      <span className="shrink-0 rounded bg-zinc-500/15 px-1.5 py-0.5 text-[10px] text-zinc-500">
                        {statusLabel.get(s.status) ?? s.status}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>

          {sessionId && (
            <div className="flex flex-col gap-1.5">
              {sessionLoading ? (
                <p className="flex items-center gap-1.5 text-xs text-zinc-500">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking project pieces…
                </p>
              ) : sessionFinals && !sessionFinals.libraryId ? (
                <p className="text-xs text-red-500">This project has no Media Library.</p>
              ) : sessionPieces.length > 1 ? (
                <>
                  <span className="text-xs text-zinc-500">What are you uploading?</span>
                  <div role="radiogroup" aria-label="Upload for" className="flex flex-wrap gap-1.5">
                    {sessionPieces.map((p) => {
                      const active = p.id === pickedDoc?.id;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          disabled={busy}
                          onClick={() => onPickDoc(p.id)}
                          className={cn(
                            "flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors disabled:opacity-50",
                            active ? "border-violet-500 bg-violet-600/15 font-medium" : "border-zinc-500/25 text-zinc-500 hover:border-zinc-400/60",
                          )}
                        >
                          <KindTile kind={p.kind} />
                          <span className="max-w-[160px] truncate">{p.title}</span>
                          {p.linked && <Check className="h-3 w-3 shrink-0 text-emerald-500" />}
                        </button>
                      );
                    })}
                  </div>
                </>
              ) : sessionFinals ? (
                <div className="flex items-center gap-2 rounded-lg border border-zinc-500/20 px-2.5 py-1.5 text-xs text-zinc-500">
                  {pickedDoc && <KindTile kind={pickedDoc.kind} />}
                  <span className="min-w-0 flex-1 truncate">
                    {sessionFinals.linked
                      ? "Adds as new versions to this project's Finals piece"
                      : "Creates a linked Finals piece for this project"}
                  </span>
                </div>
              ) : null}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function PieceDestination({
  pieces,
  search,
  onSearch,
  selectedId,
  onSelect,
  busy,
}: {
  pieces: Piece[];
  search: string;
  onSearch: (v: string) => void;
  selectedId: string;
  onSelect: (id: string) => void;
  busy: boolean;
}) {
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? pieces.filter((p) => p.label.toLowerCase().includes(q)) : pieces;
  }, [pieces, search]);

  return (
    <div className="flex flex-col gap-2">
      {pieces.length > 5 && (
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
          <input
            type="search"
            aria-label="Filter pieces"
            placeholder="Search Finals pieces…"
            value={search}
            disabled={busy}
            onChange={(e) => onSearch(e.target.value)}
            className="w-full rounded-md border border-zinc-500/30 bg-transparent py-1.5 pl-8 pr-2.5 text-xs outline-none focus:border-violet-500"
          />
        </div>
      )}
      <div role="listbox" aria-label="Finals pieces" className="max-h-40 overflow-y-auto rounded-lg border border-zinc-500/25 divide-y divide-zinc-500/15">
        {filtered.length === 0 ? (
          <p className="px-3 py-2.5 text-xs text-zinc-500">No matching pieces</p>
        ) : (
          filtered.map((p) => {
            const active = p.id === selectedId;
            return (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={active}
                disabled={busy}
                onClick={() => onSelect(p.id)}
                className={cn(
                  "flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors disabled:opacity-50",
                  active ? "bg-violet-600/15 font-medium" : "hover:bg-zinc-500/10",
                )}
              >
                <span className="min-w-0 flex-1 truncate">{p.label}</span>
                {p.kind && (
                  <span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium", KIND_BADGE[p.kind])}>
                    {KIND_LABEL[p.kind]}
                  </span>
                )}
                <span className="shrink-0 text-[11px] tabular-nums text-zinc-500">
                  {p.items.length} {p.items.length === 1 ? "file" : "files"}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

function NewPieceDestination({
  label,
  onLabel,
  kind,
  onKind,
  busy,
}: {
  label: string;
  onLabel: (v: string) => void;
  kind: PieceKind | null;
  onKind: (k: PieceKind | null) => void;
  busy: boolean;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <label className="flex flex-col gap-1">
        <span className="text-xs text-zinc-500">Piece name</span>
        <input
          aria-label="New piece name"
          placeholder="e.g. Summer Launch Reel"
          value={label}
          disabled={busy}
          onChange={(e) => onLabel(e.target.value)}
          className="w-full rounded-md border border-zinc-500/30 bg-transparent px-2.5 py-1.5 text-sm outline-none focus:border-violet-500"
        />
      </label>
      <div className="flex flex-col gap-1">
        <span className="text-xs text-zinc-500">Type</span>
        <div role="radiogroup" aria-label="Piece type" className="flex flex-wrap gap-1.5">
          {TYPE_CHOICES.map((c) => {
            const active = (kind ?? "auto") === c.value;
            return (
              <button
                key={c.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={busy}
                onClick={() => onKind(typeOf(c.value))}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50",
                  active ? "border-violet-500 bg-violet-600/15" : "border-zinc-500/25 text-zinc-500 hover:border-zinc-400/60",
                )}
              >
                {c.label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function UploadQueueList({
  queue,
  phase,
  over,
  onRemove,
}: {
  queue: StagedFile[];
  phase: "staging" | "uploading" | "done";
  over: boolean;
  onRemove: (id: string) => void;
}) {
  return (
    <div
      className={cn(
        "flex flex-col divide-y divide-zinc-500/15 rounded-lg border transition-colors",
        over ? "border-violet-500 bg-violet-600/5" : "border-zinc-500/25",
      )}
    >
      {queue.map((row) => {
        const active = row.stage === "copying" || row.stage === "uploading" || row.stage === "adding";
        return (
          <div key={row.id} className="flex flex-col gap-1 px-3 py-2">
            <div className="flex items-center gap-2 text-xs">
              {row.stage === "done" ? (
                <Check className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
              ) : row.stage === "error" ? (
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-500" />
              ) : active ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-500" />
              ) : row.media === "video" ? (
                <Film className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
              ) : (
                <ImageIcon className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
              )}
              <span className="min-w-0 flex-1 truncate font-medium">{row.file.name}</span>
              <span className="shrink-0 tabular-nums text-zinc-500">
                {row.stage === "queued" && phase === "staging"
                  ? formatBytes(row.file.size)
                  : row.stage === "queued"
                    ? "Queued"
                    : row.stage === "copying"
                      ? `Copying ${row.pct}%`
                      : row.stage === "uploading"
                        ? `${row.pct}%`
                        : row.stage === "adding"
                          ? "Adding…"
                          : row.stage === "done"
                            ? "Done"
                            : (row.error ?? "Failed")}
              </span>
              {phase === "staging" && (
                <button
                  type="button"
                  aria-label={`Remove ${row.file.name}`}
                  onClick={() => onRemove(row.id)}
                  className="shrink-0 rounded p-0.5 text-zinc-500 hover:bg-zinc-500/15 hover:text-zinc-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {(row.stage === "copying" || row.stage === "uploading") && (
              <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-500/20">
                <div className="h-full bg-violet-500 transition-[width] duration-150" style={{ width: `${row.pct}%` }} />
              </div>
            )}
            {row.stage === "error" && row.error && <p className="text-[11px] text-red-500">{row.error}</p>}
          </div>
        );
      })}
    </div>
  );
}
