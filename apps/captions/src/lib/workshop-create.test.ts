import { afterEach, expect, it, vi } from "vitest";
import { createProject } from "./workshop";
import { useWorkspace } from "./workspace";

afterEach(() => {
  vi.unstubAllGlobals();
  useWorkspace.getState().reset();
});

it("keeps the project just made in the list when the reload after it fails, so the next save edits it", async () => {
  const made = { id: "p1", name: "Tiny Acrobatics" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return new Response(JSON.stringify(made), { status: 200, headers: { "Content-Type": "application/json" } });
      throw new TypeError("Failed to fetch"); // the workspace reload
    }),
  );
  await createProject({ name: "Tiny Acrobatics" });
  expect(useWorkspace.getState().projects.map((p) => p.id)).toEqual(["p1"]);
});
