import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type RefObject } from "react";
import { AudioLines, Clock, FileText, Image as ImageIcon, Laptop, Loader2, Square, Video } from "lucide-react";
import { SPRITE_FRAMES, type AssetCard, type AssetKind } from "@contracts/library";
import { ClipStage } from "@/components/LibraryProcessing";
import { useDropPreview } from "@/lib/drop-thumbs";
import { libraryBadges } from "@/lib/library-slots";
import { localThumb } from "@/lib/local-thumbs";
import { cn } from "@/lib/utils";
import { placeLine } from "@/lib/wording";
import { ThumbImg, thumbShimmer } from "@/components/ThumbImg";
import { Near } from "./Near";
import { playbackTime } from "./clip";
import { stopQuickPlay, useQuickPlay } from "./quick-play";

/** The Media Library's clips as cards and as list rows (LibraryPage.tsx), and their frames before the list is known. */

export const KIND_ICON: Record<AssetKind, typeof Video> = { video: Video, audio: AudioLines, image: ImageIcon, doc: FileText };

export interface CardTransfer {
  kind: "queued" | "uploading" | "preparing";
  label: string;
}

/**
 * The upload/processing visual state for a clip's picture frame (GalleryTile, AssetTile, AssetRow).
 * Matches PlaceholderTile so handing off from a placeholder to a queued/uploading/preparing AssetCard
 * stays visually continuous, while ready clips and clips that already have their server picture stay clean.
 */
export function cardTransferState(a: Pick<AssetCard, "state" | "preparing" | "failed" | "thumbUrl">): CardTransfer | null {
  if (a.state === "failed" || a.state === "missing" || a.failed?.step === "send") return null;
  if (a.preparing?.step === "send") {
    return a.preparing.running ? { kind: "uploading", label: "Uploading" } : { kind: "queued", label: "Queued" };
  }
  if (a.state === "processing" && !a.thumbUrl) {
    if (a.preparing && !a.preparing.running) return { kind: "queued", label: "Queued" };
    return { kind: "preparing", label: "Preparing" };
  }
  return null;
}

export function transferRingClass(a: Pick<AssetCard, "state" | "failed">, transfer: CardTransfer | null, groupHover = false): string {
  const active = transfer?.kind === "uploading" || transfer?.kind === "preparing";
  if (active) return groupHover ? "ring-violet-500/75 shadow-[0_0_0_1px_rgba(139,92,246,0.22)] group-hover:ring-violet-400" : "ring-1 ring-violet-500/75 shadow-[0_0_0_1px_rgba(139,92,246,0.22)] hover:ring-violet-400";
  if (a.state === "failed" || a.failed?.step === "send") return groupHover ? "ring-red-500/70 group-hover:ring-red-400" : "ring-1 ring-red-500/70 hover:ring-red-400";
  // An outline avoids painting a box shadow for every picture during scrolling.
  return groupHover ? "ring-zinc-500/20 group-hover:ring-zinc-400/60" : "outline outline-1 outline-zinc-500/20 hover:outline-zinc-400/60";
}

export function transferImgClass(transfer: CardTransfer | null, forThumbImg: boolean): string {
  if (!transfer) return "";
  if (transfer.kind === "queued") return forThumbImg ? "data-[in]:opacity-50 grayscale-[55%] brightness-90" : "opacity-50 grayscale-[55%] brightness-90";
  return forThumbImg ? "data-[in]:opacity-90" : "opacity-90";
}

const TRANSFER_CHIP_POS = {
  "top-left": "left-1.5 top-1.5",
  "bottom-left": "bottom-1.5 left-1.5",
  "bottom-right": "bottom-1.5 right-1.5",
} as const;

