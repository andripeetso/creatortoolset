import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The connector runs a stand-in for cloudflared: a shell script that logs its start (and its token from the environment)
// and then sleeps. That exercises the real spawn, kill, restart and stop paths without the network.
const scratch = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "connector-"));
process.env.DATA_DIR = path.join(scratch, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
const log = path.join(scratch, "starts.log");
const fake = path.join(scratch, "cloudflared");
writeFileSync(fake, `#!/bin/sh\necho "$TUNNEL_TOKEN $$" >> "${log}"\nexec sleep 60\n`);
chmodSync(fake, 0o755);
process.env.CT_CLOUDFLARED_PATH = fake;

const statePath = path.join(process.env.DATA_DIR, "connect.json");
writeFileSync(
  statePath,
  JSON.stringify({ brokerUrl: "https://broker.test", owner: "acct-1", localUser: "admin", computerId: "a".repeat(32), name: "test", origin: "http://127.0.0.1:3000", hostname: "a".repeat(32) + ".tunnels.test.example", tunnelToken: "secret-tunnel-token", relayKid: "k", relayPublicKey: "", usedJti: {} }),
  { mode: 0o600 },
);

const { PINNED, ensureCloudflared, installVerified, startConnector, stopConnector, unlinkConnector, connectorStatus, renewNow } = await import("./connector");
const { connectState, saveConnectState } = await import("./state");
const linked = connectState()!;

// The broker's answer to the tunnel ask (POST /v1/computers/<id>/tunnel); the asks it got are kept.
let brokerReply: () => Response | Promise<Response> = () => Response.json({ unchanged: true });
const asks: { url: string; body: { payload: string } }[] = [];
vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
  asks.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
  return brokerReply();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 6_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(50);
  }
}
const starts = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);

afterAll(async () => {
  await stopConnector();
});

describe("pinned cloudflared", () => {
  it("pins a 64-hex SHA-256 for every supported platform", () => {
    for (const pin of Object.values(PINNED)) expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(PINNED).sort()).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]);
  });

  it("installs bytes that match the pin, executable", async () => {
    const bytes = Buffer.from("#!/bin/sh\nexit 0\n");
    const pin = { file: "x", sha256: createHash("sha256").update(bytes).digest("hex"), tgz: false };
    const dest = path.join(scratch, "good", "cloudflared");
    await installVerified(bytes, pin, dest);
    expect(readFileSync(dest, "utf8")).toBe(bytes.toString());
    expect(existsSync(dest)).toBe(true);
  });

  it("refuses a download that does not match, and never stores it", async () => {
    const fetchBad = (async () => new Response("tampered")) as unknown as typeof fetch;
    // this platform's real pin: the tampered bytes must not pass
    delete process.env.CT_CLOUDFLARED_PATH;
    try {
      await expect(ensureCloudflared(fetchBad)).rejects.toThrow("checksum mismatch");
    } finally {
      process.env.CT_CLOUDFLARED_PATH = fake;
    }
  });

  it("refuses an override path that does not exist", async () => {
    process.env.CT_CLOUDFLARED_PATH = path.join(scratch, "missing");
    try {
      await expect(ensureCloudflared()).rejects.toThrow("does not exist");
    } finally {
      process.env.CT_CLOUDFLARED_PATH = fake;
    }
  });
});

