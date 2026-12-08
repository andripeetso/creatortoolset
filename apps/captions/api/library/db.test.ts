import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "library-db-blur-"));
process.env.DATA_DIR = dir;

const { fileBlur, libraryDb } = await import("./db");

beforeAll(() => {
  const db = libraryDb();
  db.exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at)
      VALUES ('lib_blur', 'ws_1', 'Tiny Acrobatics', 'local', '{"blurFaces":true}', 1);

    -- Ancestor chain: col_root (blur='no') -> col_mid (blur=NULL) -> col_leaf (blur=NULL)
    INSERT INTO collections (id, library_id, parent_id, name, kind, blur, created_at) VALUES
      ('col_root', 'lib_blur', NULL, 'Keep As Filmed', 'manual', 'no', 1),
      ('col_mid', 'lib_blur', 'col_root', 'Day 1', 'manual', NULL, 2),
      ('col_leaf', 'lib_blur', 'col_mid', 'Closeups', 'manual', NULL, 3),
      ('col_plain_root', 'lib_blur', NULL, 'Regular', 'manual', NULL, 4),
      ('col_plain_child', 'lib_blur', 'col_plain_root', 'Sub', 'manual', NULL, 5);

    -- Cyclic parent chain: col_cyc_a <-> col_cyc_b (neither has blur='no')
    INSERT INTO collections (id, library_id, parent_id, name, kind, blur, created_at) VALUES
      ('col_cyc_a', 'lib_blur', NULL, 'Cycle A', 'manual', NULL, 6),
      ('col_cyc_b', 'lib_blur', 'col_cyc_a', 'Cycle B', 'manual', NULL, 7);
    UPDATE collections SET parent_id = 'col_cyc_b' WHERE id = 'col_cyc_a';

    INSERT INTO assets (id, library_id, kind, title, blur, created_by, created_at) VALUES
      ('ast_nested', 'lib_blur', 'video', 'Nested clip', NULL, 'owner', 1),
      ('ast_explicit_yes', 'lib_blur', 'video', 'Explicit blur clip', 'yes', 'owner', 2),
      ('ast_regular', 'lib_blur', 'video', 'Regular nested clip', NULL, 'owner', 3),
      ('ast_cycle', 'lib_blur', 'video', 'Cyclic folder clip', NULL, 'owner', 4);

    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES
      ('ver_nested', 'ast_nested', 1, 'k1', 100, 's1', 'ready', 'owner', 1),
      ('ver_explicit_yes', 'ast_explicit_yes', 1, 'k2', 100, 's2', 'ready', 'owner', 2),
      ('ver_regular', 'ast_regular', 1, 'k3', 100, 's3', 'ready', 'owner', 3),
      ('ver_cycle', 'ast_cycle', 1, 'k4', 100, 's4', 'ready', 'owner', 4);

    INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES
      ('col_leaf', 'ast_nested', 1, 'owner'),
      ('col_leaf', 'ast_explicit_yes', 2, 'owner'),
      ('col_plain_child', 'ast_regular', 1, 'owner'),
      ('col_cyc_a', 'ast_cycle', 1, 'owner');
  `);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("BLUR_SQL ancestor collection propagation", () => {
  it("inherits blur='no' from grandparent and ancestor folders when library blurFaces is on", () => {
    expect(fileBlur("ver_nested")?.blur).toBe("no");
  });

  it("lets explicit asset blur='yes' override an ancestor folder with blur='no'", () => {
    expect(fileBlur("ver_explicit_yes")?.blur).toBe("yes");
  });

  it("falls back to library blurFaces='yes' when no ancestor folder sets blur='no'", () => {
    expect(fileBlur("ver_regular")?.blur).toBe("yes");
  });

  it("terminates cleanly on cyclic parent_id chains without infinite recursion", () => {
    expect(fileBlur("ver_cycle")?.blur).toBe("yes");
  });
});
