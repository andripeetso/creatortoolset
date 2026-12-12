import { HTTPException } from "hono/http-exception";
import { Hono, type Context } from "hono";
import { createHash, randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EVERY_WORKSPACE, FOLDER_LABELS, LEAVE_OUT_MAX, libraryBase, parseLeaveOut, STORAGE_ROLES, STORAGE_SCHEMA, THIS_COMPUTER, selectedImportFolder, type FolderPlan, exportsOf, folderIn, okFolderPath, type StorageFolder, type StorageState, type StorageView } from "../contracts/storage";
import type { AuthVars } from "./auth";
import { mayChange } from "./users";
import { actionCard, type FolderAsk } from "../contracts/library";
import { deviceOf, isThisMachine, listDevices } from "./lib/devices";
import { env, isCloud } from "./lib/env";
import { addWatchFolder, removeWatchFolder, scanSoon, watchAllowed } from "./library/watch";
import { inside, localDisks, mediaFolders, migrateStorage, mountOf, parseStorageFile, readsInto, storageFilePath, withMounts } from "./lib/storage";
import { mergeStudio, replacedIds, studioRows, type HostLookup } from "./lib/studio-folders";
import { resolveDevice } from "./library/whereis";
import { keptApp } from "./kept";
import { libraryDb } from "./library/db";
import { notifyReader } from "./library/scan-notices";
import { repointFolders } from "./library/place-rows";
import { currentWorkspaceId, inCurrentWorkspace } from "./lib/workspace-scope";
import { allSharedProjects, inProjectOf, projectOf } from "./lib/project-of";
import { ownedProjects, sharedProjects } from "./lib/workshop/workspace";
import { ensureLibrary, setupNeeded } from "./library/access";
import { workspaceById } from "./lib/workspaces";
import { actionDone } from "./lib/action-done";
import { writeJsonAtomic } from "./lib/write-json";

/**
 * Settings → Folders (contracts/storage.ts), mounted at /api/devices/storage by devices.ts:
 *   GET    /                        → StorageView (this account's folders, and the server's own disks when CT_LOCAL=1);
 *                                     ?all=1: every workspace's folders
 *   POST   /plan                    → apply reviewed changes and an optional import destination in one revision
 *   POST   /folders   {role, host, path} → use a folder as a Media folder (role "footage"; this computer's also go on the
 *                                          Library's watch list), as the workspace's Projects folder (role "projects": in
 *                                          place of the one it had), or as its Exports folder (role "library": exactly that
 *                                          folder, made when missing). Finals reads Exports; "finals" is refused.
 *   PATCH  /folders/:id {workspaces} → the workspaces a Media or Exports folder is in; null = every workspace
 *   PUT    /folders/:id/leave-out {leaveOut} → folder names a Media folder leaves out of the Media Library, at any depth
 *   DELETE /folders/:id             → forget a folder (its marker files stay where they are)
 *   /kept                           → what this account keeps in the server's data folder, and Empty (api/kept.ts)
 * Each account has its own list in $DATA_DIR/storage/<user>.json, and each workspace its own folders in it (a folder's
 * `workspace`, stamped when it is added; one from before belongs to the first brand, project-of.ts; EVERY_WORKSPACE =
 * all of them). A list is the folders of the workspace the request works in, and a new folder goes to that workspace
 * (Settings sends the one it shows, X-CT-Workspace); a folder is moved or forgotten by its id, whatever workspace it is
 * in. `host` is a device id this account owns.
 * Nothing here moves a file: the folders are recorded, and each computer finds them by their marker.
 */

type C = Context<{ Variables: AuthVars }>;
const file = (user: string) => storageFilePath(env.dataDir, user);
const stagedFile = (user: string) => `${file(user)}.setup`;

/** Writes queue per account, so two requests never read the same list and lose one change. */
const chains = new Map<string, Promise<unknown>>();
function chained<T>(user: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(user) ?? Promise.resolve()).then(fn, fn);
  chains.set(user, next.catch(() => undefined));
  return next;
}

/** Until the settings transaction commits, readers keep the last working snapshot. */
const pending = new Map<string, StorageState>();
/** The account's file as text, or "{}" when there is none. Any other read error throws: the empty list would be saved over it. */
const readRaw = (user: string) =>
  readFile(file(user), "utf-8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });

async function readStorage(user: string): Promise<StorageState> {
  const active = pending.get(user);
  if (active) return structuredClone(active);
  const raw = await readRaw(user);
  let parsed: StorageState;
  try {
    parsed = raw === null ? { folders: [] } : parseStorageFile(raw, true);
  } catch {
    const error = "The saved folder list is damaged. Restore the folder settings from a backup before saving changes.";
    throw new HTTPException(409, { message: error, res: Response.json({ error }, { status: 409 }) });
  }
  // nothing to migrate: the first folder saved onto it is written as the current schema, so no read rewrites it later
  if (!parsed.folders.length) return { ...parsed, schemaVersion: STORAGE_SCHEMA };
  const here = listDevices((d) => d.owner === user && isThisMachine(d.id))[0]?.id;
  // Resolve older computer ids in memory. Persist on the next write, never on a read.
  return migrateStorage(parsed, here, resolveDevice).st;
}

/**
 * The account's folders, as every reader gets them (report.ts, the relay's folder list, the assistant, the AI Editor's
 * heartbeat). One list: the Settings → Folders list (contracts/storage.ts). There is no second list, and no hostname is
 * mapped to a device id here (the one-time import, importStudioFile, is the only place that happens).
 */
export async function storageOf(user: string): Promise<StorageState> {
  return readStorage(user);
}

/** The one-time import of the plug-in's Settings → Folders list (`file`, storage.json, keyed by hostname) into the accounts'
 *  lists. A computer no account has is kept under its hostname (the page says "Computer not found"). Each row in both lists
 *  once; the file is renamed storage.json.migrated after the lists are written, so a second run finds nothing to do.
 *  `prepare` reads the file's own format (the plug-in's older entries). Returns the rows imported. */
export async function importStudioFile(file: string, fallbackOwner: string, prepare: (st: StorageState) => StorageState, lookup: HostLookup = lookupHost): Promise<number> {
  const raw = await readFile(file, "utf-8").catch(() => null);
  if (raw === null) return 0;
  const studio = prepare(parseStorageFile(raw));
  const byOwner = studioRows(studio.folders, lookup, fallbackOwner);
  for (const [owner, rows] of byOwner) {
    await chained(owner, async () => {
      const st = await changingStorage(owner);
      const before = st.folders;
      st.folders = mergeStudio(before, rows);
      const replaced = replacedIds(before, st.folders);
      for (const choice of st.importFolders ?? []) choice.folderId = replaced.get(choice.folderId) ?? choice.folderId;
      await writeStorage(owner, st);
      // a row merged into the studio's: its files' place rows are that folder's now
      repointFolders(replaced);
    });
  }
  await rename(file, `${file}.migrated`);
  return studio.folders.length;
}

/** A hostname's computer on any account but the team's AI worker's: the one seen last (the import's lookup). */
function lookupHost(host: string): { id: string; owner: string } | undefined {
  const short = (x: string) => x.toLowerCase().replace(/\.local$/, "");
  const h = short(host);
  const d = listDevices((x) => x.owner !== "workspace" && !!x.report?.machine?.host && short(x.report.machine.host) === h)
    .sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))[0];
  return d ? { id: d.id, owner: d.owner } : undefined;
}

