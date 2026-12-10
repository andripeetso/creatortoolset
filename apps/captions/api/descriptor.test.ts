import { mkdtempSync } from "node:fs";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "descriptor-"));
process.env.APP_SECRET = "local-sign-in-test-secret";

const app = (await import("./boot")).default;
const { allowedPeer, endpoints, tailnetAddress } = await import("./descriptor");
const { computerKey } = await import("./connect/keys");

afterEach(() => vi.unstubAllEnvs());

describe("the public descriptor", () => {
  it("names this server by its key id, with no sign-in", async () => {
    const r = await app.request("http://localhost/.well-known/creator-toolset/server");
    expect(r.status).toBe(200);
    const d = (await r.json()) as { serverId: string; platform: string };
    expect(d).toMatchObject({ serverId: computerKey().id, protocol: 1, capabilities: { pairing: true, dpop: true, connect: false } });
    expect(d.serverId).toMatch(/^[0-9a-f]{32}$/);
    expect(["mac", "linux", "hosted"]).toContain(d.platform);
  });

  it("advertises publicUrl only when PUBLIC_ORIGIN is a valid http(s) origin", async () => {
    vi.stubEnv("PUBLIC_ORIGIN", "");
    const without = (await (await app.request("http://localhost/.well-known/creator-toolset/server")).json()) as { publicUrl?: string };
    expect(without.publicUrl).toBeUndefined();

    vi.stubEnv("PUBLIC_ORIGIN", "https://studio.example.com/nested/");
    const withValid = (await (await app.request("http://localhost/.well-known/creator-toolset/server")).json()) as { publicUrl?: string };
    expect(withValid.publicUrl).toBe("https://studio.example.com");

    vi.stubEnv("PUBLIC_ORIGIN", "not-a-url");
    const withBad = (await (await app.request("http://localhost/.well-known/creator-toolset/server")).json()) as { publicUrl?: string };
    expect(withBad.publicUrl).toBeUndefined();
  });
});

describe("the iPhone app's link file", () => {

  it("keeps descriptor, apple-app-site-association and POST /oauth/token working when APP_SECRET is unset", async () => {
    const { env } = await import("./lib/env");
    const before = env.appSecret;
    try {
      env.appSecret = "";
      expect((await app.request("http://localhost/.well-known/creator-toolset/server")).status).toBe(200);
      expect((await app.request("http://localhost/.well-known/apple-app-site-association")).status).toBe(200);
      const token = await app.request("http://localhost/oauth/token", { method: "POST" });
      expect(token.status).toBe(400);
      expect(await token.json()).toMatchObject({ error: "invalid_request" });
      // MCP OAuth routes still stay 404 when APP_SECRET is unset
      expect((await app.request("http://localhost/.well-known/oauth-authorization-server")).status).toBe(404);
      expect((await app.request("http://localhost/oauth/authorize")).status).toBe(404);
      expect((await app.request("http://localhost/api/oauth/register", { method: "POST" })).status).toBe(404);
    } finally {
      env.appSecret = before;
    }
  });
});

