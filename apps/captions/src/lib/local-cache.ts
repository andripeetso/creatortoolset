import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { currentWorkspace, onWorkspaceChange, workspaceFor } from "./current-workspace";
import { useAuth } from "./auth";
import { openStore } from "./idb";
import { clearPhotoCache } from "./photo-cache";
import { boot, onTopic, seqNow, syncReady, topicOf, whenVisible } from "./sync";

/**
 * Last-known data for every screen, kept on this device so a screen paints on its first frame and never waits on the
 * network (stale-while-revalidate, kept live by the server's change notices: lib/sync.ts). Keyed by the signed-in
 * account and a key that names the list (a URL, with its query: a project's lists stay apart), so another account
 * never sees it. JSON only, never media and never tokens.
 *
 * Memory is the truth: every read is synchronous. IndexedDB keeps it across launches: hydrateLocalCache() reads it all
 * back before the first render (main.tsx), and writes go to disk a moment later, batched. Without IndexedDB (tests, a
 * locked-down window) it lives for the session only. Sign-out clears it (clearLocalCache); warmScreens
 * (lib/warm-cache.ts) fills it right after sign-in.
 *
 * Each list remembers the change it was read at (`seq`, `boot`): a notice for its topic with a newer seq refetches
 * it, once, however many screens show it.
 */
const PREFIX = "ct-swr:";
/** AuthGate's own snapshot of the last sign-in check: read synchronously before boot, so it stays in localStorage. */
const AUTH_KEY = "ct-swr:auth";
const DB = "ct-local";
const STORE = "lists";

type Meta = { seq: number; boot: string };
const mem = new Map<string, unknown>();
const meta = new Map<string, Meta>();
const versions = new Map<string, number>();
/** when each list was last saved: a list not saved for KEEP_MS (so not shown, since a shown list refetches) is dropped at start */
const written = new Map<string, number>();
const KEEP_MS = 30 * 24 * 3600_000;

/** What start-up does with a saved record: keep it, drop it (not saved for 30 days), or keep it and save its time (older records have none). */
export function ageOf(t: number | undefined, now: number): "keep" | "drop" | "stamp" {
  if (t === undefined) return "stamp";
  return now - t > KEEP_MS ? "drop" : "keep";
}
let epoch = 0;

const baseOf = (user: string, url: string) => `${PREFIX}${encodeURIComponent(user)}|${url}`;
/**
 * The tools whose lists the server keeps per workspace (api/lib/workspace-scope.ts), by their topic (sync.ts topicOf),
 * and the plug-ins' ("x/<id>"). Only their saved copies are kept per workspace: Settings, providers, keys and the
 * account's other lists stay one copy, so a switch (each chat in chat mode switches) never makes them load again.
 */
const PER_WORKSPACE = new Set(["library", "workshop", "review", "instagram", "editor", "documents", "enhance", "designs", "caption-projects", "projects", "clips", "stories", "folders", "exports", "activity", "automations", "memory"]);
/** The lists that name every workspace (the switcher's own): kept once. */
const ACROSS_WORKSPACES = new Set(["workshop/workspace", "instagram/accounts?all"]);
const perWorkspace = (url: string) => {
  const topic = topicOf(url);
  if (url === "/api/devices/storage" || url === "/api/connectors") return true; // Settings → Storage and Social accounts
  return !!topic && (PER_WORKSPACE.has(topic) || topic.startsWith("x/")) && !ACROSS_WORKSPACES.has(url);
};
/** A per-workspace tool's list: each workspace keeps its own copy (current-workspace.ts), so a switch never paints the last workspace's. */
const keyOf = (user: string, url: string, shown?: string) => {
  // a Settings page showing another workspace than the window's (or all of them, "*") keeps that copy under its own key
  if (shown) return `${baseOf(user, url)}#ws=${shown}`;
  // the workspace the request itself goes to: a plug-in's settings page may send its own to another one (scopeRequests)
  const ws = workspaceFor(url);
  return baseOf(user, url) + (ws && perWorkspace(url) ? `#ws=${ws}` : "");
};
const urlOf = (k: string) => k.slice(k.indexOf("|") + 1).replace(/#ws=[^#]*$/, "");
const stamp = (k: string) => `${epoch}.${versions.get(k) ?? 0}`;
const touch = (k: string) => versions.set(k, (versions.get(k) ?? 0) + 1);

// ---- disk (IndexedDB), write-behind
let dbp: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
  return (dbp ??= openStore(DB, STORE));
}

