import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { canChange, canUse, useMe } from "@/lib/auth";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  Clock,
  Copy,
  Download,
  GripVertical,
  ImageOff,
  ImagePlus,
  Link2,
  Loader2,
  Merge,
  MoreHorizontal,
  NotebookPen,
  Palette,
  PenLine,
  Plus,
  Replace,
  Scissors,
  Send,
  Shapes,
  Share2,
  Star,
  Trash2,
  Upload,
  UploadCloud,
  X,
  type LucideIcon,
} from "lucide-react";
import { ClipShare } from "./library/ClipShare";
import { backdropClose } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { createDesign } from "@/lib/designs";
import { useWorkspace } from "@/lib/workspace";
import type { AssetCard, LibrarySummary, Piece, PieceItem, PostHint } from "@contracts/library";
import { PLATFORMS } from "@contracts/connectors";
import { Button } from "@/components/ui/button";
import {
  addPieceItem,
  addPosting,
  addPostingUndoable,
  postHints,
  describeFinalsPiece,
  getAsset,
  getFinalsDescribeStatus,
  uploadFile,
  clearPieceCover,
  getPiece,
  getWorkshopFinals,
  isFinals,
  linkPieceToSession,
  cardsOfVersions,
  listCollections,
  listLibraries,
  listPieces,
  pieceVersions,
  mergePiece,
  restorePiece,
  patchPieceItem,
  pieceSaveUrl,
  saveChecked,
  removePieceItem,
  removePosting,
  renamePiece,
  setPieceKind,
  reorderPieceItems,
  setPieceCover,
  splitPieceItem,
  trashPiece,
  type FinalsDescribeStatus,
  type WorkshopFinal,
} from "@/lib/library";
import { useCachedLoad } from "@/lib/local-cache";
import { createSession, listSessions, sessionPath, type SessionRow } from "@/lib/workshop";
import { finalsTiles, KIND_BADGE, KIND_LABEL, TYPE_CHOICES, typeOf } from "./FinalsPage";
import { confirmDialog } from "@/lib/dialogs";
import { undoable } from "@/lib/undo";
import { localOf } from "@/lib/here";
import { usePlayFrom } from "@/lib/play-here";
import { releaseVideo } from "@/lib/clip-playback";

/**
 * One piece of Finals (/finals/:pieceId): its versions in drag order, the winner (its frame is the cover on the list),
 * a post description and postings per version, and the versions that can still be added. Every change is a call to
 * the piece routes in api/library/collections.ts, so the piece lives in the library's own tables, the same as /library.
 */

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const thumbOf = (versionId: string | null, cards: Map<string, AssetCard>) =>
  (versionId && cards.get(versionId)?.thumbUrl) || (versionId ? `/api/library/media/${versionId}/thumb` : undefined);
const platformLabel = (id: string) => PLATFORMS.find((p) => p.id === id)?.label ?? id;
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const byName = new Intl.Collator(undefined, { numeric: true }).compare;
const hasDraggedFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes("Files");

function closestRow(y: number, mids: number[]): number {
  let best = 0;
  let bestDist = Infinity;
  for (let k = 0; k < mids.length; k++) {
    const dist = Math.abs(y - mids[k]!);
    if (dist < bestDist) {
      bestDist = dist;
      best = k;
    }
  }
  return best;
}

type UploadQueueItem = {
  id: string;
  name: string;
  status: "queued" | "uploading" | "adding" | "done" | "error";
  pct: number;
  error?: string;
};

