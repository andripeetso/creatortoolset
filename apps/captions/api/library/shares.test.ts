import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthVars } from "../auth";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "library-shares-"));
process.env.DATA_DIR = dir;
const { libraryDb, blobs, sendUpload, versionUpload } = await import("./db");
const { mayReceive, mayServe } = await import("./upload-gate");
const { libraryApp } = await import("./routes");
const { collectionApp } = await import("./collections");
const { publicShareApp, shareApp } = await import("./shares");
const { indexAsset } = await import("./query");
const { registerLibrarySlot, resetLibrarySlots } = await import("./sources");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

// the account is named in x-user; boot.ts sets the same user before these routes
const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: c.req.header("x-user") ?? "", role: "member" } as never);
  return next();
});
app.route("/api/library", publicShareApp);
app.route("/api/library", libraryApp);
app.route("/api/library", shareApp);
app.route("/api/library", collectionApp);

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const call = async (user: string, method: string, url: string, body?: unknown): Promise<Response> =>
  app.request(url, {
    method,
    headers: { "x-user": user, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const data = async (r: Response | Promise<Response>): Promise<any> => (await r).json();

/** One asset with one ready version, straight into the database (no upload, no ffmpeg). Returns the version id. */
let made = 0;
function seed(id: string, title: string, by: string, library = "lib_a"): string {
  const d = libraryDb();
  const at = 1_000_000 + ++made * 1000;
  const v = `${id}-v1`;
  d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, ?, 'video', ?, ?, ?, ?)").run(id, library, title, v, by, at);
  d.prepare(
    "INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, state, created_by, created_at) VALUES (?, ?, 1, ?, 4, ?, 'video/mp4', 'ready', ?, ?)",
  ).run(v, id, `libraries/${library}/v/${v}/source`, sha256(id), by, at);
  indexAsset(d, id);
  return v;
}

/** The file a version's source points at, so a media request has bytes to stream. */
async function putSource(versionId: string, library = "lib_a") {
  const file = path.join(dir, `${versionId}.src`);
  writeFileSync(file, "fake-video-bytes");
  await blobs.put(`libraries/${library}/v/${versionId}/source`, file);
}

beforeAll(async () => {
  libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'owner-a', 'A', 'local', 0), ('lib_b', 'owner-b', 'B', 'local', 0)").run();
  // a download link streams the original only where the library's Upload keeps originals (decision 5)
  libraryDb().prepare(`UPDATE libraries SET settings = '{"upload":"all"}' WHERE id = 'lib_a'`).run();
});

describe("library share links", () => {
  it("lets the owner offer one stored original on one link while workspace uploads stay off", async () => {
    const v = seed("stored", "Shared clip", "owner-b", "lib_b");
    await putSource(v, "lib_b");
    const make = () => data(call("owner-b", "POST", "/api/library/lib_b/shares", { target: { kind: "asset", id: "stored" }, scope: "download" }));
    const link = await make();
    const other = await make();
    const control = `/api/library/shares/${link.id}/file`;
    const view = (token: string) => data(call("", "GET", `/api/library/s/${token}`));
    const url = (token: string) => `/api/library/s/${token}/media/${v}/source`;
    expect(await data(call("owner-b", "GET", control))).toMatchObject({ original: "available", playable: false, downloadable: false });
    expect((await view(link.token)).items[0].sourceUrl).toBeUndefined();
    expect((await view(link.token)).items[0].playUrl).toBeUndefined();
    expect((await call("owner-a", "POST", control, { versionId: v })).status).toBe(404);
    expect((await call("owner-b", "POST", control, { versionId: "another" })).status).toBe(404);
    expect((await call("owner-b", "POST", control, { versionId: v })).status).toBe(200);
    expect((await view(link.token)).items[0]).toMatchObject({ sourceUrl: url(link.token), playUrl: expect.stringMatching(/\/play$/) });
    const response = await call("", "GET", url(link.token));
    expect(response.headers.get("Content-Disposition")).toContain("Shared clip.mp4");
    expect(await response.text()).toBe("fake-video-bytes");
    expect((await call("", "GET", url(other.token))).status).toBe(409);
    expect(versionUpload(v)).toBe("none");
    expect((await mayServe({ id: "lib_b", versionId: v }, "original")).ok).toBe(false);
    for (const scope of ["view", "download"]) {
      await call("owner-b", "PATCH", `/api/library/shares/${link.id}`, { scope });
      if (scope === "view") expect((await call("owner-b", "POST", control, { versionId: v })).status).toBe(404);
    }
    expect((await call("", "GET", url(link.token))).status).toBe(409);
  });

  it("queues just the selected computer file, never on a read, and stops authorizing it when the link expires", async () => {
    const d = libraryDb();
    const v = seed("local", "Clip here", "owner-b", "lib_b");
    d.prepare("UPDATE asset_versions SET source_key = ?, mac_path = '/media/clip.mp4', mac_device = 'computer' WHERE id = ?").run(`mac:${v}`, v);
    const link = await data(call("owner-b", "POST", "/api/library/lib_b/shares", { target: { kind: "asset", id: "local" }, scope: "download" }));
    const control = `/api/library/shares/${link.id}/file`;
    const status = () => data(call("owner-b", "GET", control));
    const offer = () => call("owner-b", "POST", control, { versionId: v });
    const receive = () => mayReceive("original", { id: "lib_b", versionId: v }, "computer").ok;
    expect(await status()).toMatchObject({ original: "onComputer", downloadable: false });
    expect((await data(call("", "GET", `/api/library/s/${link.token}`))).items[0].sourceUrl).toBeUndefined();
    expect(sendUpload(v)).toBe("none");
    expect(receive()).toBe(false);
    expect(d.prepare("SELECT id FROM jobs WHERE version_id = ?").get(v)).toBeUndefined();
    d.prepare("UPDATE assets SET blur = 'yes' WHERE id = 'local'").run();
    expect((await offer()).status).toBe(409);
    d.prepare("UPDATE assets SET blur = 'no' WHERE id = 'local'").run();
    expect((await offer()).status).toBe(200);
    expect((await offer()).status).toBe(200);
    expect(await status()).toMatchObject({ original: "sending", downloadable: false });
    expect(d.prepare("SELECT kind, state FROM jobs WHERE version_id = ?").all(v)).toEqual([{ kind: "send", state: "queued" }]);
    expect(sendUpload(v)).toBe("originals");
    expect(receive()).toBe(true);
    expect(mayReceive("original", { id: "lib_b" }, "person").ok).toBe(false);
    d.prepare("UPDATE assets SET current_version_id = NULL WHERE id = 'local'").run();
    expect(receive()).toBe(false);
    d.prepare("UPDATE assets SET current_version_id = ? WHERE id = 'local'").run(v);
    d.prepare("UPDATE shares SET expires_at = 1 WHERE token_hash = ?").run(link.id);
    expect(receive()).toBe(false);
    expect(sendUpload(v)).toBe("none");
  });

  it("stores the token and the password only as hashes", async () => {
    seed("a1", "Alpha", "owner-a");
    const made = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "asset", id: "a1" }, scope: "view", password: "open-sesame-1" }));
    expect(made.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(made.id).toBe(sha256(made.token));
    const rows = JSON.stringify(libraryDb().prepare("SELECT * FROM shares").all());
    expect(rows).not.toContain(made.token);
    expect(rows).not.toContain("open-sesame-1");
  });

  it("answers an expired link and a revoked link with 404", async () => {
    const v = seed("a2", "Beta", "owner-a");
    await putSource(v);
    const live = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "asset", id: "a2" }, scope: "view" }));
    expect((await call("", "GET", `/api/library/s/${live.token}`)).status).toBe(200);

    libraryDb().prepare("UPDATE shares SET expires_at = ? WHERE token_hash = ?").run(Date.now() - 1, live.id);
    expect((await call("", "GET", `/api/library/s/${live.token}`)).status).toBe(404);

    const revoked = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "asset", id: "a2" }, scope: "view" }));
    // another account may not revoke it
    expect((await call("stranger", "DELETE", `/api/library/shares/${revoked.id}`)).status).toBe(404);
    expect((await call("owner-a", "DELETE", `/api/library/shares/${revoked.id}`)).status).toBe(200);
    expect((await call("", "GET", `/api/library/s/${revoked.token}`)).status).toBe(404);
    expect((await call("", "GET", `/api/library/s/${revoked.token}/media/${v}/play`)).status).toBe(404);
  });

  it("locks a link behind its password: no items and no media until the unlock cookie", async () => {
    const v = seed("a3", "Gamma", "owner-a");
    await putSource(v);
    const made = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "asset", id: "a3" }, scope: "download", password: "open-sesame-1" }));

    const locked = await data(call("", "GET", `/api/library/s/${made.token}`));
    expect(locked).toEqual({ locked: true, items: [] });
    expect((await call("", "GET", `/api/library/s/${made.token}/media/${v}/play`)).status).toBe(404);
    expect((await call("", "POST", `/api/library/s/${made.token}/unlock`, { password: "nope" })).status).toBe(403);

    const unlock = await call("", "POST", `/api/library/s/${made.token}/unlock`, { password: "open-sesame-1" });
    expect(unlock.status).toBe(204);
    const cookie = unlock.headers.get("set-cookie")!.split(";")[0]!;

    const open = await data(app.request(`/api/library/s/${made.token}`, { headers: { cookie } }));
    expect(open).toMatchObject({ locked: false, name: "Gamma", scope: "download", items: [{ id: "a3", versionId: v }] });
    expect(open.items[0].sourceUrl).toBe(`/api/library/s/${made.token}/media/${v}/source`);
    const media = await app.request(`/api/library/s/${made.token}/media/${v}/source`, { headers: { cookie } });
    expect(media.status).toBe(200);
    expect(await media.text()).toBe("fake-video-bytes");
  });

  it("changes a live link in place: download, a password on and off, a new expiry; the address stays", async () => {
    const v = seed("a5", "Epsilon", "owner-a");
    await putSource(v);
    const made = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "asset", id: "a5" }, scope: "view" }));
    expect((await data(call("", "GET", `/api/library/s/${made.token}`))).items[0].sourceUrl).toBeUndefined();

    const changed = await data(call("owner-a", "PATCH", `/api/library/shares/${made.id}`, { scope: "download", expiresInDays: 30 }));
    expect(changed).toMatchObject({ id: made.id, scope: "download", locked: false });
    expect(changed.expiresAt).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect((await data(call("", "GET", `/api/library/s/${made.token}`))).items[0].sourceUrl).toBe(`/api/library/s/${made.token}/media/${v}/source`);

    expect(await data(call("owner-a", "PATCH", `/api/library/shares/${made.id}`, { password: "open-sesame-3" }))).toMatchObject({ locked: true, scope: "download" });
    expect(await data(call("", "GET", `/api/library/s/${made.token}`))).toEqual({ locked: true, items: [] });
    expect((await call("", "POST", `/api/library/s/${made.token}/unlock`, { password: "open-sesame-3" })).status).toBe(204);
    expect(JSON.stringify(libraryDb().prepare("SELECT * FROM shares").all())).not.toContain("open-sesame-3");

    expect(await data(call("owner-a", "PATCH", `/api/library/shares/${made.id}`, { password: null }))).toMatchObject({ locked: false });
    expect((await data(call("", "GET", `/api/library/s/${made.token}`))).locked).toBe(false);

    expect((await call("owner-a", "PATCH", `/api/library/shares/${made.id}`, { expiresInDays: 91 })).status).toBe(400);
    expect((await call("owner-a", "PATCH", `/api/library/shares/${made.id}`, { scope: "comment" })).status).toBe(400);
    libraryDb().prepare("UPDATE shares SET expires_at = ? WHERE token_hash = ?").run(Date.now() - 1, made.id);
    expect((await call("owner-a", "PATCH", `/api/library/shares/${made.id}`, { expiresInDays: 7 })).status).toBe(404); // an ended link stays ended
  });

  it("stops guessing a link's password after 10 wrong tries, right or wrong, until the window ends", async () => {
    seed("a4", "Delta", "owner-a");
    const made = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "asset", id: "a4" }, scope: "view", password: "open-sesame-2" }));
    for (let i = 0; i < 10; i++) {
      expect((await call("", "POST", `/api/library/s/${made.token}/unlock`, { password: `guess-${i}` })).status).toBe(403);
    }
    expect((await call("", "POST", `/api/library/s/${made.token}/unlock`, { password: "open-sesame-2" })).status).toBe(429);
  });

  it("a share never lists another asset: one asset, one version, or only a collection's members", async () => {
    const va = seed("b1", "Alpha two", "owner-a");
    seed("b2", "Beta two", "owner-a");
    const col = await data(call("owner-a", "POST", "/api/library/lib_a/collections", { name: "Picks" }));
    await call("owner-a", "POST", `/api/library/lib_a/collections/${col.id}/items`, { assetIds: ["b2"] });

    const asset = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "asset", id: "b1" }, scope: "view" }));
    expect((await data(call("", "GET", `/api/library/s/${asset.token}`))).items.map((i: any) => i.id)).toEqual(["b1"]);

    const version = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "version", id: va }, scope: "view" }));
    expect((await data(call("", "GET", `/api/library/s/${version.token}`))).items.map((i: any) => i.id)).toEqual(["b1"]);

    const folder = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "collection", id: col.id }, scope: "view" }));
    const view = await data(call("", "GET", `/api/library/s/${folder.token}`));
    expect(view.items.map((i: any) => i.id)).toEqual(["b2"]);
    // a view link has no original, and the original of an asset outside the link is 404
    expect(view.items[0].sourceUrl).toBeUndefined();
    expect((await call("", "GET", `/api/library/s/${folder.token}/media/${va}/play`)).status).toBe(404);
  });

  it("a non-member gets 404 on every route, the new ones included", async () => {
    const v = seed("c1", "Delta", "owner-a");
    const link = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "asset", id: "c1" }, scope: "view" }));
    const col = await data(call("owner-a", "POST", "/api/library/lib_a/collections", { name: "Mine" }));
    const routes: [string, string, unknown?][] = [
      ["POST", "/api/library/lib_a/shares", { target: { kind: "asset", id: "c1" }, scope: "view" }],
      ["GET", "/api/library/lib_a/shares"],
      ["DELETE", `/api/library/shares/${link.id}`],
      ["PATCH", `/api/library/shares/${link.id}`, { scope: "download" }],
      ["GET", "/api/library/lib_a/collections"],
      ["POST", "/api/library/lib_a/collections", { name: "x" }],
      ["PATCH", `/api/library/lib_a/collections/${col.id}`, { name: "y" }],
      ["DELETE", `/api/library/lib_a/collections/${col.id}`],
      ["POST", `/api/library/lib_a/collections/${col.id}/items`, { assetIds: ["c1"] }],
      ["DELETE", `/api/library/lib_a/collections/${col.id}/items`, { assetIds: ["c1"] }],
      ["DELETE", "/api/library/lib_a/assets/c1"],
      ["POST", "/api/library/lib_a/assets/c1/restore"],
      ["GET", "/api/library/lib_a/assets"],
      ["GET", `/api/library/media/${v}/play`],
    ];
    for (const [method, url, body] of routes) {
      expect([method, url, (await call("owner-b", method, url, body)).status]).toEqual([method, url, 404]);
    }
  });
});

