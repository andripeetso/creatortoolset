import { useEffect, useEffectEvent, useMemo, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, LayoutGrid, RectangleHorizontal, X } from "lucide-react";
import { CtMark } from "@/components/CtMark";
import { backdropClose } from "@/components/ui/dialog";
import { CarouselSlideCard, slideChrome } from "./carousel-cards";
import { MockupBadge } from "./MockupBadge";
import { layoutSourceHash, liveCompose, type CarouselLayoutSet } from "@/lib/carousel-layout";
import { askUsageText } from "@/lib/workshop";
import {
  CAROUSEL_TYPES,
  resolveCarouselType,
  visualizeCarousel,
  type CarouselTypeId,
} from "@/lib/carousel-visualize";

export interface VisualizeBlock {
  key: string;
  id?: string;
  text: string;
}

export type LayoutPass = {
  typeId?: string;
  slide?: number;
  regenerate?: boolean;
  pick?: number;
};

type View = "all" | "swipe";
type PreviewCard = (index: number, width: number) => ReactNode;

const pickOn = "rounded-md border border-violet-500/60 bg-violet-600/20 px-2 py-0.5 text-[11px] text-violet-950 dark:text-violet-100";
const pickOff = "rounded-md border border-border bg-background/70 px-2 py-0.5 text-[11px] text-muted-foreground hover:border-violet-400/50 hover:text-foreground";

