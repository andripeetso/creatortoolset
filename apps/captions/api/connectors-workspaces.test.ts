import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConnectorsView } from "../contracts/connectors";
import type { AuthVars } from "./auth";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "connector-workspaces-"));
process.env.META_APP_ID = "app";
process.env.META_APP_SECRET = "secret";
const { connectorsApp, connectorsCallbackApp } = await import("./connectors");
const platforms = await import("./lib/connectors/platforms");
const { dropConnectors, findAccount, patchAccount, saveAccounts } = await import("./lib/connectors/store");
const { checkLinkedPages, readyToPublish } = await import("./lib/connectors/linked-page");
const { inRequestWorkspace } = await import("./lib/workspace-scope");
const app = new Hono<{ Variables: AuthVars }>();
const projects = path.join(process.env.DATA_DIR, "workshop", "projects");
mkdirSync(projects, { recursive: true });
const owner = "owner";
app.use("*", inRequestWorkspace);
app.use("*", async (c, next) => {
  c.set("user", { username: owner, role: "user", cloud: false, off: [] });
  await next();
});
app.route("/api/connectors", connectorsCallbackApp);
app.route("/api/connectors", connectorsApp);
app.route("/api/instagram", (await import("./instagram")).instagramApp);

beforeEach(() => {
  // Sign-ins also start a background analytics pull. Keep those requests out of
  // the next test's fetch spy. The platform tests exercise the actual readers.
  vi.spyOn(platforms, "pullAccount").mockResolvedValue({ stats: {}, posts: [] });
  dropConnectors(owner);
  for (const id of ["north", "south"]) writeFileSync(path.join(projects, id + ".json"), JSON.stringify({ id, name: id, owner }));
  vi.stubGlobal("fetch", async (url: string | URL) => {
    const u = String(url);
    if (u.includes("/oauth/access_token")) return Response.json({ access_token: "long" });
    if (u.includes("/me/accounts")) return Response.json({ data: [
      { id: "one", name: "Tiny Acrobatics", access_token: "new-one", instagram_business_account: { id: "ig", username: "tinyacrobatics" } },
      { id: "two", name: "Tiny Acrobatics Studio", access_token: "new-two" },
    ] });
    return Response.json({ data: [] });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const view = async (id: string, query = "") => await (await app.request("/api/connectors" + query, { headers: { "X-CT-Workspace": id } })).json() as ConnectorsView;
const login = async (project: string, extra = "") => {
  const start = await app.request(`/api/connectors/login/meta?platform=facebook&projectId=${project}${extra}`);
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  return app.request(`/api/connectors/callback/meta?state=${state}&code=abc`);
};
const choose = (project: string, choice: string, key?: string) => app.request(`/api/connectors/choose?projectId=${project}&choice=${choice}`, {
  method: key ? "POST" : "DELETE", body: key ? JSON.stringify({ key }) : undefined,
});

it("keeps two pending sign-ins independent and never applies an old choice to a new sign-in", async () => {
  await login("north");
  const first = (await view("north")).choose!;
  expect((await view("south")).choose).toBeUndefined();
  await login("south");
  const second = (await view("south")).choose!;
  expect(first.id).not.toBe(second.id);
  expect((await choose("south", first.id, "facebook:one")).status).toBe(409);
  expect((await choose("north", first.id, "facebook:one")).status).toBe(201);
  expect((await view("south")).choose?.id).toBe(second.id);
  expect((await choose("south", second.id, "facebook:one")).status).toBe(409);
  await login("south");
  expect((await choose("south", second.id)).status).toBe(409);
  const latest = (await view("south")).choose!;
  expect((await choose("south", latest.id, "facebook:two")).status).toBe(201);
  expect((await view("north")).accounts.map((a) => a.key)).toEqual(["facebook:one"]);
  expect((await view("south")).accounts.map((a) => a.key)).toEqual(["facebook:two"]);
  expect((await view("south", "?all=1")).accounts).toHaveLength(2);
});

it("keeps a Facebook picker open when Instagram finishes in the same workspace", async () => {
  await login("south");
  const choice = (await view("north", "?all=1")).choose!;
  expect(choice.projectId).toBe("south");
  const start = await app.request("/api/connectors/login/meta?platform=instagram&projectId=south");
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  const done = await app.request(`/api/connectors/callback/meta?state=${state}&code=abc`);
  expect(done.headers.get("location")).toContain("connected=1");
  expect((await view("south")).choose?.id).toBe(choice.id);
  expect((await choose("south", choice.id, "facebook:one")).status).toBe(201);
});

it("dismisses an expired picker but cannot remove a later one", async () => {
  const t = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(t);
  await login("north");
  clock.mockReturnValue(t + 899_999);
  const id = (await view("north")).choose!.id;
  clock.mockReturnValue(t + 900_000);
  expect((await view("north")).choose).toBeUndefined();
  expect((await choose("north", id)).status).toBe(200);
  await login("north");
  expect((await choose("north", id)).status).toBe(409);
  expect((await choose("north", (await view("north")).choose!.id)).status).toBe(200);
});

const linkedLogins = () => saveAccounts(owner, [
  { platform: "facebook", platformId: "one", via: "login", projectId: "north", handle: "tinyacrobatics", token: "original" },
  { platform: "facebook", platformId: "two", via: "login", projectId: "north", handle: "same-name", token: "another" },
  { platform: "instagram", platformId: "ig", via: "login", projectId: "north", handle: "same-name", token: "reads", instagramPublishing: { token: "grant" }, publishingPermission: "granted" },
]);
const permissions = (names = ["pages_show_list", "pages_read_engagement", "pages_manage_posts"]) =>
  Response.json({ data: names.map((permission) => ({ permission, status: "granted" })) });
const linkedPage = (ig = "ig", tasks = ["CREATE_CONTENT"]) => Response.json({ data: [
  { id: "one", instagram_business_account: { id: ig }, tasks, access_token: "publishing-token" },
] });

it("verifies only the linked Page, without changing either login or exposing the publishing token", async () => {
  linkedLogins();
  const graph = vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer grant");
    expect(url).not.toContain("grant");
    return url.includes("/me/permissions") ? permissions() : linkedPage();
  });
  vi.stubGlobal("fetch", graph);
  expect((await view("north")).accounts[0]?.publishingPermission).toBeUndefined();
  expect(graph).not.toHaveBeenCalled();
  const [, , ready] = await Promise.all([checkLinkedPages(owner), checkLinkedPages(owner, "facebook:one"), readyToPublish(owner, ["facebook:one"])]);
  expect(ready[0]?.token).toBe("publishing-token");
  expect(graph).toHaveBeenCalledTimes(2);
  const result = await view("north");
  expect(result.accounts.map((a) => a.publishingPermission)).toEqual(["granted", undefined, "granted"]);
  expect(JSON.stringify(result)).not.toMatch(/publishing-token|original|\breads\b/);
  expect(findAccount(owner, "facebook:one")?.token).toBe("original");
  expect(findAccount(owner, "instagram:ig")?.token).toBe("reads");
  patchAccount(owner, "instagram:ig", { projectId: "south" });
  expect((await view("north")).accounts[0]?.publishingPermission).toBeUndefined();
  await checkLinkedPages(owner);
  expect(graph).toHaveBeenCalledTimes(2);
});

it("does not infer Page access from an Instagram permission, a handle, or a partial Meta response", async () => {
  linkedLogins();
  for (const reply of [linkedPage("wrong"), linkedPage("ig", ["ANALYZE"]), linkedPage("ig", []), Response.json({}, { status: 503 })]) {
    vi.stubGlobal("fetch", async (url: string) => url.includes("/me/permissions") ? permissions() : reply);
    await checkLinkedPages(owner);
    expect((await view("north")).accounts[0]?.publishingPermission).toBeUndefined();
  }
  const denied = vi.fn(async () => permissions(["pages_show_list", "pages_read_engagement"]));
  vi.stubGlobal("fetch", denied);
  await checkLinkedPages(owner);
  expect(denied).toHaveBeenCalledTimes(1);
  expect((await view("north")).accounts[0]?.publishingPermission).toBeUndefined();
  patchAccount(owner, "instagram:ig", { instagramPublishing: { token: "expired", expiresAt: 1 } });
  await checkLinkedPages(owner);
  expect(denied).toHaveBeenCalledTimes(1);
});

it("keeps verified publishing credentials across temporary failures but drops them on revocation", async () => {
  linkedLogins();
  let reply = () => linkedPage();
  vi.stubGlobal("fetch", async (url: string) => url.includes("/me/permissions") ? permissions() : reply());
  const refresh = async () => {
    await checkLinkedPages(owner);
    return (await readyToPublish(owner, ["facebook:one"]))[0]?.token;
  };
  expect(await refresh()).toBe("publishing-token");
  reply = () => { throw new DOMException("Timeout", "TimeoutError"); };
  expect(await refresh()).toBe("publishing-token");
  reply = () => Response.json({}, { status: 503 });
  expect(await refresh()).toBe("publishing-token");
  reply = () => Response.json({ data: [], paging: { next: "invalid" } });
  expect(await refresh()).toBe("publishing-token");
  reply = () => Response.json({ data: [{ id: "one", instagram_business_account: { id: "ig" } }] });
  expect(await refresh()).toBe("publishing-token");
  reply = () => linkedPage("ig", ["ANALYZE"]);
  expect(await refresh()).toBe("original");
  reply = () => linkedPage();
  expect(await refresh()).toBe("publishing-token");
  vi.stubGlobal("fetch", async () => Response.json({ error: { code: 190 } }, { status: 400 }));
  expect(await refresh()).toBe("original");
});

it("checks both sides of a workspace move without letting a previous lookup overwrite the new result", async () => {
  linkedLogins();
  let release!: (r: Response) => void;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  const graph = vi.fn(async (url: string) => url.includes("/me/permissions") ? permissions() : linkedPage());
  graph.mockReturnValueOnce(pending);
  vi.stubGlobal("fetch", graph);
  const before = checkLinkedPages(owner);
  const move = (key: string, projectId: string) => app.request("/api/connectors/accounts/" + key, {
    method: "PATCH", body: JSON.stringify({ projectId }),
  });
  expect((await move("facebook:one", "south")).status).toBe(200);
  expect((await move("instagram:ig", "south")).status).toBe(200);
  release(permissions(["pages_show_list"]));
  await before;
  expect((await view("south")).accounts[0]?.publishingPermission).toBe("granted");
  await move("instagram:ig", "north");
  expect((await view("south")).accounts[0]?.publishingPermission).toBeUndefined();
  expect(await (await move("facebook:one", "north")).json()).toMatchObject({ publishingPermission: "granted" });
});

it.each(["direct", "owned_pages", "client_pages"])("finds a linked Page beyond the first %s results", async (edge) => {
  linkedLogins();
  const more = { data: [], paging: { next: "https://ignored.example/?after=second", cursors: { after: "second" } } };
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const u = new URL(url);
    requested.push(u.host);
    if (u.pathname.endsWith("/me/permissions")) return permissions();
    const direct = u.pathname.endsWith("/me/accounts");
    if (direct && edge !== "direct") return Response.json({ data: [] });
    if (u.pathname.endsWith("/me/businesses")) return Response.json({ data: [{ id: "portfolio", [edge]: more }] });
    if (!direct && !u.pathname.endsWith("/portfolio/" + edge)) throw new Error("Unexpected request");
    return u.searchParams.get("after") === "second" ? linkedPage() : Response.json(more);
  });
  await checkLinkedPages(owner);
  expect((await readyToPublish(owner, ["facebook:one"]))[0]?.token).toBe("publishing-token");
  expect(new Set(requested)).toEqual(new Set(["graph.facebook.com"]));
});

