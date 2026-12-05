import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";

// The server's bundle loads query.ts before made.ts, and the two import each other (query → trash → on-mac → routes →
// made → query): what made.ts reads from query.ts while it loads is undefined, and its SQL said "NOT undefined".
const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "library-made-order-"));
process.env.DATA_DIR = dir;
delete process.env.APP_SECRET;
await import("./query");
const { libraryDb } = await import("./db");
const { libraryMade, retryUnreadable, unreadableOf } = await import("./made");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("counts what is made when query.ts loaded first", async () => {
  libraryDb()
    .prepare(
      "INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_o', 'local', 'Order', 'local', '{}', 0)",
    )
    .run();
  expect((await libraryMade("lib_o", "local")).length).toBeGreaterThan(0);
  expect(unreadableOf("lib_o")).toEqual([]);
  expect(retryUnreadable("lib_o")).toBe(0);
});
