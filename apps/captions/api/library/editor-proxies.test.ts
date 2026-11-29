import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { AuthVars } from "../auth";
import type { AssetCard } from "../../contracts/library";

// Proxies for the editor (MEDIA LIBRARY CEO 11-20, lane E): an edit's heavy clips (a phone's 4K HEVC) get a proxy job
// when it opens; each clip says where its proxy plays and its size (AssetCard.proxy); a computer keeps the proxy it made
// where the server hosts none.
const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-proxies-"));
process.env.DATA_DIR = dir;
// ana owns the team and its library (as places.test.ts sets it up)
const FIRST = "cccccccc-0000-4000-8000-000000000001";
mkdirSync(path.join(dir, "workshop", "projects"), { recursive: true });
writeFileSync(path.join(dir, "workshop", "projects", `${FIRST}.json`), JSON.stringify({ id: FIRST, owner: "ana", name: "Tiny Acrobatics", createdAt: 1, updatedAt: 1 }));
writeFileSync(
  path.join(dir, "workspaces.json"),
  JSON.stringify({ workspaces: [{ id: "t", name: "Team", plan: "team", comped: false, createdAt: 0, members: [{ username: "ana", role: "owner", ai: "own", budgetUsd: 0, joinedAt: 0 }] }], invites: [], spend: {} }),
);
// the keyframe read is ffprobe's (media/proxy.test.ts): here a file named "screen" has them 5 s apart, any other 1 s
vi.mock("./media/proxy", async (real) => ({ ...(await real<typeof import("./media/proxy")>()), keyGap: vi.fn(async (file: string) => (file.includes("screen") ? 5 : 1)) }));
const { keyGap } = await import("./media/proxy");
const { blobs, libraryDb } = await import("./db");
const { ensureLibraryProxies } = await import("./places");
const { libraryApp } = await import("./routes");
const { markHere } = await import("./query");
const { pairDevice } = await import("../lib/devices");
const { keepsProxy } = await import("../work/library-package");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: c.req.header("x-user") ?? "", role: "user", off: [], read: [] } as never);
  return next();
});
app.route("/api/library", libraryApp);
const ask = async (user: string, versions: string[]) => {
  const r = await app.request("/api/library/lib/proxies", { method: "POST", headers: { "x-user": user, "content-type": "application/json" }, body: JSON.stringify({ versions }) });
  return { status: r.status, json: (await r.json()) as { queued?: string[] } };
};

const d = libraryDb();
d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib', 't', 'Library', 'local', ?, 0)").run(JSON.stringify({ upload: "proxies", proxy: false, proxyQuality: "standard" }));
const mac = pairDevice("ana", "Studio").device.id;
const HEVC_4K = { duration: 9, width: 3840, height: 2160, fps: 30, rotation: 90, format: "mov,mp4,m4a,3gp,3g2,mj2", vcodec: "hevc", pixFmt: "yuv420p10le", acodec: "aac" };
const H264_720 = { duration: 9, width: 1280, height: 720, fps: 30, rotation: 0, format: "mov,mp4,m4a,3gp,3g2,mj2", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" };
const add = (id: string, probe: Record<string, unknown>, o: { mac?: boolean; serverProxy?: boolean; cachedOn?: string } = {}) => {
  d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib', 'video', ?, ?, 'ana', 0)").run(`a_${id}`, id, id);
  d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES (?, ?, 1, ?, 100, ?, ?, 'ready', 'ana', 0)").run(
    id,
    `a_${id}`,
    o.mac ? `mac:${id}` : `libraries/lib/v/${id}/source`,
    `sha-${id}`,
    JSON.stringify(probe),
  );
  if (o.serverProxy) d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES (?, 'proxy', ?, 50)").run(id, `libraries/lib/v/${id}/proxy.mp4`);
  if (o.cachedOn)
    d.prepare("INSERT INTO version_places (version_id, device, kind, folder_id, path, state, source) VALUES (?, ?, 'proxy', '', '', 'verified', 'work-claim')").run(id, o.cachedOn);
};
add("phone4k", HEVC_4K);
add("hd720", H264_720);
add("hasproxy", HEVC_4K, { serverProxy: true });
add("cached4k", HEVC_4K, { cachedOn: mac });
add("mac4k", { ...HEVC_4K, rotation: 0, vcodec: "mac", format: "", pixFmt: "", acodec: "" }, { mac: true });
add("mac720", { ...H264_720, vcodec: "mac", format: "", pixFmt: "", acodec: "" }, { mac: true });
const proxyJobs = () => (d.prepare("SELECT version_id FROM jobs WHERE kind = 'proxy' AND state = 'queued' ORDER BY version_id").all() as { version_id: string }[]).map((r) => r.version_id);

