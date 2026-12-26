import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { Activity, Folder, FolderCog, Instagram, MoreHorizontal, Music, RefreshCw, Search, Settings2, Trash2, Upload, X } from "lucide-react";
import type { AssetCard, AssetKind, AssetPage, Collection, LibrarySort, LibrarySummary, SearchHit, WatchStatus } from "@contracts/library";
import { ScanStatus } from "./library/ScanStatus";
import { LIBRARY_SETUP_DONE, hostsNone, hostsOriginals, hostsProxies, kindOf, LIBRARY_WORDS, uploadSent } from "@contracts/library";
import { libraryDirTrail } from "@contracts/storage";
import { AppBar } from "@/components/AppBar";
import { CtMark } from "@/components/CtMark";
import { BrowseBar, NewFolderButton } from "@/components/browse/Bar";
import { askFolderName, askRename } from "@/components/browse/browse";
import type { FolderProps } from "@/components/browse/Folder";
import { FolderSections } from "./library/FolderSections";
import { FolderGrid } from "@/components/browse/Grid";
import { FolderTrail } from "@/components/browse/ToolFolders";
import { persistSort } from "@/components/browse/views";
import { LibrarySetup } from "./library/Setup";
import { LibraryProgressBar } from "@/components/LibraryProcessing";
import { LibraryHealthButton, LibraryStatusDialog } from "./library/Health";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu";
import { ProjectSwitcher } from "@/components/workspace/ProjectSwitcher";
import {
  createCollection,
  createLibrary,
  deleteCollection,
  getAsset,
  getWatch,
  isFinals,
  listAllAssets,
  listAssets,
  listCollections,
  listLibraries,
  listSources,
  fileClips,
  undoFiling,
  moveCollection,
  orderCollections,
  renameCollection,
  folderBlur,
  searchLibrary,
  setTrashed,
  emptyTrash,
  libraryZipUrl,
  saveChecked,
  listTags,
  redoMany,
  retryClips,
  updateAsset,
} from "@/lib/library";
import { cachedUrls, putCached, readCached, useCachedLoad, warmCached } from "@/lib/local-cache";
import { warmPhoto } from "@/lib/photo-cache";
import { currentWorkspace } from "@/lib/current-workspace";
import { thisMacBridge } from "@/lib/thisMac";
import { afterBlur, scanWatchNow, setAssetBlur } from "@/lib/library";
import { canChange, useAuth, useMe } from "@/lib/auth";
import { faceBlurOn } from "./library/face-blur";
import { useAddFiles } from "./library/AddFiles";
import { useWorkspace } from "@/lib/workspace";
import { confirmDialog } from "@/lib/dialogs";
import { undoable } from "@/lib/undo";
import { libraryFacets } from "@/lib/library-slots";
import { warmThumbs } from "@/lib/warm-thumbs";
import { ClipPanel } from "./library/ClipPanel";
import { AssetRow, AssetTile, LIST_CONTAINER, RowFrame, TileFrame } from "./library/ClipCards";
import { commonAspect, placeholderShown } from "./library/Placeholders";
import { ImportCards, ImportProgress } from "./library/ImportProgress";
import { useImportQueue, useImportRefresh, type QueueItem } from "@/lib/import-queue";
import { ClipView } from "./library/ClipView";
import { FoundInClips } from "./library/FoundInClips";
import { browsableFolders, clipHref, folderMoveOptions, folderTo, foldersAt, holdsClips, moveOptions, moveSteps, takesFolders, trailOf } from "./library/folders";
import { ClipShare } from "./library/ClipShare";
import { useEndOfList, useEscapeSteps, useSelectAll, watchesEnd } from "./library/grid";
import { ClipMenu, ClipPick, PickBar, redoKinds, RevealItem, usePicks } from "./library/Selection";
import { setOffline, useOffline } from "./library/offline-state";
import { thisMacDevice } from "@/lib/providers";
import { LibrarySettings, needsAttention } from "./library/LibrarySettings";
import { useLibraryDrop } from "./library/LibraryDrop";
import { EmptyDrop } from "./library/EmptyDrop";
import { CantRead, isServerHere, lookForNew, lookedLine, useWaitingFolders } from "./library/Import";
import { repairPictures, repairStrips } from "@/lib/onMac";
import { SourceMediaItems } from "./library/SourceMediaItems";
import { useOrganize } from "./library/Organize";
import { anyFilter, withSaved } from "./library/Filters";
import { canReveal, clipDownload, needsProxyDownload } from "./library/clip";
import type { LibraryFilters } from "@/lib/library";
import { restoreFolder, setFolderRule, tabCounts, type TabCounts } from "./library/api";
import { GalleryFrame, GalleryGrid, GalleryTile } from "./library/Gallery";
import { toggleQuickPlay } from "./library/quick-play";
import { Near } from "./library/Near";
import { DRAG, putBack, ROLL_LABEL, rollOfFolder, takeOut, takesRoll, type Roll } from "./library/moves";
import type { AssistantRef } from "@contracts/assistant";
import { CLIP_CARDS, LIBRARY_REFS, type DraggedClip } from "@/lib/chat-clips";
import { ActiveFilters, LibrarySidebar, SidebarSheet, sidebarPicked } from "./library/Sidebar";
import { ListHeader, SortControls } from "./library/SortControls";
import { initialSort, libraryPageKey, SORT_KEY } from "./library/opening-pictures";
import { noBrowserMenu, SpaceMenu } from "./library/SpaceMenu";
import { InstagramAdd } from "./library/InstagramAdd";
import { LibraryTabs, useTabPreferences, withHidden, type Tab } from "./library/Tabs";
import { automaticAbout, SmartFolderLine, FolderSettingsDialog, NewFolderDialog, ReorganizeDialog, type FolderChanges } from "./library/SmartFolders";
import { TabSettingsDialog } from "./library/TabSettings";
import { cardColumns, LibraryViewMenu, useCardSize, useLibraryView } from "./library/views";

/**
 * Media Library (/library): the person's raw materials, one library's footage. An empty library is this same page,
 * as one drop box with no toolbar (./library/EmptyDrop.tsx) in place of the grid (the first upload's dialog asks
 * how to sort the files, ./library/Organize.tsx); a drop anywhere on it adds files and folders (./library/LibraryDrop.tsx).
 * Left: the sidebar (./library/Sidebar.tsx: sort, when, where, tags, kinds, a plug-in's own filters; a sheet on a
 * narrow window). Above the grid: the page's own row (left: search, View with the layout and card size, More with Library
 * settings and the Trash; right: New folder and Upload), then the
 * tabs (./library/Tabs.tsx: All, A-roll, B-roll, Videos, Photos, Audio, then the folders the person made tabs: New tab
 * in the row's menu, Tab settings, dragged into an order; every other folder is a card under the tabs). Three
 * views (./library/views.tsx): Folders and List browse folders and unfiled clips. Gallery shows all matching media,
 * with folder shortcuts on All. `?f=` opens a folder, `?trash=1` the Trash. Search looks in the whole library
 * from the top, in the folder when one is open: titles and tags (FTS5, api/library/query.ts) and what is said in the
 * clips (api/library/search.ts), where a moment found (a line said, a shot, a timeline moment) opens the preview at its second. A card opens its preview; dragged
 * onto a folder or a tab it moves there, at once on screen (./library/moves.ts), with Undo. Right-click on the empty
 * space: New folder (in the folder open), Upload. The import queue keeps going across pages. A card being prepared updates when the server
 * finishes it (the change stream), without polling. Finals has its own tool (/finals): its folder is not shown here.
 */

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The libraries whose photos with no picture and stray strips this window has asked this Mac for, once a session (repairPictures, repairStrips). */
const picturesRepaired = new Set<string>();

function addedKeys() {
  return new Set(useImportQueue.getState().items.filter((u) => u.status === "added").map((u) => u.key));
}

