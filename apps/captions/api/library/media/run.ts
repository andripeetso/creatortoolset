import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ffmpegCommand } from "../../ffmpeg-runtime";

/** The abort signal of the job a call runs for (withSignal): every process spawnKillable starts under it dies with it. */
const jobSignalStore = new AsyncLocalStorage<AbortSignal>();
/** Returns the active job AbortSignal from withSignal(), or undefined when none is bound. */
export const jobSignal = (): AbortSignal | undefined => jobSignalStore.getStore();
/** Runs `work` with `signal` as its job's: a process it starts (ffmpeg, ffprobe) is killed when the signal aborts. */
export const withSignal = <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> => jobSignalStore.run(signal, work);

/** The processes spawnKillable started that are still alive. */
const alive = new Set<ChildProcess>();
const KILL_AFTER_MS = 5000;

/** Registers a spawned child process in `alive` until its `'close'` event fires (or `'error'` if spawn failed before `p.pid`). */
export function trackProcess<T extends ChildProcess>(p: T): T {
  alive.add(p);
  const untrack = () => {
    alive.delete(p);
  };
  p.once("close", untrack);
  p.once("error", () => {
    if (!p.pid) untrack();
  });
  return p;
}

/**
 * spawn() for a media process: when the job's signal (withSignal) aborts, it gets SIGTERM, then SIGKILL after 5 s.
 * Throws at once when the signal already aborted, so a job taken back between two steps starts no next one.
 */
export function spawnKillable(cmd: string, args: string[]): ChildProcessWithoutNullStreams {
  const signal = jobSignalStore.getStore();
  signal?.throwIfAborted();
  const p = trackProcess(spawn(cmd, args));
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const kill = () => {
    p.kill("SIGTERM");
    killTimer = setTimeout(() => p.exitCode === null && p.signalCode === null && p.kill("SIGKILL"), KILL_AFTER_MS);
    killTimer.unref();
  };
  const done = () => {
    if (killTimer) clearTimeout(killTimer);
    signal?.removeEventListener("abort", kill);
  };
  signal?.addEventListener("abort", kill, { once: true });
  p.once("close", done);
  p.once("error", () => {
    if (!p.pid) done();
  });
  return p;
}

/** Kills every process spawnKillable started that is still alive, at once (this process is about to exit). */
export function killProcesses(): void {
  for (const p of alive) p.kill("SIGKILL");
}

/** Waits until every process spawnKillable started has ended, or `ms` passed; true when none is left. */
export async function processesGone(ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; alive.size && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  return alive.size === 0;
}

/** Default heavy transcode concurrency: scales with host cores (at least 2), env-overridable via FFMPEG_CONCURRENCY. */
export const defaultFfmpegConcurrency = (): number => Math.max(2, Math.floor(os.cpus().length / 2));

const heavyLimit = (): number => {
  const raw = Number(process.env.FFMPEG_CONCURRENCY);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : defaultFfmpegConcurrency();
};

const fastLimit = (): number => {
  const raw = Number(process.env.FFMPEG_FAST_CONCURRENCY);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : Math.max(4, heavyLimit() * 2);
};

// Heavy transcode pool (proxies, blurs, long encodes) vs. fast media pool (probes, thumbnails, single frames, audio extracts).
// Separating the two ensures heavy transcodes never block interactive UI frame/thumb extraction.
let running = 0;
const waiting: (() => void)[] = [];
let quick = 0;
const quickWaiting: (() => void)[] = [];

const abortError = (signal: AbortSignal): unknown =>
  signal.reason ?? Object.assign(new Error("The operation was aborted"), { name: "AbortError" });

function waitForSlot(queue: (() => void)[], signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const grant = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const idx = queue.indexOf(grant);
      if (idx !== -1) queue.splice(idx, 1);
      reject(abortError(signal!));
    };
    queue.push(grant);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Runs short, interactive media work (thumbnails, single frames, probes) in the dedicated fast pool. */
export async function fastMediaSlot<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const sig = signal ?? jobSignalStore.getStore();
  if (sig?.aborted) throw abortError(sig);
  if (quick < fastLimit()) quick++;
  else await waitForSlot(quickWaiting, sig);
  try {
    return await work();
  } finally {
    const next = quickWaiting.shift();
    if (next) next();
    else quick--;
  }
}

/** Runs heavy media transcodes in the bounded heavy pool (`FFMPEG_CONCURRENCY`, default max(2, floor(cpus/2))). */
export async function heavyMediaSlot<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const sig = signal ?? jobSignalStore.getStore();
  if (sig?.aborted) throw abortError(sig);
  if (running < heavyLimit()) running++;
  else await waitForSlot(waiting, sig); // the releasing run hands its slot over: `running` stays counted
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/**
 * Runs `work` (one ffmpeg process) in the server-wide limit; for a caller that spawns ffmpeg itself to read its output.
 * `soon`: short work a person waits to see (thumbs, single frames) uses the dedicated fast pool, never behind heavy transcodes.
 */
