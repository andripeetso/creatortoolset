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

  it("keeps a custom still hold without marking the slide as a video", async () => {
    const { p, at } = await start();
    const bytes = await designerArchive({ pages: [1], nodes: {
      1: { id: 1, type: "page", children: [2] },
      2: { id: 2, type: "frame", plugin_data: { "ct.motion.v1": JSON.stringify({ duration: 1450 }) } },
    } });
    const save = await send("PUT", p + "?since=" + at + "&revision=" + randomUUID(), bytes);
    const frame = (await save.json<Design>()).native!.frames[0]!;
    expect(frame.holdMs).toBe(1450);
    expect(frame.ms).toBeUndefined();
  });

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

  it("indexes individual slides inside nested sections in canvas order, excluding backdrops and nested artwork", async () => {
    const { p, at } = await start();
    const bytes = await designerArchive({ pages: [1], nodes: {
      1: { id: 1, type: "page", children: [2, 3, 4] },
      2: { id: 2, type: "rectangle", name: "Group Backdrop" },
      3: { id: 3, type: "section", children: [5], transform: [1, 0, 0, 1, 500, 20] },
      4: { id: 4, type: "frame", transform: [1, 0, 0, 1, 200, 0] },
      5: { id: 5, type: "section", children: [6, 7], transform: [1, 0, 0, 1, 100, 0] },
      6: { id: 6, type: "frame", transform: [1, 0, 0, 1, 40, 0] },
      7: { id: 7, type: "frame", children: [8] },
      8: { id: 8, type: "frame", name: "[Source] A photo" },
    } });
    const result = await (await send("PUT", p + "?since=" + at, bytes)).json<Design>();
    expect(result.native?.frames.map((f) => f.id)).toEqual([4, 7, 6]);
    expect(result.native?.frames[1]?.pictureSources).toEqual(["[Source] A photo"]);
    expect(result.native?.frames[1]?.section).toMatchObject({ id: 5, ancestors: [3] });
  });

  it("keeps all 91 slides in their own rows, independent of layer order or a nudged slide", async () => {
    const { p, at } = await start();
    const rows = Array.from({ length: 11 }, (_, i) => i + 2);
    const nodes: Record<number, object> = { 1: { id: 1, type: "page", children: [...rows].reverse() } };
    const expected: number[] = [];
    for (const row of rows) {
      const children = Array.from({ length: row === 12 ? 11 : 8 }, (_, i) => row * 100 + i);
      nodes[row] = { id: row, type: "section", transform: [1, 0, 0, 1, 0, row * 1600], children: [...children].reverse() };
      children.forEach((id, i) => {
        nodes[id] = { id, type: "frame", transform: [1, 0, 0, 1, i * 1200, i === 0 ? 4 : 0] };
        expected.push(id);
      });
    }
    const bytes = await designerArchive({ pages: [1], nodes });
    const result = await (await send("PUT", p + "?since=" + at, bytes)).json<Design>();
    expect(result.native?.frames.map((f) => f.id)).toEqual(expected);
  });

  it("records only committed manual changes against the last handoff and keeps them across assistant saves", async () => {
    const { p, d, at } = await start();
    const scene = (x: number, words: string) => designerArchive({ pages: [1], nodes: {
      1: { id: 1, type: "page", children: [2] },
      2: { id: 2, type: "frame", parent: 1, name: "Cover", children: [3] },
      3: { id: 3, type: "text", name: "Title", parent: 2, characters: words, ...(x ? { transform: [1, 0, 0, 1, x, 0] } : {}) },
    } });
    const history = "/api/designs/" + d.id + "/edits";
    const handed = await (await send("PUT", p + "?since=" + at + "&revision=" + randomUUID(), await scene(0, "Draft"))).json<Design>();
    expect(await (await send("GET", history)).json()).toEqual({ saves: [] });
    const moved = await (await send("PUT", p + "?since=" + handed.native!.at, await scene(40, "Keep this"))).json<Design>();
    expect((await send("PUT", p + "?since=" + handed.native!.at, await scene(95, "Stale"))).status).toBe(409);
    const same = await (await send("PUT", p + "?since=" + moved.native!.at, await scene(40, "Keep this"))).json<Design>();
    await send("PUT", p + "?since=" + same.native!.at + "&revision=" + randomUUID(), await scene(50, "Next draft"));
    expect(await (await send("GET", history)).json()).toEqual({ saves: [{ at: moved.native!.at, changes: [
      { id: 3, type: "text", name: "Title", frame: "Cover", before: { x: 0, characters: "Draft" }, after: { x: 40, characters: "Keep this" } },
    ] }] });
    expect(await (await send("GET", history + "?after=" + moved.native!.at)).json()).toEqual({ saves: [] });
    expect((await send("GET", history, undefined, "robin")).status).toBe(404);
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
    expect((await send("GET", p + "/frames/1?selected=1")).status).toBe(404);
    expect((await send("GET", p + "/frames/1?selected=1&v=" + current.at)).status).toBe(200);
    expect((await send("GET", p + "/frames/0?selected=1&v=" + current.at)).status).toBe(404);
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
    // Ordinary writes are immutable, including after the audio upgrade.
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

      const url = p + "/frames/0/video";
      const upgrade = url + "?revision=" + next.native!.revision + "&videoVersion=1";
      const replacement = Buffer.concat([mp4, box("free")]);
      expect((await send("PUT", upgrade, replacement)).status).toBe(400);
      expect(await (await send("GET", url)).bytes()).toEqual(mp4);
      limits.videoBytes = mp4.length + replacement.length;
      expect((await again(1)).status).toBe(200);
      expect((await send("PUT", upgrade.replace(next.native!.revision!, rev), replacement)).status).toBe(409);
      const upgraded = await (await send("PUT", upgrade, replacement)).json<Design>();
      expect(upgraded.native).toMatchObject({ revision: next.native!.revision, at: next.native!.at });
      expect(upgraded.native!.frames[0]).toMatchObject({ video: true, videoVersion: 1 });
      expect(upgraded.native!.frames[1]!.videoVersion).toBeUndefined();
      expect((await send("PUT", upgrade, replacement)).status).toBe(200);
      expect((await send("PUT", upgrade, mp4)).status).toBe(409);
      expect((await again(0)).status).toBe(409);
      expect(await (await send("GET", url + "?v=" + next.native!.at)).bytes()).toEqual(replacement);
      expect(await (await send("GET", p + "/frames/1/video")).bytes()).toEqual(mp4);
    } finally {
      limits.videoBytes = allowed;
    }
  });
});
