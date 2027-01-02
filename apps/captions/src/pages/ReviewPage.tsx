import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useCachedLoad } from "@/lib/local-cache";
import { undoable } from "@/lib/undo";
import { useSteadyList } from "@/lib/steady-list";
import { Picture } from "@/components/Picture";
import { Link, useNavigate, useSearchParams } from "react-router";
import {
  Captions,
  Check,
  Download,
  Film,
  Folder,
  GripVertical,
  Layers,
  Link2,
  Loader2,
  MessageSquare,
  Trash2,
  TriangleAlert,
  Undo2,
  UploadCloud,
  X,
  MessageSquareText,
} from "lucide-react";
import { ToolIntro } from "@/components/AppBar";
import { AppBar } from "@/components/AppBar";
import { ReviewShareButton } from "@/components/ReviewShareButton";
import { confirmDialog } from "@/lib/dialogs";
import { BrowseBar, NewFolderButton, TrashLink } from "@/components/browse/Bar";
import { FolderCard, FolderRow, type FolderProps } from "@/components/browse/Folder";
import { byName, useBrowseView } from "@/components/browse/views";
import { FolderGrid, GridFrame } from "@/components/browse/Grid";
import { askRename } from "@/components/browse/browse";
import { canChange, useMe } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { timeAgo } from "@/lib/exports";
import {
  APPROVAL,
  createReviewProject,
  deleteForever,
  deleteReviewAsset,
  deleteReviewProject,
  emptyReviewTrash,
  isFinished,
  listReviewAssets,
  listReviewProjects,
  listReviewTrash,
  openInCaptionStudio,
  patchReviewAsset,
  patchReviewProject,
  projectShareUrl,
  reorderReviewStack,
  restoreReviewAsset,
  reviewApi,
  stackReviewAssets,
  thumbUrl,
  timecode,
  trashThumbUrl,
  unstackReviewAsset,
  uploadReviewFile,
  versionThumbUrl,
  type Approval,
  type ReviewAsset,
  type ReviewProject,
  assetTitle,
  versionLabel,
} from "@/lib/review";
import { captureReviewFiles } from "@/lib/review-original";
import { ReviewUploadDialog, type UploadItem } from "@/components/ReviewUploadDialog";
import { cn } from "@/lib/utils";

type Upload = { key: string; name: string; timeline?: string; pct: number; waiting?: boolean; assetId?: string; error?: string };
type Now = (list: ReviewAsset[]) => ReviewAsset[];
/** How a change is taken back (lib/undo.ts): what it was, how many videos, and the opposite change, started only when asked for. */
type Undo = { what: string; n?: number; back: () => [change: Promise<unknown>, now?: Now] };
/** Run a change, then reload; `now` shows its result right away (reverted by the reload if it failed). With `undo`, ⌘Z takes it back. */
type Act = (change: Promise<unknown>, now?: Now, undo?: Undo) => void;

/** dataTransfer type of a video card dragged onto another card or a project:
 *  its id, or the selected videos' ids joined by "," when it's one of them. */
const DRAG = "application/x-review-asset";
const STATUSES = Object.keys(APPROVAL) as Approval[];
const NONE: ReadonlySet<string> = new Set();
const NO_PROJECTS: ReviewProject[] = [];

/** Mark videos Finished or back In progress by hand (Review's tabs); `act`'s arguments. */
const markFinished = (list: ReviewAsset[], finished: boolean): Parameters<Act> => {
  const ids = new Set(list.map((a) => a.id));
  // each video goes back to what it was, not to "the other tab": a project's menu marks a mixed folder
  const before = new Map(list.map((a) => [a.id, { was: isFinished(a), done: a.done }]));
  return [
    Promise.all(list.map((a) => patchReviewAsset(a.id, { finished }))),
    (l) => l.map((x) => (ids.has(x.id) ? { ...x, done: { finished, at: Date.now() } } : x)),
    {
      what: finished ? "marked finished" : "moved to In progress",
      n: list.length,
      back: () => [
        Promise.all(list.map((a) => patchReviewAsset(a.id, { finished: before.get(a.id)!.was }))),
        (l) => l.map((x) => (before.has(x.id) ? { ...x, done: before.get(x.id)!.done } : x)),
      ],
    },
  ];
};

/** Run `run` on every item without failing fast: returns the ones that worked and the errors from the rest. */
async function settleAll<T>(items: T[], run: (item: T) => Promise<unknown>): Promise<{ ok: T[]; errors: Error[] }> {
  const ok: T[] = [];
  const errors: Error[] = [];
  (await Promise.allSettled(items.map(run))).forEach((r, i) =>
    r.status === "fulfilled" ? ok.push(items[i]) : errors.push(r.reason instanceof Error ? r.reason : new Error(String(r.reason))),
  );
  return { ok, errors };
}

/** dragleave also fires when the pointer moves onto a child: only leaving the element itself counts. */
const leftFor = (e: React.DragEvent) => !e.currentTarget.contains(e.relatedTarget as Node | null);

const media = (list: FileList | File[] | null | undefined) =>
  [...(list ?? [])].filter((f) => f.type.startsWith("video/") || f.type.startsWith("audio/") || !f.type);

/** The sort, remembered: Recent is newest activity first (a project by its newest video), Name is A to Z. */
export type ReviewSort = "recent" | "name";
const SORT_KEY = "review:sort";
const savedSort = (): ReviewSort => {
  try {
    return localStorage.getItem(SORT_KEY) === "name" ? "name" : "recent";
  } catch {
    return "recent";
  }
};
const activeAt = (a: ReviewAsset) => a.updatedAt ?? a.createdAt;

/** A video turned down: out of In progress and Finished, kept under Rejected. */
const isRejected = (a: ReviewAsset) => a.approval.status === "rejected";
const isReady = (a: ReviewAsset) => a.versions.at(-1)?.status === "ready";

type ReviewFolder = {
  assets: ReviewAsset[];
  covers: ReviewAsset[];
  activeAt: number;
  finished: number;
  inProgress: number;
};

// Rejected videos can put a project on Finished, but only manual marks count on its card.
const folderDone = (folder: ReviewFolder) => folder.assets.length > 0 && folder.inProgress === 0;

function reviewIndex(assets: ReviewAsset[] | null, projects: ReviewProject[]) {
  const folders = new Map<string, ReviewFolder>();
  for (const p of projects) {
    folders.set(p.id, { assets: [], covers: [], activeAt: p.createdAt, finished: 0, inProgress: 0 });
  }
  const loose: ReviewAsset[] = [];
  const rejected: ReviewAsset[] = [];
  const finished = new Set<ReviewAsset>();
  let doneCount = 0;
  for (const a of assets ?? []) {
    const done = isFinished(a);
    const turnedDown = isRejected(a);
    if (done) finished.add(a);
    if (turnedDown) rejected.push(a);
    const folder = a.projectId && folders.get(a.projectId);
    if (!folder) {
      // A video whose project is gone shows at the top level.
      loose.push(a);
      if (done && !turnedDown) doneCount++;
      continue;
    }
    folder.assets.push(a);
    folder.activeAt = Math.max(folder.activeAt, activeAt(a));
    if (done) folder.finished++;
    else if (!turnedDown) folder.inProgress++;
    if (folder.covers.length < 4 && isReady(a)) folder.covers.push(a);
  }
  for (const folder of folders.values()) if (folderDone(folder)) doneCount++;
  return { folders, loose, rejected, finished, doneCount };
}

