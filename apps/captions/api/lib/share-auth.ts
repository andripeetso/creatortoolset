import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { secureAttr } from "../auth";
import { env } from "./env";

const scryptAsync = promisify(scrypt);

export const SHARE_PASSWORD_MAX = 200;

const RATE_WINDOW_MS = 15 * 60_000;
const RATE_MAX_ATTEMPTS = 10;
const RATE_MAX_KEYS = 10_000;
const unlockAttempts = new Map<string, number[]>();

/** Per-process ephemeral fallback if APP_SECRET is somehow unset in a dev/test run (never a hardcoded literal). */
let ephemeralSecret: string | null = null;
function cookieSecret(): string {
  if (env.appSecret) return env.appSecret;
  if (!ephemeralSecret) ephemeralSecret = randomBytes(32).toString("hex");
  return ephemeralSecret;
}

/** Hash a share password asynchronously with scrypt + 16-byte random salt. */
export async function hashSharePassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = (await scryptAsync(password, salt, 32)) as Buffer;
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

/**
 * Verify a share password in constant time without blocking the event loop.
 * Supports both the canonical `scrypt$<saltHex>$<hashHex>` format and legacy `<saltHex>:<hashHex>` hashes.
 */
export async function verifySharePassword(password: string, stored: string): Promise<boolean> {
  if (!password || password.length > SHARE_PASSWORD_MAX || !stored) return false;
  try {
    if (stored.startsWith("scrypt$")) {
      const parts = stored.split("$");
      if (parts.length !== 3) return false;
      const [, saltHex, expectedHex] = parts;
      if (!saltHex || !expectedHex || expectedHex.length % 2 !== 0) return false;
      const expected = Buffer.from(expectedHex, "hex");
      const derived = (await scryptAsync(password, Buffer.from(saltHex, "hex"), expected.length)) as Buffer;
      return derived.length === expected.length && timingSafeEqual(derived, expected);
    }
    const sep = stored.indexOf(":");
    if (sep <= 0) return false;
    const salt = stored.slice(0, sep);
    const expectedHex = stored.slice(sep + 1);
    if (!expectedHex || expectedHex.length % 2 !== 0) return false;
    const expected = Buffer.from(expectedHex, "hex");
    const derived = (await scryptAsync(password, salt, expected.length)) as Buffer;
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function clientIpOf(c: Context): string {
  const fwd = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  if (fwd) return fwd;
  return c.req.header("x-real-ip")?.trim() || "local";
}

/** Sliding-window rate limit for share password guesses, keyed by `(namespace, token, clientIp)`. */
export function checkShareUnlockRateLimit(c: Context, namespace: string, token: string): { ok: true } | { ok: false; retryAfterS: number } {
  const now = Date.now();
  const key = `${namespace}:${token}:${clientIpOf(c)}`;
  const prev = (unlockAttempts.get(key) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (prev.length >= RATE_MAX_ATTEMPTS) {
    unlockAttempts.set(key, prev);
    const oldest = prev[0]!;
    return { ok: false, retryAfterS: Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - oldest)) / 1000)) };
  }
  prev.push(now);
  if (unlockAttempts.size >= RATE_MAX_KEYS && !unlockAttempts.has(key)) {
    for (const [k, ts] of unlockAttempts) {
      if (!ts.some((t) => now - t < RATE_WINDOW_MS)) unlockAttempts.delete(k);
    }
    if (unlockAttempts.size >= RATE_MAX_KEYS) {
      const firstKey = unlockAttempts.keys().next().value;
      if (firstKey !== undefined) unlockAttempts.delete(firstKey);
    }
  }
  unlockAttempts.set(key, prev);
  return { ok: true };
}

export function clearShareUnlockRateLimit(c: Context, namespace: string, token: string): void {
  unlockAttempts.delete(`${namespace}:${token}:${clientIpOf(c)}`);
}

export function resetShareUnlockRateLimitsForTests(): void {
  unlockAttempts.clear();
}

export function shareUnlockCookieValue(scopeKey: string, passwordHash: string): string {
  return createHmac("sha256", cookieSecret()).update(`${scopeKey}:${passwordHash}`).digest("hex");
}

export function isShareCookieUnlocked(c: Context, cookieName: string, scopeKey: string, passwordHash?: string | null): boolean {
  if (!passwordHash) return true;
  const got = getCookie(c, cookieName);
  if (!got) return false;
  const expected = shareUnlockCookieValue(scopeKey, passwordHash);
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function setShareUnlockCookie(
  c: Context,
  cookieName: string,
  scopeKey: string,
  passwordHash: string,
  path: string,
  maxAgeS = 7 * 86_400,
): void {
  setCookie(c, cookieName, shareUnlockCookieValue(scopeKey, passwordHash), {
    httpOnly: true,
    sameSite: "Lax",
    secure: Boolean(secureAttr(c)),
    path,
    maxAge: maxAgeS,
  });
}
