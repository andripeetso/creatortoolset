import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Loader2, UploadCloud } from "lucide-react";
import { hostsOriginals, hostsProxies } from "@contracts/library";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { KindTile } from "@/components/workshop/KindTile";
import { linkPieceToSession, uploadFinal } from "@/lib/library";
import { addFromMac, deviceHere } from "@/lib/onMac";
import { importCancel, FILE_REFUSED, importCopy, importPrint, importProgress, importScan, macImports, macMediaUrl, pathOnMac, thisMacBridge, trackImportCopy } from "@/lib/thisMac";
import { getSessionFinals, putFinal, type SessionFinalPiece, type SessionFinals, type SessionStatus } from "@/lib/workshop";
import { cn } from "@/lib/utils";
import { sourceRowsHere } from "@/pages/library/Import";
import { underFolder } from "@contracts/storage";

type Ask = { id: string; title: string; libraryId: string; finals: SessionFinals };
const VIDEO = /\.(mp4|mov|m4v|mxf|mkv|avi|webm)$/i;
const IMAGE = /\.(jpe?g|png|heic|heif|webp)$/i;
/** The finals folder on this Mac can be read and written from this page (the Mac app's copy and scan). */
const onMac = (f: SessionFinals) => !!f.folder && macImports();

/**
 * The project's finals as the ask sees them. In the Mac app with the server elsewhere, the media in the project's folder
 * on this Mac come in first (each read where it is, sent as the Finals upload setting says), so a final put there counts.
 */
async function finalsNow(id: string): Promise<SessionFinals> {
  const f = await getSessionFinals(id, thisMacBridge() ? await deviceHere() : undefined);
  if (f.linked || f.reads || !f.libraryId || !onMac(f)) return f;
  const files = (await importScan(f.folder!).catch(() => [])).filter((x) => VIDEO.test(x.path) || IMAGE.test(x.path));
  if (!files.length) return f;
  const prints = await importPrint(files.map((x) => x.path)).catch(() => ({}) as Record<string, string>);
  for (const x of files) {
    const quick = prints[x.path];
    if (!quick) continue;
    const added = await addFromMac(f.libraryId, { url: macMediaUrl(x.path), name: x.path.split("/").pop() ?? x.path, size: x.size, quick }, x.path, f.finalsId ?? undefined, f.upload).catch(() => null);
    const asset = added?.assetId ?? added?.duplicateOf;
    // in the background: a file the Mac sends is linked once the server has read it; the next look links what this one missed
    if (asset) void putFinal(id, asset).catch(() => {});
  }
  return { ...f, linked: true };
}

/**
 * A project set to Ready to post or Published with no finals yet: the finished files are asked for, made
 * outside the app or not (owner, 2026-11-16). `ask(id, title, status)` after the status is saved; render `dialog`.
 */
export function useAskFinal(): [(id: string, title: string, status: SessionStatus | undefined) => void, ReactNode] {
  const [open, setOpen] = useState<Ask | null>(null);
  const ask = (id: string, title: string, status: SessionStatus | undefined) => {
    if (status !== "toPost" && status !== "published") return;
    finalsNow(id).then(
      (f) => !f.linked && f.libraryId && setOpen({ id, title, libraryId: f.libraryId, finals: f }),
      () => {},
    );
  };
  return [ask, open && <AddFinalDialog key={open.id} ask={open} onClose={() => setOpen(null)} />];
}

/**
 * On a project that is ready to post or published: the button to add finals (stays visible after the first upload so the
 * user can keep adding batches or upload for other piece types in the project). Moved there while open with no finals
 * yet, it asks at once. Nothing when there is no Media Library.
 */