/**
 * What the folders view lists: the projects (top level only) and the videos, for the tab (`done`: Finished;
 * `rejected`: the videos turned down, from every project, and no projects), the open project, the search and the sort.
 * A search at the top level finds videos in every project too, and a project by its name. Recent: the server's order
 * for videos (newest activity first), a project by its newest video, else when it was made. A rejected video shows
 * under Rejected and inside its project only, never in In progress or Finished (one turned down kept coming back
 * among the videos still to do). Inside a project the finished and rejected ones go last. A video whose project is
 * gone shows at the top level.
 */
export function reviewListing(
  assets: ReviewAsset[] | null,
  projects: ReviewProject[],
  at: { project?: string; done: boolean; rejected?: boolean; q: string; sort: ReviewSort },
  index = reviewIndex(assets, projects),
): { projects: ReviewProject[]; videos: ReviewAsset[] | null } {
  const { folders, loose, rejected, finished } = index;
  const hit = (name: string) => !at.q || name.toLowerCase().includes(at.q);
  const folder = (p: ReviewProject) => folders.get(p.id)!;
  const listed = at.project || at.rejected ? [] : projects.filter((p) => folderDone(folder(p)) === at.done && hit(p.name));
  listed.sort(at.sort === "name" ? byName : (x, y) => folder(y).activeAt - folder(x).activeAt);
  if (!assets) return { projects: listed, videos: null };

  let source = at.q ? assets : loose;
  if (at.project) source = folders.get(at.project)?.assets ?? [];
  else if (at.rejected) source = rejected;
  const videos = source.filter((a) => {
    if (!at.project && !at.rejected && (isRejected(a) || finished.has(a) !== at.done)) return false;
    return hit(a.name) || hit(assetTitle(a.name));
  });
  // Keep server order for Recent and ties. Shift-click uses this order, with folded rejections last.
  const rank = (a: ReviewAsset) => (isRejected(a) ? 2 : finished.has(a) ? 1 : 0);
  if (at.sort === "name") videos.sort(byName);
  if (at.project) videos.sort((x, y) => rank(x) - rank(y));
  return { projects: listed, videos };
}

/** Review library: projects (folders) and videos, newest activity first.
 *  Drag a video onto another to stack it as that video's next version. */
