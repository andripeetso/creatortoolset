import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Download, X } from "lucide-react";
import { toast } from "sonner";
import { framesReady, DESIGN_LIMITS, type Design } from "@contracts/design";
import { AppBar } from "@/components/AppBar";
import { useShareTheme } from "@/components/ShareTheme";
import { Button } from "@/components/ui/button";
import { canChange, useMe } from "@/lib/auth";
import { nativeScript, type NativeScript } from "@/lib/design/native-script";
import { copyForConversion, DesignChanged, getDesign, saveDesign } from "@/lib/designs";
import { downloadBlob } from "@/lib/download";
import { loadOwnFonts, ownFonts } from "@/lib/design/own-fonts";
import { closeNativeDesigner, designerFonts, hasNativeDesigner, nativeDesignerStatus, onNativeDesignerEvent, openNativeDesigner, reloadNativeDesigner, saveNativeDesigner, setNativeDesignerSystemTheme, setNativeDesignerViewport } from "@/lib/native-designer";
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
  if (!d.native || !framesReady(d.native)) throw new Error("The latest slides are still being drawn. Try exporting again.");
  const frames = d.native.frames;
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

type CopyNavigation = { open: (design: Design) => void; approvedAt?: number };

/**
 * /design/:id decides where a design opens. In a Mac app that has the Designer, there: its engine draws under the page.
 * Anywhere else a design the Designer keeps shows as its frames' pictures, and one it never had opens in `page`, the
 * page's own designer.
 */
