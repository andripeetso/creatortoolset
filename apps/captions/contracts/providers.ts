/**
 * AI providers: a provider is one coding-agent CLI on a Mac, signed in as one identity. Anthropic runs through
 * the Claude CLI, so the server's own Claude sign-in serves it. An Anthropic API key is not a provider (see below).
 *
 * A provider instance is one coding-agent CLI (its driver) signed in as one identity (its home folder, e.g.
 * ~/.claude-work, which sends Claude through the signed-in Claude account), run by a paired Mac (the Mac relay).
 * Every job picks an instance, a model and an effort. An Anthropic API key is not a provider: it answers an account
 * with no provider: its own key from Settings → API keys (api/my-keys.ts keyFor).
 */

import type { PlanId } from "./plans";
import { SAFE_SERVER, SAFE_SHARE, SHARE_FS, type Disk } from "./storage";
import type { HelperCheck } from "./devices";

export type BuiltinDriver = "claude" | "codex" | "cursor" | "grok" | "gemini" | "opencode" | "antigravity" | "musecode" | "pi" | "acp";

/** A driver id: a built-in driver, or a driver kind a plug-in adds (DriverKind, below). */
export type Driver = BuiltinDriver | string;

/**
 * A driver kind a plug-in adds (plugin.ts `providers.kinds`). It is listed in the Add provider grid, but it runs no job
 * until the Creator Toolset Mac app can run its CLI, which none does yet.
 */
export interface DriverKind {
  id: string;
  label: string;
  featured: boolean;
}

/**
 * A ready provider a plug-in adds (plugin.ts `providers.presets`): the Add provider grid shows it as a row with its badge,
 * and picking it fills in the driver, folder and name. `baseUrl` is the endpoint the CLI sends to: the server reads it
 * from the preset and never sends it to the page or saves it with the instance.
 */
export interface ProviderPreset {
  id: string;
  name: string;
  driver: Driver;
  badge: string;
  home?: string;
  baseUrl?: string;
}

/** A preset as the page sees it (no endpoint). */
export type PresetView = Omit<ProviderPreset, "baseUrl">;

/**
 * The drivers, in the order the Add provider wizard lists them: `featured` ones up front, the rest under "Show more".
 * `runs`: the driver's CLI can run on a paired Mac at all (the Mac app's own list, APP_DRIVERS, decides what runs today).
 */
export const DRIVERS: ReadonlyArray<{ id: Driver; label: string; runs: boolean; featured: boolean; homeEnv?: string }> = [
  { id: "codex", label: "Codex", runs: true, featured: true, homeEnv: "CODEX_HOME" },
  { id: "claude", label: "Claude", runs: true, featured: true, homeEnv: "CLAUDE_CONFIG_DIR" },
  { id: "cursor", label: "Cursor", runs: true, featured: true },
  { id: "grok", label: "Grok", runs: true, featured: true },
  { id: "opencode", label: "OpenCode", runs: true, featured: true },
  { id: "antigravity", label: "Antigravity", runs: true, featured: true },
  { id: "musecode", label: "Muse Code", runs: true, featured: true },
  { id: "pi", label: "Pi", runs: true, featured: true },
  { id: "gemini", label: "Gemini", runs: true, featured: false, homeEnv: "GEMINI_CLI_HOME" },
  { id: "acp", label: "Local command", runs: true, featured: false },
];

/** The drivers the Creator Toolset Mac app runs (apps/mac ClaudeRequest.swift `runnableDrivers`). */
const APP_DRIVERS: ReadonlyArray<Driver> = ["claude", "gemini", "codex", "grok", "musecode", "cursor", "opencode", "antigravity", "pi", "acp"];

/** The drivers the Mac runs as an Agent Client Protocol agent over stdio (apps/mac ClaudeRun.swift `acpAnswer`). */
export const isAcpDriver = (driver: Driver): boolean => ["cursor", "opencode", "antigravity", "pi", "acp"].includes(driver);

/** Whether a paired Mac can run a driver: the settings offer only these. */
export const runsOn = (driver: Driver): boolean => !!DRIVERS.find((d) => d.id === driver)?.runs && APP_DRIVERS.includes(driver);

/**
 * Launch arguments are kept only for the ACP kinds. The other drivers' CLIs take none from settings, so the page
 * hides the field and the server drops any sent for them.
 */
export const launchArgsAllowed = (driver: Driver): boolean => isAcpDriver(driver);

