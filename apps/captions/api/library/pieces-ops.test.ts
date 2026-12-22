import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVars } from "../auth";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "library-pieces-ops-"));
process.env.DATA_DIR = dir;
const { libraryDb } = await import("./db");
const { collectionApp } = await import("./collections");
const { indexAsset } = await import("./query");
const { finalsLinkedTo, inCarousel, linkFinalsPiece } = await import("./finals");
const { onEvent } = await import("../lib/events");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: c.req.header("x-user") ?? "", role: "member" } as never);
  return next();
});
app.route("/api/library", collectionApp);

const call = (user: string, method: string, url: string, body?: unknown) =>
  app.request(url, {
    method,
    headers: { "x-user": user, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const data = async (r: Response | Promise<Response>): Promise<any> => (await r).json();

libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'owner-a', 'A', 'local', 0)").run();

function seedVideo(id: string, kind = "video") {
  const d = libraryDb();
  const at = 2_000_000;
  d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib_a', ?, ?, ?, 'owner-a', ?)").run(id, kind, id, `${id}-v1`, at);
  d.prepare(
    "INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, ?, 'ready', 'owner-a', ?)",
  ).run(`${id}-v1`, id, `h-${id}`, at);
  indexAsset(d, id);
}

function seedPiece(id: string, label: string, versions: string[]) {
  const d = libraryDb();
  d.prepare("INSERT INTO pieces (id, library_id, collection_id, label, created_by, created_at) VALUES (?, 'lib_a', NULL, ?, 'owner-a', ?)").run(id, label, 1);
  versions.forEach((v, i) => {
    d.prepare("INSERT INTO piece_items (id, piece_id, version_id, label, position) VALUES (?, ?, ?, ?, ?)").run(`${id}-i${i}`, id, `${v}-v1`, v, i + 1);
  });
}

for (const v of ["m1", "m2", "m3", "m4", "s1", "s2"]) seedVideo(v);
seedPiece("pc_target", "Target", ["m1", "m2"]);
seedPiece("pc_source", "Source", ["m3"]);
seedPiece("pc_clash", "Clash", ["m2"]);
seedPiece("pc_split", "Split", ["m4", "s1"]);
seedPiece("pc_trash", "Trash", ["s2"]);
seedPiece("pc_link", "Link", ["s1"]);

describe("Finals pieces: merge, split, trash", () => {
  it("merge moves the other piece's items in and removes it", async () => {
    const merged = await data(call("owner-a", "POST", "/api/library/lib_a/pieces/pc_target/merge", { from: "pc_source" }));
    expect(merged.items.map((i: any) => i.versionId)).toEqual(expect.arrayContaining(["m1-v1", "m2-v1", "m3-v1"]));
    expect(merged.items.length).toBe(3);
    const list = await data(call("owner-a", "GET", "/api/library/lib_a/pieces"));
    expect(list.pieces.map((p: any) => p.id)).not.toContain("pc_source");
  });

  it("a merged piece waits in the trash; Restore (Undo) puts it back with its items", async () => {
    seedPiece("pc_into", "Into", ["m4"]);
    seedPiece("pc_back", "Back", ["s2"]);
    libraryDb().prepare("UPDATE piece_items SET winner = 1 WHERE id = 'pc_back-i0'").run();
    await call("owner-a", "POST", "/api/library/lib_a/pieces/pc_into/merge", { from: "pc_back" });
    const trash = await data(call("owner-a", "GET", "/api/library/lib_a/pieces?trash=1"));
    expect(trash.pieces.find((p: any) => p.id === "pc_back").merged).toEqual({ into: "Into", versions: 1 });
    const back = await data(call("owner-a", "POST", "/api/library/lib_a/pieces/pc_back/restore"));
    expect(back.items.map((i: any) => [i.versionId, i.winner])).toEqual([["s2-v1", true]]);
    const list = await data(call("owner-a", "GET", "/api/library/lib_a/pieces"));
    expect(list.pieces.find((p: any) => p.id === "pc_into").items.map((i: any) => i.versionId)).toEqual(["m4-v1"]);
    expect(list.pieces.find((p: any) => p.id === "pc_back").merged).toBeUndefined();
  });

  it("Restore after a chain of merges (B into A, A into C) waits for A, so B never returns empty", async () => {
    for (const v of ["c1", "c2"]) seedVideo(v);
    seedPiece("pc_ca", "Chain A", ["c2"]);
    seedPiece("pc_cb", "Chain B", ["c1"]);
    seedPiece("pc_cc", "Chain C", []);
    await call("owner-a", "POST", "/api/library/lib_a/pieces/pc_ca/merge", { from: "pc_cb" });
    await call("owner-a", "POST", "/api/library/lib_a/pieces/pc_cc/merge", { from: "pc_ca" });
    const early = await call("owner-a", "POST", "/api/library/lib_a/pieces/pc_cb/restore");
    expect(early.status).toBe(409);
    expect(((await early.json()) as { error: string }).error).toContain("Chain C");
    expect((await call("owner-a", "POST", "/api/library/lib_a/pieces/pc_ca/restore")).status).toBe(200);
    const b = await data(call("owner-a", "POST", "/api/library/lib_a/pieces/pc_cb/restore"));
    expect(b.items.map((i: any) => i.versionId)).toEqual(["c1-v1"]);
  });

  it("merge refuses when both pieces hold the same version (409, nothing moves)", async () => {
    const r = await call("owner-a", "POST", "/api/library/lib_a/pieces/pc_target/merge", { from: "pc_clash" });
    expect(r.status).toBe(409);
    const list = await data(call("owner-a", "GET", "/api/library/lib_a/pieces"));
    expect(list.pieces.map((p: any) => p.id)).toContain("pc_clash");
  });

  it("split takes one item out into a piece of its own", async () => {
    const made = await call("owner-a", "POST", "/api/library/lib_a/pieces/pc_split/items/pc_split-i1/split");
    expect(made.status).toBe(201);
    const piece: any = await made.json();
    expect(piece.items.length).toBe(1);
    const left = await data(call("owner-a", "GET", "/api/library/lib_a/pieces"));
    const origin = left.pieces.find((p: any) => p.id === "pc_split");
    expect(origin.items.length).toBe(1);
  });

  it("a change tells the library listeners once", async () => {
    let told = 0;
    const stop = onEvent("library.changed", () => void told++);
    await call("owner-a", "POST", "/api/library/lib_a/pieces/pc_trash/trash");
    await call("owner-a", "POST", "/api/library/lib_a/pieces/pc_trash/restore");
    await call("owner-a", "GET", "/api/library/lib_a/pieces");
    stop();
    expect(told).toBe(2);
  });

  it("a piece links to a session of its owner; its versions are the session's Finals", async () => {
    expect(await linkFinalsPiece("pc_link", "sess-1", undefined, "someone-else")).toBe(false);
    expect(await linkFinalsPiece("pc_link", "sess-1", undefined, "owner-a")).toBe(true);
    const versions = finalsLinkedTo("sess-1", "doc-main", "doc-main");
    expect(versions).toEqual([{ key: "pc_link-i0", label: "Link · s1", facts: "file s1, video, version 1" }]);
    expect(finalsLinkedTo("sess-1", "doc-other", "doc-main")).toEqual([]);
    // a carousel's slides are one post: no post-description version each
    libraryDb().prepare("UPDATE pieces SET kind = 'carousel' WHERE id = 'pc_link'").run();
    expect(finalsLinkedTo("sess-1", "doc-main", "doc-main")).toEqual([]);
    libraryDb().prepare("UPDATE pieces SET kind = NULL WHERE id = 'pc_link'").run();
  });

  it("a piece with no kind is a carousel when it holds more than one item, all images", () => {
    for (const v of ["img1", "img2", "img3"]) seedVideo(v, "image");
    seedPiece("pc_stills", "Stills", ["img1", "img2"]);
    seedPiece("pc_still", "Still", ["img3"]);
    libraryDb().prepare("UPDATE pieces SET workshop_session = 'sess-2' WHERE id IN ('pc_stills', 'pc_still')").run();
    expect(finalsLinkedTo("sess-2", "doc-main", "doc-main")).toEqual([{ key: "pc_still-i0", label: "Still · img3", facts: "file img3, image, version 1" }]);
    expect(inCarousel("pc_stills-i1")).toBe(true);
    expect(inCarousel("pc_still-i0")).toBe(false);
    expect(inCarousel("pc_link-i0")).toBe(false);
  });

  it("derives the type from the visible winner without saving over Automatic or a manual choice", async () => {
    seedVideo("tall");
    seedVideo("film");
    seedPiece("pc_film", "Film", ["tall", "film"]);
    const d = libraryDb();
    const probe = d.prepare("UPDATE asset_versions SET probe = ? WHERE id = ?");
    probe.run(JSON.stringify({ width: 1080, height: 1920 }), "tall-v1");
    probe.run(JSON.stringify({ width: 1080, height: 1920, rotation: 90 }), "film-v1");
    const url = "/api/library/lib_a/pieces/pc_film";
    const read = () => data(call("owner-a", "GET", url));
    expect(await read()).toMatchObject({ kind: null, automaticKind: "reel", landscape: false });
    await call("owner-a", "PATCH", url + "/items/pc_film-i1", { winner: true });
    const list = await data(call("owner-a", "GET", "/api/library/lib_a/pieces"));
    expect(list.pieces.find((p: { id: string }) => p.id === "pc_film")).toMatchObject({ kind: null, automaticKind: "youtube", landscape: true });
    for (const width of [1079, 1080, 1081]) {
      probe.run(JSON.stringify({ width, height: 1080 }), "film-v1");
      expect(await read()).toMatchObject({ kind: null, automaticKind: width > 1080 ? "youtube" : "reel", landscape: width > 1080 });
    }
    await call("owner-a", "PATCH", url, { kind: "other" });
    expect(await read()).toMatchObject({ kind: "other", automaticKind: "youtube", landscape: true });
    d.prepare("UPDATE assets SET left_hidden_at = 1 WHERE id = 'film'").run();
    expect(await read()).toMatchObject({ kind: "other", automaticKind: "reel", landscape: false });
  });

  it("creates a piece with an optional kind and rejects an invalid kind", async () => {
    const ok = await call("owner-a", "POST", "/api/library/lib_a/pieces", { label: "Promo Ad", kind: "ad" });
    expect(ok.status).toBe(201);
    const created: any = await ok.json();
    expect(created.label).toBe("Promo Ad");
    expect(created.kind).toBe("ad");

    const url = `/api/library/lib_a/pieces/${created.id}`;
    expect(await data(call("owner-a", "PATCH", url, { kind: "youtube" }))).toMatchObject({ kind: "youtube" });
    expect(await data(call("owner-a", "GET", url))).toMatchObject({ kind: "youtube" });
    expect(await data(call("owner-a", "PATCH", url, { kind: null }))).toMatchObject({ kind: null });

    const bad = await call("owner-a", "POST", "/api/library/lib_a/pieces", { label: "Bad", kind: "invalid" });
    expect(bad.status).toBe(400);
  });

  it("resolves a single Finals collection idempotently when finals: true and files added items into it", async () => {
    const a = await data(call("owner-a", "POST", "/api/library/lib_a/pieces", { label: "Launch A", finals: true, kind: "reel" }));
    const b = await data(call("owner-a", "POST", "/api/library/lib_a/pieces", { label: "Launch B", finals: true }));
    expect(a.collectionId).toBeTruthy();
    expect(b.collectionId).toBe(a.collectionId);
    const finalsRows = libraryDb()
      .prepare("SELECT id FROM collections WHERE library_id = 'lib_a' AND parent_id IS NULL AND kind = 'manual' AND name = 'Finals'")
      .all();
    expect(finalsRows).toHaveLength(1);

    const added = await call("owner-a", "POST", `/api/library/lib_a/pieces/${a.id}/items`, { versionId: "m1-v1" });
    expect(added.status).toBe(201);
    const filed = libraryDb()
      .prepare("SELECT 1 FROM collection_items WHERE collection_id = ? AND asset_id = 'm1'")
      .get(a.collectionId);
    expect(filed).toBeTruthy();
  });

  it("reorders piece items atomically in one PUT /order call and preserves unmentioned items", async () => {
    for (const v of ["o1", "o2", "o3"]) seedVideo(v);
    seedPiece("pc_order", "Order", ["o1", "o2", "o3"]);
    let told = 0;
    const stop = onEvent("library.changed", () => void told++);
    const r = await call("owner-a", "PUT", "/api/library/lib_a/pieces/pc_order/order", {
      ids: ["pc_order-i2", "foreign-id", "pc_order-i0"],
    });
    stop();
    expect(r.status).toBe(200);
    expect(told).toBe(1);
    const updated: any = await r.json();
    expect(updated.items.map((i: any) => [i.id, i.position])).toEqual([
      ["pc_order-i2", 1],
      ["pc_order-i0", 2],
      ["pc_order-i1", 3],
    ]);

    const bad = await call("owner-a", "PUT", "/api/library/lib_a/pieces/pc_order/order", { ids: "nope" });
    expect(bad.status).toBe(400);
  });
});


describe("Finals folders", () => {
  it("a folder is made, a piece filed into it and out, and deleting it puts its pieces back on top", async () => {
    seedVideo("f1");
    seedPiece("pc_folder", "Filed", ["f1"]);
    const made = await call("owner-a", "POST", "/api/library/lib_a/piece-folders", { name: "  Spring  " });
    expect(made.status).toBe(201);
    const folder: any = await made.json();
    expect(folder.name).toBe("Spring");
    expect((await call("owner-a", "POST", "/api/library/lib_a/piece-folders", { name: " " })).status).toBe(400);
    // a stranger neither makes one nor files into one
    expect((await call("someone-b", "POST", "/api/library/lib_a/piece-folders", { name: "X" })).status).toBe(404);

    const filed = await data(call("owner-a", "PATCH", "/api/library/lib_a/pieces/pc_folder", { folderId: folder.id }));
    expect(filed.folderId).toBe(folder.id);
    expect(filed.label).toBe("Filed");
    expect((await call("owner-a", "PATCH", "/api/library/lib_a/pieces/pc_folder", { folderId: "pfd_none" })).status).toBe(404);
    // a split piece stays in its folder
    const split = await data(call("owner-a", "POST", "/api/library/lib_a/pieces/pc_folder/items/pc_folder-i0/split"));
    expect(split.folderId).toBe(folder.id);

    await call("owner-a", "PATCH", `/api/library/lib_a/piece-folders/${folder.id}`, { name: "Summer" });
    expect((await data(call("owner-a", "GET", "/api/library/lib_a/piece-folders"))).folders).toEqual([{ id: folder.id, name: "Summer", createdBy: "owner-a" }]);

    expect((await call("owner-a", "DELETE", `/api/library/lib_a/piece-folders/${folder.id}`)).status).toBe(200);
    const list = await data(call("owner-a", "GET", "/api/library/lib_a/pieces"));
    expect(list.pieces.find((p: any) => p.id === "pc_folder").folderId).toBeNull();
    expect(list.pieces.find((p: any) => p.id === split.id).folderId).toBeNull();
    expect((await data(call("owner-a", "GET", "/api/library/lib_a/piece-folders"))).folders).toEqual([]);
  });

  it("a new piece can be made inside a folder", async () => {
    const folder = await data(call("owner-a", "POST", "/api/library/lib_a/piece-folders", { name: "Ads" }));
    const piece = await data(call("owner-a", "POST", "/api/library/lib_a/pieces", { label: "New", finals: true, folderId: folder.id }));
    expect(piece.folderId).toBe(folder.id);
  });
});
