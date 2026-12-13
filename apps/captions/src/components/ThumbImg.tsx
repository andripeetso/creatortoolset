import { useState, type CSSProperties } from "react";
import { Image as ImageIcon, ImageOff } from "lucide-react";
import { localThumb } from "@/lib/local-thumbs";
import { cn } from "@/lib/utils";

export const thumbFill = "bg-gradient-to-br from-zinc-800 via-zinc-900 to-zinc-800";

function showComplete(img: HTMLImageElement | null) {
  if (img?.complete && img.naturalWidth) img.dataset.in = "";
}

/** A cached thumbnail paints immediately. Keep a quiet fill until the image is ready, including during
 * the fallback from a failed local read. A replacement version always starts with a fresh image. */
export function ThumbImg({ src, className, style, dim, lazy }: { src: string; className?: string; style?: CSSProperties; dim?: boolean; lazy?: boolean }) {
  const [failed, setFailed] = useState<string>();
  const url = localThumb(src);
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
      <span aria-hidden className={cn("pointer-events-none absolute inset-0 grid place-items-center peer-data-[in]:hidden", thumbFill)}>
        {failed === src ? <ImageOff className="h-5 w-5 text-zinc-500" /> : <ImageIcon className="h-5 w-5 text-zinc-600" />}
      </span>
    </>
  );
}
