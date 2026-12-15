import { useEffect, useState } from "react";
import { Link } from "react-router";
import { framesReady, type DesignNative } from "@contracts/design";
import { getDesign } from "@/lib/designs";

/** Show saved output beside the script. Reading a preview never starts a render. */
export function SavedSlides({ id }: { id: string }) {
  const [native, setNative] = useState<DesignNative>();
  const [error, setError] = useState(false);
  const [index, setIndex] = useState(0);
  useEffect(() => {
    let live = true;
    void getDesign(id).then((d) => {
      if (live) setNative(d.native);
    }, () => { if (live) setError(true); });
    return () => { live = false; };
  }, [id]);
  if (error) return <Link to={`/design/${id}`} className="p-2 text-xs underline">Open the saved design</Link>;
  const slide = native?.frames[index];
  if (!slide || !native) return null;
  const href = `/design/${id}` + (slide.id === undefined ? "" : `?frame=${slide.id}`);
  const src = `/api/designs/${id}/native/frames/${index}`;
  const revision = `?v=${native.at}`;
  const label = slide.name || `Slide ${index + 1}`;
  return (
    <section aria-label="Saved design" className="flex shrink-0 flex-col items-center gap-2 border-b bg-muted/30 px-3 py-2">
      {framesReady(native) ? slide.video
        ? <video key={src} className="max-h-[32vh] max-w-full rounded-md" src={src + "/video" + revision}
            poster={src + revision} aria-label={label} controls playsInline loop preload="none" />
        : <img className="max-h-[32vh] max-w-full rounded-md" src={src + revision} alt={label} />
        : <span className="text-xs text-muted-foreground">The latest pictures are still being drawn.</span>}
      <div className="flex flex-wrap items-center justify-center gap-3 text-xs">
        <button type="button" disabled={!index} className="disabled:opacity-40" onClick={() => setIndex(index - 1)}>Previous</button>
        <span aria-live="polite">Saved slide {index + 1} of {native.frames.length}</span>
        <button type="button" disabled={index + 1 === native.frames.length} className="disabled:opacity-40" onClick={() => setIndex(index + 1)}>Next</button>
        <Link className="underline" to={href}>Open in Designer</Link>
        {slide.ms && !slide.video ? <span className="text-muted-foreground">Poster · Export this slide to play it here</span> : null}
      </div>
    </section>
  );
}