/** A Projects or Exports row is there for `workspace` on `host`: the chat cards that asked for one go (lib/action-done.ts),
 *  the ones that could not find that computer by its host name too. */
function folderMade(user: string, role: string, workspace: string | undefined, host: string): void {
  if (!workspace || (role !== "projects" && role !== "library")) return;
  const named = deviceOf(host)?.report?.machine?.host;
  const same = (n?: string) => !!n && !!named && n.toLowerCase().replace(/\.local$/, "") === named.toLowerCase().replace(/\.local$/, "");
  actionDone(user, (a) => a.kind === (role === "projects" ? "projects" : "exports") && a.workspace === workspace && (a.device === host || (!a.device && same(a.deviceName))));
}

/**
 * The workspace's Projects or Exports folder for work on computer `device` (AI Editor working files; finished videos):
 * the one it has, also under another registration of the same machine. No record is ever made here: a folder row is made
 * only when the person picks or confirms one (setup, Settings → Folders, a card's tap; owner, 2026-11-19). Projects on a
 * computer that only helps (`helping`: a helper computer of the studio's editor, and the workspace's Project files are on
 * another one) is a folder of its own under its home; never the person's own computer,
 * with no card (owner, 2026-11-20).
 * Otherwise a named workspace's job pauses (`wait`) on a card: the
 * setup card while its Media Library is not set up, else the folder card (the workspace's default
 * ~/Movies/Creator Toolset/<workspace>/Project files, or Choose…), and the job goes on once the row is there. A `device`
 * that is no known computer (a worker's host name nothing matched) is a card that says so (`missing: "computer"`), unless
 * the workspace has Project files elsewhere (then it is a helper's own folder).
 */
export async function ensureUseFolder(user: string, workspace: string | undefined, role: "projects" | "library", device: string, helping = false): Promise<StorageFolder | { error: string } | { wait: FolderAsk }> {
  // no workspace named: the account's only workspace; with several, the answer says what to choose. With none, only the
  // folders that have no workspace are its own: a workspace's folder is another client's, never picked
  const owned = await ownedProjects(user);
  const ws = workspace ?? (owned.length === 1 ? owned[0]!.id : undefined);
  const label = FOLDER_LABELS[role];
  if (!workspace && owned.length > 1) return { error: `Choose a ${label} folder in Settings → Media Library.` };
  const mine = (await readStorage(user)).folders.filter((f) => f.role === role && folderIn(f, (w) => w === ws));
  // the same machine under another registration (its app and its worker, a re-pair) has the folder it was given too
  const machine = (id: string) => deviceOf(id)?.report?.machine?.host?.toLowerCase().replace(/\.local$/, "");
  const here = machine(device);
  const has = mine.find((f) => f.origin.host === device) ?? (here ? mine.find((f) => machine(f.origin.host) === here) : undefined);
  if (has) return has;
  // another computer's folder this one reaches too (a shared drive): that folder, at its path here
  const shared = mine.find((f) => f.reach[device]?.path);
  if (shared) return { ...shared, origin: { host: device, path: shared.reach[device]!.path } };
  if (!ws) return { error: `Choose a ${label} folder in Settings → Media Library.` };
  const computer = deviceOf(device);
  const name = owned.find((x) => x.id === ws)?.name || workspaceById(ws)?.name || ws;
  if (role === "projects" && helping) {
    // the workspace's Project files are on another computer: this one is helping (load balancing), so it keeps its
    // working files in a folder of its own, never asked for and never written as a record (owner, 2026-11-20)
    if (mine.length) return { id: `helper:${device}`, role, name: label, origin: { host: device, path: `${libraryBase(name)}/${label}` }, make: true, createdAt: Date.now(), reach: {}, workspace: ws };
  }
  // a Media Library not set up goes to its setup first (a member's card says the owner sets it up)
  const setup = await setupNeeded(user, ws);
  if (setup) return { wait: setup as FolderAsk };
  return { wait: actionCard({ kind: role === "projects" ? "projects" : "exports", workspace: ws, workspaceName: name, device: computer ? device : null, deviceName: computer?.name ?? device, path: `${libraryBase(name)}/${label}` }) as FolderAsk };
}

/**
 * Changes one folder in the account's list, in its queue (a location agent's report writes the folder's state there).
 * `fn` gets the folder and gives it back changed, or null for no change. False when there is no such folder.
 */
