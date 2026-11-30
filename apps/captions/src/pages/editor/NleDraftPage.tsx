import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { toast } from "sonner";
import { Check, ChevronRight, Clapperboard, CornerUpLeft, Download, ExternalLink, Eye, Globe, Loader2, MoreHorizontal, RefreshCw, Save, Upload } from "lucide-react";
import { hasLocalSources, isLocalSource, type Draft, type Edit, type Renders, type TimelineSource } from "@contracts/editor";
import type { AssetCard, LibrarySummary } from "@contracts/library";
import { AppBar } from "@/components/AppBar";
import { approveCut } from "@/components/assistant/VideoCard";
import { NleEditor, type NleControl, type NleFile } from "@/components/nle/NleEditor";
import { PickFiles } from "@/components/nle/NleMediaPool";
import { Picture } from "@/components/Picture";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { askAbout } from "@/lib/assistant";
import { canChange, useMe } from "@/lib/auth";
import { confirmDialog, promptDialog } from "@/lib/dialogs";
import { editorSource, useHere } from "@/lib/here";
import { macPlaces } from "@/lib/thisMac";
import {
  closeNativeEditor,
  fetchNativeBundle,
  focusNativeEditor,
  hasNativeEditor,
  nativeEditorNleRun,
  nativeEditorNleState,
  nativeEditorStatus,
  onNativeEditorEvent,
  openNativeEditor,
  prefersWebEditor,
  pruneNativeUnusedSources,
  relinkNativeEditor,
  saveNativeEditor,
  setPreferWebEditor,
  type NativeEditorEvent,
} from "@/lib/native-editor";
import { duplicateVersion, editProxies, ensureEditProxies, exportUrl, getDraft, getEdit, markVersion, nlePending, nleReply, saveTimeline, type NleAsk } from "@/lib/editor";
import { onImported } from "@/lib/import-queue";
import { listAssets, useLibraryChanges } from "@/lib/library";
import { useCachedLoad } from "@/lib/local-cache";
import { toNle } from "@/lib/nle/draft";
import type { NleTimeline } from "@/lib/nle/model";
import { localSourcesSummary } from "@/lib/nle/relink";
import { usePageNote } from "@/lib/page-context";
import { clientId, onTopic } from "@/lib/sync";
import { undoable } from "@/lib/undo";
import { describeChanges } from "@contracts/edit-summary";
import { ChatFoot, RoundBar } from "./DraftChatBars";
import { versionTitle } from "./ProjectView";
import { TakePicker } from "./TakePicker";
import { dropOf, useDraftFiles } from "./DraftFiles";
import { LocalIngestFunnel, type IngestReason } from "./LocalIngestFunnel";
import { fileLine } from "@/pages/library/ClipCards";

/**
 * One version on the timeline (/editor/:id/:draft), in the editor (components/nle): it plays the clips from the Media
 * Library (or staged locally right away from dropped/picked files) as they are edited, and Save (⌘S) keeps the whole
 * timeline as this version with no AI (PUT …/timeline): it stays the same version, its new render is filed in Review as
 * that video's next version once local clips are processed. Clips come from the media bin in the Media Pool or directly
 * from local files. What this server's renders don't draw is greyed (the draft's `renders`). While nothing is unsaved
 * the Viewer can show the render itself (Rendered): a planned edit opens on it, so its texts and effects show.
 *
 * On Mac with the native Metal editor available (lib/native-editor.ts), this page seamlessly hands off to the native
 * window and renders a lightweight Companion View while keeping AI Chat's live NLE bridge (`nle:<clientId>`) and
 * Creator Toolset's Review/Ingest/Chat workflows connected.
 */

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const BIN_MIME = "application/x-ct-bin-clip";

/** A server from before the editor came here says nothing of its renders: version 1, none of the editor's own fields. */
const OLD_SERVER: Renders = { edj_version: 1, tracks: {} };
/** What the bin's drag carries: the clip's version id. */
type BinClip = { versionId: string };
type NativePhase = "off" | "checking" | "opening" | "open" | "closed" | "error";
type NativeMutation = { run: () => Promise<void>; promise: Promise<void> | null; claim: () => void };

/** Dedup set for AI Chat NLE requests handled while in Native Editor Companion mode (capped to avoid unbounded growth). */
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

