import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Download, X } from "lucide-react";
import { toast } from "sonner";
import { framesReady, DESIGN_LIMITS, type Design, type DesignNative } from "@contracts/design";
import { AppBar } from "@/components/AppBar";
import { DesignLoader } from "@/components/design/DesignLoader";
import { useShareTheme } from "@/components/ShareTheme";
import { Button } from "@/components/ui/button";
import { canChange, useMe } from "@/lib/auth";
import { nativeScript, type NativeScript } from "@/lib/design/native-script";
import { matchesFocus, type DesignFocus } from "@/lib/design/focus";
import { everyLayer } from "@/lib/design/tree";
import { getDesign, saveDesign } from "@/lib/designs";
import { downloadBlob } from "@/lib/download";
import { loadOwnFonts, ownFonts } from "@/lib/design/own-fonts";
import { closeNativeDesigner, designerFonts, designerForChat, drawNativeDesignerVideos, exportNativeDesigner, focusNativeDesigner, hasNativeDesigner, nativeDesignerStatus, onNativeDesignerEvent, openNativeDesigner, reloadNativeDesigner, saveNativeDesigner, saveNativeForChat, setNativeDesignerSystemTheme, setNativeDesignerViewport } from "@/lib/native-designer";
import type { NativeViewport } from "@/lib/native-editor";
import type { NativeDesignerEvent } from "@/lib/native-designer";
import { HIDDEN, readViewport, useSlotSync } from "@/lib/native-slot";
import { slideSequence } from "@/lib/slide-sequence";
import { zipStored } from "@/lib/story-split";
import { SlideAnimation } from "@/components/SlideAnimation";
import { serveSlideMotion } from "@/lib/slide-motion";
import { onTopic } from "@/lib/sync";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const fileName = (name: string) => name.replace(/[^\p{L}\p{N} _-]+/gu, " ").trim().replace(/\s+/g, "-") || "design";
/** How long after a change the design saves by itself. */
const SAVE_AFTER_MS = 4000;

function openingStatus(event: Extract<NativeDesignerEvent, { type: "opening" }>): string {
  switch (event.stage) {
    case "closing": return "Finishing previous design";
    case "fonts": return `Loading font ${event.n} of ${event.of}`;
    case "checking": return "Checking latest version";
    case "download": return "Downloading design";
    case "pictures": return `Loading picture ${event.n} of ${event.of}`;
    case "building": return "Building frames";
    case "canvas": return "Preparing canvas";
    default: return "Opening design";
  }
}

/** A frame the Designer drew at its last full save. The address names the save, so a kept copy is never an older frame. */
const frameUrl = (d: Design, n: number) => `/api/designs/${d.id}/native/frames/${n}?v=${d.native?.at ?? 0}`;
/** A frame that moves, as the video the Designer drew of it at the last export of that save. */
const videoUrl = (d: Design, n: number) => `/api/designs/${d.id}/native/frames/${n}/video?v=${d.native?.at ?? 0}`;