export function updateFolder(user: string, id: string, fn: (f: StorageFolder) => StorageFolder | null): Promise<boolean> {
  return chained(user, async () => {
    const st = await readStorage(user);
    const i = st.folders.findIndex((f) => f.id === id);
    if (i < 0) return false;
    const next = fn(st.folders[i]!);
    if (!next) return true;
    st.folders[i] = next;
    await writeStorage(user, st);
    return true;
  });
}

/** Changes an account's list as one queued write (a plug-in's Settings → Folders routes use it): `fn` edits the list in place. */
export function changeStorage(user: string, fn: (st: StorageState) => void | "keep"): Promise<StorageState> {
  return chained(user, async () => {
    const st = await changingStorage(user);
    if (fn(st) === "keep") return st;
    await writeStorage(user, st);
    return st;
  });
}

async function writeStorage(user: string, st: StorageState): Promise<void> {
  await writeJsonAtomic(file(user), { ...st, folders: mediaFolders(st.folders) }, 2);
}

/**
 * The account's folders kept to a workspace being deleted (lib/workspace-delete.ts): only their entries go, never a file
 * in them. One used in every workspace stays. The workspace's Media Library, which read them, is deleted with it.
 */
export async function workspaceStorageFolders(user: string, has: (ws?: string) => boolean): Promise<{ n: number; drop: () => Promise<void> }> {
  // one in several workspaces only leaves this one, and goes when this was the last of them
  const left = (f: StorageFolder) => (f.workspace === EVERY_WORKSPACE ? null : (f.workspaces ?? [f.workspace]).filter((w) => !has(w)));
  const n = (await readStorage(user)).folders.filter((f) => left(f)?.length === 0).length;
  return {
    n,
    drop: () =>
      chained(user, async () => {
        const st = await readStorage(user);
        if (st.importFolders) st.importFolders = st.importFolders.filter((x) => !has(x.workspace));
        st.folders = st.folders.flatMap((f) => {
          const l = left(f);
          if (!l) return [f];
          if (!l.length) return [];
          return f.workspaces && l.length < f.workspaces.length ? [placedIn(f, l as string[])] : [f];
        });
        await writeStorage(user, st);
      }),
  };
}

/** The workspaces a folder is in, by id (`of`: project-of.ts projectOf, for one from before), or null for every workspace. */
export const placesOf = (f: StorageFolder, of: (own?: string) => string): string[] | null =>
  f.workspace === EVERY_WORKSPACE ? null : (f.workspaces ?? [of(f.workspace)]);

/** Workspace `ws` leaves the rows `leaving` names: a row it shares with other workspaces stays theirs; one left with none,
 *  one for every workspace, one it is not in, or any with no workspace to leave goes. */
export const leaveRows = (folders: StorageFolder[], leaving: (f: StorageFolder) => boolean, ws: string | undefined, of: ((own?: string) => string) | null): StorageFolder[] =>
  folders.flatMap((f) => {
    if (!leaving(f)) return [f];
    const was = ws && of ? placesOf(f, of) : null;
    const rest = ws && was?.includes(ws) ? was.filter((w) => w !== ws) : undefined;
    return rest?.length ? [placedIn(f, rest)] : [];
  });
/**
 * Exports is one folder per workspace: the workspaces folder `keep` is given (`to`, null = every workspace) come off every
 * other Exports folder, and one left with none is forgotten (its files stay). One for every workspace stays when another is
 * given only some: a workspace's own comes first (contracts/storage.ts exportsOf).
 */
export function exportsTakeOver(folders: StorageFolder[], keep: string, to: string[] | null, of: (own?: string) => string): StorageFolder[] {
  return folders.flatMap((x) => {
    if (x.id === keep || x.role !== "library") return [x];
    const had = placesOf(x, of);
    if (!had) return to ? [x] : [];
    if (!to) return [x];
    const left = had.filter((w) => !to.includes(w));
    return left.length === had.length ? [x] : left.length ? [placedIn(x, left)] : [];
  });
}

/** A folder put in these workspaces (null: every workspace): one is its `workspace`, two or more its `workspaces` too. */
export function placedIn(f: StorageFolder, to: string[] | null): StorageFolder {
  const { workspaces: _, ...rest } = f;
  if (!to) return { ...rest, workspace: EVERY_WORKSPACE };
  return { ...rest, workspace: to[0], ...(to.length > 1 ? { workspaces: to } : {}) };
}

const str = (x: unknown, max: number) => (typeof x === "string" && x.trim() ? x.trim().slice(0, max) : "");
/** A device id this account may put a folder on: its own computer, or an admin's the team's AI worker (owner "workspace"). */
const mine = (c: C, host: string) => {
  const u = c.get("user");
  const d = deviceOf(host);
  return d && (d.owner === u.username || (u.role === "admin" && d.owner === "workspace")) ? d : undefined;
};
/** This computer, for the owner of a server that runs on one (not hosted): setup's Folders step records against it. */
const thisComputer = (c: C, host: string) => host === THIS_COMPUTER && !isCloud() && c.get("user").role === "admin";

/**
 * A folder this server reads in place, so it joins the Media Library's watch list: "this computer" by name (setup's
 * Folders step), or the paired computer that is the machine this server runs on (Settings → Storage picks a computer),
 * where the server may read the person's folders at all (watchAllowed: not a hosted server).
 * A folder on any other computer (a Mac, a helper) is read only by that computer's location agent: its report
 * (library/report.ts applyReport) writes the place rows whereIs reads. The server never opens that path, never watches it.
 */
const readHere = (user: string, host: string) => host === THIS_COMPUTER || (isThisMachine(host) && watchAllowed(user));

function refreshFootage(user: string, host: string) {
  if (readHere(user, host)) scanSoon();
  else if (host) notifyReader(host);
}

/** The workspace a folder is in, as a page names it: its own, the first brand's for one from before (project-of.ts), or EVERY_WORKSPACE. */
type Named = (f: StorageFolder) => string | undefined;

