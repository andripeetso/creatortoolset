import { memo, useCallback, useContext, useMemo, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import { Link, UNSAFE_NavigationContext, useParams, useSearchParams } from "react-router";
import { Clapperboard, Folder, GalleryHorizontalEnd, ImageOff, Layers, LayoutGrid, Megaphone, MonitorPlay, RotateCcw, Trash2, Upload, UploadCloud } from "lucide-react";
import {
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { PointMenu } from "@/components/ui/point-menu";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ClipShare } from "./library/ClipShare";
import { PostHints, PostingForm } from "./FinalsPosts";
import { FinalsUploadDialog } from "./FinalsUploadDialog";
import { PLATFORMS } from "@contracts/connectors";
import { canChange, useMe } from "@/lib/auth";
import { undoable } from "@/lib/undo";
import { confirmDialog } from "@/lib/dialogs";
import { PIECE_KINDS, type AssetCard, type Collection, type LibrarySummary, type Piece, type PieceFolder, type PieceKind } from "@contracts/library";
import { LibraryFacetBar } from "@/components/LibraryFacetBar";
import { AppBar } from "@/components/AppBar";
import { Button } from "@/components/ui/button";
import {
  addPostingUndoable,
  linkedOnInstagram,
  postItem,
  postTextOf,
  setPieceKind,
  cardsOfVersions,
  createPieceFolder,
  deletePieceFolder,
  getWorkshopFinals,
  isFinals,
  listCollections,
  listLibraries,
  listPieceFolders,
  listPieces,
  listTrashedPieces,
  mergePiece,
  movePiece,
  pieceVersions,
  pieceSaveUrl,
  renamePiece,
  renamePieceFolder,
  saveChecked,
  restorePiece,
  trashPiece,
  type WorkshopFinal,
} from "@/lib/library";
import { useCachedLoad } from "@/lib/local-cache";
import { libraryBadges, libraryFacets, pickedFor } from "@/lib/library-slots";
import { cn } from "@/lib/utils";
import { BrowseBar, NewFolderButton } from "@/components/browse/Bar";
import { FolderCard, FolderRow, type Cover, type FolderProps } from "@/components/browse/Folder";
import { askFolderName, askRename } from "@/components/browse/browse";
import { matches, persistSort, storedSort, useBrowseView } from "@/components/browse/views";
import { SortPick } from "./library/SortControls";

/**
 * Finals (/finals): the library's Finals collection shown as pieces. A piece is one reel, carousel or other item made
 * of library versions with one winner. This page reads the same library tables as /library (pieces, assets, shares)
 * and keeps no store of its own; the plug-in facets and badges of the Media Library apply here too.
 */

export type FinalsKind = PieceKind;

export interface FinalsTile {
  piece: Piece;
  kind: FinalsKind;
  /** the winner's card; absent when its version is not in the list (an old version, or a source with no card) */
  card?: AssetCard;
  cover?: string;
  posted: boolean;
  /** a YouTube piece or any landscape video: its card is two columns wide */
  wide: boolean;
}

export const KIND_LABEL: Record<FinalsKind, string> = { reel: "Reel", youtube: "YouTube", carousel: "Carousel", ad: "Ad", other: "Other" };
/** The Type menu's choices: Automatic (from the files) or one set by hand. */
export const TYPE_CHOICES: { value: string; label: string }[] = [{ value: "auto", label: "Automatic" }, ...PIECE_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))];
export const typeOf = (value: string): PieceKind | null => PIECE_KINDS.find((k) => k === value) ?? null;
const KIND_ICON = { reel: Clapperboard, youtube: MonitorPlay, carousel: GalleryHorizontalEnd, ad: Megaphone, other: Layers } as const;
/** One color per kind, the same as the Media Library's Finals list. */
export const KIND_BADGE: Record<FinalsKind, string> = {
  reel: "bg-red-600/90 text-white",
  youtube: "bg-violet-600/90 text-white",
  carousel: "bg-sky-600/90 text-white",
  ad: "bg-emerald-600/90 text-white",
  other: "bg-zinc-600/90 text-white",
};

// the server sends the pieces in the order they were made: Oldest is that order, as before
/** Newest first by default (the first); a value stored before the arrow ("oldest", "name") still loads. */
const SORTS = ["newest", "oldest", "name", "name-za"] as const;
type FinalsSort = (typeof SORTS)[number];
const SORT_BY = [
  { id: "date", label: "Date added" },
  { id: "name", label: "Name" },
] as const;
type FinalsSortBy = (typeof SORT_BY)[number]["id"];
const sortOf = (by: FinalsSortBy, first: boolean): FinalsSort => (by === "name" ? (first ? "name" : "name-za") : first ? "newest" : "oldest");
const sortWords = (by: FinalsSortBy, first: boolean) => (by === "name" ? (first ? "A → Z" : "Z → A") : first ? "Newest first" : "Oldest first");
const SORT_KEY = "finals:sort";
/** A piece opened from this list: closing its window goes back here (history), not to a new /finals entry. */
export const FROM_LIST = { fromList: true };

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The tiles for the pieces. A piece's kind: one its Workshop project or the user marked, else two or more images is a
 * carousel, a landscape video winner is a YouTube video, any other video a reel, and anything else is other. With `faceted` (a plug-in facet is picked) a piece is
 * kept only when one of its versions is among `cards`, the facet's result.
 */
