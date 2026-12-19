import { AsyncLocalStorage } from "node:async_hooks";
import {
  creditBack,
  creditOut,
  isOutOfCredits,
  outOfCreditsMessage,
} from "./credits";
import { DRIVERS, EFFORTS, type Effort, type JobId, type ProviderInstance, type Selection } from "../contracts/providers";
import type { WorkAiReq } from "../contracts/work";
import { MAC_MISS, MacClaudeError, recordUsage, streamMacClaude, type MacErrorKind, type MacOpts, type MacUsage } from "./lib/mac-claude";
import { recordService } from "./lib/service-usage";
import { capEffort, connectedForSetup, hasWorkspaceProviderFor, instanceIn, instanceIssue, limitFallbacks, noteCallOutcome, ownSettings, routeFor, runFields, workspaceSpendRefusal } from "./lib/providers";
import { holdsOthersPackText, TOOLS_OFF_DRIVERS } from "./lib/packs";
import { completeLocal } from "./lib/local-claude";
import { hasTeam, isCloud } from "./lib/env";
import { addSpend, budgetLeft, reserveBudget, workspaceOf, type BudgetReservation } from "./lib/workspaces";
import { keyFor, myKeys, teamAiKey, workspaceKeyOf } from "./my-keys";
import { fewestTokens, localModelOf, tooLongFor } from "./local-model";
import type { LocalModel } from "../contracts/service-keys";
import { PRICE_PER_MTOK } from "../contracts/model-prices";
import { findUser, type SessionUser } from "./users";
import { onComputer } from "./work/on-computer";
import { prepareWorkshopFilesForMac } from "./workshop-source-cache";

/**
 * Ambient AI selection for the current async execution (a chat turn's picked model propagated through MCP tool calls
 * and background jobs it spawns). When set, `aiFor` and `completeVisionWithFallback` use it unless an explicit `own`
 * selection overrides it.
 */
export const aiScope = new AsyncLocalStorage<Selection | undefined>();

/**
 * Every AI call in the app. It goes to a provider (contracts/providers.ts: a coding-agent CLI on a Mac,
 * through a paired Mac, signed in as that person). An Anthropic API key answers
 * an account with no provider that saved its own (Settings → API keys); never the server's (my-keys.ts keyFor).
 */

export const OUT_OF_TOKENS_CODE = "OUT_OF_TOKENS";
export const OUT_OF_TOKENS_MSG = outOfCreditsMessage("The AI caption pass");
export const isOutOfTokens = isOutOfCredits;

const CHUNK_TIMEOUT_MS = 240_000;

export class AiProviderError extends Error {
  constructor(
    message: string,
    readonly code:
      | typeof OUT_OF_TOKENS_CODE
      | "RATE_LIMIT"
      | "AUTH"
      | "TIMEOUT"
      | "ABORTED"
      | "FAILED",
    readonly retryable: boolean,
    /** what failed underneath: a MacClaudeError keeps its kind here */
    cause?: unknown
  ) {
    super(message, { cause });
    this.name = "AiProviderError";
  }
}

/** "mac" = a provider on a paired Mac (lib/mac-claude.ts); "anthropic" = the API key (guests, demo);
 *  "local" = Claude Code on the machine running this code (lib/local-claude.ts), for scripts only. */
// "localModel" = a model the person runs themselves, at the address they typed (local-model.ts); not "local", which is Claude Code here.
// "server" = on a computer running a server's step (work/on-computer.ts): that server asks the asker's own AI.
export type ProviderId = "anthropic" | "mac" | "local" | "localModel" | "server";

export type { Effort };

export type ProviderOpts = {
  /** Extra attempts on the same provider after a retryable failure. */
  retries?: number;
  /** Exactly these, in this order (the configured ones). */
  only?: ProviderId[];
  /** The Mac's provider call: what it is for (its usage tally), the provider, and its measured usage. The API path uses the label too. */
  mac?: Pick<MacOpts, "label" | "background" | "files" | "once" | "web" | "onStep" | "session" | "onSession" | "mcp" | "provider" | "model" | "timeoutMs" | "skipFailOutcome">;
  onUsage?: (usage: MacUsage) => void;
  /** Anthropic API only: its output_config.effort and model (the providers page's API settings). */
  effort?: Effort;
  /** Upper bound on thinking effort for this call (enforced on primary, fallbacks, API key, and server delegation). */
  maxEffort?: Effort;
  /** Called with the winning Mac provider instance id when a Mac call succeeds (primary or fallback). */
  onProvider?: (instance: string) => void;
  model?: string;
  /** The Anthropic API key this call runs on (keyFor's: the caller's own, or the server's where it serves them). */
  apiKey?: string;
  /** A workspace member on an API budget or workspace key: the API answer's cost goes on their month and workspace. */
  bill?: string;
  /** The actor running this AI call (forwarded to limitFallbacks for workspace/device isolation). */
  actor?: string;
  /** The workspace id for this AI call (forwarded to budget reservation, spend tracking, and device pool fallbacks). */
  workspaceId?: string;
  /** The model server a "localModel" call goes to (aiFor's: the caller's own, from Settings → API keys). */
  localModel?: LocalModel;
  /** Why there is no provider for this caller: the call fails with it. */
  off?: string;
  /** Pictures before the text (Anthropic only; pass `only: ["anthropic"]`, the others would never see them). */
  images?: Array<{ type: string; data: string }>;
  /** The chosen AI answers or the call fails: a usage limit never moves it to another one (Compare, a plug-in). */
  fixed?: boolean;
  /** On a computer (only: ["server"]): which of the asker's AI uses the server answers on. */
  job?: JobId;
};

/** Who is asking: a session, or a username (background work names its owner). Nobody = no AI. */
type Who = Pick<SessionUser, "username" | "role"> | string | undefined;

/** The name a Mac answer carries: the CLI that ran it ("Codex (Mac)"), Claude when the call names none. */
export const macLabelOf = (opts: ProviderOpts): string => `${DRIVERS.find((d) => d.id === opts.mac?.provider?.driver)?.label ?? "Claude"} (Mac)`;

/** Lightweight background labels (e.g. auto-titling chats) that should not consume interactive/render Mac CLI slots. */
export const LIGHTWEIGHT_LABELS = ["Chat names", "nameChat"] as const;

/** Whether `label` is a lightweight background AI task (such as chat auto-titling). */
export function isLightweightLabel(label: string): boolean {
  const lower = label.trim().toLowerCase();
  return LIGHTWEIGHT_LABELS.some((l) => l.toLowerCase() === lower);
}

/**
 * Where one AI call goes. Accounts: the job's provider (the session's own pick first), with the label for the
 * usage tally. Its scope (lib/providers.ts routeFor): the account's own providers when it has a runnable one on its
 * own Macs, else workspace-level shared providers for authorized members (respecting spend caps), else, for an admin,
 * the workspace's providers on the admin's own Macs. A member with neither gets its own Anthropic key or team budget.
 * A job the person switched to their own Anthropic key (chosenKey) goes there, unless the call carries its own pick.
 * Lightweight calls (like chat auto-titling) prefer a local model, that chosen key or the team budget, else low-effort
 * background Mac execution so they never stall interactive/render slots. Nobody named: no AI.
 */