/** Which folders are this request's workspace's, the id a new one is stamped with, and the workspace each folder is in. */
async function scopeOf(c: C): Promise<{ mine: (f: StorageFolder) => boolean; workspace?: string; named: Named }> {
  const u = c.get("user");
  const [inWs, of] = await Promise.all([inCurrentWorkspace(u), projectOf(u)]);
  const workspace = inWs ? await currentWorkspaceId(u) : undefined;
  const named: Named = (f) => (f.workspace === EVERY_WORKSPACE || !of ? f.workspace : of(f.workspace));
  return { mine: (f) => folderIn(f, inWs), ...(workspace ? { workspace } : {}), named };
}
/** The list the page gets: the folders `mine` keeps, each with the workspace it is in and the account's computers that reach it through a connected share (lib/storage.ts withMounts). */
const shown = (st: StorageState, mine: (f: StorageFolder) => boolean, user: string, named: Named): StorageState => {
  const ours = new Set(listDevices((d) => d.owner === user).map((d) => d.id).concat(THIS_COMPUTER));
  return {
    ...st,
    folders: withMounts(st.folders.filter(mine), listDevices((d) => d.owner === user).map((d) => ({ id: d.id, disks: d.report?.machine?.disks }))).map((f) => {
      const workspace = named(f);
      const row = workspace ? { ...f, workspace } : f;
      // a folder whose computer is none of the account's: listed, and the page says so
      return ours.has(f.origin.host) ? row : { ...row, missing: true as const };
    }),
  };
};

/**
 * The workspaces that read a folder on this computer through their Library's watch list: the ones that list its path
 * as Media ("" for an account with no workspace). `of`: project-of.ts projectOf.
 */
async function readersOf(user: string, of: ((own?: string) => string) | null, folders: StorageFolder[], at: StorageFolder["origin"]): Promise<Set<string>> {
  // a Finals folder is read project by project, never as footage (library/watch.ts watchFinals)
  const same = folders.filter((f) => f.role !== "library" && f.role !== "finals" && f.origin.host === at.host && f.origin.path === at.path);
  if (!of) return new Set(same.length ? [""] : []);
  const every = same.some((f) => f.workspace === EVERY_WORKSPACE) ? [...(await ownedProjects(user)), ...(await sharedProjects(user))].map((p) => p.id) : [];
  return new Set([...every, ...same.flatMap((f) => placesOf(f, of) ?? [])]);
}

/** Puts a folder on the watch list of one workspace's Library ("" = the account has no workspace). The refusal, or null. */
async function watchIn(user: string, folderPath: string, workspace: string, pending = 0): Promise<string | null> {
  if (!workspace) return addWatchFolder(user, folderPath, undefined, undefined, pending);
  const library = await ensureLibrary(user, workspace);
  return library ? addWatchFolder(user, folderPath, library, undefined, pending) : null;
}

/**
 * After a folder on this computer left a workspace (moved or forgotten): the Library of each workspace that still lists
 * its path keeps reading it, with its entry as it was; the others stop. The files already in a Library stay.
 */
async function unwatch(user: string, folderPath: string, was: Set<string>, now: Set<string>): Promise<void> {
  if (![...was].some((id) => !now.has(id))) return;
  const keep = new Set<string>();
  for (const id of now) {
    const library = await (id ? ensureLibrary(user, id) : ensureLibrary(user));
    if (library) keep.add(library);
  }
  await removeWatchFolder(user, folderPath, keep);
  // one that lists the folder but did not read it yet starts now; one that already does is left as it is
  for (const id of now) await watchIn(user, folderPath, id);
}

/** Whether a workspace's Media Library uploads what is added from a computer (`upload`: true or "all" or "proxies"; false or
 *  "none" keeps the files where they are), so the server has a copy to work from. */
const keepsCopies = (workspace: string): boolean =>
  (libraryDb().prepare("SELECT json_extract(settings, '$.upload') AS v FROM libraries WHERE workspace_id = ?").all(workspace) as { v: unknown }[])
    .some((r) => r.v === 1 || r.v === "all" || r.v === "proxies");

/** The folders whose workspace keeps copies on the server (keepsCopies), by id: a folder from before workspaces is the first brand's. */
async function copiedFolders(u: AuthVars["user"], folders: StorageFolder[]): Promise<string[]> {
  const rows = libraryDb().prepare("SELECT DISTINCT workspace_id AS id FROM libraries").all() as { id: string }[];
  const out = new Set<string>();
  for (const { id } of rows) {
    // a person with no workspace keeps their library under their own name; any other id must be one of their workspaces
    const inWs = id === u.username ? () => true : await inProjectOf(u, id);
    if (!inWs || !keepsCopies(id)) continue;
    for (const f of folders) if (folderIn(f, inWs)) out.add(f.id);
  }
  return [...out];
}

export const storageApp = new Hono<{ Variables: AuthVars }>();

storageApp.use("*", async (c, next) => {
  if (c.get("user").role === "visitor") return c.json({ error: "Not for guests" }, 403);
  return next();
});

storageApp.route("/kept", keptApp);

/** The server's own disks only on a server run on the owner's computer (CT_LOCAL=1), and only for an admin (Drives is an
 *  admin's Advanced view); a hosted server reports none. The Library's disk is read here too when its computer reports
 *  no drives (the row then has nothing else to show). */
storageApp.get("/", async (c) => {
  const u = c.get("user");
  // ?all=1: every workspace's folders (setting up another computer: it helps with all of them), with `copied`
  const all = c.req.query("all") === "1";
  const scope = await scopeOf(c);
  const config = await readStorage(u.username);
  const st = shown(config, all ? () => true : scope.mine, u.username, scope.named);
  if (!all && st.importFolders) st.importFolders = st.importFolders.filter((x) => x.workspace === (scope.workspace ?? ""));
  const lib = exportsOf(st.folders);
  const reported = lib ? deviceOf(lib.origin.host)?.report?.machine?.disks ?? [] : [];
  const libraryPath = lib && !reported.length ? lib.origin.path : undefined;
  const local = !isCloud() && u.role === "admin";
  // which of this account's computers is this machine: a folder added on it goes into the Library (the page asks first when it is big)
  const here = watchAllowed(u.username) ? listDevices((d) => !!mine(c, d.id) && isThisMachine(d.id)).map((d) => d.id) : [];
  const view: StorageView = { ...st, importWorkspace: scope.workspace ?? "", revision: folderRevision(config), serverDisks: local ? await localDisks(libraryPath) : [], here, copies: keepsCopies(scope.workspace ?? u.username), ...(all ? { copied: await copiedFolders(u, st.folders) } : {}) };
  return c.json(view);
});