/** The frames as files, a PNG each and an MP4 for one whose video is drawn: one file, or a zip of them in their order. */
async function downloadFrames(d: Design, only?: Set<number>, canRender = false, sequence = false, posters = false): Promise<void> {
  const frames = (d.native?.frames ?? []).flatMap((frame, n) =>
    !only || (frame.id !== undefined && only.has(frame.id)) ? [{ frame: posters ? { ...frame, video: undefined, ms: undefined } : frame, n }] : []);
  if (only && frames.length !== only.size) throw new Error("The selected frames changed. Select them again.");
  if (!d.native || frames.some(({ frame }) => !frame.w || !frame.h)) throw new Error("The latest slides are still being drawn. Try exporting again.");
  if (canRender && frames.some(({ frame }) => frame.ms && !frame.video)) throw new Error("A video could not be drawn. Try exporting again.");
  const early = only && !framesReady(d.native) ? "&selected=1" : "";
  const files: { name: string; data: Uint8Array }[] = [];
  const digits = Math.max(2, String(frames.length).length);
  for (const { n, frame } of frames) {
    const r = await fetch(frame.video ? videoUrl(d, n) : frameUrl(d, n) + early);
    if (!r.ok) throw new Error(`Frame ${n + 1} has no ${frame.video ? "video" : "picture"} yet`);
    files.push({ name: `${fileName(d.name)}-${String(files.length + 1).padStart(digits, "0")}.${frame.video ? "mp4" : "png"}`, data: new Uint8Array(await r.arrayBuffer()) });
  }
  if (!files.length) throw new Error("This design has no frames to export");
  if (sequence) {
    const clips = frames.map(({ frame }, i) => ({ ...frame, file: files[i].name }));
    const edit = slideSequence(d.id, d.name, d.native.revision, clips);
    files.push({ name: fileName(d.name) + ".otio", data: new TextEncoder().encode(edit) });
  }
  if (files.length === 1) downloadBlob(files[0]!.name, new Blob([files[0]!.data as BlobPart], { type: frames[0]!.frame.video ? "video/mp4" : "image/png" }));
  else downloadBlob(`${fileName(d.name)}.zip`, zipStored(files));
}

/** The file types the person will get, including both kinds in a mixed carousel. */
function exportLabel(frames: number, videos = 0): string {
  if (!frames) return "Export";
  const some = (n: number, one: string) => (frames === 1 ? one : `${n} ${one}${n === 1 ? "" : "s"}`);
  if (!videos) return `Export ${some(frames, "PNG")}`;
  return videos >= frames ? `Export ${some(frames, "MP4")}` : `Export ${some(frames - videos, "PNG")} and ${some(videos, "MP4")}`;
}
/** Older Mac apps send the actual layer IDs. A Section includes its nested Sections. */
function pickedFrames(native: DesignNative | undefined, selection: number[]) {
  const ids = new Set(selection);
  return native?.frames.filter((f) => f.id !== undefined && (ids.has(f.id) ||
    (f.section && (ids.has(f.section.id) || f.section.ancestors?.some((id) => ids.has(id)))))) ?? [];
}

function pickedText(ids: number[], saved: boolean) {
  return `Picked: ${ids.length ? "Designer node IDs " + ids.join(", ") : "No Designer layers selected"}. ${saved ? "Saved" : "Local changes are not on the server yet."}`;
}

/**
 * /design/:id decides where a design opens. In a Mac app that has the Designer, every design opens there: its engine
 * draws under the page. Anywhere else a design the Designer keeps shows as its frames' pictures, and one it never had
 * opens in `page`, the page's own designer.
 */
