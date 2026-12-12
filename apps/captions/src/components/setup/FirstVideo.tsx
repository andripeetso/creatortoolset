import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { ArrowDown, ArrowUp, ChevronDown, Film, Play, Plus, X } from "lucide-react";
import type { SetupView } from "@contracts/tools";
import { firstDestination, type FirstTask } from "@contracts/first-task";
import { canChange, type Me, useAuth } from "@/lib/auth";
import { firstWriter, newAttempt } from "@/lib/first-task";
import { assemble, sampleWords, shapeOf, type Shape } from "@/lib/first-video";
import { captionThisVideo, isEditorBusy, useStudio } from "@/lib/store";
import { soundTrack } from "@/lib/audio-decode";
import { confirmDiscardUnsavedProject } from "@/lib/persistence-guard";
import { flushPendingSave } from "@/lib/persist";
import { useWorkspace } from "@/lib/workspace";
import { createDocument, createProject, createSession } from "@/lib/workshop";
import { useSetup } from "@/lib/setup";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { ImportCancelledError } from "@/pages/library/Import";
import type { CaptionStyle } from "@/lib/types";

function Shot({ file, frame, onSize }: { file: File; frame?: Shape; onSize: (shape: Shape) => void }) {
  const [unavailable, setUnavailable] = useState(false);
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    ref.current!.src = url + "#t=0.05";
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <div className="grid h-16 w-20 shrink-0 place-items-center">
    <video ref={ref} muted playsInline preload="metadata" hidden={unavailable} className="rounded bg-black object-contain"
      style={{ aspectRatio: frame === "tall" ? "9 / 16" : frame === "square" ? "1" : "16 / 9",
        ...(frame === "tall" || frame === "square" ? { height: "4rem" } : { width: "5rem" }) }}
      onError={() => setUnavailable(true)}
      onLoadedMetadata={(e) => onSize(shapeOf(e.currentTarget.videoWidth, e.currentTarget.videoHeight))} />
    {unavailable && <span className="text-xs text-muted-foreground">No preview</span>}
  </div>;
}

type Choice = "sample" | "caption" | "cut" | "write" | "ideas" | "connect" | "agents" | "social" | "library";
const link = "rounded px-2 py-1.5 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground";
const key = (file: File) => file.name + "/" + file.size + "/" + file.lastModified;

