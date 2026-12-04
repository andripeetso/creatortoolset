// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantWork } from "@contracts/assistant";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { WorkCards, servedWork } from "./WorkCards";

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

  it("resets Stopping back to Stop when the same card id stops and restarts", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    const runningCard: AssistantWork = { id: "edit:e1", kind: "edit", title: "Tiny tumbles — Video 1", href: "/editor/e1", status: "running" };
    const el = show([runningCard]);
    await act(async () => {
      el.querySelector("button")!.click();
    });
    expect(el.querySelector("button")!.textContent).toBe("Stopping");
    expect(el.querySelector("button")!.disabled).toBe(true);

    act(() => root!.render(<MemoryRouter><WorkCards work={[{ ...runningCard, status: "stopped" }]} /></MemoryRouter>));
    expect(el.querySelector("button")).toBeNull();

    act(() => root!.render(<MemoryRouter><WorkCards work={[runningCard]} /></MemoryRouter>));
    const restarted = el.querySelector("button")!;
    expect(restarted.textContent).toBe("Stop");
    expect(restarted.disabled).toBe(false);
  });
});

describe("servedWork", () => {
  it("hides a finished edit card once its draft card shows at or after it, and nothing else", () => {
    const card = (id: string, status: AssistantWork["status"]): AssistantWork => ({ id, kind: "edit", title: "Tiny tumbles", href: "/editor/e1", status });
    const cut = (edit: string) => ({ id: `review:${edit}`, kind: "video" as const, title: "Draft", src: "/p", href: "/review/a1?v=1", cut: { asset: "a1", n: 1, editor: `/editor/${edit}/A` } });
    const started = card("edit:e1:new", "done");
    const said = card("edit:e1:new", "done");
    const after = card("edit:e1:broll", "done");
    const running = card("edit:e1:cards", "running");
    const other = card("edit:e2:new", "done");
    const hidden = servedWork([
      { id: "m1", role: "assistant", text: "", at: 1, work: [started, other] },
      { id: "m2", role: "assistant", text: "", at: 2, work: [said], media: [cut("e1")] },
      { id: "m3", role: "assistant", text: "", at: 3, work: [after, running] },
    ]);
    expect([...hidden]).toEqual(expect.arrayContaining([started, said]));
    expect(hidden.size).toBe(2);
    expect(show([said, other]).textContent).toContain("Tiny tumbles");
    act(() => root!.unmount());
    root = undefined;
    host!.remove();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(<MemoryRouter><WorkCards work={[said]} hidden={hidden} /></MemoryRouter>));
    expect(host.textContent).toBe("");
  });
});
