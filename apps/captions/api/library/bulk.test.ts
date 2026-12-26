import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthVars } from "../auth";

// Many clips at once: the zip of their originals (what the caller may see, each named as it downloads alone), Redo on
// many, and the check before an upload whether the file is in the library already.
const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "library-bulk-"));
process.env.DATA_DIR = dir;
const { evictCache, isCachePinned } = await import("./storage/cache");
const { blobs, libraryDb } = await import("./db");
const { libraryApp } = await import("./routes");
const { searchApp } = await import("./search");
const { bulkApp, uniqueName } = await import("./bulk");
const { registerLibrarySlot, resetLibrarySlots } = await import("./sources");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: c.req.header("x-user") ?? "", role: "member" } as never);
  return next();
});
app.route("/api/library", libraryApp);
app.route("/api/library", searchApp);
app.route("/api/library", bulkApp);

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const call = (user: string, method: string, url: string, body?: unknown) =>
  Promise.resolve(
    app.request(url, {
      method,
      headers: { "x-user": user, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

/** a clip with its original on disk; `file: false` leaves the file out (a drive that is away) */
function seed(id: string, title: string, content: string, o: { kind?: string; file?: boolean } = {}) {
  const d = libraryDb();
  const v = `${id}-v1`;
  const key = `libraries/lib_z/v/${v}/source`;
  const bytes = Buffer.from(content);
  d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib_z', ?, ?, ?, 'owner-z', 1000)").run(id, o.kind ?? "video", title, v);
  d.prepare(
    "INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, state, created_by, created_at) VALUES (?, ?, 1, ?, ?, ?, 'video/mp4', 'ready', 'owner-z', 1000)",
  ).run(v, id, key, bytes.length, sha(bytes));
  if (o.file === false) return;
  const at = path.join(dir, "library", "blobs", ...key.split("/"));
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, bytes);
}

beforeAll(() => {
  libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_z', 'owner-z', 'Z', 'local', '{\"upload\":\"all\"}', 0)").run();
  seed("c1", "Clip", "first clip bytes");
  seed("c2", "Clip", "second clip bytes");
  seed("hid", "Secret", "hidden clip bytes");
  seed("gone", "Away", "away clip bytes", { file: false });
  seed("memo", "Memo", "sound bytes", { kind: "audio" });
});

/** the names in a zip, from its local file headers (stored entries: the bytes follow each name as they are) */
function names(zip: Buffer): string[] {
  const out: string[] = [];
  for (let i = zip.indexOf("PK\x03\x04"); i >= 0; i = zip.indexOf("PK\x03\x04", i + 4)) {
    const n = zip.readUInt16LE(i + 26);
    out.push(zip.subarray(i + 30, i + 30 + n).toString());
  }
  return out;
}

describe("Download as one zip", () => {
  it("holds the originals the caller may see, two of one name both, and leaves out a refused clip and a gone file", async () => {
    registerLibrarySlot("test-bulk", { policies: [{ sourceId: "library", canSee: (_v, a) => a.assetId !== "hid" }] });
    try {
      // asked first by the page: what the zip would hold, with nothing zipped
      expect(await (await call("owner-z", "GET", "/api/library/lib_z/zip?ids=c1,c2,hid,gone,nope&check=1")).json()).toMatchObject({ files: 2, leftOut: 3, over: 0 });
      const r = await call("owner-z", "GET", "/api/library/lib_z/zip?ids=c1,c2,hid,gone,nope");
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("application/zip");
      const zip = Buffer.from(await r.arrayBuffer());
      expect(Number(r.headers.get("content-length"))).toBe(zip.length);
      expect(names(zip)).toEqual(["Clip.mp4", "Clip (2).mp4"]);
      expect(zip.includes("first clip bytes")).toBe(true);
      expect(zip.includes("second clip bytes")).toBe(true);
      expect(zip.includes("hidden clip bytes")).toBe(false);
    } finally {
      resetLibrarySlots();
    }
  });

  it("leaves out a clip hidden while it waits on Folders left out (report.ts), as one in the trash", async () => {
    seed("lho", "Waiting", "waiting clip bytes");
    libraryDb().prepare("UPDATE assets SET left_hidden_at = 1 WHERE id = 'lho'").run();
    const zip = Buffer.from(await (await call("owner-z", "GET", "/api/library/lib_z/zip?ids=c1,lho")).arrayBuffer());
    expect(zip.includes("first clip bytes")).toBe(true);
    expect(zip.includes("waiting clip bytes")).toBe(false);
    libraryDb().prepare("DELETE FROM asset_versions WHERE asset_id = 'lho'").run();
    libraryDb().prepare("DELETE FROM assets WHERE id = 'lho'").run();
  });

  it("is 404 for another account, and when nothing asked for can be given", async () => {
    expect((await call("someone-else", "GET", "/api/library/lib_z/zip?ids=c1")).status).toBe(404);
    expect((await call("owner-z", "GET", "/api/library/lib_z/zip?ids=gone")).status).toBe(404);
  });

  it("names a third copy (3), whatever the case", () => {
    const taken = new Set<string>();
    expect(["a.MP4", "A.mp4", "a.mp4"].map((n) => uniqueName(n, taken))).toEqual(["a.MP4", "A (2).mp4", "a (3).mp4"]);
  });
});

describe("Redo on many clips", () => {
  const jobs = (kind: string) => (libraryDb().prepare("SELECT version_id FROM jobs WHERE kind = ? ORDER BY version_id").all(kind) as { version_id: string }[]).map((r) => r.version_id);

  it("counts first without queueing, then queues descriptions for videos only and transcripts for sound too", async () => {
    const counted = await (await call("owner-z", "POST", "/api/library/lib_z/jobs", { kinds: ["describe"], count: true })).json();
    expect(counted).toEqual({ clips: 4 });
    expect(jobs("describe")).toEqual([]);
    expect(await (await call("owner-z", "POST", "/api/library/lib_z/jobs", { kinds: ["describe"] })).json()).toEqual({ clips: 4 });
    expect(jobs("describe")).toEqual(["c1-v1", "c2-v1", "gone-v1", "hid-v1"]);
    expect(await (await call("owner-z", "POST", "/api/library/lib_z/jobs", { kinds: ["transcribe"], assetIds: ["memo", "c1"] })).json()).toEqual({ clips: 2 });
    expect(jobs("transcribe")).toEqual(["c1-v1", "memo-v1"]);
  });

  it("Redo transcripts on the whole library leaves B-roll out while Transcripts for B-roll is off; picked clips get it", async () => {
    const d = libraryDb();
    const count = async (assetIds?: string[]) => ((await (await call("owner-z", "POST", "/api/library/lib_z/jobs", { kinds: ["transcribe"], count: true, assetIds })).json()) as { clips: number }).clips;
    const all = await count();
    d.prepare("UPDATE assets SET roll = 'b' WHERE id = 'c1'").run();
    d.prepare("UPDATE libraries SET settings = json_set(settings, '$.transcribeBroll', json('false')) WHERE id = 'lib_z'").run();
    try {
      expect(await count()).toBe(all - 1);
      expect(await count(["c1"])).toBe(1);
    } finally {
      d.prepare("UPDATE libraries SET settings = json_remove(settings, '$.transcribeBroll') WHERE id = 'lib_z'").run();
      d.prepare("UPDATE assets SET roll = NULL WHERE id = 'c1'").run();
    }
  });

  it("skips what a policy refuses, and asks for a kind it knows", async () => {
    registerLibrarySlot("test-bulk", { policies: [{ sourceId: "library", canSee: (_v, a) => a.assetId !== "hid" }] });
    try {
      expect(await (await call("owner-z", "POST", "/api/library/lib_z/jobs", { kinds: ["embed"], assetIds: ["hid", "c2"] })).json()).toEqual({ clips: 1 });
    } finally {
      resetLibrarySlots();
    }
    expect((await call("owner-z", "POST", "/api/library/lib_z/jobs", { kinds: ["proxy"] })).status).toBe(400);
    expect((await call("someone-else", "POST", "/api/library/lib_z/jobs", { kinds: ["describe"] })).status).toBe(404);
  });
});

describe("Already in the library, before an upload", () => {
  const check = (body: unknown, user = "owner-z") => call(user, "POST", "/api/library/lib_z/uploads/check", body);

  it("says by size whether to hash at all, then by the hash which clip it is", async () => {
    const first = Buffer.from("first clip bytes");
    expect(await (await check({ size: first.length })).json()).toEqual({ maybe: true });
    expect(await (await check({ size: 999_999 })).json()).toEqual({ maybe: false });
    expect(await (await check({ size: first.length, sha256: sha(first).toUpperCase() })).json()).toEqual({ duplicateOf: "c1" });
    expect(await (await check({ size: first.length, sha256: sha(Buffer.from("other")) })).json()).toEqual({});
  });

  it("does not count a clip in the trash, nor answer another account", async () => {
    const second = Buffer.from("second clip bytes");
    libraryDb().prepare("UPDATE assets SET trashed_at = 1 WHERE id = 'c2'").run();
    expect(await (await check({ size: second.length, sha256: sha(second) })).json()).toEqual({});
    libraryDb().prepare("UPDATE assets SET trashed_at = NULL WHERE id = 'c2'").run();
    expect((await check({ size: 4 }, "someone-else")).status).toBe(404);
    expect((await check({ size: 0 })).status).toBe(400);
  });
});

describe("Reprocess selected broken clips (POST /:id/retry)", () => {
  it("re-queues failed jobs and resets failed state to processing, skips healthy clips, and refuses other accounts", async () => {
    const d = libraryDb();
    seed("ok1", "Healthy", "healthy clip bytes");
    seed("brk", "Broken", "broken clip bytes");
    seed("ups", "FailedUpload", "upload clip bytes");
    seed("stp", "StoppedFailed", "stopped clip bytes");
    d.prepare("UPDATE asset_versions SET state = 'failed' WHERE id IN ('brk-v1', 'stp-v1')").run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, error, actor) VALUES ('lib_z', 'brk-v1', 'probe', 'failed', 'Could not read', 'owner-z')").run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, error, actor) VALUES ('lib_z', 'ups-v1', 'send', 'failed', 'The server refused the original (500)', 'owner-z')").run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor) VALUES ('lib_z', 'stp-v1', 'probe', 'stopped', 'owner-z')").run();

    try {
      expect((await call("someone-else", "POST", "/api/library/lib_z/retry", { assetIds: ["brk"] })).status).toBe(404);

      const res = await call("owner-z", "POST", "/api/library/lib_z/retry", { assetIds: ["ok1", "brk", "ups", "stp"] });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ clips: 3, ids: ["brk", "ups", "stp"] });

      expect((d.prepare("SELECT state FROM asset_versions WHERE id = 'brk-v1'").get() as { state: string }).state).toBe("processing");
      expect((d.prepare("SELECT state FROM jobs WHERE version_id = 'brk-v1' AND kind = 'probe'").get() as { state: string }).state).toBe("queued");
      expect((d.prepare("SELECT state FROM asset_versions WHERE id = 'ups-v1'").get() as { state: string }).state).toBe("ready");
      expect((d.prepare("SELECT state FROM jobs WHERE version_id = 'ups-v1' AND kind = 'send'").get() as { state: string }).state).toBe("queued");
      expect((d.prepare("SELECT state FROM asset_versions WHERE id = 'stp-v1'").get() as { state: string }).state).toBe("processing");
      expect((d.prepare("SELECT state FROM jobs WHERE version_id = 'stp-v1' AND kind = 'probe'").get() as { state: string }).state).toBe("queued");
      expect(d.prepare("SELECT 1 FROM jobs WHERE version_id = 'ok1-v1'").get()).toBeUndefined();
    } finally {
      for (const id of ["ok1", "brk", "ups", "stp"]) {
        d.prepare("DELETE FROM jobs WHERE version_id = ?").run(`${id}-v1`);
        d.prepare("DELETE FROM asset_versions WHERE asset_id = ?").run(id);
        d.prepare("DELETE FROM assets WHERE id = ?").run(id);
      }
    }
  });
});

