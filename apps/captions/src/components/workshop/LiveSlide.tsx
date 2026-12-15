import { memo, useLayoutEffect, useMemo, useRef } from "react";
import { ArrowRight } from "lucide-react";
import { previewCopy, previewLayout, type LayoutHint, type PreviewCopy } from "@/lib/carousel-preview";
import type { SlideRole } from "@/lib/carousel-visualize";
import { pictureUrl } from "@/lib/workshop-markdown";
import "./live-slide.css";

export const styles = ["Paper", "Punch", "Serif"] as const;
export type SlideStyle = (typeof styles)[number];

// Measure the typeset result, including line breaks, fallback glyphs and pictures.
// The frame stays still while the writer edits. Only overflowing copy needs a search.
function fit(el: HTMLElement) {
  if (!el.clientHeight) return;
  const size = (scale: number) => el.style.setProperty("--fit", String(scale));
  const fits = () => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth;
  // Try a smaller headline before breaking a word across two lines.
  el.style.overflowWrap = "normal";
  size(1);
  if (fits()) return;
  let low = 0.4;
  let high = 1;
  for (let i = 0; i < 6; i++) {
    const mid = (low + high) / 2;
    size(mid);
    if (fits()) low = mid;
    else high = mid;
  }
  size(low);
  if (el.scrollWidth > el.clientWidth) el.style.overflowWrap = "anywhere";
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
  const copy = useMemo(() => previewCopy(source), [source]);
  const hint = hints?.get(copy.text);
  const { layout, lead, phrase, bookend } = previewLayout(copy, role, hint);
  const single = copy.areas.length === 1;
  const dark = role === "cover" || (role !== "close" && number % 4 === 0);
  useLayoutEffect(() => {
    const el = body.current!;
    const refit = () => fit(el);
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
    <div className="live-slide" data-theme={theme} data-tone={dark ? "dark" : role === "close" ? "accent" : "paper"}
      style={{ width }} role="group" aria-label={`Slide ${number} of ${count}`}>
      <div className="live-sheet">
        <div className="live-folio" aria-hidden>
          <svg viewBox="0 0 32 32" width="1.95em" height="1.95em" fill="none" stroke="currentColor" strokeWidth="4.5">
            {[0, 36, 72, 108, 144].map((r) => <path key={r} transform={`rotate(${r} 16 16)`} d="M16 0v32" />)}
          </svg>
          <span>{String(number).padStart(2, "0")} <span className="opacity-50">/ {String(count).padStart(2, "0")}</span></span>
        </div>
        <div ref={body} className="live-copy" data-layout={layout}>
          {copy.areas.map((area, i) => {
            if (area.kind === "picture") return <img key={i} src={pictureUrl(sessionId, area.id)} alt={area.alt} className={single ? "solo" : ""} />;
            const hero = area === lead && layout !== "steps";
            return (
              <p key={i} className={hero ? "live-headline" : undefined}
                style={hero ? { fontSize: single && (bookend || area.text.length < 48) ? "2.36em" : area.text.length > 90 ? "1.32em" : "1.85em" } : undefined}>
                <ParagraphCopy area={area} phrase={area === lead ? phrase : ""} />
              </p>
            );
          })}
          {!copy.areas.length && <span className="opacity-50">Slide {number}</span>}
        </div>
        <div className="live-progress" aria-hidden>
          <div><div style={{ width: `${100 * number / count}%` }} /></div>
          {number < count ? <ArrowRight size="1.9em" strokeWidth={2.2} /> : null}
        </div>
      </div>
    </div>
  );
});
