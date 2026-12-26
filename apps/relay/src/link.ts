import { randomBytes, verify } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Cloudflare } from './cloudflare.ts';
import { HttpError } from './errors.ts';
import type { LimitFor } from './limits.ts';
import { keyId, parsePublicKey, publicKeyB64 } from './keys.ts';
import { computerName, TYP, verifyJwt } from './connect.ts';
import { dropGrantsOf } from './gateway.ts';
import type { KeyObject } from 'node:crypto';

export const CHALLENGE_TTL = 120; // seconds

export interface LinkDeps {
  db: DatabaseSync;
  cf: Cloudflare;
  now: () => number;
  limitFor: LimitFor;
  tunnelDomain: string; // computers get <id>.<tunnelDomain>
  signing: { privateKey: KeyObject; publicKey: KeyObject; kid: string };
  /** This broker's origin: a link proof must be addressed to it. */
  self: string;
}

const linking = new Set<string>();
export const linkInProgress = (id: string) => linking.has(id);
const renewals = new Map<string, Promise<void>>();
const ORIGIN = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/; // a computer's local server, and only that
const hostOf = (id: string, domain: string) => `${id}.${domain}`;

function linkedCount(db: DatabaseSync, accountId: string): number {
  const r = db.prepare('SELECT COUNT(*) AS n FROM computers WHERE account_id = ?').get(accountId) as { n: number };
  return Number(r.n);
}

// The first step of a link: a one-time nonce bound to the account. Refused past the account's computer limit.
export function createChallenge(d: LinkDeps, accountId: string, resume = false) {
  const now = d.now();
  // A lost first reply may have used the last slot. New registrations are still checked at reservation.
  if (linkedCount(d.db, accountId) >= d.limitFor(accountId) &&
      !(resume && d.db.prepare('SELECT 1 FROM computers WHERE account_id = ? AND recovers = 0').get(accountId))) {
    throw new HttpError(403, 'limit_reached');
  }
  d.db.prepare('DELETE FROM challenges WHERE expires_at <= ?').run(now);
  const nonce = randomBytes(32).toString('base64url');
  d.db.prepare('INSERT INTO challenges (nonce, account_id, expires_at) VALUES (?, ?, ?)').run(nonce, accountId, now + CHALLENGE_TTL);
  return { nonce, expires_in: CHALLENGE_TTL };
}

// A body signed with a computer's own key: public_key (base64 SPKI Ed25519), payload (the JSON text it signed),
// signature (base64 over the payload bytes). The signature is checked before the payload is parsed.
export function signedBody(body: Record<string, unknown>): { key: KeyObject; p: Record<string, unknown> } {
  const { public_key, payload, signature } = body;
  if (typeof public_key !== 'string' || typeof payload !== 'string' || typeof signature !== 'string') {
    throw new HttpError(400, 'bad_request');
  }
  if (payload.length > 2048) throw new HttpError(400, 'bad_request');
  let key: KeyObject;
  try {
    key = parsePublicKey(public_key);
  } catch {
    throw new HttpError(400, 'bad_key');
  }
  let signed = false;
  try {
    signed = verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'));
  } catch {
    signed = false;
  }
  if (!signed) throw new HttpError(401, 'bad_signature');

  let p: Record<string, unknown>;
  try {
    p = JSON.parse(payload);
  } catch {
    throw new HttpError(400, 'bad_request');
  }
  return { key, p };
}

/**
 * The proof a computer's /api/connect/link-proof makes for the Mac app to pass on: { proof, publicKey, … }, the proof a
 * JWS signed by that key, addressed to this broker, naming the challenge. Read into the same { nonce, name, origin }.
 */
function linkProof(d: LinkDeps, body: Record<string, unknown>): { key: KeyObject; p: Record<string, unknown> } {
  let key: KeyObject;
  try {
    key = parsePublicKey(String(body.publicKey));
  } catch {
    throw new HttpError(400, 'bad_key');
  }
  const id = keyId(key);
  const c = verifyJwt(body.proof, key, TYP.linkProof);
  if (!c || c.iss !== computerName(id) || c.sub !== id || c.aud !== d.self || c.publicKey !== body.publicKey) throw new HttpError(401, 'bad_signature');
  const now = d.now();
  if (typeof c.iat !== 'number' || typeof c.exp !== 'number' || c.exp <= now || c.iat > now + 60 || c.exp - c.iat > 300) {
    throw new HttpError(401, 'stale_proof');
  }
  return { key, p: { nonce: c.challenge, name: c.name, origin: c.origin } };
}

