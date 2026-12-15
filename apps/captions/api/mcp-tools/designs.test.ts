import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { Design } from "../../contracts/design";

const dataDir = mkdtempSync(path.join(tmpdir(), "design-tools-"));
process.env.DATA_DIR = dataDir;
process.env.APP_SECRET = "design-tools-secret";

const { createUser, newApiKey } = await import("../users");
const app = (await import("../boot")).default;
const { mintJobToken } = await import("../auth");
const { ffmpegCommand } = await import("../ffmpeg-runtime");
const { blobs, libraryDb } = await import("../library/db");
const { setOff } = await import("../users");

const ana = createUser("ana", "password1");
const nico = createUser("nico", "password1");
const anaKey = `Bearer ${newApiKey(ana, "full")}`;
const nicoKey = `Bearer ${newApiKey(nico, "full")}`;

type Layer = { id: string; type: string; text?: string; size?: number; fill?: string };
type Frame = { id: string; n: number; name?: string; w: number; h: number; words?: string; background: string; layers: Layer[] };
/** What design_make and design_update answer. */
type Made = { saved_at?: number; id: string; name: string; link: string; frames: number; existed?: true; notes?: string[]; no_pictures?: string; picture_added?: string; changed?: Array<{ frame: string; n: number; new?: true; layers: string[] }> };
/** What design_get answers for one design. */
type Read = { id: string; link: string; how: string; fonts: string[]; no_pictures?: string; frames: Frame[]; pictures: Array<{ id: string; what: string }> };

/** One tool call through POST /api/mcp: as an AI key from outside the app makes it, or with any other authorization. */
const tool = async <T = Made>(authorization: string, name: string, args: Record<string, unknown> = {}) => {
  const r = (await (await app.request("/api/mcp", { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()) as {
    result: { content: Array<{ type: string; text: string; data?: string }>; isError?: boolean };
  };
  const text = r.result.content[0]!.text;
  return { images: r.result.content.flatMap((part) => part.data ? [part.data] : []), error: !!r.result.isError, text, out: (text.startsWith("{") ? JSON.parse(text) : {}) as T };
};

const SESSION = "eeeeeeee-0000-4000-8000-0000000000b1";
const DOC = "eeeeeeee-0000-4000-8000-0000000000b2";
const slides = ["Roll the mat out\n\nOn a soft floor, with you next to it.", "Try it today"];
const dir = path.join(dataDir, "workshop", "sessions", SESSION);
mkdirSync(path.join(dir, "docs"), { recursive: true });
writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id: SESSION, owner: "ana", title: "Floor time", query: "", sources: [], drafts: [], createdAt: 1, updatedAt: 1 }));
function writePiece(id: string, words: string[], sessionId = SESSION) {
  const blocks = words.map((text, k) => ({ id: "b" + (k + 1), text, author: "user", at: 1 }));
  writeFileSync(path.join(dataDir, "workshop", "sessions", sessionId, "docs", id + ".json"), JSON.stringify({
    id, sessionId, kind: "carousel", title: "Tiny Acrobatics floor time", frameworkIds: [],
    versions: [], nextBlock: blocks.length + 1, nextVersion: 1, createdAt: 1, updatedAt: 1, blocks,
  }));
  return blocks;
}
writePiece(DOC, slides);

