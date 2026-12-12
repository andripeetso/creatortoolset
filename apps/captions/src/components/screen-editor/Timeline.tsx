import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Film, Magnet, MoveHorizontal, Pause, Play, Plus, Redo2, Repeat, Scissors, SkipBack, SkipForward, Trash2, Undo2, Volume2, VolumeX, ZoomIn } from "lucide-react";
import { Slider } from "@/components/ui/slider";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import { cn } from "@/lib/utils";
import { joinAt, piecesOf, togglePiece, trimOf, type Piece, type ScreenEvents, type ScreenLook, type Zoom } from "@/lib/screen-recording";
import { TimelineFrame } from "@/components/timeline/TimelineFrame";
import { clock, dragTrim, dragZoom, zoomSlot, type ZoomGrip } from "@/lib/screen-timeline";
import { SNAP_PX, snapDelta } from "@/lib/clip-drag";
import { sliderToZoom, zoomToSlider } from "@/lib/time-axis";
import { useTimeAxis } from "@/lib/use-time-axis";
import type { Player } from "./usePlayer";

/** Follows a press until it lifts: `move` gets the distance from where it began, `end` whether it moved at all. */
function drag(e: ReactPointerEvent<HTMLElement>, move: (dx: number, clientX: number) => void, end?: (moved: boolean) => void) {
  if (e.button !== 0 || e.ctrlKey) return; // ⌃-click is the right click on a Mac: it opens the menu, not a drag
  const el = e.currentTarget;
  const from = e.clientX;
  let moved = false;
  el.setPointerCapture(e.pointerId);
  const onMove = (ev: PointerEvent) => {
    const dx = ev.clientX - from;
    if (Math.abs(dx) > 2) moved = true;
    if (moved) move(dx, ev.clientX);
  };
  const onUp = () => {
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerup", onUp);
    el.removeEventListener("pointercancel", onUp);
    end?.(moved);
  };
  el.addEventListener("pointermove", onMove);
  el.addEventListener("pointerup", onUp);
  el.addEventListener("pointercancel", onUp);
}

/**
 * Under the picture: play, the clock, undo, and the recording as two tracks. The top one is the recording itself:
 * drag anywhere on it to move through it, drag its ends to cut the start and the end off. Split (S) slices it at the
 * playhead; a part pressed is picked, and Delete takes it out (it is skipped when it plays and left out of the video)
 * or puts it back; a right click on a part joins it with a neighbour again. The lower one holds the
 * zooms: press an empty stretch to add one, drag one to move it, drag its ends to make it longer or shorter.
 * The time axis is the one Review's timeline has (lib/use-time-axis.ts): the whole recording fits at first; the slider,
 * = and -, ⌥ + scroll and a pinch zoom about the playhead, ⌘ + scroll goes left and right, \ fits it again.
 * A dragged zoom or end lands on what is near it, as a clip does on Review's timeline (lib/clip-drag.ts): the playhead,
 * a click, another zoom's end, the ends of the kept part. The magnet (N) turns that off.
 */
