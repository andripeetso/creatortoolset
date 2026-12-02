import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Disk, StorageFolder } from "../../contracts/storage";
import type { FileRow } from "./reach";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-reach-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-reach-test-secret";

const { createUser, setOff } = await import("../users");
const app = (await import("../boot")).default;
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const { pairDevice, devicesSaved, setDeviceKinds } = await import("../lib/devices");
const { registerDeviceKinds } = await import("./engine");
const { blobs } = await import("../library/db");
const { downloadsAsk, fileFor, lightKey, rankOf, waitLine } = await import("./reach");

const json = async <T = any>(r: Response | Promise<Response>): Promise<T> => (await r).json() as Promise<T>;
const post = (token: string, url: string, body: unknown) =>
  app.request(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const claim = (token: string, kinds: string[]) => json<{ job: { id: number; kind: string; editId: string; footage?: unknown } | null }>(post(token, "/api/devices/relay/editor/claim", { kinds }));

const row = (r: Partial<FileRow>): FileRow => ({ id: "v", source_key: "k", source_path: null, mac_path: null, mac_device: null, proxy: null, ...r });
const serverWork = (on: boolean) => writeFileSync(path.join(dir, "server-work.json"), JSON.stringify({ on, v: 2 }));

describe("how a computer gets at a file", () => {
  const onMac = row({ source_key: "mac:v", mac_path: "/Users/tiny/Movies/a.mp4", mac_device: "mac" });
  const nobody = () => false;
  it("on the computer it was indexed on, else not at all when the server has no copy", () => {
    expect(fileFor(onMac, "mac", [], nobody)).toEqual({ path: "/Users/tiny/Movies/a.mp4" });
    expect(fileFor(onMac, "pc", [], nobody)).toBeNull();
  });
  it("from the server's copy: only its proxy, never the original", () => {
    expect(fileFor(row({}), "pc", [], nobody)).toBeNull();
    expect(fileFor(row({ proxy: "p" }), "pc", [], nobody)).toEqual({ copy: "proxy" });
    expect(fileFor({ ...onMac, proxy: "p" }, "pc", [], nobody)).toEqual({ copy: "proxy" });
    expect(fileFor({ ...onMac, source_key: "p", proxy: "p" }, "pc", [], nobody)).toEqual({ copy: "proxy" });   // upload "proxies": the original was dropped
    expect(fileFor({ ...onMac, source_key: "p", proxy: "p" }, "mac", [], nobody)).toEqual({ path: "/Users/tiny/Movies/a.mp4" });
  });
  it("a file light enough to need no proxy is its own light copy; a heavy one without a proxy is not reachable", () => {
    const probe = (w: number, h: number, vcodec = "h264") => JSON.stringify({ duration: 9, width: w, height: h, fps: 30, rotation: 0, format: "mov,mp4", vcodec, pixFmt: "yuv420p", acodec: "aac" });
    expect(fileFor(row({ probe: probe(1920, 1080) }), "pc", [], nobody)).toEqual({ copy: "proxy" });
    expect(lightKey(row({ probe: probe(1920, 1080) }))).toBe("k");
    expect(fileFor(row({ probe: probe(3840, 2160) }), "pc", [], nobody)).toBeNull();
    expect(lightKey(row({ probe: probe(3840, 2160), proxy: "p" }))).toBe("p");
    expect(lightKey(row({ source_key: "mac:v", probe: probe(1920, 1080) }))).toBeNull();
  });
  it("a computer with the share connected at another path reads the file there by itself, never the proxy", async () => {
    const { withMounts } = await import("../lib/storage");
    const mac: Disk[] = [{ path: "/Volumes/TINY FOOTAGE", name: "TINY FOOTAGE", freeGb: 900, network: true, server: "tiny-nas", fs: "smb", share: "TINY FOOTAGE" }];
    // as a Linux computer reports a cifs mount: //user@Tiny-NAS.local/TINY FOOTAGE on /mnt/tiny
    const linux: Disk[] = [{ path: "/mnt/tiny", name: "tiny", freeGb: 900, network: true, server: "tiny-nas.local", fs: "smb", share: "TINY FOOTAGE" }];
    const folder: StorageFolder = { id: "f", role: "footage", name: "SHOOTS", origin: { host: "mac", path: "/Volumes/TINY FOOTAGE/SHOOTS" }, make: false, createdAt: 0, reach: {} };
    const folders = withMounts([folder], [{ id: "mac", disks: mac }, { id: "linux", disks: linux }]);
    expect(folders[0]!.reach.linux?.path).toBe("/mnt/tiny/SHOOTS");
    // indexed on the Mac, and uploaded from it (the library job's file: from_path where it was sent from, a proxy here too)
    const clip = row({ source_key: "mac:v", mac_path: "/Volumes/TINY FOOTAGE/SHOOTS/day 1/a.mov", mac_device: "mac", proxy: "p" });
    expect(fileFor(clip, "linux", folders, nobody)).toEqual({ path: "/mnt/tiny/SHOOTS/day 1/a.mov" });
    expect(fileFor(clip, "laptop", folders, nobody)).toEqual({ copy: "proxy" });
  });
  it("ranks a step by its worst file", () => {
    expect(rankOf([{ path: "/a" }, { copy: "proxy" }])).toBe(2);
    expect(rankOf([{ path: "/a" }, null])).toBe(0);
    expect(rankOf([{ path: "/a" }])).toBe(3);
  });
});

let strong: { device: { id: string }; token: string };
let weak: { device: { id: string }; token: string };
let editId: string;
let cookie: string;

beforeAll(async () => {
  registerDeviceKinds(["reach-render"]);
  setOff(createUser("maker", "password1", { role: "user" }), []);
  const res = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "maker", password: "password1" }) });
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  strong = pairDevice("maker", "Big PC");
  weak = pairDevice("maker", "Laptop");
  // the file is on the laptop only, and the server has no copy (indexed where it is, never uploaded)
  libraryDb().exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_r', 'maker', 'R', 'local', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES ('ast_r1', 'lib_r', 'video', 'Take 1', 'maker', 0, NULL);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, mac_path, mac_device) VALUES
      ('ver_r1', 'ast_r1', 1, 'mac:ver_r1', 1, 'x1', 'ready', 'maker', 0, '/Users/tiny/Movies/Cartwheel.mp4', '${weak.device.id}');
  `);
  editId = (await json<{ id: string }>(app.request("/api/editor", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "Reach", sources: ["ver_r1"] }) }))).id;
  // both online and reporting: the PC is far roomier, so balancing by kind alone would always pick it
  await post(strong.token, "/api/devices/relay/report", { drivers: [], homes: [], machine: { os: "linux", cpus: 32, memGb: 64, freeGb: 48, load: 0.05 } });
  await post(weak.token, "/api/devices/relay/report", { drivers: [], homes: [], machine: { os: "mac", cpus: 8, memGb: 16, freeGb: 4, load: 0.3 } });
  setDeviceKinds(strong.device.id, ["reach-render"]);
});
afterAll(async () => {
  await devicesSaved();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(rootReplaced)("a heavy step goes to a computer that can read its files", () => {
  it("the only computer with the footage takes it, though a stronger one is online and free", async () => {
    enqueueJob(libraryDb(), "maker", `${editId}:v1`, "reach-render", "maker", false, "edit_jobs");
    // before: balancing picked the PC for the kind, so the laptop was told nothing waits, and the step sat queued
    expect((await claim(weak.token, ["reach-render"])).job).toMatchObject({ kind: "reach-render", editId });
  });
  it("the stronger computer is never handed a step whose files it can't get at", async () => {
    enqueueJob(libraryDb(), "maker", `${editId}:v2`, "reach-render", "maker", false, "edit_jobs");
    expect((await claim(strong.token, ["reach-render"])).job).toBeNull();
    expect(libraryDb().prepare("SELECT state FROM edit_jobs WHERE version_id = ?").get(`${editId}:v2`)).toEqual({ state: "queued" });
  });
  it("with a copy on the server: a free computer that reads it on its own disk first, else one that downloads its proxy", async () => {
    // a server copy is fetched only while the server's video work is off (UNIFIED-PRD 4.7): server rendering off here
    serverWork(false);
    libraryDb().exec("UPDATE asset_versions SET source_key = 'k_r1' WHERE id = 'ver_r1'; INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('ver_r1', 'proxy', 'libraries/lib_r/ver_r1/proxy.mp4', 1)");
    // the laptop is busy with v1, so the PC takes v2 from the server's copy rather than leave it waiting
    expect((await claim(strong.token, ["reach-render"])).job).toMatchObject({ kind: "reach-render", editId });
    // both free: the laptop has the file on its disk, which beats a download
    libraryDb().exec("UPDATE edit_jobs SET state = 'done', device = NULL WHERE kind = 'reach-render'");
    enqueueJob(libraryDb(), "maker", `${editId}:v3`, "reach-render", "maker", false, "edit_jobs");
    expect((await claim(strong.token, ["reach-render"])).job).toBeNull();
    expect((await claim(weak.token, ["reach-render"])).job).toMatchObject({ kind: "reach-render", editId });
    // server rendering on: the server runs the step, so the computer that lacks the file gets no copy
    serverWork(true);
    enqueueJob(libraryDb(), "maker", `${editId}:v5`, "reach-render", "maker", false, "edit_jobs");
    expect((await claim(strong.token, ["reach-render"])).job).toBeNull();
  });
  it("hands the computer that takes it the paths on its own disks: a shared folder found at another path", async () => {
    // the folder was added on the laptop (a Mac) and the PC found its marker at /mnt/footage
    mkdirSync(path.join(dir, "storage"), { recursive: true });
    const folder = { id: "fold1", role: "footage", name: "Footage", origin: { host: weak.device.id, path: "/Volumes/Footage" }, make: false, createdAt: 0, reach: { [strong.device.id]: { path: "/mnt/footage", at: 1 } } };
    writeFileSync(path.join(dir, "storage", "maker.json"), JSON.stringify({ folders: [folder] }));
    libraryDb().exec(`
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES ('ast_r2', 'lib_r', 'video', 'Take 2', 'maker', 0, NULL);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, mac_path, mac_device) VALUES
        ('ver_r2', 'ast_r2', 1, 'mac:ver_r2', 1, 'x2', 'ready', 'maker', 0, '/Volumes/Footage/Shoot 1/b.mp4', '${weak.device.id}');
    `);
    const other = (await json<{ id: string }>(app.request("/api/editor", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "Shared", sources: ["ver_r2"] }) }))).id;
    enqueueJob(libraryDb(), "maker", `${other}:v1`, "reach-render", "maker", false, "edit_jobs");
    // the laptop is busy with v3, so the PC takes it, reading the file where it is on its own disk
    expect((await claim(strong.token, ["reach-render"])).job).toMatchObject({ editId: other, footage: [{ id: "ver_r2", path: "/mnt/footage/Shoot 1/b.mp4" }] });
  });
  it("a computer that takes a step from the server's copy downloads its proxy, and only the one holding the step can", async () => {
    const key = "libraries/lib_r/ver_r1/source.mp4";
    for (const [k, text] of [[key, "take one"], ["libraries/lib_r/ver_r1/proxy.mp4", "take one, smaller"]] as const) {
      const file = path.join(dir, `${path.basename(k)}`);
      writeFileSync(file, text);
      await blobs.put(k, file);
    }
    serverWork(false);
    libraryDb().exec(`UPDATE asset_versions SET source_key = '${key}' WHERE id = 'ver_r1'; UPDATE edit_jobs SET state = 'done', device = NULL WHERE device = '${strong.device.id}' OR state = 'queued'`);
    enqueueJob(libraryDb(), "maker", `${editId}:v4`, "reach-render", "maker", false, "edit_jobs");
    const job = (await claim(strong.token, ["reach-render"])).job!;
    expect(job.footage).toEqual([{ id: "ver_r1", copy: "proxy" }]);
    const get = (token: string, version: string) => app.request(`/api/devices/relay/editor/job/${job.id}/footage/${version}`, { headers: { authorization: `Bearer ${token}` } });
    const got = await get(strong.token, "ver_r1");
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("take one, smaller");
    expect((await get(weak.token, "ver_r1")).status).toBe(404);
    expect((await get(strong.token, "ver_r2")).status).toBe(404);   // not this step's file
  });
  it("a step no free computer can read says why, in one line", async () => {
    // only the laptop has Take 2 (in the laptop's Footage folder); the PC never found that folder
    writeFileSync(path.join(dir, "storage", "maker.json"), JSON.stringify({ folders: [{ id: "fold1", role: "footage", name: "Footage", origin: { host: weak.device.id, path: "/Volumes/Footage" }, make: false, createdAt: 0, reach: {} }] }));
    const other = (await json<{ id: string }>(app.request("/api/editor", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "Laptop only", sources: ["ver_r2"] }) }))).id;
    setDeviceKinds(weak.device.id, ["reach-render"]);
    const job = { kind: "reach-render", version_id: `${other}:v1` };
    libraryDb().exec(`UPDATE edit_jobs SET state = 'done', device = NULL WHERE device = '${weak.device.id}'`);
    expect(waitLine("maker", job)).toBeUndefined();   // the laptop is free: it is about to take it
    libraryDb().exec(`UPDATE edit_jobs SET state = 'running', device = '${weak.device.id}' WHERE version_id = '${editId}:v1'`);
    expect(waitLine("maker", job)).toBe("Only Laptop can read Footage");
    // the Mac it was indexed on is gone and no folder holds it: named by its file
    libraryDb().exec("UPDATE asset_versions SET mac_device = 'gone' WHERE id = 'ver_r2'");
    writeFileSync(path.join(dir, "storage", "maker.json"), JSON.stringify({ folders: [] }));
    expect(waitLine("maker", job)).toBe("No computer can read b.mp4: add its folder to a computer in Settings → Folders");
    expect(waitLine("maker", { kind: "cards-draw", version_id: `${other}:v1` })).toBeUndefined();   // reads no footage
  });
  it("a step no computer reads asks to turn Downloads on only while the person's Downloads is off", async () => {
    serverWork(false);
    const edit = (await json<{ id: string }>(app.request("/api/editor", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "Downloads off", sources: ["ver_r2"] }) }))).id;
    const job = { kind: "reach-render", version_id: `${edit}:v1`, actor: "maker" };
    libraryDb().exec("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('ver_r2', 'proxy', 'libraries/lib_r/ver_r2/proxy.mp4', 1)");
    expect(downloadsAsk(job)).toBeUndefined();   // Downloads on by default: the server's copy is fetched, nothing to ask
    const put = (mode: string) => app.request("/api/library/offline/downloads", { method: "PUT", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ library: libraryDb().prepare("SELECT a.library_id AS id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = 'ver_r2'").get()!.id, mode }) });
    expect((await put("none")).status).toBe(200);
    expect(downloadsAsk(job)).toEqual({ libraryId: expect.any(String), workspace: expect.any(String) });
    expect((await put("needed")).status).toBe(200);
    expect(downloadsAsk(job)).toBeUndefined();   // Turn on: nothing more to ask, the step fetches the copy
  });
  it("lightKey returns the server original when no server proxy will exist (Originals-only or proxy skipped), respecting Blur faces and pending proxy jobs", () => {
    const heavy = JSON.stringify({ duration: 9, width: 1728, height: 3072, fps: 30, rotation: 0, format: "mov,mp4", vcodec: "hevc", pixFmt: "yuv420p10le", acodec: "aac" });
    libraryDb().exec(`
      INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES
        ('lib_orig_blur', 'maker', 'OrigBlur', 'local', '{"upload":"originals","proxy":true,"blurFaces":true}', 0),
        ('lib_all_proxy', 'maker', 'AllProxy', 'local', '{"upload":"all","proxy":true}', 0);
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at, blur, proxy, trashed_at) VALUES
        ('ast_ob_no', 'lib_orig_blur', 'video', 'NoBlur', 'maker', 0, 'no', 'no', NULL),
        ('ast_ob_wait', 'lib_orig_blur', 'video', 'WaitBlur', 'maker', 0, NULL, 'no', NULL),
        ('ast_ap_skip', 'lib_all_proxy', 'video', 'SkipProxy', 'maker', 0, NULL, 'no', NULL),
        ('ast_ap_on', 'lib_all_proxy', 'video', 'HasProxyOn', 'maker', 0, NULL, NULL, NULL);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe) VALUES
        ('ver_ob_no', 'ast_ob_no', 1, 'k_ob_no', 500, 's1', 'ready', 'maker', 0, '${heavy}'),
        ('ver_ob_wait', 'ast_ob_wait', 1, 'k_ob_wait', 500, 's2', 'ready', 'maker', 0, '${heavy}'),
        ('ver_ap_skip', 'ast_ap_skip', 1, 'k_ap_skip', 500, 's3', 'ready', 'maker', 0, '${heavy}'),
        ('ver_ap_on', 'ast_ap_on', 1, 'k_ap_on', 500, 's4', 'ready', 'maker', 0, '${heavy}');
    `);
    // Originals-only + Blur faces on: clip kept as filmed (blur = 'no') uses server original; unblurred clip waiting for blur stays blocked
    expect(lightKey(row({ id: "ver_ob_no", source_key: "k_ob_no", library_id: "lib_orig_blur", probe: heavy }))).toBe("k_ob_no");
    expect(lightKey(row({ id: "ver_ob_wait", source_key: "k_ob_wait", library_id: "lib_orig_blur", probe: heavy }))).toBeNull();
    // Upload "all" + proxy skipped (assets.proxy = 'no'): uses server original unless a proxy job is queued
    expect(lightKey(row({ id: "ver_ap_skip", source_key: "k_ap_skip", library_id: "lib_all_proxy", probe: heavy }))).toBe("k_ap_skip");
    enqueueJob(libraryDb(), "lib_all_proxy", "ver_ap_skip", "proxy", "maker");
    expect(lightKey(row({ id: "ver_ap_skip", source_key: "k_ap_skip", library_id: "lib_all_proxy", probe: heavy }))).toBeNull();
    // Upload "all" + proxy enabled: heavy clip without proxy is still not returned as lightKey
    expect(lightKey(row({ id: "ver_ap_on", source_key: "k_ap_on", library_id: "lib_all_proxy", probe: heavy }))).toBeNull();

    // Pre-proxySince clip (created before Generate proxies was turned on) and Finals clip with finalsUpload: "originals" both return server original
    libraryDb().exec(`
      UPDATE libraries SET settings = '{"upload":"all","proxy":true,"proxySince":1000,"finalsUpload":"originals"}' WHERE id = 'lib_all_proxy';
      INSERT INTO collections (id, library_id, parent_id, kind, name, created_at) VALUES ('col_finals', 'lib_all_proxy', NULL, 'manual', 'Finals', 0);
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at, blur, proxy, trashed_at) VALUES
        ('ast_ap_new', 'lib_all_proxy', 'video', 'AfterProxySince', 'maker', 2000, NULL, NULL, NULL),
        ('ast_ap_final', 'lib_all_proxy', 'video', 'FinalOrig', 'maker', 2000, NULL, NULL, NULL);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe) VALUES
        ('ver_ap_new', 'ast_ap_new', 1, 'k_ap_new', 500, 's5', 'ready', 'maker', 2000, '${heavy}'),
        ('ver_ap_final', 'ast_ap_final', 1, 'k_ap_final', 500, 's6', 'ready', 'maker', 2000, '${heavy}');
      INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES ('col_finals', 'ast_ap_final', 0, 'maker');
    `);
    expect(lightKey(row({ id: "ver_ap_on", source_key: "k_ap_on", library_id: "lib_all_proxy", probe: heavy }))).toBe("k_ap_on");
    expect(lightKey(row({ id: "ver_ap_new", source_key: "k_ap_new", library_id: "lib_all_proxy", probe: heavy }))).toBeNull();
    expect(lightKey(row({ id: "ver_ap_final", source_key: "k_ap_final", library_id: "lib_all_proxy", probe: heavy }))).toBe("k_ap_final");
  });
});
