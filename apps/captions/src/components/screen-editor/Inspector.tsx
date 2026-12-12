import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { AudioLines, Crosshair, Image as ImageIcon, Keyboard, MousePointer2, Plus, Scissors, Trash2, Video, X, ZoomIn } from "lucide-react";
import * as Tabs from "@radix-ui/react-tabs";
import { cn } from "@/lib/utils";
import {
  BACKGROUNDS,
  planZooms,
  backgroundStops,
  defaultCamera,
  naturalSplit,
  outputSize,
  shadowOf,
  trackingOf,
  zoomView,
  type CameraLook,
  type ScreenEvents,
  type ScreenLook,
  type Tracking,
  type Zoom,
} from "@/lib/screen-recording";
import { cameraFor, editCamera } from "@/lib/screen-edit";
import { editFocus, motions } from "@/lib/screen-motion";
import { CameraScenes, KeyHistory, ZoomPoints } from "./Details";
import { clock, zoomSlot } from "@/lib/screen-timeline";
import { soundTracks } from "@/lib/screen-sound";
import { ColorField, Group, PanelButton, Segmented, SliderRow, SwitchRow, Swatches } from "./controls";
import type { Player } from "./usePlayer";

export type InspectorTab = "background" | "pointer" | "zoom" | "sound" | "camera" | "edit";

const COLORS = ["#000000", "#18181b", "#3f3f46", "#f4f4f5", "#ffffff", "#1e1b4b"];

const pct = (v: number) => `${Math.round(v * 100)}`;

/**
 * The side panel: one tab at a time. Background (the frame's shape, what is behind the picture, space, corners,
 * shadow), Pointer, Zoom (the picked zoom, or adding them) and Camera when the recording has one.
 */
