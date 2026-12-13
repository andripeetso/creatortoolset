import type { DatabaseSync } from "node:sqlite";

// An offline rehearsal. No startup hook, no file operations and no server route.
// Savepoints keep the complete reverse mapping, including comments, shares and FTS rows.
export function rehearseOutputs(d: DatabaseSync, inspect: (round: number) => void = () => {}) {
  const inventory = () => ({
    sources: d
      .prepare("SELECT id FROM asset_versions ORDER BY id")
      .all()
      .map((x) => x.id),
    deliveries: d
      .prepare("SELECT id FROM output_versions ORDER BY id")
      .all()
      .map((x) => x.id),
    uncertain: d
      .prepare("SELECT id FROM uncertain_outputs ORDER BY id")
      .all()
      .map((x) => x.id),
    pieces: d.prepare("SELECT id,version_id FROM piece_items ORDER BY id").all(),
    links: d.prepare("SELECT target_kind,target_id FROM shares ORDER BY token_hash").all(),
  });
  const before = inventory();
  d.exec("SAVEPOINT output_test");
  try {
    const pass = () => {
      const rows = d
        .prepare(
          `SELECT a.id,a.filed_roll,a.has_review FROM assets a WHERE a.has_review=1 OR a.filed_roll='none'
        OR EXISTS(SELECT 1 FROM asset_versions v JOIN derived_from f ON f.version_id=v.id WHERE v.asset_id=a.id AND f.note='export')`,
        )
        .all();
      for (const row of rows) {
        const id = String(row.id);
        const versions = d
          .prepare(
            `SELECT v.id,EXISTS(SELECT 1 FROM derived_from WHERE version_id=v.id AND note='export') AS exported,
          EXISTS(SELECT 1 FROM derived_from WHERE source_version_id=v.id) AS original FROM asset_versions v WHERE asset_id=?`,
          )
          .all(id);
        if (!versions.length || versions.some((x) => x.original || !(x.exported || (row.has_review === 1 && row.filed_roll === "none")))) {
          d.prepare("INSERT OR IGNORE INTO uncertain_outputs VALUES(?)").run(id);
          continue;
        }
        d.prepare("INSERT INTO output_rehearsal VALUES(?,?)").run(id, JSON.stringify(versions));
        d.prepare("INSERT OR IGNORE INTO outputs SELECT * FROM assets WHERE id=?").run(id);
        d.prepare("INSERT OR IGNORE INTO output_versions SELECT * FROM asset_versions WHERE asset_id=?").run(id);
        for (const x of versions) {
          const v = String(x.id);
          d.prepare("INSERT OR IGNORE INTO output_inputs SELECT version_id,source_version_id FROM derived_from WHERE version_id=?").run(v);
          d.prepare("INSERT OR IGNORE INTO output_files SELECT * FROM derivatives WHERE version_id=?").run(v);
          for (const table of [
            "derivatives",
            "descriptions",
            "transcripts",
            "embeddings",
            "pictures",
            "search_segments",
            "stretches",
            "search_stretches",
            "stretch_notes",
            "timelines",
            "search_timeline",
            "jobs",
            "copy_sends",
            "copy_files",
            "derived_from",
          ])
            d.prepare("DELETE FROM " + table + " WHERE version_id=?").run(v);
        }
        for (const table of ["collection_items", "asset_tags", "asset_sources", "tag_rejections", "search_assets", "asset_versions"])
          d.prepare("DELETE FROM " + table + " WHERE asset_id=?").run(id);
        d.prepare("DELETE FROM assets WHERE id=?").run(id);
      }
      if (d.prepare("PRAGMA foreign_key_check").get()) throw new Error("Broken source link");
      return inventory();
    };
    const first = pass();
    inspect(1);
    const second = pass();
    inspect(2);
    if (JSON.stringify(first) !== JSON.stringify(second)) throw new Error("Second pass changed the catalog");
    return { before, first, second };
  } finally {
    d.exec("ROLLBACK TO output_test; RELEASE output_test");
    if (JSON.stringify(inventory()) !== JSON.stringify(before)) throw new Error("Could not restore the test catalog");
  }
}
