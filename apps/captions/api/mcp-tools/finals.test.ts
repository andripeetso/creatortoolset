import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AssistantView } from "../../contracts/assistant";
import type { Design } from "../../contracts/design";
import type { Piece } from "../../contracts/library";
import { designerArchive, slidePng } from "../lib/designer-fixture";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "mcp-finals-"));
process.env.APP_SECRET = "mcp-finals-secret";

const { createUser, newApiKey, setRead } = await import("../users");
const app = (await import("../boot")).default;
const { libraryDb, blobs } = await import("../library/db");
const { saveAccounts, patchAccount } = await import("../lib/connectors/store");
const { indexAsset } = await import("../library/query");
const { addToFinals } = await import("../library/finals");
const { pairDevice } = await import("../lib/devices");
const { saveSettings } = await import("../lib/providers");
const { DEFAULT_SETTINGS } = await import("../../contracts/providers");

// ana keeps her finished videos in Finals and has the assistant; nico is another account on the same server
const ana = createUser("ana", "password1");
const nico = createUser("nico", "password1");
const anaKey = `Bearer ${newApiKey(ana, "full")}`;
const nicoKey = `Bearer ${newApiKey(nico, "full")}`;
const mac = pairDevice("ana", "Ana's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "ana");

const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const cookieOf = async (username: string) => (await app.request("/api/auth/login", { method: "POST", ...json({ username, password: "password1" }) })).headers.get("set-cookie")!.split(";")[0]!;
const anaCookie = await cookieOf("ana");
const nicoCookie = await cookieOf("nico");
/** One of the site's routes as the person at the screen: what a tool did is checked here, not in the tool's own answer. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const site = async (cookie: string, route: string, method = "GET", body?: unknown): Promise<any> =>
  (await app.request(route, { method, ...(body === undefined ? { headers: { cookie } } : json(body, { cookie })) })).json();
const rpc = async (authorization: string, method: string, params: unknown = {}) =>
  ((await (await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method, params }, { authorization }) })).json()) as {
    result: { tools?: Array<{ name: string; description: string }>; content?: Array<{ text: string }>; isError?: boolean };
  }).result;
/** One tool call through POST /api/mcp, against the app's real routes. */
const tool = async (authorization: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await rpc(authorization, "tools/call", { name, arguments: args });
  const text = r.content![0]!.text;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { error: !!r.isError, text, value: (r.isError || !/^[[{]/.test(text) ? text : JSON.parse(text)) as any };
};
/** A turn of ana's with the Mac holding its job: the token to call tools as that reply. */
const turn = async (text: string) => {
  expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie: anaCookie }) })).status).toBe(202);
  const job = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; mcp: { token: string } };
  return { token: `Bearer ${job.mcp.token}`, end: () => app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Done." }, { authorization: `Bearer ${mac.token}` }) }) };
};
const lastReply = async () => ((await site(anaCookie, "/api/assistant")) as AssistantView).messages.at(-1)!;

const LIB = (await site(anaCookie, "/api/library")).libraries[0].id as string;
let made = 0;
/** A finished 1080p video in ana's library, sent to Finals as Review sends one: into the piece of that name, as the version of that name. */
async function final(piece: string, version: string | null): Promise<string> {
  const id = `fin-${++made}`;
  const d = libraryDb();
  d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, filed_roll) VALUES (?, ?, 'video', ?, ?, 'ana', ?, 'none')").run(id, LIB, `${piece} ${version ?? ""}`.trim(), `${id}-v1`, made);
  d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, ?, 'video/mp4', 'ready', 'ana', ?)").run(`${id}-v1`, id, `h-${id}`, made);
  indexAsset(d, id);
  const out = await addToFinals({ owner: "ana", libraryId: LIB, label: piece, item: version, kind: "review", width: 1080, height: 1920 }, { versionId: `${id}-v1` });
  if (!out.ok) throw new Error(out.error);
  // pieces list by when they were made: each one gets its own moment, so the order below is not luck
  d.prepare("UPDATE pieces SET created_at = ? WHERE id = ? AND created_at > 1000").run(made, out.pieceId);
  return out.pieceId;
}
const TUMBLES = await final("Tiny tumbles", "V1A");
await final("Tiny tumbles", "V1B");
await final("Tiny tumbles", "V1C");
const BEACH = await final("Beach cartwheels", null);
const RAINY = await final("Rainy day roll", "V2A");
const BIN = await final("Old warm-up", "V1A");
const KEPT = await final("Tiny Acrobatics trailer", "V1A");

/** The piece as the Finals page reads it. */
const onPage = (id: string, cookie = anaCookie) => site(cookie, `/api/library/${LIB}/pieces/${id}`) as Promise<Piece & { error?: string }>;
const inTrash = async () => ((await site(anaCookie, `/api/library/${LIB}/pieces?trash=1`)).pieces as Piece[]).map((p) => p.label);
const versions = async (id: string) => (await onPage(id)).items.map((i) => i.label);
const [A, B, C] = (await onPage(TUMBLES)).items.map((i) => i.id) as [string, string, string];