/** The scroller's padding each side of the tracks (px-1.5). */
const PAD = 6;
export function Timeline({
  player,
  duration,
  look,
  clicks,
  markers,
  wave,
  picked,
  onPick,
  change,
  aim,
  depth,
  floor,
  undo,
  redo,
}: {
  player: Player;
  duration: number;
  look: ScreenLook;
  clicks: ScreenEvents["clicks"];
  wave: number[];
  markers: number[];
  picked: number | null;
  onPick: (index: number | null) => void;
  change: (patch: Partial<ScreenLook>) => void;
  /** Where a new zoom at t should look (the pointer there). */
  aim: (t: number) => { x: number; y: number };
  /** How deep a new zoom is. */
  depth: number;
  /** The least depth a zoom is seen at (above 1 where zooms fill the whole frame). */
  floor: number;
  undo: (() => void) | null;
  redo: (() => void) | null;
}) {
  const waveform = useMemo(() => {
    const stride = Math.max(1, Math.ceil(wave.length / 4000));
    const bars = [];
    for (let i = 0; i < wave.length; i += stride) {
      const peak = Math.max(...wave.slice(i, i + stride));
      const height = Math.min(14, Math.sqrt(peak) * 25);
      bars.push(`M${i} ${(16 - height).toFixed(1)}v${(height * 2).toFixed(1)}`);
    }
    return bars.join("");
  }, [wave]);
  const scroller = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const [ghost, setGhost] = useState<{ start: number; end: number } | null>(null);
  const [snapOn, setSnapOn] = useState(true);
  /** The zoom the menu was opened on; null: the track between zooms. */
  const [menuFor, setMenuFor] = useState<number | null>(null);
  const trim = trimOf(look, duration);
  const pieces = piecesOf(look, duration);
  /** The picked slice, by its start (slices keep their edges: a part taken out leaves splits at both). */
  const [sliceAt, setSliceAt] = useState<number | null>(null);
  const sliced = pieces.length > 1;
  const slice = picked === null && sliced ? pieces.find((p) => p.start === sliceAt) : undefined;
  const [menuAt, setMenuAt] = useState(0);
  const menuIndex = pieces.findIndex((p) => menuAt >= p.start && menuAt < p.end);
  const menuPiece = pieces[menuIndex];
  /** The neighbour a part can be joined with: the same as it (both kept, or both taken out), so only a split lies between. */
  const joins = (i: number) => (menuPiece && pieces[i]?.cut === menuPiece.cut ? pieces[i] : undefined);
  /** The only part still kept is never taken out. */
  const canToggle = (p: Piece | undefined): p is Piece => !!p && (p.cut || pieces.some((o) => !o.cut && o !== p));
  const splitAt = (t: number) => {
    if (!pieces.some((p) => t > p.start + 0.05 && t < p.end - 0.05)) return;
    change({ splits: [...(look.splits ?? []), Math.round(t * 1000) / 1000] });
  };
  const toggle = (p: Piece | undefined) => {
    if (!canToggle(p)) return;
    change({ cuts: togglePiece(look, p), splits: [...new Set([...(look.splits ?? []), p.start, p.end])] });
    setSliceAt(p.start);
  };
  // a second gets 240 px at most; zooming is only offered when it can get wider than it already is
  const axis = useTimeAxis({ scroller, seconds: duration, left: PAD, right: PAD, maxPps: 240, now: player.time });
  const perSecond = duration > 0 ? axis.pps : 0;
  const x = (t: number) => t * perSecond;

  // = and - zoom, \ fits the recording again; a box being typed in keeps its keys
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || el?.closest?.("input, textarea, select, [contenteditable=true]")) return;
      // the Export dialog, a menu or a list open over the editor keeps its keys: Delete there takes no part out behind it
      const over = el?.closest?.("[role=dialog], [role=alertdialog], [role=menu], [role=listbox]");
      if (over && !over.contains(scroller.current)) return;
      if (e.key.toLowerCase() === "n") setSnapOn((v) => !v);
      // a key held down acts once: Delete would take the part out and put it back in turn
      else if (e.key.toLowerCase() === "s") {
        if (!e.repeat) splitAt(player.time());
      } else if ((e.key === "Backspace" || e.key === "Delete") && slice) {
        if (!e.repeat) toggle(slice);
      }
      else if (!axis.key(e)) return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // the playhead and the clock follow the player without a render
  useEffect(() => {
    const show = (t: number) => {
      if (head.current) head.current.style.transform = `translateX(${t * perSecond}px)`;
      const text = `${clock(t, duration < 60)} / ${clock(duration, duration < 60)}`;
      if (label.current && label.current.textContent !== text) label.current.textContent = text;
      // a zoomed timeline scrolls along while it plays
      if (player.playing && axis.zoom > 1) axis.follow(t);
    };
    show(player.time());
    return player.onTime(show);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- follow reads the axis as it is now
  }, [player, perSecond, duration, axis.zoom]);

  const timeAt = (clientX: number) => {
    const r = inner.current?.getBoundingClientRect();
    return r && perSecond > 0 ? Math.max(0, Math.min(duration, (clientX - r.left) / perSecond)) : 0;
  };

  const scrub = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || e.ctrlKey) return;
    player.seek(timeAt(e.clientX));
    drag(e, (_dx, clientX) => player.seek(timeAt(clientX)));
  };

  /** What a dragged edge lands on, in seconds: the playhead, the clicks, the zooms' ends (not `but`'s own) and the kept part's. */
  const landings = (but?: number) => [player.time(), ...markers, ...clicks.map(([t]) => t), ...look.zooms.flatMap((z, i) => (i === but ? [] : [z.start, z.end])), trim.start, trim.end];
  const near = perSecond > 0 && snapOn ? SNAP_PX / perSecond : 0;

  const setTrim = (grip: "start" | "end", at: number) => {
    // its own two ends are not somewhere to land
    const t = at + snapDelta([at], 0, landings().slice(0, -2), near);
    const next = dragTrim(trim, grip, t, duration);
    change({ trim: next.start <= 0.001 && next.end >= duration - 0.001 ? undefined : next });
    player.seek(grip === "start" ? next.start : next.end);
  };

  const grabZoom = (e: ReactPointerEvent<HTMLElement>, index: number, grip: ZoomGrip) => {
    e.stopPropagation();
    if (e.ctrlKey) return;
    setSliceAt(null);
    const before = look.zooms;
    const z = before[index];
    const edges = !z ? [] : grip === "body" ? [z.start, z.end] : [grip === "start" ? z.start : z.end];
    const at = landings(index);
    onPick(index);
    drag(e, (dx) => perSecond > 0 && change({ zooms: dragZoom(before, index, grip, snapDelta(edges, dx / perSecond, at, near), duration) }));
  };

  const addZoom = (slot: { start: number; end: number }) => {
    const at = aim((slot.start + slot.end) / 2);
    const z: Zoom = { ...slot, x: at.x, y: at.y, scale: depth };
    const zooms = [...look.zooms, z].sort((a, b) => a.start - b.start);
    change({ zooms });
    onPick(zooms.indexOf(z));
    setGhost(null);
  };

  const icon = "rounded-md p-1.5 text-zinc-300 hover:bg-zinc-800 hover:text-zinc-50 disabled:pointer-events-none disabled:opacity-30 [&_svg]:h-4 [&_svg]:w-4";

  return (
    <div className="select-none border-t border-zinc-800 px-4 pb-3 pt-2">
      <div className="mb-1.5 grid grid-cols-[1fr_auto_1fr] items-center">
        <div className="flex items-center gap-1">
          <button type="button" className={icon} disabled={!undo} onClick={() => undo?.()} aria-label="Undo" title="Undo (⌘Z)">
            <Undo2 />
          </button>
          <button type="button" className={icon} disabled={!redo} onClick={() => redo?.()} aria-label="Redo" title="Redo (⇧⌘Z)">
            <Redo2 />
          </button>
          <button type="button" className={icon} onClick={() => splitAt(player.time())} aria-label="Split" title="Split at the playhead (S)">
            <Scissors />
          </button>
          <button
            type="button"
            className={icon}
            disabled={!canToggle(slice)}
            onClick={() => toggle(slice)}
            aria-label={slice?.cut ? "Put the part back" : "Take the part out"}
            title={slice?.cut ? "Put the picked part back (Delete)" : "Take the picked part out (Delete)"}
          >
            {slice?.cut ? <Plus /> : <Trash2 />}
          </button>
          <span ref={label} className="ml-2 text-xs tabular-nums text-zinc-400" />
        </div>
        <div className="flex items-center gap-1">
          <button type="button" className={icon} onClick={() => player.seek(trim.start)} aria-label="To the start" title="To the start">
            <SkipBack />
          </button>
          <button
            type="button"
            onClick={player.toggle}
            aria-label={player.playing ? "Pause" : "Play"}
            title={player.playing ? "Pause (Space)" : "Play (Space)"}
            className="rounded-full bg-zinc-100 p-2 text-zinc-900 hover:bg-white [&_svg]:h-4 [&_svg]:w-4"
          >
            {player.playing ? <Pause className="fill-current" /> : <Play className="translate-x-px fill-current" />}
          </button>
          <button type="button" className={icon} onClick={() => player.seek(trim.end)} aria-label="To the end" title="To the end">
            <SkipForward />
          </button>
        </div>
        <div className="flex items-center justify-end gap-2">
          {axis.maxZoom > 1.5 && <MoveHorizontal className="h-3.5 w-3.5 text-zinc-500" aria-hidden />}
          {axis.maxZoom > 1.5 && (
            <Slider
              aria-label="Zoom the timeline"
              title="Zoom the timeline (= and -, ⌥ + scroll or a pinch; \ fits the recording)"
              value={[zoomToSlider(axis.zoom, axis.maxZoom)]}
              min={0}
              max={1000}
              step={1}
              onValueChange={([v]) => axis.zoomTo(sliderToZoom(v, axis.maxZoom))}
              className="w-28 [&_[data-slot=slider-range]]:bg-zinc-500 [&_[data-slot=slider-thumb]]:size-3 [&_[data-slot=slider-thumb]]:border-zinc-400 [&_[data-slot=slider-track]]:h-1 [&_[data-slot=slider-track]]:bg-zinc-800"
            />
          )}
          <button
            type="button"
            className={cn(icon, snapOn && "text-violet-300")}
            onClick={() => setSnapOn(!snapOn)}
            aria-pressed={snapOn}
            aria-label="Snapping"
            title={`Snapping ${snapOn ? "on" : "off"} (N): a dragged zoom or end snaps to the playhead, a click or another zoom's end`}
          >
            <Magnet />
          </button>
          <button
            type="button"
            className={cn(icon, player.loop && "bg-zinc-800 text-zinc-50")}
            onClick={() => player.setLoop(!player.loop)}
            aria-pressed={player.loop}
            aria-label="Loop"
            title={player.loop ? "Loops: press to stop at the end" : "Stops at the end: press to loop"}
          >
            <Repeat />
          </button>
          <button
            type="button"
            className={icon}
            onClick={() => player.setMuted(!player.muted)}
            aria-label={player.muted ? "Sound on" : "Sound off"}
            title={player.muted ? "Sound on" : "Sound off"}
          >
            {player.muted ? <VolumeX /> : <Volume2 />}
          </button>
        </div>
      </div>

      <div className="flex gap-2">
        {/* what each track is */}
        <div className="flex w-5 shrink-0 flex-col items-center text-zinc-500 [&_svg]:h-3.5 [&_svg]:w-3.5">
          <span className="h-5" />
          <span className="flex h-10 items-center" title="The recording">
            <Film />
          </span>
          <span className="mt-1.5 flex h-9 items-center" title="Zooms">
            <ZoomIn />
          </span>
        </div>

        {/* the frame the app's timelines share (the scroller, the content at the axis's width, the ruler's marks):
            press or drag on the ruler to move through the recording */}
        <TimelineFrame scroller={scroller} inner={inner} seconds={duration} pps={perSecond} rulerHeight={20}
          className="min-w-0 flex-1 overflow-y-hidden px-1.5" ruler={{ className: "cursor-pointer", onPointerDown: scrub }}>

            {/* the recording: the kept parts are lit, the ones taken out striped, its ends are handles; a press picks
                the part under it, a right click splits or takes a part out */}
            <ContextMenu>
            <ContextMenuTrigger asChild>
            <div
              className="relative h-10 cursor-pointer overflow-hidden rounded-lg bg-zinc-900"
              onContextMenu={(e) => setMenuAt(timeAt(e.clientX))}
              onPointerDown={(e) => {
                if (e.button === 0 && !e.ctrlKey) {
                  const t = timeAt(e.clientX);
                  setSliceAt(pieces.find((p) => t >= p.start && t < p.end)?.start ?? null);
                  onPick(null);
                }
                scrub(e);
              }}
            >
              {pieces.map((p) => (
                <div
                  key={p.start}
                  role={sliced ? "button" : undefined}
                  tabIndex={sliced ? 0 : undefined}
                  aria-pressed={sliced ? p === slice : undefined}
                  aria-label={sliced ? `Part ${clock(p.start, true)} to ${clock(p.end, true)}${p.cut ? ", taken out" : ""}` : undefined}
                  onKeyDown={(e) => {
                    if (!sliced || e.key !== "Enter") return;
                    e.preventDefault();
                    setSliceAt(p.start);
                    onPick(null);
                  }}
                  className={cn(
                    "absolute inset-y-0 border outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-100",
                    p.cut
                      ? "border-zinc-600/60 bg-[repeating-linear-gradient(135deg,rgba(113,113,122,0.25)_0_4px,transparent_4px_8px)]"
                      : "border-violet-400/40 bg-violet-500/25",
                    p === slice && "ring-2 ring-inset ring-violet-200",
                    p.start === trim.start && "rounded-l-lg",
                    p.end === trim.end && "rounded-r-lg",
                  )}
                  style={{ left: x(p.start), width: Math.max(4, x(p.end) - x(p.start)) }}
                  title={p.cut ? "Taken out: skipped when it plays and left out of the video" : undefined}
                />
              ))}
              {!!wave.length && <svg className="pointer-events-none absolute inset-x-0 top-1 h-7 w-full text-violet-300/60" viewBox={`0 0 ${wave.length} 32`} preserveAspectRatio="none" aria-label="Audio waveform">
                <path d={waveform} stroke="currentColor" strokeWidth={Math.max(1,Math.ceil(wave.length/4000))*0.8}/>
              </svg>}
              {look.speeds?.map((p,i)=><span key={i} className="pointer-events-none absolute inset-y-0 overflow-hidden border-t-2 border-teal-400 bg-teal-400/15 px-1 text-[10px] text-teal-200" style={{left:x(p.start),width:x(p.end)-x(p.start)}}>{p.rate}×</span>)}
              {look.areas?.map((p,i)=><span key={i} className="pointer-events-none absolute bottom-0 h-0.5 bg-amber-300" style={{left:x(p.start),width:x(p.end)-x(p.start)}}/>)}
              {look.scenes?.map((p,i)=><span key={i} className="pointer-events-none absolute inset-y-0 border-l border-sky-400" style={{left:x(p.t)}}/>)}
              {markers.map((t,i)=><button type="button" key={i} aria-label={"Marker "+(i+1)} title={"Marker "+(i+1)+" · "+clock(t,true)}
                style={{left:x(t)}} className="absolute top-0 z-10 h-full w-2 border-l-2 border-amber-400 text-amber-400"
                onPointerDown={e=>e.stopPropagation()} onClick={()=>player.seek(t)}><span className="absolute left-0 top-0 h-2 w-2 rounded-r-sm bg-amber-400"/></button>)}
              {clicks.map(([t], i) => (
                <span key={i} className="absolute bottom-1 h-1.5 w-0.5 rounded-full bg-zinc-100/70" style={{ left: x(t) }} title="A click" />
              ))}
              {(["start", "end"] as const).map((grip) => (
                <div
                  key={grip}
                  role="slider"
                  aria-label={grip === "start" ? "Start of the video" : "End of the video"}
                  aria-valuemin={0}
                  aria-valuemax={Math.round(duration * 10) / 10}
                  aria-valuenow={Math.round(trim[grip] * 10) / 10}
                  title={grip === "start" ? "Drag to cut the start off" : "Drag to cut the end off"}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    drag(e, (_dx, clientX) => setTrim(grip, timeAt(clientX)));
                  }}
                  className={cn(
                    "absolute inset-y-0 flex w-3 cursor-ew-resize items-center justify-center bg-violet-400/80 hover:bg-violet-300",
                    grip === "start" ? "rounded-l-lg" : "-translate-x-full rounded-r-lg",
                  )}
                  style={{ left: x(trim[grip]) }}
                >
                  <span className="h-4 w-0.5 rounded-full bg-violet-950/70" />
                </div>
              ))}
            </div>
            </ContextMenuTrigger>
            <ContextMenuContent className="w-48">
              <ContextMenuItem onClick={() => splitAt(menuAt)}>Split here</ContextMenuItem>
              <ContextMenuItem disabled={!canToggle(menuPiece)} onClick={() => toggle(menuPiece)}>
                {menuPiece?.cut ? "Put this part back" : "Take this part out"}
              </ContextMenuItem>
              {menuPiece && joins(menuIndex - 1) && (
                <ContextMenuItem onClick={() => change(joinAt(look, menuPiece.start))}>Join with the part before</ContextMenuItem>
              )}
              {menuPiece && joins(menuIndex + 1) && (
                <ContextMenuItem onClick={() => change(joinAt(look, menuPiece.end))}>Join with the part after</ContextMenuItem>
              )}
            </ContextMenuContent>
            </ContextMenu>

            {/* the zooms; a right click removes one or all of them */}
            <ContextMenu onOpenChange={(open) => open || setGhost(null)}>
            <ContextMenuTrigger asChild>
            <div
              className="relative mt-1.5 h-9 rounded-lg bg-zinc-900"
              onContextMenu={(e) => e.target === e.currentTarget && setMenuFor(null)}
              onPointerMove={(e) => setGhost(e.target === e.currentTarget ? zoomSlot(look.zooms, timeAt(e.clientX), duration) : null)}
              onPointerLeave={() => setGhost(null)}
              onPointerDown={(e) => {
                if (e.target !== e.currentTarget || e.button !== 0 || e.ctrlKey) return;
                const slot = zoomSlot(look.zooms, timeAt(e.clientX), duration);
                if (slot) addZoom(slot);
              }}
            >
              {ghost && (
                <div
                  className="pointer-events-none absolute inset-y-1 flex items-center justify-center rounded-md border border-dashed border-violet-400/60 bg-violet-500/10 text-violet-200"
                  style={{ left: x(ghost.start), width: x(ghost.end) - x(ghost.start) }}
                >
                  <Plus className="h-3.5 w-3.5" />
                </div>
              )}
              {look.zooms.map((z, i) => (
                <div
                  key={i}
                  role="button"
                  tabIndex={0}
                  aria-pressed={picked === i}
                  aria-label={`Zoom ${clock(z.start, true)} to ${clock(z.end, true)}, ${Math.max(z.scale, floor).toFixed(1)} times`}
                  onPointerDown={(e) => grabZoom(e, i, "body")}
                  onContextMenu={() => setMenuFor(i)}
                  onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onPick(i))}
                  className={cn(
                    "absolute inset-y-1 flex cursor-grab items-center justify-center overflow-hidden rounded-md border text-[11px] font-medium tabular-nums active:cursor-grabbing",
                    picked === i
                      ? "border-violet-300 bg-violet-500 text-white"
                      : "border-violet-500/50 bg-violet-600/45 text-violet-100 hover:bg-violet-600/60",
                  )}
                  style={{ left: x(z.start), width: Math.max(10, x(z.end) - x(z.start)) }}
                >
                  <span onPointerDown={(e) => grabZoom(e, i, "start")} className="absolute inset-y-0 left-0 w-2 cursor-ew-resize" />
                  {z.points?.map(p=><span key={p.t} className="pointer-events-none absolute bottom-1 h-1.5 w-1.5 -translate-x-1/2 rotate-45 bg-white" style={{left:100*(p.t-z.start)/(z.end-z.start)+"%"}}/>)}
                  <span className="pointer-events-none truncate px-2">{Math.max(z.scale, floor).toFixed(1)}×</span>
                  <span onPointerDown={(e) => grabZoom(e, i, "end")} className="absolute inset-y-0 right-0 w-2 cursor-ew-resize" />
                </div>
              ))}
            </div>
            </ContextMenuTrigger>
            <ContextMenuContent className="w-48">
              {menuFor !== null && look.zooms[menuFor] && (
                <ContextMenuItem
                  onClick={() => {
                    change({ zooms: look.zooms.filter((_, i) => i !== menuFor) });
                    onPick(null);
                  }}
                >
                  Remove this zoom
                </ContextMenuItem>
              )}
              <ContextMenuItem
                disabled={look.zooms.length === 0}
                onClick={() => {
                  change({ zooms: [] });
                  onPick(null);
                }}
              >
                Remove all zooms
              </ContextMenuItem>
            </ContextMenuContent>
            </ContextMenu>

            {/* the playhead */}
            <div ref={head} className="pointer-events-none absolute inset-y-0 left-0 w-0">
              <span className="absolute -left-[5px] top-0 h-2.5 w-[11px] rounded-sm bg-zinc-100" />
              <span className="absolute inset-y-0 -left-px w-0.5 bg-zinc-100" />
            </div>
        </TimelineFrame>
      </div>
    </div>
  );
}
