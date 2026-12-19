import { Hono, type Context } from "hono";
import { Steering } from "./steering";
import { track } from "./telemetry";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { DRIVERS, EFFORTS, MAX_REPORTED_MODELS, MODE_RE, differentProviderAdvice, parseMachine, type AcpCommand, type Driver, type Effort, type MacReport, type ModelInfo, type ModelMode, type Scope } from "../../contracts/providers";
import type { AssistantReceipt as Receipt } from "../../contracts/assistant";
import type { DeviceHint } from "../../contracts/devices";
import { isLimitNotice, limitLine, limitMessage, limitResetAt } from "../../contracts/plans";
import { env, keepsOverRestart } from "./env";
import { deviceName, deviceOf as deviceRecord, isOnline, noteMachineId, saveReport, tellDeviceOwner, touchDevice } from "./devices";
import { saveLimits } from "./limits";
import { leave, onLeave } from "./sync";
import { instanceIn, MODEL_RE, noteCallOutcome, providerChecks } from "./providers";
import { okId } from "./workshop/validate";
import { workspaceScope } from "./workshop/workspace";

/**
 * The AI providers on the paired Macs (contracts/providers.ts). A request waits
 * here in memory for the device its provider runs on (devices.ts): that Mac's
 * Creator Toolset app long-polls /api/devices/relay/wait with its own token.
 * It runs the request's provider CLI (`claude -p` with its identity folder, model
 * and effort; no tools, or web search for research, or a folder to read for a
 * Workshop turn) and posts the text as it is written. A device counts as on while
 * it has polled in the last 40 s (paused = it stops). What a person waits on goes
 * first; background work (deep research, the library) waits up to 10 min and takes every slot of a Mac's 4 while
 * nobody asks, one fewer for PERSON_HOLD_MS after a person's request (backgroundRoom).
 *
 * A restart of this server (a deploy) must not lose an answer the Mac is still writing. A caller that can take its
 * answer up again says so (MacOpts.keep): its request is then also kept on disk from the moment a Mac claims it
 * (DATA_DIR/mac-claude-open, never the prompt, a file or a token). The next process gives it back to that caller
 * (onAdopt) when the Mac's next post about it arrives (adoptKept), not at boot: a deploy's reload runs the old and
 * the new process side by side for some seconds, and the old one may still be answering it. The Mac notices nothing.
 * A request nobody keeps is gone with the process, as before: the Mac's next post gets 404 and it stops.
 */

export interface MacUsage {
  tokens: number;
  /** what the API would have charged (the CLI's total_cost_usd) */
  costUsd: number;
  /** input tokens read from Claude's prompt cache */
  cacheRead?: number;
  /** the rest of the split, where the answer gives one: input not from the cache, input written to it, and output */
  input?: number;
  cacheWrite?: number;
  output?: number;
  /** the model that answered, as the provider names it */
  model?: string;
  /** how big a kept Claude session is after this answer (its last message's whole input), from the Mac relay */
  context?: number;
}

/** The Claude session an answer ran in: "new" (kept for next time), "resumed", or "lost" (asked to resume, gone, ran fresh). */
export interface MacSession {
  id: string;
  state: "new" | "resumed" | "lost";
}

export interface MacOpts {
  steer?: boolean;
  /** Claude may search and read the web (WebSearch, WebFetch). */
  web?: boolean;
  /** Long work nobody watches word by word: queued behind what a person waits on. */
  background?: boolean;
  /** What it is for, in the usage tally ("Workshop", "Idea board"…). */
  label?: string;
  /** A working folder (path → text): Claude reads it with Read, Glob and Grep before answering (the Workshop's chat). */
  files?: Record<string, string>;
  /** The files are for this run only (a video part for a timeline): they go with the request, never kept on the Mac (packFor). */
  once?: boolean;
  /** Another Claude than the provider's model, e.g. Fable for a reader's review. Only for a Claude provider: any other keeps its own model. */
  model?: string;
  /** The provider instance that answers (contracts/providers.ts): its CLI, identity folder, model and effort, the device it runs on and whose settings it is. */
  provider?: { instance: string; driver: Driver; home?: string; model: string; effort: Effort; device?: string; scope?: Scope;
    /** the endpoint a plug-in instance sends its Claude requests to (ANTHROPIC_BASE_URL on the Mac); none = the CLI's own */
    baseUrl?: string;
    /** the names of the instance's environment variables; the Mac sends each its value from its own Keychain */
    envNames?: string[];
    /** ACP kinds: the launch arguments, the local command for driver "acp", and the program a manual setup gave */
    launchArgs?: string[];
    acp?: AcpCommand;
    binaryPath?: string;
    /** optional agent/session mode id (e.g. "build", "plan") */
    mode?: string; };
  /** Each tool call as Claude makes it ("Searched the web: …", "Read my-posts/INDEX.md"). */
  onStep?: (label: string) => void;
  onHeartbeat?: () => void;
  /** A Workshop session's folder, kept on the Mac with its Claude session, or an assistant chat's session (any CLI the Mac
   * keeps one for: keepsSessions). resume = that session's id from the last turn (a "gone" failure when the Mac no longer
   * has it: the caller runs the turn again without it); fork = reopen it as a new session, the original left as it was;
   * chat = an assistant chat's (its key is the chat), which every CLI keeps, not Claude's alone. */
  session?: { key: string; resume?: string; fork?: boolean; chat?: boolean; wake?: boolean };
  /** The Claude session the answer ran in (only when `session` is given). */
  onSession?: (s: MacSession) => void;
  /** The answer ended with work its AI left running on the Mac, which keeps the run for it (`onBackgroundWork`). Called before the answer resolves. */
  onBackground?: (work: MacBackground) => void;
  /**
   * Creator Toolset's own MCP server for this run (the assistant): `url` is this server's /api/mcp, `token` a job token
   * (auth.ts, ctj_…, 30 min, one turn). The job body carries both as `mcp`. What the Mac must do with it (not built yet):
   * write an --mcp-config file with { "mcpServers": { "creator-toolset": { "type": "http", "url": url,
   * "headers": { "Authorization": "Bearer " + token } } } }, pass --mcp-config <that file> --strict-mcp-config, add
   * "mcp__creator-toolset__*" to --allowedTools, and never log, persist or echo the token. The server's MCP name is
   * "creator-toolset" (mcp.ts initialize). Nothing else changes for a job without it.
   */
  mcp?: { url: string; token: string };
  /**
   * The assistant's turns only: Claude also gets this Mac's tools (Bash, Edit, Write…) with Claude Code's own
   * permission rules, and each question it would ask a person comes here. The Mac posts the same ask every few
   * seconds (/:id/ask) until the answer is no longer "waiting"; anything but "allowed" is a no.
   */
  onAsk?: (ask: MacAsk) => MacAskStatus;
  /** Claude Code `--permission-mode` for an assistant turn with `onAsk` (absent = "manual"). */
  permissionMode?: "manual" | "auto" | "bypassPermissions";
  /** The caller can take this answer up again after a restart of the server: what it needs for that (onAdopt). */
  keep?: Kept;
  /** Max time after claim. Zero disables the total deadline while keeping liveness checks. */
  timeoutMs?: number;
  /** When true, do not record a failing call outcome in provider checks (used on intermediate failover attempts). */
  skipFailOutcome?: boolean;
  /** Provider tests persist their own timed result once the selected login and model are verified. */
  skipOutcome?: boolean;
}

/** Human-readable CLI label for a provider driver, defaulting to "Claude". */
export const driverLabel = (driver?: string): string => DRIVERS.find((d) => d.id === driver)?.label ?? "Claude";

/** What a caller keeps with its request to take the answer up again after a restart; `kind` names the caller. Never a prompt, a file or a token. */
export type Kept = { kind: string } & Record<string, string | number | boolean>;

/** A permission question from Claude on the Mac: the tool, Claude's own words for it and the exact command or path. */
export interface MacAsk {
  id: string;
  tool: string;
  description: string;
  reason: string;
  detail: string;
}
export type MacAskStatus = "waiting" | "allowed" | "denied" | "expired";

/* ---- usage: every answer's tokens and API-equivalent cost, by hour (UTC) and what it was for ---- */

