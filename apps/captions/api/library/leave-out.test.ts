import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthVars } from "../auth";

// A Media folder's Folders left out (StorageFolder.leaveOut): files inside a folder of one of those names, at any depth,
// are never indexed, by a computer's scan, its index call, the Mac app's Look for new files, or this server's own watch.
// An empty list leaves out nothing more. Set by the account's own PUT /api/devices/storage/folders/:id/leave-out.
const dir = realpathSync(mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "leave-out-")));
process.env.DATA_DIR = path.join(dir, "data");
delete process.env.CT_LOCAL;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { createUser } = await import("../users");
const { applyReport, indexForDevice, librariesOf, mediaFoldersOf, mediaForLibrary } = await import("./report");
const { indexOnMac } = await import("./on-mac");
const { locateApp } = await import("./locate");
const { placesApp } = await import("./places");
const { filesIn, listsHere } = await import("./watch");
const { changeStorage, storageApp, storageOf } = await import("../devices-storage");
const { noteMachine, pairDevice } = await import("../lib/devices");
const { inRequestWorkspace } = await import("../lib/workspace-scope");
const { inLeftOut, leftOutBy, notFootage } = await import("../../contracts/storage");
const leftOutOn = async (user: string, file: string, host?: string) => leftOutBy(await mediaFoldersOf(user), file, host);
const { libraryDb } = await import("./db");
createUser("tia", "password1", { role: "admin" });
createUser("bo", "password1", { role: "admin" });

const mac = pairDevice("tia", "Tiny Mac").device;
const LEFT = "/Volumes/Tiny Footage/FOOTAGE";
const PLAIN = "/Volumes/Tiny Footage/Plain";
const row = (id: string, p: string, leaveOut?: string[]) => ({ id, role: "footage" as const, name: path.basename(p), origin: { host: mac.id, path: p }, make: false, createdAt: 0, reach: {}, ...(leaveOut ? { leaveOut } : {}) });
await changeStorage("tia", (st) => {
  st.folders.push(row("fold_left", LEFT, ["- NO SHARE", "- ORIGINAL ARCHIVE"]), row("fold_plain", PLAIN));
});

const quick = (n: number) => n.toString(16).padStart(64, "0");
let n = 0;
const report = (folder: string, root: string, rels: string[]) =>
  applyReport(mac, [{ id: folder, state: "ok", scan: `s${++n}`, complete: true, page: 0, files: rels.map((rel, i) => ({ path: `${root}/${rel}`, bytes: 10, mtime: 1_700_000_000_000, quick: quick(n * 100 + i) })), unreadable: [] }]);
const onMac = (root: string, rel: string, q: number) => ({ name: path.basename(rel), path: `${root}/${rel}`, size: 10, quick: quick(q), frames: [] });

