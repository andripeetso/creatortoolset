// A recording's files reach the page as ctlocal://<recording>/<file>, served by the Mac app. Up to 0.14.0 the app's
// scheme stood still for good, and the whole app with it, when two of its requests overlapped: the editor played the
// video while it read the pointer log, and the app froze within a second. The app that takes requests at once says so
// (<html data-mac-local-files="2">, apps/mac TitleBar.swift), and there the files are used as they are. In an older
// app the page reads one file at a time, whole, and works from that copy, so no two requests ever overlap.
// From mark "3" the app also serves an edit's original video and sound files as ctlocal://media/<base64url of the
// path>, only from folders the user allowed: Settings → Folders folders allowed on this Mac (folderGrant) and the app's
// own open panel (askMediaFolder; apps/mac MediaFiles.swift).

import { WORDS, diskAway } from "@/lib/wording";

const localFilesMark = () =>
  typeof document === "undefined" ? 0 : Number(document.documentElement.dataset.macLocalFiles) || 0;

/** This app's ctlocal:// takes several requests at once. */
export const localFilesOverlap = () => localFilesMark() >= 2;

/** This app serves original media files from granted folders (localMediaUrl). */
export const localMediaFiles = () => localFilesMark() >= 3;

/** This app caches Review videos on demand into the account's local .reviews/ folder (ReviewCache.swift). */
export const macReviewCache = () =>
  typeof document !== "undefined" && document.documentElement.dataset.macReviewCache === "1";

/** This app also pre-caches Review videos in the background (the "reviewPrefetch" ask, ReviewCache.swift). */
export const macReviewPrefetch = () =>
  typeof document !== "undefined" && document.documentElement.dataset.macReviewPrefetch === "1";

/** Queues Review videos (their /play paths, most wanted first) to cache on this Mac before they're opened. */
export function requestReviewPrefetch(items: { target: string; bytes: number }[]): void {
  if (macReviewPrefetch() && items.length) void askMac({ reviewPrefetch: items });
}

let loopbackFailed = false;
/**
 * A ctlocal://media URL as this window's loopback media server serves it (LocalMediaServer.swift): the player reads it
 * without a trip through the app's main thread. Unchanged outside the Mac app, in older apps, or after it failed once.
 */
export function fastLocalUrl(url: string): string {
  const base = typeof document === "undefined" ? undefined : document.documentElement.dataset.macLocalHttp;
  if (!base || loopbackFailed || !url.startsWith("ctlocal://media/")) return url;
  return `${base}/media/${url.slice("ctlocal://media/".length)}`;
}

/** A loopback URL failed to play: this page keeps to ctlocal:// from now on. True when `url` was one. */
export function loopbackFailedOn(url: string | undefined): boolean {
  const base = typeof document === "undefined" ? undefined : document.documentElement.dataset.macLocalHttp;
  if (!base || !url?.startsWith(`${base}/`)) return false;
  loopbackFailed = true;
  return true;
}

/** The ctlocal:// URL of an original media file at an absolute path on this Mac. */
export function localMediaUrl(path: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(path)) binary += String.fromCharCode(byte);
  const b64 = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `ctlocal://media/${b64}`;
}

type MediaAccess = { postMessage: (body: unknown) => Promise<unknown> };

/**
 * Asks the Mac app to let the page play original files from `folder`: it shows its own open panel there, and the user
 * may pick that folder or a higher one. The granted folders, or [] when cancelled or outside the app.
 */
export const askMediaFolder = (folder: string): Promise<string[]> => mediaAccess({ ask: folder });

/** The folders the Mac app lets the page play original files from ([] outside the app). */
export const listMediaFolders = (): Promise<string[]> => mediaAccess({ list: true });

/**
 * What this Mac reads besides the server's rows (apps/mac MediaFiles.readList): every folder it was given (a drop, a pick,
 * Allow folder) and `reads`, the ones allowed in its open panel, whose files are imported where they are. null outside
 * the app or from an app that doesn't list them.
 */
export async function macReadFolders(remove?: string): Promise<{ folders: string[]; reads: string[]; readGiven: boolean } | null> {
  const a = await askMac(remove ? { remove, list: true } : { list: true });
  const folders = strings(a?.folders);
  return folders ? { folders, reads: strings(a?.reads) ?? [], readGiven: a?.readGiven === true } : null;
}