// The link: the computer's proof of the challenge (linkProof), or, from a computer that links by itself after a device
// grant (api/connect/broker.ts), a signed payload of { nonce, name, origin }.
export async function linkComputer(d: LinkDeps, accountId: string, body: Record<string, unknown>) {
  const { key, p } = typeof body.proof === 'string' ? linkProof(d, body) : signedBody(body);
  const name = typeof p.name === 'string' ? p.name.trim() : '';
  const origin = typeof p.origin === 'string' ? p.origin : '';
  if (typeof p.nonce !== 'string' || !name || name.length > 64 || !ORIGIN.test(origin)) {
    throw new HttpError(400, 'bad_request');
  }
  const port = Number(ORIGIN.exec(origin)![1]);
  if (port < 1 || port > 65535) throw new HttpError(400, 'bad_request');

  // Spend the nonce in one statement: of two links that race, only one finds it.
  const now = d.now();
  const spent = d.db
    .prepare('DELETE FROM challenges WHERE nonce = ? AND account_id = ? AND expires_at > ?')
    .run(p.nonce, accountId, now);
  if (spent.changes !== 1) throw new HttpError(401, 'bad_challenge');

  const id = keyId(key);
  const hostname = hostOf(id, d.tunnelDomain);
  const saved = d.db.prepare('SELECT account_id, recovers, tunnel_id, dns_id FROM computers WHERE id = ?').get(id) as
    | { account_id: string; recovers: number; tunnel_id: string; dns_id: string }
    | undefined;
  if (saved && (saved.account_id !== accountId || saved.recovers)) throw new HttpError(409, 'already_linked');
  if (linking.has(id)) throw new HttpError(409, 'link_in_progress');
  if (!saved) {
    if (linkedCount(d.db, accountId) >= d.limitFor(accountId)) throw new HttpError(403, 'limit_reached');
    // Reserve the row before any Cloudflare call, so a racing link counts it against the limit.
    d.db.prepare(`INSERT INTO computers (id, account_id, name, origin, hostname, tunnel_id, dns_id, idle_since, created_at, public_key)
                  VALUES (?, ?, ?, ?, ?, '', '', NULL, ?, ?)`)
      .run(id, accountId, name, origin, hostname, now, publicKeyB64(key));
  } else if (!saved.tunnel_id) {
    d.db.prepare("UPDATE computers SET created_at = ? WHERE id = ? AND tunnel_id = ''").run(now, id);
  }
  linking.add(id);
  const row = { id, tunnel_id: saved?.tunnel_id ?? '', dns_id: saved?.dns_id ?? '' };
  try {
    // Only a fresh proof for this account and key can finish an unconfirmed registration.
    const pending = d.db.prepare('SELECT * FROM tunnel_cleanup WHERE id = ?').get(id) as Cleanup | undefined;
    if (pending) await finishCleanup(d, pending);
    if (!row.tunnel_id) {
      row.tunnel_id = await d.cf.createTunnel(`ct-${id}`);
      const claimed = d.db.prepare("UPDATE computers SET tunnel_id = ? WHERE id = ? AND account_id = ? AND tunnel_id = ''")
        .run(row.tunnel_id, id, accountId);
      if (!claimed.changes) throw new HttpError(409, 'tunnel_changed');
    }
    await d.cf.configureIngress(row.tunnel_id, hostname, origin);
    if (!row.dns_id) row.dns_id = await d.cf.createDns(hostname, row.tunnel_id);
    const updated = d.db.prepare('UPDATE computers SET dns_id = ?, origin = ? WHERE id = ? AND tunnel_id = ?')
      .run(row.dns_id, origin, id, row.tunnel_id);
    if (!updated.changes) throw new HttpError(409, 'tunnel_changed');
    const tunnelToken = await d.cf.tunnelToken(row.tunnel_id);
    if (!d.db.prepare('SELECT 1 FROM computers WHERE id = ? AND tunnel_id = ? AND dns_id = ?').get(id, row.tunnel_id, row.dns_id)) {
      throw new HttpError(409, 'tunnel_changed');
    }
    const brokerKey = publicKeyB64(d.signing.publicKey);
    return {
      // what the computer hands its own /api/connect/relay-config (the Mac app passes it on)
      computerId: id,
      owner: accountId,
      hostname,
      endpoint: `https://${hostname}`,
      tunnelToken,
      brokerKey,
      brokerKid: d.signing.kid,
      // the same, as computers from before account-token linking read it (api/connect/broker.ts linkThisComputer)
      computer_id: id,
      tunnel_token: tunnelToken,
      relay_kid: d.signing.kid,
      relay_public_key: brokerKey,
    };
  } catch (e) {
    // A retry of an existing registration must never tear down the original tunnel on a transient failure.
    if (e instanceof HttpError) {
      const orphan = { id, tunnel_id: saved?.tunnel_id ? '' : row.tunnel_id, dns_id: saved?.dns_id ? '' : row.dns_id };
      queueCleanup(d.db, orphan);
      await finishCleanup(d, orphan).catch(() => console.warn('link: cleanup pending'));
      throw e;
    }
    if (!saved) await removeComputer(d, row);
    console.error('link failed', id, (e as Error).message);
    throw new HttpError(502, 'cloudflare');
  } finally {
    linking.delete(id);
  }
}

