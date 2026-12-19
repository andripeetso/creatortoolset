import { Hono } from "hono";
import type { JobId, ModelInfo, ProviderCheck, ProviderInstance, ProviderSettings, ProvidersView, Scope, Selection } from "../contracts/providers";
import { JOBS, autoTestDue, effectiveSelection, isDefaultHome, runsOn, samePick, sameProviderLaunch, usesJobKey } from "../contracts/providers";
import type { AuthVars } from "./auth";
import { limitLine } from "../contracts/plans";
import { TEAM_AI_TOOLS } from "../contracts/workspaces";
import { MacClaudeError, requestDeviceReport, streamMacClaude, macUsageLines } from "./lib/mac-claude";
import { deviceOf, forViewer, isOnline, listDevices } from "./lib/devices";
import { currentCheck, instanceIssue, jobChecksFor, limitFallbacks, deviceIdOf, driverCatalog, dropOwnSettings, instanceIn, liveModelInfoFor, liveModelsFor, ownSettings, parseSettings, providerChecks, providerSettings, recordCheck, recordJobCheck, routeFor, runFields, saveSettings } from "./lib/providers";
import { remember } from "./lib/incidents";
import { limitsFor, type LimitRef } from "./lib/limits";
import { hasTeam } from "./lib/env";
import { budgetLeft, spentThisMonth } from "./lib/workspaces";
import { myKeys, teamAiKey } from "./my-keys";
import { findUser, type SessionUser } from "./users";

/**
 * Admin → Your AI and the Settings page (boot.ts mounts it at /api/providers). Contract: contracts/providers.ts.
 *   GET  /api/providers                       → ProvidersView (any account; guests and the demo get 403)
 *   PUT  /api/providers/workspace             body ProviderSettings (admins) → ProviderSettings
 *   PUT  /api/providers/own                   body ProviderSettings | null (null = drop mine) → ProvidersView
 *   POST /api/providers/:scope/:id/check      admins any scope; others their own → ProviderCheck
 */
export const providersApp = new Hono<{ Variables: AuthVars }>();

const DAY = 86_400_000;
/** The usage page's window. */
const USAGE_DAYS = 90;
const signedIn = (u: SessionUser) => u.role !== "visitor";

providersApp.use("*", async (c, next) => {
  if (!signedIn(c.get("user"))) return c.json({ error: "Not for guests" }, 403);
  await next();
});

/** `${scope}:${instance}`; a key without a scope is the workspace's (entries from before scopes). */
const splitKey = (key: string): { scope: Scope; instance?: string } => {
  const at = key.indexOf(":");
  return at < 0 ? { scope: "workspace", instance: key } : { scope: key.slice(0, at), instance: key.slice(at + 1) };
};

/** The Macs an account sees: its own; an admin also the workspace's and the other admins' (what its providers may run on). Disks only for the owner (forViewer). */
const visibleDevices = (u: SessionUser) => listDevices((d) => d.owner === u.username || (u.role === "admin" && (d.owner === "workspace" || findAdmin(d.owner)))).map((d) => forViewer(u.username, d));

/** Settings for the page: a plug-in instance's endpoint (baseUrl) stays on the server and the Mac, never in the page. */
const forPage = (s: ProviderSettings): ProviderSettings => ({ ...s, instances: s.instances.map((i) => ({ ...i, baseUrl: undefined })) });

