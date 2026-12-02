import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SearchQuery } from "../../contracts/library";
import { savedQuery } from "./collections";
import { openLibraryDb } from "./db";
import { buildAssetQuery, filterClauses, indexAsset, pageOf, parseSearch, type CardRow } from "./query";

// The library's own filters (src/pages/library/Filters.tsx): every tag picked, when a clip was filmed.
const DAY = 86_400_000;
// day n of 2025: a filming date before 1990 is a camera with no clock set (shoots.ts FILMED)
const d = (n: number) => Date.UTC(2025, 0, 1) + n * DAY;
function seed(): DatabaseSync {
  const db = openLibraryDb(":memory:");
  db.exec("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'ws_a', 'A', 'local', 0)");
  const asset = (id: string, addedAt: number, probe: object | null, tags: string[]) => {
    db.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib_a', 'video', ?, ?, 'owner', ?)").run(
      id,
      `Clip ${id}`,
      `v_${id}`,
      addedAt,
    );
    db.prepare(
      "INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, probe, created_by, created_at) VALUES (?, ?, 1, 'k', 1, 'h', 'ready', ?, 'owner', ?)",
    ).run(`v_${id}`, id, probe ? JSON.stringify(probe) : null, addedAt);
    for (const t of tags) db.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES (?, ?, 'user')").run(id, t);
    indexAsset(db, id);
  };
  // c1 filmed on day 1, added day 30; c2 has no filming time, added day 10; c3 filmed day 20, added day 40
  asset("c1", d(30), { duration: 1, capturedAt: d(1), country: "EE" }, ["beach", "sunset"]);
  asset("c2", d(10), { duration: 1, country: "" }, ["beach"]);
  asset("c3", d(40), { duration: 1, capturedAt: d(20), country: "PT" }, ["sunset"]);
  return db;
}
const ids = (db: DatabaseSync, p: Record<string, string>) => {
  const { sql, params, limit } = buildAssetQuery("lib_a", parseSearch(p));
  return pageOf(db.prepare(sql).all(...params) as unknown as CardRow[], limit).items.map((a) => a.id);
};

