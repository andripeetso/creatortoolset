// A test file removes its own temp folder as it ends, while a server it started can still be writing there: the remove
// then fails (ENOTEMPTY, with retries or without) and the whole file counts as failed with every test in it passed.
// The run's temp folder is removed whole when the run ends (vitest.tmp.ts), so a remove inside it that loses that race
// is let go. Any other failure of a remove, and any remove outside the run's folder, still throws.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";

export const lostRace = (target: unknown, opts: { recursive?: boolean } | undefined, err: unknown): boolean =>
  !!opts?.recursive && String(target).startsWith(tmpdir()) && ["ENOTEMPTY", "EBUSY"].includes((err as { code?: string }).code ?? "");

const rmSync = fs.rmSync;
Object.assign(fs, {
  rmSync: (...args: Parameters<typeof rmSync>) => {
    try {
      rmSync(...args);
    } catch (err) {
      if (!lostRace(args[0], args[1], err)) throw err;
    }
  },
});
syncBuiltinESMExports(); // so `import { rmSync } from "node:fs"` gets it too
