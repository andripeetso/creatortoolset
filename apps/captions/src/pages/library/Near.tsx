import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ImageOff } from "lucide-react";
import { localThumb } from "@/lib/local-thumbs";
import { cn } from "@/lib/utils";

/** Mount only nearby clips. Use pixels because percentage root margins are relative to the viewport's width. */
const margin = () => Math.round(window.innerHeight * 1.25);
const onChange = new Map<Element, (near: boolean) => void>();
let watcher: IntersectionObserver | null = null;
function watch(el: Element, set: (near: boolean) => void): () => void {
  watcher ??= new IntersectionObserver((seen) => seen.forEach((s) => onChange.get(s.target)?.(s.isIntersecting)), { rootMargin: `${margin()}px 0px` });
  onChange.set(el, set);
  watcher.observe(el);
  return () => {
    onChange.delete(el);
    watcher?.unobserve(el);
    if (!onChange.size) {
      watcher?.disconnect();
      watcher = null;
    }
  };
}

const typical = new Map<string, number>();
export const thumbFill = "bg-gradient-to-br from-zinc-800 via-zinc-900 to-zinc-800";

/**
 * Gallery cells have a known shape at every width. Leave it in place even when the contents go away.
 * Rows and captioned cards measure their own height and use it again while off screen.
 */
export function Near({ children, className, size, same, fixed }: {
  children: () => ReactNode;
  className?: string;
  size?: CSSProperties;
  same?: string;
  fixed?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const own = useRef<number | undefined>(undefined);
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const r = el.getBoundingClientRect();
    // Start visible pictures before paint. The observer brings in the rest of the buffer.
    if (r.bottom >= 0 && r.top <= window.innerHeight) setNear(true);
    return watch(el, setNear);
  }, []);
  useLayoutEffect(() => {
    if (fixed || !near) return;
    const height = ref.current?.offsetHeight;
    if (height) {
      own.current = height;
      if (same) typical.set(same, height);
    }
  });
  const height = own.current ?? (same ? typical.get(same) : undefined);
  return (
    <div
      ref={ref}
      className={cn(className, !near && "rounded-md bg-zinc-800")}
      style={fixed ? size : near ? undefined : height ? { height } : (size ?? { height: 160 })}
    >
      {near ? children() : null}
    </div>
  );
}

function showComplete(img: HTMLImageElement | null) {
  if (img?.complete && img.naturalWidth) img.dataset.in = "";
}

/** A cached thumbnail paints immediately. Keep a quiet fill until the image is ready, including during
 * the fallback from a failed local read. A replacement version always starts with a fresh image. */
export function ThumbImg({ src, className, style, dim }: { src: string; className?: string; style?: CSSProperties; dim?: boolean }) {
  const [failed, setFailed] = useState<string>();
  const url = localThumb(src);
  return (
    <>
      <img
        key={url}
        src={url}
        alt=""
        decoding="async"
        ref={showComplete}
        onLoad={(e) => { e.currentTarget.dataset.in = ""; }}
        onError={(e) => {
          const img = e.currentTarget;
          if (img.src.startsWith("ctlocal://thumb/")) img.src = src;
          else setFailed(src);
        }}
        style={style}
        className={cn("peer opacity-0", dim ? "data-[in]:opacity-40" : "data-[in]:opacity-100", className)}
      />
      <span aria-hidden className={cn("pointer-events-none absolute inset-0 grid place-items-center peer-data-[in]:hidden", thumbFill)}>
        {failed === src && <ImageOff className="h-5 w-5 text-zinc-500" />}
      </span>
    </>
  );
}