it("drops results when a Page reconnects during the check and respects its explicit permission", async () => {
  linkedLogins();
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("/me/permissions")) return permissions();
    patchAccount(owner, "facebook:one", { token: "replacement" });
    return linkedPage();
  });
  await checkLinkedPages(owner);
  expect((await view("north")).accounts[0]?.publishingPermission).toBeUndefined();
  patchAccount(owner, "facebook:one", { publishingPermission: "missing" });
  await checkLinkedPages(owner);
  expect((await view("north")).accounts[0]?.publishingPermission).toBe("missing");
});

it("reconnects just the named Page without touching another workspace or the linked Instagram", async () => {
  const page = { platform: "facebook" as const, handle: "tinyacrobatics", via: "login" as const, connectedAt: 10 };
  saveAccounts(owner, [
    { ...page, platformId: "one", projectId: "north", token: "original" },
    { ...page, platform: "instagram", platformId: "ig", projectId: "north", token: "original-ig" },
    { ...page, platformId: "two", projectId: "south", token: "second", posts: [{ id: "v", at: 2, text: "South only" }] },
  ]);
  const done = await login("north", "&reconnect=facebook%3Aone");
  expect(done.headers.get("location")).toContain("connected=1");
  expect(findAccount(owner, "facebook:one")?.token).toBe("new-one");
  expect(findAccount(owner, "instagram:ig")).toMatchObject({ token: "original-ig", connectedAt: 10 });
  expect(findAccount(owner, "facebook:two")).toMatchObject({ token: "second", connectedAt: 10 });
  const managed = await view("north", "?manage=1");
  expect(managed.elsewhere?.map((a) => a.key)).toEqual(["facebook:two"]);
  expect(JSON.stringify(managed)).not.toContain("South only");
  expect((await app.request("/api/connectors/login/meta?platform=facebook&projectId=north&reconnect=facebook%3Atwo")).status).toBe(404);
});

