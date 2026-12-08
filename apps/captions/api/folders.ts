import { Hono, type Context } from "hono";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AuthVars } from "./auth";
import { FOLDER_TOOLS, isFolderTool, SHAREABLE_TOOLS, type FolderTool, type ToolFolder, type ToolFolders } from "../contracts/folders";
import { env } from "./lib/env";
import { currentWorkspaceId, inCurrentWorkspace } from "./lib/workspace-scope";
import { writeJsonAtomic } from "./lib/write-json";

/**
 * Folders for the tools with none of their own (contracts/folders.ts): $DATA_DIR/folders/<tool>/<username>.json holds
 * one person's folders in that tool and which of their items is in which. The items are never written: deleting an item
 * leaves a line here that no list shows, and a folder only lists what the tool lists. A folder can sit in a folder.
 * Deleting a folder keeps what was in it: its items and its folders move up one level.
 */
export const foldersApp = new Hono<{ Variables: AuthVars }>();

const USER = /^[a-zA-Z0-9._-]{1,64}$/;
const ITEM = /^[\w.-]{1,80}$/;
const MAX_FOLDERS = 1000;
const MAX_MOVE = 500;

const fileOf = (tool: FolderTool, username: string) => path.join(env.dataDir, "folders", tool, `${username}.json`);

/* ---- Share-token SQLite index ($DATA_DIR/folders/share-index.db) ---- */

