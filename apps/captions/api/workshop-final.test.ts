import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// Ready to post with no final video: the Workshop asks for the file, and POST /sessions/:id/finals puts a library video
// in Finals as the project's final (AddFinalDialog, the chat's finals_link_session version).

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "workshop-final-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "workshop-final-secret";
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { createUser } = await import("./users");
const app = (await import("./boot")).default;
const rootReplaced = (await import("./lib/plugin")).pluginReplaces("/api/workshop");
const { libraryDb } = await import("./library/db");

const cookies: Record<string, string> = {};
async function account(username: string) {
  createUser(username, "password1", { role: "admin" });
  const res = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
}
const call = (user: string, method: string, url: string, body?: unknown) =>
  app.request(url, { method, headers: { cookie: cookies[user]!, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

const video = (lib: string, id: string, probe: { width: number; height: number } | null, kind = "video") =>
  libraryDb().exec(`
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at, current_version_id) VALUES ('${id}', '${lib}', '${kind}', '${id}.mp4', 'maker', 0, 'v_${id}');
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
      VALUES ('v_${id}', '${id}', 1, 'k_${id}', 1, 's_${id}', ${probe ? `'${JSON.stringify(probe)}'` : "NULL"}, '${probe ? "ready" : "processing"}', 'maker', 0);
  `);

describe.skipIf(rootReplaced)("Workshop: the final video of a project", () => {
  it("asks while there is none, waits for the library to read a new file, and links it", async () => {
    await account("maker");
    await account("other");
    const s = (await (await call("maker", "POST", "/api/workshop/sessions", { title: "Tiny Acrobatics rolls" })).json()) as { id: string };
    const url = `/api/workshop/sessions/${s.id}/finals`;

    const before = (await (await call("maker", "GET", url)).json()) as { linked: boolean; libraryId: string };
    expect(before.linked).toBe(false);
    expect(before.libraryId).toBeTruthy();

    video(before.libraryId, "ast_new", null);
    expect((await call("maker", "POST", url, { assetId: "ast_new" })).status).toBe(202);

    video(before.libraryId, "ast_small", { width: 540, height: 960 });
    expect((await call("maker", "POST", url, { assetId: "ast_small" })).status).toBe(409);

    // another account's video is not found, whatever its size
    const theirs = (await (await call("other", "GET", `/api/workshop/sessions/${((await (await call("other", "POST", "/api/workshop/sessions", { title: "x" })).json()) as { id: string }).id}/finals`)).json()) as { libraryId: string };
    video(theirs.libraryId, "ast_theirs", { width: 1080, height: 1920 });
    expect((await call("maker", "POST", url, { assetId: "ast_theirs" })).status).toBe(404);

    // one hidden while it waits on Folders left out (library/report.ts) is no final: not found
    video(before.libraryId, "ast_hid", { width: 1080, height: 1920 });
    libraryDb().prepare("UPDATE assets SET left_hidden_at = 1 WHERE id = 'ast_hid'").run();
    const hid = await call("maker", "POST", url, { assetId: "ast_hid" });
    expect(hid.status).toBe(404);
    expect(await hid.json()).toEqual({ error: "No such video of yours" });

    video(before.libraryId, "ast_final", { width: 1080, height: 1920 });
    const linked = await call("maker", "POST", url, { versionId: "v_ast_final" });
    expect(linked.status).toBe(200);
    expect(((await linked.json()) as { pieceId: string }).pieceId).toBeTruthy();
    expect(((await (await call("maker", "GET", url)).json()) as { linked: boolean }).linked).toBe(true);
  });

  it("keeps the YouTube type when a Workshop video goes to Finals", async () => {
    const s = (await (await call("maker", "POST", "/api/workshop/sessions", { title: "Tiny Acrobatics film" })).json()) as { id: string };
    const project = `/api/workshop/sessions/${s.id}`;
    const doc = (await (await call("maker", "POST", project + "/docs", { kind: "youtube", title: "Film", text: "Opening" })).json()) as { id: string };
    const url = project + "/finals";
    const { libraryId } = (await (await call("maker", "GET", url)).json()) as { libraryId: string };
    video(libraryId, "ast_film", { width: 1920, height: 1080 });
    const res = await call("maker", "POST", url, { assetId: "ast_film", docId: doc.id });
    expect(res.status).toBe(200);
    const { pieceId } = (await res.json()) as { pieceId: string };
    expect(libraryDb().prepare("SELECT kind FROM pieces WHERE id = ?").get(pieceId)).toEqual({ kind: "youtube" });
  });

  it("a carousel project's final is its slides: the ask says so, and each image goes into the one piece", async () => {
    const s = (await (await call("maker", "POST", "/api/workshop/sessions", { title: "Tiny Acrobatics carries" })).json()) as { id: string };
    expect((await call("maker", "POST", `/api/workshop/sessions/${s.id}/docs`, { kind: "carousel", title: "Slides", text: "Slide one" })).status).toBe(201);
    const url = `/api/workshop/sessions/${s.id}/finals`;
    const ask = (await (await call("maker", "GET", url)).json()) as { linked: boolean; carousel: boolean; libraryId: string };
    expect(ask).toMatchObject({ linked: false, carousel: true });
    video(ask.libraryId, "ast_s1", { width: 1080, height: 1350 }, "image");
    video(ask.libraryId, "ast_s2", { width: 1080, height: 1350 }, "image");
    const a = (await (await call("maker", "POST", url, { assetId: "ast_s1" })).json()) as { pieceId: string };
    const b = (await (await call("maker", "POST", url, { assetId: "ast_s2" })).json()) as { pieceId: string };
    expect(b.pieceId).toBe(a.pieceId);
    expect(libraryDb().prepare("SELECT COUNT(*) AS n FROM piece_items WHERE piece_id = ?").get(a.pieceId)).toEqual({ n: 2 });
    expect(libraryDb().prepare("SELECT kind FROM pieces WHERE id = ?").get(a.pieceId)).toEqual({ kind: "carousel" });
    // one linked before pieces had a kind is marked when the project asks again
    libraryDb().prepare("UPDATE pieces SET kind = NULL WHERE id = ?").run(a.pieceId);
    await call("maker", "GET", url);
    expect(libraryDb().prepare("SELECT kind FROM pieces WHERE id = ?").get(a.pieceId)).toEqual({ kind: "carousel" });
  });

  it("a multi-type project (Ad copy + Carousel) lists all pieces, routes uploads to separate Finals pieces by docId, and accepts static ad images of any size", async () => {
    const s = (await (await call("maker", "POST", "/api/workshop/sessions", { title: "ChristmasGiftDiscount" })).json()) as { id: string };
    const adDoc = (await (await call("maker", "POST", `/api/workshop/sessions/${s.id}/docs`, { kind: "ad", title: "Ad copy", text: "20% off" })).json()) as { id: string };
    await new Promise((r) => setTimeout(r, 5));
    const carDoc = (await (await call("maker", "POST", `/api/workshop/sessions/${s.id}/docs`, { kind: "carousel", title: "Carousel", text: "Slide 1" })).json()) as { id: string };
    const url = `/api/workshop/sessions/${s.id}/finals`;

    const ask = (await (await call("maker", "GET", url)).json()) as {
      linked: boolean;
      libraryId: string;
      pieces: Array<{ id: string; kind: string; title: string; linked: boolean; finalsIds: string[] }>;
    };
    expect(ask.pieces).toEqual([
      { id: adDoc.id, kind: "ad", title: "Ad copy", linked: false, finalsIds: [] },
      { id: carDoc.id, kind: "carousel", title: "Carousel", linked: false, finalsIds: [] },
    ]);

    // static ad image below 1080p is allowed (1080p guard is video-only)
    video(ask.libraryId, "ast_ad_img", { width: 800, height: 800 }, "image");
    video(ask.libraryId, "ast_ad_vid", { width: 1080, height: 1920 }, "video");
    const adA = (await (await call("maker", "POST", url, { assetId: "ast_ad_img", docId: adDoc.id })).json()) as { pieceId: string };
    const adB = (await (await call("maker", "POST", url, { assetId: "ast_ad_vid", docId: adDoc.id })).json()) as { pieceId: string };
    expect(adB.pieceId).toBe(adA.pieceId);

    video(ask.libraryId, "ast_car_1", { width: 1080, height: 1350 }, "image");
    const carA = (await (await call("maker", "POST", url, { assetId: "ast_car_1", docId: carDoc.id })).json()) as { pieceId: string };
    expect(carA.pieceId).not.toBe(adA.pieceId);

    expect(libraryDb().prepare("SELECT label, kind, workshop_doc FROM pieces WHERE id = ?").get(adA.pieceId)).toEqual({
      label: "ChristmasGiftDiscount",
      kind: "ad",
      workshop_doc: adDoc.id,
    });
    expect(libraryDb().prepare("SELECT label, kind, workshop_doc FROM pieces WHERE id = ?").get(carA.pieceId)).toEqual({
      label: "ChristmasGiftDiscount · Carousel",
      kind: "carousel",
      workshop_doc: carDoc.id,
    });

    const after = (await (await call("maker", "GET", url)).json()) as { pieces: Array<{ id: string; linked: boolean }> };
    expect(after.pieces.map((p) => [p.id, p.linked])).toEqual([
      [adDoc.id, true],
      [carDoc.id, true],
    ]);

    // finals dropped for the wrong piece move to the right one, named and typed as if dropped there, and the post
    // description written for a version goes with it
    const reelDoc = (await (await call("maker", "POST", `/api/workshop/sessions/${s.id}/docs`, { kind: "reel", title: "Reel", text: "Hook" })).json()) as { id: string };
    const docsUrl = `/api/workshop/sessions/${s.id}/docs`;
    const item = (libraryDb().prepare("SELECT id FROM piece_items WHERE piece_id = ? ORDER BY position LIMIT 1").get(adA.pieceId) as { id: string }).id;
    expect((await call("maker", "PATCH", `${docsUrl}/${adDoc.id}`, { captions: { [item]: "For the first version" } })).status).toBe(200);
    const piece = () => libraryDb().prepare("SELECT label, kind, workshop_doc FROM pieces WHERE id = ?").get(adA.pieceId);
    const described = async () => {
      const all = (await (await call("maker", "GET", docsUrl)).json()) as Array<{ id: string; captions?: Record<string, { text: string }> }>;
      return all.filter((d) => d.captions?.[item]).map((d) => d.id);
    };
    const places = async () => ((await (await call("maker", "GET", url)).json()) as { pieces: Array<{ linked: boolean; finalsIds: string[] }> }).pieces.map((p) => [p.linked, p.finalsIds]);
    expect((await call("maker", "POST", url, { pieceId: adA.pieceId, docId: reelDoc.id })).status).toBe(200);
    expect(piece()).toEqual({ label: "ChristmasGiftDiscount · Reel", kind: "reel", workshop_doc: reelDoc.id });
    expect(await described()).toEqual([reelDoc.id]);
    expect(await places()).toEqual([[false, []], [true, [carA.pieceId]], [true, [adA.pieceId]]]);

    // a name the person gave the Finals piece stays through a move
    libraryDb().prepare("UPDATE pieces SET label = 'ChristmasGiftDiscount · Instagram cut' WHERE id = ?").run(adA.pieceId);
    await call("maker", "POST", url, { pieceId: adA.pieceId, docId: adDoc.id });
    expect(piece()).toEqual({ label: "ChristmasGiftDiscount · Instagram cut", kind: "ad", workshop_doc: adDoc.id });
    expect(await described()).toEqual([adDoc.id]);

    // onto a piece that has Finals already: they join it, last, so one carousel stays one Finals piece
    const joined = (await (await call("maker", "POST", url, { pieceId: adA.pieceId, docId: carDoc.id })).json()) as { pieceId: string };
    expect(joined.pieceId).toBe(carA.pieceId);
    expect((libraryDb().prepare("SELECT COUNT(*) AS n FROM piece_items WHERE piece_id = ?").get(carA.pieceId) as { n: number }).n).toBe(3);
    expect(await places()).toEqual([[false, []], [true, [carA.pieceId]], [false, []]]);

    // a Notes tab is not a piece and cannot be targeted as docId
    const allDocs = (await (await call("maker", "GET", `/api/workshop/sessions/${s.id}/docs`)).json()) as Array<{ id: string; kind: string }>;
    const notesDoc = allDocs.find((d) => d.kind === "notes");
    expect(notesDoc?.id).toBeTruthy();
    expect((await call("maker", "POST", url, { assetId: "ast_ad_img", docId: notesDoc!.id })).status).toBe(404);
  });

  it("under Blur faces, GET /sessions/:id/finals returns stored finalsUpload for an owner/admin who may keep finals as filmed", async () => {
    const s = (await (await call("maker", "POST", "/api/workshop/sessions", { title: "Blur final upload" })).json()) as { id: string };
    const url = `/api/workshop/sessions/${s.id}/finals`;
    const first = (await (await call("maker", "GET", url)).json()) as { libraryId: string; upload: string };
    const libId = first.libraryId;
    libraryDb().prepare(`UPDATE libraries SET settings = json_set(IFNULL(settings, '{}'), '$.blurFaces', json('true'), '$.finalsUpload', 'all') WHERE id = ?`).run(libId);
    try {
      const asOwner = (await (await call("maker", "GET", url)).json()) as { upload: string };
      expect(asOwner.upload).toBe("all");
      libraryDb().prepare(`UPDATE libraries SET settings = json_set(settings, '$.finalsUpload', 'none') WHERE id = ?`).run(libId);
      const asNone = (await (await call("maker", "GET", url)).json()) as { upload: string };
      expect(asNone.upload).toBe("none");
    } finally {
      libraryDb().prepare(`UPDATE libraries SET settings = json_remove(settings, '$.blurFaces', '$.finalsUpload') WHERE id = ?`).run(libId);
    }
  });
});
