import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { EVERY_WORKSPACE, FOLDER_LABELS, type AddFolderBody, type FolderPlan, type StorageFolder, type StorageView } from "@contracts/storage";
import { LIBRARY_WORDS, levelOf, type LibrarySummary, type WatchStatus } from "@contracts/library";
import { aboutUsd } from "@/components/LibraryProcessing";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useCachedLoad } from "@/lib/local-cache";
import { useProviders } from "@/lib/providers";
import { getEstimate, getWatch, updateLibrary, useLibraryChanges } from "@/lib/library";
import { AddFolderDialog, FolderRow, ImportDestinations, STORAGE_API, call, removeStorageFolder } from "@/components/settings/StorageRows";
import { confirmDialog } from "@/lib/dialogs";
import { saveSetup } from "@/lib/library-setup";
import { canChange, useMe } from "@/lib/auth";
import { foldersChanged } from "@/lib/local-files";
import { thisMacDevice } from "@/lib/providers";
import { importMake, type PickedFolder } from "@/lib/thisMac";
import { LibraryFolderBox, layoutIn, libraryRootOf, missingIn } from "./LibraryFolder";
import { Card, ErrorRow, LoadingRow, Row, Status } from "@/components/settings/ui";

type Role = AddFolderBody["role"];
/** The rows in the order the page shows them: Source media, Project files, Final exports. */
const ROLES: readonly Role[] = ["footage", "projects", "library"];
const TIPS: Record<Role, string> = { footage: LIBRARY_WORDS.sourceMediaTip, projects: LIBRARY_WORDS.projectFilesTip, library: LIBRARY_WORDS.finalExportsTip };

/** The library parent sets the three defaults. Adding another source leaves the import destination alone.
 * A moved source is reconnected explicitly so its marker and existing clips stay together. */