/** Frosted state pill + bottom shimmer bar for queued/uploading/preparing clip frames (dark pill, white words in both themes). */
export function CardStateOverlay({ transfer, position = "top-left" }: { transfer: CardTransfer; position?: keyof typeof TRANSFER_CHIP_POS }) {
  const active = transfer.kind !== "queued";
  return (
    <>
      {active && (
        <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-1 overflow-hidden bg-black/50">
          <div className="processing-progress-shimmer absolute inset-y-0 w-1/3 bg-gradient-to-r from-transparent via-violet-400 to-transparent" />
        </div>
      )}
      <span
        data-transfer={transfer.kind}
        className={cn(
          "pointer-events-none absolute flex max-w-[calc(100%-0.75rem)] items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium backdrop-blur-md ring-1",
          TRANSFER_CHIP_POS[position],
          active ? "bg-black/75 text-white ring-violet-500/55" : "bg-black/70 text-white/90 ring-white/15",
        )}
      >
        {active ? (
          <Loader2 aria-hidden className="h-3 w-3 shrink-0 motion-safe:animate-spin" style={{ color: "rgb(196 181 253)" }} />
        ) : (
          <Clock aria-hidden className="h-3 w-3 shrink-0 text-white/70" />
        )}
        <span className="truncate">{transfer.label}</span>
      </span>
    </>
  );
}

/** A photo that is in, with no picture (the computer that has it couldn't make one yet): said on its card, quietly. */
export const noPictureYet = (a: AssetCard) => a.kind === "image" && !a.thumbUrl && a.state !== "processing" && a.state !== "missing";
export function NoPictureChip() {
  return <span className="rounded-full border border-zinc-500/30 px-2 py-0.5 text-[11px] text-zinc-400">No picture yet</span>;
}

/** The small mark of a clip on this computer (its proxy cached here, or its file indexed here): the card's `here`. */
export const HereMark = ({ className }: { className?: string }) => (
  <span role="img" aria-label={placeLine({ word: "here" })} title={placeLine({ word: "here" })} className={className}>
    <Laptop aria-hidden className="h-3 w-3" />
  </span>
);

/** The words that need saying on a card about its file (a missing file, a drive away, a folder not found or not allowed);
 *  none for a clip that is fine or not checked yet. A clip the server marked missing says its place word when it has one
 *  ("Not checked yet" for a file nobody has looked for), else "File not found". */
const ATTENTION = new Set(["missing", "disk_away", "folder_not_found", "needs_ok"]);
export function fileLine(a: AssetCard): string | null {
  if (a.state === "failed" && !a.failed) return "Could not read the file";
  const w = a.placeWord;
  if (w && (ATTENTION.has(w.word) || (a.state === "missing" && w.word !== "here" && w.word !== "on" && w.word !== "found"))) return placeLine(w);
  return a.state === "missing" && !w ? "File not found" : null;
}
const isHere = (a: AssetCard) => !!a.here || a.placeWord?.word === "here" || a.placeWord?.word === "found";

/** The list view's rows before its list is known, their height: nothing moves when the list arrives. */
export function RowFrame() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-1.5">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className={cn("h-[58px] rounded-lg border border-zinc-800/60", thumbShimmer)} style={{ "--i": i } as CSSProperties} />
      ))}
    </div>
  );
}

/** The grid's boxes before its list is known, the size of the cards: nothing moves when the list arrives. */
export function TileFrame({ columns }: { columns?: CSSProperties }) {
  return (
    <ul aria-hidden="true" className={columns ? "grid gap-3" : "grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4"} style={columns}>
      {Array.from({ length: 8 }, (_, i) => (
        <li key={i} className="flex flex-col gap-1.5">
          <div className={cn("aspect-video w-full rounded-lg ring-1 ring-zinc-500/20", thumbShimmer)} style={{ "--i": i } as CSSProperties} />
          <div className="h-5 w-2/3 rounded bg-zinc-800/50" />
        </li>
      ))}
    </ul>
  );
}

/** The frame of a clip's strip (`spriteUrl`) at `frac` (0 to 1) across it. */
export const frameAt = (frac: number) => Math.min(SPRITE_FRAMES - 1, Math.max(0, Math.floor(frac * SPRITE_FRAMES)));

/**
 * Frame `i` of a strip as the background of a box, filling it the way object-cover does, never stretched: one picture, no
 * request per frame. `cell`: a frame's width / height (useStrip); `box`: the box's.
 */
