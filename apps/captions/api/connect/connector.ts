import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { env } from "../lib/env";
import { BrokerError, currentOrigin, renewTunnel } from "./broker";
import { connectState, revokeConnectState, saveConnectState } from "./state";

// The tunnel's byte carrier: cloudflared, a pinned release, run by this server as a child process. It connects out to
// Cloudflare and routes the tunnel hostname to this server's loopback origin, so nothing listens on the network. The
// binary is downloaded once into the data folder and its SHA-256 is checked before it is installed, the same
// pinned-runtime pattern as api/ffmpeg-runtime.ts. CT_CLOUDFLARED_PATH overrides it (tests, or a box that has its own).

export const CLOUDFLARED_VERSION = "2026.10.7";
const RELEASE = `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/`;

// process.platform-process.arch → release file and its SHA-256 (the digests on the release page). Darwin ships a .tgz.
export interface Pin {
  file: string;
  sha256: string;
  tgz: boolean;
}
export const PINNED: Record<string, Pin> = {
  "linux-x64": { file: "cloudflared-linux-amd64", sha256: "1f99fb518b83dec2ba8d870a7cc991d82a77e6196295a3d2754ba17ab9f91872", tgz: false },
  "linux-arm64": { file: "cloudflared-linux-arm64", sha256: "3df43aedc9ff291d1735b5cb576cb97e0b157488796db2e32b28aecabb445775", tgz: false },
  "darwin-x64": { file: "cloudflared-darwin-amd64.tgz", sha256: "02f3edfd87684dd5b705607688e4eb4b323f6e777b81e7b3a85af556aa356848", tgz: true },
  "darwin-arm64": { file: "cloudflared-darwin-arm64.tgz", sha256: "3586ccf397e98e5f437e60e7c307ca6ac463e110580503af8bb8e6f9ebf831bd", tgz: true },
};

