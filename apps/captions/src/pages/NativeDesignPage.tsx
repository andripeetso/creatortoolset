import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Download, X } from "lucide-react";
import { DESIGN_LIMITS, type Design } from "@contracts/design";
import { AppBar } from "@/components/AppBar";
import { Button } from "@/components/ui/button";
import { canChange, useMe } from "@/lib/auth";
import { nativeScript } from "@/lib/design/native-script";
import { getDesign, saveDesign } from "@/lib/designs";
import { downloadBlob } from "@/lib/download";
import { loadOwnFonts, ownFonts } from "@/lib/design/own-fonts";
import { closeNativeDesigner, designerFonts, hasNativeDesigner, nativeDesignerStatus, onNativeDesignerEvent, openNativeDesigner, reloadNativeDesigner, saveNativeDesigner, setNativeDesignerViewport } from "@/lib/native-designer";
import type { NativeViewport } from "@/lib/native-editor";
import { HIDDEN, readViewport, useSlotSync } from "@/lib/native-slot";
import { zipStored } from "@/lib/story-split";
import { onTopic } from "@/lib/sync";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const fileName = (name: string) => name.replace(/[^\p{L}\p{N} _-]+/gu, " ").trim().replace(/\s+/g, "-") || "design";
/** How long after a change the design saves by itself. */
const SAVE_AFTER_MS = 4000;

/** A frame the Designer drew at its last full save. The address names the save, so a kept copy is never an older frame. */
const frameUrl = (d: Design, n: number) => `/api/designs/${d.id}/native/frames/${n}?v=${d.native?.at ?? 0}`;

/** The frames as files: one PNG, or a zip of them in their order. */
async function downloadFrames(d: Design): Promise<void> {
  const frames = d.native?.frames ?? [];
  const files: { name: string; data: Uint8Array }[] = [];
  for (const n of frames.keys()) {
    const r = await fetch(frameUrl(d, n));
    if (!r.ok) throw new Error(`Frame ${n + 1} has no picture yet`);
    files.push({ name: `${fileName(d.name)}-${String(n + 1).padStart(2, "0")}.png`, data: new Uint8Array(await r.arrayBuffer()) });
  }
  if (!files.length) throw new Error("This design has no frames to export");
  if (files.length === 1) downloadBlob(files[0]!.name, new Blob([files[0]!.data as BlobPart], { type: "image/png" }));
  else downloadBlob(`${fileName(d.name)}.zip`, zipStored(files));
}

const exportLabel = (frames: number) => (frames === 1 ? "Export PNG" : `Export ${frames} PNGs`);

/**
 * /design/:id decides where a design opens. In a Mac app that has the Designer, there: its engine draws under the page.
 * Anywhere else a design the Designer keeps shows as its frames' pictures, and one it never had opens in `page`, the
 * page's own designer.
 */
