import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAuth, type Me } from "./auth";
import { applyWorkspace, useWorkspace } from "./workspace";
import type { WorkshopProject } from "./workshop";

const projects = [
  { id: "tiny-acrobatics", name: "Tiny Acrobatics" },
  { id: "tiny-homes", name: "Tiny Homes" },
] as WorkshopProject[];

/** A request the test answers when it chooses to. */
function held() {
  let answer!: (r: Response) => void;
  const response = new Promise<Response>((r) => (answer = r));
  return { response, answer: (body: unknown, status = 200) => answer(new Response(JSON.stringify(body), { status })) };
}

describe("switching project", () => {
  beforeEach(() => {
    useAuth.setState({ me: { username: "tinyacrobatics" } as Me });
    useWorkspace.setState({ currentProjectId: "tiny-acrobatics", projects, loaded: true });
  });

  it("shows the other project at once, before the server answers", () => {
    vi.stubGlobal("fetch", vi.fn(() => held().response));
    void useWorkspace.getState().select("tiny-homes");
    expect(useWorkspace.getState().currentProjectId).toBe("tiny-homes");
  });

  it("is not undone by an answer that was asked for before the switch", async () => {
    const load = held();
    const patch = held();
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => (init?.method === "PATCH" ? patch.response : load.response)));
    const loading = useWorkspace.getState().load();
    const switching = useWorkspace.getState().select("tiny-homes");
    patch.answer({ currentProjectId: "tiny-homes", projects });
    await switching;
    load.answer({ currentProjectId: "tiny-acrobatics", projects });
    await loading;
    expect(useWorkspace.getState().currentProjectId).toBe("tiny-homes");
  });

  it("goes back when the server refuses", async () => {
    const patch = held();
    vi.stubGlobal("fetch", vi.fn(() => patch.response));
    const switching = useWorkspace.getState().select("tiny-homes");
    patch.answer({ error: "Not found" }, 404);
    await expect(switching).rejects.toThrow("Not found");
    expect(useWorkspace.getState().currentProjectId).toBe("tiny-acrobatics");
  });

  it("view() switches only this window without PATCHing the server default", () => {
    const fetches = vi.fn(() => held().response);
    vi.stubGlobal("fetch", fetches);
    useWorkspace.getState().view("tiny-homes");
    expect(useWorkspace.getState().currentProjectId).toBe("tiny-homes");
    expect(fetches).not.toHaveBeenCalled();
  });
});

describe("projects from the server", () => {
  beforeEach(() => {
    useAuth.setState({ me: { username: "tinyacrobatics" } as Me });
    useWorkspace.setState({ currentProjectId: "tiny-acrobatics", projects, loaded: true });
  });

  it("a change from another window keeps this window's project", () => {
    applyWorkspace({ currentProjectId: "tiny-homes", projects: [...projects, { id: "tiny-boats", name: "Tiny Boats" } as WorkshopProject] });
    expect(useWorkspace.getState().currentProjectId).toBe("tiny-acrobatics");
    expect(useWorkspace.getState().projects).toHaveLength(3);
  });

  it("this window's own read follows the server (a project made here is the current one)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ currentProjectId: "tiny-homes", projects }))));
    await useWorkspace.getState().load();
    expect(useWorkspace.getState().currentProjectId).toBe("tiny-homes");
  });
});

describe("a window opened for one workspace (?ws=)", () => {
  it("works in it without moving the account's current workspace, until it picks another itself", async () => {
    vi.resetModules();
    vi.stubGlobal("location", { search: "?ws=tiny-homes" });
    const { applyWorkspace: apply, useWorkspace: store, openedFor } = await import("./workspace");
    const fetches = vi.fn(() => held().response);
    vi.stubGlobal("fetch", fetches);
    apply({ currentProjectId: "tiny-acrobatics", projects }, false);
    expect(store.getState().currentProjectId).toBe("tiny-homes");
    expect(openedFor()).toBe("tiny-homes");
    expect(fetches).not.toHaveBeenCalled(); // the server's current one is not changed
    void store.getState().select("tiny-acrobatics");
    expect(openedFor()).toBeNull();
    apply({ currentProjectId: "tiny-acrobatics", projects }, false);
    expect(store.getState().currentProjectId).toBe("tiny-acrobatics");
    vi.unstubAllGlobals();
  });

  it("an id the account does not have is ignored", async () => {
    vi.resetModules();
    vi.stubGlobal("location", { search: "?ws=someone-elses" });
    const { applyWorkspace: apply, useWorkspace: store } = await import("./workspace");
    apply({ currentProjectId: "tiny-acrobatics", projects }, false);
    expect(store.getState().currentProjectId).toBe("tiny-acrobatics");
    vi.unstubAllGlobals();
  });
});