export const frameStyle = (url: string, i: number, cell: number, box: number): CSSProperties => {
  const backgroundImage = `url("${localThumb(url) ?? url}")`;
  // the frame wider than the box: the strip as tall as the box, frame i's middle at the box's middle
  if (cell >= box) return { backgroundImage, backgroundSize: "auto 100%", backgroundPosition: `${((box / 2 - (i + 0.5) * cell) / (box - SPRITE_FRAMES * cell)) * 100}% 0` };
  return { backgroundImage, backgroundSize: `${SPRITE_FRAMES * 100}% auto`, backgroundPosition: `${(i / (SPRITE_FRAMES - 1)) * 100}% 50%` };
};

const cells = new Map<string, number>();
/**
 * A strip's frame shape (width / height) once its picture is here, null before. With `near` the picture loads when the
 * mouse moves across that element. Scrolling a card under a stationary pointer also fires pointerenter,
 * but should never load a whole strip. Without an element the picture loads at once.
 */
export function useStrip(url: string | undefined, near?: RefObject<Element | null>): number | null {
  const [cell, setCell] = useState<number | null>(() => (url ? (cells.get(url) ?? null) : null));
  useEffect(() => {
    const known = url ? (cells.get(url) ?? null) : null;
    setCell((prev) => (prev === known ? prev : known));
    if (!url || known !== null) return;
    let img: HTMLImageElement | null = null;
    const load = () => {
      img = new Image();
      img.onload = () => {
        const c = img!.naturalWidth / SPRITE_FRAMES / img!.naturalHeight;
        cells.set(url, c);
        setCell(c);
      };
      img.src = localThumb(url) ?? url;
    };
    const el = near?.current;
    const move = (event: Event) => {
      if ((event as PointerEvent).pointerType !== "mouse") return;
      el?.removeEventListener("pointermove", move);
      load();
    };
    if (el) el.addEventListener("pointermove", move);
    else load();
    return () => {
      el?.removeEventListener("pointermove", move);
      if (img) img.onload = null;
    };
  }, [url, near]);
  return cell;
}

/** Where the pointer is across `el`, 0 to 1. */
export const across = (e: { clientX: number; currentTarget: Element }) => {
  const r = e.currentTarget.getBoundingClientRect();
  return r.width ? Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) : 0;
};

/**
 * One clip. Its picture shows the moment there is one; before that a clip being prepared says so, quietly and moving
 * (never amber: amber is for what needs the person). A failed clip says why; a missing one (its drive unplugged) says so.
 * A mouse across a video's picture shows the clip there, from its strip of frames, with a thin line for how far.
 */
export type Drag = { draggable: boolean; onDragStart: (e: React.DragEvent) => void };

/** How far a sound playing in place has played (quick-play.ts), along its tile's foot. */
export function Heard({ at }: { at: number }) {
  return <div aria-hidden className="absolute bottom-0 left-0 h-0.5 bg-violet-400" style={{ width: `${at * 100}%` }} />;
}

