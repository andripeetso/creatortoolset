import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { AuthVars } from "../auth";
import type { Intake } from "../../contracts/library";
import { WORK_V, type TaskPackage } from "../../contracts/work";

/**
 * R13 (docs/media-library-proxies-prd.md): under Blur faces a file from a phone or a browser is taken and held. No one
 * plays, shares or downloads it; the main computer (the library owner's, with its Source media folder) pulls it into
 * Imports, and only then is it processed. Blurred: the held file is deleted. No faces, or kept as filmed: it stays as the
 * clip's uploaded original where Upload's Originals part is on, and is deleted where it is off. Nothing goes for its age.
 */
const root = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "held-"));
const dir = path.join(root, "data");
mkdirSync(dir);
process.env.DATA_DIR = dir;
process.env.LIBRARY_DISK_RESERVE_GB = "0";
// the team: the owner gave the member the workspace "kids-ws" (Settings → Team)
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
          { username: "sam", role: "member", ai: "own", budgetUsd: 0, joinedAt: 0, workspaces: ["kids-ws"] },
        ],
      },
    ],
    invites: [],
    spend: {},
  }),
);
mkdirSync(path.join(dir, "workshop", "projects"), { recursive: true });
for (const [id, at] of [["kids-ws", 0], ["second-ws", 1]] as const)
  writeFileSync(path.join(dir, "workshop", "projects", `${id}.json`), JSON.stringify({ id, owner: "tinyacrobatics", name: id, createdAt: at, updatedAt: at }));

// Face Blur's queue, stood in: what it says of each version (lib/plugin.ts DeviceJobSlot.preparing)
const blur = vi.hoisted(() => ({ jobs: [] as { versionId: string; running?: true; waiting?: true; failed?: true; error?: string }[] }));
vi.mock("../lib/plugin", async (real) => ({
  ...(await real<typeof import("../lib/plugin")>()),
  pluginDeviceJobs: () => [{ kind: "faceblur-intake", waits: () => false, claim: () => null, preparing: () => blur.jobs }],
}));

const { sessionCookieFor } = await import("../auth");
const { libraryDb, blobs } = await import("./db");
const { libraryApp, serveGate } = await import("./routes");
const { mayPull, mayReceive, mayServe, REFUSED_BLUR } = await import("./upload-gate");
const { heldFile, resumeHeld, settleHeld } = await import("./held");
const { versionSource } = await import("./access");
const { toCard, CARD } = await import("./query");
const { createUser, setOff } = await import("../users");
const { pairDevice, setDeviceWork, touchDevice } = await import("../lib/devices");
const { changeStorage } = await import("../devices-storage");
const { onEvent } = await import("../lib/events");
const { workApp, CLAIM_POLL } = await import("../work/routes");
const { client } = await import("../work/computer");
const { runTaskJob, taskFor, taskTick } = await import("../work/tasks");
const { recordCopy } = await import("../../editor-steps/blur-faces/copy");

CLAIM_POLL.holdMs = 0;
createUser("tinyacrobatics", "secret-tiny-acrobatics");
setOff(createUser("sam", "secret-sam-acrobatics"), []); // every tool on: the member may add to the workspace's Media Library
afterAll(() => {
  delete process.env.LIBRARY_DISK_RESERVE_GB;
  rmSync(root, { recursive: true, force: true });
});

const app = new Hono<{ Variables: AuthVars }>();
app.use("/api/library/*", async (c, next) => {
  c.set("user", { username: c.req.header("x-as") ?? "tinyacrobatics", role: "user", off: [], read: [] } as never);
  return next();
});
app.route("/api/library", libraryApp);
app.route("/api/devices/relay/work", workApp);

const d = libraryDb();
const LIB = "lib_kids";
d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, 'tinyacrobatics', 'L', 'local', ?, 0)").run(
  LIB,
  JSON.stringify({ upload: "originals", blurFaces: true, proxy: false, describe: false, embed: false, transcribe: false, projectId: "kids-ws" }),
);
// a second workspace whose library no computer has a Source media folder for
d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_two', 'tinyacrobatics', 'Two', 'local', ?, 1)").run(
  JSON.stringify({ upload: "originals", blurFaces: true, projectId: "second-ws" }),
);
const stored = (upload: string) => d.prepare("UPDATE libraries SET settings = json_set(settings, '$.upload', ?) WHERE id = ?").run(upload, LIB);

