import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { Server } from 'node:http';
import { cachedStatus, createCloudflare, STATUS_TTL, type Cloudflare } from '../src/cloudflare.ts';
import { openDb } from '../src/db.ts';
import { loadSigningKey, publicKeyB64 } from '../src/keys.ts';
import { freeLimit, loadLimitModule } from '../src/limits.ts';
import { renewTunnel } from '../src/link.ts';
import { reap } from '../src/reaper.ts';
import { startServer, type Deps } from '../src/server.ts';
import { checkAccountToken, mintAccountToken } from '../src/tickets.ts';
import { fakeCloudflare, type FakeCloudflare } from './fake-cloudflare.ts';

// Each test gets a fresh in-memory database, a fake Cloudflare, and a clock the test moves by hand.
const SECRET = randomBytes(32);
const ZONE = 'tunnels.test.example';
let clock = 1_800_000_000;
let fake: FakeCloudflare;
let server: Server;
let base: string;
let deps: Deps;

beforeEach(async () => {
  clock = 1_800_000_000;
  fake = await fakeCloudflare();
  const signingB64 = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  deps = {
    db: openDb(':memory:'),
    cf: createCloudflare({ accountId: 'acc', zoneId: 'zone', token: 'test-token', baseUrl: `${fake.url}/client/v4` }),
    now: () => clock,
    limitFor: freeLimit(3),
    tunnelDomain: ZONE,
    publicUrl: 'https://connect.test.example',
    accountSecret: SECRET,
    signing: loadSigningKey(signingB64, '/unused'),
  };
  server = await startServer(deps, 0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fake.close();
});

async function api(method: string, path: string, opts: { token?: string; body?: unknown; raw?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let payload: string | undefined;
  if (opts.raw !== undefined) payload = opts.raw;
  else if (opts.body !== undefined) payload = JSON.stringify(opts.body);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, { method, headers, body: payload });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON (healthz, 204)
  }
  return { status: res.status, json, text };
}

const acct = (id = 'acct-1') => mintAccountToken(SECRET, id, clock);

// A computer: its own Ed25519 key, which signs the link payload.
function computer() {
  const kp = generateKeyPairSync('ed25519');
  return {
    key: kp.privateKey as KeyObject,
    spki: publicKeyB64(kp.publicKey),
  };
}

function signedLink(c: ReturnType<typeof computer>, nonce: string, o: { name?: string; origin?: string } = {}) {
  const payload = JSON.stringify({ nonce, name: o.name ?? 'Studio Mac', origin: o.origin ?? 'http://127.0.0.1:43128' });
  return {
    public_key: c.spki,
    payload,
    signature: sign(null, Buffer.from(payload), c.key).toString('base64'),
  };
}

async function challenge(token = acct()) {
  const r = await api('POST', '/v1/computers', { token });
  assert.equal(r.status, 200);
  return r.json.nonce as string;
}

async function linkOne(token = acct(), name = 'Studio Mac') {
  const c = computer();
  const nonce = await challenge(token);
  const r = await api('POST', '/v1/computers/link', { token, body: signedLink(c, nonce, { name }) });
  assert.equal(r.status, 200, r.text);
  return { c, id: r.json.computer_id as string, hostname: r.json.hostname as string, out: r.json };
}

// --- device grant ---

async function startDevice() {
  const r = await api('POST', '/oauth/device');
  assert.equal(r.status, 200);
  return r.json as { device_code: string; user_code: string };
}
const poll = (deviceCode: string) =>
  api('POST', '/oauth/token', { body: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode } });

test('device grant: pending, then approved, then a token for the approving account', async () => {
  const d = await startDevice();
  assert.equal((await poll(d.device_code)).json.error, 'authorization_pending');
  const ap = await api('POST', '/oauth/device/approve', { token: acct('acct-7'), body: { user_code: d.user_code, approve: true } });
  assert.equal(ap.status, 204);
  const t = await poll(d.device_code);
  assert.equal(t.status, 200);
  assert.equal(checkAccountToken(SECRET, t.json.access_token, clock).account, 'acct-7');
  assert.equal((await poll(d.device_code)).json.error, 'invalid_grant', 'a grant pays out once');
});

test('device grant: a denied code yields access_denied, not a token', async () => {
  const d = await startDevice();
  await api('POST', '/oauth/device/approve', { token: acct(), body: { user_code: d.user_code, approve: false } });
  assert.equal((await poll(d.device_code)).json.error, 'access_denied');
});

test('device grant: an expired code yields expired_token and cannot be approved', async () => {
  const d = await startDevice();
  clock += 601;
  assert.equal((await poll(d.device_code)).json.error, 'expired_token');
  const ap = await api('POST', '/oauth/device/approve', { token: acct(), body: { user_code: d.user_code, approve: true } });
  assert.equal(ap.status, 404);
});

test('device grant: approve needs an account token, and an unknown code is 404', async () => {
  const d = await startDevice();
  assert.equal((await api('POST', '/oauth/device/approve', { body: { user_code: d.user_code, approve: true } })).status, 401);
  assert.equal((await api('POST', '/oauth/device/approve', { token: acct(), body: { user_code: 'ZZZZ-ZZZZ', approve: true } })).status, 404);
});

