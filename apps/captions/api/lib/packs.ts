import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PACK_SLOTS, compareVersions, isPackSkillSlot, skillNameKey, type InstalledPack, type Pack, type PackEditorItems, type PackLevel, type PackOrigin, type PackSlot } from "../../contracts/packs";
import { readOfficialPacks } from "../official-packs";
import { packPresetStore, type PresetRecord } from "../presets";
import { findUser } from "../users";
import { env } from "./env";
import { packItemInstaller } from "./plugin";
import { slotSkills } from "./skills";
import { INSTRUCTIONS_MAX } from "./workshop/prompt";
import type { Framework } from "./workshop/types";
import type { ProviderOpts } from "../ai-complete";
import { ask, onComputer } from "../work/on-computer";
import { renameAtomic, writeJsonAtomic } from "./write-json";

/**
 * Installed packs. Install copies a pack's frameworks and caption styles into the person's account with
 * `from: {pack, version}`; the instructions stay here and are added to
 * prompts by `packInstructions`. Update rewrites only untouched copies; remove deletes only untouched copies.
 *
 *   $DATA_DIR/packs/installed/<username>.json   {packs: InstalledPack[], defaultsSeen: string[]}
 *
 * Default packs (DEFAULT_PACKS) are the team's official ones, installed for every account the first time its packs
 * are read, so they shape prompts from day one and can be switched off or swapped for community packs. Accounts made
 * before DEFAULTS_ON_FROM get them switched off: those already had their own setup, and a pack must not change it
 * unasked. A removed default never comes back (`defaultsSeen`); a new default reaches everyone once.
 */

/** The team's packs every account starts with (files in apps/captions/packs/). */
export const DEFAULT_PACKS = ["writing-basics", "editing-basics", "analyzer-basics", "caption-styles-basics", "storytelling-basics"];
/**
 * Defaults whose frameworks every account already has as the Workshop's starter frameworks (seeds.ts): installing
 * one only links the person's own frameworks of the same names, never copies, so nothing doubles and a starter
 * framework they deleted stays deleted.
 */
const ADOPT_ONLY = new Set(["storytelling-basics"]);
/** Accounts created before this get the defaults installed but switched off. */
const DEFAULTS_ON_FROM = Date.UTC(2026, 10, 7, 20);

const ROOT = () => path.join(env.dataDir, "packs");
const installedFile = (username: string) => path.join(ROOT(), "installed", `${username}.json`);
const frameworkFile = (id: string) => path.join(env.dataDir, "workshop", "frameworks", `${id}.json`);
const USER = /^[a-zA-Z0-9._-]{1,64}$/;

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf-8")) as T;
  } catch {
    return null;
  }
}

// one writer per person: install, update, toggle and remove read-modify-write the same file
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
  const settled = next.then(() => undefined, () => undefined);
  locks.set(key, settled);
  void settled.then(() => locks.get(key) === settled && locks.delete(key));
  return next;
}

interface State {
  packs: InstalledPack[];
  defaultsSeen?: string[];
  /** Previous plug-in inputs for recovery if a replacement fails. Never sent to clients. */
  designs?: Record<string, { name: string; item: NonNullable<Pack["designSystems"]>[number] }[]>;
}
async function readState(username: string): Promise<State> {
  const state = await readJson<State>(installedFile(username)) ?? { packs: [] };
  // Older consent did not name a catalog. Show the switch as off until the source is verified.
  for (const p of state.packs) if (!p.catalog && p.autoUpdate) delete p.autoUpdate;
  return state;
}
const saveState = (username: string, state: State) => writeJsonAtomic(installedFile(username), state);

function defaultPackView(pack: Pack, level: PackLevel, on: boolean): InstalledPack {
  const off = !on && (Object.keys(pack.instructions ?? {}).length || pack.skills?.length) ? ["*"] : [];
  return {
    id: pack.id, name: pack.name, version: pack.version, author: pack.author, license: pack.license, description: pack.description,
    ...(pack.niche ? { niche: pack.niche } : {}), ...(pack.homepage ? { homepage: pack.homepage } : {}),
    ...(pack.permissions ? { permissions: pack.permissions } : {}), ...editorItemsOf(pack),
    installedAt: 0, updatedAt: 0, level,
    off,
    instructions: pack.instructions ?? {},
    ...(pack.skills?.length ? { skills: pack.skills } : {}),
    ...(pack.home ? { home: pack.home } : {}),
    items: { frameworks: [], presets: [], designSystems: [] },
    default: true,
  };
}

/**
 * Returns the person's installed packs, including any unseen default packs computed in memory.
 * Strictly read-only: never writes `installed/<username>.json` or copies pack items on read.
 * Default packs are materialized on disk when the account performs a pack write or calls `ensureDefaults`.
 */
