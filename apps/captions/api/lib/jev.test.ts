import type { TypeSafeClient } from "@typesafe-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearJevClients, jevClient, MAX_JEV_CLIENTS } from "./jev";

afterEach(() => {
  clearJevClients();
});

describe("jevClient bounded LRU cache", () => {
  it("reuses a cached client for the same key", () => {
    const make = vi.fn((key: string) => ({ key }) as unknown as TypeSafeClient);
    const a1 = jevClient("k1", 4, make);
    const a2 = jevClient("k1", 4, make);
    expect(a1).toBe(a2);
    expect(make).toHaveBeenCalledTimes(1);
  });

  it("evicts the least-recently-used key when exceeding max and promotes hits", () => {
    const make = vi.fn((key: string) => ({ key }) as unknown as TypeSafeClient);
    const k1 = jevClient("k1", 3, make);
    const k2 = jevClient("k2", 3, make);
    const k3 = jevClient("k3", 3, make);
    // Hit k1 so k2 becomes the least-recently-used key
    expect(jevClient("k1", 3, make)).toBe(k1);
    expect(make).toHaveBeenCalledTimes(3);

    // Adding k4 evicts k2, keeping k1, k3, k4
    jevClient("k4", 3, make);
    expect(jevClient("k1", 3, make)).toBe(k1);
    expect(jevClient("k3", 3, make)).toBe(k3);
    expect(make).toHaveBeenCalledTimes(4);

    // k2 was evicted, so asking for it creates a new instance
    const k2New = jevClient("k2", 3, make);
    expect(k2New).not.toBe(k2);
    expect(make).toHaveBeenCalledTimes(5);
  });

  it("defaults to a bounded capacity of 64 keys", () => {
    expect(MAX_JEV_CLIENTS).toBe(64);
    const make = vi.fn((key: string) => ({ key }) as unknown as TypeSafeClient);
    for (let i = 0; i < MAX_JEV_CLIENTS + 5; i++) {
      jevClient(`key-${i}`, undefined, make);
    }
    expect(make).toHaveBeenCalledTimes(MAX_JEV_CLIENTS + 5);
    // Most recent 64 keys are still cached
    jevClient(`key-${MAX_JEV_CLIENTS + 4}`, undefined, make);
    expect(make).toHaveBeenCalledTimes(MAX_JEV_CLIENTS + 5);
    // Oldest key was evicted
    jevClient("key-0", undefined, make);
    expect(make).toHaveBeenCalledTimes(MAX_JEV_CLIENTS + 6);
  });
});
