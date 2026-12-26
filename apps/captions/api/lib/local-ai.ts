import { execFile, spawn, type ChildProcess } from "node:child_process";
import { env } from "./env";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { type CliId, type ConnectResult, type LocalAiRow, type LocalAiView, type McpResult, type SignInResult, type UpdateResult, type UpdateSource, type UpdateId } from "../../contracts/local-ai";
import { codexPlan, noPlanLine, planFromCli, type PlanId } from "../../contracts/plans";
import { addInstanceTo, DRIVERS, effectiveSelection, EFFORTS, isDefaultHome, MAX_REPORTED_MODELS, MODE_RE, MODEL_RE, type Driver, type Effort, type ModelInfo, type ModelMode, type ProviderInstance } from "../../contracts/providers";
import { probeInstance } from "../providers";
import { connectedForSetup, instanceIssue, liveModelsFor, ownSettings, parseSettings, saveConnection } from "./providers";
import { AGY_VERSION, agyInstalled, agySignedIn, installAgy, signInAgy } from "./antigravity";
import { deviceOf, isOnline, listDevices } from "./devices";
import { reportedPlan } from "./limits";
import { dropAiKey, findUser, newAiKey, type UserRecord } from "../users";

/**
 * Setup's "Connect your AI" (Settings → Providers shares it): finds the AI command-line tools on this Mac, connects one
 * as this account's AI after a real check, and adds Creator Toolset to the ones the person chose. Runs only on the
 * owner's Mac (CT_LOCAL=1, the routes check it), and nothing here runs before a button is pressed.
 *
 * Binaries: a login shell's `command -v` first (nvm is set up in .zshrc, so -i), then fixed fallbacks. Every spawn puts
 * the binary's own folder first on PATH, since Claude Code is a Node script. Install and sign-in run the vendors' own
 * commands as child processes here (no Terminal window): see installCli and signIn.
 */

export const CLI_IDS: CliId[] = ["claude", "codex", "gemini"];
const NAMES: Record<CliId, string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini" };
const isCli = (id: string): id is CliId => (CLI_IDS as string[]).includes(id);
/**
 * The name of this app's entry in the AI tools (claude mcp, codex). A copy of the Mac app beside the released one keeps
 * its data in "Creator Toolset (<name>)" (CT_APP_FOLDER): its entry is "creator-toolset-<name>", so trying the copy never
 * overwrites the entry the released app wrote.
 */
export const mcpName = (appFolder = process.env.CT_APP_FOLDER ?? ""): string => {
  const copy = appFolder.match(/\(([a-z0-9-]+)\)\/?$/i)?.[1];
  return copy ? `creator-toolset-${copy.toLowerCase()}` : "creator-toolset";
};
export const MCP_NAME = mcpName();
const MISSING = "Couldn't find it on this Mac anymore. Check it's still installed.";
const AGY_MISSING = "Antigravity isn't installed on this computer yet.";
/** The other AIs this app installs and signs in itself: Grok, Meta and Cursor by their vendors' routes, Antigravity by its own (antigravity.ts). */
export const setsUp = (id: Driver): boolean => !!VENDOR_AIS[id] || id === "antigravity";
export const MAC_ONLY = "Open the Creator Toolset Mac app to connect your AI.";
const PROBE_TTL = 10_000;

/* ---- running the tools ---- */

export interface Out {
  stdout: string;
  stderr: string;
  /** 0 on success; a number for a failed exit; "ENOENT" when the file is not there */
  code: number | string | null;
}
export type Runner = (file: string, args: string[], opt: { env?: NodeJS.ProcessEnv; timeout: number }) => Promise<Out>;

const execP = promisify(execFile);
const realRun: Runner = async (file, args, opt) => {
  try {
    // SIGKILL at the timeout: an interactive shell ignores the default signal and would stay for good
    const r = await execP(file, args, { env: opt.env, timeout: opt.timeout, killSignal: "SIGKILL", maxBuffer: 4 << 20 });
    return { stdout: String(r.stdout), stderr: String(r.stderr), code: 0 };
  } catch (e) {
    const x = e as { stdout?: unknown; stderr?: unknown; code?: number | string; message?: string; killed?: boolean; signal?: string };
    // a command that was stopped says nothing itself: say that it ran out of time, so Details is never empty
    const stopped = x.killed || x.signal ? `stopped after ${Math.round(opt.timeout / 1000)} s without finishing` : "";
    return { stdout: String(x.stdout ?? ""), stderr: String(x.stderr || stopped || x.message || ""), code: x.code ?? null };
  }
};
let run: Runner = realRun;

const bins = new Map<CliId, string>();
let codexUrl: { bin: string; changed: number; value: boolean } | undefined;
const probes = new Map<CliId, { at: number; p: Probe }>();
/** A look at one program that is still running: looks that overlap share it, so a poll never stacks processes. */
const probing = new Map<CliId, Promise<Probe>>();
/** What the login shell answered for a `command -v …` line, and when it was asked (fromShell). */
const shellSaid = new Map<string, { at: number; out: Promise<string> }>();
/** A program's `--version` answer, kept while the file is unchanged (versionOut). */
const versions = new Map<string, { changed: number; out: Out }>();

/** Tests: a fake runner (and which fallback paths hold a copy: none unless said), and a clean cache. */
export function setRunnerForTests(r?: Runner, onDisk?: (p: string) => boolean): void {
  run = r ?? realRun;
  copyAt = r ? (onDisk ?? (() => false)) : isExecutable;
  bins.clear();
  probes.clear();
  probing.clear();
  shellSaid.clear();
  versions.clear();
  codexUrl = undefined;
  loggedIn.clear();
  claudeModelCache.clear();
}

const isExecutable = (p: string): boolean => {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

let copyAt: (p: string) => boolean = isExecutable;

/** The first candidate that exists and can run. Pure except for the check passed in. */
export function firstExecutable(candidates: string[], ok: (p: string) => boolean = isExecutable): string | null {
  return candidates.find(ok) ?? null;
}

/** The nvm Node versions' folders, newest first (their bin folders hold the CLIs nvm installed). */
export function nvmVersionDirs(home: string): string[] {
  const root = path.join(home, ".nvm", "versions", "node");
  try {
    return readdirSync(root)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((v) => path.join(root, v));
  } catch {
    return [];
  }
}

/** Where a CLI is installed when the login shell can't say: the usual places, in order. The server may have started with a short PATH (the Mac app's), so the common global install folders are listed too. */
export function fallbackCandidates(id: string, home: string, nvmDirs: string[]): string[] {
  return [
    `/opt/homebrew/bin/${id}`,
    `/usr/local/bin/${id}`,
    path.join(home, ".local", "bin", id),
    path.join(home, ".npm-global", "bin", id),
    path.join(home, ".volta", "bin", id),
    path.join(home, ".bun", "bin", id),
    ...nvmDirs.map((d) => path.join(d, "bin", id)),
    `/usr/bin/${id}`,
    // the Codex the ChatGPT app carries: OpenAI's own program with the same sign-in, so that person needs no download
    ...(id === "codex" ? ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"] : []),
    // the Gemini CLI Connect installed: beside the app's own Node.js, which it runs on (installGemini)
    ...(id === "gemini" ? [geminiBin()] : []),
    // Grok's and OpenCode's own installers put them in a folder of their own (the Mac app looks there too)
    ...(id === "grok" || id === "opencode" ? [path.join(home, `.${id}`, "bin", id)] : []),
  ];
}

/** Forgets what was found about one CLI, so the next look reads the machine again (Check again after an install). */
export function forgetCli(id: CliId): void {
  bins.delete(id);
  probes.delete(id);
}

/** Where the managed Node.js is kept (installNode), and its bin folder. */
// CT_APP_FOLDER: the Mac app's own Application Support folder (Server.swift); the default is the released app's.
const nodeRoot = (): string =>
  path.join(process.env.CT_APP_FOLDER || path.join(os.homedir(), "Library", "Application Support", "Creator Toolset"), "node");
/** Where Connect installs Gemini CLI: in the managed Node's own bin folder, so the Node script finds its node beside it. */
const geminiBin = (): string => path.join(nodeRoot(), "bin", "gemini");
/** PATH for a spawn: the binary's own folder, the managed Node's (once this server installed it), then the rest. */
export const toolPath = (bin: string): string =>
  [path.dirname(bin), ...(existsSync(path.join(nodeRoot(), "bin")) ? [path.join(nodeRoot(), "bin")] : []), process.env.PATH ?? ""].join(":");

/** The version numbers in a `--version` line ("codex-cli 0.39.0" → [0, 39, 0]); [] when it names none. */
export const versionNumbers = (text: string): number[] => (/\d+(\.\d+)+/.exec(text)?.[0] ?? "").split(".").filter(Boolean).map(Number);
/** Whether version `a` is older than `b`, number by number. */
export function olderThan(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d < 0;
  }
  return false;
}

/**
 * The copy of a CLI this Mac runs. Every copy counts: the login shell's, then the usual folders, each real file once.
 * With more than one (an old Homebrew Codex beside the one Install put in ~/.local/bin) the newest runs, since today's
 * models refuse an old Codex; the first found wins a tie. The Mac app picks the same way (MacReport.swift binary()).
 */
async function lookup(id: CliId): Promise<string | null> {
  const line = (await fromShell(id)).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/")).pop();
  const home = os.homedir();
  const seen = new Set<string>();
  const copies = [...(line ? [line] : []), ...fallbackCandidates(id, home, nvmVersionDirs(home)).filter(copyAt)].filter((p) => {
    const real = safeReal(p) ?? p;
    return !seen.has(real) && !!seen.add(real);
  });
  if (copies.length < 2) return copies[0] ?? null;
  const versionAt = async (bin: string) => {
    const v = await versionOut(bin);
    return versionNumbers(v.stdout || v.stderr);
  };
  let best = copies[0]!;
  let bestVersion = await versionAt(best);
  for (const p of copies.slice(1)) {
    const v = await versionAt(p);
    if (olderThan(bestVersion, v)) [best, bestVersion] = [p, v];
  }
  return best;
}

const SHELL_TTL = 10_000;
/**
 * A login shell's answer to `command -v <names>` (-i: nvm is usually set up in .zshrc, which only an interactive login
 * shell reads). An interactive shell can take seconds to start, so one is asked at most every ten seconds per line and
 * every look that overlaps shares that one answer. A look per program on every poll, each with a shell of its own that
 * outlived its timeout, once left hundreds of shells running on a busy Mac.
 */
function fromShell(names: string): Promise<string> {
  const hit = shellSaid.get(names);
  if (hit && Date.now() - hit.at < SHELL_TTL) return hit.out;
  const out = run("/bin/zsh", ["-lic", `command -v ${names}`], { timeout: 5000 }).then((o) => o.stdout);
  shellSaid.set(names, { at: Date.now(), out });
  return out;
}

/** A program's `--version` answer, asked once per file: it starts the program (Gemini CLI takes seconds), and every look needs it. */
/** When a program's file last changed (0 when it can't be read): what its remembered answers are kept by. */
function changedAt(bin: string): number {
  try {
    return statSync(safeReal(bin) ?? bin).mtimeMs;
  } catch {
    return 0;
  }
}

async function versionOut(bin: string): Promise<Out> {
  const changed = changedAt(bin);
  const hit = versions.get(bin);
  if (hit && hit.changed === changed) return hit.out;
  // 10 s: Gemini CLI, a Node script, took 2.7 s to answer on its first start after install
  const out = await run(bin, ["--version"], { env: { ...process.env, PATH: toolPath(bin) }, timeout: 10_000 });
  if (out.code === 0) versions.set(bin, { changed, out });
  return out;
}

/** The CLI's path on this Mac, cached once found. */
export async function binFor(id: CliId): Promise<string | null> {
  const hit = bins.get(id);
  if (hit) return hit;
  const found = await lookup(id);
  if (found) bins.set(id, found);
  return found;
}

/** Runs a CLI with its own folder first on PATH. A missing binary clears the cache once and looks again. */
async function runCli(id: CliId, args: string[], timeout: number, extraEnv: Record<string, string> = {}): Promise<Out | null> {
  for (let tries = 0; tries < 2; tries++) {
    const bin = await binFor(id);
    if (!bin) return null;
    const out = await run(bin, args, {
      timeout,
      env: { ...process.env, ...extraEnv, PATH: toolPath(bin) },
    });
    if (out.code !== "ENOENT") return out;
    bins.delete(id);
  }
  return null;
}

/* ---- reading what the tools say ---- */

/** `claude auth status --json`: signed in or not, and the plan when the CLI names one (its subscriptionType or planTier). */
export function parseClaudeAuth(text: string): { signedIn: boolean | null; plan?: PlanId } {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { signedIn: null };
  }
  if (!j || typeof j !== "object") return { signedIn: null };
  const o = j as Record<string, unknown>;
  if (typeof o.loggedIn !== "boolean") return { signedIn: null };
  const plan = planFromCli(`${typeof o.subscriptionType === "string" ? o.subscriptionType : ""} ${typeof o.planTier === "string" ? o.planTier : ""}`);
  return plan ? { signedIn: o.loggedIn, plan } : { signedIn: o.loggedIn };
}

