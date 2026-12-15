import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { AnimationSummary } from "@contracts/animator";
import { listAnimations } from "@/lib/animator";
import { canUse, useMe } from "@/lib/auth";
import { thisMacBridge } from "@/lib/thisMac";

type Layer = { id: number; motion: { link?: { id: string; revision: number } } };
type Snapshot = { document: number; revision: number; layers: Layer[]; selection: number[] };

async function native(scope: string, design: string, request: object) {
  const action = "motion:" + JSON.stringify({ design, ...request });
  const result = await thisMacBridge()?.postMessage("native-designer:session:" + JSON.stringify({ scope, action })) as unknown as {
    ok: boolean; result?: Snapshot; error?: string;
  } | undefined;
  if (!result?.ok || !result.result) throw new Error(result?.error || "Could not reach Designer.");
  return result.result;
}

/** Native selects can open above the embedded canvas. A linked layer can be
 * refreshed without touching its transforms or the other layers on the slide. */
export function SlideAnimation({ scope, design, frame, selection, onError }: {
  scope: string; design: string; frame: number; selection: number[]; onError: (message: string) => void;
}) {
  const enabled = canUse(useMe(), "animator");
  const [items, setItems] = useState<AnimationSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState<string>();
  const version = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    let gone = false;
    const read = () => void listAnimations().then((list) => {
      if (!gone) setItems(list.items.filter((item) => item.hasClip));
    }).catch(() => {});
    read();
    window.addEventListener("focus", read);
    return () => { gone = true; window.removeEventListener("focus", read); };
  }, [enabled, design]);
  useEffect(() => {
    const key = ++version.current;
    setBusy(false);
    setSource(undefined);
    if (enabled && selection.length === 1 && selection[0] !== frame) {
      void native(scope, design, { frame }).then((s) => {
        if (key === version.current) setSource(s.layers.find((n) => n.id === selection[0])?.motion.link?.id);
      }).catch(() => {});
    }
    return () => { version.current++; };
  }, [scope, design, frame, selection, enabled]);

  if (!enabled || (!items.length && !source)) return null;
  const insert = async (animation: string) => {
    const key = version.current;
    setBusy(true);
    try {
      const s = await native(scope, design, { frame });
      if (key !== version.current) return;
      const selected = s.layers.find((n) => n.id === s.selection[0] && n.motion.link?.id === animation);
      await native(scope, design, { uid: s.document, revision: s.revision, label: selected ? "Update animation" : "Add animation",
        edits: [{ op: "link", node: selected?.id ?? frame, animation }] });
    } catch (e) {
      if (key === version.current) onError(e instanceof Error ? e.message : "Could not add the animation.");
    } finally {
      if (key === version.current) setBusy(false);
    }
  };
  return <>
    {source && <Link className="text-xs underline" to={`/animator/${encodeURIComponent(source)}`}>Open animation</Link>}
    <select aria-label="Add animation" value="" className="h-8 max-w-36 rounded-md border bg-background px-2 text-xs"
      disabled={busy} onChange={(e) => { if (e.target.value) void insert(e.target.value); }}>
      <option disabled value="">{busy ? "Adding…" : "Animator"}</option>
      {items.map((item) => <option key={item.id} value={item.id}>{source === item.id ? "Update " : ""}{item.name}</option>)}
    </select>
  </>;
}
