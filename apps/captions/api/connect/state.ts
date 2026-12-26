import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { env } from "../lib/env";

// What this computer knows once it is linked: which account owns it, its tunnel hostname, and the broker's key it
// pinned at link time. The tunnel token is a secret, so the file is mode 0600. Ticket ids already spent are kept
// here too, until their expiry, so a restart does not make a ticket work twice.
export interface ConnectState {
  brokerUrl: string;
  owner: string; // the broker account id that approved the link
  localUser: string; // the local account that started it: a ticket signs in as this one
  computerId: string;
  name: string;
  origin: string;
  hostname: string; // the tunnel hostname; requests on it are remote
  tunnelToken: string;
  relayKid: string;
  relayPublicKey: string; // base64 SPKI DER
  usedJti: Record<string, number>; // jti -> exp (unix seconds)
  /** "Send notifications to your phones" (connect/activity.ts): absent = on. Goes with the link, so a new link starts on. */
  notifyPhones?: boolean;
}

const file = () => path.join(env.dataDir, "connect.json");
let cache: ConnectState | null | undefined;
let cacheStamp = "";
let revokedStamp: string | undefined;

// Ignore the revoked file immediately, even if the disk refuses deletion. A replacement link has its own stamp.
export function revokeConnectState(): void {
  const p = file();
  const revoked = cacheStamp;
  revokedStamp = revoked;
  let delay = 1_000;
  const remove = () => {
    if (!revoked || revokedStamp !== revoked) return;
    const stamp = stampOf(p);
    if (stamp && stamp !== revoked) return;
    if (stamp) {
      try {
        rmSync(p, { force: true });
        revokedStamp = undefined;
        return;
      } catch { /* A read-only disk can come back writable. */ }
    }
    setTimeout(remove, delay).unref();
    delay = Math.min(delay * 2, 30_000);
  };
  remove();
}

function stampOf(p: string): string | null {
  try {
    const st = statSync(p);
    return `${p}:${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

export function connectState(): ConnectState | null {
  const p = file();
  const stamp = stampOf(p);
  if (!stamp || stamp === revokedStamp) {
    cache = null;
    cacheStamp = "";
    return null;
  }
  if (cache !== undefined && stamp === cacheStamp) return cache;
  try {
    cache = JSON.parse(readFileSync(p, "utf8")) as ConnectState;
    cacheStamp = stamp;
  } catch {
    cache = null; // not linked (or unreadable: then nothing is trusted)
    cacheStamp = "";
  }
  return cache;
}

export function saveConnectState(next: ConnectState | null): void {
  const p = file();
  if (next === null) {
    // unlink: the tunnel token must not stay on disk
    cache = null;
    cacheStamp = "";
    rmSync(p, { force: true });
    revokedStamp = undefined;
    return;
  }
  mkdirSync(env.dataDir, { recursive: true });
  // a whole new file, then swapped in: a crash mid-write never leaves a cut-off connect.json (the link would be lost)
  const tmp = `${p}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
  renameSync(tmp, p);
  revokedStamp = undefined;
  cache = next;
  cacheStamp = stampOf(p) ?? "";
}

/** The tunnel hostname of a linked computer, or null. Requests whose Host is this name came through the tunnel. */
export const tunnelHostname = (): string | null => connectState()?.hostname ?? null;

/** True once per jti: the first use of a ticket. A spent or unknown-to-us ticket (after expiry) is refused. */
export function consumeJti(jti: string, exp: number, now: number): boolean {
  const s = connectState();
  if (!s) return false;
  for (const [k, e] of Object.entries(s.usedJti)) if (e <= now) delete s.usedJti[k];
  if (s.usedJti[jti] !== undefined) return false;
  s.usedJti[jti] = exp;
  saveConnectState(s);
  return true;
}
