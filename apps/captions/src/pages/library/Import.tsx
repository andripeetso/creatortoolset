import { useEffect, useState } from "react";
import { uploadSent, type LibrarySummary } from "@contracts/library";
import { folderName } from "@/components/LibraryProcessing";
import { EVERY_WORKSPACE, finalsDirName, IMPORTS_DIR, importDestination, importTarget, leftOutBy, notFootage, selectedImportFolder, underFolder, type AddFolderBody, type StorageFolder, type StorageView } from "@contracts/storage";
import { PLACES_MAX } from "@contracts/places";
import { Button } from "@/components/ui/button";
import { useAuth, type ServerKind } from "@/lib/auth";
import { checkUpload, getWatch, listLibraries, reportPlaces, versionPlaces } from "@/lib/library";
import { allGranted, folderGrant, foldersChanged, listMediaFolders, macReadFolders, readWhereTheyAre, unchooseCopyFolder } from "@/lib/local-files";
import { addFromMac, indexOnMac, quickPrint, type MacFile } from "@/lib/onMac";
import { thisMacDevice, useProviders } from "@/lib/providers";
import { chooseCopyFolderOnMac, copiedPath, importCopy, importPrint, importScan, macImports, macMediaUrl, pairThisMac, pathOnMac, pathsOnMac, thisMacBridge } from "@/lib/thisMac";
import { onTopic } from "@/lib/sync";
import { WORDS } from "@/lib/wording";

/** The user cancelled choosing a Media folder to copy imported files into. */
export class ImportCancelledError extends Error {
  constructor() {
    super("Cancelled");
    this.name = "ImportCancelledError";
  }
}

const CAMERA_CARD_PATH = /^\/Volumes\/[^/]+\/(?:DCIM|MP_ROOT|XDROOT|PRIVATE\/(?:AVCHD|M4ROOT|CLIP))(?:\/|$)/i;
/** Whether a path lives on a mounted volume under a standard camera card layout (SD/CFexpress card). */
export const isCameraCardPath = (path: string): boolean => CAMERA_CARD_PATH.test(path);

/** Camera cards are always copied (never reused from a previous read grant), as are files outside every read folder. */
const needsCopy = (at: string, inPlace: string[]): boolean => isCameraCardPath(at) || !inPlace.some((r) => underFolder(at, r));

/** Earlier Mac apps (<= 0.84.0) only guarantee writes under `<media>/Imports/`; native mirroring requires `macLibraryCopy`. */
const canMirrorLibraryFolder = (workspace?: string): boolean =>
  !!workspace && typeof document !== "undefined" && document.documentElement.dataset.macLibraryCopy === "1";

function excludedDestination(root: string, targets: string[], location: CopyLocation): string | null {
  const media = (location.localFolders ?? []).filter((f) => f.role === "footage");
  const prefix = `${root.normalize("NFC").replace(/\/+$/, "")}/`;
  for (const to of targets) {
    const nfc = to.normalize("NFC");
    const rel = nfc.startsWith(prefix) ? nfc.slice(prefix.length) : "";
    if (leftOutBy(media, to, location.host) || (rel && notFootage(rel))) {
      return "Destination folder is excluded by your Source media settings. Rename the folder or update Folders left out in Settings → Folders.";
    }
  }
  return null;
}

/**
 * How files come into the Media Library: the one import rule (contracts/storage.ts importTarget). A file this computer
 * already reads (a Media folder here, or a folder on this Mac's reading list: readFoldersHere) is indexed where it is;
 * for files from outside, a loose file or a dropped folder's, one choice in the add sheet (keepWhereTheyAre): use them where they are
 * (their folder goes on the reading list), or copy them once into the open folder under Source media (copyInto), then
 * index them in place from there. Owner, 2026-11-23: "No copies of files a computer already has."
 */

/** A self-hosted Server also reports watch.allowed for its admin, so only kind "mac" means the server is on this Mac. */
export const isServerHere = (kind: ServerKind, watch?: { allowed?: boolean } | null): boolean => kind === "mac" && !!watch?.allowed;

/**
 * Where files are added from: the Mac app with the server elsewhere ("mac": read on this Mac, nothing uploads unless
 * the upload setting says so), the server on this computer ("here": its files are read where they are or copied
 * there), or a browser with the server elsewhere ("browser": files upload).
 */