export type Tally = { calls: number; tokens: number; costUsd: number; byLabel?: Record<string, { calls: number; costUsd: number }> };
/** Totals, and the same split by `${scope}:${instance}` (`by`). Entries from before scopes have a bare instance id: those are the workspace's. */
type Split = Tally & { by?: Record<string, Tally> };
/**
 * hour → label → totals with their split, and under `ws` the part of them each workspace's calls made (by the
 * workspace's id). A call recorded before workspaces were kept (2026-11-16), or made in none, is in the totals only.
 */
export type UsageTally = Record<string, Record<string, Split & { ws?: Record<string, Split>; lines?: Record<string, Leaf> }>>;
/** Token types, summed over the calls whose answer gave them (the rest of `tokens` is not split). */
type Types = { input: number; cacheRead: number; cacheWrite: number; output: number };
/**
 * One provider, workspace and model's part of a label's hour (`lines`, keyed `${key}\t${workspace}\t${model}`, empty
 * parts for none), with its token types. Calls recorded before 2026-11-23 have no leaf: they count in the totals only.
 */
type Leaf = Tally & Types;
const leafKey = (key = "", workspace = "", model = "") => `${key}\t${workspace}\t${model}`;
const USAGE_FILE = () => path.join(env.dataDir, "mac-claude-usage.json");
let tally: Promise<UsageTally> | null = null;
let saving: Promise<void> = Promise.resolve();
const loadTally = () => (tally ??= readFile(USAGE_FILE(), "utf-8").then((t) => JSON.parse(t) as UsageTally).catch((): UsageTally => ({})));

const usageScope = new AsyncLocalStorage<string>();
/**
 * Work that runs outside a request (a queue's worker, a chat's reply in its own workspace) names the workspace its AI
 * calls count under. It changes nothing else: what the work reads is still its own business (workspaceScope).
 */
export const usageIn = <T>(workspace: string | undefined, fn: () => T): T => (workspace ? usageScope.run(workspace, fn) : fn());

const jobTally = new AsyncLocalStorage<Tally>();
/** One queue step's AI calls also add up in `sink` (editor/worker.ts: what an AI Editor step spent, shown on its edit). */
export const tallyInto = <T>(sink: Tally, fn: () => T): T => jobTally.run(sink, fn);
/** The workspace an AI call made now counts under: the one named for the work (usageIn), else the request's own. */
export function usageWorkspace(): string | undefined {
  const id = usageScope.getStore() ?? workspaceScope.getStore()?.id;
  return okId(id) ? id : undefined;
}

/**
 * One answer's usage, tallied by hour and label (the Mac's own, and the API path's with " (API)"), by scope and provider
 * instance, and by the workspace the call ran in. `workspace` null: in none (an answer whose request named none).
 */