/** `codex login status` says "Logged in using ChatGPT"; matching ignores case and never trusts "not logged in". */
export const parseCodexLogin = (text: string): boolean => /logged in/i.test(text) && !/not logged in/i.test(text);

/** The first line of `--version`, at most 120 characters. */
export const parseVersion = (text: string): string | undefined => text.split("\n")[0]?.trim().slice(0, 120) || undefined;

/** The raw text, as the message a person sees (plain words; the raw text stays for What it said). */
export function plainError(raw: string): { state: "signin" | "missing" | "failed" | "plan"; message: string } {
  // the account itself turned away (no plan that includes this AI): checked first, a refusal can mention signing in
  const noPlan = noPlanLine(raw);
  if (noPlan) return { state: "plan", message: noPlan };
  // Grok Build 1.0.4's own words for a used-up plan; the Mac flags no Grok limit, so they come as a failure
  if (/reached your free Grok Build usage limit/i.test(raw)) return { state: "failed", message: "Your free Grok plan's limit is reached for now. Try again later." };
  if (/hit the rate limit for your plan/i.test(raw)) return { state: "failed", message: "Your Grok plan's limit is reached for now. Try again later." };
  // Antigravity 1.4.5: Google's API error as the agent passes it on ("Error 429, Message: Quota exhausted…, Status:
  // RESOURCE_EXHAUSTED", the reason QUOTA_EXHAUSTED)
  if (/QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED|Quota exhausted/i.test(raw)) return { state: "failed", message: "Your Google account's Antigravity quota is used up for now. Try again later." };
  // "auth method": Gemini CLI with no sign-in chosen ("Please set an Auth method in your …/settings.json");
  // "not signed in", "grok login": Grok signed out ("Not signed in. To authenticate without a browser, run: grok login …")
  if (/not logged in|not signed in|grok login|\/login|log in|authentication|auth method|unauthorized|401/i.test(raw)) return { state: "signin", message: "Not signed in yet." };
  if (/timed out|timeout|did not pick up/i.test(raw)) return { state: "failed", message: "It took too long to answer. Try again." };
  if (/Antigravity is not installed/i.test(raw)) return { state: "missing", message: AGY_MISSING };
  if (/ENOENT|command not found|no such file/i.test(raw)) return { state: "missing", message: MISSING };
  return { state: "failed", message: "It didn't answer. Try again." };
}

/** A standalone binary has no package manager we can safely infer from PATH. */
export function codexUpdateCommand(bin: string, real = bin): string | undefined {
  const { manager } = updateSource("codex", bin, real);
  return packageCommand("codex", manager);
}

/** The `~/.claude-*` folders that hold a Claude sign-in (existence only; the CLI reads its own files). */
export function claudeFolders(home: string): string[] {
  try {
    return readdirSync(home)
      .filter((n) => n.startsWith(".claude-"))
      .map((n) => path.join(home, n))
      .filter((d) => existsSync(path.join(d, "settings.json")) || existsSync(path.join(d, ".credentials.json")));
  } catch {
    return [];
  }
}

/* ---- probing ---- */

export interface Probe {
  id: CliId;
  found: boolean;
  version?: string;
  signedIn: boolean | null;
  plan?: PlanId;
  /** Claude: the signed-in config folder when the default one is not signed in */
  home?: string;
  /** Codex: `codex mcp add` takes --url */
  supportsUrl?: boolean;
  /** the binary's path and where it really lives (for the update command) */
  bin?: string;
  real?: string;
}

async function codexSupportsUrl(): Promise<boolean> {
  const bin = bins.get("codex") ?? "";
  const changed = changedAt(bin);
  // asked once per copy of Codex (until that file changes), not on every look
  if (codexUrl?.bin !== bin || codexUrl.changed !== changed) {
    const h = await runCli("codex", ["mcp", "add", "--help"], 3000);
    if (h) codexUrl = { bin, changed, value: /--url/.test(h.stdout + h.stderr) };
  }
  return codexUrl?.bin === bin && codexUrl.changed === changed ? codexUrl.value : false;
}

/** The state of one CLI on this Mac, read from the CLI itself. `home` is where Claude folders are looked for. */
export async function probeCli(id: CliId, home = os.homedir()): Promise<Probe> {
  // found only when --version exits 0: a timeout or a crash is not a found CLI (M-53)
  let v: Out | null = null;
  for (let tries = 0; tries < 2 && !v; tries++) {
    const at = await binFor(id);
    if (!at) break;
    const out = await versionOut(at);
    if (out.code === "ENOENT") bins.delete(id); // the copy is gone: look once more
    else v = out;
  }
  if (!v || v.code !== 0) return { id, found: false, signedIn: null };
  const version = parseVersion(v.stdout || v.stderr);
  const bin = bins.get(id);
  const base: Probe = { id, found: true, version, signedIn: null, bin, real: bin ? safeReal(bin) : undefined };
  // Gemini CLI has no status command: its Google sign-in is the file it saves (existence only; GEMINI_CLI_HOME moves it).
  // While our sign-in still runs, it is not done yet: the file lands before Gemini sets up the account and saves the
  // sign-in method, and a run before that fails ("Please set an Auth method").
  if (id === "gemini") return { ...base, signedIn: !logins.has("gemini") && existsSync(path.join(process.env.GEMINI_CLI_HOME || home, ".gemini", "oauth_creds.json")) };
  if (id === "codex") {
    const ls = await runCli("codex", ["login", "status"], 5000);
    return { ...base, signedIn: ls ? parseCodexLogin(ls.stdout + "\n" + ls.stderr) : null, supportsUrl: await codexSupportsUrl() };
  }
  const st = await runCli("claude", ["auth", "status", "--json"], 5000);
  let s = parseClaudeAuth(st?.stdout ?? "");
  let folder: string | undefined;
  if (s.signedIn === false) {
    for (const dir of claudeFolders(home)) {
      const o = await runCli("claude", ["auth", "status", "--json"], 5000, { CLAUDE_CONFIG_DIR: dir });
      const t = parseClaudeAuth(o?.stdout ?? "");
      if (t.signedIn) {
        s = t;
        folder = dir;
        break;
      }
    }
  }
  return { ...base, signedIn: s.signedIn, plan: s.plan, home: folder };
}

const safeReal = (p: string): string | undefined => {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
};

/** probeCli on this account's Mac, cached for ten seconds (a `fresh` read skips the cache). */
export async function probe(id: CliId, fresh = false, home = os.homedir()): Promise<Probe> {
  const hit = probes.get(id);
  if (!fresh && hit && Date.now() - hit.at < PROBE_TTL) return hit.p;
  let running = probing.get(id);
  if (!running) {
    running = probeCli(id, home).finally(() => probing.delete(id));
    probing.set(id, running);
  }
  const p = await running;
  probes.set(id, { at: Date.now(), p });
  return p;
}

/* ---- the other AIs the Mac app runs ---- */

/**
 * The other AIs the Mac app runs (ClaudeRequest.swift runnableDrivers), by the command it starts (MacReport.swift
 * driverBinaries). Setup lists the ones on this Mac and connects them as they are set up there; the ones in VENDOR_AIS
 * it also installs and signs in.
 */