describe("finals_pieces", () => {
  it("is listed for the assistant and for an AI key, beside finals_link_session, and takes no name the owner's own plug-in has", async () => {
    const t = await turn("What can you do with my Finals?");
    for (const who of [anaKey, t.token]) {
      const names = (await rpc(who, "tools/list")).tools!.map((x) => x.name);
      expect(names).toEqual(expect.arrayContaining(["finals_add", "finals_link_session", "finals_pieces", "finals_piece_update", "finals_piece_trash", "finals_publish", "finals_calendar", "finals_prepare_review", "finals_schedule", "finals_reply_rule", "finals_social_report"]));
      for (const taken of ["finals_list", "finals_rename", "finals_merge", "finals_order", "finals_upload"]) expect(names).not.toContain(taken);
    }
    await t.end();
  });

  it("lists the pieces newest first with each version's id and name, the winner and the link that opens the piece", async () => {
    const out = (await tool(anaKey, "finals_pieces")).value;
    expect(out.pieces.map((p: { name: string }) => p.name)).toEqual(["Tiny Acrobatics trailer", "Old warm-up", "Rainy day roll", "Beach cartwheels", "Tiny tumbles"]);
    expect(out.note).toBeUndefined();
    expect(out.pieces.at(-1)).toEqual({
      id: TUMBLES,
      name: "Tiny tumbles",
      versions: [{ id: A, name: "V1A" }, { id: B, name: "V1B" }, { id: C, name: "V1C" }],
      link: `http://localhost/finals/${TUMBLES}`,
    });
    // a version nobody named has its id only; the ids are the piece's own, never the library's ids of the files
    expect(out.pieces[3].versions).toEqual([{ id: expect.stringMatching(/^pci_/) }]);
    expect(JSON.stringify(out)).not.toContain("fin-");

    const two = (await tool(anaKey, "finals_pieces", { limit: 2 })).value;
    expect(two.pieces.map((p: { id: string }) => p.id)).toEqual([KEPT, BIN]);
    expect(two.next_offset).toBe(2);
    expect((await tool(anaKey, "finals_pieces", { offset: 4 })).value.pieces[0].id).toBe(TUMBLES);
    expect((await tool(anaKey, "finals_pieces", { search: "v1C" })).value.pieces).toHaveLength(1);
  });

  it("gives one piece in full to the assistant: the winner, each version's post description and where it was posted; its step shows under the reply", async () => {
    await site(anaCookie, `/api/library/${LIB}/pieces/${TUMBLES}/items/${B}`, "PATCH", { winner: true, postDescription: "Three tumbles for a rainy day." });
    await site(anaCookie, `/api/library/${LIB}/pieces/${TUMBLES}/items/${B}/postings`, "POST", { platform: "instagram", url: "https://www.instagram.com/p/TINYTUMBLE1/" });
    const t = await turn("Tell me about Tiny tumbles");
    const out = (await tool(t.token, "finals_pieces", { piece: TUMBLES })).value;
    await t.end();
    expect(out).toEqual({
      id: TUMBLES,
      name: "Tiny tumbles",
      versions: [
        { id: A, name: "V1A" },
        { id: B, name: "V1B", winner: true, post_description: "Three tumbles for a rainy day.", posted: [{ platform: "instagram", url: "https://www.instagram.com/p/TINYTUMBLE1/", at: expect.stringMatching(/^20\d\d-\d\d-\d\d \d\d:\d\d$/) }] },
        { id: C, name: "V1C" },
      ],
      link: `http://localhost/finals/${TUMBLES}`,
    });
    const reply = await lastReply();
    expect(reply.steps).toEqual(["Looking through your Finals"]);
    expect(reply.work).toBeUndefined();
    expect(await tool(anaKey, "finals_pieces", { piece: "pce_nothere" })).toMatchObject({ error: true, text: "Not found, or not this account's." });
  });

  it("gives the id finals_link_session needs, and then says which Workshop session the piece is linked to", async () => {
    const session = (await tool(anaKey, "workshop_new_session", { title: "Rainy day tumbles" })).value;
    const id = (await tool(anaKey, "finals_pieces")).value.pieces.find((p: { name: string }) => p.name === "Rainy day roll").id;
    expect(id).toBe(RAINY);
    expect((await tool(anaKey, "finals_link_session", { session: session.id, piece: id })).value).toEqual({ linked: true });
    const listed = (await tool(anaKey, "finals_pieces")).value.pieces as Array<{ id: string; session?: string }>;
    expect(listed.filter((p) => p.session).map((p) => [p.id, p.session])).toEqual([[RAINY, session.id]]);
    // the post description written in that session (on its piece with words in it) comes with the piece in full
    const doc = (await site(anaCookie, `/api/workshop/sessions/${session.id}/docs`)).find((d: { kind: string }) => d.kind !== "notes");
    expect((await tool(anaKey, "workshop_edit_piece", { session: session.id, piece: doc.id, blocks: [{ text: "Roll through the puddle." }], caption: "Roll through the rain.", theirs: true })).error).toBe(false);
    expect((await tool(anaKey, "finals_pieces", { piece: RAINY })).value).toMatchObject({ id: RAINY, session: session.id, session_post_description: "Roll through the rain." });
    // a version with no post description of its own shows the one the session's writer wrote for it (kept in the session, by the version's id)
    const version = (await onPage(RAINY)).items[0]!.id;
    const file = path.join(process.env.DATA_DIR!, "workshop", "sessions", session.id, "docs", `${doc.id}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf-8")), captions: { [version]: { text: "Rain or shine, we roll.", label: "V2A", author: "ai", at: 1 } } }));
    expect((await tool(anaKey, "finals_pieces", { piece: RAINY })).value.versions).toEqual([{ id: version, name: "V2A", post_description: "Rain or shine, we roll." }]);
  });

  it("an account with nothing in Finals gets an empty list, and no Finals folder is made for it", async () => {
    expect((await tool(nicoKey, "finals_pieces")).value).toEqual({ pieces: [] });
    expect((await tool(nicoKey, "finals_piece_trash")).value).toEqual({ trash: [] });
    const lib = (await site(nicoCookie, "/api/library")).libraries[0].id;
    expect((await site(nicoCookie, `/api/library/${lib}/collections`)).collections).toEqual([]);
  });
});

describe("finals_piece_update", () => {
  it("as the assistant: renames the piece, sets the winner, puts the versions in an order and writes one version's name and post description; a card opens the piece", async () => {
    const t = await turn("Tidy up Tiny tumbles");
    const out = (await tool(t.token, "finals_piece_update", { piece: TUMBLES, name: "  Tiny tumbles, spring  ", winner: C, order: [C], version: A, version_name: "Wide", post_description: "The wide one." })).value;
    await t.end();
    expect(out).toEqual({
      id: TUMBLES,
      name: "Tiny tumbles, spring",
      versions: [{ id: C, name: "V1C", winner: true }, { id: A, name: "Wide" }, { id: B, name: "V1B" }],
      link: `http://localhost/finals/${TUMBLES}`,
      changed: ["renamed", "order changed", "version named", "post description saved", "winner set"],
    });
    // the page reads the same
    const piece = await onPage(TUMBLES);
    expect(piece.label).toBe("Tiny tumbles, spring");
    expect(piece.items.map((i) => [i.id, i.label, i.winner, i.postDescription])).toEqual([[C, "V1C", true, null], [A, "Wide", false, "The wide one."], [B, "V1B", false, "Three tumbles for a rainy day."]]);
    const reply = await lastReply();
    expect(reply.steps).toEqual(["Updating a Finals piece"]);
    expect(reply.work).toEqual([{ id: `finals:${TUMBLES}`, kind: "link", title: "Tiny tumbles, spring", href: `/finals/${TUMBLES}`, status: "done", detail: "Renamed, order changed, version named, post description saved, winner set" }]);
  });

  it("as an AI key: a whole order, the winner cleared, a version's name and post description removed; asking for what is there already changes nothing", async () => {
    const out = (await tool(anaKey, "finals_piece_update", { piece: TUMBLES, order: [A, B, C], winner: "none", version: A, version_name: "", post_description: "" })).value;
    expect(out.versions).toEqual([{ id: A }, { id: B, name: "V1B" }, { id: C, name: "V1C" }]);
    expect(out.changed).toEqual(["order changed", "version's name removed", "post description removed", "winner cleared"]);
    expect((await onPage(TUMBLES)).items.map((i) => [i.id, i.label, i.winner, i.postDescription])).toEqual([[A, null, false, null], [B, "V1B", false, "Three tumbles for a rainy day."], [C, "V1C", false, null]]);

    const same = (await tool(anaKey, "finals_piece_update", { piece: TUMBLES, name: "Tiny tumbles, spring", order: [A, B, C], winner: "none", version: A, version_name: "", post_description: " " })).value;
    expect(same).toMatchObject({ changed: [], note: "Nothing changed: the piece was like this already." });
  });

  it("rejects an oversized description before changing the piece", async () => {
    const before = await onPage(TUMBLES);
    const out = await tool(anaKey, "finals_piece_update", { piece: TUMBLES, version: C, name: "New", post_description: "tumble ".repeat(400) });
    expect(out.error).toBe(true);
    expect(await onPage(TUMBLES)).toEqual(before);
  });

  it("refuses in plain words, and changes nothing, when nothing is given or a version is not this piece's", async () => {
    const before = JSON.stringify(await onPage(TUMBLES));
    const other = (await onPage(BEACH)).items[0]!.id;
    for (const [args, words] of [
      [{ piece: TUMBLES }, "Nothing to change: give a name, a kind, a winner, an order, or a version with its version_name or post_description."],
      [{ piece: TUMBLES, version: A }, "Nothing to change: give a name, a kind, a winner, an order, or a version with its version_name or post_description."],
      [{ name: "No piece" }, "Give piece: the piece's id (finals_pieces lists them)."],
      [{ piece: TUMBLES, version_name: "Wide" }, "Give version: the id of the version whose name or post description this is."],
      [{ piece: TUMBLES, name: "  " }, "A piece needs a name."],
      [{ piece: TUMBLES, kind: "poster" }, 'kind must be one of reel, youtube, carousel, ad, other (or "auto").'],
      [{ piece: TUMBLES, order: A }, "order is a list of version ids."],
      [{ piece: TUMBLES, order: [B, B] }, "order names a version twice."],
      // a refusal comes before the first write: the name given with it is not saved either
      [{ piece: TUMBLES, name: "Half done", winner: other }, `This piece has no version ${other}: finals_pieces with piece lists its versions.`],
      [{ piece: TUMBLES, name: "Half done", order: [B, "fin-1-v1"] }, "This piece has no version fin-1-v1: finals_pieces with piece lists its versions."],
      [{ piece: "pce_nothere", name: "Gone" }, "Not found, or not this account's."],
    ] as Array<[Record<string, unknown>, string]>) {
      expect(await tool(anaKey, "finals_piece_update", args)).toMatchObject({ error: true, text: words });
    }
    expect(JSON.stringify(await onPage(TUMBLES))).toBe(before);
  });

  it("sets and clears a piece's kind and returns kind in finals_pieces", async () => {
    const set = (await tool(anaKey, "finals_piece_update", { piece: TUMBLES, kind: "carousel" })).value;
    expect(set.kind).toBe("carousel");
    expect(set.changed).toEqual(["type set to carousel"]);
    expect((await tool(anaKey, "finals_pieces", { piece: TUMBLES })).value.kind).toBe("carousel");
    expect((await onPage(TUMBLES)).kind).toBe("carousel");

    const cleared = (await tool(anaKey, "finals_piece_update", { piece: TUMBLES, kind: "auto" })).value;
    expect(cleared.kind).toBeUndefined();
    expect(cleared.changed).toEqual(["type set to automatic"]);
    expect((await onPage(TUMBLES)).kind).toBeNull();
  });
});