export function finalsTiles(pieces: Piece[], cards: AssetCard[], faceted: boolean): FinalsTile[] {
  const byVersion = new Map(cards.map((c) => [c.versionId, c]));
  const out: FinalsTile[] = [];
  for (const piece of pieces) {
    const inCards = piece.items.map((i) => (i.versionId ? byVersion.get(i.versionId) : undefined));
    if (faceted && !inCards.some(Boolean)) continue;
    const win = piece.items.find((i) => i.winner) ?? piece.items[0];
    const card = win?.versionId ? byVersion.get(win.versionId) : undefined;
    const landscape = card?.kind === "video" && (card.width ?? 0) > (card.height ?? 0);
    // a type set by hand (or by its Workshop project) wins; else told by the files
    const kind: FinalsKind =
      piece.kind ?? (piece.items.length > 1 && inCards.every((c) => c?.kind === "image") ? "carousel" : landscape ? "youtube" : card?.kind === "video" ? "reel" : "other");
    out.push({
      piece,
      kind,
      card,
      cover: piece.coverUrl ?? card?.thumbUrl ?? (win?.versionId ? `/api/library/media/${win.versionId}/thumb` : undefined),
      posted: piece.items.some((i) => i.postings.length > 0),
      wide: kind === "youtube" || landscape,
    });
  }
  return out;
}

/**
 * The Finals list: kind tiles (with counts), the plug-in facet bar, and the pieces as cards. Pure: the page passes
 * what it read; it draws nothing of its own store.
 */