export function aiFor(
  who: Who,
  job: JobId,
  label: string,
  own?: Selection,
  opts?: { maxEffort?: Effort; workspaceId?: string | null },
): ProviderOpts {
  // on a computer: the server answers as the job's account (work/serve.ts); the package says whether it has AI for this
  if (onComputer.on) {
    const off = (job === "analyzer" || job === "library" ? onComputer.pkg!.ai.analyzer : onComputer.pkg!.ai.editor) ?? undefined;
    return { only: ["server"], ...(off ? { off } : {}), job, ...(opts?.maxEffort ? { maxEffort: opts.maxEffort } : {}), mac: { label } };
  }
  const name = typeof who === "string" ? who : who?.username;
  const role = typeof who === "string" ? findUser(who)?.role : who?.role;
  // nobody named: never the server's providers (background work names whose work it is)
  if (!name || role === "visitor") return { only: [], off: "This AI call names no account" };

  const lightweight = isLightweightLabel(label);
  const lightEffort: Effort = opts?.maxEffort ?? "low";
  if (lightweight) {
    const direct =
      onLocalModel(name, job, label) ||
      chosenKey(name, job, label, lightEffort) ||
      onBudget(name, job, label, lightEffort, opts?.workspaceId);
    if (direct && !direct.off) return direct;
  }

  const picked = own ?? aiScope.getStore();
  // a job the person switched to their own key (Settings → Providers → AI by job); a chat's or an edit's own pick stays
  const onKey = picked ? null : chosenKey(name, job, label, opts?.maxEffort);
  if (onKey && !onKey.off) return onKey;
  const r = routeFor(name, role === "admin", job, picked, opts?.workspaceId);
  if (!r) {
    const apiCeiling = lightweight ? lightEffort : opts?.maxEffort;
    const direct =
      onLocalModel(name, job, label) ||
      onApiKey(name, job, label, apiCeiling, opts?.workspaceId);
    if (direct) return direct;
    const spendRefusal = workspaceSpendRefusal(name, job, opts?.workspaceId);
    if (spendRefusal && hasWorkspaceProviderFor(name, role === "admin", job, opts?.workspaceId)) {
      return { only: [], off: spendRefusal };
    }
    const budget = onBudget(name, job, label, apiCeiling, opts?.workspaceId);
    if (budget) return budget;
    return { only: [], off: "No AI for your account: add one in Settings → Providers, or your Anthropic key in Settings → API keys" };
  }
  const ceiling = lightweight ? lightEffort : opts?.maxEffort;
  const { selection, instance } = r;
  const effort = ceiling ? capEffort(selection.effort, ceiling) : selection.effort;
  return {
    only: ["mac"],
    actor: name,
    ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
    ...(ceiling ? { maxEffort: ceiling } : {}),
    mac: {
      label,
      ...(lightweight ? { background: true } : {}),
      provider: { instance: instance.id, driver: instance.driver, home: instance.home, model: selection.model, effort, device: r.device, scope: r.scope, ...runFields(instance, selection) },
    },
  };
}

/**
 * An account with no provider (or bulk/lightweight work that asks for the key first): its own
 * Anthropic key from Settings → API keys (keyFor), at anthropicParams' model and effort.
 * When served by a workspace-scoped key (rather than the user's own personal key), marks `bill` and `workspaceId`
 * so monthly caps and per-workspace spend are enforced and recorded.
 */
export function onApiKey(name: string, job: JobId, label: string, maxEffort?: Effort, workspaceId?: string | null): ProviderOpts | null {
  const wsArg = workspaceId ?? undefined;
  const k = keyFor(name, "ANTHROPIC_API_KEY", wsArg);
  if (!k.key) return null;
  const usingWorkspaceKey = !myKeys(name).ANTHROPIC_API_KEY;
  const wsHit = usingWorkspaceKey ? workspaceKeyOf(name, "ANTHROPIC_API_KEY", wsArg) : null;
  // the Media Library's Descriptions model, when the person chose a Claude one there (UNIFIED-PRD §4.8); other picks stay on the default
  const own = job === "library" ? ownSettings(name) : null;
  const pick = own?.jobs.library;
  const claude = pick && own?.instances.find((i) => i.id === pick.instance)?.driver === "claude";
  const baseEffort = pick && claude && pick.effort !== "recommended" ? pick.effort : undefined;
  const envEffort = apiDefaultEffort();
  const ceiling = maxEffort ? apiCap(maxEffort) : undefined;
  const effort = baseEffort
    ? (ceiling ? capEffort(baseEffort, ceiling) : baseEffort)
    : (ceiling && capEffort(envEffort, ceiling) !== envEffort ? capEffort(envEffort, ceiling) : undefined);
  return {
    only: ["anthropic"],
    retries: 1,
    apiKey: k.key,
    ...(wsHit ? { bill: name, workspaceId: wsHit.workspaceId } : {}),
    mac: { label },
    ...(pick && claude ? { model: pick.model } : {}),
    ...(effort ? { effort } : {}),
  };
}

/**
 * The account's own Anthropic key for `job`, only where the person switched that job to it (ProviderSettings.keyJobs:
 * Settings → Providers → AI by job, Media Library → Models → Descriptions). A key they added never goes ahead of a
 * connected AI by itself; an account with no AI at all still gets its key from aiFor. Never Content Workshop, which
 * has no API-key path, and never a team's or the server's key (a switch left on after they removed their own key
 * does nothing). Null otherwise.
 */
export const chosenKey = (name: string, job: JobId, label: string, maxEffort?: Effort): ProviderOpts | null =>
  job !== "workshop" && myKeys(name).ANTHROPIC_API_KEY && ownSettings(name)?.keyJobs?.includes(job) ? onApiKey(name, job, label, maxEffort) : null;

/**
 * An account with no provider that typed a local model (localModelOf: an install's own admin, never a hosted server):
 * its text jobs go to that address, before its Anthropic key. The route carries no key and no retry, and names one
 * provider, so a local model that is down fails the call and nothing else answers it. Never the Workshop: a Workshop
 * turn reads the session's folder, which a plain request can't (it needs their own AI).
 */
function onLocalModel(name: string, job: JobId, label: string): ProviderOpts | null {
  const localModel = localModelOf(name);
  if (!localModel) return null;
  if (job === "workshop") return { only: [], off: "Content Workshop runs on your own AI (it reads the whole project folder): connect yours in Settings → Providers" };
  return { only: ["localModel"], localModel, mac: { label } };
}

/**
 * A member on a monthly API budget (a Server or Cloud, Settings → Team), with no provider or key of their own: the
 * workspace's or server's Anthropic key, billed to them and tracked per workspace (teamAiKey). Never the Workshop: a
 * Workshop turn reads the session's folder, which a plain API call can't (it needs their own AI).
 */
function onBudget(name: string, job: JobId, label: string, maxEffort?: Effort, workspaceId?: string | null): ProviderOpts | null {
  if (!hasTeam()) return null;
  const wsArg = workspaceId ?? undefined;
  const wsHit = workspaceKeyOf(name, "ANTHROPIC_API_KEY", wsArg);
  if (budgetLeft(name, wsArg) === null && !wsHit) return null;
  if (job === "workshop") return { only: [], off: "Content Workshop runs on your own AI (it reads the whole project folder): connect yours in Settings → Providers" };
  const route = teamAiKey(name, job, wsArg);
  if (route.missing) return { only: [], off: route.missing };
  const envEffort = apiDefaultEffort();
  const ceiling = maxEffort ? apiCap(maxEffort) : undefined;
  const effort = ceiling && capEffort(envEffort, ceiling) !== envEffort ? capEffort(envEffort, ceiling) : undefined;
  const resolvedWsId = wsHit?.workspaceId ?? wsArg ?? workspaceOf(name)?.id;
  return {
    only: ["anthropic"],
    retries: 1,
    apiKey: route.key,
    bill: name,
    ...(resolvedWsId ? { workspaceId: resolvedWsId } : {}),
    mac: { label },
    ...(effort ? { effort } : {}),
  };
}

