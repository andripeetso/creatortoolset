import { useEffect, useMemo, useRef, useState, type FormEvent, type MutableRefObject } from "react";
import { Link } from "react-router";
import { AlertCircle, Check, CheckCircle2, Film, Image as ImageIcon, Loader2, Music, Paperclip, RefreshCw, Trash2 } from "lucide-react";
import { LIBRARY_WORDS, type LibrarySummary } from "@contracts/library";
import { hasLocalSources, type TimelineSource } from "@contracts/editor";
import type { NleControl } from "@/components/nle/NleEditor";
import { folderName } from "@/components/LibraryProcessing";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { cancelImports, useImportQueue, type QueueItem } from "@/lib/import-queue";
import type { LocalEntry } from "@/lib/nle/local-media";
import type { NleTimeline } from "@/lib/nle/model";
import { localSourcesSummary, relinkTimelineSource, removeUnusedSources, type LocalUsage } from "@/lib/nle/relink";
import { thisMacBridge } from "@/lib/thisMac";
import { pickCopyFolder, releaseCopyFolder, type PickedCopyFolder } from "@/pages/library/Import";
import type { ImportChoice } from "@/pages/library/ImportChoices";
import { dropOf, readyVersion, type PreparedIngest } from "./DraftFiles";

export type IngestReason = "manual" | "export";

export interface LocalIngestFunnelProps {
  open: boolean;
  reason: IngestReason;
  editId: string;
  timeline: NleTimeline | null;
  library: LibrarySummary | null;
  control: MutableRefObject<NleControl | null>;
  getLocalEntry: (key: string) => LocalEntry | undefined;
  reattachFile: (key: string, file: File) => Promise<LocalEntry | null>;
  prepareIngest: (entries: LocalEntry[]) => Promise<PreparedIngest>;
  queueIngest: (entries: LocalEntry[], prepared: PreparedIngest, choice: ImportChoice) => Promise<Map<string, number> | null>;
  retryIngestKey: (queueKey: number) => void;
  onRelinkedVersions: (versionIds: string[]) => void;
  /** Optional explicit relink hook (used by Native Companion mode so duplicate versionIds work without diff guessing). */
  onRelinkSource?: (localKey: string, versionId: string, source: TimelineSource) => void;
  /** Optional explicit unused-local prune hook (used by Native Companion mode). */
  onPruneUnused?: () => void;
  onClose: () => void;
  onComplete?: () => void;
}

type Step = 1 | 2 | 3;
type RowStage = "queued" | "updating" | "done" | "failed" | "cancelled";
type FinalizingState = "idle" | "saving" | "done" | "error";

interface ProcessRow {
  localKey: string;
  name: string;
  size: number;
  queueKey: number;
  stage: RowStage;
  versionId?: string;
}