export function OwnerFolders({ library, workspace, onChange, onError }: { library: LibrarySummary; workspace: string | null; onChange: (l: LibrarySummary) => void; onError: (e: string) => void }) {
  const me = useMe();
  const editable = !library.readOnly && (!me || canChange(me, "media"));
  const scope = useMemo(() => ({ active: true }), [workspace, library.id]);
  const [saving, setSaving] = useState(false);
  const retry = useRef<{ payload: string; id: string } | null>(null);
  const providers = useProviders();
  const store = useCachedLoad<StorageView>(STORAGE_API, () => call<StorageView>(STORAGE_API, "GET", undefined, workspace), { own: true, workspace: workspace ?? undefined });
  const [adding, setAdding] = useState<Role | null>(null);
  const [unrolled, setUnrolled] = useState<boolean | null>(null);
  useEffect(() => {
    setUnrolled(null);
    setAdding(null);
    setSaving(false);
    retry.current = null;
    scope.active = true;
    return () => { scope.active = false; };
  }, [scope]);
  // the folders this server reads, with how many files each still has to take in (a folder added indexes at once)
  const watch = useCachedLoad<WatchStatus>(`/api/library/${library.id}/watch`, () => getWatch(library.id));
  useLibraryChanges(() => {
    void watch.refresh().catch(() => {});
    void store.refresh().catch(() => {});
  });
  const defaults = library.settings.defaultFolders !== false;
  const refresh = () => {
    void store.refresh().catch(() => {});
    void providers.refresh().catch(() => {});
    void watch.refresh().catch(() => {});
  };
  const inWorkspace = (f: StorageFolder) => !workspace || f.workspace === EVERY_WORKSPACE || f.workspace === workspace || !!f.workspaces?.includes(workspace);
  const savePlan = async (folders: FolderPlan, defaultFolders?: boolean) => {
    if (!scope.active || !editable) return;
    const request = {
      workspace, expectedSettings: library.settings, folders,
      settings: defaultFolders === undefined ? {} : { defaultFolders },
    };
    const payload = JSON.stringify(request);
    if (retry.current?.payload !== payload) retry.current = { payload, id: crypto.randomUUID() };
    const updated = await saveSetup(library.id, { operationId: retry.current.id, ...request });
    if (!scope.active) return;
    retry.current = null;
    onChange(updated);
  };
  const moveTo = async (rawPicked: PickedFolder) => {
    if (!scope.active || saving || !editable) return;
    setSaving(true);
    const created: string[] = [];
    try {
      const picked = libraryRootOf(rawPicked);
      const host = thisMacDevice() ?? store.data?.here?.[0];
      if (!host) throw new Error(LIBRARY_WORDS.folderInMacApp);
      const rows = layoutIn(picked.path, picked.children).map(({ use, path }) => ({ role: use, path }));
      const paths = rows.map((row) => `${FOLDER_LABELS[row.role]} → ${row.path}`).join("\n");
      const approved = await confirmDialog({
        title: "Change library folder?",
        body: `${paths}\n\nNew imports go into ${rows[0]!.path}/Imports. Existing source folders stay connected. No files move.`,
        ok: "Change folder",
      });
      if (!approved || !scope.active) return;
      if (picked.children) {
        const made = await importMake(picked.path, missingIn(picked.children));
        if (!scope.active) return;
        created.push(...made.made);
        if (made.failed.length) throw new Error(made.failed.map((x) => `${x.name} — ${x.error}`).join(". "));
      }
      await savePlan({ host, rows, preferredPath: rows[0]!.path, expectedRevision: store.data?.revision }, true);
      if (!scope.active) return;
      foldersChanged();
      refresh();
    } catch (e) {
      if (!scope.active) return;
      const reason = e instanceof Error ? e.message : String(e);
      onError(created.length ? `${reason}. Folders created on disk — ${created.join(", ")}. Try again.` : reason);
      refresh();
    } finally {
      if (scope.active) setSaving(false);
    }
  };
  if (!store.data) return <Card>{store.error ? <ErrorRow title="Could not load folders" retry={refresh} /> : <LoadingRow />}</Card>;

  const devices = providers.data?.devices ?? [];
  const folders = store.data.folders.filter(inWorkspace);
  const sources = folders.filter((f) => f.role === "footage");
  // a Project files or Final exports folder inside a Source media folder on the same computer is not footage
  const inside = (f: StorageFolder) => sources.some((s) => s.origin.host === f.origin.host && f.origin.path.startsWith(`${s.origin.path.replace(/\/$/, "")}/`));
  // the folder the three are in, when Project files, Final exports, and at least one Source media share one parent on one host
  const parent = (f?: StorageFolder) => f?.origin.path.replace(/\/[^/]*\/?$/, "");
  const exportsFolder = folders.find((f) => f.role === "library");
  const projects = exportsFolder && folders.find((f) => f.role === "projects" && f.origin.host === exportsFolder.origin.host);
  const shared = projects && exportsFolder && parent(projects) === parent(exportsFolder) ? parent(projects) : undefined;
  const base = shared && exportsFolder && sources.some((f) => f.origin.host === exportsFolder.origin.host && parent(f) === shared) ? shared : undefined;
  // Auto-unroll when any folder needs attention so Reconnect and Remove are immediately visible.
  const hasProblem = folders.some((f) => !!f.error || (!!f.folderState && f.folderState !== "ok"));
  const open = unrolled ?? hasProblem;

  // the folders still being indexed, under the box in both its states
  const indexing = sources.flatMap((f) => {
    const w = watch.data?.folders.find((x) => x.path === f.origin.path && x.adding > 0);
    return w ? [{ f, count: w.adding }] : [];
  });
  // each folder is picked by itself (11-20, Andri): not set: Set…; Source media: Add folder… for one more; Project files and
  // Final exports: Change… (the one picked takes the old one's place)
  const buttonFor = (role: Role) =>
    !folders.some((f) => f.role === role) ? LIBRARY_WORDS.setFolder : role === "footage" ? LIBRARY_WORDS.addFolder : LIBRARY_WORDS.changeFolder;
  const nameOf = (f: StorageFolder) => (base && parent(f) === base ? f.name : f.origin.path);

  return (
    <Card>
      <LibraryFolderBox
        path={base}
        onPick={editable && !saving ? (p) => void moveTo(p) : undefined}
        head={saving ? "Saving folders…" : base ? LIBRARY_WORDS.foldersInIt : LIBRARY_WORDS.foldersInUse}
        lines={ROLES.map((role) => {
          const mine = folders.filter((f) => f.role === role);
          return { use: role as "footage" | "projects" | "library", folder: mine.length ? mine.map(nameOf).join(", ") : LIBRARY_WORDS.notSet };
        })}
        open={open}
        onToggle={() => setUnrolled(!open)}
        below={indexing.map(({ f, count }) => (
          <IndexingLine
            key={f.id}
            libraryId={library.id}
            path={f.origin.path}
            count={count}
            off={levelOf(library.settings) === "off"}
            onCancel={() => void removeStorageFolder(f.id, workspace).then(() => { foldersChanged(); refresh(); }, (e: unknown) => onError(e instanceof Error ? e.message : String(e)))}
          />
        ))}
      >
        {ROLES.map((role) => {
          const mine = folders.filter((f) => f.role === role);
          const none = mine.length === 0;
          const nested = mine.some(inside);
          return (
            <Fragment key={role}>
              <Row
                title={FOLDER_LABELS[role]}
                tip={TIPS[role]}
                status={
                  none ? (
                    <Status tone="attention">{LIBRARY_WORDS.notSet}</Status>
                  ) : nested ? (
                    <Status>{LIBRARY_WORDS.insideSourceMedia}</Status>
                  ) : undefined
                }
                control={
                  <Button size="sm" variant="outline" disabled={saving || !editable} onClick={() => setAdding(role)}>
                    {buttonFor(role)}
                  </Button>
                }
              />
              {mine.map((f) => (
                // Source media stays changeable (the folders added); the default Project files and Final exports rows are fixed while all three are the Library folder's
                <FolderRow key={f.id} folder={f} workspace={workspace} devices={devices} onChanged={refresh} locked={defaults && role !== "footage"} />
              ))}
            </Fragment>
          );
        })}
      </LibraryFolderBox>
      <ImportDestinations storage={store.data} devices={devices} workspace={workspace} savePlan={savePlan} onChanged={refresh} />
      <Row
        title={LIBRARY_WORDS.copyImports.label}
        tip={LIBRARY_WORDS.copyImports.tip}
        control={
          <Switch
            aria-label={LIBRARY_WORDS.copyImports.label}
            checked={!!library.settings.copyImports}
            onCheckedChange={(copyImports) =>
              void updateLibrary(library.id, { settings: { copyImports } })
                .then(onChange)
                .catch((e: unknown) => onError(e instanceof Error ? e.message : String(e)))
            }
          />
        }
      />
      {adding && (
        <AddFolderDialog
          open
          onOpenChange={(o) => !o && setAdding(null)}
          role={adding}
          devices={devices}
          serverDisks={store.data.serverDisks}
          here={store.data.here}
          workspace={workspace}
          onChanged={refresh}
          revision={store.data.revision}
          savePlan={(plan) => savePlan(plan, adding === "footage" ? undefined : false)}
        />
      )}
    </Card>
  );
}