export function Inspector({
  tools,
  tab,
  onTab,
  look,
  initial,
  change,
  events,
  duration,
  picked,
  onPick,
  player,
  aim,
  hasCamera,
  faces,
  canClear,
  floor,
}: {
  tools: React.ReactNode;
  tab: InspectorTab;
  onTab: (tab: InspectorTab) => void;
  look: ScreenLook;
  /** What Reset goes back to. */
  initial: ScreenLook;
  change: (patch: Partial<ScreenLook>) => void;
  events: ScreenEvents;
  duration: number;
  picked: number | null;
  onPick: (index: number | null) => void;
  player: Player;
  aim: (t: number) => { x: number; y: number };
  hasCamera: boolean;
  /** Follow my face: whether the face was found in the camera, looked for at all, can be looked for here, how far a search is (0–100). */
  faces: FaceState;
  /** A see-through video can be made here: the background can be None. */
  canClear: boolean;
  /** The least depth a zoom is seen at (lib/screen-recording.ts zoomFloor, in tenths): above 1 where zooms fill the whole frame. */
  floor: number;
}) {
  // a recording of an iPhone or iPad has no pointer log: nothing of the pointer's is offered for it
  const hasPointer = events.moves.length > 0 || events.clicks.length > 0;
  const hasKeys = !!events.keys?.length;
  const hasTyping = useMemo(() => !!events.keys?.some((key) => key.typing), [events.keys]);
  const [currentCam, setCam] = useState(() => cameraFor(look, player.time()));
  useEffect(() => {
    const refresh = (t: number) => setCam(cameraFor(look, t));
    refresh(player.time());
    if (look.scenes?.length) return player.onTime(refresh);
  }, [player, look.camera, look.scenes]);
  const recorded = soundTracks(events);
  const hasSound = recorded.voice !== null || recorded.sound !== null;
  const tabs: { id: InspectorTab; label: string; icon: typeof ImageIcon }[] = [
    { id: "background", label: "Background", icon: ImageIcon },
    ...(hasPointer || hasKeys ? [{ id: "pointer" as const, label: hasKeys ? "Inputs" : "Pointer", icon: hasKeys ? Keyboard : MousePointer2 }] : []),
    { id: "zoom", label: "Zoom", icon: ZoomIn },
    { id: "edit", label: "Edit", icon: Scissors },
    ...(hasSound ? [{ id: "sound" as const, label: "Sound", icon: AudioLines }] : []),
    ...(hasCamera ? [{ id: "camera" as const, label: "Camera", icon: Video }] : []),
  ];
  const shown = tabs.some((t) => t.id === tab) ? tab : "background";
  // where the camera goes back to when it is shown again: where it was last, else where it was when the editor opened
  const camBack = useRef<CameraLook["layout"]>(initial.camera?.layout && initial.camera.layout !== "hidden" ? initial.camera.layout : "bubble");
  if (look.camera && look.camera.layout !== "hidden") camBack.current = look.camera.layout;

  return (
    <Tabs.Root value={shown} onValueChange={(id) => onTab(id as InspectorTab)} data-recording-options className="flex w-80 shrink-0 flex-col border-l border-zinc-800">
      <Tabs.List aria-label="Look" className={cn("gap-1 border-b border-zinc-800 p-2", tabs.length > 5 ? "grid grid-cols-3" : "flex")}>
        {tabs.map((t) => (
          <Tabs.Trigger key={t.id} value={t.id}
            className={cn(
              // sized by their names: "Background" needs more room than "Zoom"
              "flex flex-auto flex-col items-center gap-1 whitespace-nowrap rounded-lg px-1.5 py-2 text-[11px] transition-colors",
              shown === t.id ? "bg-zinc-800 font-medium text-zinc-50" : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200",
            )}
          >
            <t.icon className="h-4 w-4" />
            {t.label}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      <Tabs.Content key={shown} value={shown} className="min-h-0 flex-1 space-y-6 overflow-y-scroll p-4 bars:pr-2">
        {shown === "edit" && tools}
        {shown === "background" &&
          (hasCamera && look.camera?.layout === "split" ? (
            <p className="text-xs text-zinc-400">Split fills the frame edge to edge, with no background, padding, corners or shadow.</p>
          ) : (
            <BackgroundTab look={look} initial={initial} change={change} canClear={canClear} sideCamera={hasCamera && look.camera?.layout === "side"} />
          ))}
        {shown === "pointer" && hasKeys && <KeyboardGroup look={look} change={change} hasTyping={hasTyping} />}
        {shown === "pointer" && hasKeys && <KeyHistory look={look} change={change} player={player} keys={events.keys!} />}
        {shown === "pointer" && hasPointer && <PointerTab look={look} initial={initial} change={change} hasCursors={!!events.cursors?.length} />}
        {shown === "zoom" && (
          <ZoomTab key={picked} look={look} change={change} events={events} duration={duration} picked={picked} onPick={onPick} player={player} aim={aim} floor={floor} />
        )}
        {shown === "sound" && <SoundTab look={look} change={change} events={events} />}
        {shown === "camera" && <CameraScenes look={look} change={change} player={player} />}
        {shown === "camera" && <CameraTab look={{...look,camera:currentCam}} change={patch=>change(editCamera(look,player.time(),patch))} faces={faces} ratio={player.ratio() || 16 / 9} back={camBack.current} />}
      </Tabs.Content>
    </Tabs.Root>
  );
}

type TabProps = { look: ScreenLook; initial: ScreenLook; change: (patch: Partial<ScreenLook>) => void };

function BackgroundTab({ look, initial, change, canClear, sideCamera }: TabProps & { canClear: boolean; sideCamera: boolean }) {
  const [from, to] = backgroundStops(look);
  const kind = look.background === "none" ? "none" : look.background === "color" ? "color" : "gradient";
  const edgeToEdge = look.padding === 0 && look.radius === 0;
  // edge to edge, the background shows only beside a window of another shape than the frame, or beside the camera
  const backgroundSeen = !edgeToEdge || (look.shape !== "source" && !look.fill) || sideCamera;
  return (
    <>
      <Group>
        {/* the recording alone: no padding, corners or shadow. Back off, they are as the editor opened with them (or as at first) */}
        <SwitchRow
          label="Edge to edge"
          checked={edgeToEdge}
          onChange={(on) =>
            change(
              on
                ? { padding: 0, radius: 0, shadow: false }
                : initial.padding > 0
                  ? { padding: initial.padding, radius: initial.radius, shadow: initial.shadow, shadowAmount: initial.shadowAmount }
                  : { padding: 0.06, radius: 0.018, shadow: true },
            )
          }
        />
        <p className="text-xs text-zinc-400">
          {edgeToEdge ? "The recording fills the frame, with square corners." : "The recording on a background, with padding, rounded corners and a shadow."}
        </p>
      </Group>

      {/* the frame's shape is chosen above the picture */}
      {look.shape !== "source" && (
        <Group>
          <SwitchRow label="Fill the frame and follow the pointer" checked={look.fill} onChange={(fill) => change({ fill })} />
        </Group>
      )}

      {backgroundSeen && (
        <Group title="Background">
          <Segmented
            label="Background kind"
            value={kind}
            options={[
              { id: "gradient", label: "Gradient" },
              { id: "color", label: "Colour" },
              ...(canClear ? [{ id: "none" as const, label: "None", title: "Nothing behind the window: Export makes a video with a transparent background" }] : []),
            ]}
            onChange={(k) =>
              change(k === "none" ? { background: "none" } : k === "color" ? { background: "color", color: look.color ?? from } : { background: BACKGROUNDS[0].id })
            }
          />
          {kind === "none" ? null : kind === "gradient" ? (
            <>
              <Swatches
                label="Gradient"
                value={look.background === "custom" ? null : look.background}
                options={BACKGROUNDS.map((b) => ({ id: b.id, label: b.label, fill: `linear-gradient(135deg, ${b.stops[0]}, ${b.stops[1]})` }))}
                onChange={(background) => change({ background })}
              />
              <div className="flex gap-2">
                <ColorField label="Gradient, first colour" value={from} onChange={(c) => change({ background: "custom", stops: [c, to] })} />
                <ColorField label="Gradient, second colour" value={to} onChange={(c) => change({ background: "custom", stops: [from, c] })} />
              </div>
            </>
          ) : (
            <>
              <Swatches
                label="Colour"
                value={COLORS.includes(from.toLowerCase()) ? from.toLowerCase() : null}
                options={COLORS.map((c) => ({ id: c, label: c, fill: c }))}
                onChange={(color) => change({ background: "color", color })}
              />
              <div className="flex">
                <ColorField label="Background colour" value={from} onChange={(color) => change({ background: "color", color })} />
              </div>
            </>
          )}
        </Group>
      )}

      {!edgeToEdge && (
        <Group>
          <SliderRow label="Padding" value={look.padding} min={0} max={0.15} step={0.005} format={pct} initial={initial.padding} onChange={(padding) => change({ padding })} />
          <SliderRow label="Rounded corners" value={look.radius} min={0} max={0.06} step={0.002} format={(v) => `${Math.round(v * 1000)}`} initial={initial.radius} onChange={(radius) => change({ radius })} />
          {/* the shadow falls on the padding: with none, there is nothing to see */}
          {look.padding > 0 && (
            <SliderRow
              label="Shadow"
              value={shadowOf(look)}
              min={0}
              max={1}
              step={0.05}
              format={pct}
              initial={shadowOf(initial)}
              onChange={(v) => change({ shadow: v > 0, shadowAmount: v })}
            />
          )}
        </Group>
      )}
    </>
  );
}

function KeyboardGroup({ look, change, hasTyping }: Omit<TabProps, "initial"> & { hasTyping: boolean }) {
  return (
    <Group title="Keyboard">
      {hasTyping ? (
        <Segmented<NonNullable<ScreenLook["keyboard"]>>
          label="Keys to show"
          value={look.keyboard ?? "all"}
          options={[
            { id: "off", label: "Off" },
            { id: "shortcuts", label: "Shortcuts", title: "Hide ordinary typing" },
            { id: "all", label: "All keys", title: "Include ordinary typing" },
          ]}
          onChange={(keyboard) => change({ keyboard })}
        />
      ) : (
        <SwitchRow label="Show shortcuts" checked={look.keyboard !== "off"} onChange={(on) => change({ keyboard: on ? "shortcuts" : "off" })} />
      )}
      {look.keyboard !== "off" && (
        <>
          <Segmented<NonNullable<ScreenLook["keyPosition"]>>
            label="Key position"
            value={look.keyPosition ?? "bottom"}
            options={[{ id: "top", label: "Top" }, { id: "bottom", label: "Bottom" }]}
            onChange={(keyPosition) => change({ keyPosition })}
          />
          <SliderRow label="Key size" value={look.keySize ?? 1} min={0.6} max={2} step={0.1} format={pct} initial={1} onChange={(keySize) => change({ keySize })} />
          <SliderRow label="Show for" value={look.keyDuration ?? 1.4} min={0.5} max={4} step={0.1} format={(s) => `${s} s`} initial={1.4} onChange={(keyDuration) => change({ keyDuration })} />
        </>
      )}
    </Group>
  );
}

function PointerTab({ look, initial, change, hasCursors }: TabProps & { hasCursors: boolean }) {
  return (
    <Group>
      <SwitchRow label="Show the pointer" checked={!look.pointerHidden} onChange={(on) => change({ pointerHidden: !on })} />
      {!look.pointerHidden && (
        <>
          <SliderRow label="Size" value={look.pointer} min={0.8} max={3} step={0.1} format={(v) => `${v.toFixed(1)}×`} initial={initial.pointer} onChange={(pointer) => change({ pointer })} />
          <SliderRow label="Smooth movement" value={look.smooth} min={0} max={0.8} step={0.01} format={pct} initial={initial.smooth} onChange={(smooth) => change({ smooth })} />
          <SwitchRow label="Remove small shakes" checked={!!look.stabilize} onChange={stabilize=>change({stabilize})} />
          <SwitchRow label="Tilt while moving" checked={!!look.tilt} onChange={tilt=>change({tilt})} />
          {hasCursors && !look.arrowOnly && <SwitchRow label="Reduce cursor flicker" checked={!!look.stableShape} onChange={stableShape=>change({stableShape})} />}
          <p className="text-xs text-zinc-400">End of recording</p>
          <Segmented<NonNullable<ScreenLook["ending"]>> label="End of recording" options={[{id:"natural",label:"Natural"},{id:"hold",label:"Hold still"},{id:"loop",label:"Loop"}]} value={look.ending ?? "natural"} onChange={ending=>change({ending})}/>
          {hasCursors && <SwitchRow label="Always use the arrow" checked={!!look.arrowOnly} onChange={(arrowOnly) => change({ arrowOnly })} />}
          <SwitchRow label="Hide when it stays still" checked={look.hideIdle} onChange={(hideIdle) => change({ hideIdle })} />
          {look.hideIdle && <SliderRow label="Hide after" value={look.idleDelay ?? 2} min={0.5} max={8} step={0.5} format={(s) => `${s} s`} initial={initial.idleDelay} onChange={(idleDelay) => change({ idleDelay })} />}
        </>
      )}
      <SwitchRow label="Show right clicks, double clicks and scrolls" checked={!!look.inputLabels} onChange={inputLabels=>change({inputLabels})} />
      <SwitchRow label="Ring on clicks" checked={look.clickRings} onChange={(clickRings) => change({ clickRings })} />
    </Group>
  );
}

function ZoomTab({
  look,
  change,
  events,
  duration,
  picked,
  onPick,
  player,
  aim,
  floor,
}: {
  look: ScreenLook;
  change: (patch: Partial<ScreenLook>) => void;
  events: ScreenEvents;
  duration: number;
  picked: number | null;
  onPick: (index: number | null) => void;
  player: Player;
  aim: (t: number) => { x: number; y: number };
  floor: number;
}) {
  const zoom = picked !== null ? look.zooms[picked] : undefined;
  const [selected, setSelected] = useState(0);
  const active = zoom?.points?.[selected] ? selected : 0;
  const point = zoom?.points?.[active];
  const hasPoints = look.zooms.some((z) => z.points?.length);
  // where zooms fill the whole frame none is shallower than what covers it: the slider starts there, and the
  // depths shown are the ones seen
  const least = Math.max(1.2, floor);
  const depth = (z: Zoom) => Math.max(z.scale, least);
  const setZoom = (patch: Partial<Zoom>) => change({ zooms: look.zooms.map((z, i) => (i === picked ? { ...z, ...patch, generated:false } : z)) });
  // where the clicks were or, with none, where the pointer was at work (lib/screen-recording.ts autoZooms)
  const laidOut = useMemo(() => planZooms(events,duration,{trim:look.trim,cuts:look.cuts,shape:look.shape,fill:look.fill}), [events,duration,look.trim,look.cuts,look.shape,look.fill]);
  const hasPointer = !!(events.moves.length || events.clicks.length);
  const tracking = (value: Tracking, onChange: (mode: Tracking) => void) => hasPointer && (
    <div className="space-y-2">
      <p className="text-xs text-zinc-400">Tracking</p>
      <Segmented<Tracking>
        label="Tracking"
        value={value === "clicks" && !events.clicks.length ? "fixed" : value}
        options={[
          { id: "auto", label: "Auto", title: "Follow the action and hold steady when the pointer wanders back" },
          { id: "pointer", label: "Pointer", title: "Pan as the pointer approaches the edge, including during drags" },
          ...(events.clicks.length ? [{ id: "clicks" as const, label: "Clicks", title: "Hold the view until a click would fall outside it" }] : []),
          { id: "fixed", label: "Fixed", title: "Stay where you aim the zoom" },
        ]}
        onChange={onChange}
      />
    </div>
  );
  const trackAll = (mode: Tracking) => change({
    follow: mode === "auto" || mode === "pointer" ? mode : mode === "clicks",
    zooms: look.zooms.map((z) => z.points?.length ? z : { ...z, tracking: undefined }),
  });
  const add = () => {
    const slot = zoomSlot(look.zooms, player.time(), duration, "start");
    if (!slot) return;
    const at = aim((slot.start + slot.end) / 2);
    const z: Zoom = { ...slot, x: at.x, y: at.y, scale: look.zooms.at(-1)?.scale ?? 2 };
    const zooms = [...look.zooms, z].sort((a, b) => a.start - b.start);
    change({ zooms });
    onPick(zooms.indexOf(z));
  };

  if (zoom && picked !== null) {
    const target = point ? { ...zoom, ...point } : zoom;
    const setTarget = (x: number, y: number) => setZoom(editFocus(zoom, active, { x, y }));
    return (
      <>
        <Group>
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium tabular-nums text-zinc-200">
              Zoom {clock(zoom.start, true)} – {clock(zoom.end, true)}
            </h3>
            <button type="button" onClick={() => onPick(null)} className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100" aria-label="Back to all zooms" title="Back to all zooms">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          {point && (
            <p className="text-xs text-zinc-400">
              Editing the keyframe at {clock(point.t, true)}. Changing tracking removes this zoom’s keyframes.
            </p>
          )}
          {least < 4 && (
            <SliderRow label="Depth" value={depth(target)} min={least} max={4} step={0.1} format={(v) => `${v.toFixed(1)}×`} onChange={(scale) => setZoom(editFocus(zoom, active, { scale }))} />
          )}
          {tracking(trackingOf(look, zoom), (mode) => setZoom({ tracking: mode, points: undefined }))}
          <ZoomPoints zoom={zoom} player={player} change={setZoom} aim={aim} selected={active} setSelected={setSelected} />
          <AimPad look={look} zoom={target} player={player} fixed={!hasPointer || trackingOf(look, zoom) === "fixed"} onAim={setTarget} />
          {(events.moves.length > 0 || events.clicks.length > 0) && (
            <PanelButton
              onClick={() => {
                const at = aim(player.time());
                setTarget(at.x, at.y);
              }}
              title="Look where the pointer is at the playhead"
            >
              <Crosshair /> {point ? "Aim this keyframe at the pointer" : "Fix on the pointer here"}
            </PanelButton>
          )}
        </Group>
        <EveryZoom look={look} change={change}>
          {hasPointer && look.zooms.some((z) => z !== zoom && !z.points?.length) && (
            <PanelButton onClick={() => trackAll(trackingOf(look, zoom))}>
              {hasPoints ? "Apply tracking to zooms without keyframes" : "Use this tracking for every zoom"}
            </PanelButton>
          )}
        </EveryZoom>
        <Group>
          {look.zooms.length > 1 && (
            <PanelButton onClick={() => change({ zooms: look.zooms.map((z) => ({
              ...z, scale: target.scale, generated: false, points: z.points?.map((p) => ({ ...p, scale: target.scale })),
            })) })}>
              Use {depth(target).toFixed(1)}× for every zoom{hasPoints ? " and keyframe" : ""}
            </PanelButton>
          )}
          <PanelButton
            tone="danger"
            onClick={() => {
              change({ zooms: look.zooms.filter((_, i) => i !== picked), autoFrame:false });
              onPick(null);
            }}
          >
            <Trash2 /> Remove this zoom
          </PanelButton>
        </Group>
      </>
    );
  }

  return (
    <>
      <Group>
        <PanelButton tone="accent" onClick={add}>
          <Plus /> Add a zoom at the playhead
        </PanelButton>
        {laidOut.length > 0 && (
          <PanelButton
            onClick={() => {
              change({ zooms: laidOut, autoFrame:true });
              onPick(null);
            }}
            title="One zoom around each run of clicks (with no clicks, where the pointer was at work); replaces the zooms there are"
          >
            <ZoomIn /> {look.zooms.length ? "Lay out zooms again" : "Lay out zooms"}
          </PanelButton>
        )}
      </Group>
      {look.zooms.length > 0 && (
        <>
          <EveryZoom look={look} change={change}>
            {tracking(trackingOf(look), trackAll)}
            {hasPoints && <p className="text-xs text-zinc-400">Tracking applies to zooms without keyframes.</p>}
          </EveryZoom>
          <Group title="Zooms">
            <PanelButton
              tone="danger"
              onClick={() => {
                change({ zooms: [] });
                onPick(null);
              }}
            >
              <Trash2 /> Remove all zooms
            </PanelButton>
            <div className="space-y-1">
              {look.zooms.map((z, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => onPick(i)}
                  className="flex w-full items-center justify-between rounded-lg bg-zinc-900 px-2.5 py-2 text-xs tabular-nums text-zinc-300 hover:bg-zinc-800"
                >
                  <span>
                    {clock(z.start, true)} – {clock(z.end, true)}
                  </span>
                  <span className="text-zinc-400">{depth(z).toFixed(1)}×</span>
                </button>
              ))}
            </div>
          </Group>
        </>
      )}
    </>
  );
}

