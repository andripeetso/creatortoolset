import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import app, { cookieSiteWrites, isReadRequest, ownFailure, READ_POSTS, readOnlyFor, TOOL_GATES } from "./boot";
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

  it("allows explicitly listed READ_POSTS in read-only and view-only mode without weakening write protection", () => {
    const viewOnly: SessionUser = { username: "ana", role: "admin", cloud: true, off: [], viewOnly: true };
    // built-in READ_POSTS: NLE bridge wait/reply POSTs pass the mount gate (handler checks write permission for kind=run)
    expect(isReadRequest("POST", "/api/editor/nle/wait")).toBe(true);
    expect(isReadRequest("POST", "/api/editor/nle/reply")).toBe(true);
    expect(readOnlyFor(account(["editor"]), "POST", "/api/editor/nle/wait")).toBeNull();
    expect(readOnlyFor(viewOnly, "POST", "/api/editor/nle/reply")).toBeNull();
    // non-POST methods are still blocked even on an allowlisted path
    expect(isReadRequest("DELETE", "/api/editor/nle/wait")).toBe(false);
    expect(readOnlyFor(account(["editor"]), "DELETE", "/api/editor/nle/wait")).toBe("editor");
    expect(readOnlyFor(account(["editor"]), "PATCH", "/api/editor/nle/reply")).toBe("editor");
    // unlisted POSTs stay refused in read-only / view-only mode
    expect(readOnlyFor(account(["editor"]), "POST", "/api/editor")).toBe("editor");
    expect(readOnlyFor(account(["media"]), "POST", "/api/library/lib_1/collections")).toBe("media");
    expect(readOnlyFor(viewOnly, "POST", "/api/library/lib_1/collections")).toBe("media");
    // an explicitly allowlisted read-only POST (e.g. a search) passes for POST only, while other writes remain refused
    const customAllowlist = [...READ_POSTS, /^\/api\/library\/[^/]+\/search$/];
    expect(readOnlyFor(account(["media"]), "POST", "/api/library/lib_1/search", null, customAllowlist)).toBeNull();
    expect(readOnlyFor(viewOnly, "POST", "/api/library/lib_1/search", null, customAllowlist)).toBeNull();
    expect(readOnlyFor(account(["media"]), "DELETE", "/api/library/lib_1/search", null, customAllowlist)).toBe("media");
    expect(readOnlyFor(account(["media"]), "POST", "/api/library/lib_1/collections", null, customAllowlist)).toBe("media");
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

describe("public workshop-share unlock & workspace RBAC enforcement (#4, #5)", () => {
  it("allows unauthenticated POST /api/workshop-share/:uuid/unlock through the account gate", async () => {
    const res = await app.request("http://app.example.com/api/workshop-share/11111111-1111-4111-8111-111111111111/unlock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "secret" }),
    });
    // Reaches the workshop-share route (404 for unknown share) instead of being blocked with 401
    expect(res.status).toBe(404);
  });

  it("enforces workspace viewer/reviewer read-only in readOnlyFor and prevents workspace owner/admin from bypassing platform off/read", async () => {
    const { mayChange, mayUse } = await import("./users");
    expect(readOnlyFor(account(), "POST", "/api/workshop/sessions", { role: "viewer" })).toBe("workshop");
    expect(readOnlyFor(account(), "POST", "/api/workshop/sessions", { role: "reviewer" })).toBe("workshop");
    expect(readOnlyFor(account(), "POST", "/api/workshop/sessions", { role: "editor" })).toBeNull();

    // Platform-level off/read cannot be bypassed by workspace owner/admin role
    const platformRestricted: SessionUser = { username: "restricted", role: "user", cloud: true, off: ["captions"], read: ["workshop"] };
    expect(mayUse(platformRestricted, "captions", { role: "owner" })).toBe(false);
    expect(mayChange(platformRestricted, "workshop", { role: "owner" })).toBe(false);
    expect(mayChange(platformRestricted, "workshop", { role: "admin" })).toBe(false);
  });

  it("defers active-workspace RBAC at mount only for PER_EDIT_EDITOR_ROUTE while keeping account-level readOnlyFor and active-workspace gates on non-edit routes", async () => {
    const { PER_EDIT_EDITOR_ROUTE } = await import("./boot");
    const editId = "11111111-2222-4333-8444-555555555555";
    for (const p of [
      "/api/editor",
      "/api/editor/empty",
      `/api/editor/${editId}`,
      `/api/editor/${editId}/drafts/v1/cut`,
      `/api/editor/${editId}/restore`,
      "/api/editor/cleanup",
      "/api/editor/trash",
      `/api/editor/trash/${editId}`,
      "/api/editor/chat",
      "/api/editor/nle/page",
      "/api/editor/nle/wait",
    ]) {
      expect(PER_EDIT_EDITOR_ROUTE.test(p), p).toBe(true);
    }
    // Account-level readOnlyFor still blocks writes when wsPerms is null
    expect(readOnlyFor(account(["editor"]), "POST", `/api/editor/${editId}/drafts/v1/cut`, null)).toBe("editor");
    // Workspace-scoped editor routes stay on active-workspace mount RBAC
    for (const p of ["/api/editor/voice", "/api/editor/animation-styles", "/api/editor/settings"]) {
      expect(PER_EDIT_EDITOR_ROUTE.test(p), p).toBe(false);
      expect(readOnlyFor(account(), "POST", p, { role: "viewer" })).toBe("editor");
    }
  });
});