const SHARE_INDEX_SCHEMA = `
  CREATE TABLE IF NOT EXISTS folder_shares (
    tool      TEXT NOT NULL,
    token     TEXT NOT NULL,
    username  TEXT NOT NULL,
    folder_id TEXT NOT NULL,
    PRIMARY KEY (tool, token)
  );
  CREATE INDEX IF NOT EXISTS idx_folder_shares_user ON folder_shares(tool, username);
  CREATE TABLE IF NOT EXISTS folder_index_files (
    tool     TEXT NOT NULL,
    username TEXT NOT NULL,
    mtime_ms REAL NOT NULL DEFAULT 0,
    size     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tool, username)
  );
  CREATE TABLE IF NOT EXISTS folder_index_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

let shareIndexDbHandle: DatabaseSync | null = null;
let shareIndexDbPath: string | null = null;
const dirtyTools = new Set<FolderTool>();
const dirtyToolGen = new Map<FolderTool, number>();
const dirtyToolUsers = new Map<FolderTool, Set<string>>();
const shareRecoveryTimers = new Map<FolderTool, ReturnType<typeof setTimeout>>();

export function scheduleToolShareIndexRecovery(tool: FolderTool): void {
  if (shareRecoveryTimers.has(tool)) return;
  const targetDataDir = env.dataDir;
  const timer = setTimeout(() => {
    shareRecoveryTimers.delete(tool);
    if (!dirtyTools.has(tool) || env.dataDir !== targetDataDir) return;
    void backfillToolShareIndex(tool).catch(() => {});
  }, 50);
  timer.unref?.();
  shareRecoveryTimers.set(tool, timer);
}

function shareIndexDb(): DatabaseSync {
  const target = path.join(env.dataDir, "folders", "share-index.db");
  if (!shareIndexDbHandle || shareIndexDbPath !== target) {
    closeFolderShareIndex();
    mkdirSync(path.dirname(target), { recursive: true });
    const db = new DatabaseSync(target);
    try {
      chmodSync(target, 0o600);
    } catch {
      /* ignore on filesystems without POSIX permissions */
    }
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec(SHARE_INDEX_SCHEMA);
    shareIndexDbHandle = db;
    shareIndexDbPath = target;
  }
  return shareIndexDbHandle;
}

/** Closes the cached share-index handle (used in tests simulating cold restarts or DATA_DIR changes). */
export function closeFolderShareIndex(): void {
  for (const timer of shareRecoveryTimers.values()) clearTimeout(timer);
  shareRecoveryTimers.clear();
  dirtyTools.clear();
  dirtyToolUsers.clear();
  if (shareIndexDbHandle) {
    try {
      shareIndexDbHandle.close();
    } catch {
      /* already closed */
    }
    shareIndexDbHandle = null;
    shareIndexDbPath = null;
  }
}

function replaceUserSharesInIndex(
  tool: FolderTool,
  username: string,
  data: ToolFolders,
): void {
  const db = shareIndexDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM folder_shares WHERE tool = ? AND username = ?").run(tool, username);
    const ins = db.prepare(`
      INSERT INTO folder_shares (tool, token, username, folder_id)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(tool, token) DO UPDATE SET username = excluded.username, folder_id = excluded.folder_id
    `);
    for (const f of data.folders) {
      if (typeof f.share === "string" && SHARE_TOKEN.test(f.share)) {
        ins.run(tool, f.share, username, f.id);
      }
    }
    db.prepare(`
      INSERT OR IGNORE INTO folder_index_files (tool, username, mtime_ms, size)
      VALUES (?, ?, 0, 0)
    `).run(tool, username);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
}

const inflightShareBackfills = new Map<string, Promise<void>>();

export async function backfillToolShareIndex(tool: FolderTool): Promise<void> {
  const key = `${path.join(env.dataDir, "folders", "share-index.db")}:${tool}`;
  const existing = inflightShareBackfills.get(key);
  if (existing) return existing;

  const task = (async () => {
    const gen = dirtyToolGen.get(tool) ?? 0;
    const forcedUsers = new Set(dirtyToolUsers.get(tool) ?? []);
    const db = shareIndexDb();
    const dir = path.join(env.dataDir, "folders", tool);
    const files = await readdir(dir).catch(() => [] as string[]);
    const seenOnDisk = new Set<string>();
    const updated: { username: string; data: ToolFolders }[] = [];
    let unreadableForced = false;
    for (const file of files) {
      const username = file.endsWith(".json") ? file.slice(0, -5) : "";
      if (!USER.test(username)) continue;
      seenOnDisk.add(username);
      // one person's unreadable file must not hide everyone else's shared folders
      const data = await read(tool, username).catch(() => null);
      if (!data) {
        if (forcedUsers.has(username)) unreadableForced = true;
        continue;
      }
      updated.push({ username, data });
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      const hasFile = db.prepare("SELECT 1 FROM folder_index_files WHERE tool = ? AND username = ?");
      const delShares = db.prepare("DELETE FROM folder_shares WHERE tool = ? AND username = ?");
      const delFile = db.prepare("DELETE FROM folder_index_files WHERE tool = ? AND username = ?");
      const insShare = db.prepare(`
        INSERT INTO folder_shares (tool, token, username, folder_id)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(tool, token) DO UPDATE SET username = excluded.username, folder_id = excluded.folder_id
      `);
      const insFile = db.prepare(`
        INSERT OR IGNORE INTO folder_index_files (tool, username, mtime_ms, size)
        VALUES (?, ?, 0, 0)
      `);
      for (const u of forcedUsers) {
        if (!seenOnDisk.has(u)) {
          delShares.run(tool, u);
          delFile.run(tool, u);
        }
      }
      for (const item of updated) {
        // Skip users already written live via replaceUserSharesInIndex unless marked dirty from an earlier failed write.
        if (!forcedUsers.has(item.username) && hasFile.get(tool, item.username)) continue;
        delShares.run(tool, item.username);
        for (const f of item.data.folders) {
          if (typeof f.share === "string" && SHARE_TOKEN.test(f.share)) {
            insShare.run(tool, f.share, item.username, f.id);
          }
        }
        insFile.run(tool, item.username);
      }
      // a write that failed during this backfill keeps the tool dirty; an unreadable file is left unindexed, so it does not
      // (its lookups scan the disk) and the startup flag stays unset so the next startup backfill reads it again
      const clean = (dirtyToolGen.get(tool) ?? 0) === gen;
      if (clean && !unreadableForced) {
        db.prepare(
          "INSERT INTO folder_index_meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
        ).run(`bootstrapped:${tool}`);
      }
      db.exec("COMMIT");
      if (clean) {
        const pending = dirtyToolUsers.get(tool);
        if (pending) {
          for (const u of forcedUsers) pending.delete(u);
          if (pending.size === 0) dirtyToolUsers.delete(tool);
        }
        dirtyTools.delete(tool);
      } else if (dirtyTools.has(tool)) {
        scheduleToolShareIndexRecovery(tool);
      }
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  })();

  inflightShareBackfills.set(key, task);
  try {
    await task;
  } finally {
    if (inflightShareBackfills.get(key) === task) inflightShareBackfills.delete(key);
  }
}

async function ensureToolShareIndexBackfilled(tool: FolderTool): Promise<void> {
  const flag = shareIndexDb()
    .prepare("SELECT value FROM folder_index_meta WHERE key = ?")
    .get(`bootstrapped:${tool}`) as { value: string } | undefined;
  if (flag?.value === "1") return;
  await backfillToolShareIndex(tool);
}

/** One-time startup backfill for shareable folder tools so GET share lookups stay strictly read-only. */
export async function initFolderShareIndexes(): Promise<void> {
  for (const tool of SHAREABLE_TOOLS) {
    await ensureToolShareIndexBackfilled(tool);
  }
}

// only a missing file is an empty list: any other read error, or a file that is not JSON, throws, so change() never saves
// an empty list over the person's folders
export async function read(tool: FolderTool, username: string): Promise<ToolFolders> {
  const raw = await readFile(fileOf(tool, username), "utf-8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return "{}";
    throw e;
  });
  const v = JSON.parse(raw) as Partial<ToolFolders>;
  return { folders: Array.isArray(v.folders) ? v.folders : [], items: v.items && typeof v.items === "object" ? v.items : {} };
}

async function save(tool: FolderTool, username: string, data: ToolFolders) {
  const file = fileOf(tool, username);
  await writeJsonAtomic(file, data);
  if (SHAREABLE_TOOLS.includes(tool)) {
    try {
      replaceUserSharesInIndex(tool, username, data);
      dirtyToolUsers.get(tool)?.delete(username);
      if (dirtyTools.has(tool)) scheduleToolShareIndexRecovery(tool);
    } catch (err) {
      dirtyTools.add(tool);
      dirtyToolGen.set(tool, (dirtyToolGen.get(tool) ?? 0) + 1);
      let users = dirtyToolUsers.get(tool);
      if (!users) {
        users = new Set();
        dirtyToolUsers.set(tool, users);
      }
      users.add(username);
      try {
        const db = shareIndexDb();
        db.prepare("DELETE FROM folder_index_meta WHERE key = ?").run(`bootstrapped:${tool}`);
        db.prepare("DELETE FROM folder_index_files WHERE tool = ? AND username = ?").run(tool, username);
      } catch {
        /* best effort: dirtyTools keeps lookups falling back to disk */
      }
      scheduleToolShareIndexRecovery(tool);
      console.warn(`[folders] failed to update share index for ${tool}/${username}: ${(err as Error).message}`);
    }
  }
}

// one writer per file: every change reads, changes and writes the whole file. Exported for a plug-in that files its own
// items server-side (the studio's Editor puts each version of a video in that video's folder)
export { change as changeFolders };
const locks = new Map<string, Promise<unknown>>();
function change<T>(tool: FolderTool, username: string, fn: (d: ToolFolders) => T | Response): Promise<T | Response> {
  const key = `${tool}/${username}`;
  const next = (locks.get(key) ?? Promise.resolve()).then(async () => {
    const d = await read(tool, username);
    const out = fn(d);
    if (!(out instanceof Response)) await save(tool, username, d);
    return out;
  });
  const settled = next.then(() => undefined, () => undefined);
  locks.set(key, settled);
  void settled.then(() => locks.get(key) === settled && locks.delete(key));
  return next;
}

const nameOf = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 80) : "");
/** Is `id` the folder `parent` or above it? (a folder can't go inside itself) */
function isAbove(d: ToolFolders, parent: string | null, id: string): boolean {
  const seen = new Set<string>();
  for (let p = parent; p && !seen.has(p); p = d.folders.find((f) => f.id === p)?.parentId ?? null) {
    if (p === id) return true;
    seen.add(p);
  }
  return false;
}

// a tool this file serves, and a signed-in person's own file
const guard = async (c: Ctx, next: () => Promise<void>) => {
  if (!isFolderTool(c.req.param("tool")) || !USER.test(c.get("user")?.username ?? "")) return c.json({ error: "Not found" }, 404);
  await next();
};
foldersApp.use("/:tool", guard);
foldersApp.use("/:tool/*", guard);
type Ctx = Context<{ Variables: AuthVars }>;
const ctx = (c: Ctx) => [c.req.param("tool") as FolderTool, c.get("user").username] as const;
const json = async (c: Ctx) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

// GET /api/folders/:tool → { folders, items }: the folders of the workspace the request works in. Only the answer is
// filtered, never read(): change() saves what read() gives, which would drop the other workspaces' folders
foldersApp.get("/:tool", async (c) => {
  const [tool, username] = ctx(c);
  const d = await read(tool, username);
  // every tool here keeps its items per workspace, so its folders are too (a folder of another workspace isn't listed)
  const here = await inCurrentWorkspace(c.get("user"));
  return c.json(here ? { ...d, folders: d.folders.filter((f) => here(f.workspace)) } : d);
});

// POST /api/folders/:tool { name, parentId? } → 201 the folder
foldersApp.post("/:tool", async (c) => {
  const body = await json(c);
  const name = nameOf(body.name);
  if (!name) return c.json({ error: "A name is needed" }, 400);
  const parentId = typeof body.parentId === "string" ? body.parentId : null;
  const workspace = await currentWorkspaceId(c.get("user"));
  const out = await change(...ctx(c), (d) => {
    if (parentId && !d.folders.some((f) => f.id === parentId)) return c.json({ error: "Not found" }, 404);
    if (d.folders.length >= MAX_FOLDERS) return c.json({ error: `${MAX_FOLDERS} folders at most` }, 400);
    const folder: ToolFolder = { id: randomUUID(), name, parentId, createdAt: Date.now(), ...(workspace ? { workspace } : {}) };
    d.folders.push(folder);
    return folder;
  });
  return out instanceof Response ? out : c.json(out, 201);
});

// PATCH /api/folders/:tool/:fid { name?, parentId? } → the folder: rename it, or move it into another (null: the top)
foldersApp.patch("/:tool/:fid", async (c) => {
  const body = await json(c);
  const fid = c.req.param("fid");
  const out = await change(...ctx(c), (d) => {
    const folder = d.folders.find((f) => f.id === fid);
    if (!folder) return c.json({ error: "Not found" }, 404);
    if (body.name !== undefined) {
      const name = nameOf(body.name);
      if (!name) return c.json({ error: "A name is needed" }, 400);
      folder.name = name;
    }
    if (body.parentId !== undefined) {
      const parentId = typeof body.parentId === "string" ? body.parentId : null;
      if (parentId && !d.folders.some((f) => f.id === parentId)) return c.json({ error: "Not found" }, 404);
      if (isAbove(d, parentId, folder.id)) return c.json({ error: "A folder can't go inside itself" }, 409);
      folder.parentId = parentId;
    }
    return folder;
  });
  return out instanceof Response ? out : c.json(out);
});

// DELETE /api/folders/:tool/:fid → gone; what was in it (items and folders) moves up one level
/** The account's folders in every tool kept to a workspace being deleted (lib/workspace-delete.ts), share links with them; the items are each tool's. */
export async function workspaceToolFolders(username: string, has: (ws?: string) => boolean): Promise<{ n: number; drop: () => Promise<void> }> {
  const hit = await Promise.all(FOLDER_TOOLS.map(async (t) => [t, new Set((await read(t, username)).folders.filter((f) => has(f.workspace)).map((f) => f.id))] as const));
  return {
    n: hit.reduce((n, [, ids]) => n + ids.size, 0),
    drop: async () => {
      for (const [t, ids] of hit) {
        if (!ids.size) continue;
        await change(t, username, (d) => {
          d.folders = d.folders.filter((f) => !ids.has(f.id));
          for (const f of d.folders) if (f.parentId && ids.has(f.parentId)) f.parentId = null;
          for (const [item, at] of Object.entries(d.items)) if (ids.has(at)) delete d.items[item];
        });
      }
    },
  };
}

foldersApp.delete("/:tool/:fid", async (c) => {
  const fid = c.req.param("fid");
  const out = await change(...ctx(c), (d) => {
    const folder = d.folders.find((f) => f.id === fid);
    if (!folder) return c.json({ error: "Not found" }, 404);
    for (const f of d.folders) if (f.parentId === fid) f.parentId = folder.parentId;
    for (const [item, at] of Object.entries(d.items)) {
      if (at !== fid) continue;
      if (folder.parentId) d.items[item] = folder.parentId;
      else delete d.items[item];
    }
    d.folders = d.folders.filter((f) => f !== folder);
    return { ok: true };
  });
  return out instanceof Response ? out : c.json(out);
});

// POST /api/folders/:tool/:fid/share → the folder with its link's token (kept if it has one): anyone with the link
// sees it and what is inside, its folders too. DELETE turns the link off; sharing again makes a new one.
foldersApp.post("/:tool/:fid/share", async (c) => {
  const [tool] = ctx(c);
  if (!SHAREABLE_TOOLS.includes(tool)) return c.json({ error: "Not found" }, 404);
  const fid = c.req.param("fid");
  const out = await change(...ctx(c), (d) => {
    const folder = d.folders.find((f) => f.id === fid);
    if (!folder) return c.json({ error: "Not found" }, 404);
    folder.share ??= randomBytes(16).toString("base64url");
    return folder;
  });
  return out instanceof Response ? out : c.json(out);
});
foldersApp.delete("/:tool/:fid/share", async (c) => {
  const fid = c.req.param("fid");
  const out = await change(...ctx(c), (d) => {
    const folder = d.folders.find((f) => f.id === fid);
    if (!folder) return c.json({ error: "Not found" }, 404);
    delete folder.share;
    return folder;
  });
  return out instanceof Response ? out : c.json(out);
});

export const SHARE_TOKEN = /^[A-Za-z0-9_-]{22}$/;

async function scanSharedFolderFromDisk(tool: FolderTool, token: string): Promise<{ username: string; data: ToolFolders; folder: ToolFolder } | null> {
  const files = await readdir(path.join(env.dataDir, "folders", tool)).catch(() => [] as string[]);
  for (const file of files) {
    const username = file.endsWith(".json") ? file.slice(0, -5) : "";
    if (!USER.test(username)) continue;
    // one person's unreadable file must not hide everyone else's shared folders
    const data = await read(tool, username).catch(() => null);
    if (!data) continue;
    const folder = data.folders.find((f) => f.share === token);
    if (folder) return { username, data, folder };
  }
  return null;
}

async function verifyIndexedShare(
  tool: FolderTool,
  username: string,
  token: string,
): Promise<{ username: string; data: ToolFolders; folder: ToolFolder } | null> {
  const data = await read(tool, username).catch(() => null);
  if (!data) return null;
  const folder = data.folders.find((f) => f.share === token);
  return folder ? { username, data, folder } : null;
}

function lookupShareIndexReadOnly(tool: FolderTool, token: string): { username: string | null; bootstrapped: boolean } | null {
  const target = path.join(env.dataDir, "folders", "share-index.db");
  const query = (db: DatabaseSync) => {
    const flag = db
      .prepare("SELECT value FROM folder_index_meta WHERE key = ?")
      .get(`bootstrapped:${tool}`) as { value: string } | undefined;
    const hit = db
      .prepare("SELECT username FROM folder_shares WHERE tool = ? AND token = ?")
      .get(tool, token) as { username: string } | undefined;
    return { username: hit?.username ?? null, bootstrapped: flag?.value === "1" };
  };
  if (shareIndexDbHandle && shareIndexDbPath === target) {
    return query(shareIndexDbHandle);
  }
  if (!existsSync(target)) return null;
  let ro: DatabaseSync | null = null;
  try {
    ro = new DatabaseSync(target, { readOnly: true });
    ro.exec("PRAGMA busy_timeout = 5000;");
    return query(ro);
  } finally {
    if (ro) {
      try {
        ro.close();
      } catch {
        /* already closed */
      }
    }
  }
}

/** The folder a link's token shares, and whose it is. null: no such link (or it was turned off). */
export async function sharedFolder(tool: FolderTool, token: string): Promise<{ username: string; data: ToolFolders; folder: ToolFolder } | null> {
  if (!SHARE_TOKEN.test(token)) return null;
  if (!dirtyTools.has(tool)) {
    try {
      const res = lookupShareIndexReadOnly(tool, token);
      if (res) {
        if (res.username) return await verifyIndexedShare(tool, res.username, token);
        if (res.bootstrapped) return null;
      }
    } catch {
      /* fall through to read-only disk scan if index is unreadable or schema not ready */
    }
  } else {
    scheduleToolShareIndexRecovery(tool);
  }
  return await scanSharedFolderFromDisk(tool, token);
}

/** Is folder `id` the folder `root` or inside it (at any depth)? */
export const isWithin = (d: ToolFolders, root: string, id: string) => isAbove(d, id, root);

// PUT /api/folders/:tool/items { ids, folderId } → { items }: these items into a folder (null: the top)
foldersApp.put("/:tool/items", async (c) => {
  const body = await json(c);
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter((x): x is string => typeof x === "string" && ITEM.test(x)))] : [];
  if (!ids.length || ids.length > MAX_MOVE) return c.json({ error: `Between 1 and ${MAX_MOVE} items` }, 400);
  const folderId = typeof body.folderId === "string" ? body.folderId : null;
  const out = await change(...ctx(c), (d) => {
    if (folderId && !d.folders.some((f) => f.id === folderId)) return c.json({ error: "Not found" }, 404);
    for (const id of ids) {
      if (folderId) d.items[id] = folderId;
      else delete d.items[id];
    }
    return { items: d.items };
  });
  return out instanceof Response ? out : c.json(out);
});