export function DesignGate({ id, page, onDone, focus }: { id: string; page: (design: Design, recheck: boolean) => ReactNode; onDone?: () => void; focus?: DesignFocus }) {
  const editable = canChange(useMe(), "design");
  const [design, setDesign] = useState<Design | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [canRender, setCanRender] = useState(false);
  const [selectionExport, setSelectionExport] = useState(false);
  const [where, setWhere] = useState<"asking" | "native" | "older" | "page">(() => (editable && hasNativeDesigner() ? "asking" : "page"));
  const opening = !design || where === "asking";
  const [recheck, setRecheck] = useState(false);
  // Remember saves until the destination can listen for itself. A burst needs just
  // one catch-up read, even if more preview files keep arriving while it opens.
  useEffect(() => {
    if (!opening) return;
    setRecheck(false);
    return onTopic("designs", () => setRecheck(true));
  }, [id, opening, retry]);
  useEffect(() => {
    let gone = false;
    getDesign(id).then(
      (d) => !gone && setDesign(d),
      (e) => !gone && setError(message(e)),
    );
    if (where === "asking") void nativeDesignerStatus().then((s) => {
      if (gone) return;
      setCanRender(!!s.videos);
      setSelectionExport(!!s.selectionExport);
      setWhere(!s.available ? "page" : s.scoped ? "native" : "older");
    });
    return () => void (gone = true);
    // asked once a design: `where` is only read to see whether there is anything to ask
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, retry]);
  const watching = (where === "page" || where === "older") && !!design?.native;
  useEffect(() => {
    if (!watching) return;
    let gone = false;
    const read = () => void getDesign(id).then((d) => {
      if (!gone) setDesign((old) => !old || old.updatedAt <= d.updatedAt ? d : old);
    }, () => undefined);
    const off = onTopic("designs", read);
    if (recheck) read();
    return () => { gone = true; off(); };
  }, [id, watching, recheck]);
  if (opening) {
    return (
      <div className="flex h-screen flex-col">
        <AppBar tool="Designer" to="/design">{onDone && <Button size="sm" onClick={onDone}>Done</Button>}</AppBar>
        {error ? (
          <div className="flex flex-1 items-center justify-center gap-3">
            <p className="text-sm text-zinc-500">{error}</p>
            <Button size="sm" onClick={() => { setError(null); setRetry((n) => n + 1); }}>Retry</Button>
          </div>
        ) : <DesignLoader design={design} status={design ? "Opening Designer" : "Loading design"} />}
      </div>
    );
  }
  if (onDone && !design.native && design.pages.some((p) => everyLayer(p.layers).some((l) => l.reference))) return page(design, recheck);
  if (where === "native") return <NativeDesignPage key={design.updatedAt} design={design} canRender={canRender} selectionExport={selectionExport} focus={focus} onDone={onDone} onReload={setDesign} />;
  return design.native ? <NativeFrames design={design} focus={focus} onDone={onDone} older={where === "older"} /> : page(design, recheck);
}

