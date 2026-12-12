import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AuthVars } from "../auth";
import type { HostingInventory, HostingPreview } from "../../contracts/library-hosting";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "library-hosting-"));
process.env.DATA_DIR = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

vi.mock("./access", async (real) => ({
  ...await real<typeof import("./access")>(),
  givenLibrary: async (name: string) => name === "member",
}));
const { blobs, libraryDb, libraryStore } = await import("./db");
const { bulkApp } = await import("./bulk");
const { acceptLibraryFile, applyLibraryResult } = await import("../work/library-package");
const { followUpload, uploadWorkCurrent } = await import("./upload-work");
const { storedOriginal, serverProxy } = await import("./availability");
const { whereIs } = await import("./whereis");
const { WORK_V } = await import("../../contracts/work");
const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: c.req.header("x-user") ?? "owner", role: "user" } as never);
  await next();
});
app.route("/api/library", bulkApp);
const db = libraryDb();
const create = (id: string, upload = "all") => {
  db.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, 'owner', 'Tiny', 'local', ?, 0)").run(id, JSON.stringify({ upload, proxy: true, describe: false }));
  const request = (what: string, body?: unknown, username = "owner") =>
    app.request(`/api/library/${id}/hosting/${what}`, {
      headers: { "content-type": "application/json", "x-user": username },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  const preview = async () => (await (await request("preview")).json()) as HostingPreview;
  const inventory = async () => (await (await request("inventory")).json()) as HostingInventory;
  return { request, preview, inventory };
};
const probe = { duration: 10, format: "mov,mp4", width: 1920, height: 1080, vcodec: "h264", acodec: "aac", pixFmt: "yuv420p" };
function clip(library: string, v: string, key = `mac:${v}`) {
  db.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, ?, 'video', 'Tiny.mov', ?, 'owner', 1)").run(v, library, v);
  db.prepare(`INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at, mac_device, mac_path)
    VALUES (?, ?, 1, ?, 8, ?, ?, 'ready', 'owner', 1, 'mac', ?)`).run(v, v, key, `mac:${v}`, JSON.stringify(probe), `/Tiny/${v}.mov`);
  db.prepare(`INSERT INTO version_places (version_id, device, folder_id, path, state, source, confirmed_at, checked_at)
    VALUES (?, 'mac', '', ?, 'verified', 'drop', 1, 1)`).run(v, `/Tiny/${v}.mov`);
}
const put = async (key: string, content: string) => {
  const file = path.join(dir, "in");
  writeFileSync(file, content);
  await blobs.put(key, file);
};
function running(v: string) {
  followUpload(v);
  return db.prepare("UPDATE jobs SET state = 'running', held_by = 'mac', claim_id = 'first' WHERE version_id = ? AND kind = 'send' RETURNING id, version_id, kind").get(v) as { id: number; version_id: string; kind: string };
}

it("shows only verified bytes, counts one key once, excludes linked originals, and checks without billing changes", async () => {
  const { inventory, request } = create("objects");
  const key = "libraries/objects/v/one/source";
  clip("objects", "one", key);
  clip("objects", "other", key);
  clip("objects", "linked", "libraries/objects/v/link/source");
  db.prepare("UPDATE asset_versions SET source_path = '/Tiny/linked.mov' WHERE id = 'linked'").run();
  const proxy = "libraries/objects/v/one/proxy.mp4";
  await put(proxy, "tiny");
  db.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('one','proxy',?,99)").run(proxy);
  const spy = vi.spyOn(blobs, "stat");
  expect(await inventory()).toMatchObject({ originals: { unknown: 1, files: 0, bytes: 0 }, proxies: { files: 1, bytes: 4 }, linked: 1 });
  expect(whereIs("one")?.server).toMatchObject({ uncheckedOriginal: true, proxy: true });
  expect(spy).not.toHaveBeenCalled();
  expect((await request("check", {})).status).toBe(200);
  expect(await inventory()).toMatchObject({ originals: { missing: 1, unknown: 0 } });
  expect(storedOriginal("one")).toBe(false);
  expect(whereIs("one")?.server).toMatchObject({ missingOriginal: true, original: false });
  await put(key, "original");
  expect(await inventory()).toMatchObject({ originals: { files: 1, bytes: 8 }, proxies: { files: 1, bytes: 4 } });
  expect(storedOriginal("one")).toBe(true);
  await blobs.delete(proxy);
  expect(serverProxy("one")).toBe(false);
  expect(whereIs("one")?.server).toEqual({ original: true, proxy: false, missingProxy: true });
  expect(db.prepare("SELECT 1 FROM usage_daily WHERE library_id = 'objects'").get()).toBeUndefined();
  spy.mockRestore();
});

