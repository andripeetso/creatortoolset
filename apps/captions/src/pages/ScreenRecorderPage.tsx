import { useEffect, useState, type DragEvent } from "react";
import { Link } from "react-router";
import { CheckCheck, Circle, FolderInput, FolderOpen, Layers, MoreHorizontal, ScreenShare, Trash2, X } from "lucide-react";
import { AppBar, ToolIntro } from "@/components/AppBar";
import { ProjectSwitcher } from "@/components/workspace/ProjectSwitcher";
import { Picture } from "@/components/Picture";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { canUse, useMe } from "@/lib/auth";
import { useCachedList } from "@/lib/local-cache";
import { canRecordScreen, openRecorder, tellRecorder, throwAwayRecordings, useLocalRecordings, useRecorderState, type LocalRecording, type RecorderPhase, type ShareDest } from "@/lib/mac-record";
import { localFileUrl, localFilesOverlap } from "@/lib/local-files";
import { listReviewAssets, thumbUrl } from "@/lib/review";
import { timeAgo } from "@/lib/exports";
import { cn } from "@/lib/utils";
import { undoable } from "@/lib/undo";
import { PROJECT_COLORS, projectColor, useWorkspace } from "@/lib/workspace";
import type { WorkshopProject } from "@/lib/workshop";
import { useMacRecorder } from "@/components/settings/ThisMacSection";
import { BrowseBar } from "@/components/browse/Bar";
import { byName, matches, persistSort, storedSort, useBrowseView } from "@/components/browse/views";
import { useEscapeSteps, useSelectAll } from "./library/grid";
import { ClipPick, usePicks } from "./library/Selection";

const PHASE: Partial<Record<RecorderPhase, string>> = {
  countdown: "Starting…",
  recording: "Recording",
  paused: "Paused",
  saving: "Saving…",
  uploading: "Uploading…",
};

const SHARES: { dest: ShareDest; label: string }[] = [
  { dest: "review", label: "Send to Review" },
  { dest: "notes", label: "Send to Video Notes" },
  { dest: "guide", label: "Send to Guide Builder" },
];

const duration = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** A recording's thumbnail: the app's own file, or in an older app a copy read in its turn (lib/local-files.ts). */
function LocalThumb({ id }: { id: string }) {
  const file = `ctlocal://${id}/thumb.jpg`;
  const direct = localFilesOverlap();
  const [copy, setSrc] = useState("");
  const src = direct ? file : copy;
  useEffect(() => {
    if (direct) return;
    let gone = false;
    let release = () => {};
    localFileUrl(file).then(
      (f) => {
        if (gone) return f.release();
        release = f.release;
        setSrc(f.url);
      },
      () => {},
    );
    return () => {
      gone = true;
      release();
    };
  }, [file, direct]);
  // the whole recording, whatever its shape: a tall window is not cut down to its top strip
  return src ? <Picture src={src} alt="" className="h-full w-full object-contain" /> : null;
}

/** A recording's own name, or for one still called by its date and time ("Screen recording 2026-11-10 21.34.32") that
 *  moment as a person writes it: the names of a day's recordings differ only at their end, which a card cuts off. */