/** Order the configured providers: exactly `only`, in its order. */
export function providerChain(configured: readonly ProviderId[], opts: ProviderOpts = {}): ProviderId[] {
  return (opts.only ?? []).filter((id) => configured.includes(id));
}

/** A call that names no route runs nowhere: every call says whose AI it is (aiFor). */
function routed(opts: ProviderOpts): ProviderOpts {
  return opts.only ? opts : { ...opts, only: [], off: opts.off ?? "This AI call names no account" };
}

const tries = (opts: ProviderOpts) => 1 + Math.max(0, Math.min(2, opts.retries ?? 0));

interface Provider {
  id: ProviderId;
  label: string;
  configured: boolean;
  complete: (
    system: string,
    user: string,
    cancelSignal?: AbortSignal,
    opts?: ProviderOpts
  ) => Promise<string>;
}

/** A saved connection can stay set up through outages, including when the Mac is asleep. */
export function configuredFor(request: ProviderOpts): boolean {
  if (request.off) return false;
  const p = request.mac?.provider;
  if (!p) return !!request.only?.length;
  const scope = p.scope ?? "workspace";
  const instance = instanceIn(scope, p.instance);
  return !!instance && connectedForSetup(scope, instance);
}

/** Some AI can answer this caller: a provider of theirs, or their own Anthropic key. */
export function readyFor(request: ProviderOpts): boolean {
  if (request.off) return false;
  const p = request.mac?.provider;
  if (!p) return !!request.only?.length;
  const scope = p.scope ?? "workspace";
  const instance = instanceIn(scope, p.instance);
  return !!instance && !instanceIssue(scope, instance, p.model);
}

export const anyAiConfigured = (who: Who) => !aiFor(who, "notes", "check").off;

/** Anthropic's usage fields (message_start / message_delta on a stream, the body's usage otherwise). */
export interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** tokens as mac-claude's /done counts them, and what the API would charge */
export function apiUsage(u: AnthropicUsage, model: string): MacUsage {
  const n = (x?: number | null) => x ?? 0;
  const p = PRICE_PER_MTOK[model];
  const costUsd = p
    ? (n(u.input_tokens) * p.input + n(u.output_tokens) * p.output + n(u.cache_read_input_tokens) * p.cacheRead + n(u.cache_creation_input_tokens) * p.cacheWrite) / 1e6
    : 0;
  return {
    tokens: n(u.input_tokens) + n(u.output_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens),
    costUsd,
    input: n(u.input_tokens),
    cacheRead: n(u.cache_read_input_tokens),
    cacheWrite: n(u.cache_creation_input_tokens),
    output: n(u.output_tokens),
    ...(model ? { model } : {}),
  };
}

/** An API answer's usage: the same hourly tally as the Mac's, under "<label> (API)" so the two stay apart. */
function reportApi(
  label: string | undefined,
  usage: MacUsage,
  onUsage?: (u: MacUsage) => void,
  bill?: string,
  apiKey?: string,
  workspaceId?: string,
  reservation?: BudgetReservation,
) {
  void recordUsage(`${label ?? "other"} (API)`, usage);
  // and on the key's own usage (Settings → API keys): a team budget's call is the team's
  if (apiKey) void recordService({ service: "ANTHROPIC_API_KEY", key: apiKey, actor: bill, label: label ?? "other", units: usage.tokens, unit: "tokens", costUsd: usage.costUsd, ...(bill ? { whose: "team" as const } : {}) });
  if (reservation) reservation.commit(usage.costUsd);
  else if (bill) workspaceId ? addSpend(bill, usage.costUsd, workspaceId) : addSpend(bill, usage.costUsd);
  onUsage?.(usage);
}

/** Estimates an Anthropic call's USD cost conservatively and atomically reserves it against member + team caps when billed. */
function reserveAnthropicBudget(opts: ProviderOpts, system: string, user: string, model: string): BudgetReservation | undefined {
  if (!opts.bill) return undefined;
  const wsId = opts.workspaceId ?? workspaceOf(opts.bill)?.id;
  if (!wsId) return undefined;
  const p = PRICE_PER_MTOK[model];
  const inputTokens = Math.ceil((system.length + user.length) / 4);
  const est = p ? (inputTokens * p.input + 2048 * p.output) / 1e6 : 0.01;
  let reserved = Math.max(0.01, est);
  let res = reserveBudget(wsId, opts.bill, reserved);
  for (let i = 0; i < 2 && !res.ok && res.leftUsd > 0 && res.leftUsd < reserved; i++) {
    reserved = res.leftUsd;
    res = reserveBudget(wsId, opts.bill, reserved);
  }
  if (!res.ok) {
    const msg =
      res.reason === "team budget"
        ? "Team budget used up this month: ask the workspace owner"
        : "Budget used up this month: ask the workspace owner";
    throw new AiProviderError(msg, OUT_OF_TOKENS_CODE, false);
  }
  return res.reservation;
}

export function apiDefaultEffort(): Exclude<Effort, "recommended"> {
  const raw = process.env.ANTHROPIC_EFFORT?.trim().toLowerCase();
  return raw && raw !== "recommended" && (EFFORTS as readonly string[]).includes(raw)
    ? (raw as Exclude<Effort, "recommended">)
    : "high";
}

function apiCap(maxEffort: Effort): Exclude<Effort, "recommended"> {
  return maxEffort === "recommended" ? "high" : maxEffort;
}

/**
 * Model and effort for every Anthropic request. Claude Opus 5.5 always
 * thinks (it can't be turned off, and thinking counts toward max_tokens);
 * effort sets how much: the request's own, else ANTHROPIC_EFFORT, else high.
 */
export function anthropicParams(effort?: Effort, model?: string) {
  return {
    model: model || process.env.ANTHROPIC_MODEL || "claude-opus-5-5",
    output_config: { effort: effort && effort !== "recommended" ? effort : apiDefaultEffort() },
  };
}

/** Output token headroom above extended thinking for Anthropic Messages calls. */
export function anthropicMaxTokens(effort: string, streaming: boolean): number {
  if (effort === "max" || effort === "xhigh") return 64000;
  return streaming ? 48000 : 32000;
}

const SINGLE_SHOT_BUDGET_MS = 18 * 60_000;
const PRIMARY_TIMEOUT_MS = 9 * 60_000;
const STEPDOWN_TIMEOUT_MS = 6 * 60_000;
const MIN_RETRY_MS = 3 * 60_000;

function effectiveApiEffort(opts: ProviderOpts): Effort | undefined {
  let effort: Effort | undefined = opts.effort && opts.effort !== "recommended" ? opts.effort : undefined;
  if (opts.maxEffort) effort = capEffort(effort ?? apiDefaultEffort(), apiCap(opts.maxEffort));
  return effort;
}

function providers(opts?: ProviderOpts): Provider[] {
  const all: Provider[] = [
    // the route (aiFor) picked the key: a call without one is not sent
    { id: "anthropic", label: "Anthropic API", configured: true, complete: completeAnthropic },
    { id: "localModel", label: "Local model", configured: true, complete: completeLocalModel },
    { id: "mac", label: opts ? macLabelOf(opts) : "Claude (Mac)", configured: true, complete: (system, user, cancel, o) => streamMac(system, user, cancel, () => {}, o?.onUsage, o ?? {}) },
    // Claude Code on this machine: only scripts name it in `only`; aiFor never routes a site request here
    { id: "local", label: "Claude Code (this machine)", configured: true, complete: async (system, user, cancel) => {
      const r = await completeLocal(system, user, cancel);
      console.error(`claude -p: $${r.usage.costUsd.toFixed(4)} API-equivalent, ${r.usage.inputTokens} in / ${r.usage.outputTokens} out, ${(r.usage.ms / 1000).toFixed(1)} s`);
      return r.text;
    } },
  ];
  return all.filter((p) => p.configured);
}

