import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "clients-"));
const c = await import("./clients");

beforeEach(() => c.resetClientsForTest());
const all = () => true;

describe("pairing credentials", () => {
  it("are 12 characters of the unambiguous alphabet, spread over all of it", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) {
      const code = c.newCredential();
      expect(code).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/);
      for (const ch of code) seen.add(ch);
    }
    expect(seen.size).toBe(32);
  });

  it("are read case-insensitively, with spaces and dashes dropped", () => {
    expect(c.normalizeCredential("abcd-efgh 2345")).toBe("ABCDEFGH2345");
    expect(c.normalizeCredential("ABCDEFGH234O")).toBeNull(); // O is not in the alphabet
    expect(c.normalizeCredential("short")).toBeNull();
  });

  it("work once, within 5 minutes, and the file never holds the code", () => {
    const now = Date.now();
    const a = c.createGrant({ kind: "pairing", subject: "admin", scopes: c.STANDARD, label: "iPad", now });
    expect(Date.parse(a.link.expiresAt) - now).toBe(5 * 60_000);
    expect(readFileSync(path.join(process.env.DATA_DIR!, "clients.json"), "utf8")).not.toContain(a.credential);
    const r = c.redeemGrant(a.credential.toLowerCase(), { now: now + 1000 });
    expect(r).toMatchObject({ ok: true, scopes: ["read", "write", "access"], grant: { subject: "admin", label: "iPad" } });
    expect(c.redeemGrant(a.credential, { now: now + 2000 })).toEqual({ ok: false, error: "invalid_grant" });

    const b = c.createGrant({ kind: "pairing", subject: "admin", scopes: c.STANDARD, now });
    expect(c.redeemGrant(b.credential, { now: now + 5 * 60_000 })).toEqual({ ok: false, error: "invalid_grant" });
    expect(c.accessSnapshot(all).pairingLinks.map((l) => l.id)).not.toContain(b.link.id);
  });

  it("intersect the requested scopes and refuse an empty result before spending the code", () => {
    const g = c.createGrant({ kind: "pairing", subject: "admin", scopes: c.READ_ONLY });
    expect(c.redeemGrant(g.credential, { requested: ["write"] })).toEqual({ ok: false, error: "invalid_scope" });
    expect(c.redeemGrant(g.credential, { requested: ["read", "write"] })).toMatchObject({ ok: true, scopes: ["read"] });
  });

  it("bound to a key are not spent by a redeem without that key", () => {
    const g = c.createGrant({ kind: "connect", subject: "admin", scopes: c.STANDARD, jkt: "k".repeat(43) });
    expect(c.redeemGrant(g.credential, {})).toEqual({ ok: false, error: "invalid_grant" });
    expect(c.redeemGrant(g.credential, { jkt: "x".repeat(43) })).toEqual({ ok: false, error: "invalid_grant" });
    expect(c.redeemGrant(g.credential, { jkt: "k".repeat(43) })).toMatchObject({ ok: true });
    // connect codes never show among the pairing links
    expect(c.accessSnapshot(all).pairingLinks.some((l) => l.id === g.link.id)).toBe(false);
  });
});

