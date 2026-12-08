import { Fragment, memo, useContext, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Eye, EyeOff, Lock, LockOpen, Rows3, SlidersHorizontal, Volume2, VolumeX, X, ZoomIn } from "lucide-react";
import { DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";
import { PointMenu, WHY } from "@/components/ui/point-menu";
import { TimelineFrame } from "@/components/timeline/TimelineFrame";
import { SNAP_PX, snapDelta } from "@/lib/clip-drag";
import { useTimeAxis } from "@/lib/use-time-axis";
import { KEY_PROPS, type KeyEase, type KeyProp } from "@contracts/editor";
import { addTrack, addTrackAt, boxPick, canDeleteTrack, copyOf, deleteEmptyTracks, deleteTrack, dropPlan, edgesOf, gapAt, endOf, find, isVideo, keepLooks, lengthOf, lookOn, markersOf, move, moveTarget, moveTrack, NO_MARKS, paste, rateStretch, roll, setFade, setItems, setMarker, slide, slip, timecode, trackNo, trackOrder, trim, withLinked, type Edge, type Gap, type NleItem, type NleTimeline, type NleTrack } from "@/lib/nle/model";
import { COMMANDS, runAll, type NleRun } from "@/lib/nle/commands";
import { keysIn, valueAt, valueOn } from "@/lib/nle/keyframes";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuRadioGroup, ContextMenuRadioItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { setTransition, TRANS_NAMES, transSpan } from "@/lib/nle/trans";
import { MARKER_HEX } from "./NleMarkerDialog";
import { dragging } from "@/lib/nle/drag";
import { cn } from "@/lib/utils";
import { drawWave, idleLevels, levels, serverWaveUrl, waveLevels, type Levels } from "@/lib/waveform";
import type { NleClock } from "@/lib/nle/audio";
import { thumbAt } from "@/lib/nle/thumbs";
import type { NleFile } from "./NlePlayer";
import { NleGate, Panel } from "./NleLayout";
import { Timecode } from "./NleViewer";

// The editor's timeline: track headers (name, lock, hide or mute, take off), the clips on their lanes, the ruler and the
// playhead. A drag shows its result live (`onLive`) and becomes one step of undo when let go (`onCommit`).
// Select tool: drag a clip to move it (onto any track of its kind; it overwrites what it lands on), ⌥ + drag to move a
// copy and leave it, an end to trim it, ⌥ + an end to roll the cut, a top corner to fade it in or out. Trim tool: drag a clip to slip it, an end to ripple-trim it, ⌥ + an end to roll.
// Blade tool: a click cuts the clip there. A drag on empty space draws a box: every clip it touches is picked (⇧ adds,
// ⌘ flips). With Linked Selection on, a click picks the clip with the clips linked to it (⌥-click: the one alone).
// Slide tool: drag a clip between its neighbours, they trim. Rate Stretch tool: drag an end, the clip's speed changes and it
// shows the same frames. A transition is a band over its cut: a double click picks it, its ends drag its length (as far as the
// clips' handles go: the end turns red where they stop it). Markers stand on the ruler: a click goes there, a drag moves
// one, a double click opens it.
// The picked clips show a ◆ at each keyframe along their bottom: a click goes there, a drag moves it in time, a right-click
// sets its ease or deletes it. A sound clip's volume line (its gain, or its keys) drags up and down; ⌥-click adds a key on it.
// A right-click on a track header opens the track menu (add, move, delete, lock); on a clip the clip menu (at a cut: Add
// Transition), on a gap the gap menu, on the ruler the ruler menu.
// The panel's title bar carries the editor's tools (`tools`, `end`) and the timeline's own: track height and zoom.

export type Tool = "select" | "trim" | "blade" | "slide" | "stretch";
/** what a right-click opened the editor's menu on: a clip (`cut`: the clip after the cut it was at), a gap, the ruler */
export type MenuAt = { x: number; y: number; on?: "clip" | "gap" | "ruler" | "lane" | "viewer"; cut?: string | null };

const LABEL_FULL = 152;
/** the smaller timeline's track heads: the track's name only */
const LABEL_COMPACT = 44;
const RULER_H = 30;
const HEIGHT_KEY = "ct-nle-track-height";
const LINKED_KEY = "ct-nle-linked-selection";
const readHeight = () => {
  try {
    const v = Number(localStorage.getItem(HEIGHT_KEY));
    return v >= 0.7 && v <= 2.5 ? v : 1;
  } catch {
    return 1;
  }
};
/** Each track's own height in px (a drag on its lower edge), before the height slider scales them all. */
const HEIGHTS_KEY = "ct-nle-track-heights";
const readHeights = (): Record<string, number> => {
  try {
    const v = JSON.parse(localStorage.getItem(HEIGHTS_KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};
const keep = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v));
  } catch {
    // not kept for next time
  }
};
/** Fallback cap for client-side whole-file video sound decode when no server-made peaks file is available. */
const VIDEO_SOUND_BYTES = 300e6;
/** Linked Selection (Resolve's chain button, ⇧⌘L): on unless turned off, kept for next time. */
export function useLinkedSelection(): [boolean, () => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(LINKED_KEY) !== "0";
    } catch {
      return true;
    }
  });
  return [on, () => setOn((v) => (keep(LINKED_KEY, v ? "0" : "1"), !v))];
}
const EDGE_PX = 6;
/** A drop of something whose length isn't known yet is drawn this long while it is dragged. */
const GHOST_SECONDS = 2;
/** The clips' pictures and waveforms are drawn for what shows and half a view either side, on a grid of this many px. */
const DRAW_GRID = 256;
const DAY = 24 * 3600;
const MAX_PPS = 600;
const MAX_PX = 16e6;

/** a sound clip's volume line, bottom to top, in dB (the Inspector's Volume range) */
const VOL_DB = [-60, 24] as const;
const VOL_SPAN = VOL_DB[1] - VOL_DB[0];
const dbText = (db: number) => `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`;
const EASES: [KeyEase, string][] = [["linear", "Linear"], ["ease", "Ease"], ["hold", "Hold"]];
const KEY_NAMES: Record<KeyProp, string> = { zoom: "Zoom", pan: "Position X", tilt: "Position Y", rot: "Rotation Angle", opacity: "Opacity", gain_db: "Volume" };

/** The registry's commands on clip `k` with the playhead at timeline frame `f` (fractional: a key under speed ≠ 1). */
const runAt = (tl: NleTimeline, k: string, f: number, list: NleRun[]) => runAll({ tl, sel: [k], playhead: f, marks: NO_MARKS }, list).tl;

/** The keys of `props` on clip `k` at timeline frame `from` moved to `to`, each with its value and ease (deleteKey, then key). */
function moveKeys(tl: NleTimeline, k: string, props: KeyProp[], from: number, to: number): NleTimeline {
  for (const prop of props) {
    const old = keysIn(tl, k, prop).find((x) => Math.abs(x.f - from) < 1e-2);
    if (!old) continue;
    tl = runAt(runAt(tl, k, from, [{ id: "deleteKey", params: { prop } }]), k, to, [{ id: "key", params: { prop, value: old.key[1], ease: old.key[2] } }]);
  }
  return tl;
}

/** The clip's keyframes as the timeline shows them: one ◆ a frame, with the props keyed there. */
const keyMarks = (tl: NleTimeline, k: string) => {
  const at = new Map<number, { f: number; props: KeyProp[]; ease: KeyEase }>();
  for (const prop of KEY_PROPS) for (const x of keysIn(tl, k, prop)) {
    const id = Math.round(x.f * 100);
    const m = at.get(id);
    if (m) m.props.push(prop);
    else at.set(id, { f: x.f, props: [prop], ease: x.key[2] });
  }
  return [...at.values()];
};

/** A sound clip's volume line as an SVG path over 0…1 of its width and height: its gain, or its keys eased between. */
function volLine(it: NleItem, fps: number, sfps: number): string {
  const len = Math.max(1, it.len);
  const fs = new Set([0, len]);
  const keys = (it.keys?.gain_db ?? []).map((k) => (k[0] - it.in) / ((it.speed ?? 1) * sfps / fps)).filter((f) => f > 0 && f < len);
  // a point just before each key draws a Hold's step; samples between keys draw an Ease's curve
  for (const f of keys) fs.add(f).add(Math.max(0, f - 1e-3));
  const at = [...fs].sort((a, b) => a - b);
  const pts = it.keys?.gain_db?.length ? at.flatMap((f, i) => (i ? Array.from({ length: 16 }, (_, n) => at[i - 1]! + ((f - at[i - 1]!) * (n + 1)) / 16) : [f])) : at;
  return pts.map((f, i) => {
    const db = Math.min(VOL_DB[1], Math.max(VOL_DB[0], valueAt(it, "gain_db", it.rec + f, fps, sfps)));
    return `${i ? "L" : "M"}${(f / len).toFixed(5)} ${(1 - (db - VOL_DB[0]) / VOL_SPAN).toFixed(4)}`;
  }).join("");
}

export interface LaneRect {
  id: string;
  top: number;
  bottom: number;
}

/** Capture all track lanes' vertical bounding rects once at pointerdown (no elementFromPoint on every pixel). */
export function captureLaneRects(root: ParentNode | null): LaneRect[] {
  if (!root) return [];
  const lanes: LaneRect[] = [];
  for (const el of root.querySelectorAll<HTMLElement>("[data-lane]")) {
    const id = el.dataset.lane;
    if (!id) continue;
    const r = el.getBoundingClientRect();
    lanes.push({ id, top: r.top, bottom: r.bottom });
  }
  return lanes;
}

/** Find which track lane contains clientY (adjusted for scroll delta since pointerdown). */
export function laneAtY(lanes: readonly LaneRect[], clientY: number, scrollDeltaY = 0, preferTrack?: string): string | null {
  const y = clientY + scrollDeltaY;
  if (preferTrack) {
    const cur = lanes.find((l) => l.id === preferTrack);
    if (cur && y >= cur.top && y <= cur.bottom) return cur.id;
  }
  for (let i = 0; i < lanes.length; i++) {
    const l = lanes[i]!;
    if (y >= l.top && y <= l.bottom) return l.id;
  }
  return null;
}

export interface DragSnapKey {
  deltaFrame: number;
  targetTrack: string | null;
  copy: boolean;
  roll?: boolean;
}