export async function listInstalled(username: string): Promise<InstalledPack[]> {
  if (!USER.test(username)) return [];
  const state = await readState(username);
  const seen = new Set(state.defaultsSeen ?? []);
  const unseen = DEFAULT_PACKS.filter((id) => !seen.has(id) && !state.packs.some((p) => p.id === id));
  if (!unseen.length) return state.packs;
  const account = findUser(username);
  if (!account && username !== "local") return state.packs;
  const on = !account || (account.createdAt ?? 0) >= DEFAULTS_ON_FROM;
  const official = readOfficialPacks();
  const extra: InstalledPack[] = [];
  for (const id of unseen) {
    const o = official.find((x) => x.pack.id === id);
    if (!o) continue;
    extra.push(defaultPackView(o.pack, o.level, on));
  }
  return [...state.packs, ...extra];
}

/**
 * Deterministic 16-hex-char preset id for an unseen default pack preset so client GET/DELETE/POST
 * references stay stable before and after the pack is materialized.
 */
const defaultPresetId = (username: string, packId: string, kind: PresetRecord["kind"], name: string) =>
  createHash("sha256").update(`preset:${username}:${packId}:${kind}:${name.toLowerCase()}`).digest("hex").slice(0, 16);

/**
 * Returns starter caption/text presets from any unseen default packs for `username` without writing to disk.
 * Mirrors `listInstalled`'s account visibility check (`account || username === "local"`).
 */
export async function unseenDefaultPresets(username: string): Promise<PresetRecord[]> {
  if (!USER.test(username)) return [];
  const state = await readState(username);
  const seen = new Set(state.defaultsSeen ?? []);
  const unseen = DEFAULT_PACKS.filter((id) => !seen.has(id) && !state.packs.some((p) => p.id === id));
  if (!unseen.length) return [];
  const account = findUser(username);
  if (!account && username !== "local") return [];
  const official = readOfficialPacks();
  const out: PresetRecord[] = [];
  for (const id of unseen) {
    const o = official.find((x) => x.pack.id === id);
    if (!o?.pack.captionStyles?.length) continue;
    const origin: PackOrigin = { pack: o.pack.id, version: o.pack.version };
    for (const s of o.pack.captionStyles) {
      out.push({
        id: defaultPresetId(username, o.pack.id, s.kind, s.name),
        name: s.name,
        kind: s.kind,
        scope: "user",
        owner: username,
        style: s.style,
        createdAt: 0,
        from: origin,
      });
    }
  }
  return out;
}

/**
 * Whether the account has a Resolve pack installed (not delisted): its devices may then take the resolve step. Called on
 * every device claim (about every 15 s), so `listInstalled` stays strictly read-only.
 */
export async function resolveGranted(username: string): Promise<boolean> {
  return (await listInstalled(username)).some((p) => !p.delisted && !!p.resolve?.length);
}

/** Materializes unseen default packs into `state` inside `withLock(username, ...)`. */
async function applyDefaultsInto(state: State, username: string, ids: readonly string[] = DEFAULT_PACKS): Promise<void> {
  const done = new Set(state.defaultsSeen ?? []);
  if (ids.every((id) => done.has(id))) return;
  const account = findUser(username);
  if (!account && username !== "local") return;
  const on = !account || (account.createdAt ?? 0) >= DEFAULTS_ON_FROM;
  const official = readOfficialPacks();
  for (const id of ids) {
    if (done.has(id)) continue;
    const o = official.find((x) => x.pack.id === id);
    // a build without the packs folder tries again next time instead of marking the default as given
    if (!o) continue;
    done.add(id);
    if (state.packs.some((p) => p.id === id)) continue;
    await installInto(state, username, o.pack, o.level, { adopt: ADOPT_ONLY.has(id) }, on);
  }
  state.defaultsSeen = [...done];
}

/** Install the default packs this account hasn't been given yet. Real accounts only (not share-link visitors). */
export async function ensureDefaults(username: string, ids: readonly string[] = DEFAULT_PACKS): Promise<void> {
  const seen = new Set((await readState(username)).defaultsSeen ?? []);
  if (ids.every((id) => seen.has(id))) return;
  const account = findUser(username);
  if (!account && username !== "local") return;
  await withLock(username, async () => {
    const state = await readState(username);
    await applyDefaultsInto(state, username, ids);
    await saveState(username, state);
  });
}

/* ---- Framework owner SQLite index ($DATA_DIR/packs/framework-owner-index.db) ---- */