export const OTHER_AIS: Partial<Record<Driver, string>> = { grok: "grok", musecode: "muse", cursor: "cursor-agent", opencode: "opencode", antigravity: "agy_acp_server.par", pi: "pi" };

/** Whether a JSON file has a value at `keys` (a saved sign-in): false when it is missing or unreadable. */
const savedAt = (file: string, ...keys: string[]): boolean => {
  try {
    let v: unknown = JSON.parse(readFileSync(file, "utf8"));
    for (const k of keys) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
    return !!v;
  } catch {
    return false;
  }
};

/** Candidate credential file locations for Muse Code, ordered from explicit env overrides to standard paths. */
export function museAuthCandidates(home: string): string[] {
  const candidates: string[] = [];
  const add = (p?: string) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };
  if (process.env.MUSE_AUTH_FILE?.trim()) add(process.env.MUSE_AUTH_FILE.trim());
  if (process.env.MUSE_CONFIG_DIR?.trim()) add(path.join(process.env.MUSE_CONFIG_DIR.trim(), "auth.json"));
  if (process.env.XDG_CONFIG_HOME?.trim()) add(path.join(process.env.XDG_CONFIG_HOME.trim(), "muse", "auth.json"));
  add(path.join(home, ".config", "muse", "auth.json"));
  add(path.join(home, ".muse", "auth.json"));
  add(path.join(home, "Library", "Application Support", "muse", "auth.json"));
  return candidates;
}

const MUSE_TOKEN_PATHS: ReadonlyArray<readonly string[]> = [
  ["providers", "meta", "access_token"],
  ["providers", "meta", "accessToken"],
  ["providers", "meta", "token"],
  ["access_token"],
  ["accessToken"],
];

const museSignedIn = (home: string): boolean =>
  museAuthCandidates(home).some((file) => MUSE_TOKEN_PATHS.some((keys) => savedAt(file, ...keys)));

/**
 * The other AIs setup installs and signs in as it does the three CLIs: the vendor's own installer, the copy it leaves,
 * the vendor's browser sign-in, and the file that sign-in saves. A look reads only that file, never starts a program.
 */
export const VENDOR_AIS: Partial<Record<Driver, { install: string; bin: (home: string) => string; login: string[]; signedIn: (home: string) => boolean }>> = {
  // xAI's installer keeps grok in ~/.grok/bin; `login --oauth` is its browser sign-in, saved to auth.json
  grok: {
    install: "curl -fsSL https://x.ai/cli/install.sh | bash",
    bin: (h) => path.join(h, ".grok", "bin", "grok"),
    login: ["login", "--oauth"],
    signedIn: (h) => existsSync(path.join(process.env.GROK_HOME || path.join(h, ".grok"), "auth.json")),
  },
  // Cursor's installer links cursor-agent into ~/.local/bin; its sign-in keeps the tokens in the Keychain and the
  // account in cli-config.json
  cursor: {
    install: "curl -fsS https://cursor.com/install | bash",
    bin: (h) => path.join(h, ".local", "bin", "cursor-agent"),
    login: ["login"],
    signedIn: (h) => savedAt(path.join(process.env.CURSOR_CONFIG_DIR || path.join(h, ".cursor"), "cli-config.json"), "authInfo"),
  },
  // Meta's installer puts a launcher at ~/.local/bin/muse and fetches the program (about 470 MB) through it; told not to
  // edit the shell profiles. Its sign-in prints Meta's page and a code to confirm there (museLoginPage), then waits.
  musecode: {
    install: "curl -fsSL https://dev.meta.ai/install.sh | MUSE_NO_MODIFY_PATH=1 sh",
    bin: (h) => path.join(h, ".local", "bin", "muse"),
    login: ["login"],
    signedIn: museSignedIn,
  },
};

/** A sign-in of Grok, Meta or Cursor started here that ended well, whatever file it saved. */
const loggedIn = new Set<Driver>();

/**
 * What a row says of Grok's, Meta's or Cursor's sign-in: the file it saves, or a sign-in started here that ended well.
 * Only the button's name hangs on it; the real check decides (connectCli). One that is connected and whose file isn't
 * found is unknown, never signed out.
 * ponytail: none of the three files was seen after a real sign-in (no accounts to try, 2026-11-10). Once they are, a
 * connected one with no file can say it was signed out.
 */
const vendorSignedIn = (id: Driver, home: string, connected: boolean): boolean | null =>
  VENDOR_AIS[id]?.signedIn(home) || loggedIn.has(id) ? true : connected ? null : false;

/**
 * Meta's sign-in page and its code from `muse login`'s own output, or null until both are printed: "Open this page to sign
 * in:", the page, "confirm this code matches:", the code. Only a page on auth.meta.com is taken (the Mac app reads it the
 * same way: Relay.swift museLoginPage).
 */
export function museLoginPage(out: string): { page: string; code: string } | null {
  const lines = out.split("\n").map((l) => l.trim());
  const page = lines.find((l) => {
    try {
      const u = new URL(l);
      return u.protocol === "https:" && u.host === "auth.meta.com";
    } catch {
      return false;
    }
  });
  const at = lines.findIndex((l) => /(this code matches|enter this code):$/i.test(l));
  const code = at >= 0 ? lines[at + 1] : "";
  return page && code ? { page, code } : null;
}

/** The other AIs on this Mac and the copy each runs: one login shell's `command -v` for all of them, then the usual folders. */
export async function otherAis(home = os.homedir()): Promise<Array<{ id: Driver; bin: string }>> {
  const ids = Object.keys(OTHER_AIS) as Driver[];
  const out = await fromShell(ids.map((id) => OTHER_AIS[id]).join(" "));
  const onPath = out.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/"));
  const nvm = nvmVersionDirs(home);
  return ids.flatMap((id) => {
    const name = OTHER_AIS[id]!;
    // Antigravity: the copy this app downloaded (antigravity.ts) before one somebody put on PATH themselves
    const own = id === "antigravity" ? agyInstalled()?.exe : undefined;
    const bin = own ?? onPath.find((l) => path.basename(l) === name) ?? fallbackCandidates(name, home, nvm).find(copyAt);
    return bin ? [{ id, bin }] : [];
  });
}

const nameOf = (id: Driver): string => (isCli(id) ? NAMES[id] : (DRIVERS.find((d) => d.id === id)?.label ?? id));

/* ---- the plan ---- */

/**
 * The plan each of this account's AIs runs on, as the AI's own tools name it, and nothing when none does (never a
 * guess). Claude: `claude auth status --json`, from this server's own look at its Mac once that Claude is this account's
 * AI (Connect ran it), else from a Mac's report. ChatGPT: the plan type Codex's usage page answers, which the Mac app
 * sends with the limits (Limits.swift).
 */
export function knownPlans(username: string): Partial<Record<Driver, PlanId>> {
  const macs = listDevices((d) => d.owner === username);
  const here = (ownSettings(username)?.instances ?? []).some((i) => i.id === "local-claude" && i.enabled) ? probes.get("claude")?.p.plan : undefined;
  const claude = here ?? macs.flatMap((d) => d.report?.drivers ?? []).filter((r) => r.driver === "claude").map((r) => planFromCli(r.plan)).find(Boolean);
  const codex = macs.map((d) => codexPlan(reportedPlan(d.id, "codex"))).find(Boolean);
  return { ...(claude ? { claude } : {}), ...(codex ? { codex } : {}) };
}

/**
 * The account's plan, one value for Usage, setup and the big-job warning: its default AI's (unknown stays unknown, never
 * another AI's plan), or with no default AI yet the one plan known.
 */
export function planOf(username: string): PlanId | null {
  const plans = knownPlans(username);
  const own = ownSettings(username);
  const driver = own?.instances.find((i) => i.id === own.default.instance)?.driver;
  return (driver ? plans[driver] : Object.values(plans)[0]) ?? null;
}

/* ---- the view ---- */

/** The rows setup shows: each CLI, found on this Mac or not; then Grok, Meta and Cursor, found or not, and the other AIs found. */
export async function localAiView(username: string, mcpTo: CliId[], fresh = false, home = os.homedir()): Promise<LocalAiView> {
  // fresh: Check again. Nothing cached is used, so a CLI installed a moment ago is found and its sign-in is read again.
  if (fresh) CLI_IDS.forEach(forgetCli);
  const [probed, found] = await Promise.all([Promise.all(CLI_IDS.map((id) => probe(id, fresh, home))), otherAis(home)]);
  const own = ownSettings(username)?.instances ?? [];
  const plans = knownPlans(username);
  const connected = (id: string) => {
    const inst = own.find((i) => i.id === `local-${id}`);
    return !!inst && connectedForSetup(username, inst);
  };
  const rows: LocalAiRow[] = [];
  for (const p of probed) {
    // not installed: still a row (Providers offers Install); the Own AI page lists only the found ones
    if (!p.found) {
      rows.push({ id: p.id, name: NAMES[p.id], kind: "cli", found: false, signedIn: null, connected: false, mcp: "n/a" });
      continue;
    }
    const inst = own.find((i) => i.id === `local-${p.id}`);
    const lastCheck = inst?.lastCheck;
    const mcp: LocalAiRow["mcp"] = p.id === "gemini" ? "n/a" : p.id === "codex" && !p.supportsUrl ? "update" : mcpTo.includes(p.id) ? "added" : "off";
    rows.push({
      id: p.id,
      name: NAMES[p.id],
      kind: "cli",
      found: true,
      version: p.version,
      ...(p.bin ? updateSource(p.id, p.bin, p.real) : {}),
      signedIn: p.signedIn,
      ...((p.plan ?? plans[p.id]) ? { plan: p.plan ?? plans[p.id] } : {}),
      connected: p.signedIn !== false && connected(p.id),
      ...(inst ? { issue: instanceIssue(username, inst, inst.model) ?? undefined } : {}),
      ...(lastCheck ? { lastCheck } : {}),
      mcp,
      ...(mcp === "update" && !bundledApp(p.real ?? p.bin ?? "") ? { updateCommand: codexUpdateCommand(p.bin ?? "", p.real) } : {}),
    });
  }
  const others = (Object.keys(OTHER_AIS) as Driver[]).filter((id) => setsUp(id) || found.some((f) => f.id === id));
  return {
    local: true,
    rows,
    others: others.map((id) => {
      const here = found.some((f) => f.id === id);
      // Antigravity's sign-in is the token in the app's own profile folder: read for sure, found or not
      if (id === "antigravity") return { id, found: here, signedIn: agySignedIn(), connected: connected(id) };
      return { id, found: here, signedIn: here && VENDOR_AIS[id] ? vendorSignedIn(id, home, connected(id)) : null, connected: connected(id) };
    }),
  };
}

