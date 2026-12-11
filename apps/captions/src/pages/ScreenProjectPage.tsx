import { useEffect, useRef, useState } from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { ChevronDown, Clapperboard, FolderOpen, Layers, Loader2, Send, Trash2 } from "lucide-react";
import { AppBar } from "@/components/AppBar";
import { ProjectSwitcher } from "@/components/workspace/ProjectSwitcher";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScreenRecordingEditor, type EditorAction } from "@/components/ScreenRecordingEditor";
import {
  askSavePlace,
  canAskCompanionSave,
  canAskSavePlace,
  canRecordScreen,
  canSaveExportChunked,
  savedOnMac,
  saveExportOnMac,
  tellRecorder,
  throwAwayRecording,
  useLocalRecordings,
  type ShareDest,
} from "@/lib/mac-record";
import { uploadReviewFile } from "@/lib/review";
import type { FootageTarget } from "@contracts/editor";
import type { LibrarySummary } from "@contracts/library";
import { importTarget } from "@contracts/storage";
import { canChange, canUse, useMe } from "@/lib/auth";
import { currentWorkspace } from "@/lib/current-workspace";
import { openInWorkspace } from "@/lib/page-workspace";
import { useScreenExport } from "@/lib/screen-export-jobs";
import { currentProject, useWorkspace } from "@/lib/workspace";
import { alertDialog } from "@/lib/dialogs";
import { footageTarget } from "@/lib/editor";
import { addRefused, changeFolderItems, getAsset, listLibraries, macIndexOnly, uploadFile } from "@/lib/library";
import type { Picked } from "@/pages/EditorPage";
import { clipHref } from "@/pages/library/folders";
import { sourceRowsHere } from "@/pages/library/Import";
import { openLocalRecording } from "@/lib/screen-source";
import { useMacRecorder } from "@/components/settings/ThisMacSection";

const SHARES: { dest: ShareDest; label: string }[] = [
  { dest: "review", label: "Send to Review" },
  { dest: "notes", label: "Send to Video Notes" },
  { dest: "guide", label: "Send to Guide Builder" },
];

export type ScreenPart = { blob: Blob; name: string; path?: string };
export type LibraryTarget = { libraryId: string; library?: LibrarySummary };

/** The workspace library a screen recording can be added to, or throws why it cannot. */
export function targetLibrary(libs: LibrarySummary[]): LibrarySummary {
  const lib = libs[0];
  if (!lib || (lib.readOnly && !lib.canAdd)) throw new Error("No Media Library to add to in this workspace");
  if (addRefused(lib)) throw new Error("Upload is off for this workspace, so files cannot be added from this computer.");
  return lib;
}

/**
 * Uploads (or indexes in place) each video into `libraryId`, returning their asset ids in order. `recording`: the parts
 * are that recording's own files; indexed in place, the app is told, or nothing on this Mac may read them for the library.
 */
export async function uploadScreenParts(
  libraryId: string,
  parts: ScreenPart[],
  onPct: (pct: number) => void,
  opts: { collectionId?: string; onMac?: boolean; workspace?: string; signal?: AbortSignal; recording?: string } = {},
): Promise<string[]> {
  const total = parts.reduce((n, p) => n + p.blob.size, 0) || 1;
  const onMac = opts.onMac ?? (await macIndexOnly(libraryId, opts.workspace));
  if (onMac && opts.recording) tellRecorder(`send:${opts.recording}`);
  const ids: string[] = [];
  let done = 0;
  for (const p of parts) {
    const file = new File([p.blob], p.name, { type: "video/mp4" });
    const up = await uploadFile(libraryId, file, (sent) => onPct(Math.round(((done + sent) / total) * 100)), opts.collectionId, onMac ? p.path : undefined, {
      onMac,
      workspace: opts.workspace,
      signal: opts.signal,
    });   // a path only where the library reads files in place: elsewhere it is a copy (a recording thrown away must not take the clip with it)
    const assetId = up.assetId ?? up.duplicateOf;
    if (!assetId) throw new Error(`${p.name} was not added to the Media Library`);
    ids.push(assetId);
    done += p.blob.size;
  }
  return ids;
}

/**
 * An Export dialog action that puts the made video into a Media Library. A library that reads files in place
 * (uploads off) gets it from a file: saved in the workspace's first Source media folder on this Mac, under
 * Imports/<the recording's name>/, with no question (with no such folder, where it is saved is asked once upfront with
 * an explanation), and (when Separate file is on) the camera file is saved beside it before both are indexed.
 */