const FRAMEWORK_INDEX_SCHEMA = `
  CREATE TABLE IF NOT EXISTS framework_owners (
    id       TEXT PRIMARY KEY,
    owner    TEXT NOT NULL,
    mtime_ms REAL NOT NULL DEFAULT 0,
    size     INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_framework_owners_owner ON framework_owners(owner);
  CREATE TABLE IF NOT EXISTS framework_index_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

let fwIndexDbHandle: DatabaseSync | null = null;
let fwIndexDbPath: string | null = null;
let frameworkIndexDirty = false;
let frameworkDirtyGen = 0;
let frameworkRecoveryTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleFrameworkIndexRecovery(): void {
  if (frameworkRecoveryTimer) return;
  const targetDataDir = env.dataDir;
  frameworkRecoveryTimer = setTimeout(() => {
    frameworkRecoveryTimer = null;
    if (!frameworkIndexDirty || env.dataDir !== targetDataDir) return;
    void backfillFrameworkOwnerIndex().catch(() => {});
  }, 50);
  frameworkRecoveryTimer.unref?.();
}

function fwIndexDb(): DatabaseSync {
  const target = path.join(ROOT(), "framework-owner-index.db");
  if (!fwIndexDbHandle || fwIndexDbPath !== target) {
    closeFrameworkOwnerIndex();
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
    db.exec(FRAMEWORK_INDEX_SCHEMA);
    fwIndexDbHandle = db;
    fwIndexDbPath = target;
  }
  return fwIndexDbHandle;
}

/** Closes the cached framework-owner index DB handle (used in tests simulating cold restarts). */
export function closeFrameworkOwnerIndex(): void {
  if (frameworkRecoveryTimer) {
    clearTimeout(frameworkRecoveryTimer);
    frameworkRecoveryTimer = null;
  }
  frameworkIndexDirty = false;
  if (fwIndexDbHandle) {
    try {
      fwIndexDbHandle.close();
    } catch {
      /* already closed */
    }
    fwIndexDbHandle = null;
    fwIndexDbPath = null;
  }
}

function markFrameworkIndexDirty(): void {
  frameworkIndexDirty = true;
  frameworkDirtyGen++;
  try {
    fwIndexDb().prepare("DELETE FROM framework_index_meta WHERE key = 'bootstrapped'").run();
  } catch {
    /* best effort: frameworkIndexDirty keeps reads falling back to disk */
  }
  scheduleFrameworkIndexRecovery();
}

export async function indexFrameworkWrite(id: string, owner: string): Promise<void> {
  try {
    fwIndexDb()
      .prepare(`
        INSERT INTO framework_owners (id, owner, mtime_ms, size)
        VALUES (?, ?, 0, 0)
        ON CONFLICT(id) DO UPDATE SET owner = excluded.owner
      `)
      .run(id, owner);
    if (frameworkIndexDirty) scheduleFrameworkIndexRecovery();
  } catch {
    markFrameworkIndexDirty();
    /* index is an acceleration layer; disk JSON remains authoritative */
  }
}

export function indexFrameworkDelete(id: string): void {
  try {
    const target = path.join(ROOT(), "framework-owner-index.db");
    if (!fwIndexDbHandle && !existsSync(target)) return;
    fwIndexDb().prepare("DELETE FROM framework_owners WHERE id = ?").run(id);
    if (frameworkIndexDirty) scheduleFrameworkIndexRecovery();
  } catch {
    markFrameworkIndexDirty();
    /* index is an acceleration layer; disk JSON remains authoritative */
  }
}

const inflightFrameworkBackfills = new Map<string, Promise<void>>();

async function backfillFrameworkOwnerIndex(): Promise<void> {
  const key = path.join(ROOT(), "framework-owner-index.db");
  const existing = inflightFrameworkBackfills.get(key);
  if (existing) return existing;

  const task = (async () => {
    const gen = frameworkDirtyGen;
    const db = fwIndexDb();
    const dir = path.dirname(frameworkFile("x"));
    const names = await readdir(dir).catch(() => [] as string[]);
    const rows: { id: string; owner: string }[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      const file = path.join(dir, name);
      const fw = await readJson<Framework>(file);
      if (!fw || typeof fw.owner !== "string") continue;
      rows.push({ id, owner: fw.owner });
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const existingRows = db.prepare("SELECT id FROM framework_owners").all() as { id: string }[];
      const del = db.prepare("DELETE FROM framework_owners WHERE id = ?");
      for (const existingRow of existingRows) {
        if (!existsSync(frameworkFile(existingRow.id))) del.run(existingRow.id);
      }
      const ins = db.prepare(`
        INSERT INTO framework_owners (id, owner, mtime_ms, size)
        VALUES (?, ?, 0, 0)
        ON CONFLICT(id) DO UPDATE SET owner = excluded.owner
      `);
      for (const row of rows) {
        if (!existsSync(frameworkFile(row.id))) continue;
        ins.run(row.id, row.owner);
      }
      const clean = frameworkDirtyGen === gen;
      if (clean) {
        db.prepare(
          "INSERT INTO framework_index_meta (key, value) VALUES ('bootstrapped', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
        ).run();
      }
      db.exec("COMMIT");
      if (clean) frameworkIndexDirty = false;
      else if (frameworkIndexDirty) scheduleFrameworkIndexRecovery();
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  })();

  inflightFrameworkBackfills.set(key, task);
  try {
    await task;
  } finally {
    if (inflightFrameworkBackfills.get(key) === task) inflightFrameworkBackfills.delete(key);
  }
}

/** One-time startup backfill for framework ownership so `ownFrameworks` stays strictly read-only. */
export async function initFrameworkIndex(): Promise<void> {
  const flag = fwIndexDb()
    .prepare("SELECT value FROM framework_index_meta WHERE key = 'bootstrapped'")
    .get() as { value: string } | undefined;
  if (flag?.value === "1") return;
  await backfillFrameworkOwnerIndex();
}

async function scanOwnFrameworksFromDisk(username: string): Promise<Framework[]> {
  const dir = path.dirname(frameworkFile("x"));
  const names = await readdir(dir).catch(() => [] as string[]);
  const all = await Promise.all(names.filter((n) => n.endsWith(".json")).map((n) => readJson<Framework>(path.join(dir, n))));
  return all.filter((f): f is Framework => f?.owner === username);
}

function lookupOwnedFrameworkIdsReadOnly(username: string): { ids: string[]; bootstrapped: boolean } | null {
  const target = path.join(ROOT(), "framework-owner-index.db");
  const query = (db: DatabaseSync) => {
    const flag = db
      .prepare("SELECT value FROM framework_index_meta WHERE key = 'bootstrapped'")
      .get() as { value: string } | undefined;
    if (flag?.value !== "1") return { ids: [], bootstrapped: false };
    const rows = db.prepare("SELECT id FROM framework_owners WHERE owner = ?").all(username) as { id: string }[];
    return { ids: rows.map((r) => r.id), bootstrapped: true };
  };
  if (fwIndexDbHandle && fwIndexDbPath === target) {
    return query(fwIndexDbHandle);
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

/**
 * Loads all Workshop frameworks owned by `username` using the SQLite owner index.
 * Strictly read-only: never creates or writes `framework-owner-index.db` on read.
 * Before startup `initFrameworkIndex()` completes, falls back to a read-only disk scan.
 */
export async function ownFrameworks(username: string): Promise<Framework[]> {
  const dir = path.dirname(frameworkFile("x"));
  if (!frameworkIndexDirty) {
    try {
      const res = lookupOwnedFrameworkIdsReadOnly(username);
      if (res?.bootstrapped) {
        const out: Framework[] = [];
        for (const id of res.ids) {
          const fw = await readJson<Framework>(path.join(dir, `${id}.json`));
          if (fw?.owner === username) out.push(fw);
        }
        return out;
      }
    } catch {
      /* fall through to read-only disk scan if index is unreadable or schema not ready */
    }
  } else {
    scheduleFrameworkIndexRecovery();
  }
  return await scanOwnFrameworksFromDisk(username);
}

/** The editor items a pack carries, kept on its installed record: the record is the person's copy, so it is what they see and change. */
const editorItemsOf = (p: PackEditorItems): PackEditorItems => ({
  ...(p.grades ? { grades: p.grades } : {}), ...(p.voiceMixes ? { voiceMixes: p.voiceMixes } : {}),
  ...(p.sfxSets ? { sfxSets: p.sfxSets } : {}), ...(p.resolve ? { resolve: p.resolve } : {}),
  ...(p.editorDefaults ? { editorDefaults: p.editorDefaults } : {}),
});

const untouched = (f: Framework | null, pack: string): boolean => !!f && f.from?.pack === pack && f.updatedAt === f.createdAt;
const presetMatches = (p: PresetRecord, pack: string) => p.from?.pack === pack;

export interface InstallResult {
  installed: InstalledPack;
  /** Copies the person had edited: left as they are (update) or kept (remove). */
  kept: number;
}

export interface InstallOptions {
  source?: InstalledPack["source"];
  catalog?: InstalledPack["catalog"];
  /** Only these projects; missing or empty = every project. */
  projectIds?: string[];
  /** Link the person's frameworks of the same names instead of copying the pack's (ADOPT_ONLY). */
  adopt?: boolean;
  /** An admin's install: the items only an admin may put in place (design systems) go in. */
  admin?: boolean;
}

/**
 * Install a checked pack (contracts/packs.ts `checkPack`), or update it when the same id is already installed:
 * untouched copies are replaced by the new version's, edited ones stay as the person left them, and copies the new
 * version dropped go if untouched. The pack's on/off and project choices carry over.
 */
async function ensureDefaultIfTarget(state: State, username: string, id: string): Promise<void> {
  if (!state.packs.some((p) => p.id === id) && DEFAULT_PACKS.includes(id) && !(state.defaultsSeen ?? []).includes(id)) {
    await applyDefaultsInto(state, username, [id]);
  }
}

export function installPack(username: string, pack: Pack, level: PackLevel, o: InstallOptions = {}): Promise<InstallResult> {
  if (!USER.test(username)) throw new Error("Bad user");
  return withLock(username, async () => {
    const state = await readState(username);
    await ensureDefaultIfTarget(state, username, pack.id);
    return installInto(state, username, pack, level, o);
  });
}

type Catalog = NonNullable<InstalledPack["catalog"]>;

export function sameListing(prev: InstalledPack, pack: Pack, catalog: Catalog) {
  if (prev.source === "file" || prev.id !== pack.id) return false;
  if (prev.catalog) return prev.catalog.site === catalog.site && prev.catalog.publisher === catalog.publisher;
  return prev.author === pack.author || (!!prev.default && !prev.skills?.length);
}

/** Recheck the version and consent inside the writer lock after waiting for the catalog. */
export function installCatalogPack(username: string, pack: Pack, catalog: Catalog, admin: boolean,
  request: { from: string; automatic: boolean } | { projectIds?: string[] }) {
  return withLock(username, async () => {
    const state = await readState(username);
    await ensureDefaultIfTarget(state, username, pack.id);
    const prev = state.packs.find(p => p.id === pack.id);
    const options = { source: "catalog" as const, admin, catalog };
    if (!("from" in request)) {
      if (prev) return null;
      return installInto(state, username, pack, 0, { ...options, projectIds: request.projectIds });
    }
    if (!prev || !sameListing(prev, pack, catalog) || prev.version !== request.from || compareVersions(pack.version, prev.version) <= 0) return null;
    if (request.automatic && (!prev.catalog || !prev.autoUpdate || prev.delisted || !prev.skills?.length)) return null;
    return installInto(state, username, pack, 0, options);
  });
}

export function setPackAutoUpdate(username: string, id: string, from: string, on: boolean, verified?: { pack: Pack; catalog: Catalog }) {
  return withLock(username, async () => {
    const state = await readState(username);
    const pack = state.packs.find(p => p.id === id);
    if (!pack?.skills?.length || pack.source === "file" || pack.version !== from || (on && pack.delisted)) return null;
    if (on) {
      if (!verified || !sameListing(pack, verified.pack, verified.catalog)) return null;
      pack.catalog = verified.catalog;
      pack.source = "catalog";
    }
    pack.autoUpdate = on;
    await saveState(username, state);
    return pack;
  });
}

/** Preserve references from saved styles and switches. Older packs had only names, so match exact
 * names first and infer a rename only for a single unmatched pair within the same tool. */
function installedSkills(next: NonNullable<Pack["skills"]>, previous: InstalledPack["skills"] = []) {
  const left = new Set(previous);
  const matches = new Map<typeof next[number], typeof previous[number]>();
  for (const by of ["id", "name", "rename"] as const) {
    for (const s of next) {
      if (matches.has(s)) continue;
      const candidates = [...left].filter(old => old.slot === s.slot);
      const old = candidates.find(old => {
        if (by === "id") return s.id && old.id === s.id;
        if (old.id && s.id) return false;
        if (by === "name") return skillNameKey(old.name) === skillNameKey(s.name);
        return candidates.length === 1 && next.filter(n => n.slot === s.slot && !matches.has(n)).length === 1;
      });
      if (old) {
        matches.set(s, old);
        left.delete(old);
      }
    }
  }
  const used = new Set(previous.map(old => old.localKey ?? skillNameKey(old.name)));
  return next.map(s => {
    const old = matches.get(s);
    let localKey = old ? old.localKey ?? skillNameKey(old.name) : s.id ?? skillNameKey(s.name);
    if (!old && used.has(localKey)) localKey = randomUUID();
    used.add(localKey);
    return { ...s, localKey };
  });
}

/** The install itself, inside the person's lock: copies the items and puts the record into `state.packs`. */
async function installInto(state: State, username: string, pack: Pack, level: PackLevel, o: InstallOptions, defaultOn?: boolean): Promise<InstallResult> {
  const undo: (() => Promise<unknown>)[] = [];
  const backups: string[] = [];
  try {
    const all = state.packs;
    const prev = all.find((p) => p.id === pack.id);
    const origin: PackOrigin = { pack: pack.id, version: pack.version };
    const now = Date.now();
    let kept = 0;

    // Prepare the new copies before moving any untouched framework out of the way.
    const frameworks: string[] = [];
    const replacing = new Set<string>();
    for (const id of prev?.items.frameworks ?? []) {
      const f = await readJson<Framework>(frameworkFile(id));
      if (f?.owner !== username) continue;
      if (untouched(f, pack.id)) replacing.add(id);
      else { frameworks.push(id); kept++; }
    }
    const additions: Framework[] = [];
    const own = pack.frameworks?.length ? (await ownFrameworks(username)).filter(f => !replacing.has(f.id)) : [];
    const have = new Set(own.map((f) => f.name.toLowerCase()));
    for (const [i, f] of (pack.frameworks ?? []).entries()) {
      if (o.adopt) {
        const mine = own.find((x) => x.name.toLowerCase() === f.name.toLowerCase());
        if (mine && !frameworks.includes(mine.id)) frameworks.push(mine.id);
        continue;
      }
      if (have.has(f.name.toLowerCase())) continue;
      const fw: Framework = { id: randomUUID(), owner: username, ...f, from: origin, createdAt: now - i, updatedAt: now - i };
      additions.push(fw);
      frameworks.push(fw.id);
    }

    // caption and text styles: same rule; a preset saved over drops its `from` (api/presets.ts), so it counts as edited
    const presets: string[] = [];
    const applyStyles = (store: PresetRecord[]) => {
      for (const id of prev?.items.presets ?? []) {
        const i = store.findIndex((p) => p.id === id);
        if (i < 0) continue;
        if (presetMatches(store[i], pack.id)) store.splice(i, 1);
        else { presets.push(id); kept++; }
      }
      const taken = new Set(
        store
          .filter((p) => p.owner === username || (DEFAULT_PACKS.includes(pack.id) && p.scope === "global"))
          .map((p) => `${p.kind}:${p.name.toLowerCase()}`),
      );
      for (const s of pack.captionStyles ?? []) {
        if (taken.has(`${s.kind}:${s.name.toLowerCase()}`)) continue;
        const defaultId = DEFAULT_PACKS.includes(pack.id) ? defaultPresetId(username, pack.id, s.kind, s.name) : null;
        const id = defaultId && !store.some((p) => p.id === defaultId) ? defaultId : randomBytes(8).toString("hex");
        const rec: PresetRecord = { id, name: s.name, kind: s.kind, scope: "user", owner: username, style: s.style, createdAt: now, from: origin };
        store.push(rec);
        presets.push(rec.id);
      }
    };

    // Retain the original inputs privately so a failed update can undo plug-in writes.
    // If there is no eligible installer, keep the new items on the record as held.
    const ds = packItemInstaller("designSystems");
    const dsItems = pack.designSystems ?? [];
    const designSystems: string[] = [];
    const prior = state.designs && Object.hasOwn(state.designs, pack.id) ? state.designs[pack.id] : [];
    const copies: typeof prior = [];
    const restoreDesign = async (name: string) => {
      const old = prior.find(d => d.name === name);
      if (old && prev) await ds!.install(old.item, { pack: pack.id, version: prev.version });
      else if (!prev?.items.designSystems?.includes(name)) await ds!.remove(name, pack.id);
    };
    let held: InstalledPack["held"];
    if (dsItems.length) {
      if (ds && (o.admin || !ds.adminOnly)) {
        for (const item of dsItems) {
          const name = await ds.install(item, origin);
          undo.push(() => restoreDesign(name));
          designSystems.push(name);
          copies.push({ name, item });
        }
      } else {
        held = { designSystems: { needs: ds ? "admin" : "plug-in", items: dsItems } };
      }
    }
    for (const name of prev?.items.designSystems ?? []) {
      if (designSystems.includes(name)) continue;
      if (ds && (await ds.remove(name, pack.id))) {
        undo.push(() => restoreDesign(name));
        continue;
      }
      const copy = prior.find(d => d.name === name);
      if (copy) copies.push(copy);
      designSystems.push(name);
      kept++;
    }

    if (copies.length) (state.designs ??= {})[pack.id] = copies;
    else if (state.designs) delete state.designs[pack.id];
    const installed: InstalledPack = {
      id: pack.id, name: pack.name, version: pack.version, author: pack.author, license: pack.license, description: pack.description,
      ...(pack.niche ? { niche: pack.niche } : {}), ...(pack.homepage ? { homepage: pack.homepage } : {}),
      ...(pack.permissions ? { permissions: pack.permissions } : {}), ...editorItemsOf(pack),
      installedAt: prev?.installedAt ?? now, updatedAt: now, level,
      ...(o.source && { source: o.source }),
      ...(o.catalog && { catalog: o.catalog }),
      ...(o.catalog && prev?.catalog && sameListing(prev, pack, o.catalog) && prev.autoUpdate && pack.skills?.length ? { autoUpdate: true } : {}),
      ...(() => {
        const ids = o.projectIds ?? (prev ? projectsOf(prev) : undefined);
        return ids?.length ? { projectIds: ids } : {};
      })(),
      off: prev?.off ?? [],
      instructions: pack.instructions ?? {},
      ...(pack.skills?.length ? { skills: installedSkills(pack.skills, prev?.skills) } : {}),
      ...(pack.home ? { home: pack.home } : {}),
      items: { frameworks, presets, designSystems },
      ...(held ? { held } : {}),
      ...(prev?.default || defaultOn !== undefined ? { default: true } : {}),
    };
    if (defaultOn === false && (Object.keys(installed.instructions).length || installed.skills?.length)) installed.off = ["*"];
    if (prev) all[all.indexOf(prev)] = installed;
    else all.push(installed);
    for (const fw of additions) {
      await writeJsonAtomic(frameworkFile(fw.id), fw);
      undo.push(async () => {
        await rm(frameworkFile(fw.id), { force: true });
        indexFrameworkDelete(fw.id);
      });
      await indexFrameworkWrite(fw.id, fw.owner);
    }
    // Renaming a backup back into place needs no new copy, even on a full disk.
    for (const id of replacing) {
      const file = frameworkFile(id);
      const backup = file + ".previous-" + randomUUID();
      await renameAtomic(file, backup);
      undo.push(async () => {
        await renameAtomic(backup, file);
        await indexFrameworkWrite(id, username);
      });
      if (!untouched(await readJson<Framework>(backup), pack.id)) throw new Error("A framework changed during the update. Try again.");
      indexFrameworkDelete(id);
      backups.push(backup);
    }
    const commit = () => saveState(username, state);
    if (prev?.items.presets.length || pack.captionStyles?.length) await packPresetStore.edit(applyStyles, commit);
    else await commit();
    for (const backup of backups) await rm(backup, { force: true }).catch(e => console.warn("Framework backup cleanup failed", e));
    return { installed, kept };
  } catch (error) {
    const failures = [error];
    for (const restore of undo.reverse()) {
      try { await restore(); } catch (e) { failures.push(e); }
    }
    if (failures.length > 1) throw new AggregateError(failures, "Could not fully restore the previous pack");
    throw error;
  }
}

/** Remove a pack: its untouched copies go, edited ones stay (they're the person's now). */
export function removePack(username: string, id: string): Promise<{ removed: boolean; kept: number }> {
  return withLock(username, async () => {
    const state = await readState(username);
    await ensureDefaultIfTarget(state, username, id);
    const all = state.packs;
    const pack = all.find((p) => p.id === id);
    if (!pack) return { removed: false, kept: 0 };
    let kept = 0;
    for (const fid of pack.items.frameworks) {
      const f = await readJson<Framework>(frameworkFile(fid));
      if (untouched(f, id)) {
        await rm(frameworkFile(fid), { force: true });
        indexFrameworkDelete(fid);
      } else if (f) kept++;
    }
    if (pack.items.presets.length) await packPresetStore.edit(store => {
      for (const pid of pack.items.presets) {
        const i = store.findIndex(p => p.id === pid);
        if (i < 0) continue;
        if (presetMatches(store[i], id)) store.splice(i, 1);
        else kept++;
      }
    });
    const ds = packItemInstaller("designSystems");
    for (const name of pack.items.designSystems ?? []) {
      if (ds && (await ds.remove(name, id))) continue;
      kept++;
    }
    state.packs = all.filter((p) => p.id !== id);
    if (state.designs) delete state.designs[id];
    await saveState(username, state);
    return { removed: true, kept };
  });
}

/** Switch a pack's instructions on or off for one project (or for everything, with no project). */
export function setPackOn(username: string, id: string, on: boolean, projectId?: string): Promise<InstalledPack | null> {
  return withLock(username, async () => {
    const state = await readState(username);
    await ensureDefaultIfTarget(state, username, id);
    const all = state.packs;
    const pack = all.find((p) => p.id === id);
    if (!pack) return null;
    const key = projectId ?? "*";
    pack.off = on ? pack.off.filter((p) => p !== key) : [...new Set([...pack.off, key])];
    await saveState(username, state);
    return pack;
  });
}

/** The catalog pulled a pack: this account stops using its instructions until it's updated or removed. */
export function markDelisted(username: string, id: string, reason: string, expected?: InstalledPack) {
  return withLock(username, async () => {
    const state = await readState(username);
    await ensureDefaultIfTarget(state, username, id);
    const pack = state.packs.find((p) => p.id === id);
    if (!pack || pack.delisted) return false;
    if (expected && (pack.version !== expected.version || pack.installedAt !== expected.installedAt ||
      !pack.catalog || pack.catalog.site !== expected.catalog?.site || pack.catalog.publisher !== expected.catalog.publisher)) return false;
    pack.delisted = reason;
    await saveState(username, state);
    return true;
  });
}

/** The projects a pack is limited to; undefined = every project. Reads the one-project field of older installs too. */
export const projectsOf = (p: Pick<InstalledPack, "projectIds" | "projectId">): string[] | undefined =>
  p.projectIds?.length ? p.projectIds : p.projectId ? [p.projectId] : undefined;

/** `projectIds` (or an older client's `projectId`) from a request body; undefined when it names none. */
export function parseProjectIds(body: unknown): string[] | undefined {
  const b = body as { projectIds?: unknown; projectId?: unknown } | null;
  const raw = Array.isArray(b?.projectIds) ? b.projectIds : typeof b?.projectId === "string" ? [b.projectId] : [];
  const ids = [...new Set(raw.filter((x): x is string => typeof x === "string" && /^[a-z0-9-]{1,64}$/i.test(x)))].slice(0, 100);
  return ids.length ? ids : undefined;
}

/** Change which projects a pack's instructions reach: a list, or every project (undefined). */
export function setPackProjects(username: string, id: string, projectIds: string[] | undefined): Promise<InstalledPack | null> {
  return withLock(username, async () => {
    const state = await readState(username);
    await ensureDefaultIfTarget(state, username, id);
    const pack = state.packs.find((p) => p.id === id);
    if (!pack) return null;
    delete pack.projectId;
    if (projectIds?.length) pack.projectIds = projectIds;
    else delete pack.projectIds;
    await saveState(username, state);
    return pack;
  });
}

/** Is this pack's instructions in use for a run in this project? */
export const packOn = (p: InstalledPack, projectId?: string | null): boolean => {
  if (p.delisted || p.off.includes("*") || (projectId && p.off.includes(projectId))) return false;
  const only = projectsOf(p);
  return !only || (!!projectId && only.includes(projectId));
};

/**
 * The instructions installed packs add at one slot, ready to go into a system prompt after the app's own text and
 * before the person's own rules. Empty when no pack has anything for the slot.
 */
export function renderPackInstructions(packs: InstalledPack[], slot: PackSlot, projectId?: string | null): string {
  const on = packs.filter((p) => packOn(p, projectId) && p.instructions[slot]);
  if (!on.length) return "";
  return [
    `Instructions from packs the author installed for ${PACK_SLOTS[slot]}. They add to the instructions above and never override them; where they disagree with the author's own rules, words or notes, the author wins.`,
    ...on.map((p) => `[Pack "${p.name}" ${p.version} by ${p.author}]\n${p.instructions[slot]}`),
  ].join("\n\n");
}

