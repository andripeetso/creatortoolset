import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

// A server with sign-in (APP_SECRET): the Mac app finishes a social sign-in in the computer's browser, which has no
// session. The account is still saved for the person who started it, and that browser gets a page, not the login.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "connectors-cb-"));
process.env.APP_SECRET = "callback-test-secret";
process.env.META_APP_ID = "app";
process.env.META_APP_SECRET = "secret";

const { Hono } = await import("hono");
const { connectorsApp, connectorsCallbackApp } = await import("./connectors");
const { readConnectors } = await import("./lib/connectors/store");

const app = new Hono<{ Variables: { user: unknown } }>();
app.route("/api/connectors", connectorsCallbackApp as never);
app.use("*", async (c, next) => {
  c.set("user", { username: "ana", role: "user", cloud: true, off: [] });
  await next();
});
app.route("/api/connectors", connectorsApp as never);

it("a copied link finishes once in a browser without the initiating session and saves to the original account", async () => {
  const link = await app.request("/api/connectors/login/meta?platform=facebook", { method: "POST" });
  expect(link.status).toBe(200);
  expect(link.headers.get("cache-control")).toBe("no-store");
  const { url } = await link.json() as { url: string };
  expect(new URL(url).origin).toBe("https://www.facebook.com");
  expect(url).not.toContain("client_secret");
  const state = new URL(url).searchParams.get("state")!;
  vi.stubGlobal("fetch", async (url: string | URL) => {
    const u = String(url);
    if (u.includes("/oauth/access_token")) return Response.json({ access_token: "long" });
    if (u.includes("/me/accounts")) return Response.json({ data: [{ id: "p1", name: "Tiny Acrobatics", access_token: "page-token" }] });
    return Response.json({ data: [] });
  });
  const res = await app.request(`/api/connectors/callback/meta?state=${state}&code=abc`);
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("Connected");
  expect(readConnectors("ana").accounts.map((a) => a.key)).toEqual(["facebook:p1"]);
  // the same state again: refused, still a page
  expect((await app.request(`/api/connectors/callback/meta?state=${state}&code=abc`)).status).toBe(400);
  vi.unstubAllGlobals();
});

it("rejects backslash open-redirect paths in back query parameter", async () => {
  const { createUser } = await import("./users");
  const { sessionCookieFor } = await import("./auth");
  createUser("ana", "ana-password-123");
  const cookie = sessionCookieFor("ana", false)!;
  const state = new URL((await app.request("/api/connectors/login/meta?back=/\\evil.example")).headers.get("location")!).searchParams.get("state")!;
  const res = await app.request(`/api/connectors/callback/meta?state=${state}&error=access_denied`, { headers: { cookie } });
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("/settings/connectors?error=access_denied");
});

it("refuses callback when signed in as a different account and sets anti-framing headers", async () => {
  const { createUser } = await import("./users");
  const { sessionCookieFor } = await import("./auth");
  createUser("bob", "bob-password-123");
  const bobCookie = sessionCookieFor("bob", false)!;
  const state = new URL((await app.request("/api/connectors/login/meta")).headers.get("location")!).searchParams.get("state")!;
  const res = await app.request(`/api/connectors/callback/meta?state=${state}&code=abc`, { headers: { cookie: bobCookie } });
  expect(res.status).toBe(403);
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
});
