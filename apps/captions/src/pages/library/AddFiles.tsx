import { useEffect, useRef, useState } from "react";
import { hostsNone, hostsOriginals, hostsProxies, levelOf, makesProxies, uploadSent, type LibrarySummary, type WatchStatus } from "@contracts/library";
import { useAuth } from "@/lib/auth";
import { addRefused } from "@/lib/library";
import { addImports } from "@/lib/import-queue";
import { thisMacBridge } from "@/lib/thisMac";
import { isServerHere, pickCopyFolder, releaseCopyFolder, useImportQuestion } from "./Import";
import { fileLooks, ImportChoices, importOptions, type ImportAsk, type ImportChoice, type Processing } from "./ImportChoices";

/**
 * Adding files to a Media Library, the same on the Library page and in the AI Editor's Media Pool: the one sheet of an add
 * (processing, and copy or use where they are for files from outside, ./Import.tsx), then the import queue
 * (lib/import-queue.ts), which the top bar's import indicator shows. `dialog` is the sheet: render it once on the page.
 */
export function useAddFiles({ library, watch, folder, folderNames, folderBlur, faceBlur, onError }: {
  library: LibrarySummary | null | undefined;
  watch: WatchStatus | null | undefined;
  /** Filing id and the matching breadcrumb at the time of the drop, including a roll folder. */
  folder: string | null;
  folderNames?: string[];
  /** the open folder's Blur faces answer: "no" leaves its files as they are */
  folderBlur?: string;
  faceBlur: boolean;
  onError: (message: string) => void;
}) {
  const libId = library?.id;
  const [checking, setChecking] = useState(0);
  const [importAsk, setImportAsk] = useState<ImportAsk | null>(null);
  const activeAsk = useRef<ImportAsk | null>(null);
  const turn = useRef(Promise.resolve());
  const nextId = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activeAsk.current?.done(null);
    };
  }, []);
  const serverHere = isServerHere(useAuth((s) => s.kind), watch);
  const importQ = useImportQuestion({ serverHere, copyImports: !!library?.settings.copyImports, folderNames, onError });
  // the Mac app with the server elsewhere: files are indexed where they are, never uploaded, unless the library's upload
  // setting says so (Library settings and Settings → Media Library, UploadSelect). Read at each add: an earlier answer
  // can change the setting for the files that follow
  const sent = () => (library?.settings ? uploadSent(library.settings) : "none");
  const macRemote = !!thisMacBridge() && !serverHere;
  const onMacNow = () => macRemote && !hostsOriginals(sent()) && !hostsProxies(sent());

  // a big upload says first what preparing it takes; the sheet asks how the files come in and what they get. Resolves to
  // the import queue's keys of the files added (none when the add was refused, cancelled or had no files)
  const add = async (files: FileList | File[] | null, paths?: Map<File, string>): Promise<number[]> => {
    if (!files?.length) return [];
    if (addRefused(library)) {
      onError("Upload is off for this workspace, so files can't be added from this computer.");
      return [];
    }
    const all = Array.from(files); // before the picker is cleared
    setChecking((n) => n + all.length);
    try {
      return await prepare(all, paths);
    } catch (e) {
      onError(e instanceof Error ? e.message : "Could not add files");
      return [];
    } finally {
      setChecking((n) => n - all.length);
    }
  };

  const prepare = async (all: File[], paths?: Map<File, string>) => {
    const look = await importQ.prepare(all, paths);
    // picked or dropped in the Mac app on its own server: they are added where they are (lib/library.ts uploadFile)
    // indexed on this Mac: nothing uploads either
    const here = onMacNow() || (look.paths ? look.paths.size === all.length : false);
    // Serialize folder check + sheet + save so an overlapping drop sees the destination or reading-list choice the earlier drop just saved.
    const wait = turn.current;
    let release!: () => void;
    turn.current = new Promise<void>((r) => {
      release = r;
    });
    try {
      await wait;
      if (!mounted.current) return [];
      // the one sheet of an add (owner, 2026-11-24): processing, and copy or use in place for files from outside, asked
      // before anything is saved ("Use where they are" adds folders to Folder access only once Add is pressed)
      const outside = await importQ.outside(look, all);
      if (!mounted.current) return [];
      const c = await chooseImport(all, outside);
      if (!c || !mounted.current) return [];
      const copies = await importQ.answer(look, outside, c.copy, c.copyFolder);
      return copies ? queue(all, here, look.paths, copies, c, outside.workspace) : [];
    } finally {
      release();
    }
  };

  // Processing: two ticks, Blur faces and Generate proxies, each from the library's and the folder's settings. Blur faces
  // is a choice where this Mac can blur (an owner or admin may untick it where the library blurs; a member's file is
  // always blurred there); Generate proxies always is
  // only what applies to these files is asked: audio has no faces and no proxy, and with nothing to ask there is no sheet
  const chooseImport = (
    files: File[],
    outside: Awaited<ReturnType<typeof importQ.outside>>,
  ): Promise<(ImportChoice & { start: Processing }) | null> => {
    const libraryBlurs = !!library?.settings.blurFaces;
    const start: Processing = { blur: libraryBlurs && folderBlur !== "no", proxy: !!library && makesProxies(library.settings) };
    const looks = files.map(fileLooks);
    const blurOffered = faceBlur && !!thisMacBridge() && (!libraryBlurs || !!library?.mayKeepAsFilmed) && looks.some((l) => l.visual);
    const proxyOffered = looks.some((l) => l.video);
    // offer Upload to server whenever the library's own Upload setting sends anything (including blurred copies under Blur faces)
    const uploadOffered = macRemote && !!library?.settings && !hostsNone(library.settings.upload) && !library.readOnly;
    if (!blurOffered && !proxyOffered && !uploadOffered && !outside.count) return Promise.resolve({ ...start, copy: true, start });
    const canPickFolder = !outside.copyFolder && !!thisMacBridge();
    const onPickCopyFolder = canPickFolder ? () => pickCopyFolder(outside.outsidePaths, outside.localFolders) : undefined;
    const onReleaseCopyFolder = canPickFolder ? releaseCopyFolder : undefined;
    return new Promise((done) => {
      const ask: ImportAsk = {
        id: ++nextId.current,
        count: files.length,
        start,
        blurOffered,
        proxyOffered,
        uploadOffered,
        outside: outside.count,
        copyFolder: outside.copyFolder,
        subfolder: outside.subfolder,
        cameraCard: outside.cameraCard,
        onPickCopyFolder,
        onReleaseCopyFolder,
        done: (c) => {
          if (activeAsk.current !== ask) return;
          activeAsk.current = null;
          setImportAsk(null);
          done(c && { ...c, start });
        },
      };
      activeAsk.current = ask;
      setImportAsk(ask);
    });
  };

  // every file starts at once and waits only where its stage is full (lib/import-queue.ts); each has its card at once
  const queue = (files: File[], here: boolean, paths: Map<File, string> | undefined, copies: Map<File, string> | undefined, c: Processing & { upload?: boolean; start: Processing }, workspace?: string): number[] => {
    if (!libId) return [];
    const o = importOptions(c, { start: c.start, libraryBlurs: !!library?.settings.blurFaces, macRemote, onMac: onMacNow(), hostsOriginals: hostsOriginals(sent()), readOnly: library?.readOnly });
    return addImports(files, { libraryId: libId, folderId: folder ?? undefined, workspace, here, paths, copies, ...o, cost: levelOf(library?.settings ?? {}) !== "off" });
  };

  return { add, checking: importAsk ? 0 : checking, dialog: <ImportChoices ask={importAsk} /> };
}
