import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVars } from "../auth";

// Blur faces (P2.6): with it on, only a blurred render of a clip, and what is cut from it, is stored on or served by the
// server. Tiny Acrobatics films kids: their originals stay on the owner's computers, pictures included.
const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "blur-faces-"));
process.env.DATA_DIR = dir;
process.env.LIBRARY_DISK_RESERVE_GB = "0";
writeFileSync(
  path.join(dir, "workspaces.json"),
  JSON.stringify({
    workspaces: [
      {
        id: "tinyacrobatics",
        name: "Tiny Acrobatics",
        plan: "team",
        createdAt: 0,
        members: [
          { username: "tinyacrobatics", role: "owner", ai: "own", budgetUsd: 0, joinedAt: 0 },
          { username: "sam", role: "member", ai: "own", budgetUsd: 0, joinedAt: 0, workspaces: ["ws_kids"] },
        ],
      },
    ],
    invites: [],
    spend: {},
  }),
);

// a workspace of the owner's with two libraries (the newer one has Blur faces), written before anything reads the list
mkdirSync(path.join(dir, "workshop", "projects"), { recursive: true });
for (const [id, at] of [["ws_kids", 0], ["ws_two", 1]] as const)
  writeFileSync(path.join(dir, "workshop", "projects", `${id}.json`), JSON.stringify({ id, owner: "tinyacrobatics", name: id, createdAt: at, updatedAt: at }));

const { sessionCookieFor } = await import("../auth");
const { fileBlur, keepsOnlyOriginals, libraryDb, playOf, versionUpload } = await import("./db");
const { libraryApp, serveGate, mediaFile } = await import("./routes");
const { shareApp, publicShareApp } = await import("./shares");
const { blurAtIntake, mayGoPublic, mayKeepAsFilmed, mayLeave, mayReceive, mayServe, REFUSED_BLUR, REFUSED_COPY, REFUSED_NO_MAIN, REFUSED_NOT_BLURRED, workspaceLibrary } = await import("./upload-gate");
const { macFrames, dropHeldCopy, dropMacFrames, noPicture, putSprite, putThumb, strayStrips, holdStills, HELD_STILLS_BYTES, HELD_STILLS_MS } = await import("./on-mac");
const { versionSource } = await import("./access");
const { lightKey } = await import("../editor/reach");
const { useFile } = await import("../assistant-files");
const { pairDevice } = await import("../lib/devices");
const { toCard, CARD } = await import("./query");
const { acceptLibraryFile } = await import("../work/library-package");
const { createUser } = await import("../users");
const { Readable } = await import("node:stream");

createUser("tinyacrobatics", "secret-tiny-acrobatics");
createUser("sam", "secret-sam-acrobatics");
// the owner's own Mac: the only sender whose blurred render counts
const PAIRED = pairDevice("tinyacrobatics", "Tiny Mac");
const MAC = PAIRED.device.id;
/** The computer signs in as itself (its device token): the only way a blurred render is declared. */
const SIGNED = { authorization: `Bearer ${PAIRED.token}` };
afterAll(() => {
  delete process.env.LIBRARY_DISK_RESERVE_GB;
  rmSync(dir, { recursive: true, force: true });
});

const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: c.req.header("x-as") ?? "tinyacrobatics", role: "user" } as never);
  return next();
});
app.route("/api/library", libraryApp);
app.route("/api/library", shareApp);
app.route("/api/library", publicShareApp);

const d = libraryDb();
const lib = (id: string, settings: Record<string, unknown>) =>
  d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, 'tinyacrobatics', 'L', 'local', ?, 0)").run(id, JSON.stringify({ proxy: false, describe: true, embed: false, ...settings }));
// lib_kids has Upload=all + Blur faces on; lib_kids_off has Upload=none + Blur faces on; lib_plain has Upload=all without Blur faces
lib("lib_kids", { upload: "all", blurFaces: true, projectId: "ws_kids" });
lib("lib_kids_off", { upload: "none", blurFaces: true });
lib("lib_plain", { upload: "all" });

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]).toString("base64");
const json = (body: unknown, who?: string): RequestInit => ({ method: "POST", headers: { "content-type": "application/json", ...(who ? { "x-as": who } : {}) }, body: JSON.stringify(body) });
const onMac = (library: string, name: string, extra: Record<string, unknown> = {}) =>
  app.request(`/api/library/${library}/on-mac`, json({ name, path: `/Volumes/Tiny Footage/${name}`, size: 1000 + name.length, quick: sha(`q:${name}`), thumb: JPEG, sprite: JPEG, frames: [JPEG, JPEG, JPEG, JPEG], ...extra }));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const body = async (r: Response | Promise<Response>): Promise<any> => (await r).json();
