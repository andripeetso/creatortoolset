import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import type { AuthVars } from "./auth";
import { env } from "./lib/env";
import { canManageWorkspace, workspaceMembersOf } from "./lib/workspaces";
import { MY_KEYS, SERVICE_KEYS, type MyKeyEnv, type ServiceKeyEnv, type ServiceKeyView } from "../contracts/service-keys";

/**
 * Settings → Admin → Server keys (contracts/service-keys.ts): $DATA_DIR/service-keys.json (0600). A saved key is put into
 * process.env under its own name, so every place that already reads the env (read at each call, never cached) uses it.
 * Forgetting one puts the .env's own value back. Platform admins only (the middleware below checks it). The same file keeps
 * the Team use switch (teamUse), which is never a key.
 *
 * Workspace-scoped service keys: $DATA_DIR/workspaces/<workspaceId>/service-keys.enc.json (0600), encrypted at rest with
 * AES-256-GCM using a per-workspace HKDF-SHA256 derived key and workspaceId bound as AAD so non-admin workspace owners/admins
 * can store provider keys for their workspace without touching platform server keys.
 */

export type WorkspaceKeyEnv = ServiceKeyEnv | MyKeyEnv;

const FILE = () => path.join(env.dataDir, "service-keys.json");
const NAMES = new Set<string>(SERVICE_KEYS.map((k) => k.env));
const WS_KEY_DEFS: ReadonlyArray<{ env: WorkspaceKeyEnv; name: string; what: string; where?: string }> = [
  ...SERVICE_KEYS,
  ...MY_KEYS.filter((k) => !NAMES.has(k.env)),
];
const WS_NAMES = new Set<string>(WS_KEY_DEFS.map((k) => k.env));
const SAFE_WS = /^[a-zA-Z0-9._-]{1,128}$/;
const isSafeWs = (ws: string | undefined | null): ws is string => !!ws && SAFE_WS.test(ws) && !ws.includes("..");
// the .env's own values, before any saved key replaced them
const fromServer = Object.fromEntries(SERVICE_KEYS.map((k) => [k.env, process.env[k.env] ?? ""])) as Record<ServiceKeyEnv, string>;

// the same file keeps the admin's Team use switch beside the keys (off until saved)
type Saved = Partial<Record<ServiceKeyEnv, string>> & { teamUse?: boolean };

function readSaved(): Saved {
  try {
    return JSON.parse(readFileSync(FILE(), "utf-8"));
  } catch {
    return {};
  }
}

/** Team use: the team uses the server's keys, and team budgets its Anthropic key (api/my-keys.ts serverKeyOf, teamAiKey). */
export const teamUseOn = (): boolean => saved.teamUse === true;

let saved: Saved = readSaved();
const apply = () => {
  for (const k of SERVICE_KEYS) {
    const v = saved[k.env] || fromServer[k.env];
    if (v) process.env[k.env] = v;
    else delete process.env[k.env];
  }
};
apply();

/** Where the server's key of this name was pasted: Admin → Server keys ("settings") or the server's .env ("env"). */
export const serverKeyFrom = (name: string): "settings" | "env" | null => (saved[name as ServiceKeyEnv] ? "settings" : fromServer[name as ServiceKeyEnv] ? "env" : null);

/* ---- AES-256-GCM encrypted workspace-scoped service keys ---- */

interface EncryptedEnvelope {
  v: 1;
  kdf?: "hkdf";
  iv: string;
  tag: string;
  ct: string;
}

export const workspaceKeysFile = (workspaceId: string) => path.join(env.dataDir, "workspaces", workspaceId, "service-keys.enc.json");

function masterSecret(): string {
  let secret = env.appSecret;
  if (!secret) {
    const secretFile = path.join(env.dataDir, ".workspace-key-secret");
    try {
      secret = readFileSync(secretFile, "utf-8").trim();
    } catch {
      mkdirSync(env.dataDir, { recursive: true, mode: 0o700 });
      secret = randomBytes(32).toString("hex");
      const tmp = `${secretFile}.tmp-${process.pid}`;
      writeFileSync(tmp, secret, { mode: 0o600 });
      renameSync(tmp, secretFile);
    }
  }
  return secret;
}

function workspaceEncryptionKey(workspaceId: string): Buffer {
  return Buffer.from(hkdfSync("sha256", masterSecret(), workspaceId, "ct-workspace-service-keys-v2", 32));
}

function legacyEncryptionKey(): Buffer {
  return createHash("sha256").update("ct-workspace-service-keys-v1:").update(masterSecret()).digest();
}

function encryptKeys(data: Partial<Record<WorkspaceKeyEnv, string>>, workspaceId: string): EncryptedEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", workspaceEncryptionKey(workspaceId), iv);
  cipher.setAAD(Buffer.from(workspaceId, "utf8"));
  const ct = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { v: 1, kdf: "hkdf", iv: iv.toString("base64"), tag: tag.toString("base64"), ct: ct.toString("base64") };
}