export async function viewFor(u: SessionUser): Promise<ProvidersView> {
  const admin = u.role === "admin";
  const ws = providerSettings();
  const own = ownSettings(u.username);
  const workspace = admin ? { settings: forPage(ws), editable: true } : null;
  const route = routeFor(u.username, admin, "workshop");
  const using: ProvidersView["using"] = !route ? "none" : route.scope === "workspace" ? "workspace" : "own";

  const seesWorkspace = !!workspace;

  const modelEntries: Array<[string, ProviderInstance]> = [
    ...(own?.instances ?? []).map((i): [string, ProviderInstance] => [`${u.username}:${i.id}`, i]),
    ...(seesWorkspace ? ws.instances.map((i): [string, ProviderInstance] => [`workspace:${i.id}`, i]) : []),
  ];
  const resolvedModels = await Promise.all(
    modelEntries.map(async ([k, i]) => [k, await liveModelInfoFor(i, { allowServerLocal: admin })] as const),
  );
  const models: Record<string, string[]> = Object.fromEntries(resolvedModels.map(([k, info]) => [k, info.map((m) => m.id)]));
  const modelInfo: Record<string, ModelInfo[]> = Object.fromEntries(resolvedModels);

  // only existing instances (never removed ones); disabled instances drop any plan-limit note so the top bar stays quiet
  const fallbacks: Record<string, string[]> = {};
  const checks: Record<string, ProviderCheck> = {};
  const sets: Array<[Scope, ProviderSettings | null]> = [
    [u.username, own],
    ["workspace", seesWorkspace ? ws : null],
  ];
  for (const [scope, set] of sets)
    for (const i of set?.instances ?? []) {
      const k = `${scope}:${i.id}`;
      const c = currentCheck(scope, i);
      const selected = effectiveSelection(set, i, models[k] ?? []);
      if (i.enabled && instanceIssue(scope, i, selected.model)) {
        const eligible = limitFallbacks(scope, i, selected.model, u.username)
          .filter((f) => !instanceIssue(scope, f.instance, f.model)).map((f) => f.instance.name);
        if (eligible.length) fallbacks[k] = eligible;
      }
      if (!c) continue;
      if (!i.enabled && c.note) {
        const { note: _, ...rest } = c;
        checks[k] = rest;
      } else {
        checks[k] = c;
      }
    }

  // admins also see the workspace's usage; everyone sees their own scope's. Each line names the workspace its calls ran in
  const usage: ProvidersView["usage"] = [];
  for (const { key, ...line } of await macUsageLines(Date.now() - USAGE_DAYS * DAY)) {
    if (key) {
      const { scope, instance } = splitKey(key);
      if (scope === u.username || (admin && scope === "workspace")) usage.push({ ...line, scope, instance });
    }
    // what the tally kept with no provider (the API path, a stopped run) belongs to the workspace
    else if (admin) usage.push({ ...line, scope: "workspace" });
  }

  const devices = visibleDevices(u).map((d) => ({ ...d, online: isOnline(d.id) }));

  // plan limits: the identities behind this account's own providers; the workspace's for admins only
  const refs: LimitRef[] = [
    ...(own?.instances ?? []).map((i) => ({ scope: u.username, i })),
    ...(admin ? ws.instances.map((i) => ({ scope: "workspace", i })) : []),
  ]
    .map(({ scope, i }) => ({ key: `${scope}:${i.id}`, driver: i.driver, device: deviceIdOf(i), home: i.home }));
  const limits = limitsFor(refs, isOnline);

  // a member on the team's API budget (ai-complete.ts onBudget): only their own numbers, and whether the team's key is set
  const left = admin ? null : budgetLeft(u.username);
  const teamAi = left === null ? null : { budgetUsd: left + spentThisMonth(u.username), spentUsd: spentThisMonth(u.username), left, ready: hasTeam() && TEAM_AI_TOOLS.some((t) => !!teamAiKey(u.username, t).key) };

  const jobChecks = Object.fromEntries(sets.flatMap(([scope, s]) => s ? [[scope, jobChecksFor(scope, s)]] : []));
  return { workspace, own: own && forPage(own), using, devices, checks, jobChecks, fallbacks, models, modelInfo, usage, limits, teamAi };
}

const findAdmin = (owner: string) => findUser(owner)?.role === "admin";

providersApp.get("/", async (c) => c.json(await viewFor(c.get("user"))));

/** The Add provider wizard's catalog: each driver's featured and runs (with the reason when it can't run), and per Mac what it found. */
providersApp.get("/drivers", (c) => c.json(driverCatalog(visibleDevices(c.get("user")).map((d) => ({ ...d, online: isOnline(d.id) })))));

