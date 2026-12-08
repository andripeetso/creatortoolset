import type { ServerKind } from "../../contracts/work";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { env } from "./env";

// Phone connection contract types (api/connect/contract.md has the rules and the words). The store is below them.

/** What a client session may do: `read` = GET/HEAD, `write` = every other method, `access` = links, sessions, connect. */
export type Scope = "read" | "write" | "access";
export const SCOPES: readonly Scope[] = ["read", "write", "access"];
export const READ_ONLY: readonly Scope[] = ["read"];
export const STANDARD: readonly Scope[] = ["read", "write", "access"];

export type DeviceType = "desktop" | "mobile" | "tablet" | "bot" | "unknown";
/**
 * How a session's token travels. `browser-cookie`: a sign-in (password, Google, Apple, GitHub, a one-time link, the
 * iPhone app's own) keeps it in the sign-in cookie and it is the account itself; it is read from the cookie alone. The
 * two others belong to a device paired by a link or through the account, sent in `Authorization`, never in a cookie.
 */
export type SessionMethod = "browser-cookie" | "bearer-access-token" | "dpop-access-token";

/** GET /.well-known/creator-toolset/server */
export interface ServerDescriptor {
  serverId: string;
  label: string;
  platform: "mac" | "linux" | "hosted";
  /** What the server is (lib/env.ts serverKind); newer than `platform`, which keeps its values for older apps. */
  kind: ServerKind;
  version: string;
  protocol: 1;
  /** `account`: takes an account ticket at /oauth/token (a hosted server that names an account sign-in service). */
  capabilities: { pairing: boolean; dpop: boolean; connect: boolean; account: boolean };
  /** Canonical public origin (from PUBLIC_ORIGIN) when configured, so phones can share desktop-matching links. */
  publicUrl?: string;
}

export interface PairingLinkUrl {
  kind: "public" | "lan" | "tailnet";
  url: string; // https://host/#token=XXXXXXXXXXXX
}

/** A pending pairing link as listed: never the credential. */
export interface PairingLink {
  id: string;
  subject: string;
  label?: string;
  scopes: Scope[];
  createdAt: string;
  expiresAt: string;
}

/** POST /api/auth/pairing-links: the only place the credential appears. */
export interface CreatedPairingLink extends PairingLink {
  credential: string;
  urls: PairingLinkUrl[];
}

export interface CreatePairingLinkInput {
  label?: string;
  scopes?: Scope[];
  /** the kind of device this link is for, said by the screen that makes it (default "unknown") */
  deviceType?: DeviceType;
}

