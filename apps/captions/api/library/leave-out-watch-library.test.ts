import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// This server's watch applies Folders left out over the whole library: a copy read in another of its Media folders keeps
// a clip, a file moved from one Media folder into another's left-out folder takes its clip out, and a version only ever
// reads its own copy.
const dir = realpathSync(mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "leave-out-watch-lib-")));
process.env.DATA_DIR = path.join(dir, "data");
process.env.LIBRARY_WATCH_FOLDERS = "1";
const { libraryDb } = await import("./db");
const { scanWatchFolders, SETTLE_MS } = await import("./watch");

afterAll(() => {
  delete process.env.LIBRARY_WATCH_FOLDERS;
  rmSync(dir, { recursive: true, force: true });
});

const USER = "tiny";
const footage = path.join(dir, "Footage");
const archive = path.join(dir, "Archive");
const put = (file: string, body: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
};
const storage = (archiveOut?: string[], footageOut?: string[], archiveReach: Record<string, { path: string; at: number }> = {}) => {
  mkdirSync(path.join(dir, "data", "storage"), { recursive: true });
  const row = (id: string, p: string, leaveOut?: string[]) => ({ id, role: "footage", name: path.basename(p), origin: { host: "this-computer", path: p }, make: true, createdAt: 0, reach: {}, ...(leaveOut ? { leaveOut } : {}) });
  writeFileSync(
    path.join(dir, "data", "storage", `${USER}.json`),
    JSON.stringify({ schemaVersion: 3, folders: [row("f", footage, footageOut), { ...row("a", archive, archiveOut), reach: archiveReach }] }),
  );
};
const d = libraryDb();
const clip = (file: string) =>
  d.prepare("SELECT a.id, a.trashed_at, v.source_path FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.source_path = ?").get(file) as { id: string; trashed_at: number | null; source_path: string } | undefined;
let t = 1_000_000_000_000;
const scan = async () => {
  await scanWatchFolders((t += 10 * SETTLE_MS));
  await scanWatchFolders((t += 10 * SETTLE_MS));
};

describe("Folders left out over every watched folder of a library", () => {
  put(path.join(footage, "x.mp4"), "x");
  put(path.join(footage, "q.mp4"), "q");
  put(path.join(footage, "y.mp4"), "y");
  storage();
  d.prepare("INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_l', ?, 'L', 'local', 0)").run(USER);

  it("a copy read in another Media folder keeps the clip, pass after pass", async () => {
    await scan();
    put(path.join(archive, "Private", "x.mp4"), "x");
    await scan();
    const x = clip(path.join(footage, "x.mp4"))!;
    expect(x.trashed_at).toBeNull();
    storage(["Private"]);
    await scan();
    await scan();
    expect(clip(path.join(footage, "x.mp4"))!.trashed_at).toBeNull();
  });

  it("a folder that can't be read for a pass keeps its clips: away is unknown, never gone", async () => {
    renameSync(footage, `${footage} away`);
    try {
      await scan();
      expect(clip(path.join(footage, "x.mp4"))!.trashed_at).toBeNull();
    } finally {
      renameSync(`${footage} away`, footage);
    }
    await scan();
    expect(clip(path.join(footage, "x.mp4"))!.trashed_at).toBeNull();
  });

  it("a file moved from one Media folder into another's left-out folder takes its clip out", async () => {
    expect(clip(path.join(footage, "y.mp4"))!.trashed_at).toBeNull();
    renameSync(path.join(footage, "y.mp4"), path.join(archive, "Private", "y.mp4"));
    await scan();
    expect(clip(path.join(footage, "y.mp4"))!.trashed_at).not.toBeNull();
  });

  it("a renamed folder is no move into a left-out folder: the clip stays and reads the new path", async () => {
    storage(["Private"], ["Private"]); // Footage leaves its Private out too: set here, never by an earlier test
    const a = path.join(footage, "Day 1", "a.mp4");
    put(a, "renamed");
    utimesSync(a, 1_700_000_000, 1_700_000_000);
    await scan();
    // a Finder copy in a left-out folder, the same size and time
    const copy = path.join(footage, "Private", "a.mp4");
    put(copy, "renamed");
    utimesSync(copy, 1_700_000_000, 1_700_000_000);
    const id = clip(a)!.id;
    renameSync(path.join(footage, "Day 1"), path.join(footage, "Day 1 final"));
    const trashed = () => (d.prepare("SELECT trashed_at FROM assets WHERE id = ?").get(id) as { trashed_at: number | null }).trashed_at;
    for (let i = 0; i < 3; i++) {
      await scanWatchFolders((t += 10 * SETTLE_MS));
      expect(trashed()).toBeNull();
    }
    expect(d.prepare("SELECT v.source_path FROM asset_versions v WHERE v.asset_id = ?").all(id)).toEqual([{ source_path: path.join(footage, "Day 1 final", "a.mp4") }]);
  });

  it("a renamed folder keeps its clip when a copy it already had is left out in the same pass", async () => {
    const b = path.join(footage, "Day 2", "b.mp4");
    const copy = path.join(footage, "Later", "b.mp4");
    put(b, "renamed 2");
    put(copy, "renamed 2");
    utimesSync(b, 1_700_000_100, 1_700_000_100);
    utimesSync(copy, 1_700_000_100, 1_700_000_100);
    await scan();
    // whichever of the two the watch took first, both are this one clip's files
    const id = (d.prepare("SELECT v.asset_id FROM watch_seen w JOIN asset_versions v ON v.id = w.version_id WHERE w.path = ?").get(b) as { asset_id: string }).asset_id;
    storage(["Private"], ["Private", "Later"]);
    renameSync(path.join(footage, "Day 2"), path.join(footage, "Day 2 final"));
    for (let i = 0; i < 3; i++) {
      await scanWatchFolders((t += 10 * SETTLE_MS));
      expect((d.prepare("SELECT trashed_at FROM assets WHERE id = ?").get(id) as { trashed_at: number | null }).trashed_at).toBeNull();
    }
  });

  it("another computer's path to a folder never leaves out a file here", async () => {
    // on pc_2 Archive is found a level up, where "Archive" is a folder inside it: only this computer's path weighs here
    storage(["Private", "Archive"], ["Private"], { pc_2: { path: dir, at: 0 } });
    put(path.join(archive, "w.mp4"), "w");
    await scan();
    expect(clip(path.join(archive, "w.mp4"))?.trashed_at).toBeNull();
  });

  it("a final under a listed name stays: a Finals folder is read with no lists", async () => {
    const finals = path.join(footage, "Exports");
    const final = path.join(finals, "Rehearsals", "final.mp4");
    put(final, "final rehearsal");
    d.prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.watch', json(?)) WHERE id = 'lib_l'").run(
      JSON.stringify([{ path: finals, mode: "reference", addedBy: USER, projects: { Rehearsals: "proj_rehearsals" } }]),
    );
    storage(["Private"], ["Private", "Rehearsals"]);
    await scan();
    await scan();
    expect(d.prepare("SELECT a.trashed_at FROM watch_seen w JOIN asset_versions v ON v.id = w.version_id JOIN assets a ON a.id = v.asset_id WHERE w.path = ?").get(final)).toEqual({ trashed_at: null });
  });
});

