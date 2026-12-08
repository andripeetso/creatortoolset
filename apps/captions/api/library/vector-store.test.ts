import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openLibraryDb } from "./db";
import {
  invalidateVectors,
  setVectorBackend,
  vectorStore,
  type VectorBackend,
} from "./vector-store";

function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function randomVec(rand: () => number, dims: number): Float32Array {
  const v = new Float32Array(dims);
  for (let i = 0; i < dims; i++) v[i] = rand() * 2 - 1;
  return v;
}

const bytesOf = (v: Float32Array): Uint8Array => new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));

function bruteCosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function setupDb(): DatabaseSync {
  const db = openLibraryDb(":memory:");
  db.exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at)
    VALUES ('lib_a', 'ws_a', 'Tiny Acrobatics', 'local', 0),
           ('lib_b', 'ws_b', 'Other', 'local', 0);
  `);
  return db;
}

function addAssetVersion(db: DatabaseSync, libraryId: string, assetId: string, versionId: string, opts: { trashed?: boolean; kind?: string } = {}): void {
  db.prepare(
    `INSERT INTO assets (id, library_id, kind, title, current_version_id, trashed_at, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'ana', 0)`,
  ).run(assetId, libraryId, opts.kind ?? "video", assetId, versionId, opts.trashed ? 123 : null);
  db.prepare(
    `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at)
     VALUES (?, ?, 1, 'k', 1, 'h', 'ready', 'ana', 0)`,
  ).run(versionId, assetId);
}

afterEach(() => {
  setVectorBackend(null);
});

describe("vector-store", () => {
  it("matches brute-force cosine search with 100% exact recall on pictures (with where, floor, exclude)", () => {
    const db = setupDb();
    const rand = prng(42);
    const dims = 32;
    const model = "test-clip-v1";

    const allEntries: { version_id: string; slot: number; start_s: number; vec: Float32Array; kind: string }[] = [];
    const insertPic = db.prepare("INSERT INTO pictures (version_id, seg, start_s, model, vec) VALUES (?, ?, ?, ?, ?)");

    for (let i = 0; i < 40; i++) {
      const kind = i % 3 === 0 ? "image" : "video";
      const vid = `v_${i}`;
      addAssetVersion(db, "lib_a", `a_${i}`, vid, { kind });
      const segs = kind === "image" ? 1 : 3;
      for (let seg = 0; seg < segs; seg++) {
        const vec = randomVec(rand, dims);
        insertPic.run(vid, seg, seg * 4, model, bytesOf(vec));
        allEntries.push({ version_id: vid, slot: seg, start_s: seg * 4, vec, kind });
      }
    }
    // Add another library + a trashed asset to ensure partitioning and trash filtering hold.
    addAssetVersion(db, "lib_b", "a_other", "v_other");
    insertPic.run("v_other", 0, 0, model, bytesOf(randomVec(rand, dims)));
    addAssetVersion(db, "lib_a", "a_trash", "v_trash", { trashed: true });
    insertPic.run("v_trash", 0, 0, model, bytesOf(randomVec(rand, dims)));

    const store = vectorStore(db);
    expect(store.hasVectors(db, "pictures", "lib_a", model)).toBe(true);
    expect(store.hasVectors(db, "pictures", "lib_a", "missing-model")).toBe(false);

    for (let q = 0; q < 15; q++) {
      const query = randomVec(rand, dims);
      const top = 8;
      const floor = 0.05;
      const onlyVideos = q % 2 === 1;
      const excludeVersion = `v_${q}`;

      const indexed = store.searchTop(db, "pictures", "lib_a", query, {
        model,
        top,
        floor,
        where: onlyVideos ? [{ sql: "a.kind = ?", params: ["video"] }] : [],
        exclude: (e) => e.version_id === excludeVersion,
      });

      const brute = allEntries
        .filter((e) => (!onlyVideos || e.kind === "video") && e.version_id !== excludeVersion)
        .map((e) => ({ version_id: e.version_id, slot: e.slot, start_s: e.start_s, score: bruteCosine(query, e.vec) }))
        .filter((e) => e.score >= floor)
        .sort((a, b) => b.score - a.score)
        .slice(0, top);

      expect(indexed.map((r) => [r.version_id, r.slot])).toEqual(brute.map((r) => [r.version_id, r.slot]));
      for (let i = 0; i < brute.length; i++) {
        expect(indexed[i]!.score).toBeCloseTo(brute[i]!.score, 6);
      }
    }
    db.close();
  });

  it("matches brute-force multi-chunk max cosine on embeddings (searchClosestVersions)", () => {
    const db = setupDb();
    const rand = prng(1337);
    const dims = 24;
    const model = "test-embed-v1";

    const byVersion = new Map<string, Float32Array[]>();
    const insertEmb = db.prepare("INSERT INTO embeddings (version_id, chunk, start_s, model, dims, vec) VALUES (?, ?, ?, ?, ?, ?)");

    for (let i = 0; i < 30; i++) {
      const vid = `ev_${i}`;
      addAssetVersion(db, "lib_a", `ea_${i}`, vid);
      const chunks = 1 + (i % 4);
      const vecs: Float32Array[] = [];
      for (let c = 0; c < chunks; c++) {
        const vec = randomVec(rand, dims);
        insertEmb.run(vid, c, c * 15, model, dims, bytesOf(vec));
        vecs.push(vec);
      }
      byVersion.set(vid, vecs);
    }

    const store = vectorStore(db);
    for (let trial = 0; trial < 10; trial++) {
      const sourceVid = `ev_${trial}`;
      const queries = byVersion.get(sourceVid)!;
      const floor = 0.15;

      const indexed = store.searchClosestVersions(db, "embeddings", "lib_a", queries, {
        model,
        floor,
        excludeVersionId: sourceVid,
      });

      const brute: { versionId: string; score: number }[] = [];
      for (const [vid, vecs] of byVersion) {
        if (vid === sourceVid) continue;
        let best = -1;
        for (const q of queries) {
          for (const v of vecs) {
            const s = bruteCosine(q, v);
            if (s > best) best = s;
          }
        }
        if (best >= floor) brute.push({ versionId: vid, score: best });
      }
      brute.sort((a, b) => b.score - a.score);

      expect(indexed.map((r) => r.versionId)).toEqual(brute.map((r) => r.versionId));
      for (let i = 0; i < brute.length; i++) {
        expect(indexed[i]!.score).toBeCloseTo(brute[i]!.score, 6);
      }
    }
    db.close();
  });

  it("stays in sync across direct SQL inserts, updates, deletes, trash, and explicit invalidation", () => {
    const db = setupDb();
    const model = "sync-model";
    const insertPic = db.prepare("INSERT OR REPLACE INTO pictures (version_id, seg, start_s, model, vec) VALUES (?, ?, ?, ?, ?)");

    addAssetVersion(db, "lib_a", "a1", "v1");
    addAssetVersion(db, "lib_a", "a2", "v2");
    insertPic.run("v1", 0, 0, model, bytesOf(new Float32Array([1, 0, 0, 0])));
    insertPic.run("v2", 0, 0, model, bytesOf(new Float32Array([0, 1, 0, 0])));

    const store = vectorStore(db);
    const qX = new Float32Array([1, 0, 0, 0]);
    const qY = new Float32Array([0, 1, 0, 0]);

    // Initial query populates partition cache
    expect(store.searchTop(db, "pictures", "lib_a", qX, { model, top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v1"]);

    // Direct SQL insert of a new version is picked up automatically (incremental backfill)
    addAssetVersion(db, "lib_a", "a3", "v3");
    insertPic.run("v3", 0, 0, model, bytesOf(new Float32Array([0.99, 0.1, 0, 0])));
    expect(store.searchTop(db, "pictures", "lib_a", qX, { model, top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v1", "v3"]);

    // Direct SQL overwrite (INSERT OR REPLACE changes rowid) updates cached vector
    insertPic.run("v1", 0, 0, model, bytesOf(new Float32Array([0, 1, 0, 0])));
    expect(store.searchTop(db, "pictures", "lib_a", qX, { model, top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v3"]);
    expect(store.searchTop(db, "pictures", "lib_a", qY, { model, top: 5, floor: 0.5 }).map((r) => r.version_id).sort()).toEqual(["v1", "v2"]);

    // In-place SQL UPDATE (same rowid, same byte length) is refreshed via invalidateVectors
    db.prepare("UPDATE pictures SET vec = ? WHERE version_id = 'v2'").run(bytesOf(new Float32Array([1, 0, 0, 0])));
    invalidateVectors(db, "pictures", "v2");
    expect(store.searchTop(db, "pictures", "lib_a", qX, { model, top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v2", "v3"]);

    // Trashing an asset excludes it immediately
    db.prepare("UPDATE assets SET trashed_at = 999 WHERE id = 'a3'").run();
    expect(store.searchTop(db, "pictures", "lib_a", qX, { model, top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v2"]);

    // Deleting vector rows removes them immediately
    db.prepare("DELETE FROM pictures WHERE version_id = 'v2'").run();
    expect(store.searchTop(db, "pictures", "lib_a", qX, { model, top: 5, floor: 0.5 })).toEqual([]);
    db.close();
  });

  it("supports custom VectorBackend injection", () => {
    const db = setupDb();

    const calls: string[] = [];
    const custom: VectorBackend = {
      name: "custom-test",
      hasVectors: () => {
        calls.push("hasVectors");
        return true;
      },
      vectorsForVersion: () => {
        calls.push("vectorsForVersion");
        return [];
      },
      searchTop: () => {
        calls.push("searchTop");
        return [{ version_id: "v_custom", slot: 0, start_s: 0, score: 0.99 }];
      },
      searchClosestVersions: () => {
        calls.push("searchClosestVersions");
        return [{ versionId: "v_custom", score: 0.88 }];
      },
      invalidate: () => {
        calls.push("invalidate");
      },
      clear: () => {
        calls.push("clear");
      },
    };

    setVectorBackend(custom);
    expect(vectorStore(db).name).toBe("custom-test");
    expect(vectorStore(db).searchTop(db, "pictures", "lib_a", new Float32Array([1]), { model: "m", top: 1 })).toEqual([
      { version_id: "v_custom", slot: 0, start_s: 0, score: 0.99 },
    ]);
    invalidateVectors(db, "pictures", "v_custom");
    expect(calls).toEqual(["searchTop", "invalidate"]);

    setVectorBackend(null);
    expect(vectorStore(db).name).toBe("indexed");
    db.close();
  });

  it("refreshes cached vectors on DELETE + INSERT reusing MAX(rowid) and across separate SQLite connections", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "ct-vec-rowid-"));
    const dbFile = path.join(dir, "tiny-acrobatics.db");
    const db1 = openLibraryDb(dbFile);
    const db2 = openLibraryDb(dbFile);
    try {
      db1.exec(`INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'ws_a', 'Tiny Acrobatics', 'local', 0)`);
      addAssetVersion(db1, "lib_a", "a_first", "v_first");
      addAssetVersion(db1, "lib_a", "a_last", "v_last");
      const model = "rowid-reuse-model";
      const insEmb = db1.prepare("INSERT INTO embeddings (version_id, chunk, start_s, model, dims, vec) VALUES (?, 0, 0, ?, 16, ?)");
      const basis = (idx: number) => {
        const f = new Float32Array(16);
        f[idx] = 1;
        return f;
      };
      insEmb.run("v_first", model, bytesOf(basis(0)));
      insEmb.run("v_last", model, bytesOf(basis(10)));
      const beforeRowid = (db1.prepare("SELECT rowid FROM embeddings WHERE version_id = 'v_last'").get() as { rowid: number }).rowid;

      const store = vectorStore(db1);
      expect(store.searchTop(db1, "embeddings", "lib_a", basis(10), { model, top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v_last"]);

      // Same-connection DELETE + INSERT on the newest version reuses MAX(rowid) with identical count and dims
      db1.exec("DELETE FROM embeddings WHERE version_id = 'v_last'");
      insEmb.run("v_last", model, bytesOf(basis(11)));
      const afterRowid = (db1.prepare("SELECT rowid FROM embeddings WHERE version_id = 'v_last'").get() as { rowid: number }).rowid;
      expect(afterRowid).toBe(beforeRowid);

      expect(store.searchTop(db1, "embeddings", "lib_a", basis(10), { model, top: 5, floor: 0.5 })).toEqual([]);
      expect(store.searchTop(db1, "embeddings", "lib_a", basis(11), { model, top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v_last"]);

      // Cross-connection write bumps the version's blob_gen row, so db1 refetches it
      db2.prepare("UPDATE embeddings SET vec = ? WHERE version_id = 'v_last'").run(bytesOf(basis(12)));
      expect(store.searchTop(db1, "embeddings", "lib_a", basis(11), { model, top: 5, floor: 0.5 })).toEqual([]);
      expect(store.searchTop(db1, "embeddings", "lib_a", basis(12), { model, top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v_last"]);
    } finally {
      db1.close();
      db2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns every version of a library even past the cache cap", () => {
    const db = setupDb();
    const model = "cap-model";
    const insPic = db.prepare("INSERT INTO pictures (version_id, seg, start_s, model, vec) VALUES (?, 0, 0, ?, ?)");
    const count = 4_100; // above MAX_PARTITION_VERSIONS (4000)
    db.exec("BEGIN");
    for (let i = 0; i < count; i++) {
      const vid = `v_${String(i).padStart(5, "0")}`;
      addAssetVersion(db, "lib_a", `a_${i}`, vid);
      insPic.run(vid, model, bytesOf(i === 0 ? new Float32Array([1, 0, 0, 0]) : new Float32Array([0, 0, 0, 1])));
    }
    db.exec("COMMIT");

    // v_00000 is the oldest by id, so the cache drops it first while one sync fills it
    const hits = vectorStore(db).searchTop(db, "pictures", "lib_a", new Float32Array([1, 0, 0, 0]), { model, top: 1, floor: 0.5 });
    expect(hits.map((r) => r.version_id)).toEqual(["v_00000"]);
    db.close();
  });

  it("answers a warm query without reading or hashing vector blobs", () => {
    const db = setupDb();
    const model = "warm-model";
    addAssetVersion(db, "lib_a", "a1", "v1");
    addAssetVersion(db, "lib_a", "a2", "v2");
    const insPic = db.prepare("INSERT INTO pictures (version_id, seg, start_s, model, vec) VALUES (?, 0, 0, ?, ?)");
    insPic.run("v1", model, bytesOf(new Float32Array([1, 0, 0, 0])));
    insPic.run("v2", model, bytesOf(new Float32Array([0, 1, 0, 0])));
    const store = vectorStore(db);
    const query = new Float32Array([1, 0, 0, 0]);
    const opts = { model, top: 5, floor: 0.5 };
    expect(store.searchTop(db, "pictures", "lib_a", query, opts).map((r) => r.version_id)).toEqual(["v1"]);

    const prepare = vi.spyOn(db, "prepare");
    expect(store.searchTop(db, "pictures", "lib_a", query, opts).map((r) => r.version_id)).toEqual(["v1"]);
    const sqls = prepare.mock.calls.map((c) => String(c[0]));
    prepare.mockRestore();
    expect(sqls.length).toBeGreaterThan(0);
    expect(sqls.some((s) => /ct_blob_sig|\bvec FROM\b/.test(s))).toBe(false);
    db.close();
  });
});
