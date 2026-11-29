import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { toast } from "sonner";
import { ChevronRight, Download, Eye, MoreHorizontal } from "lucide-react";
import type { Draft, Edit, Renders } from "@contracts/editor";
import type { AssetCard, LibrarySummary } from "@contracts/library";
import { AppBar } from "@/components/AppBar";
import { NleEditor, type NleControl, type NleFile } from "@/components/nle/NleEditor";
import { PickFiles } from "@/components/nle/NleMediaPool";
import { Picture } from "@/components/Picture";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { canChange, useMe } from "@/lib/auth";
import { promptDialog } from "@/lib/dialogs";
import { editorSource, useHere } from "@/lib/here";
import { macPlaces } from "@/lib/thisMac";
import { duplicateVersion, editProxies, ensureEditProxies, exportUrl, getDraft, getEdit, markVersion, saveTimeline } from "@/lib/editor";
import { onImported } from "@/lib/import-queue";
import { listAssets, useLibraryChanges } from "@/lib/library";
import { useCachedLoad } from "@/lib/local-cache";
import { toNle } from "@/lib/nle/draft";
import type { NleTimeline } from "@/lib/nle/model";
import { usePageNote } from "@/lib/page-context";
import { undoable } from "@/lib/undo";
import { describeChanges } from "@contracts/edit-summary";
import { ChatFoot, RoundBar } from "./DraftChatBars";
import { versionTitle } from "./ProjectView";
import { TakePicker } from "./TakePicker";
import { dropOf, useDraftFiles } from "./DraftFiles";
import { fileLine } from "@/pages/library/ClipCards";

/**
 * One version on the timeline (/editor/:id/:draft), in the editor (components/nle): it plays the clips from the Media
 * Library as they are edited, and Save (⌘S) keeps the whole timeline as this version with no AI (PUT …/timeline): it
 * stays the same version, its new render is filed in Review as that video's next version. Clips come from the media
 * bin in the Media Pool. What this server's renders don't draw is greyed (the draft's `renders`). While nothing is
 * unsaved the Viewer can show the render itself (Rendered): a planned edit opens on it, so its texts and effects show.
 */

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const BIN_MIME = "application/x-ct-bin-clip";

/** A server from before the editor came here says nothing of its renders: version 1, none of the editor's own fields. */
const OLD_SERVER: Renders = { edj_version: 1, tracks: {} };
/** What the bin's drag carries: the clip's version id. */
type BinClip = { versionId: string };