it("keeps the Analyzer, Workshop and discovery reads with the Instagram sign-in after a move", async () => {
  const { patchAccount, workspaceInstagramLogin } = await import("./lib/connectors/store");
  const { accountProjects, projectAccount } = await import("./lib/workshop/workspace");
  const user = "studio";
  const ig = { platform: "instagram" as const, handle: "tinyacrobatics", via: "login" as const, token: "original" };
  saveAccounts(user, [
    { ...ig, platformId: "one", analyzerId: "first", projectId: "north" },
    { ...ig, platformId: "two", analyzerId: "second", projectId: "south", token: "other" },
  ]);
  const primary = { id: "north", owner: user, accountId: "first" };
  expect(projectAccount(primary)).toBe("first");
  expect(workspaceInstagramLogin(user, "south")?.token).toBe("other");
  expect(workspaceInstagramLogin(user, "empty")).toBeNull();
  patchAccount(user, "instagram:one", { projectId: "south" });
  expect(projectAccount(primary)).toBeNull();
  expect((await accountProjects(user)).get("first")).toBe("south");
  expect(workspaceInstagramLogin(user, "north")).toBeNull();
});

it("moves the saved primary with Instagram, restores it on Undo and keeps the old workspace clear on disconnect", async () => {
  const { accountProjects } = await import("./lib/workshop/workspace");
  const primary = (id: string) => JSON.parse(readFileSync(path.join(projects, id + ".json"), "utf8")).accountId;
  writeFileSync(path.join(projects, "north.json"), JSON.stringify({ id: "north", owner, accountId: "first" }));
  saveAccounts(owner, [{ platform: "instagram", platformId: "ig", analyzerId: "first", projectId: "north", handle: "tinyacrobatics", via: "login" }]);
  const url = "/api/connectors/accounts/instagram%3Aig";
  const move = async (moveFrom: string, projectId: string) => {
    const r = await app.request(url, { method: "PATCH", body: JSON.stringify({ projectId, moveFrom }) });
    expect(r.status).toBe(200);
    expect(primary(moveFrom)).toBeUndefined();
    expect(primary(projectId)).toBe("first");
  };
  await move("north", "south");
  await move("south", "north");
  await move("north", "south");
  await app.request(url, { method: "DELETE" });
  expect((await accountProjects(owner)).get("first")).toBe("south");
});