const dirty = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
function persist(k: string) {
  dirty.add(k);
  flushTimer ??= setTimeout(() => void flush(), 250);
}
async function flush() {
  flushTimer = null;
  const keys = [...dirty];
  dirty.clear();
  const d = await db();
  if (!d || !keys.length) return;
  try {
    const tx = d.transaction(STORE, "readwrite");
    const st = tx.objectStore(STORE);
    for (const k of keys) {
      if (mem.has(k) && mem.get(k) !== null) st.put({ v: mem.get(k), m: meta.get(k) ?? null, t: written.get(k) ?? Date.now() }, k);
      else st.delete(k);
    }
  } catch {
    /* disk full or closed: this session keeps it in memory */
  }
}
// a reload or quit flushes what is still waiting
if (typeof window !== "undefined") window.addEventListener("pagehide", () => void flush());

/** Before the first render: everything saved on this device into memory, and older localStorage copies moved over. */
export async function hydrateLocalCache(): Promise<void> {
  const d = await db();
  if (d) {
    await new Promise<void>((resolve) => {
      try {
        const now = Date.now();
        const req = d.transaction(STORE, "readwrite").objectStore(STORE).openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return resolve();
          const rec = cur.value as { v: unknown; m: Meta | null; t?: number };
          const k = String(cur.key);
          const age = ageOf(rec.t, now);
          if (age === "drop") cur.delete();
          else if (!mem.has(k)) {
            mem.set(k, rec.v);
            if (rec.m) meta.set(k, rec.m);
            written.set(k, rec.t ?? now);
            if (age === "stamp") persist(k);
          }
          cur.continue();
        };
        req.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  // the old localStorage copies (before IndexedDB): read once, kept in memory, written to disk, removed
  for (const k of localKeys()) {
    if (k === AUTH_KEY) continue;
    try {
      const raw = localStorage.getItem(k);
      if (raw !== null && !mem.has(k)) {
        mem.set(k, JSON.parse(raw));
        if (d) persist(k);
      }
      if (d) localStorage.removeItem(k);
    } catch {
      /* unreadable: skipped */
    }
  }
}

function localKeys(): string[] {
  try {
    const out: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(PREFIX)) out.push(k);
    }
    return out;
  } catch {
    return [];
  }
}

function read<T>(k: string): T | null {
  return (mem.get(k) as T | undefined) ?? null;
}

function write(k: string, v: unknown, at?: Meta) {
  mem.set(k, v);
  if (at) meta.set(k, at);
  written.set(k, Date.now());
  touch(k);
  persist(k);
  for (const l of watchers.get(k) ?? []) l();
}

function drop(k: string) {
  mem.delete(k);
  meta.delete(k);
  written.delete(k);
  touch(k);
  persist(k);
  for (const l of watchers.get(k) ?? []) l();
}

// ---- one fetch per list, however many screens show it
const watchers = new Map<string, Set<() => void>>();
const inflight = new Map<string, { read: Promise<unknown>; next?: Promise<unknown> }>();
/** the seq a running fetch started at: a change at or before it is already in what it brings back */
const inflightAt = new Map<string, Meta>();

/**
 * Fetches a key now, or joins the fetch already running. `changedAt` is the seq of a change that must be in the
 * answer: a running fetch that started before it runs once more after (a plain join never does).
 * A confirmed local write may arrive before its seq is known.
 */
function fetchInto<T>(k: string, load: () => Promise<T>, changedAt?: number | "write", check?: (value: T) => Promise<T>): Promise<T> {
  const running = inflight.get(k);
  if (running) {
    if (running.next) return running.next as Promise<T>;
    const at = inflightAt.get(k);
    const read = running.read as Promise<T>;
    if (changedAt === undefined || (changedAt !== "write" && at && at.boot === boot() && at.seq >= changedAt)) return read;
    // Return the fresh read, including its error. Callers waiting on the same old read join one follow-up.
    const before = epoch;
    const workspace = currentWorkspace();
    const next = () => epoch === before && workspace === currentWorkspace() ? fetchInto(k, load) : read;
    return (running.next = read.then(next, next));
  }
  const s = stamp(k); // taken now: a Clear while this waits for the stream must still win
  const ws = currentWorkspace(); // a per-workspace list answers for the workspace at send time: after a switch it is the other one's
  const account = check && useAuth.getState().me?.username;
  const left = () => account !== useAuth.getState().me?.username || ws !== currentWorkspace();
  const p = (async () => {
    await syncReady();
    if (check && left()) throw new DOMException("Account or workspace changed", "AbortError");
    const at = { seq: seqNow(), boot: boot() };
    inflightAt.set(k, at);
    const sentIn = currentWorkspace();
    const previous = check ? read<T>(k) : null;
    const next = await checkedLoad(previous, load, check);
    if (check && left()) return next;
    if (stamp(k) === s && (sentIn === ws || !k.includes("#ws="))) {
      // A conditional read can confirm the existing object without repainting or persisting it again.
      if (check && previous !== null && next === previous) meta.set(k, at);
      else write(k, next, at);
    }
    return next;
  })().finally(() => {
    inflight.delete(k);
    inflightAt.delete(k);
  });
  inflight.set(k, { read: p });
  return p;
}

/** Is the saved copy (or the fetch already running for it) older than the newest change to its topic? */
function behind(k: string, latest: number): boolean {
  const m = inflightAt.get(k) ?? meta.get(k);
  return !m || m.boot !== boot() || m.seq < latest;
}

/**
 * `topic`: the topic or topics whose changes refetch it (default: the one its key names). `own`: also this window's
 * own writes (by default a window skips them: it already shows what it saved, and a refetch could undo typing).
 */
export type CacheOpts = {
  topic?: string | string[];
  own?: boolean;
  /** the workspace this list is read for when it is not the window's (Settings' workspace selector): an id, or "*" for
   *  every workspace. The loader sends that workspace itself (settings/workspace-pick.tsx `inWorkspace`). */
  workspace?: string;
};

/** The saved value of a list for this account, or null. Synchronous, so a screen can paint on its first frame. */
export function readCached<T>(user: string | null | undefined, url: string): T | null {
  return user ? read<T>(keyOf(user, url)) : null;
}

/** Saves a value for this account (the page's own writes, e.g. a list it just changed). */
export function putCached(user: string | null | undefined, url: string, value: unknown) {
  if (user) write(keyOf(user, url), value);
}

/** Fetches a list now and keeps it for the signed-in account (warm-up). Throws when the request fails. */
export async function warmCached<T>(url: string, load: () => Promise<T>): Promise<void> {
  await refreshCached(url, load);
}

/** Share a fresh request with any open list. Actions must use its response, never a saved snapshot. */
export async function refreshCached<T>(url: string, load: () => Promise<T>): Promise<T | undefined> {
  const user = useAuth.getState().me?.username;
  if (!user) return;
  return fetchInto(keyOf(user, url), load);
}

function checkedLoad<T>(previous: T | null, load: () => Promise<T>, check?: (value: T) => Promise<T>) {
  return check && previous !== null ? check(previous) : load();
}

/**
 * A list that shows its saved copy at once and stays current: it refreshes when shown, and again whenever the server
 * says its topic changed (lib/sync.ts; a hidden window waits until it is shown). `load` is the screen's existing
 * loader; `topic` defaults to the one its key names (topicOf). Returns `data` (null until something is known), the last
 * refresh's `error`, `refresh` (rejects on failure, so an action can wait for it) and `set` (the page's own change: it
 * also replaces the saved copy, so a deleted item can't come back from the cache; a refresh already in flight is
 * dropped). Without a signed-in account (public share pages) nothing is saved: the list is fetched for the page only.
 */
export function useCachedLoad<T>(url: string | null, load: () => Promise<T>, opts?: CacheOpts) {
  const user = useAuth((s) => s.me?.username ?? null);
  useSyncExternalStore(onWorkspaceChange, currentWorkspace, currentWorkspace); // a switch re-reads under the new workspace's key
  const k = url && user ? keyOf(user, url, opts?.workspace) : null;
  const topics = [opts?.topic ?? (url ? topicOf(url) : null)].flat().filter((t): t is string => !!t);
  const topicKey = topics.join(" ");
  const own = !!opts?.own;
  const [local, setLocal] = useState<T | null>(null);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [error, setError] = useState("");
  const loader = useRef({ k, url, load, local, error });
  const latestRequest = useRef(0);
  useLayoutEffect(() => {
    loader.current = { k, url, load, local, error };
  });

  const request = useCallback(async (changedAt?: number | "write", check?: (value: T) => Promise<T>) => {
    const current = loader.current;
    if (!url || current.k !== k || current.url !== url) return;
    const ticket = ++latestRequest.current;
    const active = () => ticket === latestRequest.current && loader.current.k === k && loader.current.url === url;
    try {
      if (k) await fetchInto(k, current.load, changedAt, check);
      else {
        const next = await checkedLoad(current.local, current.load, check);
        if (active()) {
          if (!check) setLocal(next);
          // An edit supersedes poll data, but must never hide a later denial of access.
          else if (next !== current.local) setLocal((prev) => prev === current.local ? next : prev);
        }
      }
      if (active() && (!check || current.error)) setError("");
    } catch (e) {
      if (active()) setError(e instanceof Error ? e.message : String(e));
      throw e;
    }
  }, [url, k]);
  const refresh = useCallback(() => request(), [request]);
  // Return the same object from check when the server confirms it is unchanged.
  const poll = useCallback((check: (value: T) => Promise<T>) => request(undefined, check), [request]);
  const refreshAfterWrite = useCallback(() => request("write"), [request]);

  // repaint when this key changes from anywhere (another screen's fetch, a warm-up, a page's own set)
  useEffect(() => {
    if (!k) return;
    let set = watchers.get(k);
    if (!set) watchers.set(k, (set = new Set()));
    set.add(rerender);
    return () => void set.delete(rerender);
  }, [k]);

  useEffect(() => {
    if (url) void refresh().catch(() => {});
  }, [url, refresh]);

  // live: a change to its topics (from another tab, device or a background job) refetches it once
  useEffect(() => {
    if (!k || !topicKey) return;
    const refetch = (latest: number) => void request(latest).catch(() => {});
    const offs = topicKey.split(" ").map((t) =>
      onTopic(
        t,
        (latest) => {
          // checked again when it runs: the fetch that was already going may have caught up meanwhile
          if (behind(k, latest)) whenVisible(k, () => behind(k, latest) && refetch(latest));
        },
        { own },
      ),
    );
    return () => offs.forEach((off) => off());
  }, [k, topicKey, own, request]);

  const set = useCallback(
    (next: T | null | ((prev: T | null) => T | null)) => {
      const apply = (prev: T | null) => (typeof next === "function" ? (next as (p: T | null) => T | null)(prev) : next);
      if (k) write(k, apply(read<T>(k)));
      else setLocal((prev) => apply(prev));
    },
    [k],
  );

  return { data: k ? read<T>(k) : local, error, refresh, poll, refreshAfterWrite, set };
}

/** useCachedLoad for a list: `items` is [] until something is known (`known` says which); `setItems` takes a list or an updater. */
export function useCachedList<T>(url: string | null, load: () => Promise<T[]>, opts?: CacheOpts) {
  const { data, set, refresh, error } = useCachedLoad<T[]>(url, load, opts);
  const setItems = useCallback(
    (next: T[] | ((prev: T[]) => T[])) => set((prev) => (typeof next === "function" ? next(prev ?? []) : next)),
    [set],
  );
  return { items: data ?? [], known: data !== null, setItems, refresh, error };
}

/** How much this account keeps here: its saved lists and their size (characters, about bytes). For Settings → General → This computer. */
export function cachedUsage(user: string | null | undefined): { bytes: number; items: number } {
  const base = user ? `${PREFIX}${encodeURIComponent(user)}|` : null;
  let bytes = 0;
  let items = 0;
  for (const [k, v] of base ? mem : []) {
    if (!k.startsWith(base!) || v === null) continue;
    items++;
    try {
      bytes += JSON.stringify(v).length;
    } catch {
      /* not JSON: not counted */
    }
  }
  return { bytes, items };
}

/** The saved keys of this account (their URLs). */
export function cachedUrls(user: string | null | undefined): string[] {
  const base = user ? `${PREFIX}${encodeURIComponent(user)}|` : null;
  return base ? [...mem.keys()].filter((k) => k.startsWith(base)).map(urlOf) : [];
}

/** Drops what this account has saved under keys starting with `prefix` (a deleted item's page, say). */
export function forgetCached(prefix: string) {
  const user = useAuth.getState().me?.username;
  if (!user) return;
  const base = baseOf(user, prefix);
  for (const k of [...mem.keys()]) if (k.startsWith(base)) drop(k);
}

/**
 * Settings → General's Clear: drops only this account's saved lists; other accounts on this computer keep theirs. The epoch
 * bump stops a fetch still in flight from saving into the cleared store (any account's; it just skips that one save).
 */
export function clearAccountCache(user: string | null | undefined) {
  if (!user) return;
  clearPhotoCache();
  epoch++;
  const base = `${PREFIX}${encodeURIComponent(user)}|`;
  for (const k of [...mem.keys()]) if (k.startsWith(base)) drop(k);
}

/** Sign-out (and the crash screen's Reload): every account's saved lists go, and a fetch still in flight can't save into the cleared store. */
export function clearLocalCache(): Promise<void> {
  clearPhotoCache();
  epoch++;
  versions.clear();
  for (const k of [...mem.keys()]) drop(k);
  mem.clear();
  meta.clear();
  for (const k of localKeys()) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* storage off: nothing saved */
    }
  }
  // resolves once the disk copy is gone too, so a reload right after reads nothing back
  return db().then(
    (d) =>
      new Promise<void>((resolve) => {
        try {
          if (!d) return resolve();
          const tx = d.transaction(STORE, "readwrite");
          tx.objectStore(STORE).clear();
          tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
        } catch {
          resolve(); // closed: nothing to clear
        }
      }),
  );
}
