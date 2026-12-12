import { afterEach, expect, it, vi } from "vitest";
import { useAuth, type Me } from "./auth";
import { clearAccountCache } from "./local-cache";
import { createProject } from "./workshop";
import { useWorkspace } from "./workspace";

const me = { username: "tinyacrobatics" } as Me;
const made = { id: "p1", name: "Tiny Acrobatics" };

afterEach(() => {
  vi.unstubAllGlobals();
  clearAccountCache(me.username);
  useWorkspace.getState().reset();
  useAuth.setState({ me: null });
});

it("keeps the first workspace selected when the refresh after creation fails", async () => {
  useAuth.setState({ me });
  useWorkspace.setState({ loaded: true });
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json(made, { status: 201 });
    throw new TypeError("Failed to fetch");
  }));
  await createProject({ name: made.name });
  expect(useWorkspace.getState()).toMatchObject({ currentProjectId: made.id, projects: [made] });
});

it("ignores a workspace created on an account that has signed out", async () => {
  useAuth.setState({ me });
  vi.stubGlobal("fetch", vi.fn(async () => {
    useAuth.setState({ me: null });
    return Response.json(made, { status: 201 });
  }));
  await createProject({ name: made.name });
  expect(useWorkspace.getState().projects).toEqual([]);
});