it("adding an Instagram handle cannot borrow a different workspace's login", async () => {
  writeFileSync(path.join(projects, "studio.json"), JSON.stringify({ id: "studio", owner }));
  saveAccounts(owner, [{ platform: "instagram", platformId: "ig", projectId: "north", handle: "tinyacrobatics", via: "login", token: "original" }]);
  const r = await app.request("/api/instagram/accounts", { method: "POST", headers: { "X-CT-Workspace": "north" },
    body: JSON.stringify({ username: "tinyacrobatics", mine: true, run: "now", projectId: "studio" }) });
  expect(r.status).toBe(409);
  expect(await r.json()).toMatchObject({ error: expect.stringContaining("Move it") });
});

it("keeps a rotated TikTok login across a move but never replaces a newer login", async () => {
  vi.stubEnv("TIKTOK_CLIENT_KEY", "app");
  vi.stubEnv("TIKTOK_CLIENT_SECRET", "secret");
  const url = "/api/connectors/accounts/tiktok%3Att";
  const original = { platform: "tiktok" as const, platformId: "tt", handle: "tinyacrobatics", via: "login" as const, token: "old", refresh: "before", expiresAt: Date.now() + 1000 };
  for (const reconnect of [false, true]) {
    const source = reconnect ? "south" : "north";
    saveAccounts(owner, [{ ...original, projectId: source }]);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const renew = vi.fn(async () => {
      await pending;
      return Response.json({ access_token: "fresh", refresh_token: "rotated", expires_in: 3600 });
    });
    vi.stubGlobal("fetch", renew);
    await app.request(url + "/pull", { method: "POST" });
    expect(renew).toHaveBeenCalledOnce();
    if (reconnect) saveAccounts(owner, [{ ...original, projectId: source, token: "new", refresh: "newer", connectedAt: Date.now() + 1 }]);
    else await app.request(url, { method: "PATCH", body: JSON.stringify({ moveFrom: source, projectId: "south" }) });
    release();
    await new Promise(resolve => setImmediate(resolve));
    expect(findAccount(owner, "tiktok:tt")).toMatchObject({ projectId: "south", refresh: reconnect ? "newer" : "rotated" });
  }
});
