import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { AlertCircle, ChevronRight, Loader2, MoreHorizontal, Save, Upload } from "lucide-react";
import { hasLocalSources, isLocalSource, type Edit, type Renders, type TimelineSource } from "@contracts/editor";
import { isSymbolicUnmaterialized } from "@contracts/closed-manifest";
import type { AssetCard, LibrarySummary } from "@contracts/library";
import { AppBar } from "@/components/AppBar";
import { MaterializeGuardCard } from "@/components/MaterializeConfirmDialog";
import { NleEditor, type NleControl, type NleFile } from "@/components/nle/NleEditor";
import { PickFiles } from "@/components/nle/NleMediaPool";
import { Picture } from "@/components/Picture";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { askAbout } from "@/lib/assistant";
import { canChange, useMe } from "@/lib/auth";
import { confirmDialog, promptDialog } from "@/lib/dialogs";
import { editorSource, useHere } from "@/lib/here";
import { usePlayFrom } from "@/lib/play-here";
import { isLocalOnThisMac } from "@/lib/providers";
import { macPlaces } from "@/lib/thisMac";
import {
  fetchNativeBundle,
  hasNativeEditor,
  nativeEditorNleLook,
  nativeEditorNleRun,
  nativeEditorNleState,
  nativeEditorStatus,
  onNativeEditorEvent,
  openNativeEditor,
  pruneNativeUnusedSources,
  relinkNativeEditor,
  saveNativeEditor,
  setNativeEditorAppearance,
  setNativeEditorViewport,
  type NativeEditorEvent,
  type NativeViewport,
} from "@/lib/native-editor";
import { HIDDEN, readViewport, useSlotSync } from "@/lib/native-slot";
import { useShareTheme } from "@/components/ShareTheme";
import { useAppearance } from "@/lib/settings";
import { accentFor, accentTones, currentProject, projectColor, useWorkspace } from "@/lib/workspace";
import { duplicateVersion, editProxies, ensureEditProxies, exportUrl, getDraft, getEdit, markVersion, nlePending, nleReply, reviewDraft, saveTimeline, type EditorDraft, type NleAsk } from "@/lib/editor";
import { onImported } from "@/lib/import-queue";
import { listAssets, useLibraryChanges } from "@/lib/library";
import { useCachedLoad } from "@/lib/local-cache";
import { canReveal, revealReviewFile } from "@/pages/library/clip";
import { fromNle, toNle } from "@/lib/nle/draft";
import type { NleTimeline } from "@/lib/nle/model";
import { localSourcesSummary } from "@/lib/nle/relink";
import { pauseOtherPlayers } from "@/lib/one-player";
import { usePageNote } from "@/lib/page-context";
import { clientId, onTopic } from "@/lib/sync";
import { undoable } from "@/lib/undo";
import { describeChanges } from "@contracts/edit-summary";
import { draftName } from "@/lib/editor-takes";
import { EditInsightPanel } from "./EditInsightPanel";
import { ChatFoot, Versions } from "./DraftChatBars";
import { versionTitle } from "./ProjectView";
import { TakePicker } from "./TakePicker";
import { dropOf, useDraftFiles } from "./DraftFiles";
import { LocalIngestFunnel, type IngestReason } from "./LocalIngestFunnel";
import { EditorLoader } from "./EditorLoader";
import { fileLine } from "@/pages/library/ClipCards";

/**
 * One version on the timeline (/editor/:id/:draft), in the editor (components/nle): it plays the clips from the Media
 * Library (or staged locally right away from dropped/picked files) as they are edited, and Save (⌘S) keeps the whole
 * timeline as this version with no AI (PUT …/timeline): it stays the same version, its new render is filed in Review as
 * that video's next version once local clips are processed. Clips come from the media bin in the Media Pool or directly
 * from local files. What this server's renders don't draw is greyed (the draft's `renders`). While nothing is unsaved
 * the Viewer can show the render itself (Rendered): a planned edit opens on it, so its texts and effects show.
 *
 * In a Mac app that draws its own editor in the window (lib/native-editor.ts), under the page, this page is the bars
 * and a slot that paints nothing: it tells the Mac app where the slot is and what of the page is over it, and keeps
 * the chat's live bridge (`nle:<clientId>`), Review and local ingest going.
 */

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const BIN_MIME = "application/x-ct-bin-clip";

/** A server from before the editor came here says nothing of its renders: version 1, none of the editor's own fields. */
const OLD_SERVER: Renders = { edj_version: 1, tracks: {} };
/** What the bin's drag carries: the clip's version id. */
type BinClip = { versionId: string };
type NativePhase = "off" | "checking" | "opening" | "open" | "error";
type NativeMutation = { run: () => Promise<void>; promise: Promise<void> | null; claim: () => void };

/** Dedup set for AI Chat NLE requests handled while the Mac app's editor is open (capped to avoid unbounded growth). */
const NATIVE_TAKEN_MAX = 500;
const nativeTaken = new Set<string>();
function markNativeTaken(reqId: string) {
  nativeTaken.add(reqId);
  while (nativeTaken.size > NATIVE_TAKEN_MAX) {
    const oldest = nativeTaken.values().next().value;
    if (oldest === undefined) break;
    nativeTaken.delete(oldest);
  }
}

type TimelineFormat = Parameters<typeof exportUrl>[2];
/** The timeline files the server writes (api/editor/routes.ts, export), for other editing apps. */
const TIMELINE_FORMATS: [TimelineFormat, string][] = [
  ["fcpxml", "Final Cut (.fcpxml)"],
  ["otio", "DaVinci Resolve (.otio)"],
  ["xml", "Premiere (.xml, speaker track)"],
  ["edl", "Any editor (.edl)"],
  ["zip", "All formats (.zip)"],
];