const vOf = (assetId: string) => (d.prepare("SELECT current_version_id AS v FROM assets WHERE id = ?").get(assetId) as { v: string }).v;
const pictures = (versionId: string) => (d.prepare("SELECT kind FROM derivatives WHERE version_id = ? ORDER BY kind").all(versionId) as { kind: string }[]).map((r) => r.kind);
/** A computer (`device`, the owner's Mac by default) sends its blurred render of the original with full SHA-256 `of`: start, bytes, finish. */
async function sendBlurred(library: string, name: string, bytes: string, of: string, device = MAC, signed: Record<string, string> = SIGNED): Promise<{ status: number; versionId?: string; assetId?: string; message?: string }> {
  const start = json({ filename: name, size: bytes.length, fromPath: `/Volumes/Tiny Footage/- BLURRED/${name}`, fromDevice: device, blurredOf: of });
  const r = await app.request(`/api/library/${library}/uploads`, { ...start, headers: { ...(start.headers as Record<string, string>), ...signed } });
  if (r.status !== 201) return { status: r.status, message: (await body(r)).message };
  const { id } = (await r.json()) as { id: string };
  expect((await app.request(`/api/library/uploads/${id}`, { method: "PATCH", headers: { "upload-offset": "0", "content-length": String(bytes.length) }, body: bytes })).status).toBe(204);
  const done = await app.request(`/api/library/uploads/${id}/finish`, { method: "POST" });
  const got = (await done.json()) as { assetId?: string; versionId?: string; message?: string };
  return { status: done.status, ...got, versionId: got.versionId ?? (got.assetId ? vOf(got.assetId) : undefined) };
}

describe("settings: toggling Blur faces never resets Upload; member still can't change library settings", () => {
  it("keeps the user's chosen Upload when Blur faces toggles on or off", async () => {
    lib("lib_set", { upload: "all" });
    const patch = (settings: Record<string, unknown>, who?: string) =>
      app.request("/api/library/lib_set", { method: "PATCH", headers: { "content-type": "application/json", ...(who ? { "x-as": who } : {}) }, body: JSON.stringify({ settings }) });
    expect((await body(await patch({ blurFaces: true }))).settings).toMatchObject({ blurFaces: true, upload: "all" });
    for (const upload of ["originals", "all", "none", "proxies"]) expect((await body(await patch({ upload }))).settings, upload).toMatchObject({ upload });
    expect((await patch({ blurFaces: false }, "sam")).status).toBe(404);
    await patch({ upload: "all" });
    const off = (await body(await patch({ blurFaces: false }))).settings;
    expect([!!off.blurFaces, off.upload]).toEqual([false, "all"]);
    expect((await body(await patch({ blurFaces: true, upload: "originals" }))).settings).toMatchObject({ blurFaces: true, upload: "originals" });
    expect((await body(await patch({ blurFaces: false, upload: "all" }))).settings).toMatchObject({ upload: "all" });
  });
});

describe("uploads and job files follow the chosen Upload setting with no Blur faces blockers", () => {
  it("mayReceive follows stored Upload under Blur faces; mayLeave and mayGoPublic are always ok", () => {
    const into = { id: "lib_kids" };
    for (const origin of ["person", "computer", "phone"] as const) {
      expect(mayReceive("original", into, origin).ok).toBe(true);
      expect(mayReceive("proxy", into, origin).ok).toBe(true);
      expect(mayReceive("derivative", into, origin).ok).toBe(true);
      expect(mayReceive("serving", into, origin).ok).toBe(true);
    }
    expect(mayReceive("data", into, "computer").ok).toBe(true);
    expect(mayReceive("held", into, "computer").ok).toBe(true);
    // under Upload=none, non-phone originals and proxies are refused by Upload=none (not blur)
    expect(mayReceive("original", { id: "lib_kids_off" }, "computer").ok).toBe(false);
    expect(mayReceive("original", { id: "lib_kids_off" }, "phone").ok).toBe(true);
    expect(mayReceive("original", { id: "lib_plain" }, "person").ok).toBe(true);
    expect(mayLeave("lib_kids", {}).ok).toBe(true);
    expect(mayLeave("lib_plain", {}).ok).toBe(true);
    expect(mayGoPublic("any").ok).toBe(true);
    // keep unused exported constants referenced cleanly
    expect([REFUSED_BLUR, REFUSED_COPY, REFUSED_NO_MAIN, REFUSED_NOT_BLURRED].every(Boolean)).toBe(true);
  });

  it("an upload's start accepts browser, phone, Mac, and 720p copy uploads without blur refusals", async () => {
    const start = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
      app.request("/api/library/lib_kids/uploads", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ filename: "Handstand.mp4", size: 4, ...body }) });
    expect((await start({})).status).toBe(201);
    expect((await start({}, { cookie: sessionCookieFor("tinyacrobatics", true)!, "x-ct-origin": "phone" })).status).toBe(201);
    expect((await start({ fromPath: "/Volumes/Tiny Footage/Handstand.mp4", fromDevice: "mac-1" })).status).toBe(201);
    const probe = { duration: 3, width: 1280, height: 720, fps: 30, rotation: 0, format: "mov", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" };
    expect((await start({ quick: sha("q"), proxy: { size: 9, probe, sha256: sha("p") } }, { cookie: sessionCookieFor("tinyacrobatics", true)!, "x-ct-origin": "phone" })).status).toBe(201);
  });

  it("indexed in place from the Mac: its card picture, strip, and description frames are kept, and the card says Not blurred yet", async () => {
    const r = (await (await onMac("lib_kids", "Cartwheel.mov")).json()) as { assetId: string; versionId: string };
    expect(pictures(r.versionId)).toEqual(["sprite", "thumb"]);
    expect(existsSync(path.join(dir, "library", "mac-frames", r.versionId))).toBe(true);
    const stills = await macFrames(r.versionId);
    expect(stills).toHaveLength(4);
    await dropHeldCopy(r.versionId);
    await dropMacFrames(r.versionId);
    expect(await macFrames(r.versionId)).toHaveLength(0);
    // a card picture handed in later is taken too
    expect(await putThumb("lib_kids", r.versionId, JPEG)).toBe(true);
    const card = toCard(d.prepare(`SELECT ${CARD} FROM assets a JOIN asset_versions v ON v.id = a.current_version_id WHERE a.id = ?`).get(r.assetId) as never);
    expect(card).toMatchObject({ notBlurred: true });
    expect(card.thumbUrl).toBeDefined();
    expect(noPicture("lib_kids", "mac-1")).toEqual([]);
  });

  it("a computer's own job files: proxy, original, wave, thumb, and sprite are all accepted under Upload=all", async () => {
    const r = (await (await onMac("lib_kids", "Roll.mov")).json()) as { versionId: string };
    const job = Number((d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor, held_by) VALUES ('lib_kids', ?, 'send', 'running', 'tinyacrobatics', 'mac-1') RETURNING id").get(r.versionId) as { id: number }).id);
    for (const name of ["proxy", "original", "wave", "thumb", "sprite"]) {
      expect(await acceptLibraryFile(job, "mac-1", name, Readable.from([Buffer.from(name === "wave" ? "[1,2]" : "x")])), name).toBe(true);
    }
  });
});

