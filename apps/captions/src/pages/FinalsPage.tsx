import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { Link, UNSAFE_NavigationContext, useParams, useSearchParams } from "react-router";
import { CalendarDays, Check, Clapperboard, Folder, GalleryHorizontalEnd, ImageOff, Layers, LayoutGrid, Megaphone, MonitorPlay, RotateCcw, Trash2, Upload, UploadCloud, X } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PointMenu } from "@/components/ui/point-menu";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ClipShare } from "./library/ClipShare";
import { PostHints, PostingForm } from "./FinalsPosts";
import { StackPicker } from "./StackPicker";
import { ReviewLauncher } from "./finals/ReviewLauncher";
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
  createPieceFolder,
  deletePieceFolder,
  isFinals,
  listCollections,
  listLibraries,
  listTrashedPieces,
  mergePiece,
  movePiece,
  pieceSaveUrl,
  renamePiece,
  renamePieceFolder,
  saveChecked,
  restorePiece,
  trashPiece,
  type WorkshopFinal,
} from "@/lib/library";
import { useCachedLoad } from "@/lib/local-cache";
import { changeFinals, collectionsKey, coverOf, finalsKey, loadFinals, patchFinals, replaced, restored, savedPieces, stacked, type FinalsLists } from "@/lib/finals-cache";
import { ThumbImg } from "@/components/ThumbImg";
import { libraryBadges, libraryFacets, pickedFor } from "@/lib/library-slots";
import { cn } from "@/lib/utils";
import { BrowseBar, NewFolderButton } from "@/components/browse/Bar";
import { FolderCard, FolderRow, type Cover, type FolderProps } from "@/components/browse/Folder";
import { askFolderName, askRename } from "@/components/browse/browse";
import { matches, persistSort, storedSort, useBrowseView } from "@/components/browse/views";
import { SortPick } from "./library/SortControls";

/**
 * Finals (/finals): the library's Finals collection shown as pieces. A piece is one reel, YouTube video, carousel or other item made
 * of library versions with one winner. This page reads the same library tables as /library (pieces, assets, shares)
 * and keeps no store of its own; the plug-in facets and badges of the Media Library apply here too.
 */

export type FinalsKind = PieceKind;