export default function ReviewPage() {
  // Read (Settings → Team → Access): looking, opening and downloading stay; every control that changes something is not shown
  const editable = canChange(useMe(), "review");
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const assetsList = useCachedLoad("/api/review", listReviewAssets);
  const projectsList = useCachedLoad("/api/review/projects", listReviewProjects);
  const assets = assetsList.data;
  const setAssets = assetsList.set;
  const projects = projectsList.data ?? NO_PROJECTS;
  const { refresh: refreshAssets } = assetsList;
  const { refresh: refreshProjects } = projectsList;
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [dragging, setDragging] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [stackOf, setStackOf] = useState<string | null>(null);
  // several videos picked:
  // Shift-click a range from the last pick, ⌘/Ctrl-click one more or less; they belong to
  // the folder and tab they were picked in (`at`), so going elsewhere lets go of them
  const [sel, setSel] = useState<{ at: string; ids: Set<string>; anchor?: string }>({ at: "", ids: new Set() });
  // Upload / New project: videos with their timeline files, picked up front
  const [adding, setAdding] = useState<{ newProject?: boolean; files?: File[] } | null>(null);
  const [find, setFind] = useState("");
  const [sort, setSort] = useState<ReviewSort>(savedSort);
  const [view, setView] = useBrowseView("review");
  useEffect(() => {
    try {
      localStorage.setItem(SORT_KEY, sort);
    } catch {
      // storage off (a private window): the sort holds for this visit
    }
  }, [sort]);

  const load = useCallback(
    () =>
      Promise.all([refreshAssets(), refreshProjects()])
        .then(() => setError(""))
        .catch((e: Error) => setError(e.message)),
    [refreshAssets, refreshProjects],
  );

  const project = projects.find((p) => p.id === params.get("p"));
  const trash = !project && params.get("trash") === "1";
  // the top level shows what's in progress; marked finished = Finished
  const done = !project && !trash && params.get("done") === "1";
  const rejected = !project && !trash && !done && params.get("rejected") === "1";
  const q = find.trim().toLowerCase();
  const index = useMemo(() => reviewIndex(assets, projects), [assets, projects]);
  const { folders, doneCount } = index;
  const rejectedCount = index.rejected.length;
  const { projects: listedProjects, videos: listed } = useMemo(
    () => reviewListing(assets, projects, { project: project?.id, done, rejected, q, sort }, index),
    [assets, projects, project?.id, done, rejected, q, sort, index],
  );
  // what is on screen: scrolled away from the top, the cards keep their places and a new video waits up there;
  // with the top in sight it comes in and the others slide over (lib/steady-list). Picks belong to the search they
  // were made in; another search or sort is another list.
  const where = `${project?.id}|${trash}|${done}|${rejected}|${q}`;
  const grid = useRef<HTMLDivElement>(null);
  const cards = useSteadyList<ReviewProject | ReviewAsset>([...listedProjects, ...(listed ?? [])], grid, { scope: `${where}|${sort}` });
  const shownProjects = cards.filter((c): c is ReviewProject => !("versions" in c));
  const shown = listed && cards.filter((c): c is ReviewAsset => "versions" in c);
  // inside a folder the rejected videos wait in a folded section of their own (nine filed together showed the three
  // turned down among the six still being worked on)
  const out = project && shown ? shown.filter(isRejected) : [];
  const live = project && shown ? shown.filter((a) => !isRejected(a)) : shown ?? [];
  const outGrid = useRef<HTMLDivElement>(null);

  // Thumbnails fade in top to bottom: a picture may show once every picture above it has loaded. The page preloads
  // them in list order (the browser's own order is not the list's); the cards get the set that may show now.
  const order = [
    ...shownProjects.flatMap((p) => folders.get(p.id)!.covers.map((a) => thumbUrl(a))),
    ...(shown ?? []).filter(isReady).map((a) => thumbUrl(a)),
  ];
  const orderKey = order.join("\n");
  const [loaded, setLoaded] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const imgs = orderKey.split("\n").filter(Boolean).map((src) => {
      const im = new Image();
      const done = () => setLoaded((s) => (s.has(src) ? s : new Set(s).add(src)));
      im.onload = done;
      im.onerror = done;
      im.src = src;
      return im;
    });
    return () => imgs.forEach((im) => {
      im.onload = null;
      im.onerror = null;
    });
  }, [orderKey]);
  const reveal = useMemo(() => {
    const out = new Set<string>();
    for (const src of orderKey.split("\n").filter(Boolean)) {
      if (!loaded.has(src)) break;
      out.add(src);
    }
    return out;
  }, [orderKey, loaded]);

  // the first load is the hook's (the saved list shows at once); processing progress arrives as change notices
  const apply = (change: Promise<unknown>, now?: Now) => {
    if (now) setAssets((list) => list && now(list));
    return change.then(load, (e: Error) => {
      void load();
      throw e;
    });
  };
  const act: Act = (change, now, undo) => {
    setError("");
    void apply(change, now).then(
      () => undo && undoable(undo.what, () => apply(...undo.back()), undo.n),
      (e: Error) => setError(e.message),
    );
  };

  const shownIds = new Set((shown ?? []).map((a) => a.id));
  const picked = sel.at === where && sel.ids.size ? new Set([...sel.ids].filter((id) => shownIds.has(id))) : NONE;
  const clearPicks = () => setSel({ at: where, ids: new Set() });
  const dropPicks = (ids: Iterable<string>) => {
    const gone = new Set(ids);
    setSel((s) => {
      const next = new Set([...s.ids].filter((id) => !gone.has(id) && shownIds.has(id)));
      return { ...s, ids: next, anchor: s.anchor && next.has(s.anchor) ? s.anchor : undefined };
    });
  };
  useEffect(() => {
    if (!picked.size) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setSel((s) => ({ ...s, ids: new Set(), anchor: undefined }));
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [picked.size]);

  /** A modifier click on a card: Shift adds the range from the last pick, ⌘/Ctrl adds or drops this one. */
  const pick = (id: string, range: boolean) => {
    const order = shown?.map((a) => a.id) ?? [];
    const visible = new Set(order);
    setSel((s) => {
      const cur = s.at === where ? s : { at: where, ids: new Set<string>() };
      const from = cur.anchor ? order.indexOf(cur.anchor) : -1;
      const to = order.indexOf(id);
      const ids = new Set([...cur.ids].filter((x) => visible.has(x)));
      if (range && from >= 0 && to >= 0) {
        for (const x of order.slice(Math.min(from, to), Math.max(from, to) + 1)) ids.add(x);
      } else if (!range && ids.has(id)) ids.delete(id);
      else ids.add(id);
      return { at: where, ids, anchor: range && from >= 0 ? cur.anchor : id };
    });
  };

  /** These videos into a project (null = the top level), all at once. */
  const moveMany = (ids: string[], projectId: string | null) => {
    if (!ids.length) return;
    const set = new Set(ids);
    const from = new Map((assets ?? []).filter((a) => set.has(a.id)).map((a) => [a.id, a.projectId]));
    setError("");
    setAssets((l) => l && l.map((x) => (set.has(x.id) ? { ...x, projectId: projectId ?? undefined } : x)));
    void settleAll(ids, (id) => patchReviewAsset(id, { projectId })).then(async ({ ok, errors }) => {
      if (ok.length) dropPicks(ok);
      await load();
      if (errors.length) {
        setError(
          ok.length
            ? `Could not move ${errors.length === 1 ? "1 video" : `${errors.length} videos`}: ${errors[0].message}`
            : errors[0].message,
        );
      }
      if (ok.length) {
        const okSet = new Set(ok);
        undoable(
          "moved",
          () =>
            apply(
              settleAll(ok, (id) => patchReviewAsset(id, { projectId: from.get(id) ?? null })).then((r) => {
                if (r.errors.length) throw r.errors[0];
              }),
              (l) => l.map((x) => (okSet.has(x.id) ? { ...x, projectId: from.get(x.id) } : x)),
            ),
          ok.length,
        );
      }
    });
  };
  /** These videos to the trash, after one confirm; ⌘Z restores the ones that moved. */
  const trashMany = (ids: string[]) => {
    if (!ids.length) return;
    const one = ids.length === 1 ? (assets ?? []).find((a) => a.id === ids[0]) : undefined;
    void confirmDialog({
      title: one ? `Move “${one.name}” to the trash?` : `Move ${ids.length} videos to the trash?`,
      body: one ? "It can be restored for 30 days." : "They can be restored for 30 days.",
      ok: "Move to trash",
      danger: true,
      deleting: true,
    }).then(async (yes) => {
      if (!yes) return;
      const set = new Set(ids);
      setError("");
      setAssets((list) => list && list.filter((x) => !set.has(x.id)));
      const { ok, errors } = await settleAll(ids, deleteReviewAsset);
      if (ok.length) dropPicks(ok);
      await load();
      if (errors.length) {
        setError(
          ok.length
            ? `Could not move ${errors.length === 1 ? "1 video" : `${errors.length} videos`} to trash: ${errors[0].message}`
            : errors[0].message,
        );
      }
      if (ok.length) {
        undoable(
          "moved to trash",
          () =>
            apply(
              settleAll(ok, restoreReviewAsset).then((r) => {
                if (r.errors.length) throw r.errors[0];
              }),
            ),
          ok.length,
        );
      }
    });
  };
  /** What a card's drag or "Move to" carries: the picked videos when it's one of them. */
  const carried = (id: string) => (picked.has(id) && picked.size > 1 ? [...picked] : [id]);

  // one file at a time: the first is in Review in half the time, instead of all finishing together
  const queue = useRef(Promise.resolve());
  const upload = useCallback(
    (items: UploadItem[], to: { assetId?: string; projectId?: string }) => {
      for (const { video: file, timeline } of items) {
        const key = crypto.randomUUID();
        const set = (patch: Partial<Upload>) =>
          setUploads((u) => u.map((x) => (x.key === key ? { ...x, ...patch } : x)));
        setUploads((u) => [...u, { key, name: file.name, pct: 0, waiting: true, assetId: to.assetId }]);
        queue.current = queue.current.then(() =>
          uploadReviewFile(file, (pct) => set({ pct, waiting: false }), to, timeline)
            .then(() => {
              setUploads((u) => u.filter((x) => x.key !== key));
              void load();
            })
            .catch((e: Error) => set({ error: `${e.message.replace(/\.$/, "")}. Upload the same file again to continue where it stopped.` })),
        );
      }
    },
    [load],
  );

  const dropped = (files: File[], to: { assetId?: string; projectId?: string }) => upload(files.map((video) => ({ video })), to);

  const start = (items: UploadItem[], name: string) => {
    const newProject = adding?.newProject;
    setAdding(null);
    if (!newProject) return upload(items, { projectId: project?.id });
    createReviewProject(name)
      .then(async (p) => {
        await load();
        setParams({ p: p.id });
        upload(items, { projectId: p.id });
      })
      .catch((e: Error) => setError(e.message));
  };

  const caption = (a: ReviewAsset) => {
    const v = a.versions.at(-1);
    if (!v) return;
    setNote(`Preparing "${a.name}" for Caption Studio…`);
    openInCaptionStudio(a.id, v.n)
      .then(({ projectId }) => navigate(`/captions?project=${projectId}`))
      .catch((e: Error) => {
        setNote("");
        setError(e.message);
      });
  };

  const card = (a: ReviewAsset) => (
    <AssetCard
      key={a.id}
      row={view === "list"}
      editable={editable}
      asset={a}
      projects={projects}
      dragId={dragId}
      dragCount={dragId ? carried(dragId).length : 0}
      dragged={!!dragId && carried(dragId).includes(a.id)}
      setDragId={setDragId}
      picked={picked.has(a.id)}
      onPick={(range) => pick(a.id, range)}
      carried={() => carried(a.id)}
      onMove={(projectId) => moveMany(carried(a.id), projectId)}
      onTrash={() => trashMany(carried(a.id))}
      act={act}
      onDropVersion={(files) => dropped(files, { assetId: a.id })}
      onCaption={() => caption(a)}
      onEditStack={() => setStackOf(a.id)}
      reveal={reveal}
    />
  );
  return (
    <div
      className="min-h-dvh bg-zinc-950 text-zinc-200"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        if (editable) setDragging(true);
      }}
      onDragLeave={(e) => leftFor(e) && setDragging(false)}
      // a dropped card may be gone before its own dragend fires
      onDropCapture={(e) => {
        setDragId(null);
        if (editable && e.currentTarget.contains(e.target as Node) && e.dataTransfer.files.length) captureReviewFiles([...e.dataTransfer.files], true);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const files = media(e.dataTransfer.files);
        if (editable && files.length) setAdding({ files });
      }}
    >
      <AppBar tool="Review" to={project || trash ? "/review" : undefined} trail={project?.name ?? (trash ? "Trash" : undefined)}>
          {!trash && (
            <TrashLink
              to="/review?trash=1"
              title="Trash"
              drop={{ enabled: editable, type: DRAG, onItems: trashMany, label: dragId && carried(dragId).length > 1 ? `Move ${carried(dragId).length} videos to trash` : "Move to trash" }}
            />
          )}
          {!project && !trash && editable && <NewFolderButton className="bar-icon-action" label="New project" onClick={() => setAdding({ newProject: true })} />}
          {project && editable && (
            <ReviewShareButton
              share={project.share}
              url={project.share ? projectShareUrl(project.share.token) : ""}
              what="every video in this project"
              update={async (share) => {
                await patchReviewProject(project.id, { share });
                await load();
              }}
              className="h-8 text-sm"
            />
          )}
          {!trash && editable && (
            <Button size="sm" aria-label="Upload" title="Upload" onClick={() => setAdding({})} className="bar-icon-action bg-violet-600 text-white hover:bg-violet-500 max-sm:size-11 max-sm:p-0">
              <UploadCloud /> <span className="hidden sm:inline">Upload</span>
            </Button>
          )}
      </AppBar>

      <main className="mx-auto max-w-6xl px-4 py-6">
        {!project && !trash && (
          <ToolIntro icon={MessageSquareText} title="Review" line="Share a cut with one link; comments on the frame." className="mt-4" />
        )}
        {error && <p className="mb-4 text-sm text-red-400">{error}</p>}
        {note && (
          <p className="mb-4 flex items-center gap-2 text-sm text-zinc-400">
            <Loader2 className="h-4 w-4 animate-spin" /> {note}
          </p>
        )}
        {uploads.length > 0 && (
          <div className="mb-6 flex flex-col gap-2">
            {uploads.map((u) => (
              <div key={u.key} className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-4 py-3 text-sm">
                <div className="flex items-center justify-between gap-3">
                  <span className="truncate">
                    {u.assetId ? "New version: " : ""}
                    {u.name}
                  </span>
                  {u.error ? (
                    <button className="text-xs text-zinc-500 hover:text-zinc-300" onClick={() => setUploads((x) => x.filter((y) => y.key !== u.key))}>
                      Remove
                    </button>
                  ) : (
                    <span className="tabular-nums text-zinc-500">{u.waiting ? "Waiting" : `${u.pct}%`}</span>
                  )}
                </div>
                {u.error ? (
                  <p className="mt-1 text-red-400">{u.error}</p>
                ) : (
                  <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-zinc-800">
                    <div className="h-full bg-violet-500 transition-[width]" style={{ width: `${u.pct}%` }} />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {!project && !trash && (
          <nav className="mb-5 flex flex-wrap gap-1 text-sm">
            {[
              { label: "In progress", to: "/review", on: !done && !rejected },
              { label: "Finished", to: "/review?done=1", on: done, count: doneCount },
              // only once something was turned down
              ...(rejectedCount || rejected ? [{ label: "Rejected", to: "/review?rejected=1", on: rejected, count: rejectedCount }] : []),
            ].map((t) => (
              <Link
                key={t.to}
                to={t.to}
                className={cn(
                  "inline-flex items-center rounded-md px-3 py-1.5 max-sm:min-h-11",
                  t.on ? "bg-zinc-800 text-zinc-100" : "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200",
                )}
              >
                {t.label}
                {!!t.count && <span className="ml-1.5 tabular-nums text-zinc-500">{t.count}</span>}
              </Link>
            ))}
          </nav>
        )}
        {rejected && <p className="-mt-2 mb-4 text-xs text-zinc-500">Rejected videos move to the trash 30 days after they're rejected.</p>}
        {/* nothing to search or sort: an empty Review or project shows its drop zone alone */}
        {!trash && (q || listed === null || listed.length > 0 || listedProjects.length > 0) && (
          <BrowseBar
            search={{ value: find, onChange: setFind, placeholder: "Search videos (⌘K)" }}
            sort={{
              value: sort,
              onChange: setSort,
              label: "Sort videos",
              options: [
                { id: "recent", label: "Recent" },
                { id: "name", label: "Name" },
              ],
            }}
            view={{ value: view, onChange: setView }}
          />
        )}
        {trash ? (
          <TrashView editable={editable} onRestored={() => void load()} />
        ) : (assets === null && assetsList.error) || (projectsList.data === null && projectsList.error) ? (
          <p role="alert" className="mt-16 text-center text-sm text-red-400">
            Could not load videos
            <button type="button" className="ml-2 underline" onClick={() => void load()}>Retry</button>
          </p>
        ) : shown === null || projectsList.data === null ? (
          view === "list" ? (
            <div aria-hidden="true" className="flex flex-col gap-1.5">
              {[0, 1, 2, 3, 4].map((i) => (
                <div key={i} className="h-[62px] rounded-lg border border-zinc-800 bg-zinc-900/50" />
              ))}
            </div>
          ) : (
            <GridFrame />
          )
        ) : q && shown.length === 0 && shownProjects.length === 0 ? (
          <p className="mt-16 text-center text-sm text-zinc-500">No matches</p>
        ) : (done || rejected) && shown.length === 0 && shownProjects.length === 0 ? (
          <p className="mt-16 text-center text-sm text-zinc-500">
            {rejected ? "No rejected videos" : "No finished videos"}
          </p>
        ) : !editable && !error && shown.length === 0 && shownProjects.length === 0 ? (
          <p className="mt-16 text-center text-sm text-zinc-500">{project ? "No videos" : "No videos in progress"}</p>
        ) : editable && shown.length === 0 && uploads.length === 0 && (project || shownProjects.length === 0) ? (
          <button
            onClick={() => setAdding({})}
            className="mx-auto mt-16 flex w-full max-w-lg flex-col items-center gap-3 rounded-2xl border border-dashed border-zinc-800 px-6 py-16 text-center hover:border-violet-500/60"
          >
            <Film className="h-10 w-10 text-zinc-600" />
            <p className="text-base font-medium text-zinc-200">
              <span className="sm:hidden">Choose videos</span>
              <span className="hidden sm:inline">{project ? `Drop videos into ${project.name}` : "Drop a video here"}</span>
            </p>
          </button>
        ) : (
          <ListOrGrid view={view} grid={grid}>
            {shownProjects.map((p) => (
              <ProjectCard
                key={p.id}
                row={view === "list"}
                editable={editable}
                project={p}
                contents={folders.get(p.id)!}
                dragId={dragId}
                dragCount={dragId ? carried(dragId).length : 0}
                act={act}
                onMove={(ids) => moveMany(ids, p.id)}
                onDropFiles={(files) => dropped(files, { projectId: p.id })}
                reveal={reveal}
              />
            ))}
            {live.map(card)}
          </ListOrGrid>
        )}
        {out.length > 0 && (
          // folded: what was turned down is kept, out of the way of what is being worked on
          <details className="mt-8">
            <summary className="mb-3 w-fit cursor-pointer select-none text-sm text-zinc-500 hover:text-zinc-300">
              Rejected <span className="tabular-nums">{out.length}</span>
            </summary>
            <ListOrGrid view={view} grid={outGrid}>
              {out.map(card)}
            </ListOrGrid>
          </details>
        )}
      </main>

      {picked.size > 0 && !trash && editable && (
        <div className="fixed inset-x-0 bottom-4 z-40 flex justify-center px-4">
          <div className="flex items-center gap-1 rounded-xl border border-zinc-800 bg-zinc-950/95 p-1.5 pl-3.5 text-sm shadow-2xl">
            <span className="tabular-nums text-zinc-300">
              {picked.size} {picked.size === 1 ? "video" : "videos"} selected
            </span>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" className="ml-2 bg-violet-600 text-white hover:bg-violet-500">
                  <Folder /> Move to
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="center" side="top" className="max-h-80 w-56 overflow-y-auto">
                {project && <DropdownMenuItem onClick={() => moveMany([...picked], null)}>Top level</DropdownMenuItem>}
                {projects
                  .filter((p) => p.id !== project?.id)
                  .map((p) => (
                    <DropdownMenuItem key={p.id} onClick={() => moveMany([...picked], p.id)}>
                      <Folder /> {p.name}
                    </DropdownMenuItem>
                  ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button size="sm" variant="ghost" className="text-red-400 hover:text-red-300" onClick={() => trashMany([...picked])}>
              <Trash2 /> Move to trash
            </Button>
            <button
              onClick={clearPicks}
              title="Clear selection (Esc)"
              aria-label="Clear selection"
              className="rounded-md p-2 text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center border-4 border-dashed border-violet-500/70 bg-violet-950/30">
          <p className="rounded-xl bg-zinc-950/90 px-5 py-3 text-base font-medium">
            Drop to upload{project ? ` to ${project.name}` : ""} · drop on a card for a new version
          </p>
        </div>
      )}
      {adding && (
        <ReviewUploadDialog
          title={adding.newProject ? "New project" : `Upload to ${project?.name ?? "Review"}`}
          files={adding.files}
          askName={adding.newProject}
          onClose={() => setAdding(null)}
          onStart={start}
        />
      )}
      {stackOf && <StackDialog asset={assets?.find((a) => a.id === stackOf)} act={act} onClose={() => setStackOf(null)} />}
    </div>
  );
}

/** The folders view's grid, or the list view's column: the cards are its children either way (the steady list's). */
function ListOrGrid({ view, grid, children }: { view: "grid" | "list"; grid: React.RefObject<HTMLDivElement | null>; children: React.ReactNode }) {
  return view === "list" ? (
    <div ref={grid} className="flex flex-col gap-1.5">
      {children}
    </div>
  ) : (
    <FolderGrid ref={grid}>{children}</FolderGrid>
  );
}

/** A project (Review's folder): open it, drop videos (from here or the desktop) into it. A card, or a row (`row`). */
function ProjectCard({
  row = false,
  editable,
  project: p,
  contents: { assets, covers, finished },
  dragId,
  dragCount,
  act,
  onMove,
  onDropFiles,
  reveal,
}: {
  row?: boolean;
  editable: boolean;
  project: ReviewProject;
  reveal: Set<string>;
  contents: ReviewFolder;
  dragId: string | null;
  /** how many videos the card being dragged carries */
  dragCount: number;
  act: Act;
  onMove: (ids: string[]) => void;
  onDropFiles: (files: File[]) => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const allDone = assets.length > 0 && finished === assets.length;
  const folder: FolderProps = {
    name: p.name,
    to: `/review?p=${p.id}`,
    meta: (
      <>
        {assets.length} {assets.length === 1 ? "video" : "videos"}
        {finished > 0 && !allDone && ` · ${finished} finished`}
      </>
    ),
    drop: {
      enabled: editable,
      type: DRAG,
      onItems: onMove,
      onFiles: (files) => onDropFiles(media(files)),
      label: !dragId ? "Upload into this project" : dragCount > 1 ? `Move ${dragCount} videos into this project` : "Move into this project",
    },
    onRename: editable ? () => void askRename("Rename project", p.name).then((name) => name && act(patchReviewProject(p.id, { name }))) : undefined,
    menu: editable && assets.length > 0 && (
      <ContextMenuItem onClick={() => act(...markFinished(assets, !allDone))}>
        {allDone ? <><Undo2 /> Move to In progress</> : <><Check /> Mark finished</>}
      </ContextMenuItem>
    ),
    onDelete: editable ? () => setDeleting(true) : undefined,
    deleteLabel: "Delete project",
  };
  return (
    <>
      {row ? (
        <FolderRow {...folder} />
      ) : (
        <FolderCard {...folder} covers={covers.map((a) => ({ key: a.id, src: thumbUrl(a), hidden: !reveal.has(thumbUrl(a)) }))} />
      )}
      {deleting && (
        <DeleteProjectDialog
          project={p}
          assets={assets}
          onClose={() => setDeleting(false)}
          onDelete={() => act(deleteReviewProject(p.id), (l) => l.filter((x) => x.projectId !== p.id))}
        />
      )}
    </>
  );
}

/** Deleting a project takes its videos to the trash too (api/review.ts):
 *  say which, and with more than one, have "delete" typed first. */
function DeleteProjectDialog({
  project: p,
  assets,
  onClose,
  onDelete,
}: {
  project: ReviewProject;
  assets: ReviewAsset[];
  onClose: () => void;
  onDelete: () => void;
}) {
  const [typed, setTyped] = useState("");
  const many = assets.length > 1;
  const ok = !many || typed.trim().toLowerCase() === "delete";
  const go = () => {
    if (!ok) return;
    onDelete();
    onClose();
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="border-zinc-800 bg-zinc-950 text-zinc-200 sm:max-w-md">
        <DialogTitle>Delete “{p.name}”?</DialogTitle>
        <DialogDescription className="text-zinc-400">
          {assets.length === 0
            ? "The project is empty."
            : `${many ? `Its ${assets.length} videos move` : "Its video moves"} to the trash and can be restored for 30 days.`}
        </DialogDescription>
        {assets.length > 0 && (
          <ul className="flex max-h-60 flex-col gap-1 overflow-y-auto">
            {assets.map((a) => (
              <li key={a.id} className="flex items-center gap-2.5 rounded-md bg-zinc-900/60 p-1.5 text-sm">
                {a.versions.at(-1)?.status === "ready" ? (
                  <Picture src={thumbUrl(a)} alt="" className="h-9 w-16 shrink-0 rounded object-cover" />
                ) : (
                  <Film className="mx-4 h-5 w-5 shrink-0 text-zinc-600" />
                )}
                <span className="min-w-0 flex-1 truncate">{a.name}</span>
                {a.versions.length > 1 && <span className="shrink-0 text-xs text-zinc-500">{a.versions.length} versions</span>}
              </li>
            ))}
          </ul>
        )}
        {many && (
          <label className="flex flex-col gap-1.5 text-sm text-zinc-400">
            <span>
              Type <b className="text-zinc-200">delete</b> to confirm
            </span>
            <input
              autoFocus
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && go()}
              className="rounded-md border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-200 outline-none focus:border-red-500"
            />
          </label>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose} className="border-zinc-800 bg-transparent">
            Cancel
          </Button>
          <Button disabled={!ok} onClick={go} className="bg-red-600 text-white hover:bg-red-500">
            <Trash2 /> Delete project
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** A video: drag it onto another to stack it, drop files on it for a new
 *  version, Shift/⌘-click to pick it with others, right-click for everything else. */
function AssetCard({
  row = false,
  editable,
  asset: a,
  projects,
  dragId,
  dragCount,
  dragged,
  setDragId,
  picked,
  onPick,
  carried,
  onMove,
  onTrash,
  act,
  onDropVersion,
  onCaption,
  onEditStack,
  reveal,
}: {
  asset: ReviewAsset;
  /** Read: no status change, drags, drops, rename, move, stack, caption or delete */
  editable: boolean;
  reveal: Set<string>;
  projects: ReviewProject[];
  dragId: string | null;
  /** how many videos the card being dragged carries */
  dragCount: number;
  /** it's being dragged, alone or with the other picked videos */
  dragged: boolean;
  setDragId: (id: string | null) => void;
  picked: boolean;
  onPick: (range: boolean) => void;
  /** the videos a drag or "Move to" from this card takes: the picked ones when it's one of them */
  carried: () => string[];
  onMove: (projectId: string | null) => void;
  onTrash: () => void;
  act: Act;
  onDropVersion: (files: File[]) => void;
  onCaption?: () => void;
  onEditStack: () => void;
  /** a row of the list view, with the card's drags, drops, picks and menu */
  row?: boolean;
}) {
  const v = a.versions.at(-1);
  const [over, setOver] = useState(false);
  const to = `/review/${a.id}`;
  const setStatus = (s: Approval) => {
    const was = a.approval.status;
    const put = (to: Approval): [Promise<unknown>, Now] => [
      reviewApi(`/api/review/assets/${a.id}`).approve(to, undefined, undefined, a.versions.at(-1)?.n).then((r) => {
        if (r.finals && "error" in r.finals) toast.error(`Approved, not in Finals: ${r.finals.error}`);
      }),
      (l) => l.map((x) => (x.id === a.id ? { ...x, approval: { status: to } } : x)),
    ];
    act(...put(s), s === was ? undefined : { what: `set to ${APPROVAL[s].label}`, back: () => put(was) });
  };
  const moveTo = projects.filter((p) => p.id !== a.projectId);
  const many = carried().length;
  const statusMenu = !editable ? (
    <span className="flex items-center gap-1.5">
      <span className={cn("h-2 w-2 rounded-full", APPROVAL[a.approval.status].dot)} />
      {APPROVAL[a.approval.status].label}
    </span>
  ) : (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="-mx-1 flex items-center gap-1.5 rounded px-1 hover:bg-zinc-800 hover:text-zinc-200"
        title="Change status"
      >
        <span className={cn("h-2 w-2 rounded-full", APPROVAL[a.approval.status].dot)} />
        {APPROVAL[a.approval.status].label}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {STATUSES.map((s) => (
          <DropdownMenuItem key={s} onClick={() => setStatus(s)} className="gap-2">
            <span className={cn("h-2 w-2 rounded-full", APPROVAL[s].dot)} /> {APPROVAL[s].label}
            {s === a.approval.status && <Check className="ml-auto h-3.5 w-3.5" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const badges = (
    <>
              {a.versions.length > 1 && (
                <span className="flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-medium">
                  <Layers className="h-3 w-3" /> {v && versionLabel(v)}
                </span>
              )}
              {isFinished(a) && (
                  <span className="flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-semibold" title="Marked finished">
                    <Check className="h-3 w-3" /> Finished
                  </span>
              )}
              {v?.captioned && (
                <span className="rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-semibold" title="Captions burned in">
                  CC
                </span>
              )}
              {a.share?.enabled && (
                <span className="flex items-center rounded bg-black/70 px-1.5 py-0.5" title="Share link is on">
                  <Link2 className="h-3 w-3" />
                </span>
              )}
    </>
  );
  // the drags, drops and picks of a card and of a row
  const trigger = {
    draggable: editable,
    // Shift / ⌘ / Ctrl-click picks instead of opening
    onClickCapture: (e: React.MouseEvent) => {
      if (!e.shiftKey && !e.metaKey && !e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      onPick(e.shiftKey);
    },
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData(DRAG, carried().join(","));
      e.dataTransfer.effectAllowed = "move";
      // dim it after the browser has taken the drag picture, not in it
      requestAnimationFrame(() => setDragId(a.id));
    },
    onDragEnd: () => setDragId(null),
    onDragOver: (e: React.DragEvent) => {
      // a video stacks on one other; several go into a project, never onto a video
      if (!editable || dragged || (dragId && dragCount > 1)) return;
      e.preventDefault();
      e.stopPropagation();
      setOver(true);
    },
    onDragLeave: (e: React.DragEvent) => leftFor(e) && setOver(false),
    onDrop: (e: React.DragEvent) => {
      if (!editable) return;
      e.preventDefault();
      e.stopPropagation();
      setOver(false);
      const from = e.dataTransfer.getData(DRAG);
      if (from) {
        if (from !== a.id && !from.includes(",")) act(stackReviewAssets(a.id, from), (l) => l.filter((x) => x.id !== from));
      } else {
        onDropVersion(media(e.dataTransfer.files));
      }
    },
  };
  const comments = !!a.comments && (
    <span
      className={cn(
        "flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs tabular-nums",
        a.newComments ? "bg-violet-600 text-white" : "text-zinc-500",
      )}
      title={a.newComments ? `${a.newComments} new` : undefined}
    >
      <MessageSquare className="h-3.5 w-3.5" /> {a.comments}
    </span>
  );
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        {row ? (
        <div
          {...trigger}
          className={cn(
            "group relative flex items-center gap-3 rounded-lg border bg-zinc-900/50 py-1.5 pl-1.5 pr-3 transition-colors hover:border-violet-500/60",
            over || picked ? "border-violet-500 ring-2 ring-violet-500/40" : "border-zinc-800",
            dragged && "opacity-40",
          )}
        >
          <Link to={to} draggable={false} className="relative block h-12 w-20 shrink-0 overflow-hidden rounded bg-black">
            {v?.status === "ready" && (
              <Picture src={thumbUrl(a)} alt="" className="h-full w-full object-contain"
                style={reveal.has(thumbUrl(a)) ? undefined : { opacity: 0 }} />
            )}
            {v?.status === "processing" && <Loader2 className="absolute inset-0 m-auto h-4 w-4 animate-spin text-violet-400" />}
            {v?.status === "error" && <TriangleAlert className="absolute inset-0 m-auto h-4 w-4 text-red-400" />}
            {picked && (
              <span className="pointer-events-none absolute left-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-violet-600 text-white shadow">
                <Check className="h-3 w-3" />
              </span>
            )}
          </Link>
          <div className="min-w-0 flex-1">
            <Link to={to} draggable={false} className="block truncate text-sm font-medium text-zinc-100">
              {over ? `${dragId ? "Stack on top" : "Add"} as version ${a.versions.length + 1}` : assetTitle(a.name)}
            </Link>
            <div className="mt-1 flex items-center gap-1.5 text-xs text-zinc-500">
              {statusMenu}
              <span className="text-zinc-700">·</span>
              {timeAgo(a.updatedAt ?? a.createdAt)}
              {v?.status === "processing" && <span className="text-zinc-400">· Preparing {Math.round(v.progress * 100)}%</span>}
              {v?.status === "error" && <span className="truncate text-red-400">· {v.error}</span>}
            </div>
          </div>
          <div className="hidden shrink-0 gap-1.5 text-zinc-200 sm:flex [&>span]:bg-zinc-800">{badges}</div>
          {v && v.duration > 0 && <span className="shrink-0 text-xs tabular-nums text-zinc-500">{timecode(v.duration, 0)}</span>}
          {comments}
        </div>
        ) : (
        <div
          {...trigger}
          className={cn(
            "group relative overflow-hidden rounded-xl border bg-zinc-900/50 transition-colors hover:border-violet-500/60",
            over || picked ? "border-violet-500 ring-2 ring-violet-500/40" : "border-zinc-800",
            dragged && "opacity-40",
          )}
        >
          {picked && (
            <span className="pointer-events-none absolute left-2 top-2 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-violet-600 text-white shadow">
              <Check className="h-3.5 w-3.5" />
            </span>
          )}
          <Link to={to} draggable={false} className="relative block aspect-video bg-black">
            {v?.status === "ready" && (
              <Picture src={thumbUrl(a)} alt="" className="h-full w-full object-contain"
                style={reveal.has(thumbUrl(a)) ? undefined : { opacity: 0 }} />
            )}
            {v?.status === "processing" && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs text-zinc-400">
                <Loader2 className="h-5 w-5 animate-spin text-violet-400" />
                Preparing · {Math.round(v.progress * 100)}%
              </div>
            )}
            {v?.status === "error" && (
              <div className="absolute inset-0 flex items-center justify-center gap-2 px-4 text-center text-xs text-red-400">
                <TriangleAlert className="h-4 w-4 shrink-0" /> {v.error}
              </div>
            )}
            {over && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-violet-950/70 text-sm font-medium">
                {dragId ? "Stack on top" : "Add"} as version {a.versions.length + 1}
              </div>
            )}
            <div className="absolute bottom-2 left-2 flex gap-1.5">
              {badges}
            </div>
            {v && v.duration > 0 && (
              <span className="absolute bottom-2 right-2 rounded bg-black/70 px-1.5 py-0.5 text-[11px] tabular-nums">
                {timecode(v.duration, 0)}
              </span>
            )}
          </Link>
          <div className="flex items-start gap-3 px-3.5 py-3">
            <div className="min-w-0 flex-1">
              <Link to={to} draggable={false} className="block truncate text-sm font-medium text-zinc-100">
                {assetTitle(a.name)}
              </Link>
              <div className="mt-1 flex items-center gap-1.5 text-xs text-zinc-500">
                {statusMenu}
                <span className="text-zinc-700">·</span>
                {timeAgo(a.updatedAt ?? a.createdAt)}
              </div>
            </div>
            {comments}
          </div>
        </div>
        )}
      </ContextMenuTrigger>
      <ContextMenuContent className="w-56">
        <ContextMenuItem asChild>
          <Link to={to}>Open</Link>
        </ContextMenuItem>
        {editable && v?.status === "ready" && onCaption && (
          <ContextMenuItem onClick={onCaption}>
            <Captions /> Caption Studio
          </ContextMenuItem>
        )}
        {editable && (<>
        <ContextMenuItem
          onClick={() => void askRename("Rename video", a.name).then((name) => name && act(patchReviewAsset(a.id, { name })))}
        >
          Rename…
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuSub>
          <ContextMenuSubTrigger>Status</ContextMenuSubTrigger>
          <ContextMenuSubContent>
            {STATUSES.map((s) => (
              <ContextMenuItem key={s} onClick={() => setStatus(s)}>
                <span className={cn("h-2 w-2 rounded-full", APPROVAL[s].dot)} /> {APPROVAL[s].label}
                {s === a.approval.status && <Check className="ml-auto h-3.5 w-3.5" />}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuItem onClick={() => act(...markFinished([a], !isFinished(a)))}>
          {isFinished(a) ? <><Undo2 /> Move to In progress</> : <><Check /> Mark finished</>}
        </ContextMenuItem>
        {(a.projectId || moveTo.length > 0) && (
          <ContextMenuSub>
            <ContextMenuSubTrigger>{many > 1 ? `Move ${many} videos to` : "Move to"}</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              {a.projectId && <ContextMenuItem onClick={() => onMove(null)}>Top level</ContextMenuItem>}
              {moveTo.map((p) => (
                <ContextMenuItem key={p.id} onClick={() => onMove(p.id)}>
                  <Folder /> {p.name}
                </ContextMenuItem>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        {a.versions.length > 1 && (
          <ContextMenuItem onClick={onEditStack}>
            <Layers /> Edit stack…
          </ContextMenuItem>
        )}
        </>)}
        <ContextMenuSeparator />
        {v?.status === "ready" && (
          <ContextMenuItem asChild>
            <a href={`/api/review/assets/${a.id}/v/${v.n}/download?c=${v.createdAt}`} download>
              <Download /> Download {versionLabel(v)}
            </a>
          </ContextMenuItem>
        )}
        {editable && (
        <ContextMenuItem
          className="text-red-400"
          onClick={onTrash}
        >
          <Trash2 /> {many > 1 ? `Move ${many} videos to trash` : "Move to trash"}
        </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** A stack's versions, top (the main one) first: drag to reorder, or take
 *  one out as its own video. Closes itself once one version is left. */
function StackDialog({ asset: a, act, onClose }: { asset?: ReviewAsset; act: Act; onClose: () => void }) {
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  if (!a || a.versions.length < 2) return null;
  const rows = [...a.versions].reverse();
  const busy = a.versions.some((x) => x.status === "processing");
  // n stays as it is until the reload: a new n would fetch a thumb the server hasn't moved yet
  const mine = (versions: ReviewAsset["versions"]) => (l: ReviewAsset[]) =>
    l.map((x) => (x.id === a.id ? { ...x, versions } : x));
  const moveTo = (from: number, to: number) => {
    if (from === to) return;
    const order = [...rows];
    order.splice(to, 0, order.splice(from, 1)[0]);
    order.reverse();
    act(reorderReviewStack(a.id, order.map((x) => x.n)), mine(order));
  };
  const end = () => {
    setDragging(null);
    setOver(null);
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="max-h-[90dvh] overflow-y-auto border-zinc-800 bg-zinc-950 text-zinc-200 sm:max-w-lg"
      >
        <DialogTitle>Edit stack</DialogTitle>
        <DialogDescription className="text-zinc-500">
          {busy ? "Wait until every version is ready." : "Drag to reorder: the top version is the main one and names the video."}
        </DialogDescription>
        <div className="flex flex-col gap-1">
          {rows.map((x, i) => (
            <div
              key={`${x.n}:${x.createdAt}`}
              draggable={!busy}
              onDragStart={(e) => {
                e.stopPropagation();
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", String(i));
                setDragging(i);
              }}
              onDragOver={(e) => {
                if (dragging === null) return;
                e.preventDefault();
                e.stopPropagation();
                setOver(i);
              }}
              onDrop={(e) => {
                if (dragging === null) return;
                e.preventDefault();
                e.stopPropagation();
                moveTo(dragging, i);
                end();
              }}
              onDragEnd={end}
              className={cn(
                "flex items-center gap-2.5 rounded-md border px-2 py-1.5",
                i === 0 ? "border-violet-500/60 bg-zinc-900" : "border-transparent hover:bg-zinc-900/60",
                over === i && dragging !== i && "border-dashed border-violet-400",
                dragging === i && "opacity-40",
              )}
            >
              <GripVertical className={cn("h-4 w-4 shrink-0 text-zinc-600", !busy && "cursor-grab")} />
              <span className="flex h-10 w-16 shrink-0 items-center justify-center overflow-hidden rounded bg-black">
                {x.status === "ready" ? (
                  <Picture src={versionThumbUrl(a.id, x)} alt="" className="h-full w-full object-contain" />
                ) : x.status === "processing" ? (
                  <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
                ) : (
                  <TriangleAlert className="h-4 w-4 text-red-400" />
                )}
              </span>
              <span className="w-7 shrink-0 text-sm font-medium">V{a.versions.length - i}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-zinc-200" title={x.name}>
                  {x.name}
                </span>
                <span className="block text-[11px] text-zinc-500">
                  {i === 0 ? "Main · " : ""}
                  {x.duration > 0 ? timecode(x.duration, 0) : ""}
                  {x.captioned ? " · CC" : ""}
                </span>
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                className="h-7 shrink-0 text-xs text-zinc-400 hover:text-zinc-100"
                onClick={() => act(unstackReviewAsset(a.id, x.n), mine(a.versions.filter((y) => y !== x)))}
              >
                Unstack
              </Button>
            </div>
          ))}
        </div>
        <div className="flex justify-end">
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            className="border-zinc-800 bg-transparent text-xs"
            onClick={() => {
              act(unstackReviewAsset(a.id));
              onClose();
            }}
          >
            <Layers /> Unstack all {a.versions.length}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Deleted videos, kept for 30 days: restore one, or delete it for good. */
function TrashView({ editable, onRestored }: { editable: boolean; onRestored: () => void }) {
  // the saved trash shows at once (lib/local-cache), refreshed underneath
  const trash = useCachedLoad("/api/review/trash", listReviewTrash);
  const items = trash.data;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(
    () => trash.refresh().catch((e: Error) => setError(e.message)),
    [trash.refresh],
  );
  // the hook fetches on mount; `load` is for the actions below
  const run = (change: Promise<unknown>) => {
    setBusy(true);
    setError("");
    return change
      .then(() => {
        void load();
        onRestored();
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  };

  if (!items)
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/50">
            <div className="aspect-video bg-black" />
            <div className="h-16" />
          </div>
        ))}
      </div>
    );
  return (
    <>
      {error && <p className="mb-4 text-sm text-red-400">{error}</p>}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-zinc-500">
          {items.length ? "Videos in the trash are deleted after 30 days." : "No deleted videos"}
        </p>
        {editable && items.length > 0 && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              void confirmDialog({
                title: "Empty the trash?",
                body: `Every video in the trash (${items.length}) is deleted forever.`,
                ok: "Empty trash",
                danger: true,
              }).then((yes) => {
                if (yes) void run(emptyReviewTrash());
              });
            }}
          >
            <Trash2 /> Empty trash
          </Button>
        )}
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((a) => (
          <div key={a.id} className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/50">
            <div className="aspect-video bg-black">
              {/* dimmed on the wrapper: the picture's own fade-in owns its opacity */}
              <div className="h-full w-full opacity-60">
                <Picture src={trashThumbUrl(a.id)} alt="" className="h-full w-full object-contain" />
              </div>
            </div>
            <div className="flex items-center gap-2 px-3.5 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-zinc-100">{a.name}</p>
                <p className="mt-1 text-xs text-zinc-500">Deleted {timeAgo(a.deletedAt ?? 0)}</p>
              </div>
              {editable && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                className="h-7 border-zinc-800 bg-transparent text-xs"
                onClick={() => void run(restoreReviewAsset(a.id))}
              >
                <Undo2 /> Restore
              </Button>
              )}
              {editable && (
              <button
                disabled={busy}
                title="Delete forever"
                aria-label="Delete forever"
                onClick={() => {
                  void confirmDialog({ title: `Delete “${a.name}” forever?`, ok: "Delete forever", danger: true })
                    .then((yes) => {
                      if (yes) void run(deleteForever(a.id));
                    });
                }}
                className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-red-400 disabled:opacity-50"
              >
                <Trash2 className="h-4 w-4" />
              </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
