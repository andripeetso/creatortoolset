// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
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
  vi.restoreAllMocks();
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

  it("shows an error toast when an unmount flush fails instead of swallowing it", async () => {
    vi.useFakeTimers();
    const errSpy = vi.spyOn(toast, "error").mockImplementation(() => "");
    await mount((method) => {
      if (method === "GET") return { json: INITIAL };
      return { status: 400, json: { error: "Leave out the --- lines" } };
    });

    const textarea = host!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Frontmatter"]')!;
    setTextarea(textarea, "---\nstatus: {{status}}");

    act(() => root!.unmount());
    root = undefined;
    await flushMicrotasks();

    expect(errSpy).toHaveBeenCalledWith("Leave out the --- lines");
  });

  it("folds a valid pending draft into a switch toggle and resets draft when an invalid pending draft is skipped", async () => {
    vi.useFakeTimers();
    let stored = BASE_FORMAT;
    const calls = await mount((method, body) => {
      if (method === "GET") return { json: INITIAL };
      const b = body as { customFrontmatter?: boolean; format?: ObsidianFormatSettings };
      if (b.format) stored = b.format;
      return { json: { enabled: true, customFrontmatter: b.customFrontmatter ?? true, format: stored } };
    });

    const toggleSwitch = () => host!.querySelector<HTMLButtonElement>('[aria-label="Custom frontmatter"]')!;
    const textarea = () => host!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Frontmatter"]')!;

    // valid pending edit is folded into the switch-off request
    const valid = "selector.Status: {{status}}";
    setTextarea(textarea(), valid);
    act(() => toggleSwitch().click());
    await flushMicrotasks();

    const putsAfterValid = calls.filter((c) => c.method === "PUT");
    expect(putsAfterValid).toHaveLength(1);
    expect(putsAfterValid[0]!.body).toEqual({ customFrontmatter: false, format: { ...BASE_FORMAT, template: valid } });

    // turn back on, type an invalid draft, then toggle off before debounce fires
    act(() => toggleSwitch().click());
    await flushMicrotasks();
    expect(textarea().value).toBe(valid);

    setTextarea(textarea(), "---");
    act(() => toggleSwitch().click());
    await flushMicrotasks();

    const putsAfterInvalid = calls.filter((c) => c.method === "PUT");
    expect(putsAfterInvalid[2]!.body).toEqual({ customFrontmatter: false });

    // turning back on shows the server's saved valid template, not the discarded invalid draft
    act(() => toggleSwitch().click());
    expect(textarea().value).toBe(valid);
    await flushMicrotasks();
    expect(textarea().value).toBe(valid);
  });

  it("ignores a slow older PUT error after a newer edit has already saved", async () => {
    vi.useFakeTimers();
    let resolveFirst!: (v: { status?: number; json: unknown }) => void;
    let putCount = 0;
    await mount((method, body) => {
      if (method === "GET") return { json: INITIAL };
      putCount += 1;
      if (putCount === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      const b = body as { format: ObsidianFormatSettings };
      return { json: { enabled: true, customFrontmatter: true, format: b.format } };
    });

    const textarea = host!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Frontmatter"]')!;
    setTextarea(textarea, "---");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(putCount).toBe(1);

    setTextarea(textarea, "selector.Status: {{status}}");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(putCount).toBe(2);

    // first (stale) PUT now fails — must be dropped so it does not show an error
    resolveFirst({ status: 400, json: { error: "Leave out the --- lines" } });
    await flushMicrotasks();

    expect(host!.textContent).not.toContain("Leave out the --- lines");
    expect(textarea.value).toBe("selector.Status: {{status}}");
  });
});
