// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantWork } from "@contracts/assistant";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { WorkCards } from "./WorkCards";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const show = (work: AssistantWork[]) => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<MemoryRouter><WorkCards work={work} /></MemoryRouter>));
  return host;
};

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

describe("WorkCards stop control", () => {
  it("shows Stop only on running edit cards and posts to /api/editor/:id/stop", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method });
      return new Response("{}");
    }));

    const el = show([
      { id: "edit:e1", kind: "edit", title: "Tiny tumbles — Video 1", detail: "The Editor is working on it", href: "/editor/e1", status: "running" },
      { id: "edit:e2", kind: "edit", title: "Tiny tumbles — Video 2", detail: "Done", href: "/editor/e2", status: "done" },
      { id: "edit:e3", kind: "edit", title: "Tiny tumbles — Video 3", detail: "Stopped", href: "/editor/e3", status: "stopped" },
      { id: "job:j1", kind: "workshop", title: "Workshop", detail: "Running", href: "/workshop", status: "running" },
    ]);

    const btns = [...el.querySelectorAll("button")];
    expect(btns.map((b) => b.textContent)).toEqual(["Stop"]);

    await act(async () => {
      btns[0]!.click();
    });
    expect(calls).toEqual([{ url: "/api/editor/e1/stop", method: "POST" }]);
    expect(btns[0]!.textContent).toBe("Stopping");
    expect(btns[0]!.disabled).toBe(true);
  });

  it("re-enables Stop and shows the error when stopping fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Already finished" }), { status: 409 })));
    const el = show([
      { id: "edit:e1", kind: "edit", title: "Tiny tumbles — Video 1", href: "/editor/e1", status: "running" },
    ]);
    const btn = el.querySelector("button")!;
    await act(async () => {
      btn.click();
    });
    expect(btn.textContent).toBe("Stop");
    expect(btn.disabled).toBe(false);
    expect(el.textContent).toContain("Already finished");
  });
});
