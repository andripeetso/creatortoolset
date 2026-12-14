import { memo, useCallback, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Square } from "lucide-react";
import { failedWords, LIBRARY_WORDS, type AssetCard } from "@contracts/library";
import { useDropPreview } from "@/lib/drop-thumbs";
import { cn } from "@/lib/utils";
import { ThumbImg, thumbShimmer } from "@/components/ThumbImg";
import { Near } from "./Near";
import { cardColumns } from "./views";
import { stopQuickPlay, useQuickPlay } from "./quick-play";
import { across, CardStateOverlay, Heard, cardTransferState, frameAt, frameStyle, KIND_ICON, NoPictureChip, noPictureYet, PhotoMasonry, transferImgClass, transferRingClass, useStrip, type Drag } from "./ClipCards";
import { playbackTime } from "./clip";

/**
 * The Gallery view's clips (LibraryPage.tsx draws the folders' cards above them): big and edge to edge across the open tab. Tall clips stand in one
 * column, wide ones take two at the same height; the length and the tags sit on the picture, the name shows on it under
 * the pointer (no hover text of its own: it would cover the frames), and a mouse across a video scrubs it. Only photos: in their own proportions, in columns.
 */

/** Wider than tall (a little square-ish stays tall): two columns at the same height. */
export const wideShape = (aspect: number) => aspect > 1.1;
const wide = (a: AssetCard, aspect?: number) =>
  a.width && a.height ? wideShape(a.width / a.height) : aspect !== undefined ? wideShape(aspect) : false;

const GalleryCell = memo(function GalleryCell({ asset: a, index, picked, tile }: {
  asset: AssetCard;
  index: number;
  picked: boolean;
  tile: (a: AssetCard, ownShape: boolean, picked?: boolean) => ReactNode;
}) {
  const drop = useDropPreview(a.versionId, !(a.width && a.height));
  const isWide = wide(a, drop?.aspect);
  return (
    // the tile's own shape (GalleryTile): a place not drawn yet is exactly as big as the tile it stands for
    <Near fixed index={index} className={cn("min-w-0", isWide && "col-span-2")} size={{ aspectRatio: isWide ? "3 / 2" : "3 / 4" }}>
      {() => tile(a, false, picked)}
    </Near>
  );
});

const galleryColumns = (size?: number | null) => {
  const trackPx = size ? Math.round(size * 0.45) : null;
  return {
    className: cn(
      "grid grid-flow-row-dense gap-2",
      !size && "grid-cols-2 sm:grid-cols-[repeat(auto-fill,minmax(170px,1fr))]",
      trackPx !== null && trackPx <= 130 && "gallery-compact",
      trackPx !== null && trackPx * 2 <= 130 && "gallery-compact-wide",
    ),
    style: trackPx ? cardColumns(trackPx) : undefined,
  };
};

/** Fill the open gallery at the chosen density until the listing gives each tile its own shape. */
export function GalleryFrame({ size }: { size?: number | null }) {
  const columns = galleryColumns(size);
  return (
    <div aria-hidden className={cn(columns.className, "max-h-dvh overflow-hidden")} style={columns.style}>
      {Array.from({ length: 64 }, (_, i) => {
        const isWide = i % 7 === 2 || i % 7 === 5;
        return (
          <div
            key={i}
            data-gallery-placeholder
            className={cn("rounded-md", isWide ? "col-span-2 aspect-[3/2]" : "aspect-[3/4]", thumbShimmer)}
            style={{ "--i": i % 16 } as CSSProperties}
          />
        );
      })}
    </div>
  );
}

/** Tail placeholders rendered directly inside the gallery grid so they fill the last partial row and match the mosaic's proportions. */
function GalleryTail({ assets, allWide }: { assets: readonly AssetCard[]; allWide: boolean }) {
  const sample = assets.slice(-24);
  const count = allWide ? 16 : 32;
  return (
    <>
      {Array.from({ length: count }, (_, i) => {
        const isWide = allWide || (sample.length > 0 && wide(sample[i % sample.length]!));
        return (
          <div
            key={`more-${i}`}
            aria-hidden
            data-gallery-placeholder
            className={cn("min-w-0 rounded-md", isWide ? "col-span-2 aspect-[3/2]" : "aspect-[3/4]", thumbShimmer)}
            style={{ "--i": i % 16 } as CSSProperties}
          />
        );
      })}
    </>
  );
}

/** `size`: the folders view's card size (views.tsx); a tall clip here is about half a card. */
/** `lead`: files going in, sized like the clips (./ImportProgress.tsx). */
export const GalleryGrid = memo(function GalleryGrid({ assets, size, tile, lead, more, picked }: {
  assets: readonly AssetCard[];
  size?: number | null;
  tile: (a: AssetCard, ownShape: boolean, picked?: boolean) => ReactNode;
  lead?: ReactNode;
  more?: boolean;
  picked?: ReadonlySet<string>;
}) {
  const photos = assets.length > 0 && assets.every((a) => a.kind === "image");
  const allWide = !lead && !photos && assets.length > 0 && assets.every((a) => wide(a));
  // Landscape clips span two tracks. Fit whole pairs so a narrow gallery never leaves an empty strip on the right.
  const columns = galleryColumns(size);
  if (allWide) {
    const track = `minmax(min(${size ? Math.round(size * 0.45) : 170}px, calc(50% - 4px)), 1fr)`;
    columns.style = { gridTemplateColumns: `repeat(auto-fill, ${track} ${track})` };
  }
  const photoTile = useCallback((a: AssetCard, isPicked?: boolean) => tile(a, true, isPicked), [tile]);
  return (
    <>
      {(!photos || lead) && (
        <div {...columns}>
          {lead}
          {!photos && assets.map((a, i) => <GalleryCell key={a.id} asset={a} index={i} picked={picked?.has(a.id) ?? false} tile={tile} />)}
          {!photos && more && <GalleryTail assets={assets} allWide={allWide} />}
        </div>
      )}
      {photos && <PhotoMasonry assets={assets} size={size ? Math.round(size * 0.45) : null} more={more} picked={picked} tile={photoTile} />}
    </>
  );
});