// The context menu mounts its contents only when opened. Build one list of destinations then.
function MoveFolderMenu({ folders, folder, onMove }: {
  folders: Collection[];
  folder: Collection;
  onMove: (c: Collection, to: { id: string | null; name: string }) => void;
}) {
  const options = rollOfFolder(folder) ? [] : folderMoveOptions(folders, folder);
  return options.length ? (
    <ContextMenuSub>
      <ContextMenuSubTrigger>Move to</ContextMenuSubTrigger>
      <ContextMenuSubContent className="max-h-80 overflow-y-auto">
        {options.map((o) => (
          <ContextMenuItem key={o.id ?? "top"} style={{ paddingLeft: 8 + o.depth * 12 }} onSelect={() => onMove(folder, o)}>
            {o.name}
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  ) : null;
}

export default function LibraryPage() {
  // the lists are saved copies (lib/local-cache): they paint on the first frame and the change stream's library topic
  // reads them again (an upload elsewhere, a picture or transcript the server finished), so nothing here polls
  const libs = useCachedLoad<LibrarySummary[]>("/api/library", listLibraries);
  const libraries = libs.data;
  const setLibraries = libs.set;
  const [libraryId, setLibraryId] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  const [mediaTab, setMediaTab] = useState<{ library: string; kind: AssetKind | "all"; roll: Roll | null } | null>(null);
  const [facets, setFacets] = useState<Record<string, string[]>>({}); // plug-in sidebar filters picked so far
  const [filters, setFilters] = useState<LibraryFilters>({}); // tags, when, where (./library/Filters.tsx)
  const [sharing, setSharing] = useState<AssetCard | null>(null); // the clip whose share box is open (right-click Share…)
  const [setting, setSetting] = useState<Collection | null>(null); // the folder whose Folder settings is open
  const [tabSettings, setTabSettings] = useState(false);
  const [reorganizing, setReorganizing] = useState(false);
  const [tags, setTags] = useState<string[]>([]); // the library's tags, most used first (Add tag)
  const [preview, setPreview] = useState<AssetCard | null>(null);
  const [startAt, setStartAt] = useState(0); // the second the preview opens at (a line said in it)
  const [found, setFound] = useState<{ hits: SearchHit[]; meaningGettingReady: boolean; meaningFailed?: string; meaningNeedsKey?: "add" | "ask" } | null>(null); // a search's answer
  const [error, setError] = useState<string | null>(null);
  const [sort, setSort] = useState(initialSort);
  // the one sort: Sort by, its order button and the list's headers all write it
  const pickSort = (v: LibrarySort) => {
    setSort(v);
    persistSort(SORT_KEY, v);
  };
  // a plain browser is for viewing: the library opens on the Gallery there, until the person picks a view
  const [view, setView] = useLibraryView(useMe()?.viewOnly ? "gallery" : undefined);
  // the kind and roll are the Gallery's tabs: no other view shows them, so none keeps them
  useEffect(() => {
    if (view !== "gallery") setMediaTab(null);
  }, [view]);
  const [cardSize, setCardSize] = useCardSize();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const columns = cardSize === null ? undefined : cardColumns(cardSize);
  const navigate = useNavigate();
  const [source, setSource] = useState(""); // "" = this library, else a plug-in source's id (its cards only)
  const [sourceList, setSources] = useState<{ id: string; label: string }[] | null>(null); // null: not read yet
  const sources = sourceList ?? [];
  const picker = useRef<HTMLInputElement>(null);
  const seq = useRef(0);
  const loading = useRef<string | null>(null); // the cursor of the page on its way
  const loc = useLocation();

  const library = libraries?.find((l) => l.id === libraryId) ?? libraries?.[0] ?? null;
  const libId = library?.id;
  const activeMedia = view === "gallery" && mediaTab?.library === libId ? mediaTab : null;
  const kind = activeMedia?.kind ?? "all";
  const roll = activeMedia?.roll ?? null;
  // this library's files on their way in (the queue is the whole app's)
  const hasUploads = useImportQueue((s) => s.items.some((u) => u.libraryId === libId));
  /** a workspace given to this person by its owner, or the Media Library on Read for them: to look at and download from,
   *  never change (the server refuses). `canAdd`: the owner's library takes their uploads all the same (Read & write). */
  const me = useMe();
  const faceBlur = useWorkspace((s) => faceBlurOn(me, s.pluginsOff, s.currentProjectId));
  const readOnly = !!library?.readOnly || (!!me && !canChange(me, "media"));
  // the page's own writes read these again too ({ own }): a refresh right after a write can join a read that started
  // before it, and without the write's own notice that read's answer would stand (an Undo that never showed)
  const folderList = useCachedLoad<Collection[]>(libId ? `/api/library/${libId}/collections` : null, () => listCollections(libId!), { own: true });
  // Finals has its own tool (/finals reads this folder's pieces): it is kept, never shown or offered here
  const collections = (folderList.data ?? []).filter((c) => !isFinals(c));
  const browsable = browsableFolders(collections);
  const { hiddenTabs, hideTab, firstTab, setFirstTab } = useTabPreferences(libId, collections.flatMap((c) => rollOfFolder(c) ?? []));
  const reloadFolders = () => void folderList.refreshAfterWrite().catch((e) => setError(message(e)));
  // the open folder (?f=), or the Trash (?trash=1); a folder that is gone is the top level once the folders are known
  const [linked] = useSearchParams(); // also ?library=&asset=: a link from outside the page to one item (a plug-in's list of matches)
  const trash = linked.get("trash") === "1";
  const asked = trash ? null : linked.get("f");
  const open = asked && (!folderList.data || collections.some((c) => c.id === asked)) ? asked : null;
  const openFolder = collections.find((c) => c.id === open);
  const smart = openFolder?.kind === "smart" ? openFolder : undefined;
  /** Only plain folders have memberships to move out of. */
  const into = openFolder && holdsClips(openFolder) ? openFolder.id : null;
  /** Adds and new folders can also target the A-roll and B-roll folders. */
  const nestHere = openFolder && takesFolders(openFolder) ? openFolder.id : null;
  const trail = trailOf(collections, open, trash);
  // the footage folders (the owner's view; anyone else gets an error and no settings): an empty grid says whether clips
  // are on their way from one
  const watchLoad = useCachedLoad<WatchStatus>(libId ? `/api/library/${libId}/watch` : null, () => getWatch(libId!), { own: true });
  const watch = watchLoad.data;
  const waitingFolders = useWaitingFolders(libId); // Media folders waiting for Allow on this Mac: the empty page's one thing, else a bar on top
  const remoteFolders = !!watch?.scans?.length || !!waitingFolders.sources.length;
  const storageError = !!watchLoad.error || (watch?.allowed === false && waitingFolders.unavailable && !watch.scans);
  const refreshFolders = () => {
    waitingFolders.refresh();
    void watchLoad.refresh().catch(() => {});
  };
  useEffect(() => {
    window.addEventListener(LIBRARY_SETUP_DONE, refreshFolders);
    return () => window.removeEventListener(LIBRARY_SETUP_DONE, refreshFolders);
  }, [libId, watchLoad.refresh]);
  const adding = !!watch?.folders.some((f) => f.adding > 0);
  // the setup: the owner's only (watch is theirs alone). Until the library is set up it is the page itself, with no way
  // around it; after that ?setup=1 opens it again as a sheet
  // an account that only reads here (Read, or a plain browser) is never asked to set the library up
  const needsSetup = !!watch && !!library && !library.settings.setupAt && !readOnly;
  const setupOpen = !!watch && linked.get("setup") === "1" && !needsSetup && !readOnly;
  const closeSetup = () => navigate("/library", { replace: true });

  // ?clip= is the clip open (?asset= in older links), ?library= the library when not the first: Back closes the clip,
  // Forward opens it again, a link opens it. Read from the address itself on Back and Forward too: the router's copy can
  // stay behind while the clip's window is open
  const clipIn = (p: URLSearchParams) => p.get("clip") ?? p.get("asset");
  const [clipId, setClipId] = useState(() => clipIn(linked));
  useEffect(() => setClipId(clipIn(linked)), [linked]);
  useEffect(() => {
    const onPop = () => setClipId(clipIn(new URLSearchParams(window.location.search)));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const linkedLib = linked.get("library");
  useEffect(() => {
    if (linkedLib) setLibraryId(linkedLib);
  }, [linkedLib]);

  useEffect(() => {
    const t = setTimeout(() => setTerm(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  // Gallery tabs describe the whole library. Only the top of the folder browser leaves filed clips out.
  const picked = !!roll || Object.values(facets).some((v) => v.length) || anyFilter(filters);
  const folder: { trashed?: true; collectionId?: string; unfiled?: true } = trash
    ? { trashed: true }
    : open
      ? { collectionId: open }
      : view !== "gallery" && !picked && !source && !term
        ? { unfiled: true }
        : {};
  // Available offline (M14): the person's own list of clips, as `versions`: location filters that check this computer take them
  const offline = useOffline();
  const activeLocation = filters.location ?? smart?.query?.location;
  const locationUsesOffline = activeLocation === "here" || activeLocation === "here-only" || activeLocation === "server-only";
  const query = {
    q: term || undefined,
    kind: kind === "all" ? undefined : [kind],
    facets,
    ...folder,
    source: source || undefined,
    roll: roll ?? undefined,
    sort,
    ...filters,
    ...(locationUsesOffline && offline.versions.length ? { versions: offline.versions } : {}),
  };
  const pageKey = libId ? libraryPageKey(libId, query) : null;
  // A dense gallery can show more than the default 60 clips in one screen. Save a full page on
  // this device and ask for the same size on scroll. Page size does not change the view's identity.
  const listing = view === "gallery" ? { ...query, limit: 200 } : query;
  const first = useCachedLoad<AssetPage>(pageKey, () => listAssets(libId!, listing), { own: true });
  // Visible cards start their reads first. The background pass yields to idle time before each page.
  const ready = !!first.data;
  useEffect(() => {
    if (libId && ready) void warmThumbs(libId);
  }, [libId, ready]);
  const reload = () => void first.refreshAfterWrite().catch((e) => setError(message(e)));
  const workspace = currentWorkspace();
  const viewKey = JSON.stringify([workspace, me?.username, pageKey]);
  const [more, setMore] = useState<(AssetPage & { key: string; refreshing?: string }) | null>(null);
  const extra = more && more.key === viewKey ? more : null;
  // another view: a page or Select all still loading for the last one is dropped
  useEffect(() => {
    loading.current = null;
    setMore(null);
    return () => { ++seq.current; };
  }, [viewKey]);
  // while a term is typed the grid is the search's own answer, best first: by words, by what is said, or by meaning. A
  // saved search with words runs that search, and a term typed in it narrows it
  const words = [smart?.query?.q, term].filter(Boolean).join(" ");
  const searching = !!words && !trash && !source;
  const items = useMemo(() => {
    if (searching) return [...new Map((found?.hits ?? []).map((h) => [h.asset.id, h.asset])).values()];
    const head = first.data?.items ?? [];
    if (!extra?.items.length) return head;
    const headIds = new Set(head.map((a) => a.id));
    return [...head, ...extra.items.filter((a) => !headIds.has(a.id))];
  }, [searching, found?.hits, first.data?.items, extra?.items]);
  const said = found?.hits.filter((h) => h.seconds !== undefined) ?? [];
  const next = searching ? undefined : extra ? extra.next : first.data?.next;
  // the tabs' counts (A-roll, B-roll, photos), read again after every change to the library
  const counts = useCachedLoad<TabCounts>(libId ? `/api/library/${libId}/counts` : null, () => tabCounts(libId!), { own: true });
  // in the sort picked, by the server (api/library/query.ts) across every page; a search keeps its own order, best first
  const shown = items;
  const previewIndex = preview ? shown.findIndex((a) => a.id === preview.id) : -1;
  const previousClip = shown[previewIndex - 1];
  const nextClip = previewIndex < 0 ? undefined : shown[previewIndex + 1];
  const photoRevision = useRef(0);
  const narrowed = !!term || kind !== "all" || !!roll || Object.values(facets).some((v) => v.length) || !!source || anyFilter(filters);
  // the top-level folders that can be tabs of the Gallery (the A-roll and B-roll folders have their own), and the ones
  // that are: a folder is a tab only when the person made it one (owner, 2026-12-11: a tab for every top-level folder
  // filled the row). `tabRow`: their ids in the row's order
  // Keep the latest choice visible even if an earlier write triggers a background refresh.
  const [pendingTabs, setPendingTabs] = useState<{ library: string; ids: string[] } | null>(null);
  const tabSaves = useRef(Promise.resolve());
  const pendingOrder = pendingTabs && pendingTabs.library === libId ? new Map(pendingTabs.ids.map((id, i) => [id, i])) : null;
  const roots = browsable.filter((c) => c.parentId === null && !rollOfFolder(c));
  const topFolders = pendingOrder
    ? roots.map((c): Collection => ({ ...c, tab: pendingOrder.has(c.id) ? true : undefined }))
        .sort((a, b) => (pendingOrder.get(a.id) ?? pendingOrder.size) - (pendingOrder.get(b.id) ?? pendingOrder.size))
    : roots;
  const tabRow = topFolders.filter((c) => c.tab).map((c) => c.id);
  // a folder whose tab is in the row now: a roll's unless hidden, a folder made a tab unless hidden in this browser
  const hasTab = (c: Collection) => {
    const r = rollOfFolder(c);
    return r ? !hiddenTabs.includes(r) : (pendingOrder?.has(c.id) ?? !!c.tab) && !hiddenTabs.includes(c.id);
  };
  // A kind, roll or filter asks for matching media. A text search also finds folders by name.
  const shownFolders =
    trash || source || kind !== "all" || picked
      ? []
      : foldersAt(browsable, open, term).filter((c) => term || view !== "gallery" || open || !hasTab(c));

  // an empty library says what it is for and the folder to choose in place of the grid: no clip in it (its folders,
  // the default ones say, hold none either), nothing in its trash, no footage folder, no plug-in source, no upload on
  // its way. Until all of that is known the grid's frame stands.
  const foldersKnown = !!folderList.data || !!folderList.error;
  const emptyView = !open && !trash && !narrowed && first.data?.items.length === 0 && collections.every((c) => !c.count);
  const trashPeek = useCachedLoad<AssetPage>(emptyView && libId ? `/api/library/${libId}/assets?view=trash-peek` : null, () =>
    listAssets(libId!, { trashed: true, limit: 1 }),
  );
  const watchKnown = watch !== null || !!watchLoad.error;
  const firstScreen =
    emptyView &&
    foldersKnown &&
    watchKnown &&
    sourceList?.length === 0 &&
    !watch?.folders.length &&
    !storageError && !remoteFolders &&
    !hasUploads &&
    trashPeek.data?.items.length === 0;
  // nothing at all yet (no clip and no folder): the page is the drop box, with no toolbar (11-19, Andri)
  const bare = firstScreen && !browsable.some(holdsClips);
  const settling = emptyView && !firstScreen && (!foldersKnown || !watchKnown || !trashPeek.data || !sourceList); // still finding out: the frame, not a wrong screen

  // the plug-in sources this account may browse here (none unless a plug-in brings one)
  useEffect(() => {
    if (!libId) return;
    listSources(libId)
      .then(setSources)
      .catch(() => setSources([]));
  }, [libId]);

  // the search: the clips found for the grid, and the lines said in them. In a saved search: its words, kind and roll
  // with the ones picked now
  useEffect(() => {
    setFound(null);
    if (!libId || !searching) return;
    let live = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const saved = smart?.query;
    // asked again while the search's English line for the pictures is being written, so its picture hits join the list
    const run = (): void => {
      const revision = photoRevision.current;
      void searchLibrary(libId, words, {
        facets,
        kind: kind === "all" ? saved?.kind?.[0] : kind,
        collectionId: smart ? undefined : (open ?? undefined),
        roll: roll ?? saved?.roll,
        ...withSaved(filters, saved),
        ...(locationUsesOffline && offline.versions.length ? { versions: offline.versions } : {}),
      })
        .then((r) => {
          if (!live) return;
          if (revision !== photoRevision.current) return run();
          setFound(r);
          if (r.picturesPending && ++tries < 6) again = setTimeout(() => void run(), 2500);
        })
        .catch((e) => live && (setFound({ hits: [], meaningGettingReady: false }), setError(message(e))));
    };
    void run();
    return () => {
      live = false;
      clearTimeout(again);
    };
  }, [libId, words, open, smart, facets, kind, roll, searching, filters, offline.versions]);

  const opened = useRef("");
  const openClip = (a: AssetCard, at = 0) => {
    // a plug-in source's item (external ref) has no library asset to open here yet: its own page holds it
    if (a.id.startsWith("ext_")) return;
    // Start the Mac's own file read while the panel mounts and checks the drive.
    warmPhoto(me?.username, a);
    // opened from a search: a video plays from its best moment (hits come best first), what is said, a shot or a timeline moment
    if (!at && searching) at = found?.hits.find((h) => h.asset.id === a.id && h.seconds !== undefined)?.seconds ?? 0;
    setStartAt(at);
    setPreview(a);
    opened.current = a.id;
    // picked by a tag: a video opens where its shot or a line said names the tag (a search's hit for it), when one does
    const tags = filters.tags ?? [];
    if (!at && tags.length && a.kind === "video" && libId)
      void searchLibrary(libId, tags.join(" "))
        .then((r) => r.hits.find((h) => h.asset.id === a.id && h.seconds !== undefined)?.seconds)
        .then((s) => s && opened.current === a.id && setStartAt(s), () => {});
    const p = new URLSearchParams(linked);
    p.delete("asset");
    p.delete("at");
    p.set("clip", a.id);
    if (libId && libId !== libraries?.[0]?.id) p.set("library", libId);
    else p.delete("library");
    // a clip opened over another (the window's arrows) takes its place: Back still closes the window
    navigate({ search: `?${p}` }, clipId ? { replace: true, state: pushedHere() ? { clip: true } : null } : { state: { clip: true } });
    setClipId(a.id);
  };
  /** this page put the open clip in the history (Back closes it), rather than a link opening it */
  const pushedHere = () => {
    const h = window.history.state as { usr?: { clip?: boolean } | null } | null; // the browser's entry; a test's router has none
    return !!(h && "usr" in h ? h.usr : (loc.state as { clip?: boolean } | null))?.clip;
  };
  const closeClip = () => {
    setPreview(null);
    setClipId(null);
    if (pushedHere()) return void navigate(-1);
    const p = new URLSearchParams(linked);
    p.delete("clip");
    p.delete("asset");
    p.delete("at");
    navigate({ search: p.size ? `?${p}` : "" }, { replace: true });
  };
  useEffect(() => {
    if (!clipId) return setPreview(null);
    const lib = linkedLib ?? libId;
    if (!lib || preview?.id === clipId) return;
    // a link to a shot (More like this) opens at its second
    setStartAt(Number(new URLSearchParams(window.location.search).get("at")) || 0);
    const known = items.find((a) => a.id === clipId);
    if (known) return setPreview(known);
    let live = true;
    getAsset(lib, clipId).then(
      (a) => live && setPreview(a),
      (e) => live && setError(message(e)),
    );
    return () => void (live = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipId, linkedLib, libId]);

  // When the end nears, draw the saved page immediately while refreshing it. Only advance the
  // observer after that refresh, since new or removed clips can change the following cursor.
  const loadMore = () => {
    if (!libId || !next || !pageKey || pickingAll === pageKey || extra?.refreshing || loading.current === next) return;
    const mine = ++seq.current;
    const cursor = next;
    loading.current = cursor;
    const user = me?.username;
    const key = `${pageKey}&cursor=${encodeURIComponent(cursor)}`;
    const cached = readCached<AssetPage>(user, key);
    const append = (page: AssetPage, refreshing?: string) => {
      setMore((m) => {
        const previous = m?.key === viewKey ? m : null;
        // A local edit or Select all supersedes the provisional page.
        if (cached && !refreshing && previous?.refreshing !== cursor) return m;
        const before = previous?.refreshing === cursor ? previous.items.slice(0, extra?.items.length ?? 0) : previous?.items;
        return { key: viewKey, items: [...(before ?? []), ...page.items], next: page.next, refreshing };
      });
    };
    if (cached) append(cached, cursor);
    const load = () => listAssets(libId, { ...listing, cursor });
    const fresh = user ? warmCached(key, load).then(() => readCached<AssetPage>(user, key)) : load();
    fresh
      .then((page) => {
        if (mine !== seq.current || workspace !== currentWorkspace()) return;
        if (page) startTransition(() => append(page));
        else if (cached) append(cached);
      })
      .catch((e) => {
        if (mine !== seq.current) return;
        if (cached) append(cached);
        else setError(message(e));
      })
      .finally(() => {
        if (mine === seq.current) loading.current = null;
      });
  };
  const endOfList = useEndOfList(loadMore, extra?.refreshing ? undefined : next);
  const [pickingAll, setPickingAll] = useState<string | null>(null); // the view whose every clip is being read for Select all


  // the Mac app with the server elsewhere: files are indexed where they are, never uploaded, unless the library's upload
  // setting says so (Library settings and Settings → Media Library, UploadSelect)
  const serverKind = useAuth((s) => s.kind);
  const serverHere = isServerHere(serverKind, watch);
  const upload = useRef(library ? uploadSent(library.settings) : "none");
  upload.current = library ? uploadSent(library.settings) : "none";
  const macRemote = !!thisMacBridge() && !serverHere;
  const onMac = macRemote && !hostsOriginals(upload.current) && !hostsProxies(upload.current);
  // the add of files: the sheet, then the import queue (./library/AddFiles.tsx), the same in the AI Editor's Media Pool
  const { add: addFilesRaw, checking, dialog: importDialog } = useAddFiles({
    library, watch, folder: nestHere, folderNames: nestHere ? libraryDirTrail(trail, collections) : undefined,
    folderBlur: openFolder?.blur, faceBlur, onError: setError,
  });
  const addFiles = (files: FileList | File[] | null, paths?: Map<File, string>) => {
    setError(null);
    return addFilesRaw(files, paths);
  };
  useEffect(() => setError(null), [libId, open, trash]);
  // A late date or automatic filing can put a clip on another page. Retire only the Added cards
  // that predate a successful read. An older response arriving mid-batch cannot account for them.
  const [settled, setSettled] = useState(addedKeys);
  const [retrying, setRetrying] = useState(false);
  const refreshImports = () => {
    const added = addedKeys();
    return Promise.allSettled([
      first.refreshAfterWrite().then(() => setSettled(added)),
      folderList.refreshAfterWrite(),
      counts.refreshAfterWrite(),
    ]);
  };
  const retryImports = () => {
    setRetrying(true);
    void refreshImports().finally(() => setRetrying(false));
  };
  useImportRefresh(libId, refreshImports);
  const readError = first.error || folderList.error || counts.error;
  const alertMessage = error ?? ((!libraries && libs.error) || (readError && "Could not refresh the library"));

  const saved = (l: LibrarySummary) => setLibraries((all) => all?.map((x) => (x.id === l.id ? l : x)) ?? all);
  const organize = useOrganize({ onSaved: saved, setFolders: folderList.set });
  const drop = useLibraryDrop({ library, ignore: DRAG, readsFolders: serverHere, addFiles, onError: setError });

  const create = async () => {
    try {
      const lib = await createLibrary("Library");
      setLibraries((prev) => [...(prev ?? []), lib]);
      setLibraryId(lib.id);
    } catch (e) {
      setError(message(e));
    }
  };

  // a new folder goes in the open one, or in the folder whose menu asked
  // a new folder goes in the open one, or in the folder whose menu asked: plain, with a rule, or automatic (NewFolderDialog)
  const [creating, setCreating] = useState<string | null | undefined>(undefined); // the new folder's parent; undefined: closed
  const newFolder = (parent: string | null = nestHere) => setCreating(parent);
  // Finder's New folder with selection: made where the clips are, then they move into it (with the move's Undo)
  const folderWith = async (ids: string[]) => {
    const name = await askFolderName();
    if (!name || !libId) return;
    try {
      const c = await createCollection(libId, { name, ...(into ? { parentId: into } : {}) });
      folderList.set((all) => all && [...all, c]);
      await move(ids, c.id, into, c.name);
      reloadFolders();
    } catch (e) {
      setError(message(e));
    }
  };
  // Folder settings' Save: each row that changed, in turn; Blur faces off keeps every clip in it as filmed (A-roll, a
  // course), the owner's or an admin's call
  const saveFolder = async (c: Collection, ch: FolderChanges) => {
    if (!libId) return;
    try {
      if (ch.name !== undefined) await renameCollection(libId, c.id, ch.name);
      if (ch.rule !== undefined) await setFolderRule(libId, c.id, ch.rule);
      if (ch.blur !== undefined) await folderBlur(libId, c.id, ch.blur ? null : "no");
      if (ch.offline !== undefined) await setOffline({ collection: c.id }, ch.offline);
    } finally {
      reloadFolders();
      if (ch.blur !== undefined) reload();
    }
  };
  const renameFolder = async (c: Collection) => {
    const name = await askRename("Rename folder", c.name);
    if (name && libId) await renameCollection(libId, c.id, name).then(reloadFolders, (e) => setError(message(e)));
  };
  // into another folder or to the top, at once on screen, with Undo
  const moveFolder = (c: Collection, to: { id: string | null; name: string }) => {
    if (!libId) return;
    const lib = libId;
    const put = (p: string | null) => folderList.set((all) => all && all.map((x) => (x.id === c.id ? { ...x, parentId: p } : x)));
    put(to.id);
    const sent = moveCollection(lib, c.id, to.id);
    sent.then(reloadFolders, (e) => {
      put(c.parentId);
      setError(`Could not move the folder: ${message(e)}`);
    });
    undoable(
      `moved to ${to.name}`,
      async () => {
        put(c.parentId);
        await sent;
        await moveCollection(lib, c.id, c.parentId);
        reloadFolders();
      },
      1,
    );
  };
  // gone at once, with Undo (api/library/collections.ts puts it back as it was): its folders move up one level, its
  // clips stay in the library. They do not go into the folder above: a share or a grant on that one would then show them
  // to someone new
  const removeFolder = (c: Collection) => {
    if (!libId) return;
    const lib = libId;
    const before = folderList.data;
    folderList.set((all) => all && all.filter((x) => x.id !== c.id).map((x) => (x.parentId === c.id ? { ...x, parentId: c.parentId } : x)));
    if (open === c.id) navigate(folderTo(c.parentId));
    const sent = deleteCollection(lib, c.id);
    sent.then(
      () => reload(),
      (e) => {
        folderList.set(before);
        setError(message(e));
      },
    );
    undoable(
      "folder deleted",
      async () => {
        folderList.set(before);
        await sent;
        await restoreFolder(lib, c.id);
        reloadFolders();
        reload();
      },
      1,
    );
  };

  /** The cards the page holds, changed where they are: the first page and the pages loaded after it. */
  const changeCards = (fix: (all: AssetCard[]) => AssetCard[]) => {
    first.set((p) => p && { ...p, items: fix(p.items) });
    setMore((m) => m && { ...m, items: fix(m.items), refreshing: undefined });
  };
  // A restored blur can be an older version. Replace the file and thumbnail together,
  // including in search hits and saved views that can open before the detail arrives.
  const replaceCards = (cards: AssetCard[]) => {
    if (!cards.length) return;
    photoRevision.current++;
    const changed = new Map(cards.map((a) => [a.id, a]));
    const replace = (a: AssetCard) => changed.get(a.id) ?? a;
    changeCards((items) => items.map(replace));
    setPreview((old) => old && replace(old));
    setFound((s) => s && { ...s, hits: s.hits.map((h) => ({ ...h, asset: replace(h.asset) })) });
    const user = me?.username;
    for (const url of cachedUrls(user)) {
      if (url === pageKey || !url.startsWith(`/api/library/${libId}/assets?view=`)) continue;
      const page = readCached<AssetPage>(user, url);
      if (page?.items.some((a) => changed.has(a.id))) putCached(user, url, { ...page, items: page.items.map(replace) });
    }
  };
  /** `ids` off the view now; the returned call puts them back in their places (in this view's own list, wherever the
   *  page is by then) */
  const takeCards = (ids: string[]) => {
    const setFirst = first.set;
    const key = viewKey;
    const fromFirst = takeOut(first.data?.items ?? [], ids).taken;
    const fromMore = takeOut(extra?.items ?? [], ids).taken;
    changeCards((all) => all.filter((x) => !ids.includes(x.id)));
    return () => {
      setFirst((p) => p && { ...p, items: putBack(p.items, fromFirst) });
      setMore((m) => (m && m.key === key ? { ...m, items: putBack(m.items, fromMore) } : m));
    };
  };

  // Undo uses the exact memberships, automatic filing flags and rolls changed by this request.
  const file = async (lib: string, ids: string[], action: Parameters<typeof fileClips>[2], what: string, back: () => void) => {
    picks.clear();
    const refresh = () => {
      reloadFolders();
      void counts.refreshAfterWrite().catch((e) => setError(message(e)));
    };
    try {
      const { changed, undo } = await fileClips(lib, ids, action);
      if (!undo) {
        back();
        toast("roll" in action ? "No eligible clips to change" : "No clips changed");
        return;
      }
      if (changed < ids.length) reload();
      refresh();
      undoable(what, async () => {
        await undoFiling(lib, undo);
        back();
        refresh();
        reload();
      }, changed);
    } catch (e) {
      back();
      setError(`Could not update the clips: ${message(e)}`);
      reloadFolders();
    }
  };

  /** `toName`: the folder's name when it is too new for the list on screen (New folder with clips) */
  const move = (ids: string[], to: string | null, from: string | null = into, toName?: string): Promise<void> => {
    if (!libId || readOnly) return Promise.resolve();
    const r = rollOfFolder(collections.find((c) => c.id === to));
    if (r) return fileAs(ids, r);
    const step = moveSteps(from, to);
    if (!step.add && !step.remove) return Promise.resolve();
    const back = from === into && (!!into || !!folder.unfiled) ? takeCards(ids) : () => {};
    const name = toName ?? (to ? collections.find((c) => c.id === to)?.name : null);
    return file(libId, ids, step, name ? `${from ? "moved" : "added"} to ${name}` : "moved", back);
  };

  // A roll tab edits the clip directly, even when the tab is just a filter.
  const viewRoll = rollOfFolder(smart) ?? roll;
  const fileAs = (ids: string[], r: Roll): Promise<void> => {
    if (!libId || readOnly) return Promise.resolve();
    const label = collections.find((c) => rollOfFolder(c) === r)?.name ?? ROLL_LABEL[r];
    const known = new Map(items.map((a) => [a.id, a]));
    const fit = ids.filter((id) => {
      const card = known.get(id);
      return !card || takesRoll(card);
    });
    if (!fit.length) return (toast("Photos and finished videos have no A-roll or B-roll"), Promise.resolve());
    const these = fit.filter((id) => known.get(id)?.roll !== r);
    if (!these.length) return (toast(`Already ${label}`), Promise.resolve());
    if (viewRoll && viewRoll !== r) return file(libId, these, { roll: r }, `filed as ${label}`, takeCards(these));
    const was = new Map(these.map((id) => [id, known.get(id)?.roll]));
    changeCards((all) => all.map((x) => was.has(x.id) ? { ...x, roll: r } : x));
    return file(libId, these, { roll: r }, `filed as ${label}`, () =>
      changeCards((all) => all.map((x) => was.has(x.id) ? { ...x, roll: was.get(x.id) } : x)));
  };

  // the search on screen at the top level, kept as a saved search that runs it again (in a folder it would not be the same)
  const canSave = !readOnly && !!term && searching && !open && !Object.values(facets).some((v) => v.length);
  const saveSearch = async () => {
    if (!libId || !term || readOnly) return;
    try {
      const c = await createCollection(libId, {
        name: term.slice(0, 80),
        kind: "smart",
        query: { q: term, kind: kind === "all" ? undefined : [kind], roll: roll ?? undefined, ...filters },
      });
      reloadFolders();
      setQ("");
      navigate(folderTo(c.id));
    } catch (e) {
      setError(message(e));
    }
  };

  // a plain folder can be told what goes in it (a smart folder, api/library/smart.ts); Finals has its own tool
  const sortsItself = (c: Collection) => holdsClips(c) && !isFinals(c);
  // Available offline for a clip or a folder, on this computer's list (M14); the server's answer replaces the list
  const keepOffline = (target: { version: string } | { collection: string }, on: boolean) => setOffline(target, on).catch((e: unknown) => setError(message(e)));
  // Folder settings: whoever may change the folder, or keep it offline on This Mac
  // Blur faces is a folder's to set where the library blurs and this person may keep files as filmed
  const blurShown = (c: Collection) => !!(faceBlur && library?.mayKeepAsFilmed && holdsClips(c));
  // only where it holds more than the name (Rename is beside it): a rule, Blur faces, or Available offline on This Mac
  const hasSettings = (c: Collection) => !!thisMacDevice() || (!readOnly && (sortsItself(c) || blurShown(c)));
  const settingsItem = (c: Collection) => (hasSettings(c) ? <ContextMenuItem onSelect={() => setSetting(c)}>Folder settings</ContextMenuItem> : null);
  const folderRef = (c: Collection): AssistantRef => ({
    kind: "libraryFolder",
    id: c.id,
    ...(libId ? { subId: libId } : {}),
    title: c.name,
    detail: c.kind === "smart" || c.rule ? "Smart folder" : "Media Library",
  });
  const setFolderDrag = (c: Collection) => (e: React.DragEvent) => {
    e.dataTransfer.setData(LIBRARY_REFS, JSON.stringify([folderRef(c)]));
  };
  const folderDrag = (c: Collection) => ({
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      setFolderDrag(c)(e);
      e.dataTransfer.effectAllowed = "copy";
    },
  });
  const folderProps = (c: Collection): FolderProps => ({
    name: c.name,
    to: folderTo(c.id),
    // an automatic folder (a rule, or a saved search: the A-roll and B-roll folders too) has its own sign and says what fills it
    icon: c.rule || c.kind === "smart" ? FolderCog : c.sounds?.length ? Music : undefined,
    note: automaticAbout(c),
    meta: c.sorting ? "Sorting" : c.count,
    drop:
      !readOnly && (holdsClips(c) || rollOfFolder(c))
        ? { type: DRAG, onItems: (ids) => void move(ids, c.id), label: rollOfFolder(c) ? `File as ${c.name}` : into ? "Move into this folder" : "Add to this folder" }
        : undefined,
    drag: trash ? undefined : folderDrag(c),
    onRename: readOnly ? undefined : () => void renameFolder(c),
    onDelete: readOnly ? undefined : () => removeFolder(c),
    menu:
      !readOnly || thisMacDevice() ? (
        <>
          {!readOnly && <MoveFolderMenu folders={browsable} folder={c} onMove={moveFolder} />}
          {settingsItem(c)}
        </>
      ) : undefined,
  });
  /** a folder tab's right-click menu (owner, 2026-11-22): Hide tab, Rename, Folder settings, Delete folder; a click opens it */
  const folderMenu = (c: Collection, tabId = c.id) => (
    <>
      {hideItem(tabId)}
      {!readOnly && <ContextMenuItem onSelect={() => void renameFolder(c)}>Rename</ContextMenuItem>}
      {!readOnly && <MoveFolderMenu folders={browsable} folder={c} onMove={moveFolder} />}
      {settingsItem(c)}
      {!readOnly && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem className="text-red-400" onSelect={() => removeFolder(c)}>
            <Trash2 /> Delete folder
          </ContextMenuItem>
        </>
      )}
    </>
  );
  // the tab row: these folders in this order, at once on screen, kept by the server for everyone
  const setTabRow = (ids: string[]) => {
    if (!libId || readOnly) return;
    const next = { library: libId, ids };
    setPendingTabs(next);
    // Each save replaces the whole row. Send them in order and read back only the final row.
    const save: Promise<void> = tabSaves.current.then(async () => {
      try {
        await orderCollections(libId, ids);
      } catch (e) {
        if (tabSaves.current === save) setError(message(e));
      }
      if (tabSaves.current !== save) return;
      try {
        await folderList.refreshAfterWrite();
      } catch (e) {
        if (tabSaves.current === save) setError(message(e));
      } finally {
        setPendingTabs((current) => current === next ? null : current);
      }
    });
    tabSaves.current = save;
  };
  /** a folder's tab on or off: on, it goes last in the row; off, it is a card under the tabs again */
  const showFolderTab = (id: string, on: boolean) => {
    if (on) hideTab(id, false); // hidden in this browser before folders chose their tabs
    if (on !== tabRow.includes(id)) void setTabRow(on ? [...tabRow, id] : tabRow.filter((x) => x !== id));
  };
  /** a folder whose tab this person may take out of the row or put in it; a viewer's hide is their own browser's */
  const rowFolder = (id: string) => !readOnly && topFolders.some((c) => c.id === id);
  // the open tab hidden: the next tab still shown opens, so the click shows. All, a roll and a kind are hidden in this
  // browser; a folder leaves the row
  const hide = (id: string) => {
    if (firstTab === id) setFirstTab("");
    if (rowFolder(id)) showFolderTab(id, false);
    else hideTab(id, true);
    if (allTabs.find((t) => t.id === id)?.active) allTabs.find((t) => t.id !== id && !hiddenTabs.includes(t.id))?.onOpen();
  };
  const hideItem = (id: string) => <ContextMenuItem onSelect={() => hide(id)}>Hide tab</ContextMenuItem>;
  const landing = useRef(false); // the open-on-first-tab move replaces the history entry, so Back is not caught by it
  /** A tab's place: a folder (`id`), or the top with a kind; a tab never keeps the kind or roll picked before */
  const go = (id: string | null, k: AssetKind | "all" = "all", r: Roll | null = null) => {
    // the router moves in a transition: kind and roll go in the same one, or a frame shows the old place with the new
    // kind (All, a hidden tab drawn because it is open, flashing in the row)
    startTransition(() => setMediaTab(libId ? { library: libId, kind: k, roll: r } : null));
    navigate(id ? folderTo(id) : "/library", { replace: landing.current });
    landing.current = false;
  };
  const rollFolderOf = (r: Roll) => collections.find((c) => rollOfFolder(c) === r);
  const topOpen = open ? trail[0]?.id : undefined; // the top-level folder the open one is in
  const allTabs: Tab[] =
    !library || trash || source
      ? []
      : [
          { id: "all", label: "All", active: !open && kind === "all" && !roll, onOpen: () => go(null), onItems: into && !readOnly ? (ids) => void move(ids, null) : undefined, menu: hideItem("all") },
          // A roll can be a filter alone. Keep a real folder's name, menu and subfolders when it exists.
          ...(["a", "b"] as const).map((r): Tab => {
            const f = rollFolderOf(r);
            return {
              id: r,
              label: f?.name ?? ROLL_LABEL[r],
              count: counts.data?.[r],
              active: (!open && roll === r) || (!!f && topOpen === f.id),
              onOpen: () => f ? go(f.id) : go(null, "all", r),
              onItems: readOnly ? undefined : (ids) => void fileAs(ids, r),
              menu: f ? folderMenu(f, r) : hideItem(r),
              icon: f ? FolderCog : undefined,
              drag: f ? setFolderDrag(f) : undefined,
            };
          }),
          // A folder with the same name never replaces the library-wide filter.
          ...(
            [
              ["video", "videos", "Videos"],
              ["image", "photos", "Photos"],
              ["audio", "audio", "Audio"],
            ] as const
          ).flatMap(([k, id, label]): Tab[] => {
            const count = counts.data?.[k] ?? 0;
            const named = topFolders.some((c) => hasTab(c) && c.name.trim().toLowerCase() === label.toLowerCase());
            return count > 0 ? [{ id, label: named ? `All ${label.toLowerCase()}` : label, count, active: !open && kind === k && !roll, onOpen: () => go(null, k), menu: hideItem(id) }] : [];
          }),
          // the folders made tabs, in the order they were dragged into
          ...topFolders
            .filter((c) => c.tab)
            .map(
              (c): Tab => ({
                id: c.id,
                label: c.name,
                count: c.count,
                icon: c.rule || c.kind === "smart" ? FolderCog : Folder,
                active: topOpen === c.id,
                onOpen: () => go(c.id),
                onItems: readOnly || !holdsClips(c) ? undefined : (ids) => void move(ids, c.id),
                menu: folderMenu(c),
                movable: !readOnly,
                drag: setFolderDrag(c),
              }),
            ),
        ];
  // a hidden tab still shows while it is the open one, so the view never loses its tab
  const changing = !!library && !readOnly && !trash;
  const shownTabs = allTabs.filter((t) => t.active || !hiddenTabs.includes(t.id));
  // New tab: a new top-level folder that goes last in the tab row (New folder makes a card)
  const [tabbing, setTabbing] = useState(false);
  const createTab = () => {
    setTabSettings(false);
    setTabbing(true);
    newFolder(null);
  };
  const newTab = changing && <ContextMenuItem disabled={!!pendingOrder} onSelect={createTab}>New tab</ContextMenuItem>;
  const tabSettingsItem = <ContextMenuItem onSelect={() => setTabSettings(true)}>Tab settings</ContextMenuItem>;
  // the tab row's own items (New tab on top, Tab settings last), in every tab's menu too: a full row has no empty space
  // to right-click
  const rowItems = (
    <>
      {newTab}
      {tabSettingsItem}
    </>
  );
  const tabs = shownTabs.map((t) => ({
    ...t,
    menu: (
      <>
        {newTab}
        {newTab && <ContextMenuSeparator />}
        {t.menu}
        <ContextMenuSeparator />
        {tabSettingsItem}
      </>
    ),
  }));
  // the folder tabs dragged into another order
  const reorderFolders = (shownIds: string[]) => void setTabRow(withHidden(tabRow, tabRow.filter((id) => tabs.some((t) => t.id === id)), shownIds));
  // Apply the opening preference only once per library. Never redirect a deep link or a later click on All.
  const landed = useRef<string | null>(null);
  useEffect(() => {
    if (view !== "gallery" || !libId) {
      landed.current = null;
      return;
    }
    if (landed.current === libId || !foldersKnown || (!counts.data && !counts.error)) return;
    landed.current = libId;
    if (asked || trash || clipId || source || narrowed || linked.has("setup")) return;
    const visible = allTabs.filter((t) => !hiddenTabs.includes(t.id));
    const target = visible.find((t) => t.id === firstTab) ?? visible[0];
    if (!target || target.active) return;
    landing.current = true;
    target.onOpen();
  });
  // a library clip can be picked, dragged onto a folder, or quick-played (not plug-in source items)
  const canPick = (a: AssetCard) => !a.id.startsWith("ext_");
  const canDrag = (a: AssetCard) => !trash && !readOnly && canPick(a);
  const canPlay = (a: AssetCard) => a.kind === "audio" && !a.review && canPick(a);
  const dragOf = (a: AssetCard) =>
    !canDrag(a)
      ? undefined
      : {
          draggable: true,
          onDragStart: (e: React.DragEvent) => {
            e.dataTransfer.setData(DRAG, carried(a).map((x) => x.id).join(","));
            // the same clips for the chat: a drop there makes a chip each (lib/chat-clips.ts)
            const cards: DraggedClip[] = carried(a).flatMap((x) => (x.versionId ? [{ id: x.id, versionId: x.versionId, title: x.title, ...(x.thumbUrl ? { thumbUrl: x.thumbUrl } : {}) }] : []));
            if (cards.length) e.dataTransfer.setData(CLIP_CARDS, JSON.stringify(cards));
            e.dataTransfer.effectAllowed = "copyMove";
          },
        };

  // several clips picked (./library/Selection.tsx): in this view only; a plug-in source's items are not picked
  const pickable = shown.filter(canPick);
  const picks = usePicks(`${viewKey}|${words}`, pickable.map((a) => a.id));
  const pickedCards = pickable.filter((a) => picks.picked.has(a.id));
  /** what a clip's menu or drag acts on: every picked clip when it is one of them */
  const carried = (a: AssetCard) => (picks.picked.has(a.id) && pickedCards.length > 1 ? pickedCards : [a]);
  // the picks as they are now, for Select all to see whether they changed while it read the pages
  const pickedNow = useRef(picks.picked);
  pickedNow.current = picks.picked;
  useSelectAll(() => void pickAll());
  /** every clip in this view, the pages not scrolled to yet read first (the largest pages the server gives) */
  const pickAll = async () => {
    if (!libId || !pageKey || !next) return picks.set(pickable.map((a) => a.id));
    if (pickingAll === pageKey) return;
    const mine = ++seq.current; // a page loadMore has on its way is dropped: these pages include it
    loading.current = null;
    setMore((m) => m?.refreshing ? { ...m, refreshing: undefined } : m);
    const key = pageKey;
    const before = pickedNow.current;
    setPickingAll(key);
    try {
      const got = await listAllAssets(libId, { ...query, cursor: next });
      if (mine !== seq.current) return;
      // added to the list as it is by now, so a clip trashed or moved meanwhile stays off it
      setMore((m) => ({ key: viewKey, items: [...(m?.key === viewKey ? m.items : []), ...got], next: undefined }));
      // Escape, a click or a move meanwhile is the newer choice: the pages stay loaded, the picks as the person left them
      if (pickedNow.current === before) picks.set([...pickable, ...got].map((a) => a.id).filter((id) => !id.startsWith("ext_")));
    } catch (e) {
      if (mine === seq.current) setError(message(e));
    } finally {
      setPickingAll((k) => (k === key ? null : k));
    }
  };
  // Escape: the clip's window closes itself first, then the picks go, then the search
  useEscapeSteps([() => !!pickedCards.length && (picks.clear(), true), () => !!q && (setQ(""), true)]);
  useEffect(() => {
    if (libId) listTags(libId).then((t) => setTags(t.map((x) => x.tag)), () => setTags([]));
  }, [libId]);
  const plural = (n: number) => (n === 1 ? "1 clip" : `${n} clips`);

  // into the trash or back out; Undo takes it back. A clip the server keeps (it is in Review, or not this person's) stays
  const trashMany = async (cards: AssetCard[], toTrash = true) => {
    if (!libId) return;
    const lib = libId;
    const done = (await Promise.all(cards.map((a) => setTrashed(lib, a.id, toTrash).then(() => a.id, () => null)))).filter((x): x is string => !!x);
    if (done.length < cards.length) setError(`Could not ${toTrash ? "move" : "restore"} ${plural(cards.length - done.length)}${toTrash ? " to the trash" : ""}`);
    if (!done.length) return;
    changeCards((all) => all.filter((x) => !done.includes(x.id)));
    picks.clear();
    if (preview && done.includes(preview.id)) closeClip();
    reload();
    undoable(toTrash ? "moved to the trash" : "restored", () => Promise.all(done.map((id) => setTrashed(lib, id, !toTrash))).then(reload), done.length);
  };
  const tagMany = async (cards: AssetCard[], tag: string) => {
    if (!libId) return;
    const lib = libId;
    const these = cards.filter((a) => !a.tags.includes(tag));
    const done = (await Promise.all(these.map((a) => updateAsset(lib, a.id, { tags: [...a.tags, tag] }).then(() => a, () => null)))).filter((a): a is AssetCard => !!a);
    if (done.length < these.length) setError(`Could not tag ${plural(these.length - done.length)}`);
    picks.clear();
    if (!done.length) return;
    const show = (back: boolean) =>
      changeCards((all) => all.map((x) => ((was) => (was ? { ...x, tags: back ? was.tags : [...was.tags, tag] } : x))(done.find((d) => d.id === x.id))));
    show(false);
    listTags(lib).then((t) => setTags(t.map((x) => x.tag)), () => {});
    undoable("tagged", () => Promise.all(done.map((a) => updateAsset(lib, a.id, { tags: a.tags }))).then(() => show(true)), done.length);
  };
  // Blur faces for clips kept as filmed: each queues its blur (the server drops their unblurred pictures meanwhile)
  const blurMany = async (cards: AssetCard[]) => {
    if (!libId) return;
    const lib = libId;
    const done = (await Promise.all(cards.map((a) => setAssetBlur(lib, a.id, "yes", a.versionId)
      .then((result) => afterBlur(a, result), () => null)))).filter((a): a is AssetCard => !!a);
    if (done.length < cards.length) setError(`Could not blur ${plural(cards.length - done.length)}`);
    picks.clear();
    replaceCards(done);
  };
  const downloadLabel = (cards: AssetCard[]) => cards.length === 1 ? clipDownload(cards[0]!).label
    : cards.some(needsProxyDownload) ? "Download with proxies" : "Download";
  const download = (cards: AssetCard[]) => {
    if (!libId || !cards.length) return;
    const href = cards.length === 1 ? clipDownload(cards[0]!).href
      : libraryZipUrl(libId, cards.map((a) => a.id)) + (cards.some(needsProxyDownload) ? "&includeProxies=1" : "");
    void saveChecked(href).then((said) => said && setError(said));
  };
  const redo = (cards: AssetCard[], kind: string) => {
    if (!libId || !library) return;
    const label = redoKinds(library.settings).find((r) => r.kind === kind)?.label ?? kind;
    redoMany(libId, [kind], cards.map((a) => a.id)).then(
      (r) => toast(r.clips ? `Redoing ${label.toLowerCase()} for ${plural(r.clips)}` : `Nothing to redo`),
      (e) => setError(message(e)),
    );
    picks.clear();
  };
  const isBroken = (a: AssetCard) => a.state === "failed" || !!a.failed;
  const reprocessMany = (cards: AssetCard[]) => {
    const broken = cards.filter(isBroken);
    if (!libId || !broken.length) return;
    retryClips(libId, broken.map((a) => a.id)).then(
      (r) => {
        if (r.ids.length) {
          const set = new Set(r.ids);
          changeCards((all) => all.map((x) => (set.has(x.id) ? { ...x, state: x.state === "failed" ? "processing" : x.state, failed: undefined } : x)));
        }
        toast(r.clips ? `Reprocessing ${plural(r.clips)}` : "Nothing to reprocess");
      },
      (e) => setError(message(e)),
    );
    picks.clear();
  };
  // the whole library (the owner's ⋯ menu): how many clips first, then asked once, as Redo all
  const redoLibrary = (kind: string, label: string) => {
    if (!libId) return;
    redoMany(libId, [kind], undefined, true)
      .then(async (r) => {
        if (!r.clips) return toast("Nothing to redo");
        if (!(await confirmDialog({ title: label, body: LIBRARY_WORDS.forClips(r.clips), ok: LIBRARY_WORDS.redoAll }))) return;
        await redoMany(libId, [kind]);
        toast(`Redoing ${label.toLowerCase()} for ${plural(r.clips)}`);
      })
      .catch((e: unknown) => setError(message(e)));
  };
  const copyLink = (a: AssetCard) =>
    navigator.clipboard.writeText(new URL(clipHref(libId === libraries?.[0]?.id ? null : libId, a.id), window.location.origin).href).then(
      () => toast("Link copied"),
      (e) => setError(message(e)),
    );
  // a clip's right-click menu; a plug-in source's item has none
  // whether the server plays this library's files (Upload none: only a computer's copy plays), for the clip window and a sound's tile
  const serverHas = serverKind === "mac" || !library || !hostsNone(library.settings.upload);
  // a sound plays in place on a click (quick-play.ts); a plug-in source's item has no file here to play (openClip)
  const playOf = (a: AssetCard) => (canPlay(a) ? () => void toggleQuickPlay(a, serverHas) : undefined);
  const destinations = moveOptions(browsable, into);
  const menuFor = (id: string) => {
    const a = pickable.find((a) => a.id === id);
    return a && (
      <ClipMenu
        inTrash={trash}
        readOnly={readOnly}
        // a copy kept on a computer without the original (owner, 2026-11-24): none offered where this computer has it
        offline={
          thisMacDevice() && (offline.versions.includes(a.versionId) || a.placeWord?.word !== "here")
            ? { on: offline.versions.includes(a.versionId), set: (on) => void keepOffline({ version: a.versionId }, on) }
            : undefined
        }
        moveTo={destinations}
        tags={tags}
        count={carried(a).length}
        on={{
          open: () => openClip(a),
          reprocess: carried(a).some(isBroken) ? () => reprocessMany(carried(a)) : undefined,
          share: () => setSharing(a),
          downloadLabel: downloadLabel(carried(a)),
          download: () => download(carried(a)),
          copyLink: () => void copyLink(a),
          move: (to) => void move(carried(a).map((x) => x.id), to),
          folder: smart ? undefined : () => void folderWith(carried(a).map((x) => x.id)),
          tag: (t) => void tagMany(carried(a), t),
          // Blur faces is the Face Blur plug-in's: without it nothing blurs, so nothing offers it
          blur: faceBlur && carried(a).some((x) => x.blur === "no") ? () => void blurMany(carried(a).filter((x) => x.blur === "no")) : undefined,
          trash: () => void trashMany(carried(a)),
          restore: () => void trashMany(carried(a), false),
        }}
        extra={
          canReveal() && libId ? <RevealItem libraryId={libId} asset={a} onProblem={setError} /> : undefined
        }
      />
    );
  };
  const pickOf = (a: AssetCard) => (canPick(a) ? (range: boolean) => picks.pick(a.id, range) : undefined);

  // the Upload button's handler: the page's button, its right-click menu and the first screen's second way all call it
  const chooseFiles = () => picker.current?.click();
  const [instagramOpen, setInstagramOpen] = useState(false);
  // on This Mac, or where this Mac's files are indexed where they are, nothing is uploaded: the button doesn't say it is
  const addWord = serverKind === "mac" || onMac ? "Add files" : "Upload";
  const mayAdd = !!library && (!readOnly || (!!library.canAdd && (!me || canChange(me, "media")))) && !trash;
  // the Instagram sign-in opens a Chrome window on the server's own screen: its owner, never on Creator Toolset Cloud
  const instagramAdd = mayAdd && me?.role === "admin" && serverKind !== "cloud";
  // Look for new files (the ⋯ menu): the server reads this computer's folders itself (This Mac, the owner), or the Mac
  // app reads its own Source media folders for a server elsewhere (the owner, or a member who may add, on their computer)
  const serverReads = !!watch?.allowed && !macRemote;
  const canLook = !!library && mayAdd && (serverReads ? !!watch : !!thisMacBridge() && !!thisMacDevice());
  const [lookLine, setLookLine] = useState<string | null>(null);
  const lookDone = useRef(0);
  const [looking, setLooking] = useState(false);
  const [scanError, setScanError] = useState(false);
  const currentScan = useRef<AbortController | null>(null);
  useEffect(() => {
    setLooking(false); setScanError(false); setLookLine(null);
    return () => { currentScan.current?.abort(); clearTimeout(lookDone.current); };
  }, [libId]);
  const lookNow = async () => {
    if (!library || looking) return;
    const scan = new AbortController();
    currentScan.current = scan;
    clearTimeout(lookDone.current);
    const step = (line: string) => { if (!scan.signal.aborted) setLookLine(line); };
    setLooking(true);
    setScanError(false);
    step("Looking for new files");
    try {
      const r = serverReads ? { ...(await scanWatchNow(library.id)), reconnected: 0, refused: [] as string[], problem: undefined } :
        { ...(await lookForNew(library, step, scan.signal)), settling: 0 };
      if (scan.signal.aborted) return;
      const pictures = macRemote && watch ? await repairPictures(library.id).catch(() => 0) : 0;
      if (scan.signal.aborted) return;
      const failed = !!r.failed || !!r.refused.length;
      const counts = !failed || r.added || r.reconnected || r.settling ? lookedLine(r.added, r.reconnected, r.settling) : "";
      step([counts, pictures ? `pictures for ${pictures.toLocaleString()} ${pictures === 1 ? "photo" : "photos"}` : "",
        r.failed ? (r.problem ?? "Could not finish reading folders") + " (" + r.failed + ")" : "",
        r.refused.length ? "Can’t read " + r.refused.map(f => f.split("/").pop()).join(", ") : ""].filter(Boolean).join(" · "));
      setScanError(failed);
      reload();
      refreshFolders();
      if (!failed) lookDone.current = window.setTimeout(() => setLookLine(null), 8000);
    } catch (e) {
      if (!scan.signal.aborted) { step(message(e)); setScanError(true); }
    } finally {
      if (!scan.signal.aborted) setLooking(false);
    }
  };

  // once per library a session, in the Mac app with the server elsewhere: photos with no picture get theirs from this Mac,
  // then videos whose old strip isn't their shape get a new one (repairStrips), one after the other, never in the view's way
  useEffect(() => {
    if (!library || !watch || !macRemote || picturesRepaired.has(library.id)) return;
    picturesRepaired.add(library.id);
    const id = library.id;
    void repairPictures(id)
      .catch(() => 0)
      .then(async (pictures) => pictures + (await repairStrips(id).catch(() => 0)))
      .then((n) => n && reload(), () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once a library, when the owner's view and the Mac are known
  }, [library?.id, !!watch, macRemote]);

  const narrowing = {
    filters,
    onFilters: setFilters,
    sources,
    source,
    onSource: setSource,
    facets: libraryFacets("library"),
    facetValue: facets,
    onFacets: setFacets,
  };
  const sidebar = library && <LibrarySidebar libraryId={library.id} remote={serverKind !== "mac"} {...narrowing} />;
  // an open folder with its own tab lit (a roll's, or a folder made a tab) needs no trail
  const tabbed = view === "gallery" && tabs.some((t) => t.active && (t.id === "a" || t.id === "b" || t.id === topOpen));
  // a drop's files as cards (./library/Placeholders.tsx), first in the folder they were dropped in, until each clip's own card is here.
  // Under a kind's tab the files of that kind (with All hidden a drop showed no card at all, so no copy was seen to
  // run); none while a search, a roll or a filter narrows the list
  const onPage = new Set(shown.map((a) => a.id));
  const inFolder = (u: QueueItem) =>
    !trash && !term && !picked && !source && u.libraryId === libId && (u.folderId ?? null) === nestHere && (kind === "all" || kindOf(u.file.name) === kind);
  const visibleImport = (u: QueueItem) => inFolder(u) && !settled.has(u.key) && placeholderShown(u, (id) => onPage.has(id));
  const pending = useImportQueue((s) => s.items.some(visibleImport));
  const placeholders = pending && <ImportCards visible={visibleImport} aspect={view === "gallery" ? commonAspect(shown) : undefined} />;
  const hasClips = shown.length > 0 || pending;
  const folderSections = shownFolders.length > 0 && (
    <FolderSections key={open ?? libId} folders={shownFolders} folderProps={folderProps} columns={columns}
      list={view === "list"} compact={view === "gallery" && !open && !term && hasClips} searching={!!term} />
  );
  const clipsDivider = shownFolders.length > 0 && hasClips && (
    <h2 className="border-t pt-3 text-sm font-medium">
      {searching ? "Matching clips" : open ? "Clips in this folder" : folder.unfiled ? "Unfiled clips" : "All clips"}
    </h2>
  );
  const tile = (a: AssetCard) => (
    <ClipPick key={a.id} id={a.id} picked={picks.picked.has(a.id)} onPick={pickOf(a)}>
      <AssetTile asset={a} onOpen={() => openClip(a)} onPlay={playOf(a)} drag={dragOf(a)} />
    </ClipPick>
  );
  const galleryHandlers = useRef({ openClip, playOf, dragOf, pickOf, canPick, canDrag, canPlay });
  galleryHandlers.current = { openClip, playOf, dragOf, pickOf, canPick, canDrag, canPlay };
  const galleryTile = useCallback(
    (a: AssetCard, ownShape: boolean, isPicked = false) => {
      const h = galleryHandlers.current;
      return (
        <ClipPick key={a.id} id={a.id} picked={isPicked} onPick={h.canPick(a) ? (range) => galleryHandlers.current.pickOf(a)?.(range) : undefined}>
          <GalleryTile
            asset={a}
            onOpen={() => galleryHandlers.current.openClip(a)}
            onPlay={h.canPlay(a) ? () => galleryHandlers.current.playOf(a)?.() : undefined}
            drag={h.canDrag(a) ? { draggable: true, onDragStart: (e) => galleryHandlers.current.dragOf(a)?.onDragStart(e) } : undefined}
            ownShape={ownShape}
          />
        </ClipPick>
      );
    },
    [trash, readOnly],
  );

  const frame = view === "list" ? <RowFrame /> : view === "gallery" ? <GalleryFrame size={cardSize} /> : <TileFrame columns={columns} />;

  if (needsSetup)
    return (
      <div className="flex min-h-dvh flex-col">
        <AppBar tool="Media Library" trail={library.name}>
          <ProjectSwitcher />
        </AppBar>
        <LibrarySetup inline library={library} onDone={saved} onClose={() => navigate("/")} />
      </div>
    );

  return (
    <div className="flex min-h-dvh flex-col" onContextMenu={noBrowserMenu} {...(mayAdd && !setupOpen ? drop.props : {})}>
      {drop.dialog}
      {/* where you are and in which workspace; what the page does is on the page itself */}
      <AppBar tool="Media Library" trail={library?.name}>
        <ProjectSwitcher />
      </AppBar>
      <input
        ref={picker}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          void addFiles(e.target.files);
          e.target.value = "";
        }}
      />

      <div className="flex w-full flex-1">
        {sidebar && !firstScreen && (
          // stays put while the grid scrolls, with its own scroll; its scrollbar never moves what is in it
          <aside
            aria-label="Sort and filter"
            className="sticky top-[var(--bar-h)] hidden h-[calc(100dvh-var(--bar-h))] w-60 shrink-0 overflow-y-auto border-r border-zinc-500/15 bg-background px-4 py-4 [scrollbar-gutter:stable] lg:block"
          >
            {sidebar}
          </aside>
        )}

        <main className="flex min-w-0 flex-1 flex-col gap-3 px-4 py-4 sm:px-6">
          {alertMessage && (
            <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-sm text-red-400">
              <span>{alertMessage}</span>
              {!error && readError && <Button variant="outline" size="sm" disabled={retrying} onClick={retryImports}>Retry</Button>}
              {error && (
                <button type="button" aria-label="Dismiss" onClick={() => setError(null)} className="shrink-0 rounded p-0.5 text-red-400/80 hover:text-red-300">
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          )}
          {libraries === null && !error && frame}

          {libraries?.length === 0 && (
            <div className="flex flex-col items-center gap-3 py-16 text-center">
              <p className="text-sm text-zinc-500">No library</p>
              <Button variant="outline" size="sm" onClick={create}>
                Create library
              </Button>
            </div>
          )}

          {libraries && libraries.length > 1 && (
            <select
              aria-label="Library"
              value={libId ?? ""}
              onChange={(e) => setLibraryId(e.target.value)}
              className="h-9 w-fit rounded-md border border-zinc-500/30 bg-transparent px-2 text-sm"
            >
              {libraries.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          )}

          {library && (
            <>
              {(trash || (open && (!tabbed || trail.length > 1))) && (
                <FolderTrail state={{ open: trash ? "trash" : open, trail, to: folderTo }} top={library.name} />
              )}
              {/* none while there is nothing in the library: the drop box is the page */}
              {!bare && (
              <BrowseBar
                search={{ value: q, onChange: setQ, placeholder: "Search clips and transcripts" }}
                tools={
                  <>
                    {canSave && (
                      <Button size="sm" variant="ghost" className="h-8" onClick={() => void saveSearch()}>
                        <Search className="h-4 w-4" />
                        Save as folder
                      </Button>
                    )}
                    {!firstScreen && sidebar && <SidebarSheet picked={sidebarPicked({ filters, facetValue: facets, source })}>{sidebar}</SidebarSheet>}
                    <LibraryViewMenu view={view} onChange={setView} size={cardSize} onSize={setCardSize} />
                    <SortControls sort={sort} onSort={pickSort} />
                    {(watch || (changing && !firstScreen)) && (
                      <DropdownMenu modal={false}>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="relative h-8 w-8 p-0"
                            title="More"
                            aria-label={watch && needsAttention(watch) ? "More: a footage folder or clip is not found" : "More"}
                          >
                            <MoreHorizontal className="h-4 w-4" />
                            {watch && needsAttention(watch) && <span aria-hidden className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-amber-500 ring-2 ring-background" />}
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start">
                          {watch && (
                            <DropdownMenuItem onSelect={() => setSettingsOpen(true)}>
                              <Settings2 /> Library settings
                              {needsAttention(watch) && <span aria-hidden className="ml-auto h-2 w-2 rounded-full bg-amber-500" />}
                            </DropdownMenuItem>
                          )}
                          {!readOnly && (
                            <DropdownMenuItem onSelect={() => setStatusOpen(true)}>
                              <Activity /> Library status
                            </DropdownMenuItem>
                          )}
                          {changing && !firstScreen && !source && (
                            <DropdownMenuItem onSelect={() => setReorganizing(true)}>
                              <CtMark /> Suggest folders
                            </DropdownMenuItem>
                          )}
                          {!trash && <SourceMediaItems canLook={canLook && !looking} onLook={() => void lookNow()} onError={setError} />}
                          {instagramAdd && !trash && <DropdownMenuItem onSelect={() => setInstagramOpen(true)}><Instagram /> Add from Instagram</DropdownMenuItem>}
                          {watch && !readOnly && !trash && library && redoKinds(library.settings).length > 0 && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuLabel>{LIBRARY_WORDS.redo}</DropdownMenuLabel>
                              {redoKinds(library.settings).map((r) => (
                                <DropdownMenuItem key={r.kind} onSelect={() => redoLibrary(r.kind, r.label)}>
                                  <RefreshCw /> {r.label}
                                </DropdownMenuItem>
                              ))}
                            </>
                          )}
                          {changing && !firstScreen && (
                            <DropdownMenuItem asChild>
                              <Link to="/library?trash=1">
                                <Trash2 /> Trash
                              </Link>
                            </DropdownMenuItem>
                          )}
                          {trash && !readOnly && watch && libId && (
                            <DropdownMenuItem
                              onSelect={() =>
                                void confirmDialog({ title: "Empty the trash?", body: "Every clip in the trash is deleted for good.", ok: "Empty trash", danger: true })
                                  .then((ok) => ok && emptyTrash(libId).then(reload))
                                  .catch((e: unknown) => setError(message(e)))
                              }
                            >
                              <Trash2 /> Empty trash
                            </DropdownMenuItem>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                    {watch && (
                      <LibrarySettings
                        open={settingsOpen}
                        onOpenChange={setSettingsOpen}
                        library={library}
                        watch={watch}
                        folders={collections.filter(holdsClips)}
                        onChange={(l) => void organize.organized(l).catch((e) => setError(message(e)))}
                        onError={setError}
                      />
                    )}
                  </>
                }
              >
                {/* the open folder's settings in sight, not only in its right-click menu (owner, 2026-12-01) */}
                {openFolder && hasSettings(openFolder) && (
                  <Button size="sm" variant="ghost" className="h-8" title="Folder settings" aria-label="Folder settings" onClick={() => setSetting(openFolder)}>
                    <Settings2 className="h-4 w-4" />
                    {/* short label on laptops, full label on wide windows so Upload stays on one row */}
                    <span aria-hidden className="hidden xl:inline 2xl:hidden">
                      Settings
                    </span>
                    <span aria-hidden className="hidden 2xl:inline">
                      Folder settings
                    </span>
                  </Button>
                )}
                {/* Status is the owner's (its counts are the owner's routes) */}
                {library && !readOnly && <LibraryHealthButton library={library} open={statusOpen} onOpen={() => setStatusOpen(true)} />}
                {changing && (!smart || !!nestHere) && <NewFolderButton className="h-8" onClick={() => void newFolder()} />}
                {mayAdd && (
                  <Button size="sm" className="h-8 max-sm:order-first" disabled={checking > 0} onClick={chooseFiles}>
                    <Upload className="h-4 w-4" />
                    {addWord}
                  </Button>
                )}
              </BrowseBar>
              )}

              {instagramAdd && <InstagramAdd open={instagramOpen} onOpenChange={setInstagramOpen} />}
              <SpaceMenu
                className="flex flex-1 flex-col gap-4"
                clipMenu={menuFor}
                items={
                  mayAdd && (
                    <>
                      {changing && (!smart || !!nestHere) && <ContextMenuItem onSelect={() => void newFolder()}>New folder</ContextMenuItem>}
                      <ContextMenuItem onSelect={chooseFiles}>{addWord}…</ContextMenuItem>
                      {instagramAdd && <ContextMenuItem onSelect={() => setInstagramOpen(true)}>Add from Instagram…</ContextMenuItem>}
                      {(pickable.length > 0 || canLook) && <ContextMenuSeparator />}
                      {pickable.length > 0 && <ContextMenuItem onSelect={() => void pickAll()}>Select all</ContextMenuItem>}
                      {canLook && <ContextMenuItem onSelect={() => void lookNow()}>Look for new files</ContextMenuItem>}
                    </>
                  )
                }
              >
                {view === "gallery" && !trash && !source && !firstScreen && (
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <LibraryTabs tabs={tabs} onReorder={readOnly ? undefined : reorderFolders} menu={rowItems} />
                    </div>
                    <Button variant="ghost" size="sm" className="h-8 shrink-0" aria-label="Tab settings" onClick={() => setTabSettings(true)}>
                      <Settings2 className="size-4" /><span className="hidden sm:inline">Tab settings</span>
                    </Button>
                  </div>
                )}
                {!firstScreen && sidebar && <ActiveFilters {...narrowing} />}
                {openFolder && <SmartFolderLine folder={openFolder} onOpen={hasSettings(openFolder) ? () => setSetting(openFolder) : undefined} />}

                {/* one line while a drop goes in; the library's own progress line otherwise */}
                {!readOnly && !trash && !open && !narrowed && !waitingFolders.waiting.length && !scanError &&
                  <ScanStatus key={library.id} id={library.id} watch={watch} sources={waitingFolders.sources} refreshFailed={storageError} retry={refreshFolders} folders={() => setSettingsOpen(true)}
                    scan={canLook && !looking ? () => void lookNow() : undefined} empty={emptyView} />}
                {lookLine && (
                  <p role="status" className="text-xs text-zinc-500">
                    {lookLine}
                    {looking && !serverReads && <button className="ml-2 underline" onClick={() => {
                      currentScan.current?.abort();
                      setLooking(false);
                      setLookLine("Stopped looking for new files. Added clips are still in the library.");
                      reload();
                    }}>Stop</button>}
                    {scanError && <button className="ml-2 underline" disabled={looking} onClick={() => void lookNow()}>Retry</button>}
                  </p>
                )}
                {checking > 0 && <p role="status" className="text-xs text-zinc-500">Checking {checking.toLocaleString()} {checking === 1 ? "file" : "files"}</p>}
                <ImportProgress libraryId={library.id} inFolder={inFolder} filed={!!nestHere} />
                <LibraryProgressBar libraryId={library.id} />
                {!firstScreen && !settling && <CantRead {...waitingFolders} />}
                {statusOpen && !readOnly && (
                  <LibraryStatusDialog
                    library={library}
                    watch={watch ?? null}
                    onClose={() => setStatusOpen(false)}
                    onChange={(l) => organize.organized(l).catch((e) => setError(message(e)))}
                    onOpenClip={(id) => {
                      setStatusOpen(false);
                      const p = new URLSearchParams(linked);
                      p.set("clip", id);
                      navigate({ search: `?${p}` }, { state: { clip: true } });
                    }}
                    onSettings={
                      watch
                        ? () => {
                            setStatusOpen(false);
                            setSettingsOpen(true);
                          }
                        : undefined
                    }
                  />
                )}


                {found?.meaningGettingReady && <p className="text-xs text-zinc-500">Preparing search by meaning</p>}
                {found?.meaningFailed !== undefined && (
                  <p role="status" className="text-xs text-amber-700 dark:text-amber-400">
                    Search by meaning did not run, so these are matches by words{found.meaningFailed ? `: ${found.meaningFailed}` : ""}
                  </p>
                )}

                {found?.meaningNeedsKey && (
                  <p role="status" className="text-xs text-zinc-500">
                    Search by meaning needs an OpenAI key, so these are matches by words:{" "}
                    {found.meaningNeedsKey === "add" && !me?.viewOnly ? (
                      <Link to="/settings/keys#api-key-OPENAI_API_KEY" className="underline underline-offset-4 hover:text-zinc-300">
                        add the key
                      </Link>
                    ) : (
                      "ask the admin"
                    )}
                  </p>
                )}

                {said.length > 0 && <FoundInClips hits={said} words={words} onOpen={(h) => openClip(h.asset, h.seconds)} />}

                {(searching ? !found : !first.data) || settling ? (
                  frame
                ) : hasClips || shownFolders.length > 0 ? (
                  view === "list" ? (
                    <div className="flex flex-col gap-1.5" style={LIST_CONTAINER}>
                      {folderSections}
                      {clipsDivider}
                      {pending && <div className="grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-2">{placeholders}</div>}
                      {shown.length > 0 && (
                        <ListHeader sort={sort} onSort={pickSort} />
                      )}
                      {shown.map((a, i) => (
                        <Near key={a.id} same="row" index={i}>
                          {() => (
                            <ClipPick row id={a.id} picked={picks.picked.has(a.id)} onPick={pickOf(a)}>
                              <AssetRow asset={a} onOpen={() => openClip(a)} drag={dragOf(a)} />
                            </ClipPick>
                          )}
                        </Near>
                      ))}
                    </div>
                  ) : view === "gallery" ? (
                    <div className="flex flex-col gap-3">
                      {folderSections}
                      {clipsDivider}
                      <GalleryGrid
                        assets={shown}
                        lead={placeholders}
                        size={cardSize}
                        more={!!next && watchesEnd()}
                        picked={picks.picked}
                        tile={galleryTile}
                      />
                    </div>
                  ) : (
                    <div className="flex flex-col gap-3">
                      {folderSections}
                      {clipsDivider}
                      {hasClips && (
                        <FolderGrid size="small" columns={columns}>
                          {placeholders}
                          {shown.map((a, i) => (
                            <Near key={a.id} className="min-w-0" same="tile" index={i}>
                              {() => tile(a)}
                            </Near>
                          ))}
                        </FolderGrid>
                      )}
                    </div>
                  )
                ) : firstScreen || (emptyView && (remoteFolders || storageError || watch?.folders.some(f => f.scanned !== undefined))) ? null : (
                  libraries !== null && (
                    <p className="py-16 text-center text-sm text-zinc-500">
                      {narrowed
                        ? "No clips found"
                        : adding
                          ? null // the line above the grid says how many are in
                          : trash
                            ? "No clips in the trash"
                            : open
                              ? "No clips in this folder"
                              : "No clips"}
                    </p>
                  )
                )}

                {firstScreen && <EmptyDrop canAdd={mayAdd} onChoose={chooseFiles} waiting={waitingFolders} />}
                {setupOpen && library && <LibrarySetup library={library} onDone={(l) => (saved(l), closeSetup())} onClose={closeSetup} />}

                {next &&
                  (watchesEnd() ? (
                    <div ref={endOfList} aria-hidden className="h-px" />
                  ) : (
                    <Button variant="outline" className="self-center" disabled={!!extra?.refreshing} onClick={loadMore}>
                      Load more
                    </Button>
                  ))}
              </SpaceMenu>
            </>
          )}
        </main>
      </div>

      {library && pickedCards.length > 0 && (
        <PickBar
          count={pickedCards.length}
          all={next || pickedCards.length < pickable.length ? (pickingAll === pageKey ? "busy" : "more") : "all"}
          inTrash={trash}
          readOnly={readOnly}
          moveTo={destinations}
          tags={tags}
          redo={redoKinds(library.settings)}
          on={{
            downloadLabel: downloadLabel(pickedCards),
            download: () => download(pickedCards),
            move: (to) => void move(pickedCards.map((a) => a.id), to),
            tag: (t) => void tagMany(pickedCards, t),
            reprocess: pickedCards.some(isBroken) ? () => reprocessMany(pickedCards) : undefined,
            trash: () => void trashMany(pickedCards),
            restore: () => void trashMany(pickedCards, false),
            redo: (k) => redo(pickedCards, k),
            clear: picks.clear,
            pickAll: () => void pickAll(),
          }}
        />
      )}
      {sharing && libId && (
        <ClipShare libraryId={libId} assetId={sharing.id} versionId={sharing.versionId} title={sharing.title} open onOpenChange={(o) => !o && setSharing(null)} />
      )}
      {importDialog}
      <FolderSettingsDialog
        folder={setting}
        name={!readOnly}
        rule={!readOnly && !!setting && sortsItself(setting)}
        blur={setting && blurShown(setting) ? setting.blur !== "no" : undefined}
        offline={setting && thisMacDevice() ? offline.collections.includes(setting.id) : undefined}
        onClose={() => setSetting(null)}
        onSave={saveFolder}
      />
      {tabSettings && <TabSettingsDialog
        key={`tabs-${libId}`}
        tabs={allTabs.filter((t) => !topFolders.some((c) => c.id === t.id))}
        folders={topFolders.filter((c) => !readOnly || c.tab).map((c) => ({ id: c.id, label: c.name, count: c.count }))}
        first={firstTab}
        onFirst={setFirstTab}
        onNew={changing ? createTab : undefined}
        saving={!!pendingOrder}
        hidden={[...hiddenTabs, ...(readOnly ? [] : topFolders.filter((c) => !c.tab).map((c) => c.id))]}
        onShow={(id, on) => (!on ? hide(id) : rowFolder(id) ? showFolderTab(id, true) : hideTab(id, false))}
        onClose={() => setTabSettings(false)}
      />}
      {libId && <NewFolderDialog key={`new-folder-${libId}`} libraryId={libId} tab={tabbing} parentId={creating} folders={collections}
        onClose={() => (setCreating(undefined), setTabbing(false))}
        onCreated={(made) => {
          const r = rollOfFolder(made);
          if (r) hideTab(r, false);
          folderList.set((all) => all && (all.some((x) => x.id === made.id) ? all : [...all, made]));
          reloadFolders();
          if (view === "gallery" && !tabbing) {
            setQ("");
            setFilters({});
            setFacets({});
            go(made.id);
          }
        }}
      />}
      {libId && <ReorganizeDialog libraryId={libId} open={reorganizing} folders={collections} onClose={() => setReorganizing(false)} onDone={reloadFolders} />}
      {drop.dropping && mayAdd && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center border-4 border-dashed border-violet-500/70 bg-violet-950/30">
          <p className="rounded-xl bg-zinc-950/90 px-5 py-3 text-base font-medium text-zinc-100">Drop to add to {nestHere && openFolder ? openFolder.name : "the library"}</p>
        </div>
      )}

      <ClipView open={preview !== null} onClose={closeClip}>
          {preview && libId && (
            <ClipPanel
              libraryId={libId}
              asset={preview}
              startAt={startAt}
              serverPlays={
                serverHas ||
                !!preview.review ||
                (!!preview.finished && !hostsNone(library.settings.finalsUpload ?? "all"))
              }
              inTrash={trash}
              readOnly={readOnly}
              mayKeepAsFilmed={!!library?.mayKeepAsFilmed}
              moveTo={destinations}
              onTrash={(t) => void trashMany([preview], t)}
              onPrev={previousClip && (() => openClip(previousClip))}
              onNext={nextClip && (() => openClip(nextClip))}
              onPhotoChanged={(card) => replaceCards([card])}
              onLocalPhotoLoad={() => {
                warmPhoto(me?.username, previousClip);
                warmPhoto(me?.username, nextClip);
              }}
              onMove={(id) => move([preview.id], id)}
              onSaved={(a) => {
                setPreview(a);
                changeCards((all) => all.map((x) => (x.id === a.id ? { ...x, description: a.description, tags: a.tags, aiTags: a.aiTags } : x)));
              }}
              onError={setError}
            />
          )}
      </ClipView>
    </div>
  );
}