/**
 * The Advanced fields a driver's settings page shows: each only where the Mac reads it (apps/mac ClaudeRequest.swift).
 * The server keeps only these for the driver (parseSettings), so a row with no reader is never saved.
 */
/** an environment variable name the Mac passes on: letters, digits and _, not starting with a digit */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const MAX_REPORTED_MODELS = 200;
export const MAX_CUSTOM_MODELS = 50;
export const MAX_FAVORITE_MODELS = 50;
// A picker can include both custom entries and favorites missing from the current report.
export const MAX_ORDERED_MODELS = MAX_REPORTED_MODELS + MAX_CUSTOM_MODELS + MAX_FAVORITE_MODELS;

/** a model id (including provider-prefixed slugs like provider/model or provider/model:variant) */
export const MODEL_RE = /^[A-Za-z0-9._/:-]{1,80}$/;
/** an agent/session mode id advertised by an ACP or CLI provider (e.g. "build", "plan") */
export const MODE_RE = /^[A-Za-z0-9._:-]{1,40}$/;
/** Matches a check failure caused by missing sign-in (CLI login prompts or Antigravity "Authentication required"). */
export const SIGN_IN_ERROR_RE = /sign in|signed in|log ?in|login|authenticat/i;

export const driverFields = (driver: Driver): { home: boolean; program: boolean; args: boolean; env: boolean } => ({
  /** the config folder: CLAUDE_CONFIG_DIR, CODEX_HOME, GEMINI_CLI_HOME */
  home: !!DRIVERS.find((d) => d.id === driver)?.homeEnv,
  /** the program's full path, and the arguments: only the ACP kinds start a program from settings */
  program: isAcpDriver(driver),
  args: launchArgsAllowed(driver),
  /** variable names: the Mac passes them to Claude and the ACP kinds only */
  env: driver === "claude" || isAcpDriver(driver),
});

/** A driver's name as people say the tool: "Claude Code", not the short label. */
export const TOOL_NAMES: Partial<Record<Driver, string>> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", grok: "Grok" };

