import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { toast } from "sonner";
import type { TimelineSource } from "@contracts/editor";
import { hostsOriginals, hostsProxies, levelOf, makesProxies, uploadSent, type LibrarySummary, type WatchStatus } from "@contracts/library";
import type { NleControl, NleDrop, NleFile } from "@/components/nle/NleEditor";
import { useAuth, useMe } from "@/lib/auth";
import { clipSource } from "@/lib/editor";
import { addRefused, getAsset, getWatch, listLibraries } from "@/lib/library";
import { addImports, retryImport, useImportQueue } from "@/lib/import-queue";
import { isSupportedMediaFile, LocalClipRegistry, type LocalEntry } from "@/lib/nle/local-media";
import type { NleSource, NleTimeline } from "@/lib/nle/model";
import { pathOnMac, thisMacBridge } from "@/lib/thisMac";
import { useWorkspace } from "@/lib/workspace";
import { faceBlurOn } from "@/pages/library/face-blur";
import { isServerHere, useImportQuestion, type ImportLook } from "@/pages/library/Import";
import { fileLooks, importOptions, type ImportChoice, type Processing } from "@/pages/library/ImportChoices";
import { readDropped } from "@/pages/library/LibraryDrop";
import { summaryLine } from "@/pages/library/Placeholders";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A library clip as the editor lays it, keyed by its version id: its rate, length and size from the server, and a picture
 *  or still image brings no voice clip. */
export async function dropOf(edit: string, clip: string): Promise<NleDrop & { source: TimelineSource }> {
  const { source, sound } = await clipSource(edit, clip);
  const still = source.dur === 0 || source.mediaKind === "image";
  return {
    path: source.name,
    name: source.name,
    ...(still ? {} : { seconds: source.dur / source.fps }),
    fps: source.fps,
    w: source.w,
    h: source.h,
    sound: still ? false : sound,
    src: clip,
    source: { ...source },
  };
}

/** The version of a file the import queue added, once the Media Library has read it (ready); null when it failed, was
 *  cancelled, or the edit was left (`alive`). */
export async function readyVersion(libraryId: string, key: number, alive: () => boolean): Promise<string | null> {
  // capture assetId synchronously from store updates: a second drop prunes finished items before the next poll tick
  let assetId: string | undefined;
  let aborted = false;
  const inspect = (items: { key: number; status: string; assetId?: string }[]) => {
    if (assetId || aborted) return;
    const u = items.find((x) => x.key === key);
    if (!u || u.status === "failed" || u.status === "cancelled" || (u.status === "duplicate" && !u.assetId)) aborted = true;
    else if (u.assetId) assetId = u.assetId;
  };
  inspect(useImportQueue.getState().items);
  const unsub = assetId || aborted ? null : useImportQueue.subscribe((s) => inspect(s.items));
  try {
    for (;;) {
      if (!alive() || aborted) return null;
      if (assetId) {
        unsub?.();
        const a = await getAsset(libraryId, assetId).catch(() => null);
        if (a?.state === "ready") return a.versionId;
        if (a?.state === "failed" || a?.state === "missing") return null;
      }
      await new Promise((done) => setTimeout(done, 1000));
    }
  } finally {
    unsub?.();
  }
}

export interface PreparedIngest {
  look: ImportLook;
  outside: { files: File[]; rows: string[]; readGiven: boolean; count: number; copyFolder?: string; cameraCard?: boolean; outsidePaths?: string[] };
  /** Initial toggle state shown to the user (proxy auto-enabled if any clip needs a proxy). */
  start: Processing;
  /** The library's own defaults, used by importOptions so explicit overrides are preserved. */
  libraryStart: Processing;
  blurOffered: boolean;
  proxyOffered: boolean;
  refusedReason: string | null;
}

/** Processing defaults and which ticks apply for the files chosen in Step 1 of the AI Editor ingest funnel. */
export function ingestProcessing(
  entries: Pick<LocalEntry, "fileName" | "playable">[],
  library: Pick<LibrarySummary, "settings" | "mayKeepAsFilmed"> | null,
  canBlur: boolean,
): { start: Processing; libraryStart: Processing; blurOffered: boolean; proxyOffered: boolean } {
  const looks = entries.map((e) => fileLooks({ name: e.fileName }));
  const libraryBlurs = !!library?.settings.blurFaces;
  const libraryDefaultProxy = !!library && makesProxies(library.settings);
  const needsProxy = entries.some((e, i) => !e.playable && looks[i]!.video);
  return {
    start: { blur: libraryBlurs, proxy: libraryDefaultProxy || needsProxy },
    libraryStart: { blur: libraryBlurs, proxy: libraryDefaultProxy },
    blurOffered: canBlur && (!libraryBlurs || !!library?.mayKeepAsFilmed) && looks.some((l) => l.visual),
    proxyOffered: looks.some((l) => l.video),
  };
}

