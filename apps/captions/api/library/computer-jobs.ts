import type { JobRow } from "./jobs";

/**
 * The library jobs one of the uploader's own computers takes (api/work/library-package.ts sets `test`): this server's
 * loop leaves them alone while one can. Unset (a server without the work road), the server runs every job as before.
 */
export interface WaitClass {
  wait: "queued" | "offline" | "stuck" | "needs" | "set" | "cannot";
  reason?: string;
  href?: string;
  device?: string;
  devices?: string[];
  actor: string | null;
}

export interface WaitSnapshot {
  at: number;
  byJob: Map<number, WaitClass>;
  queuedIds: number[];
  waitingIds: number[];
  queuedLookIds: number[];
  queuedLookVersions: string[];
}

export const leaveToComputers: {
  kinds: readonly string[];
  test?: (job: JobRow) => boolean;
  line?: (job: JobRow) => string | undefined;
  status?: (libraryId: string, now?: number) => WaitSnapshot;
} = { kinds: [] };