/** A design the Designer keeps, where there is no Designer (a plain browser, a phone): its frames as pictures. */
function NativeFrames({ design, focus, onDone, older }: { design: Design; focus?: DesignFocus; onDone?: () => void; older: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const ready = !!design.native && framesReady(design.native);
  const frames = ready ? design.native!.frames : [];
  const gallery = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ready && focus) gallery.current?.querySelector("figure[data-focused]")?.scrollIntoView({ block: "center" });
  }, [focus, ready]);
  return (
    <div className="flex min-h-screen flex-col">
      <AppBar tool="Designer" to="/design" trail={<span className="truncate px-2 py-1 text-sm text-zinc-500">{design.name}</span>}>
        {onDone && <Button size="sm" onClick={onDone}>Done</Button>}
        <Button size="sm" disabled={!frames.length} onClick={() => void downloadFrames(design).catch((e) => setError(message(e)))}>
          <Download className="h-4 w-4" />
          {exportLabel(frames.length, frames.filter((f) => f.video).length)}
        </Button>
      </AppBar>
      <p className="px-6 pt-4 text-sm text-zinc-500">{error ?? (older ? "Update the Mac app to edit this design or finish drawing its slides." : ready ? "This design is edited in the Designer of the Creator Toolset Mac app. Here are its frames as they were last saved." : "The latest slides are still being drawn. Open this design in the Mac app to finish the export.")}</p>
      <div ref={gallery} className="flex flex-wrap gap-6 p-6">
        {frames.map((f, n) => (
          <figure key={n} data-focused={focus && matchesFocus(f.name, focus, f.id) ? "" : undefined} className="flex flex-col gap-2 rounded-md data-[focused]:ring-2 data-[focused]:ring-[var(--tint)] data-[focused]:ring-offset-4">
            {f.video
              ? <video src={videoUrl(design, n)} poster={frameUrl(design, n)} aria-label={f.name} width={f.w} height={f.h} controls loop muted playsInline preload="none" className="h-auto max-h-[70vh] w-auto max-w-full rounded-md border" />
              : <img src={frameUrl(design, n)} alt={f.name} width={f.w} height={f.h} loading="lazy" className="h-auto max-h-[70vh] w-auto max-w-full rounded-md border" />}
            <figcaption className="text-xs text-zinc-500">{f.name}</figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}

/**
 * A design in the Mac app's Designer: the page is the bar over it, and leaves the rest of the window to the Designer.
 * A design made before the Designer had a document for it is rebuilt there from its frames the first time it opens.
 */
function NativeDesignPage({ design: first, canRender, selectionExport, focus, onDone, onReload }: {
  design: Design;
  canRender: boolean;
  selectionExport: boolean;
  focus?: DesignFocus;
  onDone?: () => void;
  onReload: (latest: Design) => void;
}) {
  const [design, setDesign] = useState(first);
  const { choice, setChoice } = useShareTheme();
  const [naming, setNaming] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const queuedName = useRef<string | null>(null);
  const [phase, setPhase] = useState<"opening" | "open" | "error">("opening");
  const [opening, setOpening] = useState("Preparing fonts");
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** The commands that rebuild a design the Designer never had (null: it has one; undefined: being worked out). */
  const [script, setScript] = useState<NativeScript | null | undefined>(first.native ? null : undefined);
  const [saved, setSaved] = useState<"saved" | "unsaved" | "saving">("saved");
  const [exporting, setExporting] = useState(false);
  const [liveExport, setLiveExport] = useState<{ frames: number; videos: number; selected?: number[]; selectedVideos?: number }>();
  /** How far the videos of an export are, in words. */
  const [drawing, setDrawing] = useState<string | null>(null);
  /** Someone else saved this design since it was opened here (the assistant, another computer): the person picks. */
  const [other, setOther] = useState<Design>();
  const otherAt = other?.native?.at ?? other?.updatedAt;
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<number[]>([]);
  // Re-arm even when a quick save ends dirty and React batches both busy updates.
  const [saveAttempt, setSaveAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const knownAt = useRef(first.native?.at ?? 0);
  const saving = useRef(false);
  // The server may announce a different save while our upload or reload is still in flight.
  const recheck = useRef(false);
  const [check, setCheck] = useState(0);
  const settled = useCallback((key: string) => {
    if (scope.current !== key) return;
    saving.current = false;
    setBusy(false);
    if (recheck.current) {
      recheck.current = false;
      setCheck((n) => n + 1);
    }
  }, []);
  const slot = useRef<HTMLDivElement>(null);
  const sentRef = useRef("");
  const dirty = useRef(false);
  const scope = useRef("");
  const mayEdit = canChange(useMe(), "design");
  const [withMotion, setWithMotion] = useState(false);
  useEffect(() => {
    if (phase !== "open" || !mayEdit) return;
    const current = scope.current;
    let stop: (() => void) | undefined;
    let gone = false;
    void nativeDesignerStatus().then((s) => {
      if (!gone && s.motion && s.designId === first.id && current === scope.current) {
        setWithMotion(true);
        stop = serveSlideMotion(first.id, current);
      }
    });
    return () => { gone = true; stop?.(); };
  }, [phase, mayEdit, first.id]);
  const send = useCallback((v: NativeViewport) => {
    const now = JSON.stringify(v);
    if (!scope.current || now === sentRef.current) return;
    sentRef.current = now;
    void setNativeDesignerViewport(scope.current, v);
  }, []);

  const conflict = useCallback(async (key: string) => {
    const d = await getDesign(first.id).catch(() => null);
    if (key !== scope.current) return;
    if (d) setOther(d);
    else setError("Could not check the latest design. Try again.");
  }, [first.id]);

  const saveName = useCallback(async (name: string, key: string) => {
    setRenaming(true);
    try {
      const renamed = await saveDesign(first.id, { name });
      if (scope.current !== key) return;
      setDesign((d) => ({ ...d, name: renamed.name }));
      setNaming(null);
    } catch (e) {
      if (scope.current === key) setError(message(e));
    } finally {
      if (scope.current === key) setRenaming(false);
    }
  }, [first.id]);

  const save = useCallback(async (frames: boolean | "over" | "export" | "message") => {
    const key = scope.current;
    if (!key || saving.current || (otherAt !== undefined && frames !== "over")) return;
    saving.current = true;
    setBusy(true);
    if (frames !== false) setSaved("saving");
    try {
      const target = frames === "over" && !other?.native ? "original" : frames;
      const r = target === "export" ? await exportNativeDesigner(key)
        : target === "message" ? await saveNativeForChat(key, selectionExport)
        : await saveNativeDesigner(key, target, frames === "over" ? otherAt : undefined);
      if (scope.current !== key) return;
      if (!r.ok) {
        setSaved("unsaved");
        if (r.changed) await conflict(key);
        else setError(r.error);
        return;
      }
      if (r.at) knownAt.current = r.at;
      setSaved(dirty.current ? "unsaved" : "saved");
      setError(null);
      setOther(undefined);
      if (r.at && queuedName.current) {
        const name = queuedName.current;
        queuedName.current = null;
        await saveName(name, key);
      }
      return { ...r, at: r.at ?? knownAt.current };
    } finally {
      settled(key);
    }
  }, [conflict, other, otherAt, saveName, selectionExport, settled]);

  const refresh = useCallback(async (d: Design, discard: boolean) => {
    const key = scope.current;
    if (!key || saving.current || !d.native) return;
    if (!discard && dirty.current) return setOther(d);
    saving.current = true;
    setBusy(true);
    try {
      const r = await reloadNativeDesigner(key, d.native.at, discard);
      if (scope.current !== key) return;
      if (!r.ok) {
        if (r.changed) await conflict(key);
        else setError(r.error);
        return;
      }
      knownAt.current = d.native.at;
      dirty.current = false;
      if (discard) {
        queuedName.current = null;
        setNaming(null);
      }
      setOther(undefined);
      setSaved("saved");
      setError(null);
      setDesign(d);
      setLiveExport(undefined);
      setSelection([]);
      setPending(!framesReady(d.native));
    } finally {
      settled(key);
    }
  }, [conflict, settled]);

  useEffect(() => {
    if (phase !== "open") return;
    let gone = false;
    let ticket = 0;
    const readLatest = () => {
      if (saving.current) { recheck.current = true; return; }
      const sequence = ++ticket;
      void getDesign(first.id).then((d) => {
        if (gone || sequence !== ticket || !d.native || d.native.at < knownAt.current) return;
        if (saving.current) { recheck.current = true; return; }
        if (d.native.at === knownAt.current) {
          setDesign(d);
          if (framesReady(d.native)) setPending(false);
        } else void refresh(d, false);
      }, () => undefined);
    };
    const off = onTopic("designs", readLatest);
    // The assistant may have saved between the Mac fetching the file and this listener attaching.
    readLatest();
    return () => { gone = true; off(); };
  }, [first.id, phase, refresh, check]);

  // A design the Designer never had is rebuilt there from its frames, once. The person's own fonts first: the script
  // names each by its family and weight.
  useEffect(() => {
    if (first.native) return;
    let gone = false;
    void loadOwnFonts().then(() => !gone && setScript(nativeScript(first)));
    return () => void (gone = true);
  }, [first]);
  const ready = script !== undefined;

  // Opens the design in the Designer; leaving saves what is not saved yet, with its frames' pictures, and closes it.
  useEffect(() => {
    if (!ready) return;
    const key = crypto.getRandomValues(new Uint32Array(4)).join("-");
    scope.current = key;
    saving.current = false;
    recheck.current = false;
    setBusy(false);
    sentRef.current = "";
    let sent = false;
    setPhase("opening");
    setOpening("Preparing fonts");
    setLiveExport(undefined);
    setSelection([]);
    void (async () => {
      await loadOwnFonts();
      if (scope.current !== key) return;
      setOpening("Opening design");
      sent = true;
      const opened = await openNativeDesigner(key, { designId: first.id, rect: readViewport(slot.current), fonts: designerFonts(ownFonts()), ...(script ? { script: { steps: script.steps, pictures: script.pictures } } : {}) }, first.updatedAt);
      if (scope.current !== key) return;
      if (!opened.ok) {
        send(HIDDEN);
        setError(opened.error);
        setPhase("error");
        return;
      }
      knownAt.current = opened.at ?? first.native?.at ?? 0;
      dirty.current = !!opened.dirty;
      setSaved(opened.dirty ? "unsaved" : "saved");
      setPending(!!opened.pending);
      setError(null);
      setPhase("open");
    })();
    return () => {
      scope.current = "";
      // The bridge checks the live tab and completes any outstanding render before closing it.
      // A quick save still in flight will ignore its reply after unmount. Only a confirmed
      // close can finish that rename now, and only for the design this view belonged to.
      const name = queuedName.current;
      queuedName.current = null;
      if (sent) void closeNativeDesigner(key).then((r) => {
        if (r.ok && name) void saveDesign(first.id, { name }, true).catch((e) => toast.error(message(e)));
        if (!r.ok && !r.changed && r.error !== "This Designer view is no longer open.") toast.error(r.error);
      });
    };
  }, [first, retry, send, ready, script]);

  useSlotSync(slot, phase === "open", send);

  useEffect(() => {
    if (phase !== "open") return;
    return designerForChat(first.id, async () => {
      // The bridge queues this request behind a save that was already in flight.
      const result = saving.current ? await saveNativeForChat(scope.current, selectionExport) : await save("message");
      if (!result?.ok) return { ok: false };
      return { ok: !result.dirty, picked: result.picked && pickedText(result.picked, !result.dirty) };
    });
  }, [first.id, phase, save, selectionExport]);

  useEffect(() => {
    if (!focus || phase !== "open" || !first.native) return;
    const ids = first.native.frames.flatMap((f) => f.id !== undefined && matchesFocus(f.name, focus, f.id) ? [f.id] : []);
    if (!ids.length) return void toast("Those frames are no longer in the design.");
    let current = true;
    void focusNativeDesigner(scope.current, ids).then((result) => {
      if (current && !result.ok) toast.error(result.error === "Invalid Designer request." ? "Update the Mac app to zoom to these frames." : result.error);
    });
    return () => { current = false; };
  }, [first, focus, phase]);

  // A quick save protects the working copy first. Finish previews once editing goes quiet,
  // and retain any render error until a successful retry.
  useEffect(() => {
    if (phase !== "open" || otherAt !== undefined || busy || (saved !== "unsaved" && !(pending && !error))) return;
    if (error && !dirty.current) return;
    const timer = setTimeout(() => void save(!dirty.current), error ? 15000 : SAVE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [phase, otherAt, busy, saved, pending, error, save, saveAttempt]);

  const systemTheme = choice === "system";
  useEffect(() => {
    if (phase === "open" && scope.current) void setNativeDesignerSystemTheme(scope.current, systemTheme);
  }, [phase, systemTheme]);

  useEffect(() => onNativeDesignerEvent((e) => {
    const key = scope.current;
    if (!key || e.designId !== first.id || (e.scope && e.scope !== key)) return;
    if (e.type === "opening") {
      if (e.scope === key) setOpening(openingStatus(e));
    } else if (e.type === "theme") {
      if (e.scope === key) setChoice(e.choice);
    } else if (e.type === "dirty") {
      dirty.current = e.dirty;
      setSaveAttempt((n) => n + 1);
      setSaved((s) => s === "saving" ? s : e.dirty ? "unsaved" : "saved");
    } else if (e.type === "selection") {
      setSelection(e.ids);
    } else if (e.type === "export" && e.scope === key) {
      setLiveExport(e);
    } else if (e.type === "saved") {
      if (e.at) knownAt.current = Math.max(knownAt.current, e.at);
      setPending(!!e.pending);
      void getDesign(first.id).then((d) => {
        if (scope.current === key && d.native?.at === knownAt.current) setDesign(d);
      }, () => undefined);
    } else if (e.type === "video") {
      setDrawing(`Drawing video${e.of > 1 ? ` ${e.n} of ${e.of}` : ""}${e.frames ? ` ${Math.floor((100 * e.drawn) / e.frames)}%` : "…"}`);
    } else if (e.type === "save_error") {
      setSaved("unsaved");
      if (e.changed) void conflict(key);
      else setError(e.error ?? "The design was not saved");
    }
  }), [first.id, conflict, setChoice]);

  const rename = (typed: string) => {
    if (renaming || phase !== "open") return;
    const name = typed.trim().slice(0, DESIGN_LIMITS.name);
    if (!name || name === design.name) {
      queuedName.current = null;
      setNaming(null);
      return;
    }
    // A name change advances the original pages' timestamp. Commit the conversion first,
    // including when its first autosave is already in flight.
    if (!knownAt.current) {
      queuedName.current = name;
      void save(false);
    } else void saveName(name, scope.current);
  };

  // Legacy counts exclude every frame inside a Section, even with nothing selected.
  const selected = selectionExport ? liveExport?.selected : selection.length ? selection : undefined;
  let fallback: DesignNative["frames"] | undefined;
  if (!selectionExport) {
    if (selected) fallback = pickedFrames(design.native, selected);
    else if (design.native?.frames.some((f) => f.section)) fallback = design.native.frames;
  }
  const frames = fallback?.length ?? selected?.length ?? liveExport?.frames ?? design.native?.frames.length ?? design.pages.filter((p) => !p.loose).length;
  const liveVideos = selected ? liveExport?.selectedVideos : liveExport?.videos;
  const videos = (fallback ? undefined : liveVideos)
    ?? (fallback ?? design.native?.frames ?? []).filter((f) => f.video || (canRender && f.ms)).length;

  const exportFrames = async (sequence = false, posters = false) => {
    setExporting(true);
    try {
      // the pictures are drawn now, from the design as it is
      const key = scope.current;
      const result = await save(selectionExport && !posters ? "export" : true);
      if (!result?.at || key !== scope.current) return;
      // a frame that moves is drawn as a video now: too slow for every save, so only an export waits for it
      if (canRender && !selectionExport && !posters) {
        const drawn = await drawNativeDesignerVideos(key);
        if (key !== scope.current) return;
        if (!drawn.ok) throw new Error(drawn.error);
      }
      const latest = await getDesign(design.id);
      if (key !== scope.current) return;
      if (latest.native?.at !== result.at) throw new Error("The design changed. Export again to get the new slides.");
      setDesign(latest);
      const ids = selectionExport ? (posters ? selected : result.selected) : selected && pickedFrames(latest.native, selected).map((f) => f.id!);
      await downloadFrames(latest, ids && new Set(ids), canRender, sequence, posters);
    } catch (e) {
      setError(message(e));
    } finally {
      setExporting(false);
      setDrawing(null);
    }
  };

  return (
    <div className="flex h-screen flex-col">
      <AppBar tool="Designer" to="/design" trail={
          // as wide as the name (an invisible copy sizes it), so the rest of the bar stays free to drag the Mac window
          <span className="inline-grid min-w-0">
            <span aria-hidden className="invisible col-start-1 row-start-1 truncate whitespace-pre border border-transparent px-2 py-1 text-sm">{naming ?? design.name}</span>
            <input
              value={naming ?? design.name}
              readOnly={phase !== "open" || renaming}
              aria-label="Design name"
              title="Rename"
              maxLength={DESIGN_LIMITS.name}
              onChange={(e) => setNaming(e.target.value)}
              onBlur={(e) => rename(e.target.value)}
              onKeyDown={(e) => {
                // Enter saves and leaves the field, Esc puts the saved name back
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") {
                  setNaming(design.name);
                  const field = e.currentTarget;
                  requestAnimationFrame(() => field.blur());
                }
              }}
              className="col-start-1 row-start-1 w-full min-w-0 rounded-md border border-transparent bg-transparent px-2 py-1 text-sm font-normal text-zinc-500 outline-none hover:border-border focus:border-violet-500 focus:text-foreground"
            />
          </span>
        }>
        {onDone && <Button size="sm" disabled={busy || exporting} onClick={() => {
          if (phase !== "open") return onDone();
          void save(true).then((at) => { if (at && scope.current) onDone(); });
        }}>Done</Button>}
        <span className="text-xs text-zinc-500" aria-live="polite">
          {exporting && drawing ? drawing : renaming || saved === "saving" ? "Saving" : saved === "unsaved" ? "Not saved" : pending ? "Preparing previews…" : ""}
        </span>
        {withMotion && mayEdit && phase === "open" && selected?.length === 1 &&
          <SlideAnimation scope={scope.current} design={first.id} frame={selected[0]} selection={selection} onError={setError} />}
        {canRender && frames > 0 && <select value="" aria-label="More export options"
          className="h-8 rounded-md border bg-background px-2 text-xs"
          disabled={phase !== "open" || busy || exporting || otherAt !== undefined}
          onChange={(e) => void exportFrames(e.target.value === "timeline", e.target.value === "posters")}>
          <option value="" disabled>More exports</option>
          <option value="timeline">Timeline and media</option>
          <option value="posters">PNG posters</option>
        </select>}
        <Button size="sm" disabled={phase !== "open" || busy || exporting || otherAt !== undefined || (!frames && (!!selected || saved === "saved"))}
          title={selected ? frames ? "Export selected frames" : "Select a frame or clear the selection" : "Export all frames on this page"}
          onClick={() => void exportFrames()}>
          <Download className="h-4 w-4" />
          {selected && !frames ? "Select a frame" : exportLabel(frames, videos)}
        </Button>
      </AppBar>
      <h3 className="sr-only" data-picked>
        {pickedText(selection, saved === "saved")}
      </h3>
      {other && phase === "open" && (
        <div className="flex items-center gap-3 border-b bg-background px-4 py-2 text-xs">
          <p className="min-w-0 flex-1">{other.native
            ? "This design changed somewhere else while it was open here."
            : "The original design changed before this Mac saved its copy. Keep mine replaces the original with your local edits."}</p>
          {other.native && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void refresh(other, true)}>
              Take that version
            </Button>
          )}
          <Button size="sm" disabled={busy} onClick={() => void save("over")}>
            Keep mine
          </Button>
        </div>
      )}
      {error && phase !== "error" && (
        <div className="flex items-start gap-3 border-b bg-background px-4 py-2 text-xs">
          <p className="min-w-0 flex-1 text-red-600 dark:text-red-400">{error}</p>
          <Button
            size="icon"
            variant="ghost"
            className="h-6 w-6 shrink-0"
            aria-label="Close"
            onClick={() => setError(null)}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
      {/* the Designer is drawn under the page here: nothing is painted over it */}
      <div ref={slot} data-editor-slot={phase === "open" ? "open" : ""} className={`flex min-h-0 flex-1 flex-col items-center justify-center gap-3${phase === "open" ? "" : " bg-background"}`}>
        {phase === "opening" && <DesignLoader design={design} status={opening} />}
        {phase === "error" && (
          <>
            <p className="max-w-md text-center text-sm text-zinc-500">{error ?? "The Designer did not open the design."}</p>
            <Button size="sm" onClick={() => {
              if (!script) return setRetry((n) => n + 1);
              void getDesign(first.id).then(
                (latest) => (latest.updatedAt !== first.updatedAt ? onReload(latest) : setRetry((n) => n + 1)),
                () => setRetry((n) => n + 1),
              );
            }}>
              Try again
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