describe("finals_piece_trash", () => {
  it("in the dock the question waits on a card: nothing goes to the trash until Yes", async () => {
    const t = await turn("Bin the old warm-up");
    const asked = await tool(t.token, "finals_piece_trash", { piece: BIN });
    expect(asked).toMatchObject({ error: false });
    expect(asked.text).toContain('Asked the user: "Move the piece "Old warm-up" to the trash? Its versions stay in the Media Library. The piece is gone for good after 5 days." Nothing has been changed.');
    await t.end();
    expect(await inTrash()).toEqual([]);
    const reply = await lastReply();
    expect(reply.steps).toEqual(["Working in the Finals trash"]);
    const card = reply.confirms![0]!;
    expect([card.question, card.status]).toEqual(['Move the piece "Old warm-up" to the trash? Its versions stay in the Media Library. The piece is gone for good after 5 days.', "waiting"]);

    expect((await app.request(`/api/assistant/confirms/${card.id}`, { method: "POST", ...json({ yes: true }, { cookie: anaCookie }) })).status).toBe(200);
    expect(await inTrash()).toEqual(["Old warm-up"]);
    // the list leaves it out, the trash names it, and its video is still in the library
    expect((await tool(anaKey, "finals_pieces")).value.pieces.map((p: { id: string }) => p.id)).not.toContain(BIN);
    expect((await tool(anaKey, "finals_piece_trash")).value).toEqual({ trash: [{ id: BIN, name: "Old warm-up", versions: 1 }] });
    expect((await tool(anaKey, "finals_pieces", { piece: BIN })).value).toMatchObject({ id: BIN, trashed: true });
    expect((libraryDb().prepare("SELECT trashed_at FROM assets WHERE title = 'Old warm-up V1A'").get() as { trashed_at: number | null }).trashed_at).toBeNull();
  });

  it("brings a piece back, as the assistant, and says so when a piece is in the trash already or was never there", async () => {
    expect(await tool(anaKey, "finals_piece_trash", { piece: BIN })).toMatchObject({ error: true, text: '"Old warm-up" is in the trash already: restore: true brings it back.' });
    expect(await tool(anaKey, "finals_piece_trash", { piece: KEPT, restore: true })).toMatchObject({ error: true, text: '"Tiny Acrobatics trailer" isn\'t in the trash.' });
    const t = await turn("Bring the old warm-up back");
    expect((await tool(t.token, "finals_piece_trash", { piece: BIN, restore: true })).value).toEqual({ id: BIN, name: "Old warm-up", restored: true, link: `http://localhost/finals/${BIN}` });
    await t.end();
    expect(await inTrash()).toEqual([]);
    expect((await lastReply()).confirms).toBeUndefined();
  });
});

