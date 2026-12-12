import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { Design, DesignListed } from "../contracts/design";

const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "designs-native-"));
process.env.DATA_DIR = dataDir;
process.env.APP_SECRET = "designs-native-test-secret";

const { Hono } = await import("hono");
const { designsApp } = await import("./designs");
const { createUser } = await import("./users");

createUser("jordan", "password1", { role: "user" });
createUser("robin", "password1", { role: "user" });
let as = "jordan";
const app = new Hono<{ Variables: { user: unknown } }>();
app.use("*", async (c, next) => {
  c.set("user", { username: as, role: "user", cloud: true, off: [] });
  await next();
});
app.route("/api/designs", designsApp as never);
const send = async (method: string, url: string, body?: Buffer | object, who = "jordan") => {
  as = who;
  const bytes = Buffer.isBuffer(body);
  const r = await app.request(url, { method, headers: { "Content-Type": bytes ? "application/octet-stream" : "application/json" }, ...(body === undefined ? {} : { body: bytes ? new Uint8Array(body) : JSON.stringify(body) }) });
  return { status: r.status, json: async <T>() => (await r.json()) as T, bytes: async () => Buffer.from(await r.arrayBuffer()) };
};

/** A document as the Designer saves it: a zip (only its first bytes are looked at here). */
const doc = (words: string) => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(words.padEnd(40, "."))]);
/** A real, tiny PNG of the size given: its header is what the route reads. */
function png(w: number, h: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.alloc(1))), chunk("IEND", Buffer.alloc(0))]);
}

describe("a design the Mac app's Designer keeps", () => {
  it("keeps its document whole, for its owner only, and refuses what is no document", async () => {
    const d = await (await send("POST", "/api/designs", { format: "square", blank: true })).json<Design>();
    expect(d.native).toBeUndefined();
    expect((await send("GET", `/api/designs/${d.id}/native`)).status).toBe(404);

    expect((await send("PUT", `/api/designs/${d.id}/native`, Buffer.from("just some words, long enough to pass"))).status).toBe(400);
    const first = doc("first save");
    const saved = await send("PUT", `/api/designs/${d.id}/native`, first);
    expect(saved.status).toBe(200);
    const after = await saved.json<Design>();
    expect(after.native).toMatchObject({ size: first.length, frames: [] });
    expect(after.updatedAt).toBeGreaterThan(d.updatedAt);
    // the frames it had before it came here stay as they were
    expect(after.pages).toEqual(d.pages);
    expect(await (await send("GET", `/api/designs/${d.id}/native`)).bytes()).toEqual(first);

    // a later save replaces it
    const second = doc("second save, with more in it");
    await send("PUT", `/api/designs/${d.id}/native`, second);
    expect(await (await send("GET", `/api/designs/${d.id}/native`)).bytes()).toEqual(second);

    // from here on the document is the design: frames written the old way would change nothing anyone sees, so they
    // are refused (a person's save and an AI's alike), while its name still changes
    expect((await send("PUT", `/api/designs/${d.id}`, { pages: [], since: after.updatedAt })).status).toBe(409);
    expect((await send("POST", `/api/designs/${d.id}/pages`, { frames: [] })).status).toBe(409);
    expect((await (await send("PUT", `/api/designs/${d.id}`, { name: "Tiny Acrobatics carousel" })).json<Design>()).name).toBe("Tiny Acrobatics carousel");

    // another account never reads or writes it
    expect((await send("GET", `/api/designs/${d.id}/native`, undefined, "robin")).status).toBe(404);
    expect((await send("PUT", `/api/designs/${d.id}/native`, doc("robin's"), "robin")).status).toBe(404);
    expect(await (await send("GET", `/api/designs/${d.id}/native`)).bytes()).toEqual(second);
  });

  it("keeps each frame's picture in its place, in any order, and lets go of frames the design no longer has", async () => {
    const d = await (await send("POST", "/api/designs", { format: "square", blank: true })).json<Design>();
    // no document yet: there is nothing the frames are of
    expect((await send("PUT", `/api/designs/${d.id}/native/frames/0?count=1`, png(1080, 1080))).status).toBe(409);
    await send("PUT", `/api/designs/${d.id}/native`, doc("a carousel"));

    expect((await send("PUT", `/api/designs/${d.id}/native/frames/0?count=2`, Buffer.from("not a picture"))).status).toBe(400);
    expect((await send("PUT", `/api/designs/${d.id}/native/frames/2?count=2`, png(1080, 1350))).status).toBe(400);
    // the second frame arrives first
    const one = await (await send("PUT", `/api/designs/${d.id}/native/frames/1?count=2&name=${encodeURIComponent("Try it today")}`, png(1080, 1350))).json<Design>();
    expect(one.native?.frames).toEqual([{ name: "Frame 1", w: 0, h: 0 }, { name: "Try it today", w: 1080, h: 1350 }]);
    const both = await (await send("PUT", `/api/designs/${d.id}/native/frames/0?count=2&name=Cover`, png(1080, 1350))).json<Design>();
    expect(both.native?.frames).toEqual([{ name: "Cover", w: 1080, h: 1350 }, { name: "Try it today", w: 1080, h: 1350 }]);
    expect((await send("GET", `/api/designs/${d.id}/native/frames/1`)).status).toBe(200);
    expect((await send("GET", `/api/designs/${d.id}/native/frames/1`, undefined, "robin")).status).toBe(404);

    // the list counts its frames as the Designer has them
    const listed = (await (await send("GET", "/api/designs")).json<DesignListed[]>()).find((x) => x.id === d.id);
    expect(listed).toMatchObject({ pages: 2, native: { frames: [{ name: "Cover" }, { name: "Try it today" }] } });

    // a frame deleted in the Designer: the next save names one frame
    const fewer = await (await send("PUT", `/api/designs/${d.id}/native/frames/0?count=1&name=Cover`, png(1080, 1350))).json<Design>();
    expect(fewer.native?.frames).toHaveLength(1);
    expect((await send("GET", `/api/designs/${d.id}/native/frames/1`)).status).toBe(404);
    expect(existsSync(path.join(dataDir, "designs", "jordan", d.id, "native", "frame-1.png"))).toBe(false);

    // a save while designing draws no pictures, but says how many frames there are now: the list counts them at once
    const grown = await (await send("PUT", `/api/designs/${d.id}/native?frames=3`, doc("two more frames"))).json<Design>();
    expect(grown.native?.frames).toEqual([{ name: "Cover", w: 1080, h: 1350 }, { name: "Frame 2", w: 0, h: 0 }, { name: "Frame 3", w: 0, h: 0 }]);

    // its last frame deleted: the document's own save says it has none, and the picture goes
    const none = await (await send("PUT", `/api/designs/${d.id}/native?frames=0`, doc("an empty canvas"))).json<Design>();
    expect(none.native?.frames).toEqual([]);
    expect((await send("GET", `/api/designs/${d.id}/native/frames/0`)).status).toBe(404);
    expect(existsSync(path.join(dataDir, "designs", "jordan", d.id, "native", "frame-0.png"))).toBe(false);

    // deleted with the design
    expect((await send("DELETE", `/api/designs/${d.id}`)).status).toBe(200);
    expect(existsSync(path.join(dataDir, "designs", "jordan", d.id))).toBe(false);
  });
});
