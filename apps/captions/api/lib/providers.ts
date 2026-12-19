import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  addInstanceTo,
  DEFAULT_SETTINGS,
  DRIVER_MODELS,
  DRIVERS,
  EFFORTS,
  effectiveSelection,
  JOBS,
  isAcpDriver,
  isDefaultHome,
  driverFields,
  ENV_NAME_RE,
  MODE_RE,
  MODEL_RE,
  MAX_CUSTOM_MODELS,
  MAX_FAVORITE_MODELS,
  MAX_ORDERED_MODELS,
  SIGN_IN_ERROR_RE,
  runsOn,
  sameProviderLaunch,
  samePick,
  retainedJobChecks,
  withJobCheck,
  providerIssue,
  type Device,
  type Driver,
  type DriverCatalog,
  type DriverDevice,
  type DriverEntry,
  type Effort,
  type JobId,
  type JobCheck,
  type ModelInfo,
  type ProviderCheck,
  type ProviderInstance,
  type ProviderLaunch,
  type ProviderSettings,
  type Scope,
  type Selection,
} from "../../contracts/providers";
import { limitsFor } from "./limits";
import { limitResetAt } from "../../contracts/plans";
import { env, serverKind } from "./env";
import { isOnline, canClaimFor, deviceExists, deviceOf, deviceScopeOf, isSharedDevice, isThisMachine } from "./devices";
import { agyModels, agyModelsCached } from "./antigravity";
import { acpLoginModelInfo, acpModelInfoCached, claudeLoginModelInfo, claudeModelInfoCached, opencodeLoginModelInfo, opencodeModelInfoCached } from "./local-ai";
import * as workspaces from "./workspaces";
import type { Workspace } from "../../contracts/workspaces";
import { USERNAME_RE, announceAdmins, findUser } from "../users";
import { driverKinds, providerPresets } from "./plugin";
import { announce } from "./sync";

/**
 * The AI providers (contracts/providers.ts): which coding-agent CLI on a Mac answers each job, signed in as which
 * identity, with which model and effort. Three scopes of settings: the global workspace's ($DATA_DIR/ai-providers.json,
 * the admins'), per-workspace shared pools ($DATA_DIR/ai-providers/ws-<id>.json, scope "ws:<id>"), and each account's
 * own ($DATA_DIR/ai-providers/<username>.json). An instance runs on a device (devices.ts); one with no device runs
 * nowhere until a Mac is picked.
 */

const WS_SCOPE_RE = /^ws:([\w-]{1,100})$/;

/** Builds the provider settings scope for a specific workspace id (`ws:<id>`). */
export const workspaceScope = (workspaceId: string): Scope => `ws:${workspaceId}`;

/** Extracts the workspace id from a `ws:<id>` provider scope, or null for global/user scopes. */
export const workspaceIdOfScope = (scope: Scope): string | null => WS_SCOPE_RE.exec(scope)?.[1] ?? null;

const FILE = (scope: Scope) => {
  if (scope === "workspace") return path.join(env.dataDir, "ai-providers.json");
  const wsId = workspaceIdOfScope(scope);
  if (wsId) return path.join(env.dataDir, "ai-providers", `ws-${wsId}.json`);
  return path.join(env.dataDir, "ai-providers", `${scope}.json`);
};

const saved = new Map<Scope, ProviderSettings | null>();
const checks: Record<string, ProviderCheck> = {};
const jobChecks = new Map<Scope, JobCheck[]>();

const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as T;
  } catch {
    return null;
  }
};

// Serialize the read/modify/write as well as the rename. A late result must see any earlier Settings save.
let writes: Promise<void> = Promise.resolve();
function queueWrite<T>(change: () => Promise<T>): Promise<T> {
  const run = writes.then(change);
  writes = run.then(() => {}, () => {});
  return run;
}

async function writeAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(data, null, 2));
  await rename(tmp, file);
}

/** "workspace", "ws:<workspaceId>", or a username (its own). Anything else (a path, a reserved word) has no settings. */
const validScope = (scope: Scope) => scope === "workspace" || WS_SCOPE_RE.test(scope) || USERNAME_RE.test(scope);

/** What is saved for a scope, read once; null = nothing saved (the workspace then uses DEFAULT_SETTINGS). */
function savedFor(scope: Scope): ProviderSettings | null {
  if (!validScope(scope)) return null;
  if (!saved.has(scope)) saved.set(scope, readJson<ProviderSettings>(FILE(scope)));
  const s = saved.get(scope) ?? null;
  return s && asRun(s);
}

/**
 * Each instance added from a plug-in preset gets that preset's endpoint now (a preset's endpoint is never saved), and
 * one saved before 2026-11-23 with the tool's default folder as its account folder runs with none (isDefaultHome).
 */
function asRun(s: ProviderSettings): ProviderSettings {
  return {
    ...s,
    instances: s.instances.map(({ home, ...i }) => {
      const endpoint = i.preset ? providerPresets().find((p) => p.id === i.preset)?.baseUrl : undefined;
      return { ...i, ...(home && !isDefaultHome(i.driver, home) ? { home } : {}), ...(endpoint ? { baseUrl: endpoint } : {}) };
    }),
  };
}

/** The workspace's settings (what the admins set, and what the accounts they share them with use). */
export function providerSettings(): ProviderSettings {
  return savedFor("workspace") ?? structuredClone(DEFAULT_SETTINGS);
}

/** Per-workspace provider settings (`ws:<workspaceId>`), or null when none are saved. */
export const workspaceProviderSettings = (workspaceId: string): ProviderSettings | null => savedFor(workspaceScope(workspaceId));

/** An account's own settings, or null when it has none. */
export const ownSettings = (username: string): ProviderSettings | null => savedFor(username);

/**
 * The page cannot supply a check. Keep the recorded result only while the same program and login are in use.
 */
export function saveSettings(s: ProviderSettings, scope: Scope = "workspace"): Promise<void> {
  return queueWrite(() => persistSettings(s, scope));
}

async function persistSettings(s: ProviderSettings, scope: Scope): Promise<void> {
  if (!validScope(scope)) throw new Error("Not a provider scope");
  const prev = savedFor(scope)?.instances ?? [];
  // a preset's endpoint lives in the plug-in: strip it from the instances before they reach the file
  const stored: ProviderSettings = {
    ...s,
    instances: asRun(s).instances.map((i) => {
      const was = i.lastCheck ? undefined : prev.find((p) => p.id === i.id && sameProviderLaunch(p, i));
      const kept = was?.lastCheck ? { ...i, lastCheck: was.lastCheck } : i;
      return kept.preset ? { ...kept, baseUrl: undefined } : kept;
    }),
  };
  await writeAtomic(FILE(scope), stored);
  saved.set(scope, stored);
  const entries = jobChecks.get(scope);
  if (entries) jobChecks.set(scope, retainedJobChecks(entries, prev, stored));
  const keptIds = new Set(stored.instances.filter((i) => i.lastCheck).map((i) => i.id));
  for (const k of Object.keys(checks)) if (k.startsWith(`${scope}:`) && !keptIds.has(k.slice(scope.length + 1))) delete checks[k];
}

