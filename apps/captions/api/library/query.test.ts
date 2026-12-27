import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openLibraryDb } from "./db";
import { buildAssetQuery, ftsQuery, indexAsset, knownOf, pageOf, parseSearch, type CardRow } from "./query";

// Seeded in memory: three assets in one library, one in another, one tagged.
function seed(): DatabaseSync {
  const db = openLibraryDb(":memory:");
  db.exec(
    "INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'ws_a', 'A', 'local', 0), ('lib_b', 'ws_b', 'B', 'local', 0)",
  );
  const asset = (id: string, library: string, kind: string, title: string, at: number) => {
    db.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'owner', ?)").run(
      id,
      library,
      kind,
      title,
      `v_${id}`,
      at,
    );
    db.prepare(
      "INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, 'h', 'ready', 'owner', ?)",
    ).run(`v_${id}`, id, at);
    indexAsset(db, id);
  };
  asset("a1", "lib_a", "video", "Beach walk", 1000);
  asset("a2", "lib_a", "video", "Kitchen tour", 2000);
  asset("a3", "lib_a", "audio", "Voice memo beach", 3000);
  asset("a4", "lib_b", "video", "Beach in another workspace", 4000);
  db.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES ('a2', 'cooking', 'user')").run();
  indexAsset(db, "a2");
  return db;
}

const page = (db: DatabaseSync, library: string, query: Parameters<typeof parseSearch>[0] = {}) => {
  const { sql, params, limit } = buildAssetQuery(library, parseSearch(query));
  return pageOf(db.prepare(sql).all(...params) as unknown as CardRow[], limit);
};
const ids = (p: { items: { id: string }[] }) => p.items.map((a) => a.id);

describe("library asset query", () => {
  it("finds only my phone videos before pagination, even below newer imports", () => {
    const db = seed();
    db.exec("UPDATE asset_versions SET origin = 'phone' WHERE id IN ('v_a1','v_a3','v_a4')");
    const mine = () => {
      const q = parseSearch({ phone: "mine", kind: "video", limit: "1" }, "owner");
      const { sql, params, limit } = buildAssetQuery("lib_a", q);
      return ids(pageOf(db.prepare(sql).all(...params) as unknown as CardRow[], limit));
    };
    expect(mine()).toEqual(["a1"]);
    db.exec("UPDATE asset_versions SET origin = 'phone', created_by = 'other' WHERE id = 'v_a2'");
    expect(mine()).toEqual(["a1"]);
    db.close();
  });

  it("a card shows the person's description and carries the AI's with it; the AI's alone shows as the AI's", () => {
    const db = seed();
    const say = (v: string, source: string, text: string) => db.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at) VALUES (?, ?, ?, NULL, 1)").run(v, source, text);
    say("v_a1", "user", "Warm-up.");
    say("v_a1", "ai", "A child cartwheels across the mat.");
    say("v_a2", "ai", "A kitchen, seen from the door.");
    const cards = Object.fromEntries(page(db, "lib_a").items.map((a) => [a.id, a.description]));
    expect(cards.a1).toEqual({ source: "user", text: "Warm-up.", ai: "A child cartwheels across the mat." });
    expect(cards.a2).toEqual({ source: "ai", text: "A kitchen, seen from the door." });
    expect(cards.a3).toBeUndefined();
    expect(knownOf(db, "v_a1")).toBe("Warm-up.\nA child cartwheels across the mat.");
    expect(knownOf(db, "v_a3")).toBe("");
  });

  it("narrows to vertical or horizontal clips as shown, after the file's rotation and the library's turn", () => {
    const db = seed();
    const probe = (v: string, p: object) => db.prepare("UPDATE asset_versions SET probe = ? WHERE id = ?").run(JSON.stringify(p), v);
    probe("v_a1", { width: 1920, height: 1080, rotation: 90 }); // a phone's tall clip, stored on its side
    probe("v_a2", { width: 1920, height: 1080, rotation: 90, turn: 90 }); // turned back to wide
    probe("v_a3", { width: 0, height: 0, rotation: 0 }); // sound: neither
    expect(ids(page(db, "lib_a", { orientation: "vertical" }))).toEqual(["a1"]);
    expect(ids(page(db, "lib_a", { orientation: "horizontal" }))).toEqual(["a2"]);
    expect(ids(page(db, "lib_a", { orientation: "sideways" }))).toEqual(["a3", "a2", "a1"]);
  });

  it("says which clips are read in place from a computer's folder (Show in Finder), and leaves finished work out", () => {
    const db = seed();
    db.prepare("UPDATE asset_versions SET source_path = '/Users/someone/Footage/beach.mov' WHERE id = 'v_a1'").run();
    db.prepare("UPDATE assets SET filed_roll = 'none' WHERE id = 'a3'").run();
    const cards = page(db, "lib_a").items as { id: string; onComputer?: true }[];
    expect(cards.map((c) => [c.id, !!c.onComputer])).toEqual([["a2", false], ["a1", true]]);
    expect(JSON.stringify(cards)).not.toContain("/Users/someone"); // never the path itself
    // sent from a Mac and kept on the server: still on that Mac
    db.prepare("UPDATE asset_versions SET from_path = '/Users/someone/Desktop/jump.mp4' WHERE id = 'v_a2'").run();
    expect((page(db, "lib_a").items as { id: string; onComputer?: true }[]).map((c) => [c.id, !!c.onComputer])).toEqual([["a2", true], ["a1", true]]);
  });

  it("filters by kind", () => {
    expect(ids(page(seed(), "lib_a", { kind: "audio" }))).toEqual(["a3"]);
  });

  it("keeps punctuation in the search text from breaking the match", () => {
    expect(() => page(seed(), "lib_a", { q: 'beach " - : (' })).not.toThrow();
    expect(ftsQuery('say "hi"')).toBe('"say"* """hi"""*');
  });

  it("pages by cursor with no overlap, and says when there is no next page", () => {
    const db = seed();
    const first = page(db, "lib_a", { limit: "1" });
    const second = page(db, "lib_a", { limit: "1", cursor: first.next });
    const third = page(db, "lib_a", { limit: "1", cursor: second.next });
    expect([ids(first), ids(second), ids(third)]).toEqual([["a3"], ["a2"], ["a1"]]);
    expect(third.next).toBeUndefined();
  });

  it("filters by creation time and leaves out trashed assets", () => {
    const db = seed();
    expect(ids(page(db, "lib_a", { from: "1500", to: "2500" }))).toEqual(["a2"]);
    db.prepare("UPDATE assets SET trashed_at = 1 WHERE id = 'a2'").run();
    expect(ids(page(db, "lib_a"))).toEqual(["a3", "a1"]);
  });

  it("reports queued and running send jobs in card.preparing before later steps", () => {
    const db = seed();
    const job = (v: string, kind: string, state: string) =>
      db.prepare("INSERT INTO jobs (library_id, version_id, kind, state) VALUES ('lib_a', ?, ?, ?)").run(v, kind, state);
    job("v_a1", "probe", "queued");
    job("v_a1", "send", "queued");
    job("v_a2", "send", "running");
    const byId = Object.fromEntries(page(db, "lib_a").items.map((c) => [c.id, c]));
    expect(byId.a1?.preparing).toEqual({ step: "send", running: false });
    expect(byId.a2?.preparing).toEqual({ step: "send", running: true });
  });
});