export const EFFORTS = ["recommended", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
export const DEFAULT_EFFORT: Effort = "recommended";

/** One advertised agent/session mode (e.g. OpenCode's Build / Plan or an ACP session mode). */
export interface ModelMode {
  id: string;
  label: string;
}

/** Rich metadata for one model reported by a CLI or ACP agent; optional fields fall back to slug formatting and defaults. */
export interface ModelInfo {
  id: string;
  name?: string;
  subProvider?: string;
  /** Explicit thinking levels this model supports (excluding "recommended"); empty array = no thinking control; absent = unknown */
  efforts?: Effort[];
  /** Session/agent modes advertised alongside this model */
  modes?: ModelMode[];
  /** Deprecated or superseded model, tucked under a collapsible Older section in pickers */
  legacy?: boolean;
}

export interface ProviderInstance {
  /** "claude_work", "codex"… stable: jobs point at it */
  id: string;
  driver: Driver;
  /** "Claude (work)" */
  name: string;
  enabled: boolean;
  /** the identity: the CLI's config folder on the Mac (CLAUDE_CONFIG_DIR / CODEX_HOME); empty = the CLI's default */
  home?: string;
  /** the paired Mac that runs it (a provider belongs to one device); missing = none picked, so it runs nowhere */
  device?: string;
  /** the CLI's executable on the Mac, an absolute path; missing = the driver's usual name on the Mac's PATH */
  binaryPath?: string;
  /** extra arguments for the CLI, one literal argument per item, in launch order (ACP kinds only, see driverFields) */
  launchArgs?: string[];
  /** names of environment variables passed to the CLI; their values stay on the Mac, never here (see driverFields) */
  envNames?: string[];
  /** this provider's model, thinking level, and optional agent/session mode */
  model?: string;
  effort?: Effort;
  mode?: string;
  /** extra model ids added by the person for this provider, shown alongside discovered models in pickers */
  customModels?: string[];
  /** discovered model ids hidden from pickers (still editable in Settings → Providers) */
  hiddenModels?: string[];
  /** starred model ids pinned to Favorites and the top of pickers */
  favoriteModels?: string[];
  /** optional custom display order of model ids within Favorites and Shown */
  modelOrder?: string[];
  /** driver "acp": the command that starts the ACP agent on the Mac (the other ACP kinds start their own default command) */
  acp?: AcpCommand;
  /** the API endpoint the CLI sends its requests to (ANTHROPIC_BASE_URL). Only a plug-in's own instance sets it; the settings page never does, and parseSettings drops it. */
  baseUrl?: string;
  /** the plug-in preset it was added from; its endpoint comes from that preset on the server, never from this file */
  preset?: string;
  /** the last check that ran on it (written by the check, kept across restarts); setup's "Connected" is this passing */
  lastCheck?: Pick<ProviderCheck, "ok" | "at" | "ms" | "model" | "note" | "resetAt" | "answeredAt" | "needsLogin" | "loginVerified">;
}

/** A command the Mac starts to run an ACP agent over stdio, and its arguments. */
export interface AcpCommand {
  command: string;
  args: string[];
}

export type ProviderLaunch = Pick<ProviderInstance, "driver" | "device" | "home" | "binaryPath" | "launchArgs" | "envNames" | "acp" | "baseUrl">;

/** A check belongs to the program and login that answered. Names and picker preferences can change independently. */
export function sameProviderLaunch(a: ProviderLaunch, b: ProviderLaunch): boolean {
  const sameList = (x: string[] = [], y: string[] = []) => x.length === y.length && x.every((v, i) => v === y[i]);
  return a.driver === b.driver && a.device === b.device && a.home === b.home && a.baseUrl === b.baseUrl &&
    a.binaryPath === b.binaryPath && a.acp?.command === b.acp?.command && sameList(a.acp?.args, b.acp?.args) &&
    sameList(a.launchArgs, b.launchArgs) && sameList(a.envNames, b.envNames);
}

export interface Selection {
  instance: string;
  model: string;
  effort: Effort;
  /** optional agent/session mode id (e.g. "build", "plan") when the provider/model offers modes */
  mode?: string;
}

/** The provider detail, Test, and a job without its own pick all use the same model, effort and mode.
 * An explicit empty model means the tool's default. Only an unset model takes the first catalog entry. */
export function effectiveSelection(set: ProviderSettings | null, inst: ProviderInstance, models: string[]): Omit<Selection, "instance"> {
  const selected = set?.default.instance === inst.id ? set.default : inst;
  const mode = selected.mode ?? inst.mode;
  return { model: selected.model ?? models[0] ?? "", effort: selected.effort ?? set?.default.effort ?? DEFAULT_EFFORT, ...(mode ? { mode } : {}) };
}

/**
 * What a job is, for its default and the usage page. Every AI call names one. `recommend`: an engine that does the job
 * better than a provider, with its one-line reason (Settings → AI by job shows it under the job). "library" with no pick
 * of its own takes the Content Analyzer's (api/lib/providers.ts pick), as it did before it had its own row.
 */
export const JOBS: readonly { id: "workshop" | "captions" | "analyzer" | "notes" | "editor" | "library"; label: string; recommend?: { key: "GEMINI_API_KEY"; why: string } }[] = [
  { id: "workshop", label: "Content Workshop" },
  { id: "captions", label: "Caption Studio" },
  { id: "analyzer", label: "Content Analyzer" },
  { id: "notes", label: "Video Notes and guides" },
  { id: "editor", label: "Editor" },
  {
    id: "library",
    label: "Media Library descriptions",
    recommend: { key: "GEMINI_API_KEY", why: "Gemini is recommended: it watches the whole video with its sound, at the lowest cost an hour." },
  },
];
export type JobId = (typeof JOBS)[number]["id"];

export const usesJobKey = (set: ProviderSettings | null | undefined, job: JobId, hasOwnKey: boolean) =>
  hasOwnKey && job !== "workshop" && !!set?.keyJobs?.includes(job);

export const samePick = (a: Omit<Selection, "instance">, b: Omit<Selection, "instance">) =>
  a.model === b.model && a.effort === b.effort && a.mode === b.mode;

/**
 * One set of providers. The workspace's (the admins', $DATA_DIR/ai-providers.json) answers admins and background
 * work, never anyone else; anyone may keep their own ($DATA_DIR/ai-providers/<user>.json), which answers them first.
 */
export interface ProviderSettings {
  instances: ProviderInstance[];
  /** every job without its own pick */
  default: Selection;
  jobs: Partial<Record<JobId, Selection>>;
  /**
   * The jobs the person switched to their own Anthropic key (Settings → Providers → AI by job; Media Library → Models →
   * Descriptions): a key they added never goes ahead of a connected AI by itself (api/ai-complete.ts chosenKey).
   * Absent: none.
   */
  keyJobs?: JobId[];
}

/**
 * A Mac that runs AI jobs. Any account can add its own Mac by signing in to the Creator Toolset Mac app, which pairs it
 * (POST /api/devices, cookie) and then answers its jobs with a device token (Authorization: Bearer ctd_…).
 */
export interface Device {
  id: string;
  /** who it belongs to: the account that paired it */
  owner: string;
  name: string;
  createdAt: number;
  /** its last poll or post (ms); online = within 40 s */
  lastSeen?: number;
  /** the Mac app's version */
  version?: string;
  /** Public Linux worker release, independent of the work package format. */
  workerRelease?: string;
  /** the computer's own id, the same across pairings (the Mac's Keychain, the helper's config): a pairing that names it
   *  keeps this device's id (lib/devices.ts pairDevice) */
  machineId?: string;
  /** what it reported last: CLIs and config folders */
  report?: MacReport;
  /** the editor step kinds it runs (contracts/devices.ts); it is handed only these */
  kinds?: string[];
  /**
   * Speech models (contracts/voice.ts STT_MODELS ids) on a computer that declares TRANSCRIBE_KIND: what its owner asked it
   * to keep (Download), and what it said it has and is downloading (its last claim; `claimed`: it has claimed since).
   */
  /** `ready`: the models a Mac has loaded now, so it can hear a recording someone waits on at once (the mic); absent:
   * not said (another computer, or an older Mac app) */
  stt?: { want: string[]; held: string[]; getting: string[]; claimed?: true; ready?: string[] };
  /** its last test for helping with heavy work (contracts/devices.ts HELPER_CHECK_KIND) */
  check?: HelperCheck;
  /**
   * the Media Library's shot description sheets a Mac keeps for this server, by its last claim (contracts/devices.ts
   * LIBRARY_LOOK_KIND): their size and how many clips; `clear`: Settings → Storage → Empty, told on its next claim
   */
  looks?: { bytes: number; items: number; clear?: true };
  /**
   * its work package worker, by its last work claim (contracts/work.ts, api/work/routes.ts): the package format it reads,
   * the plug-in steps it has, its proxy cache. Kept apart from `kinds`, which the device runner's claim rewrites.
   * `empty`: Settings → Storage → Empty, told on its next claim. `at`: when it last claimed. `libraryOnly`: a worker that
   * takes only Media Library jobs (CT_WORKER_KINDS=library), never an editor step. `tasks`: the computer task kinds it
   * runs (api/work/tasks.ts); absent on an older worker, which is never handed one.
   */
  work?: { v: number; steps: string[]; cache?: { bytes: number; limit?: number; offline?: string[]; versions?: string[]; dir?: string; made?: Record<string, { w: number; h: number } | { skip: true }>; away?: true }; empty?: true; library?: true; libraryKinds?: string[]; pictures?: true; stills?: true; at?: number; libraryOnly?: true; tasks?: string[]; proof?: true;
    /** when a claim last asked for library work (work/routes.ts): only a claim writes it, never a poll */
    libraryAt?: number;
    /** the package version that was too old: the claim was answered `update`, or a library package handed back as newer
     *  than the worker reads. A claim with a higher `v` drops it; until then no library package goes to this computer */
    tooOld?: number;
    /** its library worker has too little free disk (a claim that takes nothing, at `lowDiskAt`); the next claim drops it */
    lowDisk?: true;
    lowDiskAt?: number;
  };
}

/** What the Mac app found on the Mac (the Mac relay `report`, hourly and at start). */
export interface MacReport {
  at: number;
  /** `signedIn` and `plan`: what the CLI itself says (`claude auth status --json`: its subscriptionType and planTier; `codex login status`), never read from its files. `models`: the live model ids the CLI or ACP agent reported for this Mac; `modelInfo`: rich metadata when available. */
  drivers: Array<{ driver: Driver; installed: boolean; version?: string; path?: string; signedIn?: boolean; plan?: string; models?: string[]; modelInfo?: ModelInfo[]; modelsCached?: boolean }>;
  /** config folders found for a driver, e.g. ~/.claude-work, with each login's live models when known */
  homes: Array<{
    driver: Driver;
    home: string;
    /** a Claude folder whose settings.json sets a custom API endpoint (ANTHROPIC_BASE_URL); only the yes or no is sent, never the URL or token */
    customEndpoint?: boolean;
    models?: string[];
    modelInfo?: ModelInfo[];
    /** True for a disk fallback, false for a successful live query. */
    modelsCached?: boolean;
  }>;
  /** the computer itself: what it is and how busy it was when it reported */
  machine?: Machine;
}

/** A computer's hardware and load (its report). */
export interface Machine {
  os?: "mac" | "linux" | "windows";
  host?: string;
  /** the CPU or chip, e.g. "Apple M2 Max" */
  cpu?: string;
  cpus: number;
  /** how busy the CPU is, 0..1 (the last minute's load over the cores) */
  load?: number;
  memGb: number;
  freeGb?: number;
  gpu?: string;
  gpuMemGb?: number;
  gpuFreeGb?: number;
  /** the disks it keeps files on: its system disk, external drives, network shares (with the machine they live on) */
  disks?: Disk[];
  /** true when a reporter explicitly reports zero disks so stale disk records are cleared rather than preserved */
  disksCleared?: boolean;
  /**
   * its Cache folder (Settings → Storage › This computer): where it keeps disposable working files shared by every
   * workspace, the AI Editor worker's work folder among them. "": none (its own defaults on the internal disk); absent:
   * this reporter doesn't know it (the editor worker's report), so the last one is kept.
   */
  cacheFolder?: string;
  /** whether the person picked `cacheFolder` in Settings; false: the automatic default, which moves by itself as disks come
   *  and go (the editor worker follows only a pick). Sent with `cacheFolder`, kept with it. */
  cacheFolderPicked?: boolean;
}

/**
 * Load balancing for the AI Editor's device jobs (Settings → Devices): on, and each computer's weight by device id.
 * A job goes to the free computer with the best weight × cores × idle CPU × free memory share.
 */
export interface Balance {
  on: boolean;
  weights: Record<string, number>;
  /** the Media Library libraries a computer takes work of, by device id; absent: every library */
  libraries?: Record<string, string[]>;
  /** whether a computer may download an original to make its proxy, by device id; absent: no on Linux or Windows, else yes */
  originals?: Record<string, boolean>;
}
export const LOAD_PREFERENCES = [
  { value: 100, label: "Prefer" },
  { value: 50, label: "Normal" },
  { value: 25, label: "Less often" },
  { value: 0, label: "Off" },
] as const;
export const DEFAULT_WEIGHT = 50;

/** A Machine from an untrusted body, or undefined. */
export function parseMachine(v: unknown): Machine | undefined {
  const o = v as Record<string, unknown> | null;
  const num = (x: unknown, max: number) => (typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= max ? x : undefined);
  const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim().slice(0, 80) : undefined);
  const cpus = num(o?.cpus, 4096);
  const memGb = num(o?.memGb, 65536);
  if (!o || typeof o !== "object" || !cpus || !memGb) return undefined;
  const os = o.os === "mac" || o.os === "linux" || o.os === "windows" ? o.os : undefined;
  const m: Machine = { cpus: Math.round(cpus), memGb };
  const extra: Partial<Machine> = { os, host: text(o.host), cpu: text(o.cpu), load: num(o.load, 1), freeGb: num(o.freeGb, memGb),
    gpu: text(o.gpu), gpuMemGb: num(o.gpuMemGb, 65536), gpuFreeGb: num(o.gpuFreeGb, 65536) };
  for (const [k, x] of Object.entries(extra)) if (x !== undefined) (m as unknown as Record<string, unknown>)[k] = x;
  const disks = (Array.isArray(o.disks) ? o.disks : []).slice(0, 24).flatMap((v: unknown): Disk[] => {
    const d = v as Record<string, unknown> | null;
    const path = typeof d?.path === "string" ? d.path.slice(0, 300) : "";
    const name = text(d?.name);
    const freeGb = num(d?.freeGb, 1e7);
    if (!path || !name || freeGb === undefined) return [];
    const out: Disk = { path, name, freeGb };
    const totalGb = num(d?.totalGb, 1e7);
    if (totalGb !== undefined) out.totalGb = totalGb;
    if (d?.network === true) out.network = true;
    const server = text(d?.server);
    if (server) out.server = server;
    const fs = SHARE_FS.find((f) => f === d?.fs);
    if (fs && server && SAFE_SERVER.test(server) && typeof d?.share === "string" && SAFE_SHARE.test(d.share)) Object.assign(out, { fs, share: d.share });
    if (typeof d?.uuid === "string" && /^[0-9A-Fa-f-]{8,64}$/.test(d.uuid)) out.uuid = d.uuid;
    if (out.network && d?.away === true) out.away = true;
    return [out];
  });
  if (disks.length) m.disks = disks;
  if (o.disksCleared === true && !disks.length) m.disksCleared = true;
  const cache = o.cacheFolder;
  if (cache === "" || (typeof cache === "string" && cache.startsWith("/") && cache.length <= 300 && !cache.split("/").includes(".."))) m.cacheFolder = cache;
  // only with the folder it describes: never a flag kept beside another report's folder
  if (m.cacheFolder !== undefined && typeof o.cacheFolderPicked === "boolean") m.cacheFolderPicked = o.cacheFolderPicked;
  return m;
}