describe("proxies for the editor", () => {
  it("an edit's heavy clips with no proxy anywhere get a proxy job, whatever Generate proxies says; light ones and ones with a proxy don't", async () => {
    const all = ["phone4k", "hd720", "hasproxy", "cached4k", "mac4k", "mac720"];
    expect(await ask("ana", all)).toEqual({ status: 200, json: { queued: ["phone4k", "mac4k"] } });
    expect(proxyJobs()).toEqual(["mac4k", "phone4k"]);
    // asked again while they wait: nothing new
    expect((await ask("ana", all)).json).toEqual({ queued: [] });
    // the editor is told which of them the server plays as a proxy (one kept on a computer only is not played from here)
    expect((await ensureLibraryProxies("ana", "lib", all, { check: true }))!.proxied).toEqual(["hasproxy"]);
    // someone who can't see the library gets nothing queued
    expect((await ask("stranger", all)).status).toBe(404);
  });

  it("each clip says where its proxy plays and its size: upright as the file turns it, at the library's Proxy quality", async () => {
    const card = (id: string) => ({ id: `a_${id}`, versionId: id }) as AssetCard;
    const [server, cached, none] = await markHere(d, [card("hasproxy"), card("cached4k"), card("hd720")], mac);
    expect(server!.proxy).toEqual({ w: 720, h: 1280, server: true }); // 3840×2160 filmed on its side: a 720×1280 proxy
    expect(cached!.proxy).toEqual({ w: 720, h: 1280, cached: true });
    expect(none!.proxy).toBeUndefined();
    // another computer than the one that keeps it: not here
    expect((await markHere(d, [card("cached4k")], "other-device"))[0]!.proxy).toBeUndefined();
  });

  it("a computer keeps the proxy it made wherever the server hosts no proxies", () => {
    expect([keepsProxy("none"), keepsProxy("originals"), keepsProxy("proxies"), keepsProxy("all")]).toEqual([true, true, false, false]);
  });
});

describe("an opened edit's proxies under Blur faces", () => {
  it("never asks for a proxy of an original waiting for its blur (it is made from the blurred copy); a clip kept as filmed gets one as any clip", async () => {
    add("toblur", HEVC_4K);
    add("asfilmed", HEVC_4K);
    d.prepare("UPDATE assets SET blur = 'yes' WHERE id = 'a_toblur'").run();
    d.prepare("UPDATE assets SET blur = 'no' WHERE id = 'a_asfilmed'").run();
    d.prepare("UPDATE libraries SET settings = json_set(settings, '$.blurFaces', json('true')) WHERE id = 'lib'").run();
    try {
      expect((await ask("ana", ["toblur", "asfilmed"])).json.queued).toEqual(["asfilmed"]);
    } finally {
      d.prepare("UPDATE libraries SET settings = json_remove(settings, '$.blurFaces') WHERE id = 'lib'").run();
    }
  });
});

