import { useEffect, useRef, useState } from "react";
import { ScanFace } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FACE_BLUR } from "./face-blur";

const route = `/api/x/${FACE_BLUR}/auto/correct`;
const childrenOnly = "Blur only children’s faces. Leave adults’ faces clear.";
type Correction = { state?: "queued" | "running" | "failed"; who?: string; error?: string };

/** A fresh pick from the original. The displayed version stays put until its replacement arrives. */
export function FixFaceBlur({ versionId, onDone, onKeep }: { versionId: string; onDone: () => void; onKeep: () => Promise<void> }) {
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [job, setJob] = useState<Correction>({});
  const [problem, setProblem] = useState("");
  const done = useRef(onDone);
  done.current = onDone;
  const active = job.state === "queued" || job.state === "running";

  useEffect(() => {
    if (saving) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const r = await fetch(`${route}/${encodeURIComponent(versionId)}`, { signal: controller.signal });
        if (!r.ok) throw new Error();
        const next: Correction = await r.json();
        if (controller.signal.aborted) return;
        setJob(next);
        if (!next.state && active) done.current();
        if (next.state !== "queued" && next.state !== "running") return;
      } catch {
        if (!active || controller.signal.aborted) return;
      }
      timer = setTimeout(check, 4000);
    };
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [versionId, saving, active]);

  const apply = async () => {
    const who = draft?.trim();
    if (!who || saving) return;
    setSaving(true);
    setProblem("");
    try {
      const r = await fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ versionId, who }) });
      if (!r.ok) {
        const why = (await r.json().catch(() => null))?.error;
        setProblem(why || "Could not update face blur");
        return;
      }
      setJob({ state: "queued", who });
      setDraft(undefined);
    } catch {
      setProblem("Could not update face blur");
    } finally {
      setSaving(false);
    }
  };

  if (active) return <p role="status" className="text-xs text-muted-foreground">{job.state === "running" ? "Updating face blur" : "Blur queued"}</p>;
  if (draft !== undefined) return (
    <section className="flex flex-col gap-2 rounded-lg border p-3 text-xs">
      <label className="flex flex-col gap-1.5 font-medium">
        Which faces should be blurred in this photo?
        <textarea autoFocus rows={3} maxLength={500} disabled={saving} value={draft} onChange={(e) => setDraft(e.target.value)}
          className="w-full resize-y rounded-md border bg-background px-2 py-1.5 text-sm font-normal" />
      </label>
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      <div className="flex gap-2">
        <Button size="sm" disabled={saving || !draft.trim()} onClick={() => void apply()}>{saving ? "Queuing" : "Update blur"}</Button>
        <Button size="sm" variant="ghost" disabled={saving} onClick={() => { setDraft(undefined); setProblem(""); }}>Cancel</Button>
      </div>
    </section>
  );
  const failed = job.state === "failed";
  const noMatch = job.error === "No faces matched" || job.error === "No faces found";
  return (
    <div>
      {failed && <p role="status" className="text-xs text-muted-foreground">
        {noMatch || job.error === "The same faces were blurred"
          ? job.error : "Could not update face blur"}. The current blur is unchanged.
      </p>}
      <Button variant="outline" size="sm" disabled={saving} onClick={() => setDraft(job.who ?? childrenOnly)}>
        <ScanFace />{failed ? "Retry" : "Fix face blur"}
      </Button>
      {failed && noMatch && (
        <Button variant="ghost" size="sm" disabled={saving} onClick={async () => {
          setSaving(true);
          try { await onKeep(); } finally { setSaving(false); }
        }}>Use original</Button>
      )}
    </div>
  );
}
