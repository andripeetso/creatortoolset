import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVars } from "../auth";

// Look for new files on a server that reads this computer's folders itself (the Library ⋯ menu): a scan now, its count,
// and the new files still settling (a copy still being written goes in once it stops changing).

const dir = realpathSync(mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "library-watch-scan-")));
process.env.DATA_DIR = path.join(dir, "data");
process.env.LIBRARY_WATCH_FOLDERS = "1";
process.env.LIBRARY_DISK_RESERVE_GB = "0";
const { libraryDb } = await import("./db");
const { watchApp, startWatchFolders } = await import("./watch");
afterAll(() => {
  delete process.env.LIBRARY_WATCH_FOLDERS;
  delete process.env.LIBRARY_DISK_RESERVE_GB;
  rmSync(dir, { recursive: true, force: true });
});

const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: c.req.header("x-user") ?? "", role: "member" } as never);
  return next();
});
app.route("/api/library", watchApp);
const scan = (user: string) => app.request("/api/library/lib_s/watch/scan", { method: "POST", headers: { "x-user": user } });

const watched = path.join(dir, "Tiny Acrobatics footage");
mkdirSync(watched, { recursive: true });
mkdirSync(path.join(process.env.DATA_DIR!, "storage"), { recursive: true });
writeFileSync(
  path.join(process.env.DATA_DIR!, "storage", "owner-s.json"),
  JSON.stringify({ schemaVersion: 3, folders: [{ id: "s", role: "footage", name: "footage", origin: { host: "this-computer", path: watched }, make: true, createdAt: 0, reach: {} }] }),
);
libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_s', 'owner-s', 'S', 'local', 0)").run();
startWatchFolders();