describe("another account", () => {
  it("cannot read, change, trash or restore someone else's piece: each is answered as not found, and the piece stays as it was", async () => {
    const before = JSON.stringify(await onPage(KEPT));
    const refused = { error: true, text: "Not found, or not this account's." };
    expect((await tool(nicoKey, "finals_pieces")).value).toEqual({ pieces: [] });
    expect(await tool(nicoKey, "finals_pieces", { piece: KEPT })).toMatchObject(refused);
    expect(await tool(nicoKey, "finals_piece_update", { piece: KEPT, name: "Mine now" })).toMatchObject(refused);
    // his own AI key is not asked first, so this would have gone straight through
    expect(await tool(nicoKey, "finals_piece_trash", { piece: KEPT })).toMatchObject(refused);
    expect(await tool(nicoKey, "finals_piece_trash", { piece: KEPT, restore: true })).toMatchObject(refused);
    expect(JSON.stringify(await onPage(KEPT))).toBe(before);
    expect(await inTrash()).toEqual([]);
    expect(await versions(KEPT)).toEqual(["V1A"]);
    // the page's own route says the same to him
    expect((await onPage(KEPT, nicoCookie)).error).toBe("Not found");
  });
});

describe("a piece the page shows as read only", () => {
  it("is read, and says so; changing it or moving it to the trash is refused in plain words", async () => {
    // a version a plug-in's source added and this account's routes may not change: the page locks such a piece
    libraryDb().prepare("INSERT INTO piece_items (id, piece_id, external_ref, label, position) VALUES ('pci_elsewhere', ?, 'ext_elsewhere', 'From elsewhere', 9)").run(KEPT);
    expect((await onPage(KEPT)).writable).toBe(false);
    expect((await tool(anaKey, "finals_pieces", { piece: KEPT })).value).toMatchObject({ id: KEPT, versions: [{ name: "V1A" }], read_only: true });
    const refused = { error: true, text: "This piece holds a version this account may not change, so the piece is read only here." };
    expect(await tool(anaKey, "finals_piece_update", { piece: KEPT, name: "Trailer, new" })).toMatchObject(refused);
    expect(await tool(anaKey, "finals_piece_trash", { piece: KEPT })).toMatchObject(refused);
    expect((await onPage(KEPT)).label).toBe("Tiny Acrobatics trailer");
    expect(await inTrash()).toEqual([]);
  });
});

