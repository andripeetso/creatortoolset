// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThisMacState } from "./ThisMacSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const topicHandlers = vi.hoisted(() => new Map<string, Set<() => void>>());
const connectionHandlers = vi.hoisted(() => new Set<() => void>());
const sseConnected = vi.hoisted(() => ({ value: true }));
const posted = vi.hoisted(() => [] as string[]);

vi.mock("@/lib/sync", () => ({
  onTopic: (topic: string, fn: () => void) => {
    let set = topicHandlers.get(topic);
    if (!set) topicHandlers.set(topic, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  },
  onConnection: (fn: () => void) => {
    connectionHandlers.add(fn);
    return () => connectionHandlers.delete(fn);
  },
  connected: () => sseConnected.value,
}));

vi.mock("@/lib/auth", () => ({
  useAuth: (sel: (s: { me: { username: string } | null }) => unknown) => sel({ me: { username: "tester" } }),
}));

vi.mock("@/lib/mac-record", () => ({
  postToApp: (msg: string) => {
    posted.push(msg);
  },
}));

const { THIS_MAC_FALLBACK_POLL_MS, useThisMac } = await import("./ThisMacSection");

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function Harness({ on, onValue }: { on: boolean; onValue: (v: ThisMacState | null) => void }) {
  const state = useThisMac(on);
  onValue(state);
  return null;
}

const sampleState = (overrides: Partial<ThisMacState> = {}): ThisMacState => ({
  answer: "",
  aiOn: true,
  running: 0,
  lastError: null,
  notice: null,
  paired: true,
  problem: null,
  servers: [],
  ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers();
  posted.length = 0;
  topicHandlers.clear();
  connectionHandlers.clear();
  sseConnected.value = true;
  localStorage.clear();
  delete document.documentElement.dataset.macThisMac;
  delete document.documentElement.dataset.macThisPush;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  delete document.documentElement.dataset.macThisMac;
  delete document.documentElement.dataset.macThisPush;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useThisMac", () => {
  it("does not poll or subscribe when off", async () => {
    let latest: ThisMacState | null = null;
    await act(async () => {
      root!.render(<Harness on={false} onValue={(v) => (latest = v)} />);
    });
    expect(latest).toBeNull();
    expect(posted).toEqual([]);
    expect(topicHandlers.get("devices")?.size ?? 0).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(THIS_MAC_FALLBACK_POLL_MS * 3);
    });
    expect(posted).toEqual([]);
  });

  it("relies on push events (mac-this, SSE topics, focus, reconnect) with no polling when push is advertised", async () => {
    document.documentElement.dataset.macThisMac = "1";
    document.documentElement.dataset.macThisPush = "1";
    let latest: ThisMacState | null = null;

    await act(async () => {
      root!.render(<Harness on={true} onValue={(v) => (latest = v)} />);
    });
    // Initial state ask on open
    expect(posted).toEqual(["thismac-state"]);

    // Advance well past fallback interval: zero polling occurs
    await act(async () => {
      vi.advanceTimersByTime(THIS_MAC_FALLBACK_POLL_MS * 4);
    });
    expect(posted).toEqual(["thismac-state"]);

    // Pushed mac-this event updates state immediately
    const pushed = sampleState({ shares: true, push: true });
    await act(async () => {
      window.dispatchEvent(new CustomEvent<ThisMacState>("mac-this", { detail: pushed }));
    });
    expect(latest).toEqual(pushed);

    // SSE devices and setup topics trigger refreshes
    await act(async () => {
      topicHandlers.get("devices")?.forEach((fn) => fn());
      topicHandlers.get("setup")?.forEach((fn) => fn());
    });
    expect(posted).toHaveLength(3);

    // Window focus and SSE reconnect trigger refreshes
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      connectionHandlers.forEach((fn) => fn());
    });
    expect(posted).toHaveLength(5);
  });

  it("falls back to slower polling only when push is unavailable and stops polling once a pushed payload arrives", async () => {
    document.documentElement.dataset.macThisMac = "1";
    await act(async () => {
      root!.render(<Harness on={true} onValue={() => {}} />);
    });
    expect(posted).toEqual(["thismac-state"]);

    // No aggressive 3 s polling
    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    expect(posted).toHaveLength(1);

    // Slower fallback interval fires at THIS_MAC_FALLBACK_POLL_MS
    await act(async () => {
      vi.advanceTimersByTime(THIS_MAC_FALLBACK_POLL_MS);
    });
    expect(posted).toHaveLength(2);

    // Once a pushed event arrives with push: true, the fallback poll timer is cleared
    await act(async () => {
      window.dispatchEvent(new CustomEvent<ThisMacState>("mac-this", { detail: sampleState({ shares: false, push: true }) }));
    });
    const countAfterPush = posted.length;
    await act(async () => {
      vi.advanceTimersByTime(THIS_MAC_FALLBACK_POLL_MS * 3);
    });
    expect(posted).toHaveLength(countAfterPush);
  });
});
