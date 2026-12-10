import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openLibraryDb } from "./db";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "library-schema-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));


describe("library schema", () => {

  it("migration 5 allows bunny storage, and still refuses unknown kinds", () => {
    const db = openLibraryDb(path.join(dir, "bunny.db"));
    const insert = db.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES (?, ?, ?, ?, ?)");
    expect(() => insert.run("lib_b", "ws_1", "Library", "bunny", 1)).not.toThrow();
    expect(() => insert.run("lib_f", "ws_1", "Library", "ftp", 1)).toThrow();
    db.close();
  });
});