export function listComputers(d: LinkDeps, accountId: string) {
  return d.db
    .prepare('SELECT id, name, hostname, tunnel_id, released_at, created_at FROM computers WHERE account_id = ? ORDER BY created_at')
    .all(accountId) as unknown as { id: string; name: string; hostname: string; tunnel_id: string; released_at: number | null; created_at: number }[];
}

export const PROOF_WINDOW = 300; // seconds a tunnel request's timestamp may be off

/**
 * A linked computer asks for its tunnel: when its server starts, then every few minutes. It signs { purpose: "tunnel",
 * computer_id, at } with its own key, so no account token is needed. Once its tunnel has connected the answer is
 * { unchanged: true } and Cloudflare is not called. When the reaper released it (the computer was down long enough),
 * a new tunnel is made, the computer's DNS record is pointed at it, and its token comes back: the hostname never changes.
 * A computer the broker does not have (unlinked from the account) is 404 unknown_computer.
 */
export async function renewTunnel(d: LinkDeps, computerId: string, body: Record<string, unknown>) {
  const { key, p } = signedBody(body);
  const now = d.now();
  if (keyId(key) !== computerId || p.purpose !== 'tunnel' || p.computer_id !== computerId) throw new HttpError(401, 'bad_signature');
  if (p.origin !== undefined) {
    const port = typeof p.origin === 'string' && ORIGIN.exec(p.origin);
    if (!port || Number(port[1]) < 1 || Number(port[1]) > 65535) throw new HttpError(400, 'bad_request');
  }
  if (typeof p.at !== 'number' || Math.abs(now - p.at) > PROOF_WINDOW) throw new HttpError(401, 'stale_proof');
  // each ask once: a copy sent again within the window (which could hand out a new tunnel's token) is refused. Kept in
  // activity_jti with the computer's other spent ids, under its own prefix.
  // shortcut: an ask without a jti (a server from before it sent one) is still taken; require it once those are gone
  if (p.jti !== undefined) {
    if (typeof p.jti !== 'string' || !p.jti || p.jti.length > 128) throw new HttpError(401, 'bad_signature');
    d.db.prepare('DELETE FROM activity_jti WHERE expires_at <= ?').run(now);
    const fresh = d.db.prepare('INSERT OR IGNORE INTO activity_jti (computer_id, jti, expires_at) VALUES (?, ?, ?)').run(computerId, `tunnel:${p.jti}`, p.at + PROOF_WINDOW + 1);
    if (fresh.changes !== 1) throw new HttpError(409, 'proof_replayed');
  }
  // The provider applies writes in completion order. Read the row and update routing in request order instead.
  const previous = renewals.get(computerId);
  let done!: () => void;
  const current = new Promise<void>(resolve => { done = resolve; });
  renewals.set(computerId, current);
  try {
    if (previous) await previous;
    return await applyRenewal(d, computerId, key, p.origin);
  } finally {
    done();
    if (renewals.get(computerId) === current) renewals.delete(computerId);
  }
}