export function makeLibraryAction<T extends LibraryTarget>(cfg: {
  label: string;
  title: string;
  errorTitle: string;
  step: string;
  recName?: string;
  workspaceName?: string;
  resolve: (workspace?: string) => Promise<T>;
  saveMade: (blob: Blob, fileName: string, signal: AbortSignal) => Promise<string | void | null>;
  saveCamera: (camera: Blob, fileName: string, signal: AbortSignal, reveal?: boolean) => Promise<string | undefined | false>;
  finish: (
    target: T,
    parts: ScreenPart[],
    onPct: (pct: number) => void,
    opts: { onMac: boolean; workspace?: string; signal: AbortSignal },
  ) => Promise<void>;
}): EditorAction {
  let target: T;
  let saveFirst = false;
  return {
    label: cfg.label,
    title: cfg.title,
    before: async (name, apart, ws) => {
      const workspace = ws ?? currentWorkspace() ?? undefined;
      try {
        target = await cfg.resolve(workspace);
        saveFirst = await macIndexOnly(target.library ?? target.libraryId, workspace);
      } catch (e) {
        await alertDialog({ title: cfg.errorTitle, body: e instanceof Error ? e.message : String(e) });
        return false;
      }
      if (!saveFirst) return true;
      if (canAskSavePlace()) {
        const where = cfg.workspaceName ? `“${cfg.workspaceName}”` : "This workspace";
        const message = apart
          ? `${where} keeps its Media Library files on this Mac. Choose where to save this video — the camera will be saved beside it with "(camera)" added, and both will be added to the library.`
          : `${where} keeps its Media Library files on this Mac. Choose where to save this video so it can be added to the library.`;
        // the import rule (contracts/storage.ts importTarget): it goes to the workspace's first Source media folder here,
        // with no panel. The panel asks only with no such folder on this Mac, or in a Mac app from before `dir`; a
        // folder not allowed on this Mac yet, or on a drive that isn't connected, stops with the app's line
        const dir = importTarget(await sourceRowsHere(workspace).catch(() => []), cfg.recName ?? name) ?? undefined;
        return askSavePlace(`${name}.mp4`, {
          reveal: false,
          cameraName: apart ? `${cfg.recName ?? name} (camera).mp4` : undefined,
          message,
          dir,
        }).catch(async (e) => {
          await alertDialog({ title: cfg.errorTitle, body: e instanceof Error ? e.message : String(e) });
          return false;
        });
      }
      await alertDialog({ title: cfg.errorTitle, body: "This library adds files where they are on this Mac. Update the app to send a video made here, or Export it and add the file in the Media Library." });
      return false;
    },
    run: async ({ blob, name, camera, workspace }, progress, signal) => {
      const fileName = `${name}.mp4`;
      const parts: ScreenPart[] = [{ blob, name: fileName }];
      if (saveFirst) {
        progress("Saving", 0);
        const path = (await cfg.saveMade(blob, fileName, signal)) ?? undefined;
        parts[0].path = path;
        if (path) parts[0].name = path.split("/").pop() || fileName;
      }
      if (camera) {
        const camFileName = `${cfg.recName ?? name} (camera).mp4`;
        const part: ScreenPart = { blob: camera, name: camFileName };
        if (saveFirst) {
          const path = await cfg.saveCamera(camera, camFileName, signal, false);
          if (path === false) return;   // Cancel on where the camera goes (an app before macExportSave): nothing is sent
          part.path = path;
          if (path) part.name = path.split("/").pop() || camFileName;
        }
        parts.push(part);
      }
      await cfg.finish(target, parts, (pct) => progress(cfg.step, pct), { onMac: saveFirst, workspace, signal });
    },
  };
}

/** The Export dialog's Upload to Review: into the workspace the export started in, and Open there once the window moved on. */
export function makeReviewAction(cfg: {
  recId?: string;
  recName?: string;
  navigate: ReturnType<typeof useNavigate>;
}): EditorAction {
  return {
    label: "Upload to Review",
    title: "Makes the video with this look and uploads it to Review as a new video",
    run: async ({ blob, name, camera, workspace }, progress, signal) => {
      const asset = await uploadReviewFile(new File([blob], `${name}.mp4`, { type: "video/mp4" }), (pct) => progress("Uploading", pct), { workspace, signal });
      signal.throwIfAborted();
      if (camera) {
        await uploadReviewFile(new File([camera], `${cfg.recName ?? name} (camera).mp4`, { type: "video/mp4" }), (pct) => progress("Uploading camera", pct), { workspace, signal });
        signal.throwIfAborted();
      }
      if (window.location.pathname === `/record/${cfg.recId}` && (!workspace || currentWorkspace() === workspace)) cfg.navigate(`/review/${asset.id}`);
      else toast.success("Uploaded to Review", { action: { label: "Open", onClick: () => openInWorkspace(cfg.navigate, `/review/${asset.id}`, workspace) } });
    },
  };
}

