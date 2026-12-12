import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { LIBRARY_WORDS } from "@contracts/library";
import { FootageFolderCard } from "./FootageFolderCard";

const view = vi.hoisted(() => ({ writable: true, summaries: [] as object[] }));
vi.mock("@/lib/auth", () => ({
  useAuth: (select: (s: object) => unknown) => select({}),
  canChange: () => view.writable,
}));
vi.mock("@/lib/local-cache", () => ({ useCachedLoad: () => ({ data: view.summaries }) }));
vi.mock("@/lib/library", () => ({ listLibraries: vi.fn() }));

function render(summary: object, writable = true) {
  view.summaries = [{ id: "unrelated", settings: {} }, { id: "tiny", settings: {}, ...summary }];
  view.writable = writable;
  return renderToStaticMarkup(<MemoryRouter><FootageFolderCard libraryId="tiny" /></MemoryRouter>);
}

it("shows setup only for an unconfigured library the owner can change", () => {
  expect(render({})).toContain(LIBRARY_WORDS.setupButton);
  const configured = render({ settings: { setupAt: "2026-01-01" } });
  expect(configured).not.toContain(LIBRARY_WORDS.setupButton);
  expect(configured).toContain("Upload files");
  expect(render({}, false)).toBe("");
});

it("shows only the upload action to a member allowed to add files", () => {
  const editor = render({ readOnly: true, canAdd: true });
  expect(editor).not.toContain(LIBRARY_WORDS.setupButton);
  expect(editor).toContain("Upload files");
  expect(render({ readOnly: true })).toBe("");
});