/** Use a folder you already have as a Media folder, or a folder as the workspace's Finals or Exports folder. */
storageApp.post("/folders", async (c) => addFolder(c, (await c.req.json().catch(() => null)) as Record<string, unknown> | null));

/** Why a Media folder may not go inside folder `f`: "That folder is inside <name>, which is <workspace>'s Exports folder: …". */
async function insideLine(u: AuthVars["user"], f: StorageFolder, of: ((own?: string) => string) | null): Promise<string> {
  const use = f.role === "footage" ? "Media" : f.role === "projects" ? "Projects" : "Exports";
  const ids = of ? placesOf(f, of) : null;
  const names = new Map([...(await ownedProjects(u.username)), ...(await sharedProjects(u.username))].map((p) => [p.id, p.name]));
  const whose = !of ? "the" : !ids ? "every workspace's" : `${ids.map((id) => names.get(id) ?? "another workspace").join(" and ")}'s`;
  return `That folder is inside ${f.name}, which is ${whose} ${use} folder: pick a folder outside it`;
}

/** POST /folders' work, for the request `c` (its account and workspace): Quick setup adds its rows through it too. */
export async function addFolder(c: C, b: Record<string, unknown> | null): Promise<Response> {
  // Music is footage in older clients.
  const role = b?.role === "music" ? "footage" : b?.role;
  if ((role !== "footage" && role !== "library" && role !== "projects") || !okFolderPath(b?.path)) return c.json({ error: "Needs a computer and a folder" }, 400);
  return saveFolders(c, { host: str(b.host, 120), rows: [{ role, path: b.path, make: b.make === true }] }, true);
}

/** Only durable configuration affects the revision. Reports update reach, state, error and checkedAt while the picker is open. */
export function folderRevision(st: StorageState): string {
  const folders = st.folders.map((f) => [f.id, f.role, f.origin.host, f.origin.path, f.workspace, f.workspaces, f.leaveOut, f.make, f.mountPath, f.copyTo]);
  const choices = st.importFolders?.map((x) => [x.workspace, x.host, x.folderId]);
  return createHash("sha256").update(JSON.stringify([st.folderVersion ?? 0, folders, choices ?? []])).digest("hex");
}

/** Freeze the previous effective choice before editing a list, including workspaces using only a shared source.
 * A removed id remains an explicit missing destination until the owner picks another source. */
async function rememberChoices(user: string, st: StorageState): Promise<void> {
  const sources = st.folders.filter((f) => f.role === "footage");
  if (!sources.length) return;
  const [owned, shared, of] = await Promise.all([ownedProjects(user), allSharedProjects(user), projectOf({ username: user } as AuthVars["user"])]);
  const ids = of ? [...owned, ...shared].map((x) => x.id) : [""];
  for (const workspace of ids) {
    const rows = sources.filter((f) => folderIn(f, of ? (w) => of(w) === workspace : null));
    for (const host of new Set(rows.map((x) => x.origin.host))) {
      if (st.importFolders?.some((x) => x.workspace === workspace && x.host === host)) continue;
      const choice = selectedImportFolder(st, host, workspace, rows.filter((f) => f.origin.host === host));
      if (choice) (st.importFolders ??= []).push({ workspace, host, folderId: choice.id });
    }
  }
}

async function changingStorage(user: string): Promise<StorageState> {
  const st = await readStorage(user);
  await rememberChoices(user, st);
  return st;
}

export interface FolderChange {
  before: StorageState;
  after: StorageState;
  publish: (stageOnly?: boolean) => Promise<void>;
  activate: () => void;
  rollback: () => Promise<void>;
}

/** Recover one interrupted setup only while the same revision is still on disk. */
export function restoreFolderPlan(user: string, expectedRevision: string, snapshot: StorageState): Promise<boolean> {
  return chained(user, async () => {
    await rm(stagedFile(user), { force: true });
    if (folderRevision(await readStorage(user)) !== expectedRevision) return false;
    await writeStorage(user, snapshot);
    return true;
  });
}

type Scope = Awaited<ReturnType<typeof scopeOf>>;

function registerRow(st: StorageState, role: FolderPlan["rows"][number]["role"], host: string, p: string, make: boolean, scope: Scope, of: Awaited<ReturnType<typeof projectOf>>): void {
  const { mine: here, workspace } = scope;
  // the same folder on this computer is already another workspace's (Media or Projects): it serves this one too, one row
  // and one marker, so the computer finds it for both (two rows for one folder: the marker names one, the other is never found)
  const twin = workspace && of && role !== "library" ? st.folders.find((f) => !here(f) && f.role === role && f.origin.host === host && f.origin.path === p) : undefined;
  const twinIn = twin && of ? placesOf(twin, of) : null;
  if (twin && twinIn && workspace) {
    if (role === "projects") st.folders = leaveRows(st.folders, (f) => here(f) && f.role === "projects" && f.origin.host === host, workspace, of);
    st.folders = st.folders.map((f) => (f.id === twin.id ? placedIn(f, [...twinIn, workspace]) : f));
    return;
  }
  // one Projects folder per workspace on each computer: the one this computer had is replaced (its files stay); another
  // computer's is never touched (a helper's folder card once took the Mac's own, 2026-11-20)
  // (a row it shares with other workspaces stays theirs)
  if (role === "projects") st.folders = leaveRows(st.folders, (f) => here(f) && f.role === "projects" && f.origin.host === host, workspace, of);
  // the workspace's Exports comes off the folder that had it; with no workspaces there is one Exports folder. One per
  // workspace across computers: Finals and the chat read the workspace's one (exportsOf)
  if (role === "library") {
    // one folder is one Exports record (one marker): another workspace's folder picked here gets this workspace too
    const had = workspace && of && st.folders.find((f) => f.role === "library" && f.origin.host === host && f.origin.path === p);
    const places = had && placesOf(had, of);
    if (had && places) {
      st.folders = exportsTakeOver(st.folders.map((f) => (f === had ? placedIn(f, [...places, workspace]) : f)), had.id, [workspace], of);
      return;
    }
    st.folders = workspace && of ? exportsTakeOver(st.folders, "", [workspace], of) : st.folders.filter((f) => f.role !== "library");
  }
  // the share its drive is on that computer, so another computer can be told how to connect it (never a password)
  const mount = mountOf(p, deviceOf(host)?.report?.machine?.disks);
  // Projects and Exports are made when missing (setup's default may not be there yet); a Media folder only when asked
  // (`make`: setup's default Library folder, made by the computer it is on)
  st.folders.push({ id: randomUUID(), role, name: p.split("/").filter(Boolean).pop() ?? p, origin: { host, path: p }, make: role !== "footage" || make, createdAt: Date.now(), reach: {}, ...(workspace ? { workspace } : {}), ...(mount ? { mount } : {}) });
}