// Keep the tested model and plan notice across restarts. The reply and error stay in memory.
function savedCheck({ ok, at, ms, model, note, resetAt, answeredAt, needsLogin, loginVerified }: ProviderCheck) {
  return { ok, at, ms, model, ...(note ? { note: note.slice(0, 200), resetAt } : {}),
    ...(answeredAt ? { answeredAt } : {}), ...(needsLogin ? { needsLogin } : {}), ...(loginVerified ? { loginVerified } : {}) };
}

/** Setup can take a while to test a login. Merge it into the latest set only if that provider is still wanted. */
export function saveConnection(username: string, before: ProviderSettings | null, inst: ProviderInstance, selection: Selection, check: ProviderCheck): Promise<boolean> {
  return queueWrite(async () => {
    if (!inst.device || !belongsTo(username, inst.device)) return false;
    const current = ownSettings(username);
    const target = (s: ProviderSettings | null) => {
      const found = s?.instances.find((i) => i.id === inst.id);
      if (!found) return;
      const { lastCheck: _, ...settings } = found;
      return settings;
    };
    const pick = (s: ProviderSettings | null) => s?.default.instance === inst.id ? s.default : undefined;
    if (!isDeepStrictEqual(target(before), target(current)) || !isDeepStrictEqual(pick(before), pick(current))) return false;

    const next = addInstanceTo(current, { ...inst, lastCheck: savedCheck(check) });
    // The old default may have been removed during the check. Use the exact model and effort that answered.
    if (!current?.default.instance) next.default = selection;
    await persistSettings(next, username);
    checks[`${username}:${inst.id}`] = check;
    return true;
  });
}

/** Saves per-workspace shared provider settings (`ws:<workspaceId>`). */
export const saveWorkspaceSettings = (workspaceId: string, s: ProviderSettings): Promise<void> => saveSettings(s, workspaceScope(workspaceId));

/** Drops per-workspace shared provider settings (`ws:<workspaceId>`). */
export async function dropWorkspaceSettings(workspaceId: string): Promise<void> {
  const scope = workspaceScope(workspaceId);
  if (!validScope(scope)) throw new Error("Not a provider scope");
  return dropSettings(scope);
}

function dropSettings(scope: Scope): Promise<void> {
  return queueWrite(() => removeSettings(scope));
}

async function removeSettings(scope: Scope): Promise<void> {
  await rm(FILE(scope), { force: true });
  saved.delete(scope);
  jobChecks.delete(scope);
  for (const k of Object.keys(checks)) if (k.startsWith(`${scope}:`)) delete checks[k];
}

/**
 * Moves every provider that runs on one of `from` to `to`, or drops them when `to` is null, in the workspace's set and
 * in `owner`'s own set. A dropped provider that the default or a job points at: the default goes to the first one left,
 * the job's pick goes (it then uses the default). An account left with no provider loses its own set (it uses the
 * workspace's again). Read inside the write queue so a connection already being saved is removed too.
 */
export function moveProviders(owner: string, from: string[], to: string | null): Promise<void> {
  return queueWrite(async () => {
    for (const scope of ["workspace", owner]) {
      const cur = scope === "workspace" ? providerSettings() : ownSettings(scope);
      if (!cur || !cur.instances.some((i) => from.includes(i.device ?? ""))) continue;
      if (to) {
        await persistSettings({ ...cur, instances: cur.instances.map((i) => (from.includes(i.device ?? "") ? { ...i, device: to, lastCheck: undefined } : i)) }, scope);
        continue;
      }
      const instances = cur.instances.filter((i) => !from.includes(i.device ?? ""));
      if (instances.length === 0 && scope !== "workspace") {
        await removeSettings(scope);
        continue;
      }
      const left = (id: string) => instances.some((i) => i.id === id);
      const next: ProviderSettings = {
        ...cur,
        instances,
        default: left(cur.default.instance) ? cur.default : { instance: instances[0]?.id ?? "", model: "", effort: cur.default.effort },
        jobs: Object.fromEntries(Object.entries(cur.jobs).filter(([, s]) => s && left(s.instance))),
      };
      await persistSettings(next, scope);
    }
  });
}

/** The CLI's precise reset time, or a newer reading from the same login. A limit expiring is not an answer. */
export function currentCheck(scope: Scope, i: ProviderInstance, now = Date.now()): ProviderCheck | undefined {
  const key = scope + ":" + i.id;
  return resolveLimit(key, i, checks[key] ?? i.lastCheck, now);
}

function resolveLimit(key: string, i: ProviderInstance, c: ProviderCheck | undefined, now: number) {
  if (!c?.note) return c;
  const reading = !i.binaryPath && !i.preset && limitsFor([{ key, driver: i.driver, device: deviceIdOf(i), home: i.home }], isOnline)[0];
  const reset = c.resetAt ?? limitResetAt(c.note, c.at);
  const fresh = reading && reading.at > c.at && reading.state === "ok" && reading.windows.length ? reading : undefined;
  const exhausted = fresh?.windows.filter((w) => w.usedPercent >= 100 && (!w.resetsAt || w.resetsAt > now)) ?? [];
  if (exhausted.length) {
    const next = Math.max(reset ?? 0, ...exhausted.map((w) => w.resetsAt ?? 0));
    return { ...c, resetAt: next > now ? next : undefined };
  }
  if (reset != null ? reset > now : !fresh) return reset ? { ...c, resetAt: reset } : c;
  return c.answeredAt ? { ok: true, at: c.answeredAt, ms: 0, model: c.model, answeredAt: c.answeredAt } : undefined;
}

/** First-run setup asks whether the connection exists. Live job status still uses instanceIssue. */
export function connectedForSetup(scope: Scope, i: ProviderInstance) {
  if (!i.enabled) return false;
  const c = checks[scope + ":" + i.id] ?? i.lastCheck;
  if (c?.needsLogin || (!c?.ok && SIGN_IN_ERROR_RE.test(c?.error ?? ""))) return false;
  const report = deviceOf(deviceIdOf(i))?.report;
  const driver = !i.binaryPath && !i.preset && (!i.home || isDefaultHome(i.driver, i.home))
    ? report?.drivers.find((d) => d.driver === i.driver) : undefined;
  if (driver && (!driver.installed || driver.signedIn === false) && !(c?.ok && c.at >= report!.at)) return false;
  return !!(c?.ok || c?.loginVerified || c?.answeredAt || driver?.signedIn);
}

