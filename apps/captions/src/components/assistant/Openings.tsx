import { useState } from "react";
import type { AssistantMedia } from "@contracts/assistant";
import { useLibraryPlayback } from "@/lib/here";

/** Auditioning a different opening never sends an answer. The chat's usual chips do that. */
export function Openings({ clips }: { clips: AssistantMedia[] }) {
  const [selected, select] = useState("");
  const clip = clips.find(c => c.id === selected) ?? clips[0]!;
  const { libraryId, versionId, start, end } = clip.opening!;
  const play = useLibraryPlayback(libraryId, versionId, clip.src);
  const [failed, fail] = useState("");
  const rewind = (el: HTMLVideoElement) => {
    if (el.currentTime < start || el.currentTime >= end) el.currentTime = start;
  };
  return (
    <li className="overflow-hidden rounded-xl border bg-muted/30">
      <div className="flex flex-wrap gap-1 p-2" role="group" aria-label="Preview openings">
        {clips.map(c => (
          <button key={c.id} type="button" aria-pressed={clip === c} onClick={() => select(c.id)}
            className="rounded-lg px-2 py-1 text-left text-xs hover:bg-muted aria-pressed:bg-foreground aria-pressed:text-background">
            {c.title} · {c.duration?.toFixed(1)}s
          </button>
        ))}
      </div>
      {failed === clip.id ? <p className="p-3 text-sm">This preview is unavailable. <a className="underline" href={clip.href}>Open the source</a></p> :
        <video key={clip.id} aria-label={clip.title} className="max-h-72 w-full bg-black" controls playsInline preload="metadata"
          src={play.src && `${play.src}#t=${start},${end}`}
          onLoadedMetadata={e => { play.onLoadedMetadata(e); rewind(e.currentTarget); }}
          onPlay={e => rewind(e.currentTarget)}
          onSeeking={e => rewind(e.currentTarget)}
          onTimeUpdate={({ currentTarget: el }) => { if (el.currentTime >= end) { el.pause(); el.currentTime = start; } }}
          onError={e => { if (!play.onError(e)) fail(clip.id); }} />}
    </li>
  );
}