// --- linking ---

test('link: a signed challenge creates the tunnel and DNS record in Cloudflare, with the origin', async () => {
  const { id, hostname, out } = await linkOne();
  assert.equal(hostname, `${id}.${ZONE}`);
  assert.ok(out.tunnel_token.startsWith('connector-token-'));
  assert.equal(fake.tunnels.size, 1);
  const [tunnelId, tunnel] = [...fake.tunnels.entries()][0];
  assert.equal(tunnel.name, `ct-${id}`);
  assert.deepEqual(tunnel.ingress, [{ hostname, service: 'http://127.0.0.1:43128' }, { service: 'http_status:404' }]);
  const [rec] = [...fake.records.values()];
  assert.equal(rec.name, hostname);
  assert.equal(rec.content, `${tunnelId}.cfargotunnel.com`);
  // the relay's key is what the computer pins
  assert.equal(out.relay_public_key, (await api('GET', '/v1/keys')).json.keys[0].publicKey);
});

test('link: a bad signature is refused, and the challenge is still usable with a good one', async () => {
  const c = computer();
  const nonce = await challenge();
  const bad = signedLink(c, nonce);
  bad.signature = sign(null, Buffer.from('something else'), c.key).toString('base64');
  const r = await api('POST', '/v1/computers/link', { token: acct(), body: bad });
  assert.equal(r.status, 401);
  assert.equal(r.json.error, 'bad_signature');
  assert.equal(fake.tunnels.size, 0, 'nothing is created for a bad signature');
  const ok = await api('POST', '/v1/computers/link', { token: acct(), body: signedLink(c, nonce) });
  assert.equal(ok.status, 200);
});

test('link: a key that signed nothing is refused and a non-Ed25519 key is refused', async () => {
  const c = computer();
  const nonce = await challenge();
  const body = signedLink(c, nonce);
  const other = computer();
  const r = await api('POST', '/v1/computers/link', { token: acct(), body: { ...body, public_key: other.spki } });
  assert.equal(r.json.error, 'bad_signature');
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const r2 = await api('POST', '/v1/computers/link', { token: acct(), body: { ...body, public_key: rsa } });
  assert.equal(r2.json.error, 'bad_key');
});

test('link: a replayed challenge is refused', async () => {
  const c = computer();
  const nonce = await challenge();
  const body = signedLink(c, nonce);
  assert.equal((await api('POST', '/v1/computers/link', { token: acct(), body })).status, 200);
  const again = await api('POST', '/v1/computers/link', { token: acct(), body });
  assert.equal(again.status, 401);
  assert.equal(again.json.error, 'bad_challenge');
  assert.equal(fake.tunnels.size, 1, 'the replay creates nothing');
});

test('link: an expired challenge is refused', async () => {
  const c = computer();
  const nonce = await challenge();
  clock += 121;
  const r = await api('POST', '/v1/computers/link', { token: acct(), body: signedLink(c, nonce) });
  assert.equal(r.json.error, 'bad_challenge');
});

test('link: a challenge issued to one account cannot be spent by another', async () => {
  const c = computer();
  const nonce = await challenge(acct('acct-1'));
  const r = await api('POST', '/v1/computers/link', { token: acct('acct-2'), body: signedLink(c, nonce) });
  assert.equal(r.json.error, 'bad_challenge');
});

test('link: a local origin other than 127.0.0.1 with a port is refused', async () => {
  for (const origin of ['http://192.0.2.5:43128','https://127.0.0.1:43128', 'http://127.0.0.1', 'http://127.0.0.1:99999', 'http://example.com:80']) {
    const c = computer();
    const nonce = await challenge();
    const r = await api('POST', '/v1/computers/link', { token: acct(), body: signedLink(c, nonce, { origin }) });
    assert.equal(r.status, 400, origin);
  }
});

test('link: a body over 16 KB is refused', async () => {
  const r = await api('POST', '/v1/computers/link', { token: acct(), raw: 'x'.repeat(20_000) });
  assert.equal(r.status, 413);
});

test('limit: the 4th computer on a free account is refused at the challenge', async () => {
  for (let i = 0; i < 3; i++) await linkOne(acct(), `Mac ${i}`);
  const r = await api('POST', '/v1/computers', { token: acct() });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'limit_reached');
  assert.equal(fake.tunnels.size, 3);
});

test('limit: two links that race past the count are stopped at the second', async () => {
  for (let i = 0; i < 2; i++) await linkOne(acct(), `Mac ${i}`);
  const a = computer();
  const b = computer();
  const na = await challenge();
  const nb = await challenge(); // both allowed: 2 of 3 used
  const [ra, rb] = await Promise.all([
    api('POST', '/v1/computers/link', { token: acct(), body: signedLink(a, na) }),
    api('POST', '/v1/computers/link', { token: acct(), body: signedLink(b, nb) }),
  ]);
  assert.deepEqual([ra.status, rb.status].sort(), [200, 403]);
  assert.equal(fake.tunnels.size, 3);
});