export type AddFrom = "mac" | "here" | "browser";
export const addFrom = (serverHere: boolean | undefined): AddFrom => (!thisMacBridge() ? "browser" : serverHere ? "here" : "mac");

/** Copying loose files needs the Mac app's import asks; a folder on the server's own computer is copied by the server. */
export const copyAvailable = (from: AddFrom, serverCopies = false) => (from === "here" && serverCopies) || (from !== "browser" && macImports());

/** Where a copy of a dropped file goes: under `dir` (importTarget), with its folder's name (webkitRelativePath) or its own. */
export const copyInto = (dir: string, file: { name: string; webkitRelativePath?: string }): string => `${dir.replace(/\/+$/, "")}/${file.webkitRelativePath || file.name}`;

/** The Source media folders on this computer: the workspace's own first, then one every workspace uses (as a save on a
 *  computer picks, api/library/routes.ts saveOnComputer), each in the order the folder list has them. */
export async function sourceRowsHere(workspace?: string): Promise<string[]> {
  return (await sourceFoldersHere(workspace)).map((f) => f.origin.path);
}

/** Source media and allowed folders are read in place. A drop or a pick alone doesn't put a folder on that list. */
export async function readFoldersHere(workspace?: string, copyImports = false, host = thisMacDevice()) {
  const [{ here, view }, mac] = await Promise.all([localSources(workspace, host), copyImports ? Promise.resolve(null) : macReadFolders()]);
  // A scan is a snapshot. Keep the saved destination for both individual files and batches.
  // The Mac checks this exact folder at copy time, including waking a sleeping share.
  const scope = view?.importWorkspace ?? workspace;
  const selected = host && view ? selectedImportFolder(view, host, scope, here) : undefined;
  const location: CopyLocation = {
    host, workspace: scope || undefined, revision: view?.revision,
    rows: selected ? [selected.origin.path] : [],
    localFolders: view?.folders?.filter((f) => f.origin.host === host),
  };
  return { location, inPlace: [...here.map((f) => f.origin.path), ...(mac?.reads ?? [])], readGiven: !!mac?.readGiven };
}

/** The first import can arrive before the window has the Mac id. Resolve it before looking up settings. */
async function foldersForImport(workspace?: string, copyImports = false) {
  const host = thisMacDevice() ?? (await pairThisMac())?.device ?? thisMacDevice();
  // An unanswered lookup is not an empty folder list. A picker can't register a folder without the Mac id either.
  if (!host && macImports() && thisMacBridge()) throw new Error("Could not read Source media folders. Try again.");
  return readFoldersHere(workspace, copyImports, host);
}

/**
 * Files from outside every folder this Mac reads, as the add sheet answered (owner, 2026-11-24: one sheet with the
 * processing): Use where they are puts the folder each came in by on the reading list (readWhereTheyAre) and leaves
 * the ones now read in place; Copy to Media Library leaves them all to be copied. The files still to copy. An app
 * without the reading list: all copied.
 */
export async function keepWhereTheyAre(want: string[], readGiven: boolean, copy: boolean): Promise<string[]> {
  if (!want.length || !readGiven || copy) return want;
  const reads = (await readWhereTheyAre(want)) ?? [];
  return want.filter((at) => !reads.some((r) => underFolder(at, r)));
}

/**
 * The chat's question for files dropped in it from outside every folder this Mac reads (askWhereTheyAre, with no Copy to
 * do now: a file the chat later puts in the Media Library is uploaded and copied in as before). Asked only by a Mac app
 * that takes the reading list ask; `ask` draws the two buttons and resolves to the choice, or null when dismissed.
 */
export async function chatWhereTheyAre(paths: string[], ask: () => Promise<"ok" | "other" | null>): Promise<void> {
  if (!paths.length || !macImports()) return;
  const { inPlace, readGiven } = await readFoldersHere();
  const outside = paths.filter((at) => !inPlace.some((r) => underFolder(at, r)));
  if (!outside.length || !readGiven) return;
  // a server on this computer reads a chat's footage where it is already (media_import_folder): nothing to ask
  if (useAuth.getState().kind === "mac") {
    const lib = (await listLibraries().catch(() => []))[0];
    if (lib && (await getWatch(lib.id).catch(() => null))?.allowed) return;
  }
  if ((await ask()) === "ok") await readWhereTheyAre(outside);
}