const formatBytes = (bytes?: number) => {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

const kindIcon = (kind?: string) => {
  if (kind === "audio") return <Music className="h-3.5 w-3.5 shrink-0 text-emerald-400" />;
  if (kind === "image") return <ImageIcon className="h-3.5 w-3.5 shrink-0 text-sky-400" />;
  return <Film className="h-3.5 w-3.5 shrink-0 text-violet-400" />;
};

const queueStatusLabel = (row: ProcessRow, q?: QueueItem): { label: string; pct: number | null } => {
  if (row.stage === "done") return { label: "Ready", pct: 100 };
  if (row.stage === "updating") return { label: "Updating timeline…", pct: 95 };
  if (row.stage === "cancelled") return { label: "Cancelled", pct: null };
  if (row.stage === "failed") return { label: "Could not process file", pct: null };
  if (!q) return { label: "Queued", pct: 0 };
  const pct = row.size > 0 ? Math.min(90, Math.round((q.sent / row.size) * 90)) : null;
  if (q.status === "checking") return { label: "Checking library…", pct: 10 };
  if (q.status === "copying") return { label: "Copying to Media folder…", pct };
  if (q.status === "uploading") return { label: q.inPlace ? "Indexing file…" : "Uploading…", pct };
  if (q.status === "added" || q.status === "duplicate") return { label: "Processing in Media Library…", pct: 90 };
  if (q.status === "failed") return { label: "Could not process file", pct: null };
  if (q.status === "cancelled") return { label: "Cancelled", pct: null };
  return { label: "Queued", pct: 0 };
};

/**
 * Guided 3-step funnel for turning draft-local clips into Media Library assets and updating the timeline:
 *   1. Select files (used in timeline vs unused pool drops, inline re-attach for reloaded tabs)
 *   2. Setup & options (destination library, copy vs use where they are, Blur faces, Generate proxies, save/render)
 *   3. Process & update (live per-file progress, Retry on failures, atomic timeline swap, optional cleanup & save)
 */
export function LocalIngestFunnel(props: LocalIngestFunnelProps) {
  if (!props.open || !props.timeline) return null;
  return <FunnelBody {...props} timeline={props.timeline} />;
}

function FunnelBody(props: LocalIngestFunnelProps & { timeline: NleTimeline }) {
  const {
    reason, editId, timeline, library, control,
    getLocalEntry, reattachFile, prepareIngest, queueIngest, retryIngestKey,
    onRelinkedVersions, onRelinkSource, onPruneUnused, onClose, onComplete,
  } = props;

  const summary = useMemo(() => localSourcesSummary(timeline), [timeline]);
  const [step, setStep] = useState<Step>(1);
  const [attachRev, setAttachRev] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(() => {
    const initial = summary.used.length > 0 ? summary.used : summary.unused;
    return new Set(initial.map((x) => x.key));
  });
  const [pruneUnused, setPruneUnused] = useState(true);
  const [preparing, setPreparing] = useState(false);
  const [pruneSaveFailed, setPruneSaveFailed] = useState(false);
  const [prepared, setPrepared] = useState<PreparedIngest | null>(null);

  // Step 2 options
  const [blur, setBlur] = useState(false);
  const [proxy, setProxy] = useState(false);
  const [where, setWhere] = useState<"copy" | "here">("copy");
  const [pickedFolder, setPickedFolder] = useState<PickedCopyFolder | undefined>(undefined);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [saveAfter, setSaveAfter] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  // Step 3 execution state
  const [rows, setRows] = useState<ProcessRow[]>([]);
  const [finalizing, setFinalizing] = useState<FinalizingState>("idle");
  const finalizedRef = useRef(false);
  const aliveRef = useRef(true);
  const pickedFolderRef = useRef<PickedCopyFolder | undefined>(undefined);
  pickedFolderRef.current = pickedFolder;
  const cancelledKeysRef = useRef<Set<string>>(new Set());
  const attachKeyRef = useRef<string | null>(null);
  const attachInputRef = useRef<HTMLInputElement | null>(null);
  const queueItems = useImportQueue((s) => s.items);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (pickedFolderRef.current) {
        releaseCopyFolder(pickedFolderRef.current);
        pickedFolderRef.current = undefined;
      }
    };
  }, []);

  const selectedInfos = useMemo(
    () => summary.all.filter((info) => selected.has(info.key)),
    [summary.all, selected],
  );
  // attachRev ensures we re-read entry.file after an inline re-attach
  const selectedEntries = useMemo(() => {
    void attachRev;
    return selectedInfos.map((info) => ({ info, entry: getLocalEntry(info.key) }));
  }, [selectedInfos, getLocalEntry, attachRev]);

  const missingCount = selectedEntries.filter(({ entry }) => !entry?.file).length;
  const uncheckedUsedCount = summary.used.filter((info) => !selected.has(info.key)).length;
  const totalBytes = selectedInfos.reduce((sum, info) => sum + info.size, 0);
  const onlyPruneUnused = selectedInfos.length === 0 && summary.used.length === 0 && summary.unused.length > 0 && pruneUnused;
  const mustSave = reason === "export";
  const willSave = mustSave || saveAfter;

  const toggleKey = (key: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const toggleUnusedAll = () => {
    const allChecked = summary.unused.every((u) => selected.has(u.key));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const u of summary.unused) {
        if (allChecked) next.delete(u.key);
        else next.add(u.key);
      }
      return next;
    });
  };

  const openAttachPicker = (key: string) => {
    attachKeyRef.current = key;
    attachInputRef.current?.click();
  };

  const handleAttachChange = async (file: File | undefined) => {
    const key = attachKeyRef.current;
    attachKeyRef.current = null;
    if (!key || !file) return;
    await reattachFile(key, file);
    if (aliveRef.current) setAttachRev((r) => r + 1);
  };

  const pruneUnusedLocals = () => {
    let prunedCount = 0;
    // Keep entries in LocalClipRegistry until draft switch/unmount so Undo (⌘Z) keeps them playable
    control.current?.transform((tl) => {
      const unused = localSourcesSummary(tl).unused.map((u) => u.key);
      prunedCount = unused.length;
      return removeUnusedSources(tl, unused);
    }, "Remove unused local files");
    if (prunedCount > 0) onPruneUnused?.();
  };

  const handlePruneOnly = async () => {
    setPruneSaveFailed(false);
    pruneUnusedLocals();
    if (mustSave && control.current) {
      setPreparing(true);
      const ok = await control.current.save();
      if (!aliveRef.current) return;
      setPreparing(false);
      if (!ok) {
        setPruneSaveFailed(true);
        return;
      }
    }
    onComplete?.();
    onClose();
  };

  const goStep2 = async () => {
    if (onlyPruneUnused) {
      await handlePruneOnly();
      return;
    }
    const entries = selectedEntries.flatMap(({ entry }) => (entry?.file ? [entry] : []));
    if (!entries.length) return;
    setPreparing(true);
    try {
      const prep = await prepareIngest(entries);
      if (!aliveRef.current) return;
      setPrepared(prep);
      setBlur(prep.start.blur);
      setProxy(prep.start.proxy);
      setWhere("copy");
      setPickedFolder(undefined);
      setFolderError(null);
      setSaveAfter(true);
      setStep(2);
    } finally {
      if (aliveRef.current) setPreparing(false);
    }
  };

  const patchRow = (localKey: string, update: Partial<ProcessRow>) => {
    setRows((prev) => prev.map((r) => (r.localKey === localKey ? { ...r, ...update } : r)));
  };

  const finalizeAllDone = async () => {
    if (finalizedRef.current) return;
    finalizedRef.current = true;

    if (pruneUnused && control.current) {
      pruneUnusedLocals();
    }

    if (willSave && control.current) {
      setFinalizing("saving");
      const ok = await control.current.save();
      if (!aliveRef.current) return;
      if (!ok) {
        finalizedRef.current = false;
        setFinalizing("error");
        return;
      }
    }

    if (!aliveRef.current) return;
    setFinalizing("done");
    const liveTl = control.current?.getTimeline();
    if (!liveTl || !hasLocalSources(liveTl)) {
      onComplete?.();
    }
  };

  useEffect(() => {
    if (step !== 3 || finalizedRef.current) return;
    if (!rows.length || !rows.every((r) => r.stage === "done")) return;
    void finalizeAllDone();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once when every Step 3 row reaches done
  }, [step, rows]);

  const finishRowWithVersion = async (localKey: string, versionId: string) => {
    const alive = () => aliveRef.current && !cancelledKeysRef.current.has(localKey);
    if (!alive()) return;
    patchRow(localKey, { stage: "updating", versionId });
    try {
      const dropped = await dropOf(editId, versionId);
      if (!alive()) return;
      if (!dropped.source) throw new Error("Missing clip metadata");
      // Keep the local entry in LocalClipRegistry until draft switch/unmount so Undo (⌘Z) keeps local clips playable
      control.current?.transform(
        (tl) => relinkTimelineSource(tl, localKey, versionId, dropped.source),
        "Process & ingest",
      );
      onRelinkSource?.(localKey, versionId, dropped.source);
      onRelinkedVersions([versionId]);
      patchRow(localKey, { stage: "done", versionId });
    } catch {
      if (!alive()) return;
      patchRow(localKey, { stage: "failed", versionId });
    }
  };

  const trackRow = async (localKey: string, queueKey: number, libId: string) => {
    const alive = () => aliveRef.current && !cancelledKeysRef.current.has(localKey);
    const versionId = await readyVersion(libId, queueKey, alive);
    if (!alive()) return;
    if (!versionId) {
      const q = useImportQueue.getState().items.find((u) => u.key === queueKey);
      const isCancelled = q?.status === "cancelled";
      patchRow(localKey, { stage: isCancelled ? "cancelled" : "failed" });
      return;
    }
    await finishRowWithVersion(localKey, versionId);
  };

  const releasePickedFolder = () => {
    if (pickedFolderRef.current) {
      releaseCopyFolder(pickedFolderRef.current);
      pickedFolderRef.current = undefined;
    }
    setPickedFolder(undefined);
    setFolderError(null);
  };

  const handlePickCopyFolder = async () => {
    if (!prepared) return;
    setFolderError(null);
    const res = await pickCopyFolder(prepared.outside.outsidePaths, prepared.outside.localFolders);
    if (!res || !aliveRef.current) return;
    if ("error" in res) {
      setFolderError(res.error);
      return;
    }
    if (pickedFolder && pickedFolder.path !== res.path) releaseCopyFolder(pickedFolder);
    setPickedFolder(res);
    setWhere("copy");
  };

  const startProcessing = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting || !prepared || !library || prepared.refusedReason) return;
    setSubmitting(true);
    try {
      if (!aliveRef.current) return;
      const copy = where === "copy";
      const chosen = copy ? pickedFolder : undefined;
      if (!copy && pickedFolder) releasePickedFolder();
      // Once handed to queueIngest, copyRoot owns any failure rollback.
      if (chosen) {
        pickedFolderRef.current = undefined;
        setPickedFolder(undefined);
      }
      const entries = selectedEntries.flatMap(({ entry }) => (entry?.file ? [entry] : []));
      const keyMap = await queueIngest(entries, prepared, { blur, proxy, copy, ...(chosen ? { copyFolder: chosen } : {}) });
      if (!keyMap || !aliveRef.current) return;

      const initialRows: ProcessRow[] = entries.flatMap((entry) => {
        const queueKey = keyMap.get(entry.key);
        if (queueKey === undefined) return [];
        return [{ localKey: entry.key, name: entry.name, size: entry.size, queueKey, stage: "queued" as const }];
      });
      cancelledKeysRef.current.clear();
      finalizedRef.current = false;
      setFinalizing("idle");
      setRows(initialRows);
      setStep(3);

      for (const row of initialRows) {
        void trackRow(row.localKey, row.queueKey, library.id);
      }
    } finally {
      if (aliveRef.current) setSubmitting(false);
    }
  };

  const handleRetryRow = (row: ProcessRow) => {
    if (!library) return;
    cancelledKeysRef.current.delete(row.localKey);
    // If upload & ingest already produced a versionId, only retry metadata lookup & timeline update
    if (row.versionId) {
      void finishRowWithVersion(row.localKey, row.versionId);
      return;
    }
    patchRow(row.localKey, { stage: "queued" });
    retryIngestKey(row.queueKey);
    void trackRow(row.localKey, row.queueKey, library.id);
  };

  const handleCancelActive = () => {
    const activeRows = rows.filter((r) => r.stage === "queued" || r.stage === "updating");
    for (const r of activeRows) cancelledKeysRef.current.add(r.localKey);
    const activeQueueKeys = activeRows.filter((r) => r.stage === "queued").map((r) => r.queueKey);
    if (activeQueueKeys.length) cancelImports(activeQueueKeys);
    setRows((prev) => prev.map((r) => (r.stage === "queued" || r.stage === "updating" ? { ...r, stage: "cancelled" } : r)));
  };

  const handleRetrySave = async () => {
    if (!control.current) return;
    setFinalizing("saving");
    const ok = await control.current.save();
    if (!aliveRef.current) return;
    if (!ok) {
      finalizedRef.current = false;
      setFinalizing("error");
      return;
    }
    finalizedRef.current = true;
    setFinalizing("done");
    const liveTl = control.current.getTimeline();
    if (!hasLocalSources(liveTl)) onComplete?.();
  };

  const anyRunning = step === 3 && (rows.some((r) => r.stage === "queued" || r.stage === "updating") || finalizing === "saving");

  return (
    <Dialog open onOpenChange={(o) => !o && !anyRunning && !submitting && onClose()}>
      <DialogContent aria-describedby={undefined} className="sm:max-w-lg">
        <input
          ref={attachInputRef}
          type="file"
          aria-hidden="true"
          tabIndex={-1}
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            void handleAttachChange(file);
          }}
        />

        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <DialogTitle className="text-base">Process &amp; ingest to Media Library</DialogTitle>
            <ol aria-label="Steps" className="flex items-center gap-2 text-[11px]">
              {([
                [1, "Select files"],
                [2, "Setup & options"],
                [3, "Process & update"],
              ] as const).map(([n, label], idx) => {
                const active = step === n;
                const completed = step > n || (step === 3 && finalizing === "done");
                return (
                  <li key={n} className="flex items-center gap-1.5">
                    {idx > 0 && <span className="text-zinc-600">›</span>}
                    <span
                      className={`inline-flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-semibold ${
                        completed
                          ? "bg-emerald-500/20 text-emerald-300"
                          : active
                            ? "bg-violet-500 text-white"
                            : "bg-zinc-800 text-zinc-500"
                      }`}
                    >
                      {completed ? <Check className="h-2.5 w-2.5" /> : n}
                    </span>
                    <span className={active ? "font-medium text-zinc-100" : "text-zinc-400"}>{label}</span>
                  </li>
                );
              })}
            </ol>
          </div>

          {step === 1 && (
            <SelectFilesStep
              reason={reason}
              used={summary.used}
              unused={summary.unused}
              selected={selected}
              selectedCount={selectedInfos.length}
              totalBytes={totalBytes}
              missingCount={missingCount}
              uncheckedUsedCount={uncheckedUsedCount}
              pruneUnused={pruneUnused}
              onlyPruneUnused={onlyPruneUnused}
              preparing={preparing}
              pruneSaveFailed={pruneSaveFailed}
              getLocalEntry={getLocalEntry}
              onToggleKey={toggleKey}
              onToggleUnusedAll={toggleUnusedAll}
              onPruneUnusedChange={setPruneUnused}
              onAttach={openAttachPicker}
              onCancel={onClose}
              onContinue={() => void goStep2()}
            />
          )}

          {step === 2 && prepared && (
            <SetupOptionsStep
              prepared={prepared}
              libraryName={library?.name}
              selectedCount={selectedInfos.length}
              totalBytes={totalBytes}
              blur={blur}
              proxy={proxy}
              where={where}
              pickedFolder={pickedFolder?.path}
              folderError={folderError}
              canPickFolder={!prepared.outside.copyFolder && !!thisMacBridge()}
              willSave={willSave}
              mustSave={mustSave}
              submitting={submitting}
              onBlurChange={setBlur}
              onProxyChange={setProxy}
              onWhereChange={setWhere}
              onPickCopyFolder={() => void handlePickCopyFolder()}
              onSaveAfterChange={(v) => !mustSave && setSaveAfter(v)}
              onBack={() => {
                releasePickedFolder();
                setStep(1);
              }}
              onCancel={() => {
                releasePickedFolder();
                onClose();
              }}
              onSubmit={(e) => void startProcessing(e)}
            />
          )}

          {step === 3 && (
            <ProcessStep
              rows={rows}
              queueItems={queueItems}
              libraryName={library?.name}
              finalizing={finalizing}
              anyRunning={anyRunning}
              onRetryRow={handleRetryRow}
              onRetrySave={() => void handleRetrySave()}
              onCancel={handleCancelActive}
              onClose={onClose}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SelectFileRow({
  info,
  entry,
  checked,
  onToggle,
  onAttach,
}: {
  info: LocalUsage;
  entry: LocalEntry | undefined;
  checked: boolean;
  onToggle: (checked: boolean) => void;
  onAttach: () => void;
}) {
  const missingFile = !entry?.file;
  const needsProxy = !!entry?.file && !entry.playable;
  const sizeText = formatBytes(info.size);
  const usageLine = info.uses > 0
    ? `${info.uses} ${info.uses === 1 ? "cut" : "cuts"} on ${info.tracks.join(", ")}${sizeText ? ` · ${sizeText}` : ""}`
    : `Not placed on timeline${sizeText ? ` · ${sizeText}` : ""}`;

  return (
    <div
      className={`flex items-center gap-2.5 rounded-md border px-2.5 py-2 text-xs ${
        checked ? "border-zinc-700 bg-zinc-900/60" : "border-zinc-800/80 bg-zinc-950/40 opacity-75"
      }`}
    >
      <Checkbox
        id={`ingest-file-${info.key}`}
        checked={checked}
        onCheckedChange={(v) => onToggle(v === true)}
        aria-label={`Select ${info.name}`}
      />
      {kindIcon(info.mediaKind)}
      <label htmlFor={`ingest-file-${info.key}`} className="flex min-w-0 flex-1 cursor-pointer flex-col">
        <span className="truncate font-medium text-zinc-100">{info.name}</span>
        <span className="truncate text-[11px] text-zinc-400">{usageLine}</span>
      </label>
      {needsProxy && (
        <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
          Needs proxy
        </span>
      )}
      {missingFile && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-6 shrink-0 gap-1 border-amber-500/40 px-2 text-[11px] text-amber-300 hover:bg-amber-500/10"
          onClick={onAttach}
        >
          <Paperclip className="h-3 w-3" /> Attach file
        </Button>
      )}
    </div>
  );
}

function SelectFilesStep({
  reason,
  used,
  unused,
  selected,
  selectedCount,
  totalBytes,
  missingCount,
  uncheckedUsedCount,
  pruneUnused,
  onlyPruneUnused,
  preparing,
  pruneSaveFailed,
  getLocalEntry,
  onToggleKey,
  onToggleUnusedAll,
  onPruneUnusedChange,
  onAttach,
  onCancel,
  onContinue,
}: {
  reason: IngestReason;
  used: LocalUsage[];
  unused: LocalUsage[];
  selected: Set<string>;
  selectedCount: number;
  totalBytes: number;
  missingCount: number;
  uncheckedUsedCount: number;
  pruneUnused: boolean;
  onlyPruneUnused: boolean;
  preparing: boolean;
  pruneSaveFailed: boolean;
  getLocalEntry: (key: string) => LocalEntry | undefined;
  onToggleKey: (key: string, checked: boolean) => void;
  onToggleUnusedAll: () => void;
  onPruneUnusedChange: (checked: boolean) => void;
  onAttach: (key: string) => void;
  onCancel: () => void;
  onContinue: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      {reason === "export" && (
        <div role="status" className="rounded-md border border-violet-500/30 bg-violet-500/10 px-3 py-2 text-xs text-violet-200">
          Exporting the timeline needs every clip on this timeline to be in the Media Library first.
        </div>
      )}

      <div className="flex max-h-72 flex-col gap-3 overflow-y-auto pr-1">
        {used.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-xs font-medium text-zinc-400">
              <span>Used in this timeline ({used.length})</span>
            </div>
            <div className="flex flex-col gap-1.5">
              {used.map((info) => (
                <SelectFileRow
                  key={info.key}
                  info={info}
                  entry={getLocalEntry(info.key)}
                  checked={selected.has(info.key)}
                  onToggle={(checked) => onToggleKey(info.key, checked)}
                  onAttach={() => onAttach(info.key)}
                />
              ))}
            </div>
          </div>
        )}

        {unused.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-xs font-medium text-zinc-400">
              <span>Unused dropped files ({unused.length})</span>
              <button
                type="button"
                className="text-[11px] text-zinc-400 underline hover:text-zinc-200"
                onClick={onToggleUnusedAll}
              >
                {unused.every((u) => selected.has(u.key)) ? "Deselect unused" : "Select unused"}
              </button>
            </div>
            <div className="flex flex-col gap-1.5">
              {unused.map((info) => (
                <SelectFileRow
                  key={info.key}
                  info={info}
                  entry={getLocalEntry(info.key)}
                  checked={selected.has(info.key)}
                  onToggle={(checked) => onToggleKey(info.key, checked)}
                  onAttach={() => onAttach(info.key)}
                />
              ))}
            </div>
            <div className="flex items-center gap-2 pt-1 text-xs text-zinc-400">
              <Checkbox
                id="ingest-prune-unused"
                checked={pruneUnused}
                onCheckedChange={(v) => onPruneUnusedChange(v === true)}
              />
              <label htmlFor="ingest-prune-unused" className="cursor-pointer">
                Remove unselected unused files from pool after processing
              </label>
            </div>
          </div>
        )}
      </div>

      {missingCount > 0 && (
        <div role="alert" className="flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>
            Attach {missingCount === 1 ? "the missing file" : `${missingCount} missing files`} above to continue.
          </span>
        </div>
      )}

      {reason === "export" && uncheckedUsedCount > 0 && (
        <div className="text-xs text-amber-300">
          Select all {used.length} clips used in this timeline to complete timeline export.
        </div>
      )}

      {pruneSaveFailed && (
        <div role="alert" className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          Could not save timeline. Try again.
        </div>
      )}

      <div className="flex items-center justify-between pt-1">
        <span className="text-xs text-zinc-400">
          {selectedCount} selected{totalBytes ? ` · ${formatBytes(totalBytes)}` : ""}
        </span>
        <div className="flex gap-2">
          <Button type="button" variant="outline" disabled={preparing} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={
              preparing ||
              (reason === "export" && uncheckedUsedCount > 0) ||
              (!onlyPruneUnused && (selectedCount === 0 || missingCount > 0))
            }
            onClick={onContinue}
          >
            {preparing ? (
              <>
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> Checking…
              </>
            ) : onlyPruneUnused ? (
              <>
                <Trash2 className="mr-1.5 h-3.5 w-3.5" /> Remove unused
              </>
            ) : (
              "Continue"
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}

function SetupOptionsStep({
  prepared,
  libraryName,
  selectedCount,
  totalBytes,
  blur,
  proxy,
  where,
  pickedFolder,
  folderError,
  canPickFolder,
  willSave,
  mustSave,
  submitting,
  onBlurChange,
  onProxyChange,
  onWhereChange,
  onPickCopyFolder,
  onSaveAfterChange,
  onBack,
  onCancel,
  onSubmit,
}: {
  prepared: PreparedIngest;
  libraryName: string | undefined;
  selectedCount: number;
  totalBytes: number;
  blur: boolean;
  proxy: boolean;
  where: "copy" | "here";
  pickedFolder?: string;
  folderError?: string | null;
  canPickFolder: boolean;
  willSave: boolean;
  mustSave: boolean;
  submitting: boolean;
  onBlurChange: (checked: boolean) => void;
  onProxyChange: (checked: boolean) => void;
  onWhereChange: (where: "copy" | "here") => void;
  onPickCopyFolder: () => void;
  onSaveAfterChange: (checked: boolean) => void;
  onBack: () => void;
  onCancel: () => void;
  onSubmit: (e: FormEvent) => void;
}) {
  const targetFolder = prepared.outside.copyFolder ?? pickedFolder;
  const copyLine = targetFolder
    ? `Copied once into ${folderName(targetFolder)}/Imports.`
    : canPickFolder
      ? "Choose a Media folder to copy into."
      : "Copied once into your Media folder.";
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      {prepared.refusedReason ? (
        <div role="alert" className="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-xs text-red-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{prepared.refusedReason}</span>
        </div>
      ) : (
        <div className="rounded-md border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-300">
          Destination Media Library: <span className="font-medium text-zinc-100">{libraryName}</span>{" "}
          <span className="text-zinc-500">
            ({selectedCount} {selectedCount === 1 ? "file" : "files"}
            {totalBytes ? ` · ${formatBytes(totalBytes)}` : ""})
          </span>
        </div>
      )}

      {(prepared.blurOffered || prepared.proxyOffered) && (
        <div className="flex flex-col gap-2.5">
          <div className="text-xs font-medium text-zinc-400">Processing</div>
          <div role="group" aria-label="Processing" className="flex flex-col gap-3">
            {prepared.blurOffered && (
              <div className="flex items-start gap-2.5 text-sm">
                <Checkbox id="funnel-blur" checked={blur} onCheckedChange={(v) => onBlurChange(v === true)} className="mt-0.5" />
                <span className="flex flex-col gap-0.5">
                  <label htmlFor="funnel-blur" className="font-medium">
                    {LIBRARY_WORDS.blurFaces.label}
                  </label>
                  <span className="text-xs text-zinc-500">{LIBRARY_WORDS.blurFaces.tip}</span>
                  <Link to="/settings/blur-faces" className="w-fit text-xs text-violet-500 hover:underline">
                    Face Blur settings
                  </Link>
                </span>
              </div>
            )}
            {prepared.proxyOffered && (
              <div className="flex items-start gap-2.5 text-sm">
                <Checkbox id="funnel-proxy" checked={proxy} onCheckedChange={(v) => onProxyChange(v === true)} className="mt-0.5" />
                <span className="flex flex-col gap-0.5">
                  <label htmlFor="funnel-proxy" className="font-medium">
                    {LIBRARY_WORDS.generateProxies.label}
                  </label>
                  <span className="text-xs text-zinc-500">{LIBRARY_WORDS.generateProxies.tip}</span>
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {prepared.outside.count > 0 && (
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-0.5">
            <div className="text-xs font-medium text-zinc-400">Location</div>
            {prepared.outside.count < selectedCount && (
              <div className="text-xs text-zinc-500">
                {prepared.outside.count.toLocaleString()} of {selectedCount.toLocaleString()} files are outside Folder access.
              </div>
            )}
          </div>
          <RadioGroup value={where} onValueChange={(v) => onWhereChange(v as "copy" | "here")} aria-label="Location" className="gap-3">
            <div className="flex items-start gap-2.5 text-sm">
              <RadioGroupItem id="funnel-where-copy" value="copy" className="mt-0.5" />
              <span className="flex flex-col gap-0.5">
                <label htmlFor="funnel-where-copy" className="font-medium">
                  Copy to Media Library
                </label>
                <span className="text-xs text-zinc-500">{copyLine}</span>
                {!prepared.outside.copyFolder && canPickFolder && (
                  <span className="mt-1 flex flex-col gap-1">
                    <Button type="button" size="xs" variant="outline" className="w-fit" onClick={onPickCopyFolder}>
                      {pickedFolder ? "Change folder" : "Choose folder"}
                    </Button>
                    {folderError && <span className="text-xs text-red-400">{folderError}</span>}
                  </span>
                )}
              </span>
            </div>
            <div className="flex items-start gap-2.5 text-sm">
              <RadioGroupItem id="funnel-where-here" value="here" className="mt-0.5" />
              <span className="flex flex-col gap-0.5">
                <label htmlFor="funnel-where-here" className="font-medium">
                  Use where they are
                </label>
                <span className="text-xs text-zinc-500">Their folders are added to Folder access.</span>
                {prepared.outside.cameraCard && (
                  <span className="text-xs text-amber-500">Files on a camera card go offline when the card is ejected.</span>
                )}
              </span>
            </div>
          </RadioGroup>
        </div>
      )}

      <div className="flex flex-col gap-2 border-t border-zinc-800 pt-3">
        <div className="flex items-start gap-2.5 text-sm">
          <Checkbox
            id="funnel-save-after"
            checked={willSave}
            disabled={mustSave}
            onCheckedChange={(v) => onSaveAfterChange(v === true)}
            className="mt-0.5"
          />
          <span className="flex flex-col gap-0.5">
            <label htmlFor="funnel-save-after" className="font-medium">
              Save timeline and render preview
            </label>
            <span className="text-xs text-zinc-500">
              {mustSave
                ? "Required before exporting the timeline so the server has the updated timeline."
                : "Saves the updated timeline and queues a preview render once all clips finish."}
            </span>
          </span>
        </div>
      </div>

      <div className="flex justify-between gap-2 pt-1">
        <Button type="button" variant="ghost" disabled={submitting} onClick={onBack}>
          Back
        </Button>
        <div className="flex gap-2">
          <Button type="button" variant="outline" disabled={submitting} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={submitting || !!prepared.refusedReason}>
            {submitting ? (
              <>
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> Starting…
              </>
            ) : (
              "Start processing"
            )}
          </Button>
        </div>
      </div>
    </form>
  );
}

function ProcessStep({
  rows,
  queueItems,
  libraryName,
  finalizing,
  anyRunning,
  onRetryRow,
  onRetrySave,
  onCancel,
  onClose,
}: {
  rows: ProcessRow[];
  queueItems: QueueItem[];
  libraryName: string | undefined;
  finalizing: FinalizingState;
  anyRunning: boolean;
  onRetryRow: (row: ProcessRow) => void;
  onRetrySave: () => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  const doneCount = rows.filter((r) => r.stage === "done").length;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex max-h-72 flex-col gap-2 overflow-y-auto pr-1">
        {rows.map((row) => {
          const q = queueItems.find((u) => u.key === row.queueKey);
          const { label, pct } = queueStatusLabel(row, q);
          return (
            <div key={row.localKey} className="flex flex-col gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium text-zinc-100">{row.name}</span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {row.stage === "done" ? (
                    <span className="inline-flex items-center gap-1 text-emerald-400">
                      <CheckCircle2 className="h-3.5 w-3.5" /> {label}
                    </span>
                  ) : row.stage === "failed" || row.stage === "cancelled" ? (
                    <>
                      <span className="text-red-400">{label}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-6 gap-1 px-2 text-[11px]"
                        onClick={() => onRetryRow(row)}
                      >
                        <RefreshCw className="h-3 w-3" /> Retry
                      </Button>
                    </>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-zinc-400">
                      <Loader2 className="h-3 w-3 animate-spin" /> {label}
                    </span>
                  )}
                </span>
              </div>
              {pct !== null && (
                <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-800">
                  <div
                    className={`h-full transition-all ${row.stage === "done" ? "bg-emerald-500" : "bg-violet-500"}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>

      {finalizing === "saving" && (
        <div className="flex items-center gap-2 text-xs text-zinc-300">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Saving timeline…
        </div>
      )}

      {finalizing === "error" && (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          <span className="truncate">Could not save timeline. Try again.</span>
          <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={onRetrySave}>
            Retry
          </Button>
        </div>
      )}

      {finalizing === "done" && (
        <div role="status" className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>
            Processed {doneCount} {doneCount === 1 ? "clip" : "clips"} into {libraryName} and updated this timeline.
          </span>
        </div>
      )}

      <div className="flex items-center justify-between pt-1">
        <span className="text-xs text-zinc-400">
          {doneCount} of {rows.length} ready
        </span>
        <div className="flex gap-2">
          {anyRunning ? (
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
          ) : (
            <Button type="button" onClick={onClose}>
              {finalizing === "done" ? "Done" : "Close"}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
