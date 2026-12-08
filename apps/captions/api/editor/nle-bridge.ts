import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { jobTurn, type AuthVars } from "../auth";
import { pageOfTurn, workspaceOfTurn } from "../assistant";
import { env, hasTeam } from "../lib/env";
import { isSqliteBusy } from "../lib/clients";
import { pluginTimelinePages } from "../lib/plugin";
import { announce } from "../lib/sync";
import { currentWorkspaceId } from "../lib/workspace-scope";
import { workspaceOf, workspacePermissionsOf } from "../lib/workspaces";
import { mayChange, mayUse, type SessionUser, type WorkspacePermissions } from "../users";
import { editRole, editWorkspacePerms, readEdit, type EditMeta } from "./store";

// The chat's editor commands (mcp-tools/nle.ts) run on the page, never here: the timeline being edited is the one open in
// the window the chat's message came from, with its unsaved edits, and Save stays the person's. A tool call queues a
// request for that window (its client id, sent with the message's page context) in $DATA_DIR/editor/nle-bridge.db and
// tells it on topic nle:<client>; the page takes it once (GET /pending), runs it through its own history and answers
// (POST /reply). In-process waiters wake immediately, and cross-process replies are picked up from SQLite. No answer
// within NLE_WAIT_MS_BY_KIND (8–25 s): the editor is not open there. Stale rows are pruned on open/poll, and an answer
// to a request that is no longer waited for is dropped.

/** The app's own timeline page, /editor/:id/:draft (not a project, /editor/p/:folder). */
const CORE = /^\/editor\/(?!p\/)([^/?#]+)\/([^/?#]+)\/?(?:[?#]|$)/;

/** The edit and draft a page path shows, when it is a timeline page (a plug-in's, or else the app's own). */
export function timelineOf(path: string | undefined): { edit: string; draft: string } | null {
  if (!path) return null;
  const pages = pluginTimelinePages();
  for (const re of pages.length ? pages : [CORE]) {
    const m = re.exec(path);
    if (m?.[1] && m[2]) return { edit: decodeURIComponent(m[1]), draft: decodeURIComponent(m[2]) };
  }
  return null;
}

export const NLE_WAIT_MS_BY_KIND = { state: 8_000, look: 20_000, run: 25_000 } as const;
const NOT_THERE = "Editor commands work on the timeline the user has open, and this message was not sent from one. navigate to the draft (/editor/<edit id>/<draft>) and end your reply: their next message from there has them.";
const NOT_OPEN = "The editor did not answer: the timeline is not open in the user's window any more. navigate to the draft (/editor/<edit id>/<draft>) and end your reply.";
const CROSS_PROCESS_POLL_MS = 25;

type AskKind = keyof typeof NLE_WAIT_MS_BY_KIND;
type Ask = {
  id: string;
  edit: string;
  draft: string;
  kind: AskKind;
  options?: Record<string, unknown>;
  commands?: unknown[];
  resolvedSources?: Record<string, unknown>;
  audioContext?: Record<string, unknown>;
};
type MemAsk = { ask: Ask; createdAt: number; expiresAt: number };
type BridgeReply = { result?: unknown; error?: string };

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** Fallback in-memory queue when no disk DB is available or transiently busy. */
const memQueued = new Map<string, MemAsk[]>();
/** How soon a fallback ask retries its row, so other workers can see it */
const MEM_PERSIST_RETRY_MS = 200;
/** request id → its caller in this process, while it waits */
const waiting = new Map<string, { username: string; done: (r: BridgeReply) => void }>();

let bridgeDb: DatabaseSync | null = null;
let bridgeDbDir: string | null = null;

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* fallback */
    }
  }
}

function openBridgeDb(now = Date.now()): DatabaseSync | null {
  if (process.env.VITEST && !process.env.DATA_DIR) return null;
  const dir = path.join(env.dataDir, "editor");
  if (bridgeDb && bridgeDbDir === dir) return bridgeDb;
  if (bridgeDb) {
    try {
      bridgeDb.close();
    } catch {
      /* ignore */
    }
    bridgeDb = null;
    bridgeDbDir = null;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    let d: DatabaseSync | null = null;
    try {
      mkdirSync(dir, { recursive: true });
      d = new DatabaseSync(path.join(dir, "nle-bridge.db"));
      d.exec(`
        PRAGMA busy_timeout = 2000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS nle_asks (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL,
          client TEXT NOT NULL,
          payload TEXT NOT NULL,
          state TEXT NOT NULL,
          reply_json TEXT,
          reply_error TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS nle_asks_pending ON nle_asks (username, client, state, expires_at);
        CREATE INDEX IF NOT EXISTS nle_asks_expires ON nle_asks (expires_at);
      `);
      d.prepare("DELETE FROM nle_asks WHERE expires_at <= ?").run(now);
      bridgeDb = d;
      bridgeDbDir = dir;
      return bridgeDb;
    } catch (e) {
      if (d) {
        try {
          d.close();
        } catch {
          /* ignore */
        }
      }
      if (isSqliteBusy(e) && attempt < 2) {
        sleepSync(25 * (attempt + 1));
        continue;
      }
      console.error("[nle-bridge] falling back to in-memory queue:", e instanceof Error ? e.message : e);
      return null;
    }
  }
  return null;
}