it("saves an explicitly requested proxy as a named MP4, alone or alongside originals", async () => {
  seed("indexed", "Take", "light copy");
  const db = libraryDb();
  db.exec(`
    INSERT INTO derivatives (version_id, kind, storage_key, bytes)
      SELECT id, 'proxy', source_key, bytes FROM asset_versions WHERE id='indexed-v1';
    UPDATE asset_versions SET mac_path='/Footage/Take.mov', source_key='mac:indexed-v1' WHERE id='indexed-v1';
  `);
  const detail = await call("owner-z", "GET", "/api/library/lib_z/assets/indexed");
  expect(await detail.json()).toMatchObject({ proxyOnly: true });
  const url = "/api/library/media/indexed-v1/proxy?download=1";
  expect((await call("someone-else", "GET", url)).status).toBe(404);
  expect((await call("owner-z", "GET", "/api/library/media/indexed-v1/source")).status).toBe(409);
  const r = await call("owner-z", "GET", url);
  expect(r.headers.get("content-disposition")).toContain("attachment");
  expect(decodeURIComponent(r.headers.get("content-disposition")!)).toContain("Take (proxy).mp4");
  expect(await r.text()).toBe("light copy");
  const zip = "/api/library/lib_z/zip?ids=c1,indexed";
  expect(names(Buffer.from(await (await call("owner-z", "GET", zip)).arrayBuffer()))).toEqual(["Clip.mp4"]);
  const both = await call("owner-z", "GET", zip + "&includeProxies=1");
  expect(names(Buffer.from(await both.arrayBuffer()))).toEqual(["Clip.mp4", "Take (proxy).mp4"]);
});