test('limit: a limit given by a plug-in replaces the free number', async () => {
  deps.limitFor = () => 10;
  for (let i = 0; i < 4; i++) await linkOne(acct(), `Mac ${i}`);
  assert.equal(fake.tunnels.size, 4);
});

test('limit: a tier module loaded by RELAY_LIMITS_MODULE caps the 4th computer on the free tier', async () => {
  deps.limitFor = await loadLimitModule('data:text/javascript,export default () => 3');
  for (let i = 0; i < 3; i++) await linkOne(acct(), `Mac ${i}`);
  const r = await api('POST', '/v1/computers', { token: acct() });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'limit_reached');
  assert.equal(fake.tunnels.size, 3);
});

test('limit: a tier module that gives anything but a whole number 0 or more refuses every link (fail closed)', async () => {
  for (const body of ['() => "10"', '() => NaN', '() => -1', '() => 2.5', '() => { throw new Error("db") }']) {
    deps.limitFor = await loadLimitModule(`data:text/javascript,export default ${body}`);
    const r = await api('POST', '/v1/computers', { token: acct() });
    assert.equal(r.status, 403, body);
    assert.equal(r.json.error, 'limit_reached', body);
  }
  assert.equal(fake.tunnels.size, 0);
});

test('limit: a module without a default function is refused at boot', async () => {
  await assert.rejects(loadLimitModule('data:text/javascript,export const x = 1'), /default-export a function/);
});

test('limit: a free number that is not a whole number 0 or more is refused at boot', () => {
  assert.throws(() => freeLimit(NaN), /RELAY_FREE_LIMIT/);
  assert.throws(() => freeLimit(-1), /RELAY_FREE_LIMIT/);
  assert.equal(freeLimit(0)('acct-1'), 0);
});

// --- the old ticket route ---

test('ticket: the broker no longer signs tickets; phones connect through the computer instead (connect.test.ts)', async () => {
  const { id } = await linkOne();
  assert.equal((await api('POST', `/v1/computers/${id}/ticket`, { token: acct() })).status, 404);
});

// --- listing and unlinking ---

test('list shows the account its computers with tunnel status; another account sees none', async () => {
  const { id } = await linkOne();
  const mine = await api('GET', '/v1/computers', { token: acct() });
  assert.equal(mine.json.computers.length, 1);
  assert.equal(mine.json.computers[0].id, id);
  assert.equal(mine.json.computers[0].status, 'inactive');
  assert.equal((await api('GET', '/v1/computers', { token: acct('acct-2') })).json.computers.length, 0);
});

test('unlink removes the tunnel and DNS record from Cloudflare and is idempotent', async () => {
  const { id } = await linkOne();
  fake.setStatus([...fake.tunnels.keys()][0], 'healthy'); // a live connector: Cloudflare refuses a bare delete
  const r = await api('DELETE', `/v1/computers/${id}`, { token: acct() });
  assert.equal(r.status, 204);
  assert.equal(fake.tunnels.size, 0);
  assert.equal(fake.records.size, 0);
  assert.equal((await api('DELETE', `/v1/computers/${id}`, { token: acct() })).status, 204);
  assert.equal((await api('GET', '/v1/computers', { token: acct() })).json.computers.length, 0);
});

test('unlink by another account does nothing', async () => {
  const { id } = await linkOne();
  assert.equal((await api('DELETE', `/v1/computers/${id}`, { token: acct('acct-2') })).status, 204);
  assert.equal(fake.tunnels.size, 1);
  assert.equal((await api('GET', '/v1/computers', { token: acct() })).json.computers.length, 1);
});

test('a relinked computer after unlink gets a fresh allocation', async () => {
  const { c, id } = await linkOne();
  await api('DELETE', `/v1/computers/${id}`, { token: acct() });
  const nonce = await challenge();
  const r = await api('POST', '/v1/computers/link', { token: acct(), body: signedLink(c, nonce) });
  assert.equal(r.status, 200);
  assert.equal(fake.tunnels.size, 1);
});

test('a failed Cloudflare call rolls back, leaving nothing and 502', async () => {
  const realCreate = deps.cf.createDns;
  deps.cf = { ...deps.cf, createDns: async () => { throw new Error('boom'); } };
  const c = computer();
  const nonce = await challenge();
  const r = await api('POST', '/v1/computers/link', { token: acct(), body: signedLink(c, nonce) });
  assert.equal(r.status, 502);
  assert.equal(fake.tunnels.size, 0, 'the tunnel was deleted again');
  deps.cf = { ...deps.cf, createDns: realCreate };
  assert.equal((await api('GET', '/v1/computers', { token: acct() })).json.computers.length, 0);
});

// --- auth and routing ---