/* ---- install: the vendors' own routes, run here as child processes (no Terminal) ---- */

/** Node.js for Gemini CLI's npm route, pinned: a newer Node is a deliberate change here, checked against its SHASUMS. */
export const NODE_VERSION = "22.18.0";
const STEP_MS = 5 * 60_000;
const LOGIN_MS = 5 * 60_000;
const localBin = (): string => path.join(os.homedir(), ".local", "bin");
const tailOf = (o: Out): string => (o.stderr || o.stdout || "").trim().slice(-600);
const envWith = (...dirs: string[]): NodeJS.ProcessEnv => ({ ...process.env, PATH: [...dirs, process.env.PATH ?? ""].join(":") });

/** A failed install step: one plain sentence for the person, the raw output for Details. */
interface Failed {
  message: string;
  raw?: string;
}

async function step(file: string, args: string[], env: NodeJS.ProcessEnv, message: string, timeout = STEP_MS): Promise<Failed | null> {
  const out = await run(file, args, { env, timeout });
  return out.code === 0 ? null : { message, raw: tailOf(out) };
}

/**
 * Claude Code: Anthropic's own installer (claude.ai/install.sh), which puts the native binary in ~/.local/bin. Needs no
 * Node and no Homebrew.
 */
async function installClaude(): Promise<Failed | null> {
  return step("/bin/bash", ["-o", "pipefail", "-c", "curl -fsSL https://claude.ai/install.sh | bash"], envWith(localBin()), `Couldn't install ${NAMES.claude}. Check the internet connection, then try again.`);
}

/**
 * Codex: OpenAI's release binary from GitHub (one file inside a .tar.gz), copied to ~/.local/bin. Needs no Node and no
 * Homebrew. Verified after by its absolute path (installCli).
 */
async function installCodex(): Promise<Failed | null> {
  const triple = os.arch() === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  const dir = mkdtempSync(path.join(os.tmpdir(), "codex-install-"));
  try {
    const tgz = path.join(dir, "codex.tar.gz");
    const url = `https://github.com/openai/codex/releases/latest/download/codex-${triple}.tar.gz`;
    const failed =
      // 108 MB: a slow connection gets half an hour before this gives up, and a dropped one carries on where it stopped
      (await step("/usr/bin/curl", ["-fL", "--retry", "5", "--retry-all-errors", "-C", "-", "-o", tgz, url], process.env, `Couldn't download ${NAMES.codex}. Check the internet connection, then try again.`, 30 * 60_000)) ??
      (await step("/usr/bin/tar", ["-xzf", tgz, "-C", dir], process.env, `Couldn't unpack ${NAMES.codex}. Try again.`));
    if (failed) return failed;
    mkdirSync(localBin(), { recursive: true });
    const target = path.join(localBin(), "codex");
    // Replace the executable in one rename. A running copy, or a link to a different install, stays intact.
    const staged = mkdtempSync(path.join(localBin(), ".codex-"));
    try {
      const next = path.join(staged, "codex");
      copyFileSync(path.join(dir, `codex-${triple}`), next);
      chmodSync(next, 0o755);
      renameSync(next, target);
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
    return null;
  } catch (e) {
    return { message: `Couldn't install ${NAMES.codex}. Try again.`, raw: errText(e) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Node.js for the npm route: the pinned release from nodejs.org, checked against its SHASUMS256 file, kept under nodeRoot(). */
async function installNode(): Promise<Failed | null> {
  const file = `node-v${NODE_VERSION}-darwin-${os.arch() === "arm64" ? "arm64" : "x64"}.tar.gz`;
  const base = `https://nodejs.org/dist/v${NODE_VERSION}`;
  const dir = mkdtempSync(path.join(os.tmpdir(), "node-install-"));
  try {
    const tgz = path.join(dir, file);
    const sums = path.join(dir, "SHASUMS256.txt");
    const dl = "Couldn't download Node.js. Check the internet connection, then try again.";
    // 50 MB on a slow connection: half an hour, and a dropped download carries on where it stopped (as Codex's)
    const failed =
      (await step("/usr/bin/curl", ["-fL", "--retry", "5", "--retry-all-errors", "-C", "-", "-o", tgz, `${base}/${file}`], process.env, dl, 30 * 60_000)) ??
      (await step("/usr/bin/curl", ["-fL", "--retry", "5", "-o", sums, `${base}/SHASUMS256.txt`], process.env, dl));
    if (failed) return failed;
    const want = readFileSync(sums, "utf8").split("\n").find((l) => l.endsWith(`  ${file}`))?.split(" ")[0];
    const got = createHash("sha256").update(readFileSync(tgz)).digest("hex");
    if (!want || want !== got) return { message: "The Node.js download didn't check out, so it wasn't used. Try again.", raw: `expected ${want ?? "no checksum"}, got ${got}` };
    mkdirSync(nodeRoot(), { recursive: true });
    // awaited here: `finally` removes the download, and tar must have read it by then
    return await step("/usr/bin/tar", ["-xzf", tgz, "-C", nodeRoot(), "--strip-components", "1"], process.env, "Couldn't unpack Node.js. Try again.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Gemini CLI: Google's npm package, installed with the managed Node.js into that Node's own folder (geminiBin). The CLI
 * is a Node script: beside its node it runs from the Mac app too, which puts only the program's folder first on PATH.
 */
async function installGemini(): Promise<Failed | null> {
  if (!existsSync(path.join(nodeRoot(), "bin", "node"))) {
    const node = await installNode();
    if (node) return node;
  }
  return step(
    path.join(nodeRoot(), "bin", "npm"),
    ["install", "-g", "--prefix", nodeRoot(), "@google/gemini-cli"],
    envWith(path.join(nodeRoot(), "bin")),
    `Couldn't install ${NAMES.gemini}. Check the internet connection, then try again.`,
    30 * 60_000,
  );
}

/**
 * Installs one CLI by its vendor's own route, then runs the binary by its absolute path with --version: only a binary
 * that answers counts as installed. Nothing is shown as a command to paste.
 */
export async function installCli(id: Driver): Promise<SignInResult> {
  if (id === "antigravity") {
    const failed = await installAgy();
    shellSaid.clear();
    return failed ? { ok: false, ...failed } : { ok: true, message: "Antigravity is installed." };
  }
  const vendor = isCli(id) ? undefined : VENDOR_AIS[id];
  if (!isCli(id) && !vendor) return { ok: false, message: `${nameOf(id)} isn't installed from here.` };
  // Grok's and Cursor's installers download about 180 MB each, Meta's about 470 MB: an hour on a slow connection
  const failed =
    id === "claude" ? await installClaude() : id === "codex" ? await installCodex() : id === "gemini" ? await installGemini()
    : await step("/bin/bash", ["-o", "pipefail", "-c", vendor!.install], process.env, `Couldn't install ${nameOf(id)}. Check the internet connection, then try again.`, 60 * 60_000);
  if (failed) return { ok: false, message: failed.message, raw: failed.raw };
  const bin = id === "gemini" ? geminiBin() : vendor ? vendor.bin(os.homedir()) : path.join(localBin(), id);
  const v = await run(bin, ["--version"], { env: { ...process.env, PATH: toolPath(bin) }, timeout: 15_000 });
  if (isCli(id)) forgetCli(id); // the next look reads the machine again
  shellSaid.clear(); // and asks the shell again: the new copy may be on its PATH
  if (v.code !== 0) return { ok: false, message: `${nameOf(id)} installed, but it didn't start. Try again.`, raw: tailOf(v) };
  return { ok: true, message: `${nameOf(id)} is installed.` };
}

/* ---- sign in: the vendor's own sign-in runs as a child process; the page polls until it is done ---- */

/** The sign-in commands running now, one per AI: a new press ends the older one. */
const logins = new Map<Driver, ChildProcess>();

/**
 * The last sign-in each AI ran here: when it started, how it ended and the end of what it printed (links without their
 * query, which holds the sign-in's one-time values). A bug report carries them (api/bug-report.ts): a sign-in whose
 * browser step never reached the CLI shows here as one that ended without exit code 0, or never ended.
 */
export const lastSignIns = new Map<Driver, { at: number; ended?: number; code?: number | null; signal?: string | null; out: string }>();

/**
 * Gemini CLI has no sign-in command. Its editor mode (`--acp`, the Agent Client Protocol: JSON lines on stdin and stdout)
 * signs in when asked: `authenticate` with its Google-account method opens Google's sign-in in the browser, waits for it
 * (five minutes at most), saves the login (probeCli reads that) and answers. The answer, either way, ends the child.
 */
function geminiLogin(bin: string): ChildProcess {
  const child = spawn(bin, ["--acp"], { env: { ...process.env, PATH: toolPath(bin) }, stdio: ["pipe", "pipe", "pipe"] });
  const send = (id: number, method: string, params: object) => child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  let buf = "";
  child.stdout?.on("data", (d: Buffer) => {
    buf += d.toString();
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let msg: { id?: unknown };
      try {
        msg = JSON.parse(line) as { id?: unknown };
      } catch {
        continue;
      }
      if (msg.id === 1) send(2, "authenticate", { methodId: "oauth-personal" });
      else if (msg.id === 2) child.kill();
    }
  });
  child.stdin?.on("error", () => {}); // a child that died early must not crash the server
  send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
  return child;
}

/** An account folder for a sign-in: an absolute folder inside the home folder, as given; null for anything else. */
export function accountFolder(v: unknown, home = os.homedir()): string | null {
  if (typeof v !== "string" || !path.isAbsolute(v) || v.includes("\0")) return null;
  return path.resolve(v).startsWith(home + path.sep) ? v : null;
}

/** The variable that points each AI's sign-in at its account folder: the same one its runs set (apps/mac ClaudeRequest.swift claudeEnv). */
const FOLDER_ENV: Partial<Record<Driver, string>> = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };
/** The sign-in's environment: the folder variable set to `home`, or removed when there is none (the default folder). */
export function folderEnv(id: Driver, home: string | undefined, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const name = FOLDER_ENV[id];
  if (!name) return env;
  const { [name]: _drop, ...rest } = env;
  return home ? { ...rest, [name]: home } : rest;
}

const EXPLICIT_EFFORTS = new Set<string>(EFFORTS.filter((e) => e !== "recommended"));
const mapEffortToken = (raw: string): Effort | null => {
  const s = raw.trim().toLowerCase();
  if (s === "extra_high" || s === "extra-high") return "xhigh";
  return EXPLICIT_EFFORTS.has(s) ? (s as Effort) : null;
};

/**
 * Rich model entries from Claude Code's `initialize` control response (`response.models`).
 * Prefers alias entries (`value === "default" || value !== resolvedModel`) with a `resolvedModel`;
 * captures displayName and supportedEffortLevels/supportsEffort when present.
 */
export function parseClaudeInitModelInfo(list: unknown): ModelInfo[] {
  if (!Array.isArray(list)) return [];
  const entries = list.filter((x): x is Record<string, unknown> => !!x && typeof x === "object");
  const byId = new Map<string, ModelInfo>();
  const add = (idRaw: unknown, m: Record<string, unknown>) => {
    const id = typeof idRaw === "string" ? idRaw.trim() : "";
    if (!id || id === "default" || byId.has(id)) return;
    const info: ModelInfo = { id };
    const dn = typeof m.displayName === "string" ? m.displayName.trim() : "";
    if (dn && !/^(default|opus|sonnet|haiku|recommended)/i.test(dn)) info.name = dn.slice(0, 80);
    if (m.supportsEffort === false) {
      info.efforts = [];
    } else if (Array.isArray(m.supportedEffortLevels)) {
      const levels = [...new Set(m.supportedEffortLevels.map((x) => (typeof x === "string" ? mapEffortToken(x) : null)).filter((x): x is Effort => x !== null))];
      if (levels.length) info.efforts = levels;
    }
    byId.set(id, info);
  };
  for (const m of entries) {
    const val = typeof m.value === "string" ? m.value.trim() : "";
    const res = typeof m.resolvedModel === "string" ? m.resolvedModel.trim() : "";
    if (val && res && (val === "default" || val !== res)) add(res, m);
  }
  if (byId.size > 0) return [...byId.values()];
  for (const m of entries) {
    const res = typeof m.resolvedModel === "string" ? m.resolvedModel.trim() : "";
    const val = typeof m.value === "string" ? m.value.trim() : "";
    add(res || val, m);
  }
  return [...byId.values()];
}

export function parseClaudeInitModels(list: unknown): string[] {
  return parseClaudeInitModelInfo(list).map((m) => m.id);
}

const CLAUDE_MODELS_TTL_MS = 5 * 60_000;
const CLAUDE_MODELS_PROBE_MS = 8_000;
const CLAUDE_MODELS_FAIL_BACKOFF_MS = 60_000;
const claudeModelCache = new Map<string, { bin: string; changed: number; at: number; info: ModelInfo[] }>();
const claudeModelInflight = new Map<string, Promise<ModelInfo[]>>();
const claudeModelFailedAt = new Map<string, number>();

export function clearClaudeModelsCache(home?: string): void {
  if (home === undefined) {
    claudeModelCache.clear();
    claudeModelFailedAt.clear();
  } else {
    claudeModelCache.delete(home);
    claudeModelFailedAt.delete(home);
  }
}

/** Last live Claude model info read on this Mac for `home` (sync; empty when not read yet). */
export function claudeModelInfoCached(home?: string): ModelInfo[] {
  return claudeModelCache.get(home ?? "")?.info ?? [];
}

/** Last live Claude model list read on this Mac for `home` (sync; empty when not read yet). */
export function claudeModelsCached(home?: string): string[] {
  return claudeModelInfoCached(home).map((m) => m.id);
}

/**
 * Rich models Claude Code's own `initialize` handshake reports for `home` on this Mac. Cached 5 min per
 * (binary mtime, home), deduplicated across concurrent callers, with a 60 s backoff after failed probes. No prompt is sent (0 tokens).
 */
export async function claudeLoginModelInfo(home?: string, opts: { force?: boolean; bin?: string } = {}): Promise<ModelInfo[]> {
  const bin = opts.bin ?? (await binFor("claude"));
  if (!bin) return [];
  const key = home ?? "";
  const changed = changedAt(bin);
  const hit = claudeModelCache.get(key);
  if (!opts.force && hit && hit.bin === bin && hit.changed === changed && Date.now() - hit.at < CLAUDE_MODELS_TTL_MS) return hit.info;
  const failedAt = claudeModelFailedAt.get(key);
  if (!opts.force && failedAt !== undefined && Date.now() - failedAt < CLAUDE_MODELS_FAIL_BACKOFF_MS) return hit?.info ?? [];
  const live = claudeModelInflight.get(key);
  if (live) return live;
  const probeRun = probeClaudeModelInfo(bin, home)
    .then((info) => {
      if (info.length) {
        claudeModelFailedAt.delete(key);
        claudeModelCache.set(key, { bin, changed, at: Date.now(), info });
      } else {
        claudeModelFailedAt.set(key, Date.now());
      }
      return info.length ? info : (hit?.info ?? []);
    })
    .finally(() => {
      if (claudeModelInflight.get(key) === probeRun) claudeModelInflight.delete(key);
    });
  claudeModelInflight.set(key, probeRun);
  return probeRun;
}

export async function claudeLoginModels(home?: string, opts: { force?: boolean; bin?: string } = {}): Promise<string[]> {
  return (await claudeLoginModelInfo(home, opts)).map((m) => m.id);
}

/** String env overrides from `<home>/settings.json`'s `env` object (mirrors apps/mac ClaudeRequest.swift `homeEnv`). */
function claudeHomeEnv(home: string): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(path.join(home, "settings.json"), "utf8")) as { env?: unknown };
    if (!raw?.env || typeof raw.env !== "object") return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
      if (typeof v === "string" && k !== "ANTHROPIC_API_KEY") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function probeClaudeModelInfo(bin: string, home?: string): Promise<ModelInfo[]> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (info: ModelInfo[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // already exited
      }
      resolve(info);
    };
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: toolPath(bin) };
    for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDECODE", "CLAUDE_CONFIG_DIR"]) delete env[k];
    env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = "1";
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    if (home) {
      Object.assign(env, claudeHomeEnv(home));
      env.CLAUDE_CONFIG_DIR = home;
    }
    const child = spawn(bin, ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--setting-sources", ""], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const timer = setTimeout(() => finish([]), CLAUDE_MODELS_PROBE_MS);
    let buf = "";
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString();
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { type?: string; response?: { request_id?: string; response?: { models?: unknown } } };
          if (msg.type === "control_response" && msg.response?.request_id === "ct-models") {
            finish(parseClaudeInitModelInfo(msg.response?.response?.models));
            return;
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    });
    child.stdin?.on("error", () => {});
    child.on("error", () => finish([]));
    child.on("exit", () => finish([]));
    child.stdin?.write(`${JSON.stringify({ type: "control_request", request_id: "ct-models", request: { subtype: "initialize" } })}\n`);
  });
}