it("offers only the allowed proxy when a library retains an original for processing", async () => {
  seed("retained", "Notes", "private original");
  const db = libraryDb();
  const key = "libraries/lib_z/v/retained-v1/proxy";
  writeFileSync(path.join(dir, "library", "blobs", key), "proxy content");
  db.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('retained-v1', 'proxy', ?, 13)").run(key);
  const upload = db.prepare("UPDATE libraries SET settings = json_set(settings, '$.upload', ?) WHERE id = 'lib_z'");
  const get = (url: string) => call("owner-z", "GET", "/api/library/" + url);
  const zip = "lib_z/zip?ids=retained";
  upload.run("proxies");
  try {
    const page = await (await get("lib_z/assets")).json();
    expect(page).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: "retained", proxyOnly: true })]) });
    expect(await (await get("lib_z/assets/retained")).json()).toMatchObject({ proxyOnly: true, versions: [{ download: "proxy" }] });
    expect((await get("media/retained-v1/source")).status).toBe(409);
    expect((await get(zip)).status).toBe(404);
    const copy = Buffer.from(await (await get(zip + "&includeProxies=1")).arrayBuffer());
    expect(names(copy)).toEqual(["Notes (proxy).mp4"]);
    expect(copy.includes("proxy content")).toBe(true);
    expect(copy.includes("private original")).toBe(false);
    upload.run("none");
    expect((await get(zip + "&includeProxies=1")).status).toBe(404);
    const detail = await (await get("lib_z/assets/retained")).json();
    expect(detail).not.toHaveProperty("proxyOnly");
    expect(detail).toMatchObject({ versions: [{ download: null }] });
  } finally {
    upload.run("all");
  }
});