describe("client sessions", () => {
  it("Bearer lasts 30 days and DPoP 1 hour, never extended by use", () => {
    const now = Date.now();
    const b = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" }, now });
    expect(b.row.expiresAt - now).toBe(30 * 24 * 3600_000);
    expect(b.token).toMatch(c.TOKEN_RE);
    const d = c.issueSession({ subject: "admin", scopes: ["read"], jkt: "j".repeat(43), client: { deviceType: "mobile" }, now });
    expect(d.row.expiresAt - now).toBe(3600_000);
    expect(d.row.method).toBe("dpop-access-token");
    c.touchSession(b.row, now + 10 * 60_000);
    expect(b.row.expiresAt - now).toBe(30 * 24 * 3600_000);
    expect(c.resolveToken(b.token, now + 30 * 24 * 3600_000)).toEqual({ ok: false, code: "SESSION_EXPIRED" });
    expect(c.resolveToken("cts_" + "A".repeat(43))).toEqual({ ok: false, code: "INVALID_TOKEN" });
  });

  it("write lastConnectedAt at most once a minute", () => {
    const now = Date.now();
    const s = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" }, now });
    c.touchSession(s.row, now);
    c.touchSession(s.row, now + 30_000);
    expect(s.row.lastConnectedAt).toBe(now);
    c.touchSession(s.row, now + 61_000);
    expect(s.row.lastConnectedAt).toBe(now + 61_000);
  });

  it("a revoke marks the row, ends its open lines at once and drops it from the list", () => {
    const s = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" } });
    let ended = 0;
    c.holdLine(s.row.id, () => ended++);
    expect(c.accessSnapshot(all).clientSessions.find((x) => x.sessionId === s.row.id)?.connected).toBe(true);
    expect(c.revokeSession(s.row.id, all)).toBe(true);
    expect(ended).toBe(1);
    expect(c.resolveToken(s.token)).toEqual({ ok: false, code: "SESSION_REVOKED" });
    expect(c.accessSnapshot(all).clientSessions.some((x) => x.sessionId === s.row.id)).toBe(false);
  });

  it("stay listed past expiry while a line is open; listings never carry a token or a hash", () => {
    const s = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" }, jkt: "j".repeat(43) });
    const later = Date.now() + 2 * 3600_000; // past its hour
    expect(c.accessSnapshot(all, undefined, later).clientSessions.some((x) => x.sessionId === s.row.id)).toBe(false);
    const release = c.holdLine(s.row.id, () => {});
    const listed = c.accessSnapshot(all, s.row.id, later);
    expect(listed.clientSessions.find((x) => x.sessionId === s.row.id)).toMatchObject({ connected: true, current: true });
    expect(JSON.stringify(listed)).not.toContain(s.token);
    expect(JSON.stringify(listed)).not.toContain(s.row.hash);
    release();
  });

  it("revoke-others keeps the caller's own and only touches what it may", () => {
    const mine = c.issueSession({ subject: "sam", scopes: ["read"], client: { deviceType: "mobile" } });
    const other = c.issueSession({ subject: "sam", scopes: ["read"], client: { deviceType: "tablet" } });
    const someoneElse = c.issueSession({ subject: "kim", scopes: ["read"], client: { deviceType: "mobile" } });
    expect(c.revokeOthers(mine.row.id, (s) => s === "sam")).toBe(1);
    expect(c.resolveToken(mine.token).ok).toBe(true);
    expect(c.resolveToken(other.token)).toEqual({ ok: false, code: "SESSION_REVOKED" });
    expect(c.resolveToken(someoneElse.token).ok).toBe(true);
  });

  it("announce every change with a rising revision", () => {
    const got: string[] = [];
    const off = c.onAccessChange((e, rev) => got.push(`${rev > 0}:${e.type}`));
    const g = c.createGrant({ kind: "pairing", subject: "admin", scopes: c.STANDARD });
    c.redeemGrant(g.credential, {});
    c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" } });
    off();
    expect(got).toEqual(["true:pairingLinkUpserted", "true:pairingLinkRemoved", "true:clientUpserted"]);
  });
});