export type ChatAddResult = { assetId: string } | { fallback: true } | { error: string };

/**
 * A chat's send to the Media Library of a file dropped on this Mac, on a server that hosts the library: added from where
 * this Mac reads it, as the Media Library page adds a file (addFromMac: the server gets a proxy or the file only as the
 * library's Upload setting says, sent by this Mac). A file outside every read folder (Downloads, a camera card) is
 * copied once into the first Media folder's Imports/ by the import rule (importPlace) and read there.
 * Returns { assetId } on success, { fallback: true } when Mac-side indexing isn't applicable (older Mac app, team
 * member's read-only library), or { error } when Mac-side copy/add failed (never silently raw-uploading from chat).
 */
export async function chatAddInPlace(file: File | MacFile, at: string, workspace?: string): Promise<ChatAddResult> {
  if (!macImports()) return { fallback: true };
  const lib = (await listLibraries(workspace).catch(() => []))[0];
  const sent = lib && uploadSent(lib.settings);
  if (!lib || lib.readOnly || !sent) return { fallback: true };
  // undefined: a file the library has already, found by its print (the add answers with that clip)
  let where: string | undefined;
  try {
    where = await importPlace(lib.id, file, undefined, at, workspace, !!lib.settings.copyImports);
  } catch (e) {
    return { error: e instanceof ImportCancelledError ? "Cancelled" : e instanceof Error ? e.message : "Could not copy the file" };
  }
  const target = where ?? at;
  const item = !(file instanceof File) && where && where !== at ? { ...file, url: macMediaUrl(where, workspace) } : file;
  // a file dropped in a chat is kept as filmed (api/assistant-files.ts useFile); the server decides who may
  try {
    const r = await addFromMac(lib.id, item, target, undefined, sent, !!lib.settings.blurFaces, true, workspace);
    const assetId = r?.assetId ?? r?.duplicateOf;
    return assetId ? { assetId } : { error: "Could not add the file to the Media Library" };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Could not add the file" };
  }
}

/** A recording's Save As panel can only suggest a folder currently reported as available. */
export async function importSourceHere(workspace?: string): Promise<string | undefined> {
  const { host, view, here } = await localSources(workspace);
  return host && view ? importDestination(view, host, view.importWorkspace ?? workspace, here)?.origin.path : undefined;
}

async function sourceFoldersHere(workspace?: string): Promise<StorageFolder[]> {
  return (await localSources(workspace)).here;
}

async function localSources(workspace?: string, me = thisMacDevice()) {
  const r = me ? await fetch("/api/devices/storage", workspace ? { headers: { "X-CT-Workspace": workspace } } : undefined).catch(() => null) : null;
  const view = r?.ok ? ((await r.json()) as StorageView) : null;
  const here = (view?.folders ?? []).filter((f) => f.role === "footage" && f.origin.host === me);
  if (me && !view) throw new Error("Could not read Source media folders. Try again.");
  here.sort((a, b) => Number(a.workspace === EVERY_WORKSPACE) - Number(b.workspace === EVERY_WORKSPACE));
  return { here, view, host: me };
}

export const SAME_FOLDER_ERROR = "Choose a different folder: that folder holds the files being imported.";

/** A copy destination chosen in the Mac folder panel, plus whether the Mac app already held a read grant for it. */
export type PickedCopyFolder = { path: string; existed: boolean };

/** Undoes a picked copy folder: removes read+write grants if newly granted, or only the write grant if already granted. */
export function releaseCopyFolder(picked: PickedCopyFolder): void {
  if (picked.existed) unchooseCopyFolder(picked.path);
  else void macReadFolders(picked.path).catch(() => undefined);
}

/**
 * Opens the Mac copy-folder picker and rejects a folder that holds any of `sourcePaths`, rolling back only the grants
 * added by this pick (never wiping pre-existing Folder access or drop grants).
 */
