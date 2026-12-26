import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Settings → Connectors: each person's own logins and handles. Network mocked.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "connectors-"));
process.env.META_APP_ID = "app";
process.env.META_APP_SECRET = "secret";

const { Hono } = await import("hono");
const { connectorsApp, connectorsCallbackApp, channelFiles } = await import("./connectors");
const { readConnectors } = await import("./lib/connectors/store");
const { graphCredsFor } = await import("./lib/instagram/graph");
const { apifyPost } = await import("./lib/connectors/platforms");

const app = new Hono<{ Variables: { user: unknown } }>();
app.use("*", async (c, next) => {
  c.set("user", { username: "ana", role: "user", cloud: true, off: [] });
  await next();
});
app.route("/api/connectors", connectorsCallbackApp as never);
app.route("/api/connectors", connectorsApp as never);

afterEach(() => vi.unstubAllGlobals());

describe("connectors", () => {
  it("a Meta login keeps each Page and its Instagram with their own token; the Analyzer pulls that Instagram on it, never on the install's", async () => {
    const start = await app.request("/api/connectors/login/meta?back=/settings/connectors");
    const to = new URL(start.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://www.facebook.com/v27.0/dialog/oauth");
    expect(to.searchParams.get("scope")).toContain("instagram_manage_insights");
    const state = to.searchParams.get("state")!;

    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const u = String(url);
      calls.push(u);
      if (u.includes("fb_exchange_token")) return Response.json({ access_token: "long-user-grant", expires_in: 3600 });
      if (u.includes("/oauth/access_token")) return Response.json({ access_token: "short" });
      if (u.includes("/me/permissions")) return Response.json({ data: [
        ...["instagram_basic", "instagram_content_publish", "pages_read_engagement", "ads_read"].map((permission) => ({ permission, status: "granted" })),
        { permission: "pages_manage_posts", status: "declined" },
      ] });
      if (u.includes("/me/accounts"))
        return Response.json({ data: [{ id: "p1", name: "Tiny Acrobatics", access_token: "page-token", tasks: ["CREATE_CONTENT"], instagram_business_account: { id: "ig1", username: "tinyacrobatics", followers_count: 900 } }] });
      return Response.json({ data: [] });
    });
    const done = await app.request(`/api/connectors/callback/meta?state=${state}&code=abc`);
    expect(done.headers.get("location")).toBe("/settings/connectors?connected=2");
    const accounts = readConnectors("ana").accounts;
    expect(accounts.map((a) => [a.key, a.token])).toEqual([
      ["facebook:p1", "page-token"],
      ["instagram:ig1", "page-token"],
    ]);
    expect(graphCredsFor({ owner: "ana", username: "TinyAcrobatics" })).toEqual({ token: "page-token", userId: "ig1" });
    expect(accounts[0]?.instagramPublishing).toBeUndefined();
    expect(accounts.map((a) => a.adsToken)).toEqual(["long-user-grant", "long-user-grant"]);
    expect(accounts[1]?.instagramPublishing?.token).toBe("long-user-grant");
    expect(accounts[1]?.instagramPublishing?.expiresAt).toBeGreaterThan(Date.now());
    expect(graphCredsFor({ owner: "ana", username: "other", mine: true })).toBeNull();
    // a replayed or foreign state is refused
    expect((await app.request(`/api/connectors/callback/meta?state=${state}&code=abc`)).headers.get("location")).toContain("error=");
    const view = (await (await app.request("/api/connectors")).json()) as { accounts: Array<Record<string, unknown>> };
    expect(JSON.stringify(view)).not.toContain("page-token");
    expect(JSON.stringify(view)).not.toContain("long-user-grant");
    expect(view.accounts.map((a) => a.publishingPermission)).toEqual(["missing", "granted"]);
  });

  it("Add Facebook offers existing and new Pages, including a business portfolio's, without offering Instagram", async () => {
    const to = new URL((await app.request("/api/connectors/login/meta?platform=facebook")).headers.get("location")!);
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/oauth/access_token")) return Response.json({ access_token: "long" });
      if (u.includes("/me/accounts")) return Response.json({ data: [{ id: "p1", name: "Tiny Acrobatics", access_token: "t1" }, { id: "p2", name: "Side page", access_token: "t2", instagram_business_account: { id: "ig2", username: "side" } }] });
      if (u.includes("/me/businesses")) return Response.json({ data: [{ owned_pages: { data: [{ id: "p3", name: "Tiny Acrobatics Studio", access_token: "t3" }, { id: "p4", name: "No access" }] } }] });
      return Response.json({ data: [] });
    });
    const done = await app.request(`/api/connectors/callback/meta?state=${to.searchParams.get("state")}&code=abc`);
    expect(done.headers.get("location")).toBe("/settings/connectors?pick=1");
    const view = (await (await app.request("/api/connectors")).json()) as { choose?: { platform: string; options: Array<{ platformId: string }> } };
    expect(view.choose?.platform).toBe("facebook");
    expect(view.choose?.options.map((o) => o.platformId)).toEqual(["p1", "p2", "p3"]);
    expect(JSON.stringify(view)).not.toContain("t3");
    const r = await app.request("/api/connectors/choose", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: "facebook:p3" }) });
    expect(r.status).toBe(201);
    const keys = readConnectors("ana").accounts.map((a) => a.key);
    expect(keys).toContain("facebook:p3");
    expect(keys).not.toContain("facebook:p2");
    expect(keys).not.toContain("instagram:ig2");
    expect(readConnectors("ana").accounts.find((a) => a.key === "facebook:p1")?.token).toBe("page-token");
    expect(((await (await app.request("/api/connectors")).json()) as { choose?: unknown }).choose).toBeUndefined();
  });

  it("offers a connected Page alongside one unrelated new Page and moves it only on an explicit choice", async () => {
    const projects = path.join(process.env.DATA_DIR!, "workshop", "projects");
    mkdirSync(projects, { recursive: true });
    for (const id of ["original", "target"]) writeFileSync(path.join(projects, id + ".json"), JSON.stringify({ owner: "ana", id, name: id }));
    const { saveAccounts } = await import("./lib/connectors/store");
    saveAccounts("ana", [{ platform: "facebook", platformId: "existing", handle: "tinyacrobatics", via: "login", projectId: "original", token: "original-token" }]);
    let pages = [
      { id: "existing", name: "Tiny Acrobatics", access_token: "existing-token" },
      { id: "extra", name: "Other Page", access_token: "extra-token" },
    ];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      if (String(url).includes("/oauth/access_token")) return Response.json({ access_token: "long" });
      return Response.json({ data: String(url).includes("/me/accounts") ? pages : [] });
    });
    const login = async () => {
      const start = await app.request("/api/connectors/login/meta?platform=facebook&projectId=target", { method: "POST" });
      const { url } = await start.json() as { url: string };
      const state = new URL(url).searchParams.get("state");
      return app.request(`/api/connectors/callback/meta?state=${state}&code=abc`);
    };
    const account = (id: string) => readConnectors("ana").accounts.find((a) => a.key === "facebook:" + id);
    expect((await login()).headers.get("location")).toBe("/settings/connectors?pick=1");
    const view = await (await app.request("/api/connectors?projectId=target")).json();
    expect(view).toMatchObject({ choose: { projectId: "target", options: [{ platformId: "existing" }, { platformId: "extra" }] } });
    expect(JSON.stringify(view)).not.toContain("existing-token");
    expect(account("extra")).toBeUndefined();
    await app.request("/api/connectors/choose?projectId=target", { method: "DELETE" });
    expect(account("existing")).toMatchObject({ projectId: "original", token: "original-token" });

    pages = pages.slice(0, 1);
    expect((await login()).headers.get("location")).toBe("/settings/connectors?pick=1");
    const move = (moveFrom: string) => app.request("/api/connectors/choose?projectId=target", { method: "POST", body: JSON.stringify({ key: "facebook:existing", moveFrom }) });
    expect((await move("stale")).status).toBe(409);
    expect(account("existing")?.projectId).toBe("original");
    expect((await move("original")).status).toBe(201);
    expect(account("existing")).toMatchObject({ projectId: "target", token: "existing-token" });
    expect((await move("original")).status).toBe(404);
    expect(account("extra")).toBeUndefined();
  });

  it("Add Facebook with only one Page adds it straight away, without its Instagram; Add Instagram with none says so", async () => {
    const start = async (platform: string) => new URL((await app.request(`/api/connectors/login/meta?platform=${platform}`)).headers.get("location")!).searchParams.get("state");
    const pages = (data: unknown[]) =>
      vi.stubGlobal("fetch", async (url: string | URL) => {
        const u = String(url);
        if (u.includes("/oauth/access_token")) return Response.json({ access_token: "long" });
        if (u.includes("/me/accounts")) return Response.json({ data });
        return Response.json({ data: [] });
      });
    pages([{ id: "p5", name: "New page", access_token: "t5", instagram_business_account: { id: "ig5", username: "newpage" } }]);
    const done = await app.request(`/api/connectors/callback/meta?state=${await start("facebook")}&code=abc`);
    expect(done.headers.get("location")).toBe("/settings/connectors?connected=1");
    const keys = readConnectors("ana").accounts.map((a) => a.key);
    expect(keys).toContain("facebook:p5");
    expect(keys).not.toContain("instagram:ig5");

    pages([{ id: "p6", name: "No Instagram", access_token: "t6" }]);
    const none = await app.request(`/api/connectors/callback/meta?state=${await start("instagram")}&code=abc`);
    expect(decodeURIComponent(none.headers.get("location")!)).toContain("Instagram account not found");
    expect(decodeURIComponent(none.headers.get("location")!)).toContain("linked Facebook Page");
    expect(readConnectors("ana").accounts.map((a) => a.key)).not.toContain("facebook:p6");

    pages([]);
    const noPage = await app.request(`/api/connectors/callback/meta?state=${await start("facebook")}&code=abc`);
    expect(decodeURIComponent(noPage.headers.get("location")!)).toContain("Opt in to current Pages only");
  });

  it("a setup Meta login with multiple Pages asks which to connect instead of adding all of them, and accepts single or multi-key choices", async () => {
    const start = await app.request("/api/connectors/login/meta?back=/settings/connectors");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/oauth/access_token")) return Response.json({ access_token: "long" });
      if (u.includes("/me/accounts")) {
        return Response.json({
          data: [
            { id: "p10", name: "Tiny Acrobatics North", access_token: "t10", instagram_business_account: { id: "ig10", username: "tinynorth" } },
            { id: "p11", name: "Tiny Acrobatics South", access_token: "t11", instagram_business_account: { id: "ig11", username: "tinysouth" } },
          ],
        });
      }
      return Response.json({ data: [] });
    });

    const done = await app.request(`/api/connectors/callback/meta?state=${state}&code=abc`);
    expect(done.headers.get("location")).toBe("/settings/connectors?pick=1");
    // Nothing saved yet until the user picks
    expect(readConnectors("ana").accounts.map((a) => a.key)).not.toContain("facebook:p10");
    expect(readConnectors("ana").accounts.map((a) => a.key)).not.toContain("facebook:p11");

    const view = (await (await app.request("/api/connectors")).json()) as { choose?: { platform?: string; options: Array<{ platform: string; platformId: string }> } };
    expect(view.choose?.platform).toBeUndefined();
    expect(view.choose?.options.map((o) => `${o.platform}:${o.platformId}`)).toEqual(["facebook:p10", "instagram:ig10", "facebook:p11", "instagram:ig11"]);

    // Rejects unknown keys and empty arrays
    expect((await app.request("/api/connectors/choose", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keys: [] }) })).status).toBe(400);
    expect((await app.request("/api/connectors/choose", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keys: ["facebook:nope"] }) })).status).toBe(404);

    // Multi-key choice connects only the selected accounts and clears the pending picker
    const picked = await app.request("/api/connectors/choose", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: ["facebook:p10", "instagram:ig10"] }),
    });
    expect(picked.status).toBe(201);
    const body = (await picked.json()) as { accounts: Array<{ key: string }> };
    expect(body.accounts.map((a) => a.key)).toEqual(["facebook:p10", "instagram:ig10"]);
    const keys = readConnectors("ana").accounts.map((a) => a.key);
    expect(keys).toContain("facebook:p10");
    expect(keys).toContain("instagram:ig10");
    expect(keys).not.toContain("facebook:p11");
    expect(keys).not.toContain("instagram:ig11");
    expect(((await (await app.request("/api/connectors")).json()) as { choose?: unknown }).choose).toBeUndefined();
  });

  it("a handle is read on the user's own Apify and its posts reach its project's Workshop folder", async () => {
    expect(apifyPost("tiktok", { id: "7", webVideoUrl: "https://t/7", createTimeISO: "2026-11-01T00:00:00Z", text: "crawl", playCount: 1200, diggCount: 80 })).toMatchObject({ views: 1200, likes: 80 });
    const r = await app.request("/api/connectors/handles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ platform: "tiktok", handle: "https://www.tiktok.com/@TinyAcrobatics", projectId: "proj-1" }) });
    expect(r.status).toBe(201);
    const key = "tiktok:tinyacrobatics";
    const { patchAccount } = await import("./lib/connectors/store");
    patchAccount("ana", key, { posts: [{ id: "7", at: Date.parse("2026-11-01"), text: "crawl | tips", views: 1200 }], stats: { followers: 5000 } });
    const files = channelFiles("ana", "proj-1");
    expect(files["channels/tiktok-TinyAcrobatics.md"]).toContain("5,000 followers");
    expect(files["channels/tiktok-TinyAcrobatics.md"]).toContain("| 2026-11-01 | 1200 |");
    expect(channelFiles("ana", "proj-2")).toEqual({});
  });

  it("the apps come from the env only; a Business Meta app logs in by its configuration", async () => {
    // names only: which logins this server is set up for, never the keys
    const on = async (kind: string) => (await app.request(`/api/connectors/apps/${kind}`)).json();
    expect([await on("meta"), await on("google"), await on("tiktok")]).toEqual([{ on: true }, { on: false }, { on: false }]);
    const view = await (await app.request("/api/connectors")).json();
    expect(view).toMatchObject({ logins: { meta: true, google: false, tiktok: false }, viaService: [] });
    expect(JSON.stringify(view)).not.toContain("secret");
    vi.stubEnv("META_CONFIG_ID", "cfg7");
    try {
      const login = new URL((await app.request("/api/connectors/login/meta")).headers.get("location")!);
      expect(login.searchParams.get("client_id")).toBe("app");
      expect(login.searchParams.get("config_id")).toBe("cfg7");
      expect(login.searchParams.get("scope")).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a Business Meta app set with META_LOGIN_CONFIG_ID logs in by the same configuration; META_CONFIG_ID wins when both are set", async () => {
    vi.stubEnv("META_CONFIG_ID", "");
    vi.stubEnv("META_LOGIN_CONFIG_ID", "cfg8");
    try {
      const login = new URL((await app.request("/api/connectors/login/meta")).headers.get("location")!);
      expect(login.searchParams.get("config_id")).toBe("cfg8");
    } finally {
      vi.unstubAllEnvs();
    }
    vi.stubEnv("META_CONFIG_ID", "cfg7");
    vi.stubEnv("META_LOGIN_CONFIG_ID", "cfg8");
    try {
      const login = new URL((await app.request("/api/connectors/login/meta")).headers.get("location")!);
      expect(login.searchParams.get("config_id")).toBe("cfg7");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("serves the TikTok verify file only under the name and content in .env", async () => {
    const { tiktokVerifyFile } = await import("./connectors");
    vi.stubEnv("TIKTOK_VERIFY_FILE", "tiktokAbC.txt");
    vi.stubEnv("TIKTOK_VERIFY_CONTENT", "tiktok-developers-site-verification=abc");
    try {
      expect(tiktokVerifyFile("tiktokAbC.txt")).toBe("tiktok-developers-site-verification=abc");
      expect(tiktokVerifyFile("tiktokOther.txt")).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(tiktokVerifyFile("tiktokAbC.txt")).toBeNull();
  });
});


describe("the sign-in service", () => {
  it("an install with no app of its own signs in through the service: the ticket pays out to its verifier, and the login renews there", async () => {
    const { createHash } = await import("node:crypto");
    const { forgetServiceLogins, serviceRefresh } = await import("./lib/connectors/signin-service");
    const { freshToken } = await import("./lib/connectors/platforms");
    process.env.PLATFORM_SIGNIN_ORIGIN = "https://svc.test";
    forgetServiceLogins();
    let challenge = "";
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      asked.push(u);
      if (u === "https://svc.test/api/platform-signin") return Response.json({ meta: true, google: true, tiktok: false });
      if (u === "https://svc.test/api/platform-signin/redeem") {
        const { ticket, verifier } = JSON.parse(String(init?.body)) as { ticket: string; verifier: string };
        const ok = ticket === "T1" && createHash("sha256").update(verifier).digest("base64url") === challenge;
        return ok ? Response.json({ access_token: "t1", refresh_token: "r1", expires_in: 60 }) : Response.json({ error: "no" }, { status: 403 });
      }
      if (u === "https://svc.test/api/platform-signin/refresh") return Response.json({ access_token: "t2", expires_in: 3600 });
      if (u.includes("youtube/v3/channels")) return Response.json({ items: [{ id: "UC1", snippet: { title: "Tiny Acrobatics", customUrl: "@tinyacrobatics" } }] });
      return Response.json({}, { status: 404 });
    });
    try {
      // Meta has its app here (META_APP_ID above): that one stays local; YouTube and TikTok can only come from the
      // service, which the list does not ask
      const view = (await (await app.request("/api/connectors")).json()) as { logins: Record<string, boolean>; viaService: string[] };
      expect(view).toMatchObject({ logins: { meta: true, google: true, tiktok: true }, viaService: ["google", "tiktok"] });
      expect(asked).toEqual([]);
      expect((await app.request("/api/connectors/login/meta")).headers.get("location")).toContain("facebook.com");

      const copied = await app.request("/api/connectors/login/google?platform=youtube", { method: "POST" });
      const start = new URL(((await copied.json()) as { url: string }).url);
      expect(start.origin + start.pathname).toBe("https://svc.test/api/platform-signin/start/google");
      expect(start.searchParams.get("return")).toBe("http://localhost/api/connectors/callback/google");
      challenge = start.searchParams.get("challenge")!;
      const state = start.searchParams.get("state")!;

      const { currentSeq } = await import("./lib/sync");
      const seqBefore = currentSeq();
      const startedAt = Date.now();
      const done = await app.request(`/api/connectors/callback/google?state=${state}&ticket=T1`);
      expect(done.headers.get("location")).toBe("/settings/connectors?connected=1");
      const yt = readConnectors("ana").accounts.find((a) => a.platform === "youtube")!;
      expect(yt).toMatchObject({ handle: "tinyacrobatics", token: "t1", refresh: "r1", issuer: "service" });
      // the person's open windows are told (the way back is no write of theirs), and the account carries this sign-in's time
      expect(currentSeq()).toBeGreaterThan(seqBefore);
      expect(yt.connectedAt).toBeGreaterThanOrEqual(startedAt);
      // no tokens in any address the browser saw
      expect(asked.join(" ")).not.toContain("t1");

      // a renewal of a service login goes back to the service
      expect(await freshToken({ ...yt, expiresAt: Date.now() }, serviceRefresh)).toMatchObject({ token: "t2", refresh: "r1" });

      // a ticket the service refuses (another install's verifier) ends as an error, not an account
      const again = new URL((await app.request("/api/connectors/login/google")).headers.get("location")!);
      challenge = "someone-else";
      expect((await app.request(`/api/connectors/callback/google?state=${again.searchParams.get("state")}&ticket=T1`)).headers.get("location")).toContain("error=");
    } finally {
      delete process.env.PLATFORM_SIGNIN_ORIGIN;
      forgetServiceLogins();
    }
  });

  it("an offline service hides its sign-ins and is asked again only after a minute", async () => {
    const { forgetServiceLogins, issuerFor } = await import("./lib/connectors/signin-service");
    process.env.PLATFORM_SIGNIN_ORIGIN = "https://svc.test";
    forgetServiceLogins();
    let n = 0;
    vi.stubGlobal("fetch", async () => {
      n++;
      throw new Error("offline");
    });
    try {
      expect([await issuerFor("meta"), await issuerFor("google")]).toEqual(["local", null]);
      await issuerFor("google");
      expect(n).toBe(1);
    } finally {
      delete process.env.PLATFORM_SIGNIN_ORIGIN;
      forgetServiceLogins();
    }
  });
});

describe("YouTube by @handle", () => {
  it("reads a public channel through YouTube's own API on the person's key, and on Apify without one", async () => {
    const { saveMyKey } = await import("./my-keys");
    const { pullAccount } = await import("./lib/connectors/platforms");
    const a = { key: "youtube:tinyacrobatics", platform: "youtube" as const, platformId: "tinyacrobatics", handle: "tinyacrobatics", via: "apify" as const, connectedAt: 0 };
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const u = new URL(String(url));
      asked.push(u.hostname + u.pathname);
      if (u.hostname === "api.apify.com") return Response.json([], { status: 401 });
      expect(u.searchParams.get("key")).toBe("yt-key");
      if (u.pathname.endsWith("/channels")) {
        expect(u.searchParams.get("forHandle")).toBe("@tinyacrobatics");
        return Response.json({ items: [{ id: "UC1", snippet: { title: "Tiny Acrobatics" }, statistics: { subscriberCount: "910", viewCount: "50000", videoCount: "2" }, contentDetails: { relatedPlaylists: { uploads: "UU1" } } }] });
      }
      if (u.pathname.endsWith("/playlistItems")) return Response.json({ items: [{ snippet: { resourceId: { videoId: "v1" } } }] });
      if (u.pathname.endsWith("/videos")) return Response.json({ items: [{ id: "v1", snippet: { title: "Crawl", publishedAt: "2026-11-01T00:00:00Z" }, statistics: { viewCount: "1200", likeCount: "80" }, contentDetails: { duration: "PT30S" } }] });
      return Response.json({}, { status: 404 });
    });
    saveMyKey("ana", "YOUTUBE_API_KEY", "yt-key");
    const got = await pullAccount(a, "ana");
    expect(got).toMatchObject({ name: "Tiny Acrobatics", stats: { followers: 910, views: 50000, posts: 2 } });
    expect(got.posts[0]).toMatchObject({ id: "v1", views: 1200, likes: 80, duration: 30 });
    expect(asked.every((x) => x.startsWith("www.googleapis.com"))).toBe(true);
    const view = (await (await app.request("/api/connectors")).json()) as { youtubeKey?: boolean };
    expect(view.youtubeKey).toBe(true);

    saveMyKey("ana", "YOUTUBE_API_KEY", null);
    asked.length = 0;
    await expect(pullAccount(a, "ana")).rejects.toThrow();
    expect(asked.some((x) => x.startsWith("www.googleapis.com"))).toBe(false);
  });
});