export function AddFinalButton({
  id,
  title,
  status,
  docsKey,
}: {
  id: string;
  title: string;
  status: SessionStatus | undefined;
  /** changes when piece tabs are added, removed, or renamed, so the dialog's list of pieces stays fresh */
  docsKey?: string;
}) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [open, setOpen] = useState(false);
  const due = status === "toPost" || status === "published";
  const was = useRef(status);
  useEffect(() => {
    const arrived = due && was.current !== "toPost" && was.current !== "published";
    was.current = status;
    if (!due || open) return;
    let live = true;
    finalsNow(id).then((f) => {
      if (!live) return;
      const next = f.libraryId ? { id, title, libraryId: f.libraryId, finals: f } : null;
      setAsk(next);
      if (next && !f.linked && arrived) setOpen(true);
    }, () => {});
    return () => {
      live = false;
    };
  }, [id, title, status, due, open, docsKey]);
  if (!due || !ask || ask.id !== id) return null;
  const pieces = ask.finals.pieces ?? [];
  const singleCarousel = pieces.length === 1 ? pieces[0]!.kind === "carousel" : pieces.length === 0 && !!ask.finals.carousel;
  const label = ask.finals.linked ? "Add more finals" : singleCarousel ? "Add final slides" : "Add finals";
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="h-7 shrink-0 rounded-md border border-zinc-700 px-2 text-[11px] text-zinc-300 hover:bg-zinc-800 hover:text-zinc-50"
      >
        {label}
      </button>
      {open && <AddFinalDialog ask={ask} onClose={() => setOpen(false)} />}
    </>
  );
}

/**
 * The dropped file copied into the project's folder on this Mac (never over another file); its path there. Null when
 * the Mac can't (the file's place unknown, a folder the Mac app may not write to): the file is uploaded instead. One in
 * this workspace's own Media folders goes up from where it is, as before (the Mac app copies nothing out of a Media
 * folder). One the Mac app refuses itself (another workspace's or server's footage) throws: never uploaded instead.
 */
export async function copyIn(file: File, folder: string, signal: AbortSignal, onBytes: (n: number) => void): Promise<string | null> {
  const from = await pathOnMac(file);
  if (!from || (await sourceRowsHere()).some((r) => underFolder(from, r))) return null;
  signal.throwIfAborted(); // a Cancel during the awaits above never reaches the listener
  const id = `final-${Date.now()}`;
  const stop = trackImportCopy(id, file.size, signal, onBytes, importProgress, importCancel);
  try {
    const r = await importCopy(id, [{ from, to: `${folder}/${file.name}` }]);
    signal.throwIfAborted();
    const refused = r.failed[0]?.error;
    if (refused && FILE_REFUSED.test(refused)) throw new Error(refused);
    const to = r.copied[0]?.to ?? null;
    if (to) stop(file.size);
    return to;
  } catch (e) {
    if (signal.aborted || (e instanceof Error && FILE_REFUSED.test(e.message))) throw e;
    return null;
  } finally {
    stop();
  }
}

export const mediaKindOf = (f: File): "video" | "image" | "other" =>
  f.type.startsWith("video/") || VIDEO.test(f.name) ? "video" : f.type.startsWith("image/") || IMAGE.test(f.name) ? "image" : "other";
const isMedia = (f: File) => mediaKindOf(f) !== "other";
export const byName = new Intl.Collator(undefined, { numeric: true }).compare;

/** Whether a project upload can copy into the project's local Finals folder on this Mac without losing multi-piece targeting. */
export const canCopyFinal = (finals: SessionFinals, pieceCount: number) =>
  onMac(finals) && !(finals.reads && pieceCount > 1);

/**
 * Phase 1 for one project final file: copy into the project's folder on this Mac where possible, then send to the server.
 * Returns null when the server watches that local folder itself (nothing more to upload or link), else the uploaded assetId.
 */
export async function uploadProjectFinalFile(
  file: File,
  opts: {
    libraryId: string;
    finals: SessionFinals;
    finalsId?: string;
    canCopy: boolean;
    signal: AbortSignal;
    onStage: (stage: "copy" | "upload" | "link") => void;
    onBytes: (bytes: number) => void;
  },
): Promise<string | null> {
  const { libraryId, finals, finalsId, canCopy, signal, onStage, onBytes } = opts;
  let copied: string | null = null;
  if (canCopy) {
    onStage("copy");
    onBytes(0);
    // in the Mac app with the project's folder on this Mac: a copy goes there, and the folder is where it is read from
    copied = await copyIn(file, finals.folder!, signal, onBytes);
    signal.throwIfAborted();
    if (copied && finals.reads) return null; // the server reads the folder itself
  }
  // the copy on this Mac is extra: the server still gets the final, under Upload none too (uploadFinal)
  onBytes(0);
  onStage(copied && !hostsOriginals(finals.upload) && !hostsProxies(finals.upload) ? "link" : "upload");
  const up = await uploadFinal(libraryId, file, copied, finals.upload, finalsId, onBytes, signal);
  signal.throwIfAborted();
  const id = up.assetId ?? up.duplicateOf;
  if (!id) throw new Error("The upload did not finish");
  return id;
}

