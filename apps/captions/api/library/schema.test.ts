import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openLibraryDb } from "./db";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "./schema";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "library-schema-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));


describe("library schema", () => {
  it("keeps shot lists when Review reuses a version number, including uncatalogued reports", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE output_versions(id,asset_id,n);
      CREATE TABLE asset_versions(id,asset_id,n);
      CREATE TABLE filed_shots(owner,workspace,edit,variant,review,n,data,PRIMARY KEY(review,n));
      INSERT INTO output_versions VALUES('original','review',1);
      INSERT INTO filed_shots VALUES('a','ws','e','v1','review',1,'first'),('a','ws','e','v1','review',2,'unlinked');`);
    db.exec(MIGRATIONS.find(sql => sql.includes("RENAME TO numbered_shots"))!);
    db.exec("INSERT INTO filed_shots VALUES('a','ws','e','v1','review',1,'next','replacement')");
    expect(db.prepare("SELECT version_id, data FROM filed_shots ORDER BY data").all()).toEqual([
      { version_id: "original", data: "first" }, { version_id: "replacement", data: "next" },
      { version_id: null, data: "unlinked" },
    ]);
    db.close();
  });

  it("migration 5 allows bunny storage, and still refuses unknown kinds", () => {
    const db = openLibraryDb(path.join(dir, "bunny.db"));
    const insert = db.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES (?, ?, ?, ?, ?)");
    expect(() => insert.run("lib_b", "ws_1", "Library", "bunny", 1)).not.toThrow();
    expect(() => insert.run("lib_f", "ws_1", "Library", "ftp", 1)).toThrow();
    db.close();
  });
});