/**
 * A folder still being indexed (11-19: a folder is added at once, nothing asks first): "Indexing 312 clips · about $40 ·
 * Cancel". The cost is the total of what is left, at this library's settings (api/library/estimate.ts), none at Effort
 * Off. Cancel takes the folder off the list, which stops its indexing; the clips already in stay.
 */
function IndexingLine({ libraryId, path, count, off, onCancel }: { libraryId: string; path: string; count: number; off: boolean; onCancel: () => void }) {
  const [usd, setUsd] = useState<number | null>(null);
  useEffect(() => {
    if (off) return setUsd(null);
    let live = true;
    // the folder's bytes, for its share still to go (what the estimate's time and money are counted from)
    void fetch(`/api/library/${libraryId}/watch/size?path=${encodeURIComponent(path)}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ files: number; bytes: number }>) : null))
      .catch(() => null)
      .then((size) => getEstimate(libraryId, { clips: count, bytes: size?.files ? (size.bytes * count) / size.files : 0 }))
      .then((e) => live && setUsd(e.steps.reduce((n, x) => n + x.usd, 0)), () => {});
    return () => {
      live = false;
    };
  }, [libraryId, path, count, off]);
  return (
    <p className="flex items-center gap-1.5 px-8 pb-2 text-xs text-muted-foreground sm:px-10">
      <span>{`Indexing ${count.toLocaleString()} ${count === 1 ? "clip" : "clips"}${!off && usd ? ` · ${aboutUsd(usd)}` : ""}`}</span>
      <span aria-hidden>·</span>
      <button type="button" className="underline-offset-4 hover:underline" onClick={onCancel}>
        Cancel
      </button>
    </p>
  );
}