export function instanceIssue(scope: Scope, instance: ProviderInstance, model?: string): string | null {
  const id = deviceIdOf(instance);
  const computer = deviceOf(id);
  const check = currentCheck(scope, instance);
  return providerIssue(instance, computer && { report: computer.report, online: isOnline(id) }, check, model);
}

/** A connection on this account that can currently answer. */
export const connectedOwn = (username: string): boolean => (ownSettings(username)?.instances ?? []).some((i) => !instanceIssue(username, i));

export async function dropOwnSettings(username: string): Promise<void> {
  if (!validScope(username) || username === "workspace" || WS_SCOPE_RE.test(username)) throw new Error("Not a provider scope");
  return dropSettings(username);
}

export const providerChecks = () => checks;

export function jobChecksFor(scope: Scope, s: ProviderSettings): JobCheck[] {
  return (jobChecks.get(scope) ?? []).flatMap(({ selection, check }) => {
    const i = s.instances.find((p) => p.id === selection.instance);
    const current = i && resolveLimit(scope + ":" + i.id, i, check, Date.now());
    return current ? [{ selection, check: current }] : [];
  });
}

export function recordJobCheck(scope: Scope, i: ProviderInstance, job: JobId, pick: Selection, check: ProviderCheck) {
  return queueWrite(async () => {
    const s = scope === "workspace" ? providerSettings() : savedFor(scope);
    const current = s?.instances.find((p) => p.id === i.id);
    const selected = s?.jobs[job];
    if (!current?.enabled || !sameProviderLaunch(i, current) || selected?.instance !== i.id || !samePick(selected, pick) ||
        (selected.mode ?? current.mode) !== (pick.mode ?? i.mode)) return;
    jobChecks.set(scope, withJobCheck(jobChecks.get(scope) ?? [], pick, check));
    if (scope === "workspace" || WS_SCOPE_RE.test(scope)) announceAdmins("providers");
    else announce(scope, "providers");
  });
}

/** A recorded call outcome stands this long before a call with the same result rewrites the saved file. */
const NOTE_MS = 10 * 60_000;
type CheckedLogin = ProviderLaunch & Pick<ProviderInstance, "model">;

/**
 * A real AI call's outcome is the instance's check: "Answered" or the plain failure. Written only when it changed, or the
 * saved one is older than NOTE_MS, so a busy AI does not rewrite the settings file on every call.
 */
export async function noteCallOutcome(scope: Scope, instance: string, ok: boolean, error?: string, note?: string, run?: CheckedLogin, resetAt?: number): Promise<void> {
  const key = `${scope}:${instance}`;
  const result = { ok, ms: 0, at: Date.now(), model: run?.model, ...(resetAt ? { resetAt } : {}), ...(error ? { error: error.slice(0, 300) } : {}), ...(note ? { note } : {}) };
  await recordCheck(key, result, { login: run, fromCall: true });
}
/** Keeps a check (Settings shows it) and, on the instance it was for, its `lastCheck` (kept across restarts). */
export function recordCheck(key: string, c: ProviderCheck, options: { login?: CheckedLogin; tested?: Omit<Selection, "instance">; beforeTest?: ProviderCheck; fromCall?: boolean } = {}): Promise<ProviderCheck | void> {
  const { login, tested, fromCall } = options;
  return queueWrite(async () => {
    const at = key.lastIndexOf(":");
    const scope: Scope = at < 0 ? "workspace" : key.slice(0, at);
    const id = at < 0 ? key : key.slice(at + 1);
    const s = scope === "workspace" ? providerSettings() : savedFor(scope);
    const current = s?.instances.find((i) => i.id === id);
    if (!s || !current) return;
    if (login && !sameProviderLaunch(login, current)) return;
    if (tested) {
      const models = current.model === undefined && s.default.instance !== id ? modelsFor(current) : [];
      const selected = effectiveSelection(s, current, models);
      if (tested.model !== selected.model || tested.effort !== selected.effort || tested.mode !== selected.mode) return;
      // A test that timed out while the same model was already answering must not turn it red again.
      // Return the winning result to Settings too, since it also paints the response directly.
      const latest = checks[key];
      if (!c.ok && latest?.ok && latest !== options.beforeTest && latest.model === c.model) return latest;
    }
    const was = current.lastCheck;
    const previous = checks[key] ?? was;
    if (c.ok && !c.note) c.answeredAt = c.at;
    else if (!c.ok && (previous?.needsLogin || SIGN_IN_ERROR_RE.test(c.error ?? ""))) c.needsLogin = true;
    else if (previous) {
      if (previous.model === c.model) c.answeredAt = previous.ok && !previous.note ? previous.at : previous.answeredAt;
      if (!c.ok && (previous.ok || previous.answeredAt || previous.loginVerified)) c.loginVerified = true;
    }
    if (c.note) c.resetAt ??= limitResetAt(c.note, c.at) ?? undefined;
    if (fromCall) {
      // Compare with the preceding queued result, including a failure still being written when this call finished.
      const prev = checks[key] ?? was;
      if (prev && was && c.at - was.at < NOTE_MS && prev.ok === c.ok && prev.model === c.model &&
          prev.note === c.note && prev.resetAt === c.resetAt && (c.ok || checks[key]?.error === c.error)) {
        if (c.ok && !c.note) checks[key] = c;
        return;
      }
    }
    const lastCheck = savedCheck(c);
    const instances = s.instances.map((i) => i.id === id ? { ...i, lastCheck } : i);
    await persistSettings({ ...s, instances }, scope);
    checks[key] = c;
    // Refresh Settings, setup and Home only for a change in model, availability or plan limit.
    if (was?.ok === c.ok && was.needsLogin === c.needsLogin && was.model === c.model && was.resetAt === c.resetAt && (was.note ?? "") === (c.note ?? "")) return;
    if (scope === "workspace" || WS_SCOPE_RE.test(scope)) announceAdmins("providers");
    else announce(scope, "providers");
  });
}

/**
 * Clears failed sign-in checks for default-home instances on `deviceId` whose driver just flipped `signedIn: false -> true`.
 * Runs synchronously on memory + cached settings so the SSE refresh that follows immediately sees the cleared check and auto-tests once.
 */
export function clearSignInChecks(deviceId: string, owner: string, drivers: ReadonlySet<Driver>): void {
  if (!drivers.size) return;
  const scopes: Scope[] = owner === "workspace" ? ["workspace"] : ["workspace", owner];
  for (const scope of scopes) {
    const raw = savedFor(scope);
    if (!raw) continue;
    let changed = false;
    const instances = raw.instances.map((i) => {
      if (i.device !== deviceId || !drivers.has(i.driver) || i.home) return i;
      const key = `${scope}:${i.id}`;
      const mem = checks[key];
      const signInFailure = mem ? mem.needsLogin || !mem.ok && SIGN_IN_ERROR_RE.test(mem.error ?? "") : i.lastCheck?.ok === false;
      if (!signInFailure) return i;
      if (mem) delete checks[key];
      if (!i.lastCheck) return i;
      changed = true;
      const { lastCheck: _, ...rest } = i;
      return rest;
    });
    if (changed) {
      const stored: ProviderSettings = {
        ...raw,
        instances: instances.map((i) => (i.preset ? { ...i, baseUrl: undefined } : i)),
      };
      saved.set(scope, stored);
      void queueWrite(async () => {
        if (saved.get(scope) === stored) await writeAtomic(FILE(scope), stored);
      }).catch(() => {});
    }
  }
}

