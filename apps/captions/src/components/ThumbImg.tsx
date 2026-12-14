import { useState, type CSSProperties } from "react";
import { ImageOff } from "lucide-react";
import { localThumb } from "@/lib/local-thumbs";
import { cn } from "@/lib/utils";

export const thumbFill = "thumb-fill";
export const thumbShimmer = "thumb-fill thumb-shimmer";

function showComplete(img: HTMLImageElement | null) {
  if (img?.complete && img.naturalWidth) img.dataset.in = "";
}

/** A cached thumbnail paints immediately. Keep a static placeholder fill (zero animated GPU layers) until the image
 * is ready, including during the fallback from a failed local read. A replacement version starts with a fresh image. */
export function ThumbImg({ src, className, style, dim, lazy }: { src: string; className?: string; style?: CSSProperties; dim?: boolean; lazy?: boolean }) {
  const [failed, setFailed] = useState<string>();
  const url = localThumb(src);
  const broken = failed === src;
  return (
    <>
      <img
        key={url}
        src={url}
        alt=""
        loading={lazy ? "lazy" : "eager"}
        decoding="async"
        draggable={false}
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
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-0 grid place-items-center peer-data-[in]:hidden",
          broken ? "bg-zinc-900" : thumbFill,
        )}
      >
        {broken && <ImageOff className="h-5 w-5 text-zinc-500" />}
      </span>
    </>
  );
}