it("falls back to an allowed proxy only by request when the original key is stale", async () => {
  seed("stale", "Footage", "lost", { file: false });
  const key = "libraries/lib_z/v/stale-v1/proxy";
  const at = path.join(dir, "library", "blobs", key);
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, "proxy bytes");
  libraryDb().prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('stale-v1', 'proxy', ?, 11)").run(key);
  const url = "/api/library/lib_z/zip?ids=stale";
  expect((await call("owner-z", "GET", url)).status).toBe(404);
  const withProxy = url + "&includeProxies=1";
  const plan = await (await call("owner-z", "GET", withProxy + "&check=1")).json() as { files: number; zipPlan: string };
  expect(plan.files).toBe(1);
  const checked = withProxy + "&zipPlan=" + plan.zipPlan;
  const archive = Buffer.from(await (await call("owner-z", "GET", checked)).arrayBuffer());
  expect(names(archive)).toEqual(["Footage (proxy).mp4"]);
  expect(archive.includes("proxy bytes")).toBe(true);
  // Same file count, but an original has appeared since the check.
  writeFileSync(path.join(path.dirname(at), "source"), "original");
  expect((await call("owner-z", "GET", checked)).status).toBe(409);
});

it("reports storage errors instead of silently omitting a clip from the selection", async () => {
  const url = "/api/library/lib_z/zip?ids=c1,c2";
  const stat = vi.spyOn(blobs, "stat").mockRejectedValue(new Error("Storage unavailable"));
  try {
    expect((await call("owner-z", "GET", url + "&check=1")).status).toBe(503);
    expect((await call("owner-z", "GET", url)).status).toBe(503);
  } finally {
    stat.mockRestore();
  }
});

