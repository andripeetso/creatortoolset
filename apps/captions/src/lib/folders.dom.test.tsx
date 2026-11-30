// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import type { ToolFolders } from "@contracts/folders";

// Deleting a folder with `trash` (the Editor's projects): its items are deleted first, one that fails is said, and
// Undo brings back the ones deleted, then makes the folder again with them inside.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fake = vi.hoisted(() => ({
  data: { folders: [{ id: "f1", name: "Tiny tumbles", parentId: null }], items: { a: "f1", b: "f1", c: "f1" } } as unknown as ToolFolders,
  undos: [] as Array<() => Promise<unknown>>,
  errors: [] as string[],
}));
vi.mock("@/lib/local-cache", () => ({ useCachedLoad: () => ({ data: fake.data, set: () => {}, refresh: async () => {} }) }));
vi.mock("@/lib/auth", () => ({ useMe: () => ({ username: "tiny" }), canChange: () => true }));
vi.mock("@/lib/undo", () => ({ undoable: (_: string, back: () => Promise<unknown>) => void fake.undos.push(back) }));
vi.mock("sonner", () => ({ toast: { error: (m: string) => void fake.errors.push(m) } }));
const { useToolFolders } = await import("./folders");

it("deletes the folder's edits, says which could not be, and Undo brings the rest back inside it", async () => {
  const log: string[] = [];
  vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
    log.push(`${init?.method} ${u}`);
    return new Response(JSON.stringify(u === "/api/folders/editor" ? { id: "f2", name: "Tiny tumbles", parentId: null } : { ok: true }));
  });
  const trash = {
    del: async (id: string) => (id === "c" ? Promise.reject(new Error("not yours")) : log.push(`del ${id}`)),
    restore: async (id: string) => log.push(`restore ${id}`),
    changed: () => {},
    noun: "edit",
  };
  let hook!: ReturnType<typeof useToolFolders>;
  const Probe = () => ((hook = useToolFolders("editor", [{ id: "a" }, { id: "b" }, { id: "c" }], "", true, trash)), null);
  await act(async () => createRoot(document.body.appendChild(document.createElement("div"))).render(<MemoryRouter><Probe /></MemoryRouter>));

  await act(() => hook.remove(fake.data.folders[0]!));
  expect(log).toEqual(["del a", "del b", "DELETE /api/folders/editor/f1"]);
  expect(fake.errors).toEqual(["Could not delete 1 edit"]);

  log.length = 0;
  await act(() => fake.undos[0]!());
  expect(log).toEqual(["restore a", "restore b", "POST /api/folders/editor", "PUT /api/folders/editor/items"]);
});