/** A computer of `owner` with a Source media folder for the workspace, and its worker. */
async function computer(owner: string, name: string) {
  const mac = pairDevice(owner, name);
  const media = path.join(root, "computers", name, "Source media");
  mkdirSync(media, { recursive: true });
  await changeStorage(owner, (st) => {
    st.folders.push({ id: `${owner}-media`, role: "footage", name: "Source media", origin: { host: mac.device.id, path: media }, make: true, createdAt: Date.now(), reach: {}, workspace: "kids-ws" });
  });
  const o = { server: "http://server.test", token: mac.token, beatMs: 20, fetch: (u: string, i?: RequestInit) => Promise.resolve(app.request(u, i)) };
  const c = client(o);
  const claim = async () => (await c.post<{ task?: TaskPackage }>("work/claim", { v: WORK_V, steps: [], tasks: ["library-save"] })).task;
  return {
    id: mac.device.id,
    imports: path.join(media, "Imports", new Date().toISOString().slice(0, 10)),
    online: () => {
      setDeviceWork(mac.device.id, { v: WORK_V, steps: [], tasks: ["library-save"] });
      touchDevice(mac.device.id);
    },
    claim,
    /** Its worker takes the next save and runs it. */
    takes: async () => {
      const t = await claim();
      if (!t) throw new Error("no save to take");
      return runTaskJob(t, c, o);
    },
  };
}
const main = await computer("tinyacrobatics", "Tiny Mac");
const sams = await computer("sam", "Sam Mac");

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const PHONE = { cookie: sessionCookieFor("tinyacrobatics", true)!, "x-ct-origin": "phone" };
const start = (body: Record<string, unknown>, headers: Record<string, string> = {}, lib = LIB) =>
  app.request(`/api/library/${lib}/uploads`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
type Done = { status: number; assetId?: string; versionId?: string; held?: boolean; libraryId?: string; duplicateOf?: string; message?: string };
/** An upload from a browser (or `headers`: the phone, a member): start, bytes, finish. */
async function upload(name: string, bytes: string, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}): Promise<Done> {
  const r = await start({ filename: name, size: bytes.length, ...extra }, headers);
  if (r.status !== 201) return { status: r.status, message: ((await r.json()) as { message?: string }).message };
  const { id, direct } = (await r.json()) as { id: string; direct?: unknown };
  expect(direct).toBeUndefined();
  const as = headers["x-as"] ? { "x-as": headers["x-as"] } : {};
  expect((await app.request(`/api/library/uploads/${id}`, { method: "PATCH", headers: { ...as, "upload-offset": "0", "content-length": String(bytes.length) }, body: bytes })).status).toBe(204);
  const done = await app.request(`/api/library/uploads/${id}/finish`, { method: "POST", headers: as });
  return { status: done.status, ...((await done.json()) as Omit<Done, "status">) };
}
const version = (id: string) =>
  d.prepare("SELECT held, source_key, state, mac_path, mac_device, from_path, quick, blurred_of FROM asset_versions WHERE id = ?").get(id) as {
    held: number | null; source_key: string; state: string; mac_path: string | null; mac_device: string | null; from_path: string | null; quick: string | null; blurred_of: string | null;
  };
const jobsOf = (versionId: string) => (d.prepare("SELECT kind FROM jobs WHERE version_id = ? ORDER BY kind").all(versionId) as { kind: string }[]).map((j) => j.kind);
/** Every file under the server's data folder holding exactly `text`. */
function onServer(text: string): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const f = path.join(p, e.name);
      if (e.isDirectory()) walk(f);
      else if (statSync(f).size === Buffer.byteLength(text) && readFileSync(f, "utf8") === text) out.push(f);
    }
  };
  walk(dir);
  return out;
}
const intake = async (assets?: string[], who?: string) =>
  ((await (await app.request(`/api/library/${LIB}/intake${assets ? `?assets=${assets.join(",")}` : ""}`, { headers: who ? { "x-as": who } : {} })).json()) as { items: Intake[] }).items;
const one = async (assetId: string) => (await intake([assetId]))[0]!;
const keptAsFilmed = (assetId: string, blur = "no") =>
  app.request(`/api/library/${LIB}/assets/${assetId}/blur`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ blur }) });
/** The main computer's blurred copy of `versionId` recorded, as Face Blur records it (editor-steps/blur-faces copy.ts). */
async function blurred(versionId: string, name: string) {
  const original = (d.prepare("SELECT sha256 FROM asset_versions WHERE id = ?").get(versionId) as { sha256: string }).sha256;
  const r = await recordCopy(LIB, "tinyacrobatics", main.id, { path: path.join(main.imports, "Blurred", `${name} blurred.mp4`), size: 77 + name.length, quick: sha(`blurred:${name}`) }, original);
  await vi.waitFor(() => expect(version(versionId).held).toBeNull());
  return r as { assetId: string; versionId: string };
}
const asked: string[] = [];
onEvent("library.version.blur", (e) => void asked.push(e.versionId));

