import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { LayoutGrid, Loader2, X } from "lucide-react";
import { AiPicker } from "@/components/assistant/AiPicker";
import { CtMark } from "@/components/CtMark";
import { previewCopy, type LayoutHint } from "@/lib/carousel-preview";
import { savedStyle, type SlideStyle } from "@/lib/carousel-style";
import { resolveCarouselType, rolesForCarousel } from "@/lib/carousel-visualize";
import { suggestCarouselLayouts, type WorkshopDocument } from "@/lib/workshop";
import { useAuth } from "@/lib/auth";
import type { Selection } from "@contracts/providers";
import { LiveSlide } from "./LiveSlide";
import { MockupBadge } from "./MockupBadge";
import { useMockupStyleTools } from "./MockupStyleTools";
import type { VisualizeBlock } from "./CarouselVisualizeModal";

type Hints = Map<string, LayoutHint>;

// Let one batch finish while the author keeps typing. The results are looked
// up by exact copy, so a late answer cannot style a different draft.
function LayoutSuggestions({ sessionId, docId, blocks, hints, onHints, ai }: {
  ai?: Selection;
  sessionId: string;
  docId: string;
  blocks: VisualizeBlock[];
  hints: Hints;
  onHints: (hints: Hints) => void;
}) {
  const [batch, setBatch] = useState<string[] | null>(null);
  const [failedBatch, setFailedBatch] = useState<string | null>(null);
  const texts = useMemo(() => new Set(blocks.map((b) => previewCopy(b.text).text).filter(Boolean)), [blocks]);
  const pending = JSON.stringify([...texts].filter((text) => !hints.has(text)));
  const failed = failedBatch === pending;
  const accept = useEffectEvent((sent: string[], received: LayoutHint[]) => {
    const next = new Map([...hints].filter(([text]) => texts.has(text)));
    sent.forEach((text, i) => {
      if (texts.has(text)) next.set(text, received[i]!);
    });
    onHints(next);
    setBatch(null);
  });

  useEffect(() => {
    if (batch || failed || pending === "[]") return;
    const timer = window.setTimeout(() => {
      setFailedBatch(null);
      setBatch(JSON.parse(pending));
    }, 900);
    return () => window.clearTimeout(timer);
  }, [pending, batch, failed]);

  useEffect(() => {
    if (!batch) return;
    const controller = new AbortController();
    const { signal } = controller;
    void suggestCarouselLayouts(sessionId, docId, batch, ai, signal).then((result) => {
      if (!signal.aborted) accept(batch, result.hints);
    }).catch(() => {
      if (signal.aborted) return;
      setFailedBatch(JSON.stringify(batch));
      setBatch(null);
    });
    return () => controller.abort();
  }, [batch, sessionId, docId, ai]);

  return (
    <>
      {batch && <Loader2 aria-label="Choosing layouts" className="size-3 animate-spin" />}
      {failed && <span role="status">Could not suggest layouts <button type="button" className="underline" onClick={() => setFailedBatch(null)}>Retry</button></span>}
    </>
  );
}

export function useCarouselPreview(doc: WorkshopDocument, blocks: VisualizeBlock[], active: boolean, canSuggest: boolean) {
  const account = useAuth((s) => s.me?.username);
  const modelKey = `workshop.layoutModel.${account}`;
  const [ai, setAi] = useState<Selection | undefined>(() => {
    try { return JSON.parse(localStorage.getItem(modelKey) ?? "null") ?? undefined; }
    catch { return undefined; }
  });
  const [history, setHistory] = useState<SlideStyle[]>(() => [savedStyle(localStorage.getItem("workshop.slideStyle"))]);
  const [auto, setAuto] = useState(() => localStorage.getItem("workshop.autoLayout") !== "0");
  const [hints, setHints] = useState<Hints>(() => new Map());
  const theme = history.at(-1)!;
  const show = (next: SlideStyle[]) => {
    const style = next.at(-1)!;
    setHistory(next);
    localStorage.setItem("workshop.slideStyle", typeof style === "string" ? style : JSON.stringify(style));
  };
  const styleTools = useMockupStyleTools({
    active, theme, sessionId: doc.sessionId, docId: doc.id, canSuggest, ai,
    apply: (next) => { if (next !== theme) show([...history, next]); },
    undo: history.length > 1 ? () => show(history.slice(0, -1)) : undefined,
  });
  if (!active) return null;
  const roles = rolesForCarousel(resolveCarouselType(doc.carouselType).id, blocks.length);
  return {
    styleTools,
    card: (index: number, width?: number) => {
      const block = blocks[index];
      return block ? (
        <LiveSlide sessionId={doc.sessionId} source={block.text} role={roles[index]!} number={index + 1} count={blocks.length}
          theme={theme} hints={auto ? hints : undefined} width={width} />
      ) : null;
    },
    toolbar: (overview: () => void, inOverview: boolean, close?: () => void) => (
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-4 py-2 text-[11px] text-muted-foreground">
        <MockupBadge />
        {!inOverview && styleTools}
        {canSuggest && <>
          <button type="button" aria-pressed={auto} title="Ask the layout model to refine slides after you pause typing"
            className="flex items-center gap-1 rounded-md px-2 py-1 hover:bg-muted aria-pressed:bg-violet-500/10 aria-pressed:text-violet-700 dark:aria-pressed:text-violet-200"
            onClick={() => { setAuto(!auto); localStorage.setItem("workshop.autoLayout", auto ? "0" : "1"); }}>
            <CtMark className="size-3.5" /> Auto layout
          </button>
          {auto && <>
            <AiPicker forLayouts ai={ai} onChange={(next) => {
              setAi(next ?? undefined);
              if (next) localStorage.setItem(modelKey, JSON.stringify(next));
              else localStorage.removeItem(modelKey);
              setHints(new Map());
            }} />
            <LayoutSuggestions key={JSON.stringify(ai)} sessionId={doc.sessionId} docId={doc.id} blocks={blocks} hints={hints} onHints={setHints} ai={ai} />
          </>}
        </>}
        <button type="button" onClick={overview} className="ml-auto flex items-center gap-1 rounded-md px-2 py-1 hover:bg-muted hover:text-foreground">
          <LayoutGrid className="size-3.5" /> All slides
        </button>
        <button type="button" onClick={close} className="rounded-md p-1 hover:bg-muted hover:text-foreground" aria-label="Close visualization">
          <X className="size-3.5" />
        </button>
      </div>
    ),
  };
}
