import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { Activity, Grid2x2, Music } from "lucide-react";
import { timecode, type NleTimeline } from "@/lib/nle/model";
import type { NleClock } from "@/lib/nle/audio";
import { peaks, wavePath } from "@/lib/waveform";
import { cn } from "@/lib/utils";
import { NlePlayer, type NleFile } from "./NlePlayer";
import { useNleScopes } from "./NleScopes";

// The viewer: the timeline's frame at its own size and shape on a grey pasteboard, edged, so a black picture, a gap or
// the time past the last clip (no picture: the pasteboard shows through) still shows where the frame is. Under it: the clock, the play controls, the timeline's size and
// rate, how large the frame is drawn (Fit, 50 %, 100 %), the safe-area guides and the scopes (shown under the picture).

type Zoom = "fit" | 0.5 | 1;
const ZOOMS: [Zoom, string][] = [["fit", "Fit"], [0.5, "50%"], [1, "100%"]];
const KEY = "ct-nle-viewer";
const PAD = 16;

const readPrefs = (): { zoom: Zoom; guides: boolean; scopes: boolean } => {
  try {
    const got = JSON.parse(localStorage.getItem(KEY) ?? "null") as { zoom?: Zoom; guides?: boolean; scopes?: boolean } | null;
    return { zoom: ZOOMS.some(([z]) => z === got?.zoom) ? got!.zoom! : "fit", guides: !!got?.guides, scopes: !!got?.scopes };
  } catch {
    return { zoom: "fit", guides: false, scopes: false };
  }
};

/** Minimum desktop viewport width (px) for Dual Viewer (Source + Program side-by-side). */
export const DUAL_VIEWER_MIN_WIDTH = 1024;

/** Minimum Viewer container width (px) for Dual Viewer so neither pane gets crushed when side panels are wide. */
export const MIN_DUAL_VIEWER_CONTAINER_WIDTH = 560;

/** Whether the viewport (and measured Viewer container, when known) has enough room for Dual Viewer. */
export function canShowDualViewer(viewportWidth: number, containerWidth?: number | null): boolean {
  if (viewportWidth < DUAL_VIEWER_MIN_WIDTH) return false;
  if (containerWidth != null && containerWidth > 0) return containerWidth >= MIN_DUAL_VIEWER_CONTAINER_WIDTH;
  return true;
}

/**
 * Resolve whether Dual Viewer should be shown:
 * - Narrow screens (< 1024px) or narrow Viewer panel (< 560px when measured): always false (single-pane fallback).
 * - Desktop (>= 1024px) with enough Viewer room: honors explicit user toggle (`userPref !== null`),
 *   otherwise auto-enables when a source clip is open (unless beside chat panel).
 */
export function resolveDualViewer(params: {
  viewportWidth: number;
  containerWidth?: number | null;
  userPref: boolean | null;
  hasSource: boolean;
  besideChat?: boolean;
}): boolean {
  if (!canShowDualViewer(params.viewportWidth, params.containerWidth)) return false;
  if (params.userPref !== null) return params.userPref;
  if (params.besideChat) return false;
  return params.hasSource;
}

/** Reactive viewport width for responsive Dual Viewer enablement. */
export function useViewportWidth(): number {
  const [width, setWidth] = useState(() => (typeof window !== "undefined" ? window.innerWidth : DUAL_VIEWER_MIN_WIDTH));
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize, { passive: true });
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return width;
}