test('bad account tokens are 401 on every account route; unknown routes are 404', async () => {
  const forged = mintAccountToken(randomBytes(32), 'acct-1', clock);
  const expired = mintAccountToken(SECRET, 'acct-1', clock - 4000);
  for (const t of [forged, expired, 'nonsense']) {
    assert.equal((await api('GET', '/v1/computers', { token: t })).status, 401);
    assert.equal((await api('POST', '/v1/computers', { token: t })).status, 401);
  }
  assert.equal((await api('GET', '/v1/nothing')).status, 404);
  assert.equal((await api('GET', '/healthz')).text, 'ok');
});

// --- reaper and tunnel renew ---

// What the computer's server sends for its tunnel (api/connect/broker.ts renewTunnel).
function tunnelProof(c: ReturnType<typeof computer>, id: string, o: { at?: number; purpose?: string; jti?: string | null; origin?: string } = {}) {
  const payload = JSON.stringify({ purpose: o.purpose ?? 'tunnel', origin: o.origin, computer_id: id, at: o.at ?? clock, ...(o.jti === null ? {} : { jti: o.jti ?? randomBytes(16).toString('hex') }) });
  return { public_key: c.spki, payload, signature: sign(null, Buffer.from(payload), c.key).toString('base64') };
}
const renew = (c: ReturnType<typeof computer>, id: string, o: { at?: number; purpose?: string; jti?: string | null; origin?: string } = {}) =>
  api('POST', `/v1/computers/${id}/tunnel`, { body: tunnelProof(c, id, o) });

test('first link recovers a lost answer at the limit, only with the original computer and account', async () => {
  deps.limitFor = () => 1;
  const { c, id, out } = await linkOne();
  const nonce = async () => (await api('POST', '/v1/computers/link-challenges', { token: acct(), body: { resume: true } })).json.challenge;
  const again = await api('POST', '/v1/computers/link', { token: acct(), body: signedLink(c, await nonce()) });
  assert.equal(again.json.tunnelToken, out.tunnelToken);
  assert.equal(again.json.computerId, id);
  assert.equal(fake.tunnels.size, 1);
  assert.equal(fake.records.size, 1);
  assert.equal((await api('POST', '/v1/computers/link', { token: acct(), body: signedLink(computer(), await nonce()) })).status, 403);
  const other = acct('other');
  assert.equal((await api('POST', '/v1/computers/link', { token: other, body: signedLink(c, await challenge(other)) })).status, 409);
});

test('a sweep keeps an expired reservation while the computer resumes it', async () => {
  const { c, id } = await linkOne();
  fake.records.clear();
  fake.tunnels.clear();
  deps.db.prepare("UPDATE computers SET tunnel_id = '', dns_id = '', created_at = ? WHERE id = ?").run(clock - 3600, id);
  const create = deps.cf.createTunnel;
  deps.cf.createTunnel = async name => {
    await reap(deps, { afterSeconds: 1800, dryRun: false });
    return create(name);
  };
  const answer = await api('POST', '/v1/computers/link', { token: acct(), body: signedLink(c, await challenge()) });
  assert.equal(answer.status, 200);
  assert.equal((await renew(c, id)).status, 200);
  assert.equal(fake.tunnels.size, 1);
  assert.equal(fake.records.size, 1);
});

test('a lost reservation cannot return a token or orphan its newly allocated tunnel', async () => {
  const create = deps.cf.createTunnel;
  deps.cf.createTunnel = async name => {
    deps.db.exec("DELETE FROM computers WHERE tunnel_id = ''");
    return create(name);
  };
  const answer = await api('POST', '/v1/computers/link', { token: acct(), body: signedLink(computer(), await challenge()) });
  assert.equal(answer.status, 409);
  assert.equal(fake.tunnels.size, 0);
  assert.equal(fake.records.size, 0);
});

test('overlapping port changes reach the provider in order', async () => {
  const { c, id } = await linkOne();
  const d = { ...deps, self: deps.publicUrl };
  const first = 'http://127.0.0.1:41111', last = 'http://127.0.0.1:42222';
  const configure = deps.cf.configureIngress;
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  const ports: string[] = [];
  deps.cf.configureIngress = async (tunnel, host, origin) => {
    ports.push(origin);
    if (origin === first) await paused;
    return configure(tunnel, host, origin);
  };
  const a = renewTunnel(d, id, tunnelProof(c, id, { origin: first }));
  const b = renewTunnel(d, id, tunnelProof(c, id, { origin: last }));
  release();
  assert.deepEqual(ports, [first]);
  await Promise.all([a, b]);
  assert.deepEqual(ports, [first, last]);
  assert.ok(JSON.stringify([...fake.tunnels.values()][0]).includes(last));
});

test('unfinished link can resume after the tunnel was saved but before DNS', async () => {
  const { c, id } = await linkOne();
  fake.records.clear();
  deps.db.prepare("UPDATE computers SET dns_id = '' WHERE id = ?").run(id);
  const result = await api('POST', '/v1/computers/link', { token: acct(), body: signedLink(c, await challenge()) });
  assert.equal(result.status, 200);
  assert.equal(fake.tunnels.size, 1);
  assert.equal(fake.records.size, 1);
});

