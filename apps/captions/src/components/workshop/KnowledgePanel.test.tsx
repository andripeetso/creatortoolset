// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { KnowledgeSource } from "@contracts/knowledge";
import { KnowledgePanel } from "./KnowledgePanel";

// Context files on the Settings kit: an empty list, a row per file with where its reading is, a folder folded.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let sources: KnowledgeSource[] = [];
vi.mock("@/lib/local-cache", () => ({ useCachedList: () => ({ items: sources, setItems: () => {}, error: null }) }));

const file = (id: string, more: Partial<KnowledgeSource>): KnowledgeSource => ({ id, owner: "tiny", name: `${id}.md`, chars: 1200, status: "read", createdAt: 1, updatedAt: 1, ...more });
const draw = (readOnly = false) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() =>
    root.render(
      <MemoryRouter>
        <KnowledgePanel readOnly={readOnly} />
      </MemoryRouter>,
    ),
  );
  return host;
};
const buttons = (el: HTMLElement) => [...el.querySelectorAll("button")].map((b) => b.textContent || b.getAttribute("aria-label"));
afterEach(() => document.body.replaceChildren());

it("no files: the title, Add and one line", () => {
  sources = [];
  const el = draw();
  expect(el.textContent).toBe("Context files AddNo context files");
});

it("a row says what the file was filed as and where its reading is; a failed one has its reason and Retry", () => {
  sources = [
    file("voice", { kind: "brand", about: "How Tiny Acrobatics writes" }),
    file("book", { status: "queued", waitUntil: new Date(2026, 0, 1, 14, 5).getTime() }),
    file("scan", { status: "failed", error: "The file has no text" }),
    file("kit/one", { name: "kit/one.md" }),
    file("kit/two", { name: "kit/two.md", status: "reading" }),
  ];
  const el = draw();
  expect(el.textContent).toContain("About the brand · How Tiny Acrobatics writes");
  expect(el.textContent).toMatch(/Usage limit reached, resumes at \S*(2|14)[:.]05/);
  expect(el.textContent).toContain("The file has no text");
  expect(buttons(el).filter((b) => b === "Retry")).toHaveLength(1);
  // the folder is one folded card: its name, how many files, how far the reading is
  expect(el.textContent).toContain("kit2 files · 1 read");
  expect(el.textContent).toContain("5 files · 2 read · 1 failed · under 1% of the workspace's context used");
});

it("read only: the list and Open, no Add and no menus", () => {
  sources = [file("voice", {})];
  expect(buttons(draw(true))).toEqual(["Open"]);
});
