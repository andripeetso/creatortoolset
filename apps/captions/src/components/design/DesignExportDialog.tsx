import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { CheckCircle2, FileArchive, FolderOpen, Images, Layers, Library, ListVideo } from "lucide-react";
import type { Design } from "@contracts/design";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { downloadFrames, slideTypes, type ExportProgress, type SlideFormat } from "@/lib/design/export";
import { sendDesignToFinals, type DesignFinalsResult } from "@/lib/designs";
import { canChooseExportFolder, chooseExportFolder, releaseExportFolder, showExportFolder, type MacExportFolder } from "@/lib/mac-record";
import { onNativeDesignerEvent } from "@/lib/native-designer";

type Props = {
  design: Design;
  scope: string;
  frames: number;
  videos: number;
  selected: boolean;
  canRender: boolean;
  canSendToFinals?: boolean;
  busy: boolean;
  prepare: (format: SlideFormat, signal: AbortSignal) => Promise<{ design: Design; only?: Set<number> }>;
  onClose: () => void;
};

const fileCount = (n: number) => `${n} file${n === 1 ? "" : "s"}`;

function savedFiles(files: string[]) {
  if (!files.length) return "No files saved";
  if (files.length === 1) return files[0];
  const timeline = files.some((file) => file.endsWith(".otio"));
  const media = slideTypes(files.length - Number(timeline), files.filter((file) => file.endsWith(".mp4")).length);
  return timeline ? `${media} and an OTIO timeline` : media;
}