/** Extracts flat `{ value, name }` select options from an ACP configOption's `options` (flat or grouped). */
function flattenAcpSelect(raw: unknown): Array<{ value: string; name?: string; group?: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ value: string; name?: string; group?: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (typeof o.value === "string") {
      out.push({ value: o.value, name: typeof o.name === "string" ? o.name : undefined });
    } else if (Array.isArray(o.options)) {
      const group = typeof o.name === "string" ? o.name : typeof o.group === "string" ? o.group : undefined;
      for (const nested of o.options) {
        if (!nested || typeof nested !== "object") continue;
        const n = nested as Record<string, unknown>;
        if (typeof n.value === "string") out.push({ value: n.value, name: typeof n.name === "string" ? n.name : undefined, group });
      }
    }
  }
  return out;
}

/**
 * Parses an ACP `session/new` result into rich `ModelInfo[]`: model ids, display names, sub-provider labels (splitting
 * `"Google AI Ultra plan / Gemini 4 Neon"` when the id is `provider/model`), advertised thinking levels, and modes.
 */
export function parseAcpCatalogFromSession(created: unknown): ModelInfo[] {
  if (!created || typeof created !== "object") return [];
  const res = created as Record<string, unknown>;
  const opts = Array.isArray(res.configOptions) ? res.configOptions.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
  const findOpt = (cats: string[], ids: string[]) =>
    opts.find((o) => typeof o.category === "string" && cats.includes(o.category.toLowerCase())) ??
    opts.find((o) => typeof o.id === "string" && ids.includes(o.id.toLowerCase()));

  const thoughtOpt = findOpt(["thought_level", "thinking"], ["thinking_level", "thought_level", "reasoning_effort", "effort"]);
  const efforts = thoughtOpt
    ? [...new Set(flattenAcpSelect(thoughtOpt.options).map((o) => mapEffortToken(o.value)).filter((x): x is Effort => x !== null))]
    : undefined;

  const modeOpt = findOpt(["mode"], ["mode", "agent"]);
  const modesRaw = modeOpt
    ? flattenAcpSelect(modeOpt.options)
    : Array.isArray((res.modes as Record<string, unknown> | undefined)?.availableModes)
      ? ((res.modes as Record<string, unknown>).availableModes as Array<Record<string, unknown>>)
          .filter((m) => m && typeof m.id === "string")
          .map((m) => ({ value: m.id as string, name: typeof m.name === "string" ? m.name : undefined }))
      : [];
  const modes: ModelMode[] = [];
  const seenMode = new Set<string>();
  for (const m of modesRaw) {
    const id = m.value.trim();
    if (!id || !MODE_RE.test(id) || seenMode.has(id)) continue;
    seenMode.add(id);
    modes.push({ id, label: (m.name?.trim() || id).slice(0, 60) });
    if (modes.length >= 16) break;
  }

  const modelOpt = findOpt(["model"], ["model"]);
  const rawModels = modelOpt
    ? flattenAcpSelect(modelOpt.options)
    : Array.isArray((res.models as Record<string, unknown> | undefined)?.availableModels)
      ? ((res.models as Record<string, unknown>).availableModels as Array<Record<string, unknown>>)
          .filter((m) => m && typeof m.modelId === "string")
          .map((m) => ({ value: m.modelId as string, name: typeof m.name === "string" ? m.name : undefined, group: undefined as string | undefined }))
      : [];

  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  for (const item of rawModels) {
    const id = item.value.trim();
    if (!id || !MODEL_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const info: ModelInfo = { id };
    const rawName = item.name?.trim() ?? "";
    if (rawName && rawName !== id) {
      const sep = id.includes("/") ? rawName.indexOf(" / ") : -1;
      if (sep > 0) {
        info.subProvider = rawName.slice(0, sep).trim().slice(0, 80);
        info.name = rawName.slice(sep + 3).trim().slice(0, 80);
      } else {
        info.name = rawName.slice(0, 80);
      }
    }
    if (!info.subProvider && item.group?.trim()) info.subProvider = item.group.trim().slice(0, 80);
    if (efforts && efforts.length) info.efforts = efforts;
    if (modes.length > 1) info.modes = modes;
    out.push(info);
    if (out.length >= MAX_REPORTED_MODELS) break;
  }
  return out;
}

/** Probes an ACP stdio agent via `initialize` + `session/new` (no prompt, 0 tokens) and returns its rich model catalog. */
export function probeAcpCatalog(bin: string, args: string[], timeoutMs = 6_000): Promise<ModelInfo[]> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (info: ModelInfo[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // already exited
      }
      resolve(info);
    };
    const child = spawn(bin, args, { env: { ...process.env, PATH: toolPath(bin) }, stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => finish([]), timeoutMs);
    let buf = "";
    const send = (msg: unknown) => {
      try {
        child.stdin?.write(`${JSON.stringify(msg)}\n`);
      } catch {
        finish([]);
      }
    };
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString();
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
          if (msg.id === 1) {
            if (msg.error) return finish([]);
            send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: os.tmpdir(), mcpServers: [] } });
          } else if (msg.id === 2) {
            return finish(msg.result ? parseAcpCatalogFromSession(msg.result) : []);
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    });
    child.stdin?.on("error", () => {});
    child.on("error", () => finish([]));
    child.on("exit", () => finish([]));
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  });
}