/** Removes expired NLE bridge requests from SQLite; returns how many rows were pruned. */
export function reconcileNleBridge(now = Date.now()): number {
  const d = openBridgeDb(now);
  if (!d) return 0;
  try {
    return Number(d.prepare("DELETE FROM nle_asks WHERE expires_at <= ?").run(now).changes);
  } catch {
    return 0;
  }
}

/** Tests: close cached DB handle and clear in-process maps (simulates a process restart). */
export function resetNleBridgeForTest(): void {
  waiting.clear();
  memQueued.clear();
  if (bridgeDb) {
    try {
      bridgeDb.close();
    } catch {
      /* ignore */
    }
    bridgeDb = null;
    bridgeDbDir = null;
  }
}

function insertQueuedAsk(d: DatabaseSync, username: string, client: string, ask: Ask, createdAt: number, expiresAt: number): void {
  d.prepare("INSERT INTO nle_asks (id, username, client, payload, state, created_at, expires_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)").run(
    ask.id,
    username,
    client,
    JSON.stringify(ask),
    createdAt,
    expiresAt,
  );
}

/**
 * A fallback ask stays in memory only until its row lands, so another worker's /pending can deliver it.
 * Stops once the ask is claimed here, answered or expired.
 */
function persistMemAskSoon(username: string, client: string, item: MemAsk): void {
  const timer = setTimeout(() => {
    const key = `${username}\0${client}`;
    if (!(memQueued.get(key) ?? []).includes(item) || item.expiresAt <= Date.now()) return;
    try {
      const d = openBridgeDb();
      if (!d) throw new Error("bridge database unavailable");
      insertQueuedAsk(d, username, client, item.ask, item.createdAt, item.expiresAt);
    } catch {
      persistMemAskSoon(username, client, item);
      return;
    }
    const left = (memQueued.get(key) ?? []).filter((a) => a !== item);
    if (left.length) memQueued.set(key, left);
    else memQueued.delete(key);
  }, MEM_PERSIST_RETRY_MS);
  timer.unref?.();
}

function enqueueAsk(username: string, client: string, ask: Ask, now: number, expiresAt: number): DatabaseSync | null {
  const d = openBridgeDb(now);
  if (d) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        insertQueuedAsk(d, username, client, ask, now, expiresAt);
        return d;
      } catch (e) {
        if (!isSqliteBusy(e)) throw e;
        if (attempt < 2) {
          sleepSync(25 * (attempt + 1));
          continue;
        }
        console.error("[nle-bridge] enqueue fell back to in-memory queue:", e instanceof Error ? e.message : e);
      }
    }
  }
  const key = `${username}\0${client}`;
  const item: MemAsk = { ask, createdAt: now, expiresAt };
  memQueued.set(key, [...(memQueued.get(key) ?? []), item]);
  persistMemAskSoon(username, client, item);
  return null;
}

function cleanupAsk(d: DatabaseSync | null, username: string, client: string, id: string): void {
  const db = d ?? openBridgeDb();
  if (db) {
    try {
      db.prepare("DELETE FROM nle_asks WHERE id = ?").run(id);
    } catch {
      /* ignore */
    }
  }
  const key = `${username}\0${client}`;
  const left = (memQueued.get(key) ?? []).filter((a) => a.ask.id !== id);
  if (left.length) memQueued.set(key, left);
  else memQueued.delete(key);
}

function drainMemAsks(username: string, client: string, now: number): MemAsk[] {
  const key = `${username}\0${client}`;
  const items = memQueued.get(key) ?? [];
  if (items.length) memQueued.delete(key);
  return items.filter((item) => item.expiresAt > now);
}