/** Shared registration for Setup, Quick setup and Settings. No row is published during validation. */
export async function withFolderPlan(c: C, plan: FolderPlan, apply: (change: FolderChange) => Promise<Response>, replay?: () => Response | undefined, mode: "setup" | "settings" | "legacy" = "setup"): Promise<Response> {
  const u = c.get("user");
  const user = u.username;
  const legacy = mode === "legacy";
  return chained(user, async () => {
    const prior = replay?.();
    if (prior) return prior;
    if (!plan || !Array.isArray(plan.rows) || typeof plan.host !== "string") return c.json({ error: "Check the folder list" }, 400);
    const [scope, of, before] = await Promise.all([scopeOf(c), projectOf(u), readStorage(user)]);
    const { mine: here, workspace } = scope;
    const requested = c.req.header("x-ct-workspace");
    if (!legacy && requested && requested !== workspace) return c.json({ error: "Workspace not found" }, 400);
    // A folder-only save has one atomic file, so its last receipt can live in the same snapshot.
    const receipt = (revision: string) => createHash("sha256").update(JSON.stringify([user, workspace, plan, revision])).digest("hex");
    const revision = folderRevision(before);
    if (mode === "settings" && before.lastFolderSave === receipt(revision)) return c.json({ ...shown(before, here, user, scope.named), revision });
    if (plan.expectedRevision !== undefined && plan.expectedRevision !== revision) {
      return c.json({ error: "Folders changed. Reload and review the folders." }, 409);
    }
    const asked = plan.host;
    const host = asked === THIS_COMPUTER ? (listDevices((d) => d.owner === user && isThisMachine(d.id))[0]?.id ?? asked) : asked;
    if ((host || plan.rows.length || plan.preferredPath !== undefined) && !(thisComputer(c, host) || mine(c, host))) {
      return c.json({ error: "Needs a computer and a folder" }, 400);
    }
    const local = asked === THIS_COMPUTER || (!!host && isThisMachine(host));
    const normalize = (raw: string) => {
      const full = local && (raw === "~" || raw.startsWith("~/")) ? path.join(os.homedir(), raw.slice(1)) : raw;
      return path.posix.normalize(full.normalize("NFC")).replace(/(.)\/+$/, "$1");
    };
    const after = structuredClone(before);
    await rememberChoices(user, after);
    const paths = new Set<string>();
    const roles = new Set<string>();
    let pendingSources = 0;
    for (const row of plan.rows) {
      if (!row || !okFolderPath(row.path) || !["footage", "library", "projects"].includes(row.role) || (row.make !== undefined && typeof row.make !== "boolean")) {
        return c.json({ error: "Needs a computer and a folder" }, 400);
      }
      const { role } = row;
      const p = normalize(row.path);
      if (paths.has(p) || (role !== "footage" && roles.has(role))) return c.json({ error: "Choose a separate folder for each use" }, 400);
      paths.add(p);
      roles.add(role);
      const all = after.folders.filter((f) => f.origin.host === host);
      const exists = all.some((f) => here(f) && f.role === role && normalize(f.origin.path) === p);
      if (exists && !legacy) continue;
      if (!legacy && all.some((f) => f.role !== role && normalize(f.origin.path) === p)) return c.json({ error: "Choose a separate folder for each use" }, 400);
      if (role === "footage") {
        const outer = all.find((f) => here(f) && f.role === "footage" && readsInto(p, f.origin.path));
        if (outer) return c.json({ error: `That folder is already in ${outer.name}` }, 400);
        const owner = all.find((f) => f.role === "footage" ? !here(f) && readsInto(p, f.origin.path) : inside(p, f.origin.path) !== null);
        if (owner) return c.json({ error: await insideLine(u, owner, of) }, 400);
        if (!legacy && all.some((f) => f.role === "footage" && readsInto(f.origin.path, p))) return c.json({ error: "That folder contains another Source media folder" }, 400);
        if (row.make && local && !!inside(p, path.join(os.homedir(), "Movies", "Creator Toolset"))) {
          try {
            await mkdir(p, { recursive: true });
          } catch {
            return c.json({ error: "That folder could not be made on this computer" }, 400);
          }
        }
        if (asked === THIS_COMPUTER || readHere(user, host)) {
          const refused = await watchIn(user, p, workspace ?? "", pendingSources);
          if (refused) return c.json({ error: refused }, 400);
          pendingSources++;
        }
      } else if (!legacy && all.some((f) => f.role === "footage" && inside(f.origin.path, p) !== null)) {
        return c.json({ error: "Choose a folder outside Source media" }, 400);
      }
      if (exists) return c.json({ error: "That folder is already there" }, 400);
      registerRow(after, role, host, p, row.make === true, scope, of);
    }
    after.folders = mediaFolders(after.folders);
    if (plan.preferredPath !== undefined) {
      if (!okFolderPath(plan.preferredPath)) return c.json({ error: "Choose a Source media folder for imports" }, 400);
      const p = normalize(plan.preferredPath);
      const source = after.folders.find((f) => here(f) && f.role === "footage" && f.origin.host === host && normalize(f.origin.path) === p);
      if (!source) return c.json({ error: "Choose a Source media folder on this computer" }, 400);
      const choice = after.importFolders?.find((x) => x.workspace === (workspace ?? "") && x.host === host);
      if (choice) choice.folderId = source.id;
      else (after.importFolders ??= []).push({ workspace: workspace ?? "", host, folderId: source.id });
    }
    await rememberChoices(user, after);
    const changed = revision !== folderRevision(after);
    if (changed) after.folderVersion = (before.folderVersion ?? 0) + 1;
    if (mode === "settings" && changed) after.lastFolderSave = receipt(folderRevision(after));
    let staged = false;
    let published = false;
    // Setup calls activate immediately before COMMIT, without an await in between. Synchronous readers
    // (editor and task placement) continue to read the previous file throughout validation and staging.
    const activate = () => {
      if (!staged) return;
      renameSync(stagedFile(user), file(user));
      staged = false;
      published = true;
    };
    const publish = async (stageOnly = false) => {
      if (!changed || published || staged) return;
      pending.set(user, before);
      if (stageOnly) {
        await writeJsonAtomic(stagedFile(user), after, 2);
        staged = true;
      } else {
        await writeStorage(user, after);
        published = true;
      }
    };
    const rollback = async () => {
      if (staged) await rm(stagedFile(user), { force: true });
      staged = false;
      if (published) await writeStorage(user, before);
      published = false;
    };
    let response: Response;
    try {
      response = await apply({ before, after, publish, activate, rollback });
      if (!response.ok) await rollback();
    } finally {
      pending.delete(user);
      if (staged) await rm(stagedFile(user), { force: true });
    }
    if (published) {
      if (roles.has("footage")) refreshFootage(user, host);
      for (const role of roles) folderMade(user, role, workspace, host);
    }
    return response;
  });
}

