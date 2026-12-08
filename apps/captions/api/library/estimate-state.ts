import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { env } from "../lib/env";

/**
 * Atomic persisted state for Media Library cost & time estimates and active progress baselines
 * (`$DATA_DIR/library/estimate-state.json`). Keeps learned job-duration / cost samples, per-account
 * transcription rate overrides, and active progress run baselines across server restarts.
 */

export type TranscriptionPricingProvider = "deepgram" | "openai";

export interface LearnedMetric {
  /** Bounded rolling sample window (most recent MAX_LEARNED_SAMPLES observations). */
  samples: number[];
  /** Most recent measured mean from >= MIN_RUNS DB/usage rows, kept as fallback across restarts. */
  mean?: number;
  count?: number;
  updatedAt: number;
}

export interface PersistedSlotRun {
  label: string;
  versions: string[];
}

export interface PersistedRun {
  versions: string[];
  madeRuns?: Record<string, PersistedSlotRun>;
  since?: number;
  ended?: number;
}

export interface PersistedEstimateState {
  version: 1;
  learned: {
    pace: Record<string, LearnedMetric>;
    lookPace?: LearnedMetric;
    cost: Record<string, LearnedMetric>;
  };
  rateOverrides: Record<string, Partial<Record<TranscriptionPricingProvider, number>>>;
  runs: Record<string, PersistedRun>;
}

export const MAX_LEARNED_SAMPLES = 200;

export interface SlotRunState {
  label: string;
  versions: Set<string>;
}

export interface LiveRunState {
  runs: Map<string, Set<string>>;
  madeRuns: Map<string, Map<string, SlotRunState>>;
  runSince: Map<string, number>;
  runEnded: Map<string, number>;
}

const emptyPersisted = (): PersistedEstimateState => ({
  version: 1,
  learned: { pace: {}, cost: {} },
  rateOverrides: {},
  runs: {},
});

const stateFile = (): string => path.join(process.env.DATA_DIR || env.dataDir, "library", "estimate-state.json");

let loadedFile: string | null = null;
let lastSavedJson: string | null = null;
let persisted: PersistedEstimateState = emptyPersisted();

const live: LiveRunState = {
  runs: new Map(),
  madeRuns: new Map(),
  runSince: new Map(),
  runEnded: new Map(),
};

function sanitizeNumbers(arr: unknown): number[] {
  if (!Array.isArray(arr)) return [];
  return arr.filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0).slice(-MAX_LEARNED_SAMPLES);
}

function sanitizeMetric(raw: unknown): LearnedMetric | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const samples = sanitizeNumbers(r.samples);
  const mean = typeof r.mean === "number" && Number.isFinite(r.mean) && r.mean >= 0 ? r.mean : undefined;
  const count = typeof r.count === "number" && Number.isFinite(r.count) && r.count >= 0 ? Math.floor(r.count) : undefined;
  const updatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : 0;
  if (!samples.length && mean === undefined) return null;
  return { samples, ...(mean !== undefined ? { mean } : {}), ...(count !== undefined ? { count } : {}), updatedAt };
}