/** A text field that saves when it loses focus (and only when the text changed). */
function SavedText({
  value,
  label,
  disabled,
  multiline = false,
  placeholder,
  className = "w-full rounded-md border border-zinc-500/30 bg-transparent px-2 py-1.5 text-sm outline-none focus:border-violet-500",
  onSave,
}: {
  className?: string;
  value: string;
  label: string;
  disabled: boolean;
  multiline?: boolean;
  placeholder?: string;
  onSave: (text: string) => void;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const common = {
    "aria-label": label,
    value: text,
    placeholder,
    disabled,
    onChange: (e: { target: { value: string } }) => setText(e.target.value),
    onBlur: () => {
      if (text !== value) onSave(text);
    },
    className,
  };
  return multiline ? <textarea rows={5} {...common} className={cn(className, "resize-y")} /> : <input {...common} />;
}

/** The platform a post link is on, by its address; undefined for any other site. */
export function platformOfLink(url: string): string | undefined {
  let host: string;
  try {
    host = new URL(url.trim()).hostname.replace(/^(www|m)\./, "");
  } catch {
    return undefined;
  }
  const on = (d: string) => host === d || host.endsWith(`.${d}`);
  if (on("instagram.com")) return "instagram";
  if (on("facebook.com") || on("fb.watch")) return "facebook";
  if (on("youtube.com") || on("youtu.be")) return "youtube";
  if (on("tiktok.com")) return "tiktok";
  if (on("x.com") || on("twitter.com")) return "x";
  return undefined;
}

/** One file into the library (the piece's collection, Finals); the id of its clip's version. */
async function uploadVersion(
  libraryId: string,
  piece: Piece,
  f: File,
  onProgress: (file: File, sent: number) => void,
  opts?: { signal?: AbortSignal; onAdding?: () => void },
): Promise<string> {
  onProgress(f, 0);
  const up = await uploadFile(libraryId, f, (sent) => onProgress(f, sent), piece.collectionId ?? undefined, undefined, { signal: opts?.signal, finals: true });
  opts?.signal?.throwIfAborted();
  const assetId = up.assetId ?? up.duplicateOf;
  if (!assetId) throw new Error(`Could not upload ${f.name}`);
  opts?.onAdding?.();
  const asset = await getAsset(libraryId, assetId);
  opts?.signal?.throwIfAborted();
  return asset.versionId;
}

/** One row of the post panel: icon, title, its state, its actions; what it opens goes under it. Posts and the
 *  Content Workshop share it, so the two read alike. */
function Card({ icon: Icon, title, status, actions, children }: { icon: LucideIcon; title: string; status: string; actions?: ReactNode; children?: ReactNode }) {
  return (
    <section aria-label={title} className="rounded-lg border border-zinc-500/25">
      <div className="flex flex-wrap items-center gap-3 px-3 py-2.5">
        <Icon className="h-4 w-4 shrink-0 text-zinc-500" />
        <span className="min-w-0 flex-1">
          <span className="block text-sm">{title}</span>
          <span className="block truncate text-xs text-zinc-500">{status}</span>
        </span>
        {actions}
      </div>
      {children && <div className="flex flex-col gap-2 border-t border-zinc-500/15 px-3 py-2.5">{children}</div>}
    </section>
  );
}

/** A post link: pasted, its platform picked from the address (changeable for a short link). */
export function PostingForm({ onAdd, onCancel }: { onAdd: (input: { platform: string; url?: string }) => void; onCancel: () => void }) {
  const [platform, setPlatform] = useState<string>(PLATFORMS[0].id);
  const [url, setUrl] = useState("");
  return (
    <form
      className="flex flex-wrap gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        onAdd({ platform, url: url.trim() || undefined });
      }}
    >
      <input
        aria-label="Post link"
        placeholder="Paste the post's link"
        autoFocus
        type="url"
        value={url}
        onChange={(e) => {
          setUrl(e.target.value);
          const found = platformOfLink(e.target.value);
          if (found) setPlatform(found);
        }}
        className="min-w-0 flex-1 basis-48 rounded-md border border-zinc-500/30 bg-transparent px-2 py-1 text-sm outline-none focus:border-violet-500"
      />
      <select
        aria-label="Platform"
        value={platform}
        onChange={(e) => setPlatform(e.target.value)}
        className="rounded-md border border-zinc-500/30 bg-transparent px-2 py-1 text-sm"
      >
        {PLATFORMS.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
      </select>
      <Button type="submit" size="sm" variant="outline">
        Add
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

/** The account's own posts this piece most likely became, one click to link. Shows nothing when there are none to offer. */
function PostHints({ libraryId, pieceId, text, disabled, onLink }: { libraryId: string; pieceId: string; text: string; disabled: boolean; onLink: (url: string) => void }) {
  const [hints, setHints] = useState<PostHint[]>([]);
  useEffect(() => {
    let live = true;
    setHints([]);
    void postHints(libraryId, pieceId, text).then((posts) => live && setHints(posts), () => {});
    return () => {
      live = false;
    };
  }, [libraryId, pieceId, text]);
  if (!hints.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-zinc-500">Your latest posts on Instagram</span>
      {hints.map((h) => (
        <div key={h.shortcode} className="flex items-center gap-2 text-sm">
          {h.thumbnailUrl ? <img src={h.thumbnailUrl} alt="" className="h-10 w-8 shrink-0 rounded object-cover" /> : <span className="h-10 w-8 shrink-0 rounded bg-zinc-500/15" />}
          <a href={h.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 hover:underline">
            <span className="block truncate">{h.caption || h.url.replace(/^https?:\/\/(www\.)?/, "")}</span>
            <span className="block text-xs text-zinc-500">
              {new Date(h.takenAt).toLocaleDateString()}
              {h.match && <span className="text-violet-500"> · Matches the description</span>}
            </span>
          </a>
          <Button size="sm" variant={h.match ? "default" : "outline"} disabled={disabled} onClick={() => onLink(h.url)}>
            <Link2 className="h-4 w-4" /> Link
          </Button>
        </div>
      ))}
    </div>
  );
}

/**
 * The piece's editor. It holds no copy of its own: each change calls the server and passes the piece it answers with
 * to `onPiece`. Drag order is a drag of the handle, or Move up and Move down in the row's menu (the same change, for touch and keyboard).
 */
export function PieceEditor({
  libraryId,
  piece,
  cards,
  readOnly = false,
  others,
  loadOthers,
  onPiece,
  onGone,
  onReload = () => {},
  onOpen = () => {},
  onOpenSession = () => {},
  onDesign,
  linked,
}: {
  /** Opens a design by its id (the designer, /design/:id); without it there is no "Design a cover". */
  onDesign?: (id: string) => void;
  libraryId: string;
  piece: Piece;
  cards: AssetCard[];
  /** Some item is not visible to the account: every control is off. */
  readOnly?: boolean;
  /** The other pieces of this Finals list (the merge picker). */
  others?: Piece[];
  /** Lazy loader for other Finals pieces, invoked only when the Piece menu opens. */
  loadOthers?: () => Promise<Piece[]>;
  onPiece: (next: Piece) => void;
  /** The piece left Finals (trashed): back to the list. */
  onGone: () => void;
  /** Another piece changed too (a merge took one away, a split made one): read the list again. */
  onReload?: () => void;
  onOpen?: (pieceId: string) => void;
  /** A Workshop session path to open (a session started from this piece). */
  onOpenSession?: (path: string) => void;
  /** The Workshop session this piece is linked to, when there is one (owner only; the library reads it). */
  linked?: WorkshopFinal;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Download asks the server first, so its refusal is said here and never saved as a file
  const [saving, setSaving] = useState(false);
  const download = () => {
    setSaving(true);
    setError(null);
    void saveChecked(pieceSaveUrl(libraryId, piece)).then((said) => {
      setError(said);
      setSaving(false);
    });
  };
  const [rowDrag, setRowDrag] = useState<{ from: number; to: number; startY: number; dy: number; mids: number[] } | null>(null);
  const rowDragRef = useRef<{ from: number; to: number; startY: number; dy: number; mids: number[] } | null>(null);
  const rowEls = useRef<(HTMLLIElement | null)[]>([]);
  const [fileOver, setFileOver] = useState(false);
  const [pickId, setPickId] = useState<string | null>(null);
  const [posting, setPosting] = useState(false); // the post link form is open
  const [uploadQueue, setUploadQueue] = useState<UploadQueueItem[]>([]);
  const [sharing, setSharing] = useState<{ kind: "piece" | "version"; id: string; title: string } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [lazyOthers, setLazyOthers] = useState<Piece[] | null>(null);
  const files = useRef<HTMLInputElement>(null);
  // Replace file: the input, and the item whose file it replaces
  const swapFile = useRef<HTMLInputElement>(null);
  const [swapFor, setSwapFor] = useState<PieceItem | null>(null);
  const player = useRef<HTMLVideoElement>(null);
  const uploadAbort = useRef<AbortController | null>(null);
  const locked = busy || readOnly;
  const byVersion = useMemo(() => new Map(cards.filter((c) => c.versionId).map((c) => [c.versionId, c])), [cards]);
  const kind = useMemo(() => finalsTiles([piece], cards, false)[0]?.kind ?? "other", [piece, cards]);
  const cover = piece.items.find((i) => i.winner) ?? piece.items[0];
  // the version on show (the player, its post): the one picked in the list, else the winner
  const pick = piece.items.find((i) => i.id === pickId) ?? cover;
  const pickVersion = pick?.versionId ?? null;
  const pickIsVideo = pickVersion ? byVersion.get(pickVersion)?.kind !== "image" : false;
  // a video this computer has plays from it (lib/play-here.ts): its original or cached proxy, as the library's player
  const play = usePlayFrom(`/api/library/media/${pickVersion}/play`, pickVersion ? () => localOf(libraryId, pickVersion) : undefined);

  // Abort any in-flight drop/pick upload if the piece window closes or switches pieces.
  useEffect(() => () => uploadAbort.current?.abort(), []);

  // Release the video element on version switch or unmount so WKWebView does not stall tearing down AVPlayer.
  useEffect(() => {
    const v = player.current;
    return () => {
      if (v) releaseVideo(v);
    };
  }, [pickVersion, pickIsVideo]);

  // Load merge targets only when the header menu actually opens.
  useEffect(() => {
    if (!menuOpen || others !== undefined || !loadOthers || lazyOthers !== null) return;
    let live = true;
    void loadOthers()
      .then((list) => live && setLazyOthers(list))
      .catch(() => live && setLazyOthers([]));
    return () => {
      live = false;
    };
  }, [menuOpen, others, loadOthers, lazyOthers]);

  const mergeTargets = others ?? lazyOthers ?? [];
  const [describeJob, setDescribeJob] = useState<FinalsDescribeStatus | null>(null);
  const [describeStarting, setDescribeStarting] = useState(false);
  const [copiedDesc, setCopiedDesc] = useState(false);
  const onReloadRef = useRef(onReload);
  onReloadRef.current = onReload;

  const ownDescriptionOf = (item: PieceItem) =>
    (item.postDescription?.trim() ? item.postDescription : linked?.versions[item.id]?.text ?? "") || "";
  const effectiveDescriptionOf = (item: PieceItem) => ownDescriptionOf(item) || linked?.description || "";
  const describeRunning = describeStarting || describeJob?.status === "running" || !!linked?.describing?.length;
  const activeDescribeTargets = describeJob?.status === "running" ? describeJob.targets : (linked?.describing ?? []);

  // Hydrate any in-flight standalone or cross-device describe job when opening the piece.
  useEffect(() => {
    let live = true;
    setDescribeJob(null);
    void getFinalsDescribeStatus(piece.id)
      .then((st) => {
        if (live && st.status === "running") setDescribeJob(st);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [piece.id]);

  // Poll while a describe job is running so completed descriptions appear as each version finishes.
  const shouldPollDescribe = describeJob?.status === "running" || !!linked?.describing?.length;
  useEffect(() => {
    if (!shouldPollDescribe) return;
    let live = true;
    let prevDone = describeJob?.completed.length ?? 0;
    const poll = async () => {
      try {
        const st = await getFinalsDescribeStatus(piece.id);
        if (!live) return;
        setDescribeJob(st);
        if (st.completed.length > prevDone || st.status !== "running") {
          prevDone = st.completed.length;
          onReloadRef.current();
        }
        if (st.status === "error" && st.error) setError(st.error);
      } catch {
        /* keep polling until cancelled */
      }
    };
    const timer = window.setInterval(() => void poll(), 2500);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- poll keyed on piece id and running flag
  }, [piece.id, shouldPollDescribe]);

  const requestDescribe = async (opts: { versionKey?: string; all?: boolean; rewrite?: boolean }) => {
    if (readOnly || describeRunning) return;
    setError(null);
    setDescribeStarting(true);
    try {
      const res = await describeFinalsPiece(piece.id, { ...opts, sessionId: linked?.sessionId });
      setDescribeJob(res);
      if (res.status === "done") onReloadRef.current();
    } catch (e) {
      setError(message(e));
    } finally {
      setDescribeStarting(false);
    }
  };

  const copyDescription = async (text: string) => {
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedDesc(true);
      window.setTimeout(() => setCopiedDesc(false), 1500);
    } catch {
      /* ignore clipboard refusal */
    }
  };

  // Runs the calls one after another; only the last answer (the piece as the server holds it) is kept.
  /** A cover design from the frame the player is on: tall for an upright video, a wide thumbnail for a wide one. */
  const designCover = async () => {
    const v = player.current;
    if (!pickVersion) return;
    setBusy(true);
    setError(null);
    try {
      // in the brand project this window is in
      const d = await createDesign({ format: v && v.videoWidth > v.videoHeight ? "thumbnail" : "cover", version: pickVersion, t: v?.currentTime ?? 0, title: piece.label, project: useWorkspace.getState().currentProjectId ?? undefined });
      onDesign?.(d.id);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  // whether every call went through
  const run = async (calls: (() => Promise<Piece>)[]): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      let last: Piece | undefined;
      for (const call of calls) last = await call();
      if (last) onPiece(last);
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const itemCall = (item: PieceItem, patch: Parameters<typeof patchPieceItem>[3]) => () =>
    patchPieceItem(libraryId, piece.id, item.id, patch);

  // Optimistically reorder immediately, persist the full order atomically, and roll back on error.
  const moveTo = async (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || from >= piece.items.length || to >= piece.items.length) return;
    const prev = piece;
    const order = [...piece.items];
    const [moved] = order.splice(from, 1);
    order.splice(to, 0, moved);
    const optimistic: Piece = { ...piece, items: order.map((it, idx) => ({ ...it, position: idx + 1 })) };
    onPiece(optimistic);
    setBusy(true);
    setError(null);
    try {
      const fresh = await reorderPieceItems(
        libraryId,
        piece.id,
        order.map((it) => it.id),
      );
      onPiece(fresh);
    } catch (e) {
      onPiece(prev);
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const rename = (label: string) => {
    if (label.trim() && label.trim() !== piece.label) void run([() => renamePiece(libraryId, piece.id, label.trim())]);
  };

  const trash = async () => {
    if (!(await confirmDialog({ title: "Move this piece to the Finals trash?", body: "Its versions stay in the Media Library; the piece is deleted after 5 days.", ok: "Move to trash", danger: true, deleting: true }))) return;
    setBusy(true);
    setError(null);
    try {
      await trashPiece(libraryId, piece.id);
      onGone();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  // Joins another piece of this list into this one (its versions move; a version both hold is refused by the server).
  const mergeIn = async (fromId: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await mergePiece(libraryId, piece.id, fromId);
      onPiece(next);
      setLazyOthers(null);
      onReload();
      // onReload reads the open piece again, whichever is open by then
      undoable("pieces merged", () => restorePiece(libraryId, fromId).then(onReload, (e: unknown) => setError(message(e))));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  // An item becomes a piece of its own (its postings go with it); this page then opens that new piece.
  const split = async (item: PieceItem) => {
    setBusy(true);
    setError(null);
    try {
      const made = await splitPieceItem(libraryId, piece.id, item.id);
      onOpen(made.id);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  const updateQueueRow = (id: string, patch: Partial<UploadQueueItem>) =>
    setUploadQueue((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));

  // New versions from files: show all picked/dropped files in the queue immediately, update piece after each lands.
  const addFiles = async (picked: File[]) => {
    if (locked || !picked.length) return;
    const ctl = new AbortController();
    uploadAbort.current = ctl;
    const { signal } = ctl;
    const sorted = [...picked].sort((a, b) => byName(a.name, b.name));
    const entries = sorted.map((file, idx) => ({
      id: `${Date.now()}-${idx}-${file.name}`,
      file,
    }));
    setUploadQueue(entries.map((e) => ({ id: e.id, name: e.file.name, status: "queued", pct: 0 })));
    setBusy(true);
    setError(null);
    let latest: Piece | undefined;
    let failed = 0;
    try {
      for (const entry of entries) {
        if (signal.aborted) return;
        const { id, file } = entry;
        updateQueueRow(id, { status: "uploading", pct: 0 });
        try {
          const versionId = await uploadVersion(
            libraryId,
            piece,
            file,
            (f, sent) => updateQueueRow(id, { pct: f.size ? Math.min(100, Math.round((sent / f.size) * 100)) : 0 }),
            { signal, onAdding: () => updateQueueRow(id, { status: "adding", pct: 100 }) },
          );
          if (signal.aborted) return;
          latest = await addPieceItem(libraryId, piece.id, versionId);
          if (signal.aborted) return;
          onPiece(latest);
          onReload(); // hydrate the newly added version's card immediately while remaining files upload
          updateQueueRow(id, { status: "done", pct: 100 });
        } catch (e) {
          if (signal.aborted) return;
          failed++;
          updateQueueRow(id, { status: "error", error: message(e) });
        }
      }
      if (signal.aborted) return;
      if (latest) {
        setPickId(latest.items[latest.items.length - 1]?.id ?? null);
      }
      if (failed === 0) setUploadQueue([]);
    } finally {
      if (uploadAbort.current === ctl) uploadAbort.current = null;
      if (!signal.aborted) setBusy(false);
    }
  };

  // A new file for one item: uploaded, then the item points to it (its place, name, post and links stay); Undo points back
  const replaceFile = async (item: PieceItem, f: File) => {
    if (locked) return;
    const ctl = new AbortController();
    uploadAbort.current = ctl;
    const { signal } = ctl;
    const qid = `replace-${Date.now()}`;
    setUploadQueue([{ id: qid, name: f.name, status: "uploading", pct: 0 }]);
    setBusy(true);
    setError(null);
    try {
      const versionId = await uploadVersion(
        libraryId,
        piece,
        f,
        (file, sent) => updateQueueRow(qid, { pct: file.size ? Math.min(100, Math.round((sent / file.size) * 100)) : 0 }),
        { signal, onAdding: () => updateQueueRow(qid, { status: "adding", pct: 100 }) },
      );
      if (signal.aborted) return;
      onPiece(await patchPieceItem(libraryId, piece.id, item.id, { versionId }));
      onReload(); // the new file's card (its kind, thumbnail, name): without it the piece reads as missing a version
      setPickId(item.id);
      const old = item.versionId;
      if (old) undoable("file replaced", () => patchPieceItem(libraryId, piece.id, item.id, { versionId: old }).then(onPiece, (e: unknown) => setError(message(e))));
      setUploadQueue([]);
    } catch (e) {
      if (signal.aborted) return;
      setError(message(e));
      setUploadQueue([]);
    } finally {
      if (uploadAbort.current === ctl) uploadAbort.current = null;
      if (!signal.aborted) setBusy(false);
    }
  };

  const versionName = (item: PieceItem, n: number) => item.label ?? (item.versionId && byVersion.get(item.versionId)?.title) ?? `Version ${n + 1}`;
  const posted = piece.items.some((i) => i.postings.length > 0);
  const many = piece.items.length > 1;
  const noun = kind === "carousel" ? "slide" : "version";
  const selIndex = pick ? piece.items.indexOf(pick) : -1;
  const uploadingNow = uploadQueue.some((q) => q.status === "queued" || q.status === "uploading" || q.status === "adding");
  const queueDone = uploadQueue.filter((q) => q.status === "done").length;
  const queueErrors = uploadQueue.filter((q) => q.status === "error").length;

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragOver={(e) => {
        if (locked || rowDragRef.current !== null || !hasDraggedFiles(e)) return;
        e.preventDefault();
        setFileOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFileOver(false);
      }}
      onDrop={(e) => {
        setFileOver(false);
        if (locked || rowDragRef.current !== null || !e.dataTransfer.files.length) return;
        e.preventDefault();
        void addFiles([...e.dataTransfer.files]);
      }}
    >
      <header className="flex items-start gap-2 border-b border-zinc-500/25 py-3 pl-4 pr-12 sm:pl-5">
        <div className="min-w-0 flex-1">
          <SavedText
            value={piece.label}
            label="Piece name"
            disabled={locked}
            onSave={rename}
            className="w-full truncate rounded-md border border-transparent bg-transparent px-1.5 py-0.5 -ml-1.5 text-base font-semibold outline-none hover:border-zinc-500/30 focus:border-violet-500 disabled:hover:border-transparent"
          />
          <p className="mt-0.5 flex items-center gap-1.5 text-xs text-zinc-500">
            <span className={cn("rounded px-1.5 py-0.5 text-[11px] font-medium", KIND_BADGE[kind])}>{KIND_LABEL[kind]}</span>
            {piece.items.length} {piece.items.length === 1 ? noun : `${noun}s`} · {posted ? "Posted" : "Not posted"}
          </p>
        </div>
        {piece.items.length > 0 && (
          <Button variant="outline" size="sm" disabled={saving} onClick={download}>
            <Download className="h-4 w-4" /> Download
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={readOnly} onClick={() => setSharing({ kind: "piece", id: piece.id, title: piece.label })}>
          <Share2 className="h-4 w-4" /> Share
        </Button>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" aria-label="Piece menu" disabled={locked}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Shapes className="h-4 w-4" /> Type
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup
                  value={piece.kind ?? "auto"}
                  onValueChange={(v) => {
                    const was = piece.kind ?? null;
                    if (typeOf(v) === was) return; // the type it has already: nothing to save
                    void run([() => setPieceKind(libraryId, piece.id, typeOf(v))]).then((ok) =>
                      ok && undoable("type changed", () => setPieceKind(libraryId, piece.id, was).then(onPiece, (e: unknown) => setError(message(e)))),
                    );
                  }}
                >
                  {TYPE_CHOICES.map((c) => (
                    <DropdownMenuRadioItem key={c.value} value={c.value}>
                      {c.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            {menuOpen && mergeTargets.length > 0 && (
              <>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>
                    <Merge className="h-4 w-4" /> Merge piece
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="max-h-80 overflow-y-auto">
                    {mergeTargets.map((o) => (
                      <DropdownMenuItem key={o.id} onSelect={() => void mergeIn(o.id)}>
                        <span className="min-w-0 flex-1 truncate">{o.label}</span>
                        <span className="text-xs text-zinc-500">{o.items.length}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem variant="destructive" onSelect={() => void trash()}>
              <Trash2 className="h-4 w-4" /> Move to trash
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <div className="grid min-h-0 flex-1 overflow-y-auto md:grid-cols-[minmax(0,300px)_1fr]">
        <section aria-label="Cover" className="flex flex-col gap-3 border-b border-zinc-500/25 p-4 sm:p-5 md:border-b-0 md:border-r">
          {kind === "carousel" ? (
            <Carousel
              libraryId={libraryId}
              items={piece.items}
              video={(item) => !!item.versionId && byVersion.get(item.versionId)?.kind === "video"}
              at={Math.max(0, selIndex)}
              onAt={(i) => setPickId(piece.items[i]?.id ?? null)}
            />
          ) : pickVersion ? (
            pickIsVideo ? (
              <video
                key={pickVersion}
                ref={player}
                src={play.src}
                onError={play.onError}
                controls
                playsInline
                preload="metadata"
                className="mx-auto aspect-[9/16] max-h-[55dvh] w-full rounded-lg bg-black object-contain"
              />
            ) : (
              <img key={pickVersion} src={play.src} onError={play.onError} alt="" className="mx-auto aspect-[9/16] max-h-[55dvh] w-full rounded-lg bg-black object-contain" />
            )
          ) : (
            <div className="flex aspect-[9/16] max-h-[55dvh] w-full items-center justify-center rounded-lg bg-black">
              <ImageOff className="h-8 w-8 text-zinc-800" />
            </div>
          )}

          <div className="flex items-center gap-3 rounded-lg border border-zinc-500/25 p-2">
            <span className="relative block h-12 w-10 shrink-0 overflow-hidden rounded bg-black">
              {(piece.coverUrl || cover?.versionId) && (
                <img
                  src={piece.coverUrl ?? thumbOf(cover?.versionId ?? null, byVersion)}
                  alt=""
                  draggable={false}
                  onError={(e) => (e.currentTarget.style.visibility = "hidden")}
                  className="h-full w-full object-cover"
                />
              )}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm">Cover</span>
              <span className="block truncate text-xs text-zinc-500">{piece.coverWaits ?? (piece.coverUrl ? "Picked frame" : "Winner's frame")}</span>
            </span>
            {piece.coverUrl && !readOnly && (
              <Button size="sm" variant="ghost" disabled={locked} onClick={() => void run([() => clearPieceCover(libraryId, piece.id)])}>
                Reset cover
              </Button>
            )}
          </div>
          {!readOnly && pickVersion && (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={locked}
                onClick={() => void run([() => setPieceCover(libraryId, piece.id, pickVersion, pickIsVideo ? (player.current?.currentTime ?? 0) : 0)])}
              >
                <ImagePlus className="h-4 w-4" /> {pickIsVideo ? "Use frame as cover" : "Use as cover"}
              </Button>
              {pickIsVideo && onDesign && (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void designCover()}>
                  <Palette className="h-4 w-4" /> Design cover
                </Button>
              )}
            </div>
          )}
        </section>

        <div className="flex min-w-0 flex-col gap-5 p-4 sm:p-5">
          {error && <p className="text-sm text-red-500">{error}</p>}
          {readOnly && <p className="text-sm text-zinc-500">{piece.writable === false ? "Read only: some versions in this piece are not visible to this account." : "Read only"}</p>}

          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-xs text-zinc-500">
              {piece.items.length === 0 ? (readOnly ? `No ${noun}s` : `No ${noun}s — drop files here to upload`) : many ? (kind === "carousel" ? "Slides" : "Versions") : !readOnly ? `Drop files anywhere to upload more ${noun}s` : ""}
            </span>
            <input
              ref={swapFile}
              type="file"
              accept="video/*,image/*"
              hidden
              disabled={locked}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f && swapFor) void replaceFile(swapFor, f);
                setSwapFor(null);
                e.target.value = "";
              }}
            />
            <input
              ref={files}
              type="file"
              multiple
              accept="video/*,image/*"
              hidden
              disabled={locked}
              onChange={(e) => {
                void addFiles([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />
            {!readOnly && <Button size="sm" variant="outline" disabled={locked} onClick={() => files.current?.click()}>
              <Upload className="h-4 w-4" /> Upload {noun}s
            </Button>}
          </div>

          {uploadQueue.length > 0 && (
            <div aria-label="Upload queue" className="flex flex-col gap-1.5 rounded-lg border border-zinc-500/25 bg-zinc-500/5 p-2.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium">
                  {uploadingNow
                    ? `Uploading ${Math.min(queueDone + queueErrors + 1, uploadQueue.length)} of ${uploadQueue.length}`
                    : `Uploaded ${queueDone} of ${uploadQueue.length}${queueErrors ? ` · ${queueErrors} failed` : ""}`}
                </span>
                {!uploadingNow && (
                  <button
                    type="button"
                    aria-label="Dismiss upload status"
                    disabled={locked}
                    onClick={() => setUploadQueue([])}
                    className="rounded p-0.5 text-zinc-500 hover:bg-zinc-500/15"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <ul className="flex flex-col gap-1.5">
                {uploadQueue.map((q) => (
                  <li key={q.id} className="flex flex-col gap-1">
                    <div className="flex items-center gap-2 text-xs">
                      {q.status === "done" ? (
                        <Check className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                      ) : q.status === "error" ? (
                        <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-500" />
                      ) : q.status === "queued" ? (
                        <Clock className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                      ) : (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-500" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{q.name}</span>
                      <span className="shrink-0 tabular-nums text-zinc-500">
                        {q.status === "queued"
                          ? "Queued"
                          : q.status === "uploading"
                            ? `${q.pct}%`
                            : q.status === "adding"
                              ? "Adding…"
                              : q.status === "done"
                                ? "Done"
                                : (q.error ?? "Failed")}
                      </span>
                    </div>
                    {q.status === "uploading" && (
                      <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-500/20">
                        <div className="h-full bg-violet-500 transition-[width] duration-150" style={{ width: `${q.pct}%` }} />
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {many && (
            <ol aria-label="Versions" className="relative flex flex-col gap-1">
              {piece.items.map((item, i) => {
                const card = item.versionId ? byVersion.get(item.versionId) : undefined;
                const name = versionName(item, i);
                const selected = item === pick;
                const isDragging = rowDrag?.from === i;
                const isDropTarget = rowDrag !== null && rowDrag.to === i && rowDrag.from !== i;
                return (
                  <li
                    key={item.id}
                    ref={(el) => {
                      rowEls.current[i] = el;
                    }}
                    style={isDragging ? { transform: `translateY(${rowDrag.dy}px)` } : undefined}
                    className={cn(
                      "flex select-none items-center gap-1.5 rounded-lg border px-1.5 py-1",
                      isDragging
                        ? "relative z-20 border-violet-500 bg-background shadow-lg ring-1 ring-violet-500/40"
                        : "transition-colors",
                      !isDragging && (selected ? "border-violet-500 bg-violet-600/10" : "border-transparent hover:bg-zinc-500/10"),
                      isDropTarget && (rowDrag.from < i ? "border-b-2 border-b-violet-500 bg-violet-500/10" : "border-t-2 border-t-violet-500 bg-violet-500/10"),
                    )}
                  >
                    <button
                      type="button"
                      aria-label={`Drag ${name}`}
                      title="Drag to reorder"
                      disabled={locked}
                      onPointerDown={(e) => {
                        if (locked || e.button !== 0) return;
                        e.preventDefault();
                        e.currentTarget.setPointerCapture?.(e.pointerId);
                        const mids = piece.items.map((_, k) => {
                          const r = rowEls.current[k]?.getBoundingClientRect();
                          return r ? r.top + r.height / 2 : k * 56;
                        });
                        const next = { from: i, to: i, startY: e.clientY, dy: 0, mids };
                        rowDragRef.current = next;
                        setRowDrag(next);
                      }}
                      onPointerMove={(e) => {
                        const d = rowDragRef.current;
                        if (!d) return;
                        const to = closestRow(e.clientY, d.mids);
                        const next = { ...d, to, dy: e.clientY - d.startY };
                        rowDragRef.current = next;
                        setRowDrag(next);
                      }}
                      onPointerUp={(e) => {
                        const d = rowDragRef.current;
                        if (!d) return;
                        rowDragRef.current = null;
                        setRowDrag(null);
                        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
                          e.currentTarget.releasePointerCapture(e.pointerId);
                        }
                        if (!locked && d.from !== d.to) void moveTo(d.from, d.to);
                      }}
                      onPointerCancel={() => {
                        rowDragRef.current = null;
                        setRowDrag(null);
                      }}
                      className="flex shrink-0 touch-none items-center justify-center rounded px-0.5 py-2 text-zinc-500 hover:text-foreground disabled:opacity-40 cursor-grab active:cursor-grabbing disabled:cursor-default"
                    >
                      <GripVertical className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      data-pick=""
                      aria-current={selected || undefined}
                      onClick={() => setPickId(item.id)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    >
                      <span className="relative block h-11 w-8 shrink-0 overflow-hidden rounded bg-black">
                        {item.versionId && (
                          <img
                            src={thumbOf(item.versionId, byVersion)}
                            alt=""
                            draggable={false}
                            loading="lazy"
                            onError={(e) => (e.currentTarget.style.visibility = "hidden")}
                            className="h-full w-full object-cover"
                          />
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm">{name}</span>
                        <span className="block truncate text-xs text-zinc-500">
                          {card ? `v${card.versionN}${card.durationS ? ` · ${clock(card.durationS)}` : ""}` : "Not in the Media Library"}
                          {activeDescribeTargets.includes(item.id)
                            ? " · Writing description…"
                            : ownDescriptionOf(item)
                              ? " · Description"
                              : ""}
                          {item.postings.length > 0 ? " · Posted" : ""}
                        </span>
                      </span>
                    </button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={item.winner ? `${name} is the winner` : `Make ${name} the winner`}
                      title={item.winner ? "Winner" : "Make winner"}
                      aria-pressed={item.winner}
                      disabled={locked}
                      onClick={() => void run([itemCall(item, { winner: !item.winner })])}
                    >
                      <Star className={cn("h-4 w-4", item.winner ? "fill-amber-400 text-amber-400" : "text-zinc-600")} />
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button size="sm" variant="ghost" aria-label={`${name} menu`} disabled={locked}>
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem disabled={i === 0} onSelect={() => void moveTo(i, i - 1)}>
                          <ArrowUp className="h-4 w-4" /> Move up
                        </DropdownMenuItem>
                        <DropdownMenuItem disabled={i === piece.items.length - 1} onSelect={() => void moveTo(i, i + 1)}>
                          <ArrowDown className="h-4 w-4" /> Move down
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => {
                            setSwapFor(item);
                            swapFile.current?.click();
                          }}
                        >
                          <Replace className="h-4 w-4" /> Replace file
                        </DropdownMenuItem>
                        {item.versionId && (
                          <DropdownMenuItem onSelect={() => setSharing({ kind: "version", id: item.versionId!, title: name })}>
                            <Share2 className="h-4 w-4" /> Share version
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem onSelect={() => void split(item)}>
                          <Scissors className="h-4 w-4" /> Make its own piece
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onSelect={() => void run([() => removePieceItem(libraryId, piece.id, item.id)])}>
                          <X className="h-4 w-4" /> Remove from piece
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </li>
                );
              })}
            </ol>
          )}

          {pick && (() => {
            // a carousel is one post: one description (the linked piece's main one, else the first slide's) on every slide
            const carousel = kind === "carousel";
            const descItem = carousel ? piece.items[0]! : pick;
            const ownDesc = carousel ? linked?.description?.trim() || ownDescriptionOf(descItem) : ownDescriptionOf(pick);
            const effDesc = carousel ? ownDesc : effectiveDescriptionOf(pick);
            // offered until this version has its Instagram link
            const hinting = !locked && !pick.postings.some((p) => p.platform === "instagram" && p.url);
            const inherited = !ownDesc && !!linked?.description?.trim();
            const allHaveOwn = many && piece.items.every((it) => !!ownDescriptionOf(it));
            const writingPick = describeRunning && (activeDescribeTargets.length === 0 || activeDescribeTargets.includes(descItem.id));
            const progressText =
              describeJob?.status === "running" && describeJob.targets.length > 1
                ? `Writing ${Math.min(describeJob.completed.length + 1, describeJob.targets.length)}/${describeJob.targets.length}…`
                : "Writing…";
            return (
              <section aria-label="Post" key={pick.id} className="flex flex-col gap-4">
                {many && !carousel && (
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-zinc-500">Version name</span>
                    <SavedText
                      value={pick.label ?? ""}
                      label={`Version ${selIndex + 1} name`}
                      placeholder={(pick.versionId && byVersion.get(pick.versionId)?.title) || "Version name"}
                      disabled={locked}
                      onSave={(text) => void run([itemCall(pick, { label: text.trim() || null })])}
                    />
                  </label>
                )}
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-zinc-500">Post description</span>
                    {inherited && <span className="text-[11px] text-zinc-400">· Main description</span>}
                    <div className="ml-auto flex flex-wrap items-center gap-1.5">
                      {effDesc.trim() && (
                        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => void copyDescription(effDesc)}>
                          {copiedDesc ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                          {copiedDesc ? "Copied" : "Copy"}
                        </Button>
                      )}
                      {!readOnly && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs"
                            disabled={locked || describeRunning}
                            onClick={() => void requestDescribe({ versionKey: descItem.id, rewrite: !!ownDesc })}
                          >
                            {writingPick ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PenLine className="h-3.5 w-3.5" />}
                            {writingPick ? progressText : ownDesc ? "Rewrite" : "Write description"}
                          </Button>
                          {many && !carousel && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2.5 text-xs"
                              disabled={locked || describeRunning}
                              onClick={() => void requestDescribe({ all: true, rewrite: allHaveOwn })}
                            >
                              {describeRunning && activeDescribeTargets.length > 1 ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                              {describeRunning && activeDescribeTargets.length > 1 ? progressText : allHaveOwn ? "Rewrite all" : "Write all"}
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                  <SavedText
                    multiline
                    value={effDesc}
                    label={carousel ? "Post description" : `Post description for version ${selIndex + 1}`}
                    disabled={locked}
                    onSave={(text) => void run([itemCall(descItem, { postDescription: text.trim() })])}
                  />
                </div>
              <Card
                icon={Send}
                title="Posts"
                status={pick.postings.length ? `Posted on ${[...new Set(pick.postings.map((p) => platformLabel(p.platform)))].join(", ")}` : "Not posted"}
                actions={
                  !posting && (
                    <>
                      {!posted && (
                        <Button size="sm" variant="outline" disabled={locked} onClick={() => void run([() => addPostingUndoable(libraryId, piece.id, pick.id, { platform: PLATFORMS[0].id }, "marked as posted", onPiece, (e) => setError(message(e)))])}>
                          <CircleCheck className="h-4 w-4" /> Mark as posted
                        </Button>
                      )}
                      <Button size="sm" variant="outline" disabled={locked} onClick={() => setPosting(true)}>
                        <Link2 className="h-4 w-4" /> Add link
                      </Button>
                    </>
                  )
                }
              >
                {(pick.postings.length > 0 || posting || hinting) && (
                  <>
                    {pick.postings.map((p) => (
                      <div key={p.id} className="flex items-center gap-2 text-sm">
                        <span className="shrink-0">{platformLabel(p.platform)}</span>
                        {p.url ? (
                          <a href={p.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-zinc-400 hover:text-zinc-200 hover:underline">
                            {p.url.replace(/^https?:\/\/(www\.)?/, "")}
                          </a>
                        ) : (
                          <span className="flex-1 text-zinc-500">No link yet</span>
                        )}
                        <span className="shrink-0 text-xs text-zinc-500">{new Date(p.postedAt).toLocaleDateString()}</span>
                        <button
                          type="button"
                          aria-label={`Remove posting on ${platformLabel(p.platform)}`}
                          disabled={locked}
                          onClick={() => void run([() => removePosting(libraryId, piece.id, pick.id, p.id)])}
                          className="shrink-0 rounded p-1 text-zinc-500 hover:text-zinc-200"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                    {posting && (
                      <PostingForm
                        onCancel={() => setPosting(false)}
                        onAdd={(input) => {
                          setPosting(false);
                          void run([() => addPosting(libraryId, piece.id, pick.id, input)]);
                        }}
                      />
                    )}
                    {hinting && (
                      <PostHints
                        libraryId={libraryId}
                        pieceId={piece.id}
                        text={effDesc}
                        disabled={locked}
                        onLink={(url) => void run([() => addPosting(libraryId, piece.id, pick.id, { platform: "instagram", url })])}
                      />
                    )}
                  </>
                )}
              </Card>
            </section>
            );
          })()}

          <WorkshopLink piece={piece} disabled={locked} onOpenSession={onOpenSession} onLinked={onReload} linked={linked} />
        </div>
      </div>
      {fileOver && (
        <div className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-xl border-2 border-dashed border-violet-500 bg-background/85 backdrop-blur-xs">
          <div className="flex flex-col items-center gap-1.5 text-center">
            <UploadCloud className="h-7 w-7 text-violet-500" />
            <p className="text-sm font-semibold">Drop to upload {noun}s</p>
            <p className="text-xs text-zinc-500">Files will be added in name order</p>
          </div>
        </div>
      )}
      {sharing && (
        <ClipShare
          libraryId={libraryId}
          assetId=""
          versionId=""
          target={{ kind: sharing.kind, id: sharing.id }}
          href={`/finals/${piece.id}`}
          title={sharing.title}
          open
          onOpenChange={(o) => !o && setSharing(null)}
        />
      )}
    </div>
  );
}

/** One slide of a carousel, from this computer when the Mac app has its file here, else from the server. */
function Slide({ libraryId, item, label, video, active }: { libraryId: string; item: PieceItem; label: string; video: boolean; active: boolean }) {
  const v = item.versionId;
  const play = usePlayFrom(`/api/library/media/${v}/play`, v && (!video || active) ? () => localOf(libraryId, v) : undefined);
  const vid = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = vid.current;
    return () => {
      if (el) releaseVideo(el);
    };
  }, [active, v]);
  return (
    <div aria-label={label} className="flex h-full w-full shrink-0 snap-center items-center justify-center">
      {v && video ? (
        active && play.src ? (
          <video ref={vid} src={play.src} onError={play.onError} controls playsInline preload="metadata" className="h-full w-full object-contain" />
        ) : (
          <img src={`/api/library/media/${v}/thumb`} alt="" draggable={false} loading="lazy" className="h-full w-full object-contain" />
        )
      ) : v && play.src ? (
        <img src={play.src} onError={play.onError} alt="" draggable={false} loading="lazy" className="h-full w-full object-contain" />
      ) : (
        <ImageOff className="h-8 w-8 text-zinc-800" />
      )}
    </div>
  );
}

/**
 * A carousel as it is posted: one slide at a time, swiped or stepped with the arrows, its place in the count and the
 * dots. `at` is the slide picked in the list; scrolling the strip picks the slide it stops on.
 */
export function Carousel({ libraryId, items, video, at, onAt }: { libraryId: string; items: PieceItem[]; video: (item: PieceItem) => boolean; at: number; onAt: (i: number) => void }) {
  const strip = useRef<HTMLDivElement>(null);
  // the slide a step or a pick scrolls to: the slides passed on the way there are not picks
  const going = useRef<number | null>(null);
  useEffect(() => {
    const el = strip.current;
    if (!el || !el.clientWidth || Math.round(el.scrollLeft / el.clientWidth) === at) return;
    going.current = at;
    el.scrollTo({ left: at * el.clientWidth, behavior: "smooth" });
  }, [at]);
  const go = (i: number) => onAt(Math.max(0, Math.min(items.length - 1, i)));
  const arrow = "absolute top-1/2 -translate-y-1/2 rounded-full bg-black/60 p-1.5 text-white hover:bg-black/80";
  return (
    <div className="relative">
      <div
        ref={strip}
        tabIndex={0}
        aria-label="Slides"
        // a swipe or a wheel by hand takes over from a step still on its way
        onPointerDown={() => (going.current = null)}
        onWheel={() => (going.current = null)}
        onScroll={(e) => {
          const el = e.currentTarget;
          const i = Math.round(el.scrollLeft / el.clientWidth);
          if (going.current !== null) {
            if (i === going.current && Math.abs(el.scrollLeft - i * el.clientWidth) < 2) going.current = null;
            return;
          }
          if (i !== at) onAt(i);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            go(at + (e.key === "ArrowLeft" ? -1 : 1));
          }
        }}
        className="flex aspect-[4/5] w-full snap-x snap-mandatory overflow-x-auto rounded-lg bg-black outline-none [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {items.map((item, i) => (
          <Slide key={item.id} libraryId={libraryId} item={item} label={`Slide ${i + 1}`} video={video(item)} active={i === at} />
        ))}
      </div>
      {items.length > 1 && (
        <>
          <span className="absolute right-2 top-2 rounded-full bg-black/60 px-2 py-0.5 text-xs tabular-nums text-white">
            {at + 1} / {items.length}
          </span>
          {at > 0 && (
            <button type="button" data-pick="" aria-label="Previous slide" onClick={() => go(at - 1)} className={cn(arrow, "left-2")}>
              <ChevronLeft className="h-4 w-4" />
            </button>
          )}
          {at < items.length - 1 && (
            <button type="button" data-pick="" aria-label="Next slide" onClick={() => go(at + 1)} className={cn(arrow, "right-2")}>
              <ChevronRight className="h-4 w-4" />
            </button>
          )}
          <div className="mt-2 flex justify-center gap-1.5">
            {items.map((item, i) => (
              <button
                key={item.id}
                type="button"
                aria-label={`Slide ${i + 1}`}
                data-pick=""
                aria-current={i === at || undefined}
                onClick={() => go(i)}
                className={cn("h-1.5 w-1.5 rounded-full", i === at ? "bg-violet-500" : "bg-zinc-600 hover:bg-zinc-400")}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** Link this piece to a Workshop session (its versions then get a post description each there), or start a session from it. */
function WorkshopLink({
  piece,
  disabled,
  onOpenSession,
  onLinked,
  linked,
}: {
  piece: Piece;
  disabled: boolean;
  onOpenSession: (path: string) => void;
  /** A link was made: the page reads the piece's link again, so the row offers Open project. */
  onLinked: () => void;
  linked?: WorkshopFinal;
}) {
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  const [pick, setPick] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);

  // Only fetch Workshop sessions when the user actually opens the link picker.
  useEffect(() => {
    if (!choosing || linked || sessions !== null) return;
    let live = true;
    listSessions().then(
      (all) => live && setSessions(all),
      (e) => live && setError(message(e)),
    );
    return () => {
      live = false;
    };
  }, [choosing, linked, sessions]);

  const link = async (sessionId: string) => {
    setError(null);
    setNote(null);
    try {
      await linkPieceToSession(sessionId, piece.id);
      setNote("Linked");
      onLinked();
    } catch (e) {
      setError(message(e));
    }
  };

  const startNew = async () => {
    setError(null);
    try {
      const made = await createSession({ title: piece.label });
      await linkPieceToSession(made.id, piece.id);
      onOpenSession(sessionPath(made.id));
    } catch (e) {
      setError(message(e));
    }
  };

  return (
    <Card
      icon={NotebookPen}
      title="Content Workshop"
      status={linked ? (linked.status === "toPost" ? "Ready to post" : "Linked") : (note ?? "Not linked")}
      actions={
        linked ? (
          <Button asChild size="sm" variant="outline">
            <Link to={sessionPath(linked.sessionId)}>Open project</Link>
          </Button>
        ) : (
          !choosing && (
            <>
              <Button size="sm" variant="outline" disabled={disabled} onClick={() => setChoosing(true)}>
                <Link2 className="h-4 w-4" /> Link project
              </Button>
              <Button size="sm" variant="ghost" disabled={disabled} onClick={() => void startNew()}>
                <Plus className="h-4 w-4" /> New project
              </Button>
            </>
          )
        )
      }
    >
      {(choosing && !linked) || error ? (
        <>
          {choosing && !linked && (
            <form
              className="flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (pick) void link(pick).then(() => setChoosing(false));
              }}
            >
              <select
                aria-label="Project to link"
                autoFocus
                required
                value={pick}
                disabled={disabled || !sessions?.length}
                onChange={(e) => setPick(e.target.value)}
                className="min-w-0 flex-1 basis-48 rounded-md border border-zinc-500/30 bg-transparent px-2 py-1 text-sm"
              >
                <option value="">{sessions ? (sessions.length ? "Choose a project" : "No projects") : "Loading projects"}</option>
                {(sessions ?? []).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </select>
              <Button type="submit" size="sm" variant="outline" disabled={disabled}>
                Link
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setChoosing(false)}>
                Cancel
              </Button>
            </form>
          )}
          {error && <p className="text-sm text-red-500">{error}</p>}
        </>
      ) : null}
    </Card>
  );
}

type PieceView = {
  found: { library: LibrarySummary; piece: Piece } | null;
  cards: AssetCard[];
  workshop: Record<string, WorkshopFinal>;
};

/** The piece in the first library that has it, its versions' cards, and its Workshop link. */
async function loadPieceView(pieceId: string): Promise<PieceView> {
  // the Workshop session this piece is linked to (owner only; an empty answer when it is not)
  const workshop = getWorkshopFinals().catch((): Record<string, WorkshopFinal> => ({}));
  const all = await listLibraries();
  // a library the account cannot see the piece in answers 404: that library is skipped
  const hits = await Promise.all(all.map((library) => getPiece(library.id, pieceId).then((piece) => ({ library, piece }), () => null)));
  const found = hits.find((h): h is { library: LibrarySummary; piece: Piece } => h !== null) ?? null;
  if (!found) return { found, cards: [], workshop: await workshop };
  // the cards come with it: the versions would otherwise read "Not in the Media Library" until they arrive
  const cards = await cardsOfVersions(found.library.id, pieceVersions([found.piece]));
  return { found, cards, workshop: await workshop };
}

/**
 * /finals/:pieceId: the piece in a window over the Finals list (App.tsx draws both on one route, so the list keeps its
 * search, filter and scroll), in whichever library the account can read (the first that answers, with its Finals or not).
 * A piece's cards are its own versions' (thumbnails, kind). Reads again when the library changes (a merge or a trash
 * elsewhere, a version added from Review). On /finals itself it draws nothing.
 */
export default function FinalsPiecePage() {
  const { pieceId = "" } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const me = useMe();
  const [closing, setClosing] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  // Reset local close state once route navigation completes or switches to another piece.
  useEffect(() => {
    setClosing(false);
  }, [pieceId]);
  // the saved copy paints at once; the change stream's library topic reads it again (lib/local-cache)
  const view = useCachedLoad<PieceView>(pieceId ? `/api/library/finals-piece/${pieceId}` : null, () => loadPieceView(pieceId));
  const found = view.data ? view.data.found : undefined;
  const libraryId = found?.library.id;
  const loadOthers = useCallback(async () => {
    if (!libraryId) return [];
    const cs = await listCollections(libraryId);
    const finals = cs.find(isFinals);
    if (!finals) return [];
    return (await listPieces(libraryId, finals.id)).filter((p) => p.id !== pieceId);
  }, [libraryId, pieceId]);

  // opened from the list: back in history (no second /finals entry); opened by a link: to the list
  const fromList = !!(location.state as { fromList?: boolean } | null)?.fromList;
  const close = useCallback(() => {
    if (closing) return;
    for (const v of contentRef.current?.querySelectorAll("video") ?? []) releaseVideo(v);
    setClosing(true);
    if (fromList) navigate(-1);
    else navigate("/finals", { replace: true });
  }, [closing, fromList, navigate]);

  const active = !!pieceId && !closing;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Do not close the piece window if a nested dropdown menu, alert dialog (e.g. Move to trash), or nested modal (e.g. Share) is open above it.
      if (document.querySelector('[role="menu"], [role="alertdialog"]') || document.querySelectorAll('[data-slot="dialog-content"]').length > 1) return;
      e.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, close]);

  if (!active) return null;
  const cards = view.data?.cards ?? [];
  const workshop = view.data?.workshop ?? {};
  const error = view.data ? null : view.error || null;
  const reload = () => void view.refresh().catch(() => {});
  const setFound = (next: { library: LibrarySummary; piece: Piece }) => view.set((v) => v && { ...v, found: next });
  const library = found?.library ?? null;
  const piece = found?.piece;

  // Lightweight fixed portal instead of Radix Dialog: avoids aria-hidden (hideOthers) and RemoveScroll stylesheet
  // toggles on #root/body, which caused multi-second WebKit layout/a11y stalls when closing over 100+ Finals cards.
  const modal = (
    <div className="fixed inset-0 z-50 flex items-center justify-center sm:p-4">
      <div className="fixed inset-0 bg-black/50" onPointerDown={backdropClose(close)} />
      <div
        ref={contentRef}
        role="dialog"
        aria-modal="true"
        aria-label={piece?.label ?? "Piece"}
        data-slot="dialog-content"
        className="relative z-10 flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-lg border bg-background shadow-lg max-sm:h-dvh max-sm:max-h-dvh max-sm:max-w-none max-sm:rounded-none max-sm:border-0 sm:max-w-5xl"
      >
        <button
          type="button"
          onClick={close}
          aria-label="Close"
          className="absolute top-3.5 right-3.5 z-10 rounded-xs p-1 opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" />
        </button>
        {error && <p className="p-5 text-sm text-red-500">{error}</p>}
        {found === undefined && !error && <div aria-hidden="true" className="h-[520px]" />}
        {found === null && <p className="py-16 text-center text-sm text-zinc-500">Piece not found</p>}
        {library && piece && (
          <PieceEditor
            onDesign={canUse(me, "design") ? (design) => navigate(`/design/${design}`) : undefined}
            key={piece.id}
            libraryId={library.id}
            piece={piece}
            cards={cards}
            loadOthers={loadOthers}
            readOnly={!canChange(me, "media") || !!library.readOnly || !piece.writable}
            onPiece={(next) => setFound({ library, piece: { ...next, writable: piece.writable } })}
            onGone={close}
            onReload={reload}
            onOpen={(id) => navigate(`/finals/${id}`, { replace: true, state: location.state })}
            onOpenSession={(path) => navigate(path)}
            linked={workshop[pieceId]}
          />
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}
