import { toggleCaptionPlayback } from "@/lib/caption-playback";
import { useEffect, useState, useSyncExternalStore } from "react";
import { currentWorkspace, onWorkspaceChange } from "@/lib/current-workspace";
import { useCachedList } from "@/lib/local-cache";
import { useLocation, useNavigate } from "react-router";
import {
  Check,
  ChevronDown,
  CircleHelp,
  Download,
  FilePlus2,
  Film,
  LayoutGrid,
  Pencil,
  Settings2,
  TriangleAlert,
} from "lucide-react";
import { isEditorBusy, useStudio, playerRef } from "@/lib/store";
import {
  flushPendingSave,
  listSessions,
  loadSession,
  takeServerCopy,
  type SessionMeta,
} from "@/lib/persist";
import { fmtClock } from "@/lib/ass";
import { FONT_OPTIONS, fontWeightFor } from "@/lib/types";
import { ImportScreen } from "@/components/ImportScreen";
import { useSetup } from "@/lib/setup";
import { FirstPreview } from "@/components/setup/FirstPreview";
import { Player } from "@/components/Player";
import { useChatMode, usePageNeeds } from "@/lib/chat-mode";
import { TranscriptPanel } from "@/components/TranscriptPanel";
import { Timeline } from "@/components/Timeline";
import { ClipBar } from "@/components/ClipBar";
import { StylePanel } from "@/components/StylePanel";
import { ExportDialog } from "@/components/ExportDialog";
import { HelpDialog } from "@/components/HelpDialog";
import { ProjectSetupDialog } from "@/components/ProjectSetupDialog";
import { ProjectSettingsDialog } from "@/components/ProjectSettingsDialog";
import { AppBar } from "@/components/AppBar";
import { confirmDiscardUnsavedProject, guardLeaveLink } from "@/lib/persistence-guard";
import { PersistenceBadge } from "@/components/PersistenceStatus";
import { canChange, useAuth, useMe } from "@/lib/auth";
import { itemActionsFor } from "@/lib/plugin";
import { webPlugins } from "@/plugins.gen";

/** Buttons a plug-in puts on the open project (itemActions.captions in its web.tsx), gated per account. `onRun` gets the project's id. */
function ProjectActions() {
  const me = useMe();
  const projectId = useStudio((s) => s.projectId);
  // a plug-in's button may change the project (Read accounts see none)
  if (!projectId || !canChange(me, "captions")) return null;
  return itemActionsFor(me, webPlugins, "captions").map((a) => (
    <button
      key={a.label}
      type="button"
      onClick={() => void a.onRun(projectId)}
      className="flex items-center gap-1.5 rounded-md border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
    >
      {a.icon ? <a.icon className="h-3.5 w-3.5" /> : null} {a.label}
    </button>
  ));
}