const NAMED_BY_TIME = /^Screen recording \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}$/;
const when = (r: LocalRecording) => new Date(r.createdAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const title = (r: LocalRecording) => (NAMED_BY_TIME.test(r.name) ? when(r) : r.name);

// shortcut: an app from before recordings carry a workspace cannot keep one, so the page keeps it for this Mac in
// localStorage; drop this once every app in use lists `workspace`
const FILED = "recorder:workspace";
const readFiled = (): Record<string, string> => {
  try {
    return JSON.parse(localStorage.getItem(FILED) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
};
function keepFiled(id: string, ws: string) {
  const all = readFiled();
  if (ws) all[id] = ws;
  else delete all[id];
  try {
    localStorage.setItem(FILED, JSON.stringify(all));
  } catch {
    // no storage: the move lasts until the page is left
  }
  window.dispatchEvent(new Event(FILED));
}

/** The one workspace a recording is in: its own (the app's, or for an older app the page's), and one with none, or
 *  with one since deleted, is the first workspace's. Each workspace has its own recordings; none is in two. */
export const workspaceOf = (r: Pick<LocalRecording, "id" | "workspace">, filed: Record<string, string>, known: ReadonlySet<string>, first: string | null) => {
  const ws = r.workspace === undefined ? filed[r.id] : r.workspace;
  return ws && known.has(ws) ? ws : first;
};

/** Moves recordings to another workspace (the Mac app writes it in each one's folder; an older app leaves it to the page), with one Undo for all. */
export function moveRecordings(rs: LocalRecording[], to: Pick<WorkshopProject, "id" | "name">) {
  const put = (r: LocalRecording, ws: string) => {
    if (r.workspace === undefined) keepFiled(r.id, ws); // only an app that keeps none leaves it to the page
    tellRecorder(`workspace:${r.id}:${ws}`);
  };
  const was = rs.map((r) => [r, (r.workspace === undefined ? readFiled()[r.id] : r.workspace) ?? ""] as const);
  for (const r of rs) put(r, to.id);
  undoable(`moved to ${to.name}`, () => was.forEach(([r, ws]) => put(r, ws)), rs.length);
}

/** What a dragged recording carries: without data some engines start no drag of a plain element. */
const DRAG = "application/x-ct-recording";

const Dot = ({ p }: { p: WorkshopProject }) => <span className={`h-2 w-2 shrink-0 rounded-full ${PROJECT_COLORS[projectColor(p)].dot}`} />;

const SORTS = ["recent", "name"] as const;
const SORT_KEY = "recorder:sort";

/** A recording's Throw away and More (send on, Move to workspace, Show in Finder): the same on its card and its row.
 *  Throw away and Move to workspace take the other picked recordings along when this is one of them. */
function RecordingActions({ r, onThrowAway, onMove, streams, moveTo }: { r: LocalRecording; onThrowAway: () => void; onMove: (to: WorkshopProject) => void; streams: boolean; moveTo: WorkshopProject[] }) {
  return (
    <>
      <button
        type="button"
        aria-label={`Throw away ${title(r)}`}
        title="Throw away (to the Trash)"
        onClick={onThrowAway}
        className="rounded-md p-2 text-zinc-500 hover:bg-zinc-800 hover:text-red-400"
      >
        <Trash2 className="h-4 w-4" />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" aria-label={`More for ${title(r)}`} className="rounded-md p-2 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {SHARES.map((sh) => (
            <DropdownMenuItem key={sh.dest} onSelect={() => tellRecorder(`share:${r.id}:${sh.dest}`)}>
              {sh.label}
            </DropdownMenuItem>
          ))}
          {streams && (
            <DropdownMenuItem onSelect={() => tellRecorder(`streams:${r.id}`)}>
              <Layers /> Save the streams…
            </DropdownMenuItem>
          )}
          {moveTo.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <FolderInput /> Move to workspace
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {moveTo.map((p) => (
                  <DropdownMenuItem key={p.id} onSelect={() => onMove(p)}>
                    <Dot p={p} /> {p.name}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          <DropdownMenuItem onSelect={() => tellRecorder(`reveal:${r.id}`)}>
            <FolderOpen /> Show in Finder
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

/** The folder's path as the Finder says it: the home folder is ~. */
const shortPath = (folder: string) => folder.replace(/^\/Users\/[^/]+/, "~");

/**
 * Screen Recorder (its own tool, and where its tile leads): the recordings kept on this Mac, each opening in the
 * editor, sent on (Review, Video Notes, a guide), shown in Finder or thrown away; New recording opens the Mac app's
 * toolbar. Review's recent recordings stay below.
 */
export default function ScreenRecorderPage() {
  const me = useMe();
  const inApp = canRecordScreen();
  const { phase, busy, folder, shortcut } = useRecorderState();
  const recordings = useLocalRecordings();
  // Save the streams… only where the Mac app does it (0.15.38 and later)
  const streams = useMacRecorder() === true;

  // Review's list: the saved copy (warmed after sign-in) shows at once and refreshes underneath
  const { items: reviewAssets } = useCachedList(canUse(me, "review") ? "/api/review" : null, listReviewAssets);
  const recent = reviewAssets
    .filter((a) => a.versions.some((v) => v.screen))
    .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))
    .slice(0, 12);

  const throwAway = (r: LocalRecording) => void throwAwayRecordings(carried(r));
  const [view, setView] = useBrowseView("recorder");
  const [find, setFind] = useState("");
  const [sort, setSort] = useState(() => storedSort(SORT_KEY, SORTS));

  // the window's workspace lists its own recordings
  const current = useWorkspace((s) => s.currentProjectId);
  const projects = useWorkspace((s) => s.projects);
  const known = new Set(projects.map((p) => p.id));
  const [filed, setFiled] = useState(readFiled);
  useEffect(() => {
    const on = () => setFiled(readFiled());
    window.addEventListener(FILED, on);
    return () => window.removeEventListener(FILED, on);
  }, []);
  // a recording with no workspace is the first (oldest) workspace's, as an old edit is
  const first = projects.length ? projects.reduce((a, b) => (b.createdAt < a.createdAt ? b : a)).id : null;
  const wsOf = (r: LocalRecording) => workspaceOf(r, filed, known, first);
  const here = (recordings ?? []).filter((r) => !current || wsOf(r) === current);
  const moveTo = (r: LocalRecording) => projects.filter((p) => p.id !== wsOf(r));
  const [dragging, setDragging] = useState<LocalRecording | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const dropOn = (e: DragEvent, p: WorkshopProject) => {
    e.preventDefault();
    if (dragging) moveRecordings(carried(dragging), p);
    setDragging(null); // the card leaves this list, so its dragend may not come
    setOver(null);
  };
  // a card or row drags onto Move to, which shows while one is dragged
  const drags = (r: LocalRecording) =>
    moveTo(r).length === 0
      ? {}
      : {
          draggable: true,
          onDragStart: (e: DragEvent) => {
            e.dataTransfer.setData(DRAG, r.id);
            e.dataTransfer.effectAllowed = "move";
            setDragging(r);
          },
          onDragEnd: () => {
            setDragging(null);
            setOver(null);
          },
        };

  // the Mac app sends them newest first; Name goes by the name a card shows
  const listed = here
    .filter((r) => matches(find, title(r), r.name))
    .sort((a, b) => (sort === "name" ? byName({ name: title(a) }, { name: title(b) }) : 0));

  // several picked at once, as in the Media Library (library/Selection.tsx): ⌘-click, Shift-click a run, ⌘A all shown
  const picks = usePicks(`${current ?? ""}|${find}`, listed.map((r) => r.id));
  const chosen = listed.filter((r) => picks.picked.has(r.id));
  const pickAll = () => picks.set(listed.map((r) => r.id));
  useSelectAll(pickAll);
  useEscapeSteps([() => !!chosen.length && (picks.clear(), true)]);
  // a picked one dragged, thrown away or moved takes the other picked ones with it
  const carried = (r: LocalRecording) => (picks.picked.has(r.id) && chosen.length > 1 ? chosen : [r]);
  const moveChosenTo = projects.filter((p) => chosen.some((r) => wsOf(r) !== p.id));

  return (
    <div className="flex min-h-dvh flex-col bg-zinc-950 text-zinc-100">
      {/* the tool's one main action sits in the bar, where every tool has its own */}
      <AppBar tool="Screen Recorder">
        <ProjectSwitcher />
        {inApp && busy && (
          <span className="flex items-center gap-2 text-sm text-zinc-300">
            <Circle className={cn("h-2.5 w-2.5 fill-red-500 text-red-500", phase === "recording" && "animate-pulse")} />
            {PHASE[phase] ?? phase}
          </span>
        )}
        {inApp && (
          <Button size="sm" onClick={openRecorder} title={shortcut ? `New recording (${shortcut} from any app)` : undefined} className="bg-violet-600 text-white hover:bg-violet-500">
            <Circle className="fill-current" /> New recording
            {shortcut && <kbd className="ml-1 hidden rounded bg-white/15 px-1 text-[11px] font-normal sm:inline">{shortcut}</kbd>}
          </Button>
        )}
      </AppBar>

      {dragging && (
        <div className="pointer-events-none fixed inset-x-0 top-16 z-50 flex justify-center px-4">
          <div className="pointer-events-auto flex flex-wrap items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900 p-2 shadow-2xl">
            <span className="px-1 text-xs text-zinc-400">Move to</span>
            {moveTo(dragging).map((p) => (
              <div
                key={p.id}
                onDragEnter={() => setOver(p.id)}
                onDragLeave={() => setOver((o) => (o === p.id ? null : o))}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                }}
                onDrop={(e) => dropOn(e, p)}
                className={cn(
                  // its dot takes no drag events, so crossing it does not read as leaving the chip
                  "flex items-center gap-1.5 rounded-md border px-3 py-2 text-sm text-zinc-200 [&_*]:pointer-events-none",
                  over === p.id ? "border-violet-500 bg-violet-500/15" : "border-zinc-800",
                )}
              >
                <Dot p={p} /> {p.name}
              </div>
            ))}
          </div>
        </div>
      )}

      {chosen.length > 0 && (
        <div className="pointer-events-none fixed inset-x-0 bottom-4 z-40 flex justify-center px-4">
          <div
            data-keep-picked
            role="toolbar"
            aria-label="Selected recordings"
            className="pointer-events-auto flex max-w-full items-center gap-1 rounded-xl border border-zinc-800 bg-zinc-950/95 p-1.5 pl-3.5 text-sm text-zinc-100 shadow-2xl"
          >
            <span className="mr-1 shrink-0 tabular-nums text-zinc-300">{chosen.length} selected</span>
            {chosen.length < listed.length && (
              <Button size="sm" variant="ghost" className="h-8 gap-1.5 px-2.5" title="Select all (⌘A)" onClick={pickAll}>
                <CheckCheck /> <span className="hidden sm:inline">Select all</span>
              </Button>
            )}
            {moveChosenTo.length > 0 && (
              // not modal, as the Media Library's bar: a modal menu's lock on the page can outlive it
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" className="h-8 gap-1.5 bg-violet-600 px-2.5 text-white hover:bg-violet-500" title="Move to workspace">
                    <FolderInput /> <span className="hidden sm:inline">Move to workspace</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="center" side="top" className="max-h-80 w-56 overflow-y-auto">
                  {moveChosenTo.map((p) => (
                    <DropdownMenuItem
                      key={p.id}
                      onSelect={() => {
                        moveRecordings(chosen, p);
                        picks.clear();
                      }}
                    >
                      <Dot p={p} /> {p.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="h-8 gap-1.5 px-2.5 text-red-400 hover:text-red-300"
              // the app refuses each one while it uploads, with an alert of its own
              disabled={phase === "uploading"}
              title={phase === "uploading" ? "They can be thrown away when the upload is done" : "Throw away (to the Trash)"}
              aria-label="Throw away"
              onClick={() => void throwAwayRecordings(chosen).then((gone) => gone && picks.clear())}
            >
              <Trash2 />
            </Button>
            <button type="button" aria-label="Clear selection" title="Clear selection (Esc)" onClick={picks.clear} className="rounded-md p-2 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      <main className="mx-auto w-full max-w-6xl px-4 py-6">
        <ToolIntro icon={ScreenShare} title="Screen Recorder" line="Record your screen, a window or an area, with your camera and voice" className="mt-4" />
        {!inApp ? (
          <section className="rounded-xl border border-zinc-800 p-6">
            <h2 className="text-base font-semibold">Needs the Mac app</h2>
            <p className="mt-1 text-sm text-zinc-400">Open this page in Creator Toolset for Mac (macOS 15 or later).</p>
          </section>
        ) : (
          <section className="mb-10">
            <div className="mb-4 flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1">
              <h2 className="text-sm font-medium text-zinc-300">
                On this Mac
                {!!here.length && <span className="ml-1.5 tabular-nums text-zinc-500">{here.length}</span>}
              </h2>
              {folder && (
                <div className="ml-auto flex min-w-0 items-center text-sm">
                  <button
                    type="button"
                    onClick={() => tellRecorder("show")}
                    title={`${folder}: show in Finder`}
                    className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200"
                  >
                    <FolderOpen className="h-4 w-4 shrink-0" />
                    <span className="truncate">{shortPath(folder)}</span>
                  </button>
                  <button type="button" onClick={() => tellRecorder("folder")} className="rounded-md px-2 py-1 text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200">
                    Change…
                  </button>
                </div>
              )}
            </div>
            {recordings === null ? null : here.length === 0 ? (
              <button
                type="button"
                onClick={openRecorder}
                className="mx-auto mt-10 flex w-full max-w-lg flex-col items-center gap-3 rounded-2xl border border-dashed border-zinc-800 px-6 py-16 text-center hover:border-violet-500/60"
              >
                <ScreenShare className="h-10 w-10 text-zinc-600" />
                <span className="text-base font-medium text-zinc-200">New recording</span>
                {shortcut && <kbd className="rounded border border-zinc-700 px-1.5 py-0.5 text-xs text-zinc-400">{shortcut}</kbd>}
              </button>
            ) : (
              <>
              <BrowseBar
                search={{ value: find, onChange: setFind, placeholder: "Search recordings (⌘K)" }}
                sort={{
                  value: sort,
                  onChange: (v) => {
                    setSort(v);
                    persistSort(SORT_KEY, v);
                  },
                  label: "Sort recordings",
                  options: [
                    { id: "recent", label: "Recent" },
                    { id: "name", label: "Name" },
                  ],
                }}
                view={{ value: view, onChange: setView }}
              />
              {listed.length === 0 && <p className="py-10 text-center text-sm text-zinc-500">No matches</p>}
              {view === "list" ? (
                <div className="flex flex-col gap-1.5">
                  {listed.map((r) => (
                    <ClipPick key={r.id} row picked={picks.picked.has(r.id)} onPick={(range) => picks.pick(r.id, range)}>
                    <div {...drags(r)} className="flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900/50 py-1.5 pl-1.5 pr-2 transition-colors hover:border-violet-500/50">
                      <Link to={`/record/${r.id}`} className="flex min-w-0 flex-1 items-center gap-3">
                        <span className="relative block h-10 w-16 shrink-0 overflow-hidden rounded bg-black">
                          <LocalThumb id={r.id} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-zinc-100">{title(r)}</span>
                          <span className="mt-0.5 block truncate text-xs tabular-nums text-zinc-500">
                            {NAMED_BY_TIME.test(r.name) ? "" : `${when(r)} · `}
                            {r.width} × {r.height}
                            {r.camera ? " · camera" : ""}
                          </span>
                        </span>
                        <span className="shrink-0 text-xs tabular-nums text-zinc-500">{duration(r.durationMs)}</span>
                      </Link>
                      <RecordingActions r={r} onThrowAway={() => throwAway(r)} onMove={(p) => moveRecordings(carried(r), p)} streams={streams} moveTo={moveTo(r)} />
                    </div>
                    </ClipPick>
                  ))}
                </div>
              ) : (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {listed.map((r) => (
                  <ClipPick key={r.id} picked={picks.picked.has(r.id)} onPick={(range) => picks.pick(r.id, range)}>
                  <div {...drags(r)} className="group relative overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/50 transition-colors hover:border-violet-500/60">
                    <Link to={`/record/${r.id}`} className="relative block aspect-video bg-black">
                      <LocalThumb id={r.id} />
                      <span className="absolute bottom-2 right-2 rounded bg-black/70 px-1.5 py-0.5 text-[11px] tabular-nums text-white">
                        {duration(r.durationMs)}
                      </span>
                    </Link>
                    <div className="flex items-center gap-1 py-2.5 pl-3.5 pr-2">
                      <Link to={`/record/${r.id}`} className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-zinc-100">{title(r)}</div>
                        <div className="mt-0.5 truncate text-xs tabular-nums text-zinc-500">
                          {NAMED_BY_TIME.test(r.name) ? "" : `${when(r)} · `}
                          {r.width} × {r.height}
                          {r.camera ? " · camera" : ""}
                        </div>
                      </Link>
                      <RecordingActions r={r} onThrowAway={() => throwAway(r)} onMove={(p) => moveRecordings(carried(r), p)} streams={streams} moveTo={moveTo(r)} />
                    </div>
                  </div>
                  </ClipPick>
                ))}
              </div>
              )}
              </>
            )}
          </section>
        )}

        {recent && recent.length > 0 && (
          <section>
            <h2 className="mb-4 text-sm font-medium text-zinc-300">In Review</h2>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {recent.map((a) => (
                <Link
                  key={a.id}
                  to={`/review/${a.id}`}
                  className="group overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/50 transition-colors hover:border-violet-500/60"
                >
                  <div className="aspect-video bg-black">
                    <Picture src={thumbUrl(a)} alt="" className="h-full w-full object-contain" />
                  </div>
                  <div className="px-3.5 py-2.5">
                    <div className="truncate text-sm font-medium text-zinc-100">{a.name}</div>
                    <div className="mt-0.5 text-xs text-zinc-500">{timeAgo(a.updatedAt ?? a.createdAt)}</div>
                  </div>
                </Link>
              ))}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