/** All Mac device IDs `streamMac` may dispatch `opts` to (primary plus any eligible usage-limit/timeout fallbacks). */
export function macCandidateDevices(opts: ProviderOpts): string[] {
  const p = opts.mac?.provider;
  if (!p?.device) return [];
  if (opts.fixed) return [p.device];
  const scope = p.scope ?? "workspace";
  const inst = instanceIn(scope, p.instance);
  const fallbacks = inst ? limitFallbacks(scope, inst, p.model, opts.actor, opts.workspaceId) : [];
  return [...new Set([p.device, ...fallbacks.map((f) => f.device).filter(Boolean)])];
}

/**
 * A provider on the Mac. Usage limits move the call to the next runnable provider of the same owner.
 * Pure single-shot calls recover from silent timeouts within an 18-minute combined budget
 * (9m primary -> 6m medium step-down -> 1 fallback at <= medium).
 */
async function streamMac(system: string, user: string, cancel: AbortSignal | undefined, onDelta: (t: string) => Promise<void> | void, onUsage: ((u: MacUsage) => void) | undefined, opts: ProviderOpts): Promise<string> {
  const mac = opts.mac ?? {};
  const p = mac.provider;
  if (!p) {
    const files = await prepareWorkshopFilesForMac(mac.files, undefined, { actor: opts.actor });
    return streamMacClaude(system, user, cancel, onDelta, onUsage, files !== undefined ? { ...mac, files } : mac);
  }

  const singleShot = !opts.fixed && !mac.session && !mac.mcp;
  let primaryEffort: Effort = p.effort;
  if (opts.maxEffort) primaryEffort = capEffort(primaryEffort, opts.maxEffort);

  const scope = p.scope ?? "workspace";
  const inst = instanceIn(scope, p.instance);
  // the prompt goes with the call as it was written: one holding pack text other people wrote moves only to a program
  // that also answers with no tools (lib/packs.ts), never to one that could act on it
  const guarded = holdsOthersPackText(system);
  const fallbacks = (inst ? limitFallbacks(scope, inst, p.model, opts.actor, opts.workspaceId) : []).filter((f) => !guarded || TOOLS_OFF_DRIVERS.has(f.instance.driver));
  const filesFor = (targetDevice: string | undefined) =>
    prepareWorkshopFilesForMac(mac.files, targetDevice, { actor: opts.actor, sourceDeviceId: p.device });
  const fallbackEffortFor = (nextInst: ProviderInstance): Effort => {
    let e: Effort = nextInst.effort ?? primaryEffort;
    if (opts.maxEffort) e = capEffort(e, opts.maxEffort);
    return capEffort(e, primaryEffort);
  };

  const deadline = Date.now() + SINGLE_SHOT_BUDGET_MS;
  const remaining = () => deadline - Date.now();
  const canStepDown = singleShot && capEffort(primaryEffort, "medium") !== primaryEffort;
  const timeoutFallback = singleShot ? fallbacks.slice(0, 1)[0] : undefined;
  const hasTimeoutRecovery = canStepDown || Boolean(timeoutFallback);

  let hadDelta = false;
  const trackDelta = (t: string) => {
    if (t.length > 0) hadDelta = true;
    return onDelta(t);
  };

  let primaryFailRecorded = false;
  const recordPrimaryFail = (err: MacClaudeError) => {
    if (primaryFailRecorded || mac.skipFailOutcome) return;
    if (p.scope && p.instance && (err.kind === "failed" || err.kind === "timeout")) {
      primaryFailRecorded = true;
      void noteCallOutcome(p.scope, p.instance, false, err.message, undefined, { ...p, model: mac.model || p.model }).catch(() => {});
    }
  };

  const runLimitFallbacks = async (limitErr: MacClaudeError): Promise<string> => {
    if (opts.fixed) throw limitErr;
    for (const next of fallbacks) {
      if (cancel?.aborted) throw new MacClaudeError("Stopped", "stopped");
      const fbEffort = fallbackEffortFor(next.instance);
      console.warn(`[ai] ${p.instance} hit its usage limit: ${mac.label ?? "a call"} goes to ${next.instance.id}`);
      try {
        const files = await filesFor(next.device);
        const text = await streamMacClaude(system, user, cancel, trackDelta, onUsage, {
          ...mac,
          ...(files !== undefined ? { files } : {}),
          session: undefined, // another CLI can't resume this one's session
          onSession: undefined, // nor is its new session kept: the next turn starts over on the picked provider
          ...(singleShot ? { timeoutMs: mac.timeoutMs ?? Math.max(1, remaining()) } : {}),
          provider: { instance: next.instance.id, driver: next.instance.driver, home: next.instance.home, model: next.model, effort: fbEffort, device: next.device, scope, ...runFields(next.instance) },
        });
        opts.onProvider?.(next.instance.id);
        return text;
      } catch (e2) {
        if (!(e2 instanceof MacClaudeError) || e2.kind !== "limit") throw e2;
      }
    }
    throw limitErr;
  };

  // Attempt 1 (Primary)
  const skipPrimaryFail = singleShot && hasTimeoutRecovery ? true : Boolean(mac.skipFailOutcome);
  let lastTimeout: MacClaudeError | null = null;
  const primaryFiles = await filesFor(p.device);
  try {
    const text = await streamMacClaude(system, user, cancel, trackDelta, onUsage, {
      ...mac,
      ...(primaryFiles !== undefined ? { files: primaryFiles } : {}),
      ...(singleShot ? { timeoutMs: mac.timeoutMs ?? Math.min(remaining(), PRIMARY_TIMEOUT_MS) } : {}),
      ...(skipPrimaryFail ? { skipFailOutcome: true } : {}),
      provider: { ...p, effort: primaryEffort },
    });
    opts.onProvider?.(p.instance);
    return text;
  } catch (e) {
    if (!(e instanceof MacClaudeError)) throw e;
    if (!skipPrimaryFail && (e.kind === "failed" || e.kind === "timeout")) primaryFailRecorded = true;
    if (e.kind === "limit") return runLimitFallbacks(e);
    if (e.kind !== "timeout" || !singleShot || hadDelta) {
      recordPrimaryFail(e);
      throw e;
    }
    lastTimeout = e;
  }

  // Attempt 2 (Same-provider step-down to "medium")
  if (canStepDown && !hadDelta) {
    if (cancel?.aborted) throw new MacClaudeError("Stopped", "stopped");
    const rem = remaining();
    if (rem >= MIN_RETRY_MS) {
      const skipStepDownFail = Boolean(timeoutFallback) || Boolean(mac.skipFailOutcome);
      const stepDownBudget = timeoutFallback
        ? Math.min(STEPDOWN_TIMEOUT_MS, Math.max(MIN_RETRY_MS, rem - MIN_RETRY_MS))
        : Math.min(rem, STEPDOWN_TIMEOUT_MS);
      console.warn(`[ai] ${p.instance} timed out at ${primaryEffort}: retrying ${mac.label ?? "a call"} at medium`);
      try {
        const text = await streamMacClaude(system, user, cancel, trackDelta, onUsage, {
          ...mac,
          ...(primaryFiles !== undefined ? { files: primaryFiles } : {}),
          timeoutMs: stepDownBudget,
          ...(skipStepDownFail ? { skipFailOutcome: true } : {}),
          provider: { ...p, effort: "medium" },
        });
        opts.onProvider?.(p.instance);
        return text;
      } catch (e2) {
        if (!(e2 instanceof MacClaudeError)) throw e2;
        if (!skipStepDownFail && (e2.kind === "failed" || e2.kind === "timeout")) primaryFailRecorded = true;
        if (e2.kind === "limit") return runLimitFallbacks(e2);
        if (e2.kind !== "timeout" || hadDelta) {
          recordPrimaryFail(e2);
          throw e2;
        }
        lastTimeout = e2;
      }
    }
  }

  // Attempt 3 (At most 1 fallback provider at <= "medium")
  if (timeoutFallback && !hadDelta) {
    if (cancel?.aborted) throw new MacClaudeError("Stopped", "stopped");
    const rem = remaining();
    if (rem >= MIN_RETRY_MS) {
      const fbEffort = capEffort(fallbackEffortFor(timeoutFallback.instance), "medium");
      console.warn(`[ai] ${p.instance} timed out: ${mac.label ?? "a call"} goes to ${timeoutFallback.instance.id} at ${fbEffort}`);
      try {
        const fbFiles = await filesFor(timeoutFallback.device);
        const text = await streamMacClaude(system, user, cancel, trackDelta, onUsage, {
          ...mac,
          ...(fbFiles !== undefined ? { files: fbFiles } : {}),
          session: undefined,
          onSession: undefined,
          timeoutMs: rem,
          provider: {
            instance: timeoutFallback.instance.id,
            driver: timeoutFallback.instance.driver,
            home: timeoutFallback.instance.home,
            model: timeoutFallback.model,
            effort: fbEffort,
            device: timeoutFallback.device,
            scope,
            ...runFields(timeoutFallback.instance),
          },
        });
        opts.onProvider?.(timeoutFallback.instance.id);
        return text;
      } catch (e3) {
        if (e3 instanceof MacClaudeError && e3.kind !== "stopped") recordPrimaryFail(lastTimeout);
        throw e3;
      }
    }
  }

  recordPrimaryFail(lastTimeout);
  throw lastTimeout;
}