describe("library asset query, sorted by the server", () => {
  // five clips: a tie on the time added, a tie on length, a name with a colon, a picture (no length), one never read (no probe)
  function sorted(): DatabaseSync {
    const db = openLibraryDb(":memory:");
    db.exec("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_s', 'ws_s', 'S', 'local', 0)");
    const add = (id: string, kind: string, title: string, at: number, probe: object | null, bytes = 1) => {
      db.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib_s', ?, ?, ?, 'owner', ?)").run(id, kind, title, `v_${id}`, at);
      db.prepare(
        "INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, probe, created_by, created_at) VALUES (?, ?, 1, 'k', ?, 'h', 'ready', ?, 'owner', ?)",
      ).run(`v_${id}`, id, bytes, probe ? JSON.stringify(probe) : null, at);
    };
    add("c1", "video", "beach: morning", 1000, { duration: 30, capturedAt: 700_000_000_000 }, 300);
    add("c2", "video", "Apple orchard", 2000, { duration: 10 }, 100);
    add("c3", "video", "cliff walk", 2000, { duration: 30, capturedAt: 1_700_000_000_000 }, 300);
    add("c4", "image", "Dune", 3000, { duration: 0, capturedAt: 500 }, 50);
    add("c5", "video", "attic", 4000, null, 200);
    // c2 has no filming date in the file: Date filmed takes its modified time on a computer, not when it was added
    db.prepare("INSERT INTO version_places (version_id, device, path, mtime) VALUES ('v_c2', 'mac1', '/c2.mov', 1600000000000)").run();
    // c4's camera had no clock set (1970): no date; the modified time it was uploaded with is
    db.prepare("UPDATE asset_versions SET modified_at = 1650000000000 WHERE id = 'v_c4'").run();
    return db;
  }
  /** every page at one clip a page, walked by cursor */
  const walk = (sort: string, db = sorted()) => {
    const out: string[] = [];
    let cursor: string | undefined;
    do {
      const p = page(db, "lib_s", { sort, limit: "1", ...(cursor ? { cursor } : {}) });
      out.push(...ids(p));
      cursor = p.next;
    } while (cursor && out.length < 10);
    return out;
  };

  it("reads live assets in name and kind order without sorting the library or a whole group of ties", () => {
    const db = sorted();
    for (const sort of ["name", "name-za", "kind", "kind-za"] as const) {
      const { sql, params } = buildAssetQuery("lib_s", { sort });
      // Card subqueries have their own small sorts. Only the outer ORDER BY needs the browse index.
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
      const outer = plan.filter((row) => row.parent === 0).map((row) => row.detail).join(" | ");
      expect(outer, sort).toContain("SEARCH a USING INDEX");
      expect(outer, sort).not.toContain("ORDER BY");
    }
    db.close();
  });

  it("pages tied names and kinds by id both ways, keeping hidden and trashed clips out", () => {
    const db = sorted();
    db.exec(`
      UPDATE assets SET title = CASE WHEN id = 'c1' THEN 'take' ELSE 'Take' END;
      UPDATE assets SET left_hidden_at = 1 WHERE id = 'c2';
      UPDATE assets SET trashed_at = 1 WHERE id = 'c3';
    `);
    expect(walk("name", db)).toEqual(["c1", "c4", "c5"]);
    expect(walk("name-za", db)).toEqual(["c5", "c4", "c1"]);
    expect(walk("kind", db)).toEqual(["c4", "c1", "c5"]);
    expect(walk("kind-za", db)).toEqual(["c5", "c1", "c4"]);
    expect(ids(page(db, "lib_s", { sort: "name", trashed: "1" }))).toEqual(["c3"]);
    db.close();
  });

  it.each([
    ["new", ["c5", "c4", "c3", "c2", "c1"]],
    ["old", ["c1", "c2", "c3", "c4", "c5"]],
    ["name", ["c2", "c5", "c1", "c3", "c4"]],
    ["longest", ["c3", "c1", "c2", "c5", "c4"]],
    ["shortest", ["c2", "c1", "c3", "c4", "c5"]],
    ["filmed", ["c3", "c4", "c2", "c1", "c5"]],
    // the list's Size and Kind columns (11-19)
    ["biggest", ["c3", "c1", "c5", "c2", "c4"]],
    ["smallest", ["c4", "c2", "c5", "c1", "c3"]],
    ["kind", ["c4", "c1", "c2", "c3", "c5"]],
    ["kind-za", ["c5", "c3", "c2", "c1", "c4"]],
  ])("%s: one page at a time gives the same order as one big page, nothing skipped or repeated", (sort, order) => {
    expect(ids(page(sorted(), "lib_s", { sort }))).toEqual(order);
    expect(walk(sort)).toEqual(order);
  });

  it("a card carries when it was added and its file's size, for the list's columns", () => {
    const c1 = page(sorted(), "lib_s", { sort: "old" }).items[0]!;
    expect({ id: c1.id, addedAt: c1.addedAt, bytes: c1.bytes }).toEqual({ id: "c1", addedAt: 1000, bytes: 300 });
  });
});