async function saveFolders(c: C, plan: FolderPlan, legacy: boolean): Promise<Response> {
  const u = c.get("user");
  const scope = await scopeOf(c);
  return withFolderPlan(c, plan, async ({ after, publish }) => {
    await publish();
    return c.json({ ...shown(after, scope.mine, u.username, scope.named), revision: folderRevision(after) });
  }, undefined, legacy ? "legacy" : "settings");
}

storageApp.post("/plan", async (c) => {
  const plan = await c.req.json<FolderPlan>().catch(() => null);
  if (!plan?.expectedRevision) return c.json({ error: "Load folders first" }, 400);
  if (plan.preferredPath !== undefined && !mayChange(c.get("user"), "media")) return c.json({ error: "This Media Library is read-only" }, 403);
  return saveFolders(c, plan, false);
});

/**
 * Which of the account's workspaces a Media or Exports folder is in: `workspaces`, one or more, or null for every
 * workspace (`workspace`, one id or null, from before). An Exports folder takes them off the one that had them (exportsTakeOver).
 * On this computer the Library of each workspace it is now in starts reading it (refused with the reason when the
 * folder is not there now), and the one it left stops. Finished videos stays one folder per workspace: never moved.
 */
storageApp.patch("/folders/:id", async (c) => {
  const u = c.get("user");
  const user = u.username;
  const id = c.req.param("id");
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const asked = b && "workspaces" in b ? b.workspaces : b?.workspace === null ? null : [b?.workspace];
  const to = asked === null ? null : Array.isArray(asked) && asked.every((w) => typeof w === "string" && w) ? [...new Set(asked as string[])] : [];
  const of = await projectOf(u);
  if (!of || to?.length === 0) return c.json({ error: "Workspace not found" }, 400);
  for (const w of to ?? []) if (!(await inProjectOf(u, w))) return c.json({ error: "Workspace not found" }, 400);
  const { mine: here, named } = await scopeOf(c);
  const before = (await readStorage(user)).folders;
  const f = before.find((x) => x.id === id);
  if (!f) return c.json({ error: "Not found" }, 404);
  if (f.role === "finals") return c.json({ error: "Finals is one folder per workspace" }, 400);
  const moved = (list: StorageFolder[]) => {
    const out = list.map((x) => (x.id === id ? placedIn(x, to) : x));
    return f.role === "library" ? exportsTakeOver(out, id, to, of) : out;
  };
  const clash = (list: StorageFolder[]) =>
    list.some((x) => {
      if (x.id === id || x.role !== f.role || x.origin.host !== f.origin.host || x.origin.path !== f.origin.path) return false;
      const in_ = placesOf(x, of);
      return !to || !in_ || in_.some((w) => to.includes(w));
    });
  if (clash(before)) return c.json({ error: "That folder is already there" }, 400);
  const watched = f.role === "footage" && readHere(user, f.origin.host);
  const was = watched ? await readersOf(user, of, before, f.origin) : new Set<string>();
  const now = watched ? await readersOf(user, of, moved(before), f.origin) : new Set<string>();
  for (const ws of now) {
    const refused = was.has(ws) ? null : await watchIn(user, f.origin.path, ws);
    if (refused) return c.json({ error: refused }, 400);
  }
  const out = await chained(user, async () => {
    const st = await changingStorage(user);
    if (!st.folders.some((x) => x.id === id) || clash(st.folders)) return null;
    st.folders = moved(st.folders);
    await writeStorage(user, st);
    return st;
  });
  if (!out) return c.json({ error: "Not found" }, 404);
  await unwatch(user, f.origin.path, was, now);
  if (f.role === "footage") refreshFootage(user, f.origin.host);
  return c.json(shown(out, here, user, named));
});