describe("a Media folder's Folders left out", () => {
  it("inLeftOut: a left-out name is matched as a whole folder name at any depth, never in the file name or a longer name", () => {
    const out = ["- NO SHARE"];
    expect(inLeftOut("- NO SHARE/x/clip.mov", out)).toBe(true);
    expect(inLeftOut("Day 1/deep/- NO SHARE/clip.mov", out)).toBe(true);
    expect(inLeftOut("- NO SHARE.mov", out)).toBe(false);
    expect(inLeftOut("- NO SHARE 2/clip.mov", out)).toBe(false);
    expect(inLeftOut("- NO SHARE/x/clip.mov", [])).toBe(false);
    expect(notFootage("- NO SHARE/x/clip.mov")).toBe(false);
  });

  it("a scan answers only the files outside them for indexing, and an index call for one inside is refused", async () => {
    const answer = await report("fold_left", LEFT, ["- NO SHARE/x/clip.mov", "Day 1/- ORIGINAL ARCHIVE/deep/b.mov", "Day 1/a.mov"]);
    expect(answer.index.map((i) => i.path)).toEqual([`${LEFT}/Day 1/a.mov`]);
    expect(await indexForDevice(mac, "fold_left", onMac(LEFT, "Day 1/- ORIGINAL ARCHIVE/deep/b.mov", 1))).toBe("Inside Source media: not imported as footage");
  });

  it("a folder with no list indexes everything as before", async () => {
    const answer = await report("fold_plain", PLAIN, ["- NO SHARE/x/clip.mov", "Day 1/a.mov"]);
    expect(answer.index.map((i) => i.path).sort()).toEqual([`${PLAIN}/- NO SHARE/x/clip.mov`, `${PLAIN}/Day 1/a.mov`]);
    const made = (await indexForDevice(mac, "fold_plain", onMac(PLAIN, "- NO SHARE/x/clip.mov", 2))) as { versions: { versionId?: string }[] };
    expect(made.versions[0]?.versionId).toBeTruthy();
  });

  it("the Mac app's Look for new files: a path inside a left-out folder of the caller's own Media folder is left out", async () => {
    expect(await leftOutOn("tia", `${LEFT}/a/- NO SHARE/c.mov`)).toBe(true);
    expect(await leftOutOn("tia", `${LEFT}/a/c.mov`)).toBe(false);
    expect(await leftOutOn("tia", `${PLAIN}/- NO SHARE/c.mov`)).toBe(false);
    expect(await leftOutOn("tia", `/Volumes/Elsewhere/- NO SHARE/c.mov`)).toBe(false);
    // the folder's path on another computer that found it counts too: no computer named is no way around the list
    await changeStorage("tia", (st) => {
      st.folders.find((f) => f.id === "fold_left")!.reach = { pc_2: { path: "/mnt/footage", at: 0 } };
    });
    expect(await leftOutOn("bo", `/mnt/footage/- NO SHARE/c.mov`)).toBe(false);
    expect(await leftOutOn("tia", `/mnt/footage/- NO SHARE/c.mov`)).toBe(true);
    expect(await leftOutOn("tia", `/mnt/footage/- NO SHARE/c.mov`, "pc_2")).toBe(true);
    // a computer named: only the folder's path there counts
    expect(await leftOutOn("tia", `/mnt/footage/- NO SHARE/c.mov`, mac.id)).toBe(false);
    expect(await leftOutOn("tia", `${LEFT}/- NO SHARE/c.mov`, "pc_2")).toBe(false);
  });

  it("this server's own watch reads none of their files", async () => {
    const media = path.join(dir, "Shoots");
    mkdirSync(path.join(media, "Day 1", "- NO SHARE", "x"), { recursive: true });
    writeFileSync(path.join(media, "Day 1", "a.mp4"), "x");
    writeFileSync(path.join(media, "Day 1", "- NO SHARE", "x", "b.mp4"), "x");
    const row = { origin: { host: "this-computer", path: media }, reach: {}, leaveOut: ["- NO SHARE"] };
    expect((await filesIn(media, [], [row as never])).map((p) => path.relative(media, p))).toEqual([path.join("Day 1", "a.mp4")]);
    expect((await filesIn(media)).length).toBe(2);
  });
});

