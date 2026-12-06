import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cachedStatus, createCloudflare } from './cloudflare.ts';
import { openDb } from './db.ts';
import { loadSigningKey } from './keys.ts';
import { freeLimit, loadLimitModule } from './limits.ts';
import { reap } from './reaper.ts';
import { startServer } from './server.ts';
import { apnsConfig, createApns } from './push.ts';

// Everything comes from the environment (see .env.example). Nothing is read from the repo.
const env = process.env;
const need = (k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};

const dataDir = env.RELAY_DATA_DIR ?? './data';
mkdirSync(dataDir, { recursive: true });

const accountSecret = Buffer.from(need('RELAY_ACCOUNT_SECRET'));
if (accountSecret.length < 32) throw new Error('RELAY_ACCOUNT_SECRET must be at least 32 bytes');

// AI apps through this broker (gateway.ts): on only when its secret is set.
const grantSecret = env.RELAY_GRANT_SECRET ? Buffer.from(env.RELAY_GRANT_SECRET) : null;
if (grantSecret && grantSecret.length < 32) throw new Error('RELAY_GRANT_SECRET must be at least 32 bytes');

const keyFile = env.RELAY_APNS_KEY_FILE;
const apns = apnsConfig(keyFile ? { ...env, RELAY_APNS_KEY: readFileSync(keyFile, 'utf8') } : env);

const now = () => Math.floor(Date.now() / 1000);
// tunnel status from memory for a minute, shared by the computers' lists and the reaper (cloudflare.ts cachedStatus)
const cf = cachedStatus(
  createCloudflare({
    accountId: need('CLOUDFLARE_ACCOUNT_ID'),
    zoneId: need('CLOUDFLARE_ZONE_ID'),
    token: need('CLOUDFLARE_API_TOKEN'),
  }),
  now,
);
const deps = {
  db: openDb(join(dataDir, 'relay.sqlite')),
  cf,
  now,
  limitFor: env.RELAY_LIMITS_MODULE
    ? await loadLimitModule(pathToFileURL(env.RELAY_LIMITS_MODULE).href)
    : freeLimit(Number(env.RELAY_FREE_LIMIT?.trim() || 3)),
  tunnelDomain: need('RELAY_TUNNEL_DOMAIN'),
  publicUrl: need('RELAY_PUBLIC_URL'),
  selfUrl: env.RELAY_SELF_URL?.replace(/\/$/, '') || undefined,
  accountSecret,
  signing: loadSigningKey(env.RELAY_SIGNING_KEY, join(dataDir, 'relay-signing-key.der')),
  // Push to phones (push.ts): on only when RELAY_APNS_KEY, RELAY_APNS_KEY_ID and RELAY_APNS_TEAM_ID are all set.
  ...(apns ? { apns: createApns(apns) } : {}),
  ...(grantSecret ? { gateway: { secret: grantSecret, openaiChallenge: env.RELAY_OPENAI_APPS_CHALLENGE, selfUrl: env.RELAY_SELF_URL?.replace(/\/$/, '') } } : {}),
};

const port = Number(env.PORT ?? 44610);
const server = await startServer(deps, port, env.RELAY_LISTEN_HOST ?? '127.0.0.1');
console.log(`relay listening on ${port} (key ${deps.signing.kid})`);

// The reaper. Dry run unless RELAY_REAP_DRY_RUN=0: the first real sweep is a human's decision.
const reapOpts = { dryRun: env.RELAY_REAP_DRY_RUN !== '0', afterSeconds: Number(env.RELAY_REAP_AFTER ?? 1800) };
setInterval(() => {
  reap(deps, reapOpts).catch((e) => console.error('reap failed', (e as Error).message));
}, 5 * 60 * 1000).unref();

const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
