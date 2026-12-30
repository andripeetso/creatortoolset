import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Loader2, MessageSquarePlus, Pause, Play, RotateCcw, Volume2, VolumeX } from "lucide-react";
import type { AssetCard } from "@contracts/library";
import type { SocialVideo } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { releaseVideo } from "@/lib/clip-playback";
import { pickSource, proxySource, useHere } from "@/lib/here";
import { playbackUrls } from "@/lib/media-playback";
import { macPlaces } from "@/lib/thisMac";
import { clock } from "@/lib/time-axis";

type Props = {
  video: SocialVideo;
  cuts: SocialVideo[];
  next?: SocialVideo;
  onCut: (video: SocialVideo) => void;
  onNote: (seconds: number) => void;
  active: boolean;
  canNote?: boolean;
  resumeAt?: number;
  onPosition?: (seconds: number) => void;
  card?: AssetCard;
};
const id = (v: SocialVideo) => JSON.stringify([v.libraryId, v.pieceId, v.itemId, v.versionId]);
type Position = { piece: string; seconds: number; playing: boolean; opening: boolean };

/** Keep the next video's actual element, plus the last cut watched for instant A/B switches. */
export function FinalsReviewPlayer({ video, cuts, next, onCut, ...props }: Props) {
  const picked = useRef<HTMLButtonElement>(null);
  const selected = id(video);
  useEffect(() => {
    picked.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected]);
  const [[last, previous], setRecent] = useState([selected, ""]);
  if (last !== selected) setRecent([selected, last]);
  const [rate, setRate] = useState(1);
  const [muted, setMuted] = useState(false);
  const position = useRef<Position | null>(null);
  const index = cuts.findIndex((cut) => id(cut) === selected);
  const choose = (cut: SocialVideo) => {
    if (!props.active || !cut || id(cut) === selected) return;
    onCut(cut);
  };
  const compare = cuts.find((cut) => id(cut) === previous && id(cut) !== selected);
  // Reordering a mounted video can make the decoder drop its buffered frames.
  const clips = !compare ? [video] : previous < selected ? [compare, video] : [video, compare];
  if (props.active && next && next.pieceId !== video.pieceId) clips.push(next);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
      {clips.map((clip) => (
        <ReviewClip
          key={id(clip)}
          video={clip}
          selected={clip === video}
          warm={clip === next}
          position={position}
          rate={rate}
          setRate={setRate}
          muted={muted}
          setMuted={setMuted}
          step={(delta) => choose(cuts[index + delta])}
          {...props}
        />
      ))}
      {cuts.length > 1 && (
        <div role="group" aria-label="Compare cuts" className="flex shrink-0 gap-1 overflow-x-auto p-0.5">
          {cuts.map((cut, i) => (
            <Button
              ref={index === i ? picked : undefined}
              key={id(cut)}
              type="button"
              size="sm"
              variant={index === i ? "default" : "outline"}
              aria-pressed={index === i}
              className="min-w-24 flex-1"
              title={cut.label + " · ← / →"}
              disabled={!props.active}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(cut)}
            >
              Cut {i + 1} <span className="truncate font-normal opacity-80">{cut.label}</span>
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

type ClipProps = Pick<Props, "video" | "card" | "onNote" | "active" | "resumeAt" | "onPosition" | "canNote"> & {
  selected: boolean;
  warm: boolean;
  position: RefObject<Position | null>;
  rate: number;
  setRate: (n: number) => void;
  muted: boolean;
  setMuted: (m: boolean) => void;
  step: (delta: number) => void;
};

function syncRate(v: HTMLVideoElement, rate: number) {
  // WKWebView can stop advancing if playbackRate changes during a seek.
  if (!v.seeking && v.playbackRate !== rate) v.playbackRate = rate;
}

function ReviewClip({
  video,
  card,
  onNote,
  canNote = true,
  active,
  selected,
  warm,
  position,
  rate,
  setRate,
  muted,
  setMuted,
  step,
  resumeAt,
  onPosition,
}: ClipProps) {
  const { libraryId, versionId, pieceId } = video;
  const [here, again] = useHere(libraryId, [versionId]);
  const check = here?.[versionId];
  const server = "/api/library/media/" + encodeURIComponent(versionId) + "/play";
  const [failed, setFailed] = useState<string[]>([]);
  const waiting = macPlaces() && !here;
  const source = [
    pickSource(check, versionId, false),
    proxySource(check, versionId, false),
    { src: server, badge: card?.proxy?.server ? "Proxy" : "" },
  ].flatMap((s) => playbackUrls(s.src).map((url) => ({ ...s, src: url }))).find((s) => !failed.includes(s.src));
  const src = !waiting ? source?.src : undefined;
  const el = useRef<HTMLVideoElement>(null);
  const [time, setTime] = useState(0);
  const [metadata, setMetadata] = useState<{ src: string; duration: number }>();
  const duration = metadata && metadata.src === src ? metadata.duration : 0;
  const reported = useRef<number>(-1);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(true);
  const opening = useRef(false);
  const pending = useRef<{ time?: number; playing?: boolean; opening?: boolean }>({});
  const frame = useRef(0);
  const live = selected && active;
  const playable = live && !!src && duration > 0;

  function play(v: HTMLVideoElement) {
    void v.play().catch((error) => {
      if (error.name !== "NotAllowedError" || v.muted || !v.isConnected || el.current !== v || v.hidden) return;
      v.muted = true;
      setMuted(true);
      void v.play().catch(() => {});
    });
  }
  const start = useEffectEvent((v: HTMLVideoElement, url: string) => {
    const carry = position.current?.piece === pieceId ? position.current : null;
    const queued = pending.current;
    pending.current = {};
    const seconds = Math.min(queued.time ?? carry?.seconds ?? (resumeAt && resumeAt > 0 && resumeAt < v.duration ? resumeAt : 0), Math.max(0, v.duration - 0.001));
    opening.current = queued.opening ?? carry?.opening ?? false;
    setMetadata({ src: url, duration: v.duration });
    setPlaying(false);
    reported.current = -1;
    setTime(seconds);
    setLoading(v.readyState < 2);
    v.muted = muted;
    if (v.currentTime !== seconds) v.currentTime = seconds;
    syncRate(v, rate);
    if (queued.playing ?? carry?.playing ?? true) play(v);
  });

  useLayoutEffect(() => {
    const v = el.current;
    if (!v || !src) return;
    // Strict Mode can reattach a player after releasing it.
    if (!v.hasAttribute("src")) v.src = src;
    let started = false;
    const ready = () => {
      started = true;
      start(v, src);
    };
    if (live) {
      if (v.readyState >= 1) ready();
      else v.addEventListener("loadedmetadata", ready, { once: true });
    }
    return () => {
      cancelAnimationFrame(frame.current);
      v.removeEventListener("loadedmetadata", ready);
      if (started) {
        position.current = { piece: pieceId, seconds: v.currentTime, playing: !v.paused, opening: opening.current };
        v.pause();
      }
    };
  }, [live, pieceId, position, src]);
  useLayoutEffect(() => {
    const v = el.current;
    return () => {
      if (v) releaseVideo(v);
    };
  }, [src]);
  useEffect(() => {
    if (live && el.current) syncRate(el.current, rate);
  }, [rate, live]);

  function checkOpening(v: HTMLVideoElement) {
    if (!opening.current || v.currentTime < 3) return;
    opening.current = false;
    v.pause();
    v.currentTime = 3;
    setTime(3);
  }
  function watchOpening(v: HTMLVideoElement) {
    cancelAnimationFrame(frame.current);
    if (!opening.current || v.paused) return;
    checkOpening(v);
    if (opening.current) frame.current = requestAnimationFrame(() => watchOpening(v));
  }
  function toggle() {
    if (!live) return;
    const v = el.current;
    if (!v || !playable) {
      pending.current.playing = !(pending.current.playing ?? playing);
      setPlaying(pending.current.playing);
      return;
    }
    opening.current = false;
    if (v.paused) play(v);
    else v.pause();
  }
  function replay() {
    if (!live) return;
    const v = el.current;
    if (!v || !playable) {
      pending.current = { time: 0, playing: true, opening: true };
      setTime(0);
      setPlaying(true);
      return;
    }
    opening.current = true;
    v.currentTime = 0;
    play(v);
    watchOpening(v);
  }
  function note() {
    const v = el.current;
    if (!v || !playable || !canNote) return;
    v.pause();
    onNote(v.currentTime);
  }
  const keydown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.repeat) return;
    if (
      event.target instanceof Element &&
      (event.target.closest('textarea,input,select,[contenteditable],[role="menu"],[role="slider"],[role="combobox"],[role="listbox"]') ||
        (event.key === " " && event.target.closest('button,a,summary,[role="button"]')))
    )
      return;
    switch (event.key.toLowerCase()) {
      case "arrowleft":
        step(-1);
        break;
      case "arrowright":
        step(1);
        break;
      case " ":
        toggle();
        break;
      case "h":
        replay();
        break;
      case "c":
        note();
        break;
      case "1":
        setRate(rate === 0.5 ? 1 : 0.5);
        break;
      case "2":
        setRate(1);
        break;
      case "3":
        setRate(rate === 1.5 ? 2 : 1.5);
        break;
      default:
        return;
    }
    event.preventDefault();
  });
  useEffect(() => {
    if (!live) return;
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [live]);

  const turn = card?.turn ?? 0;
  const side = turn === 90 || turn === 270;
  const badge = source?.badge;
  return (
    <div className={selected ? "flex min-h-0 min-w-0 flex-1 flex-col gap-1.5" : "hidden"}>
      <div className="relative min-h-36 flex-1 overflow-hidden rounded-lg bg-black text-white [container-type:size]">
        {src && (
          <video
            key={src}
            ref={el}
            src={src}
            playsInline
            preload={live || warm ? "auto" : "metadata"}
            hidden={!selected}
            muted={!live || muted}
            aria-label={video.title + " · " + video.label}
            poster={selected && !turn ? card?.thumbUrl : undefined}
            className="absolute left-1/2 top-1/2 cursor-pointer object-contain"
            style={{ width: side ? "100cqh" : "100%", height: side ? "100cqw" : "100%", transform: `translate(-50%, -50%) rotate(${turn}deg)` }}
            onClick={toggle}
            onError={() => {
              setFailed((old) => [...old, src]);
            }}
            onPlaying={(e) => {
              setLoading(false);
              watchOpening(e.currentTarget);
            }}
            onLoadedData={() => setLoading(false)}
            onWaiting={() => setLoading(true)}
            onCanPlay={() => setLoading(false)}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => {
              opening.current = false;
              setPlaying(false);
            }}
            onSeeked={(e) => syncRate(e.currentTarget, rate)}
            onTimeUpdate={(e) => {
              if (!playable || e.currentTarget !== el.current) return;
              checkOpening(e.currentTarget);
              setTime(e.currentTarget.currentTime);
              const second = Math.floor(e.currentTarget.currentTime);
              if (second !== reported.current) {
                reported.current = second;
                onPosition?.(second);
              }
            }}
          />
        )}
        {!waiting && !src ? (
          <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm">
            Could not play video
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setFailed([]);
                void again();
              }}
            >
              Retry
            </Button>
          </div>
        ) : (
          <>
            {badge && <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/65 px-2 py-1 text-xs">{badge}</span>}
            <div className="pointer-events-none absolute inset-0 grid place-items-center">
              {!duration || loading ? (
                <Loader2 aria-label="Loading video" className="size-6 animate-spin" />
              ) : (
                !playing && <Play className="size-12 rounded-full bg-black/55 p-3" />
              )}
            </div>
          </>
        )}
      </div>
      {selected && (
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs tabular-nums text-muted-foreground">
            <span>{clock(time)}</span>
            <input
              type="range"
              aria-label="Video position"
              min={0}
              max={duration || card?.durationS || 0}
              step={0.01}
              value={time}
              disabled={!live || !(duration || card?.durationS)}
              className="min-w-0 flex-1 accent-violet-600"
              onChange={(e) => {
                opening.current = false;
                if (playable && el.current) el.current.currentTime = Number(e.target.value);
                else pending.current = { ...pending.current, time: Number(e.target.value), opening: false };
                setTime(Number(e.target.value));
              }}
            />
            <span>{clock(duration || card?.durationS || 0)}</span>
          </div>
          <div
            className="flex flex-wrap items-center justify-between gap-1"
            onMouseDown={(e) => {
              if ((e.target as Element).closest("button")) e.preventDefault();
            }}
          >
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={playing ? "Pause" : "Play"}
              title="Play or pause (Space)"
              disabled={!live}
              onClick={toggle}
            >
              {playing ? <Pause /> : <Play />}
            </Button>
            <Button type="button" size="sm" variant="ghost" title="Replay first 3 seconds (H)" disabled={!live} onClick={replay}>
              <RotateCcw /> First 3s
            </Button>
            <select
              aria-label="Playback speed"
              title="Playback speed (1 / 2 / 3)"
              className="h-8 rounded-md bg-background text-xs tabular-nums"
              value={rate}
              onChange={(e) => setRate(Number(e.target.value))}
            >
              {[0.5, 1, 1.25, 1.5, 2].map((n) => (
                <option key={n} value={n}>
                  {n}×
                </option>
              ))}
            </select>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              title={muted ? "Sound on" : "Mute"}
              aria-label={muted ? "Sound on" : "Mute"}
              onClick={() => setMuted(!muted)}
            >
              {muted ? <VolumeX /> : <Volume2 />}
            </Button>
            {canNote && (
              <Button type="button" size="sm" variant="outline" title="Add a note at this time (C)" disabled={!playable} onClick={note}>
                <MessageSquarePlus /> Note
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
