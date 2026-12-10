/**
 * Client for AI providers and devices (api/providers.ts, api/devices.ts): what the Settings page shows
 * and saves. The shapes are contracts/providers.ts.
 */
import {
  DRIVER_MODELS,
  type Effort,
  type ProviderCheck,
  type ProviderInstance,
  type ProviderSettings,
  type ProvidersView,
  type Scope,
  type Selection,
} from "@contracts/providers";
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

/**
 * The providers view for every Settings page that shows it (Providers, Usage, Devices, Storage, Scheduled tasks): the
 * saved copy at once, read again when the AIs or the computers change (it carries both). `own`: this window's own saves
 * count too, so the read after a save is never the one that was already on its way before it.
 */
export const useProviders = () => useCachedLoad<ProvidersView>("/api/providers", getProviders, { topic: ["providers", "devices"], own: true });

/** Admins: the workspace's set (answers the admins, background work, and the team while shared). */
export const saveWorkspace = (settings: ProviderSettings) =>
  fetch("/api/providers/workspace", jsonInit(settings, "PUT")).then((r) => json<ProviderSettings>(r));

/** This account's own set; null drops it and uses the workspace's. Answers with the fresh view. */
export const saveOwn = (settings: ProviderSettings | null) =>
  fetch("/api/providers/own", jsonInit(settings, "PUT")).then((r) => json<ProvidersView>(r));

/** One short question through the instance's device. `scope` is "workspace" or the account's username. */
export const checkProvider = (scope: Scope, id: string) =>
  // a test the computer never answers ends here, so "Testing…" is never the resting state
  fetch(`/api/providers/${encodeURIComponent(scope)}/${encodeURIComponent(id)}/check`, { method: "POST", signal: AbortSignal.timeout(90_000) }).then((r) =>
    json<ProviderCheck>(r),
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

/** Groups model ids by their sub-provider prefix when any contain `/`, preserving order. */
export function groupModelsByProvider(models: string[]): Array<{ provider?: string; label?: string; models: string[] }> {
  if (!models.some((m) => splitModelId(m).provider)) return models.length ? [{ models }] : [];
  const groups = new Map<string, { provider?: string; label?: string; models: string[] }>();
  for (const m of models) {
    const { provider } = splitModelId(m);
    const key = provider ?? "";
    let g = groups.get(key);
    if (!g) {
      g = provider ? { provider, label: modelProviderLabel(provider), models: [] } : { models: [] };
      groups.set(key, g);
    }
    g.models.push(m);
  }
  return [...groups.values()];
}

/** "Claude Opus 5.5 · High" */
export const selectionLabel = (s: Selection) => `${modelName(s.model)} · ${effortLabel(s.effort)}`;

/** The message box's short form: "Opus 5.5" at Recommended (default), "Opus 5.5 High" when overridden, or the AI's name with no model of its own. */
export const shortSelectionLabel = (s: Selection, name: string) => {
  const base = s.model ? modelShortName(s.model).replace(/^Claude /, "") : name;
  return s.effort === "recommended" ? base : `${base} ${effortLabel(s.effort)}`;
};

/** A failed test is not repeated by itself for this long (the person can press Test at any time). */
export const RETEST_AFTER_MS = 5 * 60_000;

export { SIGN_IN_ERROR_RE } from "@contracts/providers";

/**
 * Whether Providers tests an AI by itself, once: it is on, runs, its computer is online and has reported the tool as
 * installed (and not signed out), and either nothing is on record, or the last result failed, the computer has reported
 * since and RETEST_AFTER_MS has passed. A tool that is off, not installed, or signed out is never tested: its row says
 * what to do.
 */
export function autoTestDue(o: {
  enabled: boolean;
  runs: boolean;
  online: boolean;
  reportAt?: number;
  installed?: boolean;
  signedIn?: boolean;
  check?: { ok: boolean; at: number };
  now?: number;
}): boolean {
  if (!o.enabled || !o.runs || !o.online || o.reportAt === undefined || o.installed !== true || o.signedIn === false) return false;
  if (!o.check) return true;
  return !o.check.ok && o.reportAt > o.check.at && (o.now ?? Date.now()) - o.check.at >= RETEST_AFTER_MS;
}

/**
 * The model choices a select offers: the tool's list plus the model it is set to, even when the list doesn't have it
 * (never swapped for the list's first model). Empty = nothing to show but the tool's own default.
 */
export const modelChoices = (models: string[], current: string): string[] => [...new Set([...models, current].filter(Boolean))];

/**
 * The model and thinking level an AI really runs with, the one source for its detail page and the Default row. The
 * Default's own pick is the Default's (routing uses it); any other AI runs on its own model and effort, falling back to
 * the tool's first model and the Default's effort (server pick(), api/lib/providers.ts).
 */
export function effectiveSelection(set: ProviderSettings, inst: ProviderInstance, models: string[]): { model: string; effort: Effort } {
  if (set.default.instance === inst.id) return { model: set.default.model, effort: set.default.effort };
  return { model: inst.model ?? models[0] ?? "", effort: inst.effort ?? set.default.effort };
}

/** The device an instance runs on. Missing = none picked: it runs nowhere. */
export const deviceOf = (inst: ProviderInstance) => inst.device ?? "";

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
