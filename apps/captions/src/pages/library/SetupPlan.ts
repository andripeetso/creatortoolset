import {
  flagsOf, hostedOf, hostedSettings, levelOf, organizeOf, proxyQualityOf, watchModelOf,
  type AnalysisLevel, type HostedMix, type LibrarySettings, type ProxyQuality, type WatchModel,
} from "@contracts/library";
import { FOLDER_LABELS, libraryBase, selectedImportFolder, type FolderPlan, type StorageView } from "@contracts/storage";
import type { PickedFolder } from "@/lib/thisMac";
import { layoutIn, type LibraryUse } from "./settings/LibraryFolder";

export type Mode = "scratch" | "existing";
export interface Answers {
  mode: Mode;
  base: PickedFolder;
  sources: PickedFolder[];
  projects: string;
  library: string;
  preferred: string;
  proxy: boolean;
  proxyQuality: ProxyQuality;
  effort: AnalysisLevel;
  applyPreset?: boolean;
  watchModel: WatchModel;
  organize: "ai" | "own";
  hosted: HostedMix;
  blurFaces: boolean;
}

export const parentOf = (path: string) => path.replace(/\/[^/]+\/?$/, "") || "/";
export const emptyFolders = (name: string) => ({
  base: { path: libraryBase(name) }, sources: [] as PickedFolder[], projects: "", library: "", preferred: "",
});

export function answersFor(s: LibrarySettings, view: StorageView, host: string, workspace: string | null, name: string): Answers {
  const local = view.folders.filter((f) => f.origin.host === host);
  const rows = local.filter((f) => f.role === "footage");
  const preferred = selectedImportFolder(view, host, view.importWorkspace ?? workspace ?? "", rows);
  return {
    mode: rows.length || s.setupAt ? "existing" : "scratch",
    base: { path: libraryBase(name) },
    sources: rows.map((f) => ({ path: f.origin.path })),
    projects: local.find((f) => f.role === "projects")?.origin.path ?? "",
    library: view.folders.find((f) => f.role === "library")?.origin.path ?? "",
    preferred: preferred?.origin.path ?? "",
    proxy: s.proxy,
    proxyQuality: proxyQualityOf(s.proxyQuality),
    effort: levelOf(s),
    watchModel: watchModelOf(s.timelineModel),
    organize: organizeOf(s.organize) ?? "ai",
    hosted: hostedOf(s),
    blurFaces: !!s.blurFaces,
  };
}

export interface ReviewFolder {
  role: LibraryUse;
  path: string;
  make: boolean;
  known: boolean;
}

/** The current first pick owns its siblings. Removing it also removes its suggestions. */
export function rowsOf(a: Answers): ReviewFolder[] {
  const first = a.sources[0];
  const scratch = a.mode === "scratch";
  const names = scratch ? a.base.children : first?.siblings;
  const nearby = layoutIn(scratch ? a.base.path : parentOf(first?.path ?? ""), names);
  return nearby.flatMap<ReviewFolder>(({ use, path, found }) => {
    if (use === "footage" && a.sources.length) return a.sources.map((f) => ({ role: use, path: f.path, make: false, known: true }));
    if (use !== "footage" && a[use]) return [{ role: use, path: a[use], make: false, known: true }];
    if (!scratch && !first) return [];
    return [{ role: use, path, make: !found, known: !!names }];
  });
}

export function folderChanges(a: Answers, initial: Answers, view: StorageView, host: string): FolderPlan | undefined {
  // Adding a source does not remove another source. Removing a registered source lives in Settings → Folders.
  const rows = rowsOf(a).filter((row) => row.role === "footage"
    ? !initial.sources.some((f) => f.path === row.path)
    : initial[row.role] !== row.path);
  const preferredPath = a.preferred || (a.mode === "scratch" || !initial.sources.length
    ? rowsOf(a).find((row) => row.role === "footage")?.path : undefined);
  const changed = preferredPath && preferredPath !== initial.preferred;
  if (!rows.length && !changed) return;
  return {
    host, expectedRevision: view.revision,
    rows: rows.map(({ role, path, make }) => ({ role, path, ...(make ? { make } : {}) })),
    ...(changed ? { preferredPath } : {}),
  };
}

/** Only submit keys changed by the person. Reopening a custom preset must not switch all of its flags on. */
export function settingsFor(a: Answers, initial: Answers, s: LibrarySettings, remote: boolean): Partial<LibrarySettings> {
  const first = !s.setupAt;
  const changedPaths = a.mode !== initial.mode || a.base.path !== initial.base.path || a.projects !== initial.projects || a.library !== initial.library;
  const uploads = hostedSettings(a.hosted, s.finalsUpload);
  return {
    ...(first || a.applyPreset || a.effort !== initial.effort ? flagsOf(a.effort) : {}),
    ...(first || a.watchModel !== initial.watchModel ? { timelineModel: a.watchModel } : {}),
    ...(first || a.organize !== initial.organize ? { organize: a.organize } : {}),
    ...(first || a.proxy !== initial.proxy ? { proxy: a.proxy } : {}),
    ...(first || a.proxyQuality !== initial.proxyQuality ? { proxyQuality: a.proxyQuality } : {}),
    ...(first || changedPaths ? { defaultFolders: !a.projects && !a.library && (a.mode === "existing" || !a.sources.length) } : {}),
    ...(remote && (first || uploads.upload !== s.upload || uploads.finalsUpload !== (s.finalsUpload ?? "all")) ? uploads : {}),
    ...(remote && initial.blurFaces !== a.blurFaces ? { blurFaces: a.blurFaces, upload: uploads.upload } : {}),
  };
}

export const creation = (rows: ReviewFolder[]) => {
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.make) continue;
    const base = parentOf(row.path);
    groups.set(base, [...(groups.get(base) ?? []), FOLDER_LABELS[row.role]]);
  }
  return groups;
};