/** `key`: the Anthropic API key the call ran on; out of credit, its owner is told (credits.ts creditOut), and an answer that worked clears it. */
export function classifyHttpError(
  status: number,
  body: string,
  label: string,
  key = "",
): AiProviderError {
  if (isOutOfTokens(status, body)) {
    creditOut("ANTHROPIC_API_KEY", key, "AI on the Anthropic API key");
    return new AiProviderError(OUT_OF_TOKENS_MSG, OUT_OF_TOKENS_CODE, true);
  }
  if (status === 401 || status === 403) {
    return new AiProviderError(`Invalid API key for ${label}`, "AUTH", true);
  }
  if (status === 429) {
    return new AiProviderError(
      "AI is rate limited — try again in a minute",
      "RATE_LIMIT",
      true
    );
  }
  return new AiProviderError(
    `${label} API ${status}: ${body.slice(0, 200)}`,
    "FAILED",
    true
  );
}

export function wrapFetchError(e: unknown, cancelSignal?: AbortSignal): never {
  if (e instanceof AiProviderError) throw e;
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
    if (cancelSignal?.aborted) {
      throw new AiProviderError(
        "Cadence matching was stopped",
        "ABORTED",
        false
      );
    }
    throw new AiProviderError(
      "The AI took too long to answer — try again",
      "TIMEOUT",
      true
    );
  }
  throw e;
}

export function requestSignal(cancelSignal?: AbortSignal): AbortSignal {
  return cancelSignal
    ? AbortSignal.any([cancelSignal, AbortSignal.timeout(CHUNK_TIMEOUT_MS)])
    : AbortSignal.timeout(CHUNK_TIMEOUT_MS);
}

export async function readBody(resp: Response): Promise<string> {
  return resp.text().catch(() => "");
}

async function completeAnthropic(
  system: string,
  user: string,
  cancelSignal?: AbortSignal,
  opts: ProviderOpts = {}
): Promise<string> {
  const base = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(
    /\/$/,
    ""
  );
  const params = anthropicParams(effectiveApiEffort(opts), opts.model);
  const reservation = reserveAnthropicBudget(opts, system, user, params.model);
  try {
    let resp: Response;
    try {
      resp = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          "x-api-key": opts.apiKey ?? "",
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ...params,
          max_tokens: anthropicMaxTokens(params.output_config.effort, false),
          system,
          messages: [{ role: "user", content: user }],
        }),
        signal: requestSignal(cancelSignal),
      });
    } catch (e: unknown) {
      wrapFetchError(e, cancelSignal);
    }
    const body = await readBody(resp);
    if (!resp.ok) throw classifyHttpError(resp.status, body, "Anthropic", opts.apiKey);
    creditBack("ANTHROPIC_API_KEY", opts.apiKey ?? "");
    return contentFromAnthropic(body, (u) =>
      reportApi(opts.mac?.label, apiUsage(u, params.model), opts.onUsage, opts.bill, opts.apiKey, opts.workspaceId, reservation),
    );
  } finally {
    reservation?.release();
  }
}

/**
 * An Anthropic answer that ended some other way than finished: declined, or cut at max_tokens (thinking counts toward
 * it). Neither is asked again: the same request ends the same way and is billed again.
 */
export function stoppedShort(stopReason?: string, category?: string | null): void {
  if (stopReason === "refusal") throw new AiProviderError(`The model declined this request${category ? ` (${category})` : ""}`, "FAILED", false);
  if (stopReason === "max_tokens") throw new AiProviderError("The model's answer was cut off before it finished", "FAILED", false);
}

export function contentFromAnthropic(body: string, onUsage?: (u: AnthropicUsage) => void): string {
  let data: {
    content?: { type?: string; text?: string }[];
    error?: { message?: string };
    usage?: AnthropicUsage;
    stop_reason?: string;
    stop_details?: { category?: string | null };
  };
  try {
    data = JSON.parse(body) as typeof data;
  } catch {
    throw new AiProviderError("Anthropic API: malformed JSON", "FAILED", true);
  }
  if (data.usage) onUsage?.(data.usage); // billed even when the answer is unusable
  if (data.error) {
    throw classifyHttpError(400, data.error.message || "unknown error", "Anthropic");
  }
  stoppedShort(data.stop_reason, data.stop_details?.category);
  const text = (data.content ?? [])
    .filter((b) => b.type === "text" && b.text)
    .map((b) => b.text as string)
    .join("\n")
    .trim();
  if (!text) throw new AiProviderError("The model returned an empty answer", "FAILED", true);
  return text;
}

/** A local model's failure, in words that name its address: never Anthropic's key or credit messages, and never retried. */
const localFailed = (local: LocalModel, why: string) => new AiProviderError(`The local model at ${local.url} ${why}`, "FAILED", false);

/**
 * One request at a time per address: a model on one video card answers one at a time, and a request waiting in the
 * model server's own line would spend its time limit there.
 * ponytail: one at a time for every address; a number in the Local model box if someone's server answers several at once
 */
const localLine = new Map<string, Promise<unknown>>();

/**
 * One answer from the person's own model server: the Messages request completeAnthropic sends, to their address, with
 * their model's name. No x-api-key (that is their Anthropic key) and no output_config (Anthropic's own knob). The
 * answer's tokens are passed on at no price, whatever the model is called, and are not in the paid (API) tally.
 *
 * It asks for the answer without thinking first, as the Anthropic request asks for the least. Measured on a 16 GB
 * video card with the caption eval: three models left to think filled the server's default context before they wrote
 * a line; told not to, two of them answered every run (the third thinks whatever it is told, and needs more context).
 */
