import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "library-trash-"));
process.env.DATA_DIR = dir;
const { libraryDb } = await import("./db");
const { deleteVersions, emptyTrash, purgeTrashedPieces, sweepUnreferencedBlobs, trashHeld } = await import("./trash");
const { energyFile, loudFile } = await import("../editor/analyze");
const { eyelineFile } = await import("../editor/eyeline");

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const DAY = 86_400_000;
const blobFile = (key: string) => path.join(dir, "library", "blobs", ...key.split("/"));

/** An asset with one version, its source file, a thumb and the rows around it; trashed `daysAgo` days before `now`. */
function trashed(id: string, daysAgo: number, now: number) {
  const d = libraryDb();
  const v = `v_${id}`;
  const src = `libraries/lib_t/v/${v}/source`;
  const thumb = `libraries/lib_t/v/${v}/thumb.jpg`;
  for (const k of [src, thumb]) {
    mkdirSync(path.dirname(blobFile(k)), { recursive: true });
    writeFileSync(blobFile(k), "x");
  }
  d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at) VALUES (?, 'lib_t', 'video', ?, ?, 'owner', 0, ?)").run(
    id, id, v, now - daysAgo * DAY,
  );
  d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES (?, ?, 1, ?, 1, 'h', 'ready', 'owner', 0)").run(v, id, src);
  d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES (?, 'thumb', ?, 1)").run(v, thumb);
  d.prepare("INSERT INTO jobs (library_id, version_id, kind, state) VALUES ('lib_t', ?, 'probe', 'done')").run(v);
  d.prepare("INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES ('col_t', ?, 1, 'owner')").run(id);
  d.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES (?, 'beach', 'user')").run(id);
  d.prepare("INSERT INTO search_assets (asset_id, library_id, title, tags, description) VALUES (?, 'lib_t', ?, '', '')").run(id, id);
  d.prepare("INSERT INTO shares (token_hash, library_id, target_kind, target_id, scope, created_by, expires_at) VALUES (?, 'lib_t', 'asset', ?, 'view', 'owner', 0)").run(`h_${id}`, id);
  return { src, thumb };
}

