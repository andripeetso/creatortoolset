import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthVars } from "../auth";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "library-uploads-"));
process.env.DATA_DIR = dir;
// the reserve has its own tests below; the test disk may be a small one others fill meanwhile (a /tmp in memory)
process.env.LIBRARY_DISK_RESERVE_GB = "0";
const { libraryDb } = await import("./db");
const { libraryApp, recordVersion } = await import("./routes");

afterAll(() => {
  delete process.env.LIBRARY_DISK_RESERVE_GB;
  rmSync(dir, { recursive: true, force: true });
});

// the test account is named in x-user; the real gate (api/boot.ts) sets the same user
const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: c.req.header("x-user") ?? "", role: "user" } as never);
  return next();
});
app.route("/api/library", libraryApp);

const who = (user: string) => ({ "x-user": user });
const read = async (r: Response | Promise<Response>): Promise<any> => (await r).json();
const clip = (n: number, salt = 0) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + salt) % 251));

beforeAll(() => {
  libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_a', 'owner-a', 'A', 'local', '{\"upload\":\"all\"}', 0)").run();
});

const create = (user: string, size: number, extra: Record<string, unknown> = {}) =>
  app.request("/api/library/lib_a/uploads", {
    method: "POST",
    headers: { ...who(user), "content-type": "application/json" },
    body: JSON.stringify({ filename: "Clip.mp4", size, ...extra }),
  });

const patch = (user: string, id: string, offset: number, body: Buffer | ReadableStream<Uint8Array>, length: number) =>
  app.request(`/api/library/uploads/${id}`, {
    method: "PATCH",
    headers: { ...who(user), "upload-offset": String(offset), "content-length": String(length) },
    body: body as never,
    duplex: "half",
  } as RequestInit);

const head = (user: string, id: string) => app.request(`/api/library/uploads/${id}`, { method: "HEAD", headers: who(user) });
const finish = (user: string, id: string) => app.request(`/api/library/uploads/${id}/finish`, { method: "POST", headers: who(user) });

describe("recordVersion search indexing", () => {
  const version = (id: string) => ({ libraryId: "lib_a", versionId: id, sourceKey: id, filename: `${id}.mp4`, size: 1, sha256: id, by: "owner-a" });
  const rows = (id: string) => libraryDb().prepare("SELECT title, tags FROM search_assets WHERE asset_id = ?").all(id);

  beforeEach(() => {
    libraryDb().exec("BEGIN");
    return () => libraryDb().exec("ROLLBACK");
  });

  it("indexes a generated ID without scanning for a previous row", () => {
    const d = libraryDb();
    const prepare = vi.spyOn(d, "prepare");
    try {
      const id = recordVersion(d, { ...version("Sunrise"), assetId: null });
      expect(rows(id)).toEqual([{ title: "Sunrise", tags: "" }]);
      expect(prepare).not.toHaveBeenCalledWith(expect.stringMatching(/DELETE FROM search_assets/i));
    } finally {
      prepare.mockRestore();
    }
  });

  it("keeps one row with the clip's title and tags across replacements and linked blur versions", () => {
    const d = libraryDb();
    const id = recordVersion(d, version("Beach"));
    d.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES (?, 'summer', 'user')").run(id);
    expect(recordVersion(d, { ...version("Retake"), assetId: id })).toBe(id);
    expect(rows(id)).toEqual([{ title: "Beach", tags: "summer" }]);
    expect(recordVersion(d, { ...version("Blurred"), blurredOf: "Retake" })).toBe(id);
    expect(rows(id)).toEqual([{ title: "Beach", tags: "summer" }]);
  });

  it("clears stale search rows even when the supplied ID is empty", () => {
    const d = libraryDb();
    d.exec("INSERT INTO search_assets (asset_id, library_id, title) VALUES ('', 'lib_a', 'Old')");
    expect(recordVersion(d, { ...version("New"), assetId: "" })).toBe("");
    expect(rows("")).toEqual([{ title: "New", tags: "" }]);
  });
});