describe("the blurred master: a version of its original's clip, linked on the full SHA-256", () => {
  it("a blurred render sent after its original is indexed joins that clip as its current version; pictures of it are kept", async () => {
    const ORIG = sha("Backflip original bytes");
    const orig = (await (await onMac("lib_kids", "Backflip.mov", { sha256: ORIG })).json()) as { assetId: string; versionId: string };
    expect(d.prepare("SELECT full_sha256 FROM asset_versions WHERE id = ?").get(orig.versionId)).toEqual({ full_sha256: ORIG });
    const b = await sendBlurred("lib_kids", "Backflip blurred.mp4", "blurred-bytes-1", ORIG);
    expect(b.status).toBe(200);
    const row = d.prepare("SELECT asset_id, blurred_of FROM asset_versions WHERE id = ?").get(b.versionId!) as { asset_id: string; blurred_of: string };
    expect(row).toEqual({ asset_id: orig.assetId, blurred_of: ORIG });
    expect(vOf(orig.assetId)).toBe(b.versionId);
    expect(mayLeave("lib_kids", { versionId: b.versionId! }).ok).toBe(true);
    expect(mayLeave("lib_kids", { versionId: orig.versionId }).ok).toBe(true);
    // the clip window tells the blurred copy from its original (Blurred | Original, ClipPanel.tsx)
    const { assetDetail } = await import("./search");
    const versions = assetDetail("lib_kids", orig.assetId, { role: "admin" })!.versions;
    expect(versions.map((v) => [v.id, !!v.blurred, v.of])).toEqual([[b.versionId, true, orig.versionId], [orig.versionId, false, undefined]]);
  });

  it("an original indexed after its blurred render files into the render's clip, and the render stays current", async () => {
    const ORIG = sha("Handstand original bytes");
    const b = await sendBlurred("lib_kids", "Handstand blurred.mp4", "blurred-bytes-2", ORIG);
    const asset = (d.prepare("SELECT asset_id FROM asset_versions WHERE id = ?").get(b.versionId!) as { asset_id: string }).asset_id;
    const orig = (await (await onMac("lib_kids", "Handstand.mov", { sha256: ORIG })).json()) as { assetId: string; versionId: string };
    expect(orig.assetId).toBe(asset);
    expect(vOf(asset)).toBe(b.versionId);
    expect(pictures(orig.versionId).filter((k) => k !== "thumb" && k !== "sprite")).toEqual([]);
  });
});

describe("serving and share links follow the chosen Upload setting without blur blockers", () => {
  it("serves blurred and unblurred clips under Upload=all, and refuses serving under Upload=none", async () => {
    const ORIG = sha("Split original bytes");
    const orig = (await (await onMac("lib_kids", "Split.mov", { sha256: ORIG })).json()) as { assetId: string; versionId: string };
    const plain = (await (await onMac("lib_kids", "Bridge.mov")).json()) as { versionId: string };
    const b = await sendBlurred("lib_kids", "Split blurred.mp4", "blurred-bytes-3", ORIG);
    expect((await mayServe({ id: "lib_kids", versionId: b.versionId! }, "original")).ok).toBe(true);
    expect((await serveGate(b.versionId!, "play", mediaFile(b.versionId!, "play")!)).ok).toBe(true);
    for (const v of [orig.versionId, plain.versionId]) {
      for (const kind of ["play", "source", "proxy", "thumb", "sprite"]) expect((await serveGate(v, kind, { key: "k" })).ok, `${v} ${kind}`).toBe(true);
      expect((await mayServe({ id: "lib_kids", versionId: v }, "proxy", { toComputer: true })).ok).toBe(true);
    }
    // under Upload Off nothing is handed out
    d.prepare("UPDATE asset_versions SET blurred_of = ? WHERE id = ?").run(ORIG, plain.versionId);
    d.prepare("UPDATE assets SET library_id = 'lib_kids_off' WHERE id = (SELECT asset_id FROM asset_versions WHERE id = ?)").run(plain.versionId);
    expect((await mayServe({ id: "lib_kids_off", versionId: plain.versionId }, "original")).ok).toBe(false);
  });

  it("a share link includes both blurred renders and unblurred or kept-as-filmed clips", async () => {
    const ORIG = sha("Pike original bytes");
    const orig = (await (await onMac("lib_kids", "Pike.mov", { sha256: ORIG })).json()) as { assetId: string; versionId: string };
    const plain = (await (await onMac("lib_kids", "Tuck.mov")).json()) as { assetId: string; versionId: string };
    const b = await sendBlurred("lib_kids", "Pike blurred.mp4", "blurred-bytes-4", ORIG);
    const link = async (assetId: string) => ((await (await app.request("/api/library/lib_kids/shares", json({ target: { kind: "asset", id: assetId }, scope: "download" }))).json()) as { token: string }).token;
    const good = await link(orig.assetId);
    expect((await app.request(`/api/library/s/${good}/media/${b.versionId}/play`)).status).toBe(200);
    const unblurred = await link(plain.assetId);
    expect(((await body(app.request(`/api/library/s/${unblurred}`))).items as { id: string }[]).map((i) => i.id)).toEqual([plain.assetId]);
    const kept = (await body(onMac("lib_kids", "Kept talk.mov", { blur: false }))) as { assetId: string; versionId: string };
    expect(mayGoPublic(kept.versionId).ok).toBe(true);
    const keptToken = await link(kept.assetId);
    expect(((await body(app.request(`/api/library/s/${keptToken}`))).items as { id: string }[]).map((i) => i.id)).toEqual([kept.assetId]);
  });
});