/** A failed test is not repeated by itself for this long (the person can press Test at any time). */
export const RETEST_AFTER_MS = 5 * 60_000;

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

/** A provider's check (POST /api/providers/:id/check): a one-line prompt through the Mac. */
export interface ProviderCheck {
  /** A different model on this login may have worked. It does not prove this model can answer. */
  loginVerified?: boolean;
  answeredAt?: number;
  resetAt?: number;
  needsLogin?: boolean;
  ok: boolean;
  ms: number;
  model?: string;
  text?: string;
  error?: string;
  /** on a passing check: what the person should know although it works ("Weekly limit reached, resets Friday 09:00") */
  note?: string;
  at: number;
}

/** A passive check. A saved connection alone says nothing about a computer being able to answer now. */
export function providerIssue(instance: ProviderInstance, computer: (Pick<Device, "report"> & { online: boolean }) | undefined,
  check: ProviderCheck | undefined, model?: string): string | null {
  if (!instance.enabled) return "Provider is turned off";
  if (!computer?.online) return "This computer is offline. Open Creator Toolset on it to reconnect.";
  const driver = computer.report?.drivers.find((r) => r.driver === instance.driver);
  if (driver && !instance.binaryPath && !instance.preset && (!instance.home || isDefaultHome(instance.driver, instance.home))) {
    if (!driver.installed) return "Install the app on this computer.";
    if (driver.signedIn === false) return "Sign in on this computer.";
  }
  if (!check || model && check.model && model !== check.model) return "Check this model in Settings → Providers.";
  if (!check.ok) return check.needsLogin || SIGN_IN_ERROR_RE.test(check.error ?? "") ? "Sign in on this computer." : "The last check failed. Try again.";
  return check.note || null;
}

