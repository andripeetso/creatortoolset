import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { LibrarySetupRequest } from "../../contracts/library-setup";
import type { LibrarySummary } from "../../contracts/library";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "library-setup-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "test-library-setup";
delete process.env.CT_LOCAL;
const { createUser } = await import("../users");
const app = (await import("../boot")).default;
const { sessionCookieFor } = await import("../auth");
const { pairDevice, touchDevice } = await import("../lib/devices");
const { folderRevision, storageOf, changeStorage } = await import("../devices-storage");
const { ensureLibrary } = await import("./access");
const { libraryDb } = await import("./db");
const { recoverLibrarySetups } = await import("./setup");
const { settingsOf } = await import("./routes");
const db = libraryDb();
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function fixture(name: string) {
  createUser(name, "password1");
  const host = pairDevice(name, "Tiny Mac").device.id;
  touchDevice(host);
  const id = (await ensureLibrary(name))!;
  const headers = { cookie: sessionCookieFor(name, true)!, "content-type": "application/json", "x-ct-origin": "phone" };
  const settings = () => settingsOf((db.prepare("SELECT settings FROM libraries WHERE id = ?").get(id) as { settings: string }).settings);
  const request: LibrarySetupRequest = {
    operationId: "tiny-save",
    workspace: null,
    expectedSettings: settings(),
    settings: { proxy: true, organize: "own" },
    folders: {
      host, expectedRevision: folderRevision(await storageOf(name)), preferredPath: "/Volumes/Tiny/Footage",
      rows: [
        { role: "footage", path: "/Volumes/Tiny/Footage" },
        { role: "projects", path: "/Volumes/Tiny/Projects", make: true },
        { role: "library", path: "/Volumes/Tiny/Exports", make: true },
      ],
    },
  };
  const post = (body = request, target = id) => app.request(`/api/library/${target}/setup`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  return { id, name, request, settings, post, host, headers };
}

describe("one library setup operation", () => {
  it("replays concurrent requests and lost replies without another write or settings reset", async () => {
    const { id, name, post, request, settings, host, headers } = await fixture("tinyone");
    const responses = await Promise.all([post(), post()]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    const before = await storageOf(name);
    expect(before.folders).toHaveLength(3);
    expect(before.importFolders?.[0]?.folderId).toBe(before.folders[0]!.id);
    const saved = settings();
    expect(saved.setupAt).toBeTruthy();
    expect(saved.proxy).toBe(true);
    expect((await post()).status).toBe(200);
    expect((await post({ ...request, settings: { proxy: false } })).status).toBe(409);
    expect((await post({ ...request, operationId: "obsolete" })).status).toBe(409);
    const quick = await app.request(`/api/library/${id}/setup/quick`, { method: "POST", headers, body: JSON.stringify({ device: host }) });
    expect((await quick.json() as LibrarySummary).settings).toEqual(saved);
    expect(settings()).toEqual(saved);
    expect(await storageOf(name)).toEqual(before);
  });

  it("rejects unauthorized, stale, cross-workspace and invalid drafts before publishing any row", async () => {
    const { post, request, name, settings, id } = await fixture("tinytwo");
    const other = await fixture("tinythree");
    expect((await other.post(request, id)).status).toBe(404);
    expect((await post({ ...request, workspace: "other" })).status).toBe(409);
    expect((await post({ ...request, settings: { setupAt: "2026-01-01" } })).status).toBe(400);
    const plan = request.folders!;
    expect((await post({ ...request, folders: { ...plan, expectedRevision: "outdated" } })).status).toBe(409);
    expect((await post({ ...request, folders: { ...plan, host: other.host } })).status).toBe(400);
    const rows = [...plan.rows, { role: "footage" as const, path: "/Volumes/Tiny/Footage/" }];
    expect((await post({ ...request, folders: { ...plan, rows } })).ok).toBe(false);
    expect((await storageOf(name)).folders).toEqual([]);
    expect(settings()).toEqual(request.expectedSettings);
  });

  it("undoes a failure committing settings or the receipt and accepts the identical retry", async () => {
    const { post, name, settings, request } = await fixture("tinyfour");
    await recoverLibrarySetups();
    for (const point of ["UPDATE ON libraries", "UPDATE OF complete ON library_setup_operations"]) {
      db.exec(`CREATE TRIGGER interrupt_setup BEFORE ${point} BEGIN SELECT RAISE(ABORT, 'Interrupted save'); END`);
      try {
        expect((await post()).ok).toBe(false);
        expect((await storageOf(name)).folders).toEqual([]);
        expect(settings()).toEqual(request.expectedSettings);
      } finally {
        db.exec("DROP TRIGGER interrupt_setup");
      }
    }
    // A deferred constraint is checked on COMMIT, after the staged folder file was activated.
    db.exec(`CREATE TABLE setup_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE setup_child (id INTEGER REFERENCES setup_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER interrupt_setup AFTER UPDATE OF complete ON library_setup_operations
      BEGIN INSERT INTO setup_child VALUES (1); END`);
    try {
      expect((await post()).ok).toBe(false);
      expect((await storageOf(name)).folders).toEqual([]);
      expect(settings()).toEqual(request.expectedSettings);
    } finally {
      db.exec("DROP TRIGGER interrupt_setup");
    }
    expect((await post()).status).toBe(200);
    expect((await storageOf(name)).folders).toHaveLength(3);
  });

  it("recovers interrupted publication at startup and leaves a newer revision alone", async () => {
    const { name, id, request, post } = await fixture("tinyfive");
    const before = await storageOf(name);
    await recoverLibrarySetups();
    const published = await changeStorage(name, (st) => { st.folderVersion = 9; });
    const record = (operation: string) => db.prepare(`INSERT INTO library_setup_operations
      (library, operation, digest, owner, revision, before_json) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, operation, operation, name, folderRevision(published), JSON.stringify(before));
    record("interrupt");
    await recoverLibrarySetups();
    expect(folderRevision(await storageOf(name))).toBe(request.folders!.expectedRevision);
    expect((await post()).status).toBe(200);
    record("old_publish");
    await recoverLibrarySetups();
    expect((await storageOf(name)).folders).toHaveLength(3);
  });
});