/**
 * Any number of final videos/images in natural name order (2.png before 10.mp4, v1 before v20):
 * Phase 1 uploads all valid files first so the server probes earlier files in parallel while later ones transfer;
 * Phase 2 links each uploaded asset to Finals in order. One failure doesn't stop the rest; Cancel aborts immediately.
 */
export async function sendEach(
  files: File[],
  upload: (f: File, i: number, n: number) => Promise<string | null>,
  link: (assetId: string, f: File, i: number, n: number) => Promise<void>,
  signal: AbortSignal,
): Promise<{ added: number; failed: string[] } | null> {
  const line = (f: File, why: string) => (files.length > 1 ? `${f.name}: ${why}` : why);
  const media = files.filter(isMedia).sort((a, b) => byName(a.name, b.name));
  const failed = files.filter((f) => !isMedia(f)).map((f) => line(f, "Not an image or video"));
  const uploaded: Array<{ f: File; assetId: string }> = [];
  let added = 0;

  for (const [i, f] of media.entries()) {
    if (signal.aborted) return null;
    try {
      const assetId = await upload(f, i, media.length);
      if (signal.aborted) return null;
      if (assetId === null) added++; // server reads the local Finals folder itself
      else uploaded.push({ f, assetId });
    } catch (e) {
      if (signal.aborted) return null;
      failed.push(line(f, e instanceof Error ? e.message : String(e)));
    }
  }

  for (const [i, item] of uploaded.entries()) {
    if (signal.aborted) return null;
    try {
      await link(item.assetId, item.f, i, uploaded.length);
      if (signal.aborted) return null;
      added++;
    } catch (e) {
      if (signal.aborted) return null;
      failed.push(line(item.f, e instanceof Error ? e.message : String(e)));
    }
  }

  return signal.aborted ? null : { added, failed };
}

/** Pick the default piece tab to upload for: active tab if valid, else first unlinked piece, else first piece. */
export function defaultPieceId(pieces: SessionFinalPiece[], activeDocId?: string): string | undefined {
  if (!pieces.length) return undefined;
  if (activeDocId && pieces.some((p) => p.id === activeDocId)) return activeDocId;
  return (pieces.find((p) => !p.linked) ?? pieces[0])!.id;
}

/**
 * Finals for a project. One piece: a drop uploads. Several pieces: the dropped files wait until the piece they are for
 * is picked (owner, 2026-12-15: a guessed piece sent a whole carousel to the wrong one), and finals already sent can be
 * moved to another piece.
 */