describe("a clip indexed before its folder was left out", () => {
  const ARCH = "/Volumes/Tiny Footage/Archive";
  const DAYS = "/Volumes/Tiny Footage/Days";
  const listOf = (id: string, leaveOut: string[]) =>
    changeStorage("tia", (st) => {
      st.folders.find((f) => f.id === id)!.leaveOut = leaveOut;
    });
  const trashed = (q: number) =>
    (libraryDb().prepare("SELECT a.trashed_at FROM assets a JOIN asset_versions v ON v.asset_id = a.id WHERE v.quick = ?").get(quick(q)) as { trashed_at: number | null }).trashed_at !== null;
  const one = (folder: string, root: string, rel: string, q: number, scan = `t${++n}`, complete = true) =>
    applyReport(mac, [{ id: folder, state: "ok", scan, complete, files: [{ path: `${root}/${rel}`, bytes: 10, mtime: 1_700_000_000_000, quick: quick(q) }], unreadable: [] }]);
  const index = async (folder: string, root: string, rel: string, q: number) =>
    expect(((await indexForDevice(mac, folder, onMac(root, rel, q))) as { versions: { versionId?: string }[] }).versions[0]?.versionId).toBeTruthy();

  it("goes to the trash at the next scan, and stays there once the name is off the list", async () => {
    await changeStorage("tia", (st) => {
      st.folders.push(row("fold_arch", ARCH), row("fold_days", DAYS));
    });
    await index("fold_arch", ARCH, "- ORIGINAL ARCHIVE/x.mov", 500);
    await one("fold_arch", ARCH, "- ORIGINAL ARCHIVE/x.mov", 500);
    expect(trashed(500)).toBe(false);
    await listOf("fold_arch", ["- ORIGINAL ARCHIVE"]);
    await one("fold_arch", ARCH, "- ORIGINAL ARCHIVE/x.mov", 500);
    // its own file is left out: hidden while every Media folder of the Mac is read, then trashed
    expect((libraryDb().prepare("SELECT a.left_hidden_at FROM assets a JOIN asset_versions v ON v.asset_id = a.id WHERE v.quick = ?").get(quick(500)) as { left_hidden_at: number | null }).left_hidden_at).not.toBeNull();
    await listRest(Date.now());
    expect(trashed(500)).toBe(true);
    await listOf("fold_arch", []);
    expect((await one("fold_arch", ARCH, "- ORIGINAL ARCHIVE/x.mov", 500)).index).toEqual([]);
    expect(trashed(500)).toBe(true);
  });

  it("stays when a copy of it is found in another Media folder", async () => {
    await index("fold_days", DAYS, "Day 1/y.mov", 501);
    await one("fold_arch", ARCH, "- ORIGINAL ARCHIVE/y.mov", 501);
    await listOf("fold_arch", ["- ORIGINAL ARCHIVE"]);
    await one("fold_arch", ARCH, "- ORIGINAL ARCHIVE/y.mov", 501);
    expect(trashed(501)).toBe(false);
  });

  it("stays when a copy of it is in the same Media folder, on a later page of the same listing", async () => {
    await listOf("fold_arch", []);
    await index("fold_arch", ARCH, "- ORIGINAL ARCHIVE/z.mov", 502);
    await listOf("fold_arch", ["- ORIGINAL ARCHIVE"]);
    await one("fold_arch", ARCH, "- ORIGINAL ARCHIVE/z.mov", 502, "paged", false);
    await one("fold_arch", ARCH, "Day 9/z.mov", 502, "paged", true);
    expect(trashed(502)).toBe(false);
  });
});

/** Every Media folder of the Mac read once more at `at` (a listing with nothing new): what waits on them is settled. */
const listRest = async (at: number) =>
  applyReport(mac, (await storageOf("tia")).folders.filter((f) => f.origin.host === mac.id && f.role === "footage").map((f) => ({ id: f.id, state: "ok" as const, files: [], unreadable: [] })), at);

