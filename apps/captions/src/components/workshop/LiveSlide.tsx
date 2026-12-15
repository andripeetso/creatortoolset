import { memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowRight } from "lucide-react";
import { previewCopy, previewLayout, type LayoutHint, type PreviewCopy } from "@/lib/carousel-preview";
import { contrast, resolveStyle, type MockupStyle, type SlideStyle } from "@/lib/carousel-style";
import type { SlideRole } from "@/lib/carousel-visualize";
import { pictureUrl } from "@/lib/workshop-markdown";
import { MockupBadge } from "./MockupBadge";
import "./live-slide.css";

const fonts: Record<MockupStyle["face"], [string, number]> = {
  sans: ['"Inter ExtraBold", sans-serif', 800],
  heavy: ['"Archivo Black", sans-serif', 400],
  serif: ['"DM Serif Display", Georgia, serif', 400],
  condensed: ['"Anton", sans-serif', 400],
  rounded: ['"Poppins", sans-serif', 700],
  mono: ['ui-monospace, monospace', 700],
  slab: ['"Bevan", serif', 400],
  handwritten: ['"Caveat", cursive', 700],
};

export function styleVars(style: SlideStyle) {
  const { paper, ink, accent, face } = resolveStyle(style);
  const [display, weight] = fonts[face];
  const inkRatio = contrast(accent, ink);
  const paperRatio = contrast(paper, accent);
  const onAccent = Math.max(inkRatio, paperRatio) >= 4.5
    ? inkRatio >= paperRatio ? ink : paper
    : contrast(accent, "#000000") >= 4.5 ? "#000000" : "#ffffff";
  return {
    "--paper": paper, "--ink": ink, "--accent": accent, "--on-accent": onAccent,
    "--on-dark": inkRatio >= 4.5 ? accent : paper,
    "--spot": style === "Punch" ? "#c3a8ff" : accent,
    "--tracking": face === "sans" || face === "heavy" ? "-.045em" : face === "serif" ? "-.025em" : "0",
    "--display": display, "--weight": weight,
  } as CSSProperties;
}

// Measure the typeset result, including line breaks, fallback glyphs and pictures.
// The frame stays still while the writer edits. Only overflowing copy needs a search.
function overflows(el: HTMLElement) {
  if (!el.clientHeight) return false;
  const size = (scale: number) => el.style.setProperty("--fit", String(scale));
  const fits = () => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth;
  el.removeAttribute("data-compact");
  el.style.overflowWrap = "normal";
  size(1);
  if (fits()) return false;
  // Soften the hierarchy before breaking words or shrinking below a readable size.
  let low = 0.6;
  size(low);
  if (!fits()) {
    el.setAttribute("data-compact", "");
    if (el.scrollWidth > el.clientWidth) el.style.overflowWrap = "anywhere";
    if (!fits()) return true;
  }
  let high = 1;
  for (let i = 0; i < 6; i++) {
    const mid = (low + high) / 2;
    size(mid);
    if (fits()) low = mid;
    else high = mid;
  }
  size(low);
  return false;
}

function ParagraphCopy({ area, phrase }: { area: PreviewCopy["words"][number]; phrase: string }) {
  const start = phrase ? area.text.indexOf(phrase) : -1;
  let offset = 0;
  return area.parts.map((part, i) => {
    const a = Math.max(0, start - offset);
    const b = Math.min(part.text.length, start + phrase.length - offset);
    offset += part.text.length;
    const strong = part.kind === "strong" || part.kind === "strongem";
    const italic = part.kind === "em" || part.kind === "strongem";
    return (
      <span key={i} className={italic ? "italic" : part.kind === "link" ? "underline" : undefined}>
        {strong ? <mark>{part.text}</mark> : start >= 0 && b > a
          ? <>{part.text.slice(0, a)}<mark>{part.text.slice(a, b)}</mark>{part.text.slice(b)}</>
          : part.text}
      </span>
    );
  });
}

export const LiveSlide = memo(function LiveSlide({ source, sessionId, role, number, count, theme, hints, width }: {
  source: string;
  sessionId: string;
  role: SlideRole;
  number: number;
  count: number;
  theme: SlideStyle;
  hints?: Map<string, LayoutHint>;
  width?: number;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const copy = useMemo(() => previewCopy(source), [source]);
  const hint = hints?.get(copy.text);
  const { layout, lead, phrase, bookend } = previewLayout(copy, role, hint);
  const single = copy.areas.length === 1;
  const { motif, pages, align } = resolveStyle(theme);
  const dark = pages === "dark" || (pages === "mixed" && (role === "cover" || (role !== "close" && number % 4 === 0)));
  const tone = dark ? "dark" : pages === "mixed" && role === "close" ? "accent" : "paper";
  useLayoutEffect(() => {
    const el = body.current!;
    const refit = () => setOverflow(overflows(el));
    refit();
    const observer = new ResizeObserver(refit);
    observer.observe(el);
    document.fonts?.addEventListener("loadingdone", refit);
    return () => {
      observer.disconnect();
      document.fonts?.removeEventListener("loadingdone", refit);
    };
  }, [copy, role, hint, theme, dark]);
  return (
    <div className="live-slide" data-motif={motif} data-tone={tone} data-align={align}
      style={{ ...styleVars(theme), width }} role="group" aria-label={`Slide ${number} of ${count}`}>
      <div className="live-sheet">
        <div className="live-folio">
          <MockupBadge />
          <span aria-hidden>{String(number).padStart(2, "0")} <span className="opacity-50">/ {String(count).padStart(2, "0")}</span></span>
        </div>
        <div ref={body} className="live-copy" data-layout={layout}>
          {copy.areas.map((area, i) => {
            if (area.kind === "picture") return <img key={i} src={pictureUrl(sessionId, area.id)} alt={area.alt} className={single ? "solo" : ""} />;
            const hero = area === lead && layout !== "steps";
            return (
              <p key={i} className={hero ? "live-headline" : undefined}
                style={hero ? { "--headline": area.text.length > 90 ? "1.32em" : single && (bookend || area.text.length < 48) ? "2.36em" : "1.85em" } as CSSProperties : undefined}>
                <ParagraphCopy area={area} phrase={area === lead ? phrase : ""} />
              </p>
            );
          })}
          {!copy.areas.length && <span className="opacity-50">Slide {number}</span>}
        </div>
        <div className="live-progress">
          {overflow ? <span className="live-overflow">Too much text</span> :
            <div aria-hidden><div style={{ width: `${100 * number / count}%` }} /></div>}
          {number < count ? <ArrowRight aria-hidden size="1.9em" strokeWidth={2.2} /> : null}
        </div>
      </div>
    </div>
  );
});