export function NleDraftPage({ id, name }: { id: string; name: string }) {
  const editable = canChange(useMe(), "editor");
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const edit = useCachedLoad<Edit>(`/api/editor/${id}`, () => getEdit(id));
  const e = edit.data;
  const nativeCapable = hasNativeEditor();
  const [nativePhase, setNativePhase] = useState<NativePhase>(() => (nativeCapable ? "checking" : "off"));
  const [nativeDirty, setNativeDirty] = useState(false);
  // the chat knows which version is open here and what the person changed by hand and has not saved yet
  const [unsaved, setUnsaved] = useState("");
  const [nativeLocalCount, setNativeLocalCount] = useState<number | null>(null);
  const [nativeRetry, setNativeRetry] = useState(0);
  const [nativeSaving, setNativeSaving] = useState(false);
  const hostSlotRef = useRef<HTMLDivElement | null>(null);
  const sentRef = useRef("");
  /** Tells the Mac app where the slot is, once per change. */
  const sendViewport = useCallback((v: NativeViewport) => {
    const now = JSON.stringify(v);
    if (now === sentRef.current) return;
    sentRef.current = now;
    void setNativeEditorViewport(v);
  }, []);
  const nativeDirtyRef = useRef(nativeDirty);
  nativeDirtyRef.current = nativeDirty;
  const nativePhaseRef = useRef(nativePhase);
  nativePhaseRef.current = nativePhase;
  const pendingNativeMutationsRef = useRef<NativeMutation[]>([]);

  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [draftFetchRev, setDraftFetchRev] = useState(0);
  const [reloadRev, setReloadRev] = useState(0);
  const [pendingDraft, setPendingDraft] = useState<EditorDraft | null>(null);
  const unmaterializedSymbolic = isSymbolicUnmaterialized(draft?.symbolic);
  const inNativeMode = nativePhase !== "off";
  const showWebEditor = !inNativeMode;
  // the editor is drawn under the slot: only now does the page paint nothing there
  const showNative = nativePhase === "open" && !unmaterializedSymbolic;
  const { choice, setChoice } = useShareTheme();
  const { projectTint, ownColour } = useAppearance();
  const project = useWorkspace(currentProject);
  const { rgb } = accentTones(accentFor(projectTint, ownColour, project ? projectColor(project) : null));
  useEffect(() => {
    if (showNative) void setNativeEditorAppearance(id, name, choice, rgb);
  }, [showNative, id, name, choice, rgb]);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const unsavedRef = useRef(unsaved);
  unsavedRef.current = unsaved;
  const savedTimelineJsonRef = useRef<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const control = useRef<NleControl | null>(null);
  const [liveTl, setLiveTl] = useState<NleTimeline | null>(null);
  const liveTlRef = useRef<NleTimeline | null>(null);
  liveTlRef.current = liveTl;
  const [funnel, setFunnel] = useState<{ open: boolean; reason: IngestReason; after?: () => void }>({ open: false, reason: "manual" });
  // the Review version that is exactly the saved timeline
  const [filed, setFiled] = useState<EditorDraft["filed"]>(null);
  // what the server said of each library clip's proxy (none until it answers): on its way ("light": its original plays
  // meanwhile), there ("proxied": /play gives it), or not made. A clip whose proxy lands gets a new retryRev, so NlePlayer
  // loads /play again and plays it
  const [proxies, setProxies] = useState<Readonly<Record<string, { state: "making" | "light" | "failed" | "proxied" | "none"; playable: boolean }>>>({});
  // the edit's library clips, and what the Mac app says of each on this computer (lib/here.ts; none in a plain browser)
  const [versions, setVersions] = useState<string[]>([]);
  const hasEdit = !!e;
  const workspace = e?.projectId;
  // the edit's Media Library and local/deferred-ingest files (./DraftFiles.ts); its libraries are what the Mac app checks here
  const files = useDraftFiles({ id, name, workspace, enabled: hasEdit, editable, control });
  const libraryIds = useMemo(() => (macPlaces() && files.libraries ? files.libraries.map((l) => l.id) : null), [files.libraries]);
  const [here, refreshHere] = useHere(libraryIds, versions);
  const filedServer = filed ? `/api/review/assets/${filed.assetId}/v/${filed.n}/play` : "";
  const filedLocal = filed && isLocalOnThisMac(filed) && filed.local
    ? (typeof filed.bytes === "number" ? { path: filed.local, bytes: filed.bytes } : filed.local)
    : undefined;
  const filedPlay = usePlayFrom(filedServer, filedLocal);
  const refreshHereRef = useRef(refreshHere);
  refreshHereRef.current = refreshHere;
  const [retryRev, setRetryRev] = useState<Record<string, number>>({});
  const proxiesRef = useRef(proxies);
  proxiesRef.current = proxies;
  const scopeRef = useRef(`${id}/${name}`);
  scopeRef.current = `${id}/${name}`;
  const seqRef = useRef<Record<string, number>>({});
  const seenSources = useRef<Set<string>>(new Set());

  const ensureProxies = useCallback((versions: string[], opts?: { check?: boolean; retry?: boolean }) => {
    if (!versions.length) return;
    const scope = `${id}/${name}`;
    const seq: Record<string, number> = {};
    for (const v of versions) seq[v] = seqRef.current[v] = (seqRef.current[v] ?? 0) + 1;
    // someone who may only read the edit learns what is on its way, and queues nothing
    const ask = editable ? ensureEditProxies(id, versions, opts) : editProxies(id, name);
    void ask.catch(() => null).then(async (r) => {
      if (scopeRef.current !== scope) return;
      const fresh = versions.filter((v) => seqRef.current[v] === seq[v]);
      if (!fresh.length) return;
      const was = proxiesRef.current;
      const now = { ...was };
      // no answer: as it was, and a clip never answered for is no longer taken for one whose proxy is on its way
      for (const v of fresh) {
        if (!r) {
          now[v] = was[v] ?? { state: "none", playable: false };
          continue;
        }
        const state = r.failed?.includes(v) ? "failed" : !r.pending.includes(v) ? (r.proxied?.includes(v) ? "proxied" : "none") : r.light?.includes(v) ? "light" : "making";
        now[v] = { state, playable: r.playable?.includes(v) ?? state === "proxied" };
      }
      const done = fresh.filter((v) => (was[v]?.state === "making" || was[v]?.state === "light") && (now[v].state === "none" || now[v].state === "proxied"));
      // On Mac, refresh ProxyCache state BEFORE clearing "making" so editorSource switches straight to the newly
      // cached local proxy instead of flashing Media Offline against /play
      if (done.length && macPlaces()) {
        await refreshHereRef.current().catch(() => ({}));
        if (scopeRef.current !== scope) return;
        const stillFresh = fresh.filter((v) => seqRef.current[v] === seq[v]);
        if (!stillFresh.length) return;
        const latest = { ...proxiesRef.current };
        for (const v of stillFresh) latest[v] = now[v];
        proxiesRef.current = latest;
        setProxies(latest);
        const stillDone = done.filter((v) => seqRef.current[v] === seq[v]);
        if (stillDone.length) {
          setRetryRev((prev) => {
            const next = { ...prev };
            for (const v of stillDone) next[v] = (next[v] ?? 0) + 1;
            return next;
          });
        }
        return;
      }
      proxiesRef.current = now;
      setProxies(now);
      if (done.length) {
        setRetryRev((prev) => {
          const next = { ...prev };
          for (const v of done) next[v] = (next[v] ?? 0) + 1;
          return next;
        });
      }
    });
  }, [id, name, editable]);
  const waiting = Object.keys(proxies).filter((v) => proxies[v].state === "making" || proxies[v].state === "light");
  const failed = Object.keys(proxies).filter((v) => proxies[v].state === "failed");

  // Opens the draft in the Mac app's own editor, where the Mac app draws one in its window.
  useEffect(() => {
    if (!nativeCapable) return;
    let gone = false;
    let asked = false;
    setNativePhase("checking");
    setNativeDirty(false);
    setNativeLocalCount(null);
    setUnsaved("");
    setRefused(null);
    setDraft(null);
    setLiveTl(null);
    setFunnel({ open: false, reason: "manual" });

    void (async () => {
      const status = await nativeEditorStatus();
      if (gone) return;
      // a Mac app that does not draw the editor in its window gets the web editor, as a plain browser does
      if (!status.available || !status.embedded) {
        setNativePhase("off");
        return;
      }
      setNativePhase("opening");
      try {
        // this draft is open there already: opening it again would drop its unsaved edits
        if (status.open && status.editId === id && status.draftName === name) {
          const d = await getDraft(id, name);
          if (gone) return;
          setDraft(d);
          setFiled(d.filed ?? null);
          if (isSymbolicUnmaterialized(d.symbolic)) {
            sendViewport(HIDDEN);
            return;
          }
          const dirty = Boolean(status.dirty);
          setNativeDirty(dirty);
          setUnsaved(dirty ? "Unsaved edits" : "");
          setNativeLocalCount(typeof status.localCount === "number" ? status.localCount : null);
          asked = true;
          setNativePhase("open");
          return;
        }
        const bundle = await fetchNativeBundle(id, name);
        if (gone) return;
        const bundleDraft = bundle.draft as EditorDraft;
        setDraft(bundleDraft);
        setFiled(bundleDraft.filed ?? null);
        if (isSymbolicUnmaterialized(bundleDraft.symbolic)) {
          sendViewport(HIDDEN);
          return;
        }
        asked = true;
        const opened = await openNativeEditor({ editId: id, draftName: name, bundle, rect: readViewport(hostSlotRef.current) });
        if (gone) return;
        // it was given the slot: one that did not open must not take the pointer from Retry
        if (!opened.ok) sendViewport(HIDDEN);
        setNativePhase(opened.ok ? "open" : "error");
      } catch {
        if (!gone) setNativePhase("error");
      }
    })();

    return () => {
      gone = true;
      // the editor stays open with its unsaved edits, and must not stay under the next page
      if (asked) sendViewport(HIDDEN);
    };
  }, [id, name, nativeCapable, nativeRetry, sendViewport]);

  // Keeps the Mac app in step with the slot (native-slot.ts); what else plays on the page stops under the editor.
  useEffect(() => {
    if (showNative) pauseOtherPlayers();
  }, [showNative]);
  useSlotSync(hostSlotRef, showNative, sendViewport);

  // Standard web draft load when not in native mode (plain browsers, iPhone, web fallback, or native unavailable).
  useEffect(() => {
    if (!showWebEditor) return;
    let gone = false;
    setDraft(null);
    setPendingDraft(null);
    setReloadRev(0);
    savedTimelineJsonRef.current = null;
    setLiveTl(null);
    setLoadError(null);
    setFunnel({ open: false, reason: "manual" });
    proxiesRef.current = {};
    setProxies({});
    setVersions([]);
    setRetryRev({});
    seenSources.current = new Set();
    getDraft(id, name).then((d) => {
      if (gone) return;
      setDraft(d);
      setFiled(d.filed ?? null);
    }, (x) => !gone && setLoadError(message(x)));
    return () => void (gone = true);
  }, [id, name, showWebEditor, draftFetchRev]);

  useEffect(() => {
    if (!draft || !showWebEditor || unmaterializedSymbolic) return;
    const versions = [...new Set(Object.entries(draft.timeline.sources).flatMap(([k, s]) => (s.file || isLocalSource(s) ? [] : [String(s.versionId ?? k)])))];
    seenSources.current = new Set(versions);
    setVersions(versions);
    ensureProxies(versions);
  }, [draft, showWebEditor, unmaterializedSymbolic, ensureProxies]);

  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;
  useLibraryChanges(() => {
    if (showWebEditor && waitingRef.current.length) ensureProxies(waitingRef.current, { check: true });
  });

  const initial = useMemo(() => (draft && !unmaterializedSymbolic ? toNle(draft.timeline) : null), [draft, unmaterializedSymbolic]);
  useEffect(() => {
    if (!initial) return;
    files.hydrate(initial);
    setLiveTl(initial);
  }, [initial, files.hydrate]);

  const localSummary = useMemo(
    () => (liveTl ? localSourcesSummary(liveTl) : { used: [], unused: [], all: [] }),
    [liveTl],
  );
  const localCount = inNativeMode && nativeLocalCount !== null ? nativeLocalCount : localSummary.all.length;

  const making = e?.jobs.find((j) => j.variant === name && (j.state === "queued" || j.state === "running"));
  // read again when a step of this version ends (its render filed or background cards updated the timeline)
  const doneKey = e ? e.jobs.filter((j) => j.variant === name && j.state === "done").length : 0;
  useEffect(() => {
    if (!doneKey) return;
    let gone = false;
    getDraft(id, name).then((d) => {
      if (gone) return;
      setFiled(d.filed ?? null);
      if (!draftRef.current) return;
      const symbolicChanged = isSymbolicUnmaterialized(draftRef.current.symbolic) !== isSymbolicUnmaterialized(d.symbolic);
      if (!showWebEditor) {
        setDraft(d);
        if (symbolicChanged && !isSymbolicUnmaterialized(d.symbolic)) setNativeRetry((n) => n + 1);
        return;
      }
      const nextJson = JSON.stringify(d.timeline);
      if (!symbolicChanged && (nextJson === JSON.stringify(draftRef.current.timeline) || nextJson === savedTimelineJsonRef.current)) {
        // Keep the live editor's reset key, but publish the new revision, layer map and Review link together.
        setDraft(d);
        return;
      }
      if (!unsavedRef.current) {
        savedTimelineJsonRef.current = null;
        setPendingDraft(null);
        setDraft(d);
        setReloadRev((r) => r + 1);
      } else {
        setPendingDraft(d);
      }
    }, () => {});
    return () => void (gone = true);
  }, [id, name, doneKey, showWebEditor]);

  const queueNativeMutation = useCallback((run: () => Promise<void>) => {
    let claimed = false;
    const promise = run();
    promise.catch((err) => {
      queueMicrotask(() => {
        if (!claimed) toast.error(message(err));
      });
    });
    pendingNativeMutationsRef.current.push({
      run,
      promise,
      claim: () => {
        claimed = true;
      },
    });
  }, []);

  const handleNativeRelinkSource = useCallback((localKey: string, versionId: string, source: TimelineSource) => {
    const payload = liveTlRef.current?.sources[versionId] ?? { ...source, versionId: source.versionId ?? versionId, path: source.name };
    queueNativeMutation(() => relinkNativeEditor(localKey, versionId, payload));
  }, [queueNativeMutation]);

  const handleNativePruneUnused = useCallback(() => {
    queueNativeMutation(() => pruneNativeUnusedSources());
  }, [queueNativeMutation]);

  const confirmDiscardNativeEdits = useCallback(async (): Promise<boolean> => {
    if (!nativeDirtyRef.current) return true;
    return confirmDialog({
      title: "Discard unsaved changes?",
      body: "Changes made since the last save are discarded.",
      ok: "Discard changes",
      danger: true,
    });
  }, []);

  // Provide an NleControl adapter for the Mac app's editor so LocalIngestFunnel updates local preview state and
  // drains all pending relink/prune RPCs before triggering saveNativeEditor().
  useEffect(() => {
    if (!inNativeMode || !draft) return;
    pendingNativeMutationsRef.current = [];
    const adapter: NleControl = {
      put: () => {},
      dropAt: () => 0,
      source: () => {},
      addSources: () => {},
      revealPool: () => {},
      getTimeline: () => liveTlRef.current ?? toNle(draft.timeline),
      transform: (fn) => {
        const prev = liveTlRef.current;
        if (!prev) return;
        const next = fn(prev);
        if (next === prev) return;
        liveTlRef.current = next;
        setLiveTl(next);
        setNativeLocalCount(localSourcesSummary(next).all.length);
      },
      save: async () => {
        const failed: NativeMutation[] = [];
        const errors: string[] = [];
        while (pendingNativeMutationsRef.current.length > 0) {
          const batch = pendingNativeMutationsRef.current.splice(0);
          const promises = batch.map((m) => {
            m.claim();
            if (m.promise) return m.promise;
            const retry = m.run();
            retry.catch(() => {});
            return retry;
          });
          const settled = await Promise.allSettled(promises);
          settled.forEach((res, i) => {
            if (res.status === "rejected") {
              errors.push(message(res.reason));
              failed.push(batch[i]!);
            }
          });
        }
        if (failed.length > 0) {
          // Keep failed mutations so "Retry save" retries them instead of saving un-relinked local_* clips.
          for (const m of failed) {
            pendingNativeMutationsRef.current.push({ run: m.run, promise: null, claim: () => {} });
          }
          const msg = errors[0] ?? "Could not relink clips";
          setRefused(msg);
          toast.error(msg);
          return false;
        }
        const res = await saveNativeEditor();
        if (!res.ok) {
          const msg = res.error ?? "Could not save draft";
          setRefused(msg);
          toast.error(msg);
          return false;
        }
        return true;
      },
    };
    control.current = adapter;
    return () => {
      pendingNativeMutationsRef.current = [];
      if (control.current === adapter) control.current = null;
    };
  }, [inNativeMode, draft]);

  // Live AI Chat NLE bridge to the Mac app's editor: stays subscribed across startup so asks never time out.
  useEffect(() => {
    if (!inNativeMode) return;
    let on = true;
    let chain: Promise<void> = Promise.resolve();
    const handleAsks = async (asks: NleAsk[]) => {
      for (const a of asks) {
        if (!on) return;
        const reply = (r: { result?: unknown; error?: string }) => void nleReply({ id: a.id, ...r }).catch(() => {});
        if (a.edit !== id || a.draft !== name) {
          reply({ error: `This window has draft ${name} of edit ${id} open, not draft ${a.draft} of edit ${a.edit}.` });
          continue;
        }
        const phase = nativePhaseRef.current;
        if (phase === "checking" || phase === "opening") {
          reply({ error: "The editor is still opening this draft — try again in a moment." });
          continue;
        }
        if (phase !== "open") {
          reply({ error: "The editor is not open for this draft." });
          continue;
        }
        if (a.kind === "state") {
          try {
            const result = await nativeEditorNleState(a.options);
            reply({ result });
          } catch (err) {
            reply({ error: message(err) });
          }
        } else if (a.kind === "look") {
          try {
            const result = await nativeEditorNleLook(a.options ?? {});
            reply({ result });
          } catch (err) {
            reply({ error: message(err) });
          }
        } else if (!editable) {
          reply({ error: "This timeline is read-only here." });
        } else {
          try {
            const result = await nativeEditorNleRun(a.commands ?? [], {
              ...(a.resolvedSources ? { resolvedSources: a.resolvedSources } : {}),
              ...(a.audioContext ? { audioContext: a.audioContext } : {}),
            });
            reply({ result });
          } catch (err) {
            reply({ error: message(err) });
          }
        }
      }
    };
    const take = () =>
      void nlePending(clientId).then(({ requests }) => {
        if (!on) return;
        const fresh = requests.filter((a) => !nativeTaken.has(a.id));
        fresh.forEach((a) => markNativeTaken(a.id));
        if (fresh.length) {
          const runFresh = () => (on ? handleAsks(fresh) : undefined);
          chain = chain.then(runFresh, runFresh);
        }
      }, () => {});
    const off = onTopic(`nle:${clientId}`, take);
    take();
    return () => {
      on = false;
      off();
    };
  }, [inNativeMode, id, name, editable]);

  const title = e ? versionTitle(e, name) : name;
  const said = `Editor timeline: ${e?.name ?? id} (edit id ${id}), ${title}. ${unsaved ? `Unsaved edits by hand: ${unsaved}` : "No unsaved edits"}`;
  useEffect(() => usePageNote.setState({ note: said }), [said]);
  useEffect(() => () => usePageNote.setState({ note: null }), []);

  const handleNativeSave = useCallback(async (): Promise<boolean> => {
    setNativeSaving(true);
    setRefused(null);
    try {
      const res = await saveNativeEditor();
      if (!res.ok) {
        const msg = res.error ?? "Could not save draft";
        setRefused(msg);
        toast.error(msg);
        return false;
      }
      return true;
    } finally {
      setNativeSaving(false);
    }
  }, []);

  const openIngestFunnel = useCallback((reason: IngestReason = "manual", after?: () => void) => {
    if (inNativeMode) {
      // Refresh the saved draft first so any local clips added in the native editor appear in the funnel
      void getDraft(id, name).then((d) => {
        setDraft(d);
        setFiled(d.filed ?? null);
        setFunnel({ open: true, reason, after });
      }, () => {
        setFunnel({ open: true, reason, after });
      });
      return;
    }
    setFunnel({ open: true, reason, after });
  }, [id, inNativeMode, name]);

  // Listen for events pushed by the Mac app's editor.
  const nativeEventRef = useRef<(ev: NativeEditorEvent) => void>(() => {});
  nativeEventRef.current = (ev) => {
    if (ev.editId && ev.editId !== id) return;
    if (ev.draftName && ev.type !== "switch_version" && ev.draftName !== name) return;
    switch (ev.type) {
      case "theme":
        if (showNative && ev.editId === id && ev.draftName === name) setChoice(ev.choice);
        return;
      case "saved": {
        const scope = `${id}/${name}`;
        setNativeDirty(false);
        setUnsaved("");
        setRefused(null);
        setFiled(ev.filed ?? null);
        if (typeof ev.localCount === "number") setNativeLocalCount(ev.localCount);
        if (ev.edit) edit.set(ev.edit);
        else void edit.refresh().catch(() => {});
        void getDraft(id, name).then((d) => {
          if (scopeRef.current !== scope) return;
          setDraft(d);
          setFiled(d.filed ?? null);
        }, () => {});
        if (ev.localCount && ev.localCount > 0) {
          toast.success("Draft saved locally — process clips when ready to render or share");
        } else {
          toast.success((ev.edit ?? e)?.previews[name] ? "Saved: its render goes to Review as the next version" : "Saved: rendering it");
        }
        break;
      }
      case "save_error": {
        const msg = ev.error || ev.message || "Could not save draft";
        setRefused(msg);
        toast.error(msg);
        break;
      }
      case "dirty": {
        setNativeDirty(ev.dirty);
        if (typeof ev.localCount === "number") setNativeLocalCount(ev.localCount);
        setUnsaved(ev.dirty ? (ev.summary || "Unsaved edits") : "");
        break;
      }
      case "point_chat": {
        if (ev.prompt) askAbout(ev.prompt);
        break;
      }
      case "open_review": {
        const assetId = ev.assetId || filed?.assetId;
        const version = ev.version ?? ev.n ?? filed?.n;
        if (assetId) navigate(`/review/${encodeURIComponent(assetId)}${version != null ? `?v=${version}` : ""}`);
        break;
      }
      case "ingest_local": {
        openIngestFunnel(ev.reason ?? "manual");
        break;
      }
      case "open_captions": {
        if (ev.href) {
          navigate(ev.href);
        } else if (ev.project && ev.clip) {
          navigate(`/captions?project=${encodeURIComponent(ev.project)}&clip=${encodeURIComponent(ev.clip)}`);
        } else {
          navigate("/captions");
        }
        break;
      }
      case "design_on_frame": {
        if (ev.designId) {
          navigate(`/design/${encodeURIComponent(ev.designId)}`);
        } else {
          askAbout(`Design a graphic for ${e?.name ?? id}, ${title}${ev.frame != null ? ` at frame ${ev.frame}` : ""}`);
        }
        break;
      }
      case "switch_version": {
        if (ev.draftName && ev.draftName !== name) {
          const target = ev.draftName;
          void confirmDiscardNativeEdits().then((ok) => {
            if (ok) navigate(`/editor/${id}/${encodeURIComponent(target)}`);
          });
        }
        break;
      }
      case "closed": {
        setNativePhase("error");
        break;
      }
    }
  };
  useEffect(() => {
    if (!inNativeMode) return;
    return onNativeEditorEvent((ev) => nativeEventRef.current(ev));
  }, [inNativeMode]);

  // a local clip plays immediately from blob: or ctlocal://; a library clip plays from the server (its proxy, or the
  // original), or from this computer where the Mac app has its file (lib/here.ts editorSource)
  const urlOf = useCallback((src: string, tl: NleTimeline): NleFile | null => {
    const s = tl.sources[src];
    if (!s) return null;
    if (typeof s.file === "string") {
      const q = (typeof s.rev === "number" && s.rev > 0) || (typeof s.rev === "string" && s.rev.trim().length > 0) ? `?r=${encodeURIComponent(String(s.rev))}` : "";
      const cardMatch = /^cards\/(v[1-9]|m[1-9]\d?)\/(c(?:[1-9]|1\d|2[0-4]))\.(mp4|webm)$/.exec(s.file);
      if (cardMatch) {
        const base = `/api/editor/${encodeURIComponent(id)}/cards/${encodeURIComponent(cardMatch[1]!)}/${encodeURIComponent(cardMatch[2]!)}`;
        return { url: `${base}/clip${q}`, thumb: `${base}/still${q}` };
      }
      const bakedMatch = /^baked\/(v[1-9]|m[1-9]\d?)\/([a-zA-Z0-9._-]+\.(mp4|webm|wav))$/.exec(s.file);
      if (bakedMatch) {
        return { url: `/api/editor/${encodeURIComponent(id)}/baked/${encodeURIComponent(bakedMatch[1]!)}/${encodeURIComponent(bakedMatch[2]!)}${q}` };
      }
      return null;
    }
    if (isLocalSource(s)) return files.urlForLocal(src, s);
    const ver = String(s.versionId ?? src);
    const enc = encodeURIComponent(ver);
    const rev = retryRev[ver];
    const still = s.mediaKind === "image" || s.dur === 0;
    if (still) {
      const check = here?.[ver];
      const localStill = check?.state === "here" && check.url ? check.url : null;
      return { url: localStill ?? `/api/library/media/${enc}/play${rev ? `?r=${rev}` : ""}`, still: true };
    }
    // until the server answers, a clip that won't play may be one whose proxy is on its way: drawn as that, never a
    // flash of Media Offline
    const st = proxies[ver]?.state;
    const wait = st === undefined || st === "making";
    const server = `/api/library/media/${enc}/play${rev ? `?r=${rev}` : ""}`;
    const url = editorSource(here?.[ver], wait || st === "proxied" || st === "failed", server);
    const fallback = url !== server && proxies[ver]?.playable ? server : undefined;
    const thumb = `/api/library/media/${enc}/thumb`;
    const wave = `/api/library/media/${enc}/wave`;
    return { url, thumb, wave, fallback, preparing: wait };
  }, [id, proxies, retryRev, here, files.urlForLocal]);

  const save = async (tl: NleTimeline) => {
    setSaving(true);
    setRefused(null);
    try {
      edit.set(await saveTimeline(id, name, tl));
      savedTimelineJsonRef.current = JSON.stringify(fromNle(tl));
      setPendingDraft(null);
      setFiled(null); // its render is of the timeline before
      if (hasLocalSources(tl)) {
        toast.success("Draft saved locally — process clips when ready to render or share");
      } else {
        toast.success(e?.previews[name] ? "Saved: its render goes to Review as the next version" : "Saved: rendering it");
      }
    } catch (x) {
      setRefused(message(x));
      throw x;
    } finally {
      setSaving(false);
    }
  };

  const run = (f: () => Promise<unknown>) => void f().catch((x) => toast.error(message(x)));
  const duplicate = () => run(async () => {
    const made = await duplicateVersion(id, name);
    navigate(`/editor/${id}/${made.name}`);
    undoable("duplicated", () => markVersion(id, made.name, { trashed: true }));
  });
  const rename = () => run(async () => {
    // the box holds the name the person gave it, not the plan's sentence: left as it is, that would become the name
    const to = await promptDialog({ title: `Rename ${e ? draftName(e, name) : name}`, value: e?.marks?.[name]?.label ?? "", ok: "Rename" });
    if (to === null) return;
    const marks = await markVersion(id, name, { label: to.trim() === name ? "" : to.trim() });
    if (e) edit.set({ ...e, marks });
  });
  const remove = () => run(async () => {
    await markVersion(id, name, { trashed: true });
    navigate(`/editor/${id}`);
    undoable("version deleted", () => markVersion(id, name, { trashed: false }));
  });

  const exportCut = async () => {
    if (requesting || saving || making || !editable) return;
    if (localCount) return openIngestFunnel("manual");
    setRequesting(true);
    try {
      // A save already queues the render. A clean hand cut has never been rendered.
      if (unsaved || nativeDirty) {
        if (inNativeMode) await handleNativeSave();
        else await control.current?.save();
      } else {
        const result = await reviewDraft(id, name);
        if (draftRef.current === draft) edit.set(result);
      }
    } catch (error) { toast.error(message(error)); }
    finally { setRequesting(false); }
  };

  const downloadTimeline = (format: TimelineFormat) => {
    const go = () => {
      const a = document.createElement("a");
      a.href = exportUrl(id, name, format);
      a.download = "";
      a.click();
    };
    if (!localCount) go();
    else if (editable) openIngestFunnel("export", go);
    else toast.error("Local clips must be processed into the Media Library before exporting.");
  };

  return (
    // one window high with no page scrollbar (data-fills-window): beside the slot its track would show the window behind.
    <div className="flex h-dvh flex-col" data-fills-window={inNativeMode || undefined}>
      {/* the edit's name is the way to its page (its versions, Review, downloads); Editor goes to the list */}
      <AppBar tool="Editor" trail={e ? (
        <>
          <Link to={`/editor/${id}`} className="min-w-0 truncate text-zinc-500 hover:text-foreground">{e.name}</Link>
          <ChevronRight className="mx-1.5 h-4 w-4 shrink-0 text-zinc-500" />
          {/* the version by its short name: its plan's title is a sentence (the tooltip has it) */}
          <span className="truncate" title={title}>{draftName(e, name)}</span>
          {inNativeMode && (
            <Versions e={e} name={name} className="ml-2 font-normal tracking-normal"
              go={(v) => void confirmDiscardNativeEdits().then((ok) => ok && navigate(`/editor/${e.id}/${encodeURIComponent(v)}`))} />
          )}
        </>
      ) : title}>
        {editable && draft && <EditInsightPanel id={id} name={name} draft={draft} dirty={!!unsaved || nativeDirty} url={filedPlay.src || undefined} />}
        {editable && params.has("first") && (showNative || initial) && <>
          {!inNativeMode && <>
            <Button type="button" size="sm" variant="outline" onClick={() => control.current?.playFirstCut?.()}>Play first cut</Button>
            <Button type="button" size="sm" variant="outline" title="Keep the clip up to the playhead and close the gap"
              onClick={() => control.current?.trimEndHere?.()}>Trim end here</Button>
          </>}
          {filed && !unsaved && !nativeDirty && !making && !saving && !requesting ? (
            filedLocal && filed.local && canReveal()
              ? <Button size="sm" onClick={() => void revealReviewFile(filed.assetId, filed.n, filed.local!).then((problem) => {
                  if (problem) toast.error(problem, { action: { label: "Open in Review", onClick: () => navigate(`/review/${filed.assetId}?v=${filed.n}`) } });
                })}>Show in Finder</Button>
              : <Button asChild size="sm"><a href={`/api/review/assets/${filed.assetId}/v/${filed.n}/download`} download>Download MP4</a></Button>
          ) : <Button type="button" size="sm" disabled={!!making || requesting || saving || nativeSaving}
            onClick={() => void exportCut()}>{making || requesting || saving || nativeSaving ? "Preparing MP4…" : "Export MP4"}</Button>}
        </>}
        {editable && localCount > 0 && (
          <Button
            type="button"
            size="sm"
            variant="default"
            className="h-7 gap-1.5 bg-amber-500 px-2.5 text-xs font-medium text-zinc-950 hover:bg-amber-400"
            onClick={() => openIngestFunnel("manual")}
          >
            <Upload className="h-3.5 w-3.5" />
            <span>Process &amp; ingest ({localCount})</span>
          </Button>
        )}
        {showNative && editable && (
          <>
            {refused && (
              <span className="flex min-w-0 max-w-64 items-center gap-1 text-xs text-red-400" title={refused}>
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{refused}</span>
              </span>
            )}
            <Button type="button" size="sm" variant="outline" disabled={nativeSaving} onClick={() => void handleNativeSave()}>
              {nativeSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              Save
              {nativeDirty && <span role="img" aria-label="Unsaved changes" className="size-1.5 rounded-full bg-amber-400" />}
            </Button>
          </>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="ghost" aria-label="More" className="px-2"><MoreHorizontal className="h-4 w-4" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {filed && (
              <>
                <DropdownMenuItem asChild><Link to={`/review/${filed.assetId}?v=${filed.n}`}>Open in Review</Link></DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
            {!unmaterializedSymbolic && (
              <>
                <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Export timeline</DropdownMenuLabel>
                {TIMELINE_FORMATS.map(([format, label]) => (
                  <DropdownMenuItem key={format} onSelect={() => downloadTimeline(format)}>{label}</DropdownMenuItem>
                ))}
              </>
            )}
            {editable && (
              <>
                {!unmaterializedSymbolic && <DropdownMenuSeparator />}
                {!unmaterializedSymbolic && <DropdownMenuItem onSelect={duplicate}>Duplicate</DropdownMenuItem>}
                <DropdownMenuItem onSelect={rename}>Rename</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem className="text-red-500" onSelect={remove}>Delete</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </AppBar>
      <div className="flex min-h-0 flex-1 flex-col">
        <LocalIngestFunnel
          open={funnel.open}
          reason={funnel.reason}
          editId={id}
          timeline={control.current?.getTimeline() ?? liveTl}
          library={files.library}
          control={control}
          getLocalEntry={files.getLocalEntry}
          reattachFile={files.reattachFile}
          prepareIngest={files.prepareIngest}
          queueIngest={files.queueIngest}
          retryIngestKey={files.retryIngestKey}
          onRelinkedVersions={(vers) => {
            const fresh = vers.filter((v) => !seenSources.current.has(v));
            if (!fresh.length) return;
            for (const v of fresh) seenSources.current.add(v);
            setVersions((had) => [...had, ...fresh]);
            if (showWebEditor) ensureProxies(fresh);
          }}
          onRelinkSource={inNativeMode ? handleNativeRelinkSource : undefined}
          onPruneUnused={inNativeMode ? handleNativePruneUnused : undefined}
          onClose={() => setFunnel((f) => ({ ...f, open: false, after: undefined }))}
          onComplete={() => {
            const after = funnel.after;
            if (after) after();
          }}
        />
        {unmaterializedSymbolic && draft ? (
          <MaterializeGuardCard
            target={{ kind: "draft", editId: id, variant: name }}
            alreadyRunning={Boolean(draft.symbolic?.materializing)}
            backHref={filed ? `/review/${encodeURIComponent(filed.assetId)}?v=${filed.n}` : `/editor/${encodeURIComponent(id)}`}
            backLabel={filed ? "Back to Review" : "Back"}
            editName={e?.name}
            draftLabel={e ? draftName(e, name) : title}
            timeline={draft.timeline}
            onReady={(editorHref) => {
              void edit.refresh().catch(() => {});
              const expected = `/editor/${encodeURIComponent(id)}/${encodeURIComponent(name)}`;
              const raw = `/editor/${id}/${name}`;
              if (editorHref && editorHref !== expected && editorHref !== raw) {
                navigate(editorHref, { replace: true });
              } else if (inNativeMode) {
                setNativeRetry((n) => n + 1);
              } else {
                setDraftFetchRev((n) => n + 1);
              }
            }}
          />
        ) : inNativeMode ? (
          <>
            {/* the Mac app draws the editor under this: while it is open nothing is painted here, up to <html> (index.css) */}
            <div ref={hostSlotRef} data-editor-slot={showNative ? "open" : ""} className={`flex min-h-0 flex-1 flex-col items-center justify-center gap-3${showNative ? "" : " bg-background"}`}>
              {nativePhase === "error" ? (
                <>
                  <p className="text-sm text-muted-foreground">Could not open the editor</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => setNativeRetry((n) => n + 1)}>Retry</Button>
                </>
              ) : !showNative && (
                <EditorLoader
                  stage={nativePhase === "checking" ? "starting" : draft ? "preparing" : "loading"}
                  editName={e?.name}
                  draftLabel={e ? draftName(e, name) : title}
                  timeline={draft?.timeline}
                />
              )}
            </div>
          </>
        ) : initial && draft ? (
          <NleEditor initial={initial} resetKey={reloadRev ? `${id}/${name}:${reloadRev}` : `${id}/${name}`} urlOf={urlOf} onSave={save} control={control}
            bar={e ? <Versions e={e} name={name} /> : undefined}
            side={e?.lines.length ? (s) => <TakePicker key={name} s={s} e={e} name={name} title={title} here={here} libraries={libraryIds} /> : undefined}
            foot={e && editable ? (f) => <ChatFoot f={f} e={e} name={name} unsaved={unsaved} filed={filed} busy={saving || !!making} /> : undefined}
            onChange={(now, was) => {
              setLiveTl(now);
              setUnsaved(now === was ? "" : describeChanges(was, now));
              if (now === was) return;
              const added = [...new Set(Object.entries(now.sources).flatMap(([k, s]) => {
                if (s.file || isLocalSource(s)) return [];
                const v = String(s.versionId ?? k);
                return seenSources.current.has(v) ? [] : [v];
              }))];
              if (added.length) {
                for (const v of added) seenSources.current.add(v);
                setVersions((had) => [...had, ...added]);
                ensureProxies(added);
              }
            }}
            renders={draft.renders ?? OLD_SERVER}
            rendered={filed && filedPlay.src ? { url: filedPlay.src, first: !!draft.timeline.plan || waiting.some((v) => proxies[v].state === "making"), onError: filedPlay.onError } : null}
            readOnly={!editable}
            saving={saving ? { line: "Saving" } : null}
            bin={editable && e ? <MediaBin library={files.library} onUse={(clip) => void dropOf(id, clip).then((d) => control.current?.put(d), (x) => toast.error(message(x)))} /> : undefined}
            readDrop={async (dt) => {
              const raw = dt.getData(BIN_MIME);
              return raw ? dropOf(id, (JSON.parse(raw) as BinClip).versionId) : null;
            }}
            onFiles={editable && e ? files.onFiles : undefined}
            status={
              refused ? <span className="min-w-0 truncate text-red-400" title={refused}>{refused}</span>
              : pendingDraft ? (
                <span className="flex items-center gap-2 text-amber-300/90">
                  <span>New cards are ready</span>
                  <button
                    type="button"
                    className="text-zinc-200 underline hover:text-white"
                    onClick={() => {
                      const next = pendingDraft;
                      savedTimelineJsonRef.current = null;
                      setPendingDraft(null);
                      setUnsaved("");
                      setDraft(next);
                      setFiled(next.filed ?? null);
                      setReloadRev((r) => r + 1);
                    }}
                  >
                    Reload timeline
                  </button>
                  <button
                    type="button"
                    className="text-zinc-400 hover:text-zinc-200"
                    aria-label="Dismiss"
                    onClick={() => setPendingDraft(null)}
                  >
                    ×
                  </button>
                </span>
              )
              : files.line ? <span className="text-zinc-400">{files.line}</span>
              : making ? <span className="text-zinc-500">Rendering this version</span>
              : failed.length ? (
                <span className="flex items-center gap-2 text-red-400">
                  {failed.length === 1 ? "Could not make proxy" : `Could not make ${failed.length} proxies`}
                  {editable && <button type="button" className="text-zinc-300 underline hover:text-white" onClick={() => ensureProxies(failed, { retry: true })}>Retry</button>}
                </span>
              )
              : waiting.length ? <span className="text-zinc-400">{waiting.length === 1 ? "Making proxy…" : `Making ${waiting.length} proxies…`}</span>
              : localCount > 0 && editable ? (
                <span className="flex items-center gap-2 text-amber-300/90">
                  {localCount === 1 ? "1 local clip" : `${localCount} local clips`}
                  <button
                    type="button"
                    className="text-zinc-200 underline hover:text-white"
                    onClick={() => openIngestFunnel("manual")}
                  >
                    Process &amp; ingest
                  </button>
                </span>
              )
              : null
            } />
        ) : loadError || edit.error ? (
          <p className="px-3 py-2 text-xs text-red-400">{loadError || edit.error}</p>
        ) : (
          <EditorLoader stage="loading" editName={e?.name} draftLabel={e ? draftName(e, name) : title} />
        )}
      </div>
    </div>
  );
}

/** The Media Library's clips, searched: drag one onto a track, or click one to put it at the playhead (a video or still
 *  image on V1, a sound on the first free sound track). `library`: the edit's, whatever workspace the window is in. A
 *  clip not ready yet is listed with its state and can't be laid until it is. */
function MediaBin({ library, onUse }: { library: LibrarySummary | null; onUse: (clip: string) => void }) {
  const pick = useContext(PickFiles);
  const [q, setQ] = useState("");
  const [items, setItems] = useState<AssetCard[] | null>(null);
  const [next, setNext] = useState<string>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [rev, setRev] = useState(0); // the library changed (a file added, read): the list reads again
  const genRef = useRef(0);
  const lib = library?.id;
  useLibraryChanges(() => setRev((r) => r + 1));
  // useLibraryChanges skips this tab's own writes: refresh when an import from this tab lands too
  useEffect(() => onImported((importedLib) => { if (importedLib === lib) setRev((r) => r + 1); }), [lib]);
  const query = { q: q.trim() || undefined, kind: ["video", "audio", "image"] as ("video" | "audio" | "image")[] };
  useEffect(() => {
    const gen = ++genRef.current;
    setLoadingMore(false);
    if (!lib) {
      setItems(null);
      setNext(undefined);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      listAssets(lib, query).then(
        (p) => live && gen === genRef.current && (setItems(p.items), setNext(p.next)),
        () => live && gen === genRef.current && setItems([]),
      );
    }, 200);
    return () => {
      live = false;
      genRef.current++;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the query is its search words
  }, [lib, q, rev]);
  const loadMore = () => {
    if (!lib || !next || loadingMore) return;
    const gen = genRef.current;
    setLoadingMore(true);
    void listAssets(lib, { ...query, cursor: next }).then(
      (p) => {
        if (gen !== genRef.current) return;
        setItems((x) => [...(x ?? []), ...p.items]);
        setNext(p.next);
        setLoadingMore(false);
      },
      () => {
        if (gen === genRef.current) setLoadingMore(false);
      },
    );
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="p-2">
        <Input type="search" value={q} onChange={(x) => setQ(x.target.value)} placeholder="Search media" aria-label="Search media" className="h-7 text-xs" />
      </div>
      <ul className="grid flex-1 grid-cols-2 content-start gap-2 overflow-y-auto p-2">
        {items?.length === 0 && (
          <li className="col-span-2 flex flex-col items-center gap-2 py-6 text-center text-xs text-zinc-500">
            No clips
            {pick && <Button type="button" size="sm" variant="outline" onClick={pick}>Add files</Button>}
          </li>
        )}
        {/* a div, not a button: WebKit does not start a drag from a <button draggable> */}
        {items?.map((a) => {
          const ready = a.state === "ready";
          const word = a.state === "processing" ? "Preparing" : fileLine(a);
          return (
            <li key={a.id}>
              <div role="button" tabIndex={ready ? 0 : -1} aria-disabled={!ready} title={a.title}
                draggable={ready}
                onDragStart={ready ? (x) => { x.dataTransfer.setData(BIN_MIME, JSON.stringify({ versionId: a.versionId } satisfies BinClip)); x.dataTransfer.effectAllowed = "copy"; } : undefined}
                onClick={ready ? () => onUse(a.versionId) : undefined}
                onKeyDown={ready ? (x) => { if (x.key === "Enter") onUse(a.versionId); } : undefined}
                className={`flex w-full flex-col overflow-hidden rounded-md border border-zinc-500/20 text-left ${ready ? "hover:border-zinc-500/50" : "opacity-60"}`}>
                <span className="relative block aspect-video w-full overflow-hidden bg-zinc-800">
                  <Picture src={a.thumbUrl ?? `/api/library/media/${a.versionId}/thumb`} alt="" className="absolute inset-0 h-full w-full object-cover" />
                </span>
                <span className="truncate px-1.5 py-1 text-[11px]">{a.title}</span>
                {word && <span className="truncate px-1.5 pb-1 text-[10px] text-zinc-500">{word}</span>}
              </div>
            </li>
          );
        })}
        {next && lib && (
          <li className="col-span-2 text-center">
            <Button type="button" size="sm" variant="ghost" disabled={loadingMore} onClick={loadMore}>
              Load more
            </Button>
          </li>
        )}
      </ul>
    </div>
  );
}