export function NleDraftPage({ id, name }: { id: string; name: string }) {
  const editable = canChange(useMe(), "editor");
  const navigate = useNavigate();
  const edit = useCachedLoad<Edit>(`/api/editor/${id}`, () => getEdit(id));
  const e = edit.data;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const control = useRef<NleControl | null>(null);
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
  // the edit's Media Library and files from the computer (./DraftFiles.ts); its libraries are what the Mac app checks here
  const files = useDraftFiles({ id, name, workspace, enabled: hasEdit, editable, control });
  const libraryIds = useMemo(() => (macPlaces() && files.libraries ? files.libraries.map((l) => l.id) : null), [files.libraries]);
  const [here] = useHere(libraryIds, versions);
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
    void ask.catch(() => null).then((r) => {
      if (scopeRef.current !== scope) return;
      const fresh = versions.filter((v) => seqRef.current[v] === seq[v]);
      if (!fresh.length) return;
      const was = proxiesRef.current;
      const now = { ...was };
      // no answer: as it was, and a clip never answered for is no longer taken for one whose proxy is on its way
      for (const v of fresh) now[v] = !r ? (was[v] ?? "none") : r.failed?.includes(v) ? "failed" : !r.pending.includes(v) ? (r.proxied?.includes(v) ? "proxied" : "none") : r.light?.includes(v) ? "light" : "making";
      proxiesRef.current = now;
      setProxies(now);
      const done = fresh.filter((v) => (was[v] === "making" || was[v] === "light") && (now[v] === "none" || now[v] === "proxied"));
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

  useEffect(() => {
    let gone = false;
    setDraft(null);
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
  }, [id, name]);

  useEffect(() => {
    if (!draft) return;
    const versions = [...new Set(Object.entries(draft.timeline.sources).flatMap(([k, s]) => (s.file ? [] : [String(s.versionId ?? k)])))];
    seenSources.current = new Set(versions);
    setVersions(versions);
    ensureProxies(versions);
  }, [draft, ensureProxies]);

  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;
  useLibraryChanges(() => {
    if (waitingRef.current.length) ensureProxies(waitingRef.current, { check: true });
  });

  const initial = useMemo(() => (draft ? toNle(draft.timeline) : null), [draft]);
  const making = e?.jobs.find((j) => j.variant === name && (j.state === "queued" || j.state === "running"));
  // read again when a step of this version ends (its render filed)
  const doneKey = e ? e.jobs.filter((j) => j.variant === name && j.state === "done").length : 0;
  useEffect(() => {
    if (!doneKey) return;
    let gone = false;
    getDraft(id, name).then((d) => !gone && setFiled(d.filed ?? null), () => {});
    return () => void (gone = true);
  }, [id, name, doneKey]);

  // a library clip plays from the server (its proxy, or the original), or from this computer where the Mac app has its
  // file (lib/here.ts editorSource); a card made in the edit's own folder doesn't play here
  const urlOf = useCallback((src: string, tl: NleTimeline): NleFile | null => {
    const s = tl.sources[src];
    if (!s || s.file) return null;
    const ver = String(s.versionId ?? src);
    const rev = retryRev[ver];
    // until the server answers, a clip that won't play may be one whose proxy is on its way: drawn as that, never a
    // flash of Media Offline
    const st = proxies[ver];
    const wait = st === undefined || st === "making";
    const url = editorSource(here?.[ver], wait || st === "proxied" || st === "failed", `/api/library/media/${encodeURIComponent(ver)}/play${rev ? `?r=${rev}` : ""}`);
    return wait ? { url, preparing: true } : { url };
  }, [proxies, retryRev, here]);
  const save = async (tl: NleTimeline) => {
    setSaving(true);
    setRefused(null);
    try {
      edit.set(await saveTimeline(id, name, tl));
      setFiled(null); // its render is of the timeline before
      toast.success(e?.previews[name] ? "Saved: its render goes to Review as the next version" : "Saved: rendering it");
    } catch (x) {
      setRefused(message(x));
      throw x;
    } finally {
      setSaving(false);
    }
  };

  const title = e ? versionTitle(e, name) : name;
  // the chat knows which version is open here and what the person changed by hand and has not saved yet
  const [unsaved, setUnsaved] = useState("");
  const said = `Editor timeline: ${e?.name ?? id} (edit id ${id}), ${title}. ${unsaved ? `Unsaved edits by hand: ${unsaved}` : "No unsaved edits"}`;
  useEffect(() => usePageNote.setState({ note: said }), [said]);
  useEffect(() => () => usePageNote.setState({ note: null }), []);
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

  return (
    <div className="flex h-dvh flex-col">
      {/* the edit's name is the way to its page (its versions, Review, downloads); Editor goes to the list */}
      <AppBar tool="Editor" trail={e ? <><Link to={`/editor/${id}`} className="min-w-0 truncate text-zinc-500 hover:text-foreground">{e.name}</Link><ChevronRight className="mx-1.5 h-4 w-4 shrink-0 text-zinc-500" /><span className="truncate">{title}</span></> : title}>
        <a href={exportUrl(id, name, "otio")} download className="hidden items-center gap-1 rounded-md px-2 py-1.5 text-xs text-zinc-500 hover:bg-zinc-500/10 hover:text-foreground sm:inline-flex">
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
        {files.dialog}
        {initial && draft ? (
          <NleEditor initial={initial} resetKey={`${id}/${name}`} urlOf={urlOf} onSave={save} control={control}
            bar={e ? <RoundBar e={e} name={name} /> : <span className="truncate text-[13px] font-medium text-zinc-200">{title}</span>}
            side={e?.lines.length ? (s) => <TakePicker key={name} s={s} e={e} name={name} title={title} /> : undefined}
            foot={e && editable ? (f) => <ChatFoot f={f} e={e} name={name} unsaved={unsaved} filed={filed} busy={saving || !!making} /> : undefined}
            onChange={(now, was) => {
              setUnsaved(now === was ? "" : describeChanges(was, now));
              if (now === was) return;
              const added = [...new Set(Object.entries(now.sources).flatMap(([k, s]) => {
                if (s.file) return [];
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
              : null
            } />
        ) : (
          <p className="px-3 py-2 text-xs text-red-400">{loadError || edit.error}</p>
        )}
      </div>
    </div>
  );
}

/** The Media Library's clips, searched: drag one onto a track, or click one to put it at the playhead (a video on V1, a
 *  sound on the first free sound track). `library`: the edit's, whatever workspace the window is in. A clip not ready yet
 *  is listed with its state and can't be laid until it is. */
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
  const query = { q: q.trim() || undefined, kind: ["video", "audio"] as ("video" | "audio")[] };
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
