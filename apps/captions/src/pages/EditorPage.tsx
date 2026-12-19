import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { canChange, useMe } from "@/lib/auth";
import { byProject } from "@/lib/by-project";
import { useFirstCreation } from "@/lib/first-task";
import { useWorkspace } from "@/lib/workspace";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { Check, ChevronRight, Clapperboard, Folder, Loader2, PanelLeft, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { EditSummary } from "@contracts/editor";
import { MAX_MOMENTS, MAX_VERSIONS, MOMENT_SHAPES, type MomentShape } from "@contracts/editor";
import type { AnimationStylesView, EditingStylesView, StyleProposal } from "@contracts/editor-styles";
import type { AssetCard, Collection, LibrarySummary } from "@contracts/library";
import { AppBar } from "@/components/AppBar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "@/components/ui/context-menu";
import { droppedFiles, isMediaFile } from "@/components/assistant/draft";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { showAssistantNotice, useAssistant } from "@/lib/assistant";
import { createEdit, createEmpty, deleteEdit, footageTarget, listAnimationStyles, listEdits, listStyles, openOf, patchEdit, restoreEdit, runEdit, timelineOf } from "@/lib/editor";
import { changeFolderItems, getAsset, listAssets, listCollections, listLibraries, macIndexOnly, uploadFile } from "@/lib/library";
import { ImportCancelledError, importPlace } from "@/pages/library/Import";
import { useCachedLoad } from "@/lib/local-cache";
import { cn } from "@/lib/utils";
import { readiness } from "@contracts/tools";
import { confirmHeavy, openToolSetup, useSetup } from "@/lib/setup";
import { EditorDefaultsButton } from "@/components/settings/EditorDefaultsDialog";
import { FootageFolderCard } from "@/components/FootageFolderCard";
import { Picture } from "@/components/Picture";
import { AccountAvatar } from "@/components/settings/AccountSection";
import { BrowseBar, NewFolderButton, TrashLink } from "@/components/browse/Bar";
import { FolderTrail, ToolFolderCards, ToolFolderRows, ToolFolderSidebar } from "@/components/browse/ToolFolders";
import { askRename } from "@/components/browse/browse";
import { useToolFolders, type ToolFoldersState } from "@/lib/folders";
import { FolderGrid, GridFrame, ItemCard } from "@/components/browse/Grid";
import { undoable } from "@/lib/undo";
import { byName, matches, persistSort, storedSort, useBrowseView } from "@/components/browse/views";
import { AnimationStyles, type OpenAnimation } from "./editor/AnimationStyles";
import { CleanupDialog, EditorTrashView } from "./editor/CleanupDialog";
import { EditingStyles, StyleSheet, SuggestButton, type OpenStyle } from "./editor/EditingStyles";
import { FirstWay } from "./editor/FirstWay";
import { useNarration } from "./editor/useNarration";
import { FromScript } from "./editor/FromScript";
import { ProjectPage } from "./editor/ProjectView";

/**
 * Editor (/editor): the edits I made (a workspace owner: the members' too), grouped in projects, and New project:
 * footage picked from the Media Library or dropped on the page, what the video should be, Start. A project's page
 * (/editor/p/:folder) and an edit's (/editor/:id) show its versions; a version's timeline is /editor/:id/:draft.
 * Videos and recordings dropped anywhere on the Edits tab open New project with them in it; a dropped folder gives the
 * ones inside it.
 */

/** The videos and recordings of a drop or a file choice; a browser's own list is gone after the event, so this is read at once. */
const footageOf = (files: FileList | null | undefined): File[] => Array.from(files ?? []).filter(isMediaFile);

/**
 * A first style is set up by talking to the assistant: its question shows in the chat, and the next message carries
 * which style it is about (the quote the assistant is told the person pointed at), so the AI saves it with its own
 * tool and the style's sheet opens (api/mcp-tools/editor-styles.ts). Nothing is sent until the person writes.
 */
const STYLE_CHAT = {
  editing: { about: "New editing style", ask: "Describe how you like your videos edited: the pace, what stays in and what goes, how long, how many versions. Say it your way and I'll set up the style." },
  animation: { about: "New animation style", ask: "Describe the animation style you want, and drop in pictures of animations you like. Say it your way and I'll set up the style." },
  suggest: { about: "Suggest a style", ask: "Paste a link to a video whose style you like, or name one in your Media Library. I'll look at it and suggest a style for you to keep or change." },
} as const;
function styleChat(kind: keyof typeof STYLE_CHAT): void {
  useAssistant.getState().setQuote(STYLE_CHAT[kind].about);
  showAssistantNotice({ text: STYLE_CHAT[kind].ask });
}
const fileDrag = (e: { dataTransfer: DataTransfer | null }) => !!e.dataTransfer?.types.includes("Files");

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const SORTS = ["recent", "name"] as const;
const SORT_KEY = "editor:sort";
export const thumb = (versionId: string) => `/api/library/media/${versionId}/thumb`;

const STATE_TONE: Record<string, string> = {
  queued: "bg-zinc-500/15 text-zinc-500",
  running: "bg-sky-500/15 text-sky-500",
  done: "bg-emerald-500/15 text-emerald-500",
  failed: "bg-red-500/15 text-red-500",
  needs_key: "bg-amber-500/15 text-amber-600",
  stopped: "bg-zinc-500/15 text-zinc-500",
};
export const STATE_LABEL: Record<string, string> = { queued: "Queued", running: "Running", done: "Done", failed: "Failed", needs_key: "Needs setup", stopped: "Stopped" };

export function StateBadge({ state }: { state: string }) {
  return <Badge className={cn("border-transparent", STATE_TONE[state])}>{STATE_LABEL[state] ?? state}</Badge>;
}

/** Who made an edit, by picture and name (EditSummary.maker: sent where the workspace has a team). */
export function Maker({ maker, className }: { maker: NonNullable<EditSummary["maker"]>; className?: string }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      <AccountAvatar picture={maker.picture} initial={maker.name.slice(0, 1)} className="h-4 w-4 text-[9px]" />
      <span className="truncate">{maker.name}</span>
    </span>
  );
}