/** A driver id the server knows: a built-in, or a kind a plug-in adds. */
const knownDriver = (id: unknown): boolean => DRIVERS.some((d) => d.id === id) || driverKinds().some((k) => k.id === id);
const runs = (driver: Driver) => DRIVERS.find((d) => d.id === driver)?.runs ?? false;
const isEffort = (e: unknown): e is Effort => EFFORTS.includes(e as Effort);
const ID_RE = /^[A-Za-z0-9_-]{1,60}$/;
export { MODE_RE, MODEL_RE };

/** The device an instance runs on ("" when none is picked: it runs nowhere). */
export const deviceIdOf = (i: ProviderInstance): string => i.device ?? "";

/**
 * Whether a device may run a scope's providers:
 * - "workspace": the workspace's own Mac, an admin's Mac, or a shared pool device.
 * - "ws:<workspaceId>": a shared pool device authorized for that workspace, an admin's Mac, or the workspace's own Mac.
 * - "<username>": that account's own Macs.
 */
export function belongsTo(scope: Scope, deviceId: string, actor?: string): boolean {
  const d = deviceOf(deviceId);
  if (!d) return false;
  if (scope === "workspace") {
    if (actor !== undefined) {
      if (d.owner === actor) return true;
      if (isSharedDevice(d)) return canClaimFor(d, { actor });
      return (d.owner === "workspace" || findUser(d.owner)?.role === "admin") && findUser(actor)?.role === "admin";
    }
    return d.owner === "workspace" || findUser(d.owner)?.role === "admin" || isSharedDevice(d);
  }
  const wsId = workspaceIdOfScope(scope);
  if (wsId) {
    if (actor !== undefined) {
      if (isSharedDevice(d)) return canClaimFor(d, { actor, workspaceId: wsId });
      if (d.owner === "workspace") return findUser(actor)?.role === "admin";
      return d.owner === actor && workspaces.workspaceRoleOf(actor, wsId) !== null;
    }
    if (d.owner === "workspace") return true;
    if (isSharedDevice(d)) {
      if (deviceScopeOf(d) === "workspace") {
        const allowed = d.workspaceIds ?? [];
        if (allowed.includes(wsId)) return true;
        return workspacesForMember(d.owner).some((w) => allowed.includes(w.id) && workspaces.workspaceRoleOf(d.owner, wsId) !== null);
      }
      return workspaces.workspaceRoleOf(d.owner, wsId) !== null;
    }
    return false;
  }
  return d.owner === scope;
}

const EXPLICIT_EFFORTS = new Set<string>(EFFORTS.filter((e) => e !== "recommended"));

/**
 * Rich Codex models from `<home>/models_cache.json`: `list`-visible slugs ordered by priority, with display_name and
 * supported_reasoning_levels mapped to Effort[].
 */
export function codexLoginModelInfo(home?: string): ModelInfo[] {
  try {
    const dir = home || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const cache = JSON.parse(readFileSync(path.join(dir, "models_cache.json"), "utf8")) as {
      models?: { slug?: unknown; visibility?: unknown; priority?: unknown; display_name?: unknown; supported_reasoning_levels?: unknown }[];
    };
    return (cache.models ?? [])
      .filter((m) => m.visibility === "list" && typeof m.slug === "string")
      .sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0))
      .map((m): ModelInfo => {
        const info: ModelInfo = { id: m.slug as string };
        if (typeof m.display_name === "string" && m.display_name.trim()) info.name = m.display_name.trim().slice(0, 80);
        if (Array.isArray(m.supported_reasoning_levels)) {
          const levels = [
            ...new Set(
              m.supported_reasoning_levels
                .map((x) => {
                  const raw = typeof x === "string" ? x : x && typeof x === "object" ? (x as Record<string, unknown>).effort : "";
                  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
                  return EXPLICIT_EFFORTS.has(s) ? (s as Effort) : null;
                })
                .filter((x): x is Effort => x !== null),
            ),
          ];
          info.efforts = levels;
        }
        return info;
      });
  } catch {
    return [];
  }
}

export function codexLoginModels(home?: string): string[] {
  return codexLoginModelInfo(home).map((m) => m.id);
}

/** Rich model metadata last reported by `inst`'s computer. Only the default account can use the driver's catalog. */
export function reportModelInfoFor(inst: ProviderInstance): ModelInfo[] {
  if (!inst.device) return [];
  const r = deviceOf(inst.device)?.report;
  if (!r) return [];
  const pickRow = (row: { models?: string[]; modelInfo?: ModelInfo[] } | undefined): ModelInfo[] => {
    if (row?.modelInfo?.length) return row.modelInfo;
    if (row?.models?.length) return row.models.map((id) => ({ id }));
    return [];
  };
  if (inst.home && !isDefaultHome(inst.driver, inst.home)) {
    const folder = inst.home.replace(/\/+$/, "");
    return pickRow(r.homes.find((x) => x.driver === inst.driver && x.home === folder));
  }
  const h = pickRow(r.homes.find((x) => x.driver === inst.driver && isDefaultHome(inst.driver, x.home)));
  if (h.length) return h;
  return pickRow(r.drivers.find((x) => x.driver === inst.driver));
}

/** Live model ids last reported by `inst`'s computer for this account. */
export function reportModelsFor(inst: ProviderInstance): string[] {
  return reportModelInfoFor(inst).map((m) => m.id);
}

function localModelInfoCached(inst: ProviderInstance): ModelInfo[] {
  if (inst.driver === "codex") return codexLoginModelInfo(inst.home);
  if (inst.driver === "antigravity") return agyModelsCached(undefined, inst.binaryPath).map((id) => ({ id }));
  if (inst.driver === "claude") return claudeModelInfoCached(inst.home);
  if (inst.driver === "opencode") return opencodeModelInfoCached(inst.binaryPath);
  if (inst.driver === "cursor" || inst.driver === "acp") {
    const args = inst.driver === "cursor" ? ["acp", ...(inst.launchArgs ?? [])] : [...(inst.acp?.args ?? []), ...(inst.launchArgs ?? [])];
    return acpModelInfoCached(`${inst.driver}:${inst.binaryPath ?? ""}:${args.join("\0")}`);
  }
  return [];
}