/**
 * What holds for every zoom: whether the view moves on to a click it would not show, and what a zoom does to the window the recording
 * sits in. The window can only grow where the whole recording is shown; up to the padding only where the frame has
 * space beside the window (another shape than the recording's).
 */
function EveryZoom({ look, change, children }: { look: ScreenLook; change: (patch: Partial<ScreenLook>) => void; children: React.ReactNode }) {
  // a split fills its part of the frame like a filled frame does (splitLook)
  const filled = (look.fill || look.camera?.layout === "split") && look.shape !== "source";
  const room = look.shape !== "source";
  const fit = look.zoomFit === "frame" ? "frame" : look.zoomFit === "space" && room ? "space" : "inside";
  return (
    <Group title="Every zoom">
      {children}
      <p className="text-xs text-zinc-400">Movement</p>
      <Segmented<keyof typeof motions> label="Movement" options={Object.keys(motions).map(k=>({id:k as keyof typeof motions,label:k}))}
        value={Object.keys(motions).find(k=>Object.entries(motions[k as keyof typeof motions]).every(([name,v])=>look[name as keyof ScreenLook]===v)) as keyof typeof motions}
        onChange={preset=>change(motions[preset])} />
      <SliderRow label="Pan time" value={look.panDuration ?? 0.42} min={0.15} max={0.95} step={0.01} format={s=>s.toFixed(2)+" s"} initial={0.42} onChange={panDuration=>change({panDuration})}/>
      <SliderRow label="Motion blur" value={look.motionBlur ?? 0} min={0} max={1} step={0.05} format={pct} initial={0} onChange={motionBlur=>change({motionBlur})}/>
      <SliderRow label="Zoom in and out" value={look.zoomDuration ?? 1} min={0.25} max={1.5} step={0.05} format={(s) => `${s.toFixed(2)} s`} initial={1} onChange={(zoomDuration) => change({ zoomDuration })} />
      {!filled && (
        <div className="space-y-2">
          <p className="text-xs text-zinc-400">While zoomed, the window</p>
          <Segmented
            stacked
            label="While zoomed, the window"
            value={fit}
            options={[
              { id: "inside", label: "Keeps its size", title: "The window stays as it is; the picture is zoomed inside it" },
              ...(room ? [{ id: "space" as const, label: "Grows up to the padding", title: "The window grows into the empty space beside it, as far as the padding" }] : []),
              { id: "frame", label: "Fills the whole frame", title: "The window grows past the padding until the picture fills the frame" },
            ]}
            onChange={(zoomFit) => change({ zoomFit })}
          />
        </div>
      )}
    </Group>
  );
}