async function applyRenewal(d: LinkDeps, computerId: string, key: KeyObject, origin: unknown) {
  const now = d.now();
  if (linking.has(computerId)) throw new HttpError(503, 'link_in_progress');
  const read = () => d.db.prepare('SELECT origin, hostname, dns_id, released_at, tunnel_id, token_pending FROM computers WHERE id = ?').get(computerId) as
    | { origin: string; hostname: string; dns_id: string; released_at: number | null; tunnel_id: string; token_pending: number }
    | undefined;
  let row = read();
  if (!row) throw new HttpError(404, 'unknown_computer');
  if (!row.dns_id) throw new HttpError(503, 'link_in_progress');
  d.db.prepare('UPDATE computers SET recovers = 1 WHERE id = ? AND recovers = 0').run(computerId);
  // a computer linked before keys were kept: its signed ask proves the key (its id is the key's id)
  d.db.prepare('UPDATE computers SET public_key = ? WHERE id = ? AND public_key IS NULL').run(publicKeyB64(key), computerId);
  if (row.released_at !== null) {
    let created: string | undefined;
    try {
      created = await d.cf.createTunnel(`ct-${computerId}-${now}`);
      const claimed = d.db
        .prepare('UPDATE computers SET tunnel_id = ?, released_at = NULL, idle_since = NULL, token_pending = 1 WHERE id = ? AND released_at IS NOT NULL')
        .run(created, computerId);
      if (claimed.changes === 1) {
        row.tunnel_id = created;
        row.token_pending = 1;
      } else {
        await d.cf.deleteTunnel(created);
        created = undefined;
        row = read(); // a competing renewal won
      }
    } catch {
      // Until the claim succeeds no future sweep can find this tunnel.
      if (created) await d.cf.deleteTunnel(created).catch(() => {});
      throw new HttpError(502, 'cloudflare');
    }
    if (!row) throw new HttpError(404, 'unknown_computer');
  }
  // Only use an origin included in the computer's signed request. Older apps omit it.
  if (typeof origin === 'string' && origin !== row.origin) {
    d.db.prepare('UPDATE computers SET origin = ?, token_pending = 1 WHERE id = ? AND tunnel_id = ?')
      .run(origin, computerId, row.tunnel_id);
    row.origin = origin;
    row.token_pending = 1;
  }
  if (!row.token_pending || !row.tunnel_id) return { unchanged: true };

  // Both writes are safe to repeat. If the relay quits mid-setup, the next signed request finishes them
  // before any connector can go healthy and stop retries. A lost reply alone needs only the token.
  const tunnel = row.tunnel_id;
  let token: string;
  try {
    if (row.token_pending === 1) {
      await d.cf.configureIngress(tunnel, row.hostname, row.origin);
      await d.cf.pointDns(row.dns_id, tunnel);
      d.db.prepare('UPDATE computers SET token_pending = 2 WHERE id = ? AND tunnel_id = ? AND origin = ? AND token_pending = 1').run(computerId, tunnel, row.origin);
    }
    token = await d.cf.tunnelToken(tunnel);
  } catch {
    throw new HttpError(502, 'cloudflare');
  }
  if (!d.db.prepare('SELECT 1 FROM computers WHERE id = ? AND tunnel_id = ? AND origin = ?').get(computerId, row.tunnel_id, row.origin)) {
    throw new HttpError(409, 'tunnel_changed');
  }
  return { tunnel_token: token };
}

