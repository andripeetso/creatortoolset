// @vitest-environment happy-dom
import { act, createRef, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ToolFolders } from "@contracts/folders";
import type { FolderTrash, ToolFoldersState } from "./folders";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fake = vi.hoisted(() => ({
  data: { folders: [], items: {} } as ToolFolders,
  undos: [] as Array<() => Promise<unknown>>,
  errors: [] as string[],
}));
vi.mock("@/lib/local-cache", () => ({ useCachedLoad: () => ({ data: fake.data, set: () => {}, refresh: async () => {} }) }));
vi.mock("@/lib/auth", () => ({ useMe: () => ({ username: "tiny" }), canChange: () => true }));
vi.mock("@/lib/undo", () => ({ undoable: (_: string, back: () => Promise<unknown>) => void fake.undos.push(back) }));
vi.mock("sonner", () => ({ toast: { error: (m: string) => void fake.errors.push(m) } }));
const { useToolFolders } = await import("./folders");

function mountFolders(items: { id: string }[], path: string, trash?: FolderTrash) {
  const ref = createRef<ToolFoldersState>();
  function Probe({ q }: { q: string }) {
    const state = useToolFolders("editor", items, q, true, trash);
    useImperativeHandle(ref, () => state);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => { act(() => root.unmount()); });
  return (q = "") => {
    act(() => root.render(<MemoryRouter initialEntries={[path]}><Probe q={q} /></MemoryRouter>));
    return ref.current!;
  };
}

it("counts direct children and keeps the supplied items in order across searches and moves", () => {
  fake.data = {
    folders: [
      { id: "f1", name: "Group 2", parentId: null, createdAt: 0 },
      { id: "f2", name: "Group 1", parentId: "f1", createdAt: 0 },
      { id: "f3", name: "Nested", parentId: "f2", createdAt: 0 },
      { id: "f4", name: "Lost", parentId: "gone", createdAt: 0 },
    ],
    items: { a: "f1", b: "f1", hidden: "f1", c: "gone" },
  };
  const items = [{ id: "b" }, { id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  const render = mountFolders(items, "/?f=gone");
  const hook = render();
  expect(hook.open).toBeNull();
  expect(hook.here).toEqual(items.slice(3));
  expect(hook.folders.map((f) => f.id)).toEqual(["f1"]);
  expect(hook.inside("gone")).toEqual([]);
  expect(hook.countOf("gone")).toBe(1);
  hook.inside("f1").pop();
  expect(hook.inside("f1")).toEqual(items.slice(0, 3));
  expect(hook.inside("f1")[2]).toBe(items[2]);
  expect(hook.countOf("f1")).toBe(4);
  hook.options(null)[0]!.name = "Changed";
  expect(hook.options("f2").map((f) => [f.name, f.depth])).toEqual([["Top level", 0], ["Group 2", 0], ["Nested", 2], ["Lost", 0]]);

  fake.data.items.b = "f2";
  fake.data.folders[2]!.parentId = "f1";
  items.shift();
  const search = render("group");
  expect(search.here).toBe(items);
  expect(search.folders.map((f) => f.id)).toEqual(["f2", "f1"]);
  expect(search.inside("f2")).toEqual([{ id: "b" }]);
  expect(search.countOf("f2")).toBe(1);
  expect(search.countOf("f1")).toBe(3);
  expect(search.options(null).map((f) => f.depth)).toEqual([0, 1, 1, 0]);
});

it("deletes the folder's edits, says which could not be, and Undo brings the rest back inside it", async () => {
  fake.data = { folders: [{ id: "f1", name: "Tiny tumbles", parentId: null, createdAt: 0 }], items: { a: "f1", b: "f1", c: "f1", d: "f1" } };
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
  const render = mountFolders([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }], "/?f=f1", trash);
  const hook = render();
  expect(hook.here.map((item) => item.id)).toEqual(["a", "b", "c", "d"]);
  hook.here.reverse();
  expect(hook.inside("f1")[0]!.id).toBe("a");
  delete fake.data.items.d;

  await act(() => hook.remove(fake.data.folders[0]!));
  expect(log).toEqual(["del a", "del b", "DELETE /api/folders/editor/f1"]);
  expect(fake.errors).toEqual(["Could not delete 1 edit"]);

  log.length = 0;
  await act(() => fake.undos[0]!());
  expect(log).toEqual(["restore a", "restore b", "POST /api/folders/editor", "PUT /api/folders/editor/items"]);
});