export function DesignGate({ id, page }: { id: string; page: () => ReactNode }) {
  const editable = canChange(useMe(), "design");
  const [design, setDesign] = useState<Design | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [where, setWhere] = useState<"asking" | "native" | "page">(() => (editable && hasNativeDesigner() ? "asking" : "page"));
  useEffect(() => {
    let gone = false;
    getDesign(id).then(
      (d) => !gone && setDesign(d),
      (e) => !gone && setError(message(e)),
    );
    if (where === "asking") void nativeDesignerStatus().then((s) => !gone && setWhere(s.available ? "native" : "page"));
    return () => void (gone = true);
    // asked once a design: `where` is only read to see whether there is anything to ask
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  if (!design || where === "asking") {
    return (
      <div className="flex min-h-screen flex-col">
        <AppBar tool="Designer" to="/design" />
        <p className="p-6 text-sm text-zinc-500">{error ?? "Opening the design…"}</p>
      </div>
    );
  }
  if (where === "native") return <NativeDesignPage design={design} />;
  return design.native ? <NativeFrames design={design} /> : page();
}

/** A design the Designer keeps, where there is no Designer (a plain browser, a phone): its frames as pictures. */
function NativeFrames({ design }: { design: Design }) {
  const [error, setError] = useState<string | null>(null);
  const frames = design.native?.frames ?? [];
  return (
    <div className="flex min-h-screen flex-col">
      <AppBar tool="Designer" to="/design" trail={<span className="truncate px-2 py-1 text-sm text-zinc-500">{design.name}</span>}>
        <Button size="sm" disabled={!frames.length} onClick={() => void downloadFrames(design).catch((e) => setError(message(e)))}>
          <Download className="h-4 w-4" />
          {exportLabel(frames.length)}
        </Button>
      </AppBar>
      <p className="px-6 pt-4 text-sm text-zinc-500">{error ?? "This design is edited in the Designer of the Creator Toolset Mac app. Here are its frames as they were last saved."}</p>
      <div className="flex flex-wrap gap-6 p-6">
        {frames.map((f, n) => (
          <figure key={n} className="flex flex-col gap-2">
            {f.w ? <img src={frameUrl(design, n)} alt={f.name} width={f.w} height={f.h} loading="lazy" className="h-auto max-h-[70vh] w-auto max-w-full rounded-md border" /> : <div className="flex h-40 w-32 items-center justify-center rounded-md border text-xs text-zinc-500">Not drawn yet</div>}
            <figcaption className="text-xs text-zinc-500">{f.name}</figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}

/** A design in the Mac app's Designer: the page is the bar over it, and leaves the rest of the window to the Designer. */
function NativeDesignPage({ design: first }: { design: Design }) {
  const [design, setDesign] = useState(first);
  const [naming, setNaming] = useState<string | null>(null);
  const [phase, setPhase] = useState<"opening" | "open" | "error">("opening");
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** What of an older design could not be carried into the Designer, said once when it is first opened there. */
  const [notes, setNotes] = useState<string[]>([]);
  const [saved, setSaved] = useState<"saved" | "unsaved" | "saving">("saved");
  const [exporting, setExporting] = useState(false);
  /** Someone else saved this design since it was opened here (the assistant, another computer): the person picks. */
  const [elsewhere, setElsewhere] = useState(false);
  /** The save of the server's document this page last knew (Design.native.at), and whether one of its own is on its way. */
  const knownAt = useRef(first.native?.at ?? 0);
  const saving = useRef(false);
  const slot = useRef<HTMLDivElement>(null);
  const sentRef = useRef("");
  const dirty = useRef(false);
  /** Tells the Mac app where the slot is, once per change. */
  const send = useCallback((v: NativeViewport) => {
    const now = JSON.stringify(v);
    if (now === sentRef.current) return;
    sentRef.current = now;
    void setNativeDesignerViewport(v);
  }, []);

  /** Saves the open design. `frames`: also draws each frame as a picture (slower: when leaving and before an export). */
  const save = useCallback(async (frames: boolean | "over"): Promise<boolean> => {
    setSaved("saving");
    saving.current = true;
    const r = await saveNativeDesigner(frames);
    saving.current = false;
    if (!r.ok) {
      setSaved("unsaved");
      if (r.changed) setElsewhere(true);
      else setError(r.error);
      return false;
    }
    setError(null);
    setElsewhere(false);
    return true;
  }, []);

  /** The other version is taken: the Designer opens the server's document in place of this one. */
  const takeTheirs = useCallback(async () => {
    setElsewhere(false);
    const r = await reloadNativeDesigner();
    if (!r.ok) return setError(r.error);
    dirty.current = false;
    setSaved("saved");
    const d = await getDesign(first.id).catch(() => null);
    if (d) {
      knownAt.current = d.native?.at ?? 0;
      setDesign(d);
    }
  }, [first.id]);

  // A save made somewhere else while the design is open here: with nothing changed here it is simply taken; with
  // changes here, the person picks which stays. (This page's own saves are told apart by their time.)
  useEffect(
    () =>
      onTopic("designs", () => {
        if (saving.current) return;
        void getDesign(first.id).then(
          (d) => {
            if (saving.current || !d.native || d.native.at <= knownAt.current) return;
            if (dirty.current) setElsewhere(true);
            else void takeTheirs();
          },
          () => undefined,
        );
      }),
    [first.id, takeTheirs],
  );

  // Opens the design in the Designer; leaving saves what is not saved yet, with its frames' pictures, and closes it.
  useEffect(() => {
    let gone = false;
    setPhase("opening");
    void (async () => {
      // the person's own fonts first: the script names each by its family and weight, and the Designer is handed them
      await loadOwnFonts();
      if (gone) return;
      // a design the Designer never had is rebuilt there from its frames, once
      const script = first.native ? null : nativeScript(first);
      const opened = await openNativeDesigner({ designId: first.id, rect: readViewport(slot.current), fonts: designerFonts(ownFonts()), ...(script ? { script: { steps: script.steps, pictures: script.pictures } } : {}) });
      if (gone) return;
      if (!opened.ok) {
        // it was given the slot: one that did not open must not take the pointer from Try again
        send(HIDDEN);
        setError(opened.error);
        setPhase("error");
        return;
      }
      setNotes(script?.notes ?? []);
      setError(null);
      setPhase("open");
    })();
    return () => {
      gone = true;
      void (async () => {
        if (dirty.current) await saveNativeDesigner(true);
        await closeNativeDesigner();
      })();
    };
  }, [first, retry, send]);

  useSlotSync(slot, phase === "open", send);

  // The Designer says when the design changed and when it reached the server; a change saves itself a moment later.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onNativeDesignerEvent((e) => {
      if (e.designId !== first.id) return;
      if (e.type === "dirty") {
        dirty.current = e.dirty;
        setSaved((s) => (e.dirty ? (s === "saving" ? s : "unsaved") : "saved"));
        clearTimeout(timer);
        if (e.dirty) timer = setTimeout(() => void save(false), SAVE_AFTER_MS);
      } else if (e.type === "saved") {
        if (e.at) knownAt.current = Math.max(knownAt.current, e.at);
        // its frames may have changed: the count on Export, and their pictures
        void getDesign(first.id).then(setDesign, () => undefined);
      } else if (e.type === "save_error") {
        setSaved("unsaved");
        if (e.changed) setElsewhere(true);
        else setError(e.error ?? "The design was not saved");
      }
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, [first.id, save]);

  const rename = (typed: string) => {
    setNaming(null);
    const name = typed.trim().slice(0, DESIGN_LIMITS.name);
    const old = design.name;
    if (!name || name === old) return;
    setDesign((d) => ({ ...d, name }));
    saveDesign(design.id, { name }).catch((e) => {
      setDesign((d) => ({ ...d, name: old }));
      setError(message(e));
    });
  };

  const exportFrames = async () => {
    setExporting(true);
    try {
      // the pictures are drawn now, from the design as it is
      if (!(await save(true))) return;
      await downloadFrames(await getDesign(design.id));
    } catch (e) {
      setError(message(e));
    } finally {
      setExporting(false);
    }
  };

  const frames = design.native?.frames.length ?? design.pages.filter((p) => !p.loose).length;
  return (
    <div className="flex h-screen flex-col">
      <AppBar tool="Designer" to="/design" trail={
          // as wide as the name (an invisible copy sizes it), so the rest of the bar stays free to drag the Mac window
          <span className="inline-grid min-w-0">
            <span aria-hidden className="invisible col-start-1 row-start-1 truncate whitespace-pre border border-transparent px-2 py-1 text-sm">{naming ?? design.name}</span>
            <input
              value={naming ?? design.name}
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
        <span className="text-xs text-zinc-500" aria-live="polite">
          {saved === "unsaved" ? "Not saved" : saved === "saving" ? "Saving" : ""}
        </span>
        <Button size="sm" disabled={phase !== "open" || exporting || !frames} onClick={() => void exportFrames()}>
          <Download className="h-4 w-4" />
          {exportLabel(frames)}
        </Button>
      </AppBar>
      {elsewhere && phase === "open" && (
        <div className="flex items-center gap-3 border-b bg-background px-4 py-2 text-xs">
          <p className="min-w-0 flex-1">This design was changed somewhere else since you opened it here (by the assistant, or on another computer).</p>
          <Button size="sm" variant="secondary" onClick={() => void takeTheirs()}>
            Take that version
          </Button>
          <Button size="sm" onClick={() => void save("over")}>
            Keep mine
          </Button>
        </div>
      )}
      {(error || notes.length > 0) && phase !== "error" && (
        <div className="flex items-start gap-3 border-b bg-background px-4 py-2 text-xs">
          <p className={error ? "min-w-0 flex-1 text-red-600 dark:text-red-400" : "min-w-0 flex-1 text-zinc-500"}>{error ?? `Opened in the Designer. ${notes.join(" ")}`}</p>
          <Button
            size="icon"
            variant="ghost"
            className="h-6 w-6 shrink-0"
            aria-label="Close"
            onClick={() => {
              setError(null);
              setNotes([]);
            }}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
      {/* the Designer is drawn under the page here: nothing is painted over it */}
      <div ref={slot} data-editor-slot={phase === "open" ? "open" : ""} className={`flex min-h-0 flex-1 flex-col items-center justify-center gap-3${phase === "open" ? "" : " bg-background"}`}>
        {phase === "opening" && <p className="text-sm text-zinc-500">Opening the design…</p>}
        {phase === "error" && (
          <>
            <p className="max-w-md text-center text-sm text-zinc-500">{error ?? "The Designer did not open the design."}</p>
            <Button size="sm" onClick={() => setRetry((n) => n + 1)}>
              Try again
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
