import { useEffect, useRef, useState, type DragEvent } from "react";
import { FolderOpen, ScanSearch } from "lucide-react";
import {
  ANALYSIS_LEVELS, LIBRARY_SETUP_DONE, LIBRARY_WORDS, PROXY_QUALITIES, WATCH_MODELS, flagsOf,
  type LibrarySummary, type WatchStatus, type ProxyQuality, type WatchModel,
} from "@contracts/library";
import { FOLDER_LABELS, THIS_COMPUTER, type StorageView } from "@contracts/storage";
import type { ServerWorkView } from "@contracts/work";
import type { LibrarySetupRequest } from "@contracts/library-setup";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Card, Row } from "@/components/settings/kit-rows";
import { hasThisMac } from "@/components/settings/ThisMacSection";
import { call, STORAGE_API } from "@/components/settings/StorageRows";
import { canChange, useAuth } from "@/lib/auth";
import { saveSetup } from "@/lib/library-setup";
import { foldersChanged } from "@/lib/local-files";
import { thisMacDevice } from "@/lib/providers";
import { droppedOnMac, importMake, pairThisMac, pickFolderOnMac } from "@/lib/thisMac";
import { currentProject, useWorkspace } from "@/lib/workspace";
import { faceBlurOn } from "./face-blur";
import { EffortStops, SetupCost } from "./settings/Effort";
import { HostedSwitches } from "./settings/Hosted";
import { libraryRootOf, type LibraryUse } from "./settings/LibraryFolder";
import { answersFor, creation, emptyFolders, folderChanges, parentOf, rowsOf, settingsFor, type Answers, type Mode } from "./SetupPlan";

type Props = {
  library: LibrarySummary;
  inline?: boolean;
  onDone: (l: LibrarySummary) => void;
  onClose: () => void;
};
type Workspace = { id: string | null; name: string };
type Loaded = { view: StorageView; host: string; initial: Answers; library: LibrarySummary };
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const selectStyle = "max-w-full rounded-md border bg-background px-2 py-1 text-sm sm:max-w-52";
const children = (path: string) => importMake(path, []).then((r) => r.children, () => undefined);

async function connect() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("This Mac didn't answer. Connect it in Settings → Computers and try again.")), 10_000);
  });
  try {
    const id = thisMacDevice() ?? (await Promise.race([pairThisMac(), timeout]))?.device;
    if (!id) throw new Error("Connect this Mac in Settings → Computers first.");
    return id;
  } finally {
    clearTimeout(timer);
  }
}

/** A different workspace or library owns a different draft and all asynchronous actions in it. */
export function LibrarySetup(props: Props) {
  const project = useWorkspace(currentProject);
  const workspace = { id: project?.id ?? null, name: project?.name ?? "Media Library" };
  const username = useAuth((s) => s.me?.username);
  return <Setup key={JSON.stringify([username, workspace.id, props.library.id])} {...props} workspace={workspace} />;
}