describe("finals_add", () => {
  function validMp4(ms = 4000): Buffer {
    const box = (kind: string, body = Buffer.alloc(8)) => Buffer.concat([Buffer.from([0, 0, 0, body.length + 8]), Buffer.from(kind, "latin1"), body]);
    const header = Buffer.alloc(20);
    header.writeUInt32BE(1000, 12);
    header.writeUInt32BE(ms, 16);
    return Buffer.concat([box("ftyp"), box("moov", box("mvhd", header)), box("mdat", Buffer.alloc(40, 7))]);
  }

  it("sends a mixed PNG + MP4 Designer carousel section to Finals as the assistant, auto-links Workshop, and attaches a clickable work card", async () => {
    const session = (await tool(anaKey, "workshop_new_session", { title: "Tiny Acrobatics Jumps" })).value;
    const doc = (await site(anaCookie, `/api/workshop/sessions/${session.id}/docs`)).find((d: { kind: string }) => d.kind !== "notes");
    expect((await tool(anaKey, "workshop_edit_piece", { session: session.id, piece: doc.id, blocks: [{ text: "Slide 1 hook" }, { text: "Slide 2 clip" }], theirs: true })).error).toBe(false);
    const created = (await site(anaCookie, "/api/designs", "POST", {
      name: "Tiny Acrobatics Jumps",
      kind: "carousel",
      format: "portrait",
      session: session.id,
      doc: doc.id,
    })) as Design;

    const bytes = await designerArchive({
      pages: [1],
      nodes: {
        1: { id: 1, type: "page", children: [10, 20] },
        10: { id: 10, type: "section", name: "Style 11 — Jumps", children: [11, 12], transform: [1, 0, 0, 1, 0, 0] },
        11: { id: 11, type: "frame", name: "Slide 1", transform: [1, 0, 0, 1, 0, 0] },
        12: { id: 12, type: "frame", name: "Slide 2", transform: [1, 0, 0, 1, 1200, 0] },
        20: { id: 20, type: "section", name: "Style 1 — Draft", children: [21], transform: [1, 0, 0, 1, 0, 1600] },
        21: { id: 21, type: "frame", name: "Draft Cover", transform: [1, 0, 0, 1, 0, 0] },
      },
    });
    const saved = (await (await app.request(`/api/designs/${created.id}/native?since=0&source=${created.updatedAt}`, {
      method: "PUT",
      headers: { cookie: anaCookie, "content-type": "application/octet-stream" },
      body: new Uint8Array(bytes),
    })).json()) as Design;
    const rev = saved.native!.revision!;
    const put = (url: string, data: Buffer) =>
      app.request(url, { method: "PUT", headers: { cookie: anaCookie, "content-type": "application/octet-stream" }, body: new Uint8Array(data) });
    expect((await put(`/api/designs/${created.id}/native/frames/0?revision=${rev}`, slidePng(1080, 1350))).status).toBe(200);
    expect((await put(`/api/designs/${created.id}/native/frames/1?revision=${rev}&ms=4000`, slidePng(1080, 1350))).status).toBe(200);
    expect((await put(`/api/designs/${created.id}/native/frames/1/video?revision=${rev}`, validMp4(4000))).status).toBe(200);

    const t = await turn("Put Style 11 in our Finals");
    const res = await tool(t.token, "finals_add", { design: created.id, section: "Style 11 — Jumps", name: "Jumps Carousel" });
    await t.end();
    expect(res.error).toBe(false);
    expect(res.value).toMatchObject({
      name: "Jumps Carousel",
      kind: "carousel",
      slides: 2,
      linked: true,
      link: `http://localhost/finals/${res.value.id}`,
    });
    // Returned item IDs are Finals piece item IDs (pci_*), never library versionIds, so finals_piece_update accepts them directly
    expect(res.value.items.every((i: { id?: string; versionId?: string }) => i.id?.startsWith("pci_") && !("versionId" in i))).toBe(true);
    const pick = await tool(anaKey, "finals_piece_update", { piece: res.value.id, winner: res.value.items[0].id });
    expect(pick.error).toBe(false);

    const piece = await onPage(res.value.id);
    expect(piece.kind).toBe("carousel");
    expect(piece.items.map((i) => i.label)).toEqual(["Slide 1", "Slide 2"]);
    expect((await tool(anaKey, "finals_pieces", { piece: res.value.id })).value).toMatchObject({
      id: res.value.id,
      kind: "carousel",
      session: session.id,
    });

    const reply = await lastReply();
    expect(reply.steps).toEqual(["Sending to Finals"]);
    expect(reply.work).toEqual([
      {
        id: `finals:${res.value.id}`,
        kind: "link",
        title: "Jumps Carousel",
        href: `/finals/${res.value.id}`,
        status: "done",
        detail: "Sent to Finals (2 slides)",
      },
    ]);
  });

  it("creates a multi-item Finals piece directly from library versions", async () => {
    const d = libraryDb();
    for (const n of [1, 2]) {
      const id = `car-img-${n}`;
      d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, filed_roll) VALUES (?, ?, 'image', ?, ?, 'ana', ?, 'none')").run(id, LIB, `Slide ${n}`, `${id}-v1`, 500 + n);
      d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, ?, 'image/png', 'ready', 'ana', ?)").run(`${id}-v1`, id, `h-${id}`, 500 + n);
      indexAsset(d, id);
    }

    const res = await tool(anaKey, "finals_add", {
      name: "Warmup Guide",
      kind: "carousel",
      versions: ["car-img-1-v1", "car-img-2-v1"],
    });
    expect(res.error).toBe(false);
    expect(res.value).toMatchObject({
      name: "Warmup Guide",
      kind: "carousel",
      added: 2,
      link: `http://localhost/finals/${res.value.id}`,
    });
    const piece = await onPage(res.value.id);
    expect(piece.kind).toBe("carousel");
    expect(piece.items).toHaveLength(2);
    expect((await tool(anaKey, "finals_pieces", { piece: res.value.id })).value).toMatchObject({
      id: res.value.id,
      name: "Warmup Guide",
      kind: "carousel",
    });
  });

  it("finds versions in a second workspace library and leaves no orphan piece when a version is missing or cross-library", async () => {
    const d = libraryDb();
    const lib2 = "lib_ana_second";
    d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES (?, 'ana', 'Second', 'local', 1000)").run(lib2);
    expect(lib2).not.toBe(LIB);

    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, filed_roll) VALUES ('lib2-img', ?, 'image', 'Lib2 Slide', 'lib2-img-v1', 'ana', 600, 'none')").run(lib2);
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, state, created_by, created_at) VALUES ('lib2-img-v1', 'lib2-img', 1, 'k', 1, 'h-lib2', 'image/png', 'ready', 'ana', 600)").run();
    indexAsset(d, "lib2-img");

    // Version in second library resolves cleanly to lib2
    const ok = await tool(anaKey, "finals_add", { name: "Second Lib Card", versions: ["lib2-img-v1"] });
    expect(ok.error).toBe(false);
    expect(ok.value).toMatchObject({ name: "Second Lib Card", added: 1 });
    const createdRow = d.prepare("SELECT library_id FROM pieces WHERE id = ?").get(ok.value.id) as { library_id: string };
    expect(createdRow.library_id).toBe(lib2);

    // Missing or cross-library version fails BEFORE creating any piece (zero orphans)
    const countBefore = (d.prepare("SELECT COUNT(*) AS n FROM pieces").get() as { n: number }).n;
    expect(await tool(anaKey, "finals_add", { name: "Should Not Exist", versions: ["ver_nonexistent"] })).toMatchObject({ error: true });
    expect(await tool(anaKey, "finals_add", { name: "Cross Lib", versions: ["lib2-img-v1", "car-img-1-v1"] })).toMatchObject({ error: true });
    const countAfter = (d.prepare("SELECT COUNT(*) AS n FROM pieces").get() as { n: number }).n;
    expect(countAfter).toBe(countBefore);
  });

  it("refuses invalid arguments clearly", async () => {
    expect(await tool(anaKey, "finals_add", {})).toMatchObject({
      error: true,
      text: "Give design (a Designer design id) or versions (Media Library version_ids) to send to Finals.",
    });
    expect(await tool(anaKey, "finals_add", { design: "d1", versions: ["v1"] })).toMatchObject({
      error: true,
      text: "Give either design or versions, not both.",
    });
  });
});