describe("piece shares and the policies on writes", () => {

  it("the policies hold for writes: a hidden asset cannot be shared, filed, trashed or edited, and a piece holding one is refused", async () => {
    seed("hid1", "Hidden", "owner-a");
    seed("pub1", "Public", "owner-a");
    const hiddenPiece = await data(call("owner-a", "POST", "/api/library/lib_a/pieces", { label: "Has hidden" }));
    await call("owner-a", "POST", `/api/library/lib_a/pieces/${hiddenPiece.id}/items`, { versionId: "hid1-v1" });
    const piece = await data(call("owner-a", "POST", "/api/library/lib_a/pieces", { label: "Public only" }));
    await call("owner-a", "POST", `/api/library/lib_a/pieces/${piece.id}/items`, { versionId: "pub1-v1" });
    const col = await data(call("owner-a", "POST", "/api/library/lib_a/collections", { name: "Mixed set" }));

    registerLibrarySlot("test-hide", { policies: [{ sourceId: "library", canSee: (_viewer, asset) => asset.assetId !== "hid1" }] });
    try {
      expect((await call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "asset", id: "hid1" }, scope: "view" })).status).toBe(404);
      expect((await call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "piece", id: hiddenPiece.id }, scope: "view" })).status).toBe(404);
      expect((await call("owner-a", "POST", `/api/library/lib_a/pieces/${piece.id}/items`, { versionId: "hid1-v1" })).status).toBe(404);
      expect((await call("owner-a", "PATCH", `/api/library/lib_a/pieces/${hiddenPiece.id}`, { label: "Renamed" })).status).toBe(404);
      expect((await call("owner-a", "PATCH", `/api/library/lib_a/pieces/${piece.id}`, { label: "Renamed" })).status).toBe(200);
      expect((await call("owner-a", "DELETE", "/api/library/lib_a/assets/hid1")).status).toBe(404);
      expect(await data(call("owner-a", "POST", `/api/library/lib_a/collections/${col.id}/items`, { assetIds: ["hid1", "pub1"] }))).toEqual({ added: 1 });

      const share = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "collection", id: col.id }, scope: "view" }));
      expect((await data(call("", "GET", `/api/library/s/${share.token}`))).items.map((i: any) => i.id)).toEqual(["pub1"]);
    } finally {
      resetLibrarySlots();
    }
  });

  it("trashing a Finals piece makes its public share link return 404 until restored", async () => {
    const v = seed("pt1", "Trashed piece clip", "owner-a");
    await putSource(v);
    const p = await data(call("owner-a", "POST", "/api/library/lib_a/pieces", { label: "Draft final" }));
    await call("owner-a", "POST", `/api/library/lib_a/pieces/${p.id}/items`, { versionId: v });
    const share = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "piece", id: p.id }, scope: "view", password: "secret-piece" }));
    const unlock = await call("", "POST", `/api/library/s/${share.token}/unlock`, { password: "secret-piece" });
    const cookie = unlock.headers.get("set-cookie")!.split(";")[0]!;
    // wrong-length or mismatched unlock cookie stays locked (constant-time check)
    expect((await data(app.request(`/api/library/s/${share.token}`, { headers: { cookie: `${cookie.split("=")[0]}=short` } }))).locked).toBe(true);
    expect((await app.request(`/api/library/s/${share.token}`, { headers: { cookie } })).status).toBe(200);

    expect((await call("owner-a", "POST", `/api/library/lib_a/pieces/${p.id}/trash`)).status).toBe(200);
    expect((await app.request(`/api/library/s/${share.token}`, { headers: { cookie } })).status).toBe(404);
    expect((await app.request(`/api/library/s/${share.token}/media/${v}/play`, { headers: { cookie } })).status).toBe(404);
    expect((await call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "piece", id: p.id }, scope: "view" })).status).toBe(404);

    expect((await call("owner-a", "POST", `/api/library/lib_a/pieces/${p.id}/restore`)).status).toBe(200);
    expect((await app.request(`/api/library/s/${share.token}`, { headers: { cookie } })).status).toBe(200);
  });

  it("verifies media membership directly across asset, version, piece, manual collection, smart collection, and policy gates", async () => {
    const vIn = seed("sm1", "Tiny Acrobatics included", "owner-a");
    const vOut = seed("sm2", "Tiny Acrobatics excluded", "owner-a");
    const vFinished = seed("sm3", "Tiny Acrobatics finished", "owner-a");
    const vPiece = seed("sm4", "Tiny Acrobatics piece clip", "owner-a");
    await putSource(vIn);
    await putSource(vOut);
    await putSource(vFinished);
    await putSource(vPiece);

    // Tag sm1 and sm3 with 'smart-hit', mark sm3 finished (filed_roll = 'none') so smart collections must exclude sm3
    const { libraryDb } = await import("./db");
    libraryDb().prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES ('sm1', 'smart-hit', 'user'), ('sm3', 'smart-hit', 'user')").run();
    libraryDb().prepare("UPDATE assets SET filed_roll = 'none' WHERE id = 'sm3'").run();

    // 1. Asset share
    const assetShare = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "asset", id: "sm1" }, scope: "view" }));
    expect((await call("", "GET", `/api/library/s/${assetShare.token}/media/${vIn}/play`)).status).toBe(200);
    expect((await call("", "GET", `/api/library/s/${assetShare.token}/media/${vOut}/play`)).status).toBe(404);

    // 2. Version share
    const versionShare = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "version", id: vIn }, scope: "view" }));
    expect((await call("", "GET", `/api/library/s/${versionShare.token}/media/${vIn}/play`)).status).toBe(200);
    expect((await call("", "GET", `/api/library/s/${versionShare.token}/media/${vOut}/play`)).status).toBe(404);

    // 3. Piece share (uses its own asset vPiece, since adding a clip to a piece marks it finished in the Media Library)
    const piece = await data(call("owner-a", "POST", "/api/library/lib_a/pieces", { label: "Direct media piece" }));
    await call("owner-a", "POST", `/api/library/lib_a/pieces/${piece.id}/items`, { versionId: vPiece });
    const pieceShare = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "piece", id: piece.id }, scope: "view" }));
    expect((await call("", "GET", `/api/library/s/${pieceShare.token}/media/${vPiece}/play`)).status).toBe(200);
    expect((await call("", "GET", `/api/library/s/${pieceShare.token}/media/${vOut}/play`)).status).toBe(404);

    // 4. Manual collection share
    const manualCol = await data(call("owner-a", "POST", "/api/library/lib_a/collections", { name: "Manual media set" }));
    await call("owner-a", "POST", `/api/library/lib_a/collections/${manualCol.id}/items`, { assetIds: ["sm1"] });
    const manualShare = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "collection", id: manualCol.id }, scope: "view" }));
    expect((await call("", "GET", `/api/library/s/${manualShare.token}/media/${vIn}/play`)).status).toBe(200);
    expect((await call("", "GET", `/api/library/s/${manualShare.token}/media/${vOut}/play`)).status).toBe(404);

    // 5. Smart collection share (preserves NOT FINISHED filter)
    const smartCol = await data(call("owner-a", "POST", "/api/library/lib_a/collections", { name: "Smart media set", kind: "smart", query: { tags: ["smart-hit"] } }));
    const smartShare = await data(call("owner-a", "POST", "/api/library/lib_a/shares", { target: { kind: "collection", id: smartCol.id }, scope: "view" }));
    expect((await call("", "GET", `/api/library/s/${smartShare.token}/media/${vIn}/play`)).status).toBe(200);
    expect((await call("", "GET", `/api/library/s/${smartShare.token}/media/${vOut}/play`)).status).toBe(404);
    expect((await call("", "GET", `/api/library/s/${smartShare.token}/media/${vFinished}/play`)).status).toBe(404);

    // 6. Creator policy hides the asset after share creation -> media route returns 404
    registerLibrarySlot("test-media-hide", { policies: [{ sourceId: "library", canSee: (_viewer, asset) => asset.assetId !== "sm1" }] });
    try {
      expect((await call("", "GET", `/api/library/s/${manualShare.token}/media/${vIn}/play`)).status).toBe(404);
      expect((await call("", "GET", `/api/library/s/${smartShare.token}/media/${vIn}/play`)).status).toBe(404);
    } finally {
      resetLibrarySlots();
    }

    // 7. Share creator no longer has library access -> fail closed (404, never crash or leak)
    libraryDb().prepare("UPDATE shares SET created_by = 'deleted-user' WHERE target_id = ?").run(manualCol.id);
    expect((await call("", "GET", `/api/library/s/${manualShare.token}/media/${vIn}/play`)).status).toBe(404);
  });
});