describe("the gate: Blur faces never holds or refuses uploads; stored Upload decides", () => {
  it("mayReceive follows stored Upload under Blur faces with no blur refusals", () => {
    for (const upload of ["none", "proxies", "originals", "all"] as const) {
      stored(upload);
      expect(mayReceive("original", { id: LIB }, "person").ok, `person original ${upload}`).toBe(upload !== "none");
      expect(mayReceive("original", { id: LIB }, "phone").ok, `phone original ${upload}`).toBe(true);
      expect(mayReceive("original", { id: LIB }, "computer").ok, `computer original ${upload}`).toBe(upload === "originals" || upload === "all");
      expect(mayReceive("proxy", { id: LIB }, "phone").ok, `phone proxy ${upload}`).toBe(true);
      expect(mayReceive("proxy", { id: LIB }, "computer").ok, `computer proxy ${upload}`).toBe(upload === "proxies" || upload === "all");
      expect(mayReceive("derivative", { id: LIB }, "person").ok, `derivative ${upload}`).toBe(true);
    }
    stored("originals");
  });

  it("uploads proceed even when no computer has a Source media folder for the library", async () => {
    const r = await start({ filename: "Nowhere.mp4", size: 4 }, {}, "lib_two");
    expect(r.status).toBe(201);
  });

  it("a browser's file is stored directly under Upload=originals, playable, servable, and never held", async () => {
    const bytes = "tiny acrobatics handstand, as filmed";
    const up = await upload("Handstand.mp4", bytes);
    expect(up).toMatchObject({ status: 200, assetId: expect.any(String), versionId: expect.any(String) });
    expect(up.held).toBeUndefined();
    const v = up.versionId!;
    const key = `libraries/${LIB}/v/${v}/source`;
    expect(version(v)).toMatchObject({ held: null, source_key: key });
    expect(existsSync(heldFile(v))).toBe(false);
    expect(readFileSync(await blobs.localCopy(key), "utf8")).toBe(bytes);
    expect(jobsOf(v)).toContain("probe");
    expect((await serveGate(v, "source", { key, what: "original" })).ok).toBe(true);
    expect((await mayServe({ id: LIB, versionId: v }, "original", { toComputer: true })).ok).toBe(true);
    expect(await versionSource("tinyacrobatics", v)).toBeTruthy();
    const card = toCard(d.prepare(`SELECT ${CARD} FROM assets a JOIN asset_versions v ON v.id = a.current_version_id WHERE a.id = ?`).get(up.assetId!) as never);
    expect(card.held).toBeUndefined();
    expect(await intake()).toEqual([]);
    // the same file again is still deduped
    expect(await upload("Handstand copy.mp4", bytes)).toMatchObject({ status: 200, duplicateOf: up.assetId });
  });

  it("legacy held files on disk still settle and clean up cleanly via resumeHeld and settleHeld", async () => {
    // orphan held file with no matching version is removed by resumeHeld
    mkdirSync(path.dirname(heldFile("no-such-version")), { recursive: true });
    writeFileSync(heldFile("no-such-version"), "left by a clip removed while the server was off");
    await resumeHeld();
    expect(existsSync(heldFile("no-such-version"))).toBe(false);
    // a normal unheld version is a no-op for settleHeld and mayPull
    const up = await upload("PlainLegacy.mp4", "plain unheld bytes");
    expect(await settleHeld(up.versionId!)).toBeNull();
    expect(mayPull(up.versionId!).ok).toBe(false);
    // unused helpers kept referenced cleanly
    expect([REFUSED_BLUR, main.id, sams.id, asked, blur, one, keptAsFilmed, blurred, onServer, taskFor, taskTick, recordCopy].length).toBeGreaterThan(0);
  });
});

