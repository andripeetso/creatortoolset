// Face Blur's automatic covers: what is queued when a file comes into the Media Library, the claim by the Mac that has it,
// the AI's answer, the copy recorded as the clip's blurred version, and each way a file ends (docs/face-blur-intake-prd.md
// §3a). Only the person's AI and the Macs are stood in.
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? process.env.TMPDIR ?? tmpdir(), "blur-faces-auto-"));
process.env.LIBRARY_DISK_RESERVE_GB = "0";
delete process.env.APP_SECRET;

const ai = vi.hoisted(() => ({ configured: true, answer: async (_question: string): Promise<string> => '{"blur": []}' }));
vi.mock("../../api/ai-vision", () => ({
  anyVisionConfigured: () => ai.configured,
  completeVisionWithFallback: async (_s: string, question: string, _i: unknown[], _sig: unknown, parse: (t: string) => unknown) => ({ value: parse(await ai.answer(question)), provider: "test" }),
}));
const macs = vi.hoisted(() => ({ online: new Set<string>(["mac-1"]), kinds: ["faceblur-intake"] as string[] }));
vi.mock("../../api/lib/devices", async (real) => {
  const actual = await real<typeof import("../../api/lib/devices")>();
  return {
    ...actual,
    deviceOf: (id: string) => (id === "mac-1" ? { id: "mac-1", owner: "ana", name: "Ana's Mac", kinds: macs.kinds } : actual.deviceOf(id)),
    isOnline: (id: string) => macs.online.has(id),
    listDevices: (keep: (d: unknown) => boolean) => [{ id: "mac-1", owner: "ana", name: "Ana's Mac", kinds: macs.kinds }].filter(keep),
  };
});

const { Hono } = await import("hono");
const { fileBlur, libraryDb, playOf } = await import("../../api/library/db");
const { libraryApp, saveToLibrary } = await import("../../api/library/routes");
const { searchApp } = await import("../../api/library/search");
const { default: plugin, autoJobs, initAutoStore, outOf, queueVersion, resetAuto, sweep, AUTO_LIMITS } = await import("./plugin");