describe("blurredOf declaration trusts only the library owner's signed computer, without blocking other uploads", () => {
  it("ignores blurredOf from a browser or another device while still accepting the upload under Upload=all", async () => {
    const OF = sha("Lunge original");
    const fromBrowser = await app.request("/api/library/lib_kids/uploads", json({ filename: "Lunge browser.mp4", size: 4, blurredOf: OF }));
    expect(fromBrowser.status).toBe(201);
    const browserId = ((await fromBrowser.json()) as { id: string }).id;
    expect(d.prepare("SELECT blurred_of FROM uploads WHERE id = ?").get(browserId)).toEqual({ blurred_of: null });
    const member = pairDevice("sam", "Sam Mac");
    const r2 = await app.request("/api/library/lib_kids/uploads", {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": "sam", authorization: `Bearer ${member.token}` },
      body: JSON.stringify({ filename: "Lunge blurred.mp4", size: 4, fromPath: "/Volumes/Sam/Lunge blurred.mp4", fromDevice: member.device.id, blurredOf: OF }),
    });
    expect(r2.status).toBe(404);
  });

  it("saveToLibrary under Upload=all stores into the library directly without blur blockers", async () => {
    const { saveToLibrary } = await import("./routes");
    const file = path.join(dir, "export.mp4");
    writeFileSync(file, "an-export-of-footage");
    const plain = (await (await onMac("lib_kids", "Source.mov")).json()) as { versionId: string };
    const saved = await saveToLibrary("tinyacrobatics", file, "Export.mp4", [plain.versionId], "lib_kids", false);
    expect(saved && "assetId" in saved, JSON.stringify(saved)).toBe(true);
    rmSync(file);
  });
});

describe("the public AI Editor prefers blurred renders when ready and never blocks while unblurred", () => {
  it("runs immediately on unblurred clips (queuing blur in background) and switches to the blurred render via playOf once present", async () => {
    const { createEdit, saveDraft, readStep } = await import("../editor/store");
    const { editLeaves, fileInReview, markStart, previewFile } = await import("../editor/preview");
    const { editFiles } = await import("../editor/reach");
    const { readMeta } = await import("../review");
    const ORIG = sha("Editor original bytes");
    const yes = (await body(onMac("lib_kids", "Editor take.mov", { sha256: ORIG }))) as { assetId: string; versionId: string };
    const no = (await body(onMac("lib_kids", "Editor talk.mov", { blur: false }))) as { assetId: string; versionId: string };
    const e = (await createEdit("tinyacrobatics", { name: "Tiny Acrobatics cut", sources: [yes.versionId, no.versionId] }, false, "ws_kids"))!;
    expect(e).toBeTruthy();
    // never blocks while unblurred
    expect(editLeaves(e.id, "")).toEqual({ ok: true, mark: "asFilmed" });
    const { buildPackage } = await import("../work/package");
    const job = { id: 1, kind: "preview", version_id: `${e.id}:`, actor: "tinyacrobatics", state: "running" } as never;
    await expect(buildPackage(job, { id: MAC, owner: "tinyacrobatics" })).resolves.toBeTruthy();
    // filing in Review works even before blur finishes
    const empty = { name: "Speaker", items: [] };
    const TIMELINE = { name: "v1", fps: 25, width: 1080, height: 1920, sources: {}, tracks: { V1: empty, V2: empty, A1: empty, A2: empty, A3: empty }, markers: [] } as never;
    mkdirSync(path.dirname(previewFile(e.id, "")), { recursive: true });
    writeFileSync(previewFile(e.id, ""), "a-rendered-cut");
    await expect(fileInReview(e, "", TIMELINE)).resolves.toBeUndefined();

    // once blurred render arrives, editLeaves marks blurred and editFiles / playOf prefer it
    const b = await sendBlurred("lib_kids", "Editor take blurred.mp4", "editor-blurred-bytes", ORIG);
    expect(editLeaves(e.id, "")).toEqual({ ok: true, mark: "asFilmed" }); // mixed yes(blurred) + no(asFilmed)
    const started = async (edit: typeof e) => {
      await saveDraft(edit.id, "v1", { timeline: { ...(TIMELINE as object), sources: Object.fromEntries(edit.sources.map((id) => [id, {}])) }, notes: [] } as never);
      const left = editLeaves(edit.id, "v1");
      if (left.ok) markStart(edit.id, "v1", left.mark);
    };
    const filed = async (edit: typeof e) => {
      mkdirSync(path.dirname(previewFile(edit.id, "v1")), { recursive: true });
      writeFileSync(previewFile(edit.id, "v1"), "a-rendered-cut");
      await fileInReview(edit, "v1", TIMELINE);
      const m = await readMeta(readStep(edit.id, "review")!["v1"]!.assetId);
      const v = m!.versions.at(-1)!;
      return { blurred: !!v.blurred, asFilmed: !!v.asFilmed };
    };
    const make = async (sources: string[]) => {
      const one = (await createEdit("tinyacrobatics", { name: "Tiny Acrobatics one", sources }, false, "ws_kids"))!;
      await started(one);
      return one;
    };
    expect(await filed(await make([yes.versionId, no.versionId]))).toEqual({ blurred: false, asFilmed: true });
    expect(await filed(await make([no.versionId]))).toEqual({ blurred: false, asFilmed: true });
    expect(await filed(await make([yes.versionId]))).toEqual({ blurred: true, asFilmed: false });

    // audio has no picture (blur === "no"); a video with dimensions under .m4a still classifies as blur === "yes"
    const song = (await body(onMac("lib_kids", "Song.m4a"))) as { versionId: string };
    expect(fileBlur(song.versionId)?.blur).toBe("no");
    const posing = (await body(onMac("lib_kids", "Not a song.m4a", { width: 1080, height: 1920 }))) as { versionId: string };
    expect(fileBlur(posing.versionId)?.blur).toBe("yes");
    expect(editLeaves((await createEdit("tinyacrobatics", { name: "Tiny Acrobatics posing", sources: [posing.versionId] }, false, "ws_kids"))!.id, "")).toEqual({ ok: true, mark: "asFilmed" });

    // what the AI Editor's worker is told of each Library source
    expect(fileBlur(yes.versionId)).toEqual({ blur: "yes", blurredVersionId: b.versionId });
    expect(fileBlur(no.versionId)).toEqual({ blur: "no", blurredVersionId: null });
    const files = editFiles(e.id);
    expect(files.find((f) => f.id === yes.versionId)?.play).toBe(b.versionId);
    expect(files.find((f) => f.id === no.versionId)?.play).toBeUndefined();
    expect(playOf(yes.versionId)).toBe(b.versionId);
    expect(playOf(no.versionId)).toBe(no.versionId);
  });
});