// a video of ana's in the library, for a cover
beforeAll(async () => {
  const video = path.join(dataDir, "Tiny Acrobatics take.mp4");
  execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=2:size=360x640:rate=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
  libraryDb().exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'ana', 'A', 'local', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_t', 'lib_a', 'video', 'Tiny Acrobatics take', 'ana', 0);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('ver_t', 'ast_t', 1, 'libraries/lib_a/v/ver_t/source', 1, 'sha-t', 'ready', 'ana', 0);
  `);
  await blobs.put("libraries/lib_a/v/ver_t/source", video);
}, 60_000);

const text = { type: "text", font: "Bebas Neue", size: 150, color: "#111111", align: "left", x: 90, y: 500, w: 900, h: 400 };

describe("the Designer's tools", () => {
  it("previews oversized saves without losing the full edit or the next page", async () => {
    const { id } = (await tool(anaKey, "design_make", { format: "square" })).out;
    const folder = path.join(dataDir, "designs", "ana", id, "edits");
    mkdirSync(folder, { recursive: true });
    const changes = [{ id: 1, type: "shape", after: { svg: "x".repeat(19_500) } }];
    writeFileSync(path.join(folder, "1.json"), "[]");
    writeFileSync(path.join(folder, "2.json"), JSON.stringify(changes));
    type Page = { manual_edits: { saves: { at: number; preview?: string; changes: unknown[] }[]; more_before?: number } };
    const { manual_edits: recent } = (await tool<Page>(anaKey, "design_get", { id, outline: true })).out;
    expect(JSON.stringify(recent).length).toBeLessThanOrEqual(12_000);
    expect(recent.saves[0]?.preview).toContain("svg");
    expect(recent.more_before).toBe(2);
    const earlier = await tool<Page>(anaKey, "design_get", { id, edits_before: recent.more_before, outline: true });
    expect(earlier.out.manual_edits.saves.map(s => s.at)).toEqual([1]);
    const full = await tool<Page>(anaKey, "design_get", { id, edits_at: 2 });
    expect(full.out).toEqual({ manual_edits: { saves: [{ at: 2, changes }] } });
    expect((await tool(nicoKey, "design_get", { id, edits_at: 2 })).error).toBe(true);
    const save = { at: 3, changes: [{ id: 1, type: "text", after: { text: "" } }] };
    const room = 12_000 - JSON.stringify({ saves: [save], more_before: save.at }).length;
    for (const length of [room - 1, room, room + 1, 40_000]) {
      save.changes[0]!.after.text = "a".repeat(length);
      writeFileSync(path.join(folder, "3.json"), JSON.stringify(save.changes));
      const page = (await tool<Page>(anaKey, "design_get", { id, outline: true })).out.manual_edits;
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(12_000);
      expect(!!page.saves[0]!.preview).toBe(length > room);
    }
  });

  it("an AI starts a piece's design, reads how to design it, designs a frame, changes one layer, and finds the design again", async () => {
    const made = await tool(anaKey, "design_make", { session: SESSION, doc: DOC });
    expect(made.error).toBe(false);
    expect(made.out).toMatchObject({ name: "Tiny Acrobatics floor time", frames: 2 });
    expect(made.out.link).toMatch(new RegExp(`/design/${made.out.id}$`));
    expect(made.out).not.toHaveProperty("existed");
    expect(made.out.saved_at).toBeGreaterThan(0);
    expect(made.out).toMatchObject({ slides: slides.map((words) => ({ words })) });

    const read = (await tool<Read>(anaKey, "design_get", { id: made.out.id })).out;
    expect(read.frames.map((f) => [f.id, f.n, f.w, f.h, f.words])).toEqual([["p1", 1, 1080, 1350, slides[0]], ["p2", 2, 1080, 1350, slides[1]]]);
    expect(read.how).toContain('{"type":"drawing"');
    expect(read.how).toContain('"changes"');
    // an outline: ids, kinds, names and words, nothing of how they look, no pictures and no how
    const outline = (await tool<{ frames: Array<{ id: string; layers: object[] }>; how?: string; more: string }>(anaKey, "design_get", { id: made.out.id, outline: true })).out;
    expect(outline.frames.map((f) => f.id)).toEqual(["p1", "p2"]);
    for (const l of outline.frames.flatMap((f) => f.layers)) expect(Object.keys(l).every((k) => ["id", "type", "name", "group", "text", "hidden"].includes(k))).toBe(true);
    expect(outline.frames[0]!.layers[0]).toMatchObject({ id: "l1", type: "text" });
    expect(outline).not.toHaveProperty("how");
    expect(outline).not.toHaveProperty("_images");
    expect((await tool<{ frames: Array<{ id: string }> }>(anaKey, "design_get", { id: made.out.id, outline: true, frames: ["p2"] })).out.frames.map((f) => f.id)).toEqual(["p2"]);
    expect(read.fonts).toContain("Bebas Neue");
    expect(read.link).toBe(made.out.link);
    // a test has no browser to draw the frames with: the answer says so, in place of the pictures
    expect(read.no_pictures).toContain("No pictures");
    expect(read).not.toHaveProperty("_images");

    const wrote = await tool(anaKey, "design_update", {
      id: made.out.id,
      frames: [{ id: "p2", background: "#ffd400", layers: [{ type: "drawing", id: "dot", svg: '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#111111"/></svg>', x: 760, y: 90, w: 230, h: 230 }, { ...text, id: "title", text: "Try it today" }, { ...text, y: 1000, text: "Link in bio" }] }],
    });
    expect(wrote.error).toBe(false);
    expect(wrote.out).toMatchObject({ id: made.out.id, frames: 2, changed: [{ frame: "p2", n: 2, layers: ["dot", "title"] }], notes: ["frames[0].layers[2], frame p2 (Frame 2): “Link in bio” is not in its own words: left out"] });

    const patched = await tool(anaKey, "design_update", { id: made.out.id, changes: [{ frame: "p2", layer: "title", set: { size: 220 } }, { frame: "p2", layer: "dot", remove: true }] });
    expect(patched.out.changed).toEqual([{ frame: "p2", n: 2, layers: ["title"] }]);
    const after = (await tool<Read>(anaKey, "design_get", { id: made.out.id })).out;
    expect(after.frames[1]).toMatchObject({ background: "#ffd400", layers: [{ id: "title", type: "text", text: "Try it today", size: 220 }] });

    // the piece has its design: asking again hands that one back; and the list has it
    expect((await tool(anaKey, "design_make", { session: SESSION, doc: DOC })).out).toMatchObject({ id: made.out.id, existed: true, frames: 2 });
    const list = (await tool<{ designs: Array<{ id: string; name: string; frames: number; from?: string; link: string }> }>(anaKey, "design_get")).out.designs;
    // with the piece it was made from, by its title
    expect(list).toContainEqual(expect.objectContaining({ id: made.out.id, name: "Tiny Acrobatics floor time", frames: 2, from: "a Workshop piece: Tiny Acrobatics floor time" }));
  });

  it("blank frames to design from nothing, a second frame of another size beside them, and a cover from a library video's frame", async () => {
    const made = await tool(anaKey, "design_make", { format: "square", name: "Launch post" });
    expect(made.out).toMatchObject({ name: "Launch post", frames: 1 });
    const circle = { type: "shape", shape: "ellipse", fill: "#ff5500", x: 240, y: 240, w: 600, h: 600 };
    const wrote = await tool(anaKey, "design_update", { id: made.out.id, frames: [{ id: "p1", background: "#111111", layers: [circle] }, { name: "Thumbnail", w: 1280, h: 720, layers: [circle, { ...text, text: "New words" }] }] });
    // a frame given whole names all its layers; the new one is said to be new, with its id
    expect(wrote.out).toMatchObject({ frames: 2, changed: [{ frame: "p1", n: 1, layers: ["l1"] }, { n: 2, new: true, layers: ["l1", "l2"] }] });
    expect(wrote.out.changed![0]).not.toHaveProperty("new");
    expect(wrote.out).not.toHaveProperty("notes");
    // a moment of a library video into this design: its id comes back, for an image layer. Laid under the other
    // layers, those keep their ids, and the answer names only the layers this call wrote
    const thumb = wrote.out.changed![1]!.frame;
    const picture = (await tool(anaKey, "design_update", { id: made.out.id, picture: { version: "ver_t", t: 1 } })).out.picture_added!;
    expect(picture).toMatch(/^[0-9a-f]{8}\.jpg$/);
    const placed = await tool(anaKey, "design_update", { id: made.out.id, changes: [{ frame: thumb, add: { type: "image", picture, fit: "cover", x: 0, y: 0, w: 1280, h: 720 }, at: "back" }, { frame: thumb, layer: "l2", set: { color: "#ffee00" } }] });
    expect(placed.out.changed).toEqual([{ frame: thumb, n: 2, layers: ["l3", "l2"] }]);
    expect(placed.out).not.toHaveProperty("notes");
    expect((await tool<Read>(anaKey, "design_get", { id: made.out.id })).out.frames[1]!.layers).toMatchObject([{ id: "l3", type: "image", picture }, { id: "l1", type: "shape" }, { id: "l2", type: "text", color: "#ffee00" }]);
    expect((await tool(anaKey, "design_update", { id: made.out.id, picture: { version: "ver_nope", t: 1 } })).error).toBe(true);
    expect((await tool<Read>(anaKey, "design_get", { id: made.out.id })).out.frames.map((f) => [f.name, f.w, f.h, f.layers.length])).toEqual([[undefined, 1080, 1080, 1], ["Thumbnail", 1280, 720, 3]]);

    const cover = await tool(anaKey, "design_make", { version: "ver_t", t: 1, title: "Floor time", format: "thumbnail" });
    expect(cover.out).toMatchObject({ name: "Floor time", frames: 1 });
    const read = (await tool<Read>(anaKey, "design_get", { id: cover.out.id })).out;
    expect(read.pictures).toMatchObject([{ what: "the video's own frame" }]);
    expect(read.frames[0]).not.toHaveProperty("words");
    expect(read.frames[0]!.layers.map((l) => l.type)).toEqual(["image", "text"]);
    expect((await tool(nicoKey, "design_make", { version: "ver_t", t: 1 })).error).toBe(true);
  });

  it("a late picture names one request that the assistant can check without waiting on a drawing", async () => {
    const { writeServerWork, readServerWork } = await import("../work/server-work");
    const { taskTick } = await import("../work/tasks");
    const before = readServerWork();
    writeServerWork({ on: false });
    try {
      const { id } = (await tool(anaKey, "design_make", { format: "thumbnail", pages: 2 })).out;
      const picture = { version: "ver_t", t: 0.248 };
      const pending = await tool<{ picture_pending: string; wait: string }>(anaKey, "design_update", { id, picture });
      expect(pending.out.wait).toMatch(/computer/i);
      const args = { id, picture_request: pending.out.picture_pending };
      expect((await tool(anaKey, "design_get", args)).out).toMatchObject({ picture_pending: args.picture_request });
      expect((await tool(nicoKey, "design_get", args)).error).toBe(true);
      writeServerWork({ on: true });
      await taskTick();
      const answer = (await tool(anaKey, "design_get", args)).out;
      expect(answer.picture_added).toMatch(/\.jpg$/);
      expect((await tool(anaKey, "design_update", { id, picture })).out.picture_added).toBe(answer.picture_added);
      expect((await tool<Read>(anaKey, "design_get", { id })).out.pictures).toHaveLength(1);
    } finally {
      writeServerWork(before ?? { on: false });
    }
  });

  it("a picture file the AI made on its own computer goes into the design by a link, as the account, and only a picture", async () => {
    const made = await tool(anaKey, "design_make", { format: "thumbnail", name: "Tiny Acrobatics thumbnail" });
    const asked = await tool<{ run: string; then: string }>(anaKey, "design_update", { id: made.out.id, picture: { path: "/Users/ana/Final exports/crop.png", generated: true } });
    expect(asked.error).toBe(false);
    expect(asked.out.run).toContain("--data-binary @'/Users/ana/Final exports/crop.png'");
    const link = /'https?:\/\/[^/]+(\/api\/upload\/picture\/ctp_[^']+)'$/.exec(asked.out.run)![1]!;
    const send = (body: Buffer) => app.request(link, { method: "POST", headers: { "content-type": "application/octet-stream", "content-length": String(body.length) }, body });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const sent = (await (await send(png)).json()) as { picture_added: string };
    expect(sent.picture_added).toMatch(/^[0-9a-f]{8}\.png$/);
    expect((await tool<Read>(anaKey, "design_get", { id: made.out.id })).out.pictures).toEqual([{ id: sent.picture_added, what: "AI-generated artwork" }]);
    const id = made.out.id;
    const other = (await tool(anaKey, "design_update", { id, picture: { version: "ver_t", t: 1 } })).out.picture_added!;
    const box = { x: 0, y: 0, w: 200, h: 200 };
    const nested = { type: "shape", shape: "rect", fill: "#ffffff", ...box, fills: [{ type: "image", picture: sent.picture_added, mode: "fill" }] };
    const placed = await tool(anaKey, "design_update", { id, frames: [
      { id: "p1", layers: [{ type: "group", ...box, layers: [nested] }] },
      { name: "Still", layers: [{ type: "image", ...box, picture: other, fit: "cover" }] },
    ] });
    expect(placed.error).toBe(false);
    const selected = async (frame: string) => (await tool<Read>(anaKey, "design_get", { id, frames: [frame] })).out.pictures;
    expect(await selected("p1")).toEqual([{ id: sent.picture_added, what: "AI-generated artwork" }]);
    expect(await selected(placed.out.changed![1]!.frame)).toEqual([{ id: other, what: "a picture from the Media Library" }]);
    const bad = await send(Buffer.from("not a picture"));
    expect([bad.status, await bad.json()]).toEqual([400, { error: "That file isn't a PNG, JPEG or WebP picture." }]);
    // the design's own route takes it as the account: an account whose Designer is switched off adds nothing by an old link
    setOff(ana, ["design"]);
    expect((await send(png)).status).toBe(400);
    setOff(ana, []);
    expect((await tool(anaKey, "design_update", { id: made.out.id, picture: { path: "crop.png" } })).text).toContain("full path");
    // the command as a shell runs it, over a real connection: a path with a space and a quote in it is still one file
    const { serve } = await import("@hono/node-server");
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    try {
      await new Promise((r) => server.once("listening", r));
      const at = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const file = path.join(dataDir, "Ana's final crop.png");
      writeFileSync(file, png);
      const r = (await (await fetch(`${at}/api/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: anaKey }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "design_update", arguments: { id: made.out.id, picture: { path: file } } } }) })).json()) as { result: { content: Array<{ text: string }> } };
      const { run } = JSON.parse(r.result.content[0]!.text) as { run: string };
      expect(run).toContain(`'${at}/api/upload/picture/ctp_`);
      // never the Sync one: it would stop this process, which is also the server the command calls
      const said = await new Promise<string>((done, fail) => execFile("sh", ["-c", run], { timeout: 20_000 }, (e, out) => (e ? fail(e) : done(out))));
      expect(JSON.parse(said).picture_added).toMatch(/^[0-9a-f]{8}\.png$/);
    } finally {
      server.close();
    }
  });

  it("returns all the words of a new long carousel while the original editor keeps its page limit", async () => {
    const doc = randomUUID();
    const words = Array.from({ length: 21 }, (_, i) => "Slide " + (i + 1));
    writePiece(doc, words);
    const made = (await tool(anaKey, "design_make", { session: SESSION, doc })).out;
    expect(made).toMatchObject({ frames: 21, slides: words.map((words) => ({ words })) });
    const read = (await tool<Read>(anaKey, "design_get", { id: made.id, outline: true })).out;
    expect(read.frames).toHaveLength(20);
    expect(read).toMatchObject({ slides: words.map((words) => ({ words })) });
  });

  it("rejects stale Workshop words during first conversion and later document uploads", async () => {
    const { designerFixture } = await import("../lib/designer-fixture");
    const doc = randomUUID();
    const piece = { session: SESSION, doc };
    const blocks = writePiece(doc, Array.from({ length: 19 }, (_, i) => "Slide " + (i + 1)));
    const revise = async (n: number, text: string) => {
      blocks[n - 1] = { id: "b" + n, text, author: "user", at: 1 };
      const r = await app.request("/api/workshop/sessions/" + SESSION + "/docs/" + doc, {
        method: "PATCH", headers: { authorization: anaKey, "content-type": "application/json" }, body: JSON.stringify({ blocks }),
      });
      expect(r.status).toBe(200);
    };
    type Source = { workshop_version: string; slides: Array<{ words: string }>; saved_at: number };
    const made = (await tool<Made & Source>(anaKey, "design_make", piece)).out;
    const id = made.id;
    expect(made.slides).toHaveLength(19);
    const upload = async (based_on: number, workshop_version: string) => {
      const frames = blocks.map((_, n) => "/work/" + n + ".png");
      const hand = await tool<{ run: string }>(anaKey, "design_file", { id, path: "/work/design.figcraft", frames, based_on, workshop_version });
      expect(hand.error).toBe(false);
      const url = /\/api\/upload\/picture\/ctp_[^']+/.exec(hand.out.run)![0];
      const bytes = await designerFixture("Slides", blocks.map((_, i) => i));
      return () => app.request(url, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(bytes) });
    };
    const missing = await tool(anaKey, "design_file", { id, path: "/work/design.figcraft", frames: ["/work/1.png"], based_on: made.saved_at });
    expect(missing.error).toBe(true);
    expect(missing.text).toContain("workshop_version");
    const stale = await upload(made.saved_at, made.workshop_version);
    await revise(20, "Slide 20");
    expect((await stale()).status).toBe(409);
    const twenty = (await tool<Source>(anaKey, "design_get", { id, outline: true })).out;
    expect(twenty.slides).toHaveLength(20);
    expect(twenty.saved_at).toBe(made.saved_at);
    await revise(21, "Slide 21");
    const late = await upload(twenty.saved_at, twenty.workshop_version);
    expect((await late()).status).toBe(409);
    const fresh = (await tool<Source>(anaKey, "design_get", { id, outline: true })).out;
    expect(fresh.slides.map((s) => s.words)).toEqual(blocks.map((b) => b.text));
    expect((await tool(anaKey, "design_make", piece)).out).toMatchObject({ id, existed: true, slides: fresh.slides, workshop_version: fresh.workshop_version });
    const submit = await upload(fresh.saved_at, fresh.workshop_version);
    expect((await submit()).status).toBe(200);
    const native = (await tool<{ workshop: Source; workshop_version: string; designer: { saved_at: number } }>(anaKey, "design_get", { id })).out;
    expect(native.workshop.slides.map((s) => s.words)).toEqual(blocks.map((b) => b.text));
    const outdated = await upload(native.designer.saved_at, native.workshop_version);
    await revise(21, "Rewritten last slide");
    expect((await outdated()).status).toBe(409);
  });

  it("a design the Mac app's Designer keeps is worked on as its document: got with one command, handed back with another, never over a change made meanwhile", async () => {
    const { designerFixture: doc, slidePng } = await import("../lib/designer-fixture");
    const png = slidePng(1, 1);
    const made = await tool(anaKey, "design_make", { format: "portrait", name: "Tiny Acrobatics carousel" });
    const { serve } = await import("@hono/node-server");
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    try {
      await new Promise((r) => server.once("listening", r));
      const at = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const call = async <T>(name: string, args: Record<string, unknown>) => {
        const r = (await (await fetch(`${at}/api/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: anaKey }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
        return { error: !!r.result.isError, text: r.result.content[0]!.text, out: (r.result.content[0]!.text.startsWith("{") ? JSON.parse(r.result.content[0]!.text) : {}) as T };
      };
      // never the Sync one: it would stop this process, which is also the server the command calls
      const shell = (run: string, cwd: string) => new Promise<{ code: number; said: string }>((done) => execFile("sh", ["-c", run], { timeout: 20_000, cwd }, (e, out) => done({ code: e ? ((e as { code?: number }).code ?? 1) : 0, said: out })));
      const work = mkdtempSync(path.join(dataDir, "ana's work "));
      const frame = path.join(work, "Cover.png");
      writeFileSync(frame, png);

      // It began with plain pages. An edit between the AI reading them and requesting an
      // upload must not become the base version of an older conversion.
      const draft = await call<Made>("design_make", { format: "portrait", name: "Draft" });
      const source = path.join(work, "draft.figcraft");
      writeFileSync(source, await doc("conversion"));
      const inputs = { id: draft.out.id, path: source, frames: [frame] };
      expect((await call("design_file", inputs)).error).toBe(true);
      await call("design_update", { id: draft.out.id, name: "Updated" });
      const staleConversion = await call<{ run: string }>("design_file", { ...inputs, based_on: draft.out.saved_at });
      expect((await shell(staleConversion.out.run, work)).code).not.toBe(0);
      const latest = await call<Made>("design_get", { id: draft.out.id, outline: true });
      expect(latest.out.name).toBe("Updated");
      const accepted = await call<{ run: string }>("design_file", { ...inputs, based_on: latest.out.saved_at });
      expect((await shell(accepted.out.run, work)).code).toBe(0);

      // the Designer saved it (the Mac app's own save): from here on its document is the design
      const save = (body: Buffer, base: string) => fetch(`${at}/api/designs/${made.out.id}/native?frames=1&${base}`, { method: "PUT", headers: { "content-type": "application/octet-stream", authorization: anaKey }, body: new Uint8Array(body) });
      const original = await (await fetch(at + "/api/designs/" + made.out.id, { headers: { authorization: anaKey } })).json() as {updatedAt:number};
      const first = await (await save(await doc("as the user left it"), "source=" + original.updatedAt)).json() as {native:{revision:string}};
      await fetch(`${at}/api/designs/${made.out.id}/native/frames/0?revision=${first.native.revision}`, { method: "PUT", headers: { "content-type": "application/octet-stream", authorization: anaKey }, body: new Uint8Array(png) });
      expect((await call("design_update", { id: made.out.id, frames: [] })).text).toContain("edited in the Designer");

      // the AI reads it: no frames to rewrite, but where its document is and how it is worked on
      type Kept = { designer: { saved_at: number; frames: Array<{ n: number; name: string }>; document: { run: string } }; how: string };
      const read = await call<Kept>("design_get", { id: made.out.id });
      expect(read.out.designer.frames).toMatchObject([{ n: 1, name: "Cover", w: 1, h: 1 }]);
      expect(read.out.how).toContain("--in <file> --out <file> --in-place");
      expect((await call("design_file", { id: made.out.id, path: frame, frames: [frame] })).error).toBe(true);
      const download = async () => {
        const result = await shell(read.out.designer.document.run, work);
        expect(result.code).toBe(0);
        const file = path.resolve(work, result.said.trim());
        expect(path.basename(file)).toBe("Tiny-Acrobatics-carousel.figcraft");
        expect(readFileSync(file)).toEqual(await doc("as the user left it"));
        return file;
      };
      const got = await download();
      writeFileSync(got, "unsent edits");
      expect(await download()).not.toBe(got);
      expect(readFileSync(got, "utf8")).toBe("unsent edits");
      // the link that fetches it never replaces it: a command copied from a chat cannot write over the design
      const fetchLink = /'(https?:\/\/[^']+\/api\/upload\/picture\/ctp_[^']+)'/.exec(read.out.designer.document.run)![1]!;
      expect((await fetch(fetchLink, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(await doc("written over")) })).status).toBe(404);
      expect(Buffer.from(await (await fetch(`${at}/api/designs/${made.out.id}/native`, { headers: { authorization: anaKey } })).arrayBuffer())).toEqual(await doc("as the user left it"));

      // the fonts a design may be set in are fetched the same way: the app's own, and one the user added
      const bevan = readFileSync(path.join(import.meta.dirname, "..", "..", "public", "fonts", "Bevan-Regular.ttf"));
      const nabev = Buffer.from(bevan);
      for (const [a, b] of [[Buffer.from("Bevan", "utf16le").swap16(), Buffer.from("Nabev", "utf16le").swap16()], [Buffer.from("Bevan", "latin1"), Buffer.from("Nabev", "latin1")]] as const) {
        for (let k = nabev.indexOf(a); k >= 0; k = nabev.indexOf(a, k + a.length)) b.copy(nabev, k);
      }
      expect((await fetch(`${at}/api/designs/fonts`, { method: "POST", headers: { "content-type": "application/json", authorization: anaKey }, body: JSON.stringify({ name: "Nabev.ttf", data: nabev.toString("base64") }) })).status).toBe(200);
      const fonts = (await call<{ designer_fonts: { run: string; how: string } }>("design_get", {})).out.designer_fonts;
      expect(fonts.run).toContain(`'${at}/fonts/Inter-Bold.ttf'`);
      expect(fonts.how).toContain("text.loadFont");
      expect((await call<Kept>("design_get", { id: made.out.id })).out.designer).toHaveProperty("fonts.run");
      // (this test's server serves no page files, so only the user's own font is fetched: the last command of the run)
      expect(await shell(`mkdir -p fonts && cd fonts && ${fonts.run.split(" && ").at(-1)!}`, work)).toMatchObject({ code: 0 });
      expect(readFileSync(path.join(work, "fonts", "Nabev.ttf"))).toEqual(nabev);

      // it changes the document and hands it back, with its frame drawn
      writeFileSync(got, await doc("as the AI changed it"));
      // its one frame moves: the MP4 it drew goes with the PNG (a whole MP4, whose header says 4000 of 1000 a second)
      const box = (kind: string, body: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, body.length + 8]), Buffer.from(kind, "latin1"), body]);
      const length = Buffer.alloc(20);
      length.writeUInt32BE(1000, 12);
      length.writeUInt32BE(4000, 16);
      const clip = path.join(work, "frame.mp4");
      writeFileSync(clip, Buffer.concat([box("ftyp", Buffer.alloc(8)), box("moov", box("mvhd", length))]));
      expect((await call("design_file", { id: made.out.id, path: got, frames: [frame], videos: [clip, ""], based_on: read.out.designer.saved_at })).error).toBe(true);
      // how a frame holds video is said when asked for, never with every list or design
      const guide = (await call<{ designer_video: string }>("design_get", { video: true })).out.designer_video;
      for (const term of ["ct-designer video", "with audio by default", "creatorToolset.mp4Audio", '"all"', '"prototype"', '"silent"', "ffprobe"]) {
        expect(guide).toContain(term);
      }
      expect((await call("design_get", {})).text).not.toContain("ct-designer video");
      expect(read.out.how).toContain("video: true");
      const filed = await call<{ id: string; run: string; then: string }>("design_file", { id: made.out.id, path: got, frames: [frame], videos: [clip], based_on: read.out.designer.saved_at });
      expect(filed.out.id).toBe(made.out.id);
      expect(filed.out.then).toContain("call design_file with this id");
      const handed = await shell(filed.out.run, work);
      expect(handed).toMatchObject({ code: 0 });
      expect(handed.said).toContain("the design's document");
      expect(handed.said).toContain("the picture of frame 1");
      expect(handed.said).toContain("the video of frame 1");
      const moving = (await (await fetch(`${at}/api/designs/${made.out.id}`, { headers: { authorization: anaKey } })).json()) as Design;
      expect(moving.native!.frames[0]).toMatchObject({ video: true, ms: 4000 });
      // a frame's video may be as large as the document: the gate before the routes leaves it to the route's own
      // checks (51 MB of nothing is no MP4), where anything else of that size is turned away unread
      const large = await fetch(`${at}/api/designs/${made.out.id}/native/frames/0/video?revision=${moving.native!.revision}`, { method: "PUT", headers: { "content-type": "application/octet-stream", authorization: anaKey }, body: new Uint8Array(51 * 1024 * 1024) });
      expect(large.status).toBe(400);
      expect(((await large.json()) as { error: string }).error).toContain("MP4");
      expect((await shell(read.out.designer.document.run, work)).code).not.toBe(0);
      expect(readFileSync(got)).toEqual(await doc("as the AI changed it"));
      expect(Buffer.from(await (await fetch(`${at}/api/designs/${made.out.id}/native`, { headers: { authorization: anaKey } })).arrayBuffer())).toEqual(await doc("as the AI changed it"));

      // the user saved in the Designer after the AI got the document: the AI's older copy never writes over that
      const stale = (await call<Kept>("design_get", { id: made.out.id })).out.designer.saved_at;
      await new Promise((r) => setTimeout(r, 5));
      expect((await save(await doc("the user again", [35]), "since=" + stale)).status).toBe(200);
      expect((await call("design_get", { id: made.out.id })).out).toMatchObject({
        manual_edits: { saves: [{ changes: [{ id: 2, before: { x: 0 }, after: { x: 35 } }] }] },
      });
      const late = await shell((await call<{ run: string }>("design_file", { id: made.out.id, path: got, frames: [frame], name: "Do not rename", based_on: stale })).out.run, work);
      expect(late.code).not.toBe(0);
      expect((await call<{name:string}>("design_get", {id:made.out.id})).out.name).toBe("Tiny Acrobatics carousel");
      expect(late.said).toContain("design_get");
      expect(Buffer.from(await (await fetch(`${at}/api/designs/${made.out.id}/native`, { headers: { authorization: anaKey } })).arrayBuffer())).toEqual(await doc("the user again", [35]));

      // a new design starts from a document too; another account's link reaches nothing of ana's
      const fresh = await call<{ id: string; name: string; run: string }>("design_file", { name: "Ramp week", path: got, frames: [frame] });
      expect(fresh.out).toMatchObject({ name: "Ramp week" });
      expect(fresh.out.id).not.toBe(made.out.id);
      expect((await tool(anaKey, "design_get", { id: fresh.out.id })).error).toBe(true);
      writeFileSync(frame, png.subarray(0, -6));
      expect((await shell(fresh.out.run, work)).code).not.toBe(0);
      const interrupted = (await tool<Kept>(anaKey, "design_get", { id: fresh.out.id })).out.designer.saved_at;
      expect(interrupted).toBeGreaterThan(0);
      writeFileSync(frame, png);
      expect((await shell(fresh.out.run, work)).code).toBe(0);
      expect((await tool<Kept>(anaKey, "design_get", { id: fresh.out.id })).out.designer.saved_at).toBe(interrupted);
      expect((await tool(nicoKey, "design_get", { id: fresh.out.id })).error).toBe(true);
      expect((await call("design_file", { name: "Nowhere", path: "carousel.figcraft" })).text).toContain("full path");
      // what is no document is refused in words, and the command fails
      writeFileSync(got, "not a document at all, however long it is");
      const wrong = await shell((await call<{ run: string }>("design_file", { id: fresh.out.id, path: got, frames: [frame], based_on: (await call<Kept>("design_get", { id: fresh.out.id })).out.designer.saved_at })).out.run, work);
      expect(wrong.code).not.toBe(0);
      expect(wrong.said).toContain("incomplete or damaged");
    } finally {
      server.close();
    }
  });

  it("a canvas the user started untitled is named by the AI that designs in it", async () => {
    // the user's own blank canvas, as the Designer's New canvas makes it
    const r = await app.request("/api/designs", { method: "POST", headers: { "content-type": "application/json", authorization: anaKey }, body: JSON.stringify({ format: "portrait", blank: true, pages: 0, name: "Untitled canvas" }) });
    const { id } = (await r.json()) as { id: string };
    const frame = { w: 1080, h: 1350, background: "#1a0b2e", layers: [{ type: "shape", shape: "ellipse", fill: "#ff7a00", x: 340, y: 500, w: 400, h: 400 }] };
    // designed without a name: the answer says to give it one
    const wrote = await tool<Made & { unnamed?: string }>(anaKey, "design_update", { id, frames: [frame] });
    expect(wrote.out.unnamed).toContain('"Untitled canvas"');
    // a name alone renames it
    const named = await tool<Made & { unnamed?: string }>(anaKey, "design_update", { id, name: "  Sunset  " });
    expect(named.out).toMatchObject({ id, name: "Sunset", frames: 1 });
    // designed with a name in the same call: named, and nothing more to say about it
    const both = await tool<Made & { unnamed?: string }>(anaKey, "design_update", { id, name: "Sunset over the sea", frames: [{ ...frame, id: wrote.out.changed![0]!.frame }] });
    expect(both.out).toMatchObject({ name: "Sunset over the sea" });
    expect(both.out).not.toHaveProperty("unnamed");
    expect((await tool<{ designs: Array<{ id: string; name: string }> }>(anaKey, "design_get")).out.designs).toContainEqual(expect.objectContaining({ id, name: "Sunset over the sea" }));
  });

  it("a new carousel and a blank native canvas get this workspace's style, with no mandatory critique", async () => {
    const brief = "Leave the photos uncluttered";
    const saved = await tool(anaKey, "carousel_style_save", { name: "Paper", brief });
    expect(saved.error).toBe(false);
    for (const result of [await tool(anaKey, "design_get"), await tool(anaKey, "design_make", { format: "portrait" })]) {
      expect(result.out).toMatchObject({ carousel_styles: [{ name: "Paper", brief, pictures: 0 }] });
    }
    expect((await tool(nicoKey, "design_get")).text).not.toContain(brief);
  });

  it("uses the piece's workspace for briefs, including after a move, and expands a chosen style", async () => {
    const owner = "studio";
    const key = "Bearer " + newApiKey(createUser(owner, "password1"), "full");
    const active = randomUUID(), other = randomUUID(), session = randomUUID(), doc = randomUUID();
    const file = (name: string, value: unknown) => {
      const target = path.join(dataDir, name);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(value));
    };
    const brief = "Room for the words. ".repeat(55).trim();
    for (const id of [active, other]) {
      file(`workshop/projects/${id}.json`, { id, owner, name: id, createdAt: 1, updatedAt: 1 });
      const names = id === active ? ["Paper", "Ink"] : ["Canvas"];
      file(`workspaces/${id}/animation-styles.json`, {
        carousel: names.map((name) => ({ id: randomUUID(), projectId: id, name, brief: name + " " + brief, pictures: [], createdAt: 1, updatedAt: 1 })),
      });
    }
    file(`workshop/users/${owner}.json`, { currentProjectId: active });
    const place = (projectId: string) => file(`workshop/sessions/${session}/meta.json`, {
      id: session, owner, projectId, title: "Activity", query: "", sources: [], drafts: [], createdAt: 1, updatedAt: 1,
    });
    place(other);
    mkdirSync(path.join(dataDir, "workshop", "sessions", session, "docs"), { recursive: true });
    writePiece(doc, slides, session);
    const made = await tool(key, "design_make", { session, doc });
    expect(made.out).toMatchObject({ carousel_styles: [{ name: "Canvas", brief: "Canvas " + brief }] });
    const id = made.out.id;
    expect((await tool(key, "design_get", { id })).out).toMatchObject({ look: { name: "Canvas", brief: "Canvas " + brief } });
    const { workspaceScope } = await import("../lib/workspace-scope");
    const standalone = await workspaceScope.run({ id: other }, () => tool(key, "design_make", { format: "portrait" }));
    expect(standalone.out).toMatchObject({ carousel_styles: [{ name: "Canvas" }] });
    const fromChat = (design: string) => workspaceScope.run({ id: active, turn: "chat" }, () => tool(key, "design_get", { id: design }));
    expect((await fromChat(id)).error).toBe(true); // Workshop limits a chat to its own pieces.
    expect((await fromChat(standalone.out.id)).out).toMatchObject({ looks: [] });
    const summaries = ["Paper", "Ink"].map((name) => ({ name, brief: (name + " " + brief).slice(0, 600) }));
    for (const result of [await tool(key, "design_get"), await tool(key, "design_make", { format: "portrait" })]) {
      expect(result.out).toMatchObject({ carousel_styles: summaries });
    }
    place(active);
    const moved = await tool(key, "design_get", { id, look: "Ink" });
    expect(moved.out).toMatchObject({ looks: summaries, look: { name: "Ink", brief: "Ink " + brief } });
  });

  it("guides the assistant to create one named Section per carousel version and reuse it when adding slides", async () => {
    const { designerArchive } = await import("../lib/designer-fixture");
    const listed = await tool(anaKey, "design_get");
    const made = await tool(anaKey, "design_make", { name: "Carousel", format: "portrait", pages: 2 });
    expect(listed.out).toMatchObject({ carousel_layout: expect.stringContaining("object.wrapInSection") });
    expect(made.out).toMatchObject({ how: expect.stringContaining("including the first or only version") });
    const bytes = await designerArchive({ pages: [1], nodes: {
      1: { id: 1, type: "page", children: [4] },
      2: { id: 2, type: "frame", name: "Cover" },
      3: { id: 3, type: "frame", name: "Detail", transform: [1, 0, 0, 1, 1200, 0] },
      4: { id: 4, type: "section", name: "Paper", children: [2, 3] },
    } });
    const saved = await app.request(`/api/designs/${made.out.id}/native?source=${made.out.saved_at}&frames=2`, {
      method: "PUT", headers: { authorization: anaKey, "content-type": "application/octet-stream" }, body: new Uint8Array(bytes),
    });
    expect(saved.status).toBe(200);
    const read = await tool(anaKey, "design_get", { id: made.out.id });
    const section = { id: 4, name: "Paper" };
    expect(read.out).toMatchObject({
      designer: { frames: [{ id: 2, section }, { id: 3, section }] },
      how: expect.stringContaining("reuse the existing Section"),
    });
  });

  it("keeps the chosen page during an assistant handoff when the opening page has the same slide count", async () => {
    const { designerArchive, slidePng } = await import("../lib/designer-fixture");
    const { id, saved_at } = (await tool(anaKey, "design_make", { format: "square" })).out;
    const bytes = await designerArchive({ pages: [1, 3], current_page: 1, nodes: {
      1: { id: 1, type: "page", children: [2] },
      2: { id: 2, type: "frame", name: "Original" },
      3: { id: 3, type: "page", children: [4] },
      4: { id: 4, type: "section", name: "Blue", children: [5] },
      5: { id: 5, type: "frame", name: "Alternate" },
    } });
    const saved = await app.request(`/api/designs/${id}/native?source=${saved_at}&page=3`, {
      method: "PUT", headers: { authorization: anaKey, "content-type": "application/octet-stream" }, body: new Uint8Array(bytes),
    });
    expect(saved.status).toBe(200);
    const read = async () => (await tool<{ designer: { saved_at: number; page: number } }>(anaKey, "design_get", { id })).out.designer;
    const first = await read();
    expect(first.page).toBe(3);
    const { run } = (await tool<{ run: string }>(anaKey, "design_file", {
      id, based_on: first.saved_at, path: "/work/slides.figcraft", frames: ["/work/alternate.png"],
    })).out;
    const paths = run.match(/\/api\/upload\/picture\/ctp_[^']+/g)!;
    expect(paths).toHaveLength(2);
    for (const [i, body] of [bytes, slidePng(30, 40)].entries()) {
      const response = await app.request(paths[i]!, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(body) });
      expect(response.status).toBe(200);
    }
    expect(await read()).toMatchObject({ page: 3, frames: [{ id: 5, w: 30, h: 40, section: { id: 4 } }] });
  });

  it("phone previews use the selected saved frame and retain image credits in the document", async () => {
    const { designerFixture, slidePng } = await import("../lib/designer-fixture");
    const { loadImage } = await import("@napi-rs/canvas");
    const made = (await tool(anaKey, "design_make", { name: "Proof", format: "portrait" })).out;
    const at = "/api/designs/" + made.id;
    const put = (route: string, bytes: Buffer) => app.request(at + route, {
      method: "PUT", headers: { authorization: anaKey, "content-type": "application/octet-stream" }, body: new Uint8Array(bytes),
    });
    const doc = await designerFixture("Proof", [1100, 0], ["[Generated] Reconstruction", "[Source] Field notes", "[AI-edited] Mat", "Background"]);
    const saved = await (await put("/native?frames=2&source=" + made.saved_at, doc)).json() as Design;
    const args = { id: made.id, frames: ["2"], preview_width: 360 };
    const preview = () => tool(anaKey, "design_get", args);
    expect((await preview()).text).toContain("still saving");
    for (const i of [0, 1]) expect((await put(`/native/frames/${i}?revision=${saved.native!.revision}`, slidePng(i ? 1080 : 500, 1350))).status).toBe(200);
    const got = await preview();
    expect(got.text).toContain("[Generated] Reconstruction");
    expect(got.text).toContain("[Source] Field notes");
    expect(got.text).toContain("[AI-edited] Mat");
    expect(got.text).not.toContain("Background");
    expect(got.images).toHaveLength(1);
    expect((await tool(anaKey, "design_get", { ...args, frames: ["999"] })).images).toHaveLength(0);
    const image = await loadImage(Buffer.from(got.images[0]!, "base64"));
    expect([image.width, image.height]).toEqual([360, 450]);
    expect((await tool(anaKey, "design_get", { id: made.id })).images).toHaveLength(0);
    expect((await tool(anaKey, "design_get", { ...args, preview_width: -1 })).error).toBe(true);
    expect((await tool(nicoKey, "design_get", args)).images).toHaveLength(0);
  });

  it("the assistant in the app has the same design and motion tools, and they are refused for an account whose Designer is switched off", async () => {
    const dock = `Bearer ${mintJobToken("ana", "turn-design")}`;
    const listed = (await (await app.request("/api/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: dock }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) })).json()) as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.map((t) => t.name).filter((n) => n.startsWith("design_"))).toEqual(["design_get", "design_make", "design_update", "design_file", "design_motion", "design_apply", "design_look", "design_export"]);
    const made = await tool(dock, "design_make", { format: "portrait", name: "From the dock" });
    expect(made.out).toMatchObject({ name: "From the dock", frames: 1 });
    expect((await tool(dock, "design_update", { id: made.out.id, frames: [{ id: "p1", layers: [{ ...text, text: "Hello" }] }] })).out.changed).toMatchObject([{ frame: "p1", layers: ["l1"] }]);
    setOff(nico, ["design"]);
    const off = await tool(nicoKey, "design_get");
    expect(off.error).toBe(true);
    expect(off.text).toContain("isn't switched on");
  });

  it("a picture's colours changed a setting at a time, and its background cut away by the user's own Mac over the road a real Mac takes", async () => {
    const { pairDevice } = await import("../lib/devices");
    const made = await tool(anaKey, "design_make", { version: "ver_t", t: 1, format: "thumbnail" });
    const read = (await tool<Read>(anaKey, "design_get", { id: made.out.id })).out;
    const frame = read.frames[0]!.id;
    const first = read.pictures[0]!.id;
    expect(read.how).toContain('"adjust":{"exposure":0');
    // one setting, then another: the first stays
    await tool(anaKey, "design_update", { id: made.out.id, changes: [{ frame, layer: "l1", set: { adjust: { exposure: 30, contrast: 20 }, vignette: 50 } }] });
    await tool(anaKey, "design_update", { id: made.out.id, changes: [{ frame, layer: "l1", set: { adjust: { warmth: 25, contrast: 0 } } }] });
    type Pic = Layer & { picture: string; uncut?: string; adjust?: object; vignette?: number };
    const toned = (await tool<Read>(anaKey, "design_get", { id: made.out.id })).out.frames[0]!.layers[0] as Pic;
    expect(toned).toMatchObject({ adjust: { exposure: 30, warmth: 25 }, vignette: 50 });
    expect(toned.adjust).not.toHaveProperty("contrast");

    // no Mac of hers is on: said in words, nothing changed
    const none = await tool(anaKey, "design_update", { id: made.out.id, changes: [{ frame, layer: "l1", cutout: true }] });
    expect([none.error, none.text]).toEqual([true, "Needs a Mac with Creator Toolset on. A picture's background is cut out by the Creator Toolset app on the user's own Mac, so that Mac has to be on with the app open. Nothing was changed."]);

    // her Mac, as the Mac app talks to the server: it lists what it takes, is handed the cut-out, fetches the picture, sends a PNG
    const mac = pairDevice("ana", "Ana's Mac");
    const asMac = { authorization: `Bearer ${mac.token}` };
    const claim = async () => ((await (await app.request("/api/devices/relay/editor/claim", { method: "POST", headers: { "content-type": "application/json", ...asMac }, body: JSON.stringify({ kinds: ["cutout"] }) })).json()) as { job: { id: number; kind: string } | null }).job;
    expect(await claim()).toBeNull();
    const asked = tool(anaKey, "design_update", { id: made.out.id, changes: [{ frame, layer: "l1", cutout: true }] });
    let job = null as Awaited<ReturnType<typeof claim>>;
    for (let n = 0; n < 200 && !(job = await claim()); n++) await new Promise((r) => setTimeout(r, 10));
    expect(job).toMatchObject({ kind: "cutout" });
    const sent = await app.request(`/api/devices/relay/cutout/${job!.id}`, { headers: asMac });
    expect([sent.status, sent.headers.get("content-type")]).toEqual([200, "image/jpeg"]);
    const png = execFileSync(ffmpegCommand(), ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x48,format=rgba,colorchannelmixer=aa=0.5", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"]);
    const form = new FormData();
    form.set("cutout", new File([new Uint8Array(png)], "cutout.png", { type: "image/png" }));
    expect((await app.request(`/api/devices/relay/cutout/${job!.id}`, { method: "POST", headers: asMac, body: form })).status).toBe(200);
    const done = await asked;
    expect(done.error).toBe(false);
    expect(done.out.changed).toEqual([{ frame, n: 1, layers: ["l1"] }]);
    const after = (await tool<Read>(anaKey, "design_get", { id: made.out.id })).out;
    const cut = after.frames[0]!.layers[0] as Pic;
    expect(after.pictures.map((p) => p.id)).toEqual([first, cut.picture]);
    expect(cut).toMatchObject({ uncut: first, adjust: { exposure: 30, warmth: 25 }, vignette: 50 });
    expect(cut.picture).toMatch(/\.png$/);
    // and the background put back
    await tool(anaKey, "design_update", { id: made.out.id, changes: [{ frame, layer: "l1", set: { picture: first, uncut: null } }] });
    const back = (await tool<Read>(anaKey, "design_get", { id: made.out.id })).out.frames[0]!.layers[0] as Pic;
    expect(back.picture).toBe(first);
    expect(back).not.toHaveProperty("uncut");
  }, 60_000);

  it("says in words what it cannot do, and another account's design is not found", async () => {
    expect((await tool(anaKey, "design_make", {})).text).toContain("Say what to design");
    expect((await tool(anaKey, "design_update", {})).text).toContain("Give the design's id");
    const { out } = await tool(anaKey, "design_make", { session: SESSION, doc: DOC });
    const theirs = await tool(nicoKey, "design_get", { id: out.id });
    expect(theirs.error).toBe(true);
    const nothing = await tool(anaKey, "design_update", { id: out.id, frames: [{ id: "p1", layers: [{ ...text, text: "Other words" }] }] });
    expect(nothing.error).toBe(true);
    expect(nothing.text).toContain("is not in its own words");
  });

  it("supports Nano Banana 3 picture.generate (omitting rawSvg), edit, upscale (preserving uncut), and clean Gemini cutout errors", async () => {
    const { saveMyKey } = await import("../my-keys");
    const { nb3Timing } = await import("../lib/nano-banana");
    const realFetch = nb3Timing.fetch;
    const png = execFileSync(ffmpegCommand(), ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64,format=rgba", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"]);
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#111111"/><text x="10" y="50" font-size="20" fill="#ffffff">HI</text></svg>`;

    try {
      const made = await tool(anaKey, "design_make", { format: "square", name: "NB3 MCP" });
      const id = made.out.id;

      // Without a Gemini key, explicit Gemini cutout says to add the key (NOT that the Mac app is closed)
      const videoPic = (await tool(anaKey, "design_update", { id, picture: { version: "ver_t", t: 1 } })).out.picture_added!;
      await tool(anaKey, "design_update", { id, frames: [{ id: "p1", layers: [{ id: "l1", type: "image", picture: videoPic, fit: "cover", x: 0, y: 0, w: 1080, h: 1080 }] }] });
      const noKeyCut = await tool(anaKey, "design_update", { id, changes: [{ frame: "p1", layer: "l1", cutout: { subject: "the logo" } }] });
      expect(noKeyCut.error).toBe(true);
      expect(noKeyCut.text).toContain("Gemini");
      expect(noKeyCut.text).not.toContain("Mac");

      // Configure Gemini key and mock Interactions API
      saveMyKey("ana", "GEMINI_API_KEY", "test-mcp-gemini-key");
      nb3Timing.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const task = (body.generation_config as { image_config?: { task?: string } } | undefined)?.image_config?.task;
        if (task === "svg_layering") {
          return new Response(
            JSON.stringify({
              id: "int_mcp_svg",
              outputs: [
                { type: "image", mime_type: "image/png", data: Buffer.from(png).toString("base64") },
                { type: "image", mime_type: "image/svg+xml", data: Buffer.from(rawSvg, "utf8").toString("base64") },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ id: "int_mcp_img", outputs: [{ type: "image", mime_type: "image/png", data: Buffer.from(png).toString("base64") }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };

      // picture.generate with svg: true omits rawSvg so base64 data never floods MCP context
      const genSvg = await tool<Made & { svg?: Record<string, unknown>; interaction_id?: string }>(anaKey, "design_update", {
        id,
        picture: { generate: { prompt: "Simple badge", svg: true } },
      });
      expect(genSvg.error).toBe(false);
      expect(genSvg.out.picture_added).toMatch(/\.png$/);
      expect(genSvg.out.interaction_id).toBe("int_mcp_svg");
      expect(genSvg.out.svg).toBeDefined();
      expect(genSvg.out.svg).not.toHaveProperty("rawSvg");

      // edit and upscale both preserve `uncut` on the image layer
      const edited = await tool(anaKey, "design_update", {
        id,
        changes: [{ frame: "p1", layer: "l1", edit: { prompt: "Warm lighting" } }],
      });
      expect(edited.error).toBe(false);
      type Pic = Layer & { picture: string; uncut?: string };
      const afterEdit = (await tool<Read>(anaKey, "design_get", { id })).out.frames[0]!.layers[0] as Pic;
      expect(afterEdit.picture).not.toBe(videoPic);
      expect(afterEdit.uncut).toBe(videoPic);

      const upscaled = await tool(anaKey, "design_update", {
        id,
        changes: [{ frame: "p1", layer: "l1", upscale: "4K" }],
      });
      expect(upscaled.error).toBe(false);
      const afterUp = (await tool<Read>(anaKey, "design_get", { id })).out.frames[0]!.layers[0] as Pic;
      expect(afterUp.picture).not.toBe(afterEdit.picture);
      expect(afterUp.uncut).toBe(videoPic);
    } finally {
      nb3Timing.fetch = realFetch;
    }
  });
});