export default function EditorPage() {
  // /editor/p/<folder>: a project, every edit of one video (pages/editor/ProjectView.tsx)
  const { folder: projectFolder } = useParams();
  if (projectFolder) return <ProjectPage key={projectFolder} folder={projectFolder} />;
  return <EditorList />;
}

/** The project's name and its edits' ids, newest change first (null while the list loads; ids [] for a folder that is gone). */
export function useProjectEdits(folderId: string): { name: string; ids: string[] } | null {
  const edits = useCachedLoad<EditSummary[]>("/api/editor", listEdits).data;
  const folders = useToolFolders("editor", edits ?? [], "");
  if (!edits) return null;
  return { name: folders.options(null).find((o) => o.id === folderId)?.name ?? "", ids: folders.inside(folderId).map((e) => e.id) };
}

export const projectUrl = (folderId: string) => `/editor/p/${folderId}`;
/** An edit's picture: its newest version's still in Review, else its first clip's. */
const pictureOf = (e: EditSummary) => (e.still ? `/api/review/assets/${e.still.asset}/v/${e.still.n}/thumb` : e.sources[0] ? thumb(e.sources[0]) : undefined);
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
const versionsText = (n: number) => `${n} ${n === 1 ? "version" : "versions"}`;

/**
 * The Editor's list (/editor): a project is the folder that holds every edit of one video (the server files them,
 * api/editor/projects.ts), shown first, then the edits in none. The folders in a sidebar, search, sort, cards or rows.
 * A project opens its own page (/editor/p/<folder>), an edit its page, and a timeline cut by hand that timeline
 * (openOf). Right-click an edit: Open timeline, Show versions, Move to, Rename, Delete (Undo); a project: Rename,
 * Delete (its edits too; Undo brings all back).
 */
