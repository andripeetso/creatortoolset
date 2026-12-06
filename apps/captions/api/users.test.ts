import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

// WS-14: plain browsers are no longer forced into blanket `viewOnly: true` — browser editors/admins can write within
// their workspace role, while explicit `viewOnly: true` (e.g. view-as / share-links) and tool-level `read` still block writes.

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "view-only-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "view-only-test-secret";

const { createUser, mayChange, plainBrowser } = await import("./users");
const { default: app, VIEW_ONLY_WRITES } = await import("./boot");

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const FIREFOX = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:144.0) Gecko/20100101 Firefox/144.0";
const PHONE_SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1";
// the system web view: the Mac app's window and the iPhone app's pages
const MAC_APP = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const PHONE_APP = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

let cookie = "";
beforeAll(async () => {
  createUser("owner", "password1", { role: "admin" });
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": CHROME },
    body: JSON.stringify({ username: "owner", password: "password1" }),
  });
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  // WS-14: plain browser sign-in is no longer forced into viewOnly: true
  expect(((await res.json()) as { user: { viewOnly?: boolean } }).user.viewOnly).toBeUndefined();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const call = (agent: string, method: string, url: string) =>
  app.request(url, { method, headers: { cookie, "user-agent": agent, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) });
const me = async (agent: string) => ((await (await call(agent, "GET", "/api/auth/check")).json()) as { user: { viewOnly?: boolean } }).user;

it("tells a plain browser from the apps' own web view", () => {
  for (const ua of [CHROME, SAFARI, FIREFOX, PHONE_SAFARI]) expect(plainBrowser(ua)).toBe(true);
  for (const ua of [MAC_APP, PHONE_APP, "Creator%20Toolset/3826 CFNetwork/3860 Darwin/25.6.0", "node", undefined]) expect(plainBrowser(ua)).toBe(false);
});

it("lets no account change a tool in explicit view-only, an admin's included", () => {
  expect(mayChange({ role: "admin", off: [], read: [] }, "editor")).toBe(true);
  expect(mayChange({ role: "admin", off: [], read: [], viewOnly: true }, "editor")).toBe(false);
});

it("does not force view-only in a plain browser or the Mac app's window", async () => {
  expect((await me(CHROME)).viewOnly).toBeUndefined();
  expect((await me(MAC_APP)).viewOnly).toBeUndefined();
});

it("allows authenticated writes in a plain browser without READ_ONLY wall", async () => {
  expect((await call(CHROME, "GET", "/api/editor")).status).not.toBe(403);
  for (const url of ["/api/editor", "/api/assistant/chats"]) {
    const res = await call(CHROME, "POST", url);
    expect(res.status === 403 ? await res.json() : {}).not.toMatchObject({ code: "READ_ONLY" });
  }
});

it("still matches reviewer-only paths in VIEW_ONLY_WRITES for explicit view-only sessions", () => {
  for (const p of ["/api/auth/logout", "/api/account/login/google", "/api/review/assets/a1/comments", "/api/review/assets/a1/comments/c1", "/api/review/assets/a1/approval", "/api/review/assets/a1/v/2/refs", "/api/review/notifications/read"])
    expect([p, VIEW_ONLY_WRITES.test(p)]).toEqual([p, true]);
  for (const p of ["/api/review/assets/a1", "/api/review/assets/a1/stack", "/api/review/assets/a1/comments/c1/x", "/api/review/uploads", "/api/authx", "/api/accounts", "/api/library/x"])
    expect([p, VIEW_ONLY_WRITES.test(p)]).toEqual([p, false]);
});

it("takes the same changes from the Mac app's window", async () => {
  for (const url of ["/api/editor", "/api/assistant/chats"]) {
    const res = await call(MAC_APP, "POST", url);
    // whatever the route says of an empty body, the gate let it through
    expect(res.status === 403 ? await res.json() : {}).not.toMatchObject({ code: "READ_ONLY" });
  }
});

it("mints API keys and restricts full keys from reaching server-work or owner-profile", async () => {
  const macKey = await call(MAC_APP, "POST", "/api/auth/api-key");
  expect(macKey.status).toBe(200);
  const { key } = (await macKey.json()) as { key: string };
  expect(key).toBeTruthy();

  // Full API keys cannot reach server-work or owner-profile
  const fullKeyRes = await app.request("/api/auth/api-key", {
    method: "POST",
    headers: { cookie, "user-agent": MAC_APP, "content-type": "application/json" },
    body: JSON.stringify({ level: "full" }),
  });
  const { key: fullKey } = (await fullKeyRes.json()) as { key: string };
  for (const url of ["/api/work/server-work", "/api/owner-profile"]) {
    const r = await app.request(url, { headers: { authorization: `Bearer ${fullKey}` } });
    expect([url, r.status]).toEqual([url, 401]);
  }
});

it("refuses read-only accounts on /api/uploads/relay and /api/sfx writes", async () => {
  const { readOnlyFor } = await import("./boot");
  const reader = { username: "reader", role: "user" as const, cloud: false, off: [], read: ["review" as const, "media" as const] };
  expect(readOnlyFor(reader, "POST", "/api/uploads/relay")).toBe("review");
  expect(readOnlyFor(reader, "POST", "/api/sfx/starter")).toBe("media");
  expect(readOnlyFor(reader, "POST", "/api/sfx/find")).toBe("media");
  expect(readOnlyFor(reader, "GET", "/api/sfx")).toBeNull();
});

it("signs out of a plain browser", async () => {
  expect((await call(CHROME, "POST", "/api/auth/logout")).status).toBe(200);
});
