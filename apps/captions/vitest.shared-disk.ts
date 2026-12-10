// Every test file works in the run's one temp folder (vitest.tmp.ts), several files at once. Two things a test file
// does there went wrong only because of what another file, or its own server, was doing on the same disk:
//
// 1. It removes its own temp folder as it ends, while a server it started can still be writing there: the remove then
//    fails (ENOTEMPTY, with retries or without) and the whole file counts as failed with every test in it passed. The
//    run's folder is removed whole when the run ends, so a remove inside it that loses that race is let go. Any other
//    failure of a remove, and any remove outside the run's folder, still throws.
// 2. A disk reserve test sets LIBRARY_DISK_RESERVE_GB a few KiB under the disk's free space and expects an upload of a
//    known size to be let in or refused. Other files wrote and removed megabytes between the test's read of the free
//    space and the app's, and the answer flipped. Inside the run's folder the disk's free space reads as one figure.
import fs, { type BigIntStatsFs, type PathLike, type StatFsOptions, type StatsFs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";

const inRun = (target: unknown) => String(target).startsWith(tmpdir());

export const lostRace = (target: unknown, opts: { recursive?: boolean } | undefined, err: unknown): boolean =>
  !!opts?.recursive && inRun(target) && ["ENOTEMPTY", "EBUSY"].includes((err as { code?: string }).code ?? "");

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

export const FREE = 64 * 1024 ** 3;
type Disk = StatsFs | BigIntStatsFs;
const fixed = <T extends Disk>(target: unknown, s: T): T =>
  inRun(target) ? Object.assign(s, { bavail: typeof s.bavail === "bigint" ? BigInt(FREE) / (s.bsize as bigint) : FREE / (s.bsize as number) }) : s;
const statfs = fs.promises.statfs as (target: PathLike, opts?: StatFsOptions) => Promise<Disk>;
const statfsSync = fs.statfsSync as (target: PathLike, opts?: StatFsOptions) => Disk;
Object.assign(fs.promises, { statfs: async (target: PathLike, opts?: StatFsOptions) => fixed(target, await statfs(target, opts)) });
Object.assign(fs, { statfsSync: (target: PathLike, opts?: StatFsOptions) => fixed(target, statfsSync(target, opts)) });

syncBuiltinESMExports(); // so `import { rmSync } from "node:fs"` and `import { statfs } from "node:fs/promises"` get them too
