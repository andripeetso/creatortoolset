import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, Crop, Eye, EyeOff, Lock, LockOpen, Magnet, Minus, MousePointer2, MoveHorizontal, Palette, Pencil, Plus, Redo2, RotateCcw, Scissors, Smile, SquareDashed, Trash2, Undo2, Volume2, VolumeX, X } from "lucide-react";
import { SNAP_PX, settle, snapDelta } from "@/lib/clip-drag";
import { TL_BADGE, TL_BED, TL_CLIP, TL_HEAD, TL_LANE, TL_RULER, TL_STRIPE } from "@/components/timeline/look";
import { TimelineFrame } from "@/components/timeline/TimelineFrame";
import { useKeymap } from "@/components/nle/NleKeyboard";
import { SpeedBox } from "@/components/nle/NleSpeedDialog";
import { keyAction } from "@/lib/nle/keys";
import { useTimeAxis } from "@/lib/use-time-axis";
import { peakRate } from "@/lib/waveform";
import {
  editedSpan,
  layerFor,
  mediaRoom,
  type ItemEdit,
  type PlaceholderLook,
  type TimelineItem,
  type TimelineView,
} from "@contracts/edit-timeline";

/**
 * A timeline as tracks (Review's timeline editor, and a plug-in's editor page):
 * ruler with line markers and QA flags, one lane per track, a playhead.
 * Click an item to select it (and jump to it), empty space to let go of it;
 * press or drag on the ruler to scrub; a drag on empty lanes draws the
 * comment's range. Keys and wheel as in a video editor: ⌥ + scroll or a pinch zooms, ⌘ or Shift + scroll and a
 * middle-button drag go left and right, = / - zoom, \ fits; every zoom keeps
 * the playhead where it is (the slider too).
 * With `onEdit` (Review) an Edit mode moves (to another layer too), trims,
 * extends and removes items, adds and removes layers and draws placeholders;
 * the page keeps the edits (with undo) and sends them as a comment.
 * `rules` say what whoever makes the next version can make of an edit: an edit nobody would make isn't offered.
 * `nle` makes it a whole editor (the editor's timeline page): always editing, no comments, a lock on each lane and
 * hide / mute on the overlay lanes (their clips switched off), and Overwrite or Ripple: a clip dragged or trimmed on an
 * overlay lane cuts back what it now lies over, or moves what follows it by what its end moved.
 * `onDropMedia`: something dragged in from outside (a media bin) and dropped, with the lane and frame under the pointer.
 */
const LABEL_W = 80;
const NLE_LABEL_W = 112;
const RIGHT = 8;
const LANE_KEY = "timelineLaneHeight";
const LANE_MAX = 120;
const MARKER_COLOR: Record<string, string> = {
  Red: "#ef4444", Yellow: "#eab308", Green: "#22c55e", Cyan: "#06b6d4",
  Blue: "#3b82f6", Purple: "#a855f7", Pink: "#ec4899", Lavender: "#a78bfa",
};
const REMOVED = "repeating-linear-gradient(135deg, rgba(239,68,68,.55) 0 4px, rgba(0,0,0,.35) 4px 8px)";
// what an extension adds, so it shows at a glance
const ADDED = "repeating-linear-gradient(45deg, rgba(251,191,36,.55) 0 3px, rgba(251,191,36,.15) 3px 6px)";
// the blade's cursor: a razor
const RAZOR = `url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round">'
  + '<g stroke="black" stroke-width="4"><circle cx="6" cy="6" r="3"/><path d="M8.12 8.12 12 12"/><path d="M20 4 8.12 15.88"/><circle cx="6" cy="18" r="3"/><path d="M14.8 14.8 20 20"/></g>'
  + '<g stroke="white" stroke-width="2"><circle cx="6" cy="6" r="3"/><path d="M8.12 8.12 12 12"/><path d="M20 4 8.12 15.88"/><circle cx="6" cy="18" r="3"/><path d="M14.8 14.8 20 20"/></g></svg>',
)}") 12 12, crosshair`;
/** V4 V3 V2 V1 on top, then A1 A2 A3 (as the contract orders them). */
const rank = (id: string) => (id[0] === "V" ? 10 - Number(id.slice(1)) : 10 + Number(id.slice(1)));

/** A span on a lane the reviewer wants something in; id "new" = the one being written. */
export type Placeholder = { id: string; track: string; rec: number; len: number; text?: string; look?: PlaceholderLook; color?: string };
type Mode = "move" | "head" | "tail" | "slip";
/** What can be edited on this timeline (none = everything Edit mode has). */
export interface TimelineRules {
  /** false = this clip is not moved, has that edge dragged, or is slipped */
  can?: (item: TimelineItem, mode: Mode) => boolean;
  /** false = the layers stay as they are: none added or removed, and no clip changes layer */
  layers?: boolean;
  /** false = this talent shot has no Reframe */
  reframe?: (item: TimelineItem) => boolean;
  /** false = no talent shot's speed is changed (Change Clip Speed…, R) */
  speed?: boolean;
}
/**
 * What the app's own AI Editor cuts into a version by hand (api/editor/edits.ts): a voice stays with its picture (cut,
 * pulled in or taken out), the layers stay as they are. For every page that makes such a cut, so none offers an edit the
 * maker refuses.
 */
export const OWN_CUT_RULES: TimelineRules = {
  can: (it, mode) => it.track !== "A1" || mode === "head" || mode === "tail",
  layers: false,
  // a moment reframed to 9:16 (its window can be moved or set to follow someone); nothing else is reframed by hand
  reframe: (it) => !!it.window,
  speed: false, // the draft's render plays no speed (api/editor/preview.ts rendersOf)
};
// the loudest peak of a clip's own sound, found once per array
const peakCache = new WeakMap<Float32Array, number>();
function peakOf(data: Float32Array): number {
  let peak = peakCache.get(data);
  if (peak === undefined) {
    peak = 0;
    for (const v of data) if (v > peak) peak = v;
    peakCache.set(data, peak);
  }
  return peak;
}

const OVERSCAN_PX = 300;
const MAX_CANVAS_W = 4096;

/** Viewport-clipped canvas waveform for one clip, replacing inline SVG <path> nodes that bloat DOM/layout. */
const ClipWaveCanvas = memo(function ClipWaveCanvas({
  data, peak, fromSec, toSec, leftPx, widthPx, heightPx, clipLeftPx, visLeft, visRight,
}: {
  data: Float32Array;
  peak: number;
  fromSec: number;
  toSec: number;
  leftPx: number;
  widthPx: number;
  heightPx: number;
  clipLeftPx: number;
  visLeft: number;
  visRight: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const absLeft = clipLeftPx + leftPx;
  const absRight = absLeft + widthPx;
  const drawAbsLeft = Math.max(absLeft, visLeft);
  const drawAbsRight = Math.min(absRight, visRight);
  const drawW = Math.min(MAX_CANVAS_W, Math.ceil(drawAbsRight - drawAbsLeft));
  const relLeft = drawAbsLeft - clipLeftPx;
  const h = Math.max(8, Math.round(heightPx - 4));

  // before the paint: the canvas moves and resizes with the view, and showed its old drawing there for a frame
  useLayoutEffect(() => {
    const cv = ref.current;
    if (!cv || drawW <= 0 || widthPx <= 0 || toSec <= fromSec) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.max(1, Math.round(drawW * dpr));
    const ph = Math.max(1, Math.round(h * dpr));
    if (cv.width !== pw) cv.width = pw;
    if (cv.height !== ph) cv.height = ph;
    const g = cv.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, drawW, h);
    g.fillStyle = "rgba(255, 255, 255, 0.55)";
    const rate = peakRate(data);
    const spanSec = toSec - fromSec;
    const startSec = fromSec + ((drawAbsLeft - absLeft) / widthPx) * spanSec;
    const secPerPx = spanSec / widthPx;
    const mid = h / 2;
    const norm = peak || 1;
    for (let px = 0; px < drawW; px++) {
      const a = Math.max(0, Math.floor((startSec + px * secPerPx) * rate));
      const b = Math.min(data.length, Math.max(a + 1, Math.ceil((startSec + (px + 1) * secPerPx) * rate)));
      if (a >= data.length) break;
      let v = 0;
      for (let i = a; i < b; i++) if (data[i] > v) v = data[i];
      if (v <= 0) continue;
      const amp = Math.min(1, Math.sqrt(v / norm)) * mid;
      if (amp > 0.25) g.fillRect(px, mid - amp, 1, Math.max(1, amp * 2));
    }
  }, [data, peak, fromSec, toSec, absLeft, widthPx, drawAbsLeft, drawW, h]);

  if (drawW <= 0) return null;
  return (
    <canvas
      ref={ref}
      aria-hidden
      className="pointer-events-none absolute top-0.5 h-[calc(100%-4px)]"
      style={{ left: relLeft, width: drawW }}
    />
  );
});
type Drag =
  | { kind: "scrub"; tap?: number; lane?: boolean }
  | { kind: "pan"; x0: number; left0: number }
  | { kind: "range"; x0: number; f0: number; f1: number; moved: boolean; outside: boolean }
  | { kind: "item"; it: TimelineItem; mode: Mode | null; x0: number; f0: number; df: number; moved: boolean; lane?: string;
      /** Shift/⌘: add to the picked clips; Option: drag a copy; the picked clips moving with it */
      add?: boolean; dup?: boolean; group?: string[] }
  | { kind: "hole"; ph: Placeholder; mode: Mode | "draw"; x0: number; f0: number; df: number; moved: boolean };