function completeLocalModel(system: string, user: string, cancelSignal?: AbortSignal, opts: ProviderOpts = {}): Promise<string> {
  const local = opts.localModel;
  if (!local) return Promise.reject(new AiProviderError("No local model is set", "FAILED", false));
  const answer = (localLine.get(local.url) ?? Promise.resolve()).then(async () => {
    const signal = requestSignal(cancelSignal); // one time limit for the question below and the request
    // When a context length is configured, send the request directly to /api/chat with options.num_ctx so Ollama honors
    // the configured context window during generation (the Messages route ignores num_ctx). Non-Ollama servers return 404
    // and fall through to /v1/messages below.
    if (local.contextLength) {
      let chatResp: Response;
      try {
        chatResp = await fetch(`${local.url}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: local.model,
            stream: false,
            think: Boolean(local.thinking),
            truncate: false,
            options: { num_ctx: local.contextLength, num_predict: 16000 },
            messages: [{ role: "system", content: system }, { role: "user", content: user }],
          }),
          signal,
        });
      } catch (e: unknown) {
        if (cancelSignal?.aborted) wrapFetchError(e, cancelSignal);
        const slow = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
        throw localFailed(local, slow ? `gave no answer in ${CHUNK_TIMEOUT_MS / 60_000} minutes` : "did not answer: check that it is running");
      }
      const chatBody = await readBody(chatResp);
      let chat: { message?: { content?: string }; error?: string; prompt_eval_count?: number; eval_count?: number; done_reason?: string } = {};
      try {
        chat = JSON.parse(chatBody) as typeof chat;
      } catch {
        if (chatResp.ok) throw localFailed(local, "sent an answer this app can't read");
      }
      const noChatRoute = chatResp.status === 404 && !/model\b.*not found/i.test(chat.error ?? chatBody);
      if (!noChatRoute) {
        if (chatResp.status === 400 && typeof chat.error === "string" && /exceeds.*context/i.test(chat.error)) {
          const n = /(\d+) tokens\D+(\d+) tokens/.exec(chat.error);
          const why = n ? `it is ${n[1]} tokens and the model's context holds ${n[2]}` : chat.error.slice(0, 200);
          throw localFailed(local, `can't read the whole request (${why}): give it a longer context on its server`);
        }
        if (!chatResp.ok || chat.error) throw localFailed(local, `answered ${chatResp.status}: ${chat.error || chatBody.slice(0, 200)}`);
        if (chat.prompt_eval_count !== undefined || chat.eval_count !== undefined) {
          opts.onUsage?.(apiUsage({ input_tokens: chat.prompt_eval_count ?? 0, output_tokens: chat.eval_count ?? 0 }, ""));
        }
        const read = chat.prompt_eval_count ?? 0;
        if (read > 0 && read < fewestTokens(`${system} ${user}`))
          throw localFailed(local, `read only part of the request (${read} tokens for a request of ${system.length + user.length} characters): give it a longer context on its server`);
        if (chat.done_reason === "length")
          throw localFailed(local, `ran out of room before it finished (${read || "?"} tokens in, ${chat.eval_count ?? "?"} out): give it a longer context on its server`);
        const text = (chat.message?.content ?? "").trim();
        if (!text) throw localFailed(local, "returned an empty answer");
        return text;
      }
    } else {
      // asked first: does the whole request fit? A server that can say no refuses here; the request itself would be cut.
      // No answer to the question (no such route, the server down or slow) decides nothing: the request says what is wrong.
      const tooLong = await tooLongFor(local, system, user, signal).catch((e: unknown) => (cancelSignal?.aborted ? wrapFetchError(e, cancelSignal) : null));
      if (tooLong) throw localFailed(local, `can't read the whole request (${tooLong}): give it a longer context on its server`);
    }
    let resp: Response;
    try {
      resp = await fetch(`${local.url}/v1/messages`, {
        method: "POST",
        headers: { "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
        body: JSON.stringify({
          model: local.model,
          max_tokens: 16000,
          ...(local.thinking ? {} : { thinking: { type: "disabled" } }),
          system,
          messages: [{ role: "user", content: user }],
        }),
        signal,
      });
    } catch (e: unknown) {
      if (cancelSignal?.aborted) wrapFetchError(e, cancelSignal);
      const slow = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw localFailed(local, slow ? `gave no answer in ${CHUNK_TIMEOUT_MS / 60_000} minutes` : "did not answer: check that it is running");
    }
    const body = await readBody(resp);
    let data: { content?: { type?: string; text?: string }[]; error?: { message?: string }; usage?: AnthropicUsage; stop_reason?: string } = {};
    try {
      data = JSON.parse(body) as typeof data;
    } catch {
      if (resp.ok) throw localFailed(local, "sent an answer this app can't read");
    }
    if (!resp.ok || data.error) throw localFailed(local, `answered ${resp.status}: ${data.error?.message || body.slice(0, 200)}`);
    if (data.usage) opts.onUsage?.(apiUsage(data.usage, ""));
    // what the server read: the tokens it read now plus those it reused from a request before (a repeat reads almost none anew)
    const read = (data.usage?.input_tokens ?? 0) + (data.usage?.cache_read_input_tokens ?? 0) + (data.usage?.cache_creation_input_tokens ?? 0);
    // a prompt longer than the server's context is cut without a word, and the answer looks like any other: for a
    // server that could not be asked first, the count is the one sign. One that gives no count can't be checked.
    if (read > 0 && read < fewestTokens(`${system} ${user}`))
      throw localFailed(local, `read only part of the request (${read} tokens for a request of ${system.length + user.length} characters): give it a longer context on its server`);
    // cut off: a model that thinks first can fill a short context before it writes a word, and half an answer is none
    if (data.stop_reason === "max_tokens")
      throw localFailed(local, `ran out of room before it finished (${read || "?"} tokens in, ${data.usage?.output_tokens ?? "?"} out): give it a longer context on its server`);
    const text = (data.content ?? []).filter((b) => b.type === "text" && b.text).map((b) => b.text as string).join("\n").trim();
    if (!text) throw localFailed(local, "returned an empty answer");
    return text;
  });
  localLine.set(local.url, answer.catch(() => {}));
  return answer;
}

/**
 * One answer from the caller's provider (`aiFor`). An API-key answer may be retried; a provider on the Mac
 * that had the request (a stop, a timeout, a failure) never hands it to anything else.
 */
export async function completeWithFallback<T>(
  system: string,
  user: string,
  cancelSignal: AbortSignal | undefined,
  parse: (text: string) => T,
  opts: ProviderOpts = {},
): Promise<T> {
  if (onComputer.on) return onServer(system, user, cancelSignal, parse, opts);
  opts = routed(opts);
  const available = providers(opts);
  const chain = providerChain(
    available.map((p) => p.id),
    opts,
  ).map((id) => available.find((p) => p.id === id)!);
  if (!chain.length) {
    throw new AiProviderError(opts.off ?? "AI is not configured", "FAILED", false);
  }

  const failures: AiProviderError[] = [];
  const attempts = tries(opts);
  for (const provider of chain) {
    const label = provider.id === "mac" ? macLabelOf(opts) : provider.label;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (cancelSignal?.aborted) {
        throw new AiProviderError(
          "Cadence matching was stopped",
          "ABORTED",
          false
        );
      }
      try {
        const text = await provider.complete(system, user, cancelSignal, opts);
        // a connected AI's answer that cannot be read is asked for once more, shown what it answered and why that could
        // not be read: a step is not lost to one answer out of form, whichever model gave it
        if (provider.id === "mac" && !cancelSignal?.aborted) {
          const unread = unreadable(text, parse);
          if (unread) return parseAnswer(provider.id, await provider.complete(system, askAgain(user, text, unread), cancelSignal, opts), parse);
        }
        return parseAnswer(provider.id, text, parse);
      } catch (e) {
        if (e instanceof MacClaudeError && !MAC_MISS.has(e.kind)) throw e; // Claude on the Mac had it: a Stop, timeout or failure never reaches the API key
        if (e instanceof AiProviderError && !e.retryable) throw e;
        const err =
          e instanceof AiProviderError
            ? e
            : new AiProviderError(
                e instanceof Error ? e.message : "AI caption pass failed",
                "FAILED",
                true,
                e
              );
        console.warn(`[ai] ${label} failed (${err.code}): ${err.message}`);
        if (attempt + 1 < attempts) continue;
        failures.push(err);
      }
    }
  }

  if (failures.length && failures.every((f) => f.code === OUT_OF_TOKENS_CODE)) {
    throw new AiProviderError(OUT_OF_TOKENS_MSG, OUT_OF_TOKENS_CODE, false);
  }
  throw failures.at(-1) ?? new AiProviderError("AI caption pass failed", "FAILED", false);
}

