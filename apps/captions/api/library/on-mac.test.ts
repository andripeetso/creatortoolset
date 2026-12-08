import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthVars } from "../auth";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "library-on-mac-"));
process.env.DATA_DIR = dir;
const { libraryDb } = await import("./db");
const { libraryApp } = await import("./routes");
const { framesDir, parseOnMac } = await import("./on-mac");
const { spaceApp } = await import("./space");
const { tick } = await import("./worker");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: c.req.header("x-user") ?? "", role: "user" } as never);
  return next();
});
app.route("/api/library", libraryApp);
app.route("/api/library", spaceApp);
const post = (body: unknown, user = "owner-a") =>
  Promise.resolve(app.request("/api/library/lib_a/on-mac", { method: "POST", headers: { "x-user": user, "content-type": "application/json" }, body: JSON.stringify(body) }));

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
const quick = "a".repeat(64);
const clip = { name: "Tiny Acrobatics gameplay.mp4", path: "/Volumes/Tiny Drive/FOOTAGE/Tiny Acrobatics gameplay.mp4", size: 2_500_000_000, quick, duration: 1200, width: 1920, height: 1080, thumb: JPEG, sprite: JPEG, frames: [JPEG, JPEG, JPEG, JPEG] };

beforeAll(() => {
  libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'owner-a', 'A', 'local', 0)").run();
});

describe("parseOnMac", () => {
  it("takes only JPEG pictures, a full path and a media file", () => {
    expect(parseOnMac({ ...clip, thumb: Buffer.from("not a jpeg").toString("base64") })).toMatch(/thumb/);
    expect(parseOnMac({ ...clip, path: "FOOTAGE/a.mp4" })).toBe("Not a full path");
    expect(parseOnMac({ ...clip, path: "/Volumes/x/../etc/a.mp4" })).toBe("Not a full path");
    expect(parseOnMac({ ...clip, name: "notes.txt" })).toMatch(/Only videos/);
    expect(parseOnMac(clip)).toMatchObject({ name: clip.name, size: clip.size, frames: [JPEG, JPEG, JPEG, JPEG] });
  });
});