describe("every way a left-out file could come in or stay", () => {
  const listOf = (id: string, leaveOut: string[]) =>
    changeStorage("tia", (st) => {
      st.folders.find((f) => f.id === id)!.leaveOut = leaveOut;
    });
  const asset = (q: number) =>
    libraryDb().prepare("SELECT a.id, a.library_id, a.trashed_at FROM assets a JOIN asset_versions v ON v.asset_id = a.id WHERE v.quick = ?").get(quick(q)) as { id: string; library_id: string; trashed_at: number | null };
  const scan = (folder: string, root: string, rels: string[], q: number) =>
    applyReport(mac, [{ id: folder, state: "ok", scan: `r${++n}`, complete: true, page: 0, files: rels.map((rel) => ({ path: `${root}/${rel}`, bytes: 10, mtime: 1_700_000_000_000, quick: quick(q) })), unreadable: [] }]);
  const F1 = "/Volumes/Tiny Footage/F1";
  const F2 = "/Volumes/Tiny Footage/F2";
  const MB = pairDevice("tia", "Tiny Mac B").device;

  beforeAll(async () => {
    await changeStorage("tia", (st) => {
      st.folders.push(row("fold_f1", F1), row("fold_f2", F2));
      st.folders.push({ ...row("fold_b", "/Volumes/Tiny Footage/F1"), origin: { host: MB.id, path: F1 } });
    });
  });

  it("a Locate or a place report never places a clip at a file in a left-out folder", async () => {
    await listOf("fold_f1", []);
    const [lib] = await librariesOf("tia", row("fold_f1", F1) as never);
    const made = (await indexOnMac(lib!.id, "tia", { ...onMac(F1, "Day/l.mov", 605), device: mac.id })) as { versionId: string };
    await listOf("fold_f1", ["- NO SHARE"]);
    const app = new Hono<{ Variables: AuthVars }>();
    app.use(async (c, next) => {
      c.set("user", { username: "tia", role: "admin" } as never);
      return next();
    });
    app.route("/api/library", locateApp);
    app.route("/api/library", placesApp);
    const hidden = `${F1}/Other/- NO SHARE/l.mov`;
    const post = (url: string, body: unknown) => app.request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const located = await post(`/api/library/${lib!.id}/locate`, { versionId: made.versionId, gone: [], files: [{ path: hidden, size: 10, quick: quick(605) }], device: mac.id });
    expect(await located.json()).toEqual({ reconnected: 0 });
    const placed = await post(`/api/library/${lib!.id}/places`, { device: mac.id, confirmed: [{ versionId: made.versionId, path: hidden, quick: quick(605) }], gone: [] });
    expect(((await placed.json()) as { confirmed: string[] }).confirmed).toEqual([]);
    expect(libraryDb().prepare("SELECT 1 FROM version_places WHERE path = ?").get(hidden)).toBeUndefined();
  });

  it("a clip in Review or behind a share link stays in the library, though its place is gone", async () => {
    await listOf("fold_f2", []);
    await indexForDevice(mac, "fold_f2", onMac(F2, "Held/h.mov", 613));
    const a = asset(613);
    libraryDb().prepare("INSERT INTO shares (token_hash, library_id, target_kind, target_id, scope, created_by, expires_at) VALUES ('tok_h', ?, 'asset', ?, 'view', 'tia', ?)").run(a.library_id, a.id, Date.now() + 86_400_000);
    await listOf("fold_f2", ["Held"]);
    await scan("fold_f2", F2, ["Held/h.mov"], 613);
    expect(asset(613).trashed_at).toBeNull();
    expect(libraryDb().prepare("SELECT state FROM version_places WHERE path = ?").get(`${F2}/Held/h.mov`)).toEqual({ state: "gone" });
  });

  it("a clip whose original's drive is away stays when its other copy is left out, and after the drive is back", async () => {
    const SSD = "/Volumes/Tiny SSD/A";
    const MOV = "/Users/tia/Movies";
    await changeStorage("tia", (st) => {
      st.folders.push(row("fold_ssd", SSD), row("fold_mov", MOV));
    });
    await indexForDevice(mac, "fold_ssd", onMac(SSD, "x.mov", 630));
    await scan("fold_mov", MOV, ["Private/x.mov"], 630);
    await listOf("fold_mov", ["Private"]);
    await applyReport(mac, [{ id: "fold_ssd", state: "disk_away", files: [], unreadable: [] }]);
    await scan("fold_mov", MOV, ["Private/x.mov"], 630);
    expect(asset(630).trashed_at).toBeNull();
    await scan("fold_ssd", SSD, ["x.mov"], 630);
    expect(asset(630).trashed_at).toBeNull();
  });

  it("a member adding to the owner's library is checked against the owner's list as well as their own", async () => {
    const [lib] = await librariesOf("tia", row("fold_f1", F1) as never);
    expect(leftOutBy(await mediaForLibrary("bo", lib!.id), `${F1}/- NO SHARE/m.mov`)).toBe(true);
    expect(leftOutBy(await mediaFoldersOf("bo"), `${F1}/- NO SHARE/m.mov`)).toBe(false);
    // on this server's own computer (a member's import): the owner's folder there, under the owner's device id, weighs too
    const server = pairDevice("tia", "Tiny Server").device;
    noteMachine(server.id, { host: hostname() } as never);
    const HERE = "/Volumes/Tiny Footage/Here";
    await changeStorage("tia", (st) => {
      st.folders.push({ ...row("fold_here", HERE, ["Private"]), origin: { host: server.id, path: HERE } });
    });
    expect(leftOutBy(listsHere(await mediaForLibrary("bo", lib!.id), "this-computer"), `${HERE}/Private/m.mov`, "this-computer")).toBe(true);
  });
});