it("previews without writes, rejects stale approval, stops only this batch, and resumes only missing work", async () => {
  const { request, preview, inventory } = create("history", "none");
  for (const v of ["missing", "no", "gone", "held", "working", "old"]) clip("history", v);
  db.prepare("UPDATE assets SET upload = 'no' WHERE id = 'no'").run();
  db.prepare("UPDATE assets SET blur = 'yes' WHERE id = 'held'").run();
  db.prepare("UPDATE version_places SET state = 'gone' WHERE version_id = 'gone'").run();
  db.prepare("UPDATE assets SET current_version_id = NULL WHERE id = 'old'").run();
  db.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor) VALUES ('history', 'working', 'send', 'queued', 'owner'), ('history', 'missing', 'send', 'done', 'owner')").run();
  expect((await preview()).files).toBe(0);
  db.prepare("UPDATE libraries SET settings = json_set(settings, '$.upload', 'all') WHERE id = 'history'").run();
  const initial = await preview();
  expect(initial).toMatchObject({ files: 1, originals: 1, proxies: 1, originalBytes: 8, active: 1, unavailable: 1, exceptions: 2 });
  expect(db.prepare("SELECT state FROM jobs WHERE version_id = 'missing'").get()).toEqual({ state: "done" });
  db.prepare("UPDATE assets SET proxy = 'no' WHERE id = 'missing'").run();
  expect((await request("start", initial)).status).toBe(409);
  const approved = await preview();
  expect(approved).toMatchObject({ originals: 1, proxies: 0 });
  expect((await request("start", approved)).status).toBe(200);
  expect((await request("start", approved)).status).toBe(409);
  expect((await inventory()).jobs).toMatchObject({ queued: 1 });
  expect(await (await request("stop", {})).json()).toEqual({ stopped: 1 });
  expect(db.prepare("SELECT state FROM jobs WHERE version_id = 'working'").get()).toEqual({ state: "queued" });
  expect((await inventory()).jobs).toMatchObject({ queued: 0, stopped: 1 });
  expect((await request("start", await preview())).status).toBe(200);
  const job = running("missing");
  expect(await acceptLibraryFile(job.id, "mac", "original", Readable.from(["original"]), "first")).toBe(true);
  expect(await applyLibraryResult(job.id, "mac", { v: WORK_V, outcome: { done: true }, files: ["original"], probe }, "first")).toBe("done");
  expect((await preview()).files).toBe(0);
  expect(await inventory()).toMatchObject({ originals: { files: 1, bytes: 8 } });
});

it("limits archive transfers to the owner and shows members only the inventory", async () => {
  const { request } = create("access");
  expect((await request("inventory", undefined, "other")).status).toBe(404);
  expect(await (await request("inventory", undefined, "member")).json()).toMatchObject({ owner: false, jobs: null });
  for (const verb of ["preview", "start", "stop", "check"])
    expect((await request(verb, verb === "preview" ? undefined : {}, "member")).status).toBe(404);
});

it("discards an entire late result without replacing the live proxy or charging for staged files", async () => {
  const { recordDerived } = await import("./derived");
  create("late");
  clip("late", "inflight");
  const old = "libraries/late/v/inflight/proxy.mp4";
  await put(old, "existing");
  db.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('inflight','proxy',?,8)").run(old);
  const store = libraryStore("late");
  const real = store.put.bind(store);
  const keys: string[] = [];
  let current = true;
  const write = vi.spyOn(store, "put").mockImplementation(async (key, file) => {
    keys.push(key);
    const result = await real(key, file);
    if (keys.length === 2) current = false;
    return result;
  });
  const files = { original: path.join(dir, "original"), proxy: path.join(dir, "proxy") };
  for (const file of Object.values(files)) writeFileSync(file, "late result");
  try {
    await expect(recordDerived("inflight", { files, current: async () => current }, "owner")).rejects.toThrow("no longer requested");
  } finally { write.mockRestore(); }
  expect(keys).toHaveLength(2);
  for (const key of keys) expect(await store.stat(key)).toBeFalsy();
  expect((await store.stat(old))?.bytes).toBe(8);
  expect(storedOriginal("inflight")).toBe(false);
  expect(db.prepare("SELECT storage_key FROM derivatives WHERE version_id='inflight'").get()).toEqual({ storage_key: old });
});

it.each(["policy", "replacement", "claim"])("rejects a late upload after a change of %s", async (why) => {
  create(why);
  clip(why, why);
  const job = running(why);
  expect(uploadWorkCurrent(job)).toBe(true);
  expect(await acceptLibraryFile(job.id, "mac", "original", Readable.from(["original"]), "first")).toBe(true);
  if (why === "policy") {
    for (const mode of ["none", "all"]) db.prepare("UPDATE libraries SET settings = json_set(settings, '$.upload', ?) WHERE id = ?").run(mode, why);
  } else if (why === "replacement") db.prepare("UPDATE assets SET current_version_id = NULL WHERE id = ?").run(why);
  else db.prepare("UPDATE jobs SET claim_id = 'second' WHERE id = ?").run(job.id);
  expect(await applyLibraryResult(job.id, "mac", { v: WORK_V, outcome: { done: true }, files: ["original"], probe }, "first")).toBe("gone");
  expect(storedOriginal(why)).toBe(false);
  if (why === "claim") expect(db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id)).toEqual({ state: "running" });
});

it("keeps an iPhone receipt distinct from a hosted original and a cached proxy", async () => {
  const { inventory } = create("temporary", "none");
  const key = "libraries/temporary/v/phone/source";
  clip("temporary", "phone", key);
  await put(key, "original");
  db.prepare("INSERT INTO phone_receipts (version_id, source_key, bytes) VALUES ('phone', ?, 8)").run(key);
  db.prepare("INSERT INTO version_places (version_id, device, kind, folder_id, path, state, source, confirmed_at, checked_at) VALUES ('phone','mac','proxy','','','verified','work-claim',1,1)").run();
  expect(whereIs("phone")?.server).toEqual({ original: false, proxy: false, temporary: true });
  expect(await inventory()).toMatchObject({ originals: { files: 0 }, proxies: { files: 0 }, temporary: { files: 1, bytes: 8, verified: 0 }, cached: 1 });
  db.prepare("UPDATE phone_receipts SET verified_at=1 WHERE version_id='phone'").run();
  expect((await inventory()).temporary).toEqual({ files: 1, bytes: 8, verified: 1 });
  db.prepare("UPDATE phone_receipts SET removed_at=2 WHERE version_id='phone'").run();
  expect((await inventory()).temporary).toEqual({ files: 0, bytes: 0, verified: 0 });
});