/** Picks the workspace to view when opening `/record/<id>` (null when `?ws=` already chose or no known workspace applies). */
export function resolveRecordingWorkspace(opts: {
  search: string;
  state: unknown;
  exportWorkspace?: string | null;
  recWorkspace?: string | null;
  projectIds: readonly string[];
}): string | null {
  if (new URLSearchParams(opts.search).get("ws")) return null;
  const chosenWs = (opts.state as { workspace?: string } | null)?.workspace;
  const targetWs = chosenWs ?? opts.exportWorkspace ?? opts.recWorkspace ?? null;
  return targetWs && opts.projectIds.includes(targetWs) ? targetWs : null;
}

/** Export's Separate file: an app with macExportSave queued the camera's place upfront; older apps ask once the first file is written. */
export async function saveCompanionCamera(
  camera: Blob,
  fileName: string,
  signal: AbortSignal,
  saveMade: (blob: Blob, fileName: string, signal: AbortSignal) => Promise<string | void | null>,
  reveal = true,
): Promise<string | undefined | false> {
  if (canAskSavePlace() && !canAskCompanionSave() && !(await askSavePlace(fileName, reveal))) return false;
  return (await saveMade(camera, fileName, signal)) ?? undefined;
}

/**
 * One recording on this Mac (`/record/<id>`, app only): its editor on the local file. Export saves the edited video,
 * sends it to the Media Library or Editor, or uploads it to Review (with no background: saves a see-through video,
 * which the app makes from the download); the menu beside it sends the recording as it was made, or shows its file;
 * the bin throws the recording away (the app asks once, then it is in the Trash) and goes back to the recordings.
 */