/**
 * The AI Editor's files from the computer: dropped or picked files are staged immediately into a draft-local
 * `LocalClipRegistry` with zero upfront modal or Media Library upload so editing starts right away.
 * When the user opens "Process & ingest", `prepareIngest` and `queueIngest` hand selected files to the real Media
 * Library import pipeline (`useImportQuestion`, `importOptions`, `addImports`).
 */
export function useDraftFiles({ id, name, workspace, enabled, editable, control }: {
  id: string;
  name: string;
  workspace?: string;
  enabled: boolean;
  editable: boolean;
  control: MutableRefObject<NleControl | null>;
}) {
  const me = useMe();
  const faceBlur = useWorkspace((s) => faceBlurOn(me, s.pluginsOff, s.currentProjectId));
  const [libraries, setLibraries] = useState<LibrarySummary[] | null>(null);
  const library = libraries?.[0] ?? null;
  const [watch, setWatch] = useState<WatchStatus | null>(null);
  const [keys, setKeys] = useState<number[]>([]);
  const [registryRev, setRegistryRev] = useState(0);
  const { items, startedAt, usd } = useImportQueue();
  const scope = `${id}/${name}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const registryRef = useRef<LocalClipRegistry | null>(null);
  if (!registryRef.current) registryRef.current = new LocalClipRegistry();
  const prevScopeRef = useRef(scope);

  // Dispose blob URLs and start fresh when switching drafts
  useEffect(() => {
    if (prevScopeRef.current !== scope) {
      prevScopeRef.current = scope;
      registryRef.current?.dispose();
      registryRef.current = new LocalClipRegistry();
      setRegistryRev((r) => r + 1);
      setKeys([]);
    }
  }, [scope]);

  // Dispose blob URLs on unmount
  useEffect(() => {
    return () => {
      registryRef.current?.dispose();
      registryRef.current = null;
    };
  }, []);

  // The edit's libraries of its workspace; the first is the one its bin lists and processed files go to
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    setLibraries(null);
    setWatch(null);
    void listLibraries(workspace)
      .then(async (ls) => {
        if (!live) return;
        setLibraries(ls);
        const w = ls[0] ? await getWatch(ls[0].id) : null;
        if (live) setWatch(w);
      })
      .catch(() => live && setWatch(null));
    return () => void (live = false);
  }, [enabled, workspace]);

  const serverHere = isServerHere(useAuth((s) => s.kind), watch);
  const importQ = useImportQuestion({ serverHere, copyImports: !!libraries?.[0]?.settings?.copyImports, onError: (m) => toast.error(m) });

  const hydrate = useCallback((tl: NleTimeline) => {
    const reg = registryRef.current;
    if (!reg) return;
    reg.hydrateFromTimeline(tl);
    setRegistryRev((r) => r + 1);
  }, []);

  const urlForLocal = useCallback((src: string, source?: NleSource): NleFile | null => {
    void registryRev;
    return registryRef.current?.urlFor(src, source) ?? null;
  }, [registryRev]);

  const getLocalEntry = useCallback((key: string): LocalEntry | undefined => {
    return registryRef.current?.get(key);
  }, []);

  const reattachFile = useCallback(async (key: string, file: File): Promise<LocalEntry | null> => {
    const reg = registryRef.current;
    if (!reg) return null;
    const localPath = thisMacBridge() ? await pathOnMac(file) : undefined;
    const updated = await reg.reattach(key, file, localPath);
    if (updated) setRegistryRev((r) => r + 1);
    return updated;
  }, []);

  /** Instant local staging: drop or pick any supported video, audio, or image and edit immediately. */
  const onFiles = (src: DataTransfer | File[], at?: { track: string; frame: number }) => {
    if (!editable) return;
    const scoped = scopeRef.current;
    const alive = () => scopeRef.current === scoped;
    const read = Array.isArray(src)
      ? (async () => {
          const paths = new Map<File, string>();
          if (thisMacBridge()) {
            const found = await Promise.all(src.map((f) => pathOnMac(f)));
            src.forEach((f, i) => {
              if (found[i]) paths.set(f, found[i]!);
            });
          }
          return { files: src, paths, holds: undefined as string | undefined };
        })()
      : readDropped(src, serverHere);

    void read.then(async ({ files, paths, holds }) => {
      if (!alive()) return;
      if (holds) return toast.error(holds);
      const supported = files.filter((f) => isSupportedMediaFile(f));
      if (!supported.length) {
        if (files.length) toast.error("No supported video, audio, or image files found");
        return;
      }
      const reg = registryRef.current;
      if (!reg) return;
      const fps = control.current?.getTimeline().timeline.fps ?? 25;
      const entries = await Promise.all(supported.map((f) => reg.register(f, paths.get(f), fps)));
      if (!alive()) return;
      setRegistryRev((r) => r + 1);
      const drops = entries.map((e) => reg.toDrop(e));
      if (at && control.current) {
        control.current.dropAt(drops, at);
      } else if (control.current) {
        control.current.addSources(drops);
        control.current.revealPool(drops[0]?.src);
      }
      if (supported.length < files.length) {
        const skipped = files.length - supported.length;
        toast.info(`Skipped ${skipped} unsupported ${skipped === 1 ? "file" : "files"}`);
      }
    }, (e) => toast.error(message(e)));
  };

  /** Step 2 setup: inspects selected local files for copy/in-place location and library processing defaults. */
  const prepareIngest = async (entries: LocalEntry[]): Promise<PreparedIngest> => {
    const { start, libraryStart, blurOffered, proxyOffered } = ingestProcessing(entries, library, faceBlur && !!thisMacBridge());
    const refusedReason = !library
      ? "Needs a Media Library before processing files."
      : addRefused(library)
        ? "Upload is off for this workspace, so files cannot be added from this computer."
        : null;

    const files = entries.flatMap((e) => (e.file ? [e.file] : []));
    const paths = new Map<File, string>();
    for (const e of entries) {
      if (e.file && e.localPath) paths.set(e.file, e.localPath);
    }
    const look = await importQ.prepare(files, paths.size ? paths : undefined);
    const outside = await importQ.outside(look, files);
    return { look, outside, start, libraryStart, blurOffered, proxyOffered, refusedReason };
  };

  /** Step 3 execution: queues selected local files through the real Media Library import queue. */
  const queueIngest = async (entries: LocalEntry[], prepared: PreparedIngest, choice: ImportChoice): Promise<Map<string, number> | null> => {
    if (!library || prepared.refusedReason) {
      toast.error(prepared.refusedReason ?? "Needs a Media Library");
      return null;
    }
    const attached = entries.filter((e): e is LocalEntry & { file: File } => !!e.file);
    if (!attached.length) return new Map();
    const files = attached.map((e) => e.file);
    const copies = await importQ.answer(prepared.look, prepared.outside, choice.copy, choice.copyFolder);
    if (!copies) return null;

    const sent = library.settings ? uploadSent(library.settings) : "none";
    const macRemote = !!thisMacBridge() && !serverHere;
    const onMac = macRemote && !hostsOriginals(sent) && !hostsProxies(sent);
    const here = onMac || (prepared.look.paths ? prepared.look.paths.size === files.length : false);
    const o = importOptions(choice, {
      start: prepared.libraryStart,
      libraryBlurs: !!library.settings.blurFaces,
      macRemote,
      onMac,
      hostsOriginals: hostsOriginals(sent),
      readOnly: library.readOnly,
    });

    addImports(files, {
      libraryId: library.id,
      here,
      paths: prepared.look.paths,
      copies,
      ...o,
      cost: levelOf(library.settings ?? {}) !== "off",
    });

    const queueItems = useImportQueue.getState().items;
    const map = new Map<string, number>();
    const newKeys: number[] = [];
    for (const e of attached) {
      const match = queueItems.filter((u) => u.file === e.file).slice(-1)[0];
      if (match) {
        map.set(e.key, match.key);
        newKeys.push(match.key);
      }
    }
    setKeys((was) => [...was.filter((k) => queueItems.some((u) => u.key === k)), ...newKeys]);
    return map;
  };

  /** Resets a failed/cancelled queue item to waiting and triggers retryImport. */
  const retryIngestKey = (queueKey: number) => {
    useImportQueue.setState((s) => ({
      items: s.items.map((u) => (u.key === queueKey ? { ...u, status: "waiting", error: undefined } : u)),
    }));
    retryImport(queueKey);
  };

  const batch = items.filter((u) => keys.includes(u.key));
  const line = summaryLine(batch, startedAt, Date.now(), usd);

  return {
    library,
    libraries,
    watch,
    faceBlur,
    registryRev,
    hydrate,
    urlForLocal,
    getLocalEntry,
    reattachFile,
    onFiles,
    prepareIngest,
    queueIngest,
    retryIngestKey,
    line,
  };
}
