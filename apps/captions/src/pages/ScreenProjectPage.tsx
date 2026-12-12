import { useEffect, useRef, useState } from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { BookOpen, Clapperboard, FileVideo, FolderOpen, Layers, Library, Loader2, MessageSquare, NotebookPen, Trash2 } from "lucide-react";
import { AppBar } from "@/components/AppBar";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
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
import { uploadClip } from "@/lib/clips";
import type { FootageTarget } from "@contracts/editor";
import type { LibrarySummary } from "@contracts/library";
import { importTarget } from "@contracts/storage";
import { canChange, useMe } from "@/lib/auth";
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
type LibrarySave = {
  workspaceName?: string;
  saveMade: (blob: Blob, fileName: string, signal: AbortSignal) => Promise<string | void | null>;
  saveCamera: (camera: Blob, fileName: string, signal: AbortSignal, reveal?: boolean) => Promise<string | undefined | false>;
};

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
    opts.signal?.throwIfAborted();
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
export function makeLibraryAction<T extends LibraryTarget>(cfg: LibrarySave & {
  label: string;
  title: string;
  icon?: EditorAction["icon"];
  errorTitle: string;
  step: string;
  recName?: string;
  resolve: (workspace?: string) => Promise<T>;
  finish: (
    target: T,
    parts: ScreenPart[],
    onPct: (pct: number, step?: string) => void,
    opts: { onMac: boolean; workspace?: string; signal: AbortSignal },
  ) => Promise<void>;
}): EditorAction {
  let target: T;
  let saveFirst = false;
  return {
    label: cfg.label,
    title: cfg.title,
    icon: cfg.icon,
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
      await cfg.finish(target, parts, (pct, step) => progress(step ?? cfg.step, pct), { onMac: saveFirst, workspace, signal });
    },
  };
}

type RecordingPage = {
  recId?: string;
  recName?: string;
  navigate: ReturnType<typeof useNavigate>;
};

/** A background export never takes over another page or opens its result in a different workspace. */
function openResult({ recId, navigate }: RecordingPage, url: string, workspace: string | undefined, message: string) {
  if (window.location.pathname === `/record/${recId}` && (!workspace || currentWorkspace() === workspace)) navigate(url);
  else toast.success(message, { action: { label: "Open", onClick: () => openInWorkspace(navigate, url, workspace) } });
}

/** Review mirrors its own videos into the workspace library after processing (api/review.ts). */
export function makeReviewAction(cfg: RecordingPage): EditorAction {
  return {
    label: "Send to Review",
    icon: MessageSquare,
    title: "Review adds the edited video to the Media Library after processing.",
    run: async ({ blob, name, camera, workspace }, progress, signal) => {
      const asset = await uploadReviewFile(new File([blob], `${name}.mp4`, { type: "video/mp4" }), (pct) => progress("Uploading", pct), { workspace, signal });
      signal.throwIfAborted();
      if (camera) {
        await uploadReviewFile(new File([camera], `${cfg.recName ?? name} (camera).mp4`, { type: "video/mp4" }), (pct) => progress("Uploading camera", pct), { workspace, signal });
        signal.throwIfAborted();
      }
      openResult(cfg, `/review/${asset.id}`, workspace, "Uploaded to Review");
    },
  };
}

const resolveLibrary = async (workspace?: string) => {
  const library = targetLibrary(await listLibraries(workspace));
  return { libraryId: library.id, library };
};

/** Guide Builder takes one narrated Video Note as its source. File the edit first, including both files
 * when a separate camera is requested for Video Notes. An account without Media access can still make notes. */