export function NleDraftPage({ id, name }: { id: string; name: string }) {
  const editable = canChange(useMe(), "editor");
  const navigate = useNavigate();
  const edit = useCachedLoad<Edit>(`/api/editor/${id}`, () => getEdit(id));
  const e = edit.data;
  const nativeCapable = hasNativeEditor();
  const [preferWeb, setPreferWeb] = useState(() => prefersWebEditor());
  const [nativePhase, setNativePhase] = useState<NativePhase>(() => (nativeCapable && !prefersWebEditor() ? "checking" : "off"));
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [nativeDirty, setNativeDirty] = useState(false);
  // the chat knows which version is open here and what the person changed by hand and has not saved yet
  const [unsaved, setUnsaved] = useState("");
  const [nativeChanges, setNativeChanges] = useState(0);
  const [nativeLocalCount, setNativeLocalCount] = useState<number | null>(null);
  const [nativeRetry, setNativeRetry] = useState(0);
  const [nativeAction, setNativeAction] = useState<"save" | "approve" | "back" | null>(null);
  const nativeDirtyRef = useRef(nativeDirty);
  nativeDirtyRef.current = nativeDirty;
  const nativePhaseRef = useRef(nativePhase);
  nativePhaseRef.current = nativePhase;
  const pendingNativeMutationsRef = useRef<NativeMutation[]>([]);

  const inNativeMode = nativeCapable && !preferWeb && nativePhase !== "off";
  const showWebEditor = !inNativeMode;

  const [draft, setDraft] = useState<Draft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const control = useRef<NleControl | null>(null);
  const [liveTl, setLiveTl] = useState<NleTimeline | null>(null);
  const liveTlRef = useRef<NleTimeline | null>(null);
  liveTlRef.current = liveTl;
  const [funnel, setFunnel] = useState<{ open: boolean; reason: IngestReason; after?: () => void }>({ open: false, reason: "manual" });
  // the Review version that is exactly the saved timeline
  const [filed, setFiled] = useState<Draft["filed"]>(null);
  // what the server said of each library clip's proxy (none until it answers): on its way ("light": its original plays
  // meanwhile), there ("proxied": /play gives it), or not made. A clip whose proxy lands gets a new retryRev, so NlePlayer
  // loads /play again and plays it
  const [proxies, setProxies] = useState<Readonly<Record<string, "making" | "light" | "failed" | "proxied" | "none">>>({});
  // the edit's library clips, and what the Mac app says of each on this computer (lib/here.ts; none in a plain browser)
  const [versions, setVersions] = useState<string[]>([]);
  const hasEdit = !!e;
  const workspace = e?.projectId;
  // the edit's Media Library and local/deferred-ingest files (./DraftFiles.ts); its libraries are what the Mac app checks here
  const files = useDraftFiles({ id, name, workspace, enabled: hasEdit, editable, control });
  const libraryIds = useMemo(() => (macPlaces() && files.libraries ? files.libraries.map((l) => l.id) : null), [files.libraries]);
  const [here, refreshHere] = useHere(libraryIds, versions);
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
      for (const v of fresh) now[v] = !r ? (was[v] ?? "none") : r.failed?.includes(v) ? "failed" : !r.pending.includes(v) ? (r.proxied?.includes(v) ? "proxied" : "none") : r.light?.includes(v) ? "light" : "making";
      const done = fresh.filter((v) => (was[v] === "making" || was[v] === "light") && (now[v] === "none" || now[v] === "proxied"));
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
  const waiting = Object.keys(proxies).filter((v) => proxies[v] === "making" || proxies[v] === "light");
  const failed = Object.keys(proxies).filter((v) => proxies[v] === "failed");

  // Seamless handoff to Mac Native Metal Editor when supported and not opting into Web Editor.
  useEffect(() => {
    if (!nativeCapable || preferWeb) {
      setNativePhase("off");
      return;
    }
    let gone = false;
    setNativePhase("checking");
    setNativeError(null);
    setNativeDirty(false);
    setNativeChanges(0);
    setNativeLocalCount(null);
    setUnsaved("");
    setRefused(null);
    setDraft(null);
    setLiveTl(null);
    setFunnel({ open: false, reason: "manual" });

    void (async () => {
      const status = await nativeEditorStatus();
      if (gone) return;
      if (!status.available) {
        setNativePhase("off");
        return;
      }
      setNativePhase("opening");
      try {
        // Reattach without calling openNativeEditor if this exact draft is already open (avoids wiping unsaved edits in Rust).
        if (status.open && status.editId === id && status.draftName === name) {
          const d = await getDraft(id, name);
          if (gone) return;
          setDraft(d);
          setFiled(d.filed ?? null);
          const dirty = Boolean(status.dirty);
          setNativeDirty(dirty);
          setUnsaved(dirty ? "Unsaved edits in Native Editor" : "");
          setNativeLocalCount(typeof status.localCount === "number" ? status.localCount : null);
          void focusNativeEditor();
          setNativePhase("open");
          return;
        }
        const bundle = await fetchNativeBundle(id, name);
        if (gone) return;
        setDraft(bundle.draft);
        setFiled(bundle.draft.filed ?? null);
        const opened = await openNativeEditor({ editId: id, draftName: name, bundle });
        if (gone) return;
        if (!opened.ok) {
          setNativeError(opened.error ?? "Could not launch Native Metal Editor");
          setNativePhase("error");
          return;
        }
        setNativePhase("open");
      } catch (x) {
        if (gone) return;
        setNativeError(message(x));
        setNativePhase("error");
      }
    })();

    return () => {
      gone = true;
    };
  }, [id, name, nativeCapable, preferWeb, nativeRetry]);

  // Standard web draft load when not in native mode (plain browsers, iPhone, web fallback, or native unavailable).
  useEffect(() => {
    if (!showWebEditor) return;
    let gone = false;
    setDraft(null);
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
  }, [id, name, showWebEditor]);

  useEffect(() => {
    if (!draft || !showWebEditor) return;
    const versions = [...new Set(Object.entries(draft.timeline.sources).flatMap(([k, s]) => (s.file || isLocalSource(s) ? [] : [String(s.versionId ?? k)])))];
    seenSources.current = new Set(versions);
    setVersions(versions);
    ensureProxies(versions);
  }, [draft, showWebEditor, ensureProxies]);

  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;
  useLibraryChanges(() => {
    if (showWebEditor && waitingRef.current.length) ensureProxies(waitingRef.current, { check: true });
  });

  const initial = useMemo(() => (draft ? toNle(draft.timeline) : null), [draft]);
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
  // read again when a step of this version ends (its render filed)
  const doneKey = e ? e.jobs.filter((j) => j.variant === name && j.state === "done").length : 0;
  useEffect(() => {
    if (!doneKey) return;
    let gone = false;
    getDraft(id, name).then((d) => !gone && setFiled(d.filed ?? null), () => {});
    return () => void (gone = true);
  }, [id, name, doneKey]);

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

  const confirmDiscardNativeEdits = useCallback(async (actionLabel: string): Promise<boolean> => {
    if (!nativeDirtyRef.current) return true;
    return confirmDialog({
      title: "Discard unsaved native edits?",
      body: `You have unsaved changes in the Native Metal Editor. ${actionLabel} will discard them — cancel to go back and save first (⌘S).`,
      ok: "Discard changes",
      danger: true,
    });
  }, []);

  // Provide an NleControl adapter in Native Companion mode so LocalIngestFunnel updates local preview state and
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
          const msg = errors[0] ?? "Could not sync relinked clips to Native Editor";
          setRefused(msg);
          toast.error(msg);
          return false;
        }
        const res = await saveNativeEditor();
        if (!res.ok) {
          const msg = res.error ?? "Could not save in Native Editor";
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

  // Live AI Chat NLE bridge while in Native Editor Companion mode: stays subscribed across startup so asks never time out.
  useEffect(() => {
    if (!inNativeMode) return;
    let on = true;
    const handleAsks = async (asks: NleAsk[]) => {
      for (const a of asks) {
        const reply = (r: { result?: unknown; error?: string }) => void nleReply({ id: a.id, ...r }).catch(() => {});
        if (a.edit !== id || a.draft !== name) {
          reply({ error: `This window has draft ${name} of edit ${id} open, not draft ${a.draft} of edit ${a.edit}.` });
          continue;
        }
        const phase = nativePhaseRef.current;
        if (phase === "checking" || phase === "opening") {
          reply({ error: "Native Metal Editor is still opening this draft — try again in a moment." });
          continue;
        }
        if (phase !== "open") {
          reply({ error: "Native Metal Editor is not open for this draft." });
          continue;
        }
        if (a.kind === "state") {
          try {
            const result = await nativeEditorNleState();
            reply({ result });
          } catch (err) {
            reply({ error: message(err) });
          }
        } else if (!editable) {
          reply({ error: "This timeline is read-only here." });
        } else {
          try {
            const result = await nativeEditorNleRun(a.commands ?? []);
            reply({ result });
          } catch (err) {
            reply({ error: message(err) });
          }
        }
      }
    };
    const take = () =>
      void nlePending(clientId).then(({ requests }) => {
        const fresh = requests.filter((a) => !nativeTaken.has(a.id));
        fresh.forEach((a) => markNativeTaken(a.id));
        if (on && fresh.length) void handleAsks(fresh);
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

  const handleNativeSave = useCallback(async (opts?: { keepAction?: boolean }): Promise<boolean> => {
    if (!opts?.keepAction) setNativeAction("save");
    setRefused(null);
    try {
      const res = await saveNativeEditor();
      if (!res.ok) {
        const msg = res.error ?? "Could not save in Native Editor";
        setRefused(msg);
        toast.error(msg);
        return false;
      }
      return true;
    } finally {
      if (!opts?.keepAction) setNativeAction((cur) => (cur === "save" ? null : cur));
    }
  }, []);

  const handleNativeSendBack = useCallback(async (opts?: { dirty?: boolean; prompt?: string; summary?: string; changes?: number }) => {
    setNativeAction("back");
    try {
      const needsSave = opts?.dirty ?? nativeDirty;
      if (needsSave) {
        const ok = await handleNativeSave({ keepAction: true });
        if (!ok) return;
      }
      const changed = opts?.summary ?? unsaved;
      const changes = opts?.changes ?? nativeChanges;
      const prompt = opts?.prompt?.trim()
        || `Send back ${e?.name ?? id}, ${title}${changed ? `, with my changes: ${changed}` : changes ? ", with my changes" : ""}`;
      askAbout(prompt);
    } finally {
      setNativeAction((cur) => (cur === "back" ? null : cur));
    }
  }, [e?.name, handleNativeSave, id, nativeChanges, nativeDirty, title, unsaved]);

  const handleNativeApprove = useCallback(async (override?: { assetId?: string; version?: number }) => {
    const asset = override?.assetId ?? filed?.assetId;
    const n = override?.version ?? filed?.n;
    if (!asset || n == null) {
      toast.error("Its render isn't in Review yet");
      return;
    }
    setNativeAction("approve");
    try {
      const notInFinals = await approveCut({ asset, n });
      if (notInFinals) toast(`Approved, not in Finals: ${notInFinals}`);
      else toast(`${title} is approved`, { action: { label: "Open in Review", onClick: () => navigate(`/review/${asset}?v=${n}`) } });
    } catch (x) {
      toast.error(message(x));
    } finally {
      setNativeAction((cur) => (cur === "approve" ? null : cur));
    }
  }, [filed, navigate, title]);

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

  // Listen for events pushed by the Mac native Metal editor window.
  const nativeEventRef = useRef<(ev: NativeEditorEvent) => void>(() => {});
  nativeEventRef.current = (ev) => {
    if (ev.editId && ev.editId !== id) return;
    if (ev.draftName && ev.type !== "switch_version" && ev.draftName !== name) return;
    switch (ev.type) {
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
        if (typeof ev.changes === "number") setNativeChanges(ev.changes);
        if (typeof ev.localCount === "number") setNativeLocalCount(ev.localCount);
        setUnsaved(ev.dirty ? (ev.summary || "Unsaved edits in Native Editor") : "");
        break;
      }
      case "point_chat": {
        if (ev.prompt) askAbout(ev.prompt);
        break;
      }
      case "send_back": {
        void handleNativeSendBack({ dirty: ev.dirty, prompt: ev.prompt, summary: ev.summary, changes: ev.changes });
        break;
      }
      case "approve": {
        void handleNativeApprove({ assetId: ev.assetId, version: ev.version ?? ev.n });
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
          void confirmDiscardNativeEdits("Switching versions").then((ok) => {
            if (ok) navigate(`/editor/${id}/${encodeURIComponent(target)}`);
          });
        }
        break;
      }
      case "closed": {
        setNativePhase("closed");
        break;
      }
    }
  };
  useEffect(() => {
    if (!inNativeMode) return;
    return onNativeEditorEvent((ev) => nativeEventRef.current(ev));
  }, [inNativeMode]);

  const switchToWebEditor = async () => {
    if (!(await confirmDiscardNativeEdits("Switching to the Web Editor"))) return;
    setPreferWebEditor(true);
    setPreferWeb(true);
    setNativePhase("off");
    void closeNativeEditor();
  };

  const switchToNativeEditor = () => {
    setPreferWebEditor(false);
    setPreferWeb(false);
    setNativeRetry((n) => n + 1);
  };

  // a local clip plays immediately from blob: or ctlocal://; a library clip plays from the server (its proxy, or the
  // original), or from this computer where the Mac app has its file (lib/here.ts editorSource)
  const urlOf = useCallback((src: string, tl: NleTimeline): NleFile | null => {
    const s = tl.sources[src];
    if (!s || s.file) return null;
    if (isLocalSource(s)) return files.urlForLocal(src, s);
    const ver = String(s.versionId ?? src);
    const enc = encodeURIComponent(ver);
    const rev = retryRev[ver];
    const still = s.mediaKind === "image" || s.dur === 0;
    if (still) {
      return { url: `/api/library/media/${enc}/play${rev ? `?r=${rev}` : ""}`, still: true };
    }
    // until the server answers, a clip that won't play may be one whose proxy is on its way: drawn as that, never a
    // flash of Media Offline
    const st = proxies[ver];
    const wait = st === undefined || st === "making";
    const url = editorSource(here?.[ver], wait || st === "proxied" || st === "failed", `/api/library/media/${enc}/play${rev ? `?r=${rev}` : ""}`);
    const thumb = `/api/library/media/${enc}/thumb`;
    const wave = `/api/library/media/${enc}/wave`;
    return wait ? { url, thumb, wave, preparing: true } : { url, thumb, wave };
  }, [proxies, retryRev, here, files.urlForLocal]);

  const save = async (tl: NleTimeline) => {
    setSaving(true);
    setRefused(null);
    try {
      edit.set(await saveTimeline(id, name, tl));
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
    const to = await promptDialog({ title: `Rename ${title}`, value: title, ok: "Rename" });
    if (to === null) return;
    const marks = await markVersion(id, name, { label: to.trim() === name ? "" : to.trim() });
    if (e) edit.set({ ...e, marks });
  });
  const remove = () => run(async () => {
    await markVersion(id, name, { trashed: true });
    navigate(`/editor/${id}`);
    undoable("version deleted", () => markVersion(id, name, { trashed: false }));
  });

  const triggerOtioDownload = () => {
    const a = document.createElement("a");
    a.href = exportUrl(id, name, "otio");
    a.download = "";
    a.click();
  };

  const approveDisabled = !editable || !filed || nativeDirty || !!making || nativeAction !== null;
  const approveTitle = nativeDirty
    ? "Save your changes first (⌘S): their render is what gets approved"
    : !filed
      ? "Its render isn't in Review yet"
      : "Approve this cut in Review";

  return (
    <div className="flex h-dvh flex-col">
      {/* the edit's name is the way to its page (its versions, Review, downloads); Editor goes to the list */}
      <AppBar tool="Editor" trail={e ? <><Link to={`/editor/${id}`} className="min-w-0 truncate text-zinc-500 hover:text-foreground">{e.name}</Link><ChevronRight className="mx-1.5 h-4 w-4 shrink-0 text-zinc-500" /><span className="truncate">{title}</span></> : title}>
        {nativeCapable && preferWeb && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 px-2.5 text-xs"
            onClick={switchToNativeEditor}
            title="Open this draft in the Native Metal Editor"
          >
            <Clapperboard className="h-3.5 w-3.5 text-violet-400" />
            <span className="hidden sm:inline">Use Native Editor</span>
          </Button>
        )}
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
        <a
          href={exportUrl(id, name, "otio")}
          download
          onClick={(ev) => {
            if (localCount > 0) {
              ev.preventDefault();
              if (editable) openIngestFunnel("export", triggerOtioDownload);
              else toast.error("Local clips must be processed into the Media Library before exporting.");
            }
          }}
          className="hidden items-center gap-1 rounded-md px-2 py-1.5 text-xs text-zinc-500 hover:bg-zinc-500/10 hover:text-foreground sm:inline-flex"
        >
          <Download className="h-3.5 w-3.5" /> .otio
        </a>
        {filed && (
          <Button asChild size="sm" variant="outline">
            <Link to={`/review/${filed.assetId}?v=${filed.n}`}><Eye className="h-4 w-4" /> <span className="hidden md:inline">In Review</span></Link>
          </Button>
        )}
        {editable && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="ghost" aria-label="More" className="px-2"><MoreHorizontal className="h-4 w-4" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={duplicate}>Duplicate</DropdownMenuItem>
              <DropdownMenuItem onSelect={rename}>Rename</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="text-red-500" onSelect={remove}>Delete</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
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
        {inNativeMode ? (
          <div className="flex min-h-0 flex-1 flex-col bg-zinc-950 text-zinc-100">
            {e && (
              <div
                className="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-800/80 px-3"
                onClickCapture={(ev) => {
                  if (!nativeDirtyRef.current) return;
                  const btn = (ev.target as HTMLElement | null)?.closest('span[role="group"][aria-label="Versions"] button');
                  if (!btn || btn.getAttribute("aria-pressed") === "true" || (btn as HTMLButtonElement).disabled) return;
                  ev.stopPropagation();
                  ev.preventDefault();
                  const group = btn.closest('span[role="group"][aria-label="Versions"]');
                  const buttons = group ? Array.from(group.querySelectorAll("button")) : [];
                  const idx = buttons.indexOf(btn as HTMLButtonElement);
                  const visibleVersions = e.plans.filter(
                    (p) =>
                      !e.marks?.[p.name]?.trashedAt &&
                      (e.drafts.includes(p.name) || e.jobs.some((j) => j.variant === p.name && (j.state === "queued" || j.state === "running"))),
                  );
                  const target = idx >= 0 ? visibleVersions[idx]?.name : undefined;
                  if (!target || target === name) return;
                  void confirmDiscardNativeEdits("Switching versions").then((ok) => {
                    if (ok) navigate(`/editor/${e.id}/${encodeURIComponent(target)}`);
                  });
                }}
              >
                <RoundBar e={e} name={name} />
              </div>
            )}
            <div className="flex flex-1 items-center justify-center p-6">
              {nativePhase === "checking" || nativePhase === "opening" ? (
                <div className="flex max-w-md flex-col items-center gap-3 text-center">
                  <Loader2 className="h-6 w-6 animate-spin text-violet-400" />
                  <p className="text-sm font-medium text-zinc-100">
                    {nativePhase === "checking" ? "Checking Native Metal Editor…" : "Opening in Native Metal Editor…"}
                  </p>
                  <p className="text-xs text-zinc-400">Hydrating {e?.name ?? id} · {title}</p>
                  <Button type="button" size="sm" variant="ghost" className="mt-2 text-xs text-zinc-400 hover:text-zinc-100" onClick={() => void switchToWebEditor()}>
                    <Globe className="mr-1.5 h-3.5 w-3.5" /> Switch to Web Editor
                  </Button>
                </div>
              ) : nativePhase === "closed" ? (
                <div className="flex w-full max-w-md flex-col items-center gap-4 rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 text-center">
                  <div className="flex flex-col gap-1">
                    <h2 className="text-sm font-semibold text-zinc-100">Native Editor closed</h2>
                    <p className="text-xs text-zinc-400">{e?.name ?? id} · {title}</p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button type="button" size="sm" onClick={() => setNativeRetry((n) => n + 1)}>
                      <RefreshCw className="mr-1.5 h-3.5 w-3.5" /> Reopen Native Editor
                    </Button>
                    <Button type="button" size="sm" variant="outline" onClick={() => void switchToWebEditor()}>
                      <Globe className="mr-1.5 h-3.5 w-3.5" /> Open Web Editor
                    </Button>
                  </div>
                </div>
              ) : nativePhase === "error" ? (
                <div className="flex w-full max-w-md flex-col items-center gap-4 rounded-xl border border-red-500/30 bg-zinc-900/60 p-6 text-center">
                  <div className="flex flex-col gap-1">
                    <h2 className="text-sm font-semibold text-zinc-100">Could not open Native Metal Editor</h2>
                    <p className="text-xs text-red-400">{nativeError ?? "An unexpected error occurred."}</p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button type="button" size="sm" onClick={() => setNativeRetry((n) => n + 1)}>
                      <RefreshCw className="mr-1.5 h-3.5 w-3.5" /> Retry Native Editor
                    </Button>
                    <Button type="button" size="sm" variant="outline" onClick={() => void switchToWebEditor()}>
                      <Globe className="mr-1.5 h-3.5 w-3.5" /> Switch to Web Editor
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex w-full max-w-lg flex-col gap-5 rounded-xl border border-zinc-800 bg-zinc-900/60 p-6">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 rounded-full border border-violet-500/30 bg-violet-500/15 px-3 py-1 text-xs font-medium text-violet-200">
                      <span className="h-2 w-2 rounded-full bg-emerald-400" />
                      Editing in Native Metal Editor
                    </span>
                    <div className="flex items-center gap-2 text-xs">
                      <span className={nativeDirty ? "text-amber-300" : "text-emerald-400"}>
                        {nativeDirty ? (nativeChanges > 0 ? `Unsaved (${nativeChanges})` : "Unsaved changes") : "Saved"}
                      </span>
                      {localCount > 0 && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-300">
                          {localCount === 1 ? "1 local clip" : `${localCount} local clips`}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1">
                    <h2 className="truncate text-base font-semibold text-zinc-100">{e?.name ?? id} · {title}</h2>
                    <p className="text-xs text-zinc-400">
                      AI Chat commands in this window edit your live native timeline directly.
                    </p>
                    {making && <p className="text-xs text-zinc-400">Rendering this version…</p>}
                    {refused && <p className="text-xs text-red-400">{refused}</p>}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="button" size="sm" onClick={() => void focusNativeEditor()}>
                      <ExternalLink className="mr-1.5 h-3.5 w-3.5" /> Focus Editor Window
                    </Button>
                    {editable && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={nativeAction !== null}
                        onClick={() => void handleNativeSave()}
                      >
                        {nativeAction === "save" ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Save className="mr-1.5 h-3.5 w-3.5" />}
                        Save
                      </Button>
                    )}
                    {editable && localCount > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        className="bg-amber-500 text-zinc-950 hover:bg-amber-400"
                        onClick={() => openIngestFunnel("manual")}
                      >
                        <Upload className="mr-1.5 h-3.5 w-3.5" /> Process &amp; ingest ({localCount})
                      </Button>
                    )}
                    {filed && (
                      <Button asChild size="sm" variant="outline">
                        <Link to={`/review/${filed.assetId}?v=${filed.n}`}>
                          <Eye className="mr-1.5 h-3.5 w-3.5" /> In Review
                        </Link>
                      </Button>
                    )}
                  </div>

                  {editable && (
                    <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800 pt-4">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={nativeAction !== null || !!making}
                        onClick={() => void handleNativeSendBack()}
                        title="Save your changes and open Chat to say what should change"
                      >
                        {nativeAction === "back" ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <CornerUpLeft className="mr-1.5 h-3.5 w-3.5" />}
                        Send back
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={approveDisabled}
                        onClick={() => void handleNativeApprove()}
                        title={approveTitle}
                        className="bg-emerald-600 text-white hover:bg-emerald-500"
                      >
                        {nativeAction === "approve" ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Check className="mr-1.5 h-3.5 w-3.5" />}
                        Approve
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="ml-auto text-xs text-zinc-400 hover:text-zinc-100"
                        onClick={() => void switchToWebEditor()}
                      >
                        <Globe className="mr-1.5 h-3.5 w-3.5" /> Switch to Web Editor
                      </Button>
                    </div>
                  )}

                  {!editable && (
                    <div className="flex items-center justify-end border-t border-zinc-800 pt-4">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="text-xs text-zinc-400 hover:text-zinc-100"
                        onClick={() => void switchToWebEditor()}
                      >
                        <Globe className="mr-1.5 h-3.5 w-3.5" /> Switch to Web Editor
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : initial && draft ? (
          <NleEditor initial={initial} resetKey={`${id}/${name}`} urlOf={urlOf} onSave={save} control={control}
            bar={e ? <RoundBar e={e} name={name} /> : <span className="truncate text-[13px] font-medium text-zinc-200">{title}</span>}
            side={e?.lines.length ? (s) => <TakePicker key={name} s={s} e={e} name={name} title={title} /> : undefined}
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
            rendered={filed ? { url: `/api/review/assets/${filed.assetId}/v/${filed.n}/play`, first: !!draft.timeline.plan || waiting.some((v) => proxies[v] === "making") } : null}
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
        ) : (
          <p className="px-3 py-2 text-xs text-red-400">{loadError || edit.error}</p>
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