/**
 * PUT /api/devices/storage/folders/:id/leave-out {leaveOut: string[]}: the names of folders inside a Media folder, at any
 * depth, whose files the Media Library leaves out (contracts/storage.ts notFootage); [] leaves out nothing more. The
 * account's own folder only. Nothing on disk changes: its computer's next scan applies it (or this server's own watch),
 * and a clip indexed from there before leaves through the trash unless a copy of it is found elsewhere (library/report.ts
 * settleLeft); taking a name off brings none back. Returns the folder list like the other routes here.
 */
storageApp.put("/folders/:id/leave-out", async (c) => {
  const user = c.get("user").username;
  const id = c.req.param("id");
  // a list an inner folder's was merged into (lib/storage.ts mediaFolders) may hold more than LEAVE_OUT_MAX: kept, never grown
  const had = (await readStorage(user)).folders.find((x) => x.id === id)?.leaveOut?.length ?? 0;
  const max = Math.max(had, LEAVE_OUT_MAX);
  const names = parseLeaveOut(((await c.req.json().catch(() => null)) as { leaveOut?: unknown } | null)?.leaveOut, max);
  if (!names) return c.json({ error: `Folder names only, at most ${max}` }, 400);
  const out = await chained(user, async () => {
    const st = await readStorage(user);
    const f = st.folders.find((x) => x.id === id && x.role === "footage");
    if (!f) return null;
    if (names.length) f.leaveOut = names;
    else delete f.leaveOut;
    await writeStorage(user, st);
    return st;
  });
  if (!out) return c.json({ error: "Not found" }, 404);
  refreshFootage(user, out.folders.find((f) => f.id === id)!.origin.host);
  const { mine: here, named } = await scopeOf(c);
  return c.json(shown(out, here, user, named));
});

/**
 * POST /api/devices/storage/folders/:id/re-point {path}: the folder moved or was renamed on its computer, and the person
 * picked where it is now (the Mac's folder picker). Same computer, new path; its state there is cleared ("Not checked
 * yet") and its place rows turn unchecked until that computer's next report lists it. A folder this server reads itself
 * moves on the watch list too. Returns the folder list like the other routes here.
 */
storageApp.post("/folders/:id/re-point", async (c) => {
  const u = c.get("user");
  const user = u.username;
  const id = c.req.param("id");
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const raw = b?.path;
  // the folder's own computer's path, whole ("~" is a home folder this server cannot say for another computer)
  if (!okFolderPath(raw) || raw.startsWith("~")) return c.json({ error: "Needs a folder" }, 400);
  const p = raw.normalize("NFC").replace(/(.)\/+$/, "$1");
  const { mine: here, named } = await scopeOf(c);
  const before = (await readStorage(user)).folders;
  const f = before.find((x) => x.id === id);
  if (!f) return c.json({ error: "Not found" }, 404);
  if (f.origin.path === p) return c.json(shown({ folders: before }, here, user, named));
  if (before.some((x) => x.id !== id && x.role === f.role && x.origin.host === f.origin.host && x.origin.path === p)) return c.json({ error: "That folder is already there" }, 400);
  const watched = f.role !== "library" && f.role !== "finals" && readHere(user, f.origin.host);
  const of = watched ? await projectOf(u) : null;
  const was = watched ? await readersOf(user, of, before, f.origin) : new Set<string>();
  for (const ws of was) {
    const refused = await watchIn(user, p, ws);
    if (refused) return c.json({ error: refused }, 400);
  }
  const out = await chained(user, async () => {
    const st = await readStorage(user);
    const i = st.folders.findIndex((x) => x.id === id);
    if (i < 0) return null;
    const previous = st.folders[i]!;
    if (previous.origin.path !== f.origin.path || previous.origin.host !== f.origin.host) return null;
    // Reports, access errors and share addresses belonged to the old path. Retain the marker id.
    const { folderState: _s, checkedAt: _c, mountPath: _m, mount: _a, error: _e, ...rest } = previous;
    const mount = mountOf(p, deviceOf(f.origin.host)?.report?.machine?.disks);
    st.folders[i] = { ...rest, name: p.split("/").filter(Boolean).pop() ?? p, origin: { ...rest.origin, path: p }, reach: {}, ...(mount ? { mount } : {}) };
    await writeStorage(user, st);
    return st;
  });
  if (!out) return c.json({ error: "Not found" }, 404);
  libraryDb().prepare("UPDATE version_places SET state = 'unchecked' WHERE device = ? AND folder_id = ? AND state <> 'unchecked'").run(f.origin.host, id);
  if (watched) {
    await unwatch(user, f.origin.path, was, await readersOf(user, of, out.folders, f.origin));
    scanSoon();
  } else if (f.role === "footage") notifyReader(f.origin.host);
  return c.json(shown(out, here, user, named));
});

/** Forget a folder (its marker files stay where they are). One other workspaces share stays theirs: this one leaves it. */
storageApp.delete("/folders/:id", async (c) => {
  const u = c.get("user");
  const user = u.username;
  const id = c.req.param("id");
  const { mine: here, named, workspace } = await scopeOf(c);
  const of = workspace ? await projectOf(u) : null;
  const out = await chained(user, async () => {
    const st = await changingStorage(user);
    const gone = st.folders.find((f) => f.id === id);
    if (!gone) return null;
    const before = st.folders;
    st.folders = leaveRows(st.folders, (f) => f === gone, workspace, of);
    await writeStorage(user, st);
    return { st, gone, before };
  });
  if (!out) return c.json({ error: "Not found" }, 404);
  // another workspace may read the same folder: its Library keeps it on the watch list
  if (out.gone.role !== "library" && out.gone.role !== "finals" && readHere(user, out.gone.origin.host)) {
    const of = await projectOf(u);
    await unwatch(user, out.gone.origin.path, await readersOf(user, of, out.before, out.gone.origin), await readersOf(user, of, out.st.folders, out.gone.origin));
  }
  if (out.gone.role === "footage") refreshFootage(user, out.gone.origin.host);
  return c.json(shown(out.st, here, user, named));
});