export async function pickCopyFolder(sourcePaths?: string[], folders: StorageFolder[] = []): Promise<PickedCopyFolder | { error: string } | null | undefined> {
  const before = new Set((await macReadFolders().catch(() => null))?.folders ?? []);
  const path = await chooseCopyFolderOnMac();
  if (!path) return path === undefined ? undefined : null;
  const picked: PickedCopyFolder = { path, existed: before.has(path) };
  if (sourcePaths?.some((p) => underFolder(p, path))) {
    releaseCopyFolder(picked);
    return { error: SAME_FOLDER_ERROR };
  }
  const reserved = folders.find((f) => f.role !== "footage" && underFolder(path, f.origin.path));
  if (reserved) {
    releaseCopyFolder(picked);
    const use = reserved.role === "projects" ? "Project files" : "Final exports";
    return { error: `Choose a Source media folder outside ${reserved.origin.path} (${use}).` };
  }
  return picked;
}

export type CopyLocation = { rows: string[]; host?: string; workspace?: string; revision?: string; localFolders?: StorageFolder[] };

/**
 * Where a copy goes: under the preferred Source media folder here, or, with none, a folder chosen now in the Mac app's open panel
 * and added as this Mac's Media folder (owner, 2026-12-01: no red line pointing at Settings mid-import). Rejects picking
 * a folder that holds the source files and rolls back only grants newly added by the
 * pick if registering fails. null: the panel was cancelled; undefined: nothing to choose with (a browser, no computer id).
 */
async function copyRoot(
  { rows, workspace, host, revision, localFolders }: CopyLocation,
  sourcePaths: string[],
  chosenFolder?: string | PickedCopyFolder,
): Promise<string | null | undefined> {
  if (rows[0]) return rows[0];
  if (!host) {
    if (chosenFolder && typeof chosenFolder !== "string") releaseCopyFolder(chosenFolder);
    return undefined;
  }
  let picked: PickedCopyFolder;
  if (chosenFolder) {
    picked = typeof chosenFolder === "string" ? { path: chosenFolder, existed: false } : chosenFolder;
    if (typeof chosenFolder === "string" && sourcePaths.some((p) => underFolder(p, picked.path))) {
      releaseCopyFolder(picked);
      throw new Error(SAME_FOLDER_ERROR);
    }
  } else {
    const res = await pickCopyFolder(sourcePaths, localFolders);
    if (!res) return res;
    if ("error" in res) throw new Error(res.error);
    picked = res;
  }
  const body: AddFolderBody = { role: "footage", host, path: picked.path };
  let r: Response;
  try {
    // Also replace a removed preference. Registering a folder alone would leave that selection missing.
    r = await fetch(revision ? "/api/devices/storage/plan" : "/api/devices/storage/folders", {
      method: "POST",
      headers: { "content-type": "application/json", ...(workspace ? { "X-CT-Workspace": workspace } : {}) },
      body: JSON.stringify(revision ? { host, expectedRevision: revision, preferredPath: picked.path, rows: [{ role: "footage", path: picked.path }] } : body),
    });
  } catch (e) {
    releaseCopyFolder(picked);
    throw e;
  }
  if (!r.ok) {
    releaseCopyFolder(picked);
    throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? "Could not add the folder");
  }
  foldersChanged();
  return picked.path;
}
const NO_MEDIA_FOLDER = "Add a Media folder in Settings → Folders";

/**
 * Where one file added from this Mac is read from, by the import rule (an edit's footage, EditorPage): its own place when
 * this Mac reads it already (readFoldersHere), else a copy made once in the first Media folder's Imports/<name>/. Undefined: no copy
 * to read (a browser, an older Mac app, or a file the library has already, which is never copied again). Throws ImportCancelledError
 * when the folder panel is cancelled, or an Error when there is no Media folder to go to or the copy fails.
 */