providersApp.put("/workspace", async (c) => {
  const u = c.get("user");
  if (u.role !== "admin") return c.json({ error: "Admins only" }, 403);
  try {
    const s = parseSettings(await c.req.json().catch(() => null), "workspace");
    await saveSettings(s);
    return c.json(s);
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
});

/** `null` drops the account's own providers (its jobs go back to the workspace's); settings are kept only when checked. */
providersApp.put("/own", async (c) => {
  const u = c.get("user");
  if (u.username === "workspace") return c.json({ error: "This account can't keep providers" }, 400);
  const raw = await c.req.json().catch(() => undefined);
  if (raw === undefined) return c.json({ error: "Send the providers, or null to drop them" }, 400);
  try {
    if (raw === null) await dropOwnSettings(u.username);
    else await saveSettings(parseSettings(raw, u.username), u.username);
    return c.json(await viewFor(u));
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
});

// The picker and Settings can notice a failure together, even in different windows.
const testing = new Map<string, { inst: ProviderInstance; selection: Omit<Selection, "instance">; result: Promise<ProviderCheck> }>();

/**
 * One line through the instance's device, like the status check on the Mac: does it answer, with what model, how fast.
 * Settings keeps the result on the instance. Setup saves a passing check with the new connection.
 */
export async function checkInstance(scope: Scope, inst: ProviderInstance, s: ProviderSettings | null, job?: JobId): Promise<ProviderCheck> {
  const models = inst.model === undefined && s?.default.instance !== inst.id
    ? await liveModelsFor(inst, { allowServerLocal: scope === "workspace" || findAdmin(scope) })
    : [];
  const override = job && s?.jobs[job];
  const selection = override || effectiveSelection(s, inst, models);
  const key = `${scope}:${inst.id}` + (job ? ":" + job : "");
  const running = testing.get(key);
  if (running && sameProviderLaunch(running.inst, inst) && samePick(running.selection, selection)) return running.result;
  const beforeTest = providerChecks()[key];
  const result = probeInstance(scope, inst, selection).then(async (check) => {
    // A job override is a separate selection. Its result must never replace the default model's status.
    if (job && override) {
      await recordJobCheck(scope, inst, job, override, check);
      return check;
    }
    const newer = await recordCheck(key, check, { login: inst, tested: selection, beforeTest });
    return newer ?? check;
  });
  testing.set(key, { inst, selection, result });
  try {
    return await result;
  } finally {
    if (testing.get(key)?.result === result) testing.delete(key);
  }
}

export async function probeInstance(scope: Scope, inst: ProviderInstance, selection: Omit<Selection, "instance">): Promise<ProviderCheck> {
  const device = inst.device ?? "";
  const { model, effort } = selection;
  const started = Date.now();
  // note: the plan's limit is reached (the sentence with its reset time); the AI is signed in and reachable, so the check passes
  try {
    const text = await streamMacClaude("Answer with one word.", "Reply with just: ready", undefined, () => {}, undefined, {
      label: "Provider check",
      skipOutcome: true,
      provider: { instance: inst.id, driver: inst.driver, home: inst.home, model, effort, device, scope, ...runFields(inst, selection) },
    });
    return { ok: true, ms: Date.now() - started, model, text: text.trim().slice(0, 80), at: Date.now() };
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    return e instanceof MacClaudeError && e.kind === "limit"
        ? { ok: true, ms: Date.now() - started, model, note: limitLine(error), resetAt: e.limited?.until ?? undefined, at: Date.now() }
        : { ok: false, ms: Date.now() - started, model, error, at: Date.now() };
  }
}

providersApp.post("/:scope/:id/check", async (c) => {
  const u = c.get("user");
  const scope = c.req.param("scope");
  if (scope !== u.username && u.role !== "admin") return c.json({ error: "Admins only, or your own providers" }, 403);
  const inst = instanceIn(scope, c.req.param("id"));
  if (!inst) return c.json({ error: "Provider not found" }, 404);
  const s = scope === "workspace" ? providerSettings() : ownSettings(scope);
  // Retry only the failure the picker saw. A newer response, a different model, or an
  // old computer report makes a new prompt unnecessary. Explicit Test still runs immediately.
  const retry = c.req.query("retry");
  if (retry !== undefined) {
    const last = providerChecks()[`${scope}:${inst.id}`] ?? inst.lastCheck;
    if (!last || last.ok || last.at !== Number(retry) || s?.default.instance !== inst.id ||
        last.model !== s.default.model || !inst.device || inst.binaryPath || inst.driver === "acp") return c.json(null);
    const report = deviceOf(inst.device)?.report;
    const driver = report?.drivers.find((d) => d.driver === inst.driver);
    const defaultLogin = !inst.preset && (!inst.home || isDefaultHome(inst.driver, inst.home));
    if (!autoTestDue({
      enabled: inst.enabled, runs: runsOn(inst.driver), online: isOnline(inst.device), reportAt: report?.at,
      installed: driver?.installed, signedIn: defaultLogin ? driver?.signedIn : undefined, check: last,
    })) return c.json(null);
  }
  const wanted = c.req.query("job");
  const job = JOBS.find((j) => j.id === wanted)?.id;
  if (wanted !== undefined && (!job || !s || !inst.enabled || s.jobs[job]?.instance !== inst.id ||
      usesJobKey(s, job, scope !== "workspace" && !!myKeys(scope).ANTHROPIC_API_KEY)))
    return c.json({ error: "The job assignment changed. Test again." }, 409);
  const check = await checkInstance(scope, inst, s, job);
  remember({ at: check.at, kind: "provider-test", account: u.username, durationMs: check.ms,
    outcome: check.note ? "limited" : check.ok ? "answered" : "failed" });
  return c.json(check);
});

/** Re-probes a provider's live models (local probe on This Mac, and wakes a remote paired Mac to re-report). */
providersApp.post("/:scope/:id/models/refresh", async (c) => {
  const u = c.get("user");
  const scope = c.req.param("scope");
  if (scope !== u.username && u.role !== "admin") return c.json({ error: "Admins only, or your own providers" }, 403);
  const inst = instanceIn(scope, c.req.param("id"));
  if (!inst) return c.json({ error: "Provider not found" }, 404);
  const device = deviceIdOf(inst);
  const freshReport = !!device && (await requestDeviceReport(device));
  const current = instanceIn(scope, inst.id);
  if (!current || current.driver !== inst.driver || current.device !== inst.device || current.home !== inst.home) {
    return c.json({ error: "The provider changed. Refresh its models again." }, 409);
  }
  const info = await liveModelInfoFor(current, { force: true, allowServerLocal: scope === "workspace" || findAdmin(scope) });
  return c.json({ models: info.map((m) => m.id), modelInfo: info, requestedRemote: freshReport });
});