export interface FinalsTile {
  piece: Piece;
  kind: FinalsKind;
  wide: boolean;
  /** the winner's card; absent when its version is not in the list (an old version, or a source with no card) */
  card?: AssetCard;
  cover?: string;
  posted: boolean;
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

/** The card dimensions already account for rotation. A chosen type only supplies a fallback until the probe arrives. */
export function wideVideo(card: AssetCard | undefined, kind?: PieceKind | null): boolean {
  if (kind === "carousel" || (card && card.kind !== "video")) return false;
  return card?.width && card.height ? card.width > card.height : kind === "youtube";
}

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
    // a type set by hand (or by its Workshop project) wins; else told by the files
    const wide = piece.kind !== "carousel" && (piece.landscape ?? wideVideo(card, piece.kind));
    const automatic = card?.kind === "video" ? (wide ? "youtube" : "reel")
      : piece.items.length > 1 && inCards.every((c) => c?.kind === "image") ? "carousel" : "other";
    out.push({
      piece,
      kind: piece.kind ?? piece.automaticKind ?? automatic,
      wide,
      card,
      cover: piece.coverUrl ?? card?.thumbUrl ?? coverOf(piece),
      posted: piece.items.some((i) => i.postings.length > 0),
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
  reviewLibrary,
  pieces,
  cards,
  picked: facets,
  onFacets,
  workshop = {},
  folders = [],
  folder = null,
  actions,
}: {
  hasFinals: boolean;
  reviewLibrary?: string;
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
  const own = useMemo(() => pickedFor(facets, "finals"), [facets]);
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

  const change = actions && "onStack" in actions ? actions : undefined;

  // several pieces picked: the box on a card, ⌘/Ctrl-click for one more, Shift-click for a range. A piece not shown is not picked.
  const [sel, setSel] = useState<{ ids: string[]; anchor?: string }>({ ids: [] });
  const picked = useMemo(() => {
    const on = new Set(shown.map((t) => t.piece.id));
    return new Set(sel.ids.filter((id) => on.has(id)));
  }, [sel.ids, shown]);
  const now = useRef({ shown, picked, pieces });
  useLayoutEffect(() => {
    now.current = { shown, picked, pieces };
  });
  const onPick = useCallback((id: string, range: boolean) => {
    const order = now.current.shown.map((t) => t.piece.id);
    setSel((s) => {
      const from = s.anchor ? order.indexOf(s.anchor) : -1;
      const to = order.indexOf(id);
      if (range && from >= 0) return { ids: [...new Set([...s.ids, ...order.slice(Math.min(from, to), Math.max(from, to) + 1)])], anchor: s.anchor };
      return { ids: s.ids.includes(id) ? s.ids.filter((x) => x !== id) : [...s.ids, id], anchor: id };
    });
  }, []);
  const clear = () => setSel({ ids: [] });
  useEffect(() => {
    if (!picked.size) return;
    // Esc closes a menu or a window first
    const esc = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && !document.querySelector('[role="menu"], [role="dialog"], [role="alertdialog"]') && setSel({ ids: [] });
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [picked.size]);
  /** The pieces of these ids, in that order. */
  const byIds = (ids: string[]) => ids.flatMap((id) => pieces.find((p) => p.id === id) ?? []);
  /** What a card carries in a drag: itself, or every picked piece when it is one of them. */
  const carried = useCallback((id: string) => (now.current.picked.has(id) ? [...now.current.picked] : [id]), []);

  // drag a piece onto another to stack it there
  const [stackInto, setStackInto] = useState<Piece | null>(null);
  const stack = change?.onStack;
  const onStack = useCallback(
    (onto: Piece, ids: string[]) => {
      const from = ids.filter((id) => id !== onto.id).flatMap((id) => now.current.pieces.find((p) => p.id === id) ?? []);
      if (!from.length) return;
      stack?.(onto, from);
      setSel({ ids: [] });
    },
    [stack],
  );
  const cardProps = {
    onMenu: actions ? openMenu : undefined,
    onStack: stack ? onStack : undefined,
    onPick: change ? onPick : undefined,
    carried,
    picking: picked.size > 0,
  };

  const review = reviewLibrary && <ReviewLauncher library={reviewLibrary} shown={shown} cards={cards} />;
  if (!hasFinals) return <>{review}<p className="py-16 text-center text-sm text-zinc-500">No pieces</p></>;

  const kinds: (FinalsKind | null)[] = [null, ...PIECE_KINDS];
  const folderCards = open || filtering ? [] : folders;
  const move = change;
  const folderProps = (f: PieceFolder): FolderProps & { covers: Cover[] } => {
    const inside = all.filter((t) => t.piece.folderId === f.id);
    return {
      name: f.name,
      to: `/finals?folder=${f.id}`,
      meta: `${inside.length} ${inside.length === 1 ? "piece" : "pieces"}`,
      covers: inside.flatMap((t) => (t.cover ? [{ src: t.cover }] : [])).slice(0, 4),
      drop: move && {
        type: STACK_DRAG,
        onItems: (ids) => {
          const going = byIds(ids).filter((p) => p.folderId !== f.id);
          if (going.length) move.onMove(going, f.id);
          clear();
        },
        label: "Move into this folder",
      },
      onRename: move && (() => move.onRenameFolder(f)),
      onDelete: move && (() => move.onDeleteFolder(f)),
    };
  };

  return (
    <>
      <div role="group" aria-label="Kind" className="flex gap-1.5 overflow-x-auto sm:gap-3 lg:grid lg:max-w-3xl lg:grid-cols-6 lg:overflow-visible">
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

      {libraryFacets("finals").length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <LibraryFacetBar facets={libraryFacets("finals")} value={facets} onChange={onFacets} />
        </div>
      )}

      {all.length > 0 ? (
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
        >
          {review}
        </BrowseBar>
      ) : review}

      {shown.length === 0 && folderCards.length === 0 ? (
        <p className="py-16 text-center text-sm text-zinc-500">{faceted || kind || find.trim() ? "No matches" : "No pieces"}</p>
      ) : view === "list" ? (
        <div className="flex flex-col gap-1.5">
          {folderCards.map((f) => (
            <FolderRow key={f.id} {...folderProps(f)} />
          ))}
          {shown.map((t) => (
            <PieceRow key={t.piece.id} tile={t} work={workshop[t.piece.id]} picked={picked.has(t.piece.id)} {...cardProps} />
          ))}
        </div>
      ) : (
        <div className={cn("grid grid-flow-row-dense gap-2 sm:gap-3", folderCards.length === 0 && shown.every((t) => t.wide)
          ? "grid-cols-2 sm:grid-cols-4"
          : "grid-cols-3 sm:grid-cols-4 lg:grid-cols-5")}>
          {folderCards.map((f) => (
            <FolderCard key={f.id} {...folderProps(f)} aspect="portrait" />
          ))}
          {shown.map((t) => (
            <PieceCard key={t.piece.id} tile={t} work={workshop[t.piece.id]} picked={picked.has(t.piece.id)} {...cardProps} />
          ))}
        </div>
      )}

      {actions && menu && (
        <PiecePointMenu
          piece={menu.piece}
          at={menu.at}
          folders={folders}
          actions={actions}
          onStackWith={pieces.length > 1 ? () => setStackInto(menu.piece) : undefined}
          onSelect={() => onPick(menu.piece.id, false)}
          selected={picked.has(menu.piece.id)}
          onClose={() => setMenu(null)}
        />
      )}
      {stackInto && stack && (
        <StackPicker
          into={stackInto}
          pieces={[...all].sort((a, b) => a.piece.label.localeCompare(b.piece.label, undefined, { numeric: true, sensitivity: "base" }))}
          onPick={(from) => stack(stackInto, [from])}
          onClose={() => setStackInto(null)}
        />
      )}
      {change && picked.size > 0 && (
        <div role="toolbar" aria-label="Selected pieces" className="fixed inset-x-0 bottom-4 z-40 flex justify-center px-4">
          <div className="flex items-center gap-1 rounded-xl border border-zinc-500/30 bg-background p-1.5 pl-3.5 text-sm shadow-2xl">
            <span className="mr-2 whitespace-nowrap tabular-nums">{picked.size} selected</span>
            <Button
              size="sm"
              disabled={picked.size < 2}
              title={picked.size < 2 ? "Select another piece to stack" : `Into ${byIds([...picked])[0]?.label}`}
              onClick={() => {
                const [into, ...from] = [...picked];
                onStack(byIds([into!])[0]!, from);
              }}
            >
              <Layers className="h-4 w-4" /> Stack
            </Button>
            {(open || folders.length > 0) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="ghost">
                    <Folder className="h-4 w-4" /> Move to
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="center" side="top" className="max-h-80 w-56 overflow-y-auto">
                  {open && <DropdownMenuItem onSelect={() => (change.onMove(byIds([...picked]), null), clear())}>Top level</DropdownMenuItem>}
                  {folders
                    .filter((f) => f.id !== open)
                    .map((f) => (
                      <DropdownMenuItem key={f.id} onSelect={() => (change.onMove(byIds([...picked]), f.id), clear())}>
                        <Folder /> <span className="min-w-0 flex-1 truncate">{f.name}</span>
                      </DropdownMenuItem>
                    ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button size="sm" variant="ghost" className="text-red-500 hover:text-red-500" onClick={() => (change.onTrash(byIds([...picked])), clear())}>
              <Trash2 className="h-4 w-4" /> Move to trash
            </Button>
            <Button size="sm" variant="ghost" aria-label="Clear selection" title="Clear selection (Esc)" onClick={clear}>
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>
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
  /** the versions of every piece in `from` move into `piece`, with one Undo */
  onStack: (piece: Piece, from: Piece[]) => void;
  /** files the pieces into a folder, or (null) back to the top level, with Undo */
  onMove: (pieces: Piece[], folderId: string | null) => void;
  onRenameFolder: (folder: PieceFolder) => void;
  /** the folder goes; its pieces go back to the top level */
  onDeleteFolder: (folder: PieceFolder) => void;
  onTrash: (pieces: Piece[]) => void;
}

type PieceMenuActions = PieceActions | Pick<PieceActions, "onDownload">;

/** One shared right-click menu for the grid and list, mounted only while open. */
function PiecePointMenu({
  piece,
  at,
  folders,
  actions,
  onStackWith,
  onSelect,
  selected,
  onClose,
}: {
  piece: Piece;
  at: { x: number; y: number };
  folders: PieceFolder[];
  actions: PieceMenuActions;
  /** opens the picker of the piece to stack into this one; absent when there is no other */
  onStackWith?: () => void;
  onSelect: () => void;
  selected: boolean;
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
        <DropdownMenuItem onSelect={() => actions.onShare(piece)}>Share link</DropdownMenuItem>
        {has && !piece.items.some((i) => i.postings.length > 0) && (
          <DropdownMenuItem onSelect={() => actions.onPosted(piece)}>Record existing post</DropdownMenuItem>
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
        {onStackWith && <DropdownMenuItem onSelect={onStackWith}>Stack with…</DropdownMenuItem>}
        <DropdownMenuItem onSelect={onSelect}>{selected ? "Deselect" : "Select"}</DropdownMenuItem>
        {(filed || moveTo.length > 0) && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Move to</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 overflow-y-auto">
              {filed && <DropdownMenuItem onSelect={() => actions.onMove([piece], null)}>Top level</DropdownMenuItem>}
              {moveTo.map((f) => (
                <DropdownMenuItem key={f.id} onSelect={() => actions.onMove([piece], f.id)}>
                  <Folder /> <span className="min-w-0 flex-1 truncate">{f.name}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={() => actions.onTrash([piece])}>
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
  onPick,
  picking,
  className,
  children,
}: {
  to: string;
  state?: unknown;
  onContextMenu?: (e: MouseEvent<HTMLAnchorElement>) => void;
  drag?: StackDrag["drag"];
  /** picks the card (`range`: up to it from the last one picked): ⌘, Ctrl or Shift, or any click while some are picked */
  onPick?: (range: boolean) => void;
  picking?: boolean;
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
        if (onPick && !e.defaultPrevented && e.button === 0 && (picking || e.metaKey || e.ctrlKey || e.shiftKey)) {
          e.preventDefault();
          onPick(e.shiftKey);
          return;
        }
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

/** What a piece's card carries in a drag (its id, or the picked ones' joined by ","), so the page's file drop never takes it. */
const STACK_DRAG = "application/x-finals-piece";
type StackDrag = ReturnType<typeof useStack>;

/** A card's drag-to-stack: dragged, it carries its piece; dropped on, the dragged piece joins this one. */
function useStack(piece: Piece, carried: (id: string) => string[], onStack?: (onto: Piece, ids: string[]) => void) {
  const [over, setOver] = useState(false);
  const [dragged, setDragged] = useState(false);
  if (!onStack) return { over: false, dragged: false, drag: undefined };
  const drag = {
    draggable: true,
    onDragStart: (e: DragEvent<HTMLAnchorElement>) => {
      e.dataTransfer.setData(STACK_DRAG, carried(piece.id).join(","));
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
      onStack(piece, from.split(","));
    },
  };
  return { over, dragged, drag };
}

interface CardProps {
  tile: FinalsTile;
  work?: WorkshopFinal;
  picked: boolean;
  /** some card is picked: a click picks too */
  picking: boolean;
  carried: (id: string) => string[];
  onMenu?: (piece: Piece, x: number, y: number) => void;
  onStack?: (onto: Piece, ids: string[]) => void;
  onPick?: (id: string, range: boolean) => void;
}

/** A piece's picture: a quiet box until it is there (the Mac app keeps it on this Mac). */
const Cover = ({ src, wide }: { src?: string; wide: boolean }) =>
  src ? (
    <ThumbImg src={src} lazy className={cn("absolute inset-0 h-full w-full", wide ? "object-contain" : "object-cover")} />
  ) : (
    <span className="absolute inset-0 flex items-center justify-center bg-zinc-500/10">
      <ImageOff className="h-6 w-6 text-zinc-500" />
    </span>
  );

/** A tile is made new on every change to the list: a card is drawn again only when what is in its own tile changed. */
const sameCard = (a: CardProps, b: CardProps) =>
  (Object.keys(b) as (keyof CardProps)[]).every((k) => k === "tile" || a[k] === b[k]) &&
  (Object.keys(b.tile) as (keyof FinalsTile)[]).every((k) => a.tile[k] === b.tile[k]);

/** The box that picks a card: shown on hover, and on every card while some are picked. */
function PickBox({ piece, picked, picking, onPick, className }: Pick<CardProps, "picked" | "picking" | "onPick"> & { piece: Piece; className?: string }) {
  if (!onPick) return null;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={picked}
      aria-label={`Select ${piece.label}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onPick(piece.id, e.shiftKey);
      }}
      className={cn(
        "flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition-opacity focus-visible:opacity-100",
        picked ? "border-violet-500 bg-violet-600 text-white" : "border-white/80 bg-black/40 text-transparent hover:bg-black/60",
        !picked && !picking && "opacity-0 group-hover:opacity-100",
        className,
      )}
    >
      <Check className="h-4 w-4" />
    </button>
  );
}

/** A piece in the list view: its cover small, its name, what it is, how many versions, posted or not. */
const PieceRow = memo(function PieceRow({ tile, work, picked, picking, carried, onMenu, onStack, onPick }: CardProps) {
  const { piece, kind, cover, posted } = tile;
  const { over, dragged, drag } = useStack(piece, carried, onStack);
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
      onPick={onPick && ((range) => onPick(piece.id, range))}
      picking={picking}
      className={cn(
        "group flex items-center gap-3 rounded-lg border bg-zinc-500/5 px-2 py-1.5 transition-colors [content-visibility:auto] [contain-intrinsic-size:auto_60px] hover:border-zinc-400/60",
        over || picked ? "border-violet-500 ring-2 ring-violet-500/40" : "border-zinc-500/25",
        dragged && "opacity-40",
      )}
    >
      <PickBox piece={piece} picked={picked} picking={picking} onPick={onPick} />
      <span className={cn("relative block h-12 shrink-0 overflow-hidden rounded", tile.wide ? "aspect-video" : "w-10")}>
        <Cover src={cover} wide={tile.wide} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{over ? "Stack into this piece" : piece.label}</span>
        <span className="mt-0.5 block truncate text-xs text-zinc-500">
          {versions} {versions === 1 ? noun : `${noun}s`}{piece.scheduled ? " · Scheduled" : posted ? " · Posting history" : ""}
        </span>
      </span>
      {!posted && !piece.scheduled && work?.status === "toPost" && <span className="shrink-0 rounded bg-emerald-600/90 px-1.5 py-0.5 text-[11px] font-medium text-white">Ready to post</span>}
      <span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium", KIND_BADGE[kind])}>{KIND_LABEL[kind]}</span>
    </CardLink>
  );
}, sameCard);

const PieceCard = memo(function PieceCard({ tile, work, picked, picking, carried, onMenu, onStack, onPick }: CardProps) {
  const { piece, kind, card, cover, posted, wide } = tile;
  const { over, dragged, drag } = useStack(piece, carried, onStack);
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
      onPick={onPick && ((range) => onPick(piece.id, range))}
      picking={picking}
      className={cn(
        "group block overflow-hidden rounded-xl border bg-zinc-500/5 transition-colors hover:border-zinc-400/60",
        wide && "col-span-2 [container-type:inline-size]",
        over || picked ? "border-violet-500 ring-2 ring-violet-500/40" : "border-zinc-500/25",
        dragged && "opacity-40",
      )}
    >
      {/* wide: exactly as tall as the 4:5 picture beside it (one column = half of what the gap and one card's borders leave) */}
      <div
        className={cn(
          // skipped off screen; its size comes from its shape, so scrolling never moves the page
          "relative overflow-hidden [content-visibility:auto]",
          wide ? "aspect-video h-[calc((100cqw-0.5rem-2px)*0.625)] sm:h-[calc((100cqw-0.75rem-2px)*0.625)]" : "aspect-[4/5]",
        )}
      >
        <Cover src={cover} wide={tile.wide} />
        <PickBox piece={piece} picked={picked} picking={picking} onPick={onPick} className="absolute right-1.5 top-1.5 z-10 sm:right-2 sm:top-2" />
        <div className="absolute left-1.5 top-1.5 flex flex-wrap gap-1 pr-9 sm:left-2 sm:top-2">
          <span className={cn("rounded px-1.5 py-0.5 text-[11px] font-medium", KIND_BADGE[kind])}>{KIND_LABEL[kind]}</span>
          {!posted && !piece.scheduled && work?.status === "toPost" && <span className="rounded bg-emerald-600/90 px-1.5 py-0.5 text-[11px] font-medium text-white">Ready to post</span>}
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
        <p className="mt-0.5 truncate text-[10px] text-zinc-500 sm:text-xs">{piece.scheduled ? "Scheduled" : posted ? "Posting history" : ""}</p>
        {description && <p className="mt-1 line-clamp-2 text-[10px] text-zinc-400 sm:text-xs">{description}</p>}
      </div>
    </CardLink>
  );
}, sameCard);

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
  const collections = useCachedLoad<Collection[]>(libId ? collectionsKey(libId) : null, () => listCollections(libId!));
  // undefined: not read yet; null: the library has no Finals collection (nothing is created on read)
  const finals = collections.data ? (collections.data.find(isFinals) ?? null) : undefined;
  const own = pickedFor(picked, "finals");
  // `own`: this window's own changes read it again too (the piece window over it makes some)
  const shown = useCachedLoad<FinalsLists>(
    libId && finals && !trashView ? finalsKey(libId, finals.id, own) : null,
    () => loadFinals(libId!, finals!.id, own),
    { own: true },
  );
  const refreshShown = shown.refresh;
  const readAgain = shown.refreshAfterWrite; // never joins a read from before the refusal, whose answer is dropped
  // a refusal is said over the page, wherever it is scrolled to; the list then shows what the server has
  const refused = useCallback(
    (e: unknown) => {
      toast.error(message(e));
      void readAgain().catch(() => {});
    },
    [readAgain],
  );
  // a posting on the piece's winner (else its first version); Undo takes it out again
  const post = useCallback(
    (lib: string, piece: Piece, input: { platform: string; url?: string }, what: string) => {
      const show = (next: Piece) => void patchFinals(lib, replaced(next));
      void addPostingUndoable(lib, piece.id, postItem(piece), input, what, show, refused).then(show, refused);
    },
    [refused],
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
    const lib = library.id;
    /** One change to a piece, shown at once, with the way back. */
    const patch = (p: Piece, what: string, next: Partial<Piece>, save: () => Promise<unknown>, was: Partial<Piece>, back: () => Promise<unknown>) =>
      void changeFinals(lib, [p.id], replaced({ ...p, ...next }), save).then(
        () => undoable(what, () => changeFinals(lib, [p.id], (ps) => ps.map((x) => (x.id === p.id ? { ...x, ...was } : x)), back).catch(refused)),
        refused,
      );
    return {
      onDownload,
      onShare: setSharing,
      onRename: (p) =>
        void askRename("Rename piece", p.label).then((label) => {
          if (label) patch(p, "piece renamed", { label }, () => renamePiece(lib, p.id, label), { label: p.label }, () => renamePiece(lib, p.id, p.label));
        }),
      onPostLink: setPosting,
      onPosted: (p) => post(lib, p, { platform: PLATFORMS[0].id }, "marked as posted"),
      onKind: (p, kind) => {
        const was = p.kind ?? null;
        patch(p, "type changed", { kind }, () => setPieceKind(lib, p.id, kind), { kind: was }, () => setPieceKind(lib, p.id, was));
      },
      onStack: (into, from) => {
        const before = savedPieces(lib);
        const ids = from.map((p) => p.id);
        const done: string[] = []; // a refusal part way leaves these stacked: Undo is for them
        const undo = () => {
          const all = [into.id, ...done];
          undoable("pieces stacked", () =>
            changeFinals(lib, all, restored(before, all), async () => {
              for (const id of [...done].reverse()) await restorePiece(lib, id);
            }).catch(refused),
          );
        };
        void changeFinals(lib, [into.id, ...ids], stacked(into.id, ids), async () => {
          for (const id of ids) {
            await mergePiece(lib, into.id, id);
            done.push(id);
          }
        }).then(undo, (e: unknown) => {
          refused(e);
          if (done.length) undo();
        });
      },
      onMove: (going, folderId) => {
        const was = new Map(going.map((p) => [p.id, p.folderId ?? null]));
        const ids = [...was.keys()];
        const file = (to: (id: string) => string | null) =>
          changeFinals(lib, ids, (ps) => ps.map((p) => (was.has(p.id) ? { ...p, folderId: to(p.id) } : p)), () => Promise.all(ids.map((id) => movePiece(lib, id, to(id)))));
        void file(() => folderId).then(
          () => undoable(folderId ? "moved to folder" : "moved to top level", () => file((id) => was.get(id) ?? null).catch(refused), ids.length),
          refused,
        );
      },
      onRenameFolder: (f) =>
        void askRename("Rename folder", f.name).then((name) => {
          if (name) void renamePieceFolder(lib, f.id, name).then(() => refreshShown(), refused);
        }),
      onDeleteFolder: (f) =>
        void confirmDialog({ title: `Delete ${f.name}?`, body: "Its pieces stay in Finals, at the top level.", ok: "Delete folder" }).then(
          (yes) => {
            if (yes) void deletePieceFolder(lib, f.id).then(() => refreshShown(), refused);
          },
        ),
      onTrash: (going) => {
        const before = savedPieces(lib);
        const ids = going.map((p) => p.id);
        void changeFinals(lib, ids, (ps) => ps.filter((p) => !ids.includes(p.id)), () => Promise.all(ids.map((id) => trashPiece(lib, id)))).then(
          () =>
            undoable(
              "moved to trash",
              () => changeFinals(lib, ids, restored(before, ids), () => Promise.all(ids.map((id) => restorePiece(lib, id)))).catch(refused),
              ids.length,
            ),
          refused,
        );
      },
    };
  }, [editable, library, post, refreshShown, refused]);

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
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant={trashView ? "outline" : "default"} aria-pressed={!trashView} onClick={() => setTrashView(false)}>
                Pieces
              </Button>
              <Button asChild variant="outline" size="sm">
                <Link to="/finals/social/calendar"><CalendarDays /> Social calendar</Link>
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
                reviewLibrary={editable ? library.id : undefined}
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

/** Before anything is saved on this device: the page's boxes in their final places (kind tiles, facet row, cards). */
function FinalsFrame() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-4">
      <div className="flex gap-1.5 overflow-hidden sm:grid sm:max-w-3xl sm:grid-cols-6 sm:gap-3">
        {Array.from({ length: PIECE_KINDS.length + 1 }, (_, i) => (
          <div key={i} className="h-9 w-20 shrink-0 rounded-full border border-zinc-500/20 sm:h-20 sm:w-auto sm:rounded-xl" />
        ))}
      </div>
      <div className="mb-3 h-8" />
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
