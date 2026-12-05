import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import app, { cookieSiteWrites, ownFailure, readOnlyFor, TOOL_GATES } from "./boot";
import { env } from "./lib/env";
import type { SessionUser, Tool } from "./users";

describe("ownFailure", () => {
  it("sends the app's own 502 and 504 as 500, which a proxy passes on with the message", () => {
    expect([502, 504].map(ownFailure)).toEqual([500, 500]);
    expect([200, 402, 500, 503].map(ownFailure)).toEqual([200, 402, 500, 503]);
  });
});

const account = (read?: Tool[]): SessionUser => ({ username: "ana", role: "user", cloud: true, off: [], read });

describe("readOnlyFor: an app set to Read refuses writes, AI keys included", () => {
  it("refuses a Review upload from an account that has Review on Read", () => {
    expect(readOnlyFor(account(["review"]), "POST", "/api/review/uploads")).toBe("review");
    expect(readOnlyFor(account(["review"]), "GET", "/api/review/uploads")).toBeNull();
  });

  it("refuses a Caption Studio export write, and not one from an account with Caption Studio on", () => {
    expect(readOnlyFor(account(["captions"]), "POST", "/api/exports")).toBe("captions");
    expect(readOnlyFor(account(["captions"]), "POST", "/api/exports/abc/library")).toBe("captions");
    expect(readOnlyFor(account(), "POST", "/api/exports")).toBeNull();
  });

  it("gates /api/workshop-share and /api/folders/design and blocks workshop-share writes when workshop is read-only", () => {
    expect(TOOL_GATES.find(([p]) => p === "/api/workshop-share")?.[1]).toEqual(["instagram", "workshop"]);
    expect(TOOL_GATES.find(([p]) => p === "/api/folders/design")?.[1]).toEqual(["design"]);
    expect(readOnlyFor(account(["workshop"]), "POST", "/api/workshop-share/abc/answers/refresh")).toBe("workshop");
    expect(readOnlyFor(account(["workshop"]), "GET", "/api/workshop-share/abc")).toBeNull();
  });
});

describe("COOKIE_DOMAIN: a write from another site is refused on every route", () => {
  const probe = new Hono();
  probe.use("/api/*", cookieSiteWrites);
  probe.post("/api/anything", (c) => c.text("ok"));
  const post = (headers: Record<string, string>) =>
    probe.request("http://app.example.com/api/anything", { method: "POST", headers });

  it("refuses a cookie write from a sibling subdomain only when COOKIE_DOMAIN is set", async () => {
    const before = env.cookieDomain;
    try {
      env.cookieDomain = ".example.com";
      expect((await post({ origin: "https://other.example.com", "content-type": "text/plain" })).status).toBe(403);
      expect((await post({ origin: "https://app.example.com", "content-type": "text/plain" })).status).toBe(200);
      // a bearer key is no browser's
      expect((await post({ origin: "https://other.example.com", authorization: "Bearer x" })).status).toBe(200);
      env.cookieDomain = "";
      expect((await post({ origin: "https://other.example.com", "content-type": "text/plain" })).status).toBe(200);
    } finally {
      env.cookieDomain = before;
    }
  });
});

describe("sameSiteWrites: auth logout and invite CSRF protection", () => {
  it("refuses cross-origin POST /api/auth/logout and cross-origin or non-JSON POST /api/auth/invite/:token", async () => {
    const logoutCross = await app.request("http://app.example.com/api/auth/logout", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    });
    expect(logoutCross.status).toBe(403);

    const inviteCross = await app.request("http://app.example.com/api/auth/invite/tok123", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(inviteCross.status).toBe(403);

    const inviteForm = await app.request("http://app.example.com/api/auth/invite/tok123", {
      method: "POST",
      headers: { origin: "http://app.example.com", "content-type": "application/x-www-form-urlencoded" },
      body: "a=1",
    });
    expect(inviteForm.status).toBe(403);
  });
});