/** Merges discovered ModelInfo[] with any custom model ids saved on the instance, preserving order without duplicates. */
const withCustomModelInfo = (info: ModelInfo[], inst: ProviderInstance): ModelInfo[] => {
  if (!inst.customModels?.length) return info;
  const seen = new Set(info.map((m) => m.id));
  const extra: ModelInfo[] = [];
  for (const id of inst.customModels) {
    if (!seen.has(id)) {
      seen.add(id);
      extra.push({ id });
    }
  }
  return extra.length ? [...info, ...extra] : info;
};

// Antigravity is installed by the server itself (antigravity.ts), so a Server reads its own copy's models too —
// only when the caller may read the server's own install, and never for a user-supplied binaryPath on a Server.
const isLocalInstance = (inst: ProviderInstance, allowServerLocal = true): boolean =>
  (serverKind() === "mac" || (allowServerLocal && serverKind() === "server" && inst.driver === "antigravity" && !inst.binaryPath)) &&
  (!inst.device || isThisMachine(inst.device));

/** Rich model metadata an instance offers (sync): account catalog or local cache, then driver fallback, plus customModels. */
export function modelInfoFor(inst: ProviderInstance, opts: { allowServerLocal?: boolean } = {}): ModelInfo[] {
  const reported = reportModelInfoFor(inst);
  if (inst.driver === "codex" && reported.length) return withCustomModelInfo(reported, inst);
  if (isLocalInstance(inst, opts.allowServerLocal ?? true)) {
    const own = localModelInfoCached(inst);
    if (own.length) return withCustomModelInfo(own, inst);
  }
  if (reported.length) return withCustomModelInfo(reported, inst);
  return withCustomModelInfo((DRIVER_MODELS[inst.driver] ?? []).map((id) => ({ id })), inst);
}

/** The models an instance offers (sync): account catalog or local cache, then driver fallback, plus customModels. */
export function modelsFor(inst: ProviderInstance, opts: { allowServerLocal?: boolean } = {}): string[] {
  return modelInfoFor(inst, opts).map((m) => m.id);
}

/**
 * Rich live models an instance offers (async): for a remote paired Mac, what its report sent; on this Mac's server,
 * probes the CLI/ACP agent directly (5-min cached, zero tokens) so pickers get real names, sub-providers, efforts & modes.
 */
export async function liveModelInfoFor(inst: ProviderInstance, opts: { force?: boolean; allowServerLocal?: boolean } = {}): Promise<ModelInfo[]> {
  const reported = reportModelInfoFor(inst);
  // The Mac keeps the last live catalog for this login. The disk cache may still be older.
  if (inst.driver === "codex" && reported.length) {
    return withCustomModelInfo(reported, inst);
  }
  if (isLocalInstance(inst, opts.allowServerLocal ?? true)) {
    let own: ModelInfo[] = [];
    if (inst.driver === "codex") own = codexLoginModelInfo(inst.home);
    else if (inst.driver === "antigravity") own = (await agyModels(undefined, serverKind() === "mac" ? inst.binaryPath : undefined, opts)).map((id) => ({ id }));
    else if (inst.driver === "claude") own = await claudeLoginModelInfo(inst.home, opts);
    else if (inst.driver === "opencode") own = await opencodeLoginModelInfo({ force: opts.force, bin: inst.binaryPath });
    else if (inst.driver === "cursor" || inst.driver === "acp") own = await acpLoginModelInfo(inst, opts);
    if (own.length) return withCustomModelInfo(own, inst);
  }
  if (reported.length) return withCustomModelInfo(reported, inst);
  return withCustomModelInfo((DRIVER_MODELS[inst.driver] ?? []).map((id) => ({ id })), inst);
}

export async function liveModelsFor(inst: ProviderInstance, opts: { force?: boolean; allowServerLocal?: boolean } = {}): Promise<string[]> {
  return (await liveModelInfoFor(inst, opts)).map((m) => m.id);
}

function parseSelection(raw: unknown, instances: ProviderInstance[], what: string): Selection {
  const s = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const inst = instances.find((i) => i.id === s.instance);
  if (!inst) throw new Error(`${what}: choose an AI provider`);
  // "" = the tool's own default model (a tool with no list of models here)
  if (typeof s.model !== "string" || (s.model !== "" && !MODEL_RE.test(s.model))) throw new Error(`${what}: that model name is not valid`);
  if (!isEffort(s.effort)) throw new Error(`${what}: choose a thinking level`);
  const mode = typeof s.mode === "string" && s.mode.trim() ? s.mode.trim() : undefined;
  if (mode && !MODE_RE.test(mode)) throw new Error(`${what}: that mode name is not valid`);
  return { instance: inst.id, model: s.model, effort: s.effort, ...(mode ? { mode } : {}) };
}

const HOME_RE = /^\/Users\/[^/]+\/[^\0]{1,200}$/;
const ABS_PATH_RE = /^\/[^\0]{1,300}$/;

/**
 * The optional fields of a provider instance, checked, and only the ones the driver's settings page shows (driverFields):
 * a field with no reader is dropped, so an old file still loads. Absent or blank fields are left out.
 */
function parseExtras(i: Record<string, unknown>, driver: Driver, name: string): Partial<ProviderInstance> {
  const out: Partial<ProviderInstance> = {};
  const f = driverFields(driver);
  const binaryPath = f.program && typeof i.binaryPath === "string" ? i.binaryPath.trim() : "";
  if (binaryPath) {
    if (!ABS_PATH_RE.test(binaryPath)) throw new Error(`${name}: the program's path starts with /, like /opt/homebrew/bin/codex`);
    out.binaryPath = binaryPath;
  }
  // launch arguments only for a local ACP command; other kinds drop them (like baseUrl) so an old file still loads
  if (i.launchArgs !== undefined && f.args) {
    const args = i.launchArgs as unknown;
    if (!Array.isArray(args) || args.some((a) => typeof a !== "string" || a.length > 500) || args.length > 32) throw new Error(`${name}: each argument is one line of text, up to 32 lines`);
    out.launchArgs = [...(args as string[])];
  }
  if (f.env && i.envNames !== undefined) {
    const names = i.envNames as unknown;
    if (!Array.isArray(names) || names.some((n) => typeof n !== "string" || !ENV_NAME_RE.test(n)) || names.length > 32) throw new Error(`${name}: variable names are letters, digits and _, at most 32 names`);
    out.envNames = [...(names as string[])];
  }
  if (driver === "acp") {
    const acp = i.acp && typeof i.acp === "object" ? (i.acp as Record<string, unknown>) : null;
    const args = acp?.args ?? [];
    if (!acp || typeof acp.command !== "string" || !acp.command.trim() || acp.command.length > 300 || !Array.isArray(args) || args.some((a) => typeof a !== "string"))
      throw new Error(`${name}: a local command needs the program to start and its arguments as text`);
    out.acp = { command: acp.command.trim(), args: [...(args as string[])] };
  } else if (i.acp !== undefined && i.acp !== null) throw new Error(`${name}: only a local command has a program to start`);
  return out;
}