test('a partial unlink retires the computer immediately and a sweep finishes cleanup', async () => {
  const { c, id } = await linkOne();
  await renew(c, id);
  const real = deps.cf.deleteTunnel;
  deps.cf.deleteTunnel = async () => { throw new Error('offline'); };
  assert.equal((await api('DELETE', '/v1/computers/' + id, { token: acct() })).status, 204);
  assert.equal(fake.records.size, 0);
  assert.equal(fake.tunnels.size, 1);
  assert.equal((await renew(c, id)).status, 404);
  assert.deepEqual((await api('GET', '/v1/computers', { token: acct() })).json.computers, []);
  deps.cf.deleteTunnel = real;
  await reap(deps, { afterSeconds: 1800, dryRun: false });
  assert.equal(fake.tunnels.size, 0);
  assert.equal(deps.db.prepare('SELECT * FROM tunnel_cleanup').get(), undefined);
});

test('renew updates a changed port and retries interrupted routing', async () => {
  const { c, id } = await linkOne();
  const origin = 'http://127.0.0.1:43300';
  const real = deps.cf.configureIngress;
  deps.cf.configureIngress = async () => { throw new Error('offline'); };
  assert.equal((await renew(c, id, { origin })).status, 502);
  deps.cf.configureIngress = real;
  assert.equal((await renew(c, id, { origin })).status, 200);
  assert.ok(JSON.stringify([...fake.tunnels.values()][0]).includes(origin));
  assert.equal((await renew(c, id, { origin: 'http://127.0.0.1:99999' })).status, 400);
  assert.equal((await renew(c, id, { origin: 'https://example.test' })).status, 400);
});

test('renew: a standing tunnel is unchanged, with no Cloudflare call; the ask marks the computer as one that recovers', async () => {
  const { c, id } = await linkOne();
  const before = fake.tunnels.size;
  const r = await renew(c, id);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, { unchanged: true });
  assert.equal(fake.tunnels.size, before);
  assert.equal((deps.db.prepare('SELECT recovers FROM computers WHERE id = ?').get(id) as { recovers: number }).recovers, 1);
});

test('renew: another key, a stale or reused proof, a link payload, and an unknown computer are refused', async () => {
  const { c, id } = await linkOne();
  const other = computer();
  assert.equal((await api('POST', `/v1/computers/${id}/tunnel`, { body: tunnelProof(other, id) })).json.error, 'bad_signature');
  assert.equal((await renew(c, id, { at: clock - 301 })).json.error, 'stale_proof');
  assert.equal((await renew(c, id, { purpose: 'link' })).json.error, 'bad_signature');
  // the same signed ask twice: refused the second time
  const body = tunnelProof(c, id);
  assert.equal((await api('POST', `/v1/computers/${id}/tunnel`, { body })).status, 200);
  const again = await api('POST', `/v1/computers/${id}/tunnel`, { body });
  assert.equal(again.status, 409);
  assert.equal(again.json.error, 'proof_replayed');
  // a server from before the jti still gets its tunnel
  assert.deepEqual((await renew(c, id, { jti: null })).json, { unchanged: true });
  const nonce = await challenge();
  assert.equal((await api('POST', `/v1/computers/${id}/tunnel`, { body: signedLink(c, nonce) })).status, 401);
  await api('DELETE', `/v1/computers/${id}`, { token: acct() });
  const gone = await renew(c, id);
  assert.equal(gone.status, 404);
  assert.equal(gone.json.error, 'unknown_computer');
});

test('reaper: a computer down past the window loses only its tunnel, and gets a new one on the same hostname when back', async () => {
  const { c, id, hostname } = await linkOne(acct(), 'Sleepy Mac');
  const live = await linkOne(acct(), 'Live Mac');
  await renew(c, id);
  await renew(live.c, live.id);
  const [oldTunnel, liveTunnel] = [...fake.tunnels.keys()];
  fake.setStatus(liveTunnel, 'healthy');

  let out = await reap(deps, { afterSeconds: 1800, dryRun: false });
  assert.ok(out.every((o) => o.action === 'kept'), 'first sight starts the clock');
  clock += 1800;
  out = await reap(deps, { afterSeconds: 1800, dryRun: true });
  assert.equal(out.find((o) => o.id === id)!.action, 'would-release');
  assert.equal(fake.tunnels.size, 2, 'dry run deletes nothing');
  out = await reap(deps, { afterSeconds: 1800, dryRun: false });
  assert.equal(out.find((o) => o.id === id)!.action, 'released');
  assert.equal(out.find((o) => o.id === live.id)!.action, 'kept');
  assert.equal(fake.tunnels.has(oldTunnel), false);
  assert.equal(fake.records.size, 2, 'the DNS record stays');

  // still on the account, shown as down; later sweeps leave it alone
  const list = (await api('GET', '/v1/computers', { token: acct() })).json.computers;
  assert.deepEqual(list.map((x: { id: string; status: string }) => [x.id, x.status]), [[id, 'down'], [live.id, 'healthy']]);
  assert.equal((await reap(deps, { afterSeconds: 1800, dryRun: false })).find((o) => o.id === id)!.action, 'kept');

  // back: a new tunnel, routed to the same origin, and the same DNS record now points at it
  const r = await renew(c, id);
  assert.equal(r.status, 200, r.text);
  const newTunnel = [...fake.tunnels.keys()].find((t) => t !== liveTunnel)!;
  assert.equal(r.json.tunnel_token, `connector-token-${newTunnel}`);
  assert.deepEqual(fake.tunnels.get(newTunnel)!.ingress, [{ hostname, service: 'http://127.0.0.1:43128' }, { service: 'http_status:404' }]);
  assert.ok([...fake.records.values()].some((rec) => rec.name === hostname && rec.content === `${newTunnel}.cfargotunnel.com`));
  assert.deepEqual((await renew(c, id)).json, r.json, 'can recover a lost response');
  fake.setStatus(newTunnel, 'healthy');
  await reap(deps, { afterSeconds: 1800, dryRun: false });
  assert.deepEqual((await renew(c, id)).json, { unchanged: true });
  fake.setStatus(newTunnel, 'inactive');
  assert.equal((await api('GET', '/v1/computers', { token: acct() })).json.computers[0].status, 'inactive');
});

