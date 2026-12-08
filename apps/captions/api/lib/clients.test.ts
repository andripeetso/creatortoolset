import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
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

  it("work once, within 5 minutes, and the database never holds the code", () => {
    const now = Date.now();
    const a = c.createGrant({ kind: "pairing", subject: "admin", scopes: c.STANDARD, label: "iPad", now });
    expect(Date.parse(a.link.expiresAt) - now).toBe(5 * 60_000);
    const dbPath = path.join(process.env.DATA_DIR!, "clients.db");
    expect(readFileSync(dbPath, "latin1")).not.toContain(a.credential);
    if (existsSync(`${dbPath}-wal`)) expect(readFileSync(`${dbPath}-wal`, "latin1")).not.toContain(a.credential);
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

describe("the store is written only when something changed", () => {
  const dbPath = () => path.join(process.env.DATA_DIR!, "clients.db");
  const stamp = () => {
    const parts: string[] = [];
    for (const p of [dbPath(), `${dbPath()}-wal`]) {
      try {
        const st = statSync(p);
        parts.push(`${st.ino}:${st.mtimeMs}:${st.size}`);
      } catch {
        parts.push("none");
      }
    }
    return parts.join("|");
  };

  it("a redeem that spends nothing leaves the database as it was", () => {
    const g = c.createGrant({ kind: "connect", subject: "admin", scopes: c.READ_ONLY, jkt: "k".repeat(43) });
    const before = stamp();
    expect(c.redeemGrant("ZZZZZZZZZZZZ", {})).toEqual({ ok: false, error: "invalid_grant" });
    expect(c.redeemGrant(g.credential, { jkt: "x".repeat(43) })).toEqual({ ok: false, error: "invalid_grant" });
    expect(c.redeemGrant(g.credential, { jkt: "k".repeat(43), requested: ["write"] })).toEqual({ ok: false, error: "invalid_scope" });
    expect(stamp()).toBe(before);
    expect(c.redeemGrant(g.credential, { jkt: "k".repeat(43) })).toMatchObject({ ok: true });
    expect(stamp()).not.toBe(before);
  });

  it("lastConnectedAt is kept in memory and written for every session at once, surviving other writes meanwhile", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const now = Date.now();
    const a = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" }, now });
    const b = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "tablet" }, now });
    const before = stamp();
    c.touchSession(a.row, now + 1);
    c.touchSession(b.row, now + 2);
    expect(stamp()).toBe(before); // a request never writes
    // another write happens: the in-memory touches still count
    c.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"] });
    const listed = (id: string) => c.accessSnapshot(all).clientSessions.find((x) => x.sessionId === id)?.lastConnectedAt;
    expect(listed(a.row.id)).toBe(new Date(now + 1).toISOString());
    c.flushTouches();
    const inspect = new DatabaseSync(dbPath());
    try {
      const rowA = inspect.prepare("SELECT last_connected_at FROM sessions WHERE id = ?").get(a.row.id) as { last_connected_at: number | null };
      const rowB = inspect.prepare("SELECT last_connected_at FROM sessions WHERE id = ?").get(b.row.id) as { last_connected_at: number | null };
      expect(rowA.last_connected_at).toBe(now + 1);
      expect(rowB.last_connected_at).toBe(now + 2);
    } finally {
      inspect.close();
    }
    const flushed = stamp();
    c.flushTouches(); // nothing new: no write
    expect(stamp()).toBe(flushed);
  });

  it("a token is found by its hash index, not by scanning every session", () => {
    const tokens = Array.from({ length: 20 }, () => c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" } }).token);
    c.resolveToken(tokens[0]);
    const find = vi.spyOn(Array.prototype, "find");
    try {
      for (const t of tokens) expect(c.resolveToken(t).ok).toBe(true);
      expect(find).not.toHaveBeenCalled();
    } finally {
      find.mockRestore();
    }
    const late = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" } });
    expect(c.resolveToken(late.token).ok).toBe(true);
  });
});