export async function recordUsage(label: string, u: MacUsage, instance?: string, scope: Scope = "workspace", workspace: string | null | undefined = usageWorkspace(), sink: Tally | undefined = jobTally.getStore()): Promise<void> {
  track("ai run", {
    job: /^[\w ()+.,'-]{1,60}$/.test(label) ? label : "other",
    model: /^[\w.:@/-]{1,80}$/.test(u.model ?? "") ? u.model! : "unknown",
    tokens: u.tokens,
    input: u.input ?? 0,
    output: u.output ?? 0,
    cacheRead: u.cacheRead ?? 0,
    costUsd: Math.round(u.costUsd * 1e4) / 1e4,
  });
  if (sink) {
    sink.calls++;
    sink.tokens += u.tokens;
    sink.costUsd += u.costUsd;
    if (sink.byLabel) {
      const entry = (sink.byLabel[label] ??= { calls: 0, costUsd: 0 });
      entry.calls++;
      entry.costUsd += u.costUsd;
    }
  }
  const all = await loadTally();
  const hour = new Date().toISOString().slice(0, 13);
  const zero = (): Tally => ({ calls: 0, tokens: 0, costUsd: 0 });
  const t = ((all[hour] ??= {})[label] ??= zero());
  const add = (x: Tally) => {
    x.calls++;
    x.tokens += u.tokens;
    x.costUsd += u.costUsd;
  };
  const count = (x: Split) => {
    add(x);
    if (instance) add(((x.by ??= {})[`${scope}:${instance}`] ??= zero()));
  };
  count(t);
  if (workspace) count(((t.ws ??= {})[workspace] ??= zero()));
  const leaf = ((t.lines ??= {})[leafKey(instance && `${scope}:${instance}`, workspace ?? "", u.model)] ??= { ...zero(), input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  add(leaf);
  if (u.input !== undefined || u.output !== undefined) {
    leaf.input += u.input ?? 0;
    leaf.cacheRead += u.cacheRead ?? 0;
    leaf.cacheWrite += u.cacheWrite ?? 0;
    leaf.output += u.output ?? 0;
  }
  for (const h of Object.keys(all).sort().slice(0, -24 * 90)) delete all[h]; // 90 days
  const json = JSON.stringify(all);
  saving = saving
    .then(async () => {
      const tmp = `${USAGE_FILE()}.tmp-${process.pid}`;
      await writeFile(tmp, json);
      await rename(tmp, USAGE_FILE());
    })
    .catch((e: unknown) => console.warn(`[mac-claude] usage not saved: ${e instanceof Error ? e.message : e}`));
}

/** The tally's hours since `since` (ms). */
export async function macUsageSince(since: number): Promise<UsageTally> {
  const from = new Date(since).toISOString().slice(0, 13);
  return Object.fromEntries(Object.entries(await loadTally()).filter(([h]) => h >= from));
}

/**
 * One line of the tally: an hour's calls for one label, one provider (`key`, `${scope}:${instance}`; none = no
 * provider), one workspace (none = recorded in none) and one model (none = not recorded). The token types are there
 * on lines recorded since 2026-11-23; tokens beyond their sum were not split by the answer.
 */
export type UsageLine = Tally & { hour: string; label: string; key?: string; workspace?: string; model?: string } & Partial<Types>;

/**
 * The tally since `since` (ms) as lines that add up to its totals: each workspace's calls, then what was recorded in
 * no workspace (the totals less the workspaces' parts).
 */
export async function macUsageLines(since: number): Promise<UsageLine[]> {
  const out: UsageLine[] = [];
  const less = (a: Tally, parts: Tally[]): Tally => ({
    calls: a.calls - parts.reduce((n, x) => n + x.calls, 0),
    tokens: a.tokens - parts.reduce((n, x) => n + x.tokens, 0),
    costUsd: Math.max(0, a.costUsd - parts.reduce((n, x) => n + x.costUsd, 0)),
  });
  for (const [hour, labels] of Object.entries(await macUsageSince(since))) {
    for (const [label, t] of Object.entries(labels)) {
      const push = (x: Tally, key?: string, workspace?: string) => void (x.calls > 0 && out.push({ hour, label, ...(key ? { key } : {}), ...(workspace ? { workspace } : {}), calls: x.calls, tokens: x.tokens, costUsd: x.costUsd }));
      const lines = (s: Split, workspace?: string) => {
        const by = Object.entries(s.by ?? {});
        for (const [key, x] of by) push(x, key, workspace);
        push(less(s, by.map(([, x]) => x)), undefined, workspace); // no provider: the API path, a stopped run
      };
      const start = out.length;
      const ws = Object.entries(t.ws ?? {});
      for (const [id, s] of ws) lines(s, id);
      lines({ ...less(t, ws.map(([, s]) => s)), by: Object.fromEntries(Object.entries(t.by ?? {}).map(([key, x]) => [key, less(x, ws.flatMap(([, s]) => s.by?.[key] ?? []))])) });
      // the calls with a leaf leave the line they are in: what stays there is the older calls', with no model
      const leaves = Object.entries(t.lines ?? {});
      if (!leaves.length) continue;
      const older = out.splice(start);
      for (const [k, x] of leaves) {
        const [key, workspace, model] = k.split("\t");
        const o = older.find((l) => (l.key ?? "") === key && (l.workspace ?? "") === workspace);
        if (o) Object.assign(o, less(o, [x]));
        if (x.calls > 0) out.push({ hour, label, ...(key ? { key } : {}), ...(workspace ? { workspace } : {}), ...(model ? { model } : {}), calls: x.calls, tokens: x.tokens, costUsd: x.costUsd, input: x.input, cacheRead: x.cacheRead, cacheWrite: x.cacheWrite, output: x.output });
      }
      out.push(...older.filter((l) => l.calls > 0));
    }
  }
  return out;
}

/** Why an answer from the Mac did not come, so callers can tell a Stop from a limit from a Mac that never picked up. */
export type MacErrorKind = "disconnected" | "unclaimed" | "stopped" | "timeout" | "limit" | "failed" | "gone";
/** The kinds a caller may move to the next provider of the same scope: the Mac never picked the request up, or Claude's usage limit turned it away. Any other kind means Claude already had it: a Stop, timeout or failure is reported, never swapped. */
export const MAC_MISS = new Set<MacErrorKind>(["unclaimed", "limit"]);

export class MacClaudeError extends Error {
  /** what the run had used before it failed (the relay sends the CLI's usage with a fail) */
  usage?: MacUsage;
  /** a usage limit or rate limit turned it away; `until` is when it opens again, when the refusal said (limitResetAt) */
  limited?: { until: number | null };
  constructor(message: string, readonly kind: MacErrorKind) {
    super(message);
    this.name = "MacClaudeError";
  }
}


interface Req {
  steering?: Steering;
  id: string;
  /** the queue step it was asked for, whose spend it adds to (tallyInto); not kept across a restart */
  sink?: Tally;
  /** the device that may claim it: the provider's (contracts/providers.ts) */
  device: string;
  system: string;
  user: string;
  web: boolean;
  background: boolean;
  label: string;
  files?: Record<string, string>;
  once?: boolean;
  model?: string;
  provider?: MacOpts["provider"];
  /** the workspace its usage counts under, read when it was asked (the answer arrives in the computer's own request) */
  workspace?: string;
  onStep?: (label: string) => void;
  onHeartbeat?: () => void;
  session?: MacOpts["session"];
  mcp?: MacOpts["mcp"];
  onAsk?: MacOpts["onAsk"];
  permissionMode?: MacOpts["permissionMode"];
  keep?: Kept;
  timeoutMs?: number;
  skipFailOutcome?: boolean;
  /** This app saves terminal posts before sending them and reconciles its requests at each poll. */
  durable?: boolean;
  claimed: boolean;
  /** start of the optional deadline, adjusted for time spent waiting for permission (/:id/ask) */
  claimedAt: number;
  /** the last post was an ask answered "waiting" at this time */
  waitedAt?: number;
  text: string;
  seen: number;
  /** deltas run one after another, like a stream's */
  chain: Promise<void>;
  onDelta: (text: string) => Promise<void> | void;
  done: (text: string, usage?: MacUsage, session?: MacSession, background?: MacBackground) => void;
  fail: (e: Error) => void;
}

const reqs = new Map<string, Req>();

type ReplyDelivery = {
  steered: (keep: Kept, id: string) => void;
  begin: (keep: Kept, receipt: Receipt) => Promise<(() => void) | undefined>;
  received: (device: string, id: string) => Receipt["outcome"] | undefined;
  changed: (keep: Kept) => void;
};
let delivery: ReplyDelivery | undefined;
export const onReplyDelivery = (site: ReplyDelivery): void => void (delivery = site);
const finishing = new Set<string>();
const awaitingComputer = new Map<string, number>();
export const waitingForRelay = (turn: string): boolean => awaitingComputer.has(turn);

export const refusedDelivery = (turn: string) => awaitingComputer.get(turn);
function waiting(r: Req, value: boolean, refused = 0) {
  if (!r.durable || !r.keep) return;
  const turn = String(r.keep.turn);
  if (awaitingComputer.get(turn) === (value ? refused : undefined)) return;
  if (value) awaitingComputer.set(turn, refused);
  else awaitingComputer.delete(turn);
  delivery?.changed(r.keep);
}

/** A relay poll means this computer can take queued assistant work again. */
let relayReady: ((device: string) => void) | undefined;
export const onRelayReady = (fn: (device: string) => void): void => void (relayReady = fn);

/** the polls waiting for a request, each for its device; `step` asks again whether the hint is due (a poll that listed editor kinds) */
let waiters: Array<{ device: string; durable: boolean; fn: (r: Req | DeviceHint | null) => void; step?: () => Promise<DeviceHint | null> }> = [];
const reportRefreshes = new Map<string, { id: string; queued: boolean; done: Promise<boolean>; finish: (received: boolean) => void }>();

/** One probe per computer. A regular background report or a previous refresh can't finish this request. */
export function requestDeviceReport(device: string): Promise<boolean> {
  const current = reportRefreshes.get(device);
  if (current) return current.done;
  const idx = waiters.findIndex((w) => w.device === device);
  if (idx < 0 && !isOnline(device)) return Promise.resolve(false);
  const id = randomUUID();
  let resolve!: (received: boolean) => void;
  const done = new Promise<boolean>((r) => { resolve = r; });
  const finish = (received: boolean) => {
    clearTimeout(timer);
    reportRefreshes.delete(device);
    resolve(received);
  };
  // Older apps don't echo the id. Bound the wait and let the caller use the latest report available.
  const timer = setTimeout(() => finish(false), 15_000);
  reportRefreshes.set(device, { id, queued: idx < 0, done, finish });
  if (idx >= 0) {
    const [w] = waiters.splice(idx, 1);
    w!.fn({ refreshReport: true, refreshId: id });
  }
  return done;
}

/** A step a device may claim was queued (a cut-out, lib/cutouts.ts): each held poll that listed editor kinds is asked again and answered with the hint when it is due. */
export async function wakeEditorPolls(): Promise<void> {
  // never rejects: it runs unawaited, and an unhandled rejection ends the server (folder-plugins.ts)
  for (const w of [...waiters]) {
    const hint = w.step && (await w.step().catch(() => null));
    if (!hint || !waiters.includes(w)) continue;
    waiters = waiters.filter((x) => x !== w);
    w.fn(hint);
  }
}

/**
 * How many answers a restart of this server would lose right now: every request but those a Mac is writing for a
 * caller that takes them up again (MacOpts.keep). /api/health says it, and a deploy waits for 0 before it restarts.
 */
export const answersAtRisk = (): number => [...reqs.values()].filter((r) => !(r.claimed && r.keep)).length;

/**
 * how long a request waits for the Mac before its caller falls back; longer while the Mac is on but every slot runs.
 * afterStart: a restart of this server cuts every Mac's poll off, and a relay then waits up to 30 s before it polls
 * again (its own back-off), so a request made in this process's first 45 s waits that long.
 */
const PATIENCE_MS = { now: 15_000, busy: 3 * 60_000, background: 10 * 60_000, afterStart: 45_000 };
const startedAt = Date.now();
/** the Mac runs this many Claude calls at once (the Mac relay SLOTS) */
const MAC_SLOTS = 4;
/** the most background requests a Mac runs at once: all its slots, while nobody asks (backgroundRoom) */
export const BACKGROUND_SLOTS = MAC_SLOTS;
/** after a person's request, one slot stays free this long (a working session), so their next one never waits behind background calls */
const PERSON_HOLD_MS = 30 * 60_000;
/** when a person last asked, by device */
const personAt = new Map<string, number>();
/** How many background requests a device may run now: one fewer while a person asked in the last PERSON_HOLD_MS. */
export const backgroundRoom = (device: string, now = Date.now()): number =>
  now - (personAt.get(device) ?? -Infinity) < PERSON_HOLD_MS ? MAC_SLOTS - 1 : MAC_SLOTS;
/** the Mac posts at least every 20 s while Claude thinks */
export const SILENT_MS = 60_000;
const TOTAL_MS = 20 * 60_000;

const occupying = (r: Req, device: string) => r.claimed && r.device === device && !waitingForRelay(String(r.keep?.turn));
const macFull = (device: string) => [...reqs.values()].filter((r) => occupying(r, device)).length >= MAC_SLOTS;

/** How long a request waits: the Mac on but full is working, so a person waits longer for it than for a silent Mac. */
export function patienceMs(background: boolean, busy: boolean, sinceStart = Infinity): number {
  const usual = background ? PATIENCE_MS.background : busy ? PATIENCE_MS.busy : PATIENCE_MS.now;
  return sinceStart < PATIENCE_MS.afterStart ? Math.max(usual, PATIENCE_MS.afterStart) : usual;
}

/** The next request for a device: what a person waits on first, background only while one of its slots is free. */
function next(device: string): Req | undefined {
  const open = [...reqs.values()].filter((r) => !r.claimed && r.device === device);
  const busy = [...reqs.values()].filter((r) => r.background && occupying(r, device)).length;
  return open.find((r) => !r.background) ?? (busy < backgroundRoom(device) ? open.find((r) => r.background) : undefined);
}

function claim(r: Req, durable: boolean): Req {
  if (durable && r.keep?.kind === "assistant") r.durable = true;
  r.claimed = true;
  r.claimedAt = r.seen = Date.now();
  keepOpen(r);
  return r;
}

/* ---- claimed requests kept on disk, so a restart doesn't lose their answers ---- */

/** What the file holds: who runs it and for whom. The Mac already has the prompt, the files and the token. */
type Saved = Pick<Req, "id" | "device" | "web" | "background" | "label" | "model" | "provider" | "workspace" | "session" | "timeoutMs" | "durable"> & { keep: Kept };
// A stopped supervisor can outlive the app. Keep the cancellation for the
// owning computer until it has written the request-specific stop marker.
const stopDir = (device: string) => path.join(env.dataDir, "assistant-stops", createHash("sha256").update(device).digest("hex"));
function queueStop(r: Req) {
  if (!r.durable || !r.claimed || typeof r.keep?.jobKey !== "string") return;
  const dir = stopDir(r.device);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, r.id);
  writeFileSync(file + ".writing", r.keep.jobKey, { mode: 0o600 });
  renameSync(file + ".writing", file);
}
function stopsFor(device: string, acknowledged: unknown[]) {
  const dir = stopDir(device);
  try {
    const ids = readdirSync(dir).filter(id => /^[a-f0-9-]{36}$/.test(id));
    const done = new Set(acknowledged);
    return ids.flatMap(id => {
      const file = path.join(dir, id);
      if (!done.has(id)) return [{ id, jobKey: readFileSync(file, "utf8") }];
      rmSync(file, { force: true });
      return [];
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return [];
  }
}

const openDir = () => path.join(env.dataDir, "mac-claude-open");
const openFile = (id: string) => path.join(openDir(), `${id}.json`);

function keepOpen(r: Req): void {
  if (!r.keep || !keepsOverRestart()) return;
  const saved: Saved = { id: r.id, durable: r.durable, device: r.device, web: r.web, background: r.background, label: r.label, model: r.model, provider: r.provider, workspace: r.workspace, session: r.session, ...(r.timeoutMs !== undefined ? { timeoutMs: r.timeoutMs } : {}), keep: r.keep };
  try {
    mkdirSync(openDir(), { recursive: true, mode: 0o700 });
    const tmp = `${openFile(r.id)}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(saved), { mode: 0o600 });
    renameSync(tmp, openFile(r.id));
  } catch (e) {
    // the answer still arrives while this process lives
    console.warn(`[mac-claude] request not kept for a restart: ${e instanceof Error ? e.message : e}`);
  }
}

const dropOpen = (name: string): void => rmSync(path.join(openDir(), name), { force: true });

function readOpen(id: string): Saved | null {
  try {
    const s = JSON.parse(readFileSync(openFile(id), "utf-8")) as Saved;
    return s.id === id && typeof s.device === "string" && typeof s.keep?.kind === "string" ? s : null;
  } catch {
    return null;
  }
}

/** An answer a restart left running on a Mac: its request's id and what its caller kept. */
export type Open = Pick<Saved, "id" | "keep" | "device" | "provider" | "session">;
const adopters = new Map<string, (open: Open[]) => void>();
/**
 * A caller that can take its answers up again says so once, when it loads. `take` gets several at once (it may have to
 * know them all before it reads its own data) and calls adoptMacClaude for each, or leaves one (it is then dropped).
 */
export const onAdopt = (kind: string, take: (open: Open[]) => void): void => void adopters.set(kind, take);

/**
 * The answers kept on disk that this process isn't running: left by the process before it. That one may still be
 * alive and answering them (a deploy's reload runs the old and the new side by side for some seconds), so nothing is
 * taken up just because it is here. Never on a dev server (keepsOverRestart).
 */
export function keptOpen(): Open[] {
  if (!keepsOverRestart()) return [];
  let names: string[] = [];
  try {
    names = readdirSync(openDir());
  } catch {
    return []; // nothing was ever kept
  }
  return names.flatMap((name) => {
    const id = name.replace(/\.json$/, "");
    const saved = name.endsWith(".json") && !reqs.has(id) && !finishing.has(id) ? readOpen(id) : null;
    return saved ? [saved] : [];
  });
}

/**
 * The kept answers `pick` chooses go back to their callers, and one nobody takes is dropped (its Mac's next post gets
 * 404 and it stops). When: a Mac posts about one (relayRoutes), its person stops it, or it has been silent for a
 * minute after the restart (the callers ask).
 */
export function adoptKept(pick: (open: Open) => boolean): void {
  const found = keptOpen().filter(pick);
  for (const [kind, take] of adopters) {
    const mine = found.filter((o) => o.keep.kind === kind);
    try {
      if (mine.length) take(mine);
    } catch (e) {
      console.warn(`[mac-claude] ${kind}: answers not taken up after the restart: ${e instanceof Error ? e.message : e}`);
    }
  }
  for (const o of found) if (!reqs.has(o.id)) dropOpen(`${o.id}.json`);
}

/** At boot: answers kept for a caller that no longer takes them are dropped. */
export const dropUnowned = (): void => adoptKept((o) => !adopters.has(o.keep.kind));

let leaving = false;
/**
 * When this process leaves (lib/sync.ts leave): the polls it holds end now, so each computer asks again at once and
 * reaches the next process (a poll cut off by the kill makes the relay wait 30 s), and a post about a running answer is
 * turned away with 503: the relay sends it again, to the next process.
 */
onLeave(() => {
  leaving = true;
  for (const refresh of reportRefreshes.values()) refresh.finish(false);
  for (const w of waiters.splice(0)) w.fn(null);
});
export { leave };

/**
 * Takes up an answer a restart left running: the promise streamMacClaude would have given, fed by the same Mac. Its
 * total timer, if any, starts again. Older saved assistant requests also get the new open-ended lifetime.
 */
export function adoptMacClaude(id: string, cancel: AbortSignal | undefined, onDelta: (text: string) => Promise<void> | void, hooks: Hooks = {}): Promise<string> | null {
  const saved = reqs.has(id) ? null : readOpen(id);
  return saved && wait({ ...saved, ...(saved.keep.kind === "assistant" ? { timeoutMs: 0 } : {}), system: "", user: "" }, true, cancel, onDelta, undefined, hooks);
}

/** Hand waiting requests to the polls of the devices they are for. */
function pump() {
  for (let i = 0; i < waiters.length; ) {
    const w = waiters[i]!;
    const r = next(w.device);
    if (!r) {
      i++;
      continue;
    }
    waiters.splice(i, 1);
    w.fn(claim(r, w.durable));
  }
}

/** One answer from Claude on the Mac; onDelta gets the whole text so far. Rejects with a MacClaudeError (its kind says why) so a caller can fall back. */
export function streamMacClaude(
  system: string,
  user: string,
  cancel: AbortSignal | undefined,
  onDelta: (text: string) => Promise<void> | void,
  onUsage?: (u: MacUsage) => void,
  opts: MacOpts = {},
): Promise<string> {
  // Note: no device = nothing to run it: an unclaimed miss, so an API-key fallback may still answer
  if (!opts.provider?.device) return Promise.reject(new MacClaudeError("No Mac runs this provider: pick one in Settings → Providers", "unclaimed"));
  return wait(
    { id: randomUUID(), device: opts.provider.device, system, user, web: !!opts.web, background: !!opts.background, label: opts.label ?? "other", files: opts.files, once: opts.once, model: opts.model, provider: opts.provider, workspace: usageWorkspace(), sink: jobTally.getStore(), session: opts.session, mcp: opts.mcp, permissionMode: opts.permissionMode, keep: opts.keep, timeoutMs: opts.timeoutMs, skipFailOutcome: opts.skipFailOutcome },
    false,
    cancel,
    onDelta,
    onUsage,
    opts,
  );
}

type Asked = Pick<Req, "id" | "device" | "system" | "user" | "web" | "background" | "label" | "files" | "once" | "model" | "provider" | "workspace" | "sink" | "session" | "mcp" | "permissionMode" | "keep" | "timeoutMs" | "skipFailOutcome">;
type Hooks = Pick<MacOpts, "steer" | "onStep" | "onHeartbeat" | "onAsk" | "onSession" | "onBackground" | "skipOutcome">;

/** The promise of one request's answer: a new one waits for its Mac, one taken up after a restart (`claimed`) is already with it. */
function wait(asked: Asked, claimed: boolean, cancel: AbortSignal | undefined, onDelta: (text: string) => Promise<void> | void, onUsage: ((u: MacUsage) => void) | undefined, hooks: Hooks): Promise<string> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timeoutMs = asked.timeoutMs ?? TOTAL_MS;
    let receivedText = false;
    const r: Req = {
      ...asked,
      steering: cancel && (hooks.steer || asked.keep?.kind === "assistant") ? new Steering(cancel) : undefined,
      onStep: hooks.onStep,
      onHeartbeat: hooks.onHeartbeat,
      onAsk: hooks.onAsk,
      claimed,
      claimedAt: claimed ? started : 0,
      text: "",
      seen: started,
      chain: Promise.resolve(),
      onDelta: (text) => {
        // A long turn can keep streaming for minutes. Clear a matching failure as soon as a real
        // answer starts, without treating a heartbeat or a limit notice as a recovery.
        if (!receivedText && text.trim()) {
          receivedText = true;
          const p = r.provider;
          if (p?.scope && p.instance && !hooks.skipOutcome) {
            const last = providerChecks()[`${p.scope}:${p.instance}`] ?? instanceIn(p.scope, p.instance)?.lastCheck;
            if (last?.ok === false && last.model === askedModel(r) && !isLimitNotice(text)) noteOutcome(true);
          }
        }
        return onDelta(text);
      },
      done: (text, usage, session, background) => {
        end();
        if (usage) {
          console.log(`[mac-claude] ${r.label}${r.provider ? ` (${r.provider.instance})` : ""}: ${usage.tokens} tokens, $${usage.costUsd.toFixed(2)} API-equivalent`);
          void recordUsage(r.label, usage, r.provider?.instance, r.provider?.scope, r.workspace ?? null, r.sink);
          onUsage?.(usage);
        }
        if (session) hooks.onSession?.(session);
        if (background && text.trim()) hooks.onBackground?.(background);
        if (text.trim()) {
          noteOutcome(true);
          resolve(text);
        } else {
          const msg = `${driverLabel(r.provider?.driver)} returned an empty answer`;
          noteOutcome(false, msg);
          reject(new MacClaudeError(msg, "failed"));
        }
      },
      fail: (e) => {
        end();
        // the AI itself failed (not a stop, a usage limit, or a Mac that did not pick the request up): its check says so
        if (e instanceof MacClaudeError && (e.kind === "failed" || e.kind === "timeout")) noteOutcome(false, e.message);
        // a usage limit: the AI works, its plan is used up; Settings and the Media Library say so until it answers again
        if (e instanceof MacClaudeError && e.kind === "limit") noteOutcome(true, undefined, limitLine(e.message), e.limited?.until ?? undefined);
        reject(e);
      },
    };
    // the instance this call went through, if any: its outcome is recorded as that instance's check
    const noteOutcome = (ok: boolean, error?: string, note?: string, resetAt?: number) => {
      if (hooks.skipOutcome || (!ok && r.skipFailOutcome)) return;
      const p = r.provider;
      if (p?.scope && p.instance) void noteCallOutcome(p.scope, p.instance, ok, error, note, { ...p, model: askedModel(r) }, resetAt).catch(() => {});
    };
    const onAbort = () => {
      try { queueStop(r); }
      catch { console.warn("[mac-claude] Could not save the command cancellation"); }
      r.fail(new MacClaudeError("Stopped", "stopped"));
    };
    let availableSince = started;
    const tickMs = timeoutMs > 0 ? Math.min(5_000, Math.max(50, Math.floor(timeoutMs / 2))) : 5_000;
    const check = setInterval(() => {
      // on its way out: its answers are the next process's now (their posts are turned away here), so nothing is failed for silence
      if (leaving) return;
      const now = Date.now();
      const on = isOnline(r.device);
      // only a real server gives the time after its start: under tests and on a dev server the Macs' polls were never cut
      if (!r.claimed) {
        const busy = on && macFull(r.device);
        // A healthy full relay cannot poll. Give it the normal pickup window once a slot opens.
        if (busy && r.keep?.kind === "assistant" && timeoutMs === 0) {
          availableSince = now;
          r.onHeartbeat?.(); // its tool token was issued before queuing
        } else if (now - availableSince > patienceMs(r.background, busy, env.isProduction ? started - startedAt : Infinity))
          r.fail(new MacClaudeError(unclaimedMessage(r.device, on), "unclaimed"));
      } else if (now - r.seen > SILENT_MS) {
        // A saved answer may come back hours later. Only a poll from this computer
        // can tell us the app no longer has the request. Stop still aborts it now.
        if (r.durable && deviceRecord(r.device)) waiting(r, true, refusedDelivery(String(r.keep?.turn)));
        else r.fail(new MacClaudeError("The Mac stopped answering", "disconnected"));
      } else if (timeoutMs > 0 && now - r.claimedAt >= timeoutMs) {
        const mins = Math.max(1, Math.round(timeoutMs / 60_000));
        r.fail(new MacClaudeError(`${driverLabel(r.provider?.driver)} took over ${mins} ${mins === 1 ? "minute" : "minutes"}`, "timeout"));
      }
    }, tickMs);
    function end() {
      clearInterval(check);
      r.steering?.close();
      reqs.delete(r.id);
      waiting(r, false);
      if (r.keep && !finishing.has(r.id)) dropOpen(`${r.id}.json`);
      cancel?.removeEventListener("abort", onAbort);
      pump(); // a background slot may be free now
    }
    reqs.set(r.id, r);
    if (!r.background && !claimed) personAt.set(r.device, started);
    cancel?.addEventListener("abort", onAbort);
    pump();
  });
}

const unclaimedMessage = (device: string, on: boolean): string =>
  on ? `${deviceName(device)} did not pick up the request` : `${deviceName(device)} is offline: open the Creator Toolset Mac app on it`;

/**
 * The relay's routes for a device (mounted at /api/devices/relay, its ctd_ token). `deviceOf` says which device the
 * caller is (null = not allowed).
 */
export function relayRoutes(deviceOf: (c: Context) => string | null, editorWaits?: (device: string, kinds: unknown, work?: unknown) => Promise<DeviceHint | null>) {
  const app = new Hono<{ Variables: { device: string } }>();

  /** Any call from the relay says its device is here: a running job's text, step, done or fail keeps it on while every slot is busy (no poll then). */
  app.use("*", async (c, next) => {
    const device = deviceOf(c);
    if (!device) return c.json({ error: "Unauthorized" }, 401);
    c.set("device", device);
    touchDevice(device, c.req.header("user-agent"));
    // on its way out (leave): a post about a running answer goes to the next process (the relay sends it again on 503)
    if (leaving && /\/(text|step|ask|done|fail)$/.test(c.req.path)) return c.json({ error: "Restarting" }, 503);
    await next();
  });

  /** A waiting request for this device, or 204 after 25 s. A relay that sends {blobs: true} keeps big files itself (packFor);
   *  one that sends {sessions: true} keeps an assistant chat's session for every CLI it runs (keepsSessions). */
  app.post("/wait", async (c) => {
    if (leaving) return c.body(null, 204); // ask again: the next process answers
    const device = c.get("device");
    const b = await body(c);
    const keeps = b.blobs === true;
    if (b.sessions === true) sessionMacs.add(device);
    else sessionMacs.delete(device);
    if (b.background === true) workMacs.add(device);
    else workMacs.delete(device);
    const durable = Array.isArray(b.activeReplies);
    const active = new Set(Array.isArray(b.activeReplies) ? b.activeReplies : []);
    const refused = (b.refusedReplies ?? {}) as Record<string, unknown>;
    const stops = Array.isArray(b.stoppedReplies) ? stopsFor(device, b.stoppedReplies) : [];
    if (stops.length) return c.json({ stopJobs: stops });
    for (const r of reqs.values()) {
      if (r.device !== device || !r.durable || !r.claimed) continue;
      const status = refused[r.id];
      if (typeof status === "number" && status >= 400 && status < 500) {
        waiting(r, true, status);
      } else if (active.has(r.id)) {
        r.seen = Date.now();
        waiting(r, false);
        r.onHeartbeat?.();
      } else if (Date.now() - r.seen > SILENT_MS) {
        r.fail(new MacClaudeError("The Mac stopped answering", "disconnected"));
      }
    }
    relayReady?.(device);
    // a poll that lists editor step kinds (contracts/devices.ts): when one waits that this device could claim now, the
    // poll is answered with the hint, after any AI request. A poll that lists none is never answered with it.
    const step = "editor" in b || "work" in b ? await editorWaits?.(device, b.editor, b.work) : null;
    const queued = next(device);
    if (queued) return c.json(packFor(claim(queued, durable), keeps));
    const refresh = reportRefreshes.get(device);
    if (refresh?.queued) {
      refresh.queued = false;
      return c.json({ refreshReport: true, refreshId: refresh.id } satisfies DeviceHint);
    }
    if (step) return c.json(step);
    const got = await new Promise<Req | DeviceHint | null>((resolve) => {
      const signal = c.req.raw?.signal;
      if (signal?.aborted) {
        resolve(null);
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        waiters = waiters.filter((x) => x !== w);
        resolve(null);
      };
      const w = {
        device, durable,
        ...(("editor" in b || "work" in b) && editorWaits ? { step: () => editorWaits(device, b.editor, b.work) } : {}),
        fn: (r: Req | DeviceHint | null) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(r);
        },
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        waiters = waiters.filter((x) => x !== w);
        resolve(null);
      }, 25_000);
      signal?.addEventListener("abort", onAbort, { once: true });
      waiters.push(w);
    });
    return !got ? c.body(null, 204) : "id" in got ? c.json(packFor(got as Req, keeps)) : c.json(got);
  });

  /** A big file of one of this device's requests, by its hash (the relay asks once and keeps it). */
  app.on(["GET", "POST"], "/blob/:sha", (c) => {
    const b = blobs.get(c.req.param("sha"));
    return b && b.device === c.get("device") ? c.json({ text: b.text }) : c.json({ error: "Not found" }, 404);
  });

  /** The request this device runs (another device's is not its own: 404). */
  const mine = (c: Context): Req | undefined => {
    const id = c.req.param("id") ?? "";
    // kept by the process before this one: its Mac is posting here now, so it goes back to its caller
    if (!reqs.has(id)) adoptKept((o) => o.id === id);
    const r = reqs.get(id);
    return r && r.device === c.get("device") ? r : undefined;
  };

  // On reconnect the original HTTP caller can be gone. Reconcile the saved
  // Assistant queue too, before the final reply releases the next job.
  function acceptedInput(r: Req, id: string) {
    if (!r.steering?.ack(id, true) && r.keep?.kind === "assistant") delivery?.steered(r.keep, id);
  }

  // One long poll per active worker. The acknowledgement is separate so a lost
  // HTTP response can be retried without writing the same input to stdin twice.
  app.post("/:id/steer", async (c) => {
    const r = mine(c);
    if (!r?.claimed || !r.steering) return c.json({ error: "Not found" }, 404);
    const b = await body(c);
    if (typeof b.id === "string") {
      if (b.accepted === true) acceptedInput(r, b.id);
      else r.steering.ack(b.id, false);
      return c.json({ ok: true });
    }
    if (b.supported === false) {
      r.steering.unavailable();
      if (r.keep) delivery?.changed(r.keep);
      return c.json({ ok: true });
    }
    const input = await r.steering.listen();
    return c.json(input.text ? { ...input, text: wellFormed(input.text) } : {});
  });

  /** The text so far (or the same text: still thinking). 404 = nobody waits for it any more, stop. */
  app.post("/:id/text", async (c) => {
    const r = mine(c);
    if (!r) return c.json({ error: "Not found" }, 404);
    const b = await body(c);
    r.seen = Date.now();
    waiting(r, false);
    r.onHeartbeat?.();
    // Codex sends separate messages within a turn, so the next update may be shorter.
    if (typeof b.text === "string" && b.text && b.text !== r.text &&
        (r.provider?.driver === "codex" || b.text.length > r.text.length)) {
      const text = (r.text = b.text);
      r.chain = r.chain.then(() => r.onDelta(text)).catch((e: unknown) => r.fail(new MacClaudeError(e instanceof Error ? e.message : String(e), "failed")));
    }
    return c.json({ ok: true });
  });

  /** A tool call Claude just made, for the author to see. */
  app.post("/:id/step", async (c) => {
    const r = mine(c);
    if (!r) return c.json({ error: "Not found" }, 404);
    const b = await body(c);
    r.seen = Date.now();
    waiting(r, false);
    if (typeof b.label === "string" && b.label.trim()) {
      try {
        r.onStep?.(b.label.trim().slice(0, 300));
      } catch (e) {
        console.warn(`[mac-claude] step: ${e instanceof Error ? e.message : e}`);
      }
    }
    return c.json({ ok: true });
  });

  /** A permission question (MacOpts.onAsk), asked again until it's answered; a job without onAsk never asks, so no. */
  app.post("/:id/ask", async (c) => {
    const r = mine(c);
    if (!r) return c.json({ error: "Not found" }, 404);
    const prev = r.seen;
    const now = (r.seen = Date.now());
    waiting(r, false);
    const b = await body(c);
    const text = (k: string, max: number) => (typeof b[k] === "string" ? (b[k] as string).slice(0, max) : "");
    const id = text("ask_id", 100);
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id) || !text("tool", 80)) return c.json({ error: "Bad ask" }, 400);
    const ask: MacAsk = { id, tool: text("tool", 80), description: text("description", 300), reason: text("reason", 300), detail: text("detail", 4000) };
    let status: MacAskStatus = "denied";
    try {
      if (r.onAsk) status = r.onAsk(ask);
    } catch (e) {
      console.warn(`[mac-claude] ask: ${e instanceof Error ? e.message : e}`);
    }
    // the clock stops while a person decides: the time since the last "waiting" answer doesn't count toward TOTAL_MS
    if (status === "waiting") {
      if (r.waitedAt === prev) r.claimedAt += now - prev;
      r.waitedAt = now;
    }
    return c.json({ status });
  });

  // Retrying a lost acknowledgement must not count usage or run a handoff twice.
  // A newer app can retry even after a restart, so the chat commits its receipt
  // together with the answer before we retire the open request or return success.
  type Delivery = Receipt & { saved?: ReturnType<ReplyDelivery["begin"]>; retry?: () => void };
  const receipts = new Map<string, Delivery>();
  function committed(c: Context, receipt: Delivery) {
    try {
      receipt.retry?.();
      delete receipt.retry;
      if (finishing.has(receipt.id)) {
        // A cleanup failure must not reapply a committed result.
        try { dropOpen(`${receipt.id}.json`); }
        catch { console.warn("[mac-claude] Saved the reply but could not remove its open request"); }
      }
    } catch {
      return c.json({ error: "Could not save reply" }, 503);
    }
    finishing.delete(receipt.id);
    setTimeout(() => receipts.delete(receipt.id), SILENT_MS).unref();
    return c.json({ ok: true });
  }
  function acceptEnd(c: Context, r: Req | undefined, b: Record<string, unknown>, outcome: Receipt["outcome"]) {
    const id = c.req.param("id") ?? "";
    const device = c.get("device");
    const receipt = receipts.get(id);
    if (receipt) {
      if (receipt.device !== device || receipt.outcome !== outcome) return c.json({ error: "Not found" }, 404);
      if (receipt.retry) return committed(c, receipt);
      return receipt.saved ? c.json({ error: "Saving reply" }, 503) : c.json({ ok: true });
    }
    // Stop can land while reading the body or waiting for an earlier delta to finish.
    if (!r || reqs.get(id) !== r) {
      const received = delivery?.received(device, id);
      if (received) return received === outcome ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404);
      const usage = usageOf(b.usage, "");
      if (usage) void recordUsage("Stopped", usage, undefined, undefined, null);
      return c.json({ error: "Not found" }, 404);
    }
    if (Array.isArray(b.acceptedSteers)) {
      for (const steer of b.acceptedSteers) if (typeof steer === "string") acceptedInput(r, steer);
    }
    const terminal = { id, device: r.device, outcome };
    const saved = r.durable && r.keep && delivery ? delivery.begin(r.keep, terminal) : undefined;
    if (saved) finishing.add(id);
    receipts.set(id, { ...terminal, saved });
    return r;
  }

  async function acknowledge(c: Context, r: Req) {
    const receipt = receipts.get(r.id)!;
    if (receipt.saved) {
      receipt.retry = await receipt.saved;
      delete receipt.saved;
      if (receipt.retry) return c.json({ error: "Could not save reply" }, 503);
    }
    return committed(c, receipt);
  }

  app.post("/:id/done", async (c) => {
    const request = mine(c);
    const b = await body(c);
    await request?.chain;
    const r = acceptEnd(c, request, b, "done");
    if (r instanceof Response) return r;
    const text = typeof b.text === "string" ? b.text : r.text;
    // its usage limit, said in place of the answer (Antigravity): a limit as /fail's, so the call moves to the next
    // AI or waits for the reset, and the notice is never read as the answer
    if (isLimitNotice(text)) {
      console.warn(`[ai] ${r.label ?? "a call"}: usage limit (${text.trim().slice(0, 300)})`);
      const err = new MacClaudeError(limitMessage(text.trim(), driverLabel(r.provider?.driver)), "limit");
      err.usage = usageOf(b.usage, askedModel(r));
      err.limited = { until: limitResetAt(text) };
      r.fail(err);
      return acknowledge(c, r);
    }
    r.done(text, usageOf(b.usage, askedModel(r)) ?? { tokens: 0, costUsd: 0 }, r.session ? sessionOf(b) : undefined, backgroundOf(b));
    return acknowledge(c, r);
  });

  /** A run a Mac keeps for work its AI left running: is the work still wanted? 404 stops it (its card was stopped, or is gone). */
  app.post("/background/:id/alive", async (c) => {
    const snapshot = backgroundTasks(await body(c));
    return backgroundSite?.alive(c.get("device"), c.req.param("id"), snapshot) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404);
  });

  /**
   * That work is over: `error` when it did not finish, `quiet` when a reply has read its result already (the chat is
   * not started for it), `stopped` when the person stopped the reply that held the run (nothing is started either).
   */
  app.post("/background/:id/ended", async (c) => {
    const b = await body(c);
    const id = c.req.param("id");
    // One terminal event per card. Earlier apps send just the outcome.
    if (b.eventId !== undefined && b.eventId !== id) return c.json({ error: "Mismatched work id" }, 400);
    const accepted = backgroundSite?.ended(c.get("device"), id, {
      ...(typeof b.error === "string" && b.error ? { error: b.error.slice(0, 300) } : {}),
      quiet: b.quiet === true,
      stopped: b.stopped === true,
    });
    return accepted ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404);
  });

  /** A failed run keeps what it used (the relay sends the CLI's usage). A stopped run's request is already gone: its spend is tallied as "Stopped". */
  app.post("/:id/fail", async (c) => {
    const request = mine(c);
    const b = await body(c);
    await request?.chain;
    const r = acceptEnd(c, request, b, "fail");
    if (r instanceof Response) return r;
    const usage = usageOf(b.usage, askedModel(r));
    if (usage) void recordUsage(r.label, usage, r.provider?.instance, r.provider?.scope, r.workspace ?? null, r.sink);
    const error = differentProviderAdvice(String(b.error ?? "failed").slice(0, 300));
    // the relay says what the CLI said; a closed usage window says when it opens again
    const tool = driverLabel(r.provider?.driver);
    if (b.limit === true) console.warn(`[ai] ${r.label ?? "a call"}: usage limit (${error})`); // the CLI's own words, for the log only
    const kind: MacErrorKind = b.gone === true ? "gone" : b.timeout === true ? "timeout" : "failed";
    const msg = r.provider?.driver && r.provider.driver !== "claude" ? error : `${tool} on the Mac: ${error}`;
    const err = b.limit === true ? new MacClaudeError(limitMessage(error, tool), "limit") : new MacClaudeError(msg, kind); // the other CLIs' errors name themselves ("Codex: …")
    err.usage = usage;
    // a plan's window, or a 429 on the way (a gateway's "rate_limit_error … (reset after 37m41s)"): it can go on later
    const raw = String(b.error ?? "");
    if (b.limit === true || /\b429\b|rate_limit_error/.test(raw)) err.limited = { until: limitResetAt(raw) };
    r.fail(err);
    return acknowledge(c, r);
  });

  /** The plan limits of this Mac's config folders (Limits.swift, every five minutes). Kept in DATA_DIR/limits.json (api/lib/limits.ts); never a token. */
  app.post("/limits", async (c) => {
    const id = c.get("device");
    saveLimits(id, await body(c));
    const owner = deviceRecord(id)?.owner;
    if (owner) tellDeviceOwner(owner);
    return c.json({ ok: true });
  });

  /** What the Mac has (the Mac relay `report`): its CLIs and their config folders. Kept as the device's report. */
  app.post("/report", async (c) => {
    const device = c.get("device");
    const b = await body(c);
    const list = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
    const cleanModels = (x: unknown): string[] | undefined => {
      if (!Array.isArray(x)) return undefined;
      const seen = new Set<string>();
      for (const m of x) {
        if (typeof m !== "string") continue;
        const s = m.trim();
        if (MODEL_RE.test(s) && !seen.has(s)) {
          seen.add(s);
          if (seen.size >= MAX_REPORTED_MODELS) break;
        }
      }
      return seen.size ? [...seen] : undefined;
    };
    const cleanModelInfo = (x: unknown): ModelInfo[] | undefined => {
      if (!Array.isArray(x)) return undefined;
      const explicitEfforts = new Set<string>(EFFORTS.filter((e) => e !== "recommended"));
      const seen = new Set<string>();
      const out: ModelInfo[] = [];
      for (const raw of x) {
        if (!raw || typeof raw !== "object") continue;
        const o = raw as Record<string, unknown>;
        const id = typeof o.id === "string" ? o.id.trim() : "";
        if (!MODEL_RE.test(id) || seen.has(id)) continue;
        seen.add(id);
        const entry: ModelInfo = { id };
        if (typeof o.name === "string" && o.name.trim()) entry.name = o.name.trim().slice(0, 80);
        if (typeof o.subProvider === "string" && o.subProvider.trim()) entry.subProvider = o.subProvider.trim().slice(0, 80);
        if (Array.isArray(o.efforts)) {
          entry.efforts = [...new Set(o.efforts.filter((e): e is Effort => typeof e === "string" && explicitEfforts.has(e)))];
        }
        if (Array.isArray(o.modes)) {
          const seenMode = new Set<string>();
          const modes: ModelMode[] = [];
          for (const m of o.modes) {
            if (!m || typeof m !== "object") continue;
            const mo = m as Record<string, unknown>;
            const mid = typeof mo.id === "string" ? mo.id.trim() : "";
            if (!MODE_RE.test(mid) || seenMode.has(mid)) continue;
            seenMode.add(mid);
            modes.push({ id: mid, label: (typeof mo.label === "string" && mo.label.trim() ? mo.label.trim() : mid).slice(0, 60) });
            if (modes.length >= 16) break;
          }
          if (modes.length > 1) entry.modes = modes;
        }
        if (o.legacy === true) entry.legacy = true;
        out.push(entry);
        if (out.length >= MAX_REPORTED_MODELS) break;
      }
      return out.length ? out : undefined;
    };
    const withModels = <T extends { models?: unknown; modelInfo?: unknown }>(rows: T[]) =>
      rows.map((row) => {
        if (!row || typeof row !== "object") return row;
        const { models: raw, modelInfo: rawInfo, ...rest } = row;
        const modelInfo = cleanModelInfo(rawInfo);
        const models = cleanModels(raw) ?? modelInfo?.map((m) => m.id);
        return { ...rest, ...(models ? { models } : {}), ...(modelInfo ? { modelInfo } : {}) } as T;
      });
    const machine = parseMachine(b.machine);
    const r: MacReport = { at: Date.now(), drivers: withModels(list(b.drivers)), homes: withModels(list(b.homes)), ...(machine ? { machine } : {}) };
    saveReport(device, r, typeof b.version === "string" ? b.version.slice(0, 40) : undefined);
    const refresh = reportRefreshes.get(device);
    if (refresh && b.refreshId === refresh.id) refresh.finish(true);
    // reportVersion 2 (contracts/places.ts ReportV2): the computer's folders too, matched to its place rows
    if (b.reportVersion !== 2) return c.json({ ok: true });
    noteMachineId(device, b.machineId);
    const d = deviceRecord(device);
    const { applyReport, parseReportFolders } = await import("../library/report");
    return c.json(d ? await applyReport(d, parseReportFolders(b.folders), Date.now(), b.filmed === true) : { ok: true, index: [] });
  });

  return app;
}

/**
 * Big text files (a book in Knowledge) go to a relay that keeps them as "sha256:<hex>": it fetches each once from
 * /blob and reuses its copy on every later turn, so a turn carries a hash instead of megabytes. A request's `once` files
 * (a timeline's video part) go with it as they are: the Mac keeps no copy of them.
 * ponytail: the texts stay in this map for 30 min after their request; a restart in between = the relay's fetch 404s
 * and the turn fails once (the next turn sends it again).
 */
const BLOB_MIN = 256 * 1024;
const BLOB_KEEP_MS = 30 * 60_000;
const blobs = new Map<string, { text: string; device: string; at: number }>();
export function packFor(r: Req, keepsBlobs: boolean) {
  const p = pack(r);
  if (!keepsBlobs || !p.files || r.once) return p;
  const now = Date.now();
  for (const [k, v] of blobs) if (now - v.at > BLOB_KEEP_MS) blobs.delete(k);
  const files: Record<string, string> = {};
  for (const [path, text] of Object.entries(p.files)) {
    // a picture or PDF ("base64:", written as bytes on the Mac) goes as a hash whatever its size: a Workshop chat sends
    // every one of its pictures on every turn, and the Mac keeps each after the first fetch
    if (text.length < BLOB_MIN && !text.startsWith("base64:")) {
      files[path] = text;
      continue;
    }
    const sha = createHash("sha256").update(text).digest("hex");
    blobs.set(sha, { text, device: r.device, at: now });
    files[path] = `sha256:${sha}`;
  }
  return { ...p, files };
}

/**
 * Half an emoji (a text cut between its two UTF-16 halves) as U+FFFD. JSON.stringify writes a lone half as "\ud83d",
 * which the Mac's JSONSerialization refuses for the whole request: one cut post in a Workshop folder made every turn
 * a claimed request the Mac dropped ("The Mac stopped answering").
 */
export const wellFormed = (s: string): string => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");

// `model` (another Claude, e.g. Fable) only ever goes to a Claude provider: a Codex or Gemini run keeps its own model.
const pack = (r: Req) => ({
  id: r.id,
  ...(r.steering ? { steer: true } : {}),
  device: r.device,
  system: wellFormed(r.system),
  user: wellFormed(r.user),
  web: r.web,
  ...(r.files ? { files: Object.fromEntries(Object.entries(r.files).map(([k, v]) => [wellFormed(k), wellFormed(v)])) } : {}),
  ...(r.provider ? { instance: r.provider.instance, driver: r.provider.driver, ...(r.provider.effort !== "recommended" ? { effort: r.provider.effort } : {}), ...(r.provider.mode ? { mode: r.provider.mode } : {}), ...(r.provider.home ? { home: r.provider.home } : {}), ...(r.provider.scope ? { scope: r.provider.scope } : {}), ...(r.provider.baseUrl ? { baseUrl: r.provider.baseUrl } : {}), ...(r.provider.envNames?.length ? { envNames: r.provider.envNames } : {}), ...(r.provider.launchArgs?.length ? { launchArgs: r.provider.launchArgs } : {}), ...(r.provider.acp ? { acp: r.provider.acp } : {}), ...(r.provider.binaryPath ? { binaryPath: r.provider.binaryPath } : {}) } : {}),
  ...(r.model || r.provider ? { model: askedModel(r) } : {}),
  // wake: the reply was started because work the AI left running has ended; a Mac that kept the run lets it carry the turn its CLI began for that
  ...(r.session ? { session: r.session.key, ...(r.session.chat ? { chat: true } : {}), ...(r.session.wake ? { wake: true } : {}), ...(r.session.resume ? { resume: r.session.resume, ...(r.session.fork ? { fork: true } : {}) } : {}) } : {}),
  ...(r.mcp ? { mcp: r.mcp } : {}),
  ...(r.keep?.kind === "assistant" && r.keep.jobKey ? { jobKey: r.keep.jobKey } : {}),
  ...(r.onAsk ? { asks: true, ...(r.permissionMode && r.permissionMode !== "manual" ? { permissionMode: r.permissionMode } : {}) } : {}),
  ...(r.timeoutMs !== undefined ? { timeoutMs: r.timeoutMs } : {}),
});
const body = (c: { req: { json: () => Promise<unknown> } }) =>
  c.req.json().then((b) => (b && typeof b === "object" ? (b as Record<string, unknown>) : {})).catch(() => ({}) as Record<string, unknown>);
const askedModel = (r: Pick<Req, "model" | "provider">): string => r.model || r.provider?.model || "";

/** The usage a relay post carries (done or fail), or undefined. `asked`: the model the request named, picked out of the answer's models. */
export function usageOf(raw: unknown, asked: string): MacUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
  const names = Array.isArray(u.models) ? u.models.filter((m): m is string => typeof m === "string" && !!m) : [];
  const model = (asked && names.find((m) => m.startsWith(asked))) || names[0] || asked;
  return {
    tokens: n("input") + n("output") + n("cache_read") + n("cache_write"),
    costUsd: n("cost_usd"),
    input: n("input"),
    cacheRead: n("cache_read"),
    cacheWrite: n("cache_write"),
    output: n("output"),
    ...(model ? { model } : {}),
    ...(n("context") ? { context: n("context") } : {}),
  };
}

/** The computers whose app keeps an assistant chat's session for every CLI (their last poll said so); an older app keeps Claude's only. */
const sessionMacs = new Set<string>();
export const keepsSessions = (device: string): boolean => sessionMacs.has(device);

/** The computers whose app keeps a chat's run past its reply for work the AI left running (their last poll said so); an older app ends the run with the reply. */
const workMacs = new Set<string>();
export const keepsWork = (device: string): boolean => workMacs.has(device);

/** Work an answer's AI left running on the Mac when the answer ended: the id the Mac names it by from then on, and what the tasks are. */
export interface MacBackground {
  id: string;
  tasks: string[];
  taskIds?: string[];
}
export interface BackgroundTasks {
  tasks: string[];
  taskIds: string[];
  revision: number;
}
function backgroundTasks(b: Record<string, unknown>): BackgroundTasks | undefined {
  const { tasks, taskIds, revision } = b;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
      !Array.isArray(tasks) || !Array.isArray(taskIds) || tasks.length !== taskIds.length ||
      !tasks.every((t) => typeof t === "string") || !taskIds.every((id) => typeof id === "string" && id.trim()) ||
      new Set(taskIds).size !== taskIds.length) return undefined;
  return { revision, taskIds, tasks: tasks.map((t) => t.trim().slice(0, 120)) };
}
function backgroundOf(b: Record<string, unknown>): MacBackground | undefined {
  const w = b.background as Record<string, unknown> | null | undefined;
  if (!w || typeof w.id !== "string" || !/^[a-z0-9-]{8,64}$/.test(w.id)) return undefined;
  const snapshot = backgroundTasks({ ...w, revision: 0 });
  if (snapshot) return { id: w.id, tasks: snapshot.tasks, taskIds: snapshot.taskIds };
  return { id: w.id, tasks: (Array.isArray(w.tasks) ? w.tasks : []).filter((t): t is string => typeof t === "string" && !!t.trim()).slice(0, 8).map((t) => t.slice(0, 120)) };
}

/** Who answers a Mac about the work it keeps a run for (the assistant, which holds its card): set once at start. */
interface BackgroundSite {
  alive: (device: string, id: string, snapshot?: BackgroundTasks) => boolean;
  ended: (device: string, id: string, end: { error?: string; quiet: boolean; stopped: boolean }) => boolean;
}
let backgroundSite: BackgroundSite | undefined;
export function onBackgroundWork(site: BackgroundSite): void {
  backgroundSite = site;
}

/** The Claude session a done post names (the Mac relay): its id, and whether it was new, resumed or lost. */
function sessionOf(b: Record<string, unknown>): MacSession | undefined {
  if (typeof b.session_id !== "string" || !b.session_id) return undefined;
  const state = b.session_state === "resumed" || b.session_state === "lost" ? b.session_state : "new";
  return { id: b.session_id, state };
}