describe("POST /:id/watch/scan", () => {
  it("only the owner; a server that doesn't read the folders says the Mac app looks in them", async () => {
    expect((await scan("stranger")).status).toBe(404);
    process.env.LIBRARY_WATCH_FOLDERS = "0";
    const away = await scan("owner-s");
    process.env.LIBRARY_WATCH_FOLDERS = "1";
    expect(away.status).toBe(409);
  });

  it("reads the folders now: a file just put there is counted as coming in, not as nothing new", async () => {
    expect(await (await scan("owner-s")).json()).toEqual({ added: 0, settling: 0 });
    writeFileSync(path.join(watched, "tiny-roll.mp4"), "x");
    expect(await (await scan("owner-s")).json()).toEqual({ added: 0, settling: 1 });
    const status = await (await app.request("/api/library/lib_s/watch", { headers: { "x-user": "owner-s" } })).json();
    expect(status).toMatchObject({ folders: [{ counts: { known: 0, indexed: 0, excluded: 0, settling: 1 } }] });
  });

  it("a file removed while it settles stops counting as settling", async () => {
    writeFileSync(path.join(watched, "gone-roll.mp4"), "y");
    expect(await (await scan("owner-s")).json()).toEqual({ added: 0, settling: 2 });
    rmSync(path.join(watched, "gone-roll.mp4"));
    expect(await (await scan("owner-s")).json()).toEqual({ added: 0, settling: 1 });
  });

  it("counts an empty file as still copying without starting an import", async () => {
    const before = await (await scan("owner-s")).json() as { settling: number };
    const empty = path.join(watched, "starting.mp4");
    writeFileSync(empty, "");
    try {
      expect(await (await scan("owner-s")).json()).toMatchObject({ added: 0, settling: before.settling + 1 });
      const status = await (await app.request("/api/library/lib_s/watch", { headers: { "x-user": "owner-s" } })).json();
      expect(status).toMatchObject({ folders: [{ counts: { settling: before.settling + 1 }, adding: before.settling }] });
    } finally {
      rmSync(empty);
    }
  });

  it("batches stat() calls by parent folder, skipping missing folders and absent files without per-file syscalls", async () => {
    const { batchStatByFolder } = await import("./watch");
    const folderA = path.join(dir, "batch-a");
    const folderB = path.join(dir, "batch-b");
    const missingDir = path.join(dir, "unplugged-drive");
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });
    const f1 = path.join(folderA, "clip1.mp4");
    const f2 = path.join(folderA, "clip2.mp4");
    const fMissing = path.join(folderA, "deleted.mp4");
    const f3 = path.join(folderB, "clip3.mp4");
    writeFileSync(f1, "hello-world");
    writeFileSync(f2, "tiny-acrobatics");
    writeFileSync(f3, "clip-three");

    const unpluggedPaths = Array.from({ length: 10 }, (_, i) => path.join(missingDir, `offline-${i}.mp4`));
    const res = await batchStatByFolder([f1, f1, f2, fMissing, f3, ...unpluggedPaths]);

    expect(res.foldersScanned).toBe(3);
    // Only the 3 unique existing files are stat'd; duplicate f1, absent fMissing, and all 10 unplugged files skip stat().
    expect(res.statCalls).toBe(3);
    expect(res.skippedByDir).toBe(11);
    expect(res.stats.get(f1)?.size).toBe(11);
    expect(res.stats.get(f2)?.size).toBe(15);
    expect(res.stats.get(f3)?.size).toBe(10);
    expect(res.stats.get(fMissing)).toBeNull();
    for (const p of unpluggedPaths) expect(res.stats.get(p)).toBeNull();

    // Unicode NFD vs NFC normalization: a DB path in NFC must still match a macOS NFD directory entry
    const nfdDir = path.join(dir, "batch-unicode");
    mkdirSync(nfdDir, { recursive: true });
    const nfdPath = path.join(nfdDir, "Cafe\u0301.mp4");
    const nfcPath = path.join(nfdDir, "Caf\u00e9.mp4");
    writeFileSync(nfdPath, "tiny-cafe");
    const uni = await batchStatByFolder([nfcPath]);
    expect(uni.stats.get(nfcPath)?.size).toBe(9);
  });

  it("ingests distinct files concurrently per library while preserving atomic dedup and per-file serialization", async () => {
    const { takeFile } = await import("./watch");
    const ingestDir = path.join(dir, "concurrent-ingest");
    mkdirSync(ingestDir, { recursive: true });
    const a = path.join(ingestDir, "a.mp4");
    const b = path.join(ingestDir, "b.mp4");
    const dupOfA = path.join(ingestDir, "a-copy.mp4");
    writeFileSync(a, "tinyacrobatics-clip-alpha-123456");
    writeFileSync(b, "tinyacrobatics-clip-bravo-789012");
    writeFileSync(dupOfA, "tinyacrobatics-clip-alpha-123456");
    const wf = { path: ingestDir, mode: "reference" as const, addedBy: "owner-s" };
    const { statSync } = await import("node:fs");
    const sa = statSync(a);
    const sb = statSync(b);
    const sd = statSync(dupOfA);

    // Concurrent calls: distinct files + duplicate content + duplicate same-file call
    const [rA1, rA2, rB, rDup] = await Promise.all([
      takeFile("lib_s", wf, a, sa.size, Math.floor(sa.mtimeMs)),
      takeFile("lib_s", wf, a, sa.size, Math.floor(sa.mtimeMs)),
      takeFile("lib_s", wf, b, sb.size, Math.floor(sb.mtimeMs)),
      takeFile("lib_s", wf, dupOfA, sd.size, Math.floor(sd.mtimeMs)),
    ]);

    // Same-file calls serialize: exactly one fresh, both resolve to the same versionId
    expect(rA1.versionId).toBeTruthy();
    expect(rA2.versionId).toBe(rA1.versionId);
    expect([rA1.fresh, rA2.fresh].filter(Boolean)).toHaveLength(1);
    // Distinct file ingests cleanly
    expect(rB.fresh).toBe(true);
    expect(rB.versionId).not.toBe(rA1.versionId);
    // Duplicate content across different paths deduplicates atomically to the same versionId
    expect(rDup.versionId).toBe(rA1.versionId);
  });
});

describe("Scan recovery", () => {
  it("excludes other libraries", async () => {
    const other = path.join(dir, "other");
    mkdirSync(other, { recursive: true });
    writeFileSync(
      path.join(process.env.DATA_DIR!, "storage", "other.json"),
      JSON.stringify({
        schemaVersion: 3,
        folders: [
          { id: "second", role: "footage", name: "media", origin: { host: "this-computer", path: other }, make: true, createdAt: 0, reach: {} },
        ],
      }),
    );
    libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_other','other','B','local',0)").run();
    rmSync(path.join(watched, "tiny-roll.mp4"), { force: true });
    await scan("owner-s");
    writeFileSync(path.join(other, "other.mov"), "synthetic");
    expect(await (await scan("owner-s")).json()).toEqual({ added: 0, settling: 0 });
    const active = await (await app.request("/api/library/lib_s/watch", { headers: { "x-user": "owner-s" } })).json();
    expect(active).toMatchObject({ folders: [{ files: 0 }] });
  });
});