/** `onPlay`: a sound's click plays it in place; a double click opens it. */
export function AssetTile({ asset: a, onOpen, onPlay, drag }: { asset: AssetCard; onOpen: () => void; onPlay?: () => void; drag?: Drag }) {
  const heard = useQuickPlay(a.id, !!onPlay);
  const Icon = heard !== null ? Square : KIND_ICON[a.kind];
  const drop = useDropPreview(a.versionId, !a.thumbUrl);
  const transfer = cardTransferState(a);
  const active = transfer?.kind === "uploading" || transfer?.kind === "preparing";
  const notice = fileLine(a);
  const length = playbackTime(a);
  // the pointer's place across the picture while a mouse is over it (touch never scrubs)
  const [at, setAt] = useState<number | null>(null);
  const strip = a.kind === "video" ? a.spriteUrl : undefined;
  const picture = useRef<HTMLDivElement>(null);
  const cell = useStrip(strip, picture);
  const scrub = strip
    ? {
        onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => e.pointerType === "mouse" && setAt(across(e)),
        onPointerLeave: () => setAt(null),
      }
    : {};
  return (
    <button
      type="button"
      onClick={onPlay ?? onOpen}
      onDoubleClick={onPlay && (() => (stopQuickPlay(), onOpen()))}
      aria-pressed={onPlay ? heard !== null : undefined}
      data-state={a.state}
      {...drag}
      className="group flex w-full min-w-0 flex-col gap-1.5 text-left"
    >
      <div
        ref={picture}
        {...scrub}
        className={cn("relative aspect-video w-full overflow-hidden rounded-lg bg-zinc-900 ring-1 transition", transferRingClass(a, transfer, true))}
      >
        {a.thumbUrl ? (
          <ThumbImg
            src={a.thumbUrl}
            dim={a.state === "missing"}
            className={cn("h-full w-full object-cover", transferImgClass(transfer, true))}
          />
        ) : drop?.thumb ? (
          <img
            src={drop.thumb}
            alt=""
            draggable={false}
            className={cn("h-full w-full object-cover", "transition-[opacity,filter] duration-300", transferImgClass(transfer, false))}
          />
        ) : (
          <div className={cn("flex h-full w-full flex-col items-center justify-center gap-1.5 text-zinc-600", active && "motion-safe:animate-pulse")}>
            <Icon className="h-7 w-7" />
            {noPictureYet(a) && <NoPictureChip />}
          </div>
        )}
        {/* the picture stays until the strip is here */}
        {strip && cell && at !== null && (
          <>
            <div aria-hidden data-scrub className="absolute inset-0" style={frameStyle(strip, frameAt(at), cell, 16 / 9)} />
            <div aria-hidden className="absolute bottom-0 left-0 h-0.5 bg-white/90" style={{ width: `${at * 100}%` }} />
          </>
        )}
        {heard !== null && <Heard at={heard} />}
        {isHere(a) && <HereMark className="absolute bottom-1.5 left-1.5 rounded bg-black/70 p-1 text-white" />}
        {length && (
          <span className="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[11px] text-white">
            {length}
          </span>
        )}
        {notice ? (
          // on the picture's own dark label in both themes: white words, the colour in the dot (red failed, amber needs the person)
          <span className="absolute left-1.5 top-1.5 flex max-w-[calc(100%-0.75rem)] items-center gap-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[11px] text-white">
            <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", a.state === "failed" ? "bg-red-500" : "bg-amber-500")} />
            {/* a failed clip whose step is known says which one under its name (ClipStage) */}
            <span className="truncate">{notice}</span>
          </span>
        ) : (
          transfer && <CardStateOverlay transfer={transfer} />
        )}
      </div>
      <span className="truncate text-sm font-medium">{a.title}</span>
      {/* the step running on this clip now, or what failed; skipped when the picture frame already carries the transfer chip */}
      {(a.state === "failed" || ((!transfer || !!notice) && a.thumbUrl)) && <ClipStage card={a} />}
      {libraryBadges(a).map((b) => (
        <span key={b.label} className="w-fit rounded bg-zinc-500/20 px-1 py-px text-[10px] font-medium text-zinc-400">
          {b.label}
        </span>
      ))}
      {a.description && (
        <span className="line-clamp-2 text-xs text-zinc-500">
          {a.description.text}
        </span>
      )}
    </button>
  );
}

/**
 * The list view's columns, one grid for the header and every row: Name · Date filmed · Date added · Length · Size · Kind
 * · Roll. They come in as the list's own width allows (the cliplist container, tailwind.config.js cl1…cl5), right to left,
 * with Length always shown (it was on every row before the columns); Name takes the rest and truncates.
 */
export const LIST_COLS =
  "grid items-center gap-x-3 grid-cols-[minmax(0,1fr)_3.5rem] cl1:grid-cols-[minmax(0,1fr)_6.5rem_3.5rem] cl2:grid-cols-[minmax(0,1fr)_6.5rem_6.5rem_3.5rem] cl3:grid-cols-[minmax(0,1fr)_6.5rem_6.5rem_3.5rem_4.5rem] cl4:grid-cols-[minmax(0,1fr)_6.5rem_6.5rem_3.5rem_4.5rem_4.5rem] cl5:grid-cols-[minmax(0,1fr)_6.5rem_6.5rem_3.5rem_4.5rem_4.5rem_3.5rem]";
/** Each column's cell, shown from its width on (in the order of LIST_COLS). */
export const COL = { filmed: "hidden cl1:block", added: "hidden cl2:block", length: "", size: "hidden cl3:block", kind: "hidden cl4:block", roll: "hidden cl5:block" } as const;
/** The list's container: the columns follow its width, not the window's (beside a chat it is half the window). */
export const LIST_CONTAINER: CSSProperties = { containerType: "inline-size", containerName: "cliplist" };

