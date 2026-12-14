import { startTransition, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { openingCount } from "@/lib/local-thumbs";
import { cn } from "@/lib/utils";

// The observer supplies the height on exit. Reading layout in every card's render stalls scrolling.
const onChange = new Map<Element, (entry: IntersectionObserverEntry) => void>();
let watcher: IntersectionObserver | null = null;

// Fast-scroll coasting: while flicking past hundreds of tiles at high speed, defer mounting newly entered
// rows until velocity drops or scrolling settles (~80ms). Any row scrolled completely past never mounts or fetches.
const FAST_PX_PER_MS = 3.5;
const SETTLE_MS = 80;
let fast = false;
let lastY = 0;
let lastT = 0;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
const pendingEnter = new Map<Element, () => void>();

function flushPending() {
  if (settleTimer !== null) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  fast = false;
  if (!pendingEnter.size) return;
  const toMount = [...pendingEnter.values()];
  pendingEnter.clear();
  for (const mount of toMount) mount();
}

function onScroll() {
  const now = performance.now();
  const y = window.scrollY;
  const dt = now - lastT;
  if (lastT > 0 && dt > 0 && dt < 250) {
    const speed = Math.abs(y - lastY) / dt;
    if (speed >= FAST_PX_PER_MS) {
      fast = true;
    } else if (fast && speed < FAST_PX_PER_MS * 0.4) {
      flushPending();
    }
  }
  lastY = y;
  lastT = now;
  if (fast) {
    if (settleTimer !== null) clearTimeout(settleTimer);
    settleTimer = setTimeout(flushPending, SETTLE_MS);
  }
}

function startScrollWatch() {
  lastY = typeof window !== "undefined" ? window.scrollY : 0;
  lastT = 0;
  fast = false;
  if (typeof window !== "undefined") window.addEventListener("scroll", onScroll, { passive: true });
}

function stopScrollWatch() {
  if (typeof window !== "undefined") window.removeEventListener("scroll", onScroll);
  if (settleTimer !== null) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  fast = false;
  lastT = 0;
  pendingEnter.clear();
}

function watch(el: Element, change: (entry: IntersectionObserverEntry) => void): () => void {
  if (!watcher) {
    watcher = new IntersectionObserver((seen) => seen.forEach((s) => onChange.get(s.target)?.(s)), {
      rootMargin: `${Math.round(window.innerHeight)}px 0px`,
    });
    startScrollWatch();
  }
  onChange.set(el, change);
  watcher.observe(el);
  return () => {
    onChange.delete(el);
    recent.delete(el);
    pendingEnter.delete(el);
    watcher?.unobserve(el);
    if (!onChange.size) {
      watcher?.disconnect();
      watcher = null;
      stopScrollWatch();
    }
  };
}

// Keep a couple of screens of recently passed tiles mounted so short back-and-forth scrolls stay instant,
// while bounding total mounted DOM and GPU backing stores during long scrolls.
const recent = new Map<Element, () => void>();
export const NEAR_KEEP = 200;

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
  const initial = index < openingCount(!!fixed) || typeof IntersectionObserver === "undefined";
  const [near, setNear] = useState(initial);
  const mountedRef = useRef(initial);
  mountedRef.current = near;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    let seen = false;
    const mount = () => {
      seen = true;
      if (!mountedRef.current) {
        mountedRef.current = true;
        setNear(true);
      }
    };
    return watch(el, (entry) => {
      if (entry.isIntersecting) {
        recent.delete(el);
        if (fast && !mountedRef.current) {
          pendingEnter.set(el, mount);
        } else {
          pendingEnter.delete(el);
          mount();
        }
      } else {
        pendingEnter.delete(el);
        if (seen) {
          own.current = entry.boundingClientRect.height;
          recent.set(el, () => {
            seen = false;
            if (mountedRef.current) {
              mountedRef.current = false;
              startTransition(() => setNear(false));
            }
          });
          if (recent.size > NEAR_KEEP) {
            const [oldest, release] = recent.entries().next().value!;
            recent.delete(oldest);
            release();
          }
        } else if (mountedRef.current) {
          mountedRef.current = false;
          startTransition(() => setNear(false));
        }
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