describe("the workspace's library prefers one with Blur faces on, without blocking", () => {
  it("picks the newer library with Blur faces over the older one without", async () => {
    d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_two_old', 'tinyacrobatics', 'L', 'local', ?, 1)").run(JSON.stringify({ projectId: "ws_two", upload: "all" }));
    d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_two_new', 'tinyacrobatics', 'L', 'local', ?, 2)").run(JSON.stringify({ projectId: "ws_two", upload: "none", blurFaces: true }));
    expect(await workspaceLibrary("tinyacrobatics", "ws_two")).toBe("lib_two_new");
    expect(mayLeave(await workspaceLibrary("tinyacrobatics", "ws_two"), { blurred: false }).ok).toBe(true);
  });
});

describe("files stored before Blur faces was turned on remain accessible", () => {
  it("a stored original and its proxy stay reachable after Blur faces is turned on", async () => {
    lib("lib_late", { upload: "all", proxy: true });
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('a_late', 'lib_late', 'video', 'Late', 'v_late', 'tinyacrobatics', 0)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe) VALUES ('v_late', 'a_late', 1, 'k-late', 9, 'h', 'ready', 'tinyacrobatics', 0, ?)").run(JSON.stringify({ duration: 3, width: 3840, height: 2160, vcodec: "hevc", pixFmt: "yuv420p10le" }));
    d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('v_late', 'proxy', 'k-late-proxy', 1)").run();
    const row = { id: "v_late", source_key: "k-late", source_path: null, mac_path: null, mac_device: null, proxy: "k-late-proxy", library_id: "lib_late" };
    expect(lightKey(row)).toBe("k-late-proxy");
    d.prepare("UPDATE libraries SET settings = json_set(settings, '$.blurFaces', json('true'), '$.upload', 'proxies') WHERE id = 'lib_late'").run();
    expect(lightKey(row)).toBe("k-late-proxy");
    expect((await serveGate("v_late", "proxy", { key: "k-late-proxy", what: "proxy" })).ok).toBe(true);
    expect(d.prepare("SELECT storage_key FROM derivatives WHERE version_id = 'v_late'").get()).toEqual({ storage_key: "k-late-proxy" });
    expect(await versionSource("tinyacrobatics", "v_late")).toBeNull(); // no blob file on disk for synthetic key 'k-late'
  });
});