export async function importPlace(libraryId: string, file: File | MacFile, name?: string, knownAt?: string, workspace?: string, copyImports = false): Promise<string | undefined> {
  const at = knownAt ?? (file instanceof File && macImports() ? await pathOnMac(file) : undefined);
  if (!at) return undefined;
  const { location, inPlace } = await foldersForImport(workspace, copyImports);
  if (!needsCopy(at, inPlace)) return at;
  const quick = file instanceof File ? await quickPrint(file) : file.quick;
  if ((await checkUpload(libraryId, file.size, `mac:${quick}`, undefined, location.workspace).catch(() => null))?.duplicateOf) return undefined;
  const root = await copyRoot(location, [at]);
  if (root === null) throw new ImportCancelledError();
  if (!root) throw new Error(NO_MEDIA_FOLDER);
  const dir = importTarget([root], name)!;
  const to = copyInto(dir, file);
  const excluded = excludedDestination(root, [to], location);
  if (excluded) throw new Error(excluded);
  const r = await importCopy(`copy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, [{ from: at, to }], location.workspace);
  return copiedPath(r);
}

/**
 * A dropped folder that holds a Media folder of this computer that isn't this workspace's own: the line refusing the
 * drop (the same as the AI Editor's, apps/editor worker.py import_outside), else null. Its files would be another
 * library's footage copied into this one. shortcut: by path, not real path (the page can't resolve links); the Mac app checks real paths on each copy.
 */
export async function holdsMediaFolder(folders: string[]): Promise<string | null> {
  const me = thisMacDevice();
  // no device id: nothing says which folders are on this Mac (the Mac app checks each copy itself)
  if (!folders.length || !me) return null;
  const r = await fetch("/api/devices/storage?all=1").catch(() => null);
  const view = r?.ok ? ((await r.json()) as StorageView) : null;
  const own = new Set(await sourceRowsHere());
  // another workspace's Media folder in it: its files would be that library's footage
  const media = (view?.folders ?? []).filter((f) => f.role === "footage" && f.origin.host === me && !own.has(f.origin.path)).map((f) => f.origin.path);
  for (const p of folders) {
    const inside = media.find((m) => underFolder(m, p));
    if (inside) return `${p} holds the Media folder ${inside}: drop the folder with the footage itself`;
  }
  return null;
}

/** Runs `fn` on each item, `n` at a time. */
async function each<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]!);
  }));
}

type Known = { versionId: string; path: string; quick: string };

/**
 * Files the library has, found by Look for new files at a path this computer doesn't read them from: each becomes this
 * computer's way to its clip (api/library/places.ts confirmPlaces; a file moved on its share moves for everybody). One
 * this computer reads at a path seen in the same look is a second copy, and stays as it is. How many reconnected.
 */
export async function reconnectKnown(libraryId: string, known: Known[], seen: Set<string>): Promise<number> {
  const device = thisMacDevice();
  if (!device || !known.length) return 0;
  const ids = [...new Set(known.map((k) => k.versionId))];
  const tries: Record<string, string[]> = {};
  for (let i = 0; i < ids.length; i += PLACES_MAX) {
    const r = await versionPlaces(libraryId, device, ids.slice(i, i + PLACES_MAX));
    for (const [id, v] of Object.entries(r.versions)) tries[id] = v.tries.map((t) => t.normalize("NFC"));
  }
  const post = new Map<string, Known>();
  for (const k of known) {
    const t = tries[k.versionId];
    // not a clip the caller may see, posted already, or read here already
    if (!t || post.has(k.versionId) || t.includes(k.path.normalize("NFC")) || t.some((p) => seen.has(p))) continue;
    post.set(k.versionId, k);
  }
  const list = [...post.values()];
  let n = 0;
  for (let i = 0; i < list.length; i += PLACES_MAX) n += (await reportPlaces(libraryId, { device, confirmed: list.slice(i, i + PLACES_MAX), gone: [] })).confirmed.length;
  return n;
}

/**
 * Look for new files, from the Mac app with the server elsewhere: each Source media folder on this computer is read again,
 * the files the library has already (by their fingerprint) are left out, and each new one is indexed where it is, read by
 * its address. One the library has at a path this computer doesn't know is reconnected (reconnectKnown). `onStep` hears how
 * far it is. A folder the Mac app may not read (no drop or pick granted it) is read through its granted folders inside it,
 * and named in `refused` for an Allow press. Resolves to the numbers added and reconnected, and those folders.
 * ponytail: one check per file found; a batch check on the server when folders hold many thousands of files.
 */
export async function lookForNew(library: LibrarySummary, onStep: (line: string) => void, signal?: AbortSignal): Promise<{ added: number; reconnected: number; refused: string[]; failed?: number; problem?: string }> {
  let added = 0;
  let failed = 0;
  let problem: string | undefined;
  const fail = (step: string, count = 1) => {
    signal?.throwIfAborted();
    failed += count;
    problem ??= step;
  };
  const known: Known[] = [];
  const seen = new Set<string>();
  const refused: string[] = [];
  const rows = await sourceFoldersHere();
  if (!rows.length) throw new Error("Choose a Source media folder on this Mac to look for new files.");
  for (const place of rows.map((f) => f.origin.path)) {
    signal?.throwIfAborted();
    onStep(`Looking in ${folderName(place)}`);
    let files: Awaited<ReturnType<typeof importScan>>;
    try {
      files = await importScan(place);
    } catch (e) {
      const granted = await listMediaFolders();
      if (allGranted([place], granted)) throw e; // granted: its disk away or the like, said as before
      refused.push(place);
      const inside = granted.filter((g) => allGranted([g], [place]));
      files = (await Promise.all(inside.map((g) => importScan(g).catch(() => { fail("Could not read a subfolder"); return []; })))).flat();
    }
    // a folder a row leaves out is never fingerprinted, checked or counted (the server refuses its files too)
    files = files.filter((f) => !seen.has(f.path.normalize("NFC")) && !leftOutBy(rows, f.path, thisMacDevice() ?? undefined));
    for (const f of files) seen.add(f.path.normalize("NFC"));
    const prints: Record<string, string> = {};
    for (let i = 0; i < files.length; i += 500) {
      signal?.throwIfAborted();
      const batch = files.slice(i, i + 500);
      Object.assign(prints, await importPrint(batch.map((f) => f.path)).catch(() => ({})));
    }
    const fresh: typeof files = [];
    await each(files, 8, async (f) => {
      const quick = prints[f.path];
      signal?.throwIfAborted();
      if (!quick) return fail("Could not read a file");
      const there = await checkUpload(library.id, f.size, `mac:${quick}`, quick).catch(() => null);
      if (!there) return fail("Could not check for duplicates");
      if (!there.duplicateOf) fresh.push(f);
      else if (there.versionId) known.push({ versionId: there.versionId, path: f.path, quick });
    });
    for (const [i, f] of fresh.entries()) {
      signal?.throwIfAborted();
      onStep(`Adding ${i + 1} of ${fresh.length} from ${folderName(place)}`);
      const name = f.path.split("/").pop() ?? f.path;
      const r = await indexOnMac(library.id, { url: macMediaUrl(f.path), name, size: f.size, quick: prints[f.path]! }, f.path, undefined, signal, !!library.settings.blurFaces).catch(() => null);
      if (r && "assetId" in r && r.assetId) added++;
      else if (!r || "error" in r) fail("Could not add a file");
    }
  }
  signal?.throwIfAborted();
  const reconnected = await reconnectKnown(library.id, known, seen).catch(() => { fail("Could not reconnect files"); return 0; });
  return { added, reconnected, refused, ...(failed ? { failed, problem } : {}) };
}

/** This workspace's Media folders that wait for an OK on their Mac (Settings → Folders' "Needs your OK"): in the Mac app
 *  this Mac's own; with `anyMac` (a browser, no Mac app) every computer's, as the page then names the Mac. */
export const waitingFolders = (view: Pick<StorageView, "folders"> | null, me: string | undefined, anyMac = false) =>
  (view?.folders ?? []).filter((f) => f.role === "footage" && f.folderState === "needs_ok" && !f.missing && (anyMac || (!!me && f.origin.host === me)));

/**
 * The Media folders the Library page says can't be read yet (`key`: read again for another library), and Allow: the
 * same press as Settings → Folders' (folderGrant), only when pressed. The Mac's location agent then reads the folder and
 * its files come into the library (the page's list refreshes as they are added).
 */
export function useWaitingFolders(key?: string) {
  const [waiting, setWaiting] = useState<StorageFolder[]>([]);
  const [sources, setSources] = useState<StorageFolder[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((n) => n + 1);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setWaiting([]);
    setSources([]);
    setUnavailable(false);
    const off = onTopic("devices", refresh, { own: true });
    return () => { off(); };
  }, [key]);
  useEffect(() => {
    const me = thisMacDevice();
    const anyMac = !thisMacBridge();
    if (!me && !anyMac) return;
    let live = true;
    void fetch("/api/devices/storage")
      .then((r) => (r.ok ? (r.json() as Promise<StorageView>) : null))
      .then((v) => {
        if (!live) return;
        if (!v) { setUnavailable(true); return; }
        setWaiting(waitingFolders(v, me, anyMac));
        setSources((v?.folders ?? []).filter((f) => f.role === "footage"));
        setUnavailable(false);
      }).catch(() => live && setUnavailable(true));
    return () => void (live = false);
  }, [key, revision]);
  const allow = async () => {
    setBusy(true);
    const asked = waiting;
    const left: StorageFolder[] = [];
    try {
      for (const f of asked) if (!(await folderGrant(f.origin.path, f.id).catch(() => false))) left.push(f);
    } finally {
      if (left.length !== asked.length) foldersChanged();
      setWaiting((now) => (now === asked ? left : now)); // read again meanwhile (another library or workspace): keep that list
      setBusy(false);
    }
  };
  return { waiting, busy, sources, unavailable, refresh, allow: () => void allow() };
}
export type WaitingFolders = ReturnType<typeof useWaitingFolders>;

/**
 * "Creator Toolset can't read Media yet" where it can't be missed (owner, 2026-11-21: "more visible, center"): in the
 * middle of an empty Media Library (`centred`), else a bar at the top of the page. In the Mac app with Allow on this
 * Mac; in a browser it names the Mac that has to allow it. Nothing when no folder waits.
 */
export function CantRead({ waiting, busy, allow, centred }: WaitingFolders & { centred?: boolean }) {
  if (!waiting.length) return null;
  const names = waiting.map((f) => folderName(f.origin.path)).join(", ");
  const its = waiting.length === 1 ? "its" : "their";
  const here = !!thisMacBridge();
  return (
    <div
      role="status"
      className={
        centred
          ? "m-auto flex w-full max-w-md flex-col items-center gap-3 rounded-2xl border border-amber-400/60 bg-amber-500/10 px-6 py-7 text-center"
          : "flex flex-wrap items-center gap-3 rounded-lg border border-amber-400/60 bg-amber-500/10 px-4 py-2.5"
      }
    >
      <span className={centred ? "text-base" : "text-sm"}>
        Creator Toolset can't read {names} yet;{" "}
        {here ? (
          `once allowed, ${its} files are added to the Media Library.`
        ) : (
          <>
            open the Mac app on <MacNames hosts={waiting.map((f) => f.origin.host)} /> and press {WORDS.allowOnThisMac} to add {its} files to the Media Library.
          </>
        )}
      </span>
      {here && (
        <Button size="sm" disabled={busy} onClick={allow}>
          {WORDS.allowOnThisMac}
        </Button>
      )}
    </div>
  );
}

/** The computers' names, as Settings → Computers lists them ("its Mac" for one not found). */
function MacNames({ hosts }: { hosts: string[] }) {
  const devices = useProviders().data?.devices ?? [];
  return <>{[...new Set(hosts.map((h) => devices.find((d) => d.id === h)?.name ?? "its Mac"))].join(" or ")}</>;
}

/** What Look for new files did, in one line: "Added 3 · reconnected 12", or "No new files"; `coming`: new files still being copied in ("2 coming in"). */
export const lookedLine = (added: number, reconnected: number, coming = 0) =>
  coming ? [added ? `Added ${added.toLocaleString()}` : "", `${coming.toLocaleString()} coming in`].filter(Boolean).join(" · ") : lookedOnly(added, reconnected);
const lookedOnly = (added: number, reconnected: number) =>
  [added ? `Added ${added.toLocaleString()}` : "", reconnected ? `${added ? "reconnected" : "Reconnected"} ${reconnected.toLocaleString()}` : ""].filter(Boolean).join(" · ") ||
  "No new files";

/** What one add works out before it goes in: where the files are on this computer (a Finder drop says, picked files are asked of the Mac app). */
export interface ImportLook {
  from: AddFrom;
  /** where each file is on this computer */
  paths?: Map<File, string>;
}

/**
 * The import rule applied to an add (LibraryPage addFiles). `prepare` finds where the files are; `answer` resolves to
 * where each copy goes: none for a file this Mac reads already (readFoldersHere), one used where it is (keepWhereTheyAre)
 * or a browser's upload, each other file under the open folder (Imports/<the day>/ at the top), or null when
 * cancelled or there is no Media folder on this computer (the add is refused, `onError` says so). A file the library has already is never copied (import-queue.ts).
 */
export function useImportQuestion({ serverHere, workspace, copyImports = false, folderNames, onError }: {
  serverHere: boolean; workspace?: string; copyImports?: boolean; folderNames?: string[]; onError: (e: string) => void;
}) {
  const prepare = async (files: File[], paths?: Map<File, string>): Promise<ImportLook> => {
    const from = addFrom(serverHere);
    const known = paths ?? (from !== "browser" ? await pathsOnMac(files, "picked") : undefined);
    return { from, paths: known?.size ? known : undefined };
  };

  // the files from outside every folder this Mac reads that a copy is possible for (an older Mac app can't copy: they are
  // indexed where they are)
  const outsideOf = async (look: ImportLook, files: File[]) => {
    if (look.from === "browser" || !look.paths) return { files: [] as File[], readGiven: false, location: { rows: [], workspace } as CopyLocation };
    const { location, inPlace, readGiven } = await foldersForImport(workspace, copyImports);
    const outside = files.filter((f) => {
      const at = look.paths!.get(f);
      // a camera card is asked every time, on the reading list or not: it is ejected and wiped, so an earlier
      // Use where they are must never index the next card's clips there unasked
      return !!at && needsCopy(at, inPlace);
    });
    // shortcut: an older Mac app can't copy, so a file from outside is indexed where it is, as before; gone once every Mac has 0.19
    return { files: copyAvailable(look.from) ? outside : [], location, readGiven };
  };

  /** The files from outside, read once for the sheet and its answer; `count`: how many the sheet asks Location for (0 asks nothing). */
  const outside = async (look: ImportLook, files: File[]) => {
    const o = await outsideOf(look, files);
    const outsidePaths = o.files.map((f) => look.paths!.get(f)!);
    const trail = folderNames?.length ? folderNames.map(finalsDirName).join("/") : undefined;
    const subfolder = trail
      ? (canMirrorLibraryFolder(o.location.workspace) ? trail : `${IMPORTS_DIR}/${trail}`)
      : `${IMPORTS_DIR}/${new Date().toISOString().slice(0, 10)}`;
    return {
      files: o.files,
      readGiven: o.readGiven,
      ...o.location,
      count: o.readGiven ? o.files.length : 0,
      copyFolder: o.location.rows[0],
      subfolder,
      cameraCard: outsidePaths.some(isCameraCardPath),
      outsidePaths,
    };
  };

  const answer = async (
    look: ImportLook,
    o: CopyLocation & { files: File[]; readGiven: boolean; subfolder?: string },
    copy = true,
    chosenFolder?: string | PickedCopyFolder,
  ): Promise<Map<File, string> | null> => {
    if (!o.files.length) return new Map();
    const left = new Set(await keepWhereTheyAre(o.files.map((f) => look.paths!.get(f)!), o.readGiven, copy));
    const want = o.files.filter((f) => left.has(look.paths!.get(f)!));
    if (!want.length) return new Map();
    const wantPaths = want.map((f) => look.paths!.get(f)!);
    const root = await copyRoot(o, wantPaths, chosenFolder)
      .catch((e: unknown) => (onError(e instanceof Error ? e.message : String(e)), null));
    if (!root) {
      if (root === undefined) onError(NO_MEDIA_FOLDER);
      return null;
    }
    const dir = o.subfolder ? copyInto(root, { name: o.subfolder }) : importTarget([root])!;
    const copies = new Map(want.map((f) => [f, copyInto(dir, f)]));
    const excluded = excludedDestination(root, [...copies.values()], o);
    if (excluded) {
      onError(excluded);
      return null;
    }
    return copies;
  };

  return { prepare, outside, answer };
}
