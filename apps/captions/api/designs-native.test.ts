import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Design, DesignListed } from "../contracts/design";
import { designerFixture as doc, slidePng as png } from "./lib/designer-fixture";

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

describe("native document revisions", () => {
  async function start() {
    const d = await (await send("POST", "/api/designs", { format: "square", blank: true })).json<Design>();
    const p = `/api/designs/${d.id}/native`;
    const original = await doc("first");
    const initial = p + "?since=0&source=" + d.updatedAt;
    const saved = await (await send("PUT", initial, original)).json<Design>();
    expect(saved.native?.size).toBe(original.length);
    expect(saved.pages).toEqual(d.pages);
    return { d, p, original, initial, saved, rev: saved.native!.revision!, at: saved.native!.at };
  }

  it("converts a snapshot with its own pictures, leaving the editable original intact", async () => {
    const original = await (await send("POST", "/api/designs", { format: "square", blank: true, name: "Poster" })).json<Design>();
    const url = "/api/designs/" + original.id;
    const image = png(20, 15);
    const picture = await (await send("POST", url + "/pictures", { type: "image/png", data: image.toString("base64") })).json<{ id: string; updatedAt: number }>();
    const copyUrl = url + "/conversion-copy";
    expect((await send("POST", copyUrl, { since: original.updatedAt })).status).toBe(409);
    expect((await send("POST", copyUrl, { since: picture.updatedAt }, "robin")).status).toBe(404);
    const copy = await (await send("POST", copyUrl, { since: picture.updatedAt })).json<Design>();
    expect(copy.id).not.toBe(original.id);
    expect(copy).toMatchObject({ name: "Poster (copy)", pages: original.pages, pictures: [picture.id] });
    const at = "/api/designs/" + copy.id;
    expect((await send("PUT", at + "/native?source=" + copy.updatedAt, await doc("new"))).status).toBe(200);
    expect((await send("POST", at + "/conversion-copy", { since: copy.updatedAt })).status).toBe(409);
    expect((await send("PUT", url, { pages: original.pages, since: picture.updatedAt })).status).toBe(200);
    expect((await send("DELETE", url)).status).toBe(200);
    expect(await (await send("GET", at + "/pictures/" + picture.id)).bytes()).toEqual(image);
  });

  it("checks the document, ownership and base before changing the saved bytes or name", async () => {
    const { p, initial, original, at } = await start();
    expect((await send("GET", p, undefined, "robin")).status).toBe(404);
    expect((await send("PUT", p, original, "robin")).status).toBe(404);
    for (const url of [p, initial, p + "?since=" + (at + 2)]) expect((await send("PUT", url, await doc("wrong"))).status).toBe(409);
    const corrupt = Buffer.from(original);
    corrupt[65] ^= 1;
    for (const invalid of [original.subarray(0, 100), corrupt, Buffer.from("not a document")]) {
      expect((await send("PUT", p + "?since=" + at, invalid)).status).toBe(400);
      expect(await (await send("GET", p)).bytes()).toEqual(original);
    }
    expect((await send("PUT", p + "?since=" + at, await doc("newer"))).status).toBe(200);
    expect((await send("GET", p + "?v=" + at)).status).toBe(409);
    expect((await send("PUT", p + "?since=" + at, original)).status).toBe(409);
    expect((await send("PUT", p.slice(0, -7), { pages: [] })).status).toBe(409);
  });

  it("publishes exactly one complete picture set in slide order and ignores late arrivals", async () => {
    const { d, p, at, rev } = await start();
    const frame = (i: number, r: string) => p + "/frames/" + i + "?revision=" + r;
    const render = (at: number) => send("POST", "/api/designs/" + d.id + "/renders", { nativeFrame: 0, at });
    const broken = png(10, 15);
    broken[43] ^= 1;
    for (const data of [broken, png(10, 15).subarray(0, -5)]) {
      expect((await send("PUT", frame(0, rev), data)).status).toBe(400);
    }
    expect((await render(at)).status).toBe(409);
    expect((await send("PUT", frame(0, rev), png(10, 15))).status).toBe(200);
    expect((await send("GET", p + "/frames/0?v=" + at)).status).toBe(200);
    const two = await (await send("PUT", p + "?since=" + at, await doc("two", [150, 0]))).json<Design>();
    const current = two.native!;
    expect(current.frames.map((f) => f.id)).toEqual([3, 2]);
    expect((await send("GET", p + "/frames/0?v=" + current.at)).status).toBe(404);
    expect((await send("PUT", frame(1, current.revision!), png(20, 15))).status).toBe(200);
    expect((await send("GET", p + "/frames/1")).status).toBe(404);
    expect((await send("PUT", frame(0, rev), png(8, 15))).status).toBe(409);
    expect((await send("PUT", frame(0, current.revision!), png(40, 15))).status).toBe(200);
    expect((await render(at)).status).toBe(409);
    expect(await (await render(current.at)).json()).toMatchObject({ w: 40, h: 15 });
    expect(await (await send("GET", p + "/frames/1")).bytes()).toEqual(png(20, 15));
    expect((await send("GET", p + "/frames/0?v=" + at)).status).toBe(409);
    const many = await (await send("PUT", p + "?since=" + current.at, await doc("many", Array.from({length: 61}, (_, i) => i)))).json<Design>();
    expect(many.native!.frames).toHaveLength(61);
    expect((await (await send("GET", "/api/designs")).json<DesignListed[]>()).find((x) => x.id === d.id)?.pages).toBe(61);
    expect((await send("DELETE", "/api/designs/" + d.id)).status).toBe(200);
    expect(existsSync(path.join(dataDir, "designs", "jordan", d.id))).toBe(false);
  });
});
