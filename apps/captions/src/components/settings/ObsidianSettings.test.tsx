// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ObsidianFormatResponse, ObsidianFormatSettings } from "@/lib/workshop";
import { ObsidianSettings } from "./ObsidianSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_FORMAT: ObsidianFormatSettings = {
  template: "change: {{date}}\nstatus: {{status}}\nmedia: {{media}}",
  dateFormat: "YYYY-MM-DD",
  statuses: {
    draft: "Idea",
    writing: "Writing",
    ready: "Filming",
    production: "Filming",
    editing: "Editing",
    toPost: "Ready",
    published: "Published",
    shelved: "Shelved",
  },
  media: {
    reel: "Reel",
    carousel: "Carousel",
    ad: "Ad",
    free: "Note",
    youtube: "YouTube",
    newsletter: "Newsletter",
    thread: "Thread",
    article: "Article",
  },
};

const INITIAL: ObsidianFormatResponse = {
  enabled: true,
  customFrontmatter: true,
  format: BASE_FORMAT,
};

let root: Root | undefined;
let host: HTMLDivElement | undefined;

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const setTextarea = (el: HTMLTextAreaElement, value: string) => {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount(
  handler: (method: string, body: unknown) => Promise<{ status?: number; json: unknown }> | { status?: number; json: unknown },
) {
  const calls: Array<{ method: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, body });
      const res = await handler(method, body);
      return new Response(JSON.stringify(res.json), {
        status: res.status ?? 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<ObsidianSettings />));
  await flushMicrotasks();
  return calls;
}

describe("ObsidianSettings", () => {
  it("autosaves typed frontmatter after a short pause without a Save button and preserves trailing input", async () => {
    vi.useFakeTimers();
    const calls = await mount((method, body) => {
      if (method === "GET") return { json: INITIAL };
      const b = body as { format: ObsidianFormatSettings };
      // server trims trailing whitespace; the field should keep what the person typed
      return { json: { enabled: true, customFrontmatter: true, format: { ...b.format, template: b.format.template.trim() } } };
    });

    expect(Array.from(host!.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Save")).toBe(false);
    expect(Array.from(host!.querySelectorAll("button")).some((b) => b.textContent?.includes("Reset to default"))).toBe(true);

    const textarea = host!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Frontmatter"]')!;
    const typed = "change: {{date}}\nselector.Status: {{status}}\nselector.Media: {{media}}\n";
    setTextarea(textarea, typed);

    // debounced: not sent immediately
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });

    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body).toEqual({
      customFrontmatter: true,
      format: { ...BASE_FORMAT, template: typed },
    });
    expect(textarea.value).toBe(typed);
  });

  it("flushes a pending edit on unmount so leaving right after typing still saves", async () => {
    vi.useFakeTimers();
    const calls = await mount((method, body) => {
      if (method === "GET") return { json: INITIAL };
      const b = body as { format: ObsidianFormatSettings };
      return { json: { enabled: true, customFrontmatter: true, format: b.format } };
    });

    const textarea = host!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Frontmatter"]')!;
    const typed = "selector.Status: {{status}}";
    setTextarea(textarea, typed);
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);

    act(() => root!.unmount());
    root = undefined;
    await flushMicrotasks();

    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(1);
    expect((puts[0]!.body as { format: ObsidianFormatSettings }).format.template).toBe(typed);
  });

  it("cancels a pending autosave when Reset to default is clicked and restores defaults", async () => {
    vi.useFakeTimers();
    const calls = await mount((method) => {
      if (method === "GET") return { json: INITIAL };
      if (method === "DELETE") return { json: { enabled: true, customFrontmatter: false, format: BASE_FORMAT } };
      return { json: INITIAL };
    });

    const textarea = host!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Frontmatter"]')!;
    setTextarea(textarea, "custom: {{status}}");

    const resetBtn = Array.from(host!.querySelectorAll("button")).find((b) => b.textContent?.includes("Reset to default"))!;
    act(() => resetBtn.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    expect(host!.querySelector('textarea[aria-label="Frontmatter"]')).toBeNull();
  });

  it("preserves typed text and shows the error when an autosave is rejected", async () => {
    vi.useFakeTimers();
    await mount((method) => {
      if (method === "GET") return { json: INITIAL };
      return { status: 400, json: { error: "Frontmatter is empty" } };
    });

    const textarea = host!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Frontmatter"]')!;
    setTextarea(textarea, "   ");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });

    expect(textarea.value).toBe("   ");
    expect(host!.textContent).toContain("Frontmatter is empty");
  });
});