/**
 * A settings body from the page, checked for `scope`. Throws a sentence the page shows. Every instance's device must
 * exist and belong to the scope (the workspace: an admin's Mac; an account: its own Macs).
 */
export function parseSettings(raw: unknown, scope: Scope = "workspace", opts: { trustedFolder?: boolean } = {}): ProviderSettings {
  if (!validScope(scope)) throw new Error("Not a provider scope");
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as Record<string, unknown>).instances)) {
    throw new Error("Send the providers list");
  }
  const b = raw as Record<string, unknown>;
  const list = b.instances as unknown[];
  const instances: ProviderInstance[] = [];
  for (const x of list) {
    const i = x && typeof x === "object" ? (x as Record<string, unknown>) : {};
    if (typeof i.id !== "string" || !ID_RE.test(i.id) || instances.some((y) => y.id === i.id)) throw new Error("Each AI needs its own id");
    if (!knownDriver(i.driver)) throw new Error(`"${String(i.driver)}" is not an AI tool this app knows`);
    const name = typeof i.name === "string" && i.name.trim() ? i.name.trim().slice(0, 60) : i.id;
    // a plug-in preset (an unknown one is dropped: the provider stays an ordinary one, with no endpoint)
    const preset = typeof i.preset === "string" ? providerPresets().find((p) => p.id === i.preset) : undefined;
    if (preset && preset.driver !== i.driver) throw new Error(`${name} comes from a preset for ${preset.driver}`);
    // a computer that was removed (or never picked) leaves the AI unassigned: it stays listed, runs nowhere, and the
    // page asks for another computer. It does not stop the rest of the settings from saving.
    const picked = typeof i.device === "string" && ID_RE.test(i.device.trim()) ? i.device.trim() : "";
    const device = picked && deviceExists(picked) ? picked : "";
    if (device && !belongsTo(scope, device)) throw new Error(scope === "workspace" ? `${name} runs on a computer that is not an admin's` : `${name} runs on a computer that is not yours`);
    // a folder only for a driver that reads one (driverFields): the others keep their own, and the Mac refuses one
    const given = typeof i.home === "string" && driverFields(i.driver as Driver).home ? i.home.trim() : "";
    const home = isDefaultHome(i.driver as Driver, given) ? "" : given;
    // a folder the server found on its own Mac (setup's Connect) is trusted; one from the page must sit in the user's home
    if (home && !opts.trustedFolder && !HOME_RE.test(home)) throw new Error("The account folder must be a full path inside the Mac user's folder, like /Users/you/.claude-work");
    const model = typeof i.model === "string" && (i.model === "" || MODEL_RE.test(i.model)) ? i.model : undefined;
    const effort = isEffort(i.effort) ? i.effort : undefined;
    const modeRaw = typeof i.mode === "string" ? i.mode.trim() : "";
    if (modeRaw && !MODE_RE.test(modeRaw)) throw new Error(`${name}: that mode name is not valid`);
    const parseModelList = (raw: unknown, max: number, label: string): string[] | undefined => {
      if (raw === undefined) return undefined;
      if (!Array.isArray(raw) || raw.length > max) throw new Error(`${name}: add up to ${max} ${label}`);
      const seen = new Set<string>();
      for (const m of raw) {
        if (typeof m !== "string" || !MODEL_RE.test(m.trim())) throw new Error(`${name}: that model name is not valid`);
        seen.add(m.trim());
      }
      return seen.size ? [...seen] : undefined;
    };
    const customModels = parseModelList(i.customModels, MAX_CUSTOM_MODELS, "custom model names");
    const hiddenModels = parseModelList(i.hiddenModels, MAX_ORDERED_MODELS, "hidden model names");
    const favoriteModels = parseModelList(i.favoriteModels, MAX_FAVORITE_MODELS, "favorite model names");
    const modelOrder = parseModelList(i.modelOrder, MAX_ORDERED_MODELS, "ordered model names");
    instances.push({
      id: i.id,
      driver: i.driver as Driver,
      name,
      enabled: i.enabled !== false,
      ...(home ? { home } : {}),
      device,
      ...(preset ? { preset: preset.id } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(modeRaw ? { mode: modeRaw } : {}),
      ...(customModels ? { customModels } : {}),
      ...(hiddenModels ? { hiddenModels } : {}),
      ...(favoriteModels ? { favoriteModels } : {}),
      ...(modelOrder ? { modelOrder } : {}),
      ...parseExtras(i, i.driver as Driver, name),
    });
  }
  if (instances.some((i) => i.enabled) && !instances.some((i) => i.enabled && runs(i.driver))) throw new Error("Turn on at least one AI that a computer can run");
  if (instances.length === 0) {
    const rawDef = b.default && typeof b.default === "object" ? (b.default as Record<string, unknown>) : {};
    const effort = isEffort(rawDef.effort) ? rawDef.effort : DEFAULT_SETTINGS.default.effort;
    return { instances: [], default: { instance: "", model: "", effort }, jobs: {} };
  }
  const def = parseSelection(b.default, instances, "Default");
  const jobsRaw = b.jobs && typeof b.jobs === "object" ? (b.jobs as Record<string, unknown>) : {};
  const jobs: ProviderSettings["jobs"] = {};
  for (const j of JOBS) if (jobsRaw[j.id]) jobs[j.id] = parseSelection(jobsRaw[j.id], instances, j.label);
  const keyJobs = JOBS.map((j) => j.id).filter((id) => Array.isArray(b.keyJobs) && b.keyJobs.includes(id));
  return {
    instances,
    default: def,
    jobs,
    ...(keyJobs.length ? { keyJobs } : {}),
  };
}

/* ---- routing ---- */

const EFFORT_RANK: Record<Effort, number> = { low: 0, medium: 1, recommended: 2, high: 2, xhigh: 3, max: 4 };

/** Returns the lower-ranked thinking level of `effort` and `max`. */
export function capEffort(effort: Effort, max: Effort): Effort {
  const a = EFFORT_RANK[effort];
  const b = EFFORT_RANK[max];
  if (a === undefined) return max;
  if (b === undefined) return effort;
  return a <= b ? effort : max;
}

/** The instance a job runs on, in one scope: what the caller picked, then the job's, then the default; else the first one that can run. */
export interface Route {
  scope: Scope;
  selection: Selection;
  instance: ProviderInstance;
  device: string;
  source: "own" | "job" | "default" | "fallback";
}