describe("library uploads", () => {
  it("keeps a single long upload visible before the request ends and records the final byte count", async () => {
    const data = clip(2000);
    const { id } = await read(create("owner-a", data.length));
    const row = () => libraryDb().prepare("SELECT received, expires_at FROM uploads WHERE id = ?").get(id) as { received: number; expires_at: number };
    const started = row().expires_at;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
    const result = patch("owner-a", id, 0, body, data.length);
    stream.enqueue(data.subarray(0, 800));
    try {
      await vi.waitFor(() => expect(row().received).toBe(800), { timeout: 4000 });
      expect(row().expires_at).toBeGreaterThan(started);
    } finally {
      stream.enqueue(data.subarray(800));
      stream.close();
    }
    expect((await result).status).toBe(204);
    expect(row().received).toBe(data.length);
  });

  it("resumes after a cut connection: the stored bytes give the offset, and the retry from it succeeds", async () => {
    const data = clip(3000, 1);
    const init = await read(create("owner-a", data.length));
    expect(init).toMatchObject({ offset: 0, chunkSize: 32 * 1024 * 1024 });

    // the connection drops partway through a 1000-byte chunk: whatever reached the disk is the offset
    const cut = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(data.subarray(0, 500));
        ctrl.error(new Error("connection reset"));
      },
    });
    const dropped = await patch("owner-a", init.id, 0, cut, 1000);
    expect(dropped.status).toBe(409);
    const { offset } = await read(dropped) as { offset: number };
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(offset).toBeLessThanOrEqual(500);

    // the browser asks where it is, then resumes from there
    expect((await head("owner-a", init.id)).headers.get("upload-offset")).toBe(String(offset));
    const rest = await patch("owner-a", init.id, offset, data.subarray(offset), data.length - offset);
    expect(rest.status).toBe(204);
    expect(rest.headers.get("upload-offset")).toBe("3000");

    const done = await finish("owner-a", init.id);
    expect(done.status).toBe(200);
    expect(await read(done)).toMatchObject({ assetId: expect.any(String), versionId: expect.any(String) });
  });

  it("answers a wrong Upload-Offset with 409 and the offset the file is at", async () => {
    const data = clip(2000, 2);
    const init = await read(create("owner-a", data.length));
    expect((await patch("owner-a", init.id, 0, data.subarray(0, 1000), 1000)).status).toBe(204);
    const stale = await patch("owner-a", init.id, 0, data.subarray(0, 1000), 1000);
    expect(stale.status).toBe(409);
    expect(await read(stale)).toMatchObject({ offset: 1000 });
  });

  it("rejects a finish whose bytes are not all in (size mismatch)", async () => {
    const data = clip(3000, 3);
    const init = await read(create("owner-a", data.length));
    expect((await patch("owner-a", init.id, 0, data.subarray(0, 2000), 2000)).status).toBe(204);
    const early = await finish("owner-a", init.id);
    expect(early.status).toBe(409);
    expect(await read(early)).toMatchObject({ offset: 2000 });
  });

  it("returns duplicateOf for the same sha256 and creates no second asset", async () => {
    const data = clip(1500, 4);
    const count = () => (libraryDb().prepare("SELECT COUNT(*) AS n FROM assets WHERE library_id = 'lib_a'").get() as { n: number }).n;

    const first = await read(create("owner-a", data.length));
    expect((await patch("owner-a", first.id, 0, data, data.length)).status).toBe(204);
    const made = await read(finish("owner-a", first.id));
    const before = count();

    const second = await read(create("owner-a", data.length));
    expect((await patch("owner-a", second.id, 0, data, data.length)).status).toBe(204);
    expect(await read(finish("owner-a", second.id))).toEqual({ duplicateOf: made.assetId });
    expect(count()).toBe(before);
    expect(libraryDb().prepare("SELECT title FROM search_assets WHERE asset_id = ?").all(made.assetId)).toEqual([{ title: "Clip" }]);
  });

  it("downloads the original under its own name, letters like õ included; the picture to play has no name", async () => {
    const data = clip(1200, 9);
    const up = await read(create("owner-a", data.length, { filename: "Õhtune hüpe.MOV" }));
    expect((await patch("owner-a", up.id, 0, data, data.length)).status).toBe(204);
    const { versionId } = await read(finish("owner-a", up.id));
    const source = await app.request(`/api/library/media/${versionId}/source`, { headers: who("owner-a") });
    expect(source.status).toBe(200);
    expect(source.headers.get("content-disposition")).toBe(`attachment; filename="_htune h_pe.mov"; filename*=UTF-8''%C3%95htune%20h%C3%BCpe.mov`);
    expect(Buffer.from(await source.arrayBuffer()).equals(data)).toBe(true);
    const play = await app.request(`/api/library/media/${versionId}/play`, { headers: who("owner-a") });
    expect(play.headers.get("content-disposition")).toBeNull();
  });

  it("refuses to start an upload when it would leave less than the disk reserve free", async () => {
    process.env.LIBRARY_DISK_RESERVE_GB = "1000000000";
    try {
      const res = await create("owner-a", 1024);
      expect(res.status).toBe(507);
      expect(await read(res)).toMatchObject({ code: "disk_reserve" });
    } finally {
      process.env.LIBRARY_DISK_RESERVE_GB = "0";
    }
  });

  it("says the real numbers when a file is larger than this server takes, and has no such limit on the person's own computer", async () => {
    const GB = 1024 ** 3;
    process.env.LIBRARY_MAX_UPLOAD_GB = "8";
    process.env.LIBRARY_WATCH_FOLDERS = "0"; // a hosted server, or another account on that computer
    try {
      const res = await create("owner-a", Math.round(12.4 * GB));
      expect(res.status).toBe(413);
      expect(await read(res)).toEqual({ error: "This file is 12.4 GB. This server takes files up to 8 GB. Export a smaller copy and upload that.", code: "too_large" });
      process.env.LIBRARY_MAX_UPLOAD_GB = "0.000001"; // about 1 KB, so a small file is over it
      expect((await create("owner-a", 5000)).status).toBe(413);
      process.env.LIBRARY_WATCH_FOLDERS = "1"; // a server its operator opened to folders is still a server: the limit stays
      expect((await create("owner-a", 5000)).status).toBe(413);
      delete process.env.LIBRARY_WATCH_FOLDERS; // the person's own computer (a local server, as these tests run): only the disk counts
      expect((await create("owner-a", 5000)).status).toBe(201);
    } finally {
      delete process.env.LIBRARY_MAX_UPLOAD_GB;
      delete process.env.LIBRARY_WATCH_FOLDERS;
    }
  });

  it("replaces an asset with a new version", async () => {
    libraryDb().prepare("INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_owner', 'lib_a', 'video', 'O', 'owner-a', ?)").run(Date.now());
    expect((await create("owner-a", 1024, { replacesAssetId: "ast_owner" })).status).toBe(201);
    expect((await create("owner-a", 1024, { replacesAssetId: "ast_missing" })).status).toBe(404);
  });

  it("enforces Content-Length bounds and disk reserve on PATCH /uploads/:uploadId while rolling back oversized or short chunks", async () => {
    const data = clip(1000, 21);
    const init = await read(create("owner-a", data.length));
    expect((await patch("owner-a", init.id, 0, data.subarray(0, 400), 400)).status).toBe(204);

    // Missing Content-Length -> 411; zero Content-Length -> 400
    const missingLen = await app.request(`/api/library/uploads/${init.id}`, {
      method: "PATCH",
      headers: { ...who("owner-a"), "upload-offset": "400" },
      body: "x",
    });
    expect(missingLen.status).toBe(411);
    expect((await patch("owner-a", init.id, 400, Buffer.alloc(0), 0)).status).toBe(400);

    // Oversized stream (> Content-Length) -> 413 and staged offset stays at 400
    const overStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(data.subarray(400, 700));
        ctrl.close();
      },
    });
    expect((await patch("owner-a", init.id, 400, overStream, 200)).status).toBe(413);
    expect((await head("owner-a", init.id)).headers.get("upload-offset")).toBe("400");

    // Clean-EOF short stream (< Content-Length) -> 400 and staged offset stays at 400
    const shortStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(data.subarray(400, 500));
        ctrl.close();
      },
    });
    expect((await patch("owner-a", init.id, 400, shortStream, 200)).status).toBe(400);
    expect((await head("owner-a", init.id)).headers.get("upload-offset")).toBe("400");

    // Disk reserve enforced on PATCH -> 507
    process.env.LIBRARY_DISK_RESERVE_GB = "1000000000";
    try {
      expect((await patch("owner-a", init.id, 400, data.subarray(400), 600)).status).toBe(507);
    } finally {
      process.env.LIBRARY_DISK_RESERVE_GB = "0";
    }

    // Resume from 400 still succeeds cleanly
    expect((await patch("owner-a", init.id, 400, data.subarray(400), 600)).status).toBe(204);
    expect((await finish("owner-a", init.id)).status).toBe(200);
  });
});

