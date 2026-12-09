import { EventEmitter } from "node:events";
import os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runScrubbedMediaTool } from "./run";

vi.mock("node:child_process", async (real) => ({ ...(await real<typeof import("node:child_process")>()), spawn: vi.fn() }));

/** A child that never exits on its own; `kill` is the test's to shape. */
function fakeChild(kill: (signal: string) => void) {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stderr: new EventEmitter(),
    kill: vi.fn(kill),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  return child;
}

const run = (signal: AbortSignal) => runScrubbedMediaTool(["-i", "input.mp4"], { workdir: os.tmpdir(), timeoutMs: 60_000, signal });

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(spawn).mockReset();
});

describe("runScrubbedMediaTool stop paths", () => {
  it("rejects promptly with the abort reason when kill throws", async () => {
    fakeChild(() => {
      throw new Error("kill EPERM");
    });
    const ac = new AbortController();
    const reason = new Error("user stopped the render");
    const p = run(ac.signal);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    ac.abort(reason);
    await expect(p).rejects.toBe(reason);
  });

  it("settles through the fallback when 'close' never fires after SIGTERM and SIGKILL", async () => {
    vi.useFakeTimers();
    const child = fakeChild(() => {});
    const ac = new AbortController();
    const reason = new Error("user stopped the render");
    const p = run(ac.signal);
    const settled = vi.fn();
    p.then(settled, settled);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    ac.abort(reason);

    await vi.advanceTimersByTimeAsync(1999);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    await expect(p).rejects.toBe(reason);
  });
});
