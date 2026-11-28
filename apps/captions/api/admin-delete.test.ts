import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "admin-delete-"));
process.env.APP_SECRET = "admin-delete-test-secret";
process.env.CT_SERVER = "server";

const { default: app } = await import("./boot");
const { env } = await import("./lib/env");
const { createUser } = await import("./users");
const { deviceForToken, listDevices, pairDevice } = await import("./lib/devices");
const { myKeys, saveMyKey } = await import("./my-keys");
const { readConnectors, saveAccounts } = await import("./lib/connectors/store");
const { ownSettings, saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");
const { localModelOf } = await import("./local-model");
const { hasInstagramSession, saveCookies } = await import("./lib/instagram/session");

const call = (method: string, url: string, opts: { cookie?: string; token?: string; body?: unknown } = {}) =>
  app.request(url, {
    method,
    headers: {
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });

async function login(username: string, password: string): Promise<string> {
  const res = await call("POST", "/api/auth/login", { body: { username, password } });
  expect(res.status).toBe(200);
  return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

describe("DELETE /api/admin/users/:username", () => {
  it("revokes paired devices and clears all per-user secrets/caches so recreating the username inherits nothing", async () => {
    const adminCookie = await login(env.adminUsername, env.appSecret);
    createUser("alice", "alice-pass-1", { role: "admin" });
    const aliceCookie = await login("alice", "alice-pass-1");

    // Populate every per-user store (disk + in-memory cache)
    const paired = pairDevice("alice", "Alice's Mac");
    saveMyKey("alice", "OPENAI_API_KEY", "alice-test-key");
    saveAccounts("alice", [{ platform: "instagram", platformId: "ig1", handle: "alice", name: "Alice", via: "login", token: "ig-secret-token" }]);
    await saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: paired.device.id }],
        default: { instance: "claude", model: "sonnet", effort: "medium" },
      },
      "alice",
    );
    expect(
      (await call("PUT", "/api/my-keys/local-model", { cookie: aliceCookie, body: { url: "http://localhost:11434", model: "qwen" } })).status,
    ).toBe(200);
    saveCookies("alice", { sessionid: "sess-1", csrftoken: "csrf-1", ds_user_id: "123" });
    const memFile = path.join(env.dataDir, "memory", "alice.json");
    mkdirSync(path.dirname(memFile), { recursive: true });
    writeFileSync(memFile, JSON.stringify({ facts: [{ id: "f1", text: "secret rule", at: 1, from: "m1" }], removed: [] }));
    const storageFile = path.join(env.dataDir, "storage", "alice.json");
    mkdirSync(path.dirname(storageFile), { recursive: true });
    writeFileSync(storageFile, JSON.stringify({ folders: [] }));

    // Sanity check: device token works on relay before deletion
    expect(deviceForToken(`Bearer ${paired.token}`)?.id).toBe(paired.device.id);
    const beforeRelay = await call("POST", "/api/devices/relay/report", { token: paired.token, body: { drivers: [], homes: [] } });
    expect(beforeRelay.status).not.toBe(401);

    // Delete alice via admin route
    const del = await call("DELETE", "/api/admin/users/alice", { cookie: adminCookie });
    expect(del.status).toBe(200);

    // Paired device is gone and its token is rejected
    expect(deviceForToken(`Bearer ${paired.token}`)).toBeNull();
    expect(listDevices((d) => d.owner === "alice")).toEqual([]);
    expect((await call("POST", "/api/devices/relay/report", { token: paired.token, body: { drivers: [], homes: [] } })).status).toBe(401);

    // Recreate username alice: must inherit nothing from caches or disk
    const recreated = await call("POST", "/api/admin/users", {
      cookie: adminCookie,
      body: { username: "alice", password: "new-alice-pass-2", role: "admin" },
    });
    expect(recreated.status).toBe(200);

    expect(myKeys("alice")).toEqual({});
    expect(readConnectors("alice").accounts).toEqual([]);
    expect(ownSettings("alice")).toBeNull();
    expect(localModelOf("alice")).toBeNull();
    expect(listDevices((d) => d.owner === "alice")).toEqual([]);
    expect(hasInstagramSession("alice")).toBe(false);
    expect(existsSync(memFile)).toBe(false);
    expect(existsSync(storageFile)).toBe(false);
  });

  it("rejects /api/devices/relay/report with 401 immediately after deleting the device owner", async () => {
    const adminCookie = await login(env.adminUsername, env.appSecret);
    createUser("bob", "bob-pass-1");
    const paired = pairDevice("bob", "Bob's Mac");
    expect((await call("POST", "/api/devices/relay/report", { token: paired.token, body: { drivers: [], homes: [] } })).status).not.toBe(401);

    expect((await call("DELETE", "/api/admin/users/bob", { cookie: adminCookie })).status).toBe(200);
    expect((await call("POST", "/api/devices/relay/report", { token: paired.token, body: { drivers: [], homes: [] } })).status).toBe(401);
  });
});