function hydrateFromDisk(file: string): void {
  persisted = emptyPersisted();
  live.runs.clear();
  live.madeRuns.clear();
  live.runSince.clear();
  live.runEnded.clear();
  lastSavedJson = null;

  try {
    const rawText = readFileSync(file, "utf-8");
    const raw = JSON.parse(rawText) as Partial<PersistedEstimateState>;
    if (!raw || typeof raw !== "object" || raw.version !== 1) return;

    if (raw.learned && typeof raw.learned === "object") {
      if (raw.learned.pace && typeof raw.learned.pace === "object") {
        for (const [k, v] of Object.entries(raw.learned.pace)) {
          const m = sanitizeMetric(v);
          if (m) persisted.learned.pace[k] = m;
        }
      }
      const lp = sanitizeMetric(raw.learned.lookPace);
      if (lp) persisted.learned.lookPace = lp;
      if (raw.learned.cost && typeof raw.learned.cost === "object") {
        for (const [k, v] of Object.entries(raw.learned.cost)) {
          const m = sanitizeMetric(v);
          if (m) persisted.learned.cost[k] = m;
        }
      }
    }

    if (raw.rateOverrides && typeof raw.rateOverrides === "object") {
      for (const [user, rates] of Object.entries(raw.rateOverrides)) {
        if (!rates || typeof rates !== "object") continue;
        const clean: Partial<Record<TranscriptionPricingProvider, number>> = {};
        for (const p of ["deepgram", "openai"] as const) {
          const v = (rates as Record<string, unknown>)[p];
          if (typeof v === "number" && Number.isFinite(v) && v >= 0) clean[p] = v;
        }
        if (Object.keys(clean).length) persisted.rateOverrides[user] = clean;
      }
    }

    if (raw.runs && typeof raw.runs === "object") {
      for (const [libId, run] of Object.entries(raw.runs)) {
        if (!run || typeof run !== "object") continue;
        if (Array.isArray(run.versions) && run.versions.length) {
          live.runs.set(libId, new Set(run.versions.filter((v): v is string => typeof v === "string")));
        }
        if (run.madeRuns && typeof run.madeRuns === "object") {
          const slots = new Map<string, SlotRunState>();
          for (const [slotKey, slot] of Object.entries(run.madeRuns)) {
            if (!slot || typeof slot !== "object" || !Array.isArray(slot.versions)) continue;
            const versions = new Set(slot.versions.filter((v): v is string => typeof v === "string"));
            if (versions.size) slots.set(slotKey, { label: typeof slot.label === "string" && slot.label ? slot.label : "Face Blur", versions });
          }
          if (slots.size) live.madeRuns.set(libId, slots);
        }
        if (typeof run.since === "number" && Number.isFinite(run.since)) live.runSince.set(libId, run.since);
        if (typeof run.ended === "number" && Number.isFinite(run.ended)) live.runEnded.set(libId, run.ended);
      }
    }
    persisted.runs = serializeRuns();
    lastSavedJson = JSON.stringify(persisted);
  } catch {
    // Missing or unreadable state file starts clean.
  }
}

