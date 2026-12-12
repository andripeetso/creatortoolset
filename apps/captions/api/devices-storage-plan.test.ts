import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeEach, expect, it } from "vitest";
import { importDestination, type FolderPlan, type StorageFolder, type StorageState, type StorageView } from "../contracts/storage";
import type { AuthVars } from "./auth";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "storage-plan-"));
process.env.DATA_DIR = dir;
delete process.env.CT_LOCAL;
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { folderRevision, restoreFolderPlan, storageApp, storageOf, updateFolder, withFolderPlan } = await import("./devices-storage");
const { migrateStorage, storageFilePath } = await import("./lib/storage");
const { pairDevice } = await import("./lib/devices");
const { inRequestWorkspace } = await import("./lib/workspace-scope");
const { libraryDb } = await import("./library/db");
const { foldersFor } = await import("./library/helpers");
const user = "ana";
const mac = pairDevice(user, "Studio").device.id;
const file = storageFilePath(dir, user);
mkdirSync(path.dirname(file), { recursive: true });
mkdirSync(path.join(dir, "workshop", "projects"), { recursive: true });
for (const [id, name] of [["first", "Tiny Acrobatics"], ["second", "Climbers"]] as const) {
  writeFileSync(path.join(dir, "workshop", "projects", `${id}.json`), JSON.stringify({ id, owner: user, name, createdAt: id === "first" ? 1 : 2, updatedAt: 1 }));
  libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, 'Library', 'local', ?, 0)")
    .run(`lib_${id}`, user, JSON.stringify({ projectId: id }));
}
const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: user, role: "admin" } as AuthVars["user"]);
  return next();
});
app.use("*", inRequestWorkspace);
app.route("/storage", storageApp);
app.post("/fail", async (c) => withFolderPlan(c, await c.req.json<FolderPlan>(), async ({ before, after, publish, activate }) => {
  await publish(true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(before);
  activate();
  expect(await storageOf(user)).toEqual(before);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(after);
  return c.json({ error: "settings conflict" }, 409);
}));
const source = (id: string, workspace = "first"): StorageFolder => ({
  id, role: "footage", workspace, name: id, origin: { host: mac, path: `/Volumes/${id}` }, make: false, createdAt: 1, reach: {},
});
const headers = (workspace = "first") => ({ "x-ct-workspace": workspace, "content-type": "application/json" });
const view = async (workspace?: string) => (await app.request("/storage", { headers: headers(workspace) })).json() as Promise<StorageView>;
const post = (expectedRevision: string, plan: Partial<FolderPlan>, url = "/storage/plan") =>
  app.request(url, { method: "POST", headers: headers(), body: JSON.stringify({ host: mac, rows: [], expectedRevision, ...plan }) });
const legacy: StorageState = { schemaVersion: 3, folders: [source("Shared", "*"), source("A"), source("B")] };
beforeEach(() => { writeFileSync(file, JSON.stringify(legacy)); });

it.each(["{", "null", "{}", '{"folders":[null]}', '{"folders":"bad"}'])("preserves damaged folder settings on read and save: %s", async raw => {
  const revision = (await view()).revision!;
  writeFileSync(file, raw);
  const read = await app.request("/storage", { headers: headers() });
  expect(read.status).toBe(409);
  expect(await read.json()).toMatchObject({ error: expect.stringContaining("backup") });
  expect((await post(revision, {})).status).toBe(409);
  expect(readFileSync(file, "utf8")).toBe(raw);
});

it("reads legacy priority without writing, then remembers it when adding a source", async () => {
  const before = await view();
  expect(importDestination(before, mac, "first")?.id).toBe("A");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(legacy);
  const result = await post(before.revision!, { rows: [{ role: "footage", path: "/Volumes/C/" }] });
  expect(result.status).toBe(200);
  const after = await storageOf(user);
  expect((await post(before.revision!, { rows: [{ role: "footage", path: "/Volumes/C/" }] })).status).toBe(200);
  expect(await storageOf(user)).toEqual(after);
  expect((await post(before.revision!, { rows: [{ role: "footage", path: "/Volumes/D" }] })).status).toBe(409);
  expect(after.importFolders).toContainEqual({ workspace: "first", host: mac, folderId: "A" });
  expect(after.folders.map((f) => f.origin.path)).toContain("/Volumes/C");
  expect(importDestination(after, mac, "second")?.id).toBe("Shared");
});

it("selects B for computer saves and preserves both sources, even after rename, reorder and re-registration", async () => {
  const before = await view();
  expect((await post(before.revision!, { preferredPath: "/Volumes/B" })).status).toBe(200);
  const after = await storageOf(user);
  expect(after.folders).toEqual(legacy.folders);
  expect((await foldersFor(user, "lib_first", "media", "Shoot"))[mac]).toEqual({ id: "B", media: "/Volumes/B", path: "/Volumes/B/Imports/Shoot" });
  const next = migrateStorage({ ...after, folders: [...after.folders].reverse() }, undefined, (h) => h === mac ? "new" : h).st;
  next.folders.find((f) => f.id === "B")!.origin.path = "/Volumes/New";
  expect(importDestination(next, "new", "first")?.origin.path).toBe("/Volumes/New");
  expect(importDestination(next, "new", "second")?.id).toBe("Shared");
  await updateFolder(user, "B", (f) => ({ ...f, folderState: "disk_away", checkedAt: 2 }));
  expect((await view()).revision).toBe(folderRevision(after));
  expect(await foldersFor(user, "lib_first", "media", "Shoot")).toEqual({});
  expect(importDestination(await view(), mac, "first")).toBeUndefined();
});

it("asks for a new destination after removing or reassigning the selected source", async () => {
  const revision = (await view()).revision!;
  expect((await post(revision, { preferredPath: "/Volumes/B" })).status).toBe(200);
  expect((await app.request("/storage/folders/B", { method: "PATCH", headers: headers(), body: JSON.stringify({ workspaces: ["second"] }) })).status).toBe(200);
  expect(importDestination(await view(), mac, "first")).toBeUndefined();
  expect(importDestination(await view("second"), mac, "second")?.id).toBe("Shared");
  expect((await post((await view()).revision!, { preferredPath: "/Volumes/A" })).status).toBe(200);
  expect((await app.request("/storage/folders/A", { method: "DELETE", headers: headers() })).status).toBe(200);
  expect(importDestination(await view(), mac, "first")).toBeUndefined();
});

it("never publishes part of a plan, rejects stale writes and leaves newer revisions intact during recovery", async () => {
  const revision = (await view()).revision!;
  const project = { role: "projects" as const, path: "/Volumes/Projects" };
  expect((await post(revision, { rows: [project, { role: "footage", path: "/Volumes/A/child" }] })).status).toBe(400);
  expect((await post(revision, { rows: [project, { role: "footage", path: "/Volumes//Projects/" }] })).status).toBe(400);
  expect((await post(revision, { host: "unknown", rows: [project] })).status).toBe(400);
  expect((await post(revision, { preferredPath: "/Volumes/Unregistered" })).status).toBe(400);
  expect((await post(revision, { rows: [project] }, "/fail")).status).toBe(409);
  expect(await storageOf(user)).toEqual(legacy);
  const changes = await Promise.all([post(revision, { rows: [project] }), post(revision, { preferredPath: "/Volumes/B" })]);
  expect(changes.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await restoreFolderPlan(user, revision, legacy)).toBe(false);
  expect(await restoreFolderPlan(user, (await view()).revision!, legacy)).toBe(true);
  expect((await view()).revision).toBe(revision);
});