describe("POST /api/library/:id/on-mac", () => {
  it("records the file where it is on the Mac: ready at once, its pictures, its description and transcript queued, nothing read here", async () => {
    const r = await post(clip);
    expect(r.status).toBe(200);
    const { assetId, versionId } = (await r.json()) as { assetId: string; versionId: string };
    const d = libraryDb();
    const v = d.prepare("SELECT state, source_key, source_path, mac_path, sha256, quick, probe FROM asset_versions WHERE id = ?").get(versionId) as Record<string, string | null>;
    expect(v).toMatchObject({ state: "ready", source_key: `mac:${versionId}`, source_path: null, mac_path: clip.path, sha256: `mac:${quick}`, quick });
    expect(JSON.parse(v.probe!)).toMatchObject({ duration: 1200, width: 1920, height: 1080 });
    expect((d.prepare("SELECT kind FROM derivatives WHERE version_id = ? ORDER BY kind").all(versionId) as { kind: string }[]).map((x) => x.kind)).toEqual(["sprite", "thumb"]);
    expect((d.prepare("SELECT kind FROM jobs WHERE version_id = ? ORDER BY kind").all(versionId) as { kind: string }[]).map((x) => x.kind)).toEqual(["describe", "transcribe"]);
    // its transcript is made on that Mac from the file where it is (worker.ts): with no speech model or key it waits for
    // one, never fails as a file this server lacks
    expect(await tick(Date.now(), ["transcribe"])).toBe(true);
    expect(d.prepare("SELECT state FROM jobs WHERE version_id = ? AND kind = 'transcribe'").get(versionId)).toEqual({ state: "needs_key" });
    expect(existsSync(path.join(framesDir(versionId), "3.jpg"))).toBe(true);
    // its card says where it is: the drive's name
    const page = (await (await app.request("/api/library/lib_a/assets", { headers: { "x-user": "owner-a" } })).json()) as { items: { id: string; onMac?: string }[] };
    expect(page.items.find((a) => a.id === assetId)?.onMac).toBe("Tiny Drive");
    const space = (await (await app.request("/api/library/lib_a/space", { headers: { "x-user": "owner-a" } })).json()) as { videos: unknown };
    expect(space.videos).toEqual({ onMac: 1, inPlace: 0, stored: { files: 0, bytes: 0 } });
  });

  it("answers duplicateOf for the same fingerprint, or the same path and size", async () => {
    const again = (await (await post({ ...clip, name: "copy.mp4", path: "/Users/me/copy.mp4" })).json()) as { duplicateOf?: string };
    expect(again.duplicateOf).toBeTruthy();
    const moved = (await (await post({ ...clip, quick: "b".repeat(64) })).json()) as { duplicateOf?: string };
    expect(moved.duplicateOf).toBe(again.duplicateOf);
  });

  it("files an existing live clip into the dropped manual folder and reports filed once", async () => {
    const d = libraryDb();
    d.prepare("INSERT INTO collections (id, library_id, name, kind, created_at) VALUES ('col_drop', 'lib_a', 'Christmas', 'manual', 0)").run();
    const first = (await (await post({ ...clip, collectionId: "col_drop" })).json()) as { duplicateOf?: string; filed?: boolean };
    expect(first.duplicateOf).toBeTruthy();
    expect(first.filed).toBe(true);
    expect(d.prepare("SELECT 1 FROM collection_items WHERE collection_id = 'col_drop' AND asset_id = ?").get(first.duplicateOf!)).toBeTruthy();
    // dropping into the same folder again does not report filed
    const second = (await (await post({ ...clip, collectionId: "col_drop" })).json()) as { duplicateOf?: string; filed?: boolean };
    expect(second.duplicateOf).toBe(first.duplicateOf);
    expect(second.filed).toBeUndefined();
  });

  it("returns 409 in_trash when a usable matching clip is in the library's Trash", async () => {
    const d = libraryDb();
    const trashedClip = { ...clip, name: "trashed.mp4", path: "/Volumes/Tiny Drive/FOOTAGE/trashed.mp4", quick: "d".repeat(64) };
    const created = (await (await post(trashedClip)).json()) as { assetId: string };
    d.prepare("UPDATE assets SET trashed_at = ? WHERE id = ?").run(Date.now(), created.assetId);
    const res = await post(trashedClip);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error?: string; code?: string };
    expect(body.code).toBe("in_trash");
    expect(body.error).toMatch(/trash/i);
  });

  it("ignores a failed or unprocessed sendLater clip in Trash so re-dropping creates a fresh clip in the target folder", async () => {
    const d = libraryDb();
    const q = "e".repeat(64);
    const pathOnDisk = "/Volumes/Tiny Drive/FOOTAGE/failed-send.mp4";
    // simulate a sendLater clip that never finished uploading (state = 'processing', source_key = 'mac:...') and was deleted to Trash
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at) VALUES ('a_broken_trash', 'lib_a', 'video', 'failed-send', 'v_broken_trash', 'owner-a', 0, ?)").run(Date.now());
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, quick, mac_path, state, created_by, created_at) VALUES ('v_broken_trash', 'a_broken_trash', 1, 'mac:v_broken_trash', ?, ?, ?, ?, 'processing', 'owner-a', 0)").run(clip.size, `mac:${q}`, q, pathOnDisk);
    const res = await post({ ...clip, name: "failed-send.mp4", path: pathOnDisk, quick: q, collectionId: "col_drop" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { assetId?: string; versionId?: string };
    expect(body.assetId).toBeTruthy();
    expect(body.assetId).not.toBe("a_broken_trash");
    expect(body.versionId).toBeTruthy();
    expect(d.prepare("SELECT 1 FROM collection_items WHERE collection_id = 'col_drop' AND asset_id = ?").get(body.assetId!)).toBeTruthy();
  });

  it("is refused to someone who isn't in the library", async () => {
    expect((await post({ ...clip, quick: "c".repeat(64) }, "stranger")).status).toBe(404);
  });
});

