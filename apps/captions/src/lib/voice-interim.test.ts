import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { interimWords } from "./voice-interim";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("interimWords: one pass in flight, stopped at once", () => {

  it("rests after a pass as long as the pass took", async () => {
    const run = vi.fn(() => new Promise<string | null>((r) => setTimeout(() => r("x"), 5000)));
    const s = interimWords(run, vi.fn(), 1000);
    await vi.advanceTimersByTimeAsync(1000 + 5000); // first pass: starts at 1 s, takes 5 s
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4500); // resting until 11 s
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);
    s.stop();
  });

  it("a failed pass shows nothing and the next tick tries again", async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValue("again");
    const show = vi.fn();
    const s = interimWords(run, show, 1000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith("again");
    s.stop();
  });

  it("null shows nothing for that tick", async () => {
    const show = vi.fn();
    const s = interimWords(async () => null, show, 1000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(show).not.toHaveBeenCalled();
    s.stop();
  });
});