describe("finals_publish approval", () => {
  it("stops a pending approval if the video is replaced in the same Finals item", async () => {
    const pid = await final("In place", "V1A");
    const original = (await onPage(pid)).items[0]!;
    const replacement = (await onPage(KEPT)).items[0]!;
    saveAccounts("ana", [{ platform: "instagram", platformId: "replaced", handle: "rolls", via: "login", token: "page" }]);
    const ambiguous = await tool(anaKey, "finals_publish", { piece: TUMBLES, accounts: ["@rolls"] });
    expect(ambiguous.text).toContain("Which cut");
    const t = await turn("Publish this Reel");
    await tool(t.token, "finals_publish", { piece: pid, accounts: ["@rolls"] });
    await t.end();
    const card = (await lastReply()).confirms![0]!;
    await site(anaCookie, `/api/library/${LIB}/pieces/${pid}/items/${original.id}`, "PATCH", { versionId: replacement.versionId });
    await site(anaCookie, `/api/assistant/confirms/${card.id}`, "POST", { yes: true });
    expect((await lastReply()).confirms![0]).toMatchObject({ status: "failed", result: expect.stringContaining("video changed") });
    expect((await tool(anaKey, "finals_publish", { piece: pid })).value.published).toEqual([]);
  });

  it("uses the caption, version and account shown on the card even if the winner and handle change", async () => {
    const pid = await final("Slow roll", "V1A");
    await final("Slow roll", "V1B");
    const [a, b] = (await onPage(pid)).items;
    const caption = "A long description\n" + "Step by step. ".repeat(30) + "The end.";
    const edit = (id: string, body: unknown) => site(anaCookie, `/api/library/${LIB}/pieces/${pid}/items/${id}`, "PATCH", body);
    await edit(a!.id, { winner: true, postDescription: caption });
    saveAccounts("ana", [{ platform: "instagram", platformId: "ig1", handle: "tinyacrobatics", via: "login", token: "page" }]);
    const file = path.join(process.env.DATA_DIR!, "source.mp4");
    writeFileSync(file, "video");
    await blobs.put("k", file);
    const sent: { url: string; body: unknown }[] = [];
    vi.stubEnv("PUBLIC_ORIGIN", "https://studio.example.com");
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ error: { message: "test complete" } }, { status: 400 });
    });
    try {
      const t = await turn("Publish the winner as an automatic trial");
      const asked = await tool(t.token, "finals_publish", { piece: pid, accounts: ["@tinyacrobatics"], trial: "auto" });
      expect(asked.text).toContain("Asked the user");
      await t.end();
      const card = (await lastReply()).confirms![0]!;
      expect(card.question).toContain("automatic sharing");
      expect(card.question).toContain(caption);
      expect(card.doneLabel).toContain("Check Finals");
      expect(sent).toEqual([]);
      await edit(b!.id, { winner: true });
      await edit(a!.id, { postDescription: "A different caption" });
      patchAccount("ana", "instagram:ig1", { handle: "renamed" });
      saveAccounts("ana", [{ platform: "instagram", platformId: "ig2", handle: "tinyacrobatics", via: "login", token: "other" }]);
      await site(anaCookie, `/api/assistant/confirms/${card.id}`, "POST", { yes: true });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toMatchObject({ url: expect.stringMatching(/\/ig1\/media$/), body: { caption, trial_params: { graduation_strategy: "SS_PERFORMANCE" } } });
      expect((await tool(anaKey, "finals_publish", { piece: pid })).value.published).toMatchObject([{ version: a!.id, state: "failed" }]);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});