/**
 * Where a zoom looks: the recording's frame, small, with a box around the part the zoom shows. Drag the box, or
 * press anywhere, to aim it.
 */
function AimPad({ look, zoom, player, fixed, onAim }: { look: ScreenLook; zoom: Zoom; player: Player; fixed: boolean; onAim: (x: number, y: number) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const ratio = player.ratio() || 16 / 9;

  useEffect(() => {
    let last = 0;
    const draw = () => {
      const now = performance.now();
      if (now - last < 200) return; // a playing recording redraws the pad five times a second at most
      const c = canvas.current;
      const ctx = c?.getContext("2d", { alpha: false });
      if (c && ctx && player.drawSource(ctx)) last = now;
    };
    draw();
    return player.onFrame(draw);
  }, [player]);

  // the box is the part of the recording the zoom shows, worked out the way the picture itself is laid out (a
  // window that grows with the zoom shows more than 1/depth of each side)
  const out = outputSize(look.shape, ratio * 1000, 1000, 1080);
  const view = zoomView(look, zoom, ratio * 1000, 1000, out.width, out.height);

  const aimAt = (e: { clientX: number; clientY: number }, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    onAim(
      Math.round(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * 1000) / 1000,
      Math.round(Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) * 1000) / 1000,
    );
  };
  const press = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    aimAt(e, el);
    const move = (ev: PointerEvent) => aimAt(ev, el);
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  return (
    <div className="space-y-2">
      <div className="text-xs text-zinc-400">{fixed ? "Target" : "Click to set a fixed target"}</div>
      <div
        onPointerDown={press}
        className="relative cursor-crosshair touch-none overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900"
        style={{ aspectRatio: `${ratio}`, maxHeight: 220 }}
      >
        <canvas ref={canvas} width={560} height={Math.round(560 / ratio)} className="h-full w-full opacity-70" />
        {fixed && <div
          className="pointer-events-none absolute rounded-sm border-2 border-violet-400 bg-violet-400/15 shadow-[0_0_0_9999px_rgba(0,0,0,0.45)]"
          style={{ left: `${view.x * 100}%`, top: `${view.y * 100}%`, width: `${view.w * 100}%`, height: `${view.h * 100}%` }}
        />}
      </div>
    </div>
  );
}

