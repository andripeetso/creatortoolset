// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantWork } from "@contracts/assistant";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { editLiveStatus } from "@/lib/editor-pipeline";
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
    expect(calls).toEqual([
      { url: "/api/editor/e1", method: "GET" },
      { url: "/api/editor/e1/stop", method: "POST" },
    ]);
    expect(btns[0]!.textContent).toBe("Stopping");
    expect(btns[0]!.disabled).toBe(true);
  });

  it("re-enables Stop and shows the error when stopping fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/stop")) return new Response(JSON.stringify({ error: "Already finished" }), { status: 409 });
      return new Response("{}");
    }));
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

    await act(async () => {
      root!.render(<MemoryRouter><WorkCards work={[runningCard]} /></MemoryRouter>);
      await Promise.resolve();
    });
    const restarted = el.querySelector("button")!;
    expect(restarted.textContent).toBe("Stop");
    expect(restarted.disabled).toBe(false);
  });
});

describe("WorkCards live edit status", () => {
  it("replaces static detail with live step status and a minimized stage bar", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      id: "e1",
      name: "Costa Rica Vlog 2",
      animation: null,
      jobs: [
        { id: 1, kind: "analyze", variant: "", state: "done", attempts: 1, error: null },
        { id: 2, kind: "script", variant: "", state: "done", attempts: 1, error: null },
        { id: 3, kind: "draft", variant: "v1", state: "done", attempts: 1, error: null },
        { id: 4, kind: "broll", variant: "v1", state: "done", attempts: 1, error: null },
        { id: 5, kind: "sound", variant: "v1", state: "done", attempts: 1, error: null },
        { id: 6, kind: "preview", variant: "v1", state: "running", attempts: 1, error: null, progress: { device: "Andri's Mac Studio (6)" } },
      ],
    }))));

    const el = show([
      { id: "edit:e1:rebuild:6", kind: "edit", title: "Costa Rica Vlog 2", detail: "Making the edit again", href: "/editor/e1", status: "running" },
    ]);
    await act(async () => {
      await Promise.resolve();
    });

    expect(el.textContent).toContain("Rendering preview · 6/6 · Andri's Mac Studio (6)");
    expect(el.textContent).not.toContain("Making the edit again");
    const steps = [...el.querySelectorAll('ol[aria-label="Edit progress"] > li')];
    expect(steps).toHaveLength(6);
    expect(steps.map((s) => s.getAttribute("aria-label"))).toEqual([
      "Analyze: done",
      "Script: done",
      "Cut: done",
      "B-roll: done",
      "Sound: done",
      "Preview: active",
    ]);
    expect(steps[5]!.getAttribute("aria-current")).toBe("step");
  });

  it("shows exact progress width when numeric progress is reported", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      id: "e2",
      name: "Vlog",
      animation: null,
      jobs: [
        { id: 1, kind: "analyze", variant: "", state: "running", attempts: 1, error: null, line: "downloading proxies", progress: { device: "Mac Studio", done: 500_000_000, total: 1_000_000_000, leftS: 120 } },
      ],
    }))));

    const el = show([
      { id: "edit:e2:new", kind: "edit", title: "Vlog", detail: "Starting", href: "/editor/e2", status: "running" },
    ]);
    await act(async () => {
      await Promise.resolve();
    });

    expect(el.textContent).toContain("Analyzing footage · 1/6 · Mac Studio: downloading proxies");
    const activeFill = el.querySelector('ol[aria-label="Edit progress"] li[aria-current="step"] > div') as HTMLDivElement | null;
    expect(activeFill?.style.width).toBe("50%");
  });

  it("falls back to static card detail when live edit fetch fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 })));

    const el = show([
      { id: "edit:missing:rebuild", kind: "edit", title: "Costa Rica Vlog 2", detail: "Making the edit again", href: "/editor/missing", status: "running" },
    ]);
    await act(async () => {
      await Promise.resolve();
    });

    expect(el.textContent).toContain("Making the edit again");
    expect(el.querySelector('ol[aria-label="Edit progress"]')).toBeNull();
  });

  it("handles look sheets, queued/waiting jobs, multi-version runs, and idle edits", () => {
    const job = (over: Record<string, unknown>) => ({ id: 1, kind: "draft", variant: "v1", state: "queued", attempts: 0, error: null, ...over }) as never;

    expect(editLiveStatus({ animation: null, jobs: [job({ kind: "analyze", variant: "", state: "done" }), job({ kind: "cards", state: "running", sheet: 123 })] })).toMatchObject({
      mode: "sheet",
      headline: "Review look sheet",
      shortCounter: "5/7",
    });

    expect(editLiveStatus({ animation: null, jobs: [job({ kind: "draft", state: "queued" })] })).toMatchObject({
      mode: "running",
      headline: "Queued · Cut",
      shortCounter: "1/4",
      subtitle: undefined,
    });

    expect(editLiveStatus({ animation: null, jobs: [job({ kind: "draft", state: "queued", line: "Only Mac Studio can read Footage" })] })).toMatchObject({
      mode: "running",
      headline: "Waiting · Cut",
      subtitle: "Only Mac Studio can read Footage",
    });

    // a check of the cut sits in the Preview stage but is named for itself
    expect(editLiveStatus({ animation: null, jobs: [job({ kind: "preview", state: "done" }), job({ id: 2, kind: "critique", state: "queued", line: "Trying again after: The AI’s answer could not be read" })] })).toMatchObject({
      headline: "Waiting · Check the cut",
      subtitle: "Trying again after: The AI’s answer could not be read",
    });

    expect(editLiveStatus({
      animation: null,
      jobs: [
        job({ id: 1, kind: "analyze", variant: "", state: "done" }),
        job({ id: 2, kind: "preview", variant: "v1", state: "running" }),
        job({ id: 3, kind: "draft", variant: "v2", state: "queued" }),
      ],
    })).toMatchObject({
      mode: "running",
      headline: "Making 2 versions",
      shortCounter: "",
      focusIdx: -1,
      subtitle: "1 running · 1 queued",
    });

    expect(editLiveStatus({ animation: null, jobs: [job({ kind: "preview", state: "done" })] })).toBeNull();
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

  it("hides duplicate earlier work cards sharing the same id/status/detail while keeping distinct earlier runs", () => {
    const earlier: AssistantWork = { id: "cut:e1:v1", kind: "edit", title: "Vlog", href: "/editor/e1", status: "failed", detail: "Video is 0.2 s short" };
    const terminal: AssistantWork = { ...earlier };
    const retry: AssistantWork = { id: "cut:e1:v1", kind: "edit", title: "Vlog", href: "/editor/e1", status: "running", detail: "Rendering" };
    const hidden = servedWork([
      { id: "m1", role: "assistant", text: "Queued render", at: 1, work: [earlier] },
      { id: "m2", role: "assistant", text: "Did not finish", at: 2, work: [terminal] },
      { id: "m3", role: "assistant", text: "Retrying render", at: 3, work: [retry] },
    ]);
    expect(hidden.has(earlier)).toBe(true);
    expect(hidden.has(terminal)).toBe(false);
    expect(hidden.has(retry)).toBe(false);
  });
});