describe("SQLite migration from legacy clients.json and parity", () => {
  it("atomically migrates legacy clients.json grants and sessions into WAL SQLite and creates clients.json.bak", async () => {
    const { createHash } = await import("node:crypto");
    const { DatabaseSync } = await import("node:sqlite");
    const scratch = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "clients-migrate-"));
    const prevDataDir = process.env.DATA_DIR;
    try {
      const now = Date.now();
      const legacyCode = "23456789ABCD";
      const legacyToken = `cts_${"m".repeat(43)}`;
      const revokedToken = `cts_${"r".repeat(43)}`;
      const sha = (s: string) => createHash("sha256").update(s).digest("hex");
      const legacyPayload = {
        grants: [
          {
            id: "pl_legacy_1",
            hash: sha(legacyCode),
            kind: "pairing",
            subject: "tinyacrobatics",
            label: "Legacy Phone",
            scopes: ["read", "write"],
            deviceType: "mobile",
            createdAt: now - 1000,
            expiresAt: now + 300_000,
          },
        ],
        sessions: [
          {
            id: "cs_legacy_1",
            hash: sha(legacyToken),
            subject: "tinyacrobatics",
            scopes: ["read", "write", "access"],
            method: "bearer-access-token",
            client: { label: "Legacy iPhone", deviceType: "mobile", os: "iOS" },
            issuedAt: now - 5000,
            expiresAt: now + 3600_000,
            lastConnectedAt: now - 1000,
            revokedAt: null,
          },
          {
            id: "cs_legacy_revoked",
            hash: sha(revokedToken),
            subject: "tinyacrobatics",
            scopes: ["read"],
            method: "bearer-access-token",
            client: { deviceType: "tablet" },
            issuedAt: now - 5000,
            expiresAt: now + 3600_000,
            lastConnectedAt: null,
            revokedAt: now - 500,
          },
        ],
      };
      const jsonPath = path.join(scratch, "clients.json");
      const bakPath = path.join(scratch, "clients.json.bak");
      const dbPath = path.join(scratch, "clients.db");
      writeFileSync(jsonPath, JSON.stringify(legacyPayload), { mode: 0o600 });

      process.env.DATA_DIR = scratch;
      vi.resetModules();
      const m = await import("./clients");
      try {
        // Legacy session resolves with full parity
        const resolved = m.resolveToken(legacyToken, now);
        expect(resolved).toMatchObject({
          ok: true,
          row: {
            id: "cs_legacy_1",
            subject: "tinyacrobatics",
            scopes: ["read", "write", "access"],
            method: "bearer-access-token",
            lastConnectedAt: now - 1000,
            client: { label: "Legacy iPhone", deviceType: "mobile", os: "iOS" },
          },
        });
        expect(m.resolveToken(revokedToken, now)).toEqual({ ok: false, code: "SESSION_REVOKED" });
        expect(m.sessionById("cs_legacy_1")?.subject).toBe("tinyacrobatics");

        // Legacy JSON was atomically renamed to .json.bak and SQLite runs in WAL mode with 0600 permissions
        expect(existsSync(jsonPath)).toBe(false);
        expect(existsSync(bakPath)).toBe(true);
        expect(JSON.parse(readFileSync(bakPath, "utf8"))).toEqual(legacyPayload);
        expect(existsSync(dbPath)).toBe(true);
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);

        const inspect = new DatabaseSync(dbPath);
        try {
          const mode = inspect.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
          expect(mode.journal_mode.toLowerCase()).toBe("wal");
        } finally {
          inspect.close();
        }

        // Legacy grant is listed and redeemable once
        expect(m.accessSnapshot(all, undefined, now).pairingLinks.map((l) => l.id)).toContain("pl_legacy_1");
        const redeemed = m.redeemGrant(legacyCode, { now });
        expect(redeemed).toMatchObject({ ok: true, scopes: ["read", "write"], grant: { id: "pl_legacy_1", label: "Legacy Phone" } });
        expect(m.redeemGrant(legacyCode, { now })).toEqual({ ok: false, error: "invalid_grant" });
      } finally {
        m.resetClientsForTest();
      }
    } finally {
      process.env.DATA_DIR = prevDataDir;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("two servers on one database (the no-downtime swap)", () => {
  it("see each other's revokes and issues, and spend a code once", async () => {
    vi.resetModules();
    const b = await import("./clients"); // a second store, as the other process holds it
    try {
      const one = c.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" } });
      expect(b.resolveToken(one.token).ok).toBe(true);
      c.revokeSession(one.row.id, all);
      expect(b.resolveToken(one.token)).toEqual({ ok: false, code: "SESSION_REVOKED" });
      // a later write by B keeps A's revoke
      b.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"] });
      expect(c.resolveToken(one.token)).toEqual({ ok: false, code: "SESSION_REVOKED" });
      // one code, redeemed by both: it works once
      const { credential } = b.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"] });
      c.resolveToken(one.token);
      const results = [c.redeemGrant(credential, {}), b.redeemGrant(credential, {})];
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      // a session issued by B is kept through a write by A
      const two = b.issueSession({ subject: "admin", scopes: ["read"], client: { deviceType: "mobile" } });
      c.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"] });
      expect(b.resolveToken(two.token).ok).toBe(true);
      expect(c.resolveToken(two.token).ok).toBe(true);
    } finally {
      b.resetClientsForTest();
    }
  });

  it("concurrent worker writes to SQLite preserve all grants without lost updates", async () => {
    const { Worker } = await import("node:worker_threads");
    const { pathToFileURL } = await import("node:url");
    const { DatabaseSync } = await import("node:sqlite");
    const scratch = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "clients-concurrent-"));
    try {
      const clientsUrl = pathToFileURL(path.resolve(import.meta.dirname, "clients.ts")).href;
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
        const g = mod.createGrant({ kind: "pairing", subject: "admin", scopes: ["read"], label: workerData.label });
        mod.resetClientsForTest();
        parentPort.postMessage(g.link.id);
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

      const barrier = new Int32Array(new SharedArrayBuffer(4));
      const grantIds = (await Promise.all(
        Array.from({ length: count }, (_, i) =>
          runWorker({ dir: scratch, clientsUrl, barrier: barrier.buffer, count, label: `w-${i}` }),
        ),
      )) as string[];
      const inspect = new DatabaseSync(path.join(scratch, "clients.db"));
      try {
        const rows = inspect.prepare("SELECT id FROM grants").all() as { id: string }[];
        expect(rows.map((g) => g.id).sort()).toEqual([...grantIds].sort());
      } finally {
        inspect.close();
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("migrates legacy clients.json rows with omitted optional fields and does not resurrect spent grants or revoked sessions on restart", async () => {
    const { createHash, randomBytes } = await import("node:crypto");
    const scratch = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "clients-migrate-"));
    const prevDir = process.env.DATA_DIR;
    try {
      const now = Date.now();
      const rawGrantCred = "23456789ABCD";
      const grantHash = createHash("sha256").update(rawGrantCred).digest("hex");
      const rawSessionToken = `cts_${randomBytes(32).toString("base64url")}`;
      const sessionHash = createHash("sha256").update(rawSessionToken).digest("hex");

      // Legacy JSON with omitted lastConnectedAt/revokedAt/jkt/scopes/client on session, plus malformed entries
      const legacyPath = path.join(scratch, "clients.json");
      writeFileSync(
        legacyPath,
        JSON.stringify({
          v: 1,
          grants: [
            {
              id: "g_legacy",
              kind: "pairing",
              hash: grantHash,
              subject: "admin",
              scopes: ["read"],
              createdAt: now - 1000,
              expiresAt: now + 60_000,
            },
            { id: "g_bad", kind: "pairing" }, // malformed, skipped safely
          ],
          sessions: [
            {
              id: "s_legacy",
              hash: sessionHash,
              subject: "admin",
              method: "bearer-access-token",
              issuedAt: now - 5000,
              expiresAt: now + 60_000,
              // lastConnectedAt, revokedAt, jkt, scopes, client all omitted
            },
            { id: "s_bad" }, // malformed, skipped safely
          ],
        }),
      );

      process.env.DATA_DIR = scratch;
      vi.resetModules();
      const m = await import("./clients");
      try {
        // First read triggers one-time migration
        const resolved = m.resolveToken(rawSessionToken, now);
        expect(resolved).toMatchObject({ ok: true, row: { id: "s_legacy", subject: "admin" } });
        const redeemed = m.redeemGrant(rawGrantCred, { now });
        expect(redeemed).toMatchObject({ ok: true, grant: { id: "g_legacy", subject: "admin" } });
        expect(m.revokeSession("s_legacy", all)).toBe(true);

        // Even if legacy clients.json remains on disk (e.g. rename failed or restored), restart never resurrects them
        writeFileSync(
          legacyPath,
          JSON.stringify({
            v: 1,
            grants: [
              {
                id: "g_legacy",
                kind: "pairing",
                hash: grantHash,
                subject: "admin",
                scopes: ["read"],
                createdAt: now - 1000,
                expiresAt: now + 60_000,
              },
            ],
            sessions: [
              {
                id: "s_legacy",
                hash: sessionHash,
                subject: "admin",
                method: "bearer-access-token",
                issuedAt: now - 5000,
                expiresAt: now + 60_000,
              },
            ],
          }),
        );
        m.resetClientsForTest();
        expect(m.redeemGrant(rawGrantCred, { now: now + 1000 })).toEqual({ ok: false, error: "invalid_grant" });
        expect(m.resolveToken(rawSessionToken, now + 1000)).toEqual({ ok: false, code: "SESSION_REVOKED" });
      } finally {
        m.resetClientsForTest();
      }
    } finally {
      process.env.DATA_DIR = prevDir;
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

  it("recognizes extended SQLite busy/locked error codes when retrying", () => {
    expect(c.isSqliteBusy({ errcode: 5 })).toBe(true); // SQLITE_BUSY
    expect(c.isSqliteBusy({ errcode: 6 })).toBe(true); // SQLITE_LOCKED
    expect(c.isSqliteBusy({ errcode: 261 })).toBe(true); // SQLITE_BUSY_RECOVERY (5 | 1<<8)
    expect(c.isSqliteBusy({ errcode: 517 })).toBe(true); // SQLITE_BUSY_SNAPSHOT (5 | 2<<8)
    expect(c.isSqliteBusy({ errcode: 262 })).toBe(true); // SQLITE_LOCKED_SHAREDCACHE (6 | 1<<8)
    expect(c.isSqliteBusy({ errcode: 1 })).toBe(false); // SQLITE_ERROR
    expect(c.isSqliteBusy({ errcode: 19 })).toBe(false); // SQLITE_CONSTRAINT
    expect(c.isSqliteBusy({ errcode: 257 })).toBe(false); // 1 | 1<<8
    expect(c.isSqliteBusy({ message: "database is locked" })).toBe(true);
    expect(c.isSqliteBusy(null)).toBe(false);
  });

  it("withBusyRetry retries transient SQLITE_BUSY errors and immediately rethrows non-busy errors", () => {
    let busyCalls = 0;
    const result = c.withBusyRetry(() => {
      busyCalls++;
      if (busyCalls < 3) throw Object.assign(new Error("database is locked"), { errcode: 5 });
      return "ok";
    });
    expect(result).toBe("ok");
    expect(busyCalls).toBe(3);

    let constraintCalls = 0;
    expect(() =>
      c.withBusyRetry(() => {
        constraintCalls++;
        throw Object.assign(new Error("UNIQUE constraint failed"), { errcode: 19 });
      }),
    ).toThrow("UNIQUE constraint failed");
    expect(constraintCalls).toBe(1);
  });
});

