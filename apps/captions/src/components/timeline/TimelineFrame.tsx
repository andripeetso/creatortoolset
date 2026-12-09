import { useEffect, useState, type HTMLAttributes, type ReactNode, type RefObject } from "react";
import { clock, rulerMarks } from "@/lib/time-axis";
import { cn } from "@/lib/utils";

/** The ruler's marks are drawn for what shows and this much either side, and again when the view has moved this far. */
const AHEAD = 512;
/**
 * The ruler's part of the lane-name column, kept in place while the ruler scrolls under it. It reaches 2 px past the
 * scroller's left edge: a scroller that starts at a fraction of a pixel leaves a sliver there, and what scrolls under
 * showed through it (the lanes' own name cells: TL_HEAD, components/timeline/look.ts).
 */
const RULER_LABEL = "sticky left-0 before:pointer-events-none before:absolute before:inset-y-0 before:right-full before:w-0.5 before:bg-inherit";

/**
 * The frame the app's timelines stand in (Review's, components/EditTimeline.tsx, and the screen recording editor's,
 * components/screen-editor/Timeline.tsx): the scroller, the content as wide as the time axis makes it (lib/time-axis.ts),
 * and the ruler with its marks. A tool puts its lanes, its playhead and whatever else it draws over them inside as
 * children, and keeps its own pointer work: `content` carries the handlers of the whole content, `ruler` those of the
 * ruler.
 *
 * `labelWidth` is a column of lane names inside the content, before 0:00 (the frame keeps the ruler's part of it in
 * place while the content scrolls; `rulerLabel` goes in it); `right` is the room after the end.
 */
export function TimelineFrame({ scroller, inner, seconds, pps, labelWidth = 0, right = 0, rulerHeight, stickyRuler, className, content, ruler, rulerLabel, rulerChildren, noMarks, children }: {
  scroller: RefObject<HTMLDivElement | null>;
  inner: RefObject<HTMLDivElement | null>;
  seconds: number;
  /** px a second takes now (0 = no length yet: the content is as wide as the scroller) */
  pps: number;
  labelWidth?: number;
  right?: number;
  rulerHeight: number;
  /** the ruler stays at the top while the lanes scroll up and down under it (its classes: its background) */
  stickyRuler?: string;
  /** the scroller's own classes (its padding, how it sits in its row) */
  className?: string;
  content?: HTMLAttributes<HTMLDivElement>;
  ruler?: HTMLAttributes<HTMLDivElement>;
  rulerLabel?: ReactNode;
  /** what else stands on the ruler: markers, flags */
  rulerChildren?: ReactNode;
  /** the tool draws its own ruler marks in `rulerChildren` */
  noMarks?: boolean;
  children: ReactNode;
}) {
  // how far the view has moved, in steps of AHEAD: the marks are drawn again only when it changes
  const [moved, setMoved] = useState(0);
  const from = moved * AHEAD - AHEAD - labelWidth;
  const marks = rulerMarks(pps, seconds, from, from + (scroller.current?.clientWidth ?? 2 * AHEAD) + 3 * AHEAD);
  // a plain listener, not onScroll: a zoom says where it scrolled to inside the render that zoomed
  // (lib/use-time-axis.ts), and only a plain listener's marks are drawn before that render is painted
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const on = () => setMoved(Math.floor(el.scrollLeft / AHEAD));
    el.addEventListener("scroll", on, { passive: true });
    return () => el.removeEventListener("scroll", on);
  }, [scroller]);
  return (
    <div ref={scroller} className={cn("relative overflow-x-auto", className)}
      onMouseDown={(e) => e.button === 1 && e.preventDefault()}>
      <div ref={inner} {...content} className={cn("relative", content?.className)}
        style={{ width: seconds > 0 && pps > 0 ? labelWidth + seconds * pps + right : "100%" }}>
        <div className={cn("flex", stickyRuler && "sticky top-0 z-[35]", stickyRuler)} style={{ height: rulerHeight }}>
          {labelWidth > 0 && (
            <div className={cn(RULER_LABEL, "z-40 flex shrink-0 items-center px-1", stickyRuler ? "bg-inherit" : "bg-zinc-950")} style={{ width: labelWidth }}>{rulerLabel}</div>
          )}
          <div {...ruler} className={cn("relative flex-1 overflow-hidden", ruler?.className)}>
            {!noMarks && marks.at.map((t) => (
              <span key={t} className="absolute top-0 h-2 border-l border-zinc-600 pl-0.5 text-[9px] leading-none tabular-nums text-zinc-500"
                style={{ left: t * pps }}>{clock(t, marks.step < 1)}</span>
            ))}
            {rulerChildren}
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}