export const KIND_WORD: Record<AssetKind, string> = { video: "Video", image: "Photo", audio: "Audio", doc: "Document" };
const day = (ms?: number) => (ms ? new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "");
const sizeWord = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

/** One clip in the list view: its picture, name and the step running on it, then the columns (LIST_COLS). */
export function AssetRow({ asset: a, onOpen, drag }: { asset: AssetCard; onOpen: () => void; drag?: Drag }) {
  const Icon = KIND_ICON[a.kind];
  const drop = useDropPreview(a.versionId, !a.thumbUrl);
  const transfer = cardTransferState(a);
  const active = transfer?.kind === "uploading" || transfer?.kind === "preparing";
  const cell = "truncate text-xs text-zinc-500";
  return (
    <button
      type="button"
      onClick={onOpen}
      data-state={a.state}
      {...drag}
      className={cn(LIST_COLS, "w-full rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-left transition-colors hover:border-violet-500/50")}
    >
      <span className="flex min-w-0 items-center gap-3">
        <span
          className={cn(
            "relative flex h-10 w-16 shrink-0 items-center justify-center overflow-hidden rounded bg-zinc-950 text-zinc-600",
            active && "ring-1 ring-violet-500/70",
          )}
        >
          {a.thumbUrl ? (
            <ThumbImg src={a.thumbUrl} dim={a.state === "missing"} className={cn("h-full w-full object-cover", transferImgClass(transfer, true))} />
          ) : drop?.thumb ? (
            <img src={drop.thumb} alt="" draggable={false} className={cn("h-full w-full object-cover", transferImgClass(transfer, false))} />
          ) : (
            <Icon className="h-4 w-4" />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm">{a.title}</span>
        {isHere(a) && <HereMark className="shrink-0 text-zinc-500" />}
        {fileLine(a) && a.state !== "failed" ? (
          <span className="flex shrink-0 items-center gap-1.5 text-xs text-zinc-500">
            <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-amber-500" />
            {fileLine(a)}
          </span>
        ) : (
          <ClipStage card={a} className="shrink-0" />
        )}
      </span>
      {/* Date filmed: the filming date in the file, else its modified time; with neither the clip sorts by when it was added, and the cell stays empty */}
      <span className={cn(cell, COL.filmed)}>{day(a.capturedAt)}</span>
      <span className={cn(cell, COL.added)}>{day(a.addedAt)}</span>
      <span className="text-right font-mono text-[11px] text-zinc-500">{playbackTime(a)}</span>
      <span className={cn(cell, "text-right", COL.size)}>{a.bytes ? sizeWord(a.bytes) : ""}</span>
      <span className={cn(cell, COL.kind)}>{KIND_WORD[a.kind]}</span>
      <span className={cn(cell, COL.roll)}>{a.roll ? `${a.roll.toUpperCase()}-roll` : ""}</span>
    </button>
  );
}

/** Columns for the photos, as the cards grid has them (FolderGrid "small"). */
const COLUMNS = [["(min-width: 1024px)", 4], ["(min-width: 640px)", 3]] as const;
const columnCount = () => COLUMNS.find(([q]) => matchMedia(q).matches)?.[1] ?? 2;
const onColumns = (change: () => void) => {
  const all = COLUMNS.map(([q]) => matchMedia(q));
  for (const m of all) m.addEventListener("change", change);
  return () => all.forEach((m) => m.removeEventListener("change", change));
};

/**
 * Items into `cols` columns, each to the shortest so far (`tall`: an item's height for a column's width). A page that
 * comes in after places only its own items: what is shown never moves to another column.
 */
export function intoColumns<T>(items: readonly T[], cols: number, tall: (t: T) => number, heights?: number[]): T[][] {
  const out = Array.from({ length: cols }, () => [] as T[]);
  const height = heights ?? Array.from({ length: cols }, () => 0);
  if (heights) {
    height.length = cols;
    height.fill(0);
  }
  for (const it of items) {
    const i = height.indexOf(Math.min(...height));
    out[i]!.push(it);
    height[i]! += tall(it);
  }
  return out;
}

/** Columns of at least `size` px across `width` (gap 12), never fewer than two: as `cardColumns` lays out the grid. */
export const masonryColumns = (width: number, size: number) => Math.max(2, Math.floor((width + 12) / (size + 12)));

const FALLBACK_PHOTO_SHAPES: readonly [number, number][] = [[3, 4], [4, 3], [4, 5], [1, 1], [3, 4], [3, 2]];

/** Continues shortest-column masonry placement from `heights` with placeholder aspect ratios sampled from the tail of `assets`. */
export function masonryTail(assets: readonly AssetCard[], heights: readonly number[], spacing: number): string[][] {
  const cols = heights.length;
  const height = [...heights];
  const sample = assets.slice(-Math.max(cols, 12)).filter((a) => a.width && a.height);
  const out = Array.from({ length: cols }, () => [] as string[]);
  const count = Math.min(48, Math.max(cols * 2, 12));
  for (let k = 0; k < count; k++) {
    const ref = sample.length ? sample[k % sample.length]! : null;
    const [w, h] = ref ? [ref.width!, ref.height!] : FALLBACK_PHOTO_SHAPES[k % FALLBACK_PHOTO_SHAPES.length]!;
    const i = height.indexOf(Math.min(...height));
    out[i]!.push(`${w} / ${h}`);
    height[i]! += h / w + spacing;
  }
  return out;
}

const PhotoCell = memo(function PhotoCell({
  asset: a,
  index,
  picked,
  tile,
}: {
  asset: AssetCard;
  index: number;
  picked: boolean;
  tile: (a: AssetCard, picked?: boolean) => ReactNode;
}) {
  return (
    <Near index={index} fixed size={{ aspectRatio: `${a.width || 4} / ${a.height || 3}` }}>
      {() => tile(a, picked)}
    </Near>
  );
});

/** Photos in their own proportions, in columns: the cards view when only images are shown (LibraryPage.tsx).
 *  `size`: the card size slider's column width (views.tsx); none, the screen width's own count. */
export const PhotoMasonry = memo(function PhotoMasonry({ assets, tile, size, more, picked }: {
  assets: readonly AssetCard[];
  tile: (a: AssetCard, picked?: boolean) => ReactNode;
  size?: number | null;
  more?: boolean;
  picked?: ReadonlySet<string>;
}) {
  const byScreen = useSyncExternalStore(onColumns, columnCount, () => 2);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  const sized = !!size; // the slider moving changes the count, not the width: no new watcher per step
  // measured before the first paint, so the photos never draw in the window's count and then jump to the slider's
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !sized) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [sized]);
  const cols = size && width ? masonryColumns(width, size) : byScreen;
  // The gallery has no caption below the photo. Count the actual gap when choosing the
  // shortest column, but keep the placeholder exactly the same shape as the picture.
  const colWidth = size && width ? (width + 12) / cols - 12 : null;
  const spacing = colWidth !== null ? 12 / Math.max(1, colWidth) : 0;
  const compact = (colWidth !== null && colWidth <= 130) || (!!size && size <= 130);
  const ready = !(sized && width === null);
  const { columns, tail } = useMemo(() => {
    if (!ready) return { columns: [] as AssetCard[][], tail: null as string[][] | null };
    const tall = (a: AssetCard) => (a.height || 3) / (a.width || 4) + spacing;
    const heights: number[] = [];
    const colsOut = intoColumns(assets, cols, tall, heights);
    return { columns: colsOut, tail: more ? masonryTail(assets, heights, spacing) : null };
  }, [ready, assets, cols, spacing, more]);
  return (
    <div ref={box} className={cn("flex items-start gap-3", compact && "gallery-compact")}>
      {columns.map((c, i) => (
        <div key={i} className="flex min-w-0 flex-1 flex-col gap-3">
          {c.map((a, row) => (
            <PhotoCell key={a.id} asset={a} index={row * cols + i} picked={picked?.has(a.id) ?? false} tile={tile} />
          ))}
          {tail?.[i]?.map((aspectRatio, k) => (
            <div
              key={`more-${k}`}
              aria-hidden
              data-gallery-placeholder
              className={cn("w-full rounded-md", thumbShimmer)}
              style={{ aspectRatio, "--i": (i + k * 2) % 16 } as CSSProperties}
            />
          ))}
        </div>
      ))}
    </div>
  );
});