/** One plan limit window of a signed-in identity: how much of it is used, and when it resets. */
export interface LimitWindow {
  /** "five_hour", "seven_day", "primary"… as the provider names it */
  id: string;
  /** what the window is: "Session", "Weekly", "Weekly · Opus", "Monthly" */
  label: string;
  /** its length class: a session (hours), a week, or a month; "other" when the provider gives no length */
  kind: "session" | "weekly" | "monthly" | "other";
  usedPercent: number;
  /** epoch ms; missing when the provider didn't say */
  resetsAt?: number;
  /** the window's length in ms */
  windowMs?: number;
}

/**
 * A signed-in identity's plan limits (a Claude or Codex config folder), as its Mac read them every five minutes
 * (the Mac app's Limits.swift). Never a token. `instances` = the `${scope}:${id}` provider keys that run on it.
 */
export interface LimitsIdentity {
  driver: Driver;
  /** the folder's name without its dot prefix ("work"; "default" for ~/.claude, ~/.codex) */
  label: string;
  /** ok; no_login = no sign-in in that folder; signed_out = sign in again there; error = could not read it */
  state: "ok" | "no_login" | "signed_out" | "error";
  /** the plan the usage page names, when it is one PLANS has (Codex's plan_type, contracts/plans.ts codexPlan) */
  plan?: PlanId;
  error?: string;
  windows: LimitWindow[];
  /** when the server got the reading (ms) */
  at: number;
  device: string;
  online: boolean;
  instances: string[];
}