/** An AI error as it crosses from the server to a computer, so the computer throws the same class (aiErrorFrom). */
export interface AiErrorJson {
  name: string;
  message: string;
  code?: AiProviderError["code"];
  kind?: MacErrorKind;
  retryable?: boolean;
  /** a usage limit's reopening (MacClaudeError.limited): null = not said */
  until?: number | null;
  cause?: AiErrorJson;
}

export function aiErrorJson(e: unknown, depth = 0): AiErrorJson {
  const x = e instanceof Error ? e : new Error(String(e));
  const limited = (x as { limited?: { until: number | null } }).limited;
  return {
    name: x.name,
    message: x.message,
    ...(x instanceof AiProviderError ? { code: x.code, retryable: x.retryable } : {}),
    ...(x instanceof MacClaudeError ? { kind: x.kind } : {}),
    ...(limited ? { until: limited.until } : {}),
    ...(x.cause instanceof Error && depth < 4 ? { cause: aiErrorJson(x.cause, depth + 1) } : {}),
  };
}

/** The error the server's AI call threw, as the same class here: macAway, limitWait and NeedsKey read it as on the server. */
export function aiErrorFrom(j: AiErrorJson): Error {
  const cause = j.cause ? aiErrorFrom(j.cause) : undefined;
  const e =
    j.name === "AiProviderError"
      ? new AiProviderError(j.message, j.code ?? "FAILED", !!j.retryable, cause)
      : j.name === "MacClaudeError"
        ? new MacClaudeError(j.message, j.kind ?? "failed")
        : Object.assign(new Error(j.message, cause ? { cause } : undefined), { name: j.name });
  if (cause && e instanceof MacClaudeError) Object.assign(e, { cause });
  if (j.until !== undefined) Object.assign(e, { limited: { until: j.until } });
  return e;
}

/**
 * The server's answer to a computer's AI call (work/serve.ts serveAi), the route's body as is: its text, or the error
 * it threw, rebuilt (a route's own refusal is a plain line).
 */
export async function serverAnswer(body: WorkAiReq): Promise<{ text: string; provider: string; mac: boolean }> {
  const r = (await onComputer.server!.ai(body)) as { text: string; provider: string; mac: boolean } | { error: AiErrorJson | string };
  if ("error" in r) throw typeof r.error === "string" ? new Error(r.error) : aiErrorFrom(r.error);
  return r;
}

/**
 * completeWithFallback on a computer: the server asks the asker's own AI as the job's account and sends the text; it is
 * parsed here, and an answer that doesn't parse is asked again up to the same tries, as the server's chain does.
 */
async function onServer<T>(system: string, user: string, cancelSignal: AbortSignal | undefined, parse: (text: string) => T, opts: ProviderOpts): Promise<T> {
  if (opts.off) throw new AiProviderError(opts.off, "FAILED", false);
  let last: AiProviderError | undefined;
  for (let attempt = 0; attempt < tries(opts); attempt++) {
    if (cancelSignal?.aborted) throw new AiProviderError("Cadence matching was stopped", "ABORTED", false);
    const answer = serverAnswer({
      system,
      user,
      job: opts.job,
      label: opts.mac?.label,
      ...(opts.retries ? { retries: opts.retries } : {}),
      ...(opts.maxEffort ? { maxEffort: opts.maxEffort } : {}),
    });
    // a Stop ends the wait at once; the server's late answer is dropped (and its failure not left unhandled)
    void answer.catch(() => {});
    const { text, mac } = await (cancelSignal
      ? Promise.race([answer, new Promise<never>((_, no) => cancelSignal.addEventListener("abort", () => no(new AiProviderError("Stopped", "ABORTED", false)), { once: true }))])
      : answer);
    try {
      return parseAnswer(mac ? "mac" : "anthropic", text, parse);
    } catch (e) {
      if (e instanceof MacClaudeError || (e instanceof AiProviderError && !e.retryable)) throw e;
      last = e instanceof AiProviderError ? e : new AiProviderError(e instanceof Error ? e.message : "AI caption pass failed", "FAILED", true, e);
      console.warn(`[ai] the server's answer failed (${last.code}): ${last.message}`);
    }
  }
  throw last!;
}

/* ---- streaming: the same chain, the answer arriving as it is written ---- */

/** A streamed answer may take longer than one blocking call; what must not happen is silence. */
const STREAM_TIMEOUT_MS = 600_000;
const STREAM_IDLE_MS = 90_000;

export interface StreamHooks {
  /** A provider is about to answer (again, after a fallback: partial text from the previous one is void). */
  onStart?: (provider: { id: ProviderId; label: string }) => void | Promise<void>;
  /** The whole text so far. Awaited, so a slow consumer slows the read, never loses a chunk. */
  onDelta?: (text: string) => void | Promise<void>;
  /** Measured tokens and API-equivalent cost of an answer (Claude on the Mac reports them). */
  onUsage?: (usage: MacUsage) => void;
}

/** Splits an SSE byte stream into data payloads. Pure, so it can be tested. */
export class SseReader {
  private buf = "";
  /** Feed a chunk; get every complete `data:` payload it completed. */
  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    let at: number;
    while ((at = this.buf.indexOf("\n\n")) >= 0) {
      const event = this.buf.slice(0, at);
      this.buf = this.buf.slice(at + 2);
      const data = event
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) out.push(data);
    }
    return out;
  }
}

async function readSse(
  resp: Response,
  ctrl: AbortController,
  onData: (payload: string) => Promise<boolean | void> | boolean | void,
): Promise<void> {
  if (!resp.body) throw new AiProviderError("The AI returned no stream", "FAILED", true);
  const reader = new SseReader();
  const decoder = new TextDecoder();
  let idle = setTimeout(() => ctrl.abort(), STREAM_IDLE_MS);
  try {
    for await (const chunk of resp.body as AsyncIterable<Uint8Array>) {
      clearTimeout(idle);
      idle = setTimeout(() => ctrl.abort(), STREAM_IDLE_MS);
      for (const payload of reader.push(decoder.decode(chunk, { stream: true }))) {
        if ((await onData(payload)) === false) return;
      }
    }
  } finally {
    clearTimeout(idle);
  }
}

function streamSignal(cancelSignal: AbortSignal | undefined, ctrl: AbortController): AbortSignal {
  const parts = [ctrl.signal, AbortSignal.timeout(STREAM_TIMEOUT_MS)];
  if (cancelSignal) parts.push(cancelSignal);
  return AbortSignal.any(parts);
}

/**
 * Anthropic's SSE: content_block_delta events carry delta.text; an error event ends it.
 * message_start carries the input usage and message_delta the output; what the stream
 * said so far is billed even when it is cut, so it is reported in finally.
 */