/** Header dropdown: jump between saved projects or back to all projects. */
function ProjectSwitcher() {
  const fileName = useStudio((s) => s.fileName);
  const projectId = useStudio((s) => s.projectId);
  const reset = useStudio((s) => s.reset);
  const [open, setOpen] = useState(false);
  // the projects list's saved copy (ImportScreen's key): the menu opens full, and reads again underneath
  const { items: sessions, refresh } = useCachedList<SessionMeta>("caption-projects", listSessions, { topic: "projects" });
  const [busy, setBusy] = useState(false);

  const toggle = () => {
    if (!open) void refresh().catch(() => {});
    setOpen(!open);
  };

  const switchTo = async (id: string) => {
    setOpen(false);
    if (id === projectId || busy) return;
    if (!(await confirmDiscardUnsavedProject("Switch projects"))) return;
    setBusy(true);
    await flushPendingSave();
    await loadSession(id);
    setBusy(false);
  };

  const goHome = async () => {
    setOpen(false);
    if (!(await confirmDiscardUnsavedProject("Leave this project"))) return;
    await flushPendingSave();
    reset();
  };

  return (
    <div className="relative">
      <button
        onClick={toggle}
        title="Switch project"
        className="flex max-w-[min(36vw,16rem)] items-center gap-1 rounded-md px-1.5 py-1 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
      >
        <span className="truncate">{busy ? "Opening…" : fileName}</span>
        <ChevronDown className="h-3 w-3 shrink-0" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute left-0 top-full z-50 mt-1 w-80 rounded-lg border border-zinc-700 bg-zinc-900 py-1 shadow-2xl">
            <button
              onClick={goHome}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-zinc-300 hover:bg-zinc-800"
            >
              <LayoutGrid className="h-3.5 w-3.5 text-zinc-500" /> All projects
            </button>
            {sessions.length > 0 && (
              <div className="my-1 border-t border-zinc-800" />
            )}
            <div className="max-h-64 overflow-y-auto">
              {sessions.map((s) => (
                <button
                  key={s.id}
                  onClick={() => switchTo(s.id)}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-zinc-800"
                >
                  <Film className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs text-zinc-200">
                      {s.name}
                    </span>
                    <span className="block text-[10px] text-zinc-500">
                      {new Date(s.updatedAt).toLocaleString()}
                      {s.duration > 0 && <> · {fmtClock(s.duration)}</>}
                    </span>
                  </span>
                  {s.id === projectId && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-violet-400" />
                  )}
                </button>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** The switcher plus a pencil that turns the project name into an input. */
function ProjectName() {
  const editable = canChange(useMe(), "captions");
  const fileName = useStudio((s) => s.fileName);
  const setFileName = useStudio((s) => s.setFileName);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  if (editing) {
    const commit = () => {
      setFileName(draft);
      setEditing(false);
    };
    return (
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          else if (e.key === "Escape") setEditing(false);
        }}
        maxLength={120}
        className="w-64 rounded-md border border-violet-500 bg-zinc-900 px-2 py-1 text-xs text-zinc-100 outline-none"
      />
    );
  }
  return (
    <div className="group flex items-center">
      <ProjectSwitcher />
      {editable && (
        <button
          onClick={() => {
            setDraft(fileName);
            setEditing(true);
          }}
          title="Rename project"
          className="rounded p-1 text-zinc-600 opacity-0 transition-opacity hover:bg-zinc-800 hover:text-zinc-200 focus-visible:opacity-100 group-hover:opacity-100"
        >
          <Pencil className="h-3 w-3" />
        </button>
      )}
    </div>
  );
}

function TabConflictBanner() {
  const tabConflict = useStudio((s) => s.tabConflict);
  if (!tabConflict) return null;
  return (
    <span
      title="Caption Studio is open in another tab, and each tab's saves overwrite the other's"
      className="flex items-center gap-1 rounded border border-red-500/40 bg-red-500/10 px-1.5 py-0.5 text-[11px] text-red-400"
    >
      <TriangleAlert className="h-3 w-3" /> Open in 2 tabs · close one
    </span>
  );
}

const MIN_TRANSCRIPT_W = 420;
const TRANSCRIPT_W_KEY = "cap-transcript-width";
/** The transcript at its least, the style panel and a player wide enough for an upright video. */
const EDITOR_NEEDS = 960;
/** Room to keep for the player + style panel when dragging the divider. */
const RESERVED_W = 600;

export default function Home() {
  const navigate = useNavigate();
  const location = useLocation();
  const [missing, setMissing] = useState(false);
  const [full, setFull] = useState(false);
  const [original, setOriginal] = useState(false);
  const projectId = useStudio((s) => s.projectId);
  const first = useSetup((s) => s.view?.first);
  const task = first?.task;
  useEffect(() => { setOriginal(false); setFull(false); }, [projectId]);
  const projectLibraryRequested =
    new URLSearchParams(location.search).get("view") === "projects";
  // /captions?project=<id>: open that project (Review's "Caption Studio"). With &clip=<id> it is read again from the
  // server and opens on that clip: a clip that was just added to it from outside this page (addEditedClip, api/projects.ts)
  const projectRequested = new URLSearchParams(location.search).get("project");
  const clipRequested = new URLSearchParams(location.search).get("clip");
  useEffect(() => {
    if (!projectRequested) return;
    navigate("/captions", { replace: true });
    if (
      useStudio.getState().projectId === projectRequested &&
      !clipRequested
    ) {
      // already open: untouched, it takes what the server has made for it since
      void takeServerCopy(projectRequested);
      return;
    }
    void (async () => {
      if (!(await confirmDiscardUnsavedProject("Open another project"))) return;
      await flushPendingSave();
      if (
        await loadSession(projectRequested, { server: !!clipRequested })
      ) {
        if (clipRequested)
          useStudio.getState().switchClip(clipRequested);
        useStudio.setState({ projectLibraryOpen: false });
      } else setMissing(true);
    })();
  }, [navigate, projectRequested, clipRequested]);
  // the project left open (this device's last one, or the one open at a switch) is another workspace's: the list
  // shows instead. It stays loaded, so nothing unsaved is lost, and opening it by its link still works
  const workspace = useSyncExternalStore(onWorkspaceChange, currentWorkspace);
  useEffect(() => {
    const { projectId: open, serverProjectReady } = useStudio.getState();
    if (!open || !serverProjectReady || projectRequested) return;
    let live = true;
    void fetch("/api/projects")
      .then((r) => (r.ok ? (r.json() as Promise<{ id: string }[]>) : null))
      .then((list) => {
        if (live && list && useStudio.getState().projectId === open && !list.some((p) => p.id === open))
          useStudio.getState().openProjectLibrary();
      })
      .catch(() => {});
    return () => {
      live = false;
    };
    // the workspace only: a project opened here afterwards is this workspace's choice
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace]);
  useEffect(() => {
    if (!projectLibraryRequested) return;
    useStudio.getState().openProjectLibrary();
    // Consume the request after recording it in the store. Project selection
    // can then close the library normally without the query reopening it.
    navigate("/captions", { replace: true });
  }, [navigate, projectLibraryRequested]);
  // warm every caption font up front — fonts otherwise load on first
  // use, so captions paint in a fallback face and visibly swap once the
  // file arrives (again on every font switch in the style panel)
  useEffect(() => {
    for (const f of FONT_OPTIONS) {
      const w = fontWeightFor(f.family);
      void document.fonts.load(`${w} 16px "${f.family}"`);
    }
  }, []);

  const videoUrl = useStudio((s) => s.videoUrl);
  const projectLibraryOpen = useStudio((s) => s.projectLibraryOpen);
  const cues = useStudio((s) => s.cues);
  const texts = useStudio((s) => s.texts);
  const reset = useStudio((s) => s.reset);
  const importFiles = useStudio((s) => s.importFiles);
  const setupPending = useStudio((s) => s.setupPending);
  const editorBusy = useStudio(isEditorBusy);
  const editable = canChange(useMe(), "captions");
  const guided = editable && task?.kind === "captions" && task.id === projectId && first?.workspace === (workspace ?? null);
  const focused = guided && !full;
  const [exportOpen, setExportOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [transcriptW, setTranscriptW] = useState(() => {
    const saved = Number(localStorage.getItem(TRANSCRIPT_W_KEY));
    return Number.isFinite(saved) && saved > MIN_TRANSCRIPT_W
      ? saved
      : MIN_TRANSCRIPT_W;
  });

  // The editor needs its three columns: beside the chats (chat mode) it asks for that much and the chats give way. The
  // transcript's kept width was dragged in a full window: it never takes the player's room in a narrower page.
  const editing = !(projectLibraryRequested || projectLibraryOpen || !videoUrl);
  usePageNeeds(editing ? EDITOR_NEEDS : 0);
  const pane = useChatMode((s) => s.pane);
  const shownTranscriptW = pane ? Math.max(MIN_TRANSCRIPT_W, Math.min(transcriptW, pane - RESERVED_W)) : transcriptW;

  const backToToolset = (e: React.MouseEvent<HTMLAnchorElement>) =>
    guardLeaveLink(e, "Leave this project", navigate);

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = transcriptW;
    let latest = startW;
    const onMove = (ev: PointerEvent) => {
      latest = Math.min(
        Math.max(MIN_TRANSCRIPT_W, startW + ev.clientX - startX),
        Math.max(MIN_TRANSCRIPT_W, window.innerWidth - RESERVED_W),
      );
      setTranscriptW(latest);
    };
    const onUp = () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      localStorage.setItem(TRANSCRIPT_W_KEY, String(latest));
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // another handler (e.g. caption-box nudging) already claimed this key
      if (e.defaultPrevented) return;
      // Read: the keys that change the project (undo, redo, delete) do nothing
      const mayEdit = canChange(useAuth.getState().me, "captions");
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if ((e.target as HTMLElement)?.isContentEditable) return;
      if (isEditorBusy(useStudio.getState()) && !(e.code === "Space" && useStudio.getState().previewProject === useStudio.getState().projectId)) {
        e.preventDefault();
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        toggleCaptionPlayback();
      } else if (e.code === "ArrowLeft" || e.code === "ArrowRight") {
        // a frame, Shift a second, paused: Review's keys
        e.preventDefault();
        const st = useStudio.getState();
        const step = e.shiftKey ? 1 : 1 / st.fps;
        playerRef.video?.pause();
        st.setPlaying(false);
        st.seek(st.currentTime + (e.code === "ArrowRight" ? step : -step));
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && mayEdit) {
        e.preventDefault();
        if (e.shiftKey) useStudio.getState().redoEdit();
        else useStudio.getState().undoEdit();
      } else if (
        (e.key === "Delete" || e.key === "Backspace") &&
        mayEdit &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        // typing in the inline editor never lands here — the textarea
        // target is filtered above, so a selected text is safe to delete
        const st = useStudio.getState();
        if (st.selectedTextId != null) {
          e.preventDefault();
          st.deleteText(st.selectedTextId);
        }
      } else if (e.key === "?") {
        e.preventDefault();
        setHelpOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (missing) return <div className="grid h-screen place-content-center gap-4 text-center">
    <p>This project couldn’t open. Check the connection and the original file.</p>
    <button onClick={() => navigate("/")}>Back to Home</button>
    <button onClick={() => navigate("/?setup=start")}>Make another video</button>
  </div>;
  if (!editing) {
    return <ImportScreen />;
  }

  return (
    <div
      aria-busy={editorBusy}
      data-fills-window
      className="relative isolate flex h-screen flex-col bg-zinc-950 text-zinc-200"
    >
      {/* top bar */}
      <AppBar
        tool="Caption Studio"
        onHome={backToToolset}
        trail={
          <span className="flex min-w-0 items-center gap-3 font-normal">
            <ProjectName />
            <PersistenceBadge />
            <TabConflictBanner />
          </span>
        }
        className="bg-zinc-925"
      >
          {guided && full && <button onClick={() => setFull(false)}>Simple controls</button>}
          {editable && !focused && (
            <button
              onClick={() => setSettingsOpen(true)}
              title="Project settings"
              className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-50"
            >
              <Settings2 className="h-4 w-4" />
            </button>
          )}
          <button
            onClick={() => setHelpOpen(true)}
            title="Shortcuts (?)"
            className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-50"
          >
            <CircleHelp className="h-4 w-4" />
          </button>
          {editable && !focused && (
          <label className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800">
            <FilePlus2 className="h-3.5 w-3.5" /> New project
            <input
              type="file"
              multiple
              accept="video/*,.mkv,.mov,.mp4,.webm,.m4v"
              className="hidden"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = "";
                if (files.length)
                  void confirmDiscardUnsavedProject("Start a new project").then((yes) => {
                    if (!yes) return;
                    reset();
                    importFiles(files);
                  });
              }}
            />
          </label>
          )}
          {!focused && <ProjectActions />}
          <button
            onClick={() => setExportOpen(true)}
            disabled={editorBusy || (cues.length === 0 && texts.length === 0)}
            className="flex items-center gap-1.5 rounded-md bg-violet-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5" /> {focused ? "Export MP4" : "Export"}
          </button>
      </AppBar>

      {/* main area */}
      <div className="flex min-h-0 flex-1">
        {!focused && <>
        <div style={{ width: shownTranscriptW }} className="shrink-0">
          <TranscriptPanel />
        </div>
        <div
          onPointerDown={startResize}
          onDoubleClick={() => {
            setTranscriptW(MIN_TRANSCRIPT_W);
            localStorage.removeItem(TRANSCRIPT_W_KEY);
          }}
          title="Drag to resize the transcript — double-click to reset"
          className="-ml-1 w-1.5 shrink-0 cursor-col-resize hover:bg-violet-500/50 active:bg-violet-500/70"
        />
        </>}
        <div className="min-w-0 flex-1 p-3">
          <Player first={focused} original={focused && original} />
        </div>
        {/* Read: the style panel and the timeline stay looked at, not changed (inert: no clicks, no keys) */}
        {focused ? <FirstPreview key={task.id} sample={task.sample} compare={setOriginal} original={original} full={() => { setOriginal(false); setFull(true); }} /> :
          <div inert={editable ? undefined : true} className="contents"><StylePanel /></div>}
      </div>

      {/* clip pool + timeline */}
      {!focused && <>
      <ClipBar />
      <div inert={editable ? undefined : true} className="contents">
        <Timeline />
      </div>

      </>}
      {editorBusy && !focused && (
        <div
          aria-hidden="true"
          className="absolute inset-0 z-40 cursor-wait bg-zinc-950/45"
        />
      )}

      {setupPending && <ProjectSetupDialog />}
      {settingsOpen && (
        <ProjectSettingsDialog onClose={() => setSettingsOpen(false)} />
      )}
      {exportOpen && <ExportDialog first={focused} onClose={() => setExportOpen(false)} />}
      {helpOpen && <HelpDialog onClose={() => setHelpOpen(false)} />}
    </div>
  );
}