function decryptKeys(envelope: EncryptedEnvelope, workspaceId: string): Partial<Record<WorkspaceKeyEnv, string>> {
  const useHkdf = envelope.kdf === "hkdf";
  const key = useHkdf ? workspaceEncryptionKey(workspaceId) : legacyEncryptionKey();
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
  if (useHkdf) decipher.setAAD(Buffer.from(workspaceId, "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(envelope.ct, "base64")), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(plain) as Record<string, unknown>;
  const out: Partial<Record<WorkspaceKeyEnv, string>> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (WS_NAMES.has(k) && typeof v === "string" && v) out[k as WorkspaceKeyEnv] = v;
  }
  return out;
}

const WS_KEY_CACHE_MAX = 500;
const wsKeyCache = new Map<string, { file: string; keys: Partial<Record<WorkspaceKeyEnv, string>> }>();

function cacheWsKeys(workspaceId: string, entry: { file: string; keys: Partial<Record<WorkspaceKeyEnv, string>> }): void {
  if (wsKeyCache.has(workspaceId)) wsKeyCache.delete(workspaceId);
  else if (wsKeyCache.size >= WS_KEY_CACHE_MAX) {
    const oldest = wsKeyCache.keys().next().value;
    if (oldest !== undefined) wsKeyCache.delete(oldest);
  }
  wsKeyCache.set(workspaceId, entry);
}

/** Reads all decrypted service keys stored for a workspace. Never throws; returns {} if unset or unreadable. */
export function readWorkspaceKeys(workspaceId: string): Partial<Record<WorkspaceKeyEnv, string>> {
  if (!isSafeWs(workspaceId)) return {};
  const file = workspaceKeysFile(workspaceId);
  const hit = wsKeyCache.get(workspaceId);
  if (hit && hit.file === file) {
    // refresh LRU position
    wsKeyCache.delete(workspaceId);
    wsKeyCache.set(workspaceId, hit);
    return hit.keys;
  }
  try {
    const raw = JSON.parse(readFileSync(file, "utf-8")) as EncryptedEnvelope;
    if (raw?.v !== 1 || typeof raw.iv !== "string" || typeof raw.tag !== "string" || typeof raw.ct !== "string") return {};
    const keys = decryptKeys(raw, workspaceId);
    cacheWsKeys(workspaceId, { file, keys });
    return keys;
  } catch {
    return {};
  }
}

/** One decrypted service key stored for a workspace, or "". */
export function getWorkspaceKey(workspaceId: string, name: WorkspaceKeyEnv): string {
  return readWorkspaceKeys(workspaceId)[name] ?? "";
}

/** Encrypts and persists (or removes, when value is null) a workspace-scoped service key. */
export function saveWorkspaceKey(workspaceId: string, name: WorkspaceKeyEnv, value: string | null): void {
  if (!isSafeWs(workspaceId)) throw new Error("Invalid workspace id");
  if (!WS_NAMES.has(name)) throw new Error("No such key");
  const next = { ...readWorkspaceKeys(workspaceId) };
  if (value) next[name] = value;
  else delete next[name];
  const file = workspaceKeysFile(workspaceId);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(encryptKeys(next, workspaceId)), { mode: 0o600 });
  renameSync(tmp, file);
  cacheWsKeys(workspaceId, { file, keys: next });
}

/** Removes all encrypted service keys for a workspace (e.g. on workspace delete). */
export function dropWorkspaceKeys(workspaceId: string): void {
  if (!isSafeWs(workspaceId)) return;
  rmSync(workspaceKeysFile(workspaceId), { force: true });
  wsKeyCache.delete(workspaceId);
}

export interface WorkspaceKeyView {
  env: WorkspaceKeyEnv;
  name: string;
  what: string;
  where?: string;
  source: "settings" | null;
  last4?: string;
}

/** Masked view (last4 only) of all service/provider keys configured for a workspace. */
export function listWorkspaceKeys(workspaceId: string): WorkspaceKeyView[] {
  const keys = readWorkspaceKeys(workspaceId);
  return WS_KEY_DEFS.map((k): WorkspaceKeyView => {
    const value = keys[k.env];
    return {
      env: k.env,
      name: k.name,
      what: k.what,
      ...(k.where ? { where: k.where } : {}),
      source: value ? "settings" : null,
      ...(value ? { last4: value.slice(-4) } : {}),
    };
  });
}

/** Checks and parses a pasted key body (`{ value: string | null }`). */
export function parseKeyValue(body: { value?: unknown } | null): string | null | undefined {
  const value = typeof body?.value === "string" ? body.value.trim() : body?.value === null ? null : undefined;
  if (value === undefined || value === "" || (value && (value.length > 500 || /\s/.test(value)))) return undefined;
  return value;
}

/**
 * Mounts the canonical `/workspace/:wsId` and `/workspace/:wsId/:env` routes onto an app so non-admin workspace
 * owners/admins (and platform admins) can manage encrypted workspace keys without duplicating route logic.
 */