function claimPendingAsks(username: string, client: string, now = Date.now()): Ask[] {
  const d = openBridgeDb(now);
  if (!d) return drainMemAsks(username, client, now).map((m) => m.ask);
  try {
    d.exec("BEGIN IMMEDIATE");
    try {
      d.prepare("DELETE FROM nle_asks WHERE expires_at <= ?").run(now);
      const rows = d
        .prepare("SELECT id, payload FROM nle_asks WHERE username = ? AND client = ? AND state = 'queued' AND expires_at > ? ORDER BY created_at ASC")
        .all(username, client, now) as Array<{ id: string; payload: string }>;
      const claimStmt = d.prepare("UPDATE nle_asks SET state = 'claimed' WHERE id = ?");
      const dbAsks: Ask[] = [];
      for (const row of rows) {
        claimStmt.run(row.id);
        try {
          dbAsks.push(JSON.parse(row.payload) as Ask);
        } catch {
          /* ignore malformed row */
        }
      }
      const memItems = drainMemAsks(username, client, now);
      if (memItems.length) {
        const persistMemStmt = d.prepare(`
          INSERT INTO nle_asks (id, username, client, payload, state, created_at, expires_at)
          VALUES (?, ?, ?, ?, 'claimed', ?, ?)
          ON CONFLICT(id) DO UPDATE SET state = 'claimed'
        `);
        for (const item of memItems) {
          persistMemStmt.run(item.ask.id, username, client, JSON.stringify(item.ask), item.createdAt, item.expiresAt);
        }
      }
      d.exec("COMMIT");
      return [...memItems.map((m) => m.ask), ...dbAsks];
    } catch (e) {
      try {
        d.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }
  } catch (e) {
    if (!isSqliteBusy(e)) throw e;
    console.error("[nle-bridge] claim fell back to in-memory queue:", e instanceof Error ? e.message : e);
    return drainMemAsks(username, client, now).map((m) => m.ask);
  }
}

function readPersistedReply(d: DatabaseSync, id: string): BridgeReply | null {
  try {
    const row = d.prepare("SELECT state, reply_json, reply_error FROM nle_asks WHERE id = ?").get(id) as
      | { state: string; reply_json: string | null; reply_error: string | null }
      | undefined;
    if (!row || row.state !== "replied") return null;
    if (typeof row.reply_error === "string") return { error: row.reply_error };
    return { result: row.reply_json !== null ? JSON.parse(row.reply_json) : undefined };
  } catch {
    return null;
  }
}

async function resolveBridgeEditPerms(
  user: SessionUser,
  editId: string,
  turnWorkspace: string | undefined,
): Promise<{ notFound: true } | { notFound: false; edit: EditMeta | null; wsId?: string; perms: WorkspacePermissions | null }> {
  const edit = readEdit(editId);
  if (edit) {
    const role = await editRole(user.username, edit);
    if (!role) return { notFound: true };
    const { wsId, perms } = await editWorkspacePerms(user.username, edit);
    return { notFound: false, edit, wsId, perms };
  }
  const wsId = turnWorkspace ?? (await currentWorkspaceId(user)) ?? (hasTeam() ? workspaceOf(user.username)?.id : undefined);
  const perms = wsId ? workspacePermissionsOf(user.username, wsId) : null;
  return { notFound: false, edit: null, wsId, perms };
}

/** The turn's timeline page and window, or null. */
const pageOf = (authorization: string | undefined) => {
  const page = pageOfTurn(jobTurn(authorization));
  const t = timelineOf(page?.path);
  return t && page?.client ? { ...t, client: page.client } : null;
};

/** The editor commands are for this turn: its message came from a timeline page, in a window that can answer. */
export const nleHere = (authorization: string | undefined): boolean => !!pageOf(authorization);

export const nleBridgeApp = new Hono<{ Variables: AuthVars }>();

/** The edit and draft the chat's message was sent from, and the chat's workspace (the tool checks the edit is in it). */
nleBridgeApp.get("/page", async (c) => {
  const p = pageOf(c.req.header("authorization"));
  if (!p) return c.json({ error: NOT_THERE }, 409);
  const user = c.get("user");
  const workspace = await workspaceOfTurn(user.username, jobTurn(c.req.header("authorization")));
  const auth = await resolveBridgeEditPerms(user, p.edit, workspace);
  if (auth.notFound) return c.json({ error: "Edit not found", code: "not_found" }, 404);
  if (!mayUse(user, "editor", auth.perms)) {
    return c.json({ error: "This app isn't switched on for your account", code: "TOOL_ACCESS" }, 403);
  }
  return c.json({
    edit: p.edit,
    draft: p.draft,
    canEdit: mayChange(user, "editor", auth.perms),
    ...(workspace ? { workspace } : {}),
  });
});

/** A request for the page, answered with what it replied (or that nothing did). state/look are read-only; run checks editor write permission. */
nleBridgeApp.post("/wait", async (c) => {
  const p = pageOf(c.req.header("authorization"));
  if (!p) return c.json({ error: NOT_THERE }, 409);
  const b = (await c.req.json().catch(() => ({}))) as {
    kind?: unknown;
    options?: unknown;
    commands?: unknown;
    resolvedSources?: unknown;
    audioContext?: unknown;
  };
  if (b.kind !== "state" && b.kind !== "look" && b.kind !== "run") return c.json({ error: "kind is state, look or run" }, 400);
  const user = c.get("user");
  const workspace = await workspaceOfTurn(user.username, jobTurn(c.req.header("authorization")));
  const auth = await resolveBridgeEditPerms(user, p.edit, workspace);
  if (auth.notFound) return c.json({ error: "Edit not found", code: "not_found" }, 404);
  if (!mayUse(user, "editor", auth.perms)) {
    return c.json({ error: "This app isn't switched on for your account", code: "TOOL_ACCESS" }, 403);
  }
  if (b.kind === "run") {
    if (!mayChange(user, "editor", auth.perms)) {
      return c.json({ error: "AI Editor is read-only for your account", code: "READ_ONLY" }, 403);
    }
    if (!Array.isArray(b.commands) || !b.commands.length || b.commands.length > 50) return c.json({ error: "Give 1 to 50 commands." }, 400);
  }
  const username = user.username;
  const ask: Ask = {
    id: randomUUID(),
    edit: p.edit,
    draft: p.draft,
    kind: b.kind,
    ...(b.kind !== "run" && isPlainObject(b.options) ? { options: b.options } : {}),
    ...(b.kind === "run" ? { commands: b.commands as unknown[] } : {}),
    ...(b.kind === "run" && isPlainObject(b.resolvedSources) ? { resolvedSources: b.resolvedSources } : {}),
    ...(b.kind === "run" && isPlainObject(b.audioContext) ? { audioContext: b.audioContext } : {}),
  };
  const waitMs = NLE_WAIT_MS_BY_KIND[b.kind];
  const now = Date.now();
  const d = enqueueAsk(username, p.client, ask, now, now + waitMs);
  const answer = new Promise<BridgeReply | null>((resolve) => {
    let settled = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    const finish = (r: BridgeReply | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      resolve(r);
    };
    const timer = setTimeout(() => finish(null), waitMs);
    waiting.set(ask.id, { username, done: finish });
    if (!(process.env.VITEST && !process.env.DATA_DIR)) {
      poll = setInterval(() => {
        const db = d ?? openBridgeDb();
        if (!db) return;
        const persisted = readPersistedReply(db, ask.id);
        if (persisted) finish(persisted);
      }, CROSS_PROCESS_POLL_MS);
      poll.unref?.();
    }
  });
  announce(username, `nle:${p.client}`);
  const r = await answer;
  waiting.delete(ask.id);
  cleanupAsk(d, username, p.client, ask.id);
  if (!r) return c.json({ status: "not_open", note: NOT_OPEN });
  return r.error ? c.json({ error: r.error }, 400) : c.json({ status: "done", ...(r.result !== undefined ? { result: r.result } : {}) });
});

/** The requests for this window (?client=), each handed over once. */
nleBridgeApp.get("/pending", (c) => {
  const asks = claimPendingAsks(c.get("user").username, c.req.query("client") ?? "");
  return c.json({ requests: asks });
});

/** The page's answer to a request: { id, result } or { id, error }. One for a request no longer waited for is dropped. */
nleBridgeApp.post("/reply", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { id?: unknown; result?: unknown; error?: unknown };
  if (typeof b.id !== "string" || !b.id || b.id.length > 128) return c.body(null, 204);
  const username = c.get("user").username;
  const reply: BridgeReply = typeof b.error === "string" ? { error: b.error.slice(0, 500) } : { result: b.result };
  const w = waiting.get(b.id);
  if (w && w.username === username) {
    waiting.delete(b.id);
    w.done(reply);
    return c.body(null, 204);
  }
  const now = Date.now();
  const d = openBridgeDb(now);
  if (d) {
    try {
      d.prepare(`
        INSERT INTO nle_asks (id, username, client, payload, state, reply_json, reply_error, created_at, expires_at)
        VALUES (?, ?, '', '{}', 'replied', ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          state = 'replied',
          reply_json = excluded.reply_json,
          reply_error = excluded.reply_error
        WHERE nle_asks.username = excluded.username
          AND nle_asks.state IN ('queued', 'claimed')
          AND nle_asks.expires_at > ?
      `).run(
        b.id,
        username,
        reply.error === undefined && reply.result !== undefined ? JSON.stringify(reply.result) : null,
        reply.error ?? null,
        now,
        now + NLE_WAIT_MS_BY_KIND.run,
        now,
      );
    } catch {
      /* ignore */
    }
  }
  return c.body(null, 204);
});
