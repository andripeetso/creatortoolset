// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MaterializeConfirmDialog,
  MaterializeGuardCard,
  MATERIALIZE_BODY,
  MATERIALIZE_TITLE,
} from "./MaterializeConfirmDialog";
import type { MaterializeTarget } from "@/lib/materialize";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flushMicrotasks = () =>
  act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });

function findButton(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === label,
  );
}

function mountDialog(props: {
  open?: boolean;
  target?: MaterializeTarget | null;
  alreadyRunning?: boolean;
  onClose?: () => void;
  onReady?: (href: string) => void;
} = {}) {
  const onClose = props.onClose ?? vi.fn();
  const onReady = props.onReady ?? vi.fn();
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const target: MaterializeTarget | null =
    props.target === undefined ? { kind: "draft", editId: "e1", variant: "v1" } : props.target;
  act(() => {
    root!.render(
      <MaterializeConfirmDialog
        open={props.open ?? true}
        target={target}
        alreadyRunning={props.alreadyRunning}
        onClose={onClose}
        onReady={onReady}
      />,
    );
  });
  return { onClose, onReady };
}

describe("MaterializeConfirmDialog", () => {
  it("Cancel closes the dialog without POSTing /materialize", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const { onClose, onReady } = mountDialog();
    await flushMicrotasks();

    expect(document.body.textContent).toContain(MATERIALIZE_TITLE);
    expect(document.body.textContent).toContain(MATERIALIZE_BODY);

    const cancelBtn = findButton("Cancel");
    expect(cancelBtn).toBeDefined();
    await act(async () => cancelBtn!.click());
    await flushMicrotasks();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onReady).not.toHaveBeenCalled();
  });

  it("Confirm POSTs /materialize, polls /materialize/status (running -> ready), and calls onReady", async () => {
    vi.useFakeTimers();
    const calls: Array<{ method: string; url: string }> = [];
    let statusCalls = 0;

    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ method, url });

      if (url === "/api/editor/e1/drafts/v1/materialize" && method === "POST") {
        return Response.json(
          { status: "running", jobId: 42, editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" },
          { status: 202 },
        );
      }
      if (url === "/api/editor/e1/drafts/v1/materialize/status" && method === "GET") {
        statusCalls += 1;
        if (statusCalls === 1) {
          return Response.json({
            status: "running",
            jobId: 42,
            progress: "Extracting audio stems…",
            editId: "e1",
            variant: "v1",
            editorHref: "/editor/e1/v1",
          });
        }
        return Response.json({
          status: "ready",
          jobId: 42,
          editId: "e1",
          variant: "v1",
          editorHref: "/editor/e1/v1",
        });
      }
      return new Response(null, { status: 404 });
    });

    const { onReady } = mountDialog();
    await flushMicrotasks();

    const confirmBtn = findButton("Prepare & Open in Editor");
    expect(confirmBtn).toBeDefined();
    await act(async () => confirmBtn!.click());
    await flushMicrotasks();

    expect(document.body.textContent).toContain("Splitting into editable tracks…");
    expect(document.body.textContent).toContain("Extracting audio stems…");
    expect(onReady).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await flushMicrotasks();

    expect(calls).toEqual([
      { method: "POST", url: "/api/editor/e1/drafts/v1/materialize" },
      { method: "GET", url: "/api/editor/e1/drafts/v1/materialize/status" },
      { method: "GET", url: "/api/editor/e1/drafts/v1/materialize/status" },
    ]);
    expect(onReady).toHaveBeenCalledWith("/editor/e1/v1");
  });

  it("alreadyRunning skips confirmation prompt and immediately tracks progress until ready", async () => {
    vi.useFakeTimers();
    const calls: Array<{ method: string; url: string }> = [];
    let statusCalls = 0;

    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ method, url });

      if (url === "/api/review/assets/a1/v/2/materialize" && method === "POST") {
        return Response.json(
          { status: "running", jobId: 9, editId: "e9", variant: "v1", editorHref: "/editor/e9/v1" },
          { status: 202 },
        );
      }
      if (url === "/api/editor/e9/drafts/v1/materialize/status" && method === "GET") {
        statusCalls += 1;
        return Response.json({
          status: statusCalls === 1 ? "running" : "ready",
          progress: statusCalls === 1 ? "Baking overlay clip 1/2…" : undefined,
          editId: "e9",
          variant: "v1",
          editorHref: "/editor/e9/v1",
        });
      }
      return new Response(null, { status: 404 });
    });

    const { onReady } = mountDialog({
      target: { kind: "review", assetId: "a1", version: 2 },
      alreadyRunning: true,
    });
    await flushMicrotasks();

    expect(findButton("Prepare & Open in Editor")).toBeUndefined();
    expect(document.body.textContent).toContain("Splitting into editable tracks…");
    expect(document.body.textContent).toContain("Baking overlay clip 1/2…");
    expect(onReady).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await flushMicrotasks();

    expect(calls).toEqual([
      { method: "POST", url: "/api/review/assets/a1/v/2/materialize" },
      { method: "GET", url: "/api/editor/e9/drafts/v1/materialize/status" },
      { method: "GET", url: "/api/editor/e9/drafts/v1/materialize/status" },
    ]);
    expect(onReady).toHaveBeenCalledWith("/editor/e9/v1");
  });

  it("shows error state with Retry and Keep watching in Review, and retries cleanly", async () => {
    let attempts = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url === "/api/editor/e1/drafts/v1/materialize" && method === "POST") {
        attempts += 1;
        if (attempts === 1) {
          return Response.json({ error: "FFmpeg worker busy" }, { status: 500 });
        }
        return Response.json(
          { status: "ready", editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" },
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    });

    const { onReady } = mountDialog();
    await flushMicrotasks();

    await act(async () => findButton("Prepare & Open in Editor")!.click());
    await flushMicrotasks();

    expect(document.body.textContent).toContain("FFmpeg worker busy");
    expect(findButton("Keep watching in Review")).toBeDefined();
    const retryBtn = findButton("Retry");
    expect(retryBtn).toBeDefined();
    expect(onReady).not.toHaveBeenCalled();

    await act(async () => retryBtn!.click());
    await flushMicrotasks();

    expect(attempts).toBe(2);
    expect(onReady).toHaveBeenCalledWith("/editor/e1/v1");
  });

  it("aborts polling cleanly when closed mid-flight", async () => {
    vi.useFakeTimers();
    let statusCalls = 0;

    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url === "/api/editor/e1/drafts/v1/materialize" && method === "POST") {
        return Response.json(
          { status: "running", jobId: 7, editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" },
          { status: 202 },
        );
      }
      if (url === "/api/editor/e1/drafts/v1/materialize/status" && method === "GET") {
        statusCalls += 1;
        return Response.json({ status: "running", editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" });
      }
      return new Response(null, { status: 404 });
    });

    const { onClose, onReady } = mountDialog();
    await flushMicrotasks();

    await act(async () => findButton("Prepare & Open in Editor")!.click());
    await flushMicrotasks();
    expect(statusCalls).toBe(1);

    await act(async () => findButton("Cancel")!.click());
    await flushMicrotasks();
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await flushMicrotasks();
    expect(statusCalls).toBe(1);
    expect(onReady).not.toHaveBeenCalled();
  });
});

