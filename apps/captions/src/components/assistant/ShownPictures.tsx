import { useState } from "react";
import { ChevronLeft, ChevronRight, Download, Maximize2 } from "lucide-react";
import { Link } from "react-router";
import type { AssistantMessage } from "@contracts/assistant";
import { ChatPicture } from "@/components/chat/ChatPicture";
import { PictureOverlay } from "./Composer";

type Picture = NonNullable<AssistantMessage["images"]>[number];
const title = (im: Picture) => im.name.replace(/\.(png|jpe?g|webp|gif)$/i, "");
const source = (im: Picture) => `/api/assistant/images/${encodeURIComponent(im.id)}`;
const size = "h-auto max-h-80 w-auto max-w-full object-contain";
const control = "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground";

function download(im: Picture) {
  return <a href={source(im)} download={im.name} className="flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-xs text-foreground hover:bg-muted">
    <Download className="size-3" aria-hidden /> Download
  </a>;
}

// show_picture names the slides, including in replies saved before the viewer existed.
function slideOf(im: Picture) {
  const match = title(im).match(/^(?:Style\s+(\d+)\s*[-–—·:]\s*)?(?:Slide\s+(\d+)\b|(\d+)\s+of\s+\d+\b)/i);
  return { im, style: match?.[1], slide: Number(match?.[2] ?? match?.[3]) };
}

function Carousel({ pictures, design }: { pictures: Picture[]; design?: string }) {
  const slides = pictures.map(slideOf);
  const styles = [...new Set(slides.map((s) => s.style))];
  const grouped = !styles.includes(undefined);
  const [picked, setStyle] = useState(styles[0]);
  const style = styles.includes(picked) ? picked : styles[0];
  const [index, setIndex] = useState(0);
  const [big, setBig] = useState(false);
  const row = grouped ? slides.filter((s) => s.style === style).sort((a, b) => a.slide - b.slide) : slides;
  const at = Math.min(index, row.length - 1);
  const { im, slide, style: current } = row[at]!;
  const src = source(im);
  const target = design && current && `${design}?styles=${current}&slide=${slide}`;
  const move = (by: number) => setIndex((at + by + row.length) % row.length);
  return (
    <figure aria-label="Carousel" className="my-2 w-fit max-w-full space-y-1.5" onKeyDown={(e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      e.stopPropagation();
      move(e.key === "ArrowLeft" ? -1 : 1);
    }}>
      {grouped && (
        <div className="flex flex-wrap items-center gap-1">
          {styles.map((n) => {
            const props = {
              className: "rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted aria-[current=true]:bg-muted aria-[current=true]:text-foreground",
              "aria-current": n === style,
              onClick: () => { setStyle(n); setIndex(0); },
            };
            return design
              ? <Link key={n} to={design + "?styles=" + n} {...props}>Style {n}</Link>
              : <button key={n} type="button" {...props}>Style {n}</button>;
          })}
          {/video preview/i.test(im.name) && <span className="ml-auto text-xs text-muted-foreground">Video preview</span>}
        </div>
      )}
      <div className="flex justify-center">
        {target ? (
          <Link to={target} aria-label={`Show Style ${current}, slide ${slide} in Designer`} title="Show slide in Designer">
            <img src={src} alt={title(im)} loading="lazy" className={size + " rounded-lg border bg-muted"} />
          </Link>
        ) : <ChatPicture key={im.id} src={src} name={im.name} className={size} />}
      </div>
      <figcaption className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
        <button type="button" className={control} disabled={row.length === 1} aria-label="Previous slide" onClick={() => move(-1)}><ChevronLeft className="size-4" /></button>
        <span aria-live="polite" className="tabular-nums">{at + 1} of {row.length}</span>
        <button type="button" className={control} disabled={row.length === 1} aria-label="Next slide" onClick={() => move(1)}><ChevronRight className="size-4" /></button>
        {target && <button type="button" className={control + " ml-auto"} aria-label="Enlarge slide" title="Enlarge slide" onClick={() => setBig(true)}><Maximize2 className="size-3.5" /></button>}
        {download(im)}
      </figcaption>
      {!grouped && <p className="text-xs text-muted-foreground">{title(im)}</p>}
      {big && <PictureOverlay src={src} onClose={() => setBig(false)} />}
    </figure>
  );
}

export function ShownPictures({ images, work }: Pick<AssistantMessage, "images" | "work">) {
  if (!images?.length) return null;
  const designs = work?.filter((w) => /^\/design\/[\w-]+$/.test(w.href));
  const design = designs?.length === 1 ? designs[0]!.href : undefined;
  if (images.length > 1 && (design || images.every((im) => slideOf(im).slide))) {
    return <Carousel key={images[0]!.id} pictures={images} design={design} />;
  }
  return (
    <div className="my-1.5 flex flex-col gap-2.5">
      {images.map((im) => (
        <figure key={im.id} className="w-fit max-w-full">
          <ChatPicture src={source(im)} name={im.name} className={size} />
          <figcaption className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
            <span className="truncate">{title(im)}</span>
            {download(im)}
          </figcaption>
        </figure>
      ))}
    </div>
  );
}