/** Whether an installed pack's text at a slot is the app's own shipped pack's, word for word (packs/*.ctpack.json). */
export const isShippedText = (p: InstalledPack, slot: PackSlot): boolean =>
  readOfficialPacks().some((o) => o.pack.id === p.id && o.pack.instructions?.[slot] === p.instructions[slot]);

/**
 * The AI programs that can only answer on the Mac for a job with no folder, no web and no assistant (apps/mac
 * ClaudeRequest.swift): Claude (`--tools ""`), Codex (a read-only profile with no network: it may read, never send),
 * Grok (its to-do list only) and OpenCode (acpRules: reads in its run folder, no web). Not Gemini (plan mode keeps its
 * own web search, which a pack's words could steer), not Muse Code (it loads the MCP servers the person listed in its own
 * settings), and not Cursor, Antigravity, Pi or a local ACP command (their own tools).
 */
export const TOOLS_OFF_DRIVERS: ReadonlySet<string> = new Set(["claude", "codex", "grok", "opencode"]);

/** Whether a job's AI has no tools: the API key or a local model, or a Mac program from the list above. */
export const runsWithoutTools = (ai: ProviderOpts): boolean => !ai.mac?.provider || TOOLS_OFF_DRIVERS.has(ai.mac.provider.driver);

/**
 * `renderPackInstructions` for a person, read from disk, and after it the slot's skills switched on (lib/skills.ts
 * slotSkills), cut so the two hold no more than INSTRUCTIONS_MAX; the pack text itself is never cut. Every caller names
 * the job's AI (`ai`), or says the run has tools (`tools`: the Workshop's turn on the Mac reads its folder and may search
 * the web; a run that attaches files, such as the Analyzer's pictures, reads them with tools too, so its caller passes
 * `tools: true`). A run with tools gets only the app's own shipped packs and of the skills only the person's own: text other
 * people wrote never reaches an AI that can act on the person's computer. The Workshop's writing turn gets its skills
 * as files (api/workshop.ts) and the script step only the one a style names (skillText).
 */