export function FirstVideo({ me, ready, onDismiss }: { me: Me; ready: boolean; onDismiss: () => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { look: style, script } = (location.state as { look?: CaptionStyle; script?: string } | null) ?? {};
  const picker = useRef<HTMLInputElement>(null);
  const [other, setOther] = useState(false);
  const [manual, setManual] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [sizes, setSizes] = useState<Record<string, Shape>>({});
  const [shape, setShape] = useState<Shape>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [dragging, setDragging] = useState(false);
  const [resume, setResume] = useState<FirstTask>();
  const run = useRef(0);
  const drag = useRef(0);
  const captions = canChange(me, "captions");
  const cut = canChange(me, "editor") && canChange(me, "media");
  const framing = shape ?? (files[0] && sizes[key(files[0])]);
  const done = useSetup((s) => s.view?.done);
  // The first render may show a cached revision from before the last window closed.
  // Share the initial refresh with SetupDialog, then compare that revision at import.
  const opened = useRef<Promise<SetupView | null> | null>(null);
  const attempt = useRef<string | null>(null);
  const working = busy !== "";
  useEffect(() => {
    opened.current = useSetup.getState().load();
    return () => { run.current++; };
  }, []);
  const leave = async () => {
    const close = () => {
      onDismiss();
      navigate("/", { replace: true });
    };
    const ticket = ++run.current;
    if (working || done) return close();
    setBusy("Saving…");
    try {
      const write = await firstWriter();
      if (ticket === run.current && await write({ kind: "start" }) && ticket === run.current) close();
    } catch {
      if (ticket !== run.current) return;
      setBusy("");
      setError("Your choice wasn’t saved. Try again.");
    }
  };
  const choose = async (choice: Choice, selected = files) => {
    if (!ready || working) return;
    const ticket = ++run.current;
    const id = attempt.current ??= newAttempt();
    let workspace = useWorkspace.getState().currentProjectId;
    const live = () => ticket === run.current && me.username === useAuth.getState().me?.username &&
      workspace === useWorkspace.getState().currentProjectId;
    setError("");
    setBusy("Opening…");
    try {
      const expected = (await opened.current)?.first;
      if (!live()) return;
      let file = selected[0];
      if (choice === "caption" || choice === "sample") {
        if (isEditorBusy(useStudio.getState())) throw new Error("Finish the current captions before starting another video.");
        if (!(await confirmDiscardUnsavedProject("Start a new video")) || !live()) return;
        await flushPendingSave();
        if (choice === "sample") {
          const res = await fetch("/Dawn.mp4");
          if (!res.ok) throw new Error("The sample couldn’t open. Try again or choose a video.");
          file = new File([await res.blob()], "Dawn.mp4", { type: "video/mp4" });
        }
        if (!file || !live()) return;
        await readable(file);
      }
      if (!live()) return;
      if (!workspace && !useWorkspace.getState().projects.length && canChange(me, "workshop")) {
        const made = await createProject({ name: "My videos" }, true);
        workspace = made.id;
      }
      if (!live()) return;
      const write = await firstWriter({ attempt: id, expected });
      if (!live()) return;
      let task: FirstTask;
      if (choice === "sample" || choice === "caption") {
        const sample = choice === "sample";
        const noSound = !sample && await soundTrack(file!) === "absent";
        if (!live()) return;
        if (!captionThisVideo(file!, { words: sample ? sampleWords() : undefined, noSound, style, script: sample ? undefined : script }))
          throw new Error("Choose a video file.");
        task = { kind: "captions", id: useStudio.getState().projectId!, sample };
      } else if (choice === "cut") {
        const made = await assemble(selected, framing, setBusy, live, id);
        task = { kind: "edit", id: made.id, draft: made.draft };
      } else if (choice === "write") {
        const session = await createSession({ projectId: workspace ?? undefined, firstAttempt: id });
        task = { kind: "write", id: session.id };
        if (live()) {
          setResume(task);
          await createDocument(session.id, { kind: "reel" });
        }
      } else {
        task = { kind: choice };
      }
      if (!live()) return;
      setResume(task);
      if (await write(task) && live()) navigate(choice === "caption" || choice === "sample" ? "/captions" : firstDestination(task), { replace: true });
    } catch (e) {
      if (live()) {
        const first = (await useSetup.getState().load())?.first;
        if (live() && first?.attempt === id && !first.pending && first.task && first.task.kind !== "start") setResume(first.task);
      }
      if (live() && !(e instanceof ImportCancelledError)) setError(e instanceof Error ? e.message : "This project didn’t open. Try again.");
    } finally {
      if (run.current === ticket) setBusy("");
    }
  };

  function select(batch: File[]) {
    if (!batch.length || working) return;
    const all = [...files, ...batch];
    const bad = all.find((f) => !f.size || !(f.type.startsWith("video/") || /\.(mp4|m4v|mov|webm|mkv)$/i.test(f.name)));
    if (bad) return setError("Choose a readable video. Check " + bad.name + ".");
    if (new Set(all.map(key)).size < all.length) return setError("Choose each clip only once.");
    if (all.length === 1 && captions && !manual) { void choose("caption", all); return; }
    if (!cut) return setError("Choose one clip for captions. Multiple clips need Editor and Media Library access.");
    setError("");
    setFiles(all);
  }
  function move(i: number, j: number) {
    const next = [...files];
    next.splice(j, 0, ...next.splice(i, 1));
    setFiles(next);
  }
  return <Dialog open onOpenChange={(open) => !open && void leave()}>
    <DialogContent onInteractOutside={(e) => e.preventDefault()} className="max-h-[92dvh] gap-5 overflow-y-auto rounded-2xl p-6 sm:max-w-[620px] sm:p-8">
      <div>
        <DialogTitle className="text-2xl font-semibold tracking-tight">{files.length ? "Arrange your clips" : done || style ? "Make a video" : "Make your first video"}</DialogTitle>
        <DialogDescription className="mt-2">{files.length ? "Drag clips or use the arrows to change their order." :
          captions && cut ? "Drop one clip to add captions, or several to make a cut." : captions ? "Drop a clip to add captions." : cut ? "Choose your clips to start an edit." : "Choose where to start."}</DialogDescription>
      </div>
      {resume && !working ? <Button onClick={() => navigate(firstDestination(resume), { replace: true })}>Open existing work</Button> :
      <fieldset disabled={!ready || working} className="grid min-w-0 gap-4">
        {script && <details className="rounded-lg bg-muted p-3 text-sm"><summary>Script for this video</summary>
          <p className="mt-2 whitespace-pre-wrap">{script}</p></details>}
        <input ref={picker} hidden type="file" aria-label="Video files" accept="video/*,.mov,.mp4,.m4v,.mkv,.webm" multiple={cut}
          onChange={(e) => { select(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
        {files.length ? <>
          <ol className="grid gap-2">
            {files.map((file, i) => <li key={key(file)} className="flex items-center gap-2 rounded-lg bg-muted p-2 text-sm" draggable
              onDragStart={() => { drag.current = i; }} onDragOver={(e) => e.preventDefault()} onDrop={() => move(drag.current, i)}>
              <Shot file={file} frame={framing} onSize={(size) => setSizes((s) => ({ ...s, [key(file)]: size }))} />
              <span className="min-w-0 flex-1 truncate">{i+1}. {file.name}</span>
              <button className={link} disabled={!i} onClick={() => move(i, i-1)} aria-label={"Move up " + file.name}><ArrowUp size={16} /></button>
              <button className={link} disabled={i === files.length-1} onClick={() => move(i, i+1)} aria-label={"Move down " + file.name}><ArrowDown size={16} /></button>
              <button className={link} onClick={() => setFiles(files.filter((f) => f !== file))} aria-label={"Remove " + file.name}><X size={16} /></button>
            </li>)}
          </ol>
          <label className="text-sm">Frame <select className="mx-2 rounded border bg-background p-1" value={framing ?? ""} onChange={(e) => setShape(e.target.value as Shape)}>
            <option value="" disabled>Choose frame</option><option value="tall">Vertical · 9:16</option><option value="wide">Wide · 16:9</option><option value="square">Square · 1:1</option>
          </select></label>
          {files.some((file) => sizes[key(file)] && sizes[key(file)] !== framing) &&
            <p className="text-sm text-muted-foreground">The whole picture fits inside the frame. Clips with a different shape have space at the sides or top and bottom.</p>}
          <div className="flex gap-2"><Button variant="outline" onClick={() => picker.current?.click()}><Plus /> Add clips</Button>
            <Button className="flex-1" disabled={!framing} onClick={() => void choose("cut")}>Open in Editor</Button></div>
        </> : <>
          {(captions || cut) && <div onDragOver={(e) => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
            onDrop={(e) => { e.preventDefault(); setDragging(false); select([...e.dataTransfer.files]); }}
            className={"flex flex-col items-center gap-4 rounded-xl border-2 border-dashed py-9 " + (dragging ? "border-primary bg-accent" : "border-border bg-muted/40")}>
            <Film size={38} strokeWidth={1.35} className="text-muted-foreground" />
            <Button size="lg" onClick={() => picker.current?.click()}>Choose videos</Button>
            {cut && captions && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} /> Edit without captions</label>}
          </div>}
          {captions && <button className="flex items-center gap-4 rounded-xl border p-2.5 text-left hover:bg-muted" onClick={() => void choose("sample")}>
            <video src="/Dawn.mp4#t=1" preload="metadata" playsInline muted className="h-16 w-16 rounded-lg object-cover" />
            <span className="flex-1 text-sm font-medium">Try a sample<span className="mt-1 block text-xs font-normal text-muted-foreground">Dawn · 12 seconds · Edit the captions right away</span></span>
            <Play className="mr-3 size-4" />
          </button>}
          <div className="flex flex-wrap justify-between">
            <button className={link} aria-expanded={other} onClick={() => setOther(!other)}>Start another way <ChevronDown className="inline size-4" /></button>
            <button className={link} onClick={() => void leave()}>Explore Home</button>
          </div>
          {(other || (!captions && !cut)) && <div className="grid gap-2 sm:grid-cols-2">
            {cut && <Button variant="outline" onClick={() => void choose("library")}>From Media Library</Button>}
            {canChange(me, "media") && <Button variant="outline" onClick={() => void choose("connect")}>From my phone</Button>}
            {canChange(me, "workshop") && <Button variant="outline" onClick={() => void choose("write")}>Write a script</Button>}
            {canChange(me, "instagram") && <Button variant="outline" onClick={() => void choose("ideas")}>Find ideas</Button>}
            {canChange(me, "instagram") && <Button variant="outline" onClick={() => void choose("social")}>Social accounts</Button>}
            <Button variant="outline" onClick={() => void choose("agents")}>Connect your AI</Button>
          </div>}
        </>}
      </fieldset>}
      {working && <p role="status" className="break-all text-sm">{busy}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </DialogContent>
  </Dialog>;
}

async function readable(file: File) {
  const video = document.createElement("video");
  const url = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => video.videoWidth && video.videoHeight ? resolve() : video.onerror?.(new Event("error"));
      video.onerror = () => reject(new Error("This video couldn’t open. Choose another file or convert it to MP4."));
      video.preload = "metadata";
      video.src = url;
    });
  } finally {
    video.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}
