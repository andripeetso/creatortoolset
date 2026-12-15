import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DESIGN_LIMITS, type Design, type DesignListed } from "../contracts/design";
import { designerArchive, designerFixture as doc, slidePng as png } from "./lib/designer-fixture";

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

  it("exports the selected page without changing the file's opening page", async () => {
    const { p, at } = await start();
    const bytes = await designerArchive({ pages: [1, 3], current_page: 1, nodes: {
      1: { id: 1, type: "page", children: [2] }, 2: { id: 2, type: "frame", name: "Cover" },
      3: { id: 3, type: "page", children: [4] }, 4: { id: 4, type: "frame", name: "Video" },
    } });
    const revision = randomUUID();
    const url = p + "?since=" + at + "&revision=" + revision;
    expect((await send("PUT", url + "&page=4", bytes)).status).toBe(400);
    const selected = await (await send("PUT", url + "&page=3", bytes)).json<Design>();
    expect(selected.native).toMatchObject({ page: 3, frames: [{ id: 4, name: "Video" }] });
    expect((await send("PUT", url + "&page=1", bytes)).status).toBe(409);
    expect(await (await send("GET", p)).bytes()).toEqual(bytes);
    const opening = await (await send("PUT", p + "?since=" + selected.native!.at, bytes)).json<Design>();
    expect(opening.native?.frames.map((f) => f.id)).toEqual([2]);
  });

  it("keeps emoji whole at the title boundary", async () => {
    for (const n of [111, 112, 113, 119]) {
      const prefix = "a".repeat(n);
      const original = await (await send("POST", "/api/designs", { format: "square", blank: true, name: prefix + "💡" })).json<Design>();
      expect(original.name).toBe(n === 119 ? prefix : prefix + "💡");
    }
  });

  it("allows just one creation in the last slot across blank designs and native uploads", async () => {
    const create = () => send("POST", "/api/designs", { format: "square", blank: true }, "robin");
    for (let i = 0; i < DESIGN_LIMITS.designs - 1; i++) expect((await create()).status).toBe(200);
    const bytes = await doc("New");
    const nativeId = randomUUID();
    const createNative = () => send("PUT", "/api/designs/" + nativeId + "/native?create=1", bytes, "robin");
    const results = await Promise.all([create(), create(), createNative()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400]);
    expect(existsSync(path.join(dataDir, "designs", "robin", nativeId))).toBe(results[2]!.status === 200);
    expect(await (await send("GET", "/api/designs", undefined, "robin")).json<DesignListed[]>()).toHaveLength(DESIGN_LIMITS.designs);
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

  it("keeps a moving frame's video beside its picture, whole and for that save only", async () => {
    const { p, at, rev } = await start();
    const box = (kind: string, body = Buffer.alloc(8)) => Buffer.concat([Buffer.from([0, 0, 0, body.length + 8]), Buffer.from(kind, "latin1"), body]);
    // the movie's own header says how long it plays: 4000 of 1000 a second
    const header = Buffer.alloc(20);
    header.writeUInt32BE(1000, 12);
    header.writeUInt32BE(4000, 16);
    const mp4 = Buffer.concat([box("ftyp"), box("moov", box("mvhd", header)), box("mdat", Buffer.alloc(40, 7))]);
    const video = (r: string) => p + "/frames/0/video?revision=" + r;
    expect((await send("GET", p + "/frames/0/video")).status).toBe(404);
    // the picture says the frame moves; the video comes with an export
    const drawn = await (await send("PUT", p + "/frames/0?revision=" + rev + "&ms=4000", png(10, 15))).json<Design>();
    expect(drawn.native!.frames[0]).toMatchObject({ w: 10, h: 15, ms: 4000 });
    expect(drawn.native!.frames[0]!.video).toBeUndefined();
    // cut short, without the movie's description, with one that says no length, or no MP4 at all
    for (const cut of [mp4.subarray(0, -5), Buffer.concat([box("ftyp"), box("mdat")]), Buffer.concat([box("ftyp"), box("moov", box("mvhd", Buffer.alloc(20)))]), png(10, 15)]) {
      expect((await send("PUT", video(rev), cut)).status).toBe(400);
    }
    expect((await send("PUT", video(rev), mp4, "robin")).status).toBe(404);
    expect((await send("PUT", video(randomUUID()), mp4)).status).toBe(409);
    const kept = await (await send("PUT", video(rev), mp4)).json<Design>();
    expect(kept.native!.frames[0]).toMatchObject({ ms: 4000, video: true });
    expect(kept.native!.at).toBe(at);
    expect(await (await send("GET", p + "/frames/0/video?v=" + at)).bytes()).toEqual(mp4);
    expect((await send("GET", p + "/frames/0/video", undefined, "robin")).status).toBe(404);
    // a retry of the same bytes is the same save; other bytes never replace a published video
    expect((await send("PUT", video(rev), mp4)).status).toBe(200);
    expect((await send("PUT", video(rev), Buffer.concat([mp4, box("free")]))).status).toBe(409);
    // the next save of the document starts without it
    const next = await (await send("PUT", p + "?since=" + at, await doc("two", [150, 0]))).json<Design>();
    expect(next.native!.frames[0]!.video).toBeUndefined();
    expect((await send("GET", p + "/frames/0/video")).status).toBe(404);
    // all a design's videos together have a limit of their own: the second frame's would pass it
    const limits = DESIGN_LIMITS as { videoBytes: number };
    const allowed = limits.videoBytes;
    try {
      limits.videoBytes = mp4.length + 10;
      const again = (n: number) => send("PUT", p + "/frames/" + n + "/video?revision=" + next.native!.revision, mp4);
      expect((await again(0)).status).toBe(200);
      const over = await again(1);
      expect(over.status).toBe(400);
      expect((await over.json<{ error: string }>()).error).toContain("together");
      expect((await send("GET", p + "/frames/1/video")).status).toBe(404);
    } finally {
      limits.videoBytes = allowed;
    }
  });
});