function EditorList() {
  // Read (Settings → Team → Access): edits and styles open to look at; nothing is created, moved, dropped in or changed
  const editable = canChange(useMe(), "editor");
  const navigate = useNavigate();
  const [makingEmpty, setMakingEmpty] = useState(false);
  // the saved list paints at once; a step that moves (the server's worker, a device) reads it again: lib/local-cache
  const list = useCachedLoad<EditSummary[]>("/api/editor", listEdits);
  // each workspace keeps its own edits apart: the page has only the current workspace's
  const project = useWorkspace((s) => s.currentProjectId);
  const split = useMemo(() => byProject(list.data ?? [], project), [list.data, project]);
  const edits = list.data ? split.here : null;
  const error = edits ? null : list.error || null;
  // /editor?new=1&folder=<Media Library folder id>&name=<name>: New project opens with them (the assistant's "Change the setup")
  const [params, setParams] = useSearchParams();
  // a page that hands clips over (the Screen Recorder's Send to Editor) puts them in the navigation's state: picked
  const handed = (useLocation().state as { pick?: Picked[] } | null)?.pick;
  const start = params.get("new") ? { folder: params.get("folder") ?? "", name: params.get("name") ?? "", pick: handed } : undefined;
  const [creating, setCreating] = useState(!!start && editable);
  // footage dropped on the page: New project opens and takes it
  const [dropped, setDropped] = useState<File[]>([]);
  const [over, setOver] = useState(false);
  const [view, setView] = useBrowseView("editor");
  const [find, setFind] = useState("");
  const [sort, setSort] = useState(() => storedSort(SORT_KEY, SORTS));
  // Made by: one chip per person who made an edit here, once there are two ("" = anyone)
  const [madeBy, setMadeBy] = useState("");
  const makers = useMemo(() => {
    const n = new Map<string, { name: string; count: number }>();
    for (const e of edits ?? []) if (e.maker) n.set(e.createdBy, { name: e.maker.name, count: (n.get(e.createdBy)?.count ?? 0) + 1 });
    return n.size > 1 ? [...n].map(([id, m]) => ({ id, label: m.name, count: m.count })) : [];
  }, [edits]);
  const by = makers.some((m) => m.id === madeBy) ? madeBy : "";
  // the open folder's edits (every folder's when searching); the server sends them newest change first
  // deleting a project deletes its edits too; Undo brings them back with it
  const folders = useToolFolders("editor", edits ?? [], find, true, { del: deleteEdit, restore: restoreEdit, changed: () => list.refresh().catch(() => {}), noun: "edit" });
  const shown = folders.here.filter((e) => matches(find, e.name) && (!by || e.createdBy === by)).sort((a, b) => (sort === "name" ? byName(a, b) : 0));
  const anything = !!edits?.length || folders.folders.length > 0 || !!folders.open;
  const firstPicture = (id: string) => {
    const e = edits?.find((x) => x.id === id);
    return e && pictureOf(e);
  };
  const projectMeta = (fid: string) => {
    const inside = folders.inside(fid);
    if (!inside.length) return "Empty";
    return `${versionsText(inside.reduce((n, e) => n + (e.versionCount ?? 0), 0))} · ${day(Math.max(...inside.map((e) => e.updatedAt)))}`;
  };
  const fail = (e: unknown) => toast.error(message(e));
  const newTimeline = async () => {
    if (makingEmpty) return;
    setMakingEmpty(true);
    try {
      const made = await createEmpty({});
      navigate(`/editor/${made.id}/${made.draft}`);
    } catch (e) {
      fail(e);
      setMakingEmpty(false);
    }
  };
  const act: EditActions = {
    folders,
    editable,
    rename: async (e) => {
      const name = await askRename("Rename edit", e.name);
      if (name && name !== e.name) await patchEdit(e.id, { name }).then(() => list.refresh(), fail);
    },
    remove: (e) =>
      void deleteEdit(e.id).then(() => {
        void list.refresh();
        undoable("edit deleted", () => restoreEdit(e.id).then(() => list.refresh(), fail));
      }, fail),
  };
  // the person's editing styles: the second tab (/editor?tab=styles), and New project's Style select. `own`: it is read again after this window's own saves
  const styleList = useCachedLoad<EditingStylesView>("/api/editor/styles", listStyles, { own: true });
  const [openStyle, setOpenStyle] = useState<OpenStyle>(null);
  const [openProposal, setOpenProposal] = useState<StyleProposal | null>(null);
  // the person's animation styles: the third tab (/editor?tab=animation)
  const animationList = useCachedLoad<AnimationStylesView>("/api/editor/animation-styles", listAnimationStyles, { own: true });
  const [openAnimation, setOpenAnimation] = useState<OpenAnimation>(null);
  const asked = params.get("tab");
  const tab = asked === "styles" || asked === "animation" ? asked : "edits";
  const trash = tab === "edits" && params.get("trash") === "1";
  const [cleanupOpen, setCleanupOpen] = useState(false);
  // an AI answers in the assistant: a first style is set up by talking to it
  const chat = useAssistant((s) => s.connected);
  // /editor?tab=styles|animation&style=<id> opens that style's sheet (the assistant, after it saved one). The style is
  // read from the server then, never from the saved list, so the sheet shows what was just saved; then the address is
  // the tab's own again
  const wanted = tab === "edits" ? null : params.get("style");
  // /editor?tab=styles&proposal=<id>: a suggestion's sheet (the assistant, after it suggested one)
  const wantedProposal = tab === "styles" ? params.get("proposal") : null;
  useEffect(() => {
    if (!wantedProposal) return;
    let live = true;
    const done = () => live && setParams({ tab }, { replace: true });
    void listStyles().then((v) => {
      const found = v.proposals?.find((x) => x.id === wantedProposal);
      if (live && found) setOpenProposal(found);
      void styleList.refresh();
      done();
    }, done);
    return () => void (live = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantedProposal]);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const done = () => live && setParams({ tab }, { replace: true });
    if (tab === "styles")
      void listStyles().then((v) => {
        const found = v.styles.find((x) => x.id === wanted);
        if (live && found) setOpenStyle(found);
        void styleList.refresh();
        done();
      }, done);
    else
      void listAnimationStyles().then((v) => {
        const found = v.styles.find((x) => x.id === wanted);
        if (live && found) setOpenAnimation(found);
        void animationList.refresh();
        done();
      }, done);
    return () => void (live = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, tab]);
  // on the window, so a file let go beside the dialog or on the dimmed page is taken too and never opens in the window
  useEffect(() => {
    if (tab !== "edits") return;
    // lit while files are over the window: each dragover keeps it on for half a second (a leave is not told apart
    // from moving between two elements in every browser), so it goes out by itself after a leave or a drop
    let out: ReturnType<typeof setTimeout> | undefined;
    const onOver = (e: DragEvent) => {
      if (!fileDrag(e)) return;
      e.preventDefault();
      if (!editable) return;
      setOver(true);
      clearTimeout(out);
      out = setTimeout(() => setOver(false), 500);
    };
    const onDrop = (e: DragEvent) => {
      if (!fileDrag(e) || !e.dataTransfer) return;
      e.preventDefault();
      setOver(false);
      if (!editable) return;
      // a dropped folder is opened into its files; the drop's list is read before the first wait
      void droppedFiles(e.dataTransfer).then(({ files }) => {
        const footage = files.filter(isMediaFile);
        if (!footage.length) return void toast("No video or recording dropped");
        setDropped(footage);
        setCreating(true);
      });
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      clearTimeout(out);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, [tab]);
  // one row above every tab's body, so the tabs stay put when the body under them changes
  const screen = (bar: ReactNode, body: ReactNode) => (
    <Tabs value={tab} onValueChange={(t) => setParams(t === "edits" ? {} : { tab: t })} className="min-h-dvh gap-0">
      {bar}
      <TabsList aria-label="Editor" className="ml-4 mt-4 sm:ml-6">
        <TabsTrigger value="edits">Edits</TabsTrigger>
        <TabsTrigger value="styles">Editing styles</TabsTrigger>
        <TabsTrigger value="animation">Animation styles</TabsTrigger>
      </TabsList>
      {["edits", "styles", "animation"].map((value) => (
        <TabsContent key={value} value={value} className="data-[state=active]:flex data-[state=active]:flex-col">
          {tab === value && body}
        </TabsContent>
      ))}
    </Tabs>
  );

  if (tab === "animation") {
    return screen(
    <AppBar tool="Editor">
      {editable && !!animationList.data?.styles.length && (
        <Button size="sm" onClick={() => setOpenAnimation("new")}>
          <Plus className="h-4 w-4" />
          New animation style
        </Button>
      )}
    </AppBar>,
    <main className="flex w-full flex-1 flex-col gap-3 px-4 pb-4 pt-3 sm:px-6">
      {animationList.data && <AnimationStyles styles={animationList.data.styles} open={openAnimation} onOpen={setOpenAnimation} onChanged={animationList.refresh} onChat={chat ? () => styleChat("animation") : undefined} editable={editable} />}
      {!animationList.data && animationList.error && <p className="text-sm text-red-400">{animationList.error}</p>}
    </main>,
  );
}

// only one tab is drawn at a time: the styles tab has its own bar button and nothing of the edits list
if (tab === "styles") {
  return screen(
    <AppBar tool="Editor">
      {editable && <SuggestButton onMade={(p) => void styleList.refresh().then(() => setOpenProposal(p))} onVideo={chat ? () => styleChat("suggest") : undefined} />}
      {editable && !!styleList.data?.styles.length && (
        <Button size="sm" onClick={() => setOpenStyle("new")}>
          <Plus className="h-4 w-4" />
          New editing style
        </Button>
      )}
    </AppBar>,
    <main className="flex w-full flex-1 flex-col gap-3 px-4 pb-4 pt-3 sm:px-6">
      {styleList.data && (
        <EditingStyles
          styles={styleList.data.styles}
          open={openStyle}
          onOpen={setOpenStyle}
          onChanged={styleList.refresh}
          onChat={chat ? () => styleChat("editing") : undefined}
          defaultId={styleList.data.default ?? null}
          proposals={styleList.data.proposals}
          proposal={openProposal}
          onProposal={setOpenProposal}
          editable={editable}
        />
      )}
      {!styleList.data && styleList.error && <p className="text-sm text-red-400">{styleList.error}</p>}
    </main>,
  );
}

if (trash) {
  return (
    <div className="flex min-h-dvh flex-col">
      <AppBar tool="Editor" to="/editor" trail="Trash" workspace />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-5 sm:px-6">
        <EditorTrashView projectId={project} editable={editable} onChanged={() => void list.refresh()} />
      </main>
    </div>
  );
}

const sidebar = <ToolFolderSidebar state={folders} top="All edits" />;
return screen(
    <AppBar tool="Editor" workspace>
      {editable && (
        <Button size="sm" variant="outline" onClick={() => setCleanupOpen(true)}>
          <Trash2 className="h-4 w-4" />
          Clean up
        </Button>
      )}
      <TrashLink to="/editor?trash=1" title="Trash" />
      {editable && <EditorDefaultsButton slots={["grade"]} />}
    </AppBar>,
    <>
      <div className="flex w-full flex-1">
        {/* stays put while the list scrolls, with its own scroll (the Media Library's sidebar) */}
        {anything && (
          <aside aria-label="Projects" className="sticky top-[var(--bar-h)] hidden max-h-[calc(100dvh-var(--bar-h))] w-60 shrink-0 overflow-y-auto border-r border-zinc-500/15 px-3 py-4 [scrollbar-gutter:stable] lg:block">
            {sidebar}
          </aside>
        )}
        <main className={cn("flex min-w-0 flex-1 flex-col gap-3 px-4 pb-4 pt-3 sm:px-6", over && anything && "rounded-xl bg-violet-500/10")}>
          {edits === null && !error && <GridFrame size="small" count={4} />}
          {!editable && edits && !find.trim() && !by && !shown.length && !folders.folders.length && (
            <p className="py-16 text-center text-sm text-zinc-500">No edits</p>
          )}
          {editable && edits?.length === 0 && !anything && (
            <div className={cn("flex flex-col items-center gap-3 rounded-xl border border-dashed py-16 text-center transition-colors", over ? "border-violet-500 bg-violet-500/10" : "border-zinc-500/30")}>
              <Clapperboard className="h-6 w-6 text-zinc-500" aria-hidden="true" />
              <p className="hidden text-sm font-medium sm:block">Drop footage here</p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button size="sm" variant="outline" disabled={makingEmpty} onClick={() => void newTimeline()}>
                  <Clapperboard className="h-4 w-4" />
                  Empty timeline
                </Button>
                <Button size="sm" onClick={() => setCreating(true)}>
                  <Plus className="h-4 w-4" />
                  New project
                </Button>
              </div>
            </div>
          )}
          {anything && (
            <BrowseBar
              search={{ value: find, onChange: setFind, placeholder: "Search edits (⌘K)" }}
              chips={makers.length ? { value: by, onChange: setMadeBy, options: [{ id: "", label: "Made by anyone" }, ...makers] } : undefined}
              sort={{
                value: sort,
                onChange: (v) => {
                  setSort(v);
                  persistSort(SORT_KEY, v);
                },
                label: "Sort edits",
                options: [
                  { id: "recent", label: "Recent" },
                  { id: "name", label: "Name" },
                ],
              }}
              view={{ value: view, onChange: setView }}
              tools={
                <Sheet>
                  <SheetTrigger asChild>
                    <Button size="sm" variant="outline" className="h-8 gap-1.5 lg:hidden">
                      <PanelLeft className="h-3.5 w-3.5" /> Projects
                    </Button>
                  </SheetTrigger>
                  <SheetContent side="left" className="w-72 overflow-y-auto p-3 pt-12">
                    <SheetTitle className="sr-only">Projects</SheetTitle>
                    {sidebar}
                  </SheetContent>
                </Sheet>
              }
            >
              {editable && <NewFolderButton onClick={() => void folders.newFolder()} />}
              {editable && (
                <Button size="sm" variant="outline" className="h-8" disabled={makingEmpty} aria-label="Empty timeline" title="Empty timeline" onClick={() => void newTimeline()}>
                  <Clapperboard className="h-3.5 w-3.5" /> <span className="hidden sm:inline">Empty timeline</span>
                </Button>
              )}
              {editable && (
                <Button size="sm" className="h-8" onClick={() => setCreating(true)}>
                  <Plus className="h-4 w-4" /> <span className="hidden sm:inline">New project</span>
                </Button>
              )}
            </BrowseBar>
          )}
          <FolderTrail state={folders} top="All edits" />
          {(find.trim() || by) && shown.length === 0 && folders.folders.length === 0 && <p className="py-16 text-center text-sm text-zinc-500">No matches</p>}
          {(shown.length > 0 || folders.folders.length > 0) && view === "grid" && (
            <FolderGrid size="small">
              <ToolFolderCards state={folders} pictureOf={firstPicture} open={projectUrl} metaOf={(f) => projectMeta(f.id)} />
              {shown.map((e) => (
                <EditMenu key={e.id} e={e} act={act}>
                  <div>
                    <ItemCard
                      to={openOf(e, editable)}
                      picture={pictureOf(e)}
                      icon={Clapperboard}
                      name={e.name}
                      meta={<EditMeta e={e} />}
                      badge={e.last && <StateBadge state={e.last.stopped ? "stopped" : e.last.state} />}
                      drag={editable ? folders.drag(e.id) : undefined}
                    />
                  </div>
                </EditMenu>
              ))}
            </FolderGrid>
          )}
          {view === "list" && folders.folders.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <ToolFolderRows state={folders} open={projectUrl} metaOf={(f) => projectMeta(f.id)} />
            </div>
          )}
          {shown.length > 0 && view === "list" && (
            <ul className="flex flex-col divide-y divide-zinc-500/15 rounded-xl border border-zinc-500/20">
              {shown.map((e) => {
                const pic = pictureOf(e);
                return (
                  <EditMenu key={e.id} e={e} act={act}>
                    <li className="flex items-center">
                      <Link to={openOf(e, editable)} {...(editable ? folders.drag(e.id) : {})} className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 hover:bg-zinc-500/10">
                        {/* a take with no picture (a voice recording) has no thumbnail: the box stays, with no broken-image icon */}
                        <span className="h-10 w-16 shrink-0 overflow-hidden rounded-md border border-zinc-500/30 bg-zinc-800">
                          {pic && <Picture src={pic} alt="" className="h-full w-full object-cover" />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium">{e.name}</div>
                          <div className="flex min-w-0 items-center gap-1 truncate text-xs text-zinc-500">
                            <EditMeta e={e} />
                          </div>
                        </div>
                        {e.last && <StateBadge state={e.last.stopped ? "stopped" : e.last.state} />}
                      </Link>
                    </li>
                  </EditMenu>
                );
              })}
            </ul>
          )}
          {error && <p className="text-sm text-red-400">{error}</p>}
        </main>
      </div>
      <NewEditSheet open={creating} onClose={() => setCreating(false)} start={start} styles={styleList.data} onStyles={styleList.refresh} dropped={dropped} />
      {editable && <CleanupDialog open={cleanupOpen} onOpenChange={setCleanupOpen} projectId={project} onChanged={() => void list.refresh()} />}
    </>,
  );
}

interface EditActions {
  folders: ToolFoldersState;
  editable: boolean;
  rename: (e: EditSummary) => Promise<void>;
  remove: (e: EditSummary) => void;
}

/** "Jordan · 3 versions · 16 Nov": who made it where the workspace has a team, then its versions and its last change. */
function EditMeta({ e }: { e: EditSummary }) {
  return (
    <span className="flex min-w-0 items-center gap-1">
      {e.maker && <><Maker maker={e.maker} className="shrink-0" /> ·</>}
      <span className="truncate">{e.versionCount ? versionsText(e.versionCount) : `${e.sources.length} ${e.sources.length === 1 ? "clip" : "clips"}`} · {day(e.updatedAt)}</span>
    </span>
  );
}

/** An edit's right-click: both ways into it, then Move to, Rename, Delete (Undo brings it back). */
function EditMenu({ e, act, children }: { e: EditSummary; act: EditActions; children: ReactNode }) {
  const navigate = useNavigate();
  if (!act.editable) return <>{children}</>;
  const timeline = timelineOf(e);
  const where = act.folders.options(act.folders.folderOf(e.id));
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        {timeline && <ContextMenuItem onSelect={() => navigate(timeline)}>Open timeline</ContextMenuItem>}
        <ContextMenuItem onSelect={() => navigate(`/editor/${e.id}`)}>Show versions</ContextMenuItem>
        <ContextMenuSeparator />
        {where.length > 0 && (
          <ContextMenuSub>
            <ContextMenuSubTrigger>Move to</ContextMenuSubTrigger>
            <ContextMenuSubContent className="max-h-80 overflow-y-auto">
              {where.map((o) => (
                <ContextMenuItem key={o.id ?? "top"} onSelect={() => void act.folders.move([e.id], o.id)} style={{ paddingLeft: `${0.5 + o.depth}rem` }}>
                  {o.name}
                </ContextMenuItem>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        <ContextMenuItem onSelect={() => void act.rename(e)}>Rename…</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem className="text-red-500" onSelect={() => act.remove(e)}>
          Delete edit
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * New project: footage from the library (search, a folder, several at once or the whole folder) or from this
 * computer, then what is optional: a name, a style, a description, a script. `dropped`: files let go on the page, added
 * as they arrive; someone who dropped footage, or came with a take picked (`start.pick`), gets the form at once, and
 * "How do you like to work?" on a New edit they open by its button.
 * `styles`: the person's editing styles. The Style select also makes one ("New editing style…"); with none the edit is
 * sent as it always was, with no style at all. With none and "How do you like to work?" not answered yet, the sheet
 * asks that first (FirstWay), and `onStyles` reads the styles again once it is answered.
 */
/** A Media Library clip picked for a new edit: its version and its title. */
export type Picked = { versionId: string; title: string };

/** The Style select's last row: it opens a new style's sheet. */
const NEW_STYLE = "+new";

export function NewEditSheet({ open, onClose, start, styles, onStyles, dropped }: { open: boolean; onClose: () => void; start?: { folder: string; name: string; pick?: Picked[] }; styles?: EditingStylesView | null; onStyles?: () => Promise<unknown>; dropped?: File[] }) {
  const navigate = useNavigate();
  const needsSetup = useSetup((s) => !!s.view && readiness("editor", s.view.have).extra.length > 0);
  const [libraries, setLibraries] = useState<LibrarySummary[]>([]);
  const [libId, setLibId] = useState("");
  const [folders, setFolders] = useState<Collection[]>([]);
  const first = new URLSearchParams(useLocation().search).has("first");
  const [folder, setFolder] = useState(start?.folder ?? "");
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  const [items, setItems] = useState<AssetCard[]>([]);
  const [next, setNext] = useState<string | undefined>();
  const [picked, setPicked] = useState<Map<string, string>>(() => new Map(start?.pick?.map((p) => [p.versionId, p.title]))); // version id → title, in the order picked
  const [name, setName] = useState(start?.name ?? "");
  const [brief, setBrief] = useState("");
  const [script, setScript] = useState("");
  const [versions, setVersions] = useState(1);
  const [targetS, setTargetS] = useState("");
  const [styleId, setStyleId] = useState<string | null>(null); // null: nothing picked here yet; "": None
  // nothing filmed: the script is spoken by a voice and the whole picture comes from B-roll (editor/FromScript.tsx)
  // and a long recording (a podcast, a talk): the AI finds the parts that stand on their own, each cut as its own short video
  const [from, setFrom] = useState<"footage" | "script" | "long">("footage");
  const filmed = from !== "script";
  const [moments, setMoments] = useState(10);
  const [shape, setShape] = useState<MomentShape | "">("9:16");
  const [voice, setVoice] = useState("");
  const narration = useNarration(open, script, voice, name);
  const [broll, setBroll] = useState(""); // a folder's id; "": all the B-roll
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [makingStyle, setMakingStyle] = useState(false);
  // the file being added from this computer, and how far it is
  const [adding, setAdding] = useState<string | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  // counts the files filed from this computer: the list is read again after each, so what was added is seen picked
  const [filed, setFiled] = useState(0);

  /** Picking a style fills the fields it sets that this sheet shows; they stay the person's to change. */
  const pickStyle = (id: string) => {
    setStyleId(id);
    const s = styles?.styles.find((x) => x.id === id);
    if (!s) return;
    setVersions(s.versions);
    setTargetS(s.targetS ? String(s.targetS) : "");
  };
  // the sheet opens on this workspace's default style, else the one the last edit was made with
  const last = styles?.default ?? styles?.last;
  useEffect(() => {
    if (open && styleId === null && last) pickStyle(last);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, last]);

  useEffect(() => {
    if (!open) return;
    listLibraries().then((l) => {
      setLibraries(l);
      setLibId((id) => id || l[0]?.id || "");
    }, (e) => setError(message(e)));
  }, [open]);

  useEffect(() => {
    if (!libId) return;
    listCollections(libId).then(setFolders, () => setFolders([]));
  }, [libId]);

  useEffect(() => {
    const t = setTimeout(() => setTerm(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  // a long recording can be sound only (a podcast): those are listed there too, beside the videos
  const kinds: ("video" | "audio")[] = from === "long" ? ["video", "audio"] : ["video"];
  const query = { q: term || undefined, kind: kinds, collectionId: folder || undefined };
  useEffect(() => {
    if (!libId || !open) return;
    let live = true;
    listAssets(libId, query).then(
      (p) => {
        if (!live) return;
        setItems(p.items);
        setNext(p.next);
      },
      (e) => live && setError(message(e)),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [libId, term, folder, open, from === "long", filed]);

  const ready = (a: AssetCard) => a.state === "ready";
  const toggle = (a: AssetCard) =>
    setPicked((m) => {
      const out = new Map(m);
      if (out.has(a.versionId)) out.delete(a.versionId);
      else out.set(a.versionId, a.title);
      return out;
    });

  /** Every ready video the search and folder show, all pages. */
  const pickAll = async () => {
    let all = items;
    let cursor = next;
    try {
      while (cursor) {
        const p = await listAssets(libId, { ...query, cursor });
        all = [...all, ...p.items];
        cursor = p.next;
      }
      setItems(all);
      setNext(undefined);
      setPicked((m) => {
        const out = new Map(m);
        for (const a of all.filter(ready)) out.set(a.versionId, a.title);
        return out;
      });
    } catch (e) {
      setError(message(e));
    }
  };

  /** Files from this computer: filed in the library (the A-roll folder, or a plug-in's), then picked for this edit. One at a time, in the order they came. */
  const fromComputer = (files: File[]) => {
    if (!files.length) return;
    queue.current = queue.current.then(async () => {
      setBusy(true);
      setError(null);
      try {
        const target = await footageTarget();
        for (const [i, file] of files.entries()) {
          const of = files.length > 1 ? `${i + 1} of ${files.length} · ` : "";
          setAdding(`${of}${file.name}`);
          // a file the Mac app reads where it lies is not sent: it has no percent
          const onMac = await macIndexOnly(target.libraryId);
          // the import rule: inside a Media folder it is read where it is, from outside it is copied into Imports/<this edit>
          const copyImports = !!libraries.find((l) => l.id === target.libraryId)?.settings.copyImports;
          const at = onMac ? await importPlace(target.libraryId, file, name.trim() || undefined, undefined, undefined, copyImports) : undefined;
          const up = await uploadFile(target.libraryId, file, (sent, inPlace) => setAdding(`${of}${file.name}${inPlace || !file.size ? "" : ` · ${Math.round((sent / file.size) * 100)}%`}`), target.collectionId, at, { onMac });
          const assetId = up.assetId ?? up.duplicateOf;
          if (!assetId) throw new Error(`Could not add ${file.name} to the Media Library`);
          await changeFolderItems(target.libraryId, target.collectionId, [assetId], true);
          const asset = await getAsset(target.libraryId, assetId);
          setPicked((m) => new Map(m).set(asset.versionId, asset.title));
          setFiled((n) => n + 1);
        }
      } catch (e) {
        if (!(e instanceof ImportCancelledError)) setError(message(e));
      } finally {
        setAdding(null);
        setBusy(false);
      }
    });
  };
  // footage dropped on the page
  useEffect(() => {
    if (dropped?.length) {
      setFrom((f) => (f === "script" ? "footage" : f));
      fromComputer(dropped);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropped]);

  const create = async (audition = false, part = 0, retake = false) => {
    if (busy || (!filmed && (!voice || !narration.parts.length || narration.queued || narration.needsReview))) return;
    if (!audition && !(await confirmHeavy("editor"))) return;
    setBusy(true);
    setError(null);
    try {
      // only an account with styles says anything about one: its pick, or null for None
      const style = styles?.styles.length ? { style: styles.styles.some((x) => x.id === styleId) ? styleId : null } : {};
      const common = { name: name.trim() || undefined, brief, script: from === "long" ? "" : script, ...style };
      // one voice says the script once: one version, as long as the voice, whatever the style says. No folder chosen
      // says nothing, so the style's own B-roll folder stands (with none: all their B-roll)
      const spokenEdit = { ...common, ...(narration.policy ? { policy: narration.policy } : {}), versions: 1, targetS: 0, ...(broll ? { brollCollectionId: broll } : {}) };
      const spoken = filmed ? null : await narration.record(audition ? undefined : spokenEdit, part, retake);
      if (audition || (!filmed && !spoken)) {
        setBusy(false);
        return;
      }
      const { id } = await createEdit(
        spoken
          ? { sources: spoken, ...spokenEdit }
          : {
              sources: [...picked.keys()],
              ...common,
              ...(from === "long" ? { moments, targetS: Number(targetS) || 0, ...(shape ? { shape } : {}) } : { versions, targetS: Number(targetS) || 0 }),
            },
      );
      await runEdit(id);
      setBusy(false);
      navigate(`/editor/${id}`);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  /** One timeline: empty, or with the picked clips laid on it end to end. */
  const begin = useFirstCreation(open);
  const empty = async () => {
    if (busy || (first && (!filmed || !picked.size || adding))) return;
    setBusy(true);
    setError(null);
    try {
      const sources = filmed && picked.size ? [...picked.keys()] : undefined;
      const reservation = first ? await begin(JSON.stringify(sources)) : null;
      if (reservation && !reservation.current()) return;
      const made = await createEmpty({
        name: name.trim() || undefined, sources,
        ...(reservation ? { complete: true, sourceNames: [...picked.values()], firstAttempt: reservation.attempt } : {}),
      });
      if (reservation) {
        const { current, write } = reservation;
        if (!current() || !await write({ kind: "edit", id: made.id, draft: made.draft }) || !current()) return;
      }
      if (made.skipped) toast(made.skipped === 1 ? "1 clip not added" : `${made.skipped} clips not added`);
      navigate(`/editor/${made.id}/${made.draft}` + (first ? "?first=1" : ""));
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-2xl">
        {!first && styles && !styles.styles.length && !styles.asked && onStyles && !dropped?.length && !start?.pick?.length ? (
          <>
            <DialogTitle className="sr-only">New project</DialogTitle>
            <FirstWay onDone={onStyles} />
          </>
        ) : (
        <form
          className="flex min-w-0 flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (first) void empty();
            else void create();
          }}
        >
          <div>
            <DialogTitle className="text-base">{first ? "Choose clips in order" : "New project"}</DialogTitle>
            <DialogDescription className={cn("text-xs text-zinc-500", from === "footage" && "sr-only")}>
              {from === "long"
                ? "Each part of a long recording that stands on its own is cut as a short video."
                : filmed
                  ? "The footage, what the video should be, and Start"
                  : "A voice reads the script and the picture is cut from B-roll."}
            </DialogDescription>
          </div>

          {!filmed && (
            <FromScript narration={narration} busy={busy} onRecord={(part, retake) => void create(true, part, retake)} script={script} onScript={setScript} voice={voice} onVoice={setVoice} folders={folders} broll={broll} onBroll={setBroll} styleFolder={styles?.styles.find((x) => x.id === styleId)?.brollCollectionId ?? null} />
          )}
          {filmed && (
          <section aria-label="Footage" className="flex flex-col gap-2">
            {libId && items.length === 0 && !term && !folder && <FootageFolderCard libraryId={libId} />}
            <div className="flex flex-wrap items-center gap-2">
              {libraries.length > 1 && (
                <select
                  aria-label="Media Library"
                  value={libId}
                  onChange={(e) => {
                    setLibId(e.target.value);
                    setFolder("");
                  }}
                  className="h-9 rounded-md border border-zinc-500/30 bg-transparent px-2 text-sm"
                >
                  {libraries.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              )}
              <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search footage" aria-label="Search footage" className="min-w-0 flex-1" />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileRef}
                type="file"
                multiple
                accept="video/*,audio/*"
                className="hidden"
                aria-label="Footage files from this computer"
                onChange={(e) => {
                  fromComputer(footageOf(e.target.files));
                  e.target.value = "";
                }}
              />
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
                <Plus className="h-3.5 w-3.5" />
                Add files from this computer
              </Button>
              {adding && (
                <span role="status" className="flex min-w-0 items-center gap-1.5 text-xs text-zinc-500">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span className="truncate">{adding}</span>
                </span>
              )}
            </div>
            {folders.length > 0 && (
              <div role="group" aria-label="Folders" className="flex flex-wrap gap-1.5">
                <Button type="button" size="sm" variant={folder ? "outline" : "default"} onClick={() => setFolder("")}>
                  All
                </Button>
                {folders.map((c) => (
                  <Button key={c.id} type="button" size="sm" variant={folder === c.id ? "default" : "outline"} onClick={() => setFolder(c.id)}>
                    <Folder className="h-3.5 w-3.5" />
                    {c.name}
                  </Button>
                ))}
              </div>
            )}
            {items.length > 0 ? (
              <ul className="grid max-h-80 grid-cols-2 gap-2 overflow-y-auto sm:grid-cols-3">
                {items.map((a) => {
                  const on = picked.has(a.versionId);
                  return (
                    <li key={a.id}>
                      <button
                        type="button"
                        disabled={!ready(a) && !on}
                        aria-pressed={on}
                        onClick={() => toggle(a)}
                        className={cn(
                          "relative flex w-full flex-col overflow-hidden rounded-lg border text-left disabled:opacity-40",
                          on ? "border-violet-500 ring-2 ring-violet-500/40" : "border-zinc-500/20 hover:border-zinc-500/50",
                        )}
                      >
                        {/* a sound-only recording has no picture: its box stays, with no broken-image icon. The picture fills the box and never sets its height (a vertical clip's would) */}
                        <span className="relative block aspect-video w-full overflow-hidden bg-zinc-800">
                          <Picture src={a.thumbUrl ?? thumb(a.versionId)} alt="" className="absolute inset-0 h-full w-full object-cover" />
                        </span>
                        <span className="truncate px-2 py-1 text-xs">{a.title}</span>
                        {on && (
                          <span className="absolute right-1.5 top-1.5 rounded-full bg-violet-500 p-0.5 text-white">
                            <Check className="h-3 w-3" />
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="py-6 text-center text-sm text-zinc-500">
                {libId ? (
                  "No videos"
                ) : (
                  <>
                    Needs a Media Library{" "}
                    <button type="button" className="underline underline-offset-2" onClick={() => openToolSetup("media")}>
                      Set up
                    </button>
                  </>
                )}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
              {/* a few are named: a take picked elsewhere (dropped, or handed over by the library) may not be in the rows shown */}
              <span className="min-w-0 truncate">
                {picked.size} picked{picked.size > 0 && picked.size <= 3 && `: ${[...picked.values()].join(", ")}`}
              </span>
              {items.length > 0 && (
                <Button type="button" size="sm" variant="ghost" onClick={() => void pickAll()}>
                  {folder ? "Pick the whole folder" : "Pick all shown"}
                </Button>
              )}
              {picked.size > 0 && (
                <Button type="button" size="sm" variant="ghost" onClick={() => setPicked(new Map())}>
                  Clear
                </Button>
              )}
              {next && (
                <Button type="button" size="sm" variant="ghost" onClick={() => void listAssets(libId, { ...query, cursor: next }).then((p) => (setItems((x) => [...x, ...p.items]), setNext(p.next)))}>
                  Load more
                </Button>
              )}
            </div>
          </section>
          )}

          {!first && <>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="edit-brief">{from === "long" ? "What the short videos should be" : "What the video should be"}</Label>
            <Textarea
              id="edit-brief"
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
              rows={3}
              placeholder="The hook, who it's for, how long, what to use or leave out"
            />
          </div>

          <details className="group text-sm">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-zinc-500 hover:text-foreground [&::-webkit-details-marker]:hidden">
              <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" /> Options
            </summary>
            <div className="mt-3 flex flex-col gap-4">
              <div role="group" aria-label="Source of the edit" className="flex flex-wrap gap-1.5">
                <Button type="button" size="sm" variant={from === "footage" ? "default" : "outline"} onClick={() => setFrom("footage")}>
                  Footage
                </Button>
                <Button type="button" size="sm" variant={from === "script" ? "default" : "outline"} onClick={() => setFrom("script")}>
                  A script, nothing filmed
                </Button>
                <Button type="button" size="sm" variant={from === "long" ? "default" : "outline"} onClick={() => setFrom("long")}>
                  Short videos from a long recording
                </Button>
              </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="edit-name">Name</Label>
            <Input id="edit-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={from === "footage" ? "The video's first line" : "Untitled edit"} maxLength={120} />
          </div>
          {styles && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="edit-style">Editing style</Label>
              <select
                id="edit-style"
                value={styles.styles.some((x) => x.id === styleId) ? styleId! : ""}
                onChange={(e) => (e.target.value === NEW_STYLE ? setMakingStyle(true) : pickStyle(e.target.value))}
                className="h-9 w-fit max-w-full rounded-md border border-zinc-500/30 bg-transparent px-2 text-sm"
              >
                <option value="">None</option>
                {styles.styles.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
                <option value={NEW_STYLE}>New editing style…</option>
              </select>
            </div>
          )}
          {from === "footage" && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="edit-script">Script (optional)</Label>
            <Textarea id="edit-script" value={script} onChange={(e) => setScript(e.target.value)} rows={3} placeholder="The text the takes were read from" />
          </div>
          )}
          {/* one voice says the script once: there is one version, as long as the voice */}
          <div className={cn("flex flex-wrap gap-4", !filmed && "hidden")}>
            {from === "long" ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="edit-moments">Maximum number</Label>
                <select id="edit-moments" value={moments} onChange={(e) => setMoments(Number(e.target.value))} className="h-9 w-24 rounded-md border border-zinc-500/30 bg-transparent px-2 text-sm">
                  {[3, 5, 10, 15, MAX_MOMENTS].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
            {from === "long" ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="edit-shape">Shape</Label>
                <select id="edit-shape" value={shape} onChange={(e) => setShape(e.target.value as MomentShape | "")} title="Cut to this shape, the picture following who talks" className="h-9 w-32 rounded-md border border-zinc-500/30 bg-transparent px-2 text-sm">
                  <option value="">As filmed</option>
                  {(Object.keys(MOMENT_SHAPES) as MomentShape[]).map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="edit-versions">Versions</Label>
              <select id="edit-versions" value={versions} onChange={(e) => setVersions(Number(e.target.value))} className="h-9 w-24 rounded-md border border-zinc-500/30 bg-transparent px-2 text-sm">
                {Array.from({ length: MAX_VERSIONS }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </div>
            )}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="edit-target">{from === "long" ? "Length of each (seconds)" : "Length (seconds)"}</Label>
              <Input id="edit-target" type="number" min={0} max={3600} value={targetS} onChange={(e) => setTargetS(e.target.value)} placeholder="Any" className="w-28" />
            </div>
          </div>
            </div>
          </details>
          </>}
          {error && <p className="text-sm text-red-400">{error}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {!first && needsSetup && <button type="button" className="mr-auto text-sm text-muted-foreground underline underline-offset-4" onClick={() => openToolSetup("editor")}>
              Set up automatic edits
            </button>}
            <Button type="button" variant={first ? "default" : "outline"} disabled={busy || (first && !picked.size)} onClick={() => void empty()}>
              {first || (filmed && picked.size) ? "Open on timeline" : "Empty timeline"}
            </Button>
            {!first && <Button type="submit" disabled={busy || (filmed ? picked.size === 0 : !narration.parts.length || narration.queued || narration.needsReview || !voice)}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              {filmed || !busy ? "Start" : narration.progress || "Starting the edit"}
            </Button>}
          </div>
        </form>
        )}
        {makingStyle && (
          <StyleSheet
            style={null}
            onClose={() => setMakingStyle(false)}
            onSaved={async (made) => {
              await onStyles?.();
              setStyleId(made.id);
              setVersions(made.versions);
              setTargetS(made.targetS ? String(made.targetS) : "");
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