/** Revokes a copy-folder pick's write grant without removing existing read or Folder access grants. */
export const unchooseCopyFolder = (path: string) => void askMac({ unchooseCopy: path });

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((f): f is string => typeof f === "string") : null);

/**
 * "Use where they are": the folder each of these dropped or picked paths came in by goes on this Mac's reading list
 * (apps/mac MediaFiles.allowReadGiven; a path the Mac was never given adds nothing). The reading list after, or null
 * from an app that doesn't take it (readGiven false) or outside the app.
 */
export async function readWhereTheyAre(paths: string[]): Promise<string[] | null> {
  return strings((await askMac({ read: paths }))?.reads);
}

/** Whether the Mac app's granted folders hold every one of these paths (in one Unicode form: a name may be stored decomposed). */
export const allGranted = (paths: string[], folders: string[]) =>
  paths.every((p) => folders.some((f) => p.normalize("NFC").startsWith((f.endsWith("/") ? f : `${f}/`).normalize("NFC"))));

/** The deepest folder that holds every one of these paths ("/" at worst). */
export function commonFolder(paths: string[]): string {
  const parts = paths.map((p) => p.split("/").slice(0, -1));
  const out: string[] = [];
  for (let i = 0; parts.length && parts.every((q) => q[i] !== undefined && q[i] === parts[0][i]); i++) out.push(parts[0][i]);
  return out.join("/") || "/";
}