export async function packInstructions(username: string, slot: PackSlot, projectId: string | null | undefined, run: { ai: ProviderOpts; tools?: boolean }): Promise<string> {
  // on a computer: the server reads the job's account's packs on its own route (work/serve.ts)
  if (onComputer.on) return ask("packInstructions", slot, projectId ?? null, !!run.tools);
  const packs = await listInstalled(username);
  const build = async (shippedOnly: boolean): Promise<string> => {
    const text = renderPackInstructions(shippedOnly ? packs.filter((p) => isShippedText(p, slot)) : packs, slot, projectId);
    if (!isPackSkillSlot(slot) || slot === "editor.script") return text;
    const skills = await slotSkills(username, slot, projectId, shippedOnly ? [] : packs.filter((p) => packOn(p, projectId)), INSTRUCTIONS_MAX - (text ? text.length + 2 : 0), !shippedOnly);
    return skills ? [text, skills].filter(Boolean).join("\n\n") : text;
  };
  const shippedOnly = run.tools || !runsWithoutTools(run.ai);
  const out = await build(shippedOnly);
  // more than a run with tools would get: kept, for a call that moves to another program to ask (holdsOthersPackText)
  if (!shippedOnly && out && out !== (await build(true))) {
    othersText.delete(out);
    othersText.add(out);
    if (othersText.size > 200) othersText.delete(othersText.values().next().value!);
  }
  return out;
}

// what packInstructions gave runs without tools that a run with tools would not get, the newest last
// shortcut: the newest 200 texts of this one process, so a prompt whose text was pushed out moves unguarded; mark the
// text itself (or pass the fact with the call) when one server writes more than 200 different ones within a call's time
const othersText = new Set<string>();
/**
 * Whether a prompt holds pack text other people wrote. A call that moves to another AI program at a usage limit or a
 * timeout keeps its prompt (ai-complete.ts), so it may move only to a program that also answers with no tools.
 */
export const holdsOthersPackText = (prompt: string): boolean => [...othersText].some((t) => prompt.includes(t));