describe("a strip made again on the Mac (an old 16:9 strip)", () => {
  it("is asked for and kept for a clip not blurred too", async () => {
    lib("lib_strips", { upload: "all" });
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('a_strip', 'lib_strips', 'video', 'Strip', 'v_strip', 'tinyacrobatics', 0)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe, mac_path, mac_device) VALUES ('v_strip', 'a_strip', 1, 'mac:v_strip', 9, 'h', 'ready', 'tinyacrobatics', 0, ?, '/Volumes/Tiny Footage/Strip.mov', ?)").run(JSON.stringify({ duration: 3, width: 1080, height: 1920 }), MAC);
    d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('v_strip', 'sprite', 'k-old-strip', 1)").run();
    expect(strayStrips("lib_strips", MAC).map((x) => x.versionId)).toEqual(["v_strip"]);
    d.prepare("UPDATE libraries SET settings = json_set(settings, '$.blurFaces', json('true'), '$.upload', 'proxies') WHERE id = 'lib_strips'").run();
    expect(strayStrips("lib_strips", MAC).map((x) => x.versionId)).toEqual(["v_strip"]);
    expect(await putSprite("lib_strips", "v_strip", JPEG)).toBe(true);
  });

  it("asks for the strip and card picture of a blurred copy that became its clip's version with neither, and stops once it has them", () => {
    lib("lib_copy", { upload: "none" });
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('a_copy', 'lib_copy', 'video', 'Copy', 'v_copy', 'tinyacrobatics', 0)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe, mac_path, mac_device, blurred_of) VALUES ('v_copy', 'a_copy', 2, 'mac:v_copy', 9, 'h2', 'ready', 'tinyacrobatics', 0, ?, '/Volumes/Tiny Footage/Copy blurred.mp4', ?, ?)").run(JSON.stringify({ duration: 3, width: 1080, height: 1920 }), MAC, "a".repeat(64));
    expect(strayStrips("lib_copy", MAC)).toEqual([{ versionId: "v_copy", path: "/Volumes/Tiny Footage/Copy blurred.mp4", thumb: true }]);
    d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes, cell_w, cell_h) VALUES ('v_copy', 'sprite', 'k-strip', 1, 144, 256), ('v_copy', 'thumb', 'k-thumb', 1, NULL, NULL)").run();
    expect(strayStrips("lib_copy", MAC)).toEqual([]);
  });
});

describe("the chat dock under Blur faces", () => {
  it("a dropped file is kept as filmed: it becomes a Caption Studio project, and in the Media Library it is marked no", async () => {
    const id = "0b5e7f3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    const at = path.join(dir, "assistant", "files", "tinyacrobatics", id);
    mkdirSync(at, { recursive: true });
    writeFileSync(path.join(at, "file"), "chat-drop-original");
    writeFileSync(path.join(at, "meta.json"), JSON.stringify({ id, name: "Drop.mov", mime: "video/quicktime", size: 18, at: Date.now() }));
    const user = { username: "tinyacrobatics", role: "user", cloud: false, off: [] } as never;
    expect(await useFile(user, id, "captions")).toMatchObject({ to: "captions" });
    process.env.CT_LOCAL = "1";
    try {
      const into = await useFile(user, id, "library");
      expect(d.prepare("SELECT blur FROM assets WHERE id = ?").get(into.id)).toEqual({ blur: "no" });
    } finally {
      delete process.env.CT_LOCAL;
    }
    const { saveToLibrary } = await import("./routes");
    const file = path.join(dir, "chat-drop.mov");
    writeFileSync(file, "chat-drop-kept-as-filmed");
    const saved = await saveToLibrary("tinyacrobatics", file, "Chat drop.mov", [], "lib_kids", true, undefined, { blur: "no" });
    expect(saved && "assetId" in saved, JSON.stringify(saved)).toBe(true);
    const { assetId, versionId } = saved as { assetId: string; versionId: string };
    expect(d.prepare("SELECT blur FROM assets WHERE id = ?").get(assetId)).toEqual({ blur: "no" });
    expect(mayLeave("lib_kids", { versionId }).ok).toBe(true);
    const card = toCard(d.prepare(`SELECT ${CARD} FROM assets a JOIN asset_versions v ON v.id = a.current_version_id WHERE a.id = ?`).get(assetId) as never);
    expect(card).toMatchObject({ blur: "no" });
    expect(card.notBlurred).toBeUndefined();
    const cardOf = () => toCard(d.prepare(`SELECT ${CARD} FROM assets a JOIN asset_versions v ON v.id = a.current_version_id WHERE a.id = ?`).get(assetId) as never);
    d.prepare("INSERT OR REPLACE INTO derivatives (version_id, kind, storage_key, bytes) VALUES (?, 'thumb', 'k-pic', 100)").run(versionId);
    expect(cardOf().thumbUrl).toContain("v=100");
    d.prepare("UPDATE derivatives SET bytes = 200 WHERE version_id = ? AND kind = 'thumb'").run(versionId);
    expect(cardOf().thumbUrl).toContain("v=200");
    rmSync(file);
  });
});

