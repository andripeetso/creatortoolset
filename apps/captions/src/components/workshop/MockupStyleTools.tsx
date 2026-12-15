import { useEffect, useRef, useState } from "react";
import { Loader2, PencilLine, Shuffle, Undo2 } from "lucide-react";
import { CtMark } from "@/components/CtMark";
import { presetNames, shuffleStyle, type SlideStyle } from "@/lib/carousel-style";
import { describeCarouselStyle } from "@/lib/workshop";
import type { Selection } from "@contracts/providers";
import { styleVars } from "./LiveSlide";

const button = "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50";

// Keep the draft and request with the editor when its controls move between
// the writing toolbar and the overview.
export function useMockupStyleTools({ active, theme, apply, undo, canSuggest, sessionId, docId, ai }: {
  active: boolean;
  theme: SlideStyle;
  apply: (style: SlideStyle) => void;
  undo?: () => void;
  canSuggest: boolean;
  sessionId: string;
  docId: string;
  ai?: Selection;
}) {
  const [open, setOpen] = useState(false);
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    setBusy(false);
    setFailed(false);
    if (!active || !canSuggest) setOpen(false);
    return () => request.current?.abort();
  }, [active, ai, sessionId, docId, canSuggest]);
  if (!active) return null;

  const close = () => {
    request.current?.abort();
    setOpen(false);
    setBusy(false);
    setFailed(false);
  };
  const pick = (style: SlideStyle) => {
    close();
    apply(style);
  };
  const describe = async () => {
    if (!canSuggest || !description.trim() || busy) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFailed(false);
    try {
      const result = await describeCarouselStyle(sessionId, docId, description.trim(), ai, controller.signal);
      if (!controller.signal.aborted) pick(result.style);
    } catch {
      if (!controller.signal.aborted) {
        setFailed(true);
        setBusy(false);
      }
    }
  };

  return (
    <>
      <div className="flex items-center gap-1.5" role="group" aria-label="Slide style">
        {presetNames.map((style) => (
          <button key={style} type="button" title={style} aria-label={style} aria-pressed={theme === style}
            className="live-swatch h-6 w-8 rounded-md ring-1 ring-foreground/10 aria-pressed:ring-2 aria-pressed:ring-violet-500 aria-pressed:ring-offset-1 ring-offset-background"
            style={styleVars(style)} onClick={() => pick(style)}>Aa</button>
        ))}
      </div>
      <div className="flex items-center">
        <button type="button" className={button} title="Shuffle the style of every mockup" onClick={() => pick(shuffleStyle(theme))}>
          <Shuffle className="size-3.5" /> Shuffle
        </button>
        {undo && <button type="button" className={button} aria-label="Undo style" title="Undo style" onClick={() => { close(); undo(); }}>
          <Undo2 className="size-3.5" />
        </button>}
        {canSuggest && <button type="button" className={button} aria-expanded={open} onClick={() => open ? close() : setOpen(true)}>
          <PencilLine className="size-3.5" /> Describe
        </button>}
      </div>
      {open && canSuggest && (
        <form className="order-last flex w-full flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground"
          onSubmit={(e) => { e.preventDefault(); void describe(); }}
          onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } }}>
          <input autoFocus aria-label="Describe the mockup style" value={description} readOnly={busy}
            placeholder="Midnight blue, bold type, lemon yellow highlights"
            className="min-w-32 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus-visible:ring-1 focus-visible:ring-ring"
            onChange={(e) => { setDescription(e.target.value); setFailed(false); }} />
          {failed && <span role="alert">Could not create style</span>}
          <button type="submit" disabled={!description.trim() || busy} title="Send only this description to the layout model"
            className="flex items-center gap-1 rounded-md bg-primary px-2 py-1.5 text-primary-foreground disabled:opacity-50">
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <CtMark className="size-3.5" />}
            {busy ? "Creating style…" : failed ? "Retry" : "Apply style"}
          </button>
          <button type="button" className={button} onClick={close}>Cancel</button>
        </form>
      )}
    </>
  );
}
