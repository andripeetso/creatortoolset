// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObsidianSettings } from "./ObsidianSettings";

const format = {
  template: "change: {{date}}\nstatus: {{status}}",
  dateFormat: "YYYY-MM-DD",
  media: { reel: "reel", carousel: "carousel", ad: "ad", youtube: "youtube", newsletter: "newsletter", thread: "thread", article: "article", free: "draft" },
  statuses: { draft: "Idea", writing: "Writing", ready: "Ready", production: "Filming", editing: "Editing", toPost: "Ready to post", published: "Published", shelved: "Shelved" },
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ enabled: true, customFrontmatter: true, format }), { status: 200, headers: { "Content-Type": "application/json" } })),
  );
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
});

const button = (label: string) => Array.from(document.querySelectorAll("button")).find((b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label);
const preview = () => document.querySelector("pre")!.textContent!;

describe("custom frontmatter editor", () => {
  it("a chip puts its value in the template, and a value's options open from its arrow", async () => {
    await act(async () => root!.render(<ObsidianSettings />));
    const box = document.querySelector<HTMLTextAreaElement>('[aria-label="Frontmatter"]')!;
    expect(box.value).toBe(format.template);
    // the options are closed until asked for
    expect(document.querySelector('[aria-label="Idea"]')).toBeNull();

    box.setSelectionRange(box.value.length, box.value.length);
    await act(async () => button("Title")!.click());
    expect(box.value).toBe(`${format.template}{{title}}`);
    expect(preview()).toContain("status: FilmingMorning routine");

    await act(async () => button("Status values")!.click());
    expect(document.querySelector<HTMLInputElement>('[aria-label="In Production"]')!.value).toBe("Filming");

    await act(async () => button("Date format")!.click());
    await act(async () => Array.from(document.querySelectorAll("button")).find((b) => /^\d\d\.\d\d\.\d{4}$/.test(b.textContent ?? ""))!.click());
    expect(preview()).toMatch(/change: \d\d\.\d\d\.\d{4}\n/);
  });
});
