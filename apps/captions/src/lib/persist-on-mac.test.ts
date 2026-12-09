import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A clip added to Caption Studio in the Mac app stays where it is on that Mac: it joins the Media Library by the
 * library's own rule and the clip is linked to it, so the page sends none of the video and the clip never says
 * Uploading. Where the Mac app doesn't say where the file is (or in a browser), the page uploads as before.
 */

const at = "/Volumes/Tiny Drive/Tiny Acrobatics/take 2.mov";
const mac = vi.hoisted(() => ({
  marked: true,
  picked: undefined as string | undefined,
  dropped: [] as { path: string; folder: boolean }[],
  added: [] as unknown[][],
  /** what the library answers the add with, and what happens while it is added */
  answer: { assetId: "asset1" } as { assetId?: string; duplicateOf?: string },
  whileAdding: null as null | (() => void),
  checked: [] as unknown[][],
}));
vi.mock("./thisMac", async (orig) => ({
  ...(await orig<typeof import("./thisMac")>()),
  macPageMarked: () => mac.marked,
  pathOnMac: async (_file: File, ask: string) => (ask === "picked" ? mac.picked : undefined),
  droppedOnMac: async () => mac.dropped,
}));
vi.mock("./library", () => ({
  listLibraries: async () => [{ id: "lib1", settings: { upload: "none" } }],
  macIndexOnly: async () => true,
  uploadFile: async (...args: unknown[]) => (mac.added.push(args), mac.whileAdding?.(), mac.answer),
  getAsset: async () => ({ versionId: "version1" }),
  // the version that is this very file (api/library/routes.ts uploads/check)
  checkUpload: async (...args: unknown[]) => (mac.checked.push(args), { duplicateOf: "asset1", versionId: "sameFile" }),
}));

const { useStudio } = await import("./store");
const { initPersistence, noteDropped } = await import("./persist");
initPersistence();

const ID = "11111111-1111-4111-8111-111111111111";
const calls: { url: string; method: string; body?: unknown }[] = [];
const server = { linked: false, down: false, draftFails: false };
const states: string[] = [];
const take = () => useStudio.getState().clips.find((c) => c.name === "take 2.mov");
const sent = (part: string) => calls.filter((c) => c.url.includes(part));

beforeEach(() => {
  calls.length = 0;
  states.length = 0;
  Object.assign(mac, { marked: true, picked: undefined, dropped: [], added: [], answer: { assetId: "asset1" }, whileAdding: null, checked: [] });
  Object.assign(server, { linked: false, down: false, draftFails: false });
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, method: init?.method ?? "GET", ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (server.down) throw new TypeError("Load failed"); // as fetch does when the server is not reached
    if (u.endsWith("/clips/draft")) return server.draftFails ? Response.json({ error: "Could not add the clip" }, { status: 500 }) : Response.json({ ok: true, revision: 0 });
    if (u.endsWith("/original/status")) return Response.json({ complete: server.linked, hasOriginal: server.linked, linked: server.linked, proxyReady: true });
    if (u.endsWith("/library")) return Response.json({ ok: true, complete: true, linked: (server.linked = true), hasOriginal: true, originalBytes: 0 });
    // the upload's own routes: the server has no object storage, and the parts route says the source is in
    if (u.endsWith("/original/multipart")) return Response.json({ mode: "legacy" });
    if (u.endsWith("/original/parts")) return Response.json({ complete: true, hasOriginal: true, originalBytes: 3, partSize: null, total: null });
    return Response.json({ ok: true, revision: 0 });
  });
  useStudio.getState().reset();
  // an open project with its first clip in; the server makes its captions, so nothing is transcribed here
  useStudio.setState({
    projectId: ID,
    serverProjectReady: true,
    serverCaptioning: true,
    clips: [{ id: "c1", name: "take 1.mov", videoUrl: "/v", duration: 1, sourceWidth: 64, sourceHeight: 64, srcFps: 30, status: { phase: "idle" }, transcribed: false, uploadState: "done", uploadPct: 100, uploadError: null, hasOriginal: true, originalBytes: 3, done: false }],
  });
});
afterEach(() => vi.unstubAllGlobals());
useStudio.subscribe((s) => {
  const state = s.clips.find((c) => c.name === "take 2.mov")?.uploadState;
  if (state && states.at(-1) !== state) states.push(state);
});

const file = () => new File(["abc"], "take 2.mov", { type: "video/quicktime" });

