import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
const { dropConnectors, findAccount, saveAccounts } = await import("./lib/connectors/store");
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

beforeEach(() => {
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
afterEach(() => vi.unstubAllGlobals());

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