/** Fallback models per driver when a Mac's live list has not been read yet (Antigravity and other ACP agents report their own live models). */
export const DRIVER_MODELS: Partial<Record<Driver, string[]>> = {
  claude: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
  // the current GA flash and lite models, and the pro one that is still preview-only
  gemini: ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro-preview"],
  // fallback for Codex: the models a ChatGPT login listed in codex-cli 0.39. On the owner's Mac the server reads the
  // login's own list (api/lib/providers.ts codexLoginModels) and the Mac app reports it in MacReport.
  codex: ["gpt-6-luna", "gpt-5.6-terra", "gpt-5.6-luna"],
};

/** Nothing is added, connected or signed in before a person presses Connect (setup, api/lib/local-ai.ts). */
export const DEFAULT_SETTINGS: ProviderSettings = {
  instances: [],
  default: { instance: "", model: "", effort: DEFAULT_EFFORT },
  jobs: {},
};

/**
 * Adds a provider to a set (replacing one with the same id), and makes it the Default when the set has none. The one
 * way a provider gets written: the Settings page and setup's Connect both build the set here, and the server checks it
 * (parseSettings) before it saves.
 */
export function addInstanceTo(set: ProviderSettings | null, inst: ProviderInstance): ProviderSettings {
  const cur = set ?? structuredClone(DEFAULT_SETTINGS);
  const instances = cur.instances.some((i) => i.id === inst.id) ? cur.instances.map((i) => (i.id === inst.id ? inst : i)) : [...cur.instances, inst];
  const def: Selection = cur.default.instance
    ? cur.default
    : { instance: inst.id, model: inst.model ?? DRIVER_MODELS[inst.driver]?.[0] ?? "", effort: inst.effort ?? DEFAULT_EFFORT };
  return { ...cur, instances, default: def };
}