function workspacesForMember(username: string): Workspace[] {
  try {
    const mod = workspaces as typeof workspaces & { workspacesOf?: (u: string) => Workspace[] };
    if (typeof mod.workspacesOf === "function") return mod.workspacesOf(username);
    const w = workspaces.workspaceOf(username);
    return w ? [w] : [];
  } catch {
    return [];
  }
}

function safeWorkspaceById(id: string): Workspace | null {
  try {
    return workspaces.workspaceById(id);
  } catch {
    return null;
  }
}

/**
 * Checks whether workspace spend caps or tool restrictions block `name` from using a workspace-level shared AI provider.
 * Returns a plain refusal reason when blocked, or null when allowed.
 */
export function workspaceSpendRefusal(name: string, job: JobId, workspaceId?: string | null): string | null {
  try {
    const left = workspaces.budgetLeft(name, workspaceId ?? undefined);
    if (left !== null && left <= 0) return "Budget used up this month: ask the admin";
    const team = (workspaceId ? safeWorkspaceById(workspaceId) : null) ?? workspaces.workspaceOf(name);
    if (!team) return null;
    const held = typeof workspaces.reservedSpend === "function" ? workspaces.reservedSpend(team.id) : 0;
    if (team.budgetUsd !== undefined && team.budgetUsd - (workspaces.teamSpentThisMonth(team) + held) <= 0) {
      return "Team budget used up this month: ask the admin";
    }
    if (team.aiTools && !team.aiTools.includes(job)) {
      return `${JOBS.find((j) => j.id === job)?.label ?? job} is disabled for this workspace's AI: ask the admin`;
    }
  } catch {
    // corrupt workspaces.json: refuse nothing here so personal routes stay intact
  }
  return null;
}

/** Workspace ids whose per-workspace provider settings (`ws:<id>`) `name` is authorized to access. */
function authorizedWorkspaceIds(name: string, admin: boolean, workspaceId?: string | null): string[] {
  const out: string[] = [];
  const add = (id: string | null | undefined) => {
    if (id && !out.includes(id)) out.push(id);
  };
  const teams = workspacesForMember(name);
  if (workspaceId) {
    const team = safeWorkspaceById(workspaceId);
    if (team) {
      if (workspaces.memberIn(team, name)) add(workspaceId);
    } else if (admin || workspaces.workspaceRoleOf(name, workspaceId) !== null) {
      add(workspaceId);
    }
  }
  for (const w of teams) add(w.id);
  return out;
}

/**
 * An instance can run for a scope: on, a CLI that runs, and a Mac that exists and belongs to that scope. With `owner`,
 * only a Mac that account paired or the workspace's own Mac (an admin's workspace providers, never another admin's).
 */
const usable = (scope: Scope, i: ProviderInstance, owner?: string): boolean =>
  i.enabled && runs(i.driver) && !!deviceIdOf(i) && belongsTo(scope, deviceIdOf(i)) && (owner === undefined || [owner, "workspace"].includes(deviceOf(deviceIdOf(i))?.owner ?? ""));

/** Whether an instance on a shared pool device may answer `name` (authorized via `canClaimFor`). */
const usableShared = (scope: Scope, i: ProviderInstance, name: string, workspaceId?: string | null): boolean => {
  if (!i.enabled || !runs(i.driver)) return false;
  const devId = deviceIdOf(i);
  if (!devId || !belongsTo(scope, devId, name)) return false;
  const dev = deviceOf(devId);
  if (!dev || !isSharedDevice(dev)) return false;
  return canClaimFor(dev, { actor: name, workspaceId: workspaceId ?? workspaceIdOfScope(scope) });
};

function pickFrom(scope: Scope, s: ProviderSettings, runnable: ProviderInstance[], job: JobId, own?: Selection): Route | null {
  if (!runnable.length) return null;
  const candidates: Array<readonly [Selection | undefined, Route["source"]]> = [
    [own, "own"],
    [s.jobs[job], "job"],
    [job === "library" ? s.jobs.analyzer : undefined, "job"],
    [s.default, "default"],
  ];
  for (const [sel, source] of candidates) {
    const instance = sel && runnable.find((i) => i.id === sel.instance);
    if (sel && instance) return { scope, selection: sel, instance, device: deviceIdOf(instance), source };
  }
  // nothing picked for it: the AI's own model and thinking level (the Default's when it is the Default)
  const instance = runnable.find((i) => !instanceIssue(scope, i, i.model)) ?? runnable[0]!;
  const device = deviceIdOf(instance);
  const models = instance.model === undefined && s.default.instance !== instance.id ? modelsFor(instance) : [];
  return { scope, selection: { instance: instance.id, ...effectiveSelection(s, instance, models) }, instance, device, source: "fallback" };
}

function pick(scope: Scope, s: ProviderSettings, job: JobId, own?: Selection, owner?: string): Route | null {
  return pickFrom(scope, s, s.instances.filter((i) => usable(scope, i, owner)), job, own);
}

function pickSharedWorkspaceRoute(name: string, admin: boolean, job: JobId, own?: Selection, workspaceId?: string | null): Route | null {
  // 1. Per-workspace provider settings (`ws:<workspaceId>`) on shared pool devices
  for (const wsId of authorizedWorkspaceIds(name, admin, workspaceId)) {
    const scope = workspaceScope(wsId);
    const s = savedFor(scope);
    if (!s) continue;
    const runnable = s.instances.filter((i) => usableShared(scope, i, name, wsId));
    const hit = pickFrom(scope, s, runnable, job, own);
    if (hit) return hit;
  }
  // 2. Global "workspace" settings on explicitly shared ("workspace" | "org") compute pool devices
  const ws = providerSettings();
  const sharedRunnable = ws.instances.filter((i) => usableShared("workspace", i, name, workspaceId));
  return pickFrom("workspace", ws, sharedRunnable, job, own);
}

/** Whether a workspace-level shared provider exists for `name` (ignoring spend caps), used to surface budget refusals cleanly. */
export function hasWorkspaceProviderFor(name: string, admin: boolean, job: JobId, workspaceId?: string | null): boolean {
  return !!pickSharedWorkspaceRoute(name, admin, job, undefined, workspaceId);
}

/**
 * Who answers an account's job (aiFor):
 * 1. Explicit `own` selection (if authorized in personal, workspace-pool, or admin workspace settings).
 * 2. Account's own providers on its own Macs.
 * 3. Workspace-level shared providers (per-workspace `ws:<id>` or shared-scope devices in `"workspace"` settings)
 *    for authorized workspace members, respecting per-member and per-workspace spend caps.
 * 4. Admin fallback on `"workspace"` settings (the admin's own Macs or `"workspace"`-owned Macs).
 * Personal Macs (scope "personal", default) are never routed to another account.
 */