describe("a clip added in the Mac app", () => {
  it("dropped from Finder: read where it is, linked to its Media Library clip, and none of it uploaded", async () => {
    const f = file();
    mac.dropped = [{ path: at, folder: false }];
    await noteDropped([f]);
    useStudio.getState().addClips([f]);
    await vi.waitFor(() => expect(take()).toMatchObject({ uploadState: "done", hasOriginal: true, originalBytes: 3 }));
    expect(mac.added).toHaveLength(1);
    expect(mac.added[0]!.slice(0, 1)).toEqual(["lib1"]);
    expect(mac.added[0]![4]).toBe(at);
    expect(mac.added[0]![5]).toEqual({ onMac: true, asFilmed: true });
    expect(sent("/library")[0]?.body).toEqual({ versionId: "version1" });
    expect(sent("/original/multipart")).toHaveLength(0);
    expect(sent("/original/parts")).toHaveLength(0);
    expect(states).toEqual(["local", "done"]); // never Uploading
  });

  it("picked with Add clips: the same, from where the Mac app says the picked file is", async () => {
    mac.picked = at;
    useStudio.getState().addClips([file()]);
    await vi.waitFor(() => expect(take()?.uploadState).toBe("done"));
    expect(mac.added[0]![4]).toBe(at);
    expect(sent("/original/multipart")).toHaveLength(0);
  });

  it("linked before the page was loaded again: nothing is added twice and nothing uploaded", async () => {
    server.linked = true;
    useStudio.getState().addClips([file()]);
    await vi.waitFor(() => expect(take()?.uploadState).toBe("done"));
    expect(mac.added).toHaveLength(0);
    expect(sent("/library")).toHaveLength(0);
    expect(sent("/original/multipart")).toHaveLength(0);
  });

  it("where the Mac app doesn't say where the file is, and in a browser, the page uploads as before", async () => {
    useStudio.getState().addClips([file()]);
    await vi.waitFor(() => expect(take()?.uploadState).toBe("done"));
    expect(mac.added).toHaveLength(0);
    expect(sent("/original/multipart")).toHaveLength(1);
    expect(states).toEqual(["local", "uploading", "done"]);

    mac.marked = false;
    mac.picked = at;
    useStudio.setState((s) => ({ clips: s.clips.filter((c) => c.id === "c1") }));
    calls.length = 0;
    useStudio.getState().addClips([file()]);
    await vi.waitFor(() => expect(take()?.uploadState).toBe("done"));
    expect(mac.added).toHaveLength(0);
    expect(sent("/original/multipart")).toHaveLength(1);
  });

  it("a file the library had already is linked as the version that is this file, not its clip's newest (a blurred copy)", async () => {
    mac.picked = at;
    mac.answer = { duplicateOf: "asset1" };
    useStudio.getState().addClips([file()]);
    await vi.waitFor(() => expect(take()?.uploadState).toBe("done"));
    expect(mac.checked[0]!.slice(0, 2)).toEqual(["lib1", 3]);
    expect(sent("/library")[0]?.body).toEqual({ versionId: "sameFile" });
  });

  it("the server not reached while it is kept: the clip says so and nothing is uploaded instead", async () => {
    mac.picked = at;
    useStudio.getState().addClips([file()]);
    await vi.waitFor(() => expect(sent("/clips/draft")).toHaveLength(1));
    server.down = true;
    await vi.waitFor(() => expect(take()).toMatchObject({ uploadState: "error", uploadError: "Load failed" }));
    expect(sent("/original/multipart")).toHaveLength(0);
    expect(sent("/original/parts")).toHaveLength(0);
  });

  it("removed while it is kept: removed on the server too, and never shown as done", async () => {
    mac.picked = at;
    mac.whileAdding = () => useStudio.setState((s) => ({ clips: s.clips.filter((c) => c.id === "c1") }));
    useStudio.getState().addClips([file()]);
    await vi.waitFor(() => expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1));
    expect(calls.find((c) => c.method === "DELETE")!.url).toMatch(new RegExp(`^/api/projects/${ID}/clips/[^/]+$`));
    expect(sent("/original/multipart")).toHaveLength(0);
  });

  it("an upload that fails is not started again by itself", async () => {
    server.draftFails = true;
    useStudio.getState().addClips([file()]);
    useStudio.setState({ currentTime: 1 }); // anything changing while the clip waits used to queue it a second time
    await vi.waitFor(() => expect(take()?.uploadState).toBe("error"));
    await new Promise((r) => setTimeout(r, 30));
    expect(sent("/clips/draft")).toHaveLength(1);
  });
});