const dir = process.env.DATA_DIR;
const autoDir = () => path.join(dir, "plugins", "blur-faces");
const clearAutoStore = () => {
  for (const name of ["auto.json", "auto.json.bak", "auto.db", "auto.db-wal", "auto.db-shm"]) {
    rmSync(path.join(autoDir(), name), { recursive: true, force: true });
  }
};
const mac = { id: "mac-1", owner: "ana" };
const app = new Hono<{ Variables: { user: unknown } }>();
app.use(async (c, next) => {
  c.set("user", { username: "ana", role: "user", off: [] });
  await next();
});
app.route("/api/x/blur-faces", plugin.routes!);
app.route("/api/library", libraryApp);
app.route("/api/library", searchApp);
const call = (method: string, url: string, body?: unknown) =>
  app.request(`/api/x/blur-faces${url}`, { method, headers: { "Content-Type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const settings = (s: Record<string, unknown>) => call("PUT", "/settings", { mode: "all", who: "Every child's face", look: "blur", resolution: "1080", bitrate: 20, location: "folder", ...s });
const SHA = "a".repeat(64);
const FACES = { faces: [{ id: "F1", picture: "/9j/AAAA", note: "middle left of the frame; 12% of its width; seen for 4.2 s" }], sha256: SHA };
const answerOf = (v: string) => (libraryDb().prepare("SELECT a.blur FROM assets a JOIN asset_versions v ON v.asset_id = a.id WHERE v.id = ?").get(v) as { blur: string | null }).blur;
const auto = async () => (await (await call("GET", "/auto")).json()) as { can: boolean; why?: string; pausedUntil?: number; held?: boolean; running: string[]; failed: { versionId: string; error: string }[] };

let n = 0;
/** A file added to Ana's library the way an upload adds one, with its blur answer (marked Blur faces by default); its version id. */
async function added(ext: "mp4" | "jpg" | "m4a", blur: "yes" | "no" = "yes"): Promise<string> {
  const bytes = ext === "jpg" ? Buffer.from([0xff, 0xd8, 0xff, 0xe0, ++n]) : Buffer.from(`\0\0\0\x18ftypmp42${++n}`, "latin1");
  const file = path.join(dir, `in-${n}.${ext}`);
  writeFileSync(file, bytes);
  const r = await saveToLibrary("ana", file, `Tiny take ${n}.${ext}`, [], "lib_a", true);
  if (!r || !("versionId" in r)) throw new Error(`not added: ${JSON.stringify(r)}`);
  libraryDb().prepare("UPDATE assets SET blur = ? WHERE current_version_id = ?").run(blur, r.versionId);
  // indexed where it is on Ana's Mac (on-mac.ts): its path there and that Mac
  libraryDb().prepare("UPDATE asset_versions SET mac_path = ?, mac_device = 'mac-1' WHERE id = ?").run(`/Volumes/Tiny/Footage/take-${n}.${ext}`, r.versionId);
  return r.versionId;
}
const event = (versionId: string) => ({ libraryId: "lib_a", versionId, owner: "ana" });
const assets = () => (libraryDb().prepare("SELECT title FROM assets WHERE library_id = 'lib_a' ORDER BY created_at, title").all() as { title: string }[]).map((a) => a.title);

beforeAll(async () => {
  // the library's own account (access.ts accountOf): its covered copy becomes the clip's blurred render
  (await import("../../api/users")).createUser("ana", "secret-ana-acrobatics");
  // Upload all: the server keeps what is saved here (under none a save goes to a computer: library/save-on-computer.test.ts)
  libraryDb().prepare(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_a', 'ana', 'A', 'local', '{"upload":"all"}', 0)`).run();
});
beforeEach(async () => {
  ai.configured = true;
  ai.answer = async () => '{"blur": []}';
  macs.online = new Set(["mac-1"]);
  macs.kinds = ["faceblur-intake"];
  // nothing left over from the test before
  await resetAuto();
  clearAutoStore();
});

describe("what comes into the Media Library", () => {
  it("is queued only for a file marked Blur faces with no blurred render yet, on a Mac, and only photos and videos", async () => {
    expect(await queueVersion(event(await added("mp4", "no")))).toBe(false);
    const done = await added("mp4");
    libraryDb().prepare("UPDATE asset_versions SET blurred_of = sha256 WHERE id = ?").run(done); // a blurred render itself
    expect(await queueVersion(event(done))).toBe(false);
    const server = await added("mp4");
    libraryDb().prepare("UPDATE asset_versions SET mac_path = NULL, mac_device = NULL WHERE id = ?").run(server); // on no Mac
    expect(await queueVersion(event(server))).toBe(false);
    expect(await queueVersion(event(await added("mp4")))).toBe(true);
    expect(await queueVersion(event(await added("jpg")))).toBe(true);
    expect(await queueVersion(event(await added("m4a")))).toBe(false);
    expect(autoJobs.waits("ana", "mac-1")).toBe(true);
    expect(autoJobs.waits("ana", "mac-2")).toBe(false); // not the Mac that has them
    expect(autoJobs.waits("bo", "mac-1")).toBe(false);
  });

  it("is queued once, even when it is read again", async () => {
    await settings({});
    const v = await added("mp4");
    expect(await queueVersion(event(v))).toBe(true);
    expect(await queueVersion(event(v))).toBe(false);
  });

  it("queues every file already waiting when the server starts", async () => {
    await settings({});
    const v = await added("mp4");
    expect(await sweep()).toBeGreaterThanOrEqual(1);
    expect(await queueVersion(event(v))).toBe(false); // the sweep has it
  });
});

describe("the Mac that has the file", () => {

  it("counts in the library's progress only while its Mac can take the file: never offline, nor a sleeping Mac's running one", async () => {
    await settings({});
    const v = await added("mp4");
    await queueVersion(event(v));
    const waiting = [{ versionId: v, waiting: true }];
    expect(autoJobs.preparing("lib_a")).toEqual([{ versionId: v }]);
    expect(autoJobs.preparing("lib_b")).toEqual([]);
    macs.online = new Set();
    expect(autoJobs.preparing("lib_a")).toEqual(waiting);
    macs.online = new Set(["mac-1"]);
    expect(autoJobs.claim(mac)).not.toBeNull();
    expect(autoJobs.preparing("lib_a")).toEqual([{ versionId: v, running: true }]);
    macs.online = new Set(); // asleep mid-file: nothing has released it yet
    expect(autoJobs.preparing("lib_a")).toEqual(waiting);
    macs.online = new Set(["mac-1"]);
    ai.configured = false;
    expect(autoJobs.preparing("lib_a")).toEqual([{ ...waiting[0], why: "Needs an AI provider", href: "/settings/providers" }]); // What's made says what it needs
  });

  it("writes the copy at the resolution and bitrate set, into the folder the location says", async () => {
    await settings({ resolution: "original", bitrate: 80, location: "beside" });
    const v = await added("mp4");
    await queueVersion(event(v));
    const job = autoJobs.claim(mac)!;
    expect(job.options).toMatchObject({ longSide: "0", bitrate: "80000000", out: "/Volumes/Tiny/Footage" });
    expect(outOf({ location: "custom", folder: "/Volumes/Tiny/Copies" }, "/q", "/Volumes/Tiny/Footage/a.mp4")).toBe("/Volumes/Tiny/Copies");
    expect(outOf({ location: "custom", folder: "" }, "/q", "/Volumes/Tiny/Footage/a.mp4")).toBe("/q"); // no folder chosen yet: the Blurred folder
    expect(outOf({ location: "folder", folder: "/x" }, "/q", "/Volumes/Tiny/Footage/a.mp4")).toBe("/q");
  });

  it("is handed its path, the folder for the copy and the style, and only with an AI provider and Which faces", async () => {
    await settings({ look: "mosaic", strength: 0.9, size: 1.5 });
    const v = await added("mp4");
    await queueVersion(event(v));
    expect(autoJobs.claim({ id: "mac-2", owner: "ana" })).toBeNull(); // another Mac of the account
    ai.configured = false;
    expect(autoJobs.claim(mac)).toBeNull();
    ai.configured = true;
    await call("PUT", "/settings", { who: "  " });
    expect(autoJobs.claim(mac)).toBeNull();
    await call("PUT", "/settings", { who: "Every child's face" });
    const job = autoJobs.claim(mac)!;
    expect(job).toMatchObject({
      kind: "faceblur-intake",
      options: { media: "video", look: "mosaic", strength: "0.9", softness: "0.45", size: "1.5", color: "#343434", longSide: "1920", bitrate: "20000000" },
    });
    expect(job.options!.path).toMatch(/^\/Volumes\/Tiny\/Footage\/take-\d+\.mp4$/);
    expect(job.options!.out).toBe("/Volumes/Tiny/Footage/Blurred"); // no Media folder set up here: beside the original
    expect(job.options!.mode).toBeUndefined(); // always the faces described
    expect(await autoJobs.input()).toBeNull(); // the original is never sent
    expect((await auto()).running).toEqual([v]);
  });

  it("records the copy as its original's blurred render, played in its place and never covered again", async () => {
    await settings({});
    const v = await added("mp4");
    await queueVersion(event(v));
    const job = autoJobs.claim(mac)!;
    ai.answer = async () => '{"blur": ["F1"]}';
    expect(await autoJobs.answer("mac-1", job.id, { made: { path: "/x.mp4", size: 1, quick: "q" } })).toMatchObject({ status: 400 }); // sha first
    expect(await autoJobs.answer("mac-1", job.id, FACES)).toEqual({ reply: { blur: ["F1"] } });
    expect((libraryDb().prepare("SELECT full_sha256 FROM asset_versions WHERE id = ?").get(v) as { full_sha256: string }).full_sha256).toBe(SHA);
    const made = { path: "/Volumes/Tiny/Footage/Blurred/take blurred.mp4", size: 4321, quick: "copy-quick", duration: 4, width: 1920, height: 1080 };
    expect(await autoJobs.answer("mac-1", job.id, { made })).toEqual({ reply: { ok: true } });
    const blurred = fileBlur(v)?.blurredVersionId;
    expect(blurred).toBeTruthy();
    expect(playOf(v)).toBe(blurred); // the AI Editor reads it in the original's place
    const row = libraryDb().prepare("SELECT asset_id, mac_path, source_key FROM asset_versions WHERE id = ?").get(blurred!) as { asset_id: string; mac_path: string; source_key: string };
    expect(row.mac_path).toBe(made.path); // on the Mac, nothing uploaded
    expect(row.source_key).toMatch(/^mac:/);
    const original = libraryDb().prepare("SELECT asset_id FROM asset_versions WHERE id = ?").get(v) as { asset_id: string };
    expect(row.asset_id).toBe(original.asset_id); // a version of the original's own clip
    expect(await queueVersion(event(blurred!))).toBe(false);
    expect(await queueVersion(event(v))).toBe(false);
    // the library uploads (all hosts proxies): its Mac makes the team's proxy from the copy and sends it
    expect(libraryDb().prepare("SELECT 1 FROM jobs WHERE version_id = ? AND kind = 'send'").get(blurred!)).toBeTruthy();

    // Undo: the clip plays its original again, the copy's version is gone, and the intake holds until Resume
    const before = Date.now() - 60_000;
    const undo = (await (await call("POST", "/auto/undo", { since: before })).json()) as { reverted: { versionId: string; macPath: string }[] };
    expect(undo.reverted).toEqual([{ versionId: blurred, macPath: made.path }]);
    expect((libraryDb().prepare("SELECT current_version_id AS c FROM assets WHERE id = ?").get(original.asset_id) as { c: string }).c).toBe(v);
    expect(libraryDb().prepare("SELECT 1 FROM asset_versions WHERE id = ?").get(blurred!)).toBeUndefined();
    expect(await queueVersion(event(v))).toBe(true); // queued again, but held
    expect(autoJobs.claim(mac)).toBeNull();
    expect((await auto()).held).toBe(true);
    // What's made says why the file waits, and where it is turned on again
    expect(autoJobs.preparing("lib_a")).toEqual([{ versionId: v, waiting: true, why: "Face Blur is off for new files", href: "/settings/blur-faces" }]);
    await call("PUT", "/auto", { on: true });
    expect((await auto()).held).toBe(false);

    // the library's Stop holds it as well, until the switch turns it on again
    plugin.start?.();
    const { emitEvent } = await import("../../api/lib/events");
    // a member's Stop leaves the owner's covers running: the hold is the owner's to lift
    emitEvent("library.stopped", { libraryId: "lib_a", by: "bo" });
    await new Promise((r) => setTimeout(r, 20));
    expect((await auto()).held).toBe(false);
    emitEvent("library.stopped", { libraryId: "lib_a", by: "ana" });
    await vi.waitFor(async () => expect((await auto()).held).toBe(true));
    await call("PUT", "/auto", { on: true });
    expect(autoJobs.claim(mac)).toBeTruthy();
  });

  it("does not enqueue a send job for a blurred copy when the clip was kept on this computer (upload='no')", async () => {
    await settings({});
    const v = await added("mp4");
    libraryDb().prepare("UPDATE assets SET upload = 'no' WHERE current_version_id = ?").run(v);
    await queueVersion(event(v));
    const job = autoJobs.claim(mac)!;
    ai.answer = async () => '{"blur": ["F1"]}';
    expect(await autoJobs.answer("mac-1", job.id, { ...FACES, sha256: "e".repeat(64) })).toEqual({ reply: { blur: ["F1"] } });
    const made = { path: "/Volumes/Tiny/Footage/Blurred/private blurred.mp4", size: 2222, quick: "private-copy-quick", duration: 4, width: 1920, height: 1080 };
    expect(await autoJobs.answer("mac-1", job.id, { made })).toEqual({ reply: { ok: true } });
    const blurred = fileBlur(v)?.blurredVersionId;
    expect(blurred).toBeTruthy();
    expect(libraryDb().prepare("SELECT 1 FROM jobs WHERE version_id = ? AND kind = 'send'").get(blurred!)).toBeUndefined();
  });

  it("a disk that is not connected gives the file back, not offered to that Mac again for a while", async () => {
    await settings({});
    await queueVersion(event(await added("mp4")));
    const job = autoJobs.claim(mac)!;
    expect(await autoJobs.answer("mac-1", job.id, { back: "The disk is not connected" })).toEqual({ reply: { ok: true } });
    expect(autoJobs.claim(mac)).toBeNull();
    expect((await auto()).failed).toEqual([]);
  });

  it("an AI provider that cannot answer gives the file back with no try and pauses the account, never fails it", async () => {
    await settings({});
    const v = await added("mp4");
    await queueVersion(event(v));
    const job = autoJobs.claim(mac)!;
    ai.answer = async () => {
      throw Object.assign(new Error("429 rate_limit_error"), { limited: { until: Date.now() + 60_000 } });
    };
    expect(await autoJobs.answer("mac-1", job.id, FACES)).toMatchObject({ status: 409, back: true });
    expect(autoJobs.claim(mac)).toBeNull(); // paused
    const a = await auto();
    expect(a.pausedUntil).toBeGreaterThan(Date.now());
    expect(a.failed).toEqual([]);
    expect(answerOf(v)).toBe("yes");

    // simulated restart: memory cache cleared, auto.json kept on disk
    await resetAuto();
    expect(autoJobs.claim(mac)).toBeNull();
    expect((await auto()).pausedUntil).toBeGreaterThan(Date.now());

    // explicit resume clears the persisted pause immediately
    await call("PUT", "/auto", { on: true });
    expect((await auto()).pausedUntil).toBeUndefined();
    expect(autoJobs.claim(mac)).toBeTruthy();
  });

  it("an answer the AI can't give for one file (no list) is a try for that file, never a pause: three, and it fails", async () => {
    await settings({});
    const v = await added("mp4");
    await queueVersion(event(v));
    ai.answer = async () => "I can't help with that.";
    for (let t = 1; t <= AUTO_LIMITS.tries; t++) {
      const job = autoJobs.claim(mac)!;
      expect(job).toBeTruthy(); // not paused: the next file (here the same) is handed out at once
      expect(await autoJobs.answer("mac-1", job.id, FACES)).toMatchObject({ status: 409 });
    }
    const a = await auto();
    expect(a.pausedUntil).toBeUndefined();
    expect(a.failed.map((f) => f.versionId)).toEqual([v]);
    expect(autoJobs.claim(mac)).toBeNull();
  });

  it("a copy taken in as a clip of its own first is a failure, kept, so the sweep never queues its original again", async () => {
    await settings({});
    const v = await added("mp4");
    await queueVersion(event(v));
    const job = autoJobs.claim(mac)!;
    ai.answer = async () => '{"blur": ["F1"]}';
    await autoJobs.answer("mac-1", job.id, FACES);
    const made = { path: "/Volumes/Tiny/Footage/Blurred/raced blurred.mp4", size: 999, quick: "raced-quick" };
    // the Mac's folder scan indexed the copy before its record came
    const { indexOnMac } = await import("../../api/library/on-mac");
    await indexOnMac("lib_a", "ana", { name: "raced blurred.mp4", path: made.path, size: made.size, quick: made.quick, device: "mac-1", frames: [] });
    expect(await autoJobs.answer("mac-1", job.id, { made })).toMatchObject({ status: 409 });
    expect((await auto()).failed.map((f) => f.versionId)).toEqual([v]);
    expect(await queueVersion(event(v))).toBe(false); // what the sweep asks for each waiting file
  });

  it("goes back in the queue when its Mac goes quiet, and fails after three times", async () => {
    await settings({});
    await queueVersion(event(await added("mp4")));
    for (let i = 0; i < AUTO_LIMITS.tries; i++) {
      macs.online = new Set(["mac-1"]);
      expect(autoJobs.claim(mac)).not.toBeNull();
      macs.online = new Set();
      // waits() stays read-only: it reports whether a stale job is reclaimable without mutating SQLite
      expect(autoJobs.waits("ana", "mac-1")).toBe(i + 1 < AUTO_LIMITS.tries);
      // claim() performs the stale release write
      expect(autoJobs.claim({ id: "mac-2", owner: "ana" })).toBeNull();
    }
    expect(autoJobs.waits("ana", "mac-1")).toBe(false);
    expect((await auto()).failed.at(-1)?.error).toMatch(/three times/);
  });
});

describe("correcting one photo", () => {
  const who = "Blur the child only. Leave the adults clear.";
  const correct = (versionId: string) => call("POST", "/auto/correct", { versionId, who });
  const status = async (versionId: string) => (await call("GET", `/auto/correct/${versionId}`)).json();
  async function photo() {
    await settings({ who: "Everyone" });
    const original = await added("jpg");
    const faces = { ...FACES, sha256: n.toString(16).padStart(64, "0") };
    const made = { path: `/Volumes/Tiny/Blurred/photo-${n}.jpg`, size: 1234, quick: `blur-${n}` };
    await queueVersion(event(original));
    const first = autoJobs.claim(mac)!;
    ai.answer = async () => '{"blur":["F1"]}';
    await autoJobs.answer(mac.id, first.id, faces);
    await autoJobs.answer(mac.id, first.id, { made });
    const copy = fileBlur(original)!.blurredVersionId!;
    const current = () => (libraryDb().prepare("SELECT current_version_id AS id FROM assets WHERE id = (SELECT asset_id FROM asset_versions WHERE id = ?)").get(original) as { id: string }).id;
    expect(current()).toBe(copy);
    return { original, copy, current, faces, first, made };
  }

  async function switchBlur(versionId: string, blur: "yes" | "no") {
    const asset = libraryDb().prepare("SELECT asset_id FROM asset_versions WHERE id = ?").get(versionId)!.asset_id;
    const r = await app.request(`/api/library/lib_a/assets/${asset}/blur?device=mac-1`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ versionId, blur }),
    });
    expect(r.status).toBe(200);
    return r.json();
  }

  it("restores an earlier correction, keeping the manual description and the editor on the selected copy", async () => {
    const { copy, current, faces, made, original } = await photo();
    const db = libraryDb();
    const caption = (id: string) => db.prepare("SELECT text FROM descriptions WHERE version_id = ? AND source = 'user'").get(id)?.text;
    const edit = (text: string) => db.prepare("INSERT OR REPLACE INTO descriptions (version_id, source, text, created_at) VALUES (?, 'user', ?, ?)").run(current(), text, Date.now());
    const redo = async (quick: string, path: string) => {
      expect((await correct(current())).status).toBe(200);
      const job = autoJobs.claim(mac)!;
      await autoJobs.answer(mac.id, job.id, faces);
      return autoJobs.answer(mac.id, job.id, { made: { ...made, quick, path } });
    };
    edit("My words");
    expect(await redo(made.quick + "-new", made.path + "-new.jpg")).toEqual({ reply: { ok: true } });
    expect(current()).not.toBe(copy);
    expect(caption(current())).toBe("My words");
    edit("Revised");
    expect(await redo(made.quick, made.path + "-again.jpg")).toEqual({ reply: { ok: true } });
    expect(current()).toBe(copy);
    expect(playOf(original)).toBe(copy);
    expect(caption(copy)).toBe("Revised");
    expect(await redo(made.quick, made.path + "-same.jpg")).toMatchObject({ error: "The same faces were blurred" });
    await switchBlur(copy, "no");
    expect(caption(original)).toBe("Revised");
    expect(await switchBlur(original, "yes")).toMatchObject({ card: { versionId: copy, photoPath: expect.stringMatching(/\.jpg$/) } });
    expect(current()).toBe(copy);
    const asset = db.prepare("SELECT asset_id FROM asset_versions WHERE id = ?").get(copy)!.asset_id;
    const clear = await app.request(`/api/library/lib_a/assets/${asset}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ description: "" }),
    });
    expect(clear.status).toBe(200);
    await switchBlur(copy, "no");
    expect(caption(original)).toBeUndefined();
  });

  it("clears the failed correction from Settings and the photo after Use original", async () => {
    plugin.start?.();
    const { copy, current, faces, original } = await photo();
    await correct(copy);
    ai.answer = async () => '{"blur":[]}';
    await autoJobs.answer(mac.id, autoJobs.claim(mac)!.id, faces);
    expect((await auto()).failed).toHaveLength(1);
    await switchBlur(copy, "no");
    expect(current()).toBe(original);
    expect((await auto()).failed).toEqual([]);
    await switchBlur(original, "yes");
    expect(await status(copy)).toEqual({});
  });

  it("applies one instruction to the original, keeping the current copy until its replacement is ready", async () => {
    const { original, copy, current, first, faces, made } = await photo();
    const other = await added("jpg");
    await queueVersion(event(other));
    expect((await correct(original)).status).toBe(404);
    expect((await call("POST", "/auto/correct", { versionId: copy, who: " " })).status).toBe(400);
    expect((await correct(copy)).status).toBe(200);
    expect((await correct(copy)).status).toBe(409);
    expect(await status(copy)).toEqual({ state: "queued", who });
    await resetAuto();
    initAutoStore();
    const job = autoJobs.claim(mac)!;
    expect(job.options?.path).toMatch(/\.jpg$/);
    expect(job.options?.path).toBe(first.options?.path);
    const answer = vi.fn(async (_question: string) => '{"blur":["F1"]}');
    ai.answer = answer;
    expect(await autoJobs.answer(mac.id, job.id, faces)).toEqual({ reply: { blur: ["F1"] } });
    expect(answer.mock.calls[0]![0]).toContain(who);
    expect(current()).toBe(copy);
    const replacement = { ...made, path: made.path.replace(".jpg", "-fix.jpg"), quick: made.quick + "-fix" };
    expect(await autoJobs.answer(mac.id, job.id, { made: replacement })).toEqual({ reply: { ok: true } });
    expect(current()).not.toBe(copy);
    expect(current()).toBe(playOf(original));
    expect((await correct(copy)).status).toBe(404);
    expect(await status(copy)).toEqual({});
    const next = autoJobs.claim(mac)!;
    await autoJobs.answer(mac.id, next.id, FACES);
    expect(answer.mock.calls[1]![0]).toContain("Everyone");
  });

  it("keeps the existing blur on an empty match and refuses a different file at the same path", async () => {
    const { copy, current, original, faces } = await photo();
    await correct(copy);
    ai.answer = async () => '{"blur":[]}';
    expect(await autoJobs.answer(mac.id, autoJobs.claim(mac)!.id, faces)).toMatchObject({ status: 409, back: true });
    expect((await auto()).failed).toMatchObject([{ versionId: copy, error: "No faces matched" }]);
    expect((await correct(copy)).status).toBe(200);
    expect(await autoJobs.answer(mac.id, autoJobs.claim(mac)!.id, FACES)).toMatchObject({ status: 409, error: "The original photo changed" });
    expect(current()).toBe(copy);
    expect(answerOf(original)).toBe("yes");
  });

  it("refuses corrections from a read-only view or a different account", async () => {
    const { copy } = await photo();
    const viewer = new Hono<{ Variables: { user: unknown } }>();
    viewer.use(async (c, next) => {
      const username = c.req.header("x-as");
      c.set("user", { username, role: "user", off: [], viewOnly: username === "ana" });
      await next();
    });
    viewer.route("/", plugin.routes!);
    const post = (username: string) => viewer.request("/auto/correct", { method: "POST", headers: { "x-as": username, "Content-Type": "application/json" }, body: JSON.stringify({ versionId: copy, who }) });
    expect((await post("ana")).status).toBe(403);
    expect((await post("other")).status).toBe(404);
    expect(await status(copy)).toEqual({});
  });

  it("drops a correction when the photo goes to the trash during the pick", async () => {
    const { copy, current, faces } = await photo();
    await correct(copy);
    ai.answer = async () => {
      libraryDb().prepare("UPDATE assets SET trashed_at = 1 WHERE current_version_id = ?").run(copy);
      return '{"blur":["F1"]}';
    };
    expect(await autoJobs.answer(mac.id, autoJobs.claim(mac)!.id, faces)).toMatchObject({ status: 404 });
    expect(current()).toBe(copy);
    expect(await status(copy)).toEqual({});
  });
});

describe("Settings", () => {
  it("shows what is missing", async () => {
    await settings({});
    expect(await auto()).toMatchObject({ can: true });
    ai.configured = false;
    expect(await auto()).toMatchObject({ can: false, why: "Needs an AI provider" });
    ai.configured = true;
    macs.kinds = ["faceblur"]; // a Mac app from before
    expect(await auto()).toMatchObject({ can: false, why: "Needs the Mac app" });
  });
});

describe("workspaces", () => {
  it("covers new files only in a workspace where Face Blur is on: after the update, the one the account works in today", async () => {
    const { setPluginsForTest } = await import("../../api/lib/plugin-workspaces");
    // installed before Face Blur could be on per workspace (the first boot's list names it)
    await setPluginsForTest([plugin], ["blur-faces"]);
    const projects = path.join(dir, "workshop", "projects");
    mkdirSync(projects, { recursive: true });
    for (const [id, name, createdAt] of [["ws-tiny", "Tiny Acrobatics", 1], ["ws-homes", "Tiny Homes", 2]] as const)
      writeFileSync(path.join(projects, `${id}.json`), JSON.stringify({ id, owner: "ana", name, createdAt, updatedAt: createdAt }));
    mkdirSync(path.join(dir, "workshop", "users"), { recursive: true });
    writeFileSync(path.join(dir, "workshop", "users", "ana.json"), JSON.stringify({ currentProjectId: "ws-tiny" }));
    for (const [lib, ws] of [["lib_tiny", "ws-tiny"], ["lib_homes", "ws-homes"]])
      libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, 'ana', ?, 'local', ?, 0)").run(lib, lib, JSON.stringify({ projectId: ws }));
    await settings({}); // in the workspace this request works in, the current one
    const into = async (lib: string) => {
      const v = await added("jpg");
      return queueVersion({ libraryId: lib, versionId: v, owner: "ana" });
    };
    expect(await into("lib_homes")).toBe(false);
    expect(await into("lib_tiny")).toBe(true);
    // switched on in Tiny Homes too, with the switch there on: covered there as well
    const { pluginWorkspacesApp } = await import("../../api/lib/plugin-workspaces");
    const api = new Hono<{ Variables: { user: unknown } }>();
    api.use(async (c, next) => {
      c.set("user", { username: "ana", role: "user", off: [] });
      await next();
    });
    api.route("/api/plugins", pluginWorkspacesApp);
    const put = await api.request("/api/plugins/blur-faces/workspaces", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ only: ["ws-tiny", "ws-homes"] }) });
    expect(put.status).toBe(200);
    expect(await into("lib_homes")).toBe(true);
  });
});

// last: its blurred copy is one more for the Undo above to take back
describe("a file the server held for its blur", () => {
  it("a file the server held for its blur (a phone's or a browser's): with no face it is the clip's uploaded original under Upload → Blurred and deleted otherwise; blurred, it is deleted", async () => {
    await settings({});
    const { heldFile } = await import("../../api/library/held");
    /** A file held for its blur whose master is on Ana's Mac: its bytes wait outside the library's store (api/library/held.ts). */
    const held = async () => {
      const v = await added("mp4");
      mkdirSync(path.dirname(heldFile(v)), { recursive: true });
      writeFileSync(heldFile(v), `held ${v}`);
      libraryDb().prepare("UPDATE asset_versions SET held = 1, source_key = 'mac:' || id WHERE id = ?").run(v);
      await queueVersion(event(v));
      return { v, job: autoJobs.claim(mac)! };
    };
    const row = (v: string) => libraryDb().prepare("SELECT held, source_key FROM asset_versions WHERE id = ?").get(v);
    const upload = (u: string) => libraryDb().prepare("UPDATE libraries SET settings = json_set(settings, '$.upload', ?) WHERE id = 'lib_a'").run(u);
    const kept = await held();
    await autoJobs.answer("mac-1", kept.job.id, { nothing: "No face found", sha256: "b".repeat(64) });
    expect(row(kept.v)).toEqual({ held: null, source_key: `libraries/lib_a/v/${kept.v}/source` });
    expect(existsSync(heldFile(kept.v))).toBe(false);
    upload("proxies"); // the Blurred row off
    const dropped = await held();
    await autoJobs.answer("mac-1", dropped.job.id, { faces: FACES.faces, sha256: "c".repeat(64) }); // none matched
    expect(row(dropped.v)).toEqual({ held: null, source_key: `mac:${dropped.v}` });
    expect(existsSync(heldFile(dropped.v))).toBe(false);
    upload("all");
    const covered = await held();
    ai.answer = async () => '{"blur": ["F1"]}';
    await autoJobs.answer("mac-1", covered.job.id, { faces: FACES.faces, sha256: "d".repeat(64) });
    expect(existsSync(heldFile(covered.v))).toBe(true); // held until its blurred copy is in
    expect(await autoJobs.answer("mac-1", covered.job.id, { made: { path: "/Volumes/Tiny/Footage/Blurred/held blurred.mp4", size: 987, quick: "held-copy" } })).toEqual({ reply: { ok: true } });
    await vi.waitFor(() => expect(existsSync(heldFile(covered.v))).toBe(false));
    expect(row(covered.v)).toEqual({ held: null, source_key: `mac:${covered.v}` });
    // one that failed says why to whoever reads how far the file is (GET /api/library/:id/intake)
    const stuck = await held();
    expect(autoJobs.fail("mac-1", stuck.job.id, "The disk is full")).toBe(true);
    expect(autoJobs.preparing("lib_a")).toContainEqual({ versionId: stuck.v, failed: true, error: "The disk is full" });
    expect(row(stuck.v)).toEqual({ held: 1, source_key: `mac:${stuck.v}` });
  });
});

describe("background blurring after upload and deduplicating AI analysis", () => {
  it("sendLater -> recordDerived (clearing mac_path) still sweeps, claims via from_path, and attaches blurred version", async () => {
    await settings({});
    const { sendLater, recordDerived } = await import("../../api/library/derived");
    const db = libraryDb();
    const rawSha = "1".repeat(64);
    const sent = sendLater("lib_a", "ana", {
      filename: "SendLaterTake.mp4",
      size: 1234,
      fromPath: "/Volumes/Tiny/Footage/SendLaterTake.mp4",
      device: "mac-1",
      quick: "q-send-later",
      sha256: rawSha,
      blur: "yes",
    });
    expect("versionId" in sent).toBe(true);
    const { assetId, versionId } = sent as { assetId: string; versionId: string };
    const origFile = path.join(dir, "send-later-orig.mp4");
    writeFileSync(origFile, "send-later-original-bytes");
    await recordDerived(versionId, {
      files: { original: origFile },
      probe: { duration: 4, width: 1080, height: 1920, fps: 30, rotation: 0, format: "mp4", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" },
      sha256: rawSha,
    }, "ana");
    // recordDerived clears mac_path/mac_device once the original lands on the server, keeping from_path/from_device
    expect(db.prepare("SELECT mac_path, mac_device, from_path, from_device FROM asset_versions WHERE id = ?").get(versionId)).toEqual({
      mac_path: null, mac_device: null, from_path: "/Volumes/Tiny/Footage/SendLaterTake.mp4", from_device: "mac-1",
    });
    expect(await sweep()).toBeGreaterThanOrEqual(1);
    expect(autoJobs.preparing("lib_a")).toContainEqual({ versionId });
    // isolate this clip's job so earlier unblurred test clips in lib_a are not claimed first
    await resetAuto();
    clearAutoStore();
    expect(await queueVersion(event(versionId))).toBe(true);
    const job = autoJobs.claim(mac);
    expect(job?.options?.path).toBe("/Volumes/Tiny/Footage/SendLaterTake.mp4");
    ai.answer = async () => '{"blur": ["F1"]}';
    expect(await autoJobs.answer("mac-1", job!.id, { faces: FACES.faces, sha256: rawSha })).toEqual({ reply: { blur: ["F1"] } });
    const made = { path: "/Volumes/Tiny/Footage/Blurred/SendLaterTake blurred.mp4", size: 2222, quick: "q-send-later-blurred", duration: 4, width: 1080, height: 1920 };
    expect(await autoJobs.answer("mac-1", job!.id, { made })).toEqual({ reply: { ok: true } });
    const blurred = fileBlur(versionId)?.blurredVersionId;
    expect(blurred).toBeTruthy();
    expect((db.prepare("SELECT current_version_id AS c FROM assets WHERE id = ?").get(assetId) as { c: string }).c).toBe(blurred);
  });

  it("recordCopy mirrors analysis via blur-mirror and stops queued upload/visual jobs on the superseded original", async () => {
    await settings({});
    const { recordCopy } = await import("./copy");
    const db = libraryDb();
    db.prepare("UPDATE libraries SET settings = json_set(settings, '$.transcribe', json('true'), '$.describe', json('true')) WHERE id = 'lib_a'").run();
    const origSha = "2".repeat(64);
    const origV = await added("mp4");
    const assetId = (db.prepare("SELECT asset_id FROM asset_versions WHERE id = ?").get(origV) as { asset_id: string }).asset_id;
    db.prepare("UPDATE asset_versions SET full_sha256 = ?, look_level = 'high', cuts_by = 'scene' WHERE id = ?").run(origSha, origV);
    db.prepare("INSERT INTO transcripts (version_id, provider, language, text, segments, created_at, words, model) VALUES (?, 'whisper', 'en', 'hello everyone', '[]', 1, '[]', 'v3')").run(origV);
    db.prepare("INSERT INTO search_segments (version_id, seg, text) VALUES (?, 0, 'hello everyone')").run(origV);
    db.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at, roll, kind, stamp) VALUES (?, 'ai', 'Person jumping', 'openai', 1, 'broll', 'clip', 's1')").run(origV);
    db.prepare("INSERT INTO embeddings (version_id, chunk, start_s, model, dims, vec) VALUES (?, 0, 0, 'm1', 2, ?)").run(origV, Buffer.from([1, 2, 3, 4]));
    db.prepare("INSERT INTO stretches (version_id, seg, a, b, motion, action, clear, tags, text, ph, source, stamp, created_at, quality, flaws, camera) VALUES (?, 0, 0, 2, 'fast', 'jump', 1, 'outdoor', 'jumping', 'ph', 'ai', 's1', 1, 'good', '', 'handheld')").run(origV);
    db.prepare("INSERT INTO timelines (version_id, events, level, model, error, at) VALUES (?, '[]', 'high', 'm1', NULL, 1)").run(origV);
    db.prepare("INSERT INTO search_timeline (version_id, a, text) VALUES (?, 0, 'jump start')").run(origV);
    // queued upload/visual jobs on the original should stop once superseded; pending ON_ORIGINAL analysis stays on the original
    for (const kind of ["send", "proxy", "thumb", "sprite", "look"]) {
      db.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor) VALUES ('lib_a', ?, ?, 'queued', 'ana')").run(origV, kind);
    }
    const r = await recordCopy("lib_a", "ana", "mac-1", { path: "/Volumes/Tiny/Footage/Blurred/carry blurred.mp4", size: 3333, quick: "q-carry-blurred", duration: 4, width: 1080, height: 1920 }, origSha);
    expect("versionId" in r).toBe(true);
    const blurredV = (r as { versionId: string }).versionId;
    // analysis mirrored to blurred version
    expect(db.prepare("SELECT text FROM transcripts WHERE version_id = ?").get(blurredV)).toEqual({ text: "hello everyone" });
    expect(db.prepare("SELECT text FROM search_segments WHERE version_id = ?").get(blurredV)).toEqual({ text: "hello everyone" });
    expect(db.prepare("SELECT text FROM descriptions WHERE version_id = ?").get(blurredV)).toEqual({ text: "Person jumping" });
    expect(db.prepare("SELECT model FROM embeddings WHERE version_id = ?").get(blurredV)).toEqual({ model: "m1" });
    expect(db.prepare("SELECT text FROM stretches WHERE version_id = ?").get(blurredV)).toEqual({ text: "jumping" });
    await vi.waitFor(() => expect(db.prepare("SELECT text FROM search_stretches WHERE version_id = ?").get(blurredV)).toEqual({ text: "jumping" }));
    expect(db.prepare("SELECT look_level, cuts_by FROM asset_versions WHERE id = ?").get(blurredV)).toEqual({ look_level: "high", cuts_by: "scene" });
    expect(db.prepare("SELECT level FROM timelines WHERE version_id = ?").get(blurredV)).toEqual({ level: "high" });
    expect(db.prepare("SELECT text FROM search_timeline WHERE version_id = ?").get(blurredV)).toEqual({ text: "jump start" });
    // blurred version's transcribe/describe read done (not queued again); original's queued send/proxy/thumb/sprite stopped, look stays queued on original
    expect(db.prepare("SELECT kind, state FROM jobs WHERE version_id = ? AND kind IN ('transcribe', 'describe') ORDER BY kind").all(blurredV)).toEqual([
      { kind: "describe", state: "done" },
      { kind: "transcribe", state: "done" },
    ]);
    expect(db.prepare("SELECT kind, state FROM jobs WHERE version_id = ? AND kind IN ('send', 'proxy', 'thumb', 'sprite', 'look') ORDER BY kind").all(origV)).toEqual([
      { kind: "look", state: "queued" },
      { kind: "proxy", state: "stopped" },
      { kind: "send", state: "stopped" },
      { kind: "sprite", state: "stopped" },
      { kind: "thumb", state: "stopped" },
    ]);
    expect((db.prepare("SELECT current_version_id AS c FROM assets WHERE id = ?").get(assetId) as { c: string }).c).toBe(blurredV);
  });

  it("never pulls derived_from or proxy-only server versions, and isolates per-row errors in sweep", async () => {
    await settings({});
    const { taskFor } = await import("../../api/work/tasks");
    const db = libraryDb();
    // 1. Server-only derived_from version must not trigger pullStored
    const src = await added("mp4");
    const derived = await added("mp4");
    db.prepare("UPDATE asset_versions SET mac_path = NULL, mac_device = NULL WHERE id = ?").run(derived);
    db.prepare("INSERT INTO derived_from (version_id, source_version_id) VALUES (?, ?)").run(derived, src);
    expect(await queueVersion(event(derived))).toBe(false);
    expect(taskFor("library-save", `pull:${derived}`)).toBeUndefined();

    // 2. Proxy-only version (source_key === proxy storage_key) must be skipped by sweep
    const proxyOnly = await added("mp4");
    const proxyKey = (db.prepare("SELECT source_key FROM asset_versions WHERE id = ?").get(proxyOnly) as { source_key: string }).source_key;
    db.prepare("UPDATE asset_versions SET mac_path = NULL, mac_device = NULL WHERE id = ?").run(proxyOnly);
    db.prepare("INSERT INTO derivatives (version_id, kind, storage_key) VALUES (?, 'proxy', ?)").run(proxyOnly, proxyKey);

    // 3. Broken blob on one server-only version must not stop sweep from queuing subsequent valid clips
    const broken = await added("mp4");
    db.prepare("UPDATE asset_versions SET mac_path = NULL, mac_device = NULL, source_key = 'libraries/lib_a/v/missing/source', quick = NULL WHERE id = ?").run(broken);
    const valid = await added("mp4");
    await resetAuto();
    clearAutoStore();
    expect(await sweep()).toBeGreaterThanOrEqual(1);
    expect(taskFor("library-save", `pull:${proxyOnly}`)).toBeUndefined();
    expect(autoJobs.preparing("lib_a")).toContainEqual({ versionId: valid });
  });
});

describe("SQLite auto queue & legacy auto.json migration", () => {
  it("migrates legacy map auto.json atomically into auto.db, backs up auto.json.bak, and preserves state across restarts", async () => {
    await settings({});
    const vQueued = await added("mp4");
    const vFailed = await added("mp4");
    const vFresh = await added("mp4");
    const futurePause = Date.now() + 60_000;
    const legacyPath = path.join(autoDir(), "auto.json");
    const backupPath = path.join(autoDir(), "auto.json.bak");
    const dbPath = path.join(autoDir(), "auto.db");

    mkdirSync(autoDir(), { recursive: true });
    writeFileSync(
      legacyPath,
      JSON.stringify({
        next: 42,
        jobs: {
          [vQueued]: {
            n: 7,
            versionId: vQueued,
            owner: "ana",
            libraryId: "lib_a",
            title: "Tiny take queued.mp4",
            kind: "video",
            state: "queued",
            mac: "mac-1",
            out: "/Volumes/Tiny/Footage/Blurred",
            since: 1_000,
            tries: 0,
          },
          [vFailed]: {
            n: 8,
            versionId: vFailed,
            owner: "ana",
            libraryId: "lib_a",
            title: "Tiny take failed.mp4",
            kind: "video",
            state: "failed",
            mac: "mac-1",
            out: "/Volumes/Tiny/Footage/Blurred",
            since: 2_000,
            tries: 3,
            error: "vision timed out",
          },
        },
        paused: { ana: futurePause },
      }),
    );

    // GET /auto before startup initAutoStore stays strictly read-only (does not create auto.db or migrate auto.json)
    expect((await auto()).failed).toEqual([]);
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(legacyPath)).toBe(true);

    initAutoStore();
    const beforeRestart = await auto();
    expect(beforeRestart.pausedUntil).toBe(futurePause);
    expect(beforeRestart.failed).toEqual([{ versionId: vFailed, title: "Tiny take failed.mp4", error: "vision timed out" }]);
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(legacyPath)).toBe(false);
    expect(existsSync(backupPath)).toBe(true);
    if (process.platform !== "win32") expect(statSync(dbPath).mode & 0o777).toBe(0o600);

    // Simulate restart and verify migrated jobs + pause + monotonic `next` survive in auto.db
    await resetAuto();
    const afterRestart = await auto();
    expect(afterRestart.pausedUntil).toBe(futurePause);
    expect(afterRestart.failed).toEqual([{ versionId: vFailed, title: "Tiny take failed.mp4", error: "vision timed out" }]);
    expect(autoJobs.preparing("lib_a")).toContainEqual({ versionId: vQueued, waiting: true });

    // Clear pause by turning auto on, then queue a fresh job and check `n` starts >= 42
    expect((await call("PUT", "/auto", { on: true })).status).toBe(200);
    expect(await queueVersion(event(vFresh))).toBe(true);
    const first = autoJobs.claim(mac);
    expect(first?.id).toBe(7);
    const second = autoJobs.claim(mac);
    expect(second?.id).toBe(42);
  });

  it("ignores legacy array-shaped auto.json without failing (matching sweep recovery) and persists retry error clearing across restart", async () => {
    await settings({});
    const vFailed = await added("mp4");
    const legacyPath = path.join(autoDir(), "auto.json");
    const backupPath = path.join(autoDir(), "auto.json.bak");
    mkdirSync(autoDir(), { recursive: true });
    writeFileSync(
      legacyPath,
      JSON.stringify({
        next: 10,
        jobs: [{ versionId: vFailed, state: "failed", error: "old format" }],
        paused: {},
      }),
    );

    // Read-only GET does not mutate or archive auto.json; startup initAutoStore discards array-format safely and backs it up
    expect((await auto()).failed).toEqual([]);
    expect(existsSync(legacyPath)).toBe(true);
    initAutoStore();
    expect((await auto()).failed).toEqual([]);
    expect(existsSync(legacyPath)).toBe(false);
    expect(existsSync(backupPath)).toBe(true);

    // Now fail a job and retry it, verifying error & tries are cleared durably across restart
    expect(await queueVersion(event(vFailed))).toBe(true);
    const claimed = autoJobs.claim(mac);
    expect(claimed).toBeTruthy();
    expect(autoJobs.fail("mac-1", claimed!.id, "temporary failure")).toBe(true);
    expect((await auto()).failed).toEqual([{ versionId: vFailed, title: expect.any(String), error: "temporary failure" }]);

    expect((await call("POST", "/auto/retry", { versionId: vFailed })).status).toBe(200);
    await resetAuto();
    expect((await auto()).failed).toEqual([]);
    expect(autoJobs.waits("ana", "mac-1")).toBe(true);
    const reclaimed = autoJobs.claim(mac);
    expect(reclaimed?.id).toBe(claimed!.id);
  });

  it("rejects stale answer() with 404 without deleting or overwriting a job whose lease was lost while awaiting AI", async () => {
    await settings({});
    const v = await added("mp4");
    await queueVersion(event(v));
    const claimed = autoJobs.claim(mac)!;

    let releaseAi!: () => void;
    const aiGate = new Promise<void>((r) => (releaseAi = r));
    let enteredAi!: () => void;
    const aiEntered = new Promise<void>((r) => (enteredAi = r));
    ai.answer = async () => {
      enteredAi();
      await aiGate;
      return '{"blur": []}';
    };

    const pendingAnswer = autoJobs.answer("mac-1", claimed.id, FACES);
    await aiEntered;

    // Mac-1 goes offline and claim() releases the stale running lease back to queued
    macs.online = new Set();
    expect(autoJobs.claim({ id: "mac-2", owner: "ana" })).toBeNull();
    // Mac-1 returns; job is still queued (not deleted)
    macs.online = new Set(["mac-1"]);

    releaseAi();
    expect(await pendingAnswer).toMatchObject({ status: 404 });
    expect(answerOf(v)).toBe("yes");
    // The queued job survived untouched and can be freshly claimed
    expect(autoJobs.claim(mac)?.id).toBe(claimed.id);
  });

  it("read paths return fallbacks instead of throwing when auto.db is corrupt or unreadable", async () => {
    await settings({});
    await resetAuto();
    mkdirSync(autoDir(), { recursive: true });
    writeFileSync(path.join(autoDir(), "auto.db"), "corrupt-not-sqlite-header");

    const res = await call("GET", "/auto");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { running: string[]; failed: unknown[] };
    expect(body.running).toEqual([]);
    expect(body.failed).toEqual([]);
    expect(autoJobs.waits("ana", "mac-1")).toBe(false);
    expect(autoJobs.preparing("lib_a")).toEqual([]);
  });

  it("does not resurrect completed jobs on restart when legacy auto.json rename failed, and claim() drops already-blurred clips (Issue #17)", async () => {
    await settings({});
    const vDone = await added("mp4");
    const legacyPath = path.join(autoDir(), "auto.json");
    const backupPath = path.join(autoDir(), "auto.json.bak");
    mkdirSync(path.join(backupPath, "blocker"), { recursive: true });
    writeFileSync(
      legacyPath,
      JSON.stringify({
        next: 10,
        jobs: {
          [vDone]: {
            n: 3,
            versionId: vDone,
            owner: "ana",
            libraryId: "lib_a",
            title: "TinyAcrobaticsTake.mp4",
            kind: "video",
            state: "queued",
            mac: "mac-1",
            out: "/Volumes/Tiny/Footage/Blurred",
            since: 1_000,
            tries: 0,
          },
        },
      }),
    );

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      initAutoStore();
    } finally {
      warn.mockRestore();
    }
    // auto.json is still on disk because auto.json.bak was blocked
    expect(existsSync(legacyPath)).toBe(true);

    // Claim and complete the migrated job
    const job = autoJobs.claim(mac);
    expect(job?.id).toBe(3);
    expect(await autoJobs.answer("mac-1", job!.id, { nothing: "No face found", sha256: "e".repeat(64) })).toEqual({ reply: { ok: true } });
    expect(autoJobs.waits("ana", "mac-1")).toBe(false);

    // Cold restart with auto.json still present must NOT resurrect the completed job
    await resetAuto();
    initAutoStore();
    expect(autoJobs.waits("ana", "mac-1")).toBe(false);
    expect(autoJobs.claim(mac)).toBeNull();

    // claim() drops a queued job when the clip already has a blurredVersionId
    const { recordCopy } = await import("./copy");
    const vAlready = await added("mp4");
    const sha = "f".repeat(64);
    libraryDb().prepare("UPDATE asset_versions SET full_sha256 = ? WHERE id = ?").run(sha, vAlready);
    expect(await queueVersion(event(vAlready))).toBe(true);
    const copied = await recordCopy(
      "lib_a",
      "ana",
      "mac-1",
      { path: "/Volumes/Tiny/Footage/Blurred/TinyAlready blurred.mp4", size: 512, quick: "q-already-blurred", duration: 2, width: 1080, height: 1920 },
      sha,
    );
    expect("versionId" in copied).toBe(true);
    expect(fileBlur(vAlready)?.blurredVersionId).toBeTruthy();

    expect(autoJobs.claim(mac)).toBeNull();
    expect(autoJobs.waits("ana", "mac-1")).toBe(false);
  });
});