export function routeFor(name: string | undefined, admin: boolean, job: JobId, own?: Selection, workspaceId?: string | null): Route | null {
  if (!name) return null;
  if (own) {
    const chosen = routeForInstance(name, admin, job, own, workspaceId);
    if (chosen?.instance.id === own.instance) return chosen;
  }
  const mine = ownSettings(name);
  const r = mine && pick(name, mine, job, own);
  if (r) return r;
  if (!workspaceSpendRefusal(name, job, workspaceId)) {
    const shared = pickSharedWorkspaceRoute(name, admin, job, own, workspaceId);
    if (shared) return shared;
  }
  if (!admin) return null;
  return pick("workspace", providerSettings(), job, own, name);
}

/**
 * The route for one chosen AI (a scheduled task's): the set that holds that instance, the account's own, an authorized
 * workspace shared pool, or (for an admin) the global workspace's. The caller checks the instance it got back: pick()
 * moves on to another AI when the chosen one can't run, and a task must not.
 */
export function routeForInstance(name: string, admin: boolean, job: JobId, sel: Selection, workspaceId?: string | null): Route | null {
  const mine = ownSettings(name);
  if (mine?.instances.some((i) => i.id === sel.instance)) return pick(name, mine, job, sel);
  if (!workspaceSpendRefusal(name, job, workspaceId)) {
    for (const wsId of authorizedWorkspaceIds(name, admin, workspaceId)) {
      const scope = workspaceScope(wsId);
      const s = savedFor(scope);
      if (s?.instances.some((i) => i.id === sel.instance)) {
        return pickFrom(scope, s, s.instances.filter((i) => usableShared(scope, i, name, wsId)), job, sel);
      }
    }
    const ws = providerSettings();
    if (ws.instances.some((i) => i.id === sel.instance && usableShared("workspace", i, name, workspaceId))) {
      return pickFrom("workspace", ws, ws.instances.filter((i) => usableShared("workspace", i, name, workspaceId)), job, sel);
    }
  }
  return admin ? pick("workspace", providerSettings(), job, sel, name) : null;
}

/**
 * The other instances a job may move to when its own hits a usage limit (only an exhausted usage window falls back).
 * For personal devices, they stay on the same Mac owner's logins; for shared pool devices in a workspace scope,
 * they may fall back to other shared pool devices in the same scope.
 */
export function limitFallbacks(
  scope: Scope,
  after: ProviderInstance,
  model: string,
  actor?: string,
  workspaceId?: string | null,
): Array<{ instance: ProviderInstance; model: string; device: string }> {
  const s = scope === "workspace" ? providerSettings() : savedFor(scope);
  if (!s) return [];
  const afterDev = deviceOf(deviceIdOf(after));
  const owner = afterDev?.owner;
  if (!owner) return [];
  const afterShared = isSharedDevice(afterDev);
  const targetWsId = workspaceId ?? workspaceIdOfScope(scope);
  const afterWsIds = new Set(afterDev.workspaceIds ?? []);
  const picked = (id: string) => [s.default, ...Object.values(s.jobs)].find((x) => x?.instance === id)?.model;
  return s.instances
    .filter((i) => {
      if (i.id === after.id) return false;
      const d = deviceOf(deviceIdOf(i));
      if (!d) return false;
      if (!afterShared) {
        if (actor && actor !== owner) return false;
        return usable(scope, i, owner);
      }
      if (!isSharedDevice(d) || !i.enabled || !runs(i.driver)) return false;
      if (!belongsTo(scope, d.id, actor)) return false;
      if (actor) {
        return canClaimFor(d, { actor, workspaceId: targetWsId });
      }
      // Without explicit actor (legacy caller): prevent cross-workspace fallback between differently scoped devices
      if (deviceScopeOf(afterDev) === "workspace" && deviceScopeOf(d) === "workspace") {
        return (d.workspaceIds ?? []).some((id) => afterWsIds.has(id));
      }
      return true;
    })
    .map((i) => {
      const device = deviceIdOf(i);
      return { instance: i, device, model: i.driver === after.driver ? model : (picked(i.id) ?? modelsFor(i)[0] ?? "") };
    })
    .filter((x) => x.model);
}

/** The instance of a scope's settings a check runs on (admins: any scope; others: their own). */
export const instanceIn = (scope: Scope, id: string): ProviderInstance | undefined => (scope === "workspace" ? providerSettings() : savedFor(scope))?.instances.find((i) => i.id === id);

/**
 * The instance fields a job carries to its Mac, each only when set: the plug-in endpoint, the environment names, the
 * launch arguments, and the ACP command (or the program a manual setup gave, for an ACP kind).
 */
export const runFields = (i: ProviderInstance, sel?: Pick<Selection, "mode">) => ({
  ...(i.baseUrl ? { baseUrl: i.baseUrl } : {}),
  ...(i.envNames?.length ? { envNames: i.envNames } : {}),
  ...(i.launchArgs?.length ? { launchArgs: i.launchArgs } : {}),
  ...(i.acp ? { acp: i.acp } : {}),
  ...(i.binaryPath && isAcpDriver(i.driver) ? { binaryPath: i.binaryPath } : {}),
  ...((sel?.mode ?? i.mode) ? { mode: sel?.mode ?? i.mode } : {}),
});

/**
 * The driver catalog (GET /api/providers/drivers): every driver in DRIVERS order, whether it is featured and runs, why
 * not when it doesn't, and what each given Mac's report found of it. A Mac with no report yet is left out.
 */
export function driverCatalog(devices: Array<Device & { online: boolean }>): DriverCatalog {
  const reported = devices.filter((d) => d.report);
  const perDevice = (driver: Driver): DriverDevice[] =>
    reported.map((dev) => {
      const row = dev.report?.drivers.find((r) => r.driver === driver);
      return {
        device: dev.id,
        name: dev.name,
        online: dev.online,
        installed: !!row?.installed,
        ...(row?.signedIn !== undefined ? { signedIn: row.signedIn } : {}),
        ...(row?.version ? { version: row.version } : {}),
      };
    });
  const builtin = DRIVERS.map((d): DriverEntry => {
    const runs = runsOn(d.id);
    return {
      id: d.id,
      label: d.label,
      featured: d.featured,
      runs,
      ...(runs ? {} : { reason: "Not supported by the Mac app" }),
      devices: perDevice(d.id),
    };
  });
  // a plug-in's driver kind: listed, but no Mac runs it yet
  const kinds = driverKinds().map((k): DriverEntry => ({
    id: k.id,
    label: k.label,
    featured: k.featured,
    runs: false,
    reason: "Not supported by the Mac app",
    devices: perDevice(k.id),
  }));
  // a preset's view leaves out its endpoint
  const presets = providerPresets().map((p) => ({ id: p.id, name: p.name, driver: p.driver, badge: p.badge, ...(p.home ? { home: p.home } : {}) }));
  return { drivers: [...builtin, ...kinds], presets };
}