export function FinalsView({
  hasFinals,
  pieces,
  cards,
  picked,
  onFacets,
  workshop = {},
  folders = [],
  folder = null,
  actions,
}: {
  hasFinals: boolean;
  pieces: Piece[];
  /** Finals' folders (one level) */
  folders?: PieceFolder[];
  /** the open folder's id; null: the top of Finals */
  folder?: string | null;
  cards: AssetCard[];
  picked: Record<string, string[]>;
  onFacets: (next: Record<string, string[]>) => void;
  /** Workshop sessions linked to pieces, by piece id: the Ready to post badge and the post description */
  workshop?: Record<string, WorkshopFinal>;
  /** A viewer can still open and download a piece. */
  actions?: PieceMenuActions;
}) {
  const [kind, setKind] = useState<FinalsKind | null>(null);
  const [view, setView] = useBrowseView("finals");
  const [find, setFind] = useState("");
  const [sort, setSort] = useState(() => storedSort(SORT_KEY, SORTS));
  const [menu, setMenu] = useState<{ piece: Piece; at: { x: number; y: number } } | null>(null);

  const openMenu = useCallback((piece: Piece, x: number, y: number) => {
    setMenu({ piece, at: { x, y } });
  }, []);

  // Only the facets Finals shows narrow it: a Media Library facet (scope "library") never filters these pieces.
  const own = useMemo(() => pickedFor(picked, "finals"), [picked]);
  const faceted = useMemo(() => Object.values(own).some((v) => v.length > 0), [own]);
  const all = useMemo(() => finalsTiles(pieces, cards, faceted), [pieces, cards, faceted]);
  const byName = sort === "name" || sort === "name-za";
  // a piece whose folder is gone sits at the top; so does the list when the open folder is gone
  const folderIds = useMemo(() => new Set(folders.map((f) => f.id)), [folders]);
  const open = folder && folderIds.has(folder) ? folder : null;
  const here = useMemo(() => (open ? all.filter((t) => t.piece.folderId === open) : all), [all, open]);
  // at the top a kind, search or facet looks inside every folder; with none, a filed piece shows in its folder only
  const filtering = !!kind || !!find.trim() || faceted;

  const shown = useMemo(() => {
    const kept = here.filter(
      (t) => (!kind || t.kind === kind) && matches(find, t.piece.label) && (open || filtering || !folderIds.has(t.piece.folderId ?? "")),
    );
    const ordered = byName
      ? [...kept].sort((a, b) => a.piece.label.localeCompare(b.piece.label, undefined, { numeric: true, sensitivity: "base" }))
      : kept;
    return sort === "newest" || sort === "name-za" ? [...ordered].reverse() : ordered;
  }, [here, kind, find, byName, sort, open, filtering, folderIds]);

  const counts = useMemo(() => {
    const map: Record<FinalsKind, number> = { reel: 0, youtube: 0, carousel: 0, ad: 0, other: 0 };
    for (const t of here) map[t.kind]++;
    return map;
  }, [here]);

  // Only built when a right-click menu is actually open (avoids O(N^2) menu nodes on every render).
  const mergeList = useMemo(() => {
    if (!menu || !actions) return [];
    return pieces
      .filter((o) => o.id !== menu.piece.id)
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" }));
  }, [menu, actions, pieces]);

  // drag a piece onto another to stack it there: the same merge as the menu's Merge piece, with Undo
  const merge = actions && "onMerge" in actions ? actions.onMerge : undefined;
  const onStack = useCallback(
    (onto: Piece, fromId: string) => {
      const from = pieces.find((p) => p.id === fromId);
      if (from) merge?.(onto, from);
    },
    [pieces, merge],
  );

  if (!hasFinals) return <p className="py-16 text-center text-sm text-zinc-500">No pieces</p>;

  const kinds: (FinalsKind | null)[] = [null, ...PIECE_KINDS];
  const onMenu = actions ? openMenu : undefined;
  const folderCards = open || filtering ? [] : folders;
  const move = actions && "onMove" in actions ? actions : undefined;
  const folderProps = (f: PieceFolder): FolderProps & { covers: Cover[] } => {
    const inside = all.filter((t) => t.piece.folderId === f.id);
    return {
      name: f.name,
      to: `/finals?folder=${f.id}`,
      meta: `${inside.length} ${inside.length === 1 ? "piece" : "pieces"}`,
      covers: inside.flatMap((t) => (t.cover ? [{ src: t.cover }] : [])).slice(0, 4),
      drop: move && {
        type: STACK_DRAG,
        onItems: (ids) => ids.forEach((id) => {
          const p = pieces.find((x) => x.id === id);
          if (p && p.folderId !== f.id) move.onMove(p, f.id);
        }),
        label: "Move into this folder",
      },
      onRename: move && (() => move.onRenameFolder(f)),
      onDelete: move && (() => move.onDeleteFolder(f)),
    };
  };

  return (
    <>
      <div role="group" aria-label="Kind" className="flex gap-1.5 overflow-x-auto sm:grid sm:max-w-3xl sm:grid-cols-6 sm:gap-3 sm:overflow-visible">
        {kinds.map((k) => {
          const Icon = k ? KIND_ICON[k] : LayoutGrid;
          const n = k ? counts[k] : all.length;
          return (
            <button
              key={k ?? "all"}
              type="button"
              onClick={() => setKind(k)}
              aria-pressed={kind === k}
              className={cn(
                "flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-left transition-colors sm:h-20 sm:flex-col sm:items-stretch sm:justify-between sm:rounded-xl sm:py-2.5",
                kind === k ? "border-violet-500 bg-violet-600/15" : "border-zinc-500/30 text-zinc-500 hover:border-zinc-400/60",
              )}
            >
              <span className="flex items-center gap-1.5 text-xs font-medium sm:text-sm">
                <Icon className="h-4 w-4 shrink-0" /> <span className="truncate">{!k ? "All" : k === "youtube" ? KIND_LABEL[k] : `${KIND_LABEL[k]}s`}</span>
              </span>
              <span className="text-xs font-semibold tabular-nums sm:text-2xl">{n}</span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <LibraryFacetBar facets={libraryFacets("finals")} value={picked} onChange={onFacets} />
      </div>

      {all.length > 0 && (
        <BrowseBar
          search={{ value: find, onChange: setFind, placeholder: "Search Finals (⌘K)" }}
          view={{ value: view, onChange: setView }}
          tools={
            <SortPick
              by={byName ? "name" : "date"}
              first={sort === "newest" || sort === "name"}
              options={SORT_BY}
              words={sortWords}
              onSort={(by, first) => {
                const v = sortOf(by, first);
                setSort(v);
                persistSort(SORT_KEY, v);
              }}
            />
          }
        />
      )}

      {shown.length === 0 && folderCards.length === 0 ? (
        <p className="py-16 text-center text-sm text-zinc-500">{faceted || kind || find.trim() ? "No matches" : "No pieces"}</p>
      ) : view === "list" ? (
        <div className="flex flex-col gap-1.5">
          {folderCards.map((f) => (
            <FolderRow key={f.id} {...folderProps(f)} />
          ))}
          {shown.map((t) => (
            <PieceRow key={t.piece.id} tile={t} work={workshop[t.piece.id]} onMenu={onMenu} onStack={merge ? onStack : undefined} />
          ))}
        </div>
      ) : (
        // dense: a later piece fills the gap a two-column card leaves at a row's end
        <div className="grid grid-flow-row-dense grid-cols-3 gap-2 sm:grid-cols-4 sm:gap-3 lg:grid-cols-5">
          {folderCards.map((f) => (
            <FolderCard key={f.id} {...folderProps(f)} aspect="portrait" />
          ))}
          {shown.map((t) => (
            <PieceCard key={t.piece.id} tile={t} work={workshop[t.piece.id]} onMenu={onMenu} onStack={merge ? onStack : undefined} />
          ))}
        </div>
      )}

      {actions && menu && (
        <PiecePointMenu piece={menu.piece} at={menu.at} into={mergeList} folders={folders} actions={actions} onClose={() => setMenu(null)} />
      )}
    </>
  );
}

/** What a piece's right-click menu does: the piece window's own calls (lib/library). */
export interface PieceActions {
  /** saves its one version as the file itself, several as one zip; a refusal is said on the page */
  onDownload: (piece: Piece) => void;
  onShare: (piece: Piece) => void;
  /** asks for the new name, with Undo */
  onRename: (piece: Piece) => void;
  /** opens the post link form for the piece's winner (else its first version) */
  onPostLink: (piece: Piece) => void;
  /** a posting with no link on the winner (else its first version), with Undo */
  onPosted: (piece: Piece) => void;
  /** the piece's type set by hand, or null for Automatic, with Undo */
  onKind: (piece: Piece, kind: PieceKind | null) => void;
  /** `from`'s versions move into `piece`, with Undo */
  onMerge: (piece: Piece, from: Piece) => void;
  /** files the piece into a folder, or (null) back to the top level, with Undo */
  onMove: (piece: Piece, folderId: string | null) => void;
  onRenameFolder: (folder: PieceFolder) => void;
  /** the folder goes; its pieces go back to the top level */
  onDeleteFolder: (folder: PieceFolder) => void;
  onTrash: (piece: Piece) => void;
}

type PieceMenuActions = PieceActions | Pick<PieceActions, "onDownload">;

/** One shared right-click menu for the grid and list, mounted only while open. */
function PiecePointMenu({
  piece,
  at,
  into,
  folders,
  actions,
  onClose,
}: {
  piece: Piece;
  at: { x: number; y: number };
  into: Piece[];
  folders: PieceFolder[];
  actions: PieceMenuActions;
  onClose: () => void;
}) {
  const has = piece.items.length > 0;
  const filed = folders.some((f) => f.id === piece.folderId);
  const moveTo = folders.filter((f) => f.id !== piece.folderId);
  return (
    <PointMenu at={at} onClose={onClose} label={`${piece.label} menu`}>
      <DropdownMenuItem asChild>
        <Link to={`/finals/${piece.id}`} state={FROM_LIST}>
          Open
        </Link>
      </DropdownMenuItem>
      {has && (
        <DropdownMenuItem onSelect={() => actions.onDownload(piece)}>Download</DropdownMenuItem>
      )}
      {"onShare" in actions && <>
        <DropdownMenuItem onSelect={() => actions.onRename(piece)}>Rename</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => actions.onShare(piece)}>Share</DropdownMenuItem>
        {has && !piece.items.some((i) => i.postings.length > 0) && (
          <DropdownMenuItem onSelect={() => actions.onPosted(piece)}>Mark as posted</DropdownMenuItem>
        )}
        {has && <DropdownMenuItem onSelect={() => actions.onPostLink(piece)}>Add post link</DropdownMenuItem>}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Type</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={piece.kind ?? "auto"} onValueChange={(v) => typeOf(v) !== (piece.kind ?? null) && actions.onKind(piece, typeOf(v))}>
              {TYPE_CHOICES.map((c) => (
                <DropdownMenuRadioItem key={c.value} value={c.value}>
                  {c.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {into.length > 0 && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Merge piece</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 overflow-y-auto">
              {into.map((o) => (
                <DropdownMenuItem key={o.id} onSelect={() => actions.onMerge(piece, o)}>
                  <span className="min-w-0 flex-1 truncate">{o.label}</span>
                  <span className="text-xs text-zinc-500">{o.items.length}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {(filed || moveTo.length > 0) && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Move to</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 overflow-y-auto">
              {filed && <DropdownMenuItem onSelect={() => actions.onMove(piece, null)}>Top level</DropdownMenuItem>}
              {moveTo.map((f) => (
                <DropdownMenuItem key={f.id} onSelect={() => actions.onMove(piece, f.id)}>
                  <Folder /> <span className="min-w-0 flex-1 truncate">{f.name}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={() => actions.onTrash(piece)}>
          <Trash2 /> Move to trash
        </DropdownMenuItem>
      </>}
    </PointMenu>
  );
}

/** Link for list/grid cards that reads NavigationContext (stable across URL changes) instead of LocationContext,
 *  so opening or closing a piece modal over 100+ cards triggers zero re-renders of the card grid. */
function CardLink({
  to,
  state,
  onContextMenu,
  drag,
  className,
  children,
}: {
  to: string;
  state?: unknown;
  onContextMenu?: (e: MouseEvent<HTMLAnchorElement>) => void;
  drag?: StackDrag["drag"];
  className?: string;
  children: ReactNode;
}) {
  const nav = useContext(UNSAFE_NavigationContext);
  const href = nav?.navigator ? nav.navigator.createHref(to) : to;
  return (
    <a
      href={href}
      onContextMenu={onContextMenu}
      {...drag}
      onClick={(e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.altKey || e.ctrlKey || e.shiftKey) return;
        if (!nav?.navigator) return;
        e.preventDefault();
        nav.navigator.push(to, state);
      }}
      className={className}
    >
      {children}
    </a>
  );
}

/** What a piece's card carries in a drag (its id), so the page's file drop never takes it. */
const STACK_DRAG = "application/x-finals-piece";
type StackDrag = ReturnType<typeof useStack>;

/** A card's drag-to-stack: dragged, it carries its piece; dropped on, the dragged piece joins this one. */
function useStack(piece: Piece, onStack?: (onto: Piece, fromId: string) => void) {
  const [over, setOver] = useState(false);
  const [dragged, setDragged] = useState(false);
  if (!onStack) return { over: false, dragged: false, drag: undefined };
  const drag = {
    draggable: true,
    onDragStart: (e: DragEvent<HTMLAnchorElement>) => {
      e.dataTransfer.setData(STACK_DRAG, piece.id);
      e.dataTransfer.effectAllowed = "move";
      // dim it after the browser has taken the drag picture, not in it
      requestAnimationFrame(() => setDragged(true));
    },
    onDragEnd: () => setDragged(false),
    onDragOver: (e: DragEvent<HTMLAnchorElement>) => {
      if (dragged || !Array.from(e.dataTransfer.types).includes(STACK_DRAG)) return;
      e.preventDefault();
      e.stopPropagation();
      setOver(true);
    },
    onDragLeave: (e: DragEvent<HTMLAnchorElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
    },
    onDrop: (e: DragEvent<HTMLAnchorElement>) => {
      const from = e.dataTransfer.getData(STACK_DRAG);
      if (!from) return;
      e.preventDefault();
      e.stopPropagation();
      setOver(false);
      if (from !== piece.id) onStack(piece, from);
    },
  };
  return { over, dragged, drag };
}

/** A piece in the list view: its cover small, its name, what it is, how many versions, posted or not. */
const PieceRow = memo(function PieceRow({
  tile,
  work,
  onMenu,
  onStack,
}: {
  tile: FinalsTile;
  work?: WorkshopFinal;
  onMenu?: (piece: Piece, x: number, y: number) => void;
  onStack?: (onto: Piece, fromId: string) => void;
}) {
  const { piece, kind, cover, posted } = tile;
  const { over, dragged, drag } = useStack(piece, onStack);
  const versions = piece.items.length;
  const noun = kind === "carousel" ? "slide" : "version";
  return (
    <CardLink
      to={`/finals/${piece.id}`}
      state={FROM_LIST}
      onContextMenu={
        onMenu
          ? (e) => {
              e.preventDefault();
              onMenu(piece, e.clientX, e.clientY);
            }
          : undefined
      }
      drag={drag}
      className={cn(
        "flex items-center gap-3 rounded-lg border bg-zinc-500/5 px-2 py-1.5 transition-colors [content-visibility:auto] [contain-intrinsic-size:auto_60px] hover:border-zinc-400/60",
        over ? "border-violet-500 ring-2 ring-violet-500/40" : "border-zinc-500/25",
        dragged && "opacity-40",
      )}
    >
      <span className="relative block h-12 w-10 shrink-0 overflow-hidden rounded bg-black">
        <ImageOff className="absolute inset-0 m-auto h-4 w-4 text-zinc-800" />
        {cover && (
          <img
            src={cover}
            alt=""
            draggable={false}
            loading="lazy"
            decoding="async"
            onError={(e) => (e.currentTarget.style.visibility = "hidden")}
            onLoad={(e) => (e.currentTarget.style.visibility = "")}
            className="relative h-full w-full object-cover"
          />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{over ? "Stack into this piece" : piece.label}</span>
        <span className="mt-0.5 block truncate text-xs text-zinc-500">
          {versions} {versions === 1 ? noun : `${noun}s`} · {posted ? "Posted" : "Not posted"}
        </span>
      </span>
      {!posted && work?.status === "toPost" && <span className="shrink-0 rounded bg-emerald-600/90 px-1.5 py-0.5 text-[11px] font-medium text-white">Ready to post</span>}
      <span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium", KIND_BADGE[kind])}>{KIND_LABEL[kind]}</span>
    </CardLink>
  );
});

const PieceCard = memo(function PieceCard({
  tile,
  work,
  onMenu,
  onStack,
}: {
  tile: FinalsTile;
  work?: WorkshopFinal;
  onMenu?: (piece: Piece, x: number, y: number) => void;
  onStack?: (onto: Piece, fromId: string) => void;
}) {
  const { piece, kind, card, cover, posted, wide } = tile;
  const { over, dragged, drag } = useStack(piece, onStack);
  const badges = card ? libraryBadges(card) : [];
  const versions = piece.items.length;
  const noun = kind === "carousel" ? "slide" : "version";
  // the winner's own post description, else the piece's (from the Workshop session it was made in)
  const winner = piece.items.find((i) => i.winner) ?? piece.items[0];
  const description = (winner && work?.versions[winner.id]?.text) || work?.description || "";
  return (
    <CardLink
      to={`/finals/${piece.id}`}
      state={FROM_LIST}
      onContextMenu={
        onMenu
          ? (e) => {
              e.preventDefault();
              onMenu(piece, e.clientX, e.clientY);
            }
          : undefined
      }
      drag={drag}
      className={cn(
        "block overflow-hidden rounded-xl border bg-zinc-500/5 transition-colors [content-visibility:auto] [contain-intrinsic-size:auto_260px] hover:border-zinc-400/60",
        wide && "col-span-2 [container-type:inline-size]",
        over ? "border-violet-500 ring-2 ring-violet-500/40" : "border-zinc-500/25",
        dragged && "opacity-40",
      )}
    >
      {/* wide: exactly as tall as the 4:5 picture beside it (one column = half of what the gap and one card's borders leave) */}
      <div
        className={cn(
          "relative overflow-hidden bg-black",
          wide ? "h-[calc((100cqw-0.5rem-2px)*0.625)] sm:h-[calc((100cqw-0.75rem-2px)*0.625)]" : "aspect-[4/5]",
        )}
      >
        <ImageOff className="absolute inset-0 m-auto h-8 w-8 text-zinc-800" />
        {cover && (
          <img
            src={cover}
            alt=""
            draggable={false}
            loading="lazy"
            decoding="async"
            onError={(e) => (e.currentTarget.style.visibility = "hidden")}
            onLoad={(e) => (e.currentTarget.style.visibility = "")}
            className="relative h-full w-full object-cover"
          />
        )}
        <div className="absolute left-1.5 top-1.5 flex flex-wrap gap-1 sm:left-2 sm:top-2">
          <span className={cn("rounded px-1.5 py-0.5 text-[11px] font-medium", KIND_BADGE[kind])}>{KIND_LABEL[kind]}</span>
          {!posted && work?.status === "toPost" && <span className="rounded bg-emerald-600/90 px-1.5 py-0.5 text-[11px] font-medium text-white">Ready to post</span>}
          {badges.map((b, i) => (
            <span key={i} className="rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-medium text-white">
              {b.label}
            </span>
          ))}
        </div>
        <span className="absolute bottom-1.5 left-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[11px] text-white sm:bottom-2 sm:left-2">
          {versions} {versions === 1 ? noun : `${noun}s`}
        </span>
        {card?.durationS ? (
          <span className="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[11px] tabular-nums text-white sm:bottom-2 sm:right-2">
            {clock(card.durationS)}
          </span>
        ) : null}
        {over && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-violet-950/70 px-2 text-center text-sm font-medium text-white">
            Stack into this piece
          </div>
        )}
      </div>
      <div className="px-2 py-1.5 sm:px-3 sm:py-2.5">
        <p className="truncate text-xs font-medium sm:text-sm">{piece.label}</p>
        <p className="mt-0.5 truncate text-[10px] text-zinc-500 sm:text-xs">{posted ? "Posted" : "Not posted"}</p>
        {description && <p className="mt-1 line-clamp-2 text-[10px] text-zinc-400 sm:text-xs">{description}</p>}
      </div>
    </CardLink>
  );
});

/** /finals: reads the first library's Finals collection and its pieces, and the facet-filtered cards for their tiles. */
export default function FinalsPage() {
  const nav = useContext(UNSAFE_NavigationContext);
  // every list is the saved copy first (lib/local-cache), kept live by the change stream's library topic: a merge, a
  // trash or a version added in Review elsewhere reads it again, and nothing here waits on the network to paint
  const libs = useCachedLoad<LibrarySummary[]>("/api/library", listLibraries);
  const libraries = libs.data;
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [failed, setError] = useState<string | null>(null);
  // the Finals trash: pieces taken out, listed until restored or gone for good (5 days)
  const [trashView, setTrashView] = useState(false);
  // the right-click menu's Share and Add post link: the piece they are for
  const [sharing, setSharing] = useState<Piece | null>(null);
  const [posting, setPosting] = useState<Piece | null>(null);
  // Upload modal launched from the Upload button or by dropping files onto the Finals page
  const [upload, setUpload] = useState<{ files: File[] } | null>(null);
  const [dropOver, setDropOver] = useState(false);
  const library = libraries?.[0] ?? null;
  const libId = library?.id;
  const editable = canChange(useMe(), "media") && !!library && !library.readOnly;
  // the open folder (?folder=): kept while a piece's window is open over the list (/finals/:pieceId)
  const [params] = useSearchParams();
  const { pieceId } = useParams();
  const [folder, setFolder] = useState<string | null>(null);
  if (!pieceId && params.get("folder") !== folder) setFolder(params.get("folder"));
  const collections = useCachedLoad<Collection[]>(libId ? `/api/library/${libId}/collections` : null, () => listCollections(libId!));
  // undefined: not read yet; null: the library has no Finals collection (nothing is created on read)
  const finals = collections.data ? (collections.data.find(isFinals) ?? null) : undefined;
  const own = pickedFor(picked, "finals");
  const shown = useCachedLoad<FinalsLists>(
    libId && finals && !trashView ? `/api/library/${libId}/finals/${finals.id}?facets=${encodeURIComponent(JSON.stringify(own))}` : null,
    async () => {
      const workshopRead = getWorkshopFinals().catch((): Record<string, WorkshopFinal> => ({}));
      const foldersRead = listPieceFolders(libId!).catch((): PieceFolder[] => []);
      const pieces = await listPieces(libId!, finals!.id);
      const cards = await cardsOfVersions(libId!, pieceVersions(pieces), { facets: own });
      return { pieces, cards, workshop: await workshopRead, folders: await foldersRead };
    },
  );
  const refreshShown = shown.refresh;
  // a posting on the piece's winner (else its first version); Undo takes it out again
  const post = useCallback(
    (lib: string, piece: Piece, input: { platform: string; url?: string }, what: string) => {
      const item = postItem(piece);
      const onErr = (e: unknown) => setError(message(e));
      void addPostingUndoable(lib, piece.id, item, input, what, () => void refreshShown(), onErr).then(() => void refreshShown(), onErr);
    },
    [refreshShown],
  );
  const trash = useCachedLoad<Piece[]>(libId && finals && trashView ? `/api/library/${libId}/finals/${finals.id}/trash` : null, () =>
    listTrashedPieces(libId!, finals!.id),
  );
  const trashed = trash.data ?? [];
  // a facet change reads a new list: the last one of this Finals stays up meanwhile (never another workspace's)
  const [last, setLast] = useState<{ id: string; lists: FinalsLists } | null>(null);
  if (finals && shown.data && last?.lists !== shown.data) setLast({ id: finals.id, lists: shown.data });
  const lists = shown.data ?? (last && last.id === finals?.id ? last.lists : undefined);
  // the pieces not read yet: the frame, never "No pieces" and zero counts
  const reading = !!finals && !trashView && !lists;
  // a list saved before folders came has none
  const folders = lists?.folders ?? [];
  const openFolder = folders.find((f) => f.id === folder) ?? null;
  const error = failed ?? ((libraries ? null : libs.error) || (finals === undefined && collections.error) || (!lists && shown.error) || null);

  const actions = useMemo<PieceMenuActions | undefined>(() => {
    if (!library) return undefined;
    const onDownload = (p: Piece) => void saveChecked(pieceSaveUrl(library.id, p)).then((said) => said && setError(said));
    if (!editable) return { onDownload };
    const onErr = (e: unknown) => setError(message(e));
    return {
      onDownload,
      onShare: setSharing,
      onRename: (p) =>
        void askRename("Rename piece", p.label).then((name) => {
          if (!name) return;
          void renamePiece(library.id, p.id, name).then(() => {
            void refreshShown();
            undoable("piece renamed", () => renamePiece(library.id, p.id, p.label).then(() => refreshShown(), onErr));
          }, onErr);
        }),
      onPostLink: setPosting,
      onPosted: (p) => post(library.id, p, { platform: PLATFORMS[0].id }, "marked as posted"),
      onKind: (p, kind) => {
        const was = p.kind ?? null;
        void setPieceKind(library.id, p.id, kind).then(
          () => {
            void refreshShown();
            undoable("type changed", () => setPieceKind(library.id, p.id, was).then(() => refreshShown(), (e: unknown) => setError(message(e))));
          },
          (e: unknown) => setError(message(e)),
        );
      },
      onMerge: (p, from) =>
        void mergePiece(library.id, p.id, from.id).then(
          () => {
            void refreshShown();
            undoable("pieces merged", () => restorePiece(library.id, from.id).then(() => refreshShown(), (e: unknown) => setError(message(e))));
          },
          (e: unknown) => setError(message(e)),
        ),
      onMove: (p, folderId) => {
        const was = p.folderId ?? null;
        void movePiece(library.id, p.id, folderId).then(() => {
          void refreshShown();
          undoable(folderId ? "moved to folder" : "moved to top level", () => movePiece(library.id, p.id, was).then(() => refreshShown(), onErr));
        }, onErr);
      },
      onRenameFolder: (f) =>
        void askRename("Rename folder", f.name).then((name) => {
          if (name) void renamePieceFolder(library.id, f.id, name).then(() => refreshShown(), onErr);
        }),
      onDeleteFolder: (f) =>
        void confirmDialog({ title: `Delete ${f.name}?`, body: "Its pieces stay in Finals, at the top level.", ok: "Delete folder" }).then(
          (yes) => {
            if (yes) void deletePieceFolder(library.id, f.id).then(() => refreshShown(), onErr);
          },
        ),
      onTrash: (p) =>
        void trashPiece(library.id, p.id).then(
          () => {
            void refreshShown();
            undoable("piece moved to trash", () => restorePiece(library.id, p.id).then(() => refreshShown(), (e: unknown) => setError(message(e))));
          },
          (e: unknown) => setError(message(e)),
        ),
    };
  }, [editable, library, post, refreshShown]);

  const canPageDrop = editable && !trashView && !upload;

  return (
    <div
      className="relative flex min-h-dvh flex-col"
      onDragOver={(e) => {
        if (!canPageDrop || !Array.from(e.dataTransfer.types).includes("Files")) return;
        if (document.querySelector('[data-slot="dialog-content"]')) return;
        e.preventDefault();
        setDropOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropOver(false);
      }}
      onDrop={(e) => {
        setDropOver(false);
        if (!canPageDrop || !e.dataTransfer.files.length) return;
        if (document.querySelector('[data-slot="dialog-content"]')) return;
        e.preventDefault();
        setUpload({ files: [...e.dataTransfer.files] });
      }}
    >
      <AppBar tool="Finals" to={openFolder ? "/finals" : undefined} trail={openFolder?.name ?? library?.name} />

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-4 px-4 py-4 sm:px-6">
        {error && <p className="text-sm text-red-500">{error}</p>}
        {libraries?.length === 0 && <p className="py-16 text-center text-sm text-zinc-500">Needs a Media Library</p>}
        {(libraries === null || (library && finals === undefined) || reading) && !error && <FinalsFrame />}
        {library && finals !== undefined && !reading && (
          <>
            <div className="flex items-center gap-2">
              <Button size="sm" variant={trashView ? "outline" : "default"} aria-pressed={!trashView} onClick={() => setTrashView(false)}>
                Pieces
              </Button>
              <Button size="sm" variant={trashView ? "default" : "outline"} aria-pressed={trashView} onClick={() => setTrashView(true)}>
                Trash{trashView ? ` (${trashed.length})` : ""}
              </Button>
              <div className="flex-1" />
              {editable && finals && !trashView && !openFolder && (
                <NewFolderButton
                  onClick={() =>
                    void askFolderName().then((name) => {
                      if (name) void createPieceFolder(library.id, name).then(() => refreshShown(), (e: unknown) => setError(message(e)));
                    })
                  }
                />
              )}
              {editable && (
                <Button size="sm" variant="default" onClick={() => setUpload({ files: [] })}>
                  <Upload className="h-4 w-4" /> Upload
                </Button>
              )}
            </div>
            {trashView ? (
              <TrashList
                pieces={trashed}
                onRestore={!editable ? undefined : (p) =>
                  void restorePiece(library.id, p.id)
                    .then(() => trash.refresh())
                    .catch((e) => setError(message(e)))
                }
              />
            ) : (
              <FinalsView
                hasFinals={!!finals}
                pieces={lists?.pieces ?? []}
                cards={lists?.cards ?? []}
                picked={picked}
                onFacets={setPicked}
                workshop={lists?.workshop ?? {}}
                folders={folders}
                folder={openFolder?.id ?? null}
                actions={actions}
              />
            )}
          </>
        )}
      </main>
      {canPageDrop && dropOver && (
        <div className="pointer-events-none fixed inset-4 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-violet-500 bg-background/85 backdrop-blur-xs">
          <div className="flex flex-col items-center gap-2 text-center">
            <UploadCloud className="h-8 w-8 text-violet-500" />
            <p className="text-base font-semibold">Drop files to upload to Finals</p>
            <p className="text-xs text-zinc-500">Pick a project or piece next</p>
          </div>
        </div>
      )}
      {editable && library && upload && (
        <FinalsUploadDialog
          libraryId={library.id}
          finalsId={finals?.id ?? null}
          folderId={openFolder?.id ?? null}
          pieces={lists?.pieces ?? []}
          initialFiles={upload.files}
          onClose={() => setUpload(null)}
          onUploaded={() => {
            void collections.refresh();
            void refreshShown();
          }}
          onOpenPiece={(id) => nav?.navigator.push(`/finals/${id}`, FROM_LIST)}
          onOpenSession={(path) => nav?.navigator.push(path)}
        />
      )}
      {editable && library && sharing && (
        <ClipShare
          libraryId={library.id}
          assetId=""
          versionId=""
          target={{ kind: "piece", id: sharing.id }}
          href={`/finals/${sharing.id}`}
          title={sharing.label}
          open
          onOpenChange={(o) => !o && setSharing(null)}
        />
      )}
      <Dialog open={editable && !!posting} onOpenChange={(o) => !o && setPosting(null)}>
        <DialogContent className="sm:max-w-md" onCloseAutoFocus={(e) => e.preventDefault()}>
          <DialogTitle>Add post link</DialogTitle>
          {library && posting && (
            <PostingForm
              onCancel={() => setPosting(null)}
              onAdd={(input) => {
                setPosting(null);
                post(library.id, posting, input, "post link added");
              }}
            />
          )}
          {library && posting && !linkedOnInstagram([postItem(posting)]) && (
            <PostHints
              libraryId={library.id}
              pieceId={posting.id}
              text={postTextOf(postItem(posting), lists?.workshop[posting.id])}
              disabled={false}
              onLink={(url) => {
                setPosting(null);
                post(library.id, posting, { platform: "instagram", url }, "post link added");
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

type FinalsLists = { pieces: Piece[]; cards: AssetCard[]; workshop: Record<string, WorkshopFinal>; folders?: PieceFolder[] };

/** Before anything is saved on this device: the page's boxes in their final places (kind tiles, facet row, cards). */
function FinalsFrame() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-4">
      <div className="h-9 sm:h-20 sm:max-w-xl" />
      <div className="h-8" />
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 sm:gap-3 lg:grid-cols-5">
        {Array.from({ length: 10 }, (_, i) => (
          <div key={i} className="aspect-[4/5] rounded-xl bg-zinc-500/10" />
        ))}
      </div>
    </div>
  );
}

/** The Finals trash: each piece with its restore button. Gone for good 5 days after it went here. */
function TrashList({ pieces, onRestore }: { pieces: Piece[]; onRestore?: (piece: Piece) => void }) {
  if (!pieces.length) return <p className="py-16 text-center text-sm text-zinc-500">No pieces in the trash</p>;
  return (
    <ul aria-label="Finals trash" className="flex flex-col divide-y divide-zinc-500/25 rounded-xl border border-zinc-500/25">
      {pieces.map((p) => (
        <li key={p.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
          {p.merged ? (
            // an empty piece until Restore takes its versions back: nothing to open
            <span className="min-w-0 flex-1 truncate text-sm font-medium">{p.label}</span>
          ) : (
            <Link to={`/finals/${p.id}`} state={FROM_LIST} className="min-w-0 flex-1 truncate text-sm font-medium hover:underline">
              {p.label}
            </Link>
          )}
          <span className="text-xs text-zinc-500">
            {p.merged ? `Merged into ${p.merged.into || "a piece"} · ` : ""}
            {p.merged?.versions ?? p.items.length} {(p.merged?.versions ?? p.items.length) === 1 ? "version" : "versions"}
          </span>
          {onRestore && <Button size="sm" variant="outline" onClick={() => onRestore(p)}>
            <RotateCcw className="h-4 w-4" /> Restore
          </Button>}
        </li>
      ))}
    </ul>
  );
}