it("schedules and cancels through chat and asks before enabling automatic replies", async () => {
  const pid = await final("Garden rolls", "First hook");
  const file = path.join(process.env.DATA_DIR!, "garden.mp4");
  writeFileSync(file, "video");
  await blobs.put("k", file);
  vi.stubEnv("PUBLIC_ORIGIN", "https://studio.example.com");
  saveAccounts("ana", [{ platform: "instagram", platformId: "garden", handle: "garden", via: "login", token: "page" }]);
  const calendar = async () => (await tool(anaKey, "finals_calendar")).value;
  const video = (await calendar()).videos.find((v: { pieceId: string }) => v.pieceId === pid);
  expect((await tool(anaKey, "finals_calendar", {piece: pid})).value.videos).toEqual([video]);
  expect((await tool(anaKey, "finals_calendar", {limit: 1})).value).toMatchObject({next_offset: 1});
  const account = "instagram:garden";
  libraryDb().prepare("INSERT INTO social_posting_times VALUES(?,?,?,?,?,?)")
    .run("ana","",account,"UTC",JSON.stringify([{weekday:1,time:"14:15"}]),"first");
  const open = await tool(anaKey,"finals_calendar",{openings_for:account,starting:"2090-01-01T00:00:00Z"});
  expect(open.value.openings).toEqual(["2090-01-02T14:15:00.000Z","2090-01-09T14:15:00.000Z"]);
  const { itemId, versionId } = video;
  const at = new Date(Date.now() + 600000).toISOString();
  const plans = [{ itemId, versionId, account, at, trial: "manual", caption: "Roll!" }];
  expect((await tool(anaKey, "finals_schedule", { plans: [{ ...plans[0], at: "2032-02-31T09:00:00Z" }] })).error).toBe(true);
  const scheduled = await tool(anaKey, "finals_schedule", { plans });
  vi.unstubAllEnvs();
  expect(scheduled.error).toBe(false);
  const id = scheduled.value.ids[0];
  const post = (await calendar()).posts.find((p: { id: string }) => p.id === id);
  expect(post).toMatchObject({ itemId, account, at, state: "scheduled" });
  expect((await tool(anaKey, "finals_schedule", { cancel: true, id, revision: post.revision })).error).toBe(false);
  const t = await turn("Set up replies");
  await tool(t.token, "finals_reply_rule", { account, keywords: "guide", message: "Here it is", enabled: true });
  await t.end();
  expect((await lastReply()).confirms).toHaveLength(1);
  expect((await calendar()).rules).toEqual([]);
});

