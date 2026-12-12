import { useEffect, useRef, useState } from "react";
import { framesReady, type Design } from "@contracts/design";
import { drawingUrl, drawPage, fontsOfText, measureWords, sourceOf, type Loaded } from "@/lib/design/draw";
import { forgetWords, layoutLayers } from "@/lib/design/layout";
import { frameOf } from "@/lib/design/hands";
import { paintPictures } from "@/lib/design/paint";
import { everyLayer } from "@/lib/design/tree";
import { useOwnFonts } from "@/lib/design/own-fonts";
import { getDesign, pictureUrl } from "@/lib/designs";

/** The first frame (pictures lying loose beside the frames are not a design's face), else whatever there is. */
const coverOf = (d: Design | null) => d?.pages.find((p) => !p.loose) ?? d?.pages[0];

/**
 * A design's first frame, small and in its own shape, drawn by the same function as the designer's canvas. `stamp` is
 * the design's last change: a new one reads and draws it again. `width` and `height` hold the card's shape until the
 * design is read. `tile`: the shape (width over height) of the box it sits in, when every card's box is the same: the
 * frame is fitted inside that box in its own shape, with a hairline round it (a white frame on a light page still has
 * an edge); a canvas with no frame yet shows nothing.
 * ponytail: each card reads its whole design; a saved picture of the first frame when lists get long.
 */
/**
 * A font fetched once for every card: when it arrives the words measured without it are forgotten, once (layout.ts),
 * and each card waiting on it draws again.
 */
const fontLoads = new Map<string, Promise<void>>();
export const fontLoad = (f: string): Promise<void> => {
  let p = fontLoads.get(f);
  // a fetch that failed is forgotten, so the next card asks again (a blip leaves no fallback widths until reload)
  if (!p)
    fontLoads.set(
      f,
      (p = document.fonts.load(f).then(
        () => forgetWords(),
        (e) => {
          fontLoads.delete(f);
          throw e;
        },
      )),
    );
  return p;
};

export function DesignThumb({ id, stamp, width, height, tile }: { id: string; stamp: number; width: number; height: number; tile?: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // nothing is drawn again once the card is gone
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  const [design, setDesign] = useState<Design | null>(null);
  const [drawn, setDrawn] = useState(0);
  const [loaded] = useState<Loaded>(() => new Map());
  // the person's own fonts: a text set in one is drawn in it once the window knows them
  const fonts = useOwnFonts();

  useEffect(() => {
    let gone = false;
    getDesign(id).then((d) => !gone && setDesign(d), () => {});
    return () => void (gone = true);
  }, [id, stamp]);

  useEffect(() => {
    const page = coverOf(design);
    if (!design || !page) return;
    const again = () => void (alive.current && setDrawn((n) => n + 1));
    for (const l of everyLayer(page.layers)) {
      const src = sourceOf(l);
      if (src && !loaded.has(src)) {
        const img = new Image();
        loaded.set(src, img);
        img.onload = again;
        img.src = l.type === "image" ? pictureUrl(design.id, src) : drawingUrl(src);
      }
      // a font that arrives sets its words at other widths: measured again (layout.ts), once for each that arrives
      if (l.type === "text") for (const f of fontsOfText(l)) if (!document.fonts.check(f)) void fontLoad(f).then(again, () => {});
    }
    for (const src of paintPictures(page)) {
      if (loaded.has(src)) continue;
      const img = new Image();
      loaded.set(src, img);
      img.onload = again;
      img.src = pictureUrl(design.id, src);
    }
  }, [design, loaded, fonts]);

  useEffect(() => {
    const c = canvas.current;
    const page = coverOf(design);
    if (!c || !design || !page) return;
    const f = frameOf(page, 0, design.width, design.height);
    // drawn at twice the card's size at most: sharp on a dense screen, small in memory
    const k = Math.min(1, 640 / f.w);
    c.width = Math.round(f.w * k);
    c.height = Math.round(f.h * k);
    const ctx = c.getContext("2d")!;
    ctx.setTransform(k, 0, 0, k, 0, 0);
    // laid out with the widths of its words here: the server only guessed them for an AI's write (layout.ts)
    drawPage(ctx, { ...page, layers: layoutLayers(page.layers, measureWords) }, f.w, f.h, loaded);
  }, [design, drawn, loaded]);

  // a design the Mac app's Designer keeps: its first frame as the Designer drew it at its last save
  const kept = design?.native?.frames[0];
  if (design?.native && !framesReady(design.native)) return <span className="text-xs text-zinc-500">Preparing preview…</span>;
  if (design?.native && kept?.w) {
    const src = `/api/designs/${design.id}/native/frames/0?v=${design.native.at}`;
    if (tile === undefined) return <img src={src} alt="" aria-hidden loading="lazy" className="block w-full bg-zinc-500/10" style={{ aspectRatio: `${kept.w} / ${kept.h}` }} />;
    return <img src={src} alt="" aria-hidden loading="lazy" className={`block rounded-[3px] ring-1 ring-zinc-500/25 ${kept.w / kept.h >= tile ? "h-auto w-full" : "h-full w-auto"}`} style={{ aspectRatio: `${kept.w} / ${kept.h}` }} />;
  }
  const cover = coverOf(design);
  const first = design && cover && frameOf(cover, 0, design.width, design.height);
  const w = first ? first.w : width;
  const h = first ? first.h : height;
  if (tile === undefined) return <canvas ref={canvas} aria-hidden className="block w-full bg-zinc-500/10" style={{ aspectRatio: `${w} / ${h}` }} />;
  // wider than its box: as wide as the box; taller: as tall
  return <canvas ref={canvas} aria-hidden className={`block rounded-[3px] ring-1 ring-zinc-500/25 ${w / h >= tile ? "h-auto w-full" : "h-full w-auto"} ${design && !design.pages.length ? "invisible" : ""}`} style={{ aspectRatio: `${w} / ${h}` }} />;
}