export function AddFinalDialog({ ask, onClose }: { ask: Ask; onClose: () => void }) {
  const [pieces, setPieces] = useState<SessionFinalPiece[]>(ask.finals.pieces ?? []);
  const [over, setOver] = useState(false);
  /** dropped, not sent yet: waiting for the piece they are for */
  const [staged, setStaged] = useState<File[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [sent, setSent] = useState(0);
  const [stage, setStage] = useState<"pick" | "copy" | "upload" | "finals" | "done">("pick");
  const [added, setAdded] = useState(0);
  /** the piece the last upload went to */
  const [into, setInto] = useState("");
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const stop = useRef<AbortController | null>(null);
  const [at, setAt] = useState({ i: 0, n: 1 });

  const several = pieces.length > 1;
  const carousel = pieces.length ? pieces.every((p) => p.kind === "carousel") : !!ask.finals.carousel;
  const busy = stage === "copy" || stage === "upload" || stage === "finals";
  const refresh = () => getSessionFinals(ask.id).then((f) => setPieces(f.pieces ?? []), () => {});
  // finals deleted in Finals or added from the chat or a phone since the button last looked
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => void refresh(), []);

  /** Phase 1 for one file: copy into the project's folder on this Mac where possible, then send to the server. */
  const uploadOne = async (f: File, i: number, n: number, signal: AbortSignal): Promise<string | null> => {
    const { finals } = ask;
    setAt({ i, n });
    setFile(f);
    setSent(0);
    return uploadProjectFinalFile(f, {
      libraryId: ask.libraryId,
      finals,
      finalsId: finals.finalsId ?? undefined,
      canCopy: canCopyFinal(finals, pieces.length),
      signal,
      onStage: (s) => setStage(s === "link" ? "finals" : s),
      onBytes: setSent,
    });
  };

  /** Phase 2 for one file: wait for the library probe if needed and link into the chosen Finals piece. */
  const linkOne = async (assetId: string, f: File, i: number, n: number, targetDocId: string | undefined, signal: AbortSignal) => {
    setAt({ i, n });
    setFile(f);
    setStage("finals");
    await putFinal(ask.id, assetId, { docId: targetDocId, signal });
  };

  const send = async (files: File[], target: SessionFinalPiece | undefined) => {
    if (!files.length || busy) return;
    const ctl = new AbortController();
    stop.current = ctl;
    setStaged([]);
    setStage("upload"); // busy from here: a second drop or pick starts nothing
    setError("");
    setAdded(0);
    const result = await sendEach(
      files,
      (f, i, n) => uploadOne(f, i, n, ctl.signal),
      (assetId, f, i, n) => linkOne(assetId, f, i, n, target?.id, ctl.signal),
      ctl.signal,
    );
    if (!result) return;
    setAdded(result.added);
    setInto(target?.title ?? "");
    setError(result.failed.join("\n"));
    setStage(result.added > 0 ? "done" : "pick");
    void refresh();
  };

  /** Files dropped or picked: sent at once for the project's only piece, else kept until their piece is picked. */
  const take = (files: File[]) => {
    if (!files.length || busy) return;
    setError("");
    if (several) setStaged((was) => [...was, ...files]);
    else void send(files, pieces[0]);
  };

  /** These Finals pieces to another piece of the project. No Undo notice: the row shows where they are now, and moves them back. */
  const move = async (ids: string[], to: string) => {
    setMoving(true);
    setError("");
    setInto(""); // the line above no longer names where they are
    try {
      for (const id of ids) await linkPieceToSession(ask.id, id, to);
    } catch {
      setError("Could not move finals");
    }
    await refresh();
    setMoving(false);
  };

  const close = () => {
    stop.current?.abort();
    onClose();
  };

  const pct = file?.size ? Math.min(100, Math.round((sent / file.size) * 100)) : 0;
  const waiting = staged.length > 0 && !busy;
  const held = pieces.filter((p) => p.finalsIds.length);
  const folder = ask.finals.folder;

  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogContent
        className="border-zinc-800 bg-zinc-950 text-zinc-200 sm:max-w-md"
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!busy) setOver(true);
        }}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOver(false);
          take([...e.dataTransfer.files]);
        }}
      >
        <DialogTitle>{carousel ? "Add final slides" : "Add finals"}</DialogTitle>
        <DialogDescription className="text-zinc-500">
          Files go to Finals in name order, linked to {ask.title || "this project"}.
        </DialogDescription>
        {waiting ? (
          <div className={cn("flex flex-col gap-2 rounded-xl border px-3 py-3", over ? "border-violet-500 bg-violet-950/30" : "border-zinc-800")}>
            <div className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate font-medium text-zinc-200">{staged.length === 1 ? staged[0]!.name : `${staged.length} files`}</span>
              <button type="button" onClick={() => setStaged([])} className="shrink-0 text-xs text-zinc-500 hover:text-zinc-200">
                Remove
              </button>
            </div>
            <span id="final-for" className="text-xs text-zinc-500">
              Upload to
            </span>
            <div role="group" aria-labelledby="final-for" className="flex flex-col gap-1">
              {pieces.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => void send(staged, p)}
                  className="flex items-center gap-2 rounded-lg border border-zinc-800 px-2.5 py-2 text-left text-xs text-zinc-300 hover:border-violet-500 hover:bg-violet-600/15 hover:text-zinc-100"
                >
                  <KindTile kind={p.kind} />
                  <span className="min-w-0 flex-1 truncate font-medium" title={p.title}>
                    {p.title}
                  </span>
                  {p.linked && <span className="shrink-0 text-[11px] text-emerald-400">Has finals</span>}
                </button>
              ))}
            </div>
          </div>
        ) : stage === "pick" ? (
          <button
            type="button"
            onClick={() => input.current?.click()}
            className={cn(
              "flex flex-col items-center gap-1.5 rounded-xl border border-dashed px-4 py-6 text-center text-sm hover:border-violet-500/60",
              over ? "border-violet-500 bg-violet-950/30" : "border-zinc-800",
            )}
          >
            <UploadCloud className="h-6 w-6 text-zinc-500" />
            <span className="font-medium text-zinc-200">{carousel ? "Drop all the slides here" : "Drop videos or images here"}</span>
            <span className="text-xs text-zinc-500">or click to pick</span>
          </button>
        ) : (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2.5 text-sm">
            {stage !== "done" && file && <div className="truncate">{file.name}</div>}
            <div className={cn("flex items-center gap-2 text-xs", stage === "done" ? "text-emerald-400" : "mt-1 text-zinc-400")}>
              {busy ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-400" /> : <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
              <span className="min-w-0 truncate">
                {busy && at.n > 1 && `${at.i + 1} of ${at.n} · `}
                {stage === "copy"
                  ? `Copying ${pct}%`
                  : stage === "upload"
                    ? `Uploading ${pct}%`
                    : stage === "finals"
                      ? "Adding to Finals…"
                      : `${added === 1 ? "1 file" : `${added} files`} in Finals${several && into ? ` · ${into}` : ""}`}
              </span>
            </div>
            {busy && (
              <div className="mt-2 h-1 overflow-hidden rounded bg-zinc-800">
                {stage === "finals" ? (
                  <div className="h-full w-full animate-pulse bg-violet-500/75" />
                ) : (
                  <div className={cn("h-full bg-violet-500 transition-[width]", pct === 0 && "w-1/4 animate-pulse opacity-70")} style={pct > 0 ? { width: `${pct}%` } : undefined} />
                )}
              </div>
            )}
          </div>
        )}
        {several && !busy && !waiting && held.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className="text-xs text-zinc-500">In Finals</span>
            {held.map((p) => (
              <div key={p.id} className="flex items-center gap-2 text-xs text-zinc-300">
                <KindTile kind={p.kind} />
                <span className="min-w-0 flex-1 truncate" title={p.title}>
                  {p.title}
                </span>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" size="sm" disabled={moving} className="h-7 shrink-0 border-zinc-800 bg-transparent px-2 text-xs">
                      Move finals
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="max-w-[26rem]">
                    {pieces
                      .filter((q) => q.id !== p.id)
                      .map((q) => (
                        <DropdownMenuItem key={q.id} onSelect={() => void move(p.finalsIds, q.id)}>
                          <KindTile kind={q.kind} />
                          <span className="truncate">{q.title}</span>
                        </DropdownMenuItem>
                      ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ))}
          </div>
        )}
        {/* the project's folder on this Mac, short enough for one line: the whole path is the tooltip */}
        {folder && (
          <p className="truncate text-xs text-zinc-500" title={folder}>
            Folder: {folder.split("/").filter(Boolean).slice(-2).join("/")}
          </p>
        )}
        {error && <p className="max-h-32 overflow-y-auto whitespace-pre-line text-xs text-red-400">{error}</p>}
        <div className="flex justify-end gap-2">
          {stage === "done" && !waiting && (
            <Button
              variant="outline"
              onClick={() => {
                setStage("pick");
                setError("");
                input.current?.click();
              }}
              className="border-zinc-800 bg-transparent"
            >
              Add more
            </Button>
          )}
          <Button variant="outline" onClick={close} className="border-zinc-800 bg-transparent">
            {busy || waiting ? "Cancel" : stage === "done" ? "Done" : ask.finals.linked || held.length ? "Close" : "Not now"}
          </Button>
        </div>
        <input
          ref={input}
          type="file"
          accept="image/*,.heic,video/*,.mov,.mxf,.mkv"
          multiple
          hidden
          onChange={(e) => {
            take([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
