import { useMemo, useState } from "react";
import { Eye, EyeOff, Flag, Plus, X } from "lucide-react";
import { defaultCamera, type CameraLook, type ScreenLook, type Zoom } from "@/lib/screen-recording";
import { typingParts } from "@/lib/screen-edit";
import type { KeyBadge } from "@/lib/screen-keys";
import { clock } from "@/lib/screen-timeline";
import type { Player } from "./usePlayer";
import { Group, PanelButton, SliderRow } from "./controls";

type Props = { look: ScreenLook; player: Player; change: (patch: Partial<ScreenLook>) => void };
const pct = (n: number) => Math.round(n * 100) + "%";
const stamp = (t: number) => clock(t, true);
const item = "flex items-center gap-2 rounded-lg bg-zinc-900 px-2.5 py-2 text-xs text-zinc-300";
export function KeyHistory({ look, player, change, keys }: Props & { keys: KeyBadge[] }) {
  const [page, setPage] = useState(0);
  const runs = useMemo(() => typingParts(keys), [keys]);
  const hidden = new Set(look.hiddenKeys);
  const toggle = (ids: number[]) => {
    const on = ids.every((i) => hidden.has(i));
    for (const id of ids)
      if (on) hidden.delete(id);
      else hidden.add(id);
    change({ hiddenKeys: Array.from(hidden) });
  };
  return (
    <details className="text-xs text-zinc-300">
      <summary className="cursor-pointer">Key history · {keys.length} presses</summary>
      <div className="mt-3 space-y-2">
        {runs.length > 0 && (
          <div className="max-h-32 space-y-1 overflow-y-auto">
            {runs.map((r) => {
              const indices = keys.flatMap((k, i) => (k.typing && k.t >= r.start && k.t <= r.end ? [i] : []));
              return (
                <div key={r.start} className={item}>
                  <button type="button" className="flex-1 text-left" onClick={() => player.seek(r.start)}>
                    Typing · {stamp(r.start)}
                  </button>
                  <button type="button" onClick={() => toggle(indices)}>
                    {indices.every((i) => hidden.has(i)) ? "Restore" : "Hide"}
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <div className="flex items-center justify-between">
          <button type="button" disabled={!page} className="disabled:opacity-30" onClick={() => setPage(page - 1)}>
            Previous
          </button>
          <button
            type="button"
            onClick={() => {
              const i = keys.findIndex((k) => k.t >= player.time());
              setPage(Math.floor((i < 0 ? keys.length - 1 : i) / 30));
            }}
          >
            At playhead
          </button>
          <button
            type="button"
            disabled={(page + 1) * 30 >= keys.length}
            className="disabled:opacity-30"
            onClick={() => setPage(page + 1)}
          >
            Next
          </button>
        </div>
        <div className="max-h-64 space-y-1 overflow-y-auto">
          {keys.slice(page * 30, page * 30 + 30).map((key, j) => {
            const i = page * 30 + j;
            return (
              <div key={i} className={item}>
                <button
                  type="button"
                  className="flex flex-1 items-center gap-3"
                  onClick={() => {
                    player.pause();
                    player.seek(key.t);
                  }}
                >
                  <span className="tabular-nums text-zinc-400">{stamp(key.t)}</span>
                  <kbd className={hidden.has(i) ? "opacity-40 line-through" : "font-semibold"}>{key.label}</kbd>
                </button>
                <button
                  type="button"
                  aria-label={(hidden.has(i) ? "Restore" : "Hide") + " key at " + stamp(key.t)}
                  onClick={() => toggle([i])}
                >
                  {hidden.has(i) ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </details>
  );
}

export function CameraScenes({ look, player, change }: Props) {
  const scenes = look.scenes ?? [];
  const [layout, setLayout] = useState<CameraLook["layout"]>("only");
  const names = { only: "Camera only", hidden: "Screen only", side: "Side by side", bubble: "Bubble", split: "Split" };
  return (
    <details className="text-xs text-zinc-300">
      <summary className="cursor-pointer">Layout changes · {scenes.length}</summary>
      <div className="mt-3 space-y-2">
        <select
          aria-label="New layout"
          className="w-full rounded-lg bg-zinc-900 p-2"
          value={layout}
          onChange={(e) => setLayout(e.target.value as CameraLook["layout"])}
        >
          {Object.entries(names).map(([id, label]) => (
            <option value={id} key={id}>
              {label}
            </option>
          ))}
        </select>
        <PanelButton
          onClick={() => {
            const t = player.time();
            const camera = { ...(look.camera ?? defaultCamera()), layout };
            change({ scenes: [...scenes.filter((s) => Math.abs(s.t - t) > 0.03), { t, camera }].sort((a, b) => a.t - b.t) });
          }}
        >
          <Plus />
          Change at playhead
        </PanelButton>
        {scenes.map((s, i) => (
          <div key={s.t} className={item}>
            <button type="button" className="flex-1 text-left" onClick={() => player.seek(s.t)}>
              {stamp(s.t)} · {names[s.camera.layout]}
            </button>
            <button
              type="button"
              aria-label="Remove layout change"
              onClick={() => change({ scenes: scenes.filter((_, j) => j !== i) })}
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </details>
  );
}

export function ZoomPoints({
  zoom,
  player,
  aim,
  change,
}: {
  zoom: Zoom;
  player: Player;
  aim: (t: number) => { x: number; y: number };
  change: (patch: Partial<Zoom>) => void;
}) {
  const [selected, setSelected] = useState(-1);
  const points = zoom.points ?? [];
  const point = points[selected];
  return (
    <details className="text-xs text-zinc-300">
      <summary className="cursor-pointer">Keyframes · {points.length}</summary>
      <div className="mt-3 space-y-3">
        <PanelButton
          onClick={() => {
            player.pause();
            const t = Math.max(zoom.start, Math.min(player.time(), zoom.end));
            const p = { t, ...aim(t), scale: zoom.scale };
            const list = [...points.filter((o) => Math.abs(o.t - t) > 0.02), p].sort((a, b) => a.t - b.t);
            change({ tracking: "fixed", points: list });
            setSelected(list.indexOf(p));
          }}
        >
          <Plus />
          Add keyframe at pointer
        </PanelButton>
        <div className="flex flex-wrap gap-2">
          {points.map((p, i) => (
            <button
              type="button"
              className={i === selected ? "rounded bg-violet-600 p-1.5" : "rounded bg-zinc-800 p-1.5"}
              key={i}
              onClick={() => {
                player.pause();
                player.seek(p.t);
                setSelected(i);
              }}
            >
              {stamp(p.t)}
            </button>
          ))}
        </div>
        {point && (
          <>
            {(["x", "y", "scale"] as const).map((field) => (
              <SliderRow
                key={field}
                label={{ x: "Horizontal", y: "Vertical", scale: "Depth" }[field]}
                value={point[field]}
                min={field === "scale" ? 1.2 : 0}
                max={field === "scale" ? 4 : 1}
                step={field === "scale" ? 0.1 : 0.005}
                format={field === "scale" ? (n) => n.toFixed(1) + "×" : pct}
                onChange={(v) => change({ points: points.map((p, i) => (i === selected ? { ...p, [field]: v } : p)) })}
              />
            ))}
            <PanelButton
              tone="danger"
              onClick={() => {
                change({ points: points.filter((_, i) => i !== selected) });
                setSelected(-1);
              }}
            >
              Remove keyframe
            </PanelButton>
          </>
        )}
      </div>
    </details>
  );
}

export function Flags({ look, player, change, recorded }: Props & { recorded: number[] }) {
  const markers = look.markers ?? recorded;
  return (
    <Group title="Markers">
      <PanelButton onClick={() => change({ markers: [...new Set([...markers, player.time()])].sort((a, b) => a - b) })}>
        <Flag />
        Mark playhead
      </PanelButton>
      {markers.map((t, i) => (
        <div key={i} className={item}>
          <button type="button" className="flex-1 text-left" onClick={() => player.seek(t)}>
            Marker {i + 1} · {stamp(t)}
          </button>
          <button type="button" aria-label="Remove marker" onClick={() => change({ markers: markers.filter((_, j) => i !== j) })}>
            <X size={14} />
          </button>
        </div>
      ))}
    </Group>
  );
}