export function CarouselVisualizeModal({
  start,
  styleTools,
  previewCard,
  blocks,
  caption,
  typeId,
  locked,
  aiAvailable = true,
  storedLayouts,
  onClose,
  onType,
  onReorder,
  onLayouts,
}: {
  start: "all" | number;
  styleTools: ReactNode;
  previewCard: PreviewCard;
  blocks: VisualizeBlock[];
  caption: string;
  typeId?: string | null;
  locked: boolean;
  aiAvailable?: boolean;
  storedLayouts?: CarouselLayoutSet;
  onClose: () => void;
  onType: (id: CarouselTypeId) => void;
  onReorder: (fromKey: string, toKey: string, extras?: string[]) => void;
  onLayouts?: (opts: LayoutPass) => Promise<void>;
}) {
  const [picked, setPicked] = useState<CarouselTypeId | null>(null);
  const type = resolveCarouselType(picked ?? typeId);
  const hash = useMemo(() => layoutSourceHash(type.id, blocks.map((b) => b.text)), [type.id, blocks]);
  const compose = liveCompose(storedLayouts, hash, blocks.length);
  const model = useMemo(
    () => visualizeCarousel({ typeId: type.id, blocks, caption, compose }),
    [type.id, blocks, caption, compose],
  );
  const [view, setView] = useState<View>(start === "all" ? "all" : "swipe");
  const [planning, setPlanning] = useState(false);
  const slides = planning ? model.slides : model.slides.filter((s) => !s.ghost).map((s, i) => ({ ...s, n: i + 1 }));
  const card: PreviewCard = planning ? (i, width) => <CarouselSlideCard slide={slides[i]!} width={width} /> : previewCard;
  // The image plan can insert placeholder slides before the selected block.
  const [selected, setSelected] = useState(blocks[start === "all" ? 0 : start]?.key);
  const index = Math.max(0, slides.findIndex((s) => s.key === selected));
  const move = useEffectEvent((delta: number) => {
    const next = slides[index + delta];
    if (next) setSelected(next.key);
  });
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [overKey, setOverKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "gen" | "pick">(null);
  const [layoutError, setLayoutError] = useState<string | null>(null);
  const live = !!compose;
  const variants = live ? storedLayouts!.variants : [];

  const run = async (opts: LayoutPass) => {
    if (!onLayouts || busy) return;
    const kind = opts.pick !== undefined && !opts.regenerate && opts.slide == null ? "pick" : "gen";
    setBusy(kind);
    setLayoutError(null);
    try {
      await onLayouts({ ...opts, typeId: type.id });
    } catch (e) {
      setLayoutError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const redoSlide = (blockKey?: string) => {
    const i = blocks.findIndex((b) => b.key === blockKey || b.id === blockKey);
    if (i < 0) return;
    void run({ slide: i + 1 });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement | null)?.closest?.("form")) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
        return;
      }
      if (view !== "swipe") return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.metaKey || e.altKey || e.ctrlKey) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        move(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        move(1);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, view]);

  const canDrag = !locked && blocks.filter((b) => b.text.trim() || b.id).length > 1;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3">
      <div className="absolute inset-0 bg-black/70" onPointerDown={backdropClose(onClose)} />
      <div
        role="dialog"
        aria-labelledby="carousel-visualize-title"
        aria-modal="true"
        className="relative flex max-h-[92vh] w-[min(1080px,96vw)] flex-col overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 flex-wrap items-start gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 id="carousel-visualize-title" className="flex flex-wrap items-center gap-2 text-base font-semibold">
              Visualize carousel <MockupBadge />
            </h2>
            <div className="mt-1 flex flex-wrap gap-1">
              <button type="button" aria-pressed={!planning} className={planning ? pickOff : pickOn} onClick={() => setPlanning(false)}>Live layouts</button>
              <button type="button" aria-pressed={planning} className={planning ? pickOn : pickOff} onClick={() => setPlanning(true)}>Image plan</button>
            </div>
            {planning && <>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {type.summary} · {type.min}–{type.max} slides
            </p>
            <div className="mt-2 flex flex-wrap gap-1">
              {CAROUSEL_TYPES.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    setPicked(t.id);
                    onType(t.id);
                  }}
                  title={t.summary}
                  className={type.id === t.id ? pickOn : pickOff}
                >
                  {t.label}
                </button>
              ))}
            </div>
            {onLayouts ? (
              <div className="mt-2 flex flex-wrap items-center gap-1">
                {storedLayouts?.usage ? <span className="text-[10px] text-muted-foreground">{askUsageText(storedLayouts.usage)}</span> : null}
                {variants.length > 1
                  ? variants.map((_, i) => (
                      <button
                        key={i}
                        type="button"
                        disabled={!!busy}
                        onClick={() => void run({ pick: i })}
                        className={(storedLayouts?.pick ?? 0) === i ? pickOn : pickOff}
                      >
                        {String.fromCharCode(65 + i)}
                      </button>
                    ))
                  : null}
                <button
                  type="button"
                  disabled={!!busy || locked || !aiAvailable || !blocks.length}
                  onClick={() => void run(live ? { regenerate: true } : {})}
                  title={aiAvailable ? (live ? "Pick a new pairing from the same kit" : "Compose text layout and image wells from the kit") : "Needs an AI provider"}
                  className={`${pickOff} inline-flex items-center gap-1 disabled:opacity-40`}
                >
                  <CtMark className="h-3 w-3" />
                  {busy === "gen" ? "Picking…" : live ? "Regenerate" : "Generate layouts"}
                </button>
                {layoutError ? <span className="text-[11px] text-red-500">{layoutError}</span> : null}
              </div>
            ) : null}
            </>}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setView("all")}
              className={`flex items-center gap-1 rounded-md px-2 py-1 text-[11px] ${view === "all" ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
            >
              <LayoutGrid className="h-3 w-3" /> All
            </button>
            <button
              type="button"
              onClick={() => setView("swipe")}
              className={`flex items-center gap-1 rounded-md px-2 py-1 text-[11px] ${view === "swipe" ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
            >
              <RectangleHorizontal className="h-3 w-3" /> Swipe
            </button>
            <button type="button" onClick={onClose} className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground" title="Close">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {!planning && (
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
            {styleTools}
            <span className="ml-auto text-[11px] text-muted-foreground">Shared links show the image plan.</span>
          </div>
        )}
        {planning && model.gaps.length ? (
          <ul className="shrink-0 border-b border-border bg-muted/30 px-4 py-2 text-[12px] text-amber-800 dark:text-amber-200/90">
            {model.gaps.map((g) => (
              <li key={g.id}>{g.text}</li>
            ))}
          </ul>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-zinc-925 px-4 py-5">
          {!slides.length ? <p className="py-12 text-center text-sm text-muted-foreground">No slides</p> :
          view === "all" ? (
            <div className="flex flex-wrap justify-center gap-5">
              {slides.map((s, i) => {
                const draggable = canDrag && !s.ghost && !!s.blockKey;
                return (
                  <div
                    key={s.key}
                    onDragOver={(e) => {
                      if (!dragKey || dragKey === s.blockKey || s.ghost || !s.blockKey) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      setOverKey(s.blockKey);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (!dragKey || !s.blockKey) {
                        setDragKey(null);
                        setOverKey(null);
                        return;
                      }
                      onReorder(dragKey, s.blockKey);
                      setDragKey(null);
                      setOverKey(null);
                    }}
                    className={`flex flex-col items-center gap-1.5 ${overKey === s.blockKey && dragKey && dragKey !== s.blockKey ? "opacity-80 ring-2 ring-violet-400/70" : ""} ${dragKey === s.blockKey ? "opacity-40" : ""}`}
                  >
                    <button
                      type="button"
                      draggable={draggable}
                      aria-label={draggable ? `Reorder ${slideChrome(s)}` : slideChrome(s)}
                      onDragStart={(e) => {
                        if (!s.blockKey) return;
                        setDragKey(s.blockKey);
                        e.dataTransfer.effectAllowed = "move";
                      }}
                      onDragEnd={() => {
                        setDragKey(null);
                        setOverKey(null);
                      }}
                      onClick={() => {
                        setSelected(s.key);
                        setView("swipe");
                      }}
                      className={draggable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"}
                    >
                      {card(i, 196)}
                    </button>
                    <p className="text-[11px] text-muted-foreground">{slideChrome(s)}</p>
                  </div>
                );
              })}
            </div>
          ) : (
            <SwipeView
              slides={slides}
              card={card}
              index={index}
              onIndex={(i) => setSelected(slides[i]?.key)}
              busy={busy === "gen"}
              canRedo={planning && !!onLayouts && aiAvailable && !locked && live}
              onRedo={redoSlide}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function SwipeView({
  slides,
  card,
  index,
  onIndex,
  busy,
  canRedo,
  onRedo,
}: {
  slides: ReturnType<typeof visualizeCarousel>["slides"];
  card: PreviewCard;
  index: number;
  onIndex: (i: number) => void;
  busy: boolean;
  canRedo: boolean;
  onRedo: (blockKey?: string) => void;
}) {
  const slide = slides[index];
  if (!slide) return null;
  const prev = slides[index - 1];
  const next = slides[index + 1];
  return (
    <div className="flex flex-col items-center gap-4">
      <div className="flex w-full items-center justify-center gap-1 md:gap-3">
        <button
          type="button"
          disabled={index <= 0}
          onClick={() => onIndex(index - 1)}
          className="rounded-md p-2 text-zinc-400 hover:bg-zinc-50/5 hover:text-zinc-50 disabled:opacity-20"
          aria-label="Previous slide"
        >
          <ChevronLeft className="h-5 w-5" />
        </button>
        {prev ? (
          <button type="button" onClick={() => onIndex(index - 1)} className="hidden opacity-40 transition hover:opacity-70 md:block" aria-label="Previous slide">
            {card(index - 1, 132)}
          </button>
        ) : (
          <div className="hidden w-[132px] md:block" />
        )}
        <div className="min-w-0">{card(index, 300)}</div>
        {next ? (
          <button type="button" onClick={() => onIndex(index + 1)} className="hidden opacity-40 transition hover:opacity-70 md:block" aria-label="Next slide">
            {card(index + 1, 132)}
          </button>
        ) : (
          <div className="hidden w-[132px] md:block" />
        )}
        <button
          type="button"
          disabled={index >= slides.length - 1}
          onClick={() => onIndex(index + 1)}
          className="rounded-md p-2 text-zinc-400 hover:bg-zinc-50/5 hover:text-zinc-50 disabled:opacity-20"
          aria-label="Next slide"
        >
          <ChevronRight className="h-5 w-5" />
        </button>
      </div>
      <p className="text-[12px] text-zinc-400">
        {slideChrome(slide)} · {index + 1} / {slides.length}
      </p>
      {canRedo && !slide.ghost ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => onRedo(slide.blockKey)}
          className="rounded-md border border-zinc-50/15 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-50/5 disabled:opacity-40"
        >
          {busy ? "Picking…" : "Redo this slide"}
        </button>
      ) : null}
      <div className="flex max-w-full flex-wrap justify-center gap-1.5">
        {slides.map((s, i) => (
          <button
            key={s.key}
            type="button"
            onClick={() => onIndex(i)}
            className={`h-1.5 w-4 rounded-full ${i === index ? "bg-foreground" : "bg-foreground/25 hover:bg-foreground/50"}`}
            aria-label={slideChrome(s)}
          />
        ))}
      </div>
    </div>
  );
}