describe("library filters", () => {
  it("several tags: clips with all of them", () => {
    const db = seed();
    expect(ids(db, { tag: "beach" })).toEqual(["c1", "c2"]);
    expect(ids(db, { tag: "beach,sunset" })).toEqual(["c1"]);
    expect(ids(db, { tag: "beach, nope" })).toEqual([]);
    expect(parseSearch({ tag: "a,,a, b" }).tags).toEqual(["a", "b"]);
  });

  it("when it was filmed, else when it was added", () => {
    const db = seed();
    expect(ids(db, { filmedFrom: String(d(5)) })).toEqual(["c3", "c2"]); // c1 was filmed on day 1, though added on day 30
    expect(ids(db, { filmedTo: String(d(15)) })).toEqual(["c1", "c2"]);
    expect(ids(db, { filmedFrom: String(d(15)), filmedTo: String(d(25)) })).toEqual(["c3"]);
    // from/to still mean when it was added
    expect(ids(db, { from: String(d(25)) })).toEqual(["c3", "c1"]);
  });

  it("narrows a search the same way, through the asset alone", () => {
    const db = seed();
    const where = filterClauses(parseSearch({ tag: "sunset", filmedFrom: String(d(10)) }));
    const rows = db
      .prepare(`SELECT a.id FROM assets a WHERE ${where.map((w) => w.sql).join(" AND ")}`)
      .all(...where.flatMap((w) => w.params)) as { id: string }[];
    expect(rows.map((r) => r.id)).toEqual(["c3"]);
  });

  it("where it was filmed: the country on the card, and the filter", () => {
    const db = seed();
    expect(ids(db, { place: "EE" })).toEqual(["c1"]);
    expect(ids(db, { place: "ee" })).toEqual(["c3", "c1", "c2"]); // not a country code: no filter
    const { sql, params, limit } = buildAssetQuery("lib_a", parseSearch({}));
    const cards = pageOf(db.prepare(sql).all(...params) as unknown as CardRow[], limit).items;
    expect(cards.map((c) => c.place)).toEqual(["PT", "EE", undefined]);
  });

  it("keeps them in a saved search", () => {
    const q = savedQuery({ q: "x", tags: ["beach", 3], filmedFrom: 5, filmedTo: "no", place: "EE" });
    expect(q).toEqual({ q: "x", tags: ["beach"], filmedFrom: 5, place: "EE" });
    expect(savedQuery({ place: "Estonia" })).toEqual({});
  });

  it("location: This computer, Only on this computer, Server, Only on server — and safe when asset_versions v is not in scope", () => {
    const db = seed();
    const list = (q: SearchQuery) => {
      const { sql, params, limit } = buildAssetQuery("lib_a", q);
      return pageOf(db.prepare(sql).all(...params) as unknown as CardRow[], limit).items.map((a) => a.id);
    };
    // nothing of this computer's is recorded yet: only the clips kept offline on it (versions) are here
    expect(list({ location: "here", device: "dev_mac" })).toEqual([]);
    expect(list({ location: "here", device: "dev_mac", versions: ["v_c2"] })).toEqual(["c2"]);
    expect(ids(db, { location: "here" })).toEqual(["c3", "c1", "c2"]); // no computer asked: no narrowing

    // c1: server only; c2: local only (mac: + verified place); c3: both (server + verified place)
    db.prepare("UPDATE asset_versions SET source_key = 'mac:v_c2' WHERE id = 'v_c2'").run();
    db.prepare(
      `INSERT INTO version_places (version_id, device, kind, folder_id, path, state, source, confirmed_at, checked_at) VALUES
        ('v_c2', 'dev_mac', 'original', 'f1', '/a/c2.mp4', 'verified', 'index', 1, 1),
        ('v_c3', 'dev_mac', 'original', 'f1', '/a/c3.mp4', 'verified', 'index', 1, 1)`,
    ).run();

    expect(list({ location: "here", device: "dev_mac" })).toEqual(["c3", "c2"]);
    expect(list({ location: "here-only", device: "dev_mac" })).toEqual(["c2"]);
    expect(list({ location: "server" })).toEqual(["c3", "c1"]);
    expect(list({ location: "server-only", device: "dev_mac" })).toEqual(["c1"]);
    // an offline copy of server-only c1 moves it into here and out of server-only (and never into here-only)
    expect(list({ location: "here", device: "dev_mac", versions: ["v_c1"] })).toEqual(["c3", "c1", "c2"]);
    expect(list({ location: "here-only", device: "dev_mac", versions: ["v_c1"] })).toEqual(["c2"]);
    expect(list({ location: "server-only", device: "dev_mac", versions: ["v_c1"] })).toEqual([]);
    // without a Mac device (plain browser opening a saved smart folder): server-only still excludes mac-only clips, here-only excludes server clips
    expect(list({ location: "server-only" })).toEqual(["c3", "c1"]);
    expect(list({ location: "server-only", versions: ["v_c1"] })).toEqual(["c3"]);
    expect(list({ location: "here-only" })).toEqual([]);
    expect(list({ location: "here-only", versions: ["v_c2"] })).toEqual(["c2"]);
    expect(ids(db, {})).toEqual(["c3", "c1", "c2"]);

    // semanticHits (embed.ts) and pictureHits (pictures.ts) run filterClauses against `assets a` with NO `asset_versions v`
    for (const q of [
      { location: "here" as const, device: "dev_mac", versions: ["v_c1"] },
      { location: "here-only" as const, device: "dev_mac", versions: ["v_c1"] },
      { location: "server" as const },
      { location: "server-only" as const, device: "dev_mac", versions: ["v_c1"] },
    ]) {
      const clauses = filterClauses(q);
      const where = ["a.library_id = ?", ...clauses.map((c) => c.sql)].join(" AND ");
      const params = ["lib_a", ...clauses.flatMap((c) => c.params)];
      expect(() => db.prepare(`SELECT a.id FROM assets a WHERE ${where}`).all(...params)).not.toThrow();
    }

    expect(parseSearch({ location: "server" }).location).toBe("server");
    expect(parseSearch({ location: "here-only" }).location).toBe("here-only");
    expect(parseSearch({ location: "server-only" }).location).toBe("server-only");
  });

  it("an old saved search's here: true reads as This computer, and all four location modes round-trip", () => {
    expect(savedQuery({ here: true, tags: ["beach"] })).toEqual({ location: "here", tags: ["beach"] });
    expect(savedQuery({ location: "server" })).toEqual({ location: "server" });
    expect(savedQuery({ location: "here-only" })).toEqual({ location: "here-only" });
    expect(savedQuery({ location: "server-only" })).toEqual({ location: "server-only" });
  });
});
