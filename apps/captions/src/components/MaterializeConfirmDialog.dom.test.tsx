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
});