it("pins one ZIP file at a time and fails the stream if a promised entry cannot be read", async () => {
  const cache = path.join(dir, "small-cache");
  const first = "libraries/lib_z/v/c1-v1/source";
  const second = "libraries/lib_z/v/c2-v1/source";
  const url = "/api/library/lib_z/zip?ids=c1,c2";
  let failure = "";
  const observed: boolean[][] = [];
  const copy = vi.spyOn(blobs, "localCopy").mockImplementation(async (key) => {
    observed.push([isCachePinned(first), isCachePinned(second)]);
    const file = path.join(cache, key);
    mkdirSync(path.dirname(file), { recursive: true });
    copyFileSync(path.join(dir, "library", "blobs", key), file);
    await evictCache(cache, file, 1);
    if (key === second) {
      if (failure === "fetch") throw new Error("Offline");
      if (failure === "short") writeFileSync(file, "cut");
      if (failure === "read") rmSync(file);
    }
    return file;
  });
  const released = () => expect.poll(() => isCachePinned(first) || isCachePinned(second)).toBe(false);
  try {
    expect((await call("owner-z", "GET", url + "&check=1")).status).toBe(200);
    expect(copy).not.toHaveBeenCalled();
    const zip = Buffer.from(await (await call("owner-z", "GET", url)).arrayBuffer());
    expect(observed).toEqual([[true, false], [false, true]]);
    expect(existsSync(path.join(cache, first))).toBe(false);
    expect(zip.includes("first clip bytes")).toBe(true);
    expect(zip.includes("second clip bytes")).toBe(true);
    await released();
    for (failure of ["fetch", "read", "short"]) {
      await expect((await call("owner-z", "GET", url)).arrayBuffer()).rejects.toThrow();
      await released();
    }
    let resolve!: (file: string) => void;
    copy.mockImplementationOnce(() => new Promise<string>((done) => { resolve = done; }));
    const cancelled = await call("owner-z", "GET", url);
    expect(isCachePinned(first)).toBe(true);
    await cancelled.body!.cancel();
    await released();
    resolve(path.join(cache, first));
  } finally {
    copy.mockRestore();
  }
});
