import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { canChange, useMe } from "@/lib/auth";
import { isCloud } from "@/lib/transcribe";
import { skipPreviewCaptions, getClipSnapshot, playerRef, playOriginalFile, probeVideoDims, useStudio, isEditorBusy } from "@/lib/store";
import { flushPendingSave } from "@/lib/persist";
import { assemble, shapeOf } from "@/lib/first-video";
import { exportUnconfirmed, useFirstCreation } from "@/lib/first-task";
import { firstDestination } from "@contracts/first-task";
import { Button } from "@/components/ui/button";

export function FirstPreview({ sample, original, compare, full }: {
  sample: boolean; original: boolean; compare: (on: boolean) => void; full: () => void;
}) {
  const navigate = useNavigate();
  const me = useMe();
  const file = useStudio((s) => s.importedFile ?? (s.activeClipId ? getClipSnapshot(s.activeClipId)?.file : null));
  const cues = useStudio((s) => s.cues);
  const texts = useStudio((s) => s.texts);
  const status = useStudio((s) => s.status);
  const projectId = useStudio((s) => s.projectId);
  const clip = useStudio((s) => s.clips.find((c) => c.id === s.activeClipId));
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    const video = playerRef.video;
    if (!video) return;
    const check = () => setMissing(!!video.error);
    check();
    video.addEventListener("error", check);
    video.addEventListener("loadedmetadata", check);
    return () => {
      video.removeEventListener("error", check);
      video.removeEventListener("loadedmetadata", check);
    };
  }, [clip?.videoUrl]);
  const script = useStudio((s) => s.script);
  const duration = useStudio((s) => s.duration);
  const w = useStudio((s) => s.sourceWidth);
  const h = useStudio((s) => s.sourceHeight);
  const playing = useStudio((s) => s.playing);
  const style = useStudio((s) => s.style);
  const now = useStudio((s) => s.currentTime);
  const busy = useStudio(isEditorBusy);
  const [words, setWords] = useState(false);
  const [doing, setDoing] = useState("");
  const [error, setError] = useState("");
  const [lang, setLang] = useState(() => useStudio.getState().firstLanguage ?? "");
  const caption = cues.findIndex((c) => c.end > now);
  const active = useRef<HTMLInputElement>(null);
  const issue = clip?.captionIssue;
  const reconnect = async (source: File) => {
    if (!clip || doing) return;
    setDoing("Checking video…");
    setError("");
    try {
      const size = await probeVideoDims(source);
      const state = useStudio.getState();
      // A refreshed proxy URL can change its query while we check the original.
      if (state.projectId !== projectId || state.activeClipId !== clip.id ||
          state.videoUrl?.split("?")[0] !== clip.videoUrl.split("?")[0]) return;
      if (!size) return setError("This file couldn’t play. Choose a readable video.");
      if ((clip.duration && Math.abs(clip.duration - size.duration) > 0.25) ||
          (clip.sourceWidth && (size.w !== clip.sourceWidth || size.h !== clip.sourceHeight)) ||
          (clip.originalBytes && source.size !== clip.originalBytes))
        return setError("The picture, length or file size differs. Choose the original " + clip.name + ".");
      if (playOriginalFile(clip.id, source)) setMissing(false);
    } catch { setError("This file couldn’t open. Choose the original video."); }
    finally { setDoing(""); }
  };
  const message = status.phase === "error" ? status.message : issue ?? "";
  const silent = clip?.noSound || /no audio track/i.test(message);
  const decoding = !silent && /decode|audio track|unsupported.*audio/i.test(message);
  const play = (from?: number) => {
    const video = playerRef.video;
    if (from !== undefined) useStudio.getState().seek(from);
    if (!video) {
      if (clip?.videoUrl) useStudio.getState().setPlaying(from !== undefined || !playing);
      return;
    }
    if (from === undefined && !video.paused) video.pause();
    else void video.play().catch(() => setError("This video couldn’t play. Try another file."));
  };
  const change = (highlight: boolean) => {
    const s = useStudio.getState();
    s.snapshotHistory();
    s.setStyle({ animation: highlight ? "karaoke" : "none", highlightColor: "#FFE663" });
    compare(false);
    if (cues.length && !cues.some((c) => c.start <= now && c.end > now)) s.seek(cues[0].start);
  };
  const begin = useFirstCreation();
  const edit = async (extra: File[]) => {
    if (!file || doing) return;
    setDoing("Opening Editor…");
    setError("");
    try {
      const files = [file, ...extra];
      const { attempt, write, current } = await begin(JSON.stringify(files.map((f) => [f.name, f.size, f.lastModified])));
      if (!current()) return;
      await flushPendingSave();
      if (!current()) return;
      const made = await assemble(files, shapeOf(w, h), setDoing, current, attempt);
      const task = { kind: "edit" as const, id: made.id, draft: made.draft };
      if (current() && await write(task) && current()) navigate(firstDestination(task));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Editor didn’t open. Try again.");
    } finally { setDoing(""); }
  };
  const local = useStudio((s) => !isCloud(s.model));
  const progress = status.phase === "loading" ? Math.round(status.progress * 100) :
    status.phase === "extracting" ? status.progress : undefined;
  return <aside className="flex w-[min(340px,43vw)] shrink-0 flex-col gap-4 overflow-y-auto border-l border-white/10 bg-zinc-900 p-5 text-sm">
    <div className="space-y-1">
      <h2 className="text-lg font-semibold">{original || !cues.length && !texts.length ? "Original" : "Preview"}</h2>
      <p className="text-xs text-zinc-400">Full clip · {duration.toFixed(1)} s · {w} × {h}{silent ? " · No audio track" : decoding ? " · Check audio" : " · Original sound"}</p>
    </div>
    {projectId && exportUnconfirmed(projectId) && <p role="status">The last export wasn’t confirmed. Check the destination before exporting again.</p>}
    {missing && clip && <div className="grid gap-2 rounded-lg border border-amber-400/40 p-3">
      <p role="alert" className="break-words">Can’t play {clip.name}. Your edits are still here.</p>
      {file && !clip.videoUrl.startsWith("blob:") && <Button disabled={!!doing} onClick={() => void reconnect(file)}>Use saved original</Button>}
      <label className="cursor-pointer underline">Find missing files<input aria-label="Find missing files" type="file" hidden accept="video/*,.mov,.mkv,.m4v"
        disabled={!!doing} onChange={(event) => {
          const source = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (source) void reconnect(source);
        }} /></label>
    </div>}
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" disabled={missing} onClick={() => play()}>{playing ? "Pause" : "Play"}</Button>
      <Button variant="outline" aria-pressed={original} onClick={() => compare(!original)} disabled={!cues.length && !texts.length}>{original ? "Show edit" : "Compare original"}</Button>
      <Button variant="ghost" onClick={() => { compare(false); useStudio.getState().undoEdit(); }} disabled={busy}>Undo</Button>
    </div>
    {script && <details className="rounded border border-zinc-700 p-2"><summary>My script</summary>
      <p className="mt-2 whitespace-pre-wrap">{script}</p></details>}
    {busy && <div role="status" className="grid gap-2">
      {status.phase === "loading" ? "Loading the speech model…" : status.phase === "extracting" ? "Reading audio…" : "Making captions…"}
      {status.phase === "loading" && <p className="text-xs text-zinc-400">The first download is about 300 MB. You can play your video while it loads.</p>}
      <div className="flex items-center gap-2">
        <progress aria-label="Caption progress" className="w-full accent-violet-400" max={100} value={progress || undefined} />
        {!!progress && <span className="tabular-nums">{progress}%</span>}
      </div>
      {local && (status.phase === "loading" || status.phase === "extracting" || status.phase === "transcribing") &&
        <Button variant="outline" onClick={skipPreviewCaptions}>{cues.length ? "Keep current captions" : "Continue without captions"}</Button>}
      {"detail" in status && <span className="text-xs text-zinc-400">{status.detail}</span>}
      <p className="text-xs text-zinc-400">Style example</p>
      <p className="rounded-lg bg-black p-4 text-center font-bold text-white">A <span className="text-yellow-300">little</span> light</p>
    </div>}
    {!!cues.length && !busy && <>
      <Button onClick={() => { compare(false); play(cues[0].start); }}>Play from first caption</Button>
      <div className="grid grid-cols-2 gap-2">
        {["Clear", "Highlight"].map((name, i) => <button key={name} aria-pressed={(style.animation === "karaoke") === !!i}
          className="rounded-lg border border-zinc-700 bg-black py-4 font-bold text-white aria-pressed:border-violet-400 aria-pressed:ring-1 aria-pressed:ring-violet-400"
          onClick={() => change(!!i)}>{i ? <><span className="text-yellow-300">High</span>light</> : name}</button>)}
      </div>
      <p className="text-xs text-zinc-400">Drag the captions on the video to move them.</p>
      <Button variant="outline" aria-expanded={words} onClick={() => {
        playerRef.video?.pause();
        compare(false);
        setWords(!words);
        if (!words) requestAnimationFrame(() => active.current?.focus());
      }}>Check the words</Button>
      {words && <div className="grid gap-2">{cues.map((c, i) => {
        const line = c.words.map((word) => word.text).join(" ");
        return <input key={c.id + line} className="min-w-0 rounded border border-zinc-700 bg-zinc-950 p-2"
          aria-label={"Caption " + (i + 1)} ref={i === Math.max(0, caption) ? active : undefined} defaultValue={line}
          onFocus={() => useStudio.getState().seek(c.start)}
          onKeyDown={(e) => {
            if (e.key === "Escape") e.currentTarget.value = line;
            if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
          }}
          onBlur={(e) => {
            const value = e.target.value.trim();
            if (!value) { e.target.value = line; return; }
            if (value !== line) useStudio.getState().applyTranscript(cues.map((cue, j) => i === j ? value.split(/\s+/) : cue.words.map((word) => word.text)));
          }} />;
      })}</div>}
    </>}
    {!busy && !cues.length && <>
      <p role="status">{silent ? "This video has no audio track." : decoding ? "The sound didn’t decode. Try a different file or convert the audio first." :
        issue === "Captioning was interrupted." ? issue : message ? "Captioning stopped. Check your connection or try again." : status.phase === "idle" ? "Ready to add words." : "No clear speech detected. Your sound stays in the video."}</p>
      <Button disabled={!duration} onClick={() => {
        playerRef.video?.pause();
        compare(false);
        useStudio.getState().seek(0);
        useStudio.getState().addTextAt(0);
      }}>Add a title</Button>
      {file && canChange(me, "editor") && canChange(me, "media") && <>
        <p className="text-xs text-zinc-400">Start an edit with the original footage. Titles stay in this project.</p>
        <Button variant="outline" disabled={!!doing} onClick={() => void edit([])}>Trim</Button>
        <label className="cursor-pointer text-center">Add clips<input type="file" hidden multiple accept="video/*" onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length) void edit(files);
          e.target.value = "";
        }} /></label>
      </>}
      {doing && <p role="status">{doing}</p>}
    </>}
    {!busy && !!cues.length && issue && <p role="alert">The replacement didn’t finish. Your captions are unchanged. {issue}</p>}
    {!sample && !silent && !busy && <details open={!!issue || undefined}>
      <summary className="cursor-pointer text-zinc-400">{cues.length ? "Change language" : "Try captions"}</summary>
      <select aria-label="Spoken language" className="my-2 block w-full rounded bg-zinc-800 p-2" value={lang} onChange={(e) => setLang(e.target.value)}>
        <option value="">Workspace languages</option>
        {["en","es","fr","de","it","pt","et","nl","pl","fi","ja","ko","zh","ru","uk","ar","hi"].map((code) =>
          <option key={code} value={code}>{new Intl.DisplayNames(["en"], { type: "language" }).of(code)}</option>)}
      </select>
      <Button variant="outline" onClick={() => {
        const s = useStudio.getState();
        useStudio.setState({ firstLanguage: lang, previewProject: s.projectId ?? undefined });
        void s.runTranscription();
      }}>{cues.length ? "Replace captions" : "Retry"}</Button>
    </details>}
    {error && <p role="alert">{error}</p>}
    <div className="mt-auto grid gap-2">
      <Button variant="ghost" disabled={busy} onClick={full}>All controls</Button>
      {!busy && <Button variant="outline" onClick={() => navigate("/?setup=start", { state: { look: style } })}>{sample ? "Use my footage" : "Choose another video"}</Button>}
    </div>
  </aside>;
}