/**
 * Which of the recorded sounds are heard, in the editor and in the video it makes: the voice, and what the Mac (or
 * the device) played. Only the ones that were recorded.
 */
function SoundTab({ look, change, events }: { look: ScreenLook; change: (patch: Partial<ScreenLook>) => void; events: ScreenEvents }) {
  const recorded = soundTracks(events);
  const device = (events.audio ?? []).includes("device");
  return (
    <Group>
      {recorded.voice !== null && <SwitchRow label="Enhance voice" checked={!!look.voicePolish} onChange={voicePolish=>change({voicePolish})}/>}
      {recorded.voice !== null && <SwitchRow label="Voice" checked={look.voice !== false} onChange={(voice) => change({ voice })} />}
      {recorded.sound !== null ? (
        <SwitchRow label={device ? "Device sound" : "Mac sound"} checked={look.sound !== false} onChange={(sound) => change({ sound })} />
      ) : (
        // a switch for a sound that is not in the recording would do nothing: say where it is turned on instead
        <p className="text-xs text-zinc-400">
          {device ? "The device's sound" : "The Mac's sound"} was not recorded: turn on {device ? "Record device sound" : "Record Mac sound"} in the
          recorder's toolbar before recording.
        </p>
      )}
    </Group>
  );
}

const LAYOUTS: { id: CameraLook["layout"]; label: string }[] = [
  { id: "bubble", label: "Bubble" },
  { id: "side", label: "Beside" },
  { id: "split", label: "Split" },
  { id: "only", label: "Alone" },
];