const OPENCODE_MODELS_TTL_MS = 5 * 60_000;
const OPENCODE_MODELS_PROBE_MS = 8_000;
const OPENCODE_MODELS_FAIL_BACKOFF_MS = 60_000;
const opencodeModelCache = new Map<string, { bin: string; changed: number; at: number; info: ModelInfo[] }>();
const opencodeModelInflight = new Map<string, Promise<ModelInfo[]>>();
const opencodeModelFailedAt = new Map<string, number>();

export function clearOpencodeModelsCache(bin?: string): void {
  if (bin === undefined) {
    opencodeModelCache.clear();
    opencodeModelFailedAt.clear();
  } else {
    opencodeModelCache.delete(bin);
    opencodeModelFailedAt.delete(bin);
  }
}

/** Parses newline-separated `provider/model` slugs from `opencode models` output, stripping ANSI escapes and deduplicating. */
export function parseOpencodeModels(output: string): string[] {
  const seen = new Set<string>();
  const clean = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  for (const raw of clean.split(/\r?\n/)) {
    const s = raw.trim();
    if (!s || !MODEL_RE.test(s) || seen.has(s)) continue;
    seen.add(s);
    if (seen.size >= MAX_REPORTED_MODELS) break;
  }
  return [...seen];
}

/** Last live OpenCode model info read on this Mac for `bin` (sync; empty when not read yet). */
export function opencodeModelInfoCached(bin?: string): ModelInfo[] {
  if (bin) return opencodeModelCache.get(bin)?.info ?? [];
  return opencodeModelCache.get("")?.info ?? opencodeModelCache.values().next().value?.info ?? [];
}

/** Last live OpenCode model list read on this Mac for `bin` (sync; empty when not read yet). */
export function opencodeModelsCached(bin?: string): string[] {
  return opencodeModelInfoCached(bin).map((m) => m.id);
}

/**
 * Rich OpenCode model catalog on this Mac: tries `opencode acp` (`initialize` + `session/new`, ~0.6 s, zero tokens) for
 * real display names, sub-provider labels, thinking levels and Build/Plan modes, falling back to `opencode models`.
 * Cached 5 min per binary, deduplicated across concurrent callers, with a 60 s backoff after failed probes.
 */
export async function opencodeLoginModelInfo(opts: { force?: boolean; bin?: string } = {}): Promise<ModelInfo[]> {
  const bin = opts.bin || (await otherAis()).find((o) => o.id === "opencode")?.bin;
  if (!bin) return [];
  const key = opts.bin ? bin : "";
  const changed = changedAt(bin);
  const hit = opencodeModelCache.get(key);
  if (!opts.force && hit && hit.bin === bin && hit.changed === changed && Date.now() - hit.at < OPENCODE_MODELS_TTL_MS) return hit.info;
  const failedAt = opencodeModelFailedAt.get(key);
  if (!opts.force && failedAt !== undefined && Date.now() - failedAt < OPENCODE_MODELS_FAIL_BACKOFF_MS) return hit?.info ?? [];
  const live = opencodeModelInflight.get(key);
  if (live) return live;
  const probeRun = (async (): Promise<ModelInfo[]> => {
    const acp = await probeAcpCatalog(bin, ["acp"], 6_000);
    if (acp.length) return acp;
    const out = await run(bin, ["models"], { timeout: OPENCODE_MODELS_PROBE_MS, env: { ...process.env, PATH: toolPath(bin) } });
    return out.code === 0 ? parseOpencodeModels(out.stdout).map((id) => ({ id })) : [];
  })()
    .then((info) => {
      if (info.length) {
        opencodeModelFailedAt.delete(key);
        opencodeModelCache.set(key, { bin, changed, at: Date.now(), info });
      } else {
        opencodeModelFailedAt.set(key, Date.now());
      }
      return info.length ? info : (hit?.info ?? []);
    })
    .finally(() => {
      if (opencodeModelInflight.get(key) === probeRun) opencodeModelInflight.delete(key);
    });
  opencodeModelInflight.set(key, probeRun);
  return probeRun;
}

export async function opencodeLoginModels(opts: { force?: boolean; bin?: string } = {}): Promise<string[]> {
  return (await opencodeLoginModelInfo(opts)).map((m) => m.id);
}

const acpCatalogCache = new Map<string, { at: number; info: ModelInfo[] }>();
const acpCatalogInflight = new Map<string, Promise<ModelInfo[]>>();
const acpCatalogFailedAt = new Map<string, number>();

export function clearAcpCatalogCache(): void {
  acpCatalogCache.clear();
  acpCatalogFailedAt.clear();
}

export function acpModelInfoCached(key: string): ModelInfo[] {
  return acpCatalogCache.get(key)?.info ?? [];
}

/** Probes other ACP drivers (`cursor`, `pi`, `acp`) locally on This Mac via `initialize` + `session/new` (5-min cached). */
export async function acpLoginModelInfo(inst: ProviderInstance, opts: { force?: boolean } = {}): Promise<ModelInfo[]> {
  let bin = inst.binaryPath;
  let args = inst.launchArgs ?? [];
  if (inst.driver === "cursor") {
    bin = bin || (await otherAis()).find((o) => o.id === "cursor")?.bin;
    args = ["acp", ...args];
  } else if (inst.driver === "acp" && inst.acp?.command) {
    bin = bin || inst.acp.command;
    args = [...(inst.acp.args ?? []), ...args];
  } else {
    return [];
  }
  if (!bin) return [];
  const key = `${inst.driver}:${inst.binaryPath ?? ""}:${args.join("\0")}`;
  const hit = acpCatalogCache.get(key);
  if (!opts.force && hit && Date.now() - hit.at < OPENCODE_MODELS_TTL_MS) return hit.info;
  const failedAt = acpCatalogFailedAt.get(key);
  if (!opts.force && failedAt !== undefined && Date.now() - failedAt < OPENCODE_MODELS_FAIL_BACKOFF_MS) return hit?.info ?? [];
  const live = acpCatalogInflight.get(key);
  if (live) return live;
  const probeRun = probeAcpCatalog(bin, args, 6_000)
    .then((info) => {
      if (info.length) {
        acpCatalogFailedAt.delete(key);
        acpCatalogCache.set(key, { at: Date.now(), info });
      } else {
        acpCatalogFailedAt.set(key, Date.now());
      }
      return info.length ? info : (hit?.info ?? []);
    })
    .finally(() => {
      if (acpCatalogInflight.get(key) === probeRun) acpCatalogInflight.delete(key);
    });
  acpCatalogInflight.set(key, probeRun);
  return probeRun;
}

/**
 * Starts the vendor's sign-in (its browser opens) as a child process. The page checks the sign-in every few seconds until
 * it is done. `home`: the provider's account folder; the sign-in must use it as its runs do, or Claude keeps the sign-in
 * under another Keychain name and the provider stays signed out.
 */