export function DesignGate({ id, page, onDone, copy }: { id: string; page: () => ReactNode; onDone?: () => void; copy?: CopyNavigation }) {
  const editable = canChange(useMe(), "design");
  const [design, setDesign] = useState<Design | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [where, setWhere] = useState<"asking" | "native" | "older" | "page">(() => (editable && hasNativeDesigner() ? "asking" : "page"));
  useEffect(() => {
    let gone = false;
    getDesign(id).then(
      (d) => !gone && setDesign(d),
      (e) => !gone && setError(message(e)),
    );
    if (where === "asking") void nativeDesignerStatus().then((s) => !gone && setWhere(!s.available ? "page" : s.scoped ? "native" : "older"));
    return () => void (gone = true);
    // asked once a design: `where` is only read to see whether there is anything to ask
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  const watching = (where === "page" || where === "older") && !!design?.native;
  useEffect(() => {
    if (!watching) return;
    let gone = false;
    const off = onTopic("designs", () => void getDesign(id).then((d) => {
      if (!gone) setDesign((old) => !old || old.updatedAt <= d.updatedAt ? d : old);
    }, () => undefined));
    return () => { gone = true; off(); };
  }, [id, watching]);
  if (!design || where === "asking") {
    return (
      <div className="flex min-h-screen flex-col">
        <AppBar tool="Designer" to="/design">{onDone && <Button size="sm" onClick={onDone}>Done</Button>}</AppBar>
        <p className="p-6 text-sm text-zinc-500">{error ?? "Opening the design…"}</p>
      </div>
    );
  }
  if (onDone && !design.native) return page();
  if (where === "native") return (
    <NativeDesignPage
      key={design.updatedAt}
      design={design}
      copy={copy}
      onDone={onDone}
      onOld={() => setWhere("page")}
      changed={changed}
      onChanged={(latest) => { setChanged(true); setDesign(latest); }}
    />
  );
  return design.native ? <NativeFrames design={design} onDone={onDone} older={where === "older"} /> : page();
}

/** A design the Designer keeps, where there is no Designer (a plain browser, a phone): its frames as pictures. */
function NativeFrames({ design, onDone, older }: { design: Design; onDone?: () => void; older: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const ready = !!design.native && framesReady(design.native);
  const frames = ready ? design.native!.frames : [];
  return (
    <div className="flex min-h-screen flex-col">
      <AppBar tool="Designer" to="/design" trail={<span className="truncate px-2 py-1 text-sm text-zinc-500">{design.name}</span>}>
        {onDone && <Button size="sm" onClick={onDone}>Done</Button>}
        <Button size="sm" disabled={!frames.length} onClick={() => void downloadFrames(design).catch((e) => setError(message(e)))}>
          <Download className="h-4 w-4" />
          {exportLabel(frames.length)}
        </Button>
      </AppBar>
      <p className="px-6 pt-4 text-sm text-zinc-500">{error ?? (older ? "Update the Mac app to edit this design or finish drawing its slides." : ready ? "This design is edited in the Designer of the Creator Toolset Mac app. Here are its frames as they were last saved." : "The latest slides are still being drawn. Open this design in the Mac app to finish the export.")}</p>
      <div className="flex flex-wrap gap-6 p-6">
        {frames.map((f, n) => (
          <figure key={n} className="flex flex-col gap-2">
            <img src={frameUrl(design, n)} alt={f.name} width={f.w} height={f.h} loading="lazy" className="h-auto max-h-[70vh] w-auto max-w-full rounded-md border" />
            <figcaption className="text-xs text-zinc-500">{f.name}</figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}

/**
 * A design in the Mac app's Designer: the page is the bar over it, and leaves the rest of the window to the Designer.
 * A design made in the page's own designer is converted the first time, for good, so the person is asked first and
 * shown what will not carry over; `onOld` opens it as before instead.
 */
function NativeDesignPage({ design: first, onOld, onDone, copy, changed, onChanged }: {
  design: Design;
  changed: boolean;
  onChanged: (latest: Design) => void;
  onOld: () => void;
  onDone?: () => void;
  copy?: CopyNavigation;
}) {
  const [design, setDesign] = useState(first);
  const { choice, setChoice } = useShareTheme();
  const [naming, setNaming] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const queuedName = useRef<string | null>(null);
  const [phase, setPhase] = useState<"opening" | "open" | "error">("opening");
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** The commands that rebuild a design the Designer never had (null: it has one; undefined: being worked out). */
  const [script, setScript] = useState<NativeScript | null | undefined>(first.native ? null : undefined);
  // Approval follows only the newly created copy, at the version the user just reviewed.
  const [agreed, setAgreed] = useState(!changed && copy?.approvedAt === first.updatedAt);
  const [copying, setCopying] = useState(false);
  const copyingFor = useRef<Design | null>(null);
  useEffect(() => () => { copyingFor.current = null; }, [first]);
  const convertCopy = async () => {
    if (!copy || copyingFor.current) return;
    copyingFor.current = first;
    setCopying(true);
    setError(null);
    try {
      const created = await copyForConversion(first.id, first.updatedAt);
      if (copyingFor.current === first) copy.open(created);
    } catch (e) {
      if (copyingFor.current !== first) return;
      if (e instanceof DesignChanged) onChanged(e.design);
      else setError(message(e));
    } finally {
      if (copyingFor.current === first) {
        copyingFor.current = null;
        setCopying(false);
      }
    }
  };
  const [saved, setSaved] = useState<"saved" | "unsaved" | "saving">("saved");
  const [exporting, setExporting] = useState(false);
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

  const save = useCallback(async (frames: boolean | "over"): Promise<number | undefined> => {
    const key = scope.current;
    if (!key || saving.current || (otherAt !== undefined && frames !== "over")) return;
    saving.current = true;
    setBusy(true);
    if (frames !== false) setSaved("saving");
    try {
      const target = frames === "over" && !other?.native ? "original" : frames;
      const r = await saveNativeDesigner(key, target, frames === "over" ? otherAt : undefined);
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
      return r.at ?? knownAt.current;
    } finally {
      settled(key);
    }
  }, [conflict, other, otherAt, saveName, settled]);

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
  /** Converting is for good: asked first, unless there is nothing on it to convert. */
  const asks = !!script && !agreed && (changed || script.notes.length > 0 || (first.from && "session" in first.from) || first.pages.some((p) => p.layers.length > 0));
  const ready = script !== undefined && !asks;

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
    void (async () => {
      await loadOwnFonts();
      if (scope.current !== key) return;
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
    if (e.type === "theme") {
      if (e.scope === key) setChoice(e.choice);
    } else if (e.type === "dirty") {
      dirty.current = e.dirty;
      setSaveAttempt((n) => n + 1);
      setSaved((s) => s === "saving" ? s : e.dirty ? "unsaved" : "saved");
    } else if (e.type === "selection") {
      setSelection(e.ids);
    } else if (e.type === "saved") {
      if (e.at) knownAt.current = Math.max(knownAt.current, e.at);
      setPending(!!e.pending);
      void getDesign(first.id).then((d) => {
        if (scope.current === key && d.native?.at === knownAt.current) setDesign(d);
      }, () => undefined);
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

  const exportFrames = async () => {
    setExporting(true);
    try {
      // the pictures are drawn now, from the design as it is
      const key = scope.current;
      const at = await save(true);
      if (!at || key !== scope.current) return;
      const latest = await getDesign(design.id);
      if (key !== scope.current) return;
      if (latest.native?.at !== at) throw new Error("The design changed. Export again to get the new slides.");
      await downloadFrames(latest);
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
          {renaming || saved === "saving" ? "Saving" : saved === "unsaved" ? "Not saved" : pending ? "Preparing previews…" : ""}
        </span>
        <Button size="sm" disabled={phase !== "open" || busy || exporting || otherAt !== undefined || (!frames && saved === "saved")} onClick={() => void exportFrames()}>
          <Download className="h-4 w-4" />
          {exportLabel(frames)}
        </Button>
      </AppBar>
      <h3 className="sr-only" data-picked>
        Picked: {selection.length ? "Designer node IDs " + selection.join(", ") : "No Designer layers selected"}. {saved === "saved" ? "Saved" : "Local changes are not on the server yet."}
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
        {asks && script ? (
          <div className="flex max-w-lg flex-col gap-3 px-6 text-sm">
            <p className="font-medium">Open this design in the new Designer?</p>
            <p className="text-zinc-500">Converting replaces this design permanently. Convert a copy to keep the original editable and preserve its links to Workshop.</p>
            {changed && <p role="status">This design changed. Review the latest version before converting.</p>}
            {script.notes.length > 0 && (
              <ul className="list-disc space-y-1 pl-5 text-zinc-500">
                {script.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap gap-2">
              {copy && (
                <Button size="sm" disabled={copying} onClick={() => void convertCopy()}>
                  {copying ? "Copying…" : "Convert a copy"}
                </Button>
              )}
              <Button size="sm" variant="secondary" disabled={copying} onClick={() => setAgreed(true)}>
                Convert and open
              </Button>
              <Button size="sm" variant="secondary" disabled={copying} onClick={onOld}>
                Open as before
              </Button>
            </div>
          </div>
        ) : (
          phase === "opening" && <p className="text-sm text-zinc-500">Opening the design…</p>
        )}
        {phase === "error" && (
          <>
            <p className="max-w-md text-center text-sm text-zinc-500">{error ?? "The Designer did not open the design."}</p>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => setRetry((n) => n + 1)}>
                Try again
              </Button>
              {/* a design that could not be converted is still its old self */}
              {script && (
                <Button size="sm" variant="secondary" onClick={onOld}>
                  Open as before
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