function serializeRuns(): Record<string, PersistedRun> {
  const libIds = new Set<string>([...live.runs.keys(), ...live.madeRuns.keys(), ...live.runSince.keys(), ...live.runEnded.keys()]);
  const out: Record<string, PersistedRun> = {};
  for (const libId of [...libIds].sort()) {
    const versions = [...(live.runs.get(libId) ?? [])].sort();
    const slotMap = live.madeRuns.get(libId);
    const madeRuns: Record<string, PersistedSlotRun> = {};
    if (slotMap) {
      for (const [slotKey, slot] of [...slotMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        if (slot.versions.size) madeRuns[slotKey] = { label: slot.label, versions: [...slot.versions].sort() };
      }
    }
    const since = live.runSince.get(libId);
    const ended = live.runEnded.get(libId);
    if (!versions.length && !Object.keys(madeRuns).length && since === undefined && ended === undefined) continue;
    out[libId] = {
      versions,
      ...(Object.keys(madeRuns).length ? { madeRuns } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(ended !== undefined ? { ended } : {}),
    };
  }
  return out;
}

export function ensureEstimateState(): { persisted: PersistedEstimateState; live: LiveRunState } {
  const file = stateFile();
  if (loadedFile !== file) {
    loadedFile = file;
    hydrateFromDisk(file);
  }
  return { persisted, live };
}

export const ESTIMATE_PERSIST_DEBOUNCE_MS = 250;

let pendingWrite: { file: string; json: string } | null = null;
let inFlightWrite: { file: string; json: string } | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let writeChain: Promise<void> = Promise.resolve();
let writeGeneration = 0;
let exitHooksRegistered = false;

function cancelPendingWrites(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pendingWrite = null;
  inFlightWrite = null;
  writeGeneration++;
}

function writeSyncAtomic(file: string, json: string): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
  try {
    writeFileSync(tmp, json, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw e;
  }
}

function enqueueAsyncWrite(target: { file: string; json: string }): void {
  const gen = writeGeneration;
  inFlightWrite = target;
  writeChain = writeChain.then(async () => {
    try {
      if (gen !== writeGeneration) return;
      if (loadedFile === target.file && target.json === lastSavedJson) return;
      const dir = path.dirname(target.file);
      const tmp = `${target.file}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
      try {
        await mkdir(dir, { recursive: true });
        if (gen !== writeGeneration) return;
        await writeFile(tmp, target.json, { mode: 0o600 });
        if (gen !== writeGeneration) {
          await rm(tmp, { force: true }).catch(() => {});
          return;
        }
        // Synchronous rename right after the generation check keeps rename + lastSavedJson atomic
        // on the JS thread against flushEstimateState(), clearEstimateState(), and A->B->A reverts.
        renameSync(tmp, target.file);
        if (loadedFile === target.file) {
          lastSavedJson = target.json;
        }
      } catch (e) {
        await rm(tmp, { force: true }).catch(() => {});
        console.warn(`[library] estimate state not saved: ${e instanceof Error ? e.message : e}`);
      }
    } finally {
      if (inFlightWrite === target) inFlightWrite = null;
    }
  });
}

function ensureExitHooks(): void {
  if (exitHooksRegistered) return;
  exitHooksRegistered = true;
  process.once("beforeExit", flushEstimateState);
  process.once("exit", flushEstimateState);
}

/** Schedules a coalesced async write of estimate state so bursts of job completions do not stall the event loop. */
export function persistEstimateState(): void {
  const file = stateFile();
  if (loadedFile !== file) {
    loadedFile = file;
    hydrateFromDisk(file);
  }
  persisted.runs = serializeRuns();
  const json = JSON.stringify(persisted);
  if (json === lastSavedJson) {
    if (pendingWrite && pendingWrite.file === file) {
      pendingWrite = null;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    }
    if (inFlightWrite && inFlightWrite.file === file) {
      // Because lastSavedJson is updated synchronously right after renameSync, any in-flight write
      // for `file` has not renamed yet; bumping writeGeneration prevents it from overwriting disk.
      writeGeneration++;
      inFlightWrite = null;
    }
    return;
  }
  if (!pendingWrite && inFlightWrite && inFlightWrite.file === file && inFlightWrite.json === json) {
    return;
  }
  pendingWrite = { file, json };
  ensureExitHooks();
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      const next = pendingWrite;
      pendingWrite = null;
      if (next) enqueueAsyncWrite(next);
    }, ESTIMATE_PERSIST_DEBOUNCE_MS);
    flushTimer.unref?.();
  }
}

/** Synchronously flushes any pending debounced estimate state to disk (used on shutdown and in tests). */
export function flushEstimateState(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const target = pendingWrite ?? inFlightWrite;
  pendingWrite = null;
  inFlightWrite = null;
  if (!target) return;
  writeGeneration++;
  if (loadedFile === target.file && target.json === lastSavedJson) return;
  try {
    writeSyncAtomic(target.file, target.json);
    if (loadedFile === target.file) lastSavedJson = target.json;
  } catch (e) {
    console.warn(`[library] estimate state not flushed: ${e instanceof Error ? e.message : e}`);
  }
}

/** Drops in-memory caches and reloads from disk (simulates a server restart in tests). */
export function reloadEstimateState(): void {
  cancelPendingWrites();
  loadedFile = null;
  ensureEstimateState();
}

/** Clears both in-memory state and the persisted state file on disk (for test cleanup). */
export function clearEstimateState(): void {
  cancelPendingWrites();
  const file = stateFile();
  loadedFile = file;
  persisted = emptyPersisted();
  live.runs.clear();
  live.madeRuns.clear();
  live.runSince.clear();
  live.runEnded.clear();
  lastSavedJson = null;
  try {
    rmSync(file, { force: true });
  } catch {
    // ignore missing file
  }
}

export function learnedAverage(metric: LearnedMetric | undefined, minRuns: number): number | null {
  if (!metric) return null;
  if (metric.samples.length >= minRuns) {
    const sum = metric.samples.reduce((t, v) => t + v, 0);
    return sum / metric.samples.length;
  }
  if (typeof metric.mean === "number" && Number.isFinite(metric.mean) && (metric.count ?? 0) >= minRuns) {
    return metric.mean;
  }
  return null;
}

export function pushLearnedSample(
  metric: LearnedMetric | undefined,
  value: number,
): LearnedMetric {
  const samples = [...(metric?.samples ?? []), value].slice(-MAX_LEARNED_SAMPLES);
  const mean = samples.reduce((t, v) => t + v, 0) / samples.length;
  return {
    samples,
    mean,
    count: samples.length,
    updatedAt: Date.now(),
  };
}
