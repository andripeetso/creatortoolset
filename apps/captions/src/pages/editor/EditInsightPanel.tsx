import { useEffect, useRef, useState } from "react";
import { ScanEye } from "lucide-react";
import { editTarget, type EditInsight } from "@contracts/edit-insight";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { frameAt, reviewApi, type ReviewVersion } from "@/lib/review";
import { ReviewCompare } from "@/pages/ReviewCompare";
import { askAbout } from "@/lib/assistant";
import { editInsight, saveEditingNotes, checkDraft, type EditorDraft } from "@/lib/editor";

type Props = { id: string; name: string; draft: EditorDraft; url?: string; dirty: boolean };

export function EditInsightPanel(props: Props) {
  const [open, show] = useState(false);
  return <Dialog open={open} onOpenChange={show}>
    <DialogTrigger asChild>
      <Button size="sm" variant="ghost" aria-label="Edit details"><ScanEye /><span className="hidden xl:inline">Edit details</span></Button>
    </DialogTrigger>
    <DialogContent className="max-h-[90dvh] overflow-auto sm:max-w-2xl">
      <DialogTitle>Edit details</DialogTitle>
      <DialogDescription>Checks and notes for the saved cut</DialogDescription>
      {open && <Details {...props} close={() => show(false)} />}
    </DialogContent>
  </Dialog>;
}