/**
 * Removes a provider from a set. If it was the Default, the first enabled remaining provider (else the first remaining)
 * takes its place; if none remain, Default is cleared. Any job pick pointing at it goes back to Default.
 */
export function removeInstanceFrom(set: ProviderSettings, id: string): ProviderSettings {
  const instances = set.instances.filter((i) => i.id !== id);
  const jobs: ProviderSettings["jobs"] = {};
  for (const [k, v] of Object.entries(set.jobs)) if (v && v.instance !== id) jobs[k as JobId] = v;
  let def = set.default;
  if (def.instance === id || !instances.some((i) => i.id === def.instance)) {
    const next = instances.find((i) => i.enabled) ?? instances[0];
    def = next
      ? { instance: next.id, model: next.model ?? DRIVER_MODELS[next.driver]?.[0] ?? "", effort: next.effort ?? def.effort }
      : { instance: "", model: "", effort: def.effort };
  }
  return { ...set, instances, default: def, jobs };
}

/** Whose providers a set is: the workspace's, or one account's own. Instance ids are unique within a scope. */
export type Scope = "workspace" | string;

/**
 * GET /api/providers (any account): everything the Settings page shows.
 *   GET /api/providers/drivers     → DriverCatalog (any account; each driver per Mac it can see)
 *   PUT /api/providers/workspace   (admins) body ProviderSettings → ProviderSettings
 *   PUT /api/providers/own         body ProviderSettings | null (null = drop my own, use the workspace's) → ProvidersView
 *   POST /api/providers/:scope/:id/check → ProviderCheck (a one-line prompt on the instance's device; admins any scope, others their own)
 * Devices (cookie):
 *   POST /api/devices body { name, version? } → { device: Device, token: "ctd_…" } (the token is shown once; the Mac app keeps it)
 *   GET /api/devices → Array<Device & { online: boolean; waits?: DeviceWaits }>; PATCH /api/devices/:id { name }; DELETE /api/devices/:id (revoke)
 * A device's jobs (Authorization: Bearer ctd_…):
 *   POST /api/devices/relay/wait | /report | /:id/text | /:id/step | /:id/done | /:id/fail
 *   A device is handed only requests whose provider runs on it (provider.device === its id).
 */
/** A computer's line on Settings → Computers about the library work it holds up: stuck work (red), or that it must be added again. */
export interface DeviceWaits {
  line: string;
  tone: "stuck" | "needs";
}

export type JobCheck = { selection: Selection; check: ProviderCheck };

export function withJobCheck(rows: JobCheck[], selection: Selection, check: ProviderCheck): JobCheck[] {
  return [...rows.filter((r) => r.selection.instance !== selection.instance || !samePick(r.selection, selection)), { selection, check }];
}

