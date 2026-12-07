import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { NleClock } from "@/lib/nle/audio";
import { cn } from "@/lib/utils";

/** How far the render may drift from the playhead while playing before seeking (seconds). */
export const RENDERED_PLAY_DRIFT_S = 0.12;
/** How far the render may drift from the playhead while paused before seeking (seconds). */
export const RENDERED_PAUSE_DRIFT_S = 0.02;

/**
 * Guard seeks on the Rendered <video>:
 * - Never seek while `readyState < 1` (HAVE_NOTHING): defer until `loadedmetadata` / `loadeddata` / `canplay`.
 * - Never issue another seek while a seek is already in flight (`seeking === true`).
 * - Ignore tiny drift within threshold (`0.12s` playing, `0.02s` paused) to prevent 60 Hz seek thrash.
 */
export function shouldSeekRendered(params: {
  readyState: number;
  seeking: boolean;
  currentTime: number;
  targetTime: number;
  playing: boolean;
}): boolean {
  if (params.readyState < 1 || params.seeking) return false;
  const threshold = params.playing ? RENDERED_PLAY_DRIFT_S : RENDERED_PAUSE_DRIFT_S;
  return Math.abs(params.currentTime - params.targetTime) > threshold;
}

/**
 * The timeline's render over the Viewer's frame (Rendered): what the server drew, its texts and effects, following the
 * playhead. Silent: the sound stays the timeline's own, played by the editor.
 * May stay mounted with `visible={false}` while still valid (`!renderStale`) so toggling Rendered ↔ Timeline is instant.
 */
export function NleRendered({
  url,
  clock,
  playing,
  rate = 1,
  visible = true,
  onError: onMediaError,
}: {
  url: string;
  clock: NleClock;
  playing: boolean;
  rate?: number;
  visible?: boolean;
  onError?: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const onMediaErrorRef = useRef(onMediaError);
  onMediaErrorRef.current = onMediaError;
  const pendingSeek = useRef(false);
  const [ready, setReady] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [err, setErr] = useState(false);

  // Reset error & readiness cleanly whenever the rendered asset URL changes
  useEffect(() => {
    setErr(false);
    setBuffering(false);
    setReady(false);
    pendingSeek.current = false;
  }, [url]);

  useEffect(() => {
    const v = video.current;
    if (!v) return;

    const forwardPlay = visible && playing && rate > 0;
    if (!visible) {
      if (!v.paused) v.pause();
      pendingSeek.current = false;
      setBuffering(false);
      return;
    }
    if (v.error) {
      setErr(true);
      setBuffering(false);
      if (clock.state === "waiting") clock.ready();
      onMediaErrorRef.current?.();
    } else if (v.readyState >= 2) {
      setReady(true);
      setBuffering(false);
    }

    const clampTarget = (t: number) => {
      const clamped = Math.max(0, t);
      return Number.isFinite(v.duration) && v.duration > 0 ? Math.min(clamped, v.duration) : clamped;
    };

    const wakeAndPlay = () => {
      if (playing && clock.state === "waiting" && !v.seeking && (rate > 0 ? v.readyState >= 3 : v.readyState >= 2)) {
        clock.ready();
      }
      if (forwardPlay && clock.state !== "stopped") {
        const clampedRate = Math.min(16, Math.max(0.0625, rate));
        if (Math.abs(v.playbackRate - clampedRate) > 0.005) v.playbackRate = clampedRate;
        if (v.paused && !v.seeking && v.readyState >= 2 && (v.readyState >= 3 || clock.state !== "waiting")) {
          void v.play().catch(() => {});
        }
      }
    };

    const syncTo = (t: number) => {
      const target = clampTarget(t);
      if (v.readyState < 1 || v.seeking) {
        pendingSeek.current = true;
        return;
      }
      pendingSeek.current = false;
      if (shouldSeekRendered({
        readyState: v.readyState,
        seeking: v.seeking,
        currentTime: v.currentTime,
        targetTime: target,
        playing: forwardPlay,
      })) {
        v.currentTime = target;
      }
      wakeAndPlay();
    };

    const onReady = () => {
      setErr(false);
      if (v.readyState >= 2) {
        setReady(true);
        setBuffering(false);
      }
      syncTo(clock.now());
    };

    const onSeeked = () => {
      if (v.readyState >= 2) {
        setReady(true);
        setBuffering(false);
      }
      if (pendingSeek.current) {
        syncTo(clock.now());
        return;
      }
      wakeAndPlay();
    };

    const onWaiting = () => {
      if (forwardPlay) setBuffering(true);
    };

    const onPlaying = () => {
      setReady(true);
      setBuffering(false);
      setErr(false);
    };

    const onError = () => {
      setErr(true);
      setBuffering(false);
      if (clock.state === "waiting") clock.ready();
      onMediaErrorRef.current?.();
    };

    if (!forwardPlay && !v.paused) v.pause();
    v.addEventListener("loadedmetadata", onReady);
    v.addEventListener("loadeddata", onReady);
    v.addEventListener("canplay", onReady);
    v.addEventListener("seeked", onSeeked);
    v.addEventListener("waiting", onWaiting);
    v.addEventListener("playing", onPlaying);
    v.addEventListener("error", onError);

    syncTo(clock.now());
    const unsub = clock.subscribe(syncTo);
    return () => {
      unsub();
      v.removeEventListener("loadedmetadata", onReady);
      v.removeEventListener("loadeddata", onReady);
      v.removeEventListener("canplay", onReady);
      v.removeEventListener("seeked", onSeeked);
      v.removeEventListener("waiting", onWaiting);
      v.removeEventListener("playing", onPlaying);
      v.removeEventListener("error", onError);
    };
  }, [clock, playing, rate, url, visible]);

  return (
    <div
      aria-hidden={!visible || undefined}
      className={cn(
        "pointer-events-none absolute inset-0 overflow-hidden",
        ready && !err ? "bg-black" : "bg-black/40",
        !visible && "invisible opacity-0",
      )}
    >
      <video
        ref={video}
        src={url}
        muted
        playsInline
        preload={visible ? "auto" : "metadata"}
        aria-label="Rendered"
        className={cn("h-full w-full object-contain transition-opacity duration-150", ready && !err ? "opacity-100" : "opacity-0")}
      />
      {visible && err && (
        <div className="absolute inset-0 flex items-center justify-center bg-zinc-950/90 px-4 text-center text-xs text-zinc-300">
          Render failed to load — switch to Timeline to preview live
        </div>
      )}
      {visible && !err && !ready && (
        <div className="absolute inset-0 flex items-center justify-center gap-2 bg-zinc-950/60 text-xs text-zinc-200">
          <Loader2 className="size-3.5 animate-spin text-zinc-400" />
          <span>Loading render…</span>
        </div>
      )}
      {visible && !err && ready && buffering && (
        <div className="absolute right-2 bottom-2 flex items-center gap-1.5 rounded bg-black/75 px-2 py-1 text-[11px] text-zinc-200">
          <Loader2 className="size-3 animate-spin" />
          <span>Buffering…</span>
        </div>
      )}
    </div>
  );
}

