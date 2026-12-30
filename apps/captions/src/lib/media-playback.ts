import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { fastLocalUrl } from "./local-files";

/** Try the Mac's range server, then the same file through the app, before the next copy.
 * A broken file or connection affects only the player that encountered it. */
export function playbackUrls(...copies: (string | undefined)[]): string[] {
  return [...new Set(copies.flatMap((url) => url ? [fastLocalUrl(url), url] : []))];
}

/** A change of file starts fresh. A change of reader for the same file keeps the viewer's place. */
export function useMediaPlayback(...copies: (string | undefined)[]) {
  return usePlaybackFor(JSON.stringify(copies), ...copies);
}

/** A refreshed list of copies is not a new clip. Keep an attached reader
 * until it fails, then use the latest list without retrying a broken reader. */
export function usePlaybackFor(key: string, ...copies: (string | undefined)[]) {
  const [choice, setChoice] = useState<{ key: string; pinned?: string; failed: string[] }>();
  if (choice && choice.key !== key) setChoice(undefined);
  const current = choice?.key === key ? choice : undefined;
  const failed = current?.failed ?? [];
  const urls = playbackUrls(current?.pinned, ...copies).filter((url) => !failed.includes(url));
  const src = current?.pinned ?? urls[0];
  const resume = useRef<{ key: string; time: number; playing: boolean; rate: number } | null>(null);
  useEffect(() => () => { resume.current = null; }, [key]);
  function onError(event?: SyntheticEvent<HTMLMediaElement | HTMLImageElement>) {
    if (!src || !urls.some((url) => url !== src)) return false;
    const el = event?.currentTarget;
    if (el instanceof HTMLMediaElement && (el.readyState || el.currentTime || !el.paused)) {
      resume.current = { key, time: el.currentTime, playing: !el.paused, rate: el.playbackRate };
    }
    setChoice({ key, failed: [...failed, src] });
    return true;
  }
  function onLoadedMetadata({ currentTarget: el }: SyntheticEvent<HTMLMediaElement>) {
    if (src && !current?.pinned) setChoice({ key, pinned: src, failed });
    const saved = resume.current;
    resume.current = null;
    if (!saved || saved.key !== key) return false;
    el.currentTime = saved.time;
    el.playbackRate = saved.rate;
    if (saved.playing) void el.play().catch(() => {});
    return true;
  }
  return { src, onError, onLoadedMetadata };
}