export async function signIn(id: Driver, home?: string): Promise<SignInResult> {
  if (id === "antigravity") {
    const failed = await signInAgy();
    return failed ? { ok: false, ...failed } : { ok: true, message: "Your browser opens. Sign in there, then come back here." };
  }
  const vendor = isCli(id) ? undefined : VENDOR_AIS[id];
  const bin = isCli(id) ? await binFor(id) : vendor && (await otherAis()).find((o) => o.id === id)?.bin;
  if (!bin) return { ok: false, message: MISSING };
  logins.get(id)?.kill();
  loggedIn.delete(id);
  if (id === "claude") clearClaudeModelsCache(home ?? "");
  const child =
    id === "gemini"
      ? geminiLogin(bin)
      : spawn(bin, id === "claude" ? ["auth", "login"] : (vendor?.login ?? ["login"]), { env: folderEnv(id, home, { ...process.env, PATH: toolPath(bin) }), stdio: ["ignore", "pipe", "pipe"] });
  logins.set(id, child);
  const started = await new Promise<boolean>((resolve) => {
    child.once("spawn", () => resolve(true));
    child.on("error", () => resolve(false)); // kept listened to: a late error must not crash the server
  });
  if (!started) {
    logins.delete(id);
    return { ok: false, message: `Couldn't start ${nameOf(id)} sign-in. Try again.` };
  }
  const timer = setTimeout(() => child.kill(), LOGIN_MS);
  const kept: { at: number; ended?: number; code?: number | null; signal?: string | null; out: string } = { at: Date.now(), out: "" };
  lastSignIns.set(id, kept);
  child.on("exit", (code, signal) => {
    clearTimeout(timer);
    if (logins.get(id) === child) logins.delete(id);
    if (code === 0 && vendor) loggedIn.add(id);
    if (code === 0 && id === "claude") clearClaudeModelsCache(home ?? "");
    Object.assign(kept, { ended: Date.now(), code, signal });
  });
  if (id !== "musecode") {
    const note = (d: Buffer) => void (kept.out = (kept.out + d.toString().replace(/(https?:\/\/[^\s?]+)\?\S*/g, "$1?…")).slice(-1500));
    child.stdout?.on("data", note);
    child.stderr?.on("data", note);
    return { ok: true, message: "Your browser opens. Sign in there, then come back here." };
  }
  // Meta's sign-in opens no browser itself: its page is opened here, and the row shows the code to confirm there
  const got = await new Promise<{ page: string; code: string } | null>((resolve) => {
    let out = "";
    const read = (d: Buffer) => {
      out += d.toString();
      const p = museLoginPage(out);
      if (p) resolve(p);
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.on("exit", () => resolve(null));
    setTimeout(() => resolve(null), 30_000);
  });
  if (!got) {
    child.kill();
    return { ok: false, message: `Couldn't start ${nameOf(id)} sign-in. Try again.` };
  }
  spawn("open", [got.page], { stdio: "ignore" }).on("error", () => {});
  return { ok: true, message: `Confirm this code on Meta's page: ${got.code}`, code: got.code };
}

/* ---- connect ---- */

/**
 * Connects one CLI as this account's AI: its sign-in is checked (a signed-in folder is used when the default one is
 * signed out), a real check runs through `mac` (this server's own Mac, the device the Mac app paired here), and only a
 * passing check saves the instance. The first AI that connects becomes the default; a later one never takes it over
 * (the AI step's picker does that). Mints no key.
 */
export async function connectCli(username: string, id: Driver, home = os.homedir(), mac?: string): Promise<ConnectResult> {
  // another AI the Mac app runs: found on this Mac. Its sign-in file not being there never stops the check: the check
  // itself says "not signed in" (plainError), and it is the one that knows
  const found = !isCli(id) && (await otherAis(home)).some((o) => o.id === id);
  const p: Pick<Probe, "found" | "signedIn" | "home"> = isCli(id)
    ? await probe(id, true, home)
    : { found, signedIn: id === "antigravity" ? agySignedIn() : found && VENDOR_AIS[id]?.signedIn(home) ? true : null };
  if (!p.found) return { state: "missing", signedIn: null, answered: null, message: id === "antigravity" ? AGY_MISSING : MISSING };
  // a copy this app downloaded before its pinned release changed: the page installs the current one and connects again
  const agy = id === "antigravity" ? agyInstalled() : null;
  if (agy && agy.version !== AGY_VERSION)
    return { state: "outdated", signedIn: p.signedIn, answered: null, message: `Antigravity ${agy.version} on this computer is older than the ${AGY_VERSION} this app runs. Update it.` };
  if (p.signedIn === false) return { state: "signin", signedIn: false, answered: null, message: "Not signed in yet." };
  // this server's own Mac: a device of this account that is answering now, never the first online one of its Macs
  const device = mac ? deviceOf(mac) : undefined;
  if (!device || device.owner !== username || !isOnline(device.id)) return { state: "mac", signedIn: p.signedIn, answered: null, message: MAC_ONLY };

  const instId = `local-${id}`;
  const cur = ownSettings(username);
  const folder = p.home && !isDefaultHome(id, p.home) ? p.home : undefined;
  // Reconnect with the person's program, model and menu choices only for this same login.
  const existing = cur?.instances.find((i) => i.id === instId && i.driver === id && i.device === device.id && i.home === folder);
  const inst: ProviderInstance = existing
    ? { ...existing, enabled: true }
    : { id: instId, driver: id, name: nameOf(id), enabled: true, device: device.id, ...(folder ? { home: folder } : {}) };
  // the same writer as the Settings page's Add provider: addInstanceTo builds the set, parseSettings checks it.
  // A first AI becomes the default with the first model this login really has (liveModelsFor), not the catalogue's.
  const built = addInstanceTo(cur, inst);
  const models = await liveModelsFor(inst);
  const first = models[0];
  const next = parseSettings(!cur?.default.instance && first ? { ...built, default: { ...built.default, model: first } } : built, username, { trustedFolder: true });

  // the check runs before anything is saved: a failed check leaves the saved set, its default included, as it was
  const checked = next.instances.find((i) => i.id === instId)!;
  const selection = { instance: instId, ...effectiveSelection(next, checked, models) };
  const check = await probeInstance(username, checked, selection);
  if (!check.ok) {
    // today's models refuse an old Codex ("requires a newer version of Codex"): the page installs the current one and connects again
    if (id === "codex" && /requires a newer version|not supported when using Codex|model_not_found/i.test(check.error ?? ""))
      return { state: "outdated", signedIn: p.signedIn, answered: false, ms: check.ms, message: "ChatGPT didn't accept this. Try again later.", raw: check.error };
    // a Gemini or Codex too old for the Mac app's rules is not run (the Mac app's words, ClaudeRequest.swift geminiTooOld
    // and codexTooOld): the page installs the current one the same way
    if ((id === "gemini" || id === "codex") && /too old to run here/i.test(check.error ?? ""))
      return { state: "outdated", signedIn: p.signedIn, answered: false, ms: check.ms, message: `${id === "gemini" ? "Google needs a newer Gemini" : "ChatGPT needs a newer Codex"} than the one on this Mac. Try again.`, raw: check.error };
    const plain = plainError(check.error ?? "");
    if (plain.state === "signin") return { state: "signin", signedIn: false, answered: false, message: plain.message, raw: check.error };
    return { state: plain.state === "plan" ? "plan" : "failed", signedIn: p.signedIn, answered: false, ms: check.ms, message: plain.message, raw: check.error };
  }
  if (!(await saveConnection(username, cur, checked, selection, check))) {
    return { state: "failed", signedIn: p.signedIn, answered: !check.note, ms: check.ms, message: "This provider changed during the test. Check its settings and try again." };
  }
  // a plan at its limit is connected all the same: the message says when it resets
  return { state: "ready", signedIn: p.signedIn, answered: !check.note, ms: check.ms, ...(check.note ? { message: check.note } : {}) };
}

/* ---- Creator Toolset in each CLI ---- */

/** Private, per-app credential. The host gets a helper path, never a key on its command line. */
export const headlessFile = (id: CliId) => path.resolve(env.dataDir, "headless", MCP_NAME + "-" + id + ".json");
export function claudeMcpAdd(port: number): string[] {
  const headersHelper = "cat '" + headlessFile("claude").replaceAll("'", "'\\''") + "'";
  return ["mcp", "add-json", "--scope", "user", MCP_NAME, JSON.stringify({ type: "http", url: `http://127.0.0.1:${port}/api/mcp`, headersHelper })];
}

/** A launch command carries only the path to the credential that Headless access already installed. */
export function projectLaunch(id: CliId, port: number, workspace: string, capture: "links" | "prompts" | "off") {
  const helper = ["scripts/ct-context.mjs", "../../scripts/ct-context.mjs"].map(s => path.resolve(s)).find(f => existsSync(f));
  if (!helper || !existsSync(headlessFile(id))) return undefined;
  const quote = (v: string) => "'" + v.replaceAll("'", "'\\''") + "'";
  const cli = quote(process.execPath) + " " + quote(helper);
  const identity = createHash("sha256").update(JSON.stringify([MCP_NAME, port, workspace, id])).digest("hex").slice(0, 16);
  return [
    `profile="$HOME/.config/creator-toolset/projects/${identity}-$(pwd -P | cksum | cut -d ' ' -f1)"`,
    `${cli} connect "$profile" --client ${id} --root "$PWD" --server http://127.0.0.1:${port} --workspace ${quote(workspace)} --key-file ${quote(headlessFile(id))} --capture ${capture} &&`,
    `${cli} launch "$profile"`,
  ].join("\n");
}

function savePrivate(file: string, contents: string) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  try {
    writeFileSync(tmp, contents, { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}

/** `codex mcp add` for this server: Codex 0.40+ takes an address; the key goes into its config (codexWithKey). */
export const codexMcpAdd = (port: number): string[] => ["mcp", "add", MCP_NAME, "--url", `http://127.0.0.1:${port}/api/mcp`];

/**
 * Codex's config.toml with the key header on this server's entry. `codex mcp add` takes a key only from an
 * environment variable, so it goes in as `http_headers` right under the header.
 */
export function codexWithKey(toml: string, key: string, port?: number): string {
  const lines = toml.split("\n");
  const at = lines.findIndex(l => l.trim() === `[mcp_servers.${MCP_NAME}]`);
  if (at < 0) throw new Error("Codex didn't save the server");
  let updated = false;
  let address = false;
  for (let i = at + 1; i < lines.length && !lines[i]!.trim().startsWith("["); i++) {
    const line = lines[i]!;
    if (port && /^\s*url\s*=/.test(line)) {
      lines[i] = `url = "http://127.0.0.1:${port}/api/mcp"`;
      address = true;
    }
    if (!/^\s*http_headers\s*=/.test(line)) continue;
    const auth = /((?:^|[{,])\s*"?Authorization"?\s*=\s*)"Bearer ctk_[^"]*"/i;
    if (!auth.test(line)) throw new Error("Check the custom headers on this connection before replacing it.");
    lines[i] = line.replace(auth, `$1"Bearer ${key}"`);
    updated = true;
  }
  if (port && !address) throw new Error("Check the address on this connection.");
  if (!updated) lines.splice(at + 1, 0, `http_headers = { Authorization = "Bearer ${key}" }`);
  return lines.join("\n");
}

const reason = (out: Out | null, key: string): string => {
  if (!out) return MISSING;
  const text = (out.stderr || out.stdout || "").trim().slice(0, 300);
  return key ? text.replaceAll(key, "…") : text;
};

/** Writes this server's entry, with `key`, into one CLI. A claude entry refused as existing is removed and added again. */
async function writeEntry(id: CliId, key: string, port: number): Promise<void> {
  if (id === "claude") {
    const first = await runCli("claude", claudeMcpAdd(port), 30_000);
    if (first?.code === 0) return;
    if (first && /already exists/i.test(first.stdout + first.stderr)) {
      // refused by name: only now is the old entry removed, then the new one added
      await runCli("claude", ["mcp", "remove", "--scope", "user", MCP_NAME], 30_000);
      const again = await runCli("claude", claudeMcpAdd(port), 30_000);
      if (again?.code === 0) return;
      throw new Error(reason(again, key));
    }
    throw new Error(reason(first, key));
  }
  if (id === "codex") {
    if (!(await codexSupportsUrl())) throw new Error("Codex needs an update before it can use Creator Toolset.");
    const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml");
    let toml = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (!toml.includes(`[mcp_servers.${MCP_NAME}]`)) {
      const r = await runCli("codex", codexMcpAdd(port), 30_000);
      if (r?.code !== 0) throw new Error(reason(r, key));
      toml = readFileSync(file, "utf8");
    }
    const next = codexWithKey(toml, key, port);
    if (readFileSync(file, "utf8") !== toml) throw new Error("Codex settings changed. Retry the connection.");
    savePrivate(file, next);
    return;
  }
  throw new Error("Creator Toolset isn't added to Gemini CLI in this release.");
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Install on Settings → Headless access: makes `id` a Full key of its own (its earlier one goes, the other apps' keys stay) and
 * writes it into that CLI. `mcpTo` is what the setup file holds now; the returned one lists `id` only once it took the
 * key. Nothing changes when `id` is an old Codex or not found.
 */
export async function addMcp(username: string, id: CliId, mcpTo: CliId[], port: number): Promise<{ result: McpResult; mcpTo: CliId[] }> {
  const user: UserRecord | null = findUser(username);
  if (!user) return { result: { ok: false, added: [], failed: [{ id, message: "Sign in with an account first." }] }, mcpTo };
  if (id === "gemini") return { result: { ok: false, added: [], failed: [{ id, message: "Creator Toolset isn't added to Gemini CLI in this release." }] }, mcpTo };
  const p = await probe(id, true);
  const stop = (message: string): { result: McpResult; mcpTo: CliId[] } => ({ result: { ok: false, added: [], failed: [{ id, message }] }, mcpTo });
  if (!p.found) return stop(`Creator Toolset couldn't be added to ${NAMES[id]}: ${MISSING}`);
  if (id === "codex" && !p.supportsUrl) return stop("Codex needs an update before it can use Creator Toolset.");

  const others = mcpTo.filter((t) => t !== id);
  const earlier = (user.aiKeys ?? []).filter((k) => k.name === NAMES[id]);
  const { id: keyId, key } = newAiKey(user, NAMES[id]);
  try {
    const file = headlessFile(id);
    const pending = file + "." + randomUUID();
    try {
      savePrivate(pending, JSON.stringify({ Authorization: "Bearer " + key }));
      await writeEntry(id, key, port);
      renameSync(pending, file);
    } finally { rmSync(pending, { force: true }); }
  } catch (e) {
    dropAiKey(user, keyId);
    return { result: { ok: false, added: [], failed: [{ id, message: `Creator Toolset couldn't be added to ${NAMES[id]}: ${plainError(errText(e)).message}` }] }, mcpTo: others };
  }
  // the CLI now holds the new key: its earlier ones would only be rows that no longer work
  for (const k of earlier) dropAiKey(user, k.id);
  return { result: { ok: true, added: [id], failed: [] }, mcpTo: [...others, id] };
}

/** Update the copy the computer actually runs. Only the program id comes from the page. */
const bundledApp = (real: string) => /(?:^|\/)([^/]+\.app)\/Contents\//i.exec(real)?.[1];
const packages: Record<CliId, { brew: string; npm: string }> = {
  codex: { brew: "codex", npm: "@openai/codex" },
  claude: { brew: "claude-code", npm: "@anthropic-ai/claude-code" },
  gemini: { brew: "gemini-cli", npm: "@google/gemini-cli" },
};
function packageCommand(id: CliId, manager: UpdateSource["manager"]) {
  const pkg = packages[id];
  return manager === "Homebrew" ? `brew upgrade ${pkg.brew}` : manager === "npm" ? `npm install -g ${pkg.npm}@latest` : undefined;
}

export function updateSource(id: UpdateId, bin: string, real = bin): UpdateSource {
  const skipped = bundledApp(real);
  if (skipped) return { manager: "App", skipped };
  if (id === "antigravity" || (id === "gemini" && bin === geminiBin()) ||
      (id === "codex" && bin === path.join(localBin(), id) && real === bin)) return { manager: "Creator Toolset" };
  if (/\/(Cellar|Caskroom)\//.test(real)) return { manager: "Homebrew" };
  if (isCli(id) && real.includes(`/node_modules/${packages[id].npm}/`)) return { manager: "npm" };
  return { manager: "Vendor" };
}

export async function updateCli(id: UpdateId): Promise<UpdateResult> {
  const name = nameOf(id);
  const success = { ok: true, message: `${name} is updated.` };
  if (id === "antigravity") {
    const installed = agyInstalled();
    if (!installed) return { ok: false, message: "Install Antigravity from Providers to manage its updates." };
    const r = installed.version === AGY_VERSION ? success : await installCli(id);
    const after = agyInstalled()?.version;
    return { ...r, manager: "Creator Toolset", before: installed.version, after };
  }
  shellSaid.clear();
  if (isCli(id)) forgetCli(id);
  const bin = isCli(id) ? (await probe(id, true)).bin : (await otherAis()).find((a) => a.id === id)?.bin;
  if (!bin) return { ok: false, category: "missing", message: MISSING };
  const real = safeReal(bin) ?? bin;
  const v = await versionOut(bin);
  const info = { ...updateSource(id, bin, real), before: v.code === 0 ? parseVersion(v.stdout || v.stderr) : undefined };
  if (info.skipped) return { ...info, ok: true, message: `Update ${info.skipped} to update ${name}.` };
  const vendor = VENDOR_AIS[id];
  if (vendor && bin !== vendor.bin(os.homedir())) return { ...info, ok: false, category: "updater", message: `Update ${name} with its original installer.` };
  if (vendor || info.manager === "Creator Toolset") {
    versions.delete(bin);
    if (id === "codex") codexUrl = undefined;
    const r = await installCli(id);
    if (!r.ok) return { ...info, ...r, category: "updater" };
    return verifyUpdate(id, bin, info);
  }

  const env = { ...process.env, PATH: toolPath(bin) };
  const command = isCli(id) ? packageCommand(id, info.manager) : undefined;
  let packageDir: string | undefined;
  if (isCli(id) && command) {
    const brew = info.manager === "Homebrew";
    const source = await run("/bin/zsh", ["-lc", brew ? "brew --prefix" : "npm root -g"], { env, timeout: 10_000 });
    const root = source.stdout.trim().split("\n").at(-1) ?? "";
    const dir = safeReal(root) ?? root;
    const pkg = packages[id];
    const roots = brew ? ["Cellar", "Caskroom"].map((folder) => path.join(dir, folder, pkg.brew)) : [path.join(dir, pkg.npm)];
    packageDir = roots.find((p) => real.startsWith(p + "/"));
    if (source.code !== 0 || !path.isAbsolute(dir) || !packageDir)
      return { ...info, ok: false, category: "verification", message: `Could not confirm that ${info.manager} manages this copy of ${name}. Use its original installer.` };
  } else if (id === "codex" || id === "gemini") {
    return { ...info, ok: true, skipped: "Use the original installer", message: `Update ${name} with its original installer.` };
  }
  const out = command
    ? await run("/bin/zsh", ["-lc", command], { env, timeout: STEP_MS })
    : await run(bin, [id === "opencode" ? "upgrade" : "update"], { env, timeout: STEP_MS });
  shellSaid.clear();
  versions.delete(bin);
  if (isCli(id)) forgetCli(id);
  if (id === "codex") codexUrl = undefined;
  if (id === "claude") clearClaudeModelsCache();
  if (id === "opencode") clearOpencodeModelsCache();
  if (out.code !== 0) return { ...info, ok: false, category: out.code === null ? "timeout" : "updater", message: `${name} didn't update. Try its own updater.`, raw: tailOf(out) };
  return verifyUpdate(id, bin, info, packageDir);
}

async function verifyUpdate(id: UpdateId, bin: string, info: UpdateSource & { before?: string }, packageDir?: string): Promise<UpdateResult> {
  const name = nameOf(id);
  versions.delete(bin);
  const active = isCli(id) ? await binFor(id) : (await otherAis()).find((a) => a.id === id)?.bin;
  const real = active && (safeReal(active) ?? active);
  if (!active || !real || (packageDir ? !real.startsWith(packageDir + "/") : real !== (safeReal(bin) ?? bin)))
    return { ...info, ok: false, category: "verification", message: `The active copy of ${name} changed. Check its version.` };
  versions.delete(active);
  const out = await versionOut(active);
  if (out.code !== 0) return { ...info, ok: false, category: "verification", message: `${name} didn't start after updating. Reinstall it.` };
  const after = parseVersion(out.stdout || out.stderr);
  const beforeVersion = versionNumbers(info.before ?? "");
  const afterVersion = versionNumbers(after ?? "");
  if (!afterVersion.length || olderThan(afterVersion, beforeVersion))
    return { ...info, after, ok: false, category: "verification", message: `Could not verify the new version of ${name}.` };
  if (id === "codex" && !(await probe(id, true)).supportsUrl) return { ...info, after, ok: false, category: "verification", message: "Codex updated, but it is still too old for this." };
  const current = beforeVersion.length && !olderThan(beforeVersion, afterVersion);
  return { ...info, ok: true, after, message: current ? `${name} is already up to date.` : `${name} is updated.` };
}