describe("a move between a computer's Media folders, read in separate reports", () => {
  const MM = pairDevice("tia", "Tiny Mac M").device;
  const FA = "/Volumes/Tiny M/A";
  const FB = "/Volumes/Tiny M/B";
  const at = (id: string, p: string, leaveOut?: string[]) => ({ ...row(id, p, leaveOut), origin: { host: MM.id, path: p } });

  beforeAll(async () => {
    await changeStorage("tia", (st) => {
      st.folders.push(at("fold_ma", FA, ["Private"]), at("fold_mb", FB));
    });
  });

  it("an outer Media folder added over one with a list takes its list", async () => {
    const OUT = "/Volumes/Tiny Outer";
    await changeStorage("tia", (st) => {
      st.folders.push(row("fold_inner", `${OUT}/Shoots`, ["Private"]));
    });
    await changeStorage("tia", (st) => {
      st.folders.push(row("fold_outer", OUT, ["Archive"]));
    });
    const media = await mediaFoldersOf("tia");
    expect(media.some((f) => f.id === "fold_inner")).toBe(false);
    expect(media.find((f) => f.id === "fold_outer")?.leaveOut).toEqual(["Archive", "Private"]);
    expect(leftOutBy(media, `${OUT}/Shoots/Private/x.mov`, mac.id)).toBe(true);
  });
});

describe("PUT /api/devices/storage/folders/:id/leave-out", () => {
  const app = new Hono<{ Variables: AuthVars }>();
  app.use(async (c, next) => {
    c.set("user", { username: c.req.header("x-as") ?? "tia", role: c.req.header("x-role") ?? "admin" } as never);
    return next();
  });
  app.use(inRequestWorkspace);
  app.route("/api/devices/storage", storageApp);
  const put = (id: string, leaveOut: unknown, headers: Record<string, string> = {}) =>
    app.request(`/api/devices/storage/folders/${id}/leave-out`, { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ leaveOut }) });
  const listed = async () => ((await (await app.request("/api/devices/storage?all=1")).json()) as { folders: { id: string; leaveOut?: string[] }[] }).folders.find((f) => f.id === "fold_plain");

  it("a list an inner folder's was merged into may keep more than 50 names, never grow past them", async () => {
    const many = Array.from({ length: 52 }, (_, i) => `Tiny ${i}`);
    await changeStorage("tia", (st) => {
      st.folders.find((f) => f.id === "fold_plain")!.leaveOut = many;
    });
    expect((await put("fold_plain", many)).status).toBe(200);
    expect((await put("fold_plain", many.slice(1))).status).toBe(200);
    expect((await put("fold_plain", [...many, "Tiny 52"])).status).toBe(400);
    expect((await put("fold_plain", [])).status).toBe(200);
  });

  it("refuses another account, a guest, a path or a list that is not names", async () => {
    expect((await put("fold_plain", ["x"], { "x-as": "bo" })).status).toBe(404);
    expect((await put("fold_plain", ["x"], { "x-role": "visitor" })).status).toBe(403);
    expect((await put("fold_plain", ["a/b"])).status).toBe(400);
    expect((await put("fold_plain", [".."])).status).toBe(400);
    expect((await put("fold_plain", "x")).status).toBe(400);
    expect((await listed())?.leaveOut).toBeUndefined();
  });
});

describe("a folder kept in a hidden folder of a Media folder", () => {
  const app = new Hono<{ Variables: AuthVars }>();
  app.use(async (c, next) => {
    c.set("user", { username: "tia", role: "admin" } as never);
    return next();
  });
  app.use(inRequestWorkspace);
  app.route("/api/devices/storage", storageApp);
  const add = (p: string) =>
    app.request("/api/devices/storage/folders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "footage", host: mac.id, path: p }) });

  it("is added by itself (the outer folder's scan skips hidden folders), stays listed and its files index; a plain inner one is refused", async () => {
    const HIDDEN = `${LEFT}/- MASTER B-ROLL/.archive/blurred`;
    expect((await add(`${LEFT}/- MASTER B-ROLL`)).status).toBe(400);
    expect((await add(HIDDEN)).status).toBe(200);
    const kept = (await storageOf("tia")).folders.find((f) => f.origin.path === HIDDEN);
    expect(kept).toBeTruthy();
    const answer = await report(kept!.id, HIDDEN, ["roll-blurred.mp4"]);
    expect(answer.index).toEqual([{ folder: kept!.id, path: `${HIDDEN}/roll-blurred.mp4` }]);
  });
});