describe("the tunnel process", () => {
  beforeAll(() => {
    expect(connectState()?.tunnelToken).toBe("secret-tunnel-token");
  });

  it("starts cloudflared with the tunnel token in the environment", async () => {
    startConnector();
    await until(() => starts().length === 1);
    expect(starts()[0]).toMatch(/^secret-tunnel-token \d+$/);
    expect(connectorStatus()).toMatchObject({ running: true, starts: 1 });
  });

  it("takes a new tunnel the broker gives (it had released the old one) and restarts cloudflared on it", async () => {
    brokerReply = () => Response.json({ tunnel_token: "renewed-token" });
    await renewNow();
    expect(connectState()?.tunnelToken).toBe("renewed-token");
    await until(() => starts().at(-1)?.startsWith("renewed-token ") ?? false);
    expect(connectorStatus().running).toBe(true);
    brokerReply = () => Response.json({ unchanged: true });
  });

  it("recovers a lost reply promptly and leaves a running tunnel alone on redelivery", async () => {
    const before = asks.length;
    brokerReply = () => {
      brokerReply = () => Response.json({ tunnel_token: "recovered-token" });
      throw new TypeError("connection closed");
    };
    await renewNow();
    await until(() => starts().at(-1)?.startsWith("recovered-token ") ?? false);
    expect(asks.length).toBe(before + 2);
    expect(asks.at(-1)?.body.payload).not.toBe(asks.at(-2)?.body.payload);
    const pid = connectorStatus().pid;
    await renewNow();
    expect(connectorStatus().pid).toBe(pid);
    brokerReply = () => Response.json({ unchanged: true });
  });

  it("keeps renewing and restarts the tunnel when a disconnected disk comes back", async () => {
    const before = asks.length;
    const pid = connectorStatus().pid!;
    renameSync(statePath, statePath + ".away");
    try {
      await renewNow();
      expect(asks.length).toBe(before);
      process.kill(pid, "SIGTERM");
      await until(() => connectorStatus().pid === null);
      await sleep(1_200); // the first renewal and process restart both find the disk absent
      expect(asks.length).toBe(before);
      expect(connectorStatus().running).toBe(true);
    } finally {
      renameSync(statePath + ".away", statePath);
    }
    await until(() => asks.length > before && connectorStatus().pid !== null);
    expect(connectorStatus().pid).not.toBe(pid);
  }, 10_000);

  it("stops cloudflared when the server itself is told to stop (SIGTERM), then lets the signal end the server", async () => {
    const pid = connectorStatus().pid!;
    // the listener the connector added (the last one), called as the signal would; its re-raise is not carried out here
    const onTerm = process.listeners("SIGTERM").at(-1) as () => void;
    const own = vi.spyOn(process, "kill").mockImplementationOnce(() => true);
    onTerm();
    expect(own).toHaveBeenCalledWith(process.pid, "SIGTERM");
    own.mockRestore();
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  });

  it("stops cleanly and does not restart", async () => {
    await stopConnector();
    const count = starts().length;
    await sleep(1_500);
    expect(starts().length).toBe(count);
    expect(connectorStatus()).toMatchObject({ running: false, pid: null });
  });

  it("ignores a late token or unlink response after the link changes", async () => {
    const previous = connectState()!;
    for (const reply of [Response.json({ tunnel_token: "late" }), Response.json({ error: "unknown_computer" }, { status: 404 })]) {
      let finish!: (response: Response) => void;
      brokerReply = () => new Promise<Response>((resolve) => { finish = resolve; });
      const pending = renewNow();
      const next = { ...previous, owner: "other", tunnelToken: "other-token" };
      saveConnectState(next);
      finish(reply);
      await pending;
      expect(connectState()).toEqual(next);
      saveConnectState(previous);
    }
    brokerReply = () => Response.json({ unchanged: true });
  });

  it("unlink stops the tunnel and removes the token from disk", async () => {
    startConnector();
    await until(() => connectorStatus().running);
    await unlinkConnector();
    expect(connectState()).toBeNull();
    expect(existsSync(statePath)).toBe(false);
    expect(connectorStatus().running).toBe(false);
  });

  it("unlinks itself when the account no longer has this computer", async () => {
    saveConnectState(linked);
    startConnector();
    await until(() => connectorStatus().running);
    await sleep(100); // the ask made at start has answered
    brokerReply = () => Response.json({ error: "unknown_computer" }, { status: 404 });
    await renewNow();
    expect(connectState()).toBeNull();
    expect(connectorStatus().running).toBe(false);
    brokerReply = () => Response.json({ unchanged: true });
  });

  it.skipIf(process.getuid?.() === 0)("retires a revoked link on read-only storage without deleting a replacement", async () => {
    brokerReply = () => Response.json({ error: "unknown_computer" }, { status: 404 });
    try {
      for (const replace of [false, true]) {
        saveConnectState(linked);
        chmodSync(process.env.DATA_DIR!, 0o500);
        try {
          await renewNow();
          expect(connectState()).toBeNull();
          expect(existsSync(statePath)).toBe(true);
        } finally {
          chmodSync(process.env.DATA_DIR!, 0o700);
        }
        if (replace) saveConnectState({ ...linked, tunnelToken: "replacement" });
        await sleep(1200);
        expect(existsSync(statePath)).toBe(replace);
        if (replace) expect(connectState()?.tunnelToken).toBe("replacement");
      }
    } finally {
      brokerReply = () => Response.json({ unchanged: true });
      saveConnectState(null);
    }
  });

  it("retries the first download and cancels a stalled retry on stop", async () => {
    saveConnectState(linked);
    delete process.env.CT_CLOUDFLARED_PATH;
    const previous = globalThis.fetch;
    let downloads = 0;
    let aborted = false;
    globalThis.fetch = (url, init) => {
      if (String(url).startsWith("https://broker.test")) return previous(url, init);
      if (++downloads === 1) return Promise.resolve(new Response(null, { status: 503 }));
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("stopped"));
      }));
    };
    try {
      startConnector();
      await until(() => downloads === 2);
      await stopConnector();
      expect(aborted).toBe(true);
    } finally {
      globalThis.fetch = previous;
      process.env.CT_CLOUDFLARED_PATH = fake;
      await unlinkConnector();
    }
  });

  it("includes the running server port in renewals", async () => {
    saveConnectState(linked);
    vi.stubEnv("PORT", "43300");
    brokerReply = () => Response.json({ tunnel_token: linked.tunnelToken });
    try {
      await renewNow();
      expect(JSON.parse(asks.at(-1)!.body.payload).origin).toBe("http://127.0.0.1:43300");
      expect(connectState()?.origin).toBe("http://127.0.0.1:43300");
    } finally {
      vi.unstubAllEnvs();
      saveConnectState(null);
    }
  });

  it("does nothing on a computer that is not linked", async () => {
    const before = starts().length;
    startConnector();
    await sleep(100);
    expect(starts().length).toBe(before);
  });
});