const execFileAsync = promisify(execFile);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Checks the bytes against the pin and installs the binary at `dest` (atomic rename). Refuses on any mismatch. */
export async function installVerified(bytes: Buffer, pin: Pin, dest: string): Promise<void> {
  if (sha256(bytes) !== pin.sha256) throw new Error("cloudflared checksum mismatch: not installed");
  const dir = path.dirname(dest);
  mkdirSync(dir, { recursive: true });
  const work = mkdtempSync(path.join(dir, ".cf-"));
  try {
    const bin = path.join(work, "cloudflared");
    if (pin.tgz) {
      const archive = path.join(work, "archive.tgz");
      writeFileSync(archive, bytes);
      await execFileAsync("tar", ["-xzf", archive, "-C", work]);
    } else {
      writeFileSync(bin, bytes);
    }
    chmodSync(bin, 0o755);
    renameSync(bin, dest);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * The path of a verified cloudflared, downloading it on first use. An installed file is trusted as is, because it can
 * only get there through installVerified. ponytail: no re-hash on every start; add one if the data folder is shared.
 */
export async function ensureCloudflared(fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<string> {
  const override = process.env.CT_CLOUDFLARED_PATH;
  if (override) {
    if (!existsSync(override)) throw new Error(`CT_CLOUDFLARED_PATH does not exist: ${override}`);
    return override;
  }
  const dest = path.join(env.dataDir, "runtime", "cloudflared");
  if (existsSync(dest)) return dest;
  const key = `${process.platform}-${process.arch}`;
  const pin = PINNED[key];
  if (!pin) throw new Error(`no pinned cloudflared for ${key}`);
  const res = await fetchImpl(RELEASE + pin.file, { redirect: "follow", signal });
  if (!res.ok) throw new Error(`cloudflared download failed: HTTP ${res.status}`);
  await installVerified(Buffer.from(await res.arrayBuffer()), pin, dest);
  return dest;
}

// The supervisor. One loop per server: it runs cloudflared with the tunnel token, and when it exits for any reason
// other than a stop, it starts it again after a backoff (1 s, doubling to 30 s; back to 1 s after a run of a minute).
let run: Promise<void> | null = null;
let child: ChildProcess | null = null;
let stopping = false;
let installing: AbortController | undefined;
let starts = 0;
let wake: (() => void) | null = null;

export function connectorStatus(): { running: boolean; pid: number | null; starts: number } {
  return { running: run !== null && !stopping, pid: child?.pid ?? null, starts };
}

/**
 * The tunnel goes with the server: on SIGTERM or SIGINT (the Mac app stopping its server, Ctrl-C) cloudflared is told to
 * stop as well, and then the signal does what it would have done anyway. Without this it ran on with no server behind it.
 */
let hooked = false;
function stopWithServer(): void {
  if (hooked) return;
  hooked = true;
  process.once("exit", () => child?.kill("SIGTERM"));
  for (const sig of ["SIGTERM", "SIGINT"] as const)
    process.once(sig, () => {
      child?.kill("SIGTERM");
      process.kill(process.pid, sig);
    });
}

/**
 * The broker releases a tunnel that has been down a while (the computer slept, or was off) and makes a new one when the
 * computer asks. So the computer asks: when the tunnel starts, then every few minutes (a wake from sleep lands on the
 * next ask). A new token is saved and cloudflared is restarted on it; a computer the account removed is unlinked here
 * too. Anything else (the broker unreachable, an older broker) keeps the saved tunnel and asks again next time.
 */
export const RENEW_EVERY = 5 * 60_000;
let renewTimer: ReturnType<typeof setTimeout> | undefined;
let asking: AbortController | undefined;
let retryDelay = 1_000;

function scheduleRenewal(delay: number): void {
  if (stopping || !run) return;
  clearTimeout(renewTimer);
  renewTimer = setTimeout(() => void renewNow(), delay);
  renewTimer.unref?.();
}

function nextRetry(): number {
  const delay = retryDelay;
  retryDelay = Math.min(30_000, retryDelay * 2);
  return delay;
}

export async function renewNow(): Promise<void> {
  if (asking) return;
  const s = connectState();
  // Unlink stops the supervisor explicitly. A missing file while running can just be a disconnected disk.
  if (!s) return scheduleRenewal(nextRetry());
  const request = new AbortController();
  asking = request;
  const currentLink = () => {
    const now = connectState();
    return asking === request && now?.computerId === s.computerId && now.owner === s.owner &&
      now.brokerUrl === s.brokerUrl && now.tunnelToken === s.tunnelToken ? now : null;
  };
  let delay = RENEW_EVERY;
  try {
    const token = await renewTunnel(s, AbortSignal.any([request.signal, AbortSignal.timeout(90_000)]));
    const now = currentLink();
    if (!now) return;
    if (token && (token !== now.tunnelToken || now.origin !== currentOrigin(now))) {
      saveConnectState({ ...now, origin: currentOrigin(now), tunnelToken: token });
    }
    if (token && token !== now.tunnelToken) {
      console.log("connector: the broker gave this computer a new tunnel; restarting it");
      child?.kill("SIGTERM");
      wake?.();
    }
    retryDelay = 1_000;
  } catch (e) {
    if (!currentLink()) return;
    if (e instanceof BrokerError && e.code === "unknown_computer") {
      console.warn("connector: this computer was removed from the account; unlinking");
      revokeConnectState();
      await stopConnector();
    } else if (!(e instanceof BrokerError) || e.status >= 500) {
      // A lost renewal response can leave the saved token unusable. Retry with a fresh proof.
      delay = nextRetry();
    }
  } finally {
    if (asking === request) {
      asking = undefined;
      scheduleRenewal(delay);
    }
  }
}

/** Starts the tunnel of a linked computer. Does nothing when this computer is not linked or already running. */
export function startConnector(): void {
  const s = connectState();
  if (!s?.tunnelToken || run) return;
  stopWithServer();
  stopping = false;
  retryDelay = 1_000;
  void renewNow();
  const current: Promise<void> = supervise()
    .catch((e: unknown) => console.error("connector:", e instanceof Error ? e.message : e))
    .finally(() => {
      if (run === current) run = null;
    });
  run = current;
}

async function supervise(): Promise<void> {
  let bin: string | undefined;
  let delay = 1_000;
  while (!stopping) {
    const token = connectState()?.tunnelToken; // read on every start: a renew may have replaced it
    if (!token) {
      await pause(delay);
      delay = Math.min(delay * 2, 30_000);
      continue;
    }
    if (!bin) {
      installing = new AbortController();
      try {
        bin = await ensureCloudflared(fetch, AbortSignal.any([installing.signal, AbortSignal.timeout(90_000)]));
      } catch (error) {
        if (stopping) return;
        console.warn("connector: installation failed, retrying", error instanceof Error ? error.message : error);
        await pause(delay);
        delay = Math.min(delay * 2, 30_000);
        continue;
      } finally {
        installing = undefined;
      }
      continue; // re-read the token after the download, including any renewal during it
    }
    const began = Date.now();
    // The token goes in the environment, not in argv (argv shows in `ps`). Only PATH is passed on, not the server's env.
    const p = spawn(bin, ["tunnel", "--no-autoupdate", "run"], {
      env: { PATH: process.env.PATH ?? "", TUNNEL_TOKEN: token },
      stdio: ["ignore", "ignore", "inherit"],
    });
    child = p;
    starts++;
    await new Promise<void>((resolve) => {
      p.once("exit", () => resolve());
      p.once("error", () => resolve());
    });
    child = null;
    if (stopping) return;
    if (Date.now() - began > 60_000) delay = 1_000;
    console.warn(`connector: cloudflared stopped, starting again in ${delay} ms`);
    await pause(delay);
    delay = Math.min(delay * 2, 30_000);
  }
}

// A pause that stopConnector can cut short.
const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      wake = null;
      resolve();
    }
    wake = done;
  });

/** Stops the tunnel: SIGTERM, SIGKILL after 10 s, and no restart. Resolves once the process is gone. */
export async function stopConnector(): Promise<void> {
  stopping = true;
  installing?.abort();
  asking?.abort();
  asking = undefined;
  clearTimeout(renewTimer);
  renewTimer = undefined;
  wake?.();
  const p = child;
  if (p && p.exitCode === null && p.signalCode === null) {
    const gone = new Promise<void>((resolve) => p.once("exit", () => resolve()));
    p.kill("SIGTERM");
    const killer = setTimeout(() => p.kill("SIGKILL"), 10_000);
    await gone;
    clearTimeout(killer);
  }
  // run clears itself when the supervisor has returned. Clearing it here would let a start during a stop (say, while a
  // download is still pending) run a second supervisor, and a child nobody tracks would outlive unlink.
  await run;
}

/** Unlink on this computer: stop the tunnel and forget the link. The broker's record is removed by its own unlink route. */
export async function unlinkConnector(): Promise<void> {
  await stopConnector();
  saveConnectState(null);
}