/** Empty Source Monitor pane shown when Dual Viewer is toggled on before a clip is opened from the Media Pool. */
export function SourceEmptyPane({ header }: {
  header?: ReactNode;
}) {
  return (
    <div
      data-viewer-pane="source"
      className="flex min-h-0 min-w-0 flex-1 select-none flex-col"
    >
      {header}
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 bg-[#2a2a2e] px-6 text-center text-xs text-zinc-400">
        <span className="font-medium text-zinc-300">Source Monitor</span>
        <span className="max-w-56 text-[11px] text-zinc-500">Click or double-click a clip in the Media Pool to preview, mark In/Out, and edit into the timeline.</span>
      </div>
      <div className="flex h-9 shrink-0 items-center justify-center border-t border-black/60 bg-[#202024] px-2 text-[11px] text-zinc-500">
        No source clip loaded
      </div>
    </div>
  );
}

export function NleViewer({ tl, playhead, rate, urlOf, nameOf, onClick, onMenu, clock, transport, loop, below, over, onDragStart, onDragEnd, onDropFiles, videoActive = true, header, active, onFocusPane, pane, frameRef }: {
  tl: NleTimeline;
  /** the playhead's clock */
  playhead: NleClock;
  rate: number;
  urlOf: (src: string, clip?: string) => NleFile | null;
  nameOf: (src: string) => string;
  /** a click on the frame (play / pause) */
  onClick: () => void;
  /** a right-click on the frame */
  onMenu?: (e: MouseEvent<HTMLDivElement>) => void;
  clock: ReactNode;
  transport: ReactNode;
  /** looping playback's part (seconds), for the player to have its start ready */
  loop?: [number, number] | null;
  /** under the picture, above the controls (the source's marks strip) */
  below?: ReactNode;
  /** drawn over the frame (a sound source's card, or NleRendered) */
  over?: ReactNode;
  /** the frame can be dragged (a source's marked part onto the timeline) */
  onDragStart?: (e: DragEvent) => void;
  onDragEnd?: () => void;
  /** OS files dropped onto the viewer: placed at the playhead */
  onDropFiles?: (dt: DataTransfer) => void;
  /** false while NleRendered covers the frame: pauses hidden <video> decoding while keeping audio synced */
  videoActive?: boolean;
  /** optional compact monitor header shown in Dual Viewer mode */
  header?: ReactNode;
  /** highlights the focused monitor in Dual Viewer mode */
  active?: boolean;
  /** called on pointerdown anywhere inside this viewer pane */
  onFocusPane?: () => void;
  /** optional identifier for dual-pane testing/styling */
  pane?: "source" | "program";
  /** ref attached to the [data-frame] element for Program frame capture */
  frameRef?: RefObject<HTMLDivElement | null>;
}) {
  const W = tl.timeline.width || 1080;
  const H = tl.timeline.height || 1920;
  const fps = tl.timeline.fps;
  const [prefs, setPrefs] = useState(readPrefs);
  const [dropping, setDropping] = useState(false);
  const keep = (p: Partial<typeof prefs>) => {
    const next = { ...prefs, ...p };
    setPrefs(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // not kept for next time
    }
  };
  const board = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = board.current;
    if (!el) return;
    const read = () => setRoom({ w: el.clientWidth, h: el.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // a zoom other than Fit opens on the middle of the frame
  useLayoutEffect(() => {
    const el = board.current;
    if (!el || prefs.zoom === "fit") return;
    el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
  }, [prefs.zoom]);
  const fit = Math.max(0.01, Math.min((room.w - 2 * PAD) / W, (room.h - 2 * PAD) / H));
  const scale = prefs.zoom === "fit" ? fit : prefs.zoom;
  const seg = (on: boolean) => cn("h-6 rounded-[3px] px-1.5 tabular-nums", on ? "bg-zinc-700 text-zinc-50" : "text-zinc-400 hover:text-zinc-100");
  const scopes = useNleScopes();
  const toggle = (on: boolean) => cn("inline-flex size-6 shrink-0 items-center justify-center rounded", on ? "bg-zinc-700 text-zinc-50" : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100");
  const narrow = room.w > 0 && room.w < 420;

  return (
    <div
      data-viewer-pane={pane}
      data-narrow={narrow ? "" : undefined}
      onPointerDownCapture={onFocusPane}
      className={cn("flex min-h-0 min-w-0 flex-1 select-none flex-col", active && "ring-1 ring-inset ring-violet-400/35")}
    >
      {header}
      {/* the pasteboard scrolls when the frame is drawn larger than it; its bars sit in its own edge, so nothing moves */}
      <div ref={board} data-wheel="snap" data-nle-dropzone
        className={cn("relative min-h-0 flex-1 bg-[#2a2a2e]", prefs.zoom === "fit" ? "overflow-hidden" : "overflow-scroll", dropping && "ring-2 ring-inset ring-violet-400/70")}
        onDragOver={(e) => {
          if (!onDropFiles || !e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "copy";
          if (!dropping) setDropping(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
        }}
        onDrop={(e) => {
          setDropping(false);
          if (!onDropFiles || !e.dataTransfer.files.length) return;
          e.preventDefault();
          e.stopPropagation();
          onDropFiles(e.dataTransfer);
        }}>
        <div className="flex min-h-full min-w-full items-center justify-center" style={{ padding: PAD, width: prefs.zoom === "fit" ? undefined : W * scale + 2 * PAD, height: prefs.zoom === "fit" ? undefined : H * scale + 2 * PAD }}>
          <div ref={frameRef} data-frame className="relative shrink-0 shadow-[0_0_0_1px_rgb(255_255_255/0.28),0_4px_24px_rgb(0_0_0/0.45)]"
            style={{ width: W * scale, height: H * scale }} onClick={onClick} onContextMenu={onMenu} draggable={!!onDragStart} onDragStart={onDragStart} onDragEnd={onDragEnd}>
            <NlePlayer tl={tl} clock={playhead} rate={rate} urlOf={urlOf} nameOf={nameOf} loop={loop} videoActive={videoActive} className="block size-full"
              onScopes={prefs.scopes ? scopes.onScopes : null} />
            {over}
            {prefs.guides && (
              <div aria-hidden className="pointer-events-none absolute inset-0">
                <div className="absolute inset-[5%] border border-dashed border-white/45" />
                <div className="absolute inset-[2.5%] border border-white/20" />
                <div className="absolute top-1/2 left-1/2 h-6 w-px -translate-x-1/2 -translate-y-1/2 bg-white/50" />
                <div className="absolute top-1/2 left-1/2 h-px w-6 -translate-x-1/2 -translate-y-1/2 bg-white/50" />
              </div>
            )}
          </div>
        </div>
        {dropping && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-violet-500/10">
            <span className="rounded-md bg-zinc-900/90 px-3 py-1.5 text-xs font-medium text-zinc-100 shadow-lg ring-1 ring-violet-400/50">
              Drop to add at playhead
            </span>
          </div>
        )}
      </div>
      {prefs.scopes && scopes.strip}
      {below}
      <div className="grid h-9 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 [[data-narrow]_&]:grid-cols-[minmax(0,1fr)_auto] border-t border-black/60 bg-[#202024] px-2 text-[11px] text-zinc-400">
        <div className="min-w-0 truncate">{clock}</div>
        <div className="flex items-center gap-0.5">{transport}</div>
        {/* a narrow viewer (a portrait cut beside a panel, NleLayout data-narrow): the clock and the play buttons only */}
        <div className="flex min-w-0 items-center justify-end gap-1.5 [[data-narrow]_&]:hidden">
          <span className="truncate font-mono tabular-nums text-zinc-500" title="The size and frame rate">{W}×{H} · {fps} fps</span>
          <span className="inline-flex shrink-0 rounded border border-zinc-800 p-0.5" role="group" aria-label="Viewer zoom">
            {ZOOMS.map(([z, l]) => (
              <button key={l} type="button" aria-pressed={prefs.zoom === z} onClick={() => keep({ zoom: z })} className={seg(prefs.zoom === z)}
                title={z === "fit" ? `The whole frame (${Math.round(fit * 100)}%)` : `${l} of the timeline's size`}>{l}</button>
            ))}
          </span>
          <button type="button" aria-pressed={prefs.guides} aria-label="Safe-area guides" title="Safe-area guides" onClick={() => keep({ guides: !prefs.guides })}
            className={toggle(prefs.guides)}>
            <Grid2x2 className="size-3.5" />
          </button>
          <button type="button" aria-pressed={prefs.scopes} aria-label="Scopes" title="Scopes: waveform and vectorscope" onClick={() => keep({ scopes: !prefs.scopes })}
            className={toggle(prefs.scopes)}>
            <Activity className="size-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

/** Under a source's picture: its length as a strip, the marked part lit, the playhead; a press or drag scrubs. */
export function SourceStrip({ clock, seconds, from, to, onSeek }: {
  clock: NleClock;
  seconds: number;
  /** the marked part, seconds (null: not marked) */
  from: number | null;
  to: number | null;
  onSeek: (t: number) => void;
}) {
  const at = (t: number) => `${(Math.max(0, Math.min(1, t / (seconds || 1))) * 100).toFixed(3)}%`;
  const head = useClockLeft(clock, seconds);
  const scrub = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    onSeek(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * seconds);
  };
  return (
    <div role="slider" aria-label="Source position" aria-valuemin={0} aria-valuemax={seconds} aria-valuenow={clock.now()} tabIndex={-1}
      className="relative h-4 shrink-0 cursor-ew-resize touch-none border-t border-black/60 bg-[#151518]"
      onPointerDown={(e) => { if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); scrub(e); }}
      onPointerMove={(e) => e.buttons === 1 && scrub(e)}>
      {(from !== null || to !== null) && (
        <div className="absolute inset-y-0.5 bg-zinc-500/35" style={{ left: at(from ?? 0), right: `calc(100% - ${at(to ?? seconds)})` }} />
      )}
      {from !== null && <div className="absolute inset-y-0 w-px bg-zinc-200" style={{ left: at(from) }} />}
      {to !== null && <div className="absolute inset-y-0 w-px bg-zinc-200" style={{ left: at(to) }} />}
      <div ref={head} className="absolute inset-y-0 w-px -translate-x-1/2 bg-red-500" style={{ left: at(clock.now()) }} />
    </div>
  );
}

/** A sound source in the viewer: its waveform across the frame (a plain sound card while it is read or can't be). */
export function SoundCard({ url, seconds, clock }: { url: string | null; seconds: number; clock: NleClock }) {
  const head = useClockLeft(clock, seconds);
  const [wave, setWave] = useState<Float32Array | null>(null);
  useEffect(() => {
    setWave(null);
    if (!url) return;
    let gone = false;
    peaks(url).then((d) => !gone && setWave(d), () => {});
    return () => void (gone = true);
  }, [url]);
  const path = useMemo(() => wave && wavePath(wave, 0, seconds, wave.reduce((a, b) => Math.max(a, b), 0)), [wave, seconds]);
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-emerald-950">
      {path?.d ? (
        <svg className="absolute inset-x-0 top-1/4 h-1/2 w-full text-emerald-300/80" viewBox={`0 -1 ${path.n} 2`} preserveAspectRatio="none">
          <path d={path.d} fill="currentColor" />
        </svg>
      ) : (
        <Music className="size-1/6 text-emerald-400/70" />
      )}
      <div ref={head} className="absolute inset-y-0 w-px bg-red-500" style={{ left: `${Math.min(100, (clock.now() / (seconds || 1)) * 100)}%` }} />
    </div>
  );
}

/** A playhead line placed in % of `seconds`, moved on the clock by its ref (no React render while playing). */
function useClockLeft(clock: NleClock, seconds: number) {
  const head = useRef<HTMLDivElement>(null);
  useEffect(() => clock.subscribe((t) => {
    if (head.current) head.current.style.left = `${(Math.max(0, Math.min(1, t / (seconds || 1))) * 100).toFixed(3)}%`;
  }), [clock, seconds]);
  return head;
}

/** The clock's frame as a timecode, written on the clock by its ref: no React render while playing. */
export function Timecode({ clock, fps }: { clock: NleClock; fps: number }) {
  const el = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const put = (t: number) => {
      const s = timecode(Math.round(t * fps), fps);
      if (el.current && el.current.textContent !== s) el.current.textContent = s;
    };
    put(clock.now());
    return clock.subscribe(put);
  }, [clock, fps]);
  return <span ref={el} />;
}