export function EditTimeline({ view, time, onSeek, selected, onSelect, pins, showFlags = true,
  edits, placeholders, onEdit, onPlaceholder, onPickPlaceholder, onReframe, onColor, onFace, range, onRange, onClearRange, waves, history, onLive, marked, onPin, rules, nle, onDropMedia }: {
  view: TimelineView;
  /** seconds */
  time: number;
  onSeek: (t: number, scrub?: boolean) => void;
  selected?: string | null;
  /** null = a click on empty space; `editing`: picked in Edit mode (keys like Delete act on it there);
   *  `group`: every clip picked with it (Shift/⌘-click, ⌘A), for one comment about them all */
  onSelect?: (item: TimelineItem | null, editing?: boolean, group?: TimelineItem[]) => void;
  /** a sent comment's other items, ringed with `selected` */
  marked?: string[];
  /** comment count per item key */
  pins?: Record<string, number>;
  /** a count clicked: its comment */
  onPin?: (key: string) => void;
  showFlags?: boolean;
  /** hand edits to draw (the ones being made, or a picked comment's) */
  edits?: ItemEdit[];
  placeholders?: Placeholder[];
  /** set = an Edit button, and edits in Edit mode (absolute move/head/tail/track, or remove), several at once */
  onEdit?: (changes: [TimelineItem, Partial<ItemEdit>][]) => void;
  /** the placeholder being written, moved or resized; null = dropped */
  onPlaceholder?: (p: Placeholder | null) => void;
  /** a sent placeholder was clicked: its comment */
  onPickPlaceholder?: (id: string) => void;
  onReframe?: (item: TimelineItem) => void;
  /** a talent shot's grade (GradePanel) */
  onColor?: (item: TimelineItem) => void;
  /** Face: the face refinement strength on this talent shot, at the playhead (a plug-in that renders it, ReviewTimelineSlot) */
  onFace?: (item: TimelineItem) => void;
  /** the comment's range to draw (seconds, either order) */
  range?: [number, number] | null;
  /** set = a drag across empty lane space draws a range (from where it was pressed to the playhead) */
  onRange?: (from: number, to: number) => void;
  /** a click on empty space outside the range: drop it */
  onClearRange?: () => void;
  /** audio peaks (lib/waveform) by lane ("*" = any other audio lane): the cut's own sound, drawn under each clip's own
   *  span. By a clip's key: that clip's own media from its first second (its span starts `before` frames in), drawn
   *  under the clip and under what its edges are pulled out to */
  waves?: Record<string, Float32Array> | null;
  rules?: TimelineRules;
  /** the page's undo and redo of the unsent edits, with how many steps each way */
  history?: { back: number; ahead: number; undo: () => void; redo: () => void };
  /** an edge or a slip while it's dragged (null when let go): the page plays it live */
  onLive?: (changes: [TimelineItem, Partial<ItemEdit>][] | null) => void;
  /** a whole editor (see above) */
  nle?: boolean;
  /** a drop from outside the timeline: what was dropped and where (the lane under the pointer, the frame) */
  onDropMedia?: (data: DataTransfer, at: { lane?: string; frame: number }) => void;
}) {
  const LW = nle ? NLE_LABEL_W : LABEL_W;
  const scroller = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  // Slip (Y): drag a clip to play another part of it where it is
  const [tool, setTool] = useState<"select" | "placeholder" | "blade" | "slip">("select");
  const [snapOn, setSnapOn] = useState(true);
  // where the blade would cut: the frame and the clip under the pointer
  const [bladeAt, setBladeAt] = useState<{ f: number; key: string } | null>(null);
  // several clips picked (Shift/⌘-click, ⌘A), and what ⌘C / ⌘X copied
  const [pickedHere, setPicked] = useState<string[]>([]);
  const [clip, setClip] = useState<{ it: TimelineItem; off: number; head: number; tail: number; track: string }[]>([]);
  const [holePicked, setHolePicked] = useState(false);
  // the Placeholder badge dragged onto a lane
  const [badge, setBadge] = useState<{ x: number; y: number; lane?: string; rec: number } | null>(null);
  const badgeFrom = useRef<{ x: number; y: number } | null>(null);
  const [layers, setLayers] = useState<string[]>([]);
  const [layerMenu, setLayerMenu] = useState(false);
  // audio lanes can be made taller to read the waveform (the audio lanes only)
  const [heights, setHeights] = useState<Record<string, number>>({});
  const resize = useRef<{ lane: string; y0: number; h0: number } | null>(null);
  // every lane's height, set by dragging the timeline's top edge (kept for the next visit)
  const [laneH, setLaneH] = useState(() => {
    try {
      return Math.min(LANE_MAX, Math.max(28, Number(localStorage.getItem(LANE_KEY)) || 28));
    } catch {
      return 28;
    }
  });
  const grow = useRef<{ y0: number; h0: number } | null>(null);
  const keepLaneH = (h: number) => {
    setLaneH(h);
    try {
      localStorage.setItem(LANE_KEY, String(h));
    } catch { /* not kept: fine */ }
  };
  // the timeline's own right-click menu
  const [menu, setMenu] = useState<{ x: number; y: number; f: number; lane?: string; it?: TimelineItem; onHole?: boolean } | null>(null);
  // the drag lives in a ref (pointer events can outrun renders) and in state (to draw it)
  const [drag, setDragState] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const setDrag = (d: Drag | null) => {
    dragRef.current = d;
    setDragState(d);
  };
  const { fps } = view;
  // an edit can run past the render's end (a shot or the song made longer): the timeline reaches to where it ends
  const endF = useMemo(() => Math.max(view.duration, ...view.tracks.flatMap((t) => t.items)
    .map((i) => { const s = editedSpan(i, edits?.find((e) => e.key === i.key)); return s.rec + s.len; })), [view, edits]);
  // and in the NLE a little past that, so the last clip's end can be dragged out
  // (an empty one shows ten seconds to drop onto)
  const seconds = Math.max(endF / fps + (nle ? Math.max(2, endF / fps / 8) : 0), nle ? 10 : 0.1);
  // the time axis the app's timelines share (lib/use-time-axis.ts): zoom about the playhead, the wheel and the pinch;
  // a frame gets 16 px at most
  const timeNow = useRef(time);
  timeNow.current = time;
  const { zoom, maxZoom, pps, zoomTo, zoomBy, follow, scrollNext } = useTimeAxis({ scroller, seconds, left: LW, right: RIGHT, maxPps: fps * 16, minPps: 0.01, now: () => timeNow.current });
  const x = (frames: number) => (frames / fps) * pps;
  const edit = (editing || !!nle) && !!onEdit;
  // the NLE's lanes no edit reaches, and how a clip's new span treats the rest of its lane
  const [locked, setLocked] = useState<string[]>([]);
  const [ripple, setRipple] = useState(false);
  // the lane a drag from outside is over, and where it would land
  const [dropAt, setDropAt] = useState<{ lane?: string; frame: number } | null>(null);
  const dropOf = (e: React.DragEvent) => ({
    lane: (e.target as HTMLElement).closest<HTMLElement>("[data-lane]")?.dataset.lane,
    frame: Math.max(0, frameAt(e.clientX)),
  });
  const editOf = Object.fromEntries((edits ?? []).map((e) => [e.key, e]));
  const items = view.tracks.flatMap((t) => t.items);
  const sel = items.find((i) => i.key === selected);
  const hole = placeholders?.find((p) => p.id === "new");
  const picked = !selected ? [] : pickedHere.includes(selected) ? pickedHere : [selected];
  // quantized horizontal viewport in lane coordinates for clipping clip canvases and virtualizing word spans
  const [viewport, setViewport] = useState({ left: 0, width: 1600 });
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const sync = () => {
      const left = Math.floor(el.scrollLeft / 100) * 100;
      const width = el.clientWidth > 0 ? Math.ceil(el.clientWidth / 100) * 100 : 1600;
      setViewport((prev) => (prev.left === left && prev.width === width ? prev : { left, width }));
    };
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", sync);
      ro?.disconnect();
    };
  }, []);
  // the render that zooms is drawn for where the zoom is about to scroll to (no further than the content goes), so
  // the clips that show are there at once and none is taken off and put back
  const viewLeft = scrollNext === null ? viewport.left
    : Math.floor(Math.min(scrollNext, Math.max(0, LW + seconds * pps + RIGHT - viewport.width)) / 100) * 100;
  const visLeft = Math.max(0, viewLeft - OVERSCAN_PX);
  const visRight = viewLeft + viewport.width + OVERSCAN_PX;
  // lanes: the draft's, the ones added here, and any an edit moves something to
  const lanes = [...new Set([...view.tracks.map((t) => t.id), ...layers, ...(edits ?? []).flatMap((e) => (e.track ? [e.track] : []))])]
    .sort((a, b) => rank(a) - rank(b))
    .map((id) => ({ id, name: view.tracks.find((t) => t.id === id)?.name ?? "NEW LAYER" }));

  // keep the playhead in view while it plays past the edge (only when it moves: a zoom keeps its own spot)
  const lastTime = useRef(time);
  useLayoutEffect(() => {
    if (lastTime.current === time) return;
    lastTime.current = time;
    if (zoom > 1 && !drag) follow(time);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- follow reads the axis as it is now
  }, [time, pps, zoom, drag]);

  const unlocked = (i: TimelineItem) => !locked.includes(editOf[i.key]?.track ?? i.track);
  const removeToggle = (list: TimelineItem[]) => {
    const on = list.filter(unlocked); // the voice too: a piece out = silence there
    if (!on.length) return;
    const out = !on.every((i) => editOf[i.key]?.remove);
    onEdit?.(on.map((i) => [i, i.copyOf
      ? { copyOf: undefined, move: undefined, head: undefined, tail: undefined, track: undefined, split: undefined }
      : { remove: out }]));
  };
  useEffect(() => {
    if (!menu && !layerMenu) return;
    const close = (e: Event) => {
      if (e.type === "keydown" && (e as KeyboardEvent).key !== "Escape") return;
      if (e.type === "pointerdown" && (e.target as HTMLElement).closest?.("[data-menu]")) return;
      setMenu(null);
      setLayerMenu(false);
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("keydown", close);
    };
  }, [menu, layerMenu]);

  const lastScrubFrame = useRef<number | null>(null);
  // a dragged playhead stands where the hand is, drawn at once: `time` comes late and by way of the picture, which
  // skims keyframes behind a drag and would pull the playhead back to them
  const hand = useRef<number | null>(null);
  const headRuler = useRef<HTMLDivElement>(null);
  const headLanes = useRef<HTMLDivElement>(null);
  const frameAt = (clientX: number) =>
    Math.round(((clientX - inner.current!.getBoundingClientRect().left - LW) / pps) * fps);
  const seekFrame = (f: number, scrub = false) => {
    if (scrub && lastScrubFrame.current === f) return;
    lastScrubFrame.current = scrub ? f : null;
    const t = Math.max(0, Math.min(seconds, f / fps));
    hand.current = scrub ? t : null;
    if (scrub) {
      if (headRuler.current) headRuler.current.style.left = `${t * pps}px`;
      if (headLanes.current) headLanes.current.style.left = `${LW + t * pps}px`;
    }
    onSeek(t, scrub);
  };
  const editable = (it: TimelineItem, mode: Mode) =>
    // the talent never moves; the voice moves sideways, never slips
    edit && !editOf[it.key]?.remove && unlocked(it) && !(it.track === "V1" && (mode === "move" || mode === "slip")) && !(it.track === "A1" && mode === "slip") &&
    // a shot with a speed keeps its length (its length or its speed, one at a time: the studio refuses both)
    !(it.track === "V1" && editOf[it.key]?.speed && (mode === "head" || mode === "tail")) &&
    (rules?.can?.(it, mode) ?? true);
  const layered = rules?.layers !== false;
  /** A clip's own sound: its own, or that of the clip it was cut or copied from (a piece's `before` counts from the same first second). */
  const ownWave = (it: TimelineItem) => waves?.[it.key] ?? (it.from ? waves?.[it.from] : undefined) ?? (it.copyOf ? waves?.[it.copyOf] : undefined);
  const shape = (it: TimelineItem, now = drag) => {
    const e = editOf[it.key];
    const d = now?.kind === "item" && now.mode && now.moved && !now.dup &&
      (now.it.key === it.key || (now.mode === "move" && now.group?.includes(it.key))) ? now : null;
    const v = { move: e?.move ?? 0, head: e?.head ?? 0, tail: e?.tail ?? 0, slip: e?.slip ?? 0,
      track: d && d.it.key === it.key ? d.lane ?? e?.track : e?.track };
    if (d?.mode === "move") v.move += d.df;
    else if (d?.mode === "head") v.head -= d.df;
    else if (d?.mode === "tail") v.tail += d.df;
    else if (d?.mode === "slip") v.slip -= d.df; // the footage follows the hand: dragged right, an earlier part shows
    if (v.track === it.track) v.track = undefined;
    return v;
  };
  const holeSpan = (ph: Placeholder, now = drag) => {
    if (now?.kind !== "hole" || now.ph.id !== ph.id || !now.moved) return ph;
    const { f0, df, mode } = now;
    if (mode === "draw") return { ...ph, rec: Math.max(0, Math.min(f0, f0 + df)), len: Math.max(1, Math.abs(df)) };
    if (mode === "move") return { ...ph, rec: Math.max(0, ph.rec + df) };
    if (mode === "head") return { ...ph, rec: ph.rec + df, len: ph.len - df };
    return { ...ph, len: ph.len + df };
  };
  // a dragged edge lands on the playhead, a cut, or a line marker when it passes near one
  const snap = (edges: number[], df: number, skip?: string) => {
    if (!snapOn) return df;
    const at = [Math.round(time * fps), ...view.markers.map((m) => m.frame),
      ...items.filter((i) => i.key !== skip).flatMap((i) => [i.rec, i.rec + i.len])];
    return snapDelta(edges, df, at, (SNAP_PX / pps) * fps);
  };

  // ---- editing moves (split and the rest) ----
  /** One clip's new place, with the rest of its overlay lane settled around it in the NLE (Overwrite or Ripple). */
  const commit = (changes: [TimelineItem, Partial<ItemEdit>][]) => {
    if (!nle || changes.length !== 1) return onEdit?.(changes);
    const [it, patch] = changes[0];
    const e = { ...editOf[it.key], ...patch };
    const lane = e.track ?? it.track;
    if (lane === "V1" || lane === "A1") return onEdit?.(changes);
    const others = items.filter((i) => i.key !== it.key && (editOf[i.key]?.track ?? i.track) === lane && !editOf[i.key]?.remove);
    const moved = settle(others.map((i) => ({ key: i.key, ...spanOf(i) })), it.key, spanOf(it), editedSpan(it, e), ripple ? "ripple" : "overwrite");
    const taken = new Set([...items.map((i) => i.key), ...(edits ?? []).map((x) => x.key)]);
    onEdit?.([...changes, ...moved.map(({ key, rec, end, gone, split }): [TimelineItem, Partial<ItemEdit>] => {
      const o = others.find((i) => i.key === key)!;
      const oe = editOf[key];
      const s = spanOf(o);
      if (gone) return [o, o.copyOf ? { copyOf: undefined, move: undefined, head: undefined, tail: undefined, track: undefined, split: undefined } : { remove: true }];
      if (split) {
        const head = (oe?.head ?? 0) - (rec - s.rec);
        const tail = (oe?.tail ?? 0) + (end - s.rec - s.len);
        let baseRec = Math.max(0, Math.round(rec + head));
        while (taken.has(`${lane}:${baseRec}`)) baseRec += 1;
        const copyKey = `${lane}:${baseRec}`;
        taken.add(copyKey);
        const move = Math.round(rec + head) - baseRec;
        const copyOf = o.copyOf ?? o.key;
        return [{ ...o, key: copyKey, track: lane, rec: baseRec, copyOf },
          { copyOf, ...(move ? { move } : {}), ...(head ? { head } : {}), ...(tail ? { tail } : {}) }];
      }
      const [d0, d1] = [rec - s.rec, end - s.rec - s.len];
      return [o, d0 === d1 ? { move: (oe?.move ?? 0) + d0 } : { head: (oe?.head ?? 0) - d0, tail: (oe?.tail ?? 0) + d1 }];
    })]);
  };
  const playF = Math.round(time * fps);
  const spanOf = (i: TimelineItem) => editedSpan(i, editOf[i.key]);
  /** Cut these at frame f; a piece's cuts are kept on the item it came from (splitView). */
  const splitAt = (list: TimelineItem[], f: number) => {
    const changes: [TimelineItem, Partial<ItemEdit>][] = [];
    for (const it of list) {
      if (editOf[it.key]?.remove || !unlocked(it)) continue;
      const at = f - (editOf[it.key]?.move ?? 0); // cuts are made before moves: where f is in it as rendered
      const min = it.track === "V1" ? 6 : 1; // the worker leaves no talent piece under 6 frames
      if (at - it.rec < min || it.rec + it.len - at < min) continue;
      const key = it.from ?? it.key;
      changes.push([{ ...it, key }, { split: [...new Set([...(editOf[key]?.split ?? []), at])].sort((a, b) => a - b) }]);
    }
    if (changes.length) onEdit?.(changes);
  };
  /** the picked clips (several with Shift/⌘), else the one the page picked */
  const group = picked.length ? items.filter((i) => picked.includes(i.key)) : sel ? [sel] : [];
  const inPlayhead = (i: TimelineItem) => playF > spanOf(i).rec && playF < spanOf(i).rec + spanOf(i).len;
  const underPlayhead = () => items.filter((i) => i.track !== "A1" && inPlayhead(i));
  // the picked clips the playhead is in, else everything there
  const splitHere = () => splitAt(group.some(inPlayhead) ? group.filter(inPlayhead) : underPlayhead(), playF);
  const trimTo = (list: TimelineItem[], end: "head" | "tail") => {
    const changes: [TimelineItem, Partial<ItemEdit>][] = [];
    for (const it of list) {
      const e = editOf[it.key];
      const s = spanOf(it);
      if (e?.remove || !unlocked(it) || (it.track === "V1" && e?.speed)) continue;
      const room = mediaRoom(it, e);
      if (end === "head" && playF < s.rec + s.len - 1) changes.push([it, { head: Math.min(room.head, (e?.head ?? 0) + s.rec - playF) }]);
      if (end === "tail" && playF > s.rec) changes.push([it, { tail: Math.min(room.tail, (e?.tail ?? 0) + playF - (s.rec + s.len)) }]);
    }
    if (changes.length) commit(changes);
  };
  const nudgeBy = (list: TimelineItem[], n: number) => {
    const on = list.filter((i) => editable(i, "move"));
    const step = Math.max(n, ...on.map((i) => -spanOf(i).rec)); // the earliest stops the group at 0:00
    if (on.length) onEdit?.(on.map((i) => [i, { move: (editOf[i.key]?.move ?? 0) + step }]));
  };
  const selectAll = () => {
    const all = items.filter((i) => i.track !== "A1");
    setPicked(all.map((i) => i.key));
    if (all[0]) onSelect?.(all.find((i) => i.key === selected) ?? all[0], true, all);
  };
  // copy and paste: a copy is a new clip (ItemEdit.copyOf) the worker places too; never the talent or its voice
  const copyGroup = () => {
    const list = group.filter((i) => i.track !== "V1" && i.track !== "A1" && !editOf[i.key]?.remove);
    if (!list.length) return false;
    const base = Math.min(...list.map((i) => spanOf(i).rec));
    setClip(list.map((i) => ({ it: i, off: spanOf(i).rec - base, head: editOf[i.key]?.head ?? 0, tail: editOf[i.key]?.tail ?? 0,
      track: editOf[i.key]?.track ?? i.track })));
    return list;
  };
  const place = (list: { it: TimelineItem; start: number; head: number; tail: number; track: string }[]) => {
    const taken = new Set(items.map((i) => i.key));
    const made: [TimelineItem, Partial<ItemEdit>][] = [];
    for (const c of list) {
      let rec = Math.max(0, c.start) + c.head; // its key is where it starts before its own head change
      while (taken.has(`${c.track}:${rec}`)) rec += 1;
      const key = `${c.track}:${rec}`;
      taken.add(key);
      made.push([{ ...c.it, key, track: c.track, copyOf: c.it.key },
        { copyOf: c.it.key, ...(c.head ? { head: c.head } : {}), ...(c.tail ? { tail: c.tail } : {}) }]);
    }
    if (!made.length) return;
    onEdit?.(made);
    setPicked(made.map(([i]) => i.key));
    onSelect?.(made[0][0], true, made.map(([i]) => i));
  };
  /** at frame f; on `lane` when it's a layer of the clip's kind, else where it came from */
  const pasteAt = (f: number, lane?: string) =>
    place(clip.map((c) => ({ ...c, start: f + c.off, track: lane && (lane === c.it.track || (layered && layerFor(c.it.track, lane))) ? lane : c.track })));
  const jumpCut = (dir: 1 | -1) => {
    const cuts = [0, view.duration, ...items.flatMap((i) => [spanOf(i).rec, spanOf(i).rec + spanOf(i).len])];
    const to = dir > 0 ? Math.min(...cuts.filter((c) => c > playF)) : Math.max(...cuts.filter((c) => c < playF));
    if (Number.isFinite(to)) seekFrame(to);
  };
  const resetView = () => {
    zoomTo(1);
    setHeights({});
    keepLaneH(28);
    if (scroller.current) scroller.current.scrollLeft = 0;
  };

  // the editor's keys (lib/nle/keys.ts, with the person's own changes), so Review and the editor never differ: = / - zoom,
  // \ fits, ↑ / ↓ the previous / next cut; in Edit mode W, C or ⌘B cuts at the playhead, Q / E trim the picked clip's (else
  // the one under the playhead's) start / end to it, A / B select / blade, N snapping, , / . nudge (Shift: 5 frames),
  // S / Delete take out the picked item or placeholder, Esc lets go. Review's own on top: Y slip, ⌘K cut, { / } trim.
  // On document: after menus, dialogs and overlays had the key (one they took is theirs), before the page's keys on window,
  // which leave a key taken here (C cuts here in Edit mode, opens a comment outside it)
  const keys = useKeymap();
  // Change Clip Speed… (R, a talent shot's menu): the shot and its voice play at a rate, what follows moves up. Not on a
  // shot made longer or shorter (its trimmed frames and the rate would not agree): one of the two at a time
  const [speedOf, setSpeedOf] = useState<TimelineItem | null>(null);
  const speedable = (it: TimelineItem) => it.track === "V1" && rules?.speed !== false && unlocked(it);
  const speedOff = (it: TimelineItem) => (editOf[it.key]?.head || editOf[it.key]?.tail ? "Undo its trim first: a shot's length or its speed, one at a time" : undefined);
  const onKeyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  onKeyRef.current = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    if (e.defaultPrevented || t?.closest?.("input, textarea, select, [contenteditable=true]")) return;
    const k = e.key.toLowerCase();
    const mod = e.metaKey || e.ctrlKey;
    const texting = mod && !!window.getSelection()?.toString(); // copying words off the page stays the browser's
    const a = keyAction(e, keys) ?? (!edit ? null
      : mod && !e.altKey && !e.shiftKey && k === "k" ? "split"
        : !mod && !e.altKey && k === "y" ? "slip"
          : !mod && e.key === "{" ? "rippleStart" : !mod && e.key === "}" ? "rippleEnd"
            : e.key === "Escape" ? "deselect" : null)
      ?? (e.key === "_" ? "zoomOut" : null);
    const near = group.length ? group : underPlayhead();
    let done = true;
    // ⌘+ / ⌘- stay the browser's page zoom here; ⇧↑ / ⇧↓ go on to the page, where Review's markers are its comments
    if (mod && (a === "zoomIn" || a === "zoomOut" || a === "zoomFit")) done = false;
    else if (a === "zoomIn") zoomBy(1.5);
    else if (a === "zoomOut") zoomBy(1 / 1.5);
    else if (a === "zoomFit") zoomTo(1);
    else if (a === "prevEdit") jumpCut(-1);
    else if (a === "nextEdit") jumpCut(1);
    else if (!edit) done = false;
    else if (a === "split") splitHere();
    else if (a === "selectAll") selectAll();
    else if (a === "copy" && !texting && group.length) done = !!copyGroup();
    else if (a === "cut" && !texting && group.length) {
      const copied = copyGroup();
      if (copied) removeToggle(copied);
      done = !!copied;
    } else if (a === "paste" && clip.length) pasteAt(playF);
    else if (a === "snap") setSnapOn((v) => !v);
    else if (a === "toolSelect") setTool("select");
    else if (a === "toolBlade") setTool(tool === "blade" ? "select" : "blade");
    else if (a === "slip") setTool(tool === "slip" ? "select" : "slip");
    else if (a === "toolStretch") {
      const shot = (group.length ? group : underPlayhead()).find(speedable);
      if (shot && !speedOff(shot)) setSpeedOf(shot);
      else done = false;
    } else if (a === "rippleStart" && near.length) trimTo(near, "head");
    else if (a === "rippleEnd" && near.length) trimTo(near, "tail");
    else if (a === "nudgeBack" && group.length) nudgeBy(group, -1);
    else if (a === "nudgeBack5" && group.length) nudgeBy(group, -5);
    else if (a === "nudgeOn" && group.length) nudgeBy(group, 1);
    else if (a === "nudgeOn5" && group.length) nudgeBy(group, 5);
    else if ((a === "delete" || a === "rippleDelete") && holePicked && hole) {
      onPlaceholder?.(null);
      setHolePicked(false);
    } else if ((a === "delete" || a === "rippleDelete") && group.length) removeToggle(group);
    else if (a === "deselect") {
      setTool("select");
      setHolePicked(false);
      setPicked([]);
      done = false; // Esc goes on to the page too (it drops the comment's range)
    } else done = false;
    if (done) e.preventDefault();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => onKeyRef.current(e);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // a press on the timeline takes the keys back from a text box: the press itself can't move the focus, it
  // keeps the browser from selecting text
  const release = () => {
    const a = document.activeElement as HTMLElement | null;
    if (a?.matches?.("input:not([type=range]), textarea, [contenteditable=true]")) a.blur();
  };
  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    release();
    if (e.button === 1) { // the middle button drags the view left and right
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDrag({ kind: "pan", x0: e.clientX, left0: scroller.current?.scrollLeft ?? 0 });
      return;
    }
    if (e.button !== 0) return;
    const el = e.target as HTMLElement;
    const f = frameAt(e.clientX);
    const mode = (el.closest<HTMLElement>("[data-mode]")?.dataset.mode ?? "move") as Mode;
    const key = el.closest<HTMLElement>("[data-key]")?.dataset.key;
    const lane = el.closest<HTMLElement>("[data-lane]")?.dataset.lane;
    const sent = el.closest<HTMLElement>("[data-sent]")?.dataset.sent;
    const onHole = !!el.closest<HTMLElement>("[data-ph]") && hole;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault(); // no text selection while dragging
    const it = key ? items.find((i) => i.key === key) : undefined;
    if (sent) {
      onPickPlaceholder?.(sent);
      setDrag(null);
    } else if (onHole && edit) setDrag({ kind: "hole", ph: onHole, mode, x0: e.clientX, f0: f, df: 0, moved: false });
    else if (it && edit && tool === "blade") {
      splitAt([it], f + snap([f], 0));
      setDrag(null);
    } else if (it && tool === "slip" && editable(it, "slip")) {
      setHolePicked(false);
      setPicked([it.key]);
      onSelect?.(it, true);
      const span = spanOf(it);
      // the playhead in the clip, so the picture shows what the slip brings
      if (playF < span.rec || playF >= span.rec + span.len) seekFrame(span.rec);
      setDrag({ kind: "item", it, mode: "slip", x0: e.clientX, f0: f, df: 0, moved: false });
    }
    else if (it) {
      setHolePicked(false);
      const m = editable(it, mode) ? mode : null;
      const moving = m === "move" && picked.length > 1 && picked.includes(it.key) && !e.altKey;
      // Non-editable click/drag scrubs immediately on press so the timeline feels responsive right away
      if (!m && !e.shiftKey && !e.metaKey) seekFrame(f, true);
      setDrag({ kind: "item", it, mode: m, x0: e.clientX, f0: f, df: 0, moved: false, add: e.shiftKey || e.metaKey,
        dup: m === "move" && e.altKey && it.track !== "A1", // the voice is never copied
        group: moving ? items.filter((i) => picked.includes(i.key) && editable(i, "move")).map((i) => i.key) : undefined });
    } else if (edit && tool === "placeholder" && lane && lane !== "V1" && lane !== "A1") {
      setDrag({ kind: "hole", ph: { id: "new", track: lane, rec: f, len: 1, look: "card" }, mode: "draw", x0: e.clientX, f0: f, df: 0, moved: false });
    } else if (e.pointerType === "touch") { // a finger may be scrolling the lanes: seek when it lifts
      setDrag({ kind: "scrub", tap: f, lane: !!lane });
    } else {
      seekFrame(f, false);
      // the ruler scrubs; empty lane space scrubs on a click and draws a range on a drag
      // outside the range or not is decided now: the seek above moves the range's end (the playhead) here
      const outside = !!range && (f < Math.min(...range) * fps - 0.5 || f > Math.max(...range) * fps + 0.5);
      setDrag(lane && onRange ? { kind: "range", x0: e.clientX, f0: f, f1: f, moved: false, outside } : { kind: "scrub" });
    }
  };
  const move = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) {
      if (edit && tool === "blade") {
        const key = (e.target as HTMLElement).closest<HTMLElement>("[data-key]")?.dataset.key;
        const f = frameAt(e.clientX);
        setBladeAt(key ? { key, f: f + snap([f], 0) } : null);
      }
      return;
    }
    if (drag.kind === "pan") {
      if (scroller.current) scroller.current.scrollLeft = drag.left0 - (e.clientX - drag.x0);
      return;
    }
    if (drag.kind === "scrub") return seekFrame(frameAt(e.clientX), true);
    if (!drag.moved && Math.abs(e.clientX - drag.x0) < 4 && drag.kind !== "item") return;
    if (drag.kind === "range") {
      const f = frameAt(e.clientX);
      const f1 = f + snap([f], 0);
      seekFrame(f1, true);
      return setDrag({ ...drag, f1, moved: true });
    }
    // a hand never moves quite straight: under 4 px sideways is no move in time (a drag up or down keeps its timing)
    const raw = Math.abs(e.clientX - drag.x0) < 4 ? 0 : Math.round(((e.clientX - drag.x0) / pps) * fps);
    if (drag.kind === "item") {
      // up or down onto another layer of its kind (a B-roll shot onto V3, a sound onto A3...)
      const over = drag.mode === "move"
        ? (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-lane]")?.dataset.lane
        : undefined;
      const lane = over && drag.it.track !== "A1" && (over === drag.it.track || (layered && layerFor(drag.it.track, over))) ? over : drag.lane;
      if (!drag.moved && Math.abs(e.clientX - drag.x0) < 4 && lane === drag.lane) return;
      if (!drag.mode) { // not editable here: a drag from an item scrubs
        seekFrame(frameAt(e.clientX), true);
        return setDrag({ ...drag, moved: true });
      }
      const { it } = drag;
      const e0 = editOf[it.key];
      const [mv, hd, tl] = [e0?.move ?? 0, e0?.head ?? 0, e0?.tail ?? 0];
      const span = editedSpan(it, e0);
      const edges = drag.mode === "move" ? [span.rec, span.rec + span.len] : drag.mode === "head" ? [span.rec] : [span.rec + span.len];
      let df = raw ? snap(edges, raw, it.key) : 0;
      // an edge stops at its media's first or last frame, a slip where the clip ends
      const room = mediaRoom(it, e0);
      if (drag.mode === "slip") df = Math.min(Math.max(raw, (e0?.slip ?? 0) - room.slip[1]), (e0?.slip ?? 0) - room.slip[0]);
      else if (drag.mode === "move") df = Math.max(df, hd - it.rec - mv,
        ...(drag.group ?? []).map((k) => { const g = items.find((i) => i.key === k)!; const ge = editOf[k]; return (ge?.head ?? 0) - g.rec - (ge?.move ?? 0); }));
      else if (drag.mode === "head") df = Math.min(Math.max(df, hd - it.rec - mv, hd - room.head), it.len + hd + tl - 1);
      else df = Math.min(Math.max(df, 1 - it.len - hd - tl), room.tail - tl);
      const next = { ...drag, df, lane, moved: true };
      if (drag.mode !== "move") onLive?.([[it, shape(it, next)]]);
      return setDrag(next);
    }
    const { ph, mode } = drag;
    const edges = mode === "draw" ? [drag.f0] : mode === "move" ? [ph.rec, ph.rec + ph.len] : mode === "head" ? [ph.rec] : [ph.rec + ph.len];
    let df = snap(edges, raw);
    if (mode === "head") df = Math.min(Math.max(df, -ph.rec), ph.len - 1);
    else if (mode === "tail") df = Math.max(df, 1 - ph.len);
    setDrag({ ...drag, df, moved: true });
  };
  const up = () => {
    const d = dragRef.current;
    const flushF = lastScrubFrame.current;
    lastScrubFrame.current = null;
    hand.current = null;
    setDrag(null);
    if (d?.kind === "item" && d.mode && d.mode !== "move") onLive?.(null);
    if (!d || d.kind === "pan") return;
    if (d.kind === "scrub") {
      if (d.tap !== undefined) seekFrame(d.tap, false);
      else if (flushF !== null) seekFrame(flushF, false);
      if (d.lane) letGo();
      return;
    }
    if (d.kind === "range") {
      if (d.moved && d.f1 !== d.f0) {
        if (flushF !== null) seekFrame(flushF, false);
        onRange?.(Math.max(0, d.f0) / fps, Math.max(0, d.f1) / fps);
      } else { // a click on empty space lets go of the picked item, and of the range when it's outside it
        letGo();
        if (d.outside) onClearRange?.();
      }
      return;
    }
    if (d.kind === "item") {
      if (!d.moved && d.add) { // Shift/⌘-click: in or out of the group (Edit mode or not: a comment can be about them all)
        const next = picked.includes(d.it.key) ? picked.filter((k) => k !== d.it.key) : [...picked, d.it.key];
        setPicked(next);
        const list = next.map((k) => items.find((i) => i.key === k)!).filter(Boolean);
        onSelect?.(list.at(-1) ?? null, edit, list);
        return;
      }
      if (!d.moved) {
        setPicked([d.it.key]);
        // the frame clicked, not the item's in point: a comment on an item can sit anywhere in it
        onSelect?.(d.it, edit);
        const span = editedSpan(d.it, editOf[d.it.key]);
        seekFrame(Math.max(span.rec, Math.min(span.rec + span.len - 1, d.f0)), false);
      } else if (!d.mode) {
        if (flushF !== null) seekFrame(flushF, false);
      } else if (d.mode && d.dup) { // Option-drag: a copy where it was dropped, the original stays
        const e = editOf[d.it.key];
        place([{ it: d.it, start: spanOf(d.it).rec + d.df, head: e?.head ?? 0, tail: e?.tail ?? 0, track: d.lane ?? e?.track ?? d.it.track }]);
      } else if (d.mode && d.group) {
        onEdit!(d.group.map((k) => items.find((i) => i.key === k)!).map((i) => [i, { move: (editOf[i.key]?.move ?? 0) + d.df }]));
      } else if (d.mode) {
        onSelect?.(d.it, edit);
        commit([[d.it, shape(d.it, d)]]);
      }
      return;
    }
    if (d.mode === "draw" && !d.moved) { // a click: two seconds from there
      onPlaceholder?.({ ...d.ph, rec: Math.max(0, d.f0), len: 2 * fps });
    } else if (d.moved) onPlaceholder?.(holeSpan(d.ph, d));
    setHolePicked(true); // drawn or clicked: picked, so Delete drops it
    setTool("select");
  };
  const onContext = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!onEdit) return; // the draft page keeps the browser's menu
    e.preventDefault();
    const el = e.target as HTMLElement;
    const key = el.closest<HTMLElement>("[data-key]")?.dataset.key;
    setMenu({
      x: e.clientX, y: e.clientY, f: Math.max(0, frameAt(e.clientX)),
      lane: el.closest<HTMLElement>("[data-lane]")?.dataset.lane,
      it: key ? items.find((i) => i.key === key) : undefined,
      onHole: !!el.closest("[data-ph]"),
    });
  };
  const DROP_LEN = 5 * fps; // a dropped placeholder's length; drag its edges after
  const badgeAt = (x: number, y: number) => {
    const lane = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>("[data-lane]")?.dataset.lane;
    const f = frameAt(x);
    const rec = Math.max(0, Math.min(f + snap([f], 0), view.duration - DROP_LEN));
    return { x, y, rec, lane: lane && lane !== "V1" && lane !== "A1" ? lane : undefined };
  };
  const badgeDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    badgeFrom.current = { x: e.clientX, y: e.clientY };
  };
  const badgeMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const from = badgeFrom.current;
    if (!from || (!badge && Math.hypot(e.clientX - from.x, e.clientY - from.y) < 4)) return;
    setBadge(badgeAt(e.clientX, e.clientY));
  };
  const badgeUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const was = badge;
    badgeFrom.current = null;
    setBadge(null);
    if (!was) return setTool(tool === "placeholder" ? "select" : "placeholder"); // a click: draw one instead
    const at = badgeAt(e.clientX, e.clientY);
    if (!at.lane) return;
    onPlaceholder?.({ id: "new", track: at.lane, rec: at.rec, len: DROP_LEN, look: "card" });
    setHolePicked(true);
    setTool("select");
  };
  const letGo = () => {
    setPicked([]);
    setHolePicked(false);
    onSelect?.(null);
  };
  const addLayer = (kind: "V" | "A") => {
    const taken = lanes.filter((l) => l.id[0] === kind).map((l) => Number(l.id.slice(1)));
    const n = Math.max(...taken, kind === "V" ? 1 : 1) + 1;
    if (n <= 9) setLayers((l) => [...l, `${kind}${n}`]);
  };
  const dropLayer = (id: string) => {
    const on = items.filter((i) => (editOf[i.key]?.track ?? i.track) === id && !editOf[i.key]?.remove);
    if (on.length) onEdit?.(on.map((i) => [i, { remove: true }]));
    else setLayers((l) => l.filter((x) => x !== id));
  };

  const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const btn = "rounded p-1.5 hover:bg-zinc-900 disabled:opacity-30";
  const tbtn = "flex items-center gap-1.5 rounded px-2 py-1 text-zinc-300 hover:bg-zinc-900";
  const holes = [...(placeholders ?? [])].filter((p) => !(badge?.lane && p.id === "new"));
  if (badge?.lane) holes.push({ id: "new", track: badge.lane, rec: badge.rec, len: DROP_LEN, look: "card", text: "Placeholder · 5 s" });
  if (drag?.kind === "hole" && drag.ph.id === "new" && !holes.some((p) => p.id === "new")) holes.push(drag.ph);
  const laneOf = (it: TimelineItem) => shape(it).track ?? it.track;
  /** an edge handle's width: 6 px, never more than a quarter of the clip */
  const grip = (len: number) => Math.max(2, Math.min(6, (x(len) - 1) / 4));
  const zoomPos = maxZoom > 1 ? Math.round((Math.log(zoom) / Math.log(maxZoom)) * 1000) : 0;
  const headT = hand.current ?? time;

  return (
    // Review's timeline wears the page's theme; in the editor it is dark in both (data-nle: its scroll bars too,
    // index.css), and the page's own colour is handed on, since `dark` alone would start again from violet
    <div data-nle={nle ? "" : undefined} data-tint={document.documentElement.dataset.tint}
      className={`${nle ? "dark [color-scheme:dark]" : ""} select-none rounded-lg border bg-zinc-950 text-[11px] [&_button]:outline-none ${edit ? "border-violet-500 ring-2 ring-violet-500/40" : "border-zinc-800 dark:border-zinc-900"}`}>
      <div className="relative flex flex-wrap items-center gap-2 border-b border-zinc-800 px-2 py-1.5 text-[13px] text-zinc-500"
        // buttons here don't keep the focus (no ring left on them; Space and Delete stay the timeline's)
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).tagName === "INPUT") return;
          e.preventDefault();
          release();
        }}>
        <span title="Drag up to make the timeline taller, down to make it shorter"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            grow.current = { y0: e.clientY, h0: laneH };
            setHeights({}); // every lane follows the edge, the ones sized by hand too
          }}
          onPointerMove={(e) => {
            const g = grow.current;
            // the top edge follows the pointer: the height it gains is shared by the lanes
            if (g) keepLaneH(Math.round(Math.min(LANE_MAX, Math.max(28, g.h0 + (g.y0 - e.clientY) / Math.max(1, lanes.length)))));
          }}
          onPointerUp={() => (grow.current = null)}
          onPointerCancel={() => (grow.current = null)}
          className="absolute inset-x-0 -top-1 z-10 h-2 touch-none cursor-row-resize rounded-t-lg hover:bg-violet-500/50" />
        {onEdit && !nle && (
          // the way into editing: the bar's first and only filled button (pressed in = editing, with the ring around the timeline)
          <button onClick={() => { setEditing(!editing); setTool("select"); setHolePicked(false); }} aria-pressed={editing}
            title="Edit mode: drag items to move them (up or down for another layer), their edges to trim or extend; ⌘Z undoes"
            className={`flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1 font-semibold text-white shadow-sm ${editing ? "bg-violet-700 ring-2 ring-violet-400" : "bg-violet-600 hover:bg-violet-500"}`}>
            {editing ? <Check className="h-4 w-4" /> : <Pencil className="h-4 w-4" />} {editing ? "Done" : "Edit"}
          </button>
        )}
        <span className="font-mono text-zinc-300">{clock(headT)}.{String(Math.floor((headT % 1) * fps)).padStart(2, "0")}</span>
        <span className="truncate">{view.name}</span>
        {edit && history && (
          <div className="flex shrink-0 items-center gap-0.5">
            <button onClick={history.undo} disabled={!history.back} title="Undo (⌘Z)"
              className="flex items-center gap-1 rounded px-2 py-1 text-zinc-300 hover:bg-zinc-900 disabled:opacity-30">
              <Undo2 className="h-4 w-4" /> {history.back}
            </button>
            <button onClick={history.redo} disabled={!history.ahead} title="Redo (⇧⌘Z)"
              className="flex items-center gap-1 rounded px-2 py-1 text-zinc-300 hover:bg-zinc-900 disabled:opacity-30">
              <Redo2 className="h-4 w-4" /> {history.ahead}
            </button>
          </div>
        )}
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1">
          {onEdit && (
            <>
              {edit && holePicked && hole && (
                <button onClick={() => { onPlaceholder?.(null); setHolePicked(false); }} title="Remove this placeholder (Delete)" className={tbtn}>
                  <Trash2 className="h-4 w-4" /> Remove
                </button>
              )}
              {edit && !holePicked && sel && (
                <>
                  {sel.track === "V1" && onReframe && (rules?.reframe?.(sel) ?? true) && (
                    <button onClick={() => onReframe(sel)} title="Reframe: zoom and move the picture of this shot (or every shot framed like it)" className={tbtn}>
                      <Crop className="h-4 w-4" /> Reframe
                    </button>
                  )}
                  {sel.track === "V1" && onColor && (
                    <button onClick={() => onColor(sel)} title="Colour: grade this shot (or its take, or match the others to it)" className={tbtn}>
                      <Palette className="h-4 w-4" /> Colour
                    </button>
                  )}
                  {sel.track === "V1" && onFace && (
                    <button onClick={() => onFace(sel)} title="Face: how strong the face refinement is, on this frame" className={tbtn}>
                      <Smile className="h-4 w-4" /> Face
                    </button>
                  )}
                  <button onClick={() => removeToggle(group.length ? group : [sel])} title={editOf[sel.key]?.remove ? "Restore" : "Remove (Delete)"} className={tbtn}>
                    {editOf[sel.key]?.remove ? <Undo2 className="h-4 w-4" /> : <Trash2 className="h-4 w-4" />}
                    {editOf[sel.key]?.remove ? "Restore" : group.length > 1 ? `Remove ${group.length}` : "Remove"}
                  </button>
                </>
              )}
              {edit && (
                <div className="flex rounded border border-zinc-800 p-px">
                  <button onClick={() => setTool("select")} title="Select (A): drag to move, edges to trim"
                    className={`rounded p-1.5 ${tool !== "blade" && tool !== "slip" ? "bg-zinc-800 text-zinc-50" : "text-zinc-400 hover:text-zinc-200"}`}>
                    <MousePointer2 className="h-4 w-4" />
                  </button>
                  <button onClick={() => setTool(tool === "slip" ? "select" : "slip")}
                    title="Slip (Y): drag a B-roll clip or graphic sideways to play another part of it in the same spot"
                    className={`rounded p-1.5 ${tool === "slip" ? "bg-zinc-800 text-zinc-50" : "text-zinc-400 hover:text-zinc-200"}`}>
                    <MoveHorizontal className="h-4 w-4" />
                  </button>
                  <button onClick={() => setTool(tool === "blade" ? "select" : "blade")} title="Blade (B): click a clip to cut it there · W, C or ⌘B cuts at the playhead"
                    className={`rounded p-1.5 ${tool === "blade" ? "bg-zinc-800 text-zinc-50" : "text-zinc-400 hover:text-zinc-200"}`}>
                    <Scissors className="h-4 w-4" />
                  </button>
                </div>
              )}
              {edit && nle && (
                <div className="flex rounded border border-zinc-800 p-px">
                  {([["Overwrite", false, "Overwrite: a clip dragged or trimmed onto another cuts back what it lies over"],
                    ["Ripple", true, "Ripple: a clip made longer or shorter moves what follows it on its lane"]] as const).map(([label, on, tip]) => (
                    <button key={label} onClick={() => setRipple(on)} title={tip}
                      className={`rounded px-2 py-1 ${ripple === on ? "bg-zinc-800 text-zinc-50" : "text-zinc-400 hover:text-zinc-200"}`}>
                      {label}
                    </button>
                  ))}
                </div>
              )}
              {edit && (
                <button onClick={() => setSnapOn((v) => !v)} title={`Snapping ${snapOn ? "on" : "off"} (N)`}
                  className={`rounded p-1.5 ${snapOn ? "text-violet-300" : "text-zinc-600"} hover:bg-zinc-900`}>
                  <Magnet className="h-4 w-4" />
                </button>
              )}
              {edit && onPlaceholder && (
                <button onPointerDown={badgeDown} onPointerMove={badgeMove} onPointerUp={badgeUp}
                  onPointerCancel={() => { badgeFrom.current = null; setBadge(null); }}
                  onClick={(ev) => ev.detail === 0 && setTool(tool === "placeholder" ? "select" : "placeholder")}
                  title="Drag onto a B-roll, graphics or sound lane for a 5 s placeholder (or click, then draw one); then say what goes there"
                  className={`flex touch-none cursor-grab items-center gap-1 rounded px-2 py-1 ${tool === "placeholder" ? "bg-amber-400 text-black" : "text-zinc-300 hover:bg-zinc-900"}`}>
                  <SquareDashed className="h-4 w-4" /> Placeholder
                </button>
              )}
              <span className="mx-1 h-4 w-px bg-zinc-800" />
            </>
          )}
          <button aria-label="Reset the view" title="Reset the view: the whole version, layers back to their height" onClick={resetView} className={btn}>
            <RotateCcw className="h-4 w-4" />
          </button>
          <button aria-label="Zoom out (-)" disabled={zoom <= 1} onClick={() => zoomBy(1 / 1.5)} className={btn}>
            <Minus className="h-4 w-4" />
          </button>
          <input type="range" aria-label="Zoom" min={0} max={1000} value={zoomPos} disabled={maxZoom <= 1}
            onChange={(e) => zoomTo(Math.exp((Number(e.target.value) / 1000) * Math.log(maxZoom)))}
            // let go of the keys once used: ←/→ stay the timeline's (they zoomed instead)
            onPointerUp={(e) => e.currentTarget.blur()}
            className="hidden h-1 w-24 cursor-pointer accent-violet-500 outline-none sm:block" />
          <button aria-label="Zoom in (=)" disabled={zoom >= maxZoom} onClick={() => zoomBy(1.5)} className={btn}>
            <Plus className="h-4 w-4" />
          </button>
          <button onClick={() => zoomTo(1)} title="Fit the whole version (\)"
            className="w-10 rounded py-1 text-center tabular-nums hover:bg-zinc-900">{zoom < 10 ? zoom.toFixed(1).replace(/\.0$/, "") : Math.round(zoom)}×</button>
        </div>
      </div>
      {/* the frame the app's timelines share: the scroller, the content at the axis's width, the ruler's marks.
          On the ruler here: the Layer button, line markers, QA flags */}
      <TimelineFrame scroller={scroller} inner={inner} seconds={seconds} pps={pps} labelWidth={LW} right={RIGHT} rulerHeight={28} className={`rounded-b-[7px] [contain:inline-size] [&::-webkit-scrollbar-thumb]:!bg-zinc-600 ${TL_BED}`} stickyRuler={TL_RULER}
        content={{
          className: tool === "placeholder" && edit ? "cursor-crosshair" : drag?.kind === "pan" ? "cursor-grabbing" : "",
          onPointerDown: down, onPointerMove: move, onPointerUp: up, onPointerCancel: () => { hand.current = null; setDrag(null); }, onContextMenu: onContext,
          ...(onDropMedia ? {
            onDragOver: (e: React.DragEvent<HTMLDivElement>) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
              const at = dropOf(e);
              if (at.lane !== dropAt?.lane || at.frame !== dropAt?.frame) setDropAt(at);
            },
            onDragLeave: (e: React.DragEvent<HTMLDivElement>) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDropAt(null),
            onDrop: (e: React.DragEvent<HTMLDivElement>) => {
              e.preventDefault();
              setDropAt(null);
              onDropMedia(e.dataTransfer, dropOf(e));
            },
          } : {}),
        }}
        ruler={{ className: "cursor-ew-resize" }}
        rulerLabel={(
            <>
              {edit && layered && (
                <button data-menu onPointerDown={(e) => e.stopPropagation()} onClick={() => setLayerMenu((v) => !v)}
                  title="Add a video or audio layer"
                  className="flex items-center gap-0.5 rounded border border-zinc-700 px-1.5 py-0.5 text-[10px] text-zinc-200 hover:border-violet-500 hover:bg-zinc-900">
                  <Plus className="h-3 w-3" /> Layer
                </button>
              )}
              {edit && layerMenu && (
                <div data-menu className="absolute left-1 top-7 z-50 w-32 rounded-md border border-zinc-800 bg-zinc-950 py-1 shadow-xl"
                  onPointerDown={(e) => e.stopPropagation()}>
                  {(["V", "A"] as const).map((k) => (
                    <button key={k} onClick={() => { addLayer(k); setLayerMenu(false); }}
                      className="block w-full px-2 py-1 text-left text-zinc-200 hover:bg-zinc-900">{k === "V" ? "Video layer" : "Audio layer"}</button>
                  ))}
                </div>
              )}
            </>
        )}
        rulerChildren={(
            <>
              {(() => {
                // Cull off-screen markers and collapse dense overlapping labels into crisp ticks at wide zoom
                let lastLabelLeft = -Infinity;
                return view.markers.map((m) => {
                  const ml = x(m.frame);
                  if (ml + 140 < visLeft || ml > visRight) return null;
                  const bg = MARKER_COLOR[m.color ?? ""] ?? "#a1a1aa";
                  const dense = ml - lastLabelLeft < 28;
                  if (!dense) lastLabelLeft = ml;
                  return dense ? (
                    <span key={`${m.frame}-${m.name}`} title={m.name}
                      className="absolute bottom-0 h-2.5 w-[2px] rounded-t-sm opacity-85"
                      style={{ left: ml, background: bg }} />
                  ) : (
                    <span key={`${m.frame}-${m.name}`} title={m.name}
                      className="absolute bottom-0 flex h-3.5 max-w-[140px] items-center truncate rounded-sm px-1 text-[9px] font-medium text-black"
                      style={{ left: ml, background: bg }}>
                      {m.name}
                    </span>
                  );
                });
              })()}
              {showFlags && view.flags.map((f, i) => (
                <span key={i} title={`${f.check}: ${f.what}`} className="absolute top-2 h-2 rounded-full bg-red-500"
                  style={{ left: x(f.rec), width: Math.max(4, x(f.len ?? 1)) }} />
              ))}
              <div ref={headRuler} data-playhead className="pointer-events-none absolute inset-y-0 w-px bg-red-500" style={{ left: headT * pps }}>
                <div className="absolute -left-[7px] top-0 h-0 w-0 border-x-[7px] border-t-[10px] border-x-transparent border-t-red-500" />
              </div>
            </>
        )}>
          {lanes.map((t) => (
            <div key={t.id} className={`group/lane flex ${TL_LANE}`} style={{ height: heights[t.id] ?? laneH }}>
              <div className={`${TL_HEAD} flex items-center gap-1 pr-1 pl-2 text-zinc-400`} style={{ width: LW }} title={t.name}>
                <span className={`absolute inset-y-0 left-0 w-[3px] ${t.id[0] === "V" ? TL_STRIPE.video : TL_STRIPE.sound}`} />
                {t.id[0] === "A" && (
                  <span title="Drag to make this audio layer taller or shorter"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      e.currentTarget.setPointerCapture(e.pointerId);
                      resize.current = { lane: t.id, y0: e.clientY, h0: heights[t.id] ?? laneH };
                    }}
                    onPointerMove={(e) => {
                      const r = resize.current;
                      if (r) setHeights((h) => ({ ...h, [r.lane]: Math.round(Math.min(160, Math.max(28, r.h0 + e.clientY - r.y0))) }));
                    }}
                    onPointerUp={() => (resize.current = null)}
                    className="absolute inset-x-0 bottom-0 z-10 h-1.5 cursor-row-resize hover:bg-violet-500/50" />
                )}
                <span className={TL_BADGE}>{t.id}</span>
                <span className="truncate text-[9px]">{t.name}</span>
                {nle && edit && (() => {
                  const lock = locked.includes(t.id);
                  const on = items.filter((i) => (editOf[i.key]?.track ?? i.track) === t.id && !editOf[i.key]?.remove);
                  const offNow = (i: TimelineItem) => i.off || !!editOf[i.key]?.off;
                  const hidden = on.length > 0 && on.every(offNow);
                  const sound = t.id[0] === "A";
                  const Off = sound ? (hidden ? VolumeX : Volume2) : (hidden ? EyeOff : Eye);
                  const lb = "rounded p-0.5 hover:bg-zinc-800 disabled:opacity-30";
                  return (
                    <span className="ml-auto flex shrink-0 items-center" onPointerDown={(e) => e.stopPropagation()}>
                      {/^[VA][2-9]$/.test(t.id) && (
                        // switched off in the draft itself: only an edit made here can be undone
                        <button aria-label={`${sound ? "Mute" : "Hide"} ${t.id}`} disabled={!on.length || lock || (hidden && on.some((i) => i.off))}
                          title={sound ? (hidden ? "Muted: its clips are left out of the render" : "Mute: leave this lane's clips out of the render")
                            : (hidden ? "Hidden: its clips are left out of the render" : "Hide: leave this lane's clips out of the render")}
                          onClick={() => onEdit?.(on.filter((i) => !i.off).map((i) => [i, { off: !hidden || undefined }]))}
                          className={`${lb} ${hidden ? "text-amber-300" : ""}`}>
                          <Off className="h-3 w-3" />
                        </button>
                      )}
                      <button aria-label={`${lock ? "Unlock" : "Lock"} ${t.id}`} title={lock ? "Locked: nothing on this lane can be edited" : "Lock this lane"}
                        onClick={() => setLocked((l) => (lock ? l.filter((x) => x !== t.id) : [...l, t.id]))}
                        className={`${lb} ${lock ? "text-amber-300" : ""}`}>
                        {lock ? <Lock className="h-3 w-3" /> : <LockOpen className="h-3 w-3" />}
                      </button>
                    </span>
                  );
                })()}
                {edit && layered && t.id !== "V1" && t.id !== "A1" && (
                  <button aria-label={`Remove layer ${t.id}`} title="Remove this layer and what is on it"
                    onPointerDown={(e) => e.stopPropagation()} onClick={() => dropLayer(t.id)}
                    className="ml-auto hidden rounded text-zinc-500 hover:text-rose-400 group-hover/lane:block">
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
              <div data-lane={t.id} className={`relative flex-1 ${
                (drag?.kind === "item" && drag.lane === t.id && drag.lane !== drag.it.track) || badge?.lane === t.id || dropAt?.lane === t.id ? "bg-violet-500/10" : ""}`}>
                {dropAt?.lane === t.id && <span className="pointer-events-none absolute inset-y-0 z-20 w-0.5 bg-violet-400" style={{ left: x(dropAt.frame) }} />}
                {drag?.kind === "item" && drag.mode && drag.mode !== "move" && drag.moved && laneOf(drag.it) === t.id && (() => {
                  // all of its media while an edge or a slip is dragged: how far it can go
                  const v = shape(drag.it);
                  const span = editedSpan(drag.it, v);
                  const room = mediaRoom(drag.it, v);
                  const [pre, post] = [room.head - v.head, room.tail - v.tail];
                  const end = Number.isFinite(post) ? x(span.rec + span.len + post) : x(view.duration);
                  return (
                    <span className="pointer-events-none absolute inset-y-0 rounded-[3px] border border-dashed border-sky-300/70 bg-sky-300/10"
                      style={{ left: x(span.rec - pre), width: Math.max(2, end - x(span.rec - pre)) }} />
                  );
                })()}
                {items.filter((it) => laneOf(it) === t.id).map((it) => {
                  const e = editOf[it.key];
                  const v = shape(it);
                  const span = editedSpan(it, v);
                  const clipLeft = x(span.rec);
                  const clipW = Math.max(2, x(span.len) - 1);
                  const keepMounted = selected === it.key || picked.includes(it.key) || (drag?.kind === "item" && drag.it.key === it.key);
                  if (!keepMounted && (clipLeft + clipW < visLeft || clipLeft > visRight)) return null;
                  const changed = span.rec !== it.rec || span.len !== it.len || laneOf(it) !== it.track;
                  const blade = edit && tool === "blade";
                  const slipping = edit && tool === "slip" && editable(it, "slip");
                  const handles = (editable(it, "head") || editable(it, "tail")) && !blade && tool !== "slip";
                  // its own sound reaches under what its edges were pulled out to; the cut's sound only under its own span
                  const own = ownWave(it);
                  const laneData = t.id[0] === "A" ? (waves?.[t.id] ?? waves?.["*"]) : undefined;
                  let wave: { data: Float32Array; peak: number; fromSec: number; toSec: number; leftPx: number; widthPx: number } | null = null;
                  if (own?.length) {
                    const rate = peakRate(own);
                    const from = ((it.before ?? 0) + v.slip - v.head) / fps;
                    const [a, b] = [Math.max(0, from), Math.min(own.length / rate, from + span.len / fps)];
                    if (b > a) wave = { data: own, peak: peakOf(own), fromSec: a, toSec: b, leftPx: x((a - from) * fps), widthPx: x((b - a) * fps) };
                  } else if (laneData?.length) {
                    wave = { data: laneData, peak: peakOf(laneData), fromSec: it.rec / fps, toSec: (it.rec + it.len) / fps, leftPx: x(v.head), widthPx: x(it.len) };
                  }
                  return (
                    <button key={it.key} data-key={it.key}
                      title={`${it.label}${it.detail ? `\n${it.detail}` : ""}`}
                      // a click is handled on pointer up (a drag scrubs or edits); Enter / Space still select
                      onClick={(ev) => ev.detail === 0 && onSelect?.(it, edit)}
                      className={`group absolute inset-y-0.5 overflow-hidden rounded-[3px] border px-1 text-left text-[10px] leading-6 text-white ${
                        TL_CLIP[it.track[0] === "V" ? "video" : "sound"].box
                      } ${selected === it.key || picked.includes(it.key) || marked?.includes(it.key) ? "z-10 ring-2 ring-zinc-50" : e || changed ? "ring-1 ring-amber-400" : ""} ${
                        edit && it.track !== "V1" && it.track !== "A1" && !e?.remove ? "cursor-grab" : ""}`}
                      style={{ left: clipLeft, width: clipW, ...(e?.remove ? { background: REMOVED } : {}),
                        ...(it.off || e?.off ? { opacity: 0.35 } : {}),
                        ...(blade ? { cursor: RAZOR } : slipping ? { cursor: "ew-resize" } : {}) }}
                      onPointerLeave={() => blade && setBladeAt(null)}>
                      {blade && bladeAt?.key === it.key && (
                        <span className="pointer-events-none absolute inset-y-0 z-10 w-px bg-white shadow-[0_0_0_1px_rgba(0,0,0,0.6)]"
                          style={{ left: x(bladeAt.f - span.rec) }} />
                      )}
                      {wave && (
                        <ClipWaveCanvas
                          data={wave.data}
                          peak={wave.peak}
                          fromSec={wave.fromSec}
                          toSec={wave.toSec}
                          leftPx={wave.leftPx}
                          widthPx={wave.widthPx}
                          heightPx={heights[t.id] ?? laneH}
                          clipLeftPx={clipLeft}
                          visLeft={visLeft}
                          visRight={visRight}
                        />
                      )}
                      {v.head > 0 && <span className="pointer-events-none absolute inset-y-0 left-0" style={{ width: x(v.head), background: ADDED }} />}
                      {v.tail > 0 && <span className="pointer-events-none absolute inset-y-0 right-0" style={{ width: x(v.tail), background: ADDED }} />}
                      <span className={`relative block truncate ${e?.remove ? "line-through opacity-60" : ""}`}>
                        {it.label}{e?.zoom !== undefined ? ` → ${e.zoom.toFixed(2)}×` : ""}{e?.speed ? ` · ${Math.round(e.speed * 100)} %` : ""}
                        {!!v.slip && ` · slip ${v.slip > 0 ? "+" : "−"}${(Math.abs(v.slip) / fps).toFixed(2)} s`}
                      </span>
                      {!!pins?.[it.key] && (
                        <span title={onPin ? "Show its comment" : undefined}
                          onPointerDown={onPin ? (ev) => ev.stopPropagation() : undefined}
                          onClick={onPin ? (ev) => { ev.stopPropagation(); onPin(it.key); } : undefined}
                          className={`absolute right-0.5 top-0.5 z-10 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-amber-400 px-0.5 text-[9px] font-bold leading-none text-black ${
                            onPin ? "cursor-pointer hover:bg-amber-300 hover:ring-2 hover:ring-amber-200" : ""}`}>
                          {pins[it.key]}
                        </span>
                      )}
                      {handles && (
                        <>
                          {/* a short clip keeps a middle to grab and move */}
                          {editable(it, "head") && <span data-mode="head" className="absolute inset-y-0 left-0 cursor-ew-resize group-hover:bg-white/50" style={{ width: grip(span.len) }} />}
                          {editable(it, "tail") && <span data-mode="tail" className="absolute inset-y-0 right-0 cursor-ew-resize group-hover:bg-white/50" style={{ width: grip(span.len) }} />}
                        </>
                      )}
                    </button>
                  );
                })}
                {drag?.kind === "item" && drag.dup && drag.moved && (drag.lane ?? laneOf(drag.it)) === t.id && (
                  <span className="pointer-events-none absolute inset-y-0.5 z-20 rounded-[3px] border-2 border-dashed border-zinc-300 bg-zinc-500/20 text-[10px] leading-6 text-zinc-200"
                    style={{ left: x(spanOf(drag.it).rec + drag.df), width: Math.max(2, x(spanOf(drag.it).len) - 1) }}>
                    <span className="px-1">+ copy</span>
                  </span>
                )}
                {/* where an edited item was */}
                {(!!edits?.length || drag?.kind === "item") && items.filter((it) => it.track === t.id).map((it) => {
                  const span = editedSpan(it, shape(it));
                  const changed = span.rec !== it.rec || span.len !== it.len || laneOf(it) !== it.track;
                  return changed && (
                    <span key={`${it.key}-was`} className="pointer-events-none absolute inset-y-0.5 rounded-[3px] border border-dashed border-zinc-400/70"
                      style={{ left: x(it.rec), width: Math.max(2, x(it.len) - 1) }} />
                  );
                })}
                {holes.filter((p) => p.track === t.id).map((p) => {
                  const s = holeSpan(p);
                  const mine = p.id === "new";
                  const solid = p.look === "solid";
                  return (
                    <div key={p.id} data-ph={mine ? "" : undefined} data-sent={mine ? undefined : p.id} title={p.text || "Placeholder"}
                      className={`group absolute inset-y-0.5 z-10 overflow-hidden rounded-[3px] border border-dashed px-1 text-[10px] leading-6 ${
                        solid ? "border-white/60 text-white" : "border-amber-300 text-amber-200"} ${
                        p.look === "outline" ? "bg-transparent" : solid ? "" : "bg-amber-300/15"} ${
                        mine && edit ? "cursor-grab" : "cursor-pointer"} ${mine && holePicked ? "ring-2 ring-zinc-50" : ""}`}
                      style={{ left: x(s.rec), width: Math.max(4, x(s.len) - 1), ...(solid ? { background: `${p.color ?? "#6d28d9"}cc` } : {}) }}>
                      <span className="block truncate">{p.text || "Placeholder"}</span>
                      {mine && edit && (
                        <>
                          <span data-mode="head" className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize group-hover:bg-amber-200/60" />
                          <span data-mode="tail" className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize group-hover:bg-amber-200/60" />
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          {endF > view.duration && (
            <div title="Not rendered yet: made when the edits are" className="pointer-events-none absolute bottom-0 top-7 z-[4] border-l border-dashed border-amber-300/70"
              style={{ left: LW + x(view.duration), width: x(endF - view.duration), background: "repeating-linear-gradient(45deg, rgba(251,191,36,.10) 0 4px, transparent 4px 8px)" }} />
          )}
          {(() => {
            const band = drag?.kind === "range" && drag.moved ? [drag.f0 / fps, drag.f1 / fps] : range;
            if (!band) return null;
            const [a, b] = [Math.min(...band), Math.max(...band)];
            return (
              <div className="pointer-events-none absolute bottom-0 top-7 z-[5] border-x border-violet-400 bg-violet-500/15"
                style={{ left: LW + a * pps, width: Math.max(1, (b - a) * pps) }} />
            );
          })()}
          {/* the row stays at every zoom, its words from 30 px a second: coming and going, it moved the player above */}
          {view.words.length > 0 && (
            <div className="flex h-4">
              <div className={`${TL_HEAD} px-1.5 text-[9px] text-zinc-500`} style={{ width: LW }}>Words</div>
              <div className="relative flex-1">
                {pps >= 30 && view.words.map((w) => {
                  const wl = x(w.rs);
                  const ww = Math.max(8, x(w.re - w.rs));
                  if (wl + ww < visLeft || wl > visRight) return null;
                  return (
                    <span key={`${w.rs}-${w.t}`} className="absolute truncate text-[9px] leading-4 text-zinc-400"
                      style={{ left: wl, width: ww }}>{w.t}</span>
                  );
                })}
              </div>
            </div>
          )}
          <div ref={headLanes} className="pointer-events-none absolute bottom-0 top-7 z-30 w-px bg-red-500" style={{ left: LW + headT * pps }} />
      </TimelineFrame>
      {speedOf && (
        <SpeedBox speed={editOf[speedOf.key]?.speed ?? 1} min={50} max={200} hint="50 to 200: the shot and its voice together, what follows moves up."
          onPick={(s) => onEdit?.([[speedOf, { speed: s === 1 ? undefined : s }]])} onClose={() => setSpeedOf(null)} />
      )}
      {menu && (() => {
        const it = menu.it;
        const may = !!it;
        const lane = menu.lane && menu.lane !== "V1" && menu.lane !== "A1" ? menu.lane : undefined;
        const act = (fn: () => void) => () => {
          setMenu(null);
          fn();
        };
        const row = "block w-full px-3 py-1 text-left text-zinc-200 hover:bg-zinc-800 disabled:opacity-40";
        return (
          <div data-menu className="fixed z-50 w-52 rounded-md border border-zinc-800 bg-zinc-950 py-1 text-[12px] shadow-xl"
            style={{ left: Math.min(menu.x, window.innerWidth - 216), top: Math.min(menu.y, window.innerHeight - 280) }}>
            {menu.onHole && hole && <button className={row} onClick={act(() => { onPlaceholder?.(null); setHolePicked(false); })}>Remove placeholder</button>}
            {it && (
              <>
                <div className="truncate px-3 pb-1 pt-0.5 text-[10px] text-zinc-500">{it.track} · {it.label}</div>
                {!nle && <button className={row} onClick={act(() => onSelect?.(it, false))}>Comment on this</button>}
                {may && <button className={row} onClick={act(() => { setEditing(true); removeToggle(group.some((g) => g.key === it.key) ? group : [it]); })}>
                  {editOf[it.key]?.remove ? "Restore" : group.length > 1 && group.some((g) => g.key === it.key) ? `Remove ${group.length}` : "Remove"}</button>}
                {may && it.track !== "V1" && it.track !== "A1" && (
                  <>
                    <button className={row} onClick={act(() => {
                      if (!group.some((g) => g.key === it.key)) setPicked([it.key]);
                      const e = editOf[it.key];
                      setEditing(true);
                      if (group.some((g) => g.key === it.key)) copyGroup();
                      else setClip([{ it, off: 0, head: e?.head ?? 0, tail: e?.tail ?? 0, track: e?.track ?? it.track }]);
                    })}>Copy (⌘C)</button>
                    <button className={row} onClick={act(() => {
                      const e = editOf[it.key];
                      setEditing(true);
                      place([{ it, start: spanOf(it).rec + spanOf(it).len, head: e?.head ?? 0, tail: e?.tail ?? 0, track: e?.track ?? it.track }]);
                    })}>Duplicate after it</button>
                  </>
                )}
                {it.track === "V1" && onReframe && (rules?.reframe?.(it) ?? true) && <button className={row} onClick={act(() => { setEditing(true); onReframe(it); })}>Reframe…</button>}
                {it.track === "V1" && onColor && <button className={row} onClick={act(() => { setEditing(true); onColor(it); })}>Colour…</button>}
                {it.track === "V1" && onFace && <button className={row} onClick={act(() => { setEditing(true); onFace(it); })}>Face…</button>}
                {may && speedable(it) && <button className={row} disabled={!!speedOff(it)} title={speedOff(it)}
                  onClick={act(() => { setEditing(true); setSpeedOf(it); })}>Change Clip Speed… (R)</button>}
              </>
            )}
            {it && may && (
              <>
                <div className="my-1 border-t border-zinc-800" />
                <button className={row} onClick={act(() => { setEditing(true); splitAt([it], menu.f); })}>Split here</button>
                <button className={row} disabled={!(playF > spanOf(it).rec && playF < spanOf(it).rec + spanOf(it).len)}
                  onClick={act(() => { setEditing(true); splitAt([it], playF); })}>Split at the playhead (W)</button>
                <button className={row} onClick={act(() => { setEditing(true); trimTo([it], "head"); })}>Trim start to the playhead (Q)</button>
                <button className={row} onClick={act(() => { setEditing(true); trimTo([it], "tail"); })}>Trim end to the playhead (E)</button>
              </>
            )}
            {clip.length > 0 && (
              <button className={row} onClick={act(() => { setEditing(true); pasteAt(menu.f, menu.lane); })}>
                Paste here{clip.length > 1 ? ` (${clip.length})` : ""} (⌘V at the playhead)
              </button>
            )}
            {!it && lane && onPlaceholder && (
              <button className={row} onClick={act(() => {
                setEditing(true);
                onPlaceholder({ id: "new", track: lane, rec: Math.min(menu.f, Math.max(0, view.duration - DROP_LEN)), len: DROP_LEN, look: "card" });
                setHolePicked(true);
              })}>Add a placeholder here (5 s)</button>
            )}
            <div className="my-1 border-t border-zinc-800" />
            {layered && <button className={row} onClick={act(() => { setEditing(true); addLayer("V"); })}>Add a video layer</button>}
            {layered && <button className={row} onClick={act(() => { setEditing(true); addLayer("A"); })}>Add an audio layer</button>}
            {history && (
              <>
                <div className="my-1 border-t border-zinc-800" />
                <button className={row} disabled={!history.back} onClick={act(history.undo)}>Undo{history.back ? ` (${history.back})` : ""}</button>
                <button className={row} disabled={!history.ahead} onClick={act(history.redo)}>Redo{history.ahead ? ` (${history.ahead})` : ""}</button>
              </>
            )}
            {!nle && (
              <>
                <div className="my-1 border-t border-zinc-800" />
                <button className={row} onClick={act(() => { setEditing(!editing); setTool("select"); })}>{editing ? "Turn off Edit mode" : "Edit mode"}</button>
              </>
            )}
          </div>
        );
      })()}
      {badge && (
        <div className="pointer-events-none fixed z-50 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded border border-dashed border-amber-300 bg-amber-400/90 px-1.5 py-0.5 text-[11px] font-medium text-black shadow-lg"
          style={{ left: badge.x, top: badge.y }}>
          <SquareDashed className="h-3 w-3" /> {badge.lane ? `Placeholder on ${badge.lane}` : "Drop on a lane"}
        </div>
      )}

    </div>
  );
}

/** Where 0:00 and the end sit inside the timeline at 1× (its border included), for a bar above to line up. */
EditTimeline.inset = { left: LABEL_W + 1, right: RIGHT + 1 };
