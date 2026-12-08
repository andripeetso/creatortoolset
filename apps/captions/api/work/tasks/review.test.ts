import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "work-task-review-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const stubJs = path.join(dir, "ignore-term.mjs");
const stubFfmpeg = path.join(dir, "ignore-term.sh");
const pidFile = path.join(dir, "child.pid");
writeFileSync(
  stubJs,
  `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`,
);
writeFileSync(stubFfmpeg, `#!/bin/sh\nexec "${process.execPath}" "${stubJs}"\n`);
chmodSync(stubFfmpeg, 0o755);

vi.mock("../../ffmpeg-runtime", async (real) => {
  const actual = await real<typeof import("../../ffmpeg-runtime")>();
  return { ...actual, ffmpegCommand: () => stubFfmpeg };
});

const { terminateChild, transcodeProxy } = await import("./review");

describe("review transcode child termination", () => {
  it("escalates SIGTERM to SIGKILL when a child ignores SIGTERM, and skips SIGKILL if it exits first", async () => {
    vi.useFakeTimers();
    try {
      const stubborn = Object.assign(new EventEmitter(), {
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        signals: [] as string[],
        kill(sig?: NodeJS.Signals | number) {
          this.signals.push(String(sig));
          return true;
        },
      });
      terminateChild(stubborn, 200);
      expect(stubborn.signals).toEqual(["SIGTERM"]);
      vi.advanceTimersByTime(199);
      expect(stubborn.signals).toEqual(["SIGTERM"]);
      vi.advanceTimersByTime(1);
      expect(stubborn.signals).toEqual(["SIGTERM", "SIGKILL"]);

      const cooperativeEmitter = new EventEmitter();
      const cooperative = Object.assign(cooperativeEmitter, {
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        signals: [] as string[],
        kill(sig?: NodeJS.Signals | number) {
          this.signals.push(String(sig));
          if (sig === "SIGTERM") {
            this.signalCode = "SIGTERM";
            cooperativeEmitter.emit("exit", null, "SIGTERM");
          }
          return true;
        },
      });
      terminateChild(cooperative, 200);
      vi.advanceTimersByTime(500);
      expect(cooperative.signals).toEqual(["SIGTERM"]);

      const alreadyExited = Object.assign(new EventEmitter(), {
        exitCode: 0 as number | null,
        signalCode: null as NodeJS.Signals | null,
        signals: [] as string[],
        kill(sig?: NodeJS.Signals | number) {
          this.signals.push(String(sig));
          return true;
        },
      });
      terminateChild(alreadyExited, 200);
      vi.advanceTimersByTime(500);
      expect(alreadyExited.signals).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("transcodeProxy still sends SIGKILL after rejecting on abort when child ignores SIGTERM", async () => {
    const ac = new AbortController();
    const run = transcodeProxy("in.mov", path.join(dir, "out.mp4"), 10, 30, undefined, ac.signal, 150);

    // Wait until the spawned child has installed its SIGTERM handler and written its PID.
    let pid = 0;
    await vi.waitFor(() => {
      pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(pid).toBeGreaterThan(0);
    });

    ac.abort();
    await expect(run).rejects.toThrow("Aborted");

    // Child ignored SIGTERM; SIGKILL must still arrive after the 150ms grace window.
    await vi.waitFor(
      () => {
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") alive = false;
        }
        expect(alive).toBe(false);
      },
      { timeout: 3000, interval: 25 },
    );
  });
});