/** Skip drag preview recomputation & setLive when the snapped target hasn't changed since the previous frame. */
export function sameDragSnap(a: DragSnapKey | null, b: DragSnapKey): boolean {
  return !!a && a.deltaFrame === b.deltaFrame && a.targetTrack === b.targetTrack && a.copy === b.copy && !!a.roll === !!b.roll;
}

type DragSample = { clientX: number; clientY: number; altKey: boolean };

type Drag = {
  key: string;
  track: string;
  grip: "body" | "head" | "tail" | "fade-head" | "fade-tail" | "trans-head" | "trans-tail";
  /** a fade drag: the fade it started from; a transition's end: its length */
  f0?: number;
  /** a transition's end dragged past where the handles let it go */
  clamped?: boolean;
  /** an ⌥-drag: the copy's clips, picked when let go */
  copy?: string[];
  /** stable keys reused across ⌥-drag preview frames so copied <Clip> nodes don't unmount/remount */
  copyKeys?: string[];
  /** cached clipboard payload and earliest rec frame for ⌥-drag */
  baseCopy?: { track: string; item: NleItem }[];
  baseMinRec: number;
  /** cached clip item from base timeline */
  it: NleItem;
  /** cached snap targets computed lazily the first time snap is true during the drag */
  targets: number[] | null;
  /** cached track lane rects captured once at pointerdown */
  lanes: LaneRect[];
  /** visible vertical lane band inside the scroller (below sticky ruler) captured at pointerdown */
  laneBand: [number, number] | null;
  /** scroller.scrollTop at pointerdown so vertical scroll during drag stays accurate */
  scrollTop0: number;
  /** last applied snapped drag target for deduplication */
  lastSnap: DragSnapKey | null;
  x0: number;
  base: NleTimeline;
  moved: boolean;
  next: NleTimeline;
  keys: string[];
};