describe("finals_prepare_review", () => {
  const cut = async (name: string) => {
    const pieceId = await final(name, "Wide");
    const { id: itemId, versionId } = (await onPage(pieceId)).items[0]!;
    return { pieceId, itemId, versionId };
  };

  it("keeps private proposals in order, opens them from the chat card and never posts", async () => {
    const first = await cut("Slow practice");
    const second = await cut("Warm up");
    const account = "instagram:practice";
    saveAccounts("ana", [
      { platform: "instagram", platformId: "practice", handle: "tinyacrobatics", via: "login", token: "page" },
      { platform: "facebook", platformId: "club", handle: "tinyclub", via: "login", token: "page" },
    ]);
    const at = new Date(Date.now() + 600000);
    const proposal = { account, trial: "manual", caption: "Balance", at: at.toISOString() };
    const immediate = { account: "facebook:club", caption: "Try it!" };
    const t = await turn("Get a few videos ready for me to review");
    const prepared = await tool(t.token, "finals_prepare_review", {
      videos: [{ ...second, note: "Check the opening", destinations: [proposal, immediate], ready: true }, first],
    });
    await t.end();
    expect(prepared.error).toBe(false);
    const { href, link, appLink, count } = prepared.value;
    expect(count).toBe(2);
    expect(href).toMatch(/^\/finals\?review=/);
    expect(link).toBe("http://localhost" + href);
    expect(new URL(appLink).searchParams.get("link")).toBe(link);
    expect(link).not.toContain("Balance");
    expect((await lastReply()).work).toMatchObject([{ kind: "link", title: "Review in Finals", href }]);
    const url = new URL(link);
    const route = "/api/library/social/review/" + url.searchParams.get("review");
    const read = (authorization = anaKey) => app.request(route, { headers: { authorization } });
    expect(await (await read()).json()).toEqual({
      videos: [{ ...second, note: "Check the opening", destinations: [{ ...proposal, at: at.getTime() }, immediate] }, first],
    });
    expect((await read(nicoKey)).status).toBe(404);
    expect((await tool(anaKey, "finals_calendar", { piece: second.pieceId })).value.posts).toEqual([]);
    expect((await onPage(second.pieceId)).items[0]?.postDescription).toBeNull();

    // File replacement in the same item must not silently change a proposed cut.
    const replace = (v: typeof first, replacement: typeof first) =>
      site(anaCookie, `/api/library/${LIB}/pieces/${v.pieceId}/items/${v.itemId}`, "PATCH", { versionId: replacement.versionId });
    await replace(second, first);
    expect(await (await read()).json()).toEqual({ videos: [first], unavailable: 1 });
    await replace(first, second);
    expect((await read()).status).toBe(409);
  });

  it("round-trips a 30-video batch in review order without truncating it to one page", async () => {
    const videos = [];
    for (let i = 0; i < 30; i++) videos.push(await cut("Practice " + i));
    const prepared = await tool(anaKey, "finals_prepare_review", { videos });
    expect(prepared.value.count).toBe(videos.length);
    const id = new URL(prepared.value.link).searchParams.get("review");
    expect(await site(anaCookie, "/api/library/social/review/" + id)).toEqual({ videos });
  });

  it("rejects stale, ambiguous and invalid choices before creating any draft", async () => {
    const video = await cut("Practice cut");
    saveAccounts("ana", [{ platform: "facebook", platformId: "fb", handle: "tinyclub", via: "login", token: "page" }]);
    const account = "facebook:fb";
    const count = () => libraryDb().prepare("SELECT count(*) n FROM finals_reviews").get()!.n;
    const before = count();
    for (const videos of [
      [], [null], [video, video], [{ ...video, versionId: "old" }], [{ ...video, pieceId: "other" }],
      [{ ...video, destinations: [{ account: "disconnected" }] }],
      [{ ...video, destinations: [{ account }, { account }] }],
      [{ ...video, destinations: [{ account, trial: "auto" }] }],
      [{ ...video, destinations: [{ account, at: "2030-01-01T10:00" }] }],
      [{ ...video, destinations: [{ account, at: "2032-02-31T09:00:00+03:00" }] }],
      [{ ...video, destinations: [{ account, at: "2031-02-29T23:45:00-06:00" }] }],
      [{ ...video, destinations: [{ account, at: "2020-01-01T10:00Z" }] }],
      [{ ...video, destinations: [{ account, caption: "x".repeat(2201) }] }],
    ]) expect((await tool(anaKey, "finals_prepare_review", { videos })).error).toBe(true);
    expect((await tool(nicoKey, "finals_prepare_review", { videos: [video] })).error).toBe(true);
    setRead(ana, ["media"]);
    try {
      expect((await tool(anaKey, "finals_prepare_review", { videos: [video] })).error).toBe(true);
    } finally {
      setRead(ana, []);
    }
    expect(count()).toBe(before);
  });

  it("links to the originating workspace and only reads the draft there", async () => {
    const projects = path.join(process.env.DATA_DIR!, "workshop", "projects");
    mkdirSync(projects, { recursive: true });
    for (const [id, createdAt] of [["north", 1], ["south", 2]] as const) {
      writeFileSync(path.join(projects, id + ".json"), JSON.stringify({ id, name: id, owner: "ana", createdAt, updatedAt: createdAt }));
    }
    const video = await cut("Northern lights");
    const response = await app.request("/api/mcp", {
      method: "POST",
      ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "finals_prepare_review", arguments: { videos: [video] } } },
        { authorization: anaKey, "x-ct-workspace": "north" }),
    });
    const result = await response.json() as { result: { content: { text: string }[] } };
    const url = new URL(JSON.parse(result.result.content[0]!.text).link);
    expect(url.searchParams.get("ws")).toBe("north");
    const route = "/api/library/social/review/" + url.searchParams.get("review");
    const read = (workspace: string) => app.request(route, { headers: { authorization: anaKey, "x-ct-workspace": workspace } });
    expect((await read("north")).status).toBe(200);
    expect((await read("south")).status).toBe(404);
    expect((await read("gone")).status).toBe(404);
  });
});

it("sends post rows and empty trials as readable report data through MCP", async () => {
  saveAccounts("ana", [{ platform: "instagram", platformId: "report", handle: "tinyacrobatics", via: "login", token: "page" }]);
  vi.stubGlobal("fetch", async () => Response.json({ data: [{ id: "one", caption: "First roll" }] }));
  try {
    const read = async (report: string) => (await tool(anaKey, "finals_social_report", { account: "instagram:report", report })).value;
    expect(await read("posts")).toEqual({ posts: [{ id: "one", title: "First roll" }] });
    expect(await read("trials")).toEqual({ trials: [] });
  } finally {
    vi.unstubAllGlobals();
  }
});