export function mountWorkspaceKeyRoutes(app: Hono<{ Variables: AuthVars }>, allowedNames: ReadonlySet<string> = WS_NAMES): void {
  app.get("/workspace/:wsId", (c) => {
    const u = c.get("user");
    const wsId = c.req.param("wsId");
    if (!isSafeWs(wsId)) return c.json({ error: "Invalid workspace id" }, 400);
    if (u.role === "visitor" || (u.role !== "admin" && !canManageWorkspace(u.username, wsId))) {
      return c.json({ error: "Workspace owners or admins only" }, 403);
    }
    return c.json(listWorkspaceKeys(wsId));
  });

  app.put("/workspace/:wsId/:env", async (c) => {
    const u = c.get("user");
    const wsId = c.req.param("wsId");
    const name = c.req.param("env");
    if (!isSafeWs(wsId)) return c.json({ error: "Invalid workspace id" }, 400);
    if (u.role === "visitor" || (u.role !== "admin" && !canManageWorkspace(u.username, wsId))) {
      return c.json({ error: "Workspace owners or admins only" }, 403);
    }
    if (!allowedNames.has(name)) return c.json({ error: "No such key" }, 404);
    const b = (await c.req.json().catch(() => null)) as { value?: unknown } | null;
    const value = parseKeyValue(b);
    if (value === undefined) return c.json({ error: "Paste the key (one line, no spaces), or null to forget it" }, 400);
    saveWorkspaceKey(wsId, name as WorkspaceKeyEnv, value);
    if (value) await keySaved(name, undefined, wsId);
    return c.json({ ok: true });
  });
}

export const serviceKeysApp = new Hono<{ Variables: AuthVars }>();

// Workspace-scoped service keys: accessible to workspace owners/admins (and platform admins) WITHOUT requiring platform admin role.
mountWorkspaceKeyRoutes(serviceKeysApp, WS_NAMES);

serviceKeysApp.use("*", async (c, next) => (c.get("user").role === "admin" ? next() : c.json({ error: "Admins only" }, 403)));

serviceKeysApp.get("/", (c) =>
  c.json(
    SERVICE_KEYS.map((k): ServiceKeyView => {
      const value = saved[k.env] || fromServer[k.env];
      return {
        env: k.env, name: k.name, what: k.what, ...("where" in k ? { where: k.where } : {}),
        source: saved[k.env] ? "settings" : fromServer[k.env] ? "server" : null,
        ...(value ? { last4: value.slice(-4) } : {}),
      };
    }),
  ),
);

function persist(next: Saved): void {
  mkdirSync(env.dataDir, { recursive: true });
  const tmp = `${FILE()}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
  renameSync(tmp, FILE());
  saved = next;
  apply();
}

// before /:env, so "team-use" is not read as a key name
serviceKeysApp.get("/team-use", (c) => c.json({ on: teamUseOn() }));
serviceKeysApp.put("/team-use", async (c) => {
  const b = (await c.req.json().catch(() => null)) as { on?: unknown } | null;
  if (typeof b?.on !== "boolean") return c.json({ error: "Turn Team use on or off" }, 400);
  persist({ ...saved, teamUse: b.on });
  // sharing a server speech key that was already set wakes transcripts parked while Team use was off
  if (b.on) {
    const speech = (["DEEPGRAM_API_KEY", "OPENAI_API_KEY"] as const).find((k) => process.env[k]);
    if (speech) await keySaved(speech);
  }
  return c.json({ ok: true });
});

/**
 * A key was saved (`actor`'s own, `workspaceId`'s members, or none for the server's): the Media Library's transcripts
 * parked for want of it are tried again (library/jobs.ts wakeKeyStops). Never fails the save.
 */
export async function keySaved(env: string, actor?: string, workspaceId?: string): Promise<void> {
  try {
    const [{ wakeKeyStops }, { libraryDb }] = await Promise.all([import("./library/jobs"), import("./library/db")]);
    const db = libraryDb();
    if (workspaceId) {
      for (const m of workspaceMembersOf(workspaceId)) {
        wakeKeyStops(db, env, m.username);
      }
      return;
    }
    wakeKeyStops(db, env, actor);
  } catch (e) {
    console.error("[keys] parked transcripts:", e);
  }
}

serviceKeysApp.put("/:env", async (c) => {
  const name = c.req.param("env");
  if (!NAMES.has(name)) return c.json({ error: "No such key" }, 404);
  const b = (await c.req.json().catch(() => null)) as { value?: unknown } | null;
  const value = parseKeyValue(b);
  if (value === undefined) return c.json({ error: "Paste the key (one line, no spaces), or null to forget it" }, 400);
  const next = { ...saved };
  if (value) next[name as ServiceKeyEnv] = value;
  else delete next[name as ServiceKeyEnv];
  persist(next);
  if (value) await keySaved(name);
  return c.json({ ok: true });
});