export const NleTracks = memo(function NleTracks({
  tl, time: paused, clock, selected, tool, snap, marks, onSeek, onSelect, onLive, onCommit, onBlade, onDrop, onMenu, onTrack, onLowerUnderVoice, nameOf, zoomKeys, fileOf, tools, end, linkedSelection = true, gap = null, onGap,
  trans = null, onTrans, onMarker, lane, cached, compact = false,
}: {
  tl: NleTimeline;
  /** the playhead at rest (a pause, a seek): a new one draws the timeline again */
  time: number;
  /** the playhead while it plays: moves the playhead lines and the ruler's timecode, never the rest */
  clock: NleClock;
  selected: string[];
  tool: Tool;
  snap: boolean;
  marks: [number | null, number | null];
  onSeek: (t: number) => void;
  onSelect: (keys: string[]) => void;
  onLive: (tl: NleTimeline | null) => void;
  onCommit: (tl: NleTimeline, label?: string) => void;
  onBlade: (frame: number, key: string) => void;
  onDrop?: (dt: DataTransfer, at: { track: string; frame: number }) => void;
  onMenu: (at: MenuAt, key: string) => void;
  onTrack: (id: string, patch: Partial<Omit<NleTrack, "items">>) => void;
  /** a sound track menu's Lower Under Voice… (NleSound.tsx) */
  onLowerUnderVoice?: (track: string) => void;
  nameOf: (it: NleItem) => string;
  /** the timeline's zoom keys (= - \), for the editor's key handler */
  zoomKeys: MutableRefObject<((e: KeyboardEvent) => boolean) | null>;
  /** a source's file here (the player's): sound clips show its waveform, video clips its pictures */
  /** `clip`: the clip it is for (its own processing can pick another file of its source) */
  fileOf?: (src: string, clip?: string) => NleFile | null;
  /** the editor's tools, at the start of the title bar */
  tools?: ReactNode;
  /** at its end, before the track height and zoom (what the save says, Save) */
  end?: ReactNode;
  /** Resolve's Linked Selection: a click picks the clip and the clips linked to it */
  linkedSelection?: boolean;
  /** the gap picked by a click on empty space (ripple deleted with the delete keys) */
  gap?: Gap | null;
  onGap?: (g: Gap | null) => void;
  /** the picked transition: the clip after its cut (a double click on a band picks it) */
  trans?: string | null;
  onTrans?: (key: string) => void;
  /** a double click on a marker (its frame): open it */
  onMarker?: (frame: number) => void;
  /** a lane under the video tracks: its head, and what is on it at `pps` pixels a second */
  lane?: { head: ReactNode; body: (pps: number) => ReactNode };
  /** the render bar: the V1 ranges [rec, len] a render takes from the render cache (lib/nle/cache.ts), green under the ruler */
  cached?: readonly (readonly [number, number])[];
  /** smaller (the editor beside the chats): only the tracks with clips on them, slim heads with the track's name only,
   *  no track height; every edit by mouse works as on the full one */
  compact?: boolean;
}) {
  const LABEL_W = compact ? LABEL_COMPACT : LABEL_FULL;
  const gate = useContext(NleGate);
  const fps = tl.timeline.fps;
  const content = lengthOf(tl) / fps;
  const drag = useRef<Drag | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const time = clock.now();
  // no end: the timeline runs for a day, it opens on (and \ fits) what is on it
  const axis = useTimeAxis({ scroller, seconds: DAY, left: LABEL_W, maxPps: MAX_PPS, now: () => clock.now(), fit: Math.max(10, content * 1.04 + 1), minPps: 0.001 });
  // a browser can't lay out a box much over 30 million px: zoomed in close, the content is drawn for as many hours as
  // fit in 16 million (7 h at a frame's closest), and always past what is on it and the playhead
  const shown = Math.min(DAY, Math.max(MAX_PX / axis.pps, content + 3600, time + 60));
  zoomKeys.current = axis.key;
  const pps = axis.pps;
  // what the clips' pictures and waveforms are drawn for: the zoom and the view once a zoom stops (until then the drawn
  // pictures stretch with their clips, so a zoom step only moves boxes), and the view again once a scroll has gone half
  // a view or stops
  const [view, setView] = useState({ pps: 0, left: 0, width: 0 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const ppsRef = useRef(pps);
  ppsRef.current = pps;
  const takeView = useRef(() => {});
  takeView.current = () => {
    const el = scroller.current;
    if (el) setView({ pps: ppsRef.current, left: el.scrollLeft, width: el.clientWidth });
  };
  useEffect(() => {
    const t = setTimeout(() => takeView.current(), viewRef.current.pps ? 120 : 0);
    return () => clearTimeout(t);
  }, [pps]);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const on = () => {
      clearTimeout(t);
      if (Math.abs(el.scrollLeft - viewRef.current.left) > el.clientWidth / 2) takeView.current();
      else t = setTimeout(() => takeView.current(), 120);
    };
    el.addEventListener("scroll", on, { passive: true });
    return () => {
      el.removeEventListener("scroll", on);
      clearTimeout(t);
    };
  }, []);
  // the playhead kept in view while it moves, and its lines moved, on the clock (nothing else draws again while it plays)
  const follow = useRef(axis.follow);
  follow.current = axis.follow;
  const rulerHead = useRef<HTMLDivElement>(null);
  const laneHead = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- on the time at rest alone
  useEffect(() => follow.current(clock.now()), [paused]);
  useEffect(() => clock.subscribe((t) => {
    const x = t * ppsRef.current;
    // a transform, not `left`: follow() reads the scroller's width next, which would lay the page out again every frame
    if (rulerHead.current) rulerHead.current.style.transform = `translateX(${x}px)`;
    if (laneHead.current) laneHead.current.style.transform = `translateX(${LABEL_W + x}px)`;
    follow.current(t);
  }), [clock]);
  const [scale, setScale] = useState(readHeight);
  const [heights, setHeights] = useState(readHeights);
  const laneH = (id: string) => Math.round((heights[id] ?? (isVideo(id) ? 54 : 40)) * scale);
  const keepHeight = (v: number) => {
    setScale(v);
    keep(HEIGHT_KEY, String(v));
  };
  // a drag on a track's lower edge sets its height; a double click puts it back
  const sizing = useRef<{ id: string; y0: number; h0: number } | null>(null);
  const sizeTrack = (id: string, h: number | null) => setHeights((all) => {
    const next = { ...all };
    if (h === null) delete next[id];
    else next[id] = Math.max(18, Math.min(400, h / scale));
    return next;
  });
  useEffect(() => keep(HEIGHTS_KEY, heights), [heights]);
  // the middle button drags the view, left and right and up and down
  const pan = useRef<{ x0: number; y0: number; left0: number; top0: number } | null>(null);
  const every = useMemo(() => trackOrder(tl), [tl]);
  // a track a drag is emptying stays until the drop: the rows under the pointer never move mid-drag
  const held = drag.current?.base ?? tl;
  const used = every.filter((id) => tl.tracks[id].items.length || held.tracks[id]?.items.length);
  const order = compact && used.length ? used : every;
  const picked = useMemo(() => new Set(selected), [selected]);

  const frameAt = (clientX: number) => {
    const r = inner.current!.getBoundingClientRect();
    return Math.max(0, Math.round(((clientX - r.left - LABEL_W) / pps) * fps));
  };

  /** Capture drag-invariant data (lane rects, snap targets, base item) once at pointerdown instead of per mousemove pixel. */
  const makeDrag = (params: {
    key: string;
    track: string;
    grip: Drag["grip"];
    x0: number;
    keys: string[];
    f0?: number;
  }): Drag | null => {
    const it = tl.tracks[params.track]?.items.find((i) => i._k === params.key);
    if (!it) return null;
    const linked = new Set(withLinked(tl, params.keys));
    const baseMinRec = linked.size
      ? Math.min(...[...linked].map((k) => find(tl, k)?.item.rec ?? it.rec))
      : it.rec;
    const sr = scroller.current?.getBoundingClientRect();
    const laneBand: [number, number] | null = sr ? [sr.top + RULER_H, sr.bottom] : null;
    return {
      key: params.key,
      track: params.track,
      grip: params.grip,
      f0: params.f0,
      x0: params.x0,
      base: tl,
      moved: false,
      next: tl,
      keys: params.keys,
      it,
      targets: null,
      baseMinRec,
      lanes: captureLaneRects(inner.current),
      laneBand,
      scrollTop0: scroller.current?.scrollTop ?? 0,
      lastSnap: null,
    };
  };

  const down = (e: ReactPointerEvent, key: string, track: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (tool === "blade") {
      const f = frameAt(e.clientX);
      const ph = Math.round(clock.now() * fps);
      onBlade(snap && Math.abs(f - ph) * (pps / fps) < SNAP_PX ? ph : f, key);
      return;
    }
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    // a clip a few px wide (zoomed far out) is moved by its middle half, its ends are the quarters
    const edge = Math.min(EDGE_PX, box.width / 4);
    const grip = e.clientX - box.left < edge ? "head" : box.right - e.clientX < edge ? "tail" : "body";
    // Linked Selection: the clip with its linked clips (its picture and its sound); ⌥: the one clip alone
    const group = linkedSelection && !e.altKey ? withLinked(tl, [key]) : [key];
    if (e.shiftKey || e.metaKey) {
      onSelect(selected.includes(key) ? selected.filter((k) => !group.includes(k)) : [...new Set([...selected, ...group])]);
      return;
    }
    const keys = selected.includes(key) && !e.altKey ? selected : group;
    if (keys !== selected) onSelect(keys);
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    drag.current = makeDrag({ key, track, grip, x0: e.clientX, keys });
  };
  // a clip's top corner: its fade in (head) or out (tail), this clip alone
  const fade = (e: ReactPointerEvent, key: string, track: string, edge: Edge) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const it = tl.tracks[track].items.find((i) => i._k === key);
    if (!it) return;
    if (!selected.includes(key)) onSelect([key]);
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    drag.current = makeDrag({
      key,
      track,
      grip: edge === "head" ? "fade-head" : "fade-tail",
      f0: (edge === "head" ? it.fade_in : it.fade_out) ?? 0,
      x0: e.clientX,
      keys: [key],
    });
  };
  const menu = (e: ReactMouseEvent, key: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (!selected.includes(key)) onSelect(linkedSelection ? withLinked(tl, [key]) : [key]);
    // near an end where another clip meets it: that cut (the clip after it)
    const hit = find(tl, key);
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const near = Math.min(2 * EDGE_PX, box.width / 4);
    const items = hit ? tl.tracks[hit.track].items : [];
    const cut = !hit ? null
      : e.clientX - box.left < near && items.some((x) => endOf(x) === hit.item.rec) ? key
      : box.right - e.clientX < near ? items.find((x) => x.rec === endOf(hit.item))?._k ?? null : null;
    onMenu({ x: e.clientX, y: e.clientY, on: "clip", cut }, key);
  };
  // a transition's band: its end drags its length (a double click picks it)
  const [clampedKey, setClampedKey] = useState<string | null>(null);
  const transDown = (e: ReactPointerEvent, it: NleItem, track: string, edge: Edge | null) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (!edge || tl.tracks[track].locked) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    drag.current = makeDrag({
      key: it._k!,
      track,
      grip: edge === "head" ? "trans-head" : "trans-tail",
      f0: it.trans!.len,
      x0: e.clientX,
      keys: [],
    });
  };
  // a marker on the ruler: a click puts the playhead on it, a drag moves it (one step when let go)
  const mdrag = useRef<{ frame: number; x0: number; base: NleTimeline; next: NleTimeline; moved: boolean } | null>(null);
  const marker = {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>, frame: number) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      mdrag.current = { frame, x0: e.clientX, base: tl, next: tl, moved: false };
    },
    onPointerMove: (e: ReactPointerEvent) => {
      const m = mdrag.current;
      if (!m) return;
      e.stopPropagation();
      if (!m.moved && Math.abs(e.clientX - m.x0) < 3) return;
      m.moved = true;
      m.next = setMarker(m.base, m.frame, { frame: m.frame + Math.round(((e.clientX - m.x0) / pps) * fps) });
      onLive(m.next);
    },
    onPointerUp: (e: ReactPointerEvent) => {
      const m = mdrag.current;
      mdrag.current = null;
      if (!m) return;
      e.stopPropagation();
      if (!m.moved) return onSeek(m.frame / fps);
      onLive(null);
      if (m.next !== m.base) onCommit(m.next);
    },
  };
  // a ◆ on a picked clip: a click puts the playhead on it, a drag moves its keys in time (one step when let go)
  const kdrag = useRef<{ k: string; f: number; props: KeyProp[]; lo: number; hi: number; x0: number; base: NleTimeline; next: NleTimeline; moved: boolean } | null>(null);
  const keyMark = {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>, it: NleItem, f: number, props: KeyProp[]) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      kdrag.current = { k: it._k!, f, props, lo: it.rec, hi: endOf(it) - 1, x0: e.clientX, base: tl, next: tl, moved: false };
    },
    onPointerMove: (e: ReactPointerEvent) => {
      const m = kdrag.current;
      if (!m) return;
      e.stopPropagation();
      if (!m.moved && Math.abs(e.clientX - m.x0) < 3) return;
      m.moved = true;
      const to = Math.min(m.hi, Math.max(m.lo, m.f + Math.round(((e.clientX - m.x0) / pps) * fps)));
      m.next = to === m.f ? m.base : moveKeys(m.base, m.k, m.props, m.f, to);
      onLive(m.next);
    },
    onPointerUp: (e: ReactPointerEvent) => {
      const m = kdrag.current;
      kdrag.current = null;
      if (!m) return;
      e.stopPropagation();
      if (!m.moved) return onSeek(Math.round(m.f) / fps);
      onLive(null);
      if (m.next !== m.base) onCommit(m.next, COMMANDS.key.title);
    },
  };
  // a sound clip's volume line: a drag sets its gain, or (keyed) the key nearest the pointer; ⌥-click adds a key there
  const vdrag = useRef<{ k: string; f: number | null; db0: number; y0: number; body: number; base: NleTimeline; next: NleTimeline } | null>(null);
  const [volTip, setVolTip] = useState<{ k: string; db: number } | null>(null);
  const vol = (e: ReactPointerEvent, k: string, track: string, body: number) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const hit = find(tl, k);
    if (!hit || tl.tracks[track].locked) return;
    const f = frameAt(e.clientX);
    if (e.altKey) return onCommit(runAt(tl, k, f, [{ id: "key", params: { prop: "gain_db" } }]), COMMANDS.key.title);
    if (!selected.includes(k)) onSelect([k]);
    // keyed: the key nearest the pointer, or (none on the clip) a new one where it is
    const near = keysIn(tl, k, "gain_db").sort((a, b) => Math.abs(a.f - f) - Math.abs(b.f - f))[0];
    const at = hit.item.keys?.gain_db?.length ? near?.f ?? f : null;
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    vdrag.current = { k, f: at, db0: at === null ? hit.item.gain_db ?? 0 : valueOn(tl, k, "gain_db", at), y0: e.clientY, body, base: tl, next: tl };
    setVolTip({ k, db: vdrag.current.db0 });
  };
  const volMove = (e: ReactPointerEvent) => {
    const v = vdrag.current;
    if (!v) return;
    e.stopPropagation();
    const db = Math.min(VOL_DB[1], Math.max(VOL_DB[0], Math.round((v.db0 - ((e.clientY - v.y0) * VOL_SPAN) / Math.max(1, v.body)) * 10) / 10));
    v.next = v.f === null ? setItems(v.base, [v.k], { gain_db: db || undefined }) : runAt(v.base, v.k, v.f, [{ id: "key", params: { prop: "gain_db", value: db } }]);
    setVolTip({ k: v.k, db });
    onLive(v.next);
  };
  const volUp = (e: ReactPointerEvent) => {
    const v = vdrag.current;
    vdrag.current = null;
    if (!v) return;
    e.stopPropagation();
    setVolTip(null);
    if (v.next === v.base) return;
    onLive(null);
    onCommit(v.next, "Volume");
  };
  // the clips call through this (one object for good), so a clip that didn't change isn't drawn again
  const ctl = useRef<Ctl>(null!);
  ctl.current = { down, fade, menu, vol, volMove, volUp };

  // a box drawn on empty space: every clip it touches on the tracks it spans (Resolve's), live while it is drawn
  const boxEl = useRef<HTMLDivElement>(null);
  const boxing = useRef<{ x0: number; y0: number; cx: number; lane: string | null; base: string[]; how: "set" | "add" | "flip"; moved: boolean; last: string } | null>(null);
  const startBox = (e: ReactPointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("[data-head]")) return;
    if (tool !== "select") return void (tool === "trim" && !e.shiftKey && onSelect([]));
    const r = inner.current!.getBoundingClientRect();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const how = e.metaKey ? "flip" : e.shiftKey ? "add" : "set";
    boxing.current = { x0: e.clientX - r.left, y0: e.clientY - r.top, cx: e.clientX, lane: (e.target as HTMLElement).closest<HTMLElement>("[data-lane]")?.dataset.lane ?? null, base: how === "set" ? [] : selected, how, moved: false, last: "" };
    // a plain click on empty space lets go of the selection
    if (how === "set" && selected.length) onSelect([]);
  };
  const drawBox = (e: ReactPointerEvent) => {
    const b = boxing.current!;
    const r = inner.current!.getBoundingClientRect();
    const [x, y] = [e.clientX - r.left, e.clientY - r.top];
    if (!b.moved && Math.hypot(x - b.x0, y - b.y0) < 3) return;
    b.moved = true;
    const [l, t, w, h] = [Math.min(x, b.x0), Math.min(y, b.y0), Math.abs(x - b.x0), Math.abs(y - b.y0)];
    const el = boxEl.current;
    if (el) Object.assign(el.style, { display: "block", left: `${l}px`, top: `${t}px`, width: `${w}px`, height: `${h}px` });
    const lanes = [...inner.current!.querySelectorAll<HTMLElement>("[data-lane]")].filter((n) => {
      const lr = n.getBoundingClientRect();
      return lr.bottom - r.top > t && lr.top - r.top < t + h;
    }).map((n) => n.dataset.lane!);
    const hits = boxPick(tl, lanes, ((l - LABEL_W) / pps) * fps, ((l + w - LABEL_W) / pps) * fps);
    const next = b.how === "set" ? hits
      : b.how === "add" ? [...new Set([...b.base, ...hits])]
      : [...b.base.filter((k) => !hits.includes(k)), ...hits.filter((k) => !b.base.includes(k))];
    const id = next.join();
    if (id !== b.last) onSelect(next);
    b.last = id;
  };

  const dragRaf = useRef(0);
  const pendingMove = useRef<DragSample | null>(null);
  const applyDragMoveRef = useRef<(sample: DragSample) => void>(() => {});

  useEffect(() => () => {
    if (dragRaf.current) {
      cancelAnimationFrame(dragRaf.current);
      dragRaf.current = 0;
    }
  }, []);

  const applyDragMove = (sample: DragSample) => {
    const d = drag.current;
    if (!d) return;
    const px = sample.clientX - d.x0;
    const scrollDeltaY = (scroller.current?.scrollTop ?? d.scrollTop0) - d.scrollTop0;
    const inBand = !d.laneBand || (sample.clientY >= d.laneBand[0] && sample.clientY <= d.laneBand[1]);
    const to = inBand ? laneAtY(d.lanes, sample.clientY, scrollDeltaY, d.track) : null;
    if (!d.moved && Math.abs(px) < 3 && (d.grip !== "body" || !to || to === d.track)) return;
    let df = Math.round((px / pps) * fps);
    const it = d.it;
    const getTargets = () => {
      if (d.targets === null) {
        const linked = new Set(withLinked(d.base, d.keys));
        d.targets = [...edgesOf(d.base, linked), Math.round(clock.now() * fps), ...marks.filter((m): m is number => m !== null)];
      }
      return d.targets;
    };
    const tol = (SNAP_PX / pps) * fps;
    const roll_ = sample.altKey && d.grip !== "body";

    // Compute snapped delta and normalized target track before cloning so identical snapped frames are skipped
    let snapKey: DragSnapKey;
    if (d.grip === "fade-head" || d.grip === "fade-tail" || d.grip === "trans-head" || d.grip === "trans-tail") {
      snapKey = { deltaFrame: df, targetTrack: d.track, copy: false };
    } else if (d.grip === "body" && tool === "slide") {
      if (snap) df = snapDelta([it.rec, endOf(it)], df, getTargets(), tol);
      snapKey = { deltaFrame: df, targetTrack: d.track, copy: false };
    } else if (d.grip === "body" && tool !== "trim") {
      if (snap) df = snapDelta([it.rec, endOf(it)], df, getTargets(), tol);
      const lane = to && to !== d.track && isVideo(to) === isVideo(d.track) && !d.base.tracks[to]?.locked ? to : d.track;
      snapKey = { deltaFrame: df, targetTrack: lane, copy: sample.altKey };
    } else if (d.grip === "body") {
      snapKey = { deltaFrame: df, targetTrack: d.track, copy: false };
    } else {
      if (snap) df = snapDelta([d.grip === "head" ? it.rec : endOf(it)], df, getTargets(), tol);
      snapKey = { deltaFrame: df, targetTrack: d.track, copy: false, roll: roll_ };
    }

    if (sameDragSnap(d.lastSnap, snapKey)) return;
    d.lastSnap = snapKey;

    let next = d.base;
    d.copy = undefined;
    if (d.grip === "fade-head" || d.grip === "fade-tail") {
      next = setFade(d.base, d.key, d.grip === "fade-head" ? "head" : "tail", d.f0! + (d.grip === "fade-head" ? df : -df));
    } else if (d.grip === "trans-head" || d.grip === "trans-tail") {
      // a centred one grows both ways, so its end moves half as far as its length changes
      const t = it.trans!;
      const want = Math.max(1, d.f0! + (d.grip === "trans-tail" ? df : -df) * (t.at === "center" ? 2 : 1));
      next = setTransition(d.base, d.key, { len: want });
      const clamped = (find(next, d.key)?.item.trans?.len ?? 0) < want;
      if (clamped !== !!d.clamped) setClampedKey(clamped ? d.key : null);
      d.clamped = clamped;
    } else if (d.grip === "body" && tool === "slide") {
      next = slide(d.base, d.key, df);
    } else if (d.grip === "body" && tool !== "trim") {
      if (sample.altKey) {
        // ⌥: a copy moves, the clips stay (onto the track it is over when it is one of its kind and open)
        const lane = snapKey.targetTrack ?? d.track;
        const baseCopy = d.baseCopy ?? (d.baseCopy = copyOf(d.base, d.keys));
        // the copy looks as the clip does, on whichever track it lands (lookOn)
        const clip = baseCopy.map((c) => (c.track === d.track ? { track: lane, item: lookOn(d.base, c.item, c.track, lane) } : c));
        const got = paste(d.base, clip, Math.max(0, d.baseMinRec + df));
        // Keep stable React keys across drag preview frames so copied <Clip> nodes never unmount/remount mid-drag
        if (!d.copyKeys || d.copyKeys.length !== got.keys.length) {
          d.copyKeys = got.keys;
        } else {
          const remap = new Map(got.keys.map((k, idx) => [k, d.copyKeys![idx]!]));
          for (const tr of Object.values(got.tl.tracks)) {
            for (const item of tr.items) {
              const stable = item._k ? remap.get(item._k) : undefined;
              if (stable) item._k = stable;
            }
          }
        }
        next = got.tl;
        d.copy = d.copyKeys;
      } else next = keepLooks(d.base, move(d.base, d.keys, df, to ? { from: d.track, to } : undefined));
    } else if (d.grip === "body") {
      next = slip(d.base, d.key, -df);
    } else if (roll_) {
      // the cut at the clip's start is the end of the clip before it
      const prev = d.grip === "head" ? d.base.tracks[d.track].items.find((x) => endOf(x) === it.rec) : it;
      next = prev ? roll(d.base, prev._k!, df) : d.base;
    } else if (tool === "stretch") {
      next = rateStretch(d.base, d.key, d.grip, df);
    } else {
      next = trim(d.base, d.key, d.grip, df, tool === "trim");
    }
    d.moved = true;
    d.next = next;
    onLive(next);
  };
  applyDragMoveRef.current = applyDragMove;

  const flushDragRaf = () => {
    dragRaf.current = 0;
    const sample = pendingMove.current;
    pendingMove.current = null;
    if (sample && drag.current) {
      applyDragMoveRef.current(sample);
      dragRaf.current = requestAnimationFrame(flushDragRaf);
    }
  };

  const moveTo = (e: ReactPointerEvent) => {
    const p = pan.current;
    const el = scroller.current;
    if (p && el) {
      el.scrollLeft = p.left0 - (e.clientX - p.x0);
      el.scrollTop = p.top0 - (e.clientY - p.y0);
      return;
    }
    if (boxing.current) return drawBox(e);
    if (!drag.current) return;
    const sample: DragSample = { clientX: e.clientX, clientY: e.clientY, altKey: e.altKey };
    if (dragRaf.current === 0) {
      pendingMove.current = null;
      applyDragMoveRef.current(sample);
      dragRaf.current = requestAnimationFrame(flushDragRaf);
    } else {
      pendingMove.current = sample;
    }
  };

  const up = () => {
    pan.current = null;
    if (boxing.current) {
      const b = boxing.current;
      // a plain click on empty space picks the gap there (Resolve's), a box or a click elsewhere lets it go
      const lane = !b.moved && b.how === "set" ? b.lane : null;
      onGap?.(lane ? gapAt(tl, lane, frameAt(b.cx)) : null);
      boxing.current = null;
      if (boxEl.current) boxEl.current.style.display = "none";
    }
    if (dragRaf.current) {
      cancelAnimationFrame(dragRaf.current);
      dragRaf.current = 0;
    }
    if (pendingMove.current && drag.current) {
      const sample = pendingMove.current;
      pendingMove.current = null;
      applyDragMoveRef.current(sample);
    } else {
      pendingMove.current = null;
    }
    const d = drag.current;
    drag.current = null;
    if (d?.clamped) setClampedKey(null);
    if (!d?.moved) return;
    onLive(null);
    if (d.next !== d.base) onCommit(d.next);
    if (d.copy?.length && d.next !== d.base) onSelect(d.copy);
  };

  // the ruler: a press puts the playhead there at once, a drag scrubs every frame (held by the ruler outside it too)
  const scrubbed = useRef(-1);
  const scrubTo = (clientX: number) => {
    const f = frameAt(clientX);
    if (f !== scrubbed.current) onSeek(f / fps);
    scrubbed.current = f;
  };
  const scrub = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    scrubbed.current = -1;
    scrubTo(e.clientX);
  };

  // where a drop lands (snapped as a move snaps) and the boxes that show it while something is dragged over a track
  const dropFrame = (clientX: number, len: number) => {
    const f = frameAt(clientX);
    if (!snap) return f;
    const targets = [...edgesOf(tl, new Set()), Math.round(clock.now() * fps), ...marks.filter((m): m is number => m !== null)];
    return Math.max(0, f + snapDelta([f, f + len], 0, targets, (SNAP_PX / pps) * fps));
  };
  const ghostEls = [useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const newTrackEl = useRef<HTMLDivElement>(null);
  const newTrackBadge = useRef<HTMLSpanElement>(null);
  const hideGhost = () => {
    ghostEls.forEach((g) => g.current && (g.current.style.display = "none"));
    if (newTrackEl.current) newTrackEl.current.style.display = "none";
  };
  const showGhost = (e: ReactDragEvent, track: string) => {
    const d = dragging.current;
    if (!d) return hideGhost();
    const len = Math.max(1, Math.round((d.seconds ?? GHOST_SECONDS) * fps));
    const plan = dropPlan(tl, track, dropFrame(e.clientX, len), len, d.sound, d.picture);
    const r = inner.current!.getBoundingClientRect();
    let newLane: { track: string; top: number; height: number } | null = null;
    ghostEls.forEach((g, i) => {
      const el = g.current;
      const p = plan[i];
      if (!el) return;
      if (!p) return void (el.style.display = "none");
      const laneEl = inner.current!.querySelector<HTMLElement>(`[data-lane="${p.track}"]`);
      let top: number;
      let height: number;
      if (laneEl) {
        const lr = laneEl.getBoundingClientRect();
        top = lr.top - r.top;
        height = lr.height;
      } else {
        const existing = inner.current!.querySelectorAll<HTMLElement>("[data-lane]");
        const last = existing[existing.length - 1];
        top = last ? last.getBoundingClientRect().bottom - r.top : RULER_H;
        height = laneH(p.track);
        newLane = { track: p.track, top, height };
      }
      el.dataset.ghostTrack = p.track;
      Object.assign(el.style, { display: "block", left: `${LABEL_W + (p.rec / fps) * pps}px`, top: `${top + 1}px`, width: `${Math.max(2, (p.len / fps) * pps)}px`, height: `${height - 2}px` });
      el.textContent = d.name;
    });
    if (newTrackEl.current) {
      if (newLane) {
        const nl = newLane as { track: string; top: number; height: number };
        newTrackEl.current.dataset.ghostTrack = nl.track;
        Object.assign(newTrackEl.current.style, { display: "flex", top: `${nl.top}px`, height: `${nl.height}px` });
        if (newTrackBadge.current) newTrackBadge.current.textContent = nl.track;
      } else {
        newTrackEl.current.style.display = "none";
      }
    }
  };
  useEffect(() => {
    const off = () => hideGhost();
    window.addEventListener("dragend", off);
    window.addEventListener("drop", off);
    return () => {
      window.removeEventListener("dragend", off);
      window.removeEventListener("drop", off);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the refs stay
  }, []);

  // the track menu: a right-click on a track header (`id`) or on the empty part of the header column (null)
  const [trackMenu, setTrackMenu] = useState<{ x: number; y: number; id: string | null } | null>(null);
  const openTrackMenu = (e: ReactMouseEvent, id: string | null) => {
    e.preventDefault();
    e.stopPropagation();
    setTrackMenu({ x: e.clientX, y: e.clientY, id });
  };

  const ph = LABEL_W + time * pps;
  const cursor = tool === "blade" ? "cursor-crosshair" : "";

  // the ruler: a timecode on each major tick and small ticks between, for what shows and a view and more either side
  // under a second, steps of frames that divide a second (at 25 fps: 1 and 5), so each label is on a whole second's grid
  const inSecond = Array.from({ length: Math.round(fps) - 1 }, (_, i) => i + 1).filter((n) => Math.round(fps) % n === 0);
  const majorF = [...inSecond, ...[1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 10800].map((s) => Math.round(s * fps))]
    .find((f) => (f / fps) * pps >= 110) ?? Math.round(21600 * fps);
  const majorPx = (majorF / fps) * pps;
  const minorPx = majorPx / [10, 5, 2].find((n) => majorPx / n >= 8)!;
  const vw = view.width || 2000;
  const vl = (scroller.current?.scrollLeft ?? 0) - LABEL_W;
  const ticks: number[] = [];
  for (let k = Math.max(0, Math.floor((vl - 1.5 * vw) / majorPx)); k <= Math.ceil((vl + 2.5 * vw) / majorPx) && (k * majorF) / fps <= shown; k++) ticks.push(k);

  // what of each clip gets its pictures or waveform drawn (clip px), from the view they were last drawn for
  const drawLo = view.left - LABEL_W - view.width / 2;
  const drawHi = view.left - LABEL_W + view.width * 1.5;

  const slider = "h-1 w-20 cursor-pointer accent-zinc-300";
  const headCol = "sticky left-0 z-20 shrink-0 border-r border-black/60 bg-[#1f1f23]";
  return (
    <Panel title="Timeline" className="flex-1" bar={
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <span className="mx-1 h-4 w-px shrink-0 bg-zinc-700/70" />
        {tools}
        <div className="ml-auto flex min-w-0 items-center gap-2">
          {end}
          <span className="h-4 w-px shrink-0 bg-zinc-700/70" />
          {!compact && <label className="flex shrink-0 items-center gap-1" title="Track height">
            <Rows3 className="size-3.5" />
            <input type="range" aria-label="Track height" min={0.7} max={2.5} step={0.05} value={scale} onChange={(e) => keepHeight(Number(e.target.value))} className={slider} />
          </label>}
          <label className="flex shrink-0 items-center gap-1" title="Zoom (= and -, \ fits the clips)">
            <ZoomIn className="size-3.5" />
            <input type="range" aria-label="Timeline zoom" min={0} max={1000} step={1}
              value={axis.maxZoom > 1 ? Math.round((Math.log(axis.zoom) / Math.log(axis.maxZoom)) * 1000) : 0}
              onChange={(e) => axis.zoomTo(Math.exp((Number(e.target.value) / 1000) * Math.log(Math.max(1, axis.maxZoom))))} className={slider} />
          </label>
        </div>
      </div>
    }>
    <TimelineFrame scroller={scroller} inner={inner} seconds={shown} pps={pps} labelWidth={LABEL_W} rulerHeight={RULER_H} noMarks
      className="min-h-0 flex-1 overflow-y-scroll bg-[#151517] select-none" stickyRuler="bg-[#1d1d20] border-b border-black/60"
      ruler={{
        onPointerDown: scrub, onPointerMove: (e) => e.buttons === 1 && scrubTo(e.clientX), className: "cursor-ew-resize",
        onContextMenu: (e) => { e.preventDefault(); onMenu({ x: e.clientX, y: e.clientY, on: "ruler" }, ""); },
      }}
      rulerLabel={compact ? null : <span className="font-mono text-[13px] tabular-nums text-zinc-200" title="The playhead"><Timecode clock={clock} fps={fps} /></span>}
      rulerChildren={
        <>
          {ticks.map((k) => (
            <div key={k} className="pointer-events-none absolute inset-y-0 border-l border-zinc-600" style={{
              left: k * majorPx, width: majorPx,
              backgroundImage: `repeating-linear-gradient(to right, transparent 0 ${minorPx - 1}px, rgb(113 113 122 / 0.75) ${minorPx - 1}px ${minorPx}px)`,
              backgroundSize: "100% 6px", backgroundPosition: "bottom", backgroundRepeat: "no-repeat",
            }}>
              <span className="absolute top-[7px] left-1 font-mono text-[10px] leading-none tabular-nums text-zinc-400">{timecode(k * majorF, fps)}</span>
            </div>
          ))}
          {marks[0] !== null && marks[1] !== null && (
            <div className="pointer-events-none absolute inset-y-0 bg-violet-500/20" style={{ left: (marks[0] / fps) * pps, width: ((marks[1] - marks[0]) / fps) * pps }} />
          )}
          {cached?.map(([r, l]) => (
            <div key={r} data-cached={r} className="pointer-events-none absolute bottom-0 h-0.5 bg-emerald-500" style={{ left: (r / fps) * pps, width: (l / fps) * pps }} />
          ))}
          {markersOf(tl).map((m) => (
            <div key={m.frame} data-marker={m.frame} role="button" aria-label={`Marker ${m.name}`} title={[m.name, m.note].filter(Boolean).join("\n")}
              className="absolute bottom-0 z-[11] h-3 cursor-pointer" style={{ left: (m.frame / fps) * pps - 5, width: Math.max(10, ((m.dur ?? 1) / fps) * pps + 5) }}
              onPointerDown={(e) => marker.onPointerDown(e, m.frame)} onPointerMove={marker.onPointerMove} onPointerUp={marker.onPointerUp}
              onDoubleClick={(e) => { e.stopPropagation(); onMarker?.(m.frame); }}>
              {(m.dur ?? 1) > 1 && <span className="absolute bottom-0 left-[5px] h-1 opacity-60" style={{ width: ((m.dur! / fps) * pps), background: MARKER_HEX[m.color] }} />}
              <span className="absolute bottom-0 left-0 h-3 w-[10px] [clip-path:polygon(0_0,100%_0,100%_60%,50%_100%,0_60%)]" style={{ background: MARKER_HEX[m.color] ?? MARKER_HEX.Blue }} />
            </div>
          ))}
          <div ref={rulerHead} className="pointer-events-none absolute inset-y-0 left-0 z-10" style={{ transform: `translateX(${time * pps}px)` }}>
            <div className="absolute inset-y-0 left-0 w-px bg-red-500" />
            <div className="absolute top-0 left-px h-[15px] w-[13px] -translate-x-1/2 bg-red-500 [clip-path:polygon(0_0,100%_0,100%_62%,50%_100%,0_62%)]" />
          </div>
        </>
      }
      content={{
        onPointerDown: (e) => {
          const el = scroller.current;
          if (e.button !== 1 || !el) return startBox(e);
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          pan.current = { x0: e.clientX, y0: e.clientY, left0: el.scrollLeft, top0: el.scrollTop };
        },
        onPointerMove: moveTo, onPointerUp: up, onPointerCancel: up,
        // never the browser's menu in the timeline
        onContextMenu: (e) => e.preventDefault(),
        onDragOver: (e) => {
          if (!onDrop || !e.dataTransfer.types.includes("Files")) return;
          const fallback = !tl.tracks.V1?.locked && tl.tracks.V1 ? "V1" : order.find((k) => !tl.tracks[k]?.locked);
          if (!fallback) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "copy";
        },
        onDrop: (e) => {
          hideGhost();
          if (!onDrop || !e.dataTransfer.files.length) return;
          const fallback = !tl.tracks.V1?.locked && tl.tracks.V1 ? "V1" : order.find((k) => !tl.tracks[k]?.locked);
          if (!fallback) return;
          e.preventDefault();
          e.stopPropagation();
          onDrop(e.dataTransfer, { track: fallback, frame: dropFrame(e.clientX, 0) });
        },
        onDragLeave: (e) => !inner.current?.contains(e.relatedTarget as Node | null) && hideGhost(),
        className: cn("flex min-h-full flex-col", cursor),
      }}>
      {/* Resolve's: room above the video tracks and under the sound tracks, both for a box to start in */}
      <div className="flex flex-1"><div data-head className={headCol} style={{ width: LABEL_W }} onContextMenu={(e) => openTrackMenu(e, null)} /></div>
      {order.map((id, i) => {
        const t = tl.tracks[id];
        const v = isVideo(id);
        const off = v ? t.hidden : t.mute;
        const h = laneH(id);
        const n = t.items.length;
        return (
          <Fragment key={id}>
          <div className="flex border-b border-black/50" style={{ height: h }}>
            {/* Resolve's header: the track's badge, lock and eye (or sound) on top, its name and clip count under */}
            <div data-head className="group/h sticky left-0 z-20 flex shrink-0 flex-col justify-center gap-0.5 overflow-hidden border-r border-black/60 bg-[#1f1f23] py-0.5 pr-1.5 pl-2.5 text-[11px]" style={{ width: LABEL_W }}
              onContextMenu={(e) => openTrackMenu(e, id)}>
              <span className={cn("absolute inset-y-0 left-0 w-[3px]", v ? "bg-[#3d6e9c]" : "bg-[#2f8a5e]")} />
              <div className="flex items-center gap-0.5">
                <span className="shrink-0 rounded-[3px] border border-[#b04848] bg-[#7a2c2c] px-1 font-mono text-[10px] leading-[14px] font-semibold text-white">{id}</span>
                <span className="flex-1" />
                {!compact && canDeleteTrack(tl, id) && (
                  <button type="button" aria-label={`Remove ${id}`} title={`Remove ${id} and its clips`} onClick={() => onCommit(deleteTrack(tl, id))}
                    className="hidden rounded p-0.5 text-zinc-500 group-hover/h:block hover:bg-zinc-800 hover:text-zinc-200"><X className="size-3" /></button>
                )}
                {!compact && (<>
                <button type="button" aria-pressed={!!t.locked} aria-label={t.locked ? `Unlock ${id}` : `Lock ${id}`} title={t.locked ? "Locked" : "Unlocked"}
                  onClick={() => onTrack(id, { locked: t.locked ? undefined : true })}
                  className={cn("rounded p-0.5 hover:bg-zinc-800", t.locked ? "text-amber-400" : "text-zinc-500")}>
                  {t.locked ? <Lock className="size-3.5" /> : <LockOpen className="size-3.5" />}
                </button>
                <button type="button" aria-pressed={!!off} aria-label={v ? (off ? `Show ${id}` : `Hide ${id}`) : off ? `Unmute ${id}` : `Mute ${id}`}
                  disabled={!off && !!gate.field([id], v ? "hidden" : "mute")}
                  title={(!off && gate.field([id], v ? "hidden" : "mute")) || (v ? (off ? "Hidden" : "Shown") : off ? "Muted" : "Heard")}
                  onClick={() => onTrack(id, v ? { hidden: off ? undefined : true } : { mute: off ? undefined : true })}
                  className={cn("rounded p-0.5 hover:bg-zinc-800 disabled:opacity-40 disabled:hover:bg-transparent", off ? "text-amber-400" : "text-zinc-500")}>
                  {v ? (off ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />) : off ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
                </button>
                </>)}
              </div>
              {!compact && h >= 36 && <span className="truncate leading-3.5 text-zinc-300" title={t.name ?? id}>{t.name && t.name !== id ? t.name : `${v ? "Video" : "Audio"} ${trackNo(id)}`}</span>}
              {!compact && h >= 52 && <span className="leading-3.5 text-zinc-500">{n} {n === 1 ? "Clip" : "Clips"}</span>}
              <span role="separator" aria-orientation="horizontal" aria-label={`${id} height`} title="Drag: this track's height · double click: back to the usual"
                className="absolute inset-x-0 -bottom-px z-10 h-1.5 cursor-row-resize hover:bg-violet-400/60"
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  e.stopPropagation();
                  e.preventDefault();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  sizing.current = { id, y0: e.clientY, h0: h };
                }}
                onPointerMove={(e) => {
                  const s = sizing.current;
                  if (s) sizeTrack(s.id, s.h0 + e.clientY - s.y0);
                }}
                onPointerUp={() => void (sizing.current = null)}
                onDoubleClick={() => sizeTrack(id, null)} />
            </div>
            <div data-lane={id} className={cn("relative flex-1", t.locked && "bg-[repeating-linear-gradient(135deg,transparent_0_6px,rgba(255,255,255,0.03)_6px_12px)]")}
              onContextMenu={(e) => {
                if (e.target !== e.currentTarget) return;
                const g = gapAt(tl, id, frameAt(e.clientX));
                // past the last clip: the timeline's own menu (New Text)
                if (!g) return void (e.preventDefault(), onMenu({ x: e.clientX, y: e.clientY, on: "lane" }, ""));
                onSelect([]);
                onGap?.(g);
                onMenu({ x: e.clientX, y: e.clientY, on: "gap" }, "");
              }}
              onDragOver={(e) => {
                if (!onDrop || t.locked) {
                  if (t.locked) e.stopPropagation();
                  return hideGhost();
                }
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = "copy";
                showGhost(e, id);
              }}
              onDrop={(e) => {
                hideGhost();
                if (!onDrop || t.locked) {
                  if (t.locked) e.stopPropagation();
                  return;
                }
                e.preventDefault();
                e.stopPropagation();
                const d = dragging.current;
                onDrop(e.dataTransfer, { track: id, frame: dropFrame(e.clientX, d ? Math.max(1, Math.round((d.seconds ?? GHOST_SECONDS) * fps)) : 0) });
              }}>
              {gap?.track === id && (
                <div data-gap className="pointer-events-none absolute inset-y-px rounded-[3px] border-2 border-[#e8483f] bg-white/10"
                  style={{ left: (gap.from / fps) * pps, width: ((gap.to - gap.from) / fps) * pps }} />
              )}
              {t.items.map((it) => {
                // plain values only: the page hands a new file object every render, and a clip drawn again for every
                // clip on every frame of playback (or of a drag) is what made the timeline lag
                const file = fileOf?.(it.src, it._k);
                const sfps = tl.sources[it.src]?.fps || fps;
                const from = it.in / sfps;
                const drawW = (it.len / fps) * view.pps;
                const at = (it.rec / fps) * view.pps;
                const x0 = Math.max(0, Math.min(drawW, Math.floor((drawLo - at) / DRAW_GRID) * DRAW_GRID));
                const x1 = Math.max(0, Math.min(drawW, Math.ceil((drawHi - at) / DRAW_GRID) * DRAW_GRID));
                return (
                  <Clip key={it._k} k={it._k!} track={id} video={v} left={(it.rec / fps) * pps} width={(it.len / fps) * pps} height={h}
                    name={nameOf(it)} length={timecode(it.len, fps).replace(/^0:/, "")} on={picked.has(it._k!)} dim={it.enabled === false || !!off}
                    tool={tool} locked={!!t.locked} fadeIn={((it.fade_in ?? 0) / fps) * pps} fadeOut={((it.fade_out ?? 0) / fps) * pps}
                    // a flash is drawn by the player itself, it never needs its file
                    offline={fileOf && it.fx !== "flash" && (!file || file.why) ? file?.why || "Media offline" : null}
                    path={String(tl.sources[it.src]?.path ?? "")} from={from} to={from + (it.len / fps) * (it.speed || 1)}
                    url={fileOf ? file?.url || null : undefined} thumb={file?.thumb} waveUrl={file?.wave} still={!!file?.frame || !!file?.still} drawW={drawW} x0={x0} x1={x1} ctl={ctl}
                    vol={v ? null : volLine(it, fps, sfps)} volTip={volTip && volTip.k === it._k ? dbText(volTip.db) : null}
                    color={it.color ? MARKER_HEX[it.color] : undefined}
                    own={it.processing ? Object.keys(it.processing).join(", ") : null} />
                );
              })}
              {t.items.filter((it) => picked.has(it._k!)).flatMap((it) => keyMarks(tl, it._k!).map(({ f, props, ease }, i) => (
                // keyed by place, so the ◆ being dragged keeps the pointer while the live timeline moves it
                <ContextMenu key={`k${it._k}:${i}`}>
                  <ContextMenuTrigger asChild>
                    <span data-keyframe={f} role="button" aria-label={`Keyframe ${timecode(Math.round(f), fps)}`} title={`${props.map((p) => KEY_NAMES[p]).join(", ")} (drag: move, right-click: Linear, Ease, Hold)`}
                      className="absolute z-[4] flex size-[11px] cursor-ew-resize items-center justify-center"
                      style={{ left: (f / fps) * pps - 5, top: Math.max(1, h - 2 - barOf(h) - 12) }}
                      onPointerDown={(e) => keyMark.onPointerDown(e, it, f, props)} onPointerMove={keyMark.onPointerMove} onPointerUp={keyMark.onPointerUp}>
                      <span className="size-[7px] rotate-45 border border-black/70 bg-[#e8483f]" />
                    </span>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="min-w-32">
                    <ContextMenuRadioGroup value={ease} onValueChange={(how) => onCommit(runAt(tl, it._k!, f, props.map((prop) => ({ id: "key", params: { prop, ease: how, value: keysIn(tl, it._k!, prop).find((x) => Math.abs(x.f - f) < 1e-2)!.key[1] } }))), COMMANDS.key.title)}>
                      {EASES.map(([v_, l]) => <ContextMenuRadioItem key={v_} value={v_}>{l}</ContextMenuRadioItem>)}
                    </ContextMenuRadioGroup>
                    <ContextMenuSeparator />
                    <ContextMenuItem onSelect={() => onCommit(runAt(tl, it._k!, f, props.map((prop) => ({ id: "deleteKey", params: { prop } }))), COMMANDS.deleteKey.title)}>Delete</ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              )))}
              {t.items.filter((it) => it.trans).map((it) => {
                const tr = it.trans!;
                const { pre } = transSpan(tr);
                const on = trans === it._k;
                const ends = (tr.at === "start" ? ["tail"] : tr.at === "end" ? ["head"] : ["head", "tail"]) as Edge[];
                return (
                  <div key={`t${it._k}`} data-trans={it._k} role="button" aria-pressed={on} aria-label={`${TRANS_NAMES[tr.type]} ${id}`} title={`${TRANS_NAMES[tr.type]} ${timecode(tr.len, fps).replace(/^0:/, "")}`}
                    className={cn("absolute top-[3px] z-[3] overflow-hidden rounded-[3px] border text-center text-[9px] leading-3 text-white", on ? "border-[#e8483f] bg-[#6b6b74]" : "border-zinc-300/70 bg-[#55555d]/90")}
                    style={{ left: ((it.rec - pre) / fps) * pps, width: Math.max(4, (tr.len / fps) * pps), height: Math.max(8, h - 8 - barOf(h)) }}
                    onPointerDown={(e) => transDown(e, it, id, null)} onDoubleClick={(e) => { e.stopPropagation(); onTrans?.(it._k!); }}
                    onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onMenu({ x: e.clientX, y: e.clientY, on: "clip", cut: it._k! }, it._k!); }}>
                    <span className="pointer-events-none block truncate px-1">{(tr.len / fps) * pps > 50 ? TRANS_NAMES[tr.type] : ""}</span>
                    {ends.map((edge) => (
                      <span key={edge} data-edge={edge} data-clamped={clampedKey === it._k || undefined} aria-label={`${TRANS_NAMES[tr.type]} length`}
                        className={cn("absolute inset-y-0 w-1.5 cursor-ew-resize hover:bg-white/40", edge === "head" ? "left-0" : "right-0", clampedKey === it._k && "bg-red-500")}
                        onPointerDown={(e) => transDown(e, it, id, edge)} />
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
          {/* a lane of the page's under the video tracks (the Captions lane): its own head and what is on it */}
          {lane && v && !isVideo(order[i + 1] ?? "A") && (
            <div className="flex border-b border-black/50" style={{ height: 30 }}>
              <div data-head className="sticky left-0 z-20 flex shrink-0 items-center gap-1 overflow-hidden border-r border-black/60 bg-[#1f1f23] pr-1.5 pl-2.5 text-[11px]" style={{ width: LABEL_W }}>
                {lane.head}
              </div>
              <div className="relative flex-1" onPointerDown={(e) => e.stopPropagation()}>{lane.body(pps)}</div>
            </div>
          )}
          </Fragment>
        );
      })}
      <div className="flex flex-1"><div data-head className={headCol} style={{ width: LABEL_W }} onContextMenu={(e) => openTrackMenu(e, null)} /></div>
      <div ref={laneHead} className="pointer-events-none absolute top-0 bottom-0 left-0 z-[15] w-px bg-red-500" style={{ transform: `translateX(${ph}px)` }} />
      <div ref={boxEl} data-box className="pointer-events-none absolute z-[16] hidden border border-zinc-300/50 bg-zinc-300/15" />
      <div ref={newTrackEl} data-ghost-lane className="pointer-events-none absolute inset-x-0 z-[14] hidden border-y border-dashed border-emerald-400/50 bg-emerald-500/5">
        <div className="sticky left-0 flex shrink-0 items-center gap-1 border-r border-black/60 bg-[#1f1f23]/90 pr-1.5 pl-2.5 text-[11px] text-emerald-300" style={{ width: LABEL_W }}>
          <span ref={newTrackBadge} className="font-semibold" />
          {!compact && <span className="truncate text-[10px] text-emerald-300/75">+ new track</span>}
        </div>
      </div>
      {ghostEls.map((g, i) => (
        <div key={i} ref={g} data-ghost className="pointer-events-none absolute z-[16] hidden truncate rounded-[3px] border border-white/70 bg-white/20 px-1 text-[10px] leading-4 text-white" />
      ))}
    </TimelineFrame>
    {trackMenu && <TrackMenu tl={tl} {...trackMenu} onClose={() => setTrackMenu(null)} onCommit={onCommit} onTrack={onTrack} onLowerUnderVoice={onLowerUnderVoice}
      onSwap={(a, b) => setHeights((all) => {
        // a moved track takes its height with it
        const next = { ...all };
        delete next[a];
        delete next[b];
        if (all[a] !== undefined) next[b] = all[a];
        if (all[b] !== undefined) next[a] = all[b];
        return next;
      })} />}
    </Panel>
  );
});


/** Resolve's track menu: add a track (above or below this one, or at the ends of its kind), move, delete, lock, hide or mute. */
function TrackMenu({ tl, x, y, id, onClose, onCommit, onTrack, onSwap, onLowerUnderVoice }: {
  tl: NleTimeline; x: number; y: number;
  /** the track right-clicked, null: the empty part of the header column */
  id: string | null;
  onClose: () => void; onCommit: (tl: NleTimeline) => void; onTrack: (id: string, patch: Partial<Omit<NleTrack, "items">>) => void;
  /** two tracks that traded numbers (Move Track): their heights trade too */
  onSwap: (a: string, b: string) => void;
  onLowerUnderVoice?: (track: string) => void;
}) {
  const t = id ? tl.tracks[id] : null;
  const gate = useContext(NleGate);
  // a track keeps its number (the AI Editor reads tracks by number): a new one goes on top / at the bottom, or right
  // above / below this one when that number is free
  const n = id ? trackNo(id) : 0;
  const at = (k: "V" | "A", no: number) => {
    const got = id?.[0] === k ? addTrackAt(tl, k, no) : null;
    return got ? () => onCommit(got.tl) : null;
  };
  // a track this server's renders don't draw: greyed (its clips would vanish from the render)
  const row = (l: string, fn: (() => void) | null, newId: string): [string, (() => void) | null, string?] => {
    const why = gate.field([newId], "");
    return [l, why ? null : fn, why ?? undefined];
  };
  const adds = [
    row("Video Track", () => onCommit(addTrack(tl, "V").tl), addTrack(tl, "V").id),
    row("Audio Track", () => onCommit(addTrack(tl, "A").tl), addTrack(tl, "A").id),
    row("Video Track Above", at("V", n + 1), `V${n + 1}`),
    row("Video Track Below", at("V", n - 1), `V${n - 1}`),
    row("Audio Track Above", at("A", n - 1), `A${n - 1}`),
    row("Audio Track Below", at("A", n + 1), `A${n + 1}`),
  ];
  const moveRow = (label: string, up: boolean): [string, (() => void) | null] => {
    const other = id ? moveTarget(tl, id, up) : null;
    return [label, other ? () => { onCommit(moveTrack(tl, id!, up)); onSwap(id!, other); } : null];
  };
  const empties = deleteEmptyTracks(tl);
  const v = !!id && isVideo(id);
  const rows: ([string, (() => void) | null, string?] | null)[] = [
    null,
    moveRow("Move Track Up", true),
    moveRow("Move Track Down", false),
    null,
    ["Delete Track", id && canDeleteTrack(tl, id) ? () => onCommit(deleteTrack(tl, id)) : null],
    ["Delete Empty Tracks", empties !== tl ? () => onCommit(empties) : null],
    null,
    [t?.locked ? "Unlock Track" : "Lock Track", id ? () => onTrack(id, { locked: t!.locked ? undefined : true }) : null],
    v ? [t!.hidden ? "Enable Video Track" : "Disable Video Track", !t!.hidden && gate.field([id!], "hidden") ? null : () => onTrack(id!, { hidden: t!.hidden ? undefined : true }), (!t!.hidden && gate.field([id!], "hidden")) || undefined]
      : [t?.mute ? "Unmute Track" : "Mute Track", !id || (!t!.mute && gate.field([id], "mute")) ? null : () => onTrack(id, { mute: t!.mute ? undefined : true }), (id && !t!.mute && gate.field([id], "mute")) || undefined],
    ...(onLowerUnderVoice && id?.startsWith("A") && id !== "A1" ? [null, ["Lower Under Voice…", gate.v2 ? null : () => onLowerUnderVoice(id), gate.v2 ?? undefined] as [string, (() => void) | null, string?]] : []),
  ];
  const run = (fn: () => void) => () => {
    onClose();
    fn();
  };
  return (
    <PointMenu at={{ x, y }} onClose={onClose} label="Track" className="w-56">
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>Add Track</DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="w-52">
          {adds.map(([l, fn, why]) => <DropdownMenuItem key={l} disabled={!fn} title={why} className={WHY} onSelect={fn ? run(fn) : undefined}>{l}</DropdownMenuItem>)}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {rows.map((r, i) => (r ? (
        <DropdownMenuItem key={r[0]} disabled={!r[1]} title={r[2]} className={WHY} onSelect={r[1] ? run(r[1]) : undefined}>{r[0]}</DropdownMenuItem>
      ) : <DropdownMenuSeparator key={i} />))}
    </PointMenu>
  );
}


type Ctl = {
  down: (e: ReactPointerEvent, key: string, track: string) => void;
  /** the volume line: pressed (its body's height in px), dragged, let go */
  vol: (e: ReactPointerEvent, key: string, track: string, body: number) => void;
  volMove: (e: ReactPointerEvent) => void;
  volUp: (e: ReactPointerEvent) => void;
  fade: (e: ReactPointerEvent, key: string, track: string, edge: Edge) => void;
  menu: (e: ReactMouseEvent, key: string) => void;
};

/** Resolve's name bar under a clip, in px; none on a lane too low for it (the name goes on the clip). */
const barOf = (laneH: number) => (laneH >= 30 ? 15 : 0);
/** Resolve's offline clip: a dark red strip of crossed-out film frames. */
const OFFLINE_BG = {
  backgroundImage: `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="36" height="16"><g fill="none" stroke="#c43c3c" stroke-width="1"><rect x="11.5" y="2.5" width="14" height="11"/><path d="M11.5 13.5 25.5 2.5"/></g></svg>')}")`,
  backgroundRepeat: "repeat-x",
  backgroundPosition: "left center",
};
const LOOK = {
  video: { box: "border-[#5d7d9c] bg-[#2b4157]", bar: "bg-[#41607f] text-white" },
  sound: { box: "border-[#3a9a6e] bg-[#1d6b47]", bar: "bg-[#25805a] text-white" },
  offline: { box: "border-[#a32424] bg-[#4a0909]", bar: "bg-[#7d1111] text-red-50" },
};
/** A fade's ramp on the clip: the shade over the part that fades and the line from silence or black up to full. */
const ramp = (side: "left" | "right", px: number) => (
  <svg className="pointer-events-none absolute top-0 h-full" style={{ [side]: 0, width: px }} viewBox="0 0 1 1" preserveAspectRatio="none">
    <path d={side === "left" ? "M0 0H1L0 1Z" : "M0 0H1V1Z"} fill="rgb(0 0 0 / 0.45)" />
    <path d={side === "left" ? "M0 1 1 0" : "M0 0 1 1"} stroke="white" strokeOpacity={0.85} vectorEffect="non-scaling-stroke" />
  </svg>
);

/**
 * One clip as Resolve draws it: a video clip its pictures with a name and length bar along its bottom, a sound clip its
 * waveform, an offline clip dark red with its name (the why on hover). Plain values only, so it is drawn again only when
 * it changes.
 */
const Clip = memo(function Clip({ k, track, video, left, width, height, name, length, on, dim, tool, locked, fadeIn, fadeOut, offline, path, from, to, url, thumb, waveUrl, still, drawW, x0, x1, ctl, vol, volTip, color, own }: {
  k: string; track: string; video: boolean; left: number; width: number; height: number; name: string; length: string; on: boolean; dim: boolean;
  tool: Tool; locked: boolean;
  /** the fades, in px */
  fadeIn: number; fadeOut: number;
  /** why its file isn't here, or null when it is */
  offline: string | null;
  /** its source file's path and the seconds of it the clip plays; `url` undefined: the timeline shows no files */
  path: string; from: number; to: number; url: string | null | undefined; thumb?: string; waveUrl?: string; still: boolean;
  /** the clip's width its pictures or waveform are drawn at, and the part of it drawn (px): they stretch with a zoom */
  drawW: number; x0: number; x1: number;
  ctl: MutableRefObject<Ctl>;
  /** a sound clip's volume line (volLine), null on a video clip; the dB it is being dragged to */
  vol?: string | null; volTip?: string | null;
  /** its Clip Color (a hex), drawn over its usual look; an offline clip keeps the offline red */
  color?: string;
  /** the processings it has its own setting of (model.ts processingOf), null when it follows the timeline in all */
  own?: string | null;
}) {
  const w = Math.max(2, width);
  const bar = w > 24 ? barOf(height) : 0;
  const body = height - 2 - bar;
  const look = offline ? LOOK.offline : video ? LOOK.video : LOOK.sound;
  const fades = w > 24 && !locked && tool !== "blade";
  const tint = offline ? undefined : color;
  return (
    <div data-clip={k} role="button" aria-pressed={on} aria-label={`${track} ${name}`} title={offline ?? undefined}
      onPointerDown={(e) => ctl.current.down(e, k, track)}
      onContextMenu={(e) => ctl.current.menu(e, k)}
      className={// strict containment and content-visibility: a zoom lays out and paints only the clips that show, each on its own
      cn("group absolute top-px bottom-px overflow-hidden rounded-[3px] border text-[10px] leading-4 select-none [contain:strict] [content-visibility:auto]", look.box,
        dim && "opacity-40", tool === "select" ? "cursor-grab" : tool === "trim" ? "cursor-ew-resize" : "")}
      style={{ left, width: w, ...(tint ? { borderColor: tint, backgroundColor: `${tint}59` } : {}) }} data-color={tint}>
      <div className="pointer-events-none absolute inset-x-0 top-0" style={{ bottom: bar, ...(offline ? OFFLINE_BG : {}) }}>
        {!offline && url !== undefined && w > 8 && <ClipLook path={path} from={from} to={to} video={video} url={url} thumb={thumb} waveUrl={waveUrl} still={still} w={drawW} x0={x0} x1={x1} height={Math.max(1, body)} />}
        {fadeIn > 0 && ramp("left", Math.min(fadeIn, w))}
        {fadeOut > 0 && ramp("right", Math.min(fadeOut, w))}
      </div>
      {bar > 0 ? (
        <div className={cn("pointer-events-none absolute inset-x-0 bottom-0 flex items-center gap-1 px-1", look.bar)} style={{ height: bar, ...(tint ? { backgroundColor: tint } : {}) }}>
          <span className="min-w-0 flex-1 truncate">{name}</span>
          {w > 70 && <span className="shrink-0 font-mono text-[9px] tabular-nums opacity-80">{length}</span>}
        </div>
      ) : w > 24 && <span className="pointer-events-none relative block truncate px-1 text-white [text-shadow:0_1px_2px_rgb(0_0_0/0.8)]">{name}</span>}
      <span className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize hover:bg-white/30" />
      <span className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize hover:bg-white/30" />
      {on && <span className="pointer-events-none absolute inset-0 rounded-[3px] border-2 border-[#e8483f]" />}
      {own && w > 16 && (
        <span data-own={own} aria-label={`Own setting: ${own}`} title={`Own setting: ${own}`}
          className="absolute top-0.5 right-1 z-[2] inline-flex size-3.5 items-center justify-center rounded-sm bg-black/70 text-zinc-100">
          <SlidersHorizontal className="size-2.5" strokeWidth={2} />
        </span>
      )}
      {vol && body >= 12 && w > 8 && (
        <svg className="pointer-events-none absolute top-0 left-0 z-[1] overflow-visible" style={{ width: "100%", height: body }} viewBox="0 0 1 1" preserveAspectRatio="none">
          <path d={vol} fill="none" stroke="rgb(0 0 0 / 0.55)" strokeWidth={3} vectorEffect="non-scaling-stroke" />
          <path d={vol} fill="none" stroke="white" strokeWidth={1.25} vectorEffect="non-scaling-stroke" />
          {!locked && tool !== "blade" && (
            <path data-volume d={vol} fill="none" stroke="transparent" strokeWidth={9} vectorEffect="non-scaling-stroke" className="cursor-ns-resize" style={{ pointerEvents: "stroke" }}
              aria-label={`${name} volume`} onPointerDown={(e) => ctl.current.vol(e, k, track, body)} onPointerMove={(e) => ctl.current.volMove(e)} onPointerUp={(e) => ctl.current.volUp(e)}
              onPointerCancel={(e) => ctl.current.volUp(e)}><title>Drag: volume (⌥-click: add a keyframe)</title></path>
          )}
        </svg>
      )}
      {volTip && <span className="pointer-events-none absolute top-0.5 left-1 z-[3] rounded-sm bg-black/80 px-1 font-mono text-[10px] leading-3.5 text-white tabular-nums">{volTip}</span>}
      {fades && (["head", "tail"] as const).map((edge) => (
        <span key={edge} role="slider" aria-label={edge === "head" ? "Fade in" : "Fade out"} aria-valuenow={Math.round(edge === "head" ? fadeIn : fadeOut)}
          title={edge === "head" ? "Drag: fade in" : "Drag: fade out"}
          onPointerDown={(e) => ctl.current.fade(e, k, track, edge)}
          className={cn("absolute top-0 z-[2] size-2 cursor-ew-resize rounded-[1px] border border-black/60 bg-zinc-100", on ? "block" : "hidden group-hover:block")}
          style={edge === "head" ? { left: Math.max(0, Math.min(w - 8, fadeIn - 4)) } : { right: Math.max(0, Math.min(w - 8, fadeOut - 4)) }} />
      ))}
    </div>
  );
});


const SOUND_FILE = /\.(wav|aif|aiff|m4a|mp3|flac|caf|aac|ogg|opus)$/i;
const WAVE = { peak: "rgb(209 250 229 / 0.45)", rms: "rgb(236 253 245 / 0.92)" };

/**
 * A clip's body: a sound clip's waveform from its sound file (or pre-computed library wave JSON), a video clip's
 * pictures along it (a picture a tile, with its library thumb as an instant fill underneath), drawn on one canvas for
 * the part `x0`…`x1` of the clip as wide as `w` px. The canvas is placed in % of the clip, so a zoom stretches it until
 * the timeline draws it again for the new width.
 */
const ClipLook = memo(function ClipLook({ path, from, to, video, url, thumb, waveUrl, still, w, x0, x1, height }: {
  /** the source's file; `from` and `to`: the seconds of it the clip plays */
  path: string; from: number; to: number; video: boolean; url: string | null; thumb?: string; waveUrl?: string; still: boolean; w: number; x0: number; x1: number; height: number;
}) {
  const [wave, setWave] = useState<Levels | null>(null);
  const [thumbErr, setThumbErr] = useState<string | null>(null);
  const peaksUrl = serverWaveUrl(url, waveUrl);
  const sound = !video && (!!url || !!peaksUrl);
  useEffect(() => {
    if (!sound) return void setWave(null);
    let gone = false;
    const decode = () => {
      if (!url) return;
      // fallback when no server-made peaks exist: whole-file decode, capped for video files and deferred while playing
      (SOUND_FILE.test(path) ? levels(url) : idleLevels(url, VIDEO_SOUND_BYTES)).then((d) => !gone && setWave(d), () => {});
    };
    if (peaksUrl) {
      waveLevels(peaksUrl).then((d) => !gone && setWave(d), () => !gone && decode());
    } else {
      decode();
    }
    return () => void (gone = true);
  }, [sound, url, peaksUrl, path]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const isStill = still || /\.(png|jpe?g|webp|gif|heic|heif|avif|bmp|tiff?)$/i.test(path);
  const pictures = video && !!url && !isStill;
  const showThumb = pictures && !!thumb && thumbErr !== thumb;
  const span = x1 - x0;
  const shows = span >= 1 && w > 0 && (pictures || !!wave);
  useEffect(() => {
    const c = canvas.current;
    if (!shows || !c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.ceil(span * dpr);
    c.height = Math.ceil(height * dpr);
    const g = c.getContext("2d");
    if (!g) return;
    const sec = (x: number) => from + ((to - from) * x) / w;
    if (!pictures) return void drawWave(g, wave!, sec(x0), sec(x1), c.width, c.height, WAVE);
    let gone = false;
    const tile = Math.max(8, Math.round(height * 0.75));
    for (let i = Math.floor(x0 / tile); i * tile < x1; i++) {
      void thumbAt(url!, Math.floor(sec(i * tile))).then((b) => {
        if (gone || !b) return;
        // a picture filling its tile, cut to it
        const s = Math.max(tile / b.width, height / b.height) * dpr;
        g.save();
        g.beginPath();
        g.rect((i * tile - x0) * dpr, 0, tile * dpr, height * dpr);
        g.clip();
        g.drawImage(b, (i * tile - x0 + tile / 2) * dpr - (b.width * s) / 2, (height * dpr - b.height * s) / 2, b.width * s, b.height * s);
        g.restore();
      });
    }
    return () => void (gone = true);
  }, [shows, pictures, wave, url, from, to, w, x0, x1, span, height]);
  if (video && url && isStill) {
    return (
      <div className="pointer-events-none absolute inset-0 overflow-hidden bg-black/40">
        <img src={url} alt="" draggable={false} className="size-full object-cover" />
      </div>
    );
  }
  if (!shows && !showThumb) return null;
  return (
    <>
      {showThumb && <img src={thumb} alt="" draggable={false} onError={() => setThumbErr(thumb)} className="pointer-events-none absolute inset-0 size-full object-cover opacity-85" />}
      {shows && <canvas ref={canvas} className="pointer-events-none absolute top-0 h-full" style={{ left: `${(x0 / w) * 100}%`, width: `${(span / w) * 100}%` }} />}
    </>
  );
});