describe("a file marked Blur faces, indexed on its Mac", () => {
  it("is handed to Face Blur, and gets no plain proxy: its blurred copy is the proxy (docs/face-blur-intake-prd.md)", async () => {
    const { indexOnMac } = await import("./on-mac");
    const { pairDevice } = await import("../lib/devices");
    const { onEvent } = await import("../lib/events");
    libraryDb()
      .prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_blur', 'owner-a', 'B', 'local', ?, 0)")
      .run(JSON.stringify({ upload: "none", blurFaces: true, proxy: true, describe: false, transcribe: false }));
    const mac = pairDevice("owner-a", "Tiny Mac").device;
    const heard: string[] = [];
    onEvent("library.version.blur", (e) => heard.push(e.versionId));
    const proxyOf = (versionId: string) => libraryDb().prepare("SELECT 1 FROM jobs WHERE version_id = ? AND kind = 'proxy'").get(versionId);
    const at = (n: number) => ({ ...clip, name: `take-${n}.mp4`, path: `/Volumes/Tiny Drive/FOOTAGE/take-${n}.mp4`, quick: String(n).repeat(64).slice(0, 64), device: mac.id, frames: [] });
    const yes = await indexOnMac("lib_blur", "owner-a", { ...at(1), blur: "yes" });
    if (!("versionId" in yes)) throw new Error("not indexed");
    expect(heard).toEqual([yes.versionId]);
    expect(proxyOf(yes.versionId)).toBeTruthy();
    // kept as filmed: as any file, its proxy made on that Mac
    const no = await indexOnMac("lib_blur", "owner-a", { ...at(2), blur: "no" });
    if (!("versionId" in no)) throw new Error("not indexed");
    expect(heard).toEqual([yes.versionId]);
    expect(proxyOf(no.versionId)).toBeTruthy();
  });
});