/** Apply the same invalidation to an optimistic edit in Settings and to the saved settings. */
export function retainedJobChecks(rows: JobCheck[], previous: ProviderInstance[], settings: ProviderSettings): JobCheck[] {
  return rows.filter(({ selection }) => {
    const next = settings.instances.find((i) => i.id === selection.instance);
    const old = previous.find((i) => i.id === selection.instance);
    return old && next?.enabled && sameProviderLaunch(old, next) && (selection.mode ?? old.mode) === (selection.mode ?? next.mode) &&
      Object.values(settings.jobs).some((s) => s?.instance === next.id && samePick(selection, s));
  });
}

/** The total includes cached input on every call. Older replies have only the total and cost. */
export interface TokenUsage {
  tokens: number;
  costUsd: number;
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
}

export interface ProvidersView {
  /** admins: editable; other accounts: shown (read-only) while an admin shares them with it, else null */
  workspace: { settings: ProviderSettings; editable: boolean } | null;
  /** this account's own providers (null = none yet) */
  own: ProviderSettings | null;
  /** what answers this account's jobs now */
  using: "own" | "workspace" | "none";
  /** this account's devices; admins also the workspace's (admins' Macs) */
  devices: Array<Device & { online: boolean }>;
  /** by `${scope}:${instanceId}` */
  checks: Record<string, ProviderCheck>;
  /** Explicit job tests by scope. These never replace the default model's result. */
  jobChecks?: Record<string, JobCheck[]>;
  /** Other verified providers eligible if this model hits a plan limit, by provider key. */
  fallbacks?: Record<string, string[]>;
  models: Record<string, string[]>;
  /** Rich per-model metadata (display name, sub-provider, supported efforts, modes, legacy flag) by `${scope}:${instanceId}`. */
  modelInfo?: Record<string, ModelInfo[]>;
  /**
   * this account's usage (admins: the workspace's too), 90 days by hour (UTC). `workspace`: the Workshop workspace the
   * calls ran in, by its id; absent for calls made in none and for all recorded before 2026-11-16. `model` and the token
   * types (input not from the cache, cache read, cache write, output) are there on calls recorded since 2026-11-23 whose
   * answer gave them; tokens beyond their sum were not split
   */
  usage: Array<{
    hour: string;
    label: string;
    scope: Scope;
    instance?: string;
    workspace?: string;
    model?: string;
    calls: number;
  } & TokenUsage>;
  /** the plan limits of the identities this account's visible providers run on (never another person's) */
  limits: LimitsIdentity[];
  /**
   * A member on the team's API budget (hosted): the team's AI answers their jobs when they have no AI of their own that
   * can run. Only this account's own numbers. Absent for everyone else.
   */
  teamAi?: { budgetUsd: number; spentUsd: number; left: number; ready: boolean } | null;
}

/** One Mac's word on one driver: what its last report found (`signedIn` absent = the CLI doesn't say). */
export interface DriverDevice {
  device: string;
  name: string;
  online: boolean;
  installed: boolean;
  signedIn?: boolean;
  version?: string;
}

/** One driver in the Add provider wizard: whether it is featured, whether a paired Mac runs it, why not, and per Mac what it found. */
export interface DriverEntry {
  id: Driver;
  label: string;
  featured: boolean;
  runs: boolean;
  /** why it is shown disabled (absent when it runs) */
  reason?: string;
  /** the Macs that have reported (a Mac that never reported is left out, not shown as "not installed") */
  devices: DriverDevice[];
}

/** GET /api/providers/drivers → the driver catalog: the built-in drivers in DRIVERS order, then any plug-in driver kinds; and the plug-in presets. */
export interface DriverCatalog {
  drivers: DriverEntry[];
  presets?: PresetView[];
}

/**
 * The tool's own default folder (~/.claude, ~/.codex) is not an account folder: it is what runs with no folder set.
 * Claude keeps its sign-in in the Keychain under a name that changes once CLAUDE_CONFIG_DIR is set, even to ~/.claude,
 * so an AI saved with ~/.claude as its folder never sees the person's own sign-in (2026-11-23: "test failed" after a
 * sign-in that worked). Such a folder is saved as none.
 */
export const isDefaultHome = (driver: Driver, home: string): boolean =>
  (driver === "claude" || driver === "codex") && new RegExp(`^/(?:Users|home)/[^/]+/\\.${driver}/?$`).test(home);

/** Claude Code's errors advise an Anthropic API key; here the way out is another provider. */
export const differentProviderAdvice = (error: string): string =>
  error.replace(/\bor use an? (?:Anthropic )?API key(?: instead)?/gi, "or use a different provider");