describe("R10: what the iPhone app's upload does under each stored Upload, Blur faces on", () => {
  const probe = { duration: 3, width: 1280, height: 720, fps: 30, rotation: 0, format: "mov", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" };
  /** The start body of the phone's own 720p copy of an original of `size` bytes (PhoneMade.swift). */
  const copyOf = (bytes: string, size: number) => ({ quick: sha(`quick:${bytes}`), proxy: { size, probe, sha256: sha(bytes) } });

  it.each(["none", "proxies", "originals", "all"])("stored %s", async (value) => {
    stored(value);
    const phone = (bytes: string, extra: Record<string, unknown> = {}) => upload(`${bytes}.mp4`, bytes, PHONE, extra);
    // a phone original is accepted directly (never held) under every Upload setting
    const original = await phone(`to blur, original, ${value}`);
    expect(original).toMatchObject({ status: 200, versionId: expect.any(String) });
    expect(original.held).toBeUndefined();
    expect(version(original.versionId!)).toMatchObject({ held: null, source_key: `libraries/${LIB}/v/${original.versionId}/source` });
    expect((await mayServe({ id: LIB, versionId: original.versionId! }, "original")).ok).toBe(value === "originals" || value === "all");
    // the phone's 720p copy is accepted directly under every Upload setting (never refused with REFUSED_COPY)
    const copy = `to blur, 720p copy, ${value}`;
    const copySent = await phone(copy, copyOf(copy, 5000));
    expect(copySent).toMatchObject({ status: 200, versionId: expect.any(String) });
    expect(d.prepare("SELECT d.storage_key = v.source_key AS same, v.bytes FROM asset_versions v JOIN derivatives d ON d.version_id = v.id AND d.kind = 'proxy' WHERE v.id = ?").get(copySent.versionId!)).toEqual({ same: 1, bytes: 5000 });
    expect((await mayServe({ id: LIB, versionId: copySent.versionId! }, "proxy")).ok).toBe(value === "proxies" || value === "all");
    // kept as filmed (blur: false) works identically
    const filmed = await phone(`as filmed, original, ${value}`, { blur: false });
    expect(filmed).toMatchObject({ status: 200, versionId: expect.any(String) });
    expect(filmed.held).toBeUndefined();
    expect((await mayServe({ id: LIB, versionId: filmed.versionId! }, "original")).ok).toBe(value === "originals" || value === "all");
    const small = `as filmed, 720p copy, ${value}`;
    const sent = await phone(small, { blur: false, ...copyOf(small, 5000) });
    expect(sent).toMatchObject({ status: 200, versionId: expect.any(String) });
    expect((await mayServe({ id: LIB, versionId: sent.versionId! }, "proxy")).ok).toBe(value === "proxies" || value === "all");
    // These are real queued deliveries now. Finish them before the next test
    // claims work on the same computer. A smaller file is never a delivery.
    const { resumePhoneDeliveries } = await import("./phone");
    await resumePhoneDeliveries(LIB);
    for (const item of [copySent, sent]) {
      expect(d.prepare("SELECT 1 FROM phone_receipts WHERE version_id=?").get(item.versionId!)).toBeUndefined();
    }
    for (const item of [original, filmed]) {
      const delivery = d.prepare("SELECT 1 FROM phone_receipts WHERE version_id=?").get(item.versionId!);
      expect(!!delivery).toBe(item === filmed && (value === "none" || value === "proxies"));
      if (delivery) {
        main.online();
        await main.takes();
      }
    }
  });
});

describe("a phone's file to blur that only the server has", () => {
  it("is copied to the main computer's Imports, recorded there, and Face Blur is asked; re-pulls only if that copy goes gone", async () => {
    stored("originals");
    const bytes = "phone take to blur on the main computer";
    const sent = await upload("Tiny pull.mp4", bytes, PHONE);
    expect(sent).toMatchObject({ status: 200, assetId: expect.any(String), versionId: expect.any(String) });
    const v = sent.versionId!;
    const assetId = sent.assetId!;
    d.prepare("UPDATE assets SET blur = 'yes' WHERE current_version_id = ?").run(v);
    const asked: string[] = [];
    onEvent("library.version.blur", (e) => void asked.push(e.versionId));
    const { pullStored } = await import("./held");
    await pullStored(v);
    expect(version(v).quick).toMatch(/^[0-9a-f]{64}$/);
    // visible in intake while waiting for the computer
    expect(await intake()).toContainEqual({ assetId, versionId: v, step: "held", waiting: true });
    expect(await one(assetId)).toEqual({ assetId, versionId: v, step: "held", waiting: true });
    main.online();
    await main.takes();
    const at = path.join(main.imports, "Tiny pull.mp4");
    expect(readFileSync(at, "utf8")).toBe(bytes);
    expect(d.prepare("SELECT path, state FROM version_places WHERE version_id = ? AND device = ?").get(v, main.id)).toEqual({ path: at, state: "verified" });
    expect(asked).toContain(v);
    expect(version(v).source_key).not.toMatch(/^mac:/);
    expect(existsSync(await blobs.localCopy(version(v).source_key))).toBe(true);
    // asked again while the Mac copy is live: no second copy
    await pullStored(v);
    expect(await main.claim()).toBeUndefined();
    // if that Mac copy later disappears (state = 'gone'), pullStored re-queues and restores it
    d.prepare("UPDATE version_places SET state = 'gone' WHERE version_id = ? AND device = ?").run(v, main.id);
    rmSync(at, { force: true });
    await pullStored(v);
    await main.takes();
    expect(readFileSync(at, "utf8")).toBe(bytes);
    expect(d.prepare("SELECT path, state FROM version_places WHERE version_id = ? AND device = ?").get(v, main.id)).toEqual({ path: at, state: "verified" });
  });

  it("never pulls a proxy-only phone upload (would fail size check and dump duplicate proxies into Imports)", async () => {
    stored("proxies");
    const proxyProbe = { duration: 3, width: 1280, height: 720, fps: 30, rotation: 0, format: "mov", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" };
    const proxyBytes = "720p proxy standing in for larger original";
    const sent = await upload("Proxy only.mp4", proxyBytes, PHONE, { quick: sha(`quick:${proxyBytes}`), proxy: { size: 5000, probe: proxyProbe, sha256: sha(proxyBytes) } });
    expect(sent).toMatchObject({ status: 200, versionId: expect.any(String) });
    const v = sent.versionId!;
    d.prepare("UPDATE assets SET blur = 'yes' WHERE current_version_id = ?").run(v);
    const { pullStored } = await import("./held");
    await pullStored(v);
    expect(taskFor("library-save", `pull:${v}`)).toBeUndefined();
    main.online();
    expect(await main.claim()).toBeUndefined();
    expect(existsSync(path.join(main.imports, "Proxy only.mp4"))).toBe(false);
    stored("originals");
  });

  it("drops pending pulls when kept as filmed or trashed, refuses to serve if already claimed, and supports intake failure + retry", async () => {
    stored("originals");
    const { pullStored } = await import("./held");
    // 1. Kept as filmed cancels queued pull
    const s1 = await upload("Cancel filmed.mp4", "cancel when kept as filmed", PHONE);
    d.prepare("UPDATE assets SET blur = 'yes' WHERE current_version_id = ?").run(s1.versionId!);
    await pullStored(s1.versionId!);
    expect(taskFor("library-save", `pull:${s1.versionId}`)).toBeTruthy();
    expect((await keptAsFilmed(s1.assetId!)).status).toBe(200);
    expect(taskFor("library-save", `pull:${s1.versionId}`)).toBeUndefined();
    expect(await intake()).not.toContainEqual(expect.objectContaining({ assetId: s1.assetId }));

    // 2. Trashing cancels queued pull
    const s2 = await upload("Cancel trash.mp4", "cancel when trashed", PHONE);
    d.prepare("UPDATE assets SET blur = 'yes' WHERE current_version_id = ?").run(s2.versionId!);
    await pullStored(s2.versionId!);
    expect(taskFor("library-save", `pull:${s2.versionId}`)).toBeTruthy();
    expect((await app.request(`/api/library/${LIB}/assets/${s2.assetId}`, { method: "DELETE" })).status).toBe(200);
    expect(taskFor("library-save", `pull:${s2.versionId}`)).toBeUndefined();

    // 3. Failed pull surfaces in intake and recovers via POST .../intake/retry
    const s3 = await upload("Retry pull.mp4", "retry after failed pull", PHONE);
    d.prepare("UPDATE assets SET blur = 'yes' WHERE current_version_id = ?").run(s3.versionId!);
    await pullStored(s3.versionId!);
    d.prepare("UPDATE computer_tasks SET state = 'failed', error = 'Disk full' WHERE kind = 'library-save' AND ref = ?").run(`pull:${s3.versionId}`);
    expect(await one(s3.assetId!)).toEqual({ assetId: s3.assetId, versionId: s3.versionId, step: "failed", failed: "copy", error: "Disk full" });
    expect((await app.request(`/api/library/${LIB}/assets/${s3.assetId}/intake/retry`, { method: "POST" })).status).toBe(200);
    expect(taskFor("library-save", `pull:${s3.versionId}`)?.state).toBe("queued");
    main.online();
    await main.takes();
    expect(existsSync(path.join(main.imports, "Retry pull.mp4"))).toBe(true);
  });

  it("queues onComputer pullStored even when CT_LOCAL=1 (This Mac) instead of running as held_by='server'", async () => {
    stored("originals");
    const s = await upload("Local mac pull.mp4", "phone take on local mac server", PHONE);
    d.prepare("UPDATE assets SET blur = 'yes' WHERE current_version_id = ?").run(s.versionId!);
    const { pullStored } = await import("./held");
    process.env.CT_LOCAL = "1";
    try {
      await pullStored(s.versionId!);
      expect(taskFor("library-save", `pull:${s.versionId}`)?.state).toBe("queued");
    } finally {
      delete process.env.CT_LOCAL;
    }
    main.online();
    await main.takes();
    expect(existsSync(path.join(main.imports, "Local mac pull.mp4"))).toBe(true);
  });
});

describe("verified phone handoff", () => {
  it("replays finish without a second transfer and verifies the computer before removing the staged original", async () => {
    const { resumePhoneDeliveries, phoneLanded } = await import("./phone");
    const { dropOriginal } = await import("./worker");
    stored("none");
    const bytes = "tiny phone original for the studio computer";
    const sent = await upload("Delivery.mp4", bytes, PHONE, { blur: false });
    const id = sent.versionId!;
    expect(sent).toMatchObject({ status: 200, delivery: true, libraryId: LIB });
    const uploadId = (d.prepare("SELECT id FROM uploads WHERE version_id=?").get(id) as { id: string }).id;
    const repeated = await app.request(`/api/library/uploads/${uploadId}/finish`, { method: "POST" });
    expect(await repeated.json()).toMatchObject({ versionId: id, delivery: true });
    await resumePhoneDeliveries(LIB);
    const task = taskFor("library-save", "phone:" + id)!;
    expect(task.state).toBe("queued");
    expect(await one(sent.assetId!)).toMatchObject({ delivery: true, step: "held", waiting: true });
    expect(await sams.claim()).toBeUndefined();
    const { phoneStatus } = await import("./phone");
    expect(phoneStatus(LIB)?.waiting).toBeGreaterThan(0);
    const at = path.join(main.imports, "Delivery.mp4");
    const original = version(id).source_key;
    const input = task.input as import("../work/tasks/library-save").LibrarySaveInput;
    const proof = { path: at, size: bytes.length, quick: sha("quick"), sha256: sha("wrong") };
    await expect(phoneLanded(input, main.id, proof)).rejects.toThrow("verify");
    await expect(phoneLanded(input, main.id, { ...proof, sha256: undefined })).rejects.toThrow("verify");
    await expect(phoneLanded(input, main.id, { ...proof, sha256: sha(bytes), size: bytes.length - 1 })).rejects.toThrow("verify");
    await expect(phoneLanded(input, sams.id, { ...proof, sha256: sha(bytes) })).rejects.toThrow("verify");
    d.prepare("UPDATE jobs SET state='done' WHERE version_id=?").run(id);
    d.prepare(
      "INSERT INTO version_places(version_id,device,folder_id,path,bytes,confirmed_at,checked_at,verified_at,state,source) VALUES(?,?,'',?,?,1,1,1,'verified','scan')",
    ).run(id, main.id, at, bytes.length);
    expect(await dropOriginal(id)).toBe(false);
    expect((await blobs.stat(original))?.bytes).toBe(bytes.length);
    main.online();
    await main.takes();
    expect(readFileSync(at, "utf8")).toBe(bytes);
    expect((await import("./whereis")).mayRemoveServerCopy(id)).toEqual({ ok: true, device: main.id });
    expect(await one(sent.assetId!)).toMatchObject({ delivery: true, step: "done", computer: "Tiny Mac" });
    expect(version(id)).toMatchObject({ source_key: "mac:" + id, mac_path: at, mac_device: main.id });
    expect(await blobs.stat(original)).toBeFalsy();
    await resumePhoneDeliveries(LIB);
    expect(await main.claim()).toBeUndefined();
    expect(await dropOriginal(id)).toBe(false);

    // Restore the removed object using only the verified survivor. The store can consume its input.
    const restore = path.join(root, "restore.mp4");
    copyFileSync(at, restore);
    await blobs.put(original, restore);
    expect(sha(readFileSync(await blobs.localCopy(original), "utf8"))).toBe(sha(bytes));
    await blobs.delete(original);
    expect(readFileSync(at, "utf8")).toBe(bytes);
  });

  it("keeps the staged phone original when the computer runs out of space, then retries once", async () => {
    const { resumePhoneDeliveries, phoneIntake, queuePhone } = await import("./phone");
    stored("none");
    const bytes = "phone original waiting for disk space";
    const sent = await upload("Full.mp4", bytes, PHONE, { blur: false });
    const id = sent.versionId!;
    const original = version(id).source_key;
    d.prepare("UPDATE jobs SET state='done' WHERE version_id=?").run(id);
    await resumePhoneDeliveries(LIB);
    main.online();
    const save = vi.spyOn(await import("../work/files"), "keepIn")
      .mockRejectedValueOnce(Object.assign(new Error("No space left on disk"), { code: "ENOSPC" }));
    try {
      await main.takes();
      expect(save).toHaveBeenCalledOnce();
    } finally {
      save.mockRestore();
    }
    expect(phoneIntake(sent.assetId!, id)).toMatchObject({ step: "failed" });
    expect(version(id).source_key).toBe(original);
    expect(readFileSync(await blobs.localCopy(original), "utf8")).toBe(bytes);
    await queuePhone(id, true);
    await main.takes();
    expect(readFileSync(path.join(main.imports, "Full.mp4"), "utf8")).toBe(bytes);
    expect(await blobs.stat(original)).toBeFalsy();
    expect(await main.claim()).toBeUndefined();
  });

  it("requests a new full check after a scan while processing, then releases the temporary copy", async () => {
    const { resumePhoneDeliveries } = await import("./phone");
    stored("none");
    const sent = await upload("Scan.mov", "waiting for analysis", PHONE, { blur: false });
    const id = sent.versionId!;
    const original = version(id).source_key;
    await resumePhoneDeliveries(LIB);
    main.online();
    const probe = vi.spyOn(await import("./media/probe"), "probe");
    try {
      await main.takes();
      expect(probe).not.toHaveBeenCalled();
    } finally { probe.mockRestore(); }
    expect(await blobs.stat(original)).toBeTruthy();
    expect(d.prepare("UPDATE version_places SET verified_at=verified_at+1 WHERE version_id=?").run(id).changes).toBe(1);
    d.prepare("UPDATE jobs SET state='done' WHERE version_id=?").run(id);
    await resumePhoneDeliveries(LIB);
    expect(await blobs.stat(original)).toBeTruthy();
    await main.takes();
    expect(await blobs.stat(original)).toBeFalsy();
  });

  it.each(["Photo.jpg", "Song.mp3", "TooSmall.mp4"])("does not wait for a proxy that will never be made for %s", async filename => {
    const { resumePhoneDeliveries } = await import("./phone");
    stored("proxies");
    const sent = await upload(filename, "verified " + filename, PHONE, { blur: false });
    const id = sent.versionId!;
    const original = version(id).source_key;
    d.prepare("UPDATE jobs SET state='done' WHERE version_id=?").run(id);
    await resumePhoneDeliveries(LIB);
    main.online();
    await main.takes();
    if (filename.endsWith(".mp4")) {
      expect(await blobs.stat(original)).toBeTruthy();
      d.prepare("UPDATE jobs SET kind='proxy',state='done' WHERE version_id=? AND kind='probe'").run(id);
      await resumePhoneDeliveries(LIB);
      await main.takes();
    }
    expect(await blobs.stat(original)).toBeFalsy();
    expect(version(id).source_key).toBe("mac:" + id);
  });

  it("keeps a bound destination on retry and lets the owner change an unfinished transfer explicitly", async () => {
    const { phoneTarget, queuePhone, changePhoneDestination, phoneStatus } = await import("./phone");
    stored("none");
    const sent = await upload("Pinned.mov", "folder changed", PHONE, { blur: false });
    const id = sent.versionId!;
    await queuePhone(id);
    const input = () => taskFor("library-save", "phone:" + id)!.input as import("../work/tasks/library-save").LibrarySaveInput;
    expect(await phoneTarget(input(), main.id)).toMatchObject({ id: "tinyacrobatics-media" });
    const pathB = path.join(root, "Other");
    mkdirSync(pathB);
    await changeStorage("tinyacrobatics", st => {
      st.folders.push({ ...st.folders.find(f => f.id === "tinyacrobatics-media")!, id: "other", origin: { host: main.id, path: pathB } });
      st.importFolders = [{ workspace: "kids-ws", host: main.id, folderId: "other" }];
    });
    try {
      await queuePhone(id, true);
      expect(input().folders[main.id]?.id).toBe("tinyacrobatics-media");
      d.prepare("UPDATE phone_receipts SET error='Try another folder' WHERE version_id=?").run(id);
      expect(phoneStatus(LIB, true)?.failed).toContainEqual(expect.objectContaining({ reroute: id }));
      expect(await changePhoneDestination(id)).toBe(true);
      expect(input().folders[main.id]?.id).toBe("other");
      d.prepare("UPDATE jobs SET state='done' WHERE version_id=?").run(id);
      await main.takes();
      expect(version(id).mac_path).toContain(pathB);
      expect(await changePhoneDestination(id)).toBe(false);
    } finally {
      await changeStorage("tinyacrobatics", st => {
        st.folders = st.folders.filter(f => f.id !== "other");
        delete st.importFolders;
      });
    }
  });

  it("rechecks a changed computer file after a crash between switching references and removing the staged object", async () => {
    const { resumePhoneDeliveries, phoneIntake } = await import("./phone");
    stored("none");
    const bytes = "temporary original to be kept during recovery";
    const sent = await upload("Recovered.mp4", bytes, PHONE, { blur: false });
    const id = sent.versionId!;
    const original = version(id).source_key;
    d.prepare("UPDATE jobs SET state='done' WHERE version_id=?").run(id);
    await resumePhoneDeliveries(LIB);
    main.online();
    const fail = vi.spyOn(blobs, "delete").mockRejectedValueOnce(new Error("Store temporarily unavailable"));
    try {
      await main.takes();
    } finally {
      fail.mockRestore();
    }
    expect(version(id).source_key).toEqual("mac:" + id);
    expect((await blobs.stat(original))?.bytes).toBe(bytes.length);
    const at = path.join(main.imports, "Recovered.mp4");
    writeFileSync(at, "X".repeat(bytes.length));
    const { queuePhone } = await import("./phone");
    await queuePhone(id, true);
    await main.takes();
    expect((await blobs.stat(original))?.bytes).toBe(bytes.length);
    expect(phoneIntake(sent.assetId!, id)).toMatchObject({ step: "failed" });
    writeFileSync(at, bytes);
    await queuePhone(id, true);
    await main.takes();
    expect(await blobs.stat(original)).toBeFalsy();
  });
});

describe("reader receipts", () => {
  it("isolates folders and computers, refuses stale finishes and preserves the last successful scan", async () => {
    const { storageOf } = await import("../devices-storage");
    const { deviceOf } = await import("../lib/devices");
    const { scanKey, scanOf, recordScan, requestScan, readerKey } = await import("./scans");
    const folder = (await storageOf("tinyacrobatics")).folders.find((f) => f.id === "tinyacrobatics-media")!;
    const mac = deviceOf(main.id)!;
    const start = { folder: folder.id, revision: scanKey(folder), run: "first", phase: "start" };
    expect(await recordScan(deviceOf(sams.id)!, start)).toBe(false);
    expect(await recordScan(mac, { ...start, revision: "old" })).toBe(false);
    expect(await recordScan(mac, start)).toBe(true);
    await recordScan(mac, { ...start, phase: "finish", found: 0 });
    const lastSuccess = scanOf(LIB, folder).lastSuccess;
    expect(lastSuccess).toBeGreaterThan(0);
    expect(scanOf("lib_two", folder).lastSuccess).toBeUndefined();
    expect(await requestScan("tinyacrobatics", "lib_two", folder.id)).toBe(false);
    const { waitForScan, scanCursor } = await import("./scan-notices");
    const after = scanCursor(main.id);
    const abort = new AbortController();
    const other = waitForScan(sams.id, scanCursor(sams.id), abort.signal);
    const wake = waitForScan(main.id, after, abort.signal);
    expect(await requestScan("tinyacrobatics", LIB, folder.id)).toBe(true);
    expect(await wake).toBe(true);
    expect(await waitForScan(main.id, after, abort.signal)).toBe(true);
    abort.abort();
    expect(await other).toBe(false);
    expect(scanOf(LIB, folder)).toMatchObject({ started: 0, lastSuccess });
    expect(await recordScan(mac, { ...start, phase: "finish", found: 12 })).toBe(false);
    const next = { ...start, revision: readerKey(folder), run: "second" };
    await recordScan(mac, next);
    const counts = { known: 1, indexed: 0, excluded: 1, settling: 0 };
    expect(await recordScan(mac, { ...next, phase: "index", found: 1, counts })).toBe(false);
    await recordScan(mac, { ...next, phase: "index", found: 2, counts });
    expect(scanOf(LIB, folder).counts).toEqual(counts);
    await recordScan(mac, { ...start, phase: "finish", found: 10 });
    expect(scanOf(LIB, folder)).toMatchObject({ found: 2, finished: null, lastSuccess });
    await recordScan(mac, { ...next, phase: "finish", found: 2, failed: 1 });
    expect(scanOf(LIB, folder)).toMatchObject({ failed: 1, lastSuccess });
    expect(scanOf(LIB, { ...folder, origin: { ...folder.origin, path: "/moved" } }).lastSuccess).toBeUndefined();
  });
});
