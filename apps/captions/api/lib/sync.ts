import { randomUUID } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { streamSSE } from "hono/streaming";
import type { AuthVars } from "../auth";
import { holdLine } from "./clients";

/**
 * Live change notices: the app keeps a saved copy of every list it shows (src/lib/local-cache.ts) and this stream tells
 * it which ones changed, so a screen never polls and never waits. A notice carries no data, only
 * { seq, topic, origin }: `seq` counts every change since this server started, `topic` is the first part of the
 * changed address after /api ("review", "workshop", "x/<plug-in>"), `origin` is the tab that made the write (its
 * X-CT-Client header), so that tab does not refetch what it just saved. Workspace-scoped topics fan out to every member
 * of the same team/workspace so teammates see each other's changes live without leaking across workspaces.
 * An "assistant" notice may also carry `chat`: the one assistant chat that changed (api/assistant.ts).
 * The browser derives the same topic from a saved list's address (topicOf, src/lib/sync.ts).
 */

export const bootId = randomUUID();
let seq = 0;
/** account → topic → the seq of its newest change, for the hello a (re)connecting tab compares against */
const latest = new Map<string, Map<string, number>>();
type Listener = (n: { seq: number; topic: string; origin: string | null; chat?: string }) => void;
const listeners = new Map<string, Set<Listener>>();

/** Topics whose data is shared across a workspace/team and should fan out to teammates. */
const WORKSPACE_TOPICS = new Set([
  "review",
  "editor",
  "workshop",
  "workshop-share",
  "library",
  "folders",
  "designs",
  "stories",
  "animator",
  "documents",
  "clips",
  "projects",
]);

const isWorkspaceTopic = (topic: string) => WORKSPACE_TOPICS.has(topic) || topic.startsWith("x/");

export interface SyncTeamMember {
  username: string;
  role: string;
  workspaces?: string[];
  workspaceRoles?: Record<string, unknown>;
}

export interface SyncTeam {
  id: string;
  members: SyncTeamMember[];
}

type TeamsLookup = (username: string) => SyncTeam[];
let teamsLookup: TeamsLookup | null = null;

/** Registers the in-memory teams lookup (called by lib/workspaces.ts at module init to avoid per-write disk reads). */
export function registerTeamsLookup(fn: TeamsLookup): void {
  teamsLookup = fn;
}

function readTeamsFor(username: string): SyncTeam[] {
  if (!teamsLookup) return [];
  try {
    return teamsLookup(username);
  } catch {
    return [];
  }
}

/**
 * Resolves every account that should receive live change notices for a write by `owner` in `workspaceId`.
 * Always includes `owner`. Fans out only to teammates who share access to `workspaceId` (or the same team when
 * no brand-level restrictions are configured), never leaking to unrelated teams or ungranted brand workspaces.
 */
const memberGrants = (m: SyncTeamMember): string[] => [
  ...(m.workspaces ?? []),
  ...Object.keys(m.workspaceRoles ?? {}),
];

const memberHasBrand = (m: SyncTeamMember, workspaceId: string): boolean =>
  !!(m.workspaces?.includes(workspaceId) || m.workspaceRoles?.[workspaceId]);

export function workspaceSubscribers(owner: string, workspaceId?: string): string[] {
  const out = new Set<string>([owner]);
  try {
    const teams = readTeamsFor(owner);
    for (const team of teams) {
      if (team.members.length <= 1) continue;
      const actor = team.members.find((m) => m.username === owner);
      if (!actor) continue;
      const members = team.members;
      const hasScopedMembers = members.some((m) => m.role !== "owner" && memberGrants(m).length > 0);
      if (workspaceId && workspaceId !== team.id) {
        // Brand/client workspace: only fan out inside teams where actor is owner or explicitly granted this workspace
        if (actor.role !== "owner" && !memberHasBrand(actor, workspaceId)) continue;
        for (const m of members) {
          if (m.role === "owner" || memberHasBrand(m, workspaceId) || !hasScopedMembers) out.add(m.username);
        }
        continue;
      }
      if (workspaceId === team.id) {
        for (const m of members) out.add(m.username);
        continue;
      }
      if (!hasScopedMembers) {
        for (const m of members) out.add(m.username);
        continue;
      }
      // No workspaceId provided on a team that uses per-brand grants:
      if (actor.role === "owner") {
        for (const m of members) {
          if (m.role === "owner" || memberGrants(m).length > 0) out.add(m.username);
        }
      } else {
        const mine = new Set(memberGrants(actor));
        if (mine.size > 0) {
          for (const m of members) {
            if (m.role === "owner" || memberGrants(m).some((id) => mine.has(id))) out.add(m.username);
          }
        }
      }
    }
  } catch {
    /* corrupt or absent workspaces.json: fall back to owner-only */
  }
  return [...out];
}

/** Accounts notified for `(owner, topic, workspaceId)`. Personal topics always stay owner-only. */
export function subscribersFor(owner: string, topic: string, workspaceId?: string): string[] {
  if (!isWorkspaceTopic(topic)) return [owner];
  return workspaceSubscribers(owner, workspaceId);
}

