import { useState } from "react";
import { canChange, useMe } from "@/lib/auth";
import { useCachedLoad } from "@/lib/local-cache";
import { undoable } from "@/lib/undo";

type Shot = {
  project: string;
  name: string;
  beat: string;
  candidate: string;
  revision: number;
  decision: string;
  action: string;
  reason?: string;
  staged?: boolean;
  title?: string;
  asset?: string;
  placements?: number[];
};
export function ProjectMoments({ library }: { library: string }) {
  const me = useMe();
  const url = "/api/library/" + encodeURIComponent(library) + "/moments";
  const { data, refreshAfterWrite } = useCachedLoad(url, async (): Promise<Shot[]> => {
    const r = await fetch(url);
    if (!r.ok) return [];
    return r.json();
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [project, setProject] = useState("");
  if (!data?.length || !Array.isArray(data)) return null;
  const projects = new Map(data.map((s) => [s.project, s.name]));
  const selected = projects.has(project) ? project : data[0]!.project;
  async function change(s: Shot, undo = false) {
    setBusy(true);
    setError(false);
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: s.project,
          beat: s.beat,
          candidate: s.candidate,
          revision: s.revision,
          undo,
          decision: s.decision === "rejected" ? "pending" : "rejected",
        }),
      });
      if (!r.ok) throw Error();
      const { revision } = await r.json();
      if (!undo) undoable("Updated shot", () => change({ ...s, revision }, true));
      await refreshAfterWrite();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="Project shots" className="flex flex-col gap-2 text-xs">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">Project shots</h3>
      <select
        className="rounded border border-zinc-700 bg-transparent p-1"
        aria-label="Project"
        value={selected}
        onChange={(e) => setProject(e.target.value)}
      >
        {[...projects].map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
      {data
        .filter((s) => s.project === selected)
        .map((s) => (
          <div key={JSON.stringify([s.beat, s.candidate])} className="border-b border-zinc-500/20 pb-2">
            <div className="font-medium">{s.action}</div>
            <span className="capitalize text-zinc-500">
              {s.decision}
              {s.staged ? " · Staged" : ""}
            </span>
            {s.asset && (
              <a
                className="block truncate underline"
                href={"/library?library=" + encodeURIComponent(library) + "&asset=" + encodeURIComponent(s.asset)}
              >
                {s.title}
              </a>
            )}
            {!!s.placements?.length && <p>In this edit at {s.placements.map((t) => t.toFixed(2) + "s").join(", ")}</p>}
            {s.reason && <p>{s.reason}</p>}
            {canChange(me, "media") && s.decision !== "missing" && (
              <button disabled={busy} className="text-zinc-500 hover:underline" onClick={() => void change(s)}>
                {s.decision === "rejected" ? "Reconsider shot" : "Reject shot"}
              </button>
            )}
          </div>
        ))}
      {error && (
        <p role="alert">
          Could not update the shot <button onClick={() => void refreshAfterWrite().then(() => setError(false))}>Retry</button>
        </p>
      )}
    </section>
  );
}