describe("the add sheet's processing, indexed on its Mac", () => {
  it("Skip processing makes no proxy where the library makes them; Generate proxies makes one where it doesn't", async () => {
    const { indexOnMac } = await import("./on-mac");
    const { pairDevice } = await import("../lib/devices");
    const lib = (id: string, proxy: boolean) =>
      libraryDb()
        .prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, 'owner-a', 'P', 'local', ?, 0)")
        .run(id, JSON.stringify({ upload: "none", proxy, describe: false, transcribe: false }));
    lib("lib_proxy_on", true);
    lib("lib_proxy_off", false);
    const mac = pairDevice("owner-a", "Tiny Mac").device;
    const proxyOf = (versionId: string) => libraryDb().prepare("SELECT 1 FROM jobs WHERE version_id = ? AND kind = 'proxy'").get(versionId);
    const at = (n: number) => ({ ...clip, name: `shot-${n}.mp4`, path: `/Volumes/Tiny Drive/CARD/shot-${n}.mp4`, quick: String(n + 4).repeat(64).slice(0, 64), device: mac.id, frames: [] });
    const skipped = await indexOnMac("lib_proxy_on", "owner-a", { ...at(1), proxy: "no" });
    if (!("versionId" in skipped)) throw new Error("not indexed");
    expect(proxyOf(skipped.versionId)).toBeUndefined();
    const asked = await indexOnMac("lib_proxy_off", "owner-a", { ...at(2), proxy: "yes" });
    if (!("versionId" in asked)) throw new Error("not indexed");
    expect(proxyOf(asked.versionId)).toBeTruthy();
    // no answer: the library's setting, as before
    const plain = await indexOnMac("lib_proxy_off", "owner-a", at(3));
    if (!("versionId" in plain)) throw new Error("not indexed");
    expect(proxyOf(plain.versionId)).toBeUndefined();
  });

  it("the server keeping no proxy (Originals alone): a clip still gets its proxy, for that Mac to keep; where Upload sends proxies its send makes it", async () => {
    const { indexOnMac } = await import("./on-mac");
    const { pairDevice } = await import("../lib/devices");
    const { keepsProxy } = await import("../work/library-package");
    const { versionUpload } = await import("./db");
    for (const [id, upload] of [["lib_keeps_none", "originals"], ["lib_sends_proxies", "proxies"]])
      libraryDb()
        .prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, 'owner-a', 'K', 'local', ?, 0)")
        .run(id, JSON.stringify({ upload, proxy: true, describe: false, transcribe: false }));
    const mac = pairDevice("owner-a", "Tiny Mac 2").device;
    const proxyOf = (versionId: string) => libraryDb().prepare("SELECT 1 FROM jobs WHERE version_id = ? AND kind = 'proxy'").get(versionId);
    const at = (n: number) => ({ ...clip, name: `kept-${n}.mp4`, path: `/Volumes/Tiny Drive/CARD/kept-${n}.mp4`, quick: String(n + 2).repeat(64).slice(0, 64), device: mac.id, frames: [] });
    const kept = await indexOnMac("lib_keeps_none", "owner-a", at(6));
    if (!("versionId" in kept)) throw new Error("not indexed");
    expect(proxyOf(kept.versionId)).toBeTruthy();
    expect(keepsProxy(versionUpload(kept.versionId))).toBe(true); // made there and kept there: the server takes none
    const sent = await indexOnMac("lib_sends_proxies", "owner-a", at(7));
    if (!("versionId" in sent)) throw new Error("not indexed");
    expect(proxyOf(sent.versionId)).toBeUndefined();
  });

  it("parses optional audio metadata and transcribes spoken audio while skipping songs, short SFX, silent videos, and legacy metadata-less audio", async () => {
    const { indexOnMac, parseOnMac } = await import("./on-mac");
    libraryDb()
      .prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_audio_tx', 'owner-a', 'Audio', 'local', ?, 0)")
      .run(JSON.stringify({ upload: "none", proxy: false, describe: false, transcribe: true }));

    const parsed = parseOnMac({
      name: "interview.wav",
      path: "/Volumes/Tiny Drive/Voice/interview.wav",
      size: 500_000,
      quick: "a".repeat(64),
      duration: 45,
      audioCodec: "PCM_S16LE",
      hasAudio: true,
      mediaKind: "audio",
      frames: [],
    });
    expect(typeof parsed).toBe("object");
    if (typeof parsed === "string") throw new Error(parsed);
    expect(parsed.audioCodec).toBe("pcm_s16le");
    expect(parsed.hasAudio).toBe(true);
    expect(parsed.mediaKind).toBe("audio");

    const hasTx = (versionId: string) => !!libraryDb().prepare("SELECT 1 FROM jobs WHERE version_id = ? AND kind = 'transcribe'").get(versionId);
    const probeOf = (versionId: string) => JSON.parse((libraryDb().prepare("SELECT probe FROM asset_versions WHERE id = ?").get(versionId) as { probe: string }).probe) as { acodec: string };

    // Spoken audio with audioCodec is transcribed and stores probe.acodec
    const voice = await indexOnMac("lib_audio_tx", "owner-a", parsed);
    if (!("versionId" in voice)) throw new Error("not indexed");
    expect(probeOf(voice.versionId).acodec).toBe("pcm_s16le");
    expect(hasTx(voice.versionId)).toBe(true);

    // Song in a Music folder with audioCodec is classified as music and NOT transcribed
    const song = await indexOnMac("lib_audio_tx", "owner-a", {
      ...parsed,
      name: "track-01.mp3",
      path: "/Volumes/Tiny Drive/Music/track-01.mp3",
      quick: "b".repeat(64),
      audioCodec: "mp3",
      duration: 180,
    });
    if (!("versionId" in song)) throw new Error("not indexed");
    expect(hasTx(song.versionId)).toBe(false);

    // Short sound effect with audioCodec is classified as effect and NOT transcribed
    const sfx = await indexOnMac("lib_audio_tx", "owner-a", {
      ...parsed,
      name: "whoosh.wav",
      path: "/Volumes/Tiny Drive/SFX/whoosh.wav",
      quick: "c".repeat(64),
      duration: 2,
    });
    if (!("versionId" in sfx)) throw new Error("not indexed");
    expect(hasTx(sfx.versionId)).toBe(false);

    // Legacy audio drop without audio metadata keeps backward-compatible behavior (no transcribe)
    const legacyAudio = await indexOnMac("lib_audio_tx", "owner-a", {
      name: "memo.wav",
      path: "/Volumes/Tiny Drive/Voice/memo.wav",
      size: 400_000,
      quick: "d".repeat(64),
      duration: 45,
      frames: [],
    });
    if (!("versionId" in legacyAudio)) throw new Error("not indexed");
    expect(hasTx(legacyAudio.versionId)).toBe(false);

    // Explicitly silent video (hasAudio: false) is NOT transcribed, while legacy video (hasAudio omitted) IS transcribed
    const silentVideo = await indexOnMac("lib_audio_tx", "owner-a", {
      ...clip,
      name: "timelapse.mp4",
      path: "/Volumes/Tiny Drive/CARD/timelapse.mp4",
      quick: "e".repeat(64),
      hasAudio: false,
      frames: [],
    });
    if (!("versionId" in silentVideo)) throw new Error("not indexed");
    expect(hasTx(silentVideo.versionId)).toBe(false);

    const legacyVideo = await indexOnMac("lib_audio_tx", "owner-a", {
      ...clip,
      name: "talking.mp4",
      path: "/Volumes/Tiny Drive/CARD/talking.mp4",
      quick: "f".repeat(64),
      frames: [],
    });
    if (!("versionId" in legacyVideo)) throw new Error("not indexed");
    expect(hasTx(legacyVideo.versionId)).toBe(true);
  });
});
