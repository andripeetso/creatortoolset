import type { DatabaseSync } from 'node:sqlite';
import type { Cloudflare } from './cloudflare.ts';
import { dropGrantsOf } from './gateway.ts';
import { finishCleanup, linkInProgress, releaseTunnel } from './link.ts';

export const REAP_BATCH_SIZE = 200;

export interface ReapOptions {
  dryRun: boolean; // log what would go, delete nothing
  afterSeconds: number; // a tunnel that has not been healthy this long is released
  batchSize?: number; // rows fetched per keyset-paginated batch (defaults to REAP_BATCH_SIZE)
}

type Action = 'kept' | 'would-remove' | 'removed' | 'would-release' | 'released' | 'failed';

interface ComputerReapRow {
  id: string;
  tunnel_id: string;
  dns_id: string;
  idle_since: number | null;
  released_at: number | null;
  recovers: number;
  token_pending: number;
  created_at: number;
}

// One sweep. It never takes a computer off its account: a computer whose tunnel has been down past the window (or that
// Cloudflare no longer has) only loses the tunnel, and gets a new one on the same hostname when it is back
// (link.ts renewTunnel). Only computers that have asked for a tunnel that way are released: an older app cannot, so its
// tunnel stays. The one row it removes is a link cut short before its tunnel was saved. A healthy tunnel resets its clock.
export async function reap(
  d: { db: DatabaseSync; cf: Cloudflare; now: () => number },
  opts: ReapOptions,
): Promise<{ id: string; action: Action }[]> {
  const now = d.now();
  const batchSize =
    typeof opts.batchSize === 'number' && Number.isFinite(opts.batchSize) && opts.batchSize >= 1
      ? Math.floor(opts.batchSize)
      : REAP_BATCH_SIZE;
  const firstPage = d.db.prepare(
    'SELECT id, tunnel_id, dns_id, idle_since, released_at, recovers, token_pending, created_at FROM computers ORDER BY id ASC LIMIT ?',
  );
  const nextPage = d.db.prepare(
    'SELECT id, tunnel_id, dns_id, idle_since, released_at, recovers, token_pending, created_at FROM computers WHERE id > ? ORDER BY id ASC LIMIT ?',
  );
  const out: { id: string; action: Action }[] = [];
  const pending = d.db.prepare('SELECT * FROM tunnel_cleanup').all() as { id: string; tunnel_id: string; dns_id: string }[];
  for (const row of pending) {
    if (opts.dryRun) { out.push({ id: row.id, action: 'would-remove' }); continue; }
    try {
      await finishCleanup(d, row);
      out.push({ id: row.id, action: 'removed' });
    } catch {
      out.push({ id: row.id, action: 'failed' });
    }
  }
  let lastId: string | null = null;
  for (;;) {
    const rows = (lastId === null ? firstPage.all(batchSize) : nextPage.all(lastId, batchSize)) as unknown as ComputerReapRow[];
    if (rows.length === 0) break;
    lastId = rows[rows.length - 1]!.id;
    for (const row of rows) {
      if (row.released_at !== null || (row.tunnel_id && !row.recovers)) {
        out.push({ id: row.id, action: 'kept' });
        continue;
      }
    // A row with no tunnel yet is a link in progress (link.ts reserves it first). Past the window, the link was cut
    // short (a crash before the tunnel was saved), so the row goes; it would otherwise count against the limit forever.
    if (!row.tunnel_id) {
      if (linkInProgress(row.id) || now - row.created_at < opts.afterSeconds) {
        out.push({ id: row.id, action: 'kept' });
        continue;
      }
      if (opts.dryRun) {
        console.log('reap (dry run): would remove', row.id, 'unfinished');
        out.push({ id: row.id, action: 'would-remove' });
        continue;
      }
      try {
        // Re-check atomically so a link that finished concurrently is never deleted.
        const gone = d.db.prepare("DELETE FROM computers WHERE id = ? AND tunnel_id = '' AND dns_id = '' AND created_at <= ? AND released_at IS NULL").run(row.id, now - opts.afterSeconds);
        if (gone.changes === 1) {
          dropGrantsOf(d.db, row.id);
          out.push({ id: row.id, action: 'removed' });
        } else {
          out.push({ id: row.id, action: 'kept' });
        }
      } catch (e) {
        console.error('reap: remove failed', row.id, (e as Error).message);
        out.push({ id: row.id, action: 'failed' });
      }
      continue;
    }
    let status: string | null;
    try {
      status = await d.cf.tunnelStatus(row.tunnel_id);
    } catch (e) {
      console.error('reap: status failed', row.id, (e as Error).message);
      out.push({ id: row.id, action: 'failed' });
      continue;
    }
    // degraded still serves (a connection or two lost): only down, inactive or gone run the clock
    if (status === 'healthy' || status === 'degraded') {
      if (row.idle_since !== null || row.token_pending === 2) {
        // Health confirms delivery only once routing was complete when we started this check.
        d.db.prepare('UPDATE computers SET idle_since = NULL, token_pending = ? WHERE id = ? AND tunnel_id = ? AND token_pending = ?')
          .run(row.token_pending === 2 ? 0 : row.token_pending, row.id, row.tunnel_id, row.token_pending);
      }
      out.push({ id: row.id, action: 'kept' });
      continue;
    }
    const since = row.idle_since ?? now;
    if (row.idle_since === null) d.db.prepare('UPDATE computers SET idle_since = ? WHERE id = ?').run(now, row.id);
    if (status !== null && now - since < opts.afterSeconds) {
      out.push({ id: row.id, action: 'kept' });
      continue;
    }
    if (opts.dryRun) {
      console.log('reap (dry run): would release the tunnel of', row.id, status ?? 'gone');
      out.push({ id: row.id, action: 'would-release' });
      continue;
    }
    try {
      await releaseTunnel(d, row, status !== null);
      console.log('reap: released the tunnel of', row.id, status ?? 'gone');
      out.push({ id: row.id, action: 'released' });
    } catch (e) {
      console.error('reap: release failed', row.id, (e as Error).message);
      out.push({ id: row.id, action: 'failed' });
    }
    }
    if (rows.length < batchSize) break;
  }
  return out;
}