test('renew: retries interrupted routing before giving out the token, even after a healthy sweep', async () => {
  const { c, id, hostname } = await linkOne();
  await renew(c, id);
  const sweep = () => reap(deps, { afterSeconds: 1800, dryRun: false });
  await sweep();
  clock += 1800;
  await sweep();
  const point = deps.cf.pointDns;
  let writes = 0;
  deps.cf.pointDns = async (record, tunnel) => {
    if (++writes === 1) throw new Error('interrupted');
    await point(record, tunnel);
  };
  assert.equal((await renew(c, id)).status, 502);
  const [tunnel] = fake.tunnels.keys();
  assert.ok(tunnel);
  fake.setStatus(tunnel, 'healthy');
  await sweep();
  const retry = await renew(c, id);
  assert.equal(retry.json.tunnel_token, 'connector-token-' + tunnel);
  assert.ok(fake.tunnels.get(tunnel)?.ingress);
  assert.ok([...fake.records.values()].some(r => r.name === hostname && r.content === tunnel + '.cfargotunnel.com'));
  assert.deepEqual((await renew(c, id)).json, retry.json);
  assert.equal(writes, 2);
  await sweep();
  assert.deepEqual((await renew(c, id)).json, { unchanged: true });
});

test('renew: quitting before the reply arrives does not strand the next launch on a deleted tunnel', async () => {
  const { c, id } = await linkOne();
  await renew(c, id);
  const sweep = () => reap(deps, { afterSeconds: 1800, dryRun: false });
  await sweep();
  clock += 1800;
  assert.equal((await sweep())[0].action, 'released');

  const getToken = deps.cf.tunnelToken;
  const controller = new AbortController();
  deps.cf.tunnelToken = async (tunnel) => {
    const token = await getToken(tunnel);
    controller.abort();
    return token;
  };
  const body = tunnelProof(c, id);
  await assert.rejects(fetch(base + '/v1/computers/' + id + '/tunnel', {
    method: 'POST', signal: controller.signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), { name: 'AbortError' });
  deps.cf.tunnelToken = getToken;
  assert.equal((await api('POST', '/v1/computers/' + id + '/tunnel', { body })).status, 409);
  const [tunnel] = fake.tunnels.keys();
  for (let i = 0; i < 3; i++) {
    clock += 3;
    assert.equal((await renew(c, id)).json.tunnel_token, 'connector-token-' + tunnel);
  }
  assert.equal(fake.tunnels.size, 1);
  fake.setStatus(tunnel, 'degraded');
  await sweep();
  assert.deepEqual((await renew(c, id)).json, { unchanged: true });
});

test('reaper: a tunnel Cloudflare no longer has is released at once; unlink of a released computer still clears DNS', async () => {
  const { c, id } = await linkOne();
  await renew(c, id);
  fake.tunnels.clear();
  const out = await reap(deps, { afterSeconds: 1800, dryRun: false });
  assert.equal(out.find((o) => o.id === id)!.action, 'released');
  assert.equal(fake.records.size, 1);
  assert.equal((await api('DELETE', `/v1/computers/${id}`, { token: acct() })).status, 204);
  assert.equal(fake.records.size, 0);
});

test('reaper: a computer on an older app (never asked for its tunnel) is never touched', async () => {
  const { id } = await linkOne();
  fake.tunnels.clear();
  clock += 100_000;
  const out = await reap(deps, { afterSeconds: 1800, dryRun: false });
  assert.equal(out.find((o) => o.id === id)!.action, 'kept');
  assert.equal((await api('GET', '/v1/computers', { token: acct() })).json.computers.length, 1);
});

test('reaper: a link cut short before its tunnel was saved is removed after the window, not before', async () => {
  // a row reserved by a link that died with no tunnel yet (tunnel_id '')
  deps.db.prepare(`INSERT INTO computers (id, account_id, name, origin, hostname, tunnel_id, dns_id, idle_since, created_at)
                   VALUES ('stranded', 'acct-1', 'Stuck', 'http://127.0.0.1:43128', 'stranded.${ZONE}', '', '', NULL, ?)`).run(clock);
  const young = await reap(deps, { afterSeconds: 1800, dryRun: false });
  assert.equal(young.find((o) => o.id === 'stranded')!.action, 'kept');
  clock += 1800;
  const dry = await reap(deps, { afterSeconds: 1800, dryRun: true });
  assert.equal(dry.find((o) => o.id === 'stranded')!.action, 'would-remove');
  const out = await reap(deps, { afterSeconds: 1800, dryRun: false });
  assert.equal(out.find((o) => o.id === 'stranded')!.action, 'removed');
  assert.equal((await api('GET', '/v1/computers', { token: acct() })).json.computers.length, 0);
});

test('reaper: a tunnel that comes back healthy resets its clock', async () => {
  const { c, id } = await linkOne();
  await renew(c, id);
  const tid = [...fake.tunnels.keys()][0];
  await reap(deps, { afterSeconds: 1800, dryRun: false });
  clock += 1000;
  fake.setStatus(tid, 'healthy');
  await reap(deps, { afterSeconds: 1800, dryRun: false });
  fake.setStatus(tid, 'inactive');
  clock += 1000; // 2000 s since first sight, but the healthy sweep reset the clock, so this sweep starts it again
  const out = await reap(deps, { afterSeconds: 1800, dryRun: false });
  assert.equal(out.find((o) => o.id === id)!.action, 'kept');
});

test('reaper: a degraded tunnel (still serving, a connection lost) is alive, however long', async () => {
  const { c, id } = await linkOne();
  await renew(c, id);
  fake.setStatus([...fake.tunnels.keys()][0], 'degraded');
  await reap(deps, { afterSeconds: 1800, dryRun: false });
  clock += 100_000;
  const out = await reap(deps, { afterSeconds: 1800, dryRun: false });
  assert.equal(out.find((o) => o.id === id)!.action, 'kept');
});

test('db: a file from before the release columns gets them, and its computers start as ones that do not recover', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const file = `${mkdtempSync(`${process.env.CT_SCRATCH_DIR ?? tmpdir()}/relay-old-`)}/relay.sqlite`;
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE computers (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL, origin TEXT NOT NULL,
            hostname TEXT NOT NULL UNIQUE, tunnel_id TEXT NOT NULL, dns_id TEXT NOT NULL, idle_since INTEGER, created_at INTEGER NOT NULL);
            INSERT INTO computers VALUES ('x', 'a', 'Old', 'http://127.0.0.1:1', 'x.h', 't', 'd', NULL, 1);`);
  old.close();
  const db = openDb(file);
  assert.deepEqual({ ...(db.prepare('SELECT released_at, recovers, token_pending FROM computers').get() as object) }, { released_at: null, recovers: 0, token_pending: 0 });
  db.close();
  openDb(file).close(); // a second open adds nothing twice
});

test('cloudflare: a deleted tunnel (Cloudflare still answers it, with deleted_at) counts as gone', async () => {
  const answer = (result: unknown) => async () => Response.json({ success: true, errors: [], result });
  const cf = (result: unknown) =>
    createCloudflare({ accountId: 'a', zoneId: 'z', token: 't', fetch: answer(result) as unknown as typeof fetch });
  assert.equal(await cf({ id: 'x', status: 'down', deleted_at: '2026-11-12T15:25:17Z' }).tunnelStatus('x'), null);
  assert.equal(await cf({ id: 'x', status: 'down', deleted_at: null }).tunnelStatus('x'), 'down');
});

// --- stats for the owner's board ---

test('stats: counts only, and only for the :stats token', async () => {
  await linkOne(acct('acct-1'), 'One');
  await linkOne(acct('acct-1'), 'Two');
  await linkOne(acct('acct-2'), 'Three');
  assert.equal((await api('GET', '/v1/stats', { token: acct('acct-1') })).status, 403);
  assert.equal((await api('GET', '/v1/stats')).status, 401);
  const r = await api('GET', '/v1/stats', { token: acct(':stats') });
  assert.equal(r.status, 200);
  assert.deepEqual({ ...r.json, linkedDaily: undefined }, { computers: 3, accounts: 2, up: 3, linked30: 3, linkedDaily: undefined });
  assert.equal(r.json.linkedDaily.length, 30);
  assert.equal(r.json.linkedDaily[0].linked, 3);
  assert.ok(!r.text.includes('One') && !r.text.includes('acct-1'));
});

test('tunnel status: asked of Cloudflare once a minute per tunnel, however often lists and sweeps ask; failures kept as long', async () => {
  let t = 1000;
  const asked: string[] = [];
  const base = { tunnelStatus: async (id: string) => { asked.push(id); if (id === 'bad') throw new Error('429'); return 'healthy'; } } as unknown as Cloudflare;
  const cf = cachedStatus(base, () => t);
  for (let i = 0; i < 5; i++) assert.equal(await cf.tunnelStatus('a'), 'healthy');
  await assert.rejects(cf.tunnelStatus('bad'));
  await assert.rejects(cf.tunnelStatus('bad'));
  assert.deepEqual(asked, ['a', 'bad']);
  t += STATUS_TTL;
  await cf.tunnelStatus('a');
  assert.deepEqual(asked, ['a', 'bad', 'a']);
});

test('stats token is rejected on non-stats endpoints', async () => {
  const statsToken = acct(':stats');
  assert.equal((await api('GET', '/v1/computers', { token: statsToken })).status, 403);
  assert.equal((await api('POST', '/v1/computers', { token: statsToken })).status, 403);
  const d = await startDevice();
  assert.equal((await api('POST', '/oauth/device/approve', { token: statsToken, body: { user_code: d.user_code, approve: true } })).status, 403);
});

test('reap does not delete an unfinished row that gained a tunnel concurrently', async () => {
  deps.db
    .prepare(`INSERT INTO computers (id, account_id, name, origin, hostname, tunnel_id, dns_id, idle_since, created_at, recovers)
              VALUES ('c1', 'acct-1', 'Mac1', 'http://127.0.0.1:43128', 'c1.tunnels.test.example', 't1', 'd1', NULL, ?, 1)`)
    .run(clock - 10_000);
  deps.db
    .prepare(`INSERT INTO computers (id, account_id, name, origin, hostname, tunnel_id, dns_id, idle_since, created_at)
              VALUES ('c2', 'acct-1', 'Mac2', 'http://127.0.0.1:43128', 'c2.tunnels.test.example', '', '', NULL, ?)`)
    .run(clock - 10_000);
  const cf = {
    ...deps.cf,
    tunnelStatus: async () => {
      // Simulate linkComputer finishing c2 while reap is awaiting c1's tunnelStatus
      deps.db.prepare("UPDATE computers SET tunnel_id = 't2', dns_id = 'd2' WHERE id = 'c2'").run();
      return 'healthy';
    },
  } as unknown as Cloudflare;
  const out = await reap({ db: deps.db, cf, now: deps.now }, { afterSeconds: 1800, dryRun: false });
  assert.equal(out.find((o) => o.id === 'c2')?.action, 'kept');
  const row = deps.db.prepare("SELECT tunnel_id FROM computers WHERE id = 'c2'").get() as { tunnel_id: string } | undefined;
  assert.equal(row?.tunnel_id, 't2');
});

test('reap paginates across multiple batches with mid-sweep deletions without skipping or double-processing rows', async () => {
  const ins = deps.db.prepare(
    `INSERT INTO computers (id, account_id, name, origin, hostname, tunnel_id, dns_id, idle_since, created_at, recovers)
     VALUES (?, 'acct-1', ?, 'http://127.0.0.1:43128', ?, ?, ?, NULL, ?, 1)`,
  );
  // Insert 235 rows (> default REAP_BATCH_SIZE of 200): even rows are stale unfinished links (deleted mid-sweep),
  // odd rows have healthy tunnels (kept).
  const total = 235;
  for (let i = 0; i < total; i++) {
    const id = `cmp-${String(i).padStart(4, '0')}`;
    const unfinished = i % 2 === 0;
    ins.run(
      id,
      `Mac ${i}`,
      `${id}.${ZONE}`,
      unfinished ? '' : `tun-${i}`,
      unfinished ? '' : `dns-${i}`,
      clock - 10_000,
    );
  }
  const checked: string[] = [];
  const cf = {
    ...deps.cf,
    tunnelStatus: async (tunnelId: string) => {
      checked.push(tunnelId);
      return 'healthy';
    },
  } as unknown as Cloudflare;

  // First verify small custom batchSize with dryRun
  const dry = await reap({ db: deps.db, cf, now: deps.now }, { afterSeconds: 1800, dryRun: true, batchSize: 17 });
  assert.equal(dry.length, total);
  assert.equal(new Set(dry.map((r) => r.id)).size, total);
  assert.equal(dry.filter((r) => r.action === 'would-remove').length, Math.ceil(total / 2));
  assert.equal(dry.filter((r) => r.action === 'kept').length, Math.floor(total / 2));

  // Then run real sweep using default REAP_BATCH_SIZE (200) so it spans 2 batches while deleting half the rows mid-sweep
  checked.length = 0;
  const real = await reap({ db: deps.db, cf, now: deps.now }, { afterSeconds: 1800, dryRun: false });
  assert.equal(real.length, total);
  assert.equal(new Set(real.map((r) => r.id)).size, total);
  assert.equal(real.filter((r) => r.action === 'removed').length, Math.ceil(total / 2));
  assert.equal(real.filter((r) => r.action === 'kept').length, Math.floor(total / 2));
  assert.equal(checked.length, Math.floor(total / 2));
  const remaining = deps.db.prepare('SELECT COUNT(*) AS n FROM computers').get() as { n: number };
  assert.equal(remaining.n, Math.floor(total / 2));
});

