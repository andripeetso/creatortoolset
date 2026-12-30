import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { fastLocalUrl } from "./local-files";

/** Try the Mac's range server, then the same file through the app, before the next copy.
 * A broken file or connection affects only the player that encountered it. */
export function playbackUrls(...copies: (string | undefined)[]): string[] {
  return [...new Set(copies.flatMap((url) => url ? [fastLocalUrl(url), url] : []))];
}

/** A change of file starts fresh. A change of reader for the same file keeps the viewer's place. */
export function useMediaPlayback(...copies: (string | undefined)[]) {
  const urls = playbackUrls(...copies);
  const key = JSON.stringify(urls);
  const [failed, setFailed] = useState<{ key: string; index: number }>();
  if (failed && failed.key !== key) setFailed(undefined);
  const index = failed?.key === key ? failed.index : 0;
  const src = urls[index];
  const resume = useRef<{ key: string; time: number; playing: boolean; rate: number } | null>(null);
  useEffect(() => () => { resume.current = null; }, [key]);
  function onError(event?: SyntheticEvent<HTMLMediaElement | HTMLImageElement>) {
    if (!src || !urls[index + 1]) return false;
    const el = event?.currentTarget;
    if (el instanceof HTMLMediaElement && (el.readyState || el.currentTime || !el.paused)) {
      resume.current = { key, time: el.currentTime, playing: !el.paused, rate: el.playbackRate };
    }
    setFailed({ key, index: index + 1 });
    return true;
  }
  function onLoadedMetadata({ currentTarget: el }: SyntheticEvent<HTMLMediaElement>) {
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
