import { create } from "zustand";
import type { UpdateId, UpdateResult } from "@contracts/local-ai";
import { JOBS, effectiveSelection, type JobId, type ProviderInstance, type ProviderSettings, type Selection } from "@contracts/providers";
import { useAuth } from "@/lib/auth";
import { aiInstallProgressOnMac, updateAiOnMac } from "@/lib/thisMac";
import { refreshProviderModels } from "@/lib/providers";
import { localUpdate } from "./AiSetup";

export type TestTarget = { instance: ProviderInstance; job?: JobId; pick: Omit<Selection, "instance">; name: string };
export function samePick(a: TestTarget["pick"], b: TestTarget["pick"]) {
  return a.model === b.model && a.effort === b.effort && a.mode === b.mode;
}

/** Test every login, then each different model, effort or mode a job actually uses. */
export function testTargets(set: ProviderSettings, instances: ProviderInstance[], models: (i: ProviderInstance) => string[]) {
  const targets: TestTarget[] = [];
  for (const instance of instances) {
    targets.push({ instance, pick: effectiveSelection(set, instance, models(instance)), name: instance.name });
    for (const { id, label } of JOBS) {
      const pick = set.jobs[id];
      if (!pick || pick.instance !== instance.id || set.keyJobs?.includes(id)) continue;
      if (targets.some((t) => t.instance === instance && samePick(t.pick, pick))) continue;
      targets.push({ instance, job: id, pick, name: `${label} · ${pick.model || instance.name}` });
    }
  }
  return targets;
}

type Step = { id: UpdateId; progress: string; result?: UpdateResult; refreshFailed?: boolean };
type Batch = { user: string; scope: string; steps: Step[]; running: boolean };
export const useUpdates = create<{ batch: Batch | null }>(() => ({ batch: null }));
export const clearUpdates = () => useUpdates.setState({ batch: null });
useAuth.subscribe((next, prev) => {
  if (next.me?.username !== prev.me?.username) clearUpdates();
});

function diagnostic(program: UpdateId, outcome: string, durationMs: number) {
  void fetch("/api/telemetry/provider-update", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ program, outcome, durationMs }), keepalive: true,
  }).catch(() => {});
}

/** The batch belongs to this signed-in page, not the Settings tab. Never restart an installer on a lost reply. */
export async function updatePrograms(args: {
  user: string; scope: string; items: UpdateId[]; native: boolean;
  logins: (id: UpdateId) => string[]; refresh: () => Promise<unknown>;
}) {
  if (useUpdates.getState().batch?.running) return;
  let batch: Batch = { user: args.user, scope: args.scope, running: true, steps: args.items.map((id) => ({ id, progress: "Waiting" })) };
  useUpdates.setState({ batch });
  const current = () => useUpdates.getState().batch === batch && useAuth.getState().me?.username === args.user;
  const set = (id: UpdateId, patch: Partial<Step>) => {
    if (!current()) return;
    batch = { ...batch, steps: batch.steps.map((s) => s.id === id ? { ...s, ...patch } : s) };
    useUpdates.setState({ batch });
  };
  for (const id of args.items) {
    if (!current()) return;
    if (!args.logins(id).length) {
      set(id, { progress: "Skipped", result: { ok: true, skipped: "Provider changed" } });
      continue;
    }
    const start = Date.now();
    set(id, { progress: "Updating…" });
    diagnostic(id, "started", 0);
    let result: UpdateResult;
    let pending = true;
    const timer = window.setInterval(async () => {
      const p = args.native && id === "antigravity" ? await aiInstallProgressOnMac() : null;
      if (!pending) return;
      const progress = p?.total ? `Downloading ${Math.floor(p.done / p.total * 100)}%` : `Updating · ${Math.round((Date.now() - start) / 1000)} s`;
      set(id, { progress });
    }, 1000);
    try {
      result = await (args.native ? updateAiOnMac(id) : localUpdate(id));
    } catch (e) {
      result = { ok: false, category: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "interrupted",
        message: "Lost contact with the updater. Check the version before trying again." };
    } finally {
      pending = false;
      window.clearInterval(timer);
    }
    if (!current()) return;
    diagnostic(id, result.skipped ? "skipped" : result.ok ? "updated" : result.category ?? "updater", Date.now() - start);
    let refreshFailed = false;
    if (result.ok && !result.skipped) {
      set(id, { progress: "Refreshing models…" });
      for (const login of args.logins(id)) {
        if (!current()) return;
        try { await refreshProviderModels(args.scope, login); }
        catch { refreshFailed = true; }
      }
      if (current() && refreshFailed) diagnostic(id, "refresh", Date.now() - start);
    }
    if (!current()) return;
    await args.refresh().catch(() => {});
    set(id, { progress: result.skipped ? "Skipped" : result.ok ? "Up to date" : "Failed", result, refreshFailed });
  }
  if (current()) useUpdates.setState({ batch: { ...batch, running: false } });
}