describe("parseProbeMeta and probeMetaForVersions", () => {
  it("computes upright dimensions, orientation, fps, codecs, audio, HDR, and file size while omitting null/unknown fields", async () => {
    const { parseProbeMeta } = await import("./query");

    // Portrait phone video stored rotated 90 degrees, HDR HLG, with GPS/extra fields that must never leak
    const portrait = parseProbeMeta(
      {
        width: 3840,
        height: 2160,
        rotation: 90,
        fps: 59.94123,
        duration: 14.256,
        vcodec: "hevc",
        acodec: "aac",
        hasAudio: true,
        audioChannels: 2,
        colorTransfer: "arib-std-b67",
        gps: { lat: 59.4, lon: 24.7 },
        rawPath: "/Users/secret/clip.mov",
      },
      { kind: "video", fileSizeBytes: 98_765_432 },
    );
    expect(portrait).toEqual({
      width: 2160,
      height: 3840,
      orientation: "portrait",
      fps: 59.94123,
      durationS: 14.256,
      hasVideo: true,
      hasAudio: true,
      audioChannels: 2,
      vcodec: "hevc",
      acodec: "aac",
      colorTransfer: "arib-std-b67",
      isHdr: true,
      fileSizeBytes: 98_765_432,
    });
    expect(JSON.stringify(portrait)).not.toContain("gps");
    expect(JSON.stringify(portrait)).not.toContain("secret");

    // Library turn of 90 turns the rotated clip back to landscape, SDR bt709 -> isHdr: false
    const turned = parseProbeMeta({ width: 1920, height: 1080, rotation: 90, turn: 90, colorTransfer: "bt709", vcodec: "h264", hasAudio: false });
    expect(turned).toEqual({
      width: 1920,
      height: 1080,
      orientation: "landscape",
      hasVideo: true,
      hasAudio: false,
      vcodec: "h264",
      colorTransfer: "bt709",
      isHdr: false,
    });

    // Square image: omits video/audio codec fields
    const sq = parseProbeMeta({ width: 1080, height: 1080 }, { kind: "image", fileSizeBytes: 5000 });
    expect(sq).toEqual({ width: 1080, height: 1080, orientation: "square", hasVideo: false, hasAudio: false, fileSizeBytes: 5000 });

    // Mac placeholder probe: never reports vcodec: "mac" or false hasAudio: false
    const macPlaceholder = parseProbeMeta({ width: 1920, height: 1080, duration: 10, vcodec: "mac", hasAudio: false, rotation: 0 }, { kind: "video" });
    expect(macPlaceholder).toEqual({ width: 1920, height: 1080, orientation: "landscape", durationS: 10, hasVideo: true });
    expect(macPlaceholder).not.toHaveProperty("vcodec");
    expect(macPlaceholder).not.toHaveProperty("hasAudio");
  });

  it("probeMetaForVersions batch-reads versions and scopes to libraryId when given", async () => {
    const { probeMetaForVersions } = await import("./query");
    const db = seed();
    db.prepare("UPDATE asset_versions SET bytes = 4096, probe = ? WHERE id = 'v_a1'").run(
      JSON.stringify({ width: 1920, height: 1080, fps: 30, duration: 12, vcodec: "h264", acodec: "aac", hasAudio: true, colorTransfer: "smpte2084" }),
    );
    db.prepare("UPDATE asset_versions SET bytes = 2048, probe = ? WHERE id = 'v_a4'").run(
      JSON.stringify({ width: 1080, height: 1920, duration: 5, vcodec: "hevc" }),
    );
    const scoped = probeMetaForVersions(db, ["v_a1", "v_a4"], "lib_a");
    expect(scoped.has("v_a1")).toBe(true);
    expect(scoped.has("v_a4")).toBe(false);
    expect(scoped.get("v_a1")).toEqual({
      width: 1920,
      height: 1080,
      orientation: "landscape",
      fps: 30,
      durationS: 12,
      hasVideo: true,
      hasAudio: true,
      vcodec: "h264",
      acodec: "aac",
      colorTransfer: "smpte2084",
      isHdr: true,
      fileSizeBytes: 4096,
    });
  });

  it("serves card.review from indexed assets.has_review and syncs with disk review/ folders", async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { backfillHasReview, setHasReview } = await import("./db");

    const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "query-review-"));
    try {
      const db = seed();
      // Active review folder for a1 and trashed review folder for a2 (both count as inReview, matching review.ts)
      mkdirSync(path.join(dataDir, "review", "a1"), { recursive: true });
      writeFileSync(path.join(dataDir, "review", "a1", "meta.json"), "{}");
      mkdirSync(path.join(dataDir, "review", "trash", "a2"), { recursive: true });
      writeFileSync(path.join(dataDir, "review", "trash", "a2", "meta.json"), "{}");

      // Backfill populates has_review = 1 for a1 & a2 and 0 for a3
      backfillHasReview(db, dataDir);
      const cardsAfterBackfill = page(db, "lib_a").items;
      expect(cardsAfterBackfill.map((c) => [c.id, !!c.review])).toEqual([
        ["a3", false],
        ["a2", true],
        ["a1", true],
      ]);

      // Direct setHasReview updates card output immediately without disk scans
      setHasReview("a3", true, db);
      expect(page(db, "lib_a").items.find((c) => c.id === "a3")?.review).toBe(true);

      // Removing a2 from review/trash + re-running backfillHasReview resyncs with disk
      rmSync(path.join(dataDir, "review", "trash", "a2"), { recursive: true, force: true });
      db.prepare("UPDATE assets SET has_review = NULL WHERE id = 'a2'").run();
      backfillHasReview(db, dataDir);
      const cardsAfterResync = page(db, "lib_a").items;
      expect(cardsAfterResync.find((c) => c.id === "a1")?.review).toBe(true);
      expect(cardsAfterResync.find((c) => c.id === "a2")?.review).toBeUndefined();
      expect(cardsAfterResync.find((c) => c.id === "a3")?.review).toBeUndefined();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});