describe("MaterializeGuardCard", () => {
  it("renders confirm card with Back to Review link and calls onReady after materializing", async () => {
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/editor/e1/drafts/v1/materialize" && init?.method === "POST") {
        return Response.json({ status: "ready", editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" });
      }
      return new Response(null, { status: 404 });
    });

    const onReady = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <MemoryRouter>
          <MaterializeGuardCard
            target={{ kind: "draft", editId: "e1", variant: "v1" }}
            backHref="/review/a1?v=1"
            backLabel="Back to Review"
            onReady={onReady}
          />
        </MemoryRouter>,
      );
    });
    await flushMicrotasks();

    expect(host.textContent).toContain(MATERIALIZE_TITLE);
    expect(host.textContent).toContain(MATERIALIZE_BODY);
    const backLink = host.querySelector<HTMLAnchorElement>('a[href="/review/a1?v=1"]');
    expect(backLink?.textContent).toBe("Back to Review");

    await act(async () => findButton("Prepare & Open in Editor")!.click());
    await flushMicrotasks();

    expect(onReady).toHaveBeenCalledWith("/editor/e1/v1");
  });

  it("auto-attaches when alreadyRunning is true", async () => {
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/editor/e1/drafts/v1/materialize" && init?.method === "POST") {
        return Response.json({ status: "ready", editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" });
      }
      return new Response(null, { status: 404 });
    });

    const onReady = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <MemoryRouter>
          <MaterializeGuardCard
            target={{ kind: "draft", editId: "e1", variant: "v1" }}
            alreadyRunning
            backHref="/editor/e1"
            onReady={onReady}
          />
        </MemoryRouter>,
      );
    });
    await flushMicrotasks();

    expect(onReady).toHaveBeenCalledWith("/editor/e1/v1");
  });

  it("stops polling cleanly if materialization is cancelled (unmaterialized) and formats numeric progress", async () => {
    vi.useFakeTimers();
    let polls = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/editor/e1/drafts/v1/materialize" && init?.method === "POST") {
        return Response.json({ status: "running", jobId: 7, editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" }, { status: 202 });
      }
      if (url === "/api/editor/e1/drafts/v1/materialize/status") {
        polls += 1;
        if (polls === 1) {
          return Response.json({ status: "running", progress: 0.5, editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" });
        }
        return Response.json({ status: "unmaterialized", editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" });
      }
      return new Response(null, { status: 404 });
    });

    const { onReady } = mountDialog({ alreadyRunning: true });
    await flushMicrotasks();
    expect(document.body.textContent).toContain("50%");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await flushMicrotasks();

    expect(document.body.textContent).toContain("Preparation was cancelled");
    expect(onReady).not.toHaveBeenCalled();

    // Verify no further polling occurs after termination
    const countAfterCancel = polls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(polls).toBe(countAfterCancel);
  });

  it("uses the unified EditorLoader studio visuals (sweeping mini-timeline + progress bar) while running", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/editor/e1/drafts/v1/materialize" && init?.method === "POST") {
        return Response.json(
          { status: "running", jobId: 12, editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" },
          { status: 202 },
        );
      }
      if (url === "/api/editor/e1/drafts/v1/materialize/status") {
        return Response.json({
          status: "running",
          progress: "Extracting audio stems…",
          editId: "e1",
          variant: "v1",
          editorHref: "/editor/e1/v1",
        });
      }
      return new Response(null, { status: 404 });
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <MemoryRouter>
          <MaterializeGuardCard
            target={{ kind: "draft", editId: "e1", variant: "v1" }}
            alreadyRunning
            backHref="/review/a1?v=1"
            backLabel="Back to Review"
            editName="Costa Rica Vlog 2"
            draftLabel="Draft 1"
            onReady={vi.fn()}
          />
        </MemoryRouter>,
      );
    });
    await flushMicrotasks();

    const status = host.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    expect(status?.querySelector(".editor-playhead-sweep")).not.toBeNull();
    expect(status?.querySelector(".editor-loader-sweep")).not.toBeNull();
    expect(host.textContent).toContain("Costa Rica Vlog 2");
    expect(host.textContent).toContain("Draft 1");
    expect(host.textContent).toContain("Splitting into editable tracks…");
    expect(host.textContent).toContain("Extracting audio stems…");
    expect(host.querySelector<HTMLAnchorElement>('a[href="/review/a1?v=1"]')?.textContent).toBe("Back to Review");
  });

  it("does not abort polling or swallow errors when alreadyRunning flips false mid-run", async () => {
    vi.useFakeTimers();
    let statusCalls = 0;
    let postCalls = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/editor/e1/drafts/v1/materialize" && init?.method === "POST") {
        postCalls += 1;
        return Response.json(
          { status: "running", jobId: 19, editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" },
          { status: 202 },
        );
      }
      if (url === "/api/editor/e1/drafts/v1/materialize/status") {
        statusCalls += 1;
        if (statusCalls === 1) {
          return Response.json({
            status: "running",
            progress: "Encoding baked overlay…",
            editId: "e1",
            variant: "v1",
            editorHref: "/editor/e1/v1",
          });
        }
        return Response.json({
          status: "failed",
          error: "Audio parity check failed",
          editId: "e1",
          variant: "v1",
          editorHref: "/editor/e1/v1",
        });
      }
      return new Response(null, { status: 404 });
    });

    const onClose = vi.fn();
    const onReady = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    const renderWith = (alreadyRunning: boolean) => {
      act(() => {
        root!.render(
          <MaterializeConfirmDialog
            open
            target={{ kind: "draft", editId: "e1", variant: "v1" }}
            alreadyRunning={alreadyRunning}
            onClose={onClose}
            onReady={onReady}
          />,
        );
      });
    };

    renderWith(true);
    await flushMicrotasks();
    expect(document.body.textContent).toContain("Preparing for the Editor");
    expect(document.body.textContent).not.toContain(MATERIALIZE_TITLE);
    expect(document.body.textContent).toContain("Encoding baked overlay…");

    // Simulate live SSE update clearing materializing=false before the next status poll resolves
    renderWith(false);
    await flushMicrotasks();
    expect(document.body.textContent).toContain("Encoding baked overlay…");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await flushMicrotasks();

    expect(postCalls).toBe(1);
    expect(document.body.textContent).toContain("Could not prepare for the Editor");
    expect(document.body.textContent).toContain("Audio parity check failed");
    expect(onReady).not.toHaveBeenCalled();
  });

  it("REM-16: waitForMaterialize retries up to 3 consecutive transient 502s and succeeds; fails immediately on 404", async () => {
    const { waitForMaterialize } = await import("@/lib/materialize");
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      if (calls <= 3) return new Response("Bad Gateway", { status: 502 });
      return Response.json({ status: "ready", editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" });
    });

    const p = waitForMaterialize("e1", "v1", { pollMs: 500 });
    for (let i = 0; i < 3; i++) {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(500);
    }
    const res = await p;
    expect(calls).toBe(4);
    expect(res.status).toBe("ready");

    // 404 is permanent -> fails immediately with 1 call (no retry)
    let badCalls = 0;
    vi.stubGlobal("fetch", async () => {
      badCalls += 1;
      return Response.json({ error: "Draft not found" }, { status: 404 });
    });
    await expect(waitForMaterialize("e1", "v1", { pollMs: 500 })).rejects.toThrow("Draft not found");
    expect(badCalls).toBe(1);
  });

  it("REM-16: waitForMaterialize wakes immediately on SSE editor topic without waiting for pollMs", async () => {
    const { waitForMaterialize } = await import("@/lib/materialize");
    vi.useFakeTimers();

    // Minimal EventSource stub to drive sync.ts SSE topic delivery
    const listeners = new Map<string, Array<(e: MessageEvent) => void>>();
    class FakeEventSource {
      static CLOSED = 2;
      readyState = 1;
      onerror: (() => void) | null = null;
      addEventListener(type: string, fn: (e: MessageEvent) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      }
      close() {}
    }
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("BroadcastChannel", undefined);
    const { startSync, stopSync } = await import("@/lib/sync");
    stopSync();
    startSync();

    let statusCalls = 0;
    vi.stubGlobal("fetch", async () => {
      statusCalls += 1;
      return Response.json(
        statusCalls === 1
          ? { status: "running", progress: "Working…", editId: "e1", variant: "v1" }
          : { status: "ready", editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" },
      );
    });

    const p = waitForMaterialize("e1", "v1", { pollMs: 30_000 });
    await flushMicrotasks();
    expect(statusCalls).toBe(1);

    // Emit SSE "change" for topic "editor" -> should wake waitForMaterialize without advancing 30s timer
    for (const fn of listeners.get("change") ?? []) {
      fn({ data: JSON.stringify({ seq: 1, topic: "editor", origin: null }) } as MessageEvent);
    }
    const res = await p;
    expect(res.status).toBe("ready");
    expect(statusCalls).toBe(2);
    stopSync();
  });
});