describe("an opened edit's clips that play as they are", () => {
  it("on the Mac app's own server one with keyframes far apart gets a proxy and plays meanwhile; one with them a second apart gets none, and each is measured once", async () => {
    for (const id of ["screen", "phone"]) {
      add(id, H264_720);
      const file = path.join(dir, `${id}.mp4`);
      writeFileSync(file, id);
      await blobs.put(`libraries/lib/v/${id}/source`, file);
    }
    const both = ["screen", "phone"];
    // another server, and the clip player's ask on this one: neither is measured
    expect((await ensureLibraryProxies("ana", "lib", both, { edit: true }))!.queued).toEqual([]);
    process.env.CT_SERVER = "mac";
    try {
      expect((await ensureLibraryProxies("ana", "lib", both))!.queued).toEqual([]);
      expect(keyGap).not.toHaveBeenCalled();
      expect(await ensureLibraryProxies("ana", "lib", both, { edit: true })).toEqual({ queued: ["screen"], pending: ["screen"], light: ["screen"], failed: [], proxied: [] });
      // its job reads the wait from the summary: the proxy is kept whatever its size (worker.ts farApart)
      expect(JSON.parse((d.prepare("SELECT probe FROM asset_versions WHERE id = 'screen'").get() as { probe: string }).probe).keyGap).toBe(5);
      // asked again: on its way, and the phone clip is not read a second time
      expect(await ensureLibraryProxies("ana", "lib", both, { edit: true })).toEqual({ queued: [], pending: ["screen"], light: ["screen"], failed: [], proxied: [] });
      expect(keyGap).toHaveBeenCalledTimes(2);
      // its job failed: both check and normal open report failed without auto-requeueing; explicit retry requeues it
      d.prepare("UPDATE jobs SET state = 'failed' WHERE version_id = 'screen' AND kind = 'proxy'").run();
      expect(await ensureLibraryProxies("ana", "lib", both, { edit: true, check: true })).toEqual({ queued: [], pending: [], light: [], failed: ["screen"], proxied: [] });
      expect(await ensureLibraryProxies("ana", "lib", both, { edit: true })).toEqual({ queued: [], pending: [], light: [], failed: ["screen"], proxied: [] });
      expect(await ensureLibraryProxies("ana", "lib", both, { edit: true, retry: true })).toEqual({ queued: ["screen"], pending: ["screen"], light: ["screen"], failed: [], proxied: [] });
      // retry on a failed job that still cannot be queued (dense keyframes <= SPARSE_S) keeps it in failed
      d.prepare("INSERT OR REPLACE INTO jobs (library_id, version_id, kind, state, actor) VALUES ('lib', 'phone', 'proxy', 'failed', 'ana')").run();
      expect(await ensureLibraryProxies("ana", "lib", ["phone"], { edit: true, retry: true })).toEqual({ queued: [], pending: [], light: [], failed: ["phone"], proxied: [] });
      d.prepare("DELETE FROM jobs WHERE version_id = 'phone' AND kind = 'proxy'").run();

      // non-local storage library (e.g. S3): keyGap is never measured even with edit: true on Mac server
      d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_s3', 't', 'Cloud', 's3', ?, 0)").run(JSON.stringify({ proxy: false, proxyQuality: "standard" }));
      d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('a_s3v', 'lib_s3', 'video', 's3v', 's3v', 'ana', 0)").run();
      d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES ('s3v', 'a_s3v', 1, 'libraries/lib_s3/v/s3v/source', 100, 'sha-s3', ?, 'ready', 'ana', 0)").run(JSON.stringify(H264_720));
      vi.mocked(keyGap).mockClear();
      expect(await ensureLibraryProxies("ana", "lib_s3", ["s3v"], { edit: true })).toEqual({ queued: [], pending: [], light: [], failed: [], proxied: [] });
      expect(keyGap).not.toHaveBeenCalled();
    } finally {
      delete process.env.CT_SERVER;
    }
  });

  it("handles unplayable audio clips, older versions, originalsOnly proxied visibility, and made.ts audio proxy counts", async () => {
    const OGG = { duration: 5, width: 0, height: 0, fps: 0, rotation: 0, format: "ogg", vcodec: "", pixFmt: "", acodec: "opus" };
    const MP3 = { duration: 5, width: 0, height: 0, fps: 0, rotation: 0, format: "mp3", vcodec: "", pixFmt: "", acodec: "mp3" };
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('a_ogg', 'lib', 'audio', 'voice.ogg', 'ogg1', 'ana', 0)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES ('ogg1', 'a_ogg', 1, 'libraries/lib/v/ogg1/source', 100, 'sha-ogg', ?, 'ready', 'ana', 0)").run(JSON.stringify(OGG));
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('a_mp3', 'lib', 'audio', 'song.mp3', 'mp31', 'ana', 0)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES ('mp31', 'a_mp3', 1, 'libraries/lib/v/mp31/source', 100, 'sha-mp3', ?, 'ready', 'ana', 0)").run(JSON.stringify(MP3));
    // non-current version on a video asset
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES ('old_v1', 'a_hd720', 0, 'libraries/lib/v/old_v1/source', 100, 'sha-old', ?, 'ready', 'ana', 0)").run(JSON.stringify(HEVC_4K));

    // made.ts counts unplayable audio (.ogg) as missing proxy, not playable audio (.mp3)
    const { libraryMade } = await import("./made");
    const before = (await libraryMade("lib", "ana")).find((m) => m.kind === "proxy")!;
    expect(before.missing).toBeGreaterThanOrEqual(1);

    const res = await ensureLibraryProxies("ana", "lib", ["ogg1", "mp31", "old_v1"]);
    expect(res!.queued.slice().sort()).toEqual(["ogg1", "old_v1"]);

    // after queueing ogg1, made.ts reflects it as queued and missing dropped by 1 (mp31 never counted as missing)
    const after = (await libraryMade("lib", "ana")).find((m) => m.kind === "proxy")!;
    expect(after.missing).toBe(before.missing - 1);

    // originalsOnly non-Mac server does not report proxied for a stored original's proxy
    d.prepare("UPDATE libraries SET settings = json_set(settings, '$.upload', 'originals') WHERE id = 'lib'").run();
    try {
      expect((await ensureLibraryProxies("ana", "lib", ["hasproxy"], { check: true }))!.proxied).toEqual([]);
    } finally {
      d.prepare("UPDATE libraries SET settings = json_set(settings, '$.upload', 'proxies') WHERE id = 'lib'").run();
    }
  });

  it("queues a local keepProxy job when a Mac clip has an unservable server proxy under originals + blurFaces (blur=no), and lets playable local 1080p clips play from disk", async () => {
    const H264_1080 = { duration: 9, width: 1080, height: 1920, fps: 50, rotation: 0, format: "mov,mp4", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac", keyGap: 0.6 };
    const CAM_4K_422 = { duration: 9, width: 2160, height: 3840, fps: 50, rotation: 0, format: "mov,mp4", vcodec: "h264", pixFmt: "yuv422p10le", acodec: "pcm_s16be" };
    add("filmed4k", CAM_4K_422, { mac: true, serverProxy: true });
    add("blurred1080", H264_1080, { mac: true, serverProxy: true });
    add("blurred4k", HEVC_4K, { mac: true, serverProxy: true });
    d.prepare("UPDATE asset_versions SET mac_path = '/Volumes/Drive/filmed4k.mp4' WHERE id = 'filmed4k'").run();
    d.prepare("UPDATE asset_versions SET mac_path = '/Volumes/Drive/blurred1080.mp4', blurred_of = 'orig-sha-1' WHERE id = 'blurred1080'").run();
    d.prepare("UPDATE asset_versions SET mac_path = '/Volumes/Drive/blurred4k.mp4', blurred_of = 'orig-sha-2' WHERE id = 'blurred4k'").run();
    d.prepare("UPDATE assets SET blur = 'no' WHERE id = 'a_filmed4k'").run();
    d.prepare("UPDATE assets SET blur = 'yes' WHERE id IN ('a_blurred1080', 'a_blurred4k')").run();
    d.prepare("UPDATE libraries SET settings = json_set(settings, '$.upload', 'originals', '$.blurFaces', json('true')) WHERE id = 'lib'").run();
    try {
      // filmed4k: server refuses its leftover proxy under upload=originals + blur=no, so it must NOT report proxied and MUST queue a local proxy job
      // blurred1080: servable server proxy exists, but original on Mac disk is already playable 1080p h264 yuv420p -> NOT forced into proxied
      // blurred4k: servable server proxy exists AND original is heavy 4K -> reported in proxied
      const res = await ensureLibraryProxies("ana", "lib", ["filmed4k", "blurred1080", "blurred4k"]);
      expect(res).toEqual({ queued: ["filmed4k"], pending: ["filmed4k"], light: [], failed: [], proxied: ["blurred4k"] });

      // Once the Mac caches the proxy locally (version_places kind='proxy'), filmed4k is no longer pending or re-queued
      d.prepare("UPDATE jobs SET state = 'done' WHERE version_id = 'filmed4k' AND kind = 'proxy'").run();
      d.prepare("INSERT INTO version_places (version_id, device, kind, folder_id, path, state, source) VALUES ('filmed4k', ?, 'proxy', '', '', 'verified', 'work-claim')").run(mac);
      expect(await ensureLibraryProxies("ana", "lib", ["filmed4k"])).toEqual({ queued: [], pending: [], light: [], failed: [], proxied: [] });
    } finally {
      d.prepare("UPDATE libraries SET settings = json_remove(json_set(settings, '$.upload', 'proxies'), '$.blurFaces') WHERE id = 'lib'").run();
    }
  });
});