describe("each file's blur answer, set at intake or changed later", () => {
  const blurOf = (assetId: string) => (d.prepare("SELECT blur FROM assets WHERE id = ?").get(assetId) as { blur: string | null }).blur;

  it("an import nobody answered for is stored null and reads its library's Blur faces: yes there, no elsewhere", async () => {
    const yesFile = await body(onMac("lib_kids", "Intake take.mov"));
    const plain = await body(onMac("lib_plain", "Intake plain.mov"));
    expect([blurOf(yesFile.assetId), blurOf(plain.assetId)]).toEqual([null, null]);
    expect([fileBlur(yesFile.versionId)?.blur, fileBlur(plain.versionId)?.blur]).toEqual(["yes", "no"]);
    expect(blurOf((await body(onMac("lib_plain", "Ticked.mov", { blur: true }))).assetId)).toBe("yes");
  });

  it("anyone with write access can set blur:false or blur:true at intake, and Finals default to blur:'no'", async () => {
    createUser("tinyadmin", "secret-tiny-admin", { role: "admin" });
    expect([mayKeepAsFilmed("tinyacrobatics", "lib_kids"), mayKeepAsFilmed("tinyadmin", "lib_kids"), mayKeepAsFilmed("sam", "lib_kids")]).toEqual([true, true, true]);
    expect(blurAtIntake("tinyacrobatics", "lib_kids", false)).toBe("no");
    expect(blurAtIntake("tinyadmin", "lib_kids", false)).toBe("no");
    expect(blurAtIntake("sam", "lib_kids", false)).toBe("no");
    expect(blurAtIntake("sam", "lib_kids", undefined)).toBeNull();
    expect(blurAtIntake("sam", "lib_plain", true)).toBe("yes");
    const finals = (await import("./finals")).finalsCollectionId("lib_kids");
    expect(blurAtIntake("tinyacrobatics", "lib_kids", undefined, finals)).toBe("no");
    expect(blurAtIntake("tinyacrobatics", "lib_kids", true, finals)).toBe("yes");
    expect(blurAtIntake("sam", "lib_kids", undefined, finals)).toBe("no");
    expect(blurAtIntake("tinyacrobatics", "lib_kids", undefined, "col_footage")).toBeNull();
    const { uploadFor } = await import("./upload-gate");
    libraryDb().prepare("UPDATE libraries SET settings = json_set(settings, '$.finalsUpload', 'proxies') WHERE id = 'lib_kids'").run();
    expect(uploadFor({ id: "lib_kids", collectionId: finals, blur: "no" })).toBe("proxies");
    libraryDb().prepare("UPDATE libraries SET settings = json_remove(settings, '$.finalsUpload') WHERE id = 'lib_kids'").run();
    const final = await body(onMac("lib_kids", "Final reel.mov", { collectionId: finals }));
    expect(blurOf(final.assetId)).toBe("no");
    expect(d.prepare("SELECT state FROM jobs WHERE version_id = ? AND kind = 'send'").get(final.versionId)).toEqual({ state: "queued" });
    expect(d.prepare("SELECT 1 FROM jobs WHERE version_id = ? AND kind = 'send'").get((await body(onMac("lib_kids", "Kept reel.mov", { blur: false }))).versionId)).toBeUndefined();
  });

  it("changing blur later queues Face Blur on 'yes' without deleting existing proxies", async () => {
    const { onEvent } = await import("../lib/events");
    const queued: string[] = [];
    onEvent("library.version.blur", (e) => void queued.push(e.versionId));
    const f = await body(onMac("lib_kids", "Changed later.mov"));
    expect(queued).toEqual([f.versionId]);
    queued.length = 0;
    const put = (blur: unknown, who?: string) =>
      app.request(`/api/library/lib_kids/assets/${f.assetId}/blur`, { method: "PUT", headers: { "content-type": "application/json", ...(who ? { "x-as": who } : {}) }, body: JSON.stringify({ blur }) });
    expect((await put("maybe")).status).toBe(400);
    expect(await body(put("no"))).toEqual({ blur: "no" });
    expect(blurOf(f.assetId)).toBe("no");
    expect(queued).toEqual([]);
    for (const kind of ["thumb", "sprite", "proxy"]) d.prepare("INSERT OR REPLACE INTO derivatives (version_id, kind, storage_key, bytes) VALUES (?, ?, ?, 1)").run(f.versionId, kind, `libraries/lib_kids/v/${f.versionId}/${kind}`);
    expect(await body(put("yes"))).toEqual({ blur: "yes" });
    expect(queued).toEqual([f.versionId]);
    // existing proxies and pictures are preserved (no destructive dropUnblurred)
    expect(pictures(f.versionId).filter((k) => ["thumb", "sprite", "proxy"].includes(k))).toEqual(["proxy", "sprite", "thumb"]);
  });
});

describe("held stills", () => {
  it("are dropped oldest first past their size, and after their time", async () => {
    const big = Buffer.alloc(HELD_STILLS_BYTES / 3);
    holdStills("v_h1", [big], 0);
    holdStills("v_h2", [big], 1);
    holdStills("v_h3", [big], 2);
    holdStills("v_h4", [big], 3); // past the size: v_h1 goes
    expect(await macFrames("v_h1")).toEqual([]);
    expect(await macFrames("v_h2")).toHaveLength(0); // expired by now (held at t=1)
    holdStills("v_h5", [Buffer.from(JPEG, "base64")]);
    expect(await macFrames("v_h5")).toHaveLength(1);
    await dropMacFrames("v_h5");
    expect(HELD_STILLS_MS).toBeGreaterThan(0);
  });
});