export function DesignExportDialog({ design, scope, frames, videos, selected, canRender, canSendToFinals, busy, prepare, onClose }: Props) {
  const native = canChooseExportFolder();
  const [format, setFormat] = useState<SlideFormat>("slides");
  const [zip, setZip] = useState(false);
  const [target, setTarget] = useState<"files" | "finals">("files");
  const [phase, setPhase] = useState<"options" | "choosing" | "running" | "stopping" | "done" | "failed" | "stopped">("options");
  const [folder, setFolder] = useState<MacExportFolder>();
  const [finalsResult, setFinalsResult] = useState<DesignFinalsResult | null>(null);
  const [progress, setProgress] = useState<ExportProgress>({ label: "Preparing slides" });
  const [written, setWritten] = useState<string[]>([]);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const choosing = phase === "choosing";
  const options = phase === "options" || choosing;
  const running = phase === "running" || phase === "stopping";
  const total = frames + Number(format === "timeline");
  const archive = total > 1 && (!native || zip);
  const types = slideTypes(frames, videos);
  const outputs = format === "posters" ? slideTypes(frames) : format === "timeline" ? `${types} and an OTIO timeline` : types;
  const choices: { id: SlideFormat; icon: typeof Layers; title: string; detail: string }[] = [
    { id: "slides", icon: Layers, title: videos && videos < frames ? "Images and videos" : "Slides", detail: frames > 1 ? `${types}, numbered in slide order` : types },
  ];
  if (canRender && videos > 0) choices.push({
    id: "posters", icon: Images, title: "Still images only", detail: frames === 1 ? "A PNG of the video cover" : `${slideTypes(frames)}, including a still for each video`,
  });
  if (canRender) choices.push({
    id: "timeline", icon: ListVideo, title: "Timeline and media", detail: "Slide files plus an editable timeline (.otio)",
  });

  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => () => {
    if (folder) void releaseExportFolder(folder.id).catch(() => {});
  }, [folder]);

  function prepareWithProgress(signal: AbortSignal) {
    setProgress({ label: "Preparing slides" });
    const off = onNativeDesignerEvent((e) => {
      if (signal.aborted || e.designId !== design.id || (e.scope && e.scope !== scope)) return;
      if (e.type === "video") {
        setProgress({
          label: `Drawing video ${e.n} of ${e.of}`,
          detail: e.frames ? `Frame ${e.drawn} of ${e.frames}` : undefined,
          percent: e.frames ? Math.floor(100 * e.drawn / e.frames) : undefined,
        });
      } else if (e.type === "export-progress") {
        setProgress({
          label: `${e.stage === "slides" ? "Preparing slide" : "Uploading video"} ${e.n} of ${e.of}`,
          percent: e.of > 1 ? Math.floor(100 * (e.n - 1) / e.of) : undefined,
        });
      }
    });
    return prepare(format, signal).finally(off);
  }

  async function start() {
    if (active.current || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setTarget("files");
    setFinalsResult(null);
    setError("");
    setWritten([]);
    setFolder(undefined);
    try {
      let destination: MacExportFolder | undefined;
      if (native) {
        setPhase("choosing");
        const picked = await chooseExportFolder();
        if (!picked) return setPhase("options");
        if (signal.aborted) return void releaseExportFolder(picked.id).catch(() => {});
        destination = picked;
        setFolder(picked);
      }
      setPhase("running");
      const latest = await prepareWithProgress(signal);
      signal.throwIfAborted();
      await downloadFrames(latest.design, {
        only: latest.only, canRender, format, folder: destination?.id, zip: !native || zip, signal,
        progress: setProgress, saved: (name) => setWritten((list) => [...list, name]),
      });
      setPhase("done");
    } catch (e) {
      if (signal.aborted) setPhase("stopped");
      else {
        setError(e instanceof Error && !(e instanceof TypeError) ? e.message : "Could not export the slides. Check the connection and try again.");
        setPhase("failed");
      }
    } finally {
      active.current = null;
    }
  }

  async function sendToFinals() {
    if (active.current || busy || format === "timeline") return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setTarget("finals");
    setFinalsResult(null);
    setError("");
    setWritten([]);
    setFolder(undefined);
    try {
      setPhase("running");
      const latest = await prepareWithProgress(signal);
      signal.throwIfAborted();
      setProgress({ label: "Sending to Finals" });
      const sent = await sendDesignToFinals(
        latest.design.id,
        {
          frames: latest.only?.size ? [...latest.only] : undefined,
          posters: format === "posters",
          at: latest.design.native?.at,
        },
        signal,
      );
      signal.throwIfAborted();
      setFinalsResult(sent);
      setPhase("done");
    } catch (e) {
      if (signal.aborted) setPhase("stopped");
      else {
        setError(e instanceof Error && !(e instanceof TypeError) ? e.message : "Could not send the slides to Finals. Check the connection and try again.");
        setPhase("failed");
      }
    } finally {
      active.current = null;
    }
  }

  const title = options ? "Export slides"
    : running ? phase === "stopping" ? (target === "finals" ? "Stopping send" : "Stopping export") : (target === "finals" ? "Sending to Finals" : "Exporting slides")
    : phase === "failed" ? (target === "finals" ? "Could not send to Finals" : "Export failed")
    : phase === "stopped" ? (target === "finals" ? "Send stopped" : "Export stopped")
    : target === "finals" && finalsResult ? (finalsResult.waiting > 0 && finalsResult.slides === 0 ? "Queued for Finals" : "Sent to Finals")
    : native ? `Saved ${fileCount(written.length)}` : "Download started";
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !running && !choosing) onClose(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] min-w-0 grid-cols-1 gap-5 overflow-y-auto sm:max-w-[30rem]" showCloseButton={false}>
        <DialogHeader className="gap-1">
          <DialogTitle className="flex items-center gap-2 text-xl">
            {phase === "done" && <CheckCircle2 className="size-5 text-emerald-600" />}
            {title}
          </DialogTitle>
          <DialogDescription className="break-words">
            {design.name} · {frames} {selected ? "selected " : ""}slide{frames === 1 ? "" : "s"}{!selected && " on this page"}
          </DialogDescription>
        </DialogHeader>

        {options ? (
          <fieldset disabled={choosing} className="min-w-0 space-y-2">
            <legend className="sr-only">Export format</legend>
            {choices.map(({ id, icon: Icon, title, detail }) => (
              <label key={id} className="flex cursor-pointer items-center gap-3 rounded-lg border px-3.5 py-3 hover:bg-muted/50 has-[:checked]:border-violet-500 has-[:checked]:bg-violet-500/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-violet-500/25">
                <Icon className={`size-5 shrink-0 ${format === id ? "text-violet-600 dark:text-violet-400" : "text-muted-foreground"}`} />
                <span className="min-w-0 flex-1 text-sm">
                  <span className="block font-medium">{title}</span>
                  <span className="block text-muted-foreground">{detail}</span>
                </span>
                <input type="radio" name="slide-format" value={id} checked={format === id} onChange={() => setFormat(id)} className="size-4 shrink-0 accent-violet-600 outline-none" />
              </label>
            ))}
            {native && total > 1 && (
              <label className="flex cursor-pointer items-center gap-2 pt-2 text-sm">
                <input type="checkbox" checked={zip} onChange={(e) => setZip(e.target.checked)} className="size-4 accent-violet-600" />
                Save as one ZIP file
              </label>
            )}
          </fieldset>
        ) : (
          <div className="space-y-4">
            {running && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 font-medium tabular-nums">
                  <span role="status">{progress.label}</span>
                  {progress.percent !== undefined && <span>{progress.percent}%</span>}
                </div>
                <div role="progressbar" aria-label={progress.label} aria-valuenow={progress.percent} className="h-2.5 overflow-hidden rounded-full bg-muted">
                  <div className={`h-full rounded-full bg-violet-600 ${progress.percent === undefined ? "editor-loader-sweep" : "transition-[width]"}`}
                    style={{ width: `${progress.percent ?? 30}%` }} />
                </div>
                {progress.detail && <div className="break-all text-sm text-muted-foreground">{progress.detail}</div>}
              </div>
            )}
            {folder && (
              <div className="flex items-start gap-3 rounded-lg bg-muted/60 p-3 text-sm">
                <FolderOpen className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="break-all font-medium">{folder.path}</div>
                  <div className="break-words text-muted-foreground">
                    {running ? archive ? `ZIP · ${outputs}` : outputs : savedFiles(written)}
                  </div>
                </div>
              </div>
            )}
            {finalsResult && (
              <div className="flex items-start gap-3 rounded-lg bg-muted/60 p-3 text-sm">
                <Library className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="break-words font-medium">{finalsResult.label}</div>
                  <div className="break-words text-muted-foreground">
                    {finalsResult.waiting > 0 && finalsResult.slides === 0
                      ? finalsResult.message ?? `${finalsResult.waiting} slide${finalsResult.waiting === 1 ? "" : "s"} queued for Finals`
                      : `${finalsResult.slides} slide${finalsResult.slides === 1 ? "" : "s"} in Finals${finalsResult.linked ? " · linked to Workshop" : ""}${finalsResult.waiting > 0 ? ` · ${finalsResult.waiting} queued` : ""}`}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
        {!native && target === "files" && <p className="text-sm text-muted-foreground">{archive ? "One ZIP file" : "One file"} in Downloads. Update the Mac app to choose a folder.</p>}
        {error && <p role="alert" className="break-words text-sm text-red-600 dark:text-red-400">{error}</p>}

        <DialogFooter className="items-center border-t pt-4">
          {options ? (
            <>
              {native && <span className="mr-auto text-sm text-muted-foreground">{archive ? "1 ZIP file" : fileCount(total)}</span>}
              <Button variant="ghost" disabled={choosing} onClick={onClose}>Cancel</Button>
              {canSendToFinals && format !== "timeline" && (
                <Button variant="outline" onClick={sendToFinals} disabled={choosing || busy || !frames}>
                  <Library />Send to Finals
                </Button>
              )}
              <Button onClick={start} disabled={choosing || busy || !frames}>
                {native ? <FolderOpen /> : archive ? <FileArchive /> : null}
                {native ? "Choose folder…" : archive ? "Download ZIP" : "Download"}
              </Button>
            </>
          ) : running ? (
            <Button variant="outline" disabled={phase === "stopping"} onClick={() => {
              setPhase("stopping");
              active.current?.abort();
            }}>Stop</Button>
          ) : (
            <>
              {finalsResult && (
                <Button variant="outline" asChild>
                  <Link to={finalsResult.href} onClick={onClose}><Library />Open in Finals</Link>
                </Button>
              )}
              {folder && written.length > 0 && <Button variant="outline" onClick={() => void showExportFolder(folder.id).catch(() => setError("Could not open the folder in Finder"))}>
                <FolderOpen />Open in Finder
              </Button>}
              {phase === "failed" && <Button variant="outline" onClick={() => { setError(""); setFolder(undefined); setFinalsResult(null); setTarget("files"); setPhase("options"); }}>Retry</Button>}
              <Button onClick={onClose}>Done</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