const leaveFns = new Set<() => void>();
let left = false;
/**
 * This process is on its way out: a deploy's reload has the next one listening already (boot.ts, on pm2's SIGINT). Every
 * request held open here (this stream, the computers' and workers' long polls) ends now, so its caller asks again and
 * reaches the next process, and the old one exits once nothing is open.
 */
export function leave(): void {
  left = true;
  for (const fn of [...leaveFns]) fn();
  leaveFns.clear();
}
/** Runs `fn` when this process leaves (at once if it has). Returns the undo, for a request that ended first. */
export function onLeave(fn: () => void): () => void {
  if (left) {
    fn();
    return () => {};
  }
  leaveFns.add(fn);
  return () => void leaveFns.delete(fn);
}

/** The topic of an /api address: "/api/review/x" → "review", "/api/x/ba/editor" → "x/ba". Null outside /api. */
export function topicOf(path: string): string | null {
  const m = /^\/api\/(x\/[^/?#]+|[^/?#]+)/.exec(path);
  return m ? m[1] : null;
}

/** Tell this account's (and workspace teammates' for workspace topics) open tabs that a topic changed. */
export function announce(owner: string, topic: string, origin: string | null = null, chat?: string, workspaceId?: string): void {
  const n = { seq: ++seq, topic, origin, ...(chat ? { chat } : {}) };
  for (const user of subscribersFor(owner, topic, workspaceId)) {
    let topics = latest.get(user);
    if (!topics) latest.set(user, (topics = new Map()));
    topics.set(topic, n.seq);
    for (const l of listeners.get(user) ?? []) l(n);
  }
}

export const currentSeq = () => seq;

/** How many change streams this account has open now (a window or a phone listening; it says nothing of which screen is up). */
export const streamsOpen = (owner: string): number => listeners.get(owner)?.size ?? 0;

/** Writes that change nothing anyone sees: the stream itself, sign-in, upload chunks, read marks, worker heartbeats. */
const QUIET = /^\/api\/(?:sync|auth|account|activity)(?:\/|$)|\/uploads?\/[^/]+(?:\/parts\/[^/]+)?$|\/(?:seen|heartbeat|ping|wait)$/;

/** After a successful write (not a GET, not a 204 "nothing happened"), announce its topic to the writer's account and workspace teammates. */
export const announceWrites: MiddlewareHandler<{ Variables: AuthVars }> = async (c, next) => {
  await next();
  const m = c.req.method;
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return;
  if (c.res.status < 200 || c.res.status >= 300 || c.res.status === 204) return;
  if (QUIET.test(c.req.path)) return;
  // These checks announce actual changes themselves. A preview must not cause another refresh.
  if (c.req.path === "/api/pack-catalog/updates" || c.req.path === "/api/library/social/batch" || c.req.path === "/api/library/social/review-data") return;
  const owner = c.get("user")?.username;
  const topic = topicOf(c.req.path);
  const workspaceId = c.req.header("x-ct-workspace")?.trim() || undefined;
  if (owner && topic) announce(owner, topic, c.req.header("x-ct-client") ?? null, undefined, workspaceId);
};

/** GET /api/sync/events: a hello (boot id, seq, each topic's newest seq), then one "change" per change, a ping every 15 s. */
export const syncApp = new Hono<{ Variables: AuthVars }>();
syncApp.get("/events", (c) => {
  const owner = c.get("user")?.username;
  if (!owner) return c.json({ error: "Unauthorized" }, 401);
  c.header("Cache-Control", "no-store");
  c.header("X-Accel-Buffering", "no"); // nginx passes each event on at once
  return streamSSE(c, async (stream) => {
    const topics = Object.fromEntries(latest.get(owner) ?? []);
    await stream.writeSSE({ event: "hello", data: JSON.stringify({ boot: bootId, seq, topics }) });
    await new Promise<void>((done) => {
      const send: Listener = (n) => void stream.writeSSE({ event: "change", data: JSON.stringify(n) });
      let set = listeners.get(owner);
      if (!set) listeners.set(owner, (set = new Set()));
      set.add(send);
      const ping = setInterval(() => void stream.writeSSE({ event: "ping", data: "" }), 15_000);
      const end = () => {
        clearInterval(ping);
        set.delete(send);
        off();
        release();
        done();
      };
      // a phone's session: listed as connected while this is open, and a revoke ends it at once
      const sid = c.get("clientSession");
      const release = sid ? holdLine(sid, () => void stream.close().finally(end)) : () => {};
      // a reload: the stream ends cleanly and the browser opens it again within 250 ms (retry), on the next process,
      // well before the page's "Reconnecting" (2 s); its hello's new boot id has every list refetch
      const off = onLeave(() => void stream.writeSSE({ event: "bye", data: "", retry: 250 }).finally(end));
      stream.onAbort(end);
    });
  });
});