describe("the file is written only when something changed", () => {
  const file = () => path.join(process.env.DATA_DIR!, "clients.json");
  const stamp = () => {
    const st = statSync(file());
    return `${st.ino}:${st.mtimeMs}`;
  };

  it("a redeem that spends nothing leaves the file as it was", () => {
    const g = c.createGrant({ kind: "connect", subject: "admin", scopes: c.READ_ONLY, jkt: "k".repeat(43) });
    const before = stamp();
    expect(c.redeemGrant("ZZZZZZZZZZZZ", {})).toEqual({ ok: false, error: "invalid_grant" });
    expect(c.redeemGrant(g.credential, { jkt: "x".repeat(43) })).toEqual({ ok: false, error: "invalid_grant" });
    expect(c.redeemGrant(g.credential, { jkt: "k".repeat(43), requested: ["write"] })).toEqual({ ok: false, error: "invalid_scope" });
    expect(stamp()).toBe(before);
    expect(c.redeemGrant(g.credential, { jkt: "k".repeat(43) })).toMatchObject({ ok: true });
    expect(stamp()).not.toBe(before);
  });

  it("lastConnectedAt is kept in memory and written for every session at once, surviving a re-read meanwhile", () => {
    const now = Date.now();
    const a = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" }, now });
    const b = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "tablet" }, now });
    const before = stamp();
    c.touchSession(a.row, now + 1);
    c.touchSession(b.row, now + 2);
    expect(stamp()).toBe(before); // a request never writes
    // another write re-reads the file: the touches still count
    c.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"] });
    const listed = (id: string) => c.accessSnapshot(all).clientSessions.find((x) => x.sessionId === id)?.lastConnectedAt;
    expect(listed(a.row.id)).toBe(new Date(now + 1).toISOString());
    c.flushTouches();
    const onDisk = JSON.parse(readFileSync(file(), "utf8")).sessions as { id: string; lastConnectedAt: number | null }[];
    expect(onDisk.find((r) => r.id === a.row.id)?.lastConnectedAt).toBe(now + 1);
    expect(onDisk.find((r) => r.id === b.row.id)?.lastConnectedAt).toBe(now + 2);
    const flushed = stamp();
    c.flushTouches(); // nothing new: no write
    expect(stamp()).toBe(flushed);
  });

  it("a token is found by its hash, not by going through every session", () => {
    const tokens = Array.from({ length: 20 }, () => c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" } }).token);
    c.resolveToken(tokens[0]); // the index is built once
    const find = vi.spyOn(Array.prototype, "find");
    try {
      for (const t of tokens) expect(c.resolveToken(t).ok).toBe(true);
      expect(find).not.toHaveBeenCalled();
    } finally {
      find.mockRestore();
    }
    // a session issued after the index was built is found too
    const late = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" } });
    expect(c.resolveToken(late.token).ok).toBe(true);
  });
});