/** `onPlay`: a sound's click plays it in place, a double click opens it (AssetTile), and its name always shows (nothing else tells sounds apart). */
export function GalleryTile({ asset: a, onOpen, onPlay, drag, ownShape }: { asset: AssetCard; onOpen: () => void; onPlay?: () => void; drag?: Drag; ownShape: boolean }) {
  const heard = useQuickPlay(a.id, !!onPlay);
  const Icon = heard !== null ? Square : KIND_ICON[a.kind];
  const drop = useDropPreview(a.versionId, !a.thumbUrl || !(a.width && a.height));
  const isWide = wide(a, drop?.aspect);
  const transfer = cardTransferState(a);
  const active = transfer?.kind === "uploading" || transfer?.kind === "preparing";
  const [at, setAt] = useState<number | null>(null);
  const strip = a.kind === "video" ? a.spriteUrl : undefined;
  const self = useRef<HTMLButtonElement>(null);
  const cell = useStrip(strip, self);
  const scrub = strip
    ? {
        onPointerMove: (e: React.PointerEvent<HTMLElement>) => e.pointerType === "mouse" && setAt(across(e)),
        onPointerLeave: () => setAt(null),
      }
    : {};
  const tags = [...a.tags].slice(0, 3);
  const length = playbackTime(a);
  const chipPos = tags.length === 0 ? "top-left" : a.notBlurred ? "bottom-right" : "bottom-left";
  return (
    <button
      type="button"
      onClick={onPlay ?? onOpen}
      onDoubleClick={onPlay && (() => (stopQuickPlay(), onOpen()))}
      aria-pressed={onPlay ? heard !== null : undefined}
      ref={self}
      data-state={a.state}
      {...drag}
      {...scrub}
      style={ownShape ? { aspectRatio: `${a.width || 4} / ${a.height || 3}` } : undefined}
      className={cn(
        "gallery-tile group relative block w-full overflow-clip rounded-md bg-zinc-900 text-left focus-visible:outline-2 focus-visible:outline-violet-400",
        !ownShape && (isWide ? "gallery-wide aspect-[3/2]" : "aspect-[3/4]"),
        transferRingClass(a, transfer),
      )}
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
          className={cn("h-full w-full object-cover transition-[opacity,filter] duration-300", transferImgClass(transfer, false))}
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
          <div aria-hidden data-scrub className="absolute inset-0 bg-zinc-950" style={frameStyle(strip, frameAt(at), cell, ownShape ? (a.width || 4) / (a.height || 3) : isWide ? 3 / 2 : 3 / 4)} />
          <div aria-hidden className="absolute bottom-0 left-0 h-0.5 bg-white/90" style={{ width: `${at * 100}%` }} />
        </>
      )}
      {heard !== null && <Heard at={heard} />}
      {/* on the picture's own dark labels: white words in both themes */}
      {tags.length > 0 && (
        <span className={cn("gallery-tags absolute left-1.5 top-1.5 flex flex-wrap gap-1 overflow-hidden", length ? "right-14" : "right-1.5")}>
          {tags.map((t) => (
            <span key={t} className="max-w-full truncate rounded bg-black/65 px-1.5 py-0.5 text-[10px] font-medium text-white">
              {t}
            </span>
          ))}
        </span>
      )}
      {length && (
        <span className="absolute right-1.5 top-1.5 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[11px] text-white">{length}</span>
      )}
      {transfer && <CardStateOverlay transfer={transfer} position={chipPos} />}
      {a.notBlurred && a.state !== "missing" && a.state !== "failed" && (
        <span className="absolute bottom-1.5 left-1.5 flex items-center gap-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[11px] text-white">
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-amber-500" />
          {a.held ? LIBRARY_WORDS.held : LIBRARY_WORDS.notBlurred}
        </span>
      )}
      {(a.state === "missing" || a.state === "failed" || a.failed?.step === "send") && (
        <span className="absolute bottom-1.5 left-1.5 flex items-center gap-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[11px] text-white">
          <span aria-hidden className={cn("h-1.5 w-1.5 rounded-full", a.state === "failed" ? "bg-red-500" : "bg-amber-500")} />
          {a.state === "failed" || a.failed?.step === "send"
            ? a.failed
              ? failedWords(a.failed.step, a.failed.error)
              : "Could not read the file"
            : "File not found"}
        </span>
      )}
      <span
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/80 to-transparent px-2 pt-5 text-xs font-medium text-white group-hover:opacity-100 group-focus-visible:opacity-100",
          !onPlay && "opacity-0",
          active ? "pb-2.5" : "pb-1.5",
        )}
      >
        {a.title}
      </span>
    </button>
  );
}
