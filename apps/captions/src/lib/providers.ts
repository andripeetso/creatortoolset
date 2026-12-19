/**
 * Client for AI providers and devices (api/providers.ts, api/devices.ts): what the Settings page shows
 * and saves. The shapes are contracts/providers.ts.
 */
import {
  DRIVER_MODELS,
  effectiveSelection,
  samePick,
  EFFORTS,
  SIGN_IN_ERROR_RE,
  type Effort,
  type JobId,
  type ModelInfo,
  type ProviderCheck,
  type ProviderInstance,
  type ProviderSettings,
  type ProvidersView,
  type Scope,
  type Selection,
} from "@contracts/providers";
import { useEffect } from "react";
import { useCachedLoad } from "./local-cache";

export type UsageRow = ProvidersView["usage"][number];

/** A failed request carries its message, so the page can show it. */
async function json<T>(res: Response): Promise<T> {
  const j = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new Error(j?.error || `Request failed (${res.status})`);
  return j as T;
}

const jsonInit = (body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export const getProviders = () => fetch("/api/providers").then((r) => json<ProvidersView>(r));

export function checkForJob(view: ProvidersView, scope: Scope, set: ProviderSettings, i: ProviderInstance, job?: JobId) {
  const latest = view.checks[`${scope}:${i.id}`];
  const pick = job && set.jobs[job];
  if (!pick || pick.instance !== i.id) return latest;
  const main = effectiveSelection(set, i, modelsOf(view, i));
  if (samePick(pick, main)) return latest;
  const tested = view.jobChecks?.[scope]?.find((r) => r.selection.instance === i.id && samePick(r.selection, pick))?.check;
  // A real call to the job's own model can supersede a test. A different effort on the default cannot.
  return main.model !== pick.model && latest?.model === pick.model && (!tested || latest.at > tested.at) ? latest : tested;
}

export function nextProviderReset(view: ProvidersView, now: number) {
  const times = [...Object.values(view.checks), ...Object.values(view.jobChecks ?? {}).flat().map((r) => r.check)]
    .map((c) => c.resetAt ?? 0).filter((at) => at > now);
  return Math.min(...times);
}

/**
 * The providers view for every Settings page that shows it (Providers, Usage, Devices, Storage, Scheduled tasks): the
 * saved copy at once, read again when the AIs or the computers change (it carries both). `own`: this window's own saves
 * count too, so the read after a save is never the one that was already on its way before it.
 */
export function useProviders(enabled = true) {
  const view = useCachedLoad<ProvidersView>(enabled ? "/api/providers" : null, getProviders, { topic: ["providers", "devices"], own: true });
  useEffect(() => {
    const data = view.data;
    if (!enabled || !data) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const now = Date.now();
      const reset = nextProviderReset(data, now);
      if (!Number.isFinite(reset)) return;
      // Long monthly windows can exceed a single timer. Keep later deadlines even if this read fails.
      timer = setTimeout(() => {
        if (Date.now() >= reset) void view.refresh().catch(() => {});
        schedule();
      }, Math.min(reset - now + 250, 2_147_483_647));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [enabled, view.data, view.refresh]);
  return view;
}

/** Admins: the workspace's set (answers the admins, background work, and the team while shared). */
export const saveWorkspace = (settings: ProviderSettings) =>
  fetch("/api/providers/workspace", jsonInit(settings, "PUT")).then((r) => json<ProviderSettings>(r));

/** This account's own set; null drops it and uses the workspace's. Answers with the fresh view. */
export const saveOwn = (settings: ProviderSettings | null) =>
  fetch("/api/providers/own", jsonInit(settings, "PUT")).then((r) => json<ProvidersView>(r));

/** One short question through the instance's computer. A retry can be skipped if it already recovered. */
const providerTest = (scope: Scope, id: string, query = "") =>
  fetch(`/api/providers/${encodeURIComponent(scope)}/${encodeURIComponent(id)}/check${query}`, { method: "POST", signal: AbortSignal.timeout(90_000) });
export const checkProvider = (scope: Scope, id: string, job?: JobId) => providerTest(scope, id, job ? `?job=${job}` : "").then(json<ProviderCheck>);
export const retryFailedProvider = (scope: Scope, id: string, at: number) =>
  providerTest(scope, id, `?retry=${at}`).then(json<ProviderCheck | null>);

/** Re-probes a provider's live model catalog (and wakes a paired Mac to report fresh models). */
export const refreshProviderModels = (scope: Scope, id: string) =>
  fetch(`/api/providers/${encodeURIComponent(scope)}/${encodeURIComponent(id)}/models/refresh`, { method: "POST", signal: AbortSignal.timeout(30_000) }).then((r) =>
    json<{ models: string[]; modelInfo: ModelInfo[]; requestedRemote: boolean }>(r),
  );

export const renameDevice = (id: string, name: string) =>
  fetch(`/api/devices/${encodeURIComponent(id)}`, jsonInit({ name }, "PATCH")).then((r) => json<unknown>(r));

export const removeDevice = (id: string) =>
  fetch(`/api/devices/${encodeURIComponent(id)}`, { method: "DELETE" }).then((r) => json<unknown>(r));

export const effortLabel = (e: Effort) => ({ recommended: "Recommended", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" })[e];

const PROVIDER_LABELS: Record<string, string> = {
  opencode: "OpenCode",
  "opencode-go": "OpenCode Go",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  google: "Google",
  "google-ai-plan": "Google AI Plan",
  xai: "xAI",
  deepseek: "DeepSeek",
  ollama: "Ollama",
};

const WORD_LABELS: Record<string, string> = {
  gpt: "GPT",
  glm: "GLM",
  ai: "AI",
  api: "API",
  deepseek: "DeepSeek",
  opencode: "OpenCode",
  openai: "OpenAI",
  openrouter: "OpenRouter",
};

function formatSlug(slug: string): string {
  const parts: string[] = [];
  for (const w of slug.split("-")) {
    if (!w) continue;
    const last = parts[parts.length - 1];
    if (/^\d+$/.test(w) && last && /^\d/.test(last)) parts[parts.length - 1] = `${last}.${w}`;
    else parts.push(/^\d/.test(w) ? w : (WORD_LABELS[w.toLowerCase()] ?? w.charAt(0).toUpperCase() + w.slice(1)));
  }
  return parts.join(" ");
}

/** Splits a provider-prefixed model id (`google-ai-plan/gemini-4-neon`) into `{ provider, model }`. */
export function splitModelId(id: string): { provider?: string; model: string } {
  const slash = id.indexOf("/");
  if (slash <= 0 || slash === id.length - 1) return { model: id };
  return { provider: id.slice(0, slash), model: id.slice(slash + 1) };
}

/** Human-readable name for a sub-provider prefix (`google-ai-plan` → "Google AI Plan"). */
export const modelProviderLabel = (provider: string): string => PROVIDER_LABELS[provider.toLowerCase()] ?? formatSlug(provider);

/** Model display name without its sub-provider prefix ("google-ai-plan/gemini-4-neon" → "Gemini 4 Neon"). */
export function modelShortName(id: string): string {
  const { model } = splitModelId(id);
  return model.split("/").map(formatSlug).join(" / ");
}

/** "claude-opus-5-5" → "Claude Opus 5.5"; "google-ai-plan/gemini-4-neon" → "Gemini 4 Neon · Google AI Plan". */
export function modelName(id: string): string {
  const { provider } = splitModelId(id);
  const short = modelShortName(id);
  return provider ? `${short} · ${modelProviderLabel(provider)}` : short;
}

/** Display name for one model: real reported name when known, else formatted slug without sub-provider prefix. */
export const modelDisplayName = (id: string, info?: ModelInfo): string => info?.name?.trim() || modelShortName(id);

/** Sub-provider label for one model: real reported sub-provider when known, else formatted prefix before `/`. */
export function modelSubProvider(id: string, info?: ModelInfo): string | undefined {
  if (info?.subProvider?.trim()) return info.subProvider.trim();
  const { provider } = splitModelId(id);
  return provider ? modelProviderLabel(provider) : undefined;
}

/** Thinking levels a model offers: `[]` when the model has no thinking control, `["recommended", ...efforts]` when known, else all EFFORTS. */
export function supportedEffortsFor(info?: ModelInfo): Effort[] {
  if (!info || info.efforts === undefined) return [...EFFORTS];
  if (info.efforts.length === 0) return [];
  return ["recommended", ...info.efforts.filter((e) => e !== "recommended")];
}

/** Groups model ids by their sub-provider (real metadata when available, else prefix before `/`), preserving order. */
export function groupModelsByProvider(
  models: string[],
  infoById?: ReadonlyMap<string, ModelInfo>,
): Array<{ provider?: string; label?: string; models: string[] }> {
  const providerKeyOf = (m: string): { key: string; label?: string } => {
    const reported = infoById?.get(m)?.subProvider?.trim();
    const prefix = splitModelId(m).provider;
    if (reported) return { key: prefix ?? reported.toLowerCase(), label: reported };
    if (prefix) return { key: prefix, label: modelProviderLabel(prefix) };
    return { key: "" };
  };
  if (!models.some((m) => providerKeyOf(m).key !== "")) return models.length ? [{ models }] : [];
  const groups = new Map<string, { provider?: string; label?: string; models: string[] }>();
  for (const m of models) {
    const { key, label } = providerKeyOf(m);
    let g = groups.get(key);
    if (!g) {
      g = key ? { provider: key, label, models: [] } : { models: [] };
      groups.set(key, g);
    }
    g.models.push(m);
  }
  return [...groups.values()];
}

/** Sorts models into Favorites, Shown, then Hidden, honoring `modelOrder` within each group. */
export function orderModelsForInstance(
  models: string[],
  inst: Pick<ProviderInstance, "favoriteModels" | "hiddenModels" | "modelOrder" | "customModels">,
): string[] {
  const fav = new Set(inst.favoriteModels ?? []);
  const custom = new Set(inst.customModels ?? []);
  const hidden = new Set((inst.hiddenModels ?? []).filter((m) => !custom.has(m)));
  const rank = new Map((inst.modelOrder ?? []).map((id, idx) => [id, idx]));
  const baseIdx = new Map(models.map((id, idx) => [id, idx]));
  const groupRank = (id: string) => (fav.has(id) ? 0 : hidden.has(id) ? 2 : 1);
  return [...models].sort((a, b) => {
    const g = groupRank(a) - groupRank(b);
    if (g !== 0) return g;
    const ra = rank.get(a);
    const rb = rank.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return (baseIdx.get(a) ?? 0) - (baseIdx.get(b) ?? 0);
  });
}

/** Models an instance shows in pickers: omits `hiddenModels` (except custom models and `keep`) and applies favorites + custom ordering. */
export function visibleModelsForPicker(
  models: string[],
  inst: Pick<ProviderInstance, "favoriteModels" | "hiddenModels" | "modelOrder" | "customModels">,
  keep: string[] = [],
): string[] {
  const custom = new Set(inst.customModels ?? []);
  const kept = new Set(keep.filter(Boolean));
  const hidden = new Set(inst.hiddenModels ?? []);
  const filtered = models.filter((m) => !hidden.has(m) || custom.has(m) || kept.has(m));
  return orderModelsForInstance(filtered, inst);
}

/** "Claude Opus 5.5 · High" */
export const selectionLabel = (s: Selection) => `${modelName(s.model)} · ${effortLabel(s.effort)}`;

/** The bar shows the model alone, or the provider's name when no model is selected. */
export const shortModelLabel = (model: string, name: string, info?: ModelInfo) =>
  model ? modelDisplayName(model, info).replace(/^Claude /, "") : name;

/** The message box also shows the thinking level when overridden. */
export const shortSelectionLabel = (s: Selection, name: string, info?: ModelInfo) => {
  const base = shortModelLabel(s.model, name, info);
  return s.effort === "recommended" ? base : `${base} ${effortLabel(s.effort)}`;
};

export { autoTestDue, RETEST_AFTER_MS } from "@contracts/providers";
export { SIGN_IN_ERROR_RE };

/** Real calls also set the dot. Only a timed probe is known to have been a test. */
export function failedCheckReason(check: ProviderCheck) {
  if (/did not pick up|is offline|stopped answering/i.test(check.error ?? "")) return "Computer offline";
  if (check.needsLogin || SIGN_IN_ERROR_RE.test(check.error ?? "")) return "Needs sign-in";
  return check.ms ? "Test failed" : "Request failed";
}

/**
 * The model choices a select offers: the tool's list plus the model it is set to, even when the list doesn't have it
 * (never swapped for the list's first model). Empty = nothing to show but the tool's own default.
 */
export const modelChoices = (models: string[], current: string): string[] => [...new Set([...models, current].filter(Boolean))];

export { effectiveSelection } from "@contracts/providers";

/** The device an instance runs on. Missing = none picked: it runs nowhere. */
export const deviceOf = (inst: ProviderInstance) => inst.device ?? "";

/** Rich model metadata for an instance: the view's live `modelInfo` (keyed by `${scope}:${id}`), else `modelsOf`, plus customModels. */
export function modelInfoOf(view: ProvidersView, inst: ProviderInstance): ModelInfo[] {
  const suffix = `:${inst.id}`;
  const map = view.modelInfo ?? {};
  const ws = map[`workspace${suffix}`];
  const ownKey = Object.keys(map).find((k) => k !== `workspace${suffix}` && k.endsWith(suffix));
  const own = ownKey ? map[ownKey] : undefined;
  let base: ModelInfo[] | undefined;
  if (view.workspace?.settings.instances.includes(inst) && ws) base = ws;
  else if (view.own?.instances.includes(inst) && own) base = own;
  else base = view.using === "own" ? (own ?? ws) : (ws ?? own);
  if (!base) base = modelsOf(view, inst).map((id) => ({ id }));
  if (!inst.customModels?.length) return base;
  const seen = new Set(base.map((m) => m.id));
  const extra = inst.customModels.filter((id) => !seen.has(id)).map((id): ModelInfo => ({ id }));
  return extra.length ? [...base, ...extra] : base;
}

/** Models offered for an instance: the view's live list (keyed by `${scope}:${id}`), else the driver's fallback, plus customModels. */
export function modelsOf(view: ProvidersView, inst: ProviderInstance): string[] {
  const suffix = `:${inst.id}`;
  const ws = view.models[`workspace${suffix}`];
  const ownKey = Object.keys(view.models).find((k) => k !== `workspace${suffix}` && k.endsWith(suffix));
  const own = ownKey ? view.models[ownKey] : undefined;
  let base: string[];
  if (view.workspace?.settings.instances.includes(inst) && ws) base = ws;
  else if (view.own?.instances.includes(inst) && own) base = own;
  else base = (view.using === "own" ? (own ?? ws) : (ws ?? own)) ?? DRIVER_MODELS[inst.driver] ?? [];
  return inst.customModels?.length ? [...new Set([...base, ...inst.customModels])] : base;
}

/** The set that answers this account's jobs right now (what `using` says), or null when none does. */
export function activeSet(view: ProvidersView): { settings: ProviderSettings; scope: Scope } | null {
  if (view.using === "own" && view.own) return { settings: view.own, scope: "own" };
  if (view.using === "workspace" && view.workspace) return { settings: view.workspace.settings, scope: "workspace" };
  return null;
}

/** This Mac's device id on this server: set by the Mac app on its own page once the Mac is paired (html data-mac-device). */
export const thisMacDevice = (): string | undefined =>
  typeof document === "undefined" ? undefined : document.documentElement.dataset.macDevice || undefined;

// Note: a file made on a Linux helper (/home/…) is never on this Mac, so it keeps Download; when localDeviceId is
// present we match it against thisMacDevice() directly instead of guessing by path prefix alone.
const MAC_PATH = /^\/(Users|Volumes)\//;
export function isLocalOnThisMac(v: { local?: string; localDeviceId?: string } | undefined): boolean {
  if (!v?.local) return false;
  if (v.localDeviceId) {
    const here = thisMacDevice();
    return !!here && v.localDeviceId === here;
  }
  return MAC_PATH.test(v.local);
}

/** The name of an instance in a scope, for usage rows. */
export function instanceName(view: ProvidersView, scope: Scope, id: string): string {
  const set = scope === "workspace" ? view.workspace?.settings : view.own;
  return set?.instances.find((i) => i.id === id)?.name ?? (id || "No AI provider");
}

export interface UsageTotals {
  calls: number;
  tokens: number;
  costUsd: number;
}

/** Usage summed per key from `since` (a ms timestamp) on. The rows are hourly, UTC keys ("2026-11-04T09"). */
export function usageBy(rows: UsageRow[], keyOf: (r: UsageRow) => string, since: number): Map<string, UsageTotals> {
  const out = new Map<string, UsageTotals>();
  for (const r of rows) {
    if (Date.parse(`${r.hour}:00:00Z`) < since) continue;
    const k = keyOf(r);
    const t = out.get(k) ?? { calls: 0, tokens: 0, costUsd: 0 };
    t.calls += r.calls;
    t.tokens += r.tokens;
    t.costUsd += r.costUsd;
    out.set(k, t);
  }
  return out;
}

/** The periods the Usage page offers, in days back from now. */
export const USAGE_PERIODS = [
  { id: 1, label: "24 hours" },
  { id: 7, label: "7 days" },
  { id: 30, label: "30 days" },
  { id: 90, label: "90 days" },
] as const;

/** A window's start: a ms timestamp `days` back (the page's own clock). */
export const usageSince = (days: number, now = Date.now()) => now - days * 864e5;