export function makeNoteAction(
  cfg: RecordingPage,
  dest: "notes" | "guide",
  library?: LibrarySave,
): EditorAction {
  const guide = dest === "guide";
  const tool = guide ? "Guide Builder" : "Video Notes";
  const label = `Send to ${tool}`;
  const icon = guide ? BookOpen : NotebookPen;
  const title = (guide ? "Start a guide from the edited video in Video Notes." : "Create a Video Note from the edited video.") +
    (library ? " The video also goes to the Media Library." : "");
  const send = async (parts: ScreenPart[], progress: (pct: number) => void, workspace: string | undefined, signal: AbortSignal) => {
    let first = "";
    for (const [i, part] of parts.entries()) {
      signal.throwIfAborted();
      const note = await uploadClip(part.blob, part.name, "video/mp4", (pct) => progress((100 * i + pct) / parts.length), { workspace, signal });
      first ||= note.id;
    }
    signal.throwIfAborted();
    openResult(cfg, guide ? `/guides?clip=${first}` : `/clips/${first}`, workspace, `Sent to ${tool}`);
  };
  if (!library) return {
    label, title, icon, singleFile: true,
    run: ({ blob, name, workspace }, progress, signal) =>
      send([{ blob, name: `${name}.mp4` }], (pct) => progress("Sending to Video Notes", pct), workspace, signal),
  };
  const action = makeLibraryAction({
    ...library, label, title, icon, recName: cfg.recName,
    errorTitle: `Could not send to ${tool}`,
    step: "Adding to the Media Library",
    resolve: resolveLibrary,
    finish: async ({ libraryId }, parts, onPct, opts) => {
      await uploadScreenParts(libraryId, parts, onPct, opts);
      try {
        onPct(0, "Sending to Video Notes");
        await send(parts, (pct) => onPct(pct, "Sending to Video Notes"), opts.workspace, opts.signal);
      } catch (e) {
        opts.signal.throwIfAborted();
        throw new Error(`Saved to the Media Library. Could not send to ${tool}. ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  });
  return { ...action, singleFile: guide };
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
 * or sends it to another tool. The Original recording submenu works with the unedited files.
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

  const page = { recId: rec?.id, recName: rec?.name, navigate };
  const library = canChange(me, "media") ? { workspaceName: project?.name, saveMade, saveCamera } : undefined;
  const canEdit = !!library && canChange(me, "editor");
  const enabled = SHARES.filter(({ dest }) => dest === "review" ? canChange(me, "review") :
    canChange(me, "notes") && (dest === "notes" || canChange(me, "guides")));
  const actions: EditorAction[] = [
    {
      label: "Export as a file",
      icon: FileVideo,
      primary: true,
      title: "Choose where to save the edited video on this Mac.",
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
    ...(library
      ? [
          makeLibraryAction({
            ...library,
            label: "Add to Media Library",
            icon: Library,
            title: "Add the edited video to this workspace’s Media Library.",
            errorTitle: "Could not send to the Media Library",
            step: "Sending to the Media Library",
            recName: rec?.name,
            resolve: resolveLibrary,
            finish: async ({ libraryId }, parts, onPct, { onMac, workspace, signal }) => {
              const ids = await uploadScreenParts(libraryId, parts, onPct, { onMac, workspace, signal });
              signal.throwIfAborted();
              openResult(page, clipHref(libraryId, ids[0]), workspace, "Sent to the Media Library");
            },
          }),
        ]
      : []),
    ...enabled.map(({ dest }) => dest === "review" ? makeReviewAction(page) : makeNoteAction(page, dest, library)),
    ...(canEdit && library
      ? [
          makeLibraryAction({
            ...library,
            label: "Send to Editor",
            icon: Clapperboard,
            title: "Add the video to the Media Library and start a new edit with it.",
            errorTitle: "Could not send to the Editor",
            step: "Sending to the Editor",
            recName: rec?.name,
            resolve: footageTarget,
            finish: (target, parts, onPct, opts) => toEditorWith(parts, onPct, { target, ...opts }),
          }),
        ]
      : []),
  ];

  return (
    <div data-fills-window className="flex h-dvh flex-col bg-zinc-950 text-zinc-100">
      <AppBar tool="Screen Recorder" to="/record" trail={rec?.name} workspace>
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
              {toEditor !== null && (
                <span className="flex items-center gap-1.5 text-sm">
                  <Loader2 className="size-4 animate-spin" /> Sending to Editor {toEditor}%
                </span>
              )}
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
            </>
          }
          original={
            <>
              {enabled.map((s) => (
                <DropdownMenuItem disabled={toEditor !== null} key={s.dest} onSelect={() => tellRecorder(`share:${rec.id}:${s.dest}`)}>
                  {s.label}
                </DropdownMenuItem>
              ))}
              {canEdit && (
                <DropdownMenuItem disabled={toEditor !== null} onSelect={() => void sendToEditor()}>
                  <Clapperboard /> Send to Editor
                </DropdownMenuItem>
              )}
              {(enabled.length > 0 || canEdit) && <DropdownMenuSeparator />}
              {streams && (
                <DropdownMenuItem onSelect={() => tellRecorder(`streams:${rec.id}`)}>
                  <Layers /> Save the streams…
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => tellRecorder(`reveal:${rec.id}`)}>
                <FolderOpen /> Show in Finder
              </DropdownMenuItem>
            </>
          }
        />
      )}
    </div>
  );
}