describe("library trash", () => {
  it("nothing leaves the trash for its age; Empty trash deletes the library's trash with its rows and files", async () => {
    const d = libraryDb();
    const now = Date.now();
    d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_t', 'ws', 'T', 'local', 0)").run();
    d.prepare("INSERT INTO collections (id, library_id, name, kind, created_at) VALUES ('col_t', 'lib_t', 'F', 'manual', 0)").run();
    const old = trashed("ast_old", 400, now);
    const fresh = trashed("ast_fresh", 0, now);
    // the hourly loop no longer purges assets (trash.ts startTrashPurge): a year-old one is still there
    expect(await emptyTrash("lib_other")).toBe(0);
    expect(d.prepare("SELECT COUNT(*) AS n FROM assets").get()).toEqual({ n: 2 });

    expect(await emptyTrash("lib_t")).toBe(2);
    const left = (sql: string) => (d.prepare(sql).all() as { id: string }[]).map((r) => r.id);
    expect(left("SELECT id FROM assets")).toEqual([]);
    expect(left("SELECT version_id AS id FROM derivatives")).toEqual([]);
    expect(left("SELECT asset_id AS id FROM collection_items")).toEqual([]);
    expect(left("SELECT target_id AS id FROM shares")).toEqual([]);
    expect(left("SELECT asset_id AS id FROM search_assets")).toEqual([]);
    for (const f of [old, fresh]) expect(existsSync(blobFile(f.src)) || existsSync(blobFile(f.thumb))).toBe(false);
  });

  it("leaves a video in Review's trash to Review", async () => {
    const now = Date.now();
    trashed("ast_review", 20, now);
    mkdirSync(path.join(dir, "review", "trash", "ast_review"), { recursive: true });
    writeFileSync(path.join(dir, "review", "trash", "ast_review", "meta.json"), "{}");
    trashed("ast_plain", 20, now);
    expect(await emptyTrash("lib_t")).toBe(1);
    expect(libraryDb().prepare("SELECT id FROM assets").all()).toEqual([{ id: "ast_review" }]);
  });
  it("takes Finals pieces out of the trash after five days; a fresh trashed piece and its versions stay", async () => {
    const d = libraryDb();
    const now = Date.now();
    trashed("ast_piece", 0, now); // a version of its own (the earlier cases remove theirs)
    d.prepare("INSERT INTO pieces (id, library_id, collection_id, label, created_by, created_at, trashed_at) VALUES ('pce_old', 'lib_t', 'col_t', 'Old', 'owner', 0, ?)").run(now - 6 * DAY);
    d.prepare("INSERT INTO pieces (id, library_id, collection_id, label, created_by, created_at, trashed_at) VALUES ('pce_new', 'lib_t', 'col_t', 'New', 'owner', 0, ?)").run(now - 4 * DAY);
    d.prepare("INSERT INTO piece_items (id, piece_id, version_id, position) VALUES ('pci_old', 'pce_old', 'v_ast_piece', 1)").run();
    d.prepare("INSERT INTO postings (piece_item_id, platform, posted_at, created_by) VALUES ('pci_old', 'instagram', 0, 'owner')").run();
    expect(await purgeTrashedPieces(now)).toBe(1);
    const ids = (d.prepare("SELECT id FROM pieces ORDER BY id").all() as { id: string }[]).map((r) => r.id);
    expect(ids).toEqual(["pce_new"]);
    expect((d.prepare("SELECT COUNT(*) AS n FROM piece_items WHERE piece_id = 'pce_old'").get() as { n: number }).n).toBe(0);
    expect((d.prepare("SELECT COUNT(*) AS n FROM postings WHERE piece_item_id = 'pci_old'").get() as { n: number }).n).toBe(0);
    expect((d.prepare("SELECT COUNT(*) AS n FROM asset_versions WHERE id = 'v_ast_piece'").get() as { n: number }).n).toBe(1);
  });

  it("trashHeld holds a clip in Review or behind a live share (of the clip, a version or its collection), and only while the share lives", () => {
    const now = Date.now();
    const DAY_MS = 86_400_000;
    libraryDb().prepare("INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_t', 'ws', 'T', 'local', 0)").run();
    libraryDb().prepare("INSERT OR IGNORE INTO collections (id, library_id, name, kind, created_at) VALUES ('col_t', 'lib_t', 'F', 'manual', 0)").run();
    const share = (kind: string, target: string, expires: number) =>
      libraryDb().prepare("INSERT INTO shares (token_hash, library_id, target_kind, target_id, scope, created_by, expires_at) VALUES (?, 'lib_t', ?, ?, 'view', 'owner', ?)").run(`h_${kind}_${target}`, kind, target, expires);
    trashed("ast_held", 1, now);   // the share trashed() adds has run out (expires_at 0): nothing holds it
    expect(trashHeld("ast_held", now)).toBeNull();
    libraryDb().prepare("UPDATE shares SET expires_at = ? WHERE target_id = 'ast_held'").run(now + DAY_MS);
    expect(trashHeld("ast_held", now)).toBe("behind a share link");
    expect(trashHeld("ast_held", now + 2 * DAY_MS)).toBeNull();   // the same share, past its end

    trashed("ast_ver", 1, now);
    libraryDb().prepare("DELETE FROM shares WHERE target_id = 'ast_ver'").run();
    share("version", "v_ast_ver", now + DAY_MS);
    expect(trashHeld("ast_ver", now)).toBe("behind a share link");

    trashed("ast_col", 1, now);
    libraryDb().prepare("DELETE FROM shares WHERE target_id = 'ast_col'").run();
    share("collection", "col_t", now + DAY_MS);   // the collection holds every clip in it (ast_col is in col_t)
    expect(trashHeld("ast_col", now)).toBe("behind a share link");

    trashed("ast_rv_held", 1, now);
    libraryDb().prepare("DELETE FROM shares WHERE target_id = 'ast_rv_held'").run();
    mkdirSync(path.join(dir, "review", "ast_rv_held"), { recursive: true });
    writeFileSync(path.join(dir, "review", "ast_rv_held", "meta.json"), "{}");
    expect(trashHeld("ast_rv_held", now)).toBe("in Review");
  });

  it("deleteAssets clears asset_sources and tag_rejections, and deleteLibrary cleans copies, moves and tag notes", async () => {
    const { deleteAssets, deleteLibrary } = await import("./trash");
    const d = libraryDb();
    d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_del', 'ws', 'Del', 'local', 0)").run();
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('ast_src', 'lib_del', 'video', 'S', 'v_src', 'owner', 0)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('v_src', 'ast_src', 1, 'libraries/lib_del/v/v_src/source', 1, 'h', 'ready', 'owner', 0)").run();
    d.prepare("INSERT INTO asset_sources (asset_id, url, license, author, at) VALUES ('ast_src', 'https://tinyacrobatics.example/1', 'CC0', 'tiny', 1)").run();
    d.prepare("INSERT INTO tag_rejections (asset_id, tag) VALUES ('ast_src', 'bad')").run();
    d.prepare("INSERT INTO library_copies (id, library_id, device, path, created_at) VALUES ('cp_1', 'lib_del', 'dev_1', '/Volumes/Disk', 1)").run();
    d.prepare("INSERT INTO copy_files (copy_id, version_id, rel_path, size, copied_at) VALUES ('cp_1', 'v_src', 'a.mp4', 1, 1)").run();
    d.prepare("INSERT INTO library_moves (library_id, kind, device, root_key, from_prefix, to_prefix, count, at) VALUES ('lib_del', 'moved', 'dev_1', 'r', 'a', 'b', 1, 1)").run();
    d.prepare("INSERT INTO tag_notes (library_id, tag, note, clips, made_at) VALUES ('lib_del', 'beach', 'sunny', '[]', 1)").run();

    await deleteAssets(["ast_src"]);
    expect(d.prepare("SELECT COUNT(*) AS n FROM asset_sources WHERE asset_id = 'ast_src'").get()).toEqual({ n: 0 });
    expect(d.prepare("SELECT COUNT(*) AS n FROM tag_rejections WHERE asset_id = 'ast_src'").get()).toEqual({ n: 0 });
    expect(d.prepare("SELECT COUNT(*) AS n FROM copy_files WHERE version_id = 'v_src'").get()).toEqual({ n: 0 });

    await deleteLibrary("lib_del");
    expect(d.prepare("SELECT COUNT(*) AS n FROM library_copies WHERE library_id = 'lib_del'").get()).toEqual({ n: 0 });
    expect(d.prepare("SELECT COUNT(*) AS n FROM library_moves WHERE library_id = 'lib_del'").get()).toEqual({ n: 0 });
    expect(d.prepare("SELECT COUNT(*) AS n FROM tag_notes WHERE library_id = 'lib_del'").get()).toEqual({ n: 0 });
  });

  it("drops cached editor analysis files and prunes empty v/<id>/ folders when versions are deleted", async () => {
    const d = libraryDb();
    d.prepare("INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_cache', 'ws', 'Cache', 'local', 0)").run();
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('ast_c1', 'lib_cache', 'video', 'C1', 'v_c1', 'owner', 0)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('v_c1', 'ast_c1', 1, 'libraries/lib_cache/v/v_c1/source', 1, 'h', 'ready', 'owner', 0)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('v_c10', 'ast_c1', 2, 'libraries/lib_cache/v/v_c10/source', 1, 'h2', 'ready', 'owner', 0)").run();

    for (const k of ["libraries/lib_cache/v/v_c1/source", "libraries/lib_cache/v/v_c10/source"]) {
      mkdirSync(path.dirname(blobFile(k)), { recursive: true });
      writeFileSync(blobFile(k), "bytes");
    }
    for (const f of [energyFile("v_c1"), loudFile("v_c1"), eyelineFile("v_c1"), energyFile("v_c10")]) {
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, "cached");
    }

    d.prepare("UPDATE assets SET current_version_id = 'v_c10' WHERE id = 'ast_c1'").run();
    await deleteVersions(["v_c1"]);

    expect(existsSync(energyFile("v_c1"))).toBe(false);
    expect(existsSync(loudFile("v_c1"))).toBe(false);
    expect(existsSync(eyelineFile("v_c1"))).toBe(false);
    // Prefix-similar sibling version analysis and blob stay untouched
    expect(existsSync(energyFile("v_c10"))).toBe(true);
    expect(existsSync(blobFile("libraries/lib_cache/v/v_c10/source"))).toBe(true);
    // Empty v/v_c1/ folder is pruned once its blobs are gone
    expect(existsSync(path.join(dir, "library", "blobs", "libraries", "lib_cache", "v", "v_c1"))).toBe(false);
  });

  it("sweepUnreferencedBlobs finds and removes unreferenced blobs and empty v/<id>/ folders without touching referenced or in-flight files", async () => {
    const d = libraryDb();
    d.prepare("INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_sw', 'ws', 'Sweep', 'local', 0)").run();
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('ast_live', 'lib_sw', 'video', 'Live', 'v_live', 'owner', 0)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('v_live', 'ast_live', 1, 'libraries/lib_sw/v/v_live/source', 1, 'h', 'ready', 'owner', 0)").run();
    d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('v_live', 'thumb', 'libraries/lib_sw/v/v_live/thumb.jpg', 1)").run();

    // Version with a running job is protected even if its blob isn't recorded yet
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('ast_run', 'lib_sw', 'video', 'Run', 'v_run', 'owner', 0)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('v_run', 'ast_run', 1, 'mac:v_run', 1, 'h', 'ready', 'owner', 0)").run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state) VALUES ('lib_sw', 'v_run', 'proxy', 'running')").run();

    const liveSrc = "libraries/lib_sw/v/v_live/source";
    const liveThumb = "libraries/lib_sw/v/v_live/thumb.jpg";
    const liveOrphan = "libraries/lib_sw/v/v_live/stale.jpg";
    const orphanSrc = "libraries/lib_sw/v/v_orphan/source";
    const runningFile = "libraries/lib_sw/v/v_run/proxy.mp4";
    const emptyDir = path.join(dir, "library", "blobs", "libraries", "lib_sw", "v", "v_empty");

    for (const k of [liveSrc, liveThumb, liveOrphan, orphanSrc, runningFile]) {
      mkdirSync(path.dirname(blobFile(k)), { recursive: true });
      writeFileSync(blobFile(k), "x");
    }
    mkdirSync(emptyDir, { recursive: true });

    const dry = await sweepUnreferencedBlobs({ dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.keys).toContain(liveOrphan);
    expect(dry.keys).toContain(orphanSrc);
    expect(dry.keys).not.toContain(liveSrc);
    expect(dry.keys).not.toContain(liveThumb);
    expect(dry.keys).not.toContain(runningFile);
    expect(dry.dirs).toContain("libraries/lib_sw/v/v_orphan");
    expect(dry.dirs).toContain("libraries/lib_sw/v/v_empty");
    // Dry run left everything on disk
    expect(existsSync(blobFile(orphanSrc))).toBe(true);
    expect(existsSync(emptyDir)).toBe(true);

    const swept = await sweepUnreferencedBlobs();
    expect(swept.dryRun).toBe(false);
    expect(swept.keys).toContain(liveOrphan);
    expect(swept.keys).toContain(orphanSrc);
    expect(existsSync(blobFile(liveOrphan))).toBe(false);
    expect(existsSync(blobFile(orphanSrc))).toBe(false);
    expect(existsSync(path.join(dir, "library", "blobs", "libraries", "lib_sw", "v", "v_orphan"))).toBe(false);
    expect(existsSync(emptyDir)).toBe(false);
    // Referenced blobs and running-job blobs stay intact
    expect(existsSync(blobFile(liveSrc))).toBe(true);
    expect(existsSync(blobFile(liveThumb))).toBe(true);
    expect(existsSync(blobFile(runningFile))).toBe(true);
  });
});