function Details({ id, name, draft, url, dirty, close }: Props & { close: () => void }) {
  const [facts, set] = useState<EditInsight>();
  const [notes, edit] = useState<{ before: string; text: string }>();
  const [unsavedReport, setUnsavedReport] = useState(false);
  const [error, fail] = useState("");
  const [busy, wait] = useState("");
  const [retry, reload] = useState(0);
  const video = useRef<HTMLVideoElement>(null);
  const [point, mark] = useState<{ x: number; y: number; time: number }>();
  const [key, select] = useState("");
  const [picking, pick] = useState(false);
  const [comparison, compare] = useState<{ versions: ReviewVersion[]; time: number }>();
  const [loadError, setLoadError] = useState(false);
  useEffect(() => {
    let active = true;
    mark(undefined);
    pick(false);
    select("");
    compare(undefined);
    setLoadError(false);
    setUnsavedReport(false);
    editInsight(id, name).then(value => {
      if (active) set(value);
    }, () => { if (active) fail("Could not load edit details"); });
    return () => { active = false; };
  }, [id, name, retry, draft.rev, draft.filed?.assetId, draft.filed?.n]);
  if (!facts) return error ? <div role="alert">{error} <Button onClick={() => { fail(""); reload(retry + 1); }}>Retry</Button></div> : <p>Loading…</p>;

  const text = notes?.text ?? facts.preferences;
  const report = facts.evidence;
  const current = report?.current && report.revision === (draft.rev ?? 0);
  const frame = point ? frameAt(point.time, draft.timeline.fps) : -1;
  const layers = draft.view?.tracks.flatMap(t => t.items.filter(i => i.rec <= frame && frame < i.rec + i.len)) ?? [];
  const matched = !dirty && facts.revision === (draft.rev ?? 0) && facts.review && facts.review.assetId === draft.filed?.assetId && facts.review.n === draft.filed.n;
  const save = async (checking: boolean) => {
    wait(checking ? "Checking…" : "Saving…");
    fail("");
    try {
      if (checking) {
        const { evidence, saved } = await checkDraft(id, name);
        set(previous => previous && { ...previous, evidence });
        setUnsavedReport(!saved);
        if (!saved) fail("Check complete. The report could not be saved. Check the current revision and available storage.");
      } else {
        await saveEditingNotes(id, notes?.before ?? facts.preferences, text);
        set(previous => previous && { ...previous, preferences: text });
        edit(undefined);
      }
    } catch (e) { fail(e instanceof Error ? e.message : "Could not update edit details"); }
    finally { wait(""); }
  };
  return <div className="space-y-5 text-sm">
    <p className="text-muted-foreground">{facts.sources} sources · {facts.durationSeconds.toFixed(1)} s · Revision {facts.revision} · {facts.feedbackCount} notes</p>
    {!dirty && !matched && <p>Mark a point on a matching video after the saved cut is in Review.</p>}
    {dirty && <p>Save your timeline to include the latest changes.</p>}
    {matched && url && <section className="space-y-2">
      <div className="relative mx-auto w-fit max-w-full">
        <video ref={video} controls={!picking} src={url} onError={() => setLoadError(true)} onLoadedData={() => setLoadError(false)} className="block max-h-[38dvh] max-w-full rounded-lg" onSeeked={() => mark(undefined)}
          onPlay={() => { pick(false); mark(undefined); }} />
        {picking && <button type="button" aria-label="Select point in frame" className="absolute inset-0 cursor-crosshair"
          onClick={e => {
            const rect = e.currentTarget.getBoundingClientRect();
            const time = video.current!.currentTime;
            mark({ x: e.detail ? (e.clientX - rect.left) / rect.width : 0.5, y: e.detail ? (e.clientY - rect.top) / rect.height : 0.5, time });
            select(""); pick(false);
          }} />}
        {point && <span className="pointer-events-none absolute size-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-black/30 ring-2 ring-black/50"
          style={{ left: point.x * 100 + "%", top: point.y * 100 + "%" }} />}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {loadError && <p role="alert">Could not load the saved video</p>}
        <Button disabled={loadError} size="sm" variant="secondary" onClick={() => { video.current?.pause(); pick(!picking); }}>{picking ? "Cancel selection" : "Mark a point"}</Button>
        {facts.review && facts.review.n > 1 && !picking && <Button variant="secondary" size="sm" disabled={!!busy} onClick={async () => {
          const review = facts.review!;
          video.current?.pause();
          const time = video.current?.currentTime ?? 0;
          wait("Loading versions…");
          fail("");
          try {
            const { asset } = await reviewApi("/api/review/assets/" + review.assetId).get();
            const versions = asset.versions.filter(v => v.status === "ready" && !v.removed);
            if (versions.findIndex(v => v.n === review.n) < 1) fail("No earlier version available");
            else compare({ versions, time });
          } catch { fail("Could not load versions"); }
          finally { wait(""); }
        }}>Compare versions</Button>}
        {comparison && facts.review && <Dialog open onOpenChange={v => { if (!v) compare(undefined); }}>
          <DialogContent showCloseButton={false} aria-describedby={undefined} className="h-dvh w-screen max-w-none border-none p-0 sm:max-w-none">
            <DialogTitle className="sr-only">Compare versions</DialogTitle>
            <ReviewCompare versions={comparison.versions} n={facts.review.n} start={comparison.time}
              media={n => "/api/review/assets/" + facts.review!.assetId + "/v/" + n + "/play"}
              onClose={() => compare(undefined)} />
          </DialogContent>
        </Dialog>}
        {point && !picking && <>
          <select className="max-w-48 truncate rounded-md bg-muted p-2" aria-label="Layer at this time" value={key} onChange={e => select(e.target.value)}>
            <option value="">Frame {frame}</option>
            {layers.map(i => <option key={i.key} value={i.key}>{i.track} · {i.label}</option>)}
          </select>
          <Button size="sm" onClick={() => {
            const target = editTarget(id, name, facts.revision, point.time, point, frame, layers.find(i => i.key === key));
            askAbout("Selected point on saved cut " + JSON.stringify(target));
            close();
          }}>Ask about this</Button>
        </>}
      </div>
    </section>}
    <section className="space-y-2 border-t pt-4">
      <div className="flex items-center justify-between"><h3 className="font-medium">Render checks</h3>
        <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => void save(true)}>Check render</Button></div>
      {!report ? <p>No saved checks</p> : <>
        <p>{unsavedReport ? "Latest check · Not saved" : current ? "Current render" : "Previous render only"} · {new Date(report.at).toLocaleString()}</p>
        <p>Video · {report.video ? "File passed" : "Check failed"} · {report.black == null ? "Frame scan unavailable" : report.black + " black segments · " + report.freezes + " freezes"}</p>
        <p>Audio · {report.audio ? (report.audio.lufs ?? "—") + " LUFS · " + (report.audio.peak ?? "—") + " dBTP" + (report.audio.sampled ? " · Sampled" : "") : "No measurements"}</p>
        <p>{report.frameSeconds.length} frames extracted · {report.issues} issues{report.scriptChecked && " · Script coverage " + report.scriptPercent + "%"}</p>
        {!!report.explanations?.length && <ul className="list-disc space-y-1 ps-5">
          {report.explanations.map((message, i) => <li key={i}>{message}</li>)}
        </ul>}
        {!!report.findings?.length && <details>
          <summary className="cursor-pointer">Findings</summary>
          <ul className="max-h-40 overflow-auto">{report.findings.map(({ label, seconds }, i) =>
            <li key={i}>{label} {seconds == null ? null : matched && url && current ?
              <button className="underline" onClick={() => {
                if (video.current) { video.current.pause(); video.current.currentTime = seconds; }
              }}>{seconds.toFixed(2)} s</button> : seconds.toFixed(2) + " s"}</li>)}</ul>
        </details>}
      </>}
    </section>
    <section className="space-y-2 border-t pt-4">
      <label htmlFor="edit-notes" className="font-medium">My editing preferences</label>
      <p className="text-muted-foreground">The assistant uses these suggestions across versions of this edit. Clear and save to remove them.</p>
      <textarea id="edit-notes" className="min-h-20 w-full rounded-lg border p-3" value={text} disabled={!!busy} onChange={e => edit({ before: notes?.before ?? facts.preferences, text: e.target.value })} />
      <Button size="sm" disabled={!!busy || text === (notes?.before ?? facts.preferences)} onClick={() => void save(false)}>Save preferences</Button>
    </section>
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </div>;
}
