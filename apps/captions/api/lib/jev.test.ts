import type { TypeSafeClient } from "@typesafe-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearJevClients, jevClient, MAX_JEV_CLIENTS } from "./jev";

afterEach(() => {
  clearJevClients();
});

describe("jevClient bounded LRU cache", () => {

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