export default function ScreenProjectPage() {
  const { id = "" } = useParams();
  const { search, state } = useLocation();
  const navigate = useNavigate();
  const list = useLocalRecordings();
  const rec = list?.find((r) => r.id === id);
  const projects = useWorkspace((s) => s.projects);
  const wsLoaded = useWorkspace((s) => s.loaded);
  const project = useWorkspace(currentProject);
  // Opening a recording from /record uses the workspace picked when it was recorded (unless ?ws=, a cross-workspace link, or an active export already chose one).
  const appliedWsFor = useRef<string | null>(null);
  useEffect(() => {
    if (!rec || !wsLoaded || appliedWsFor.current === rec.id) return;
    appliedWsFor.current = rec.id;
    const activeJob = useScreenExport.getState().job;
    const targetWs = resolveRecordingWorkspace({
      search,
      state,
      exportWorkspace: activeJob?.href === `/record/${rec.id}` ? activeJob.workspace : null,
      recWorkspace: rec.workspace,
      projectIds: projects.map((p) => p.id),
    });
    if (targetWs) useWorkspace.getState().view(targetWs);
  }, [rec, wsLoaded, projects, search, state]);

  // The recording made ready: at once in an app whose local files take requests at once; in an older app its video is
  // read whole first (lib/local-files.ts). Opened once per recording: the list is pushed again on every change.
  type Opened = Awaited<ReturnType<typeof openLocalRecording>>;
  const [source, setSource] = useState<Opened | null>(null);
  const [unreadable, setUnreadable] = useState(false);
  const recId = rec?.id;
  useEffect(() => {
    if (!rec) return;
    let gone = false;
    let opened: Opened | null = null;
    openLocalRecording(rec).then(
      (s) => {
        if (gone) return s.close();
        opened = s;
        setSource(s);
      },
      () => !gone && setUnreadable(true),
    );
    return () => {
      gone = true;
      opened?.close();
      setSource(null);
      setUnreadable(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per recording: every push of the list brings a new object for the same one
  }, [recId]);

  // the editor's Export sits in this page's bar
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  // Save the streams… only where the Mac app does it (0.15.38 and later)
  const streams = useMacRecorder() === true;
  const me = useMe();
  // Send to AI Editor: how far the upload is (0–100), null when none runs
  const [toEditor, setToEditor] = useState<number | null>(null);

  // thrown away from here: once the app's list no longer has it, back to the recordings
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (leaving && list && !rec) navigate("/record", { replace: true });
  }, [leaving, list, rec, navigate]);

  if (!canRecordScreen()) return <Navigate to="/record" replace />;

  const download = (blob: Blob, fileName: string, keepAlive?: Promise<unknown>) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    const revoke = () => URL.revokeObjectURL(url);
    if (keepAlive) keepAlive.then(revoke, revoke);
    else window.setTimeout(revoke, 60_000);
  };
  /**
   * Saves a made video where the app asked (askSavePlace before), and resolves with its path once it is written; in a
   * plain browser it is a download and resolves with none.
   */
  const saveMade = async (blob: Blob, fileName: string, signal: AbortSignal, onPct?: (pct: number) => void) => {
    if (canSaveExportChunked()) return saveExportOnMac(blob, fileName, signal, onPct);
    if (!canAskSavePlace()) return download(blob, fileName);
    const saved = savedOnMac(fileName, signal);   // listening before the download starts
    download(blob, fileName, saved);
    return saved;
  };
  const saveCamera = (camera: Blob, fileName: string, signal: AbortSignal, reveal = true, onPct?: (pct: number) => void) =>
    saveCompanionCamera(camera, fileName, signal, (b, f, s) => saveMade(b, f, s, onPct), reveal);
  /**
   * Files the videos in the library, each as its own clip in the AI Editor's footage folder, then New edit opens with
   * them picked. `onPct`: how far the upload is (0–100). A part's `path` (where it is on this Mac) lets a library that
   * reads files in place add it; without one such a library refuses it.
   */
  const toEditorWith = async (
    parts: ScreenPart[],
    onPct: (pct: number) => void,
    opts: { target?: FootageTarget; onMac?: boolean; workspace?: string; signal?: AbortSignal; recording?: string } = {},
  ) => {
    const target = opts.target ?? (await footageTarget(opts.workspace));
    const ids = await uploadScreenParts(target.libraryId, parts, onPct, {
      collectionId: target.collectionId,
      onMac: opts.onMac,
      workspace: opts.workspace,
      signal: opts.signal,
      recording: opts.recording,
    });
    const pick: Picked[] = [];
    for (const assetId of ids) {
      await changeFolderItems(target.libraryId, target.collectionId, [assetId], true, opts.workspace);
      const asset = await getAsset(target.libraryId, assetId, opts.workspace);
      pick.push({ versionId: asset.versionId, title: asset.title });
    }
    opts.signal?.throwIfAborted();   // Stop while it was filed: the person stays here
    const editorUrl = `/editor?new=1&name=${encodeURIComponent(rec?.name ?? "")}`;
    if (window.location.pathname === `/record/${rec?.id}` && (!opts.workspace || currentWorkspace() === opts.workspace)) {
      navigate(editorUrl, { state: { pick } });
    } else {
      toast.success("Ready for the AI Editor", {
        action: { label: "Open", onClick: () => openInWorkspace(navigate, editorUrl, opts.workspace, { state: { pick } }) },
      });
    }
  };
  /** The menu's Send to Editor: the recording as it was made, the screen (with the voice) and the camera as two clips. */
  const sendToEditor = async () => {
    if (!rec || !source || toEditor !== null) return;
    setToEditor(0);
    try {
      const workspace = currentWorkspace() ?? undefined;
      const read = (blob: Blob | undefined, url: string) => (blob ? Promise.resolve(blob) : fetch(url).then((r) => r.blob()));
      const parts = [{ blob: await read(source.file, source.url), name: `${rec.name} (screen).mp4`, path: rec.screenPath }];
      if (source.cameraUrl) parts.push({ blob: await read(source.cameraFile, source.cameraUrl), name: `${rec.name} (camera).mp4`, path: rec.cameraPath ?? undefined });
      await toEditorWith(parts, setToEditor, { workspace, recording: rec.id });
    } catch (e) {
      await alertDialog({ title: "Could not send to the Editor", body: e instanceof Error ? e.message : String(e) });
    } finally {
      setToEditor(null);
    }
  };

  const actions: EditorAction[] = [
    {
      label: "Export",
      primary: true,
      title: "Asks where it goes, then makes the video with this look and saves it there",
      before: (name, apart) =>
        askSavePlace(`${name}.mp4`, {
          // on older apps, Finder in front would hide the second save panel; macExportSave apps save both and show them together
          reveal: !apart || canAskCompanionSave(),
          cameraName: apart ? `${rec?.name ?? name} (camera).mp4` : undefined,
          message: apart ? 'The camera will be saved beside this file with "(camera)" added to the name.' : undefined,
        }),
      run: async ({ blob, name, camera }, progress, signal) => {
        await saveMade(blob, `${name}.mp4`, signal, (pct) => progress("Saving", pct));
        if (camera) await saveCamera(camera, `${rec?.name ?? name} (camera).mp4`, signal, true, (pct) => progress("Saving camera", pct));
      },
    },
    ...(canChange(me, "media")
      ? [
          makeLibraryAction({
            label: "Send to Media Library",
            title: "Makes the video with this look and adds it to the Media Library",
            errorTitle: "Could not send to the Media Library",
            step: "Sending to the Media Library",
            recName: rec?.name,
            workspaceName: project?.name,
            saveMade,
            saveCamera,
            resolve: async (ws) => {
              const library = targetLibrary(await listLibraries(ws));
              return { libraryId: library.id, library };
            },
            finish: async ({ libraryId }, parts, onPct, { onMac, workspace, signal }) => {
              const ids = await uploadScreenParts(libraryId, parts, onPct, { onMac, workspace, signal });
              signal.throwIfAborted();
              const url = clipHref(libraryId, ids[0]);
              if (window.location.pathname === `/record/${rec?.id}` && (!workspace || currentWorkspace() === workspace)) navigate(url);
              else toast.success("Sent to the Media Library", { action: { label: "Open", onClick: () => openInWorkspace(navigate, url, workspace) } });
            },
          }),
        ]
      : []),
    ...(canUse(me, "editor")
      ? [
          makeLibraryAction({
            label: "Send to Editor",
            title: "Makes the video with this look and starts a new Editor project with it",
            errorTitle: "Could not send to the Editor",
            step: "Sending to the Editor",
            recName: rec?.name,
            workspaceName: project?.name,
            saveMade,
            saveCamera,
            resolve: footageTarget,
            finish: (target, parts, onPct, opts) => toEditorWith(parts, onPct, { target, ...opts }),
          }),
        ]
      : []),
    makeReviewAction({ recId: rec?.id, recName: rec?.name, navigate }),
  ];

  return (
    <div data-fills-window className="flex h-dvh flex-col bg-zinc-950 text-zinc-100">
      <AppBar tool="Screen Recorder" to="/record" trail={rec?.name}>
        <ProjectSwitcher />
        <div ref={setSlot} className="flex items-center gap-2" />
      </AppBar>
      {!rec || !source ? (
        <div className="flex flex-1 items-center justify-center text-sm text-zinc-400">
          {unreadable ? "Could not read this recording's video" : list === null || rec ? "Opening…" : "Not found on this Mac"}
        </div>
      ) : (
        <ScreenRecordingEditor
          // one editor per recording: its look, its undo steps and its place in time never pass to the next one
          key={rec.id}
          embedded
          barSlot={slot}
          source={source}
          meta={{ name: rec.name, duration: rec.durationMs / 1000, width: rec.width, height: rec.height }}
          actions={actions}
          download={download}
          cameraApart
          href={`/record/${rec.id}`}
          destination={projects.length > 1 ? project?.name : undefined}
          extra={
            <>
            <Button
              size="icon"
              variant="ghost"
              aria-label="Throw this recording away"
              title="Throw this recording away (to the Trash)"
              className="hover:bg-red-950/60 hover:text-red-300"
              onClick={async () => {
                if (await throwAwayRecording(rec)) setLeaving(true);
              }}
            >
              <Trash2 />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="outline" disabled={toEditor !== null}>
                  {toEditor !== null ? (
                    <>
                      <Loader2 className="animate-spin" /> Sending to the Editor {toEditor}%
                    </>
                  ) : (
                    <>
                      <Send /> Send <ChevronDown className="opacity-60" />
                    </>
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuLabel className="text-xs font-normal text-zinc-400">Original recording</DropdownMenuLabel>
                {SHARES.map((s) => (
                  <DropdownMenuItem key={s.dest} onSelect={() => tellRecorder(`share:${rec.id}:${s.dest}`)}>
                    {s.label}
                  </DropdownMenuItem>
                ))}
                {canUse(me, "editor") && (
                  <DropdownMenuItem onSelect={() => void sendToEditor()}>
                    <Clapperboard /> Send to Editor
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                {streams && (
                  <DropdownMenuItem onSelect={() => tellRecorder(`streams:${rec.id}`)}>
                    <Layers /> Save the streams…
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => tellRecorder(`reveal:${rec.id}`)}>
                  <FolderOpen /> Show in Finder
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            </>
          }
        />
      )}
    </div>
  );
}
