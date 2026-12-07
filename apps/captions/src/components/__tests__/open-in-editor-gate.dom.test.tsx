// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantMedia } from "@contracts/assistant";
import { useChatMode } from "@/lib/chat-mode";
import { useFeedback } from "@/lib/review-feedback";
import {
  MaterializeConfirmDialog,
  MaterializeGuardCard,
  MATERIALIZE_BODY,
  MATERIALIZE_TITLE,
} from "../MaterializeConfirmDialog";
import { VideoCards } from "../assistant/VideoCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  document.body.innerHTML = "";
  useFeedback.setState({ count: null, current: null, on: false, slot: null, rev: 0 });
  useChatMode.setState({ on: false, page: true, bare: false });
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

function findLink(label: string): HTMLAnchorElement | undefined {
  return [...document.querySelectorAll<HTMLAnchorElement>("a")].find(
    (a) => a.textContent?.trim() === label,
  );
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location">{`${loc.pathname}${loc.search}`}</div>;
}

describe("Open in Editor Materialization Gate (T11)", () => {
  it("symbolic unmaterialized version: click opens confirm prompt -> Cancel sends 0 POSTs -> Confirm POSTs /materialize, polls running -> ready, calls onReady", async () => {
    vi.useFakeTimers();
    const calls: Array<{ method: string; url: string }> = [];
    let statusCalls = 0;

    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ method, url });

      if (url === "/api/editor/edit-xmas/drafts/v1/materialize" && method === "POST") {
        return Response.json(
          { status: "running", jobId: 101, editId: "edit-xmas", variant: "v1", editorHref: "/editor/edit-xmas/v1" },
          { status: 202 },
        );
      }
      if (url === "/api/editor/edit-xmas/drafts/v1/materialize/status" && method === "GET") {
        statusCalls += 1;
        return Response.json(
          statusCalls === 1
            ? {
                status: "running",
                jobId: 101,
                progress: "Baking papercraft overlay…",
                editId: "edit-xmas",
                variant: "v1",
                editorHref: "/editor/edit-xmas/v1",
              }
            : {
                status: "ready",
                jobId: 101,
                editId: "edit-xmas",
                variant: "v1",
                editorHref: "/editor/edit-xmas/v1",
              },
        );
      }
      return new Response(null, { status: 404 });
    });

    const onReady = vi.fn();
    function TriggerHarness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open in Editor
          </button>
          <MaterializeConfirmDialog
            open={open}
            target={{ kind: "draft", editId: "edit-xmas", variant: "v1" }}
            onClose={() => setOpen(false)}
            onReady={(href) => {
              setOpen(false);
              onReady(href);
            }}
          />
        </>
      );
    }

    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(<TriggerHarness />));
    await flushMicrotasks();

    // 1. Click Open in Editor -> confirmation prompt renders
    await act(async () => findButton("Open in Editor")!.click());
    await flushMicrotasks();
    expect(document.body.textContent).toContain(MATERIALIZE_TITLE);
    expect(document.body.textContent).toContain(MATERIALIZE_BODY);

    // 2. Cancel -> 0 POSTs, dialog closes, onReady not called
    await act(async () => findButton("Cancel")!.click());
    await flushMicrotasks();
    expect(calls).toEqual([]);
    expect(onReady).not.toHaveBeenCalled();

    // 3. Click Open in Editor again -> Confirm -> POST /materialize -> poll running -> ready -> onReady("/editor/...")
    await act(async () => findButton("Open in Editor")!.click());
    await flushMicrotasks();
    const confirmBtn = findButton("Prepare & Open in Editor");
    expect(confirmBtn).toBeDefined();
    await act(async () => confirmBtn!.click());
    await flushMicrotasks();

    expect(document.body.textContent).toContain("Splitting into editable tracks…");
    expect(document.body.textContent).toContain("Baking papercraft overlay…");
    expect(onReady).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await flushMicrotasks();

    expect(calls).toEqual([
      { method: "POST", url: "/api/editor/edit-xmas/drafts/v1/materialize" },
      { method: "GET", url: "/api/editor/edit-xmas/drafts/v1/materialize/status" },
      { method: "GET", url: "/api/editor/edit-xmas/drafts/v1/materialize/status" },
    ]);
    expect(onReady).toHaveBeenCalledWith("/editor/edit-xmas/v1");
  });

  it("already-running 2nd-pass (materializing: true on VideoCard): skips confirm prompt, attaches straight to live progress, and navigates on ready", async () => {
    vi.useFakeTimers();
    const calls: Array<{ method: string; url: string }> = [];
    let statusCalls = 0;

    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ method, url });

      if (url === "/api/editor/edit-p2/drafts/v1/materialize" && method === "POST") {
        return Response.json(
          { status: "running", jobId: 77, editId: "edit-p2", variant: "v1", editorHref: "/editor/edit-p2/v1" },
          { status: 202 },
        );
      }
      if (url === "/api/editor/edit-p2/drafts/v1/materialize/status" && method === "GET") {
        statusCalls += 1;
        return Response.json(
          statusCalls === 1
            ? {
                status: "running",
                jobId: 77,
                progress: "Building multi-track timeline…",
                editId: "edit-p2",
                variant: "v1",
                editorHref: "/editor/edit-p2/v1",
              }
            : {
                status: "ready",
                jobId: 77,
                editId: "edit-p2",
                variant: "v1",
                editorHref: "/editor/edit-p2/v1",
              },
        );
      }
      return new Response(null, { status: 404 });
    });

    const media: AssistantMedia[] = [
      {
        id: "review:asset-p2:1",
        kind: "video",
        title: "Christmas Video 3 · Draft 1",
        src: "/api/review/assets/asset-p2/v/1/play",
        href: "/review/asset-p2?v=1",
        cut: {
          asset: "asset-p2",
          n: 1,
          editor: "/editor/edit-p2/v1",
          symbolic: {
            generator: "unified_canvas",
            materialized: false,
            manifestRef: "drafts/v1.manifest.json",
            editId: "edit-p2",
            variant: "v1",
            materializing: true,
          },
        },
      },
    ];

    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/review/asset-p2?v=1"]}>
          <VideoCards media={media} />
          <LocationProbe />
        </MemoryRouter>,
      );
    });
    await flushMicrotasks();

    // Clicking "Open in Editor" intercepts navigation, skips confirmation button, and attaches straight to running progress
    const openEditorLink = findLink("Open in Editor");
    expect(openEditorLink).toBeDefined();
    await act(async () => openEditorLink!.click());
    await flushMicrotasks();

    expect(findButton("Prepare & Open in Editor")).toBeUndefined();
    expect(document.body.textContent).toContain("Splitting into editable tracks…");
    expect(document.body.textContent).toContain("Building multi-track timeline…");
    const statusCard = document.querySelector('[role="status"]');
    expect(statusCard?.textContent).toContain("Christmas Video 3");
    expect(statusCard?.textContent).toContain("Draft 1");
    expect(statusCard?.textContent).not.toContain("Christmas Video 3 · Draft 1");
    expect(document.querySelector('[data-testid="location"]')?.textContent).toBe("/review/asset-p2?v=1");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await flushMicrotasks();

    expect(calls).toEqual([
      { method: "POST", url: "/api/editor/edit-p2/drafts/v1/materialize" },
      { method: "GET", url: "/api/editor/edit-p2/drafts/v1/materialize/status" },
      { method: "GET", url: "/api/editor/edit-p2/drafts/v1/materialize/status" },
    ]);
    expect(document.querySelector('[data-testid="location"]')?.textContent).toBe("/editor/edit-p2/v1");
  });

  it("direct /editor/:id/:draft guard (MaterializeGuardCard): blocks NLE mount until user confirms -> materializes -> unlocks editor", async () => {
    vi.useFakeTimers();
    const calls: Array<{ method: string; url: string }> = [];
    let statusCalls = 0;

    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ method, url });

      if (url === "/api/editor/edit-direct/drafts/v1/materialize" && method === "POST") {
        return Response.json(
          { status: "running", jobId: 205, editId: "edit-direct", variant: "v1", editorHref: "/editor/edit-direct/v1" },
          { status: 202 },
        );
      }
      if (url === "/api/editor/edit-direct/drafts/v1/materialize/status" && method === "GET") {
        statusCalls += 1;
        return Response.json(
          statusCalls === 1
            ? {
                status: "running",
                jobId: 205,
                progress: "Verifying parity gate…",
                editId: "edit-direct",
                variant: "v1",
                editorHref: "/editor/edit-direct/v1",
              }
            : {
                status: "ready",
                jobId: 205,
                editId: "edit-direct",
                variant: "v1",
                editorHref: "/editor/edit-direct/v1",
              },
        );
      }
      return new Response(null, { status: 404 });
    });

    const nleMountSpy = vi.fn();
    function MockNleEditor() {
      nleMountSpy();
      return <div data-testid="nle-editor-unlocked">NLE Timeline Ready</div>;
    }

    function DirectEditorRoute() {
      const [materialized, setMaterialized] = useState(false);
      if (!materialized) {
        return (
          <MaterializeGuardCard
            target={{ kind: "draft", editId: "edit-direct", variant: "v1" }}
            backHref="/review/asset-direct?v=1"
            backLabel="Back to Review"
            onReady={() => setMaterialized(true)}
          />
        );
      }
      return <MockNleEditor />;
    }

    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/editor/edit-direct/v1"]}>
          <Routes>
            <Route path="/editor/:id/:draft" element={<DirectEditorRoute />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await flushMicrotasks();

    // Guard blocks NLE mount while unmaterialized
    expect(nleMountSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="nle-editor-unlocked"]')).toBeNull();
    expect(host.textContent).toContain(MATERIALIZE_TITLE);
    expect(host.textContent).toContain(MATERIALIZE_BODY);
    expect(host.querySelector<HTMLAnchorElement>('a[href="/review/asset-direct?v=1"]')?.textContent).toBe("Back to Review");

    // Confirm -> POST /materialize -> running -> ready -> unlocks NLE editor
    const confirmBtn = findButton("Prepare & Open in Editor");
    expect(confirmBtn).toBeDefined();
    await act(async () => confirmBtn!.click());
    await flushMicrotasks();

    expect(nleMountSpy).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Splitting into editable tracks…");
    expect(host.textContent).toContain("Verifying parity gate…");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await flushMicrotasks();

    expect(calls).toEqual([
      { method: "POST", url: "/api/editor/edit-direct/drafts/v1/materialize" },
      { method: "GET", url: "/api/editor/edit-direct/drafts/v1/materialize/status" },
      { method: "GET", url: "/api/editor/edit-direct/drafts/v1/materialize/status" },
    ]);
    expect(nleMountSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="nle-editor-unlocked"]')?.textContent).toBe("NLE Timeline Ready");
  });
});