async function streamAnthropic(system: string, user: string, cancelSignal: AbortSignal | undefined, onDelta: (t: string) => Promise<void> | void, onUsage?: (u: MacUsage) => void, opts: ProviderOpts = {}): Promise<string> {
  const base = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");
  const params = anthropicParams(effectiveApiEffort(opts), opts.model);
  const content = opts.images?.length
    ? [...opts.images.map((im) => ({ type: "image", source: { type: "base64", media_type: im.type, data: im.data } })), { type: "text", text: user }]
    : user;
  const reservation = reserveAnthropicBudget(opts, system, user, params.model);
  try {
    const ctrl = new AbortController();
    let resp: Response;
    try {
      resp = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": opts.apiKey ?? "", "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
        body: JSON.stringify({ ...params, max_tokens: anthropicMaxTokens(params.output_config.effort, true), system, messages: [{ role: "user", content }], stream: true }),
        signal: streamSignal(cancelSignal, ctrl),
      });
    } catch (e: unknown) {
      wrapFetchError(e, cancelSignal);
    }
    if (!resp.ok) throw classifyHttpError(resp.status, await readBody(resp), "Anthropic", opts.apiKey);
    creditBack("ANTHROPIC_API_KEY", opts.apiKey ?? "");
    let text = "";
    let stopped: { stop_reason?: string; stop_details?: { category?: string | null } } = {};
    const usage: AnthropicUsage = {};
    try {
      await readSse(resp, ctrl, async (payload) => {
        let data: { type?: string; message?: { usage?: AnthropicUsage }; usage?: AnthropicUsage; delta?: { type?: string; text?: string; stop_reason?: string; stop_details?: { category?: string | null } }; error?: { message?: string } };
        try {
          data = JSON.parse(payload) as typeof data;
        } catch {
          return;
        }
        if (data.type === "message_start") Object.assign(usage, data.message?.usage);
        if (data.type === "message_delta") {
          Object.assign(usage, data.usage);
          stopped = data.delta ?? stopped;
        }
        if (data.type === "error" || data.error) throw classifyHttpError(400, data.error?.message || "unknown error", "Anthropic");
        if (data.type === "message_stop") return false;
        if (data.type === "content_block_delta" && data.delta?.type === "text_delta" && data.delta.text) {
          text += data.delta.text;
          await onDelta(text);
        }
      });
    } catch (e: unknown) {
      wrapFetchError(e, cancelSignal);
    } finally {
      if (Object.keys(usage).length) {
        reportApi(opts.mac?.label, apiUsage(usage, params.model), onUsage, opts.bill, opts.apiKey, opts.workspaceId, reservation);
      }
    }
    stoppedShort(stopped.stop_reason, stopped.stop_details?.category);
    if (!text.trim()) throw new AiProviderError("The model returned an empty answer", "FAILED", true);
    return text;
  } finally {
    reservation?.release();
  }
}

/** Why `text` cannot be read as the answer, or null when it can (or when its reader refuses it for good: that is no slip of form). */
function unreadable<T>(text: string, parse: (text: string) => T): string | null {
  try {
    parse(text);
    return null;
  } catch (e) {
    return e instanceof AiProviderError && !e.retryable ? null : e instanceof Error ? e.message : "it did not parse";
  }
}

/** The same request asked again after an answer that could not be read: what was answered, and why it could not be read. */
export const askAgain = (user: string, answer: string, why: string): string =>
  `${user}\n\nYour answer to this could not be read (${why}). It began:\n${answer.slice(0, 600) || "(nothing)"}\n\nAnswer again in exactly the form asked for above, and nothing else.`;

/** A Mac answer that does not parse is Claude's failure, not a miss: the API key must not run the same request again. */
export function parseAnswer<T>(id: ProviderId, text: string, parse: (text: string) => T): T {
  if (id !== "mac") return parse(text);
  try {
    return parse(text);
  } catch (e) {
    // what came back, so an answer that never parses can be read in the log: never on Cloud, where it is someone's content
    if (!isCloud()) console.warn(`[ai] the Mac's answer did not parse: ${JSON.stringify(text.slice(0, 400))}`);
    throw new MacClaudeError(e instanceof Error ? e.message : "The answer did not parse", "failed");
  }
}

/** Each provider's streamer: the same arguments; opts carries the Mac's label and the API's effort. */
const STREAMERS: Record<ProviderId, (system: string, user: string, cancel: AbortSignal | undefined, onDelta: (t: string) => Promise<void> | void, onUsage: ((u: MacUsage) => void) | undefined, opts: ProviderOpts) => Promise<string>> = {
  anthropic: streamAnthropic,
  mac: streamMac,
  // Claude Code here answers in one piece (`claude -p --output-format json`): the whole text is one delta
  local: async (system, user, cancel, onDelta) => {
    const { text } = await completeLocal(system, user, cancel);
    await onDelta(text);
    return text;
  },
  // a local model's answer arrives in one piece too: no streamed job runs on the direct path (the Workshop never does)
  localModel: async (system, user, cancel, onDelta, onUsage, opts) => {
    const text = await completeLocalModel(system, user, cancel, { ...opts, onUsage });
    await onDelta(text);
    return text;
  },
  // a computer's step never streams (no computer-run step does); providers() never offers it
  server: () => Promise.reject(new AiProviderError("Streaming runs on the server only", "FAILED", false)),
};

/**
 * Like completeWithFallback, but the text arrives as it is written. A
 * provider that fails or whose answer does not parse hands over to the
 * next one; onStart tells the caller to drop what it had shown so far.
 */
export async function streamWithFallback<T>(
  system: string,
  user: string,
  cancelSignal: AbortSignal | undefined,
  parse: (text: string) => T,
  hooks: StreamHooks = {},
  opts: ProviderOpts = {},
): Promise<{ result: T; provider: string }> {
  opts = routed(opts);
  const available = providers(opts);
  const chain = providerChain(
    available.map((p) => p.id),
    opts,
  ).map((id) => available.find((p) => p.id === id)!);
  if (!chain.length) throw new AiProviderError(opts.off ?? "AI is not configured", "FAILED", false);
  const failures: AiProviderError[] = [];
  const attempts = tries(opts);
  for (const provider of chain) {
    const label = provider.id === "mac" ? macLabelOf(opts) : provider.label;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (cancelSignal?.aborted) throw new AiProviderError("Stopped", "ABORTED", false);
      try {
        await hooks.onStart?.({ id: provider.id, label });
        const text = await STREAMERS[provider.id](system, user, cancelSignal, async (t) => {
          await hooks.onDelta?.(t);
        }, hooks.onUsage, opts);
        return { result: parseAnswer(provider.id, text, parse), provider: label };
      } catch (e) {
        if (e instanceof MacClaudeError && !MAC_MISS.has(e.kind)) throw e; // Claude on the Mac had it: a Stop, timeout or failure never reaches the API key
        if (e instanceof AiProviderError && !e.retryable) throw e;
        const err = e instanceof AiProviderError ? e : new AiProviderError(e instanceof Error ? e.message : "AI failed", "FAILED", true, e);
        console.warn(`[ai] ${label} stream failed (${err.code}): ${err.message}`);
        if (attempt + 1 < attempts) continue;
        failures.push(err);
      }
    }
  }
  if (failures.length && failures.every((f) => f.code === OUT_OF_TOKENS_CODE)) throw new AiProviderError(OUT_OF_TOKENS_MSG, OUT_OF_TOKENS_CODE, false);
  throw failures.at(-1) ?? new AiProviderError("AI failed", "FAILED", false);
}