function Setup({ library, workspace, inline, onDone, onClose }: Props & { workspace: Workspace }) {
  const kind = useAuth((s) => s.kind);
  const me = useAuth((s) => s.me);
  const allowed = !library.readOnly && canChange(me, "media");
  const faceBlur = useWorkspace((s) => faceBlurOn(me, s.pluginsOff, s.currentProjectId));
  const mac = hasThisMac();
  const remote = kind !== "mac";
  const [serverName, setServerName] = useState("");
  const [watch, setWatch] = useState<WatchStatus>();
  const [loaded, setLoaded] = useState<Loaded>();
  const [a, setA] = useState<Answers>();
  const [review, setReview] = useState(false);
  const [loading, setLoading] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  const request = useRef<LibrarySetupRequest | undefined>(undefined);
  const made = useRef(new Set<string>());
  const first = !library.settings.setupAt;
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  useEffect(() => {
    if (!allowed) return;
    let live = true;
    setError("");
    if (remote) void call<ServerWorkView>("/api/work/server-work", "GET", undefined, workspace.id)
      .then((v) => live && setServerName(v.serverName ?? ""), () => {});
    void call<StorageView>(STORAGE_API, "GET", undefined, workspace.id).then(async (view) => {
      if (!live) return;
      const host = remote ? thisMacDevice() ?? "" : view.here?.[0] ?? THIS_COMPUTER;
      if (workspace.id && view.importWorkspace && workspace.id !== view.importWorkspace) {
        throw new Error("Switch to the workspace that owns these folders.");
      }
      const initial = answersFor(library.settings, view, host, workspace.id, workspace.name);
      if (initial.sources.length) void call<WatchStatus>(`/api/library/${library.id}/watch`, "GET", undefined, workspace.id)
        .then((status) => live && setWatch(status), () => {});
      if (mac && initial.mode === "scratch") initial.base.children = await children(initial.base.path);
      if (!live) return;
      setLoaded({ view, host, initial, library });
      setA(initial);
    }).catch((e) => live && setError(message(e)));
    return () => { live = false; };
    // Keep the reviewed settings and revision together until this draft is dismissed.
  }, [loading, allowed, remote, mac, workspace.id, workspace.name]);

  const set = (patch: Partial<Answers>) => {
    request.current = undefined;
    setError("");
    setA((prev) => prev && { ...prev, ...patch });
  };
  const mode = (next: Mode) => {
    if (next === a?.mode || !loaded) return;
    const { base, sources, projects, library, preferred } = loaded.initial;
    if (next === loaded.initial.mode) set({ mode: next, base, sources, projects, library, preferred });
    else if (next === "scratch") void run(async () => {
      const fresh = emptyFolders(workspace.name);
      const names = await children(fresh.base.path);
      if (active.current) set({ ...fresh, mode: next, base: { ...fresh.base, children: names } });
    });
    else set({ mode: next, ...emptyFolders(workspace.name) });
  };

  const run = async (fn: () => Promise<void>) => {
    if (busy || !allowed || !active.current) return;
    setError("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      if (active.current) setError([message(e), ...Array.from(made.current, (p) => `Created ${p}`)].join("\n"));
    } finally {
      if (active.current) setBusy(false);
    }
  };

  const pick = (use: LibraryUse | "base") => void run(async () => {
    const f = await pickFolderOnMac();
    if (!active.current || !a || !f) return;
    if (use === "base") set({ ...emptyFolders(workspace.name), base: libraryRootOf(f) });
    else if (use !== "footage") set({ [use]: f.path });
    else if (a.mode === "scratch") set({ sources: [f], preferred: f.path });
    else if (!a.sources.some((s) => s.path === f.path)) set({ sources: [...a.sources, f] });
  });
  const hold = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  const drop = (e: DragEvent) => {
    hold(e);
    if (!a || !mac || review) return;
    void run(async () => {
      const items = await droppedOnMac();
      if (!active.current) return;
      const paths = Array.from(new Set((items ?? []).filter((i) => i.folder).map((i) => i.path)));
      const path = paths[0];
      if (!path) throw new Error("Drop a folder here. You can add individual files after setup.");
      if (a.mode === "scratch") {
        const [names, siblings] = await Promise.all([children(path), children(parentOf(path))]);
        if (active.current) set({ ...emptyFolders(workspace.name), base: libraryRootOf({ path, children: names, siblings }) });
      } else {
        const added = await Promise.all(paths.filter((path) => !a.sources.some((s) => s.path === path))
          .map(async (path) => ({ path, siblings: await children(parentOf(path)) })));
        if (active.current) set({ sources: [...a.sources, ...added] });
      }
    });
  };

  const save = () => void run(async () => {
    if (!loaded || !a) return;
    const { initial, host, library: snapshot, view } = loaded;
    if (!request.current) {
      const settings = settingsFor(a, initial, snapshot.settings, remote);
      const changed = a.mode !== initial.mode || a.base !== initial.base || a.preferred !== initial.preferred ||
        a.sources !== initial.sources || a.library !== initial.library || a.projects !== initial.projects;
      const folders = mac && (first || changed) ? folderChanges(a, initial, view, host) : undefined;
      if (!first && !folders && !Object.keys(settings).length) {
        onClose();
        return;
      }
      if (folders && !folders.host) {
        folders.host = await connect();
        if (!active.current) return;
        const updated = await call<StorageView>(STORAGE_API, "GET", undefined, workspace.id);
        if (!active.current) return;
        if (updated.revision !== view.revision) throw new Error("Folders changed. Reopen setup to review the new paths.");
      }
      if (folders) {
        if (!folders.expectedRevision) throw new Error("Update the server to save these folders.");
        const rows = rowsOf(a).filter((r) => folders.rows.some((change) => r.role === change.role && r.path === change.path));
        for (const [base, names] of creation(rows)) {
          const result = await importMake(base, names);
          if (!active.current) return;
          result.made.forEach((p) => made.current.add(p));
          if (result.failed.length) throw new Error(result.failed.map((f) => `${f.name} — ${f.error}`).join("\n"));
        }
      }
      request.current = { operationId: crypto.randomUUID(), workspace: workspace.id, expectedSettings: snapshot.settings, folders, settings };
    }
    const saved = await saveSetup(snapshot.id, request.current);
    if (!active.current) return;
    if (!saved.settings?.setupAt) throw new Error("The server didn't confirm setup. Try again.");
    if (request.current.folders) foldersChanged();
    window.dispatchEvent(new CustomEvent(LIBRARY_SETUP_DONE, { detail: { workspace: workspace.id ?? "" } }));
    onDone(saved);
  });

  const render = (a: Answers, loaded: Loaded) => {
    const rows = rowsOf(a);
    const sources = rows.filter((r) => r.role === "footage");
    const retained = loaded.initial.sources.filter((s) => !sources.some((r) => r.path === s.path));
    const destinations = [...sources, ...retained];
    const preferred = a.preferred || (!loaded.initial.sources.length || a.mode === "scratch" ? sources[0]?.path : "") || "";
    const choose = (use: LibraryUse | "base", label = "Change…") =>
      <Button size="sm" variant="outline" onClick={() => pick(use)}>{label}</Button>;
    const paths = (roles: LibraryUse[]) => rows.filter((r) => roles.includes(r.role)).map((r) => {
      const stored = loaded.view.folders.find((f) => f.origin.path === r.path && f.role === r.role && (r.role === "library" || f.origin.host === loaded.host));
      const scan = stored && watch?.scans?.find((s) => s.folder === stored.id);
      const local = !remote && watch?.folders?.find((f) => f.path === r.path && f.scanned);
      const files = scan?.found ?? (local ? local.files : undefined);
      const status = stored?.error || (stored?.folderState ? { ok: "Connected", disk_away: "Drive isn't connected", needs_ok: "Needs access", not_found: "Missing here" }[stored.folderState] :
        (r.make ? (r.known ? "Will be created" : "Create if missing") : (stored ? "Saved" : "Already exists")));
      const remove = r.role === "footage" && a.mode === "existing" && !loaded.initial.sources.some((f) => f.path === r.path);
      return <Row key={r.role + r.path} title={FOLDER_LABELS[r.role]} status={
        <span className="[overflow-wrap:anywhere]">{r.path}<span className="block">{status}{files !== undefined && ` · ${files} ${files === 1 ? "file" : "files"} found`}</span></span>
      } control={remove ? <Button variant="ghost" size="sm" aria-label={`Remove ${r.path}`} onClick={() =>
        set({ sources: a.sources.filter((f) => f.path !== r.path), preferred: a.preferred === r.path ? "" : a.preferred })
      }>Remove</Button> : (r.role !== "footage" || a.mode === "scratch") && choose(r.role)} />;
    });
    const location = !mac ? (
      <Card><Row title="Folders on your computer" status={LIBRARY_WORDS.folderInMacApp} control={
        <Button variant="outline" onClick={() => window.open("https://creatortoolset.com/download", "_blank", "noopener")}>{LIBRARY_WORDS.downloadMacApp}</Button>
      } /></Card>
    ) : (
      <>
        <Card>
          <Row title={<label htmlFor="existing-media">Use existing folders</label>} status="Read footage here and in subfolders. Files stay where they are." control={
            <input id="existing-media" type="radio" checked={a.mode === "existing"} name="source" aria-label="Use existing folders" onChange={() => mode("existing")} />
          } />
          <Row title={<label htmlFor="new-library-folder">Create a Library folder</label>} status="Choose one folder for footage, projects and exports. Existing folders are reused." control={
            <input id="new-library-folder" type="radio" checked={a.mode === "scratch"} name="source" aria-label="Create a Library folder" onChange={() => mode("scratch")} />
          } />
        </Card>
        <Card>
          {a.mode === "scratch" ? <>
            <Row title="Library folder" status={<span className="[overflow-wrap:anywhere]">{a.base.path}</span>} control={choose("base")} />
            {paths(["footage", "projects", "library"])}
          </> : <>
            <Row title="Read footage from" status="Choose or drop folders. Project files and Final exports are left out of footage." control={choose("footage", "Add folder…")} />
            {paths(["footage"])}
          </>}
        </Card>
      </>
    );
    if (!review) return location;

    const uploads = [a.hosted.finals && "Final exports", a.hosted.proxies && "proxies", a.hosted.originals && (a.blurFaces ? "blurred copies" : "originals")].filter(Boolean);
    const effort = ANALYSIS_LEVELS.find((l) => l.value === a.effort)!.label;
    const saved = loaded.library.settings;
    const customized = !first && Object.entries(flagsOf(loaded.initial.effort)).some(([key, value]) =>
      saved[key as keyof typeof saved] !== undefined && saved[key as keyof typeof saved] !== value);
    const custom = customized && !a.applyPreset;
    return <>
      {mac && <Card>
        <Row title="Read footage from" status={
          <div className="[overflow-wrap:anywhere]">
            {sources.map((f) => <div key={f.path}>{f.path}</div>)}
            {retained.map((f) => <div key={f.path}>{f.path} · Stays connected</div>)}
            {destinations.length ? "Files stay on this Mac or its connected drives." : "No folders on this Mac."}
          </div>
        } control={<Button size="sm" variant="outline" onClick={() => setReview(false)}>Edit folders</Button>} />
        <Row title="Save new imports to" status={<span className="[overflow-wrap:anywhere]">{preferred ? `${preferred}/Imports` : "Choose a folder before copying."}</span>}
          control={(destinations.length > 1 || (!preferred && destinations.length > 0)) &&
            <select aria-label="Save new imports to" className={selectStyle} value={preferred} onChange={(e) => set({ preferred: e.target.value })}>
              {!preferred && <option value="">Choose a folder</option>}
              {destinations.map((r) => <option key={r.path} value={r.path}>{r.path}</option>)}
            </select>} />
        {paths(["projects", "library"])}
      </Card>}
      <Card>
        <Row title={remote ? serverName || "Server" : "This Mac"} status={remote ? <>
          <div>Catalog and previews. {uploads.length ? `Uploads ${uploads.join(", ")}.` : "Media uploads are off."}</div>
          {!a.hosted.originals && <div>Originals stay on your computer. Phone imports and files shared for download can still reach the server.</div>}
        </> : "The catalog, previews and files stay on this Mac and its drives."}>
          <details>
            <summary className="cursor-pointer text-sm">{remote ? "Uploads and proxies" : "Proxies"}</summary>
            <Row title="Generate proxies" status="Make smaller playback copies of new videos when needed." control={
              <Switch aria-label="Generate proxies" checked={a.proxy} onCheckedChange={(proxy) => set({ proxy, hosted: { ...a.hosted, proxies: proxy && a.hosted.proxies } })} />
            } />
            {a.proxy && <Row title="Proxy quality" control={
              <select className={selectStyle} aria-label="Proxy quality" value={a.proxyQuality} onChange={(e) => set({ proxyQuality: e.target.value as ProxyQuality })}>
                {PROXY_QUALITIES.map((q) => <option key={q.value} value={q.value}>{q.label}</option>)}
              </select>
            } />}
            {remote && <HostedSwitches value={a.hosted} onChange={(hosted) => set({ hosted })} proxies={a.proxy} blurFaces={a.blurFaces}
              onBlurFaces={faceBlur ? (blurFaces, hosted) => set({ blurFaces, hosted: { ...hosted, originals: false } }) : undefined} />}
          </details>
        </Row>
        <Row title={`Analysis · ${custom ? "Custom" : a.effort === "off" ? "Index only" : effort}`} status={
          custom ? <div>Your current analysis settings will stay in effect. Estimate unavailable.
            {saved.timeline && <div>Video breakdown can send a smaller video with sound to a provider.</div>}</div> :
          <SetupCost libraryId={library.id} level={a.effort} model={a.watchModel} workspace={workspace.id} />
        } control={<Button variant="outline" size="sm" onClick={() => set({ effort: a.effort === "off" ? "high" : "off", applyPreset: customized })}>
          {a.effort === "off" ? "Use High" : "Index only"}
        </Button>}>
          <details>
            <summary className="cursor-pointer text-sm">Analysis options</summary>
            <div className="mt-2 space-y-2">
              <EffortStops value={a.effort} onPick={(effort) => set({ effort, applyPreset: customized })} />
              {flagsOf(a.effort).timeline && <Row title="Video breakdown" control={
                <select className={selectStyle} aria-label="Video breakdown" value={a.watchModel} onChange={(e) => set({ watchModel: e.target.value as WatchModel })}>
                  {WATCH_MODELS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>
              } />}
            </div>
          </details>
        </Row>
        <Row title="Organization" status="Files stay where they are." control={
          <select aria-label="Organization" className={selectStyle} value={a.organize} onChange={(e) => set({ organize: e.target.value === "ai" ? "ai" : "own" })}>
            <option value="ai">Group by shoot</option>
            <option value="own">Organize myself</option>
          </select>
        } />
      </Card>
    </>;
  };

  const title = review ? "Review your library" : LIBRARY_WORDS.setupTitle;
  const lead = review ? "Check where new files go and what happens to them." : "Choose where this workspace keeps its footage.";
  const needsSource = mac && a?.mode === "existing" && !a.sources.length && (first || !!loaded?.initial.sources.length);
  const sheet = (
    <div className="flex h-full min-h-0 flex-col" onDragOver={hold} onDragEnter={hold} onDrop={drop}>
      <div className="space-y-2 px-5 pb-3 pt-5">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {review ? <ScanSearch className="size-4" /> : <FolderOpen className="size-4" />} Step {review ? 2 : 1} of 2
        </div>
        {inline ? <h1 className="text-xl font-semibold">{title}</h1> : <DialogTitle className="text-xl font-semibold">{title}</DialogTitle>}
        {inline ? <p className="text-sm text-muted-foreground">{lead}</p> : <DialogDescription>{lead}</DialogDescription>}
      </div>
      <div key={String(review)} className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
        {!allowed ? <p>Ask the workspace owner to set up the library in the Mac app.</p> :
          loaded && a ? <fieldset disabled={busy} className="min-w-0 space-y-4">{render(a, loaded)}</fieldset> :
          error ? <Button variant="outline" onClick={() => setLoading((v) => v + 1)}>Retry</Button> : <p>Checking folders…</p>}
      </div>
      {error && <p role="alert" className="max-h-32 overflow-y-auto whitespace-pre-line border-t px-5 pt-3 text-sm text-destructive [overflow-wrap:anywhere]">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3">
        <Button variant="ghost" disabled={busy} onClick={onClose}>Finish later</Button>
        <div className="flex gap-2">
          {review && <Button variant="outline" disabled={busy} onClick={() => { setError(""); setReview(false); }}>Back</Button>}
          {allowed && <Button disabled={busy || !loaded || needsSource} onClick={() => review ? save() : setReview(true)}>
            {!review ? "Continue" : busy ? "Saving…" : first ? (mac ? "Start indexing" : "Finish setup") : "Save changes"}
          </Button>}
        </div>
      </div>
    </div>
  );

  if (inline) return (
    <div className="flex min-w-0 flex-1 items-center justify-center px-3 py-4">
      <section aria-label={LIBRARY_WORDS.setupTitle} className="h-[min(46rem,calc(100dvh-6rem))] w-full max-w-xl overflow-hidden rounded-2xl border bg-background shadow-sm">{sheet}</section>
    </div>
  );
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent showCloseButton={!busy} className="flex h-[min(46rem,calc(100dvh-2rem))] w-[min(36rem,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none">
        {sheet}
      </DialogContent>
    </Dialog>
  );
}