describe("Upload under Blur faces: versionUpload and sendsFromComputer follow stored Upload directly", () => {
  it("every version (blurred, kept as filmed, or awaiting blur) follows stored Upload directly", async () => {
    lib("lib_rows", { upload: "all", blurFaces: true });
    const ORIGINAL = sha("rows-original");
    const yes = await body(onMac("lib_rows", "Rows take.mov", { sha256: ORIGINAL }));
    const kept = await body(onMac("lib_rows", "Rows toy.mov"));
    d.prepare("UPDATE assets SET blur = 'no', blur_note = 'none' WHERE id = ?").run(kept.assetId);
    const blurred = await sendBlurred("lib_rows", "Rows take blurred.mp4", "rows-blurred-bytes", ORIGINAL);
    expect(blurred.status).toBe(200);
    const original = (d.prepare("SELECT id FROM asset_versions WHERE asset_id = ? AND blurred_of IS NULL").get(yes.assetId) as { id: string }).id;
    const rows = (upload: string) => {
      d.prepare("UPDATE libraries SET settings = json_set(settings, '$.upload', ?) WHERE id = 'lib_rows'").run(upload);
      return [versionUpload(blurred.versionId!), versionUpload(kept.versionId), versionUpload(original), keepsOnlyOriginals("lib_rows")];
    };
    expect(rows("originals")).toEqual(["originals", "originals", "originals", true]);
    expect(rows("proxies")).toEqual(["proxies", "proxies", "proxies", false]);
    expect(rows("all")).toEqual(["all", "all", "all", false]);
    expect(rows("none")).toEqual(["none", "none", "none", false]);
    const card = d.prepare(`SELECT ${CARD} FROM assets a JOIN asset_versions v ON v.id = a.current_version_id WHERE a.id = ?`).get(kept.assetId);
    expect(toCard(card as never)).toMatchObject({ blur: "no", blurNote: "none" });
  });

  it("the migration: legacy Blurred migration SQL still applies cleanly", async () => {
    const { MIGRATIONS } = await import("./schema");
    lib("lib_mig", { upload: "proxies", blurFaces: true, proxy: true });
    lib("lib_mig_plain", { upload: "proxies", proxy: true });
    d.exec(MIGRATIONS.find((m) => m.includes("'$.upload', 'originals'"))!);
    const stored = (id: string) => JSON.parse((d.prepare("SELECT settings FROM libraries WHERE id = ?").get(id) as { settings: string }).settings) as { upload: string; proxy: boolean };
    expect(stored("lib_mig")).toMatchObject({ upload: "originals", proxy: false });
    expect(stored("lib_mig_plain")).toMatchObject({ upload: "proxies", proxy: true });
    lib("lib_mig_off", { upload: "none", blurFaces: true, proxy: false });
    d.exec(MIGRATIONS.find((m) => m.includes("'$.upload', 'proxies'"))!);
    expect(stored("lib_mig")).toMatchObject({ upload: "proxies", proxy: true });
    expect(Math.abs(Number((stored("lib_mig") as { proxySince?: number }).proxySince) - Date.now())).toBeLessThan(60_000);
    expect(stored("lib_mig_plain")).toMatchObject({ upload: "proxies", proxy: true });
    expect(stored("lib_mig_off")).toMatchObject({ upload: "none", proxy: false });
  });

  it("followUpload queues send once for blur='no' clips and skips images under proxies-only", async () => {
    const { followUpload, sendsFromComputer } = await import("./derived");
    lib("lib_follow", { upload: "all", blurFaces: true });
    lib("lib_follow_off", { upload: "none", blurFaces: true });
    const jobs = (v: string) => (d.prepare("SELECT kind FROM jobs WHERE version_id = ? AND kind IN ('send', 'proxy') ORDER BY kind").all(v) as { kind: string }[]).map((j) => j.kind);
    const toy = await body(onMac("lib_follow", "Follow toy.mov"));
    followUpload(toy.versionId);
    expect(jobs(toy.versionId)).toEqual([]);
    d.prepare("UPDATE assets SET blur = 'no', blur_note = 'none' WHERE id = ?").run(toy.assetId);
    followUpload(toy.versionId);
    followUpload(toy.versionId);
    expect(jobs(toy.versionId)).toEqual(["send"]);
    const sent = d.prepare("SELECT from_path, mac_path FROM asset_versions WHERE id = ?").get(toy.versionId) as { from_path: string; mac_path: string };
    expect(sent.from_path).toBe(sent.mac_path);
    const off = await body(onMac("lib_follow_off", "Follow off.mov"));
    d.prepare("UPDATE assets SET blur = 'no', blur_note = 'none' WHERE id = ?").run(off.assetId);
    followUpload(off.versionId);
    expect(jobs(off.versionId)).toEqual([]);

    // sendsFromComputer follows stored Upload regardless of Blur faces
    lib("lib_blur_send_all", { upload: "all", blurFaces: true });
    lib("lib_blur_send_px", { upload: "proxies", blurFaces: true });
    lib("lib_blur_send_off", { upload: "none", blurFaces: true });
    expect(sendsFromComputer("lib_blur_send_all", "clip.mp4")).toBe(true);
    expect(sendsFromComputer("lib_blur_send_all", "clip.mp4", null, "no")).toBe(true);
    expect(sendsFromComputer("lib_blur_send_px", "clip.mp4")).toBe(true);
    expect(sendsFromComputer("lib_blur_send_px", "clip.mp4", null, "no")).toBe(true);
    expect(sendsFromComputer("lib_blur_send_off", "clip.mp4", null, "no")).toBe(false);
    // images have no proxy: under proxies-only, followUpload does not queue a no-op send; under all, it sends the original
    const imgPx = await body(onMac("lib_blur_send_px", "Slide.png"));
    d.prepare("UPDATE assets SET blur = 'no' WHERE id = ?").run(imgPx.assetId);
    followUpload(imgPx.versionId);
    expect(jobs(imgPx.versionId)).toEqual([]);
    const imgAll = await body(onMac("lib_blur_send_all", "Slide.png"));
    d.prepare("UPDATE assets SET blur = 'no' WHERE id = ?").run(imgAll.assetId);
    followUpload(imgAll.versionId);
    expect(jobs(imgAll.versionId)).toEqual(["send"]);
  });
});