const CORNERS: { id: CameraLook["corner"]; label: string }[] = [
  { id: "tl", label: "Top left" },
  { id: "tr", label: "Top right" },
  { id: "bl", label: "Bottom left" },
  { id: "br", label: "Bottom right" },
];

export type FaceState = { found: boolean; tried: boolean; can: boolean; finding: number | null; find: () => void };

function CameraTab({
  look,
  change,
  faces,
  ratio,
  back,
}: {
  look: ScreenLook;
  change: (patch: Partial<ScreenLook>) => void;
  faces: FaceState;
  ratio: number;
  /** Where the camera goes when it is shown again. */
  back: CameraLook["layout"];
}) {
  const cam = look.camera ?? defaultCamera();
  const set = (patch: Partial<CameraLook>) => change({ camera: { ...cam, ...patch } });
  // a split needs a frame of its own shape to share: from Auto (the recording's shape) it goes wide
  const place = (layout: CameraLook["layout"]) =>
    change(layout === "split" && look.shape === "source" ? { camera: { ...cam, layout }, shape: "16:9" } : { camera: { ...cam, layout } });
  const on = cam.layout !== "hidden";
  // in a split: the camera's share that leaves the screen its whole picture (naturalSplit)
  const out = outputSize(look.shape === "source" ? "16:9" : look.shape, ratio * 1000, 1000, 1080);
  const natural = Math.round(naturalSplit(out.width, out.height, ratio) * 100) / 100;
  // the face decides where the cut looks: Left – right and Up – down would do nothing
  const following = !!cam.follow && faces.found;
  return (
    <>
      <Group>
        <SwitchRow label="Show the camera" checked={on} onChange={(show) => place(show ? back : "hidden")} />
        {on && <Segmented label="Camera layout" value={cam.layout} options={LAYOUTS} onChange={place} />}
        {cam.layout === "split" && (
          <>
            <SliderRow
              label="Camera width"
              value={cam.split ?? natural}
              min={0.2}
              max={0.8}
              step={0.01}
              format={pct}
              initial={natural}
              onChange={(split) => set({ split })}
            />
            {Math.abs((cam.split ?? natural) - natural) > 0.005 && (
              <p className="text-xs text-zinc-400">The screen is cut to fill its part; the cut follows the pointer. Reset gives it its whole picture.</p>
            )}
            <SwitchRow label="Camera on the left" checked={!!cam.left} onChange={(left) => set({ left })} />
          </>
        )}
        {cam.layout === "side" && (
          <>
            <SliderRow label="Camera width" value={cam.split ?? 0.38} min={0.2} max={0.6} step={0.01} format={pct} initial={0.38} onChange={(split) => set({ split })} />
            <SliderRow
              label="Space between"
              value={cam.gap ?? Math.max(look.padding, 0.012)}
              min={0}
              max={0.1}
              step={0.002}
              format={(v) => `${Math.round(v * 1000)}`}
              initial={Math.max(look.padding, 0.012)}
              onChange={(gap) => set({ gap })}
            />
            <SwitchRow label="Camera on the left" checked={!!cam.left} onChange={(left) => set({ left })} />
          </>
        )}
        {cam.layout === "bubble" && (
          <>
            <SliderRow label="Size" value={cam.size} min={0.12} max={0.4} step={0.01} format={pct} initial={defaultCamera().size} onChange={(size) => set({ size })} />
            <SwitchRow label="Move away from clicks" checked={!!look.avoidCamera} onChange={avoidCamera=>change({avoidCamera})} />
            <SliderRow label="Size while zoomed" value={cam.zoomSize ?? 1} min={0} max={1} step={0.05} format={(v) => v === 0 ? "Hidden" : `${pct(v)}%`} initial={1} onChange={(zoomSize) => set({ zoomSize })} />
            <div className="flex items-center justify-between text-xs text-zinc-400">
              Corner
              <div role="radiogroup" aria-label="The bubble's corner" className="grid grid-cols-2 gap-1">
                {CORNERS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    role="radio"
                    aria-checked={cam.corner === c.id}
                    aria-label={c.label}
                    title={c.label}
                    onClick={() => set({ corner: c.id })}
                    className={cn("h-5 w-8 rounded", cam.corner === c.id ? "bg-violet-500" : "bg-zinc-800 hover:bg-zinc-700")}
                  />
                ))}
              </div>
            </div>
            <Segmented
              label="The bubble's shape"
              value={cam.shape}
              options={[
                { id: "circle", label: "Circle" },
                { id: "rounded", label: "Rounded" },
              ]}
              onChange={(shape) => set({ shape })}
            />
          </>
        )}
        {cam.layout !== "hidden" && <SwitchRow label="Mirror" checked={cam.mirror} onChange={(mirror) => set({ mirror })} />}
      </Group>
      {cam.layout !== "hidden" && (
        <Group title="Framing">
          {(faces.found || faces.can) && (
            <SwitchRow
              label="Follow the face"
              checked={!!cam.follow && (faces.found || faces.finding !== null)}
              onChange={(follow) => {
                set({ follow });
                if (follow && !faces.found) faces.find();
              }}
            />
          )}
          {faces.finding !== null ? (
            <p className="text-xs tabular-nums text-zinc-400">Finding the face… {faces.finding}%</p>
          ) : cam.follow && faces.tried && !faces.found ? (
            <p className="text-xs text-zinc-400">No face found</p>
          ) : null}
          {following ? (
            <p className="text-xs text-zinc-400">Scroll over the camera in the picture to zoom.</p>
          ) : (
            <p className="text-xs text-zinc-400">Drag the camera in the picture to move it, scroll over it to zoom.</p>
          )}
          <SliderRow label="Zoom" value={cam.zoom ?? 1} min={1} max={3} step={0.05} format={(v) => `${v.toFixed(1)}×`} initial={1} onChange={(zoom) => set({ zoom })} />
          {!following && (
            <>
              <SliderRow label="Left – right" value={cam.x ?? 0.5} min={0} max={1} step={0.01} format={pct} initial={0.5} onChange={(x) => set({ x })} />
              <SliderRow label="Up – down" value={cam.y ?? 0.5} min={0} max={1} step={0.01} format={pct} initial={0.5} onChange={(y) => set({ y })} />
            </>
          )}
        </Group>
      )}
    </>
  );
}