/** The Mac app's answer to one mediaAccess message (null outside the app, or when it fails). */
async function askMac(body: unknown): Promise<Record<string, unknown> | null> {
  const handler =
    typeof window === "undefined"
      ? undefined
      : (window as unknown as { webkit?: { messageHandlers?: { mediaAccess?: MediaAccess } } }).webkit?.messageHandlers
          ?.mediaAccess;
  if (!handler) return null;
  try {
    const answer = await handler.postMessage(body);
    return answer && typeof answer === "object" ? (answer as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function mediaAccess(body: unknown): Promise<string[]> {
  const granted = (await askMac(body))?.granted;
  return Array.isArray(granted) ? granted.filter((f): f is string => typeof f === "string") : [];
}

/** Where a path is for this Mac (apps/mac placesState): here, not there, its drive away, or not allowed yet. */
export type PathState = "here" | "not_here" | "disk_away" | "not_granted" | "needs_ok";
export type PathStates = { states: Record<string, PathState>; disks: Record<string, string> };

/**
 * The Mac app's word on each path, read in its Settings → Folders folders (never the page's own grant list). null outside
 * the app or from an app that doesn't answer it (before the location agent): the caller reads each file then (onDisk).
 */
export async function placesState(paths: string[]): Promise<PathStates | null> {
  const ask = async () => {
    const a = await askMac({ placesState: { paths } });
    if (!a || !a.states || typeof a.states !== "object") return null;
    return { states: a.states as PathStates["states"], disks: (a.disks && typeof a.disks === "object" ? a.disks : {}) as PathStates["disks"] };
  };
  const said = await ask();
  const blocked = said && paths.filter((p) => said.states[p] === "needs_ok");
  return blocked?.length && (await allowOwnFolders(blocked)) ? ask() : said;
}

export type ReviewCacheAnswer =
  | { state: "ready"; path: string }
  | { state: "downloading"; received: number; total: number }
  | { state: "idle" | "no_space" | "disk_away" | "local_server" }
  | { state: "error"; error?: string };

/**
 * Asks the Mac app to cache a Review video locally into the account's .reviews/ folder (ReviewCache.swift).
 * Returns null outside the Mac app or on older Mac versions.
 */
export async function requestReviewCache(
  target: string,
  bytes: number,
  checkOnly = false,
  player?: string,
): Promise<ReviewCacheAnswer | null> {
  const a = await askMac({ reviewCache: { target, bytes, player, ...(checkOnly ? { checkOnly: true } : {}) } });
  const state = typeof a?.state === "string" ? a.state : null;
  if (state === "ready" && typeof a?.path === "string" && a.path) return { state: "ready", path: a.path };
  if (state === "downloading") {
    return {
      state: "downloading",
      received: typeof a?.received === "number" ? a.received : 0,
      total: typeof a?.total === "number" ? a.total : 0,
    };
  }
  if (state === "idle" || state === "no_space" || state === "disk_away" || state === "local_server") {
    return { state };
  }
  if (state === "error") return { state: "error", ...(typeof a?.error === "string" ? { error: a.error } : {}) };
  return null;
}

/** A separate message lets older Mac apps ignore releases without starting a new download. */
export function releaseReviewCache(target: string, player: string, local: boolean) {
  void askMac({ reviewRelease: { target, player, local } });
}

let own: { key: string; at: number; p: Promise<boolean> } | null = null;
/**
 * The Settings → Folders folders his account set for this Mac are his own: they play here with no second OK (owner,
 * 2026-11-21: "local files on my Mac should always be played locally"). Calls at once share one ask; one that allowed
 * nothing (the Mac hasn't read the folder list yet) is asked again on the next call. Only ask for folders covering
 * the files in question. A linked copy can be outside every folder in setup.
 */
export function allowOwnFolders(paths: string[]): Promise<boolean> {
  const me = typeof document === "undefined" ? undefined : document.documentElement.dataset.macDevice;
  if (!me) return Promise.resolve(false);
  const key = JSON.stringify([me, paths]);
  if (own?.key === key && Date.now() - own.at < 30_000) return own.p;
  const p = (async () => {
    const r = await fetch("/api/devices/storage?all=1").catch(() => null);
    const view = r?.ok ? ((await r.json().catch(() => null)) as { folders?: { id: string; origin: { host: string; path: string } }[] } | null) : null;
    let any = false;
    for (const f of view?.folders ?? []) {
      if (f.origin?.host !== me || !paths.some((path) => allGranted([path], [f.origin.path]))) continue;
      if (await folderGrant(f.origin.path, f.id)) any = true;
    }
    return any;
  })();
  const mine = (own = { key, at: Date.now(), p });
  void p.then((any) => { if (!any && own === mine) own = null; });
  return p;
}

/** "Allow on this Mac", pressed for a Settings → Folders folder (`folder` its id, `path` its path on this Mac). */
export async function folderGrant(path: string, folder: string): Promise<boolean> {
  return (await askMac({ folderGrant: { path, folder } }))?.granted === true;
}

/** A Settings → Folders folder was added: the Mac app's location agent reads the folder list again now (nothing outside the app). */
export const foldersChanged = () => void askMac({ look: true });

/** The line for a file this Mac said doesn't play here: "<drive> isn't connected", "Needs your OK"; none for not there. */
export function pathLine(a: { state: PathState; disk?: string } | null | undefined): string | undefined {
  if (a?.state === "disk_away") return diskAway(a.disk ?? "The drive");
  if (a?.state === "needs_ok" || a?.state === "not_granted") return WORDS.needsOk;
  return undefined;
}

/**
 * Why a ctlocal://media file didn't play, from the Mac app's answer to a one-byte read: 409 {state:"disk_away", disk}
 * for a drive that isn't connected, 403 for a folder not allowed, else not there (a network failure says nothing).
 */
export async function localFileState(url: string): Promise<{ state: PathState; disk?: string } | null> {
  try {
    const r = await fetch(url, { headers: { Range: "bytes=0-0" } });
    if (r.status === 200 || r.status === 206) return void r.body?.cancel(), { state: "here" };
    if (r.status === 409) {
      const b = (await r.json().catch(() => null)) as { state?: string; disk?: string } | null;
      if (b?.state === "disk_away" && b.disk) return { state: "disk_away", disk: b.disk };
    }
    return { state: r.status === 403 ? "not_granted" : "not_here" };
  } catch {
    return null;
  }
}

let line: Promise<unknown> = Promise.resolve();

/** One ctlocal file read whole. It starts only when every read asked for before it has ended. */
export function readLocalFile(url: string): Promise<Blob> {
  const read = line.then(async () => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    return r.blob();
  });
  line = read.catch(() => undefined);
  return read;
}

/**
 * What an <img> or a <video> can take for a ctlocal file: the file's own URL in an app whose scheme takes it, else a
 * copy read in its turn (`blob` is that copy). `release` lets the copy go.
 */
export async function localFileUrl(url: string): Promise<{ url: string; blob: Blob | null; release: () => void }> {
  if (localFilesOverlap()) return { url, blob: null, release: () => {} };
  const blob = await readLocalFile(url);
  const copy = URL.createObjectURL(blob);
  return { url: copy, blob, release: () => URL.revokeObjectURL(copy) };
}
