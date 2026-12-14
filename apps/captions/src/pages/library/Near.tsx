import { startTransition, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { openingCount } from "@/lib/local-thumbs";
import { cn } from "@/lib/utils";

// The observer supplies the height on exit. Reading layout in every card's render stalls scrolling.
const onChange = new Map<Element, (entry: IntersectionObserverEntry) => void>();
let watcher: IntersectionObserver | null = null;
function watch(el: Element, change: (entry: IntersectionObserverEntry) => void): () => void {
  watcher ??= new IntersectionObserver((seen) => seen.forEach((s) => onChange.get(s.target)?.(s)), {
    rootMargin: `${Math.round(window.innerHeight * 2)}px 0px`,
  });
  onChange.set(el, change);
  watcher.observe(el);
  return () => {
    onChange.delete(el);
    recent.delete(el);
    watcher?.unobserve(el);
    if (!onChange.size) {
      watcher?.disconnect();
      watcher = null;
    }
  };
}

// Keep several screens of recently passed tiles mounted so scrolling up and down never flashes
// unloaded placeholders. A long scroll still releases the oldest ones to bound memory.
const recent = new Map<Element, () => void>();
export const NEAR_KEEP = 600;

/** Start the leading cards on the first render. The shared observer handles the rest, including a
 * restored scroll position. Fixed gallery slots always keep their shape. */
export function Near({ children, className, size, same, fixed, index }: {
  children: () => ReactNode;
  className?: string;
  size?: CSSProperties;
  same?: "row" | "tile";
  fixed?: boolean;
  index: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const own = useRef<number | undefined>(undefined);
  const [near, setNear] = useState(() => index < openingCount(!!fixed) || typeof IntersectionObserver === "undefined");
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    let seen = false;
    return watch(el, (entry) => {
      if (entry.isIntersecting) {
        seen = true;
        recent.delete(el);
        setNear(true);
      } else if (seen) {
        own.current = entry.boundingClientRect.height;
        recent.set(el, () => startTransition(() => setNear(false)));
        if (recent.size > NEAR_KEEP) {
          const [oldest, release] = recent.entries().next().value!;
          recent.delete(oldest);
          release();
        }
      } else {
        startTransition(() => setNear(false));
      }
    });
  }, []);
  const height = own.current || (same === "row" ? 58 : undefined);
  const tile = !near && same === "tile" && !height;
  const baseStyle = fixed ? size : near ? undefined : height ? { height } : size;
  const style: CSSProperties | undefined = fixed ? { ...baseStyle, contain: "layout style" } : baseStyle;
  return (
    <div
      ref={ref}
      className={cn(className, !near && !tile && "rounded-md bg-zinc-800/70")}
      style={style}
    >
      {near ? children() : tile ? (
        <div aria-hidden className="flex flex-col gap-1.5">
          <div className="aspect-video rounded-lg bg-zinc-800/70" />
          <div className="h-5 w-2/3 rounded bg-zinc-800/50" />
        </div>
      ) : null}
    </div>
  );
}