describe("two servers on one file (the no-downtime swap)", () => {
  it("see each other's revokes and issues, and spend a code once", async () => {
    vi.resetModules();
    const b = await import("./clients"); // a second store, as the other process holds it
    const one = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" } });
    expect(b.resolveToken(one.token).ok).toBe(true);
    c.revokeSession(one.row.id, all);
    expect(b.resolveToken(one.token)).toEqual({ ok: false, code: "SESSION_REVOKED" });
    // a later write by B keeps A's revoke
    b.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"] });
    expect(c.resolveToken(one.token)).toEqual({ ok: false, code: "SESSION_REVOKED" });
    // one code, redeemed by both: it works once
    const { credential } = b.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"] });
    c.resolveToken(one.token); // A has read the file with the code in it
    const results = [c.redeemGrant(credential, {}), b.redeemGrant(credential, {})];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    // a session issued by B is kept through a write by A
    const two = b.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" } });
    c.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"] });
    expect(b.resolveToken(two.token).ok).toBe(true);
    expect(c.resolveToken(two.token).ok).toBe(true);
  });

  it("a lock left by a server that died is cleared; the file is never written without it", () => {
    const file = path.join(process.env.DATA_DIR!, "clients.json");
    const lock = `${file}.lock`;
    writeFileSync(lock, "");
    const old = (Date.now() - c.LOCK_STALE_MS - 1000) / 1000;
    utimesSync(lock, old, old);
    c.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"] });
    expect(existsSync(lock)).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf8")).grants.length).toBeGreaterThan(0);
  });

  it("a change waits for the other server's lock a moment, never seconds, while it blocks every request", () => {
    const lock = path.join(process.env.DATA_DIR!, "clients.json.lock");
    writeFileSync(lock, ""); // fresh: held by a live server
    const t = Date.now();
    try {
      expect(() => c.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"] })).toThrow(/stayed locked/);
      expect(Date.now() - t).toBeLessThan(c.LOCK_WAIT_MS + 500);
    } finally {
      rmSync(lock, { force: true });
    }
  });

  it("stale-lock takeover is atomic: at most one waiter clears a stale lock and a fresh lock is never removed", async () => {
    const { Worker } = await import("node:worker_threads");
    const { pathToFileURL } = await import("node:url");
    const scratch = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "clients-stale-"));
    try {
      const lock = path.join(scratch, "clients.json.lock");
      const reap = `${lock}.reap`;
      const old = (Date.now() - c.LOCK_STALE_MS - 1000) / 1000;

      // Fresh lock is never cleared
      writeFileSync(lock, "");
      expect(c.clearStaleLock(lock)).toBe(false);
      expect(existsSync(lock)).toBe(true);

      // While another waiter holds `.reap`, a concurrent waiter leaves the lock untouched
      utimesSync(lock, old, old);
      writeFileSync(reap, "");
      expect(c.clearStaleLock(lock)).toBe(false);
      expect(existsSync(lock)).toBe(true);

      // A stale `.reap` left by a dead waiter is cleaned up so a later attempt can clear the stale lock
      utimesSync(reap, old, old);
      expect(c.clearStaleLock(lock)).toBe(false);
      expect(existsSync(reap)).toBe(false);
      expect(c.clearStaleLock(lock)).toBe(true);
      expect(existsSync(lock)).toBe(false);
      expect(existsSync(reap)).toBe(false);

      // Concurrent worker threads racing on the exact same stale lock:
      // 1) Exactly one worker clears the stale lock via clearStaleLock
      writeFileSync(lock, "");
      utimesSync(lock, old, old);
      const clientsUrl = pathToFileURL(path.resolve(import.meta.dirname, "clients.ts")).href;
      const barrier = new Int32Array(new SharedArrayBuffer(4));
      const count = 4;
      const workerCode = `
        import { parentPort, workerData } from "node:worker_threads";
        const { register } = await import(workerData.tsxApiUrl);
        register();
        process.env.DATA_DIR = workerData.dir;
        const mod = await import(workerData.clientsUrl);
        const view = new Int32Array(workerData.barrier);
        Atomics.add(view, 0, 1);
        while (Atomics.load(view, 0) < workerData.count) { /* spin to synchronize start */ }
        if (workerData.mode === "clear") {
          parentPort.postMessage(mod.clearStaleLock(workerData.lock));
        } else {
          const g = mod.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"], label: workerData.label });
          parentPort.postMessage(g.link.id);
        }
      `;
      const { createRequire } = await import("node:module");
      const tsxApiUrl = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href;
      const runWorker = (workerData: Record<string, unknown>) =>
        new Promise<unknown>((resolve, reject) => {
          const w = new Worker(workerCode, {
            eval: true,
            workerData: { ...workerData, tsxApiUrl },
          });
          w.on("message", resolve);
          w.on("error", reject);
          w.on("exit", (code) => {
            if (code !== 0) reject(new Error(`worker exited ${code}`));
          });
        });

      const clearedResults = (await Promise.all(
        Array.from({ length: count }, () =>
          runWorker({ dir: scratch, clientsUrl, barrier: barrier.buffer, count, lock, mode: "clear" }),
        ),
      )) as boolean[];
      expect(clearedResults.filter(Boolean)).toHaveLength(1);
      expect(existsSync(lock)).toBe(false);
      expect(existsSync(reap)).toBe(false);

      // 2) Concurrent createGrant calls racing on a stale lock preserve all writes without lost updates
      writeFileSync(lock, "");
      utimesSync(lock, old, old);
      const barrier2 = new Int32Array(new SharedArrayBuffer(4));
      const grantIds = (await Promise.all(
        Array.from({ length: count }, (_, i) =>
          runWorker({ dir: scratch, clientsUrl, barrier: barrier2.buffer, count, lock, mode: "grant", label: `w-${i}` }),
        ),
      )) as string[];
      const saved = JSON.parse(readFileSync(path.join(scratch, "clients.json"), "utf8")) as { grants: { id: string }[] };
      expect(saved.grants.map((g) => g.id).sort()).toEqual([...grantIds].sort());
      expect(existsSync(lock)).toBe(false);
      expect(existsSync(reap)).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("an account's password change, sign-out or deletion signs out all its devices and drops its codes", () => {
    const mine = c.issueSession({ subject: "tiny-only", scopes: ["read"], client: { deviceType: "mobile" } });
    const other = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" } });
    const { credential } = c.createGrant({ kind: "pairing", subject: "tiny-only", scopes: ["read"] });
    let ended = 0;
    c.holdLine(mine.row.id, () => ended++);
    expect(c.revokeAccount("tiny-only")).toBe(1);
    expect(ended).toBe(1);
    expect(c.resolveToken(mine.token)).toEqual({ ok: false, code: "SESSION_REVOKED" });
    expect(c.resolveToken(other.token).ok).toBe(true);
    expect(c.redeemGrant(credential, {})).toEqual({ ok: false, error: "invalid_grant" });
  });
});