describe("endpoints", () => {
  it("lists nothing while the server listens on this computer only, and never loopback", async () => {
    vi.stubEnv("HOST", "127.0.0.1");
    expect(await endpoints("43128")).toEqual([]);
    vi.stubEnv("HOST", "0.0.0.0");
    for (const e of await endpoints("43128")) {
      expect(["lan", "tailnet"]).toContain(e.kind);
      expect(e.httpBaseUrl).toMatch(/^http:\/\/\d+\.\d+\.\d+\.\d+:43128$/);
      expect(e.httpBaseUrl).not.toMatch(/\/\/127\./);
    }
  });

  it("lists nothing on Cloud, in hosted mode, or on a Server with a public address (This Mac still lists its own)", async (ctx) => {
    vi.stubEnv("HOST", "");
    vi.stubEnv("PUBLIC_ORIGIN", "");
    vi.stubEnv("DOMAIN", "");
    // a machine with no network address of its own can't show the difference
    if ((await endpoints("3000")).length === 0) ctx.skip();
    vi.stubEnv("CT_SERVER", "cloud");
    expect(await endpoints("3000")).toEqual([]);
    vi.stubEnv("CT_SERVER", "");
    vi.stubEnv("CT_MODE", "hosted");
    expect(await endpoints("3000")).toEqual([]);
    vi.stubEnv("CT_MODE", "");
    vi.stubEnv("CT_SERVER", "server");
    vi.stubEnv("PUBLIC_ORIGIN", "https://tools.example.com");
    expect(await endpoints("3000")).toEqual([]);
    vi.stubEnv("PUBLIC_ORIGIN", "");
    vi.stubEnv("DOMAIN", "tools.example.com");
    expect(await endpoints("3000")).toEqual([]);
    // This Mac still reports its LAN/tailnet addresses even when a relay/tailnet PUBLIC_ORIGIN is set
    vi.stubEnv("CT_SERVER", "mac");
    vi.stubEnv("PUBLIC_ORIGIN", "https://mac.example.com");
    expect((await endpoints("3000")).length).toBeGreaterThan(0);
  });

  it("needs a sign-in", async () => {
    expect((await app.request("http://localhost/api/server/endpoints")).status).toBe(401);
  });
});

describe("the private-address filter", () => {
  it("lets in loopback, private, link-local and 100.64.0.0/10 peers only", () => {
    for (const a of ["127.0.0.1", "::1", "::ffff:10.0.0.20", "10.1.2.3", "172.16.0.1", "172.31.255.255", "172.20.0.5", "169.254.1.1", "100.64.0.1", "100.127.255.254", "fd12:3456::1", "fe80::1%en0"]) {
      expect([a, allowedPeer(a)]).toEqual([a, true]);
    }
    for (const a of ["203.0.113.9", "8.8.8.8", "172.32.0.1", "100.128.0.1", "100.63.255.255", "2001:db8::1", "::ffff:203.0.113.9", "", undefined]) {
      expect([a, allowedPeer(a)]).toEqual([a, false]);
    }
  });
});

describe("tailnetAddress: explicit override and tunnel-interface preference", () => {
  const iface = (address: string, internal = false): NetworkInterfaceInfo => ({
    address,
    netmask: "255.192.0.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/10`,
  });

  it("honors explicit preferredInterface / CT_TAILNET_INTERFACE when multiple 100.64.0.0/10 overlays exist", () => {
    const interfaces = { eth0: [iface("100.64.0.5")], utun3: [iface("100.70.0.2")], wg0: [iface("100.98.1.2")] };
    expect(tailnetAddress({ interfaces, preferredInterface: "wg0" })).toBe("100.98.1.2");
    expect(tailnetAddress({ interfaces, preferredInterface: "missing0" })).toBeNull();
    vi.stubEnv("CT_TAILNET_INTERFACE", "eth0");
    expect(tailnetAddress({ interfaces })).toBe("100.64.0.5");
  });

  it("prefers tunnel interfaces (utun*/tun*/wg*) over non-tunnel interfaces, and ignores internal or non-tailnet IPs", () => {
    expect(
      tailnetAddress({
        interfaces: { eth0: [iface("100.64.0.5")], utun3: [iface("100.70.0.2")] },
      }),
    ).toBe("100.70.0.2");
    expect(
      tailnetAddress({
        interfaces: { eth0: [iface("100.64.0.5")], wg1: [iface("100.88.0.4")] },
      }),
    ).toBe("100.88.0.4");
    expect(
      tailnetAddress({
        interfaces: { eth0: [iface("100.64.0.5")] },
      }),
    ).toBe("100.64.0.5");
    expect(
      tailnetAddress({
        interfaces: { en0: [iface("198.51.100.10")], lo0: [iface("100.64.0.1", true)] },
      }),
    ).toBeNull();
  });
});