export interface ClientMetadata {
  label?: string;
  deviceType: DeviceType;
  os?: string;
  model?: string;
  appVersion?: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface ClientSession {
  sessionId: string;
  subject: string;
  label?: string;
  scopes: Scope[];
  method: SessionMethod;
  client: ClientMetadata;
  issuedAt: string;
  expiresAt: string;
  lastConnectedAt: string | null;
  connected: boolean;
  current: boolean;
}

/** GET /api/auth/access */
export interface AccessSnapshot {
  pairingLinks: PairingLink[];
  clientSessions: ClientSession[];
}

/** GET /api/auth/access/events: each SSE event's data. */
export type AccessEvent = { version: 1; revision: number } & (
  | { type: "snapshot"; payload: AccessSnapshot }
  | { type: "pairingLinkUpserted"; payload: PairingLink }
  | { type: "pairingLinkRemoved"; payload: { id: string } }
  | { type: "clientUpserted"; payload: ClientSession }
  | { type: "clientRemoved"; payload: { sessionId: string } }
);

export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
export const BOOTSTRAP_TOKEN_TYPE = "urn:creatortoolset:params:oauth:token-type:server-bootstrap";
/** A ticket from the account sign-in service for a phone signed in to its account (contract.md, account tickets). */
export const ACCOUNT_TICKET_TOKEN_TYPE = "urn:creatortoolset:params:oauth:token-type:account-ticket";
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

/** POST /oauth/token answer. */
export interface AccessTokenResult {
  access_token: string;
  issued_token_type: typeof ACCESS_TOKEN_TYPE;
  token_type: "Bearer" | "DPoP";
  expires_in: number;
  scope: string;
}

export type TokenError = "unsupported_grant_type" | "invalid_request" | "invalid_dpop_proof" | "invalid_grant" | "invalid_scope";

/** 401 codes on /api/* for a token that doesn't work; BUSY is 503 (the device's key spent its share of proofs). */
export type SessionErrorCode = "INVALID_TOKEN" | "SESSION_EXPIRED" | "SESSION_REVOKED" | "INVALID_DPOP" | "BUSY";

/** GET /api/auth/session */
export interface SessionState {
  authenticated: boolean;
  scopes: Scope[];
  method: SessionMethod | null;
  expiresAt: string | null;
  user: { username: string; name: string; role: string } | null;
}

/** GET /api/server/endpoints */
export interface ServerEndpoint {
  kind: "lan" | "tailnet";
  httpBaseUrl: string;
}

/** POST /api/connect/health, /api/connect/mint: the connect service's signed request. */
export interface ConnectRequest {
  proof: string;
}

export interface HealthProofPayload {
  iss: string;
  aud: string; // ct-computer:<serverId>
  sub: string; // the linked owner account id
  jti: string;
  iat: number;
  exp: number;
  nonce: string;
  scope: ["status"];
}

export interface MintProofPayload {
  iss: string;
  aud: string;
  sub: string;
  jti: string;
  iat: number;
  exp: number;
  nonce: string;
  clientProofKeyThumbprint: string;
  cnf: { jkt: string };
  deviceId?: string;
  scope: ["connect"];
}

export interface HealthAnswer {
  serverId: string;
  status: "online";
  checkedAt: string;
  descriptor: ServerDescriptor;
  proof: string;
}

export interface MintAnswer {
  credential: string;
  expiresAt: string;
  proof: string;
}

/** POST /api/connect/link-proof */
export interface LinkProofInput {
  challenge: string;
  relayUrl: string;
}
export interface LinkProofAnswer {
  proof: string;
  computerId: string;
  publicKey: string; // base64 SPKI DER
  origin: string;
  name: string;
}

/** POST /api/connect/relay-config */
export interface RelayConfigInput {
  brokerUrl: string;
  owner: string;
  computerId: string;
  hostname: string;
  tunnelToken: string;
  brokerKey: string; // base64 SPKI DER, Ed25519
  brokerKid?: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// The store: one-time grants (pairing links and connect credentials) and the client sessions they turn into. Kept in
// DATA_DIR/clients.db (SQLite WAL, mode 0600) with only the SHA-256 of each credential and token, so the file opens
// nothing. Any existing legacy DATA_DIR/clients.json is imported once atomically and moved aside to clients.json.bak.

export const PAIRING_TTL_MS = 5 * 60_000;
export const CONNECT_TTL_MS = 2 * 60_000;
export const BEARER_TTL_MS = 30 * 24 * 3600_000; // fixed: never extended
export const DPOP_TTL_MS = 3600_000;
export const COOKIE_TTL_MS = 180 * 24 * 3600_000; // a sign-in's cookie, about 6 months: fixed, never extended
const TOUCH_EVERY_MS = 60_000;

/** The pairing alphabet: no 0/O, 1/I/L, so a code read aloud or typed can't be mistaken. */
export const CREDENTIAL_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // gitleaks:allow (an alphabet, not a secret)
const CREDENTIAL_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/;
export const TOKEN_RE = /^cts_[A-Za-z0-9_-]{43}$/;

interface GrantRow {
  id: string;
  hash: string;
  kind: "pairing" | "connect";
  subject: string;
  label?: string;
  scopes: Scope[];
  jkt?: string; // a connect grant is redeemed only with a proof by this key
  deviceType?: DeviceType; // fixed by the link's maker; the session gets this, never the redeeming device's claim
  createdAt: number;
  expiresAt: number;
}

export interface SessionRow {
  id: string;
  hash: string;
  subject: string;
  scopes: Scope[];
  method: SessionMethod;
  jkt?: string;
  client: ClientMetadata;
  issuedAt: number;
  expiresAt: number;
  lastConnectedAt: number | null;
  revokedAt: number | null;
  /** the server's own call as this account (auth.ts ownLogin): never listed */
  own?: true;
}

interface LegacyStore {
  grants?: GrantRow[];
  sessions?: SessionRow[];
}

interface DbGrantRow {
  id: string;
  hash: string;
  kind: string;
  subject: string;
  label: string | null;
  scopes: string;
  jkt: string | null;
  device_type: string | null;
  created_at: number;
  expires_at: number;
}

interface DbSessionRow {
  id: string;
  hash: string;
  subject: string;
  scopes: string;
  method: string;
  jkt: string | null;
  client_json: string;
  issued_at: number;
  expires_at: number;
  last_connected_at: number | null;
  revoked_at: number | null;
  own: number;
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS grants (
    id          TEXT PRIMARY KEY,
    hash        TEXT NOT NULL UNIQUE,
    kind        TEXT NOT NULL,
    subject     TEXT NOT NULL,
    label       TEXT,
    scopes      TEXT NOT NULL,
    jkt         TEXT,
    device_type TEXT,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_grants_expires ON grants(expires_at);
  CREATE INDEX IF NOT EXISTS idx_grants_subject ON grants(subject);

  CREATE TABLE IF NOT EXISTS sessions (
    id                TEXT PRIMARY KEY,
    hash              TEXT NOT NULL UNIQUE,
    subject           TEXT NOT NULL,
    scopes            TEXT NOT NULL,
    method            TEXT NOT NULL,
    jkt               TEXT,
    client_json       TEXT NOT NULL,
    issued_at         INTEGER NOT NULL,
    expires_at        INTEGER NOT NULL,
    last_connected_at INTEGER,
    revoked_at        INTEGER,
    own               INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_subject ON sessions(subject);
  CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

  CREATE TABLE IF NOT EXISTS clients_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const iso = (ms: number) => new Date(ms).toISOString();
const dbFile = () => path.join(env.dataDir, "clients.db");

let cachedDb: DatabaseSync | null = null;
let cachedPath: string | null = null;
const migratedPaths = new Set<string>();
const touched = new Map<string, number>(); // session id -> lastConnectedAt not written yet (flushTouches)

function rowToGrant(r: DbGrantRow): GrantRow {
  let scopes: Scope[] = [];
  try {
    scopes = JSON.parse(r.scopes) as Scope[];
  } catch {
    scopes = [];
  }
  return {
    id: r.id,
    hash: r.hash,
    kind: r.kind === "connect" ? "connect" : "pairing",
    subject: r.subject,
    ...(r.label ? { label: r.label } : {}),
    scopes,
    ...(r.jkt ? { jkt: r.jkt } : {}),
    ...(r.device_type ? { deviceType: r.device_type as DeviceType } : {}),
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  };
}

function rowToSession(r: DbSessionRow): SessionRow {
  let scopes: Scope[] = [];
  let client: ClientMetadata = { deviceType: "unknown" };
  try {
    scopes = JSON.parse(r.scopes) as Scope[];
  } catch {
    scopes = [];
  }
  try {
    client = JSON.parse(r.client_json) as ClientMetadata;
  } catch {
    client = { deviceType: "unknown" };
  }
  const pending = touched.get(r.id);
  const lastConnectedAt =
    pending !== undefined && (r.last_connected_at ?? 0) < pending ? pending : r.last_connected_at;
  return {
    id: r.id,
    hash: r.hash,
    subject: r.subject,
    scopes,
    method: r.method as SessionMethod,
    ...(r.jkt ? { jkt: r.jkt } : {}),
    client,
    issuedAt: r.issued_at,
    expiresAt: r.expires_at,
    lastConnectedAt,
    revokedAt: r.revoked_at,
    ...(r.own ? { own: true as const } : {}),
  };
}

function isValidGrantRow(g: Partial<GrantRow> | null | undefined): g is GrantRow {
  return (
    !!g &&
    typeof g.id === "string" &&
    typeof g.hash === "string" &&
    typeof g.kind === "string" &&
    typeof g.subject === "string" &&
    typeof g.createdAt === "number" &&
    Number.isFinite(g.createdAt) &&
    typeof g.expiresAt === "number" &&
    Number.isFinite(g.expiresAt)
  );
}

function isValidSessionRow(r: Partial<SessionRow> | null | undefined): r is SessionRow {
  return (
    !!r &&
    typeof r.id === "string" &&
    typeof r.hash === "string" &&
    typeof r.subject === "string" &&
    typeof r.method === "string" &&
    typeof r.issuedAt === "number" &&
    Number.isFinite(r.issuedAt) &&
    typeof r.expiresAt === "number" &&
    Number.isFinite(r.expiresAt)
  );
}

function insertGrantRow(db: DatabaseSync, g: GrantRow, orIgnore = false): void {
  if (!isValidGrantRow(g)) return;
  const verb = orIgnore ? "INSERT OR IGNORE" : "INSERT";
  const scopes = Array.isArray(g.scopes) ? g.scopes : [];
  db.prepare(
    `${verb} INTO grants (id, hash, kind, subject, label, scopes, jkt, device_type, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    g.id,
    g.hash,
    g.kind,
    g.subject,
    typeof g.label === "string" ? g.label : null,
    JSON.stringify(scopes),
    typeof g.jkt === "string" ? g.jkt : null,
    typeof g.deviceType === "string" ? g.deviceType : null,
    g.createdAt,
    g.expiresAt,
  );
}

function insertSessionRow(db: DatabaseSync, r: SessionRow, orIgnore = false): void {
  if (!isValidSessionRow(r)) return;
  const verb = orIgnore ? "INSERT OR IGNORE" : "INSERT";
  const scopes = Array.isArray(r.scopes) ? r.scopes : [];
  const client = r.client && typeof r.client === "object" ? r.client : { deviceType: "unknown" };
  const lastConnectedAt =
    typeof r.lastConnectedAt === "number" && Number.isFinite(r.lastConnectedAt) ? r.lastConnectedAt : null;
  const revokedAt =
    typeof r.revokedAt === "number" && Number.isFinite(r.revokedAt) ? r.revokedAt : null;
  const jkt = typeof r.jkt === "string" ? r.jkt : null;
  db.prepare(
    `${verb} INTO sessions (id, hash, subject, scopes, method, jkt, client_json, issued_at, expires_at, last_connected_at, revoked_at, own)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    r.id,
    r.hash,
    r.subject,
    JSON.stringify(scopes),
    r.method,
    jkt,
    JSON.stringify(client),
    r.issuedAt,
    r.expiresAt,
    lastConnectedAt,
    revokedAt,
    r.own ? 1 : 0,
  );
}

function migrateLegacyJsonIfPresent(db: DatabaseSync, jsonPath: string): void {
  if (migratedPaths.has(jsonPath)) return;
  if (db.prepare("SELECT value FROM clients_meta WHERE key = 'migrated_json_at'").get()) {
    migratedPaths.add(jsonPath);
    return;
  }
  if (!existsSync(jsonPath)) return;
  let parsed: LegacyStore;
  try {
    parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as LegacyStore;
  } catch (e) {
    console.warn("clients.db: could not parse legacy clients.json for migration:", (e as Error).message);
    return;
  }
  const grants = Array.isArray(parsed?.grants) ? parsed.grants : [];
  const sessions = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
  db.exec("BEGIN IMMEDIATE");
  try {
    const alreadyMigrated = db.prepare("SELECT value FROM clients_meta WHERE key = 'migrated_json_at'").get();
    if (alreadyMigrated || !existsSync(jsonPath)) {
      db.exec("ROLLBACK");
      if (alreadyMigrated) migratedPaths.add(jsonPath);
      return;
    }
    for (const g of grants) {
      if (isValidGrantRow(g)) insertGrantRow(db, g, true);
    }
    for (const r of sessions) {
      if (isValidSessionRow(r)) insertSessionRow(db, r, true);
    }
    db.prepare(
      "INSERT INTO clients_meta (key, value) VALUES ('migrated_json_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(String(Date.now()));
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
  migratedPaths.add(jsonPath);
  const bakPath = `${jsonPath}.bak`;
  try {
    renameSync(jsonPath, bakPath);
    try {
      chmodSync(bakPath, 0o600);
    } catch {
      /* ignore on filesystems without POSIX permissions */
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("clients.db: migrated clients.json but could not rename backup:", (e as Error).message);
    }
  }
}

export function isSqliteBusy(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { errcode?: number; errstr?: string; message?: string };
  if (typeof e.errcode === "number") {
    const base = e.errcode & 0xff;
    if (base === 5 || base === 6) return true;
  }
  const msg = `${e.errstr ?? ""} ${e.message ?? ""}`.toLowerCase();
  return msg.includes("database is locked") || msg.includes("sqlite_busy");
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* fallback */
    }
  }
}

export function withBusyRetry<T>(fn: () => T, budgetMs = 5000): T {
  const deadline = Date.now() + budgetMs;
  let delay = 10;
  for (;;) {
    try {
      return fn();
    } catch (err) {
      const remaining = deadline - Date.now();
      if (!isSqliteBusy(err) || remaining <= 0) throw err;
      const jitter = Math.floor(Math.random() * Math.min(delay, 25));
      sleepSync(Math.min(delay + jitter, remaining));
      delay = Math.min(delay * 2, 200);
    }
  }
}

function openClientsDb(target: string): DatabaseSync {
  mkdirSync(path.dirname(target), { recursive: true });
  const db = new DatabaseSync(target);
  try {
    chmodSync(target, 0o600);
  } catch {
    /* ignore on filesystems without POSIX permissions */
  }
  try {
    db.exec("PRAGMA busy_timeout = 200;");
    withBusyRetry(() => {
      const mode = db.prepare("PRAGMA journal_mode;").get() as { journal_mode?: string } | undefined;
      if (mode?.journal_mode?.toLowerCase() !== "wal") {
        db.exec("PRAGMA journal_mode = WAL;");
      }
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec(SCHEMA_SQL);
    }, 1500);
    withBusyRetry(() => migrateLegacyJsonIfPresent(db, path.join(path.dirname(target), "clients.json")), 1500);
    withBusyRetry(() => db.exec("PRAGMA busy_timeout = 5000;"), 1500);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function getDb(): DatabaseSync {
  const target = dbFile();
  if (!cachedDb || cachedPath !== target) {
    closeDb();
    cachedDb = openClientsDb(target);
    cachedPath = target;
  }
  return cachedDb;
}

function closeDb(): void {
  if (cachedPath) {
    migratedPaths.delete(path.join(path.dirname(cachedPath), "clients.json"));
  }
  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {
      /* already closed */
    }
    cachedDb = null;
    cachedPath = null;
  }
}

function pruneExpired(db: DatabaseSync, now: number): void {
  // expired links go; a session goes once it expired and nothing holds a line open on it (a revoked one stays marked
  // until then, so its token is answered "signed out on the computer", not "unknown")
  db.prepare("DELETE FROM grants WHERE expires_at <= ?").run(now);
  // a sign-in that was signed out or replaced goes at once: its cookie reads as signed out either way, and a row a
  // sign-in would otherwise sit here for months
  const openIds = [...lines.entries()].filter(([, set]) => set.size > 0).map(([id]) => id);
  if (openIds.length === 0) {
    db.prepare(
      "DELETE FROM sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND method = 'browser-cookie')",
    ).run(now);
  } else {
    const placeholders = openIds.map(() => "?").join(", ");
    db.prepare(
      `DELETE FROM sessions WHERE (expires_at <= ? OR (revoked_at IS NOT NULL AND method = 'browser-cookie')) AND id NOT IN (${placeholders})`,
    ).run(now, ...openIds);
  }
}

function inImmediateTx<T>(db: DatabaseSync, fn: () => { out: T; commit: boolean }): T {
  return withBusyRetry(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const { out, commit } = fn();
      db.exec(commit ? "COMMIT" : "ROLLBACK");
      return out;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  });
}

/** Forget the store in memory and close the SQLite handle (tests that swap DATA_DIR). */
export const resetClientsForTest = () => {
  closeDb();
  migratedPaths.clear();
  touched.clear();
  lines.clear();
  listeners.clear();
};

/** 12 characters, each an unbiased pick from the alphabet (randomInt rejects the uneven tail). */
export const newCredential = (): string => Array.from({ length: 12 }, () => CREDENTIAL_ALPHABET[randomInt(CREDENTIAL_ALPHABET.length)]).join("");

/** A typed code as the store knows it: upper-case, spaces and dashes dropped. Null when it can't be one. */
export const normalizeCredential = (raw: string): string | null => {
  const c = raw.replace(/[\s-]/g, "").toUpperCase();
  return CREDENTIAL_RE.test(c) ? c : null;
};

export function parseScopes(raw: unknown): Scope[] | null {
  if (!Array.isArray(raw)) return null;
  if (!raw.every((s): s is Scope => SCOPES.includes(s as Scope))) return null;
  return SCOPES.filter((s) => raw.includes(s));
}

// ---- live events ----------------------------------------------------------------------------------------------------

export type StoreEvent =
  | { type: "pairingLinkUpserted"; link: PairingLink }
  | { type: "pairingLinkRemoved"; id: string; subject: string }
  | { type: "clientUpserted"; row: SessionRow }
  | { type: "clientRemoved"; sessionId: string; subject: string };
const listeners = new Set<(e: StoreEvent, revision: number) => void>();
let revision = 0;
export const accessRevision = () => revision;
export function onAccessChange(fn: (e: StoreEvent, revision: number) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
const emit = (e: StoreEvent) => {
  revision++;
  for (const l of [...listeners]) l(e, revision);
};

// ---- grants ---------------------------------------------------------------------------------------------------------

const linkOf = (g: GrantRow): PairingLink => ({
  id: g.id,
  subject: g.subject,
  ...(g.label ? { label: g.label } : {}),
  scopes: g.scopes,
  createdAt: iso(g.createdAt),
  expiresAt: iso(g.expiresAt),
});

export function createGrant(o: { kind: "pairing" | "connect"; subject: string; scopes: readonly Scope[]; label?: string; jkt?: string; deviceType?: DeviceType; ttlMs?: number; now?: number }): { link: PairingLink; credential: string } {
  const now = o.now ?? Date.now();
  const credential = newCredential();
  const row: GrantRow = {
    id: `pl_${randomUUID()}`,
    hash: sha(credential),
    kind: o.kind,
    subject: o.subject,
    ...(o.label ? { label: o.label } : {}),
    scopes: [...o.scopes],
    ...(o.jkt ? { jkt: o.jkt } : {}),
    deviceType: o.deviceType ?? "unknown",
    createdAt: now,
    expiresAt: now + (o.ttlMs ?? (o.kind === "connect" ? CONNECT_TTL_MS : PAIRING_TTL_MS)),
  };
  const db = getDb();
  inImmediateTx(db, () => {
    insertGrantRow(db, row);
    pruneExpired(db, Date.now());
    return { out: undefined, commit: true };
  });
  // connect grants are the connect service's, made and spent within seconds: the access list shows pairing links only
  if (o.kind === "pairing") emit({ type: "pairingLinkUpserted", link: linkOf(row) });
  return { link: linkOf(row), credential };
}

export type RedeemResult = { ok: true; grant: Omit<GrantRow, "hash">; scopes: Scope[] } | { ok: false; error: "invalid_grant" | "invalid_scope" };

/**
 * Spend a code. Answered without spending it: a proof by the wrong key (or none for a connect code), and requested
 * scopes with nothing in common with the grant. An expired code is dropped. Otherwise it is gone, whatever comes next.
 */
export function redeemGrant(credential: string, o: { jkt?: string; requested?: Scope[]; now?: number }): RedeemResult {
  const now = o.now ?? Date.now();
  const c = normalizeCredential(credential);
  if (!c) return { ok: false, error: "invalid_grant" };
  const hash = sha(c);
  const db = getDb();
  // a code the store doesn't hold is answered without a write transaction
  const peek = withBusyRetry(() => db.prepare("SELECT * FROM grants WHERE hash = ?").get(hash)) as DbGrantRow | undefined;
  if (!peek) return { ok: false, error: "invalid_grant" };
  // pre-check non-spending rejections before opening a write transaction
  const peeked = rowToGrant(peek);
  if (peeked.expiresAt > now) {
    if (peeked.jkt && peeked.jkt !== o.jkt) return { ok: false, error: "invalid_grant" };
    const scopes = o.requested ? peeked.scopes.filter((x) => o.requested!.includes(x)) : peeked.scopes;
    if (scopes.length === 0) return { ok: false, error: "invalid_scope" };
  }
  // looked at and spent under one IMMEDIATE transaction: two servers on one DB never both spend a code
  const { result, gone } = inImmediateTx(db, (): { out: { result: RedeemResult; gone?: GrantRow }; commit: boolean } => {
    const raw = db.prepare("SELECT * FROM grants WHERE hash = ?").get(hash) as DbGrantRow | undefined;
    if (!raw) return { out: { result: { ok: false, error: "invalid_grant" } }, commit: false };
    const g = rowToGrant(raw);
    if (g.expiresAt <= now) {
      db.prepare("DELETE FROM grants WHERE id = ?").run(g.id);
      pruneExpired(db, Date.now());
      return { out: { result: { ok: false, error: "invalid_grant" }, gone: g }, commit: true };
    }
    if (g.jkt && g.jkt !== o.jkt) return { out: { result: { ok: false, error: "invalid_grant" } }, commit: false };
    const scopes = o.requested ? g.scopes.filter((x) => o.requested!.includes(x)) : g.scopes;
    if (scopes.length === 0) return { out: { result: { ok: false, error: "invalid_scope" } }, commit: false };
    db.prepare("DELETE FROM grants WHERE id = ?").run(g.id);
    pruneExpired(db, Date.now());
    const { hash: _h, ...grant } = g;
    return { out: { result: { ok: true, grant, scopes }, gone: g }, commit: true };
  });
  if (gone?.kind === "pairing") emit({ type: "pairingLinkRemoved", id: gone.id, subject: gone.subject });
  return result;
}

export function revokeLink(id: string, may: (subject: string) => boolean): boolean {
  const db = getDb();
  const g = inImmediateTx(db, (): { out: GrantRow | null; commit: boolean } => {
    const raw = db.prepare("SELECT * FROM grants WHERE id = ? AND kind = 'pairing'").get(id) as DbGrantRow | undefined;
    if (!raw) return { out: null, commit: false };
    const grant = rowToGrant(raw);
    if (!may(grant.subject)) return { out: null, commit: false };
    db.prepare("DELETE FROM grants WHERE id = ?").run(grant.id);
    pruneExpired(db, Date.now());
    return { out: grant, commit: true };
  });
  if (!g) return false;
  emit({ type: "pairingLinkRemoved", id: g.id, subject: g.subject });
  return true;
}

// ---- sessions -------------------------------------------------------------------------------------------------------

/** `cookie`: a sign-in's own session (auth.ts setLoginCookie), kept in the sign-in cookie. `ttlMs`: a shorter life than its kind's. */
export function issueSession(o: { subject: string; scopes: Scope[]; jkt?: string; cookie?: boolean; own?: boolean; ttlMs?: number; client: ClientMetadata; now?: number }): { token: string; row: SessionRow } {
  const now = o.now ?? Date.now();
  const token = `cts_${randomBytes(32).toString("base64url")}`;
  const row: SessionRow = {
    id: `cs_${randomUUID()}`,
    hash: sha(token),
    subject: o.subject,
    scopes: o.scopes,
    method: o.cookie ? "browser-cookie" : o.jkt ? "dpop-access-token" : "bearer-access-token",
    ...(o.jkt ? { jkt: o.jkt } : {}),
    client: o.client,
    issuedAt: now,
    expiresAt: now + (o.ttlMs ?? (o.cookie ? COOKIE_TTL_MS : o.jkt ? DPOP_TTL_MS : BEARER_TTL_MS)),
    lastConnectedAt: null,
    revokedAt: null,
    ...(o.own ? { own: true as const } : {}),
  };
  const db = getDb();
  inImmediateTx(db, () => {
    insertSessionRow(db, row);
    pruneExpired(db, Date.now());
    return { out: undefined, commit: true };
  });
  emit({ type: "clientUpserted", row });
  return { token, row };
}

/** A session by its id (the request's, set by the account gate in boot.ts). */
export function sessionById(id: string): SessionRow | undefined {
  const raw = withBusyRetry(() => getDb().prepare("SELECT * FROM sessions WHERE id = ?").get(id)) as DbSessionRow | undefined;
  return raw ? rowToSession(raw) : undefined;
}

export type ResolveResult = { ok: true; row: SessionRow } | { ok: false; code: "INVALID_TOKEN" | "SESSION_EXPIRED" | "SESSION_REVOKED" };

export function resolveToken(token: string, now = Date.now()): ResolveResult {
  if (!TOKEN_RE.test(token)) return { ok: false, code: "INVALID_TOKEN" };
  const hash = sha(token);
  const raw = withBusyRetry(() => getDb().prepare("SELECT * FROM sessions WHERE hash = ?").get(hash)) as DbSessionRow | undefined;
  if (!raw) return { ok: false, code: "INVALID_TOKEN" };
  const row = rowToSession(raw);
  if (row.revokedAt) return { ok: false, code: "SESSION_REVOKED" };
  if (row.expiresAt <= now) return { ok: false, code: "SESSION_EXPIRED" };
  return { ok: true, row };
}

/** A request on this session: lastConnectedAt, at most once a minute, kept in memory and written with the others. */
export function touchSession(row: SessionRow, now = Date.now()): void {
  if (row.lastConnectedAt !== null && now - row.lastConnectedAt < TOUCH_EVERY_MS) return;
  row.lastConnectedAt = now;
  touched.set(row.id, now);
  emit({ type: "clientUpserted", row });
}

/** Every session's lastConnectedAt seen since the last flush, in one transaction. Once a minute, and at exit. */
export function flushTouches(): void {
  if (touched.size === 0) return;
  const batch = new Map(touched);
  try {
    const db = getDb();
    inImmediateTx(db, () => {
      const stmt = db.prepare(
        "UPDATE sessions SET last_connected_at = ? WHERE id = ? AND (last_connected_at IS NULL OR last_connected_at < ?)",
      );
      for (const [id, at] of batch) {
        stmt.run(at, id, at);
      }
      pruneExpired(db, Date.now());
      return { out: undefined, commit: true };
    });
    for (const [id, at] of batch) if (touched.get(id) === at) touched.delete(id);
  } catch (e) {
    console.error("clients.db: lastConnectedAt not written yet", (e as Error).message); // kept for the next flush
  }
}
setInterval(flushTouches, TOUCH_EVERY_MS).unref();
process.once("exit", flushTouches); // synchronous: every process.exit (a pm2 reload, a container stop) writes what is left

// open change streams per session: `connected`, and how a revoke ends them at once
const lines = new Map<string, Set<() => void>>();

/** A change stream of this session opened. `end` closes it; the returned function is for when it closed itself. */
export function holdLine(sessionId: string, end: () => void): () => void {
  let set = lines.get(sessionId);
  if (!set) lines.set(sessionId, (set = new Set()));
  set.add(end);
  const row = sessionById(sessionId);
  if (row && set.size === 1) emit({ type: "clientUpserted", row });
  return () => {
    const s = lines.get(sessionId);
    if (!s?.delete(end)) return;
    if (s.size === 0) {
      lines.delete(sessionId);
      const r = sessionById(sessionId);
      if (r && !r.revokedAt) emit({ type: "clientUpserted", row: r });
    }
  };
}

export const isConnected = (sessionId: string) => (lines.get(sessionId)?.size ?? 0) > 0;

/** Marks every matching live session revoked (one transaction), then ends their open lines. */
function revokeWhere(
  selectSessions: (db: DatabaseSync) => DbSessionRow[],
  match: (r: SessionRow) => boolean,
  now: number,
  selectGrants?: (db: DatabaseSync) => DbGrantRow[],
): number {
  const db = getDb();
  const { hit, links } = inImmediateTx(db, () => {
    const candidates = selectSessions(db).map(rowToSession);
    const hit = candidates.filter((r) => !r.revokedAt && match(r));
    const upd = db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?");
    for (const r of hit) {
      r.revokedAt = now;
      upd.run(now, r.id);
    }
    const links = selectGrants ? selectGrants(db).map(rowToGrant) : [];
    if (links.length > 0) {
      const delGrant = db.prepare("DELETE FROM grants WHERE id = ?");
      for (const g of links) delGrant.run(g.id);
    }
    if (hit.length > 0 || links.length > 0) {
      pruneExpired(db, Date.now());
      return { out: { hit, links }, commit: true };
    }
    return { out: { hit, links }, commit: false };
  });
  for (const r of hit) {
    for (const end of [...(lines.get(r.id) ?? [])]) end();
    lines.delete(r.id);
    emit({ type: "clientRemoved", sessionId: r.id, subject: r.subject });
  }
  for (const g of links) if (g.kind === "pairing") emit({ type: "pairingLinkRemoved", id: g.id, subject: g.subject });
  return hit.length;
}

export const revokeSession = (id: string, may: (subject: string) => boolean, now = Date.now()): boolean =>
  revokeWhere(
    (db) => db.prepare("SELECT * FROM sessions WHERE id = ? AND revoked_at IS NULL").all(id) as unknown as DbSessionRow[],
    (r) => may(r.subject),
    now,
  ) > 0;

/** Every live session the caller may see, but `keep`. */
export const revokeOthers = (keep: string | undefined, may: (subject: string) => boolean, now = Date.now()): number =>
  revokeWhere(
    (db) =>
      (keep !== undefined
        ? db.prepare("SELECT * FROM sessions WHERE revoked_at IS NULL AND id <> ?").all(keep)
        : db.prepare("SELECT * FROM sessions WHERE revoked_at IS NULL").all()) as unknown as DbSessionRow[],
    (r) => may(r.subject),
    now,
  );

/**
 * An account's password changed, it signed out everywhere or it was deleted (users.ts): every device of it is signed
 * out and its unused links and codes go, as its browsers' cookies stop working.
 */
export const revokeAccount = (subject: string, now = Date.now()): number =>
  revokeWhere(
    (db) => db.prepare("SELECT * FROM sessions WHERE subject = ? AND revoked_at IS NULL").all(subject) as unknown as DbSessionRow[],
    () => true,
    now,
    (db) => db.prepare("SELECT * FROM grants WHERE subject = ?").all(subject) as unknown as DbGrantRow[],
  );

// ---- listing --------------------------------------------------------------------------------------------------------

export const sessionView = (r: SessionRow, currentId?: string): ClientSession => ({
  sessionId: r.id,
  subject: r.subject,
  ...(r.client.label ? { label: r.client.label } : {}),
  scopes: r.scopes,
  method: r.method,
  client: r.client,
  issuedAt: iso(r.issuedAt),
  expiresAt: iso(r.expiresAt),
  lastConnectedAt: r.lastConnectedAt === null ? null : iso(r.lastConnectedAt),
  connected: isConnected(r.id),
  current: r.id === currentId,
});

/** Sessions with an open line stay listed after they expire; revoked ones and the server's own never are. */
export const listedSession = (r: SessionRow, now = Date.now()) => !r.revokedAt && !r.own && (r.expiresAt > now || isConnected(r.id));

export function accessSnapshot(may: (subject: string) => boolean, currentId?: string, now = Date.now()): AccessSnapshot {
  const { grantRows, sessionRows } = withBusyRetry(() => {
    const db = getDb();
    return {
      grantRows: db
        .prepare("SELECT * FROM grants WHERE kind = 'pairing' AND expires_at > ?")
        .all(now) as unknown as DbGrantRow[],
      sessionRows: db
        .prepare("SELECT * FROM sessions WHERE revoked_at IS NULL AND own = 0")
        .all() as unknown as DbSessionRow[],
    };
  });
  return {
    pairingLinks: grantRows.map(rowToGrant).filter((g) => may(g.subject)).map(linkOf),
    clientSessions: sessionRows
      .map(rowToSession)
      .filter((r) => listedSession(r, now) && may(r.subject))
      .map((r) => sessionView(r, currentId)),
  };
}