export function ffmpegSlot<T>(work: () => Promise<T>, soon = false, signal?: AbortSignal): Promise<T> {
  return soon ? fastMediaSlot(work, signal) : heavyMediaSlot(work, signal);
}

/** One ffmpeg run; stderr's tail is the error. Callers pass the arguments after the global flags. */
export function ffmpeg(args: string[], soon = false): Promise<void> {
  return ffmpegSlot(() => run(args), soon);
}

function run(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawnKillable(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args]);
    let err = "";
    p.stderr.on("data", (d) => (err = (err + d.toString()).slice(-2000)));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `ffmpeg exited ${code}`))));
  });
}

/** FFmpeg 7+ ("no decoder found") and 6.1 ("Decoder (codec none) not found"): e.g. an iPhone spatial audio track (apac). */
export const NO_DECODER = /(?:no decoder found|decoder\b.*\bnot found)/i;

/** Writes a derivative under its final name only when complete: a temp file, then a rename over the old one. */
export async function atomically(out: string, write: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = `${out}.${randomUUID()}.part${path.extname(out)}`; // unique per call; the extension keeps ffmpeg's muxer guess right
  try {
    await write(tmp);
    await rename(tmp, out);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/** ffmpeg writes `out` through a temp file (see atomically). `args` are the inputs and options, without the output. */
export function ffmpegTo(out: string, args: string[], soon = false): Promise<void> {
  return atomically(out, (tmp) => ffmpeg([...args, tmp], soon));
}

/**
 * Unified helper for callers outside `api/library/media` (e.g. voice-mix) to run ffmpeg atomically to an output path
 * through the bounded media pool and abortable process registry.
 */
export function runMediaTo(outPath: string, args: string[], opts?: boolean | { soon?: boolean }): Promise<void> {
  const soon = typeof opts === "boolean" ? opts : !!opts?.soon;
  return ffmpegTo(outPath, args, soon);
}

/**
 * Unified helper for callers (e.g. MCP frame extraction) that capture stdout bytes from a short ffmpeg invocation
 * through the bounded media pool, with optional timeout abort via `withSignal`.
 */
export function runMediaBuffer(args: string[], opts?: { soon?: boolean; timeoutMs?: number }): Promise<Buffer> {
  const soon = opts?.soon ?? true;
  const timeoutMs = opts?.timeoutMs;
  const hasHideBanner = args.includes("-hide_banner");
  const fullArgs = hasHideBanner ? args : ["-hide_banner", "-loglevel", "error", "-nostdin", ...args];

  const exec = () =>
    new Promise<Buffer>((resolve, reject) => {
      const p = spawnKillable(ffmpegCommand(), fullArgs);
      const chunks: Buffer[] = [];
      let err = "";
      p.stdout.on("data", (d: Buffer) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
      p.stderr.on("data", (d) => (err = (err + d.toString()).slice(-2000)));
      p.on("error", reject);
      p.on("close", (code) =>
        code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(err.trim() || `ffmpeg exited ${code}`)),
      );
    });

  return ffmpegSlot(async () => {
    if (!timeoutMs || timeoutMs <= 0) return exec();
    const ac = new AbortController();
    const parentSignal = jobSignalStore.getStore();
    const onParentAbort = () => ac.abort(parentSignal?.reason);
    if (parentSignal) {
      if (parentSignal.aborted) ac.abort(parentSignal.reason);
      else parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => ac.abort(new Error(`Media command timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    try {
      return await withSignal(ac.signal, exec);
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }, soon);
}

export interface MediaToolResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

/**
 * Unified helper for callers outside `api/library/media` (audio-qc, look, symbolic, materialize)
 * to run raw media CLI invocations through the bounded media pool with timeout and AbortSignal support.
 */
export function runMediaTool(
  args: string[],
  opts?: {
    soon?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    captureStdout?: boolean;
    maxStderrBytes?: number;
    onStderrChunk?: (chunk: string) => void;
  },
): Promise<MediaToolResult> {
  const signal = opts?.signal ?? jobSignalStore.getStore();
  if (signal?.aborted) {
    return Promise.resolve({ code: null, stdout: Buffer.alloc(0), stderr: "", timedOut: false, aborted: true });
  }
  const soon = opts?.soon ?? true;
  const timeoutMs = opts?.timeoutMs;
  const maxStderrBytes = opts?.maxStderrBytes ?? 4000;

  return ffmpegSlot(
    () =>
      new Promise<MediaToolResult>((resolve, reject) => {
        if (signal?.aborted) {
          resolve({ code: null, stdout: Buffer.alloc(0), stderr: "", timedOut: false, aborted: true });
          return;
        }
        let p: ChildProcess;
        try {
          p = trackProcess(
            spawn(ffmpegCommand(), args, {
              stdio: ["ignore", opts?.captureStdout ? "pipe" : "ignore", "pipe"],
            }),
          );
        } catch (err) {
          reject(err);
          return;
        }

        const out: Buffer[] = [];
        let stderr = "";
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let killTimer: ReturnType<typeof setTimeout> | null = null;

        const terminate = () => {
          if (killTimer) return;
          try {
            p.kill("SIGTERM");
          } catch {
            /* already exited */
          }
          killTimer = setTimeout(() => {
            if (p.exitCode === null && p.signalCode === null) {
              try {
                p.kill("SIGKILL");
              } catch {
                /* already exited */
              }
            }
          }, 1500);
          killTimer.unref?.();
        };

        const cleanup = () => {
          if (timer) clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          signal?.removeEventListener("abort", onAbort);
        };

        const finish = (res: MediaToolResult) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(res);
        };

        const onAbort = () => {
          aborted = true;
          terminate();
        };

        const timer =
          timeoutMs && timeoutMs > 0
            ? setTimeout(() => {
                timedOut = true;
                terminate();
              }, timeoutMs)
            : null;
        timer?.unref?.();

        signal?.addEventListener("abort", onAbort, { once: true });

        if (opts?.captureStdout && p.stdout) {
          p.stdout.on("data", (d: Buffer) => out.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
        }
        p.stderr?.on("data", (d: Buffer) => {
          const text = d.toString("utf8");
          stderr = (stderr + text).slice(-maxStderrBytes);
          opts?.onStderrChunk?.(text);
        });
        p.on("error", (err) => {
          if (p.pid || settled) return;
          settled = true;
          cleanup();
          reject(err);
        });
        p.on("close", (code) => {
          finish({
            code,
            stdout: opts?.captureStdout ? Buffer.concat(out) : Buffer.alloc(0),
            stderr,
            timedOut,
            aborted,
          });
        });
      }),
    soon,
    signal,
  ).catch((err) => {
    if (signal?.aborted) {
      return { code: null, stdout: Buffer.alloc(0), stderr: "", timedOut: false, aborted: true };
    }
    throw err;
  });
}

/**
 * Runs an isolated media command inside `workdir` with a scrubbed environment (zero app secrets/tokens),
 * bounded by `heavyMediaSlot`, with hard timeout and AbortSignal cancellation.
 */
export async function runScrubbedMediaTool(
  args: string[],
  opts: { workdir: string; timeoutMs: number; signal?: AbortSignal },
): Promise<{ stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    TMPDIR: opts.workdir,
    HOME: opts.workdir,
    LANG: "C.UTF-8",
  };
  return heavyMediaSlot(
    () =>
      new Promise<{ stderr: string }>((resolve, reject) => {
        if (opts.signal?.aborted) {
          reject(opts.signal.reason ?? new Error("aborted"));
          return;
        }
        const child = trackProcess(
          spawn(ffmpegCommand(), ["-nostdin", "-hide_banner", ...args], {
            cwd: opts.workdir,
            env,
            stdio: ["ignore", "ignore", "pipe"],
          }),
        );
        let stderr = "";
        let settled = false;
        let termReason: Error | null = null;
        let killTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          opts.signal?.removeEventListener("abort", onAbort);
          if (err) reject(err);
          else resolve({ stderr });
        };
        const killChild = (reason: Error) => {
          if (!termReason) termReason = reason;
          if (killTimer) return;
          // Settle with the abort or timeout reason even when kill throws or 'close' never comes: the job must not hang
          const giveUp = () => finish(termReason ?? undefined);
          try {
            child.kill("SIGTERM");
          } catch {
            giveUp();
            return;
          }
          killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {
                /* ignore */
              }
            }
            // 'close' normally settles first (finish clears this timer); the fallback covers a child that never closes
            killTimer = setTimeout(giveUp, 1000);
            killTimer.unref();
          }, 2000);
          killTimer.unref();
        };
        const onAbort = () =>
          killChild(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error("Sandbox media process aborted"));
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => killChild(new Error(`Sandbox media process timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs);
        timer.unref?.();

        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          if (stderr.length > 32_000) stderr = stderr.slice(-16_000);
        });
        child.on("error", (err) => {
          if (!child.pid) finish(termReason ?? err);
        });
        child.on("close", (code) => {
          if (termReason) finish(termReason);
          else if (code === 0) finish();
          else {
            const tail = stderr.trim().split(/\r?\n/).slice(-4).join(" | ");
            finish(new Error(`Sandbox media process exited ${code}: ${tail || "unknown error"}`));
          }
        });
      }),
    opts.signal,
  );
}

/** A JSON file written whole or not at all. Its temp name is its own: two writers of one file at once (two computers'
 *  results for one edit, api/work/result.ts) never rename each other's temp away. */
export { writeJsonAtomic } from "../../lib/write-json";
