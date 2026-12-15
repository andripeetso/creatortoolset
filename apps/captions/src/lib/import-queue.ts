import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";
import { kindOf } from "@contracts/library";
import { setDropPreview } from "@/lib/drop-thumbs";
import { audioOf, changeFolderItems, checkUpload, getEstimate, uploadFile } from "@/lib/library";
import { quickPrint, thumbOf } from "@/lib/onMac";
import { importCancel, importCopy, importProgress, NOT_A_COPY_FOLDER, trackImportCopy } from "@/lib/thisMac";
import { alreadyThere, type Upload } from "@/pages/library/Uploads";
import { importGates, volumeOf } from "@/pages/library/import-pool";

/**
 * The Media Library's imports, for the whole app (11-19: they lived in the Library page, so leaving it lost the cards and
 * the line while the files kept going). A drop's files go in side by side, each stage bounded (pages/library/import-pool.ts);
 * the Library page draws their cards and the line from here, and coming back shows them as they are; the top bar says an
 * import is going anywhere else (components/ImportIndicator.tsx). Nothing here is kept over a reload of the window.
 */

export interface QueueItem extends Upload {
  libraryId: string;
  workspace?: string;
  /** indexed where it is on this Mac (the Mac app, a server elsewhere, uploading off), never uploaded */
  mac: boolean;
  /** photo in a remote proxies-only library: index on Mac when its path is known, else upload as person */
  macImage?: true;
  /** the library has Blur faces on (lib/onMac.ts indexOnMac) */
  blur?: boolean;
  /** Blur faces unticked for this import: the file's blur answer is no (contracts Blur) */
  asFilmed?: boolean;
  /** Upload to server unticked: indexed where it is, nothing of it ever sent */
  upload?: "no";
  /** Blur faces ticked for this import where the library doesn't blur: the file's blur answer is yes */
  askBlur?: boolean;
  /** the add's proxy answer (the add sheet): yes Generate proxies, no Skip processing */
  proxy?: "yes" | "no";
}

/** Still to go or on its way. */
export const going = (u: Upload) => u.status === "waiting" || u.status === "checking" || u.status === "copying" || u.status === "uploading";

export const canCancelImport = (u: Upload) => going(u) && !u.finishing;

interface Queue {
  items: QueueItem[];
  /** when the current batch began (nothing was going before it): the pace of the line */
  startedAt: number;
  /** Measure the batch's pace when the queue advances, independently of page renders. */
  updatedAt: number;
  /** the batch's estimate in dollars; null when none was asked (Effort Off) or it hasn't answered */
  usd: number | null;
}

const empty: Queue = { items: [], startedAt: 0, updatedAt: 0, usd: null };
export const useImportQueue = create<Queue>(() => empty);

const gates = importGates();
const controllers = new Map<number, AbortController>();
const cancelled = new Set<number>();
let lastKey = 0;
let lastCopy = 0;
const landed = new Set<(libraryId: string, folderId?: string) => void>();

/** A file went in: the page showing that library reads its clips (and the folder's count) again. */
export function onImported(fn: (libraryId: string, folderId?: string) => void): () => void {
  landed.add(fn);
  return () => void landed.delete(fn);
}

/** Keep showing results during a long batch and flush the last change even without a live connection.
 * Use the current folder and filters when the timer fires. */