/** The reaper's release: the tunnel goes, the computer and its DNS record stay (the record points nowhere until renew). */
export async function releaseTunnel(
  d: { db: DatabaseSync; cf: Cloudflare; now: () => number },
  row: { id: string; tunnel_id: string },
  exists = true, // false: Cloudflare already deleted it, so there is nothing to delete
) {
  if (exists) await d.cf.deleteTunnel(row.tunnel_id);
  d.db
    .prepare("UPDATE computers SET tunnel_id = '', token_pending = 0, released_at = ?, idle_since = NULL WHERE id = ? AND tunnel_id = ?")
    .run(d.now(), row.id, row.tunnel_id);
}

type Cleanup = { id: string; tunnel_id: string; dns_id: string };

function queueCleanup(db: DatabaseSync, row: Cleanup) {
  if (row.tunnel_id || row.dns_id) {
    db.prepare('INSERT INTO tunnel_cleanup (id, tunnel_id, dns_id) VALUES (?, ?, ?)').run(row.id, row.tunnel_id, row.dns_id);
  }
}

export async function finishCleanup(d: { db: DatabaseSync; cf: Cloudflare }, row: Cleanup) {
  if (row.dns_id) await d.cf.deleteDns(row.dns_id);
  if (row.tunnel_id) await d.cf.deleteTunnel(row.tunnel_id);
  d.db.prepare('DELETE FROM tunnel_cleanup WHERE id = ? AND tunnel_id = ? AND dns_id = ?').run(row.id, row.tunnel_id, row.dns_id);
}

// Retire the link and its grants together. Provider deletes are idempotent and can finish on the next sweep.
async function removeComputer(d: { db: DatabaseSync; cf: Cloudflare }, row: Cleanup) {
  d.db.exec('BEGIN IMMEDIATE');
  try {
    queueCleanup(d.db, row);
    dropGrantsOf(d.db, row.id);
    d.db.prepare('DELETE FROM computers WHERE id = ?').run(row.id);
    d.db.exec('COMMIT');
  } catch (error) {
    d.db.exec('ROLLBACK');
    throw error;
  }
  await finishCleanup(d, row).catch(() => console.warn('unlink: cleanup pending'));
}

export async function unlinkComputer(d: LinkDeps, accountId: string, computerId: string) {
  const row = d.db.prepare('SELECT id, tunnel_id, dns_id FROM computers WHERE id = ? AND account_id = ?').get(computerId, accountId) as
    | { id: string; tunnel_id: string; dns_id: string }
    | undefined;
  if (row && linking.has(computerId)) throw new HttpError(409, 'link_in_progress');
  if (row) await removeComputer(d, row);
}

/** The account id whose token may read connectStats: the hosted site mints it with the shared secret; no real account has a colon. */
export const STATS_ACCOUNT = ':stats';

/**
 * Counts for the owner's board on the hosted site (owner, 2026-11-12: "how many people connected"): computers linked,
 * the accounts they belong to, how many have a tunnel now, and links per day for 30 days (newest first). Counts only:
 * no names, hostnames or account ids. Times here are in seconds.
 */
export function connectStats(db: DatabaseSync, now: number) {
  const n = (sql: string, ...args: number[]) => Number((db.prepare(sql).get(...args) as { n: number }).n);
  const day = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
  const since = now - 30 * 86_400;
  const perDay = new Map<string, number>();
  for (const r of db.prepare('SELECT created_at FROM computers WHERE created_at >= ?').all(since) as { created_at: number }[])
    perDay.set(day(r.created_at), (perDay.get(day(r.created_at)) ?? 0) + 1);
  const linkedDaily = Array.from({ length: 30 }, (_, i) => day(now - i * 86_400)).map((d) => ({ day: d, linked: perDay.get(d) ?? 0 }));
  return {
    computers: n('SELECT COUNT(*) AS n FROM computers'),
    accounts: n('SELECT COUNT(DISTINCT account_id) AS n FROM computers'),
    up: n("SELECT COUNT(*) AS n FROM computers WHERE released_at IS NULL AND tunnel_id != ''"),
    linked30: n('SELECT COUNT(*) AS n FROM computers WHERE created_at >= ?', since),
    linkedDaily,
  };
}