describe("library: an account's first library", () => {
  it("is its own (the local account too), and nobody else's", async () => {
    // "local" is the account every request runs as when sign-in is off; a fresh install's first account is the same case
    const res = await app.request("/api/library", { method: "POST", headers: { ...who("local"), "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(201);
    const { libraries } = await read(app.request("/api/library", { headers: who("local") }));
    expect(libraries).toHaveLength(1);
    expect(await read(app.request("/api/library", { headers: who("owner-a") }))).toMatchObject({ libraries: [{ id: "lib_a" }] });
    expect((await app.request(`/api/library/${libraries[0].id}`, { method: "PATCH", headers: { ...who("owner-a"), "content-type": "application/json" }, body: "{}" })).status).toBe(404);
  });
});

describe("library: uploading into a folder", () => {
  const upload = async (collectionId: string, salt: number) => {
    const data = clip(800, salt);
    const init = await read(create("owner-a", data.length, { collectionId }));
    expect((await patch("owner-a", init.id, 0, data, data.length)).status).toBe(204);
    return read(finish("owner-a", init.id));
  };
  const items = (cid: string) =>
    (libraryDb().prepare("SELECT asset_id, added_by FROM collection_items WHERE collection_id = ?").all(cid) as { asset_id: string; added_by: string }[]);

  beforeAll(() => {
    const add = libraryDb().prepare("INSERT INTO collections (id, library_id, name, kind, query, created_at, created_by) VALUES (?, 'lib_a', ?, ?, ?, 0, 'owner-a')");
    add.run("col_folder", "Folder", "manual", null);
    add.run("col_gone", "Gone", "manual", null);
    add.run("col_smart", "Smart", "smart", "{}");
  });

  it("puts the finished asset in the folder the upload was started in", async () => {
    const { assetId } = await upload("col_folder", 11);
    expect(items("col_folder")).toEqual([{ asset_id: assetId, added_by: "owner-a" }]);
  });

  it("finishes without the folder when it was deleted meanwhile, and refuses a smart folder up front", async () => {
    const data = clip(800, 12);
    const init = await read(create("owner-a", data.length, { collectionId: "col_gone" }));
    libraryDb().prepare("DELETE FROM collections WHERE id = 'col_gone'").run();
    expect((await patch("owner-a", init.id, 0, data, data.length)).status).toBe(204);
    expect(await read(finish("owner-a", init.id))).toMatchObject({ assetId: expect.any(String) });
    expect(items("col_gone")).toEqual([]);
    expect((await create("owner-a", 800, { collectionId: "col_smart" })).status).toBe(409);
  });

  it("keeps the file's modified time it was uploaded with (Date filmed's fallback), never a clock before 1990", async () => {
    const add = async (modified: unknown, salt: number) => {
      const data = clip(800, salt);
      const init = await read(create("owner-a", data.length, { modified }));
      await patch("owner-a", init.id, 0, data, data.length);
      const { assetId } = await read(finish("owner-a", init.id));
      return (libraryDb().prepare("SELECT v.modified_at FROM assets a JOIN asset_versions v ON v.id = a.current_version_id WHERE a.id = ?").get(assetId) as { modified_at: number | null }).modified_at;
    };
    expect(await add(1_600_000_000_000, 14)).toBe(1_600_000_000_000);
    expect(await add(500, 15)).toBeNull();
  });

  it("takes an upload into the A-roll folder (the AI Editor's footage) and files it as A-roll", async () => {
    libraryDb().prepare(`INSERT INTO collections (id, library_id, name, kind, query, created_at, created_by) VALUES ('col_aroll', 'lib_a', 'A-roll', 'smart', '{"roll":"a"}', 0, 'owner-a')`).run();
    const { assetId } = await upload("col_aroll", 13);
    expect(libraryDb().prepare("SELECT roll, filed_roll FROM assets WHERE id = ?").get(assetId)).toEqual({ roll: "a", filed_roll: "a" });
  });
});

describe("library: a file added where it is (picked in the Mac app on its own server)", () => {
  // its real path, outside the data folder: macOS hands out /var/folders under /private
  const footage = realpathSync(mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "library-in-place-")));
  const add = (body: Record<string, unknown>) =>
    app.request("/api/library/lib_a/in-place", { method: "POST", headers: { ...who("owner-a"), "content-type": "application/json" }, body: JSON.stringify(body) });
  const version = (id: string) =>
    libraryDb().prepare("SELECT source_path, source_key, state FROM asset_versions WHERE id = ?").get(id) as { source_path: string; source_key: string; state: string };
  const file = path.join(footage, "Tiny Acrobatics C0001.MP4");

  beforeAll(() => {
    process.env.LIBRARY_WATCH_FOLDERS = "1";
    writeFileSync(file, clip(5000, 30));
  });
  afterAll(() => {
    delete process.env.LIBRARY_WATCH_FOLDERS;
    rmSync(footage, { recursive: true, force: true });
  });

  it("links it under its key instead of copying it, and the same file again is already in", async () => {
    const r = await add({ path: file, size: 5000, collectionId: "col_folder" });
    expect(r.status).toBe(200);
    const { assetId, versionId } = (await read(r)) as { assetId: string; versionId: string };
    const v = version(versionId);
    expect(v.source_path).toBe(file);
    expect(lstatSync(path.join(dir, "library", "blobs", v.source_key)).isSymbolicLink()).toBe(true);
    expect(libraryDb().prepare("SELECT 1 FROM collection_items WHERE collection_id = 'col_folder' AND asset_id = ?").get(assetId)).toBeTruthy();
    // its download is the file's own name
    const got = await app.request(`/api/library/media/${versionId}/source`, { headers: who("owner-a") });
    expect(got.headers.get("content-disposition")).toContain(`filename="${path.basename(file)}"`);
    // picked again: no second asset; the page's second ask for a file still being read gets it as added
    expect(await read(add({ path: file, size: 5000 }))).toEqual({ duplicateOf: assetId });
    expect(await read(add({ path: file, size: 5000, again: true }))).toEqual({ assetId, versionId });
    // the same bytes in another file are a duplicate too
    writeFileSync(path.join(footage, "copy.mp4"), clip(5000, 30));
    expect(await read(add({ path: path.join(footage, "copy.mp4"), size: 5000 }))).toEqual({ duplicateOf: assetId });
  });

  it("files local imports on a roll and in a folder under that roll", async () => {
    const d = libraryDb();
    d.prepare(`INSERT OR IGNORE INTO collections (id, library_id, name, kind, query, created_at) VALUES ('col_aroll', 'lib_a', 'A-roll', 'smart', '{"roll":"a"}', 0)`).run();
    d.prepare("INSERT INTO collections (id, library_id, name, kind, parent_id, created_at) VALUES ('roll_child', 'lib_a', 'Summer', 'manual', 'col_aroll', 0)").run();
    for (const [i, collectionId] of ["col_aroll", "roll_child"].entries()) {
      const pathOnDisk = path.join(footage, collectionId + ".mp4");
      writeFileSync(pathOnDisk, clip(5100 + i, 40 + i));
      const { assetId } = await read(add({ path: pathOnDisk, size: 5100 + i, collectionId })) as { assetId: string };
      expect(d.prepare("SELECT roll, filed_roll FROM assets WHERE id = ?").get(assetId)).toMatchObject({ roll: "a", filed_roll: "a" });
      if (i) expect(d.prepare("SELECT 1 FROM collection_items WHERE collection_id = ? AND asset_id = ?").get(collectionId, assetId)).toBeTruthy();
    }
  });

  it("refuses what an upload must do instead (the page then uploads), and a hosted server", async () => {
    writeFileSync(path.join(footage, "notes.txt"), "a script");
    mkdirSync(path.join(dir, "inside"), { recursive: true });
    writeFileSync(path.join(dir, "inside", "own.mp4"), clip(100, 31));
    writeFileSync(path.join(footage, "kept out.mp4"), clip(100, 33));
    chmodSync(path.join(footage, "kept out.mp4"), 0); // as macOS keeps a server out of Desktop or Downloads
    for (const body of [
      { path: "C0001.MP4", size: 5000 }, // not a full path
      { path: path.join(footage, "nope.mp4"), size: 1 },
      { path: footage, size: 1 }, // a folder
      { path: file, size: 4999 }, // changed since it was picked
      { path: path.join(footage, "notes.txt"), size: 8 },
      { path: path.join(dir, "inside", "own.mp4"), size: 100 }, // the app's own data
      { path: path.join(footage, "kept out.mp4"), size: 100 }, // this server may not read it
    ]) {
      const r = await add(body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(await read(r)).toMatchObject({ code: "invalid" });
    }
    expect((await add({ path: file, size: 5000, collectionId: "col_smart" })).status).toBe(404);
    expect((await app.request("/api/library/lib_a/in-place", { method: "POST", headers: { ...who("stranger"), "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    process.env.LIBRARY_WATCH_FOLDERS = "0";
    try {
      expect((await add({ path: file, size: 5000 })).status).toBe(403);
    } finally {
      process.env.LIBRARY_WATCH_FOLDERS = "1";
    }
  });

  it("refuses a file inside a folder one of the person's Media folders leaves out: picked, sent or indexed from a Mac alike", async () => {
    const { changeStorage } = await import("../devices-storage");
    const hidden = path.join(footage, "Day 1", "- No Share", "x.mp4");
    mkdirSync(path.dirname(hidden), { recursive: true });
    writeFileSync(hidden, clip(700, 34));
    // a Media folder of another computer that holds the same path: no computer named is no way around its list
    await changeStorage("owner-a", (st) => {
      st.folders.push({ id: "m_lo", role: "footage", name: "Footage", origin: { host: "mac_elsewhere", path: footage }, make: false, createdAt: 0, reach: {}, leaveOut: ["- NO SHARE"] });
    });
    try {
      const words = "Inside Source media: not imported as footage";
      const picked = await add({ path: hidden, size: 700 });
      expect(picked.status).toBe(400);
      expect(await read(picked)).toMatchObject({ error: words });
      const sent = await create("owner-a", 700, { fromPath: hidden, fromDevice: "mac_elsewhere" });
      expect(sent.status).toBe(400);
      expect(await read(sent)).toMatchObject({ error: words });
      const indexed = await app.request("/api/library/lib_a/on-mac", {
        method: "POST",
        headers: { ...who("owner-a"), "content-type": "application/json" },
        body: JSON.stringify({ name: "x.mp4", path: hidden, size: 700, quick: "c".repeat(64), frames: [] }),
      });
      expect(indexed.status).toBe(400);
      expect(await read(indexed)).toMatchObject({ error: words });
    } finally {
      await changeStorage("owner-a", (st) => {
        st.folders = st.folders.filter((f) => f.id !== "m_lo");
      });
    }
  });

  it("turns missing while its drive is away, deletes nothing, comes back with it, and says when it is in the trash", async () => {
    const { scanWatchFolders } = await import("./watch");
    const moved = path.join(footage, "Away.MP4");
    writeFileSync(moved, clip(3000, 32));
    const { assetId, versionId } = (await read(add({ path: moved, size: 3000 }))) as { assetId: string; versionId: string };
    renameSync(moved, `${moved}.away`);
    await scanWatchFolders(); // no watch folder at all: the in-place file is still looked after
    expect(version(versionId).state).toBe("missing");
    expect(libraryDb().prepare("SELECT 1 FROM assets WHERE id = ? AND trashed_at IS NULL").get(assetId)).toBeTruthy();
    renameSync(`${moved}.away`, moved);
    await scanWatchFolders();
    expect(version(versionId).state).not.toBe("missing");

    libraryDb().prepare("UPDATE assets SET trashed_at = ? WHERE id = ?").run(Date.now(), assetId);
    const r = await add({ path: moved, size: 3000 });
    expect(r.status).toBe(409);
    expect(await read(r)).toMatchObject({ error: expect.stringMatching(/trash/), code: "in_trash" });

    // a failed trashed version is unusable via Restore: re-dropping creates a fresh clip instead of returning 409
    libraryDb().prepare("UPDATE asset_versions SET state = 'failed' WHERE id = ?").run(versionId);
    const retry = await add({ path: moved, size: 3000 });
    expect(retry.status).toBe(200);
    const fresh = (await read(retry)) as { assetId?: string; versionId?: string };
    expect(fresh.assetId).toBeTruthy();
    expect(fresh.assetId).not.toBe(assetId);
  });
});

describe("a clip hidden while it waits on Folders left out (report.ts)", () => {
  it("is no duplicate: the same file is really added, so the content keeps a copy", async () => {
    const data = clip(1300, 41);
    const hash = createHash("sha256").update(data).digest("hex");
    libraryDb().prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, left_hidden_at) VALUES ('hid_lo', 'lib_a', 'video', 'Waiting', 'hid_lo_v', 'owner-a', 0, 1)").run();
    libraryDb().prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('hid_lo_v', 'hid_lo', 1, 'mac:hid_lo_v', 1300, ?, 'ready', 'owner-a', 0)").run(hash);
    const check = await read(app.request("/api/library/lib_a/uploads/check", { method: "POST", headers: { ...who("owner-a"), "content-type": "application/json" }, body: JSON.stringify({ size: 1300, sha256: hash }) }));
    expect(check.duplicateOf).toBeUndefined();
    const init = await read(create("owner-a", data.length));
    await patch("owner-a", init.id, 0, data, data.length);
    const done = await read(finish("owner-a", init.id));
    expect(done.duplicateOf).toBeUndefined();
    expect(done.assetId).toBeTruthy();
    expect(done.assetId).not.toBe("hid_lo");
  });
});

describe("saving a finished file into the library", () => {
  it("saves an output with only the input versions the caller may read", async () => {
    const { saveToLibrary } = await import("./routes");
    const data = clip(800, 20);
    const init = await read(create("owner-a", data.length));
    await patch("owner-a", init.id, 0, data, data.length);
    const source = (await read(finish("owner-a", init.id))) as { versionId: string };
    const render = path.join(dir, "render.mp4");
    writeFileSync(render, clip(900, 21));

    const saved = (await saveToLibrary("owner-a", render, "Tiny Acrobatics roll captioned.mp4", [source.versionId, "no-such-version"])) as {
      assetId: string;
      versionId: string;
    };
    expect(libraryDb().prepare("SELECT 1 FROM assets WHERE id = ?").get(saved.assetId)).toBeUndefined();
    expect(libraryDb().prepare("SELECT title, created_by FROM outputs WHERE id = ?").get(saved.assetId)).toEqual({
      title: "Tiny Acrobatics roll captioned",
      created_by: "owner-a",
    });
    expect(libraryDb().prepare("SELECT source_version_id FROM output_inputs WHERE version_id = ?").all(saved.versionId)).toEqual([
      { source_version_id: source.versionId },
    ]);
    expect(readFileSync(render).length).toBe(900); // the file stays where it was
    // the same bytes again: already there; another account: no library
    expect(await saveToLibrary("owner-a", render, "again.mp4", [])).toEqual({ duplicateOf: saved.assetId });
    expect(await saveToLibrary("stranger", render, "x.mp4", [])).toBeNull();
  });
});

describe("upload races and failures", () => {
  const root = path.join(dir, "library", "blobs", "libraries", "lib_a");
  const sources = () => (existsSync(root) ? readdirSync(root, { recursive: true }).filter((f) => String(f).endsWith("source")) : []);

  it("keeps one copy when two saves of the same bytes run at once", async () => {
    const { saveToLibrary } = await import("./routes");
    const render = path.join(dir, "twin.mp4");
    writeFileSync(render, clip(1100, 30));
    const before = sources().length;
    const [a, b] = (await Promise.all([
      saveToLibrary("owner-a", render, "twin one.mp4", []),
      saveToLibrary("owner-a", render, "twin two.mp4", []),
    ])) as { assetId?: string; duplicateOf?: string }[];
    const kept = [a, b].filter((r) => r.assetId);
    expect(kept).toHaveLength(1);
    const other = a.assetId ? b : a;
    expect(other.duplicateOf).toBe(kept[0].assetId);
    const copies = libraryDb().prepare("SELECT COUNT(*) AS n FROM output_versions v JOIN outputs s ON s.id = v.asset_id WHERE s.library_id = 'lib_a' AND v.sha256 = ?").get(createHash("sha256").update(readFileSync(render)).digest("hex")) as { n: number };
    expect(copies.n).toBe(1);
    expect(sources()).toHaveLength(before + 1); // the losing save's blob is removed
  });

  it("removes the moved original when the finish's transaction fails, and the upload is marked failed", async () => {
    const data = clip(1300, 40);
    const upload = () => read(create("owner-a", data.length, { filename: "Sunset.mp4" }));
    const matches = () => libraryDb().prepare("SELECT asset_id FROM search_assets WHERE search_assets MATCH 'Sunset'").all();
    const init = await upload();
    await patch("owner-a", init.id, 0, data, data.length);
    const before = sources().length;
    libraryDb().exec("CREATE TRIGGER test_boom BEFORE UPDATE OF state ON uploads WHEN NEW.state = 'done' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    try {
      expect((await finish("owner-a", init.id)).status).toBe(500);
    } finally {
      libraryDb().exec("DROP TRIGGER test_boom");
    }
    expect(sources()).toHaveLength(before);
    expect(libraryDb().prepare("SELECT state FROM uploads WHERE id = ?").get(init.id)).toEqual({ state: "failed" });
    expect(matches()).toEqual([]);

    const retry = await upload();
    await patch("owner-a", retry.id, 0, data, data.length);
    const { assetId } = await read(finish("owner-a", retry.id));
    expect(matches()).toEqual([{ asset_id: assetId }]);
  });

  it("answers a cancel with 409 while a chunk is being written, and drops the file once the chunk has ended", async () => {
    const data = clip(2000, 50);
    const init = await read(create("owner-a", data.length));
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        push = ctrl;
        ctrl.enqueue(data.subarray(0, 1000));
      },
    });
    const writing = patch("owner-a", init.id, 0, body, 2000);
    await new Promise((done) => setTimeout(done, 50));
    const cancel = () => app.request(`/api/library/uploads/${init.id}`, { method: "DELETE", headers: who("owner-a") });
    expect((await cancel()).status).toBe(409);
    const staged = (libraryDb().prepare("SELECT staging_path FROM uploads WHERE id = ?").get(init.id) as { staging_path: string }).staging_path;
    push.enqueue(data.subarray(1000));
    push.close();
    expect((await writing).status).toBe(204);
    expect((await cancel()).status).toBe(204);
    expect(existsSync(staged)).toBe(false);
  });
});

describe("filing duplicates into folders (fileDuplicate / fileInCollection)", () => {
  it("only files a duplicate when the caller has folder write permission (mayWrite) and never falsely reports filed for a photo in A-roll", async () => {
    const { fileDuplicate, fileInCollection } = await import("./routes");
    const d = libraryDb();
    d.prepare("INSERT INTO collections (id, library_id, name, kind, created_at) VALUES ('col_dup_test', 'lib_a', 'Folder', 'manual', 0)").run();
    d.prepare("INSERT INTO collections (id, library_id, name, kind, rule, created_at) VALUES ('col_aroll_test', 'lib_a', 'A-roll', 'smart', '{\"roll\":\"a\"}', 0)").run();
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('a_dup_img', 'lib_a', 'image', 'Photo', 'v_dup_img', 'owner-a', 0)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('v_dup_img', 'a_dup_img', 1, 'k_img', 10, 's_img', 'ready', 'owner-a', 0)").run();

    // non-owner (no libraryRole / mayWrite) cannot file an existing clip into a manual folder
    expect(await fileDuplicate("lib_a", "stranger", "a_dup_img", "v_dup_img", "col_dup_test")).toEqual({ duplicateOf: "a_dup_img" });
    expect(d.prepare("SELECT 1 FROM collection_items WHERE collection_id = 'col_dup_test' AND asset_id = 'a_dup_img'").get()).toBeUndefined();

    // owner can file it once, then a second drop does not report filed
    expect(await fileDuplicate("lib_a", "owner-a", "a_dup_img", "v_dup_img", "col_dup_test")).toEqual({ duplicateOf: "a_dup_img", filed: true });
    expect(await fileDuplicate("lib_a", "owner-a", "a_dup_img", "v_dup_img", "col_dup_test")).toEqual({ duplicateOf: "a_dup_img" });

    // dropping a photo into A-roll is skipped by fileRoll and must not falsely return true
    expect(fileInCollection(d, "lib_a", "a_dup_img", "col_aroll_test", "owner-a")).toBe(false);
  });
});