export function useImportRefresh(libraryId: string | undefined, refresh: () => void) {
  const update = useEffectEvent(refresh);
  useEffect(() => {
    if (!libraryId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      clearTimeout(timer);
      timer = undefined;
      update();
    };
    const off = onImported((lib) => {
      if (lib !== libraryId) return;
      if (useImportQueue.getState().items.some((u) => u.libraryId === lib && going(u))) timer ??= setTimeout(run, 750);
      else run();
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, [libraryId]);
}

const patch = (key: number, change: Partial<QueueItem>) => {
  let versionId: string | undefined;
  let thumb: string | undefined;
  let aspect: number | undefined;
  useImportQueue.setState((s) => ({
    updatedAt: Date.now(),
    items: s.items.map((u) => {
      if (u.key !== key) return u;
      const next = { ...u, ...change };
      if (!going(next)) delete next.finishing;
      if (
        next.versionId &&
        (change.versionId !== undefined || change.thumb !== undefined || change.aspect !== undefined) &&
        (next.thumb || next.aspect !== undefined)
      ) {
        versionId = next.versionId;
        thumb = next.thumb;
        aspect = next.aspect;
      }
      return next;
    }),
  }));
  if (versionId) setDropPreview(versionId, { thumb, aspect });
};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface AddOptions {
  libraryId: string;
  workspace?: string;
  /** The plain folder or roll open when the files were dropped. */
  folderId?: string;
  /** added where they are on this computer (the drop's paths, or the Mac app on its own server) */
  here?: boolean;
  paths?: Map<File, string>;
  /** copied here first (the library's Source media on this Mac) */
  copies?: Map<File, string>;
  mac: boolean;
  /** index photos on this Mac when their path is known (a remote proxies-only library refuses computer image uploads) */
  macImages?: boolean;
  blur?: boolean;
  /** Blur faces unticked for this import (owner or admin only, LibrarySummary.mayKeepAsFilmed) */
  asFilmed?: boolean;
  /** Upload to server unticked: kept on this computer, nothing of it sent (ImportChoices importOptions) */
  upload?: "no";
  /** Blur faces ticked for this import where the library doesn't blur */
  askBlur?: boolean;
  /** the add's proxy answer: yes Generate proxies, no Skip processing */
  proxy?: "yes" | "no";
  /** ask what the batch costs (false at Effort Off: no cost is shown) */
  cost: boolean;
}

/** Starts every file at once; each waits only where its stage is full, and has its card at once. */
export function addImports(files: File[], o: AddOptions): number[] {
  const added: QueueItem[] = files.map((file) => ({
    key: ++lastKey,
    libraryId: o.libraryId,
    workspace: o.workspace,
    mac: o.mac,
    ...(!o.mac && o.macImages && kindOf(file.name) === "image" ? { macImage: true as const } : {}),
    ...(o.blur ? { blur: true } : {}),
    ...(o.asFilmed ? { asFilmed: true } : {}),
    ...(o.upload ? { upload: o.upload } : {}),
    ...(o.askBlur ? { askBlur: true } : {}),
    ...(o.proxy ? { proxy: o.proxy } : {}),
    file,
    sent: 0,
    folderId: o.folderId,
    status: "waiting" as const,
    inPlace: o.paths ? o.paths.has(file) : !!o.here,
    path: o.paths?.get(file),
    copyTo: o.copies?.get(file),
  }));
  useImportQueue.setState((s) => {
    // a new batch (nothing going): the count, the pace and the cost start again
    const fresh = !s.items.some(going);
    const now = Date.now();
    return { items: [...s.items.filter((u) => going(u) || u.status === "failed"), ...added], updatedAt: now, ...(fresh ? { startedAt: now, usd: null } : {}) };
  });
  if (o.cost)
    void getEstimate(o.libraryId, { clips: files.length, bytes: files.reduce((n, f) => n + f.size, 0), ...audioOf(files) }).then(
      (e) => useImportQueue.setState((s) => ({ usd: (s.usd ?? 0) + e.steps.reduce((n, x) => n + x.usd, 0) })),
      () => {},
    );
  for (const u of added) void send(u);
  void pictures(added);
  return added.map((u) => u.key);
}

const THUMB_CONCURRENCY = 3;

/** Decode each preview once, a few at a time. Indexing in place supplies its own picture. */
async function pictures(items: readonly QueueItem[]): Promise<void> {
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const u = items[i++]!;
      const now = useImportQueue.getState().items.find((x) => x.key === u.key);
      if (!now || now.status === "cancelled" || now.status === "duplicate" || now.thumb || (now.status === "uploading" && now.inPlace)) continue;
      const preview = await thumbOf(u.file, now.path ?? u.path);
      if (preview && !cancelled.has(u.key)) patch(u.key, preview);
    }
  };
  await Promise.all(Array.from({ length: Math.min(THUMB_CONCURRENCY, items.length) }, worker));
}

/** Retry: sends a failed or cancelled file again. */
export function retryImport(key: number): void {
  const u = useImportQueue.getState().items.find((x) => x.key === key);
  if (u) void send(u, true);
}

/** Recheck even for a click on an older render. A file already being saved must still report its result. */
export function cancelImports(keys: number[]): void {
  const wanted = new Set(keys);
  const stop = useImportQueue.getState().items.filter((u) => wanted.has(u.key) && canCancelImport(u));
  if (!stop.length) return;
  for (const { key } of stop) {
    cancelled.add(key);
    controllers.get(key)?.abort();
  }
  useImportQueue.setState((s) => ({ items: s.items.map((u) => (wanted.has(u.key) && canCancelImport(u) ? { ...u, status: "cancelled", error: undefined } : u)) }));
}

/** Dismiss: removes finished/failed items from the queue (e.g. a completed duplicate notice or failed card). */
export function dismissImports(keys: number[]): void {
  if (!keys.length) return;
  const drop = new Set(keys);
  useImportQueue.setState((s) => ({ items: s.items.filter((u) => !drop.has(u.key)) }));
}

async function send(u: QueueItem, retry = false): Promise<void> {
  if (cancelled.has(u.key) && !retry) return;
  // on its way already (Retry pressed twice)
  if (controllers.get(u.key)?.signal.aborted === false) return;
  const ctl = new AbortController();
  controllers.set(u.key, ctl);
  // a cancelled run still finishing never writes over the Retry that came after it
  const mine = () => controllers.get(u.key) === ctl;
  const lib = u.libraryId;
  const onFinishing = (finishing: boolean) => {
    if (mine() && !ctl.signal.aborted) patch(u.key, { finishing });
  };
  try {
    // The picker was resolved once before asking where to put these files. A later pick can change its answer.
    let here = u.path;
    // a file in the library already never goes, nor is taken in where it is (a failed check: the server checks too).
    // Indexed on the Mac it is matched by its first and last MiB, so no gigabytes are hashed here
    const dup = u.mac || (u.macImage && here)
      ? u.copyTo
        ? await gates.server(async () => (await checkUpload(lib, u.file.size, `mac:${await quickPrint(u.file)}`, undefined, u.workspace).catch(() => null))?.duplicateOf ?? null)
        : null
      : await gates.server(() => alreadyThere(lib, u.file, () => ctl.signal.aborted || patch(u.key, { status: "checking", error: undefined })).catch(() => null));
    ctl.signal.throwIfAborted();
    if (dup) {
      if (u.folderId) {
        const added = await gates.server(() => {
          ctl.signal.throwIfAborted();
          patch(u.key, { status: "uploading", finishing: true });
          return changeFolderItems(lib, u.folderId!, [dup], true, u.workspace).then(
            (x) => x.added ?? 0,
            (e) => {
              const code = (e as { code?: string }).code;
              if (code === "not_found" || code === "conflict") return 0;
              throw e;
            },
          );
        });
        ctl.signal.throwIfAborted();
        if (added > 0) {
          patch(u.key, { status: "added", sent: u.file.size, error: undefined, assetId: dup });
          for (const fn of landed) fn(lib, u.folderId);
          return;
        }
      }
      return patch(u.key, { status: "duplicate", sent: u.file.size, error: undefined, assetId: dup });
    }
    // copied into the library's folder on this Mac first (the Mac app does it), then taken in from there
    if (u.copyTo && here) {
      const from = here;
      here = await gates.copy(volumeOf(u.copyTo), () => (ctl.signal.throwIfAborted(), copyFirst(u, from, ctl.signal, mine)));
      patch(u.key, { path: here, copyTo: undefined });
    }
    const at = here;
    const r = await gates.index(() => {
      ctl.signal.throwIfAborted();
      patch(u.key, { status: "uploading", sent: 0, error: undefined });
      return uploadFile(
        lib,
        u.file,
        (sent, inPlace, thumb) => {
          if (ctl.signal.aborted || !mine()) return;
          patch(u.key, { sent, inPlace, ...(thumb ? { thumb } : {}) });
        },
        u.folderId,
        at ?? null,
        { signal: ctl.signal, workspace: u.workspace, onFinishing, onMac: u.mac, macImage: u.macImage, blur: u.blur, asFilmed: u.asFilmed, askBlur: u.askBlur, proxy: u.proxy, upload: u.upload },
      );
    });
    ctl.signal.throwIfAborted();
    patch(
      u.key,
      r.filed && r.duplicateOf
        ? { status: "added", sent: u.file.size, assetId: r.duplicateOf }
        : r.duplicateOf || r.duplicate
          ? { status: "duplicate", sent: u.file.size, assetId: r.duplicateOf ?? undefined }
          : { status: "added", sent: u.file.size, assetId: r.assetId, versionId: r.versionId },
    );
    for (const fn of landed) fn(lib, u.folderId);
  } catch (e) {
    if (ctl.signal.aborted) {
      if (mine()) patch(u.key, { status: "cancelled", error: undefined });
    } else if (mine()) {
      patch(u.key, { status: "failed", error: message(e), final: ["too_large", "not_uploaded", "in_trash"].includes((e as { code?: string }).code ?? "") });
    }
  } finally {
    if (mine()) controllers.delete(u.key);
  }
}

/** One file's copy, its bytes counted on its card; Cancel stops it and the Mac removes the part written. */
async function copyFirst(u: QueueItem, from: string, signal: AbortSignal, mine: () => boolean): Promise<string> {
  const id = `copy-${u.key}-${Date.now()}-${++lastCopy}`;
  patch(u.key, { status: "copying", sent: 0, error: undefined });
  const stop = trackImportCopy(
    id,
    u.file.size,
    signal,
    (sent) => {
      if (mine()) patch(u.key, { sent });
    },
    importProgress,
    importCancel,
  );
  try {
    const r = await importCopy(id, [{ from, to: u.copyTo! }], u.workspace);
    signal.throwIfAborted();
    // Never report a successful copy by indexing a camera card instead.
    if (!r.copied[0] && r.failed[0]?.error === NOT_A_COPY_FOLDER) throw new Error("Could not copy into this folder. Check Source media in Settings → Folders.");
    if (!r.copied[0]) throw new Error(r.failed[0]?.error ?? "Could not copy the file");
    stop(u.file.size);
    return r.copied[0].to;
  } finally {
    stop();
  }
}

/** For tests: an empty queue. */
export function resetImportQueue(): void {
  for (const c of controllers.values()) c.abort();
  controllers.clear();
  cancelled.clear();
  useImportQueue.setState(empty);
}
