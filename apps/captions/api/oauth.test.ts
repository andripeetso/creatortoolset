import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "oauth-"));
process.env.APP_SECRET = "oauth-test-secret";

const { createUser, dropAiKey, findUser, newAiKey, newApiKey } = await import("./users");
const { mintJobToken } = await import("./auth");
const app = (await import("./boot")).default;
const { LABELLED } = await import("./mcp");
const { backPath } = await import("./sign-in");

createUser("oauthowner", "password1");
const login = await app.request("/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ username: "oauthowner", password: "password1" }),
});
const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;

const REDIRECT = "https://chat.example.com/oauth/callback";
const register = async (body: Record<string, unknown> = { client_name: "Chat Example", redirect_uris: [REDIRECT] }) =>
  app.request("/api/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Register, sign in, press Allow: the code and the verifier that goes with it. */
async function allow(clientId: string, verifier = randomBytes(32).toString("base64url")) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "st8",
  });
  const page = await app.request(`/oauth/authorize?${q}`, { headers: { cookie } });
  expect(page.status).toBe(200);
  const html = await page.text();
  const ask = /name="ask" value="([^"]+)"/.exec(html)![1]!;
  const r = await app.request("/oauth/authorize", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ask, do: "allow" }) });
  expect(r.status).toBe(302);
  const to = new URL(r.headers.get("location")!);
  return { to, code: to.searchParams.get("code")!, verifier, html };
}
const token = (body: Record<string, string>, headers: Record<string, string> = {}) =>
  app.request("/api/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ grant_type: "authorization_code", redirect_uri: REDIRECT, ...body }) });
const mcp = (authorization: string) =>
  app.request("/api/mcp", { method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });

describe("OAuth for the MCP server", () => {
  it("points an AI app from a 401 to the metadata, and the metadata to the endpoints", async () => {
    const r = await mcp("");
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe('Bearer resource_metadata="http://localhost/.well-known/oauth-protected-resource/api/mcp"');
    const res = (await (await app.request("/.well-known/oauth-protected-resource/api/mcp")).json()) as { resource: string; authorization_servers: string[] };
    expect(res).toMatchObject({ resource: "http://localhost/api/mcp", authorization_servers: ["http://localhost"] });
    const meta = (await (await app.request("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(meta).toMatchObject({ authorization_endpoint: "http://localhost/oauth/authorize", token_endpoint: "http://localhost/api/oauth/token", code_challenge_methods_supported: ["S256"] });
  });

  it("sanitizes multi-hop and untrusted X-Forwarded-Proto headers in OAuth metadata and challenges", async () => {
    const prevPublicOrigin = process.env.PUBLIC_ORIGIN;
    delete process.env.PUBLIC_ORIGIN;
    try {
      const multiAuth = (await (
        await app.request("/.well-known/oauth-authorization-server", { headers: { "x-forwarded-proto": " HTTPS , http " } })
      ).json()) as Record<string, unknown>;
      expect(multiAuth).toMatchObject({
        issuer: "https://localhost",
        authorization_endpoint: "https://localhost/oauth/authorize",
        token_endpoint: "https://localhost/api/oauth/token",
      });

      const multiRes = (await (
        await app.request("/.well-known/oauth-protected-resource/api/mcp", { headers: { "x-forwarded-proto": " HTTPS , http " } })
      ).json()) as { resource: string; authorization_servers: string[] };
      expect(multiRes).toMatchObject({ resource: "https://localhost/api/mcp", authorization_servers: ["https://localhost"] });

      for (const bad of ["javascript", "https;id", "https://evil.example#", "ftp, https"]) {
        const meta = (await (
          await app.request("/.well-known/oauth-authorization-server", { headers: { "x-forwarded-proto": bad } })
        ).json()) as { issuer: string; authorization_endpoint: string };
        expect(meta.issuer).toBe("http://localhost");
        expect(meta.authorization_endpoint).toBe("http://localhost/oauth/authorize");

        const challenge = await app.request("/api/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-proto": bad },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        });
        expect(challenge.status).toBe(401);
        expect(challenge.headers.get("www-authenticate")).toBe(
          'Bearer resource_metadata="http://localhost/.well-known/oauth-protected-resource/api/mcp"',
        );
      }
    } finally {
      if (prevPublicOrigin === undefined) delete process.env.PUBLIC_ORIGIN;
      else process.env.PUBLIC_ORIGIN = prevPublicOrigin;
    }
  });

  it("signs in, asks, and hands back a named Full key that opens /api/mcp", async () => {
    const reg = (await (await register()).json()) as { client_id: string; token_endpoint_auth_method: string };
    expect(reg.token_endpoint_auth_method).toBe("none");
    const { to, code, verifier, html } = await allow(reg.client_id);
    expect(html).toContain("Connect Chat Example?");
    expect(to.origin + to.pathname).toBe(REDIRECT);
    expect(to.searchParams.get("state")).toBe("st8");

    // the wrong verifier spends the code
    expect((await token({ code, client_id: reg.client_id, code_verifier: "x".repeat(43) })).status).toBe(400);
    expect((await token({ code, client_id: reg.client_id, code_verifier: verifier })).status).toBe(400);

    const again = await allow(reg.client_id);
    const t = (await (await token({ code: again.code, client_id: reg.client_id, code_verifier: again.verifier })).json()) as { access_token: string; token_type: string };
    expect(t.token_type).toBe("Bearer");
    expect((await mcp(`Bearer ${t.access_token}`)).status).toBe(200);
    expect(findUser("oauthowner")!.aiKeys?.map((k) => k.name)).toContain("Chat Example");
    // it speaks MCP and nothing else: the account's other routes stay shut to it, where a pasted Full key opens them
    const sessions = (authorization: string) => app.request("/api/workshop/sessions", { headers: { authorization } });
    expect((await sessions(`Bearer ${t.access_token}`)).status).toBe(401);
    expect((await app.request("/api/review/assets", { headers: { authorization: `Bearer ${t.access_token}` } })).status).toBe(401);
    expect((await sessions(`Bearer ${newApiKey(findUser("oauthowner")!, "full")}`)).status).toBe(200);
    // and its tools still do their work, as the account
    const made = await app.request("/api/mcp", { method: "POST", headers: { authorization: `Bearer ${t.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "workshop_new_session", arguments: { title: "Through MCP" } } }) });
    expect(((await made.json()) as { result: { isError?: boolean } }).result.isError).toBeUndefined();
    // once only
    expect((await token({ code: again.code, client_id: reg.client_id, code_verifier: again.verifier })).status).toBe(400);
  });

  it("sends a signed-out browser to sign in first, and back here after", async () => {
    const reg = (await (await register()).json()) as { client_id: string };
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: "a".repeat(43), code_challenge_method: "S256" });
    const r = await app.request(`/oauth/authorize?${q}`);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(`/login?next=${encodeURIComponent(`/oauth/authorize?${q}`)}`);
  });

  it("a provider sign-in keeps the whole request to come back to (Claude's, two return links, a long state)", async () => {
    const reg = (await (await register({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"] })).json()) as { client_id: string };
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: "a".repeat(43), code_challenge_method: "S256", state: "s".repeat(43), resource: "https://creatortoolset.com/api/mcp", scope: "" });
    // what the login page's buttons send as next= (AuthGate backHere): the login page with its own next=
    const back = `/login?${new URLSearchParams({ next: `/oauth/authorize?${q}` })}`;
    expect(back.length).toBeGreaterThan(500);
    expect(backPath(back)).toBe(back);
  });

  it("refuses a return link it wasn't registered with, a forged client and a forged Allow", async () => {
    const reg = (await (await register()).json()) as { client_id: string };
    const bad = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://evil.example/cb", code_challenge: "a".repeat(43), code_challenge_method: "S256" });
    expect((await app.request(`/oauth/authorize?${bad}`, { headers: { cookie } })).status).toBe(400);
    const forged = new URLSearchParams({ ...Object.fromEntries(bad), client_id: reg.client_id.replace(/\.[^.]+$/, ".AAAA"), redirect_uri: REDIRECT });
    expect((await app.request(`/oauth/authorize?${forged}`, { headers: { cookie } })).status).toBe(400);
    const post = await app.request("/oauth/authorize", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ask: "e30.AAAA", do: "allow" }) });
    expect(post.status).toBe(400);
    expect((await register({ redirect_uris: ["http://evil.example/cb"] })).status).toBe(400);
  });

  it("Cancel goes back with access_denied", async () => {
    const reg = (await (await register()).json()) as { client_id: string };
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: "a".repeat(43), code_challenge_method: "S256", state: "s" });
    const html = await (await app.request(`/oauth/authorize?${q}`, { headers: { cookie } })).text();
    const ask = /name="ask" value="([^"]+)"/.exec(html)![1]!;
    const r = await app.request("/oauth/authorize", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ask, do: "deny" }) });
    expect(r.headers.get("location")).toBe(`${REDIRECT}?error=access_denied&state=s`);
  });

  it("a client registered with a secret must send it", async () => {
    const reg = (await (await register({ client_name: "Secretive", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" })).json()) as { client_id: string; client_secret: string };
    const a = await allow(reg.client_id);
    expect((await token({ code: a.code, client_id: reg.client_id, code_verifier: a.verifier })).status).toBe(401);
    const b = await allow(reg.client_id);
    const basic = Buffer.from(`${encodeURIComponent(reg.client_id)}:${encodeURIComponent(reg.client_secret)}`).toString("base64");
    expect((await token({ code: b.code, code_verifier: b.verifier }, { authorization: `Basic ${basic}` })).status).toBe(200);
  });

  it("assigns a known brand name only when every redirect_uri matches that brand, and returns 401 on malformed Basic auth", async () => {
    const nameOf = async (body: Record<string, unknown>) =>
      ((await (await register(body)).json()) as { client_name: string }).client_name;

    expect(await nameOf({ client_name: "custom", redirect_uris: ["https://claude.ai/cb", "https://claude.com/cb"] })).toBe("Claude");
    expect(await nameOf({ client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/cb", "https://evil.example/cb"] })).toBe("chatgpt.com");
    expect(await nameOf({ client_name: "Claude", redirect_uris: ["https://chatgpt.com/cb", "https://claude.ai/cb"] })).toBe("chatgpt.com");
    expect(await nameOf({ client_name: "  cLaUdE  ", redirect_uris: ["https://evil.example/cb"] })).toBe("evil.example");
    expect(await nameOf({ client_name: "chatgpt", redirect_uris: ["https://evil.example/cb"] })).toBe("evil.example");

    const badBasic = Buffer.from("%ZZ:secret").toString("base64");
    const res = await token({ code: "x", code_verifier: "a".repeat(43) }, { authorization: `Basic ${badBasic}` });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_client" });
  });

  it("refuses /oauth/authorize (GET and POST) for an unlinked member whose workspace requires provider sign-in", async () => {
    const { linkIdentity } = await import("./users");
    const { addMember, setSignInWith, workspaceOf } = await import("./lib/workspaces");
    const reg = (await (await register()).json()) as { client_id: string };
    createUser("unlinked", "password1");
    const uLogin = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "unlinked", password: "password1" }),
    });
    const uCookie = (uLogin.headers.get("set-cookie") ?? "").split(";")[0]!;
    const q = new URLSearchParams({
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: REDIRECT,
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
      state: "st9",
    });
    // Obtain a valid signed ask form before the workspace rule turns on so we can also test POST enforcement.
    const beforeHtml = await (await app.request(`/oauth/authorize?${q}`, { headers: { cookie: uCookie } })).text();
    const ask = /name="ask" value="([^"]+)"/.exec(beforeHtml)?.[1];
    expect(ask).toBeTruthy();

    const admin = findUser("admin")!;
    linkIdentity(admin, { provider: "google", sub: "g-admin-oauth", email: "admin@example.com" });
    const ws = workspaceOf("admin")!;
    addMember(ws, "unlinked");
    setSignInWith(ws, "admin", ["google"]);
    try {
      const getRes = await app.request(`/oauth/authorize?${q}`, { headers: { cookie: uCookie } });
      expect(getRes.status).toBe(400);
      expect(await getRes.text()).toContain("Google or Apple");

      const postRes = await app.request("/oauth/authorize", {
        method: "POST",
        headers: { cookie: uCookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ask: ask!, do: "allow" }),
      });
      expect(postRes.status).toBe(400);
      expect(postRes.headers.get("location")).toBeNull();
      expect(await postRes.text()).toContain("Google or Apple");
    } finally {
      setSignInWith(ws, "admin", []);
    }
  });
});

it("names a known app's key after its Settings row, and connecting again replaces the key", async () => {
  const reg = (await (await register({ client_name: "openai-mcp", redirect_uris: [REDIRECT.replace("chat.example.com", "chatgpt.com")] })).json()) as { client_id: string; client_name: string };
  expect(reg.client_name).toBe("ChatGPT");
  const once = async () => {
    const verifier = randomBytes(32).toString("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://chatgpt.com/oauth/callback", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
    const ask = /name="ask" value="([^"]+)"/.exec(await (await app.request(`/oauth/authorize?${q}`, { headers: { cookie } })).text())![1]!;
    const r = await app.request("/oauth/authorize", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ask, do: "allow" }) });
    const code = new URL(r.headers.get("location")!).searchParams.get("code")!;
    const t = await app.request("/api/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, code_verifier: verifier }) });
    return ((await t.json()) as { access_token: string }).access_token;
  };
  // a key Install made, under the name an app could claim for itself, is left alone
  const installed = newAiKey(findUser("oauthowner")!, "ChatGPT").key;
  const first = await once();
  const second = await once();
  expect(findUser("oauthowner")!.aiKeys!.filter((k) => k.name === "ChatGPT" && k.oauth)).toHaveLength(1);
  expect((await mcp(`Bearer ${first}`)).status).toBe(401);
  expect((await mcp(`Bearer ${second}`)).status).toBe(200);
  expect((await mcp(`Bearer ${installed}`)).status).toBe(200);
});

it("a sign-in replaces only its own client's earlier key: another device's key of the same app stays, and a refresh rotates just its key", async () => {
  const owner = findUser("oauthowner")!;
  const signIn = async (clientId: string) => {
    const { code, verifier } = await allow(clientId);
    return (await (await token({ code, client_id: clientId, code_verifier: verifier })).json()) as { access_token: string; refresh_token: string };
  };
  const mine = (await (await register({ client_name: "Scoped App", redirect_uris: [REDIRECT] })).json()) as { client_id: string };
  const theirs = (await (await register({ client_name: "Scoped App", redirect_uris: [REDIRECT, "https://other.example.com/oauth/callback"] })).json()) as { client_id: string };
  const a1 = await signIn(mine.client_id);
  const b1 = await signIn(theirs.client_id);
  expect((await mcp(`Bearer ${a1.access_token}`)).status).toBe(200);
  expect((await mcp(`Bearer ${b1.access_token}`)).status).toBe(200);

  const a2 = await signIn(mine.client_id);
  expect((await mcp(`Bearer ${a1.access_token}`)).status).toBe(401);
  expect((await mcp(`Bearer ${a2.access_token}`)).status).toBe(200);
  expect((await mcp(`Bearer ${b1.access_token}`)).status).toBe(200);

  const refreshed = (await (
    await token({ grant_type: "refresh_token", client_id: mine.client_id, refresh_token: a2.refresh_token })
  ).json()) as { access_token: string };
  expect((await mcp(`Bearer ${a2.access_token}`)).status).toBe(401);
  expect((await mcp(`Bearer ${refreshed.access_token}`)).status).toBe(200);
  expect((await mcp(`Bearer ${b1.access_token}`)).status).toBe(200);
  expect(owner.aiKeys!.filter((k) => k.oauth && k.name === "Scoped App")).toHaveLength(2);
});

it("a sign-in's key lasts 90 days, then the AI app is challenged to sign in again", async () => {
  const owner = findUser("oauthowner")!;
  const key = newAiKey(owner, "Expiring app", true).key;
  const entry = owner.aiKeys!.find((k) => k.name === "Expiring app")!;
  expect(entry.expires! - Date.now()).toBeCloseTo(90 * 24 * 3600_000, -4);
  expect((await mcp(`Bearer ${key}`)).status).toBe(200);
  entry.expires = Date.now() - 1;
  const late = await mcp(`Bearer ${key}`);
  expect(late.status).toBe(401);
  expect(late.headers.get("www-authenticate")).toBeTruthy();
});

it("truncates long redirect hosts to 60 chars and deduplicates long AI key names on reconnect", async () => {
  const longHost = `${"a".repeat(55)}.example.com`;
  expect(longHost.length).toBeGreaterThan(60);
  const reg = (await (
    await register({ client_name: "Claude", redirect_uris: [`https://${longHost}/oauth/callback`] })
  ).json()) as { client_name: string };
  expect(reg.client_name).toBe(longHost.slice(0, 60));
  expect(reg.client_name.length).toBe(60);

  const owner = findUser("oauthowner")!;
  const longName = `Tiny Acrobatics ${"x".repeat(70)}`;
  const k1 = newAiKey(owner, longName, true).key;
  const k2 = newAiKey(owner, longName, true).key;
  const matching = owner.aiKeys!.filter((k) => k.oauth && k.name === longName.trim().slice(0, 60));
  expect(matching).toHaveLength(1);
  expect((await mcp(`Bearer ${k1}`)).status).toBe(401);
  expect((await mcp(`Bearer ${k2}`)).status).toBe(200);
});

describe("OAuth refresh tokens", () => {
  const refresh = (body: Record<string, string>, headers: Record<string, string> = {}) =>
    app.request("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams({ grant_type: "refresh_token", ...body }),
    });

  it("advertises refresh_token, rotates access and refresh tokens cleanly, and revokes on replay or Settings removal", async () => {
    const meta = (await (await app.request("/.well-known/oauth-authorization-server")).json()) as { grant_types_supported: string[] };
    expect(meta.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);

    const reg = (await (await register({ client_name: "Rotating App", redirect_uris: [REDIRECT] })).json()) as {
      client_id: string;
      grant_types: string[];
    };
    expect(reg.grant_types).toEqual(["authorization_code", "refresh_token"]);

    const otherReg = (await (await register({ client_name: "Other App", redirect_uris: [REDIRECT] })).json()) as { client_id: string };

    const { code, verifier } = await allow(reg.client_id);
    const first = (await (await token({ code, client_id: reg.client_id, code_verifier: verifier })).json()) as {
      access_token: string;
      token_type: string;
      expires_in: number;
      refresh_token: string;
    };
    expect(first.token_type).toBe("Bearer");
    expect(first.expires_in).toBeGreaterThan(89 * 24 * 3600);
    expect(first.refresh_token).toBeTruthy();
    expect((await mcp(`Bearer ${first.access_token}`)).status).toBe(200);

    // another client cannot use this refresh token
    const wrongClient = await refresh({ client_id: otherReg.client_id, refresh_token: first.refresh_token });
    expect(wrongClient.status).toBe(400);
    expect(await wrongClient.json()).toEqual({ error: "invalid_grant" });

    // even after the access token expires, the refresh token rotates both tokens
    const owner = findUser("oauthowner")!;
    const firstEntry = owner.aiKeys!.find((k) => k.name === "Rotating App" && k.oauth)!;
    firstEntry.expires = Date.now() - 1;
    expect((await mcp(`Bearer ${first.access_token}`)).status).toBe(401);

    const rotatedRes = await refresh({ client_id: reg.client_id, refresh_token: first.refresh_token });
    expect(rotatedRes.status).toBe(200);
    const second = (await rotatedRes.json()) as {
      access_token: string;
      token_type: string;
      expires_in: number;
      refresh_token: string;
    };
    expect(second.access_token).not.toBe(first.access_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(second.expires_in).toBeGreaterThan(89 * 24 * 3600);
    expect((await mcp(`Bearer ${second.access_token}`)).status).toBe(200);
    expect((await mcp(`Bearer ${first.access_token}`)).status).toBe(401);

    // replaying the old refresh token is refused
    const replay = await refresh({ client_id: reg.client_id, refresh_token: first.refresh_token });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: "invalid_grant" });

    // Remove in Settings → Headless access (dropAiKey) ends both the access token and the refresh token
    const currentEntry = owner.aiKeys!.find((k) => k.name === "Rotating App" && k.oauth)!;
    dropAiKey(owner, currentEntry.id);
    expect((await mcp(`Bearer ${second.access_token}`)).status).toBe(401);
    const afterRemove = await refresh({ client_id: reg.client_id, refresh_token: second.refresh_token });
    expect(afterRemove.status).toBe(400);
    expect(await afterRemove.json()).toEqual({ error: "invalid_grant" });

    // non-expiring installed AI keys stay unaffected
    const installed = newAiKey(owner, "Installed Permanent");
    expect(owner.aiKeys!.find((k) => k.id === installed.id)?.expires).toBeUndefined();
    expect((await mcp(`Bearer ${installed.key}`)).status).toBe(200);
  });

  it("requires client_secret on refresh_token for confidential clients", async () => {
    const reg = (await (await register({ client_name: "Secret Refresh", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post" })).json()) as {
      client_id: string;
      client_secret: string;
    };
    const { code, verifier } = await allow(reg.client_id);
    const first = (await (await token({ code, client_id: reg.client_id, client_secret: reg.client_secret, code_verifier: verifier })).json()) as {
      refresh_token: string;
    };
    expect((await refresh({ client_id: reg.client_id, refresh_token: first.refresh_token })).status).toBe(401);
    expect((await refresh({ client_id: reg.client_id, client_secret: reg.client_secret, refresh_token: first.refresh_token })).status).toBe(200);
  });

  it("normalizes client_name with whitespace crossing the 60-char boundary so refresh_token succeeds", async () => {
    const boundaryName = `My App${" ".repeat(54)}X`;
    const reg = (await (await register({ client_name: boundaryName, redirect_uris: [REDIRECT] })).json()) as {
      client_id: string;
      client_name: string;
    };
    expect(reg.client_name).toBe("My App");
    const { code, verifier } = await allow(reg.client_id);
    const first = (await (await token({ code, client_id: reg.client_id, code_verifier: verifier })).json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(first.refresh_token).toBeTruthy();

    const refreshed = await refresh({ client_id: reg.client_id, refresh_token: first.refresh_token });
    expect(refreshed.status).toBe(200);
    const second = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(second.access_token).not.toBe(first.access_token);
    expect((await mcp(`Bearer ${second.access_token}`)).status).toBe(200);
  });

  it("keeps active OAuth sessions on other devices with the same client name and rotates only the refreshed device key", async () => {
    const devAReg = (await (await register({ client_name: "Tiny Acrobatics Desktop", redirect_uris: [REDIRECT] })).json()) as { client_id: string };
    const devBReg = (await (await register({ client_name: "Tiny Acrobatics Desktop", redirect_uris: [REDIRECT] })).json()) as { client_id: string };

    const grantA = await allow(devAReg.client_id);
    const tokA = (await (await token({ code: grantA.code, client_id: devAReg.client_id, code_verifier: grantA.verifier })).json()) as {
      access_token: string;
      refresh_token: string;
    };
    // Device A uses its token (sets usedAt)
    expect((await mcp(`Bearer ${tokA.access_token}`)).status).toBe(200);

    // Device B signs in with the same client_name: Device A's used token stays active
    const grantB = await allow(devBReg.client_id);
    const tokB = (await (await token({ code: grantB.code, client_id: devBReg.client_id, code_verifier: grantB.verifier })).json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect((await mcp(`Bearer ${tokA.access_token}`)).status).toBe(200);
    expect((await mcp(`Bearer ${tokB.access_token}`)).status).toBe(200);

    // Refreshing Device B rotates only Device B's key; Device A's access & refresh tokens remain valid
    const rotBRes = await refresh({ client_id: devBReg.client_id, refresh_token: tokB.refresh_token });
    expect(rotBRes.status).toBe(200);
    const tokB2 = (await rotBRes.json()) as { access_token: string; refresh_token: string };
    expect((await mcp(`Bearer ${tokB.access_token}`)).status).toBe(401);
    expect((await mcp(`Bearer ${tokB2.access_token}`)).status).toBe(200);
    expect((await mcp(`Bearer ${tokA.access_token}`)).status).toBe(200);

    const rotARes = await refresh({ client_id: devAReg.client_id, refresh_token: tokA.refresh_token });
    expect(rotARes.status).toBe(200);
  });
});

describe("MCP tool labels", () => {
  it("every built-in tool is labelled read, add or replace, with a title", async () => {
    type Listed = { result: { tools: Array<{ name: string; title?: string; annotations?: Record<string, unknown> }> } };
    // the dock lists every tool, and lists them without labels
    const dock = (await (await mcp(`Bearer ${mintJobToken("oauthowner", "turn-1")}`)).json()) as Listed;
    const names = dock.result.tools.map((t) => t.name);
    expect(names.length).toBeGreaterThan(30);
    expect(names.filter((n) => !LABELLED.has(n))).toEqual([]);
    expect(dock.result.tools.some((t) => t.annotations || t.title)).toBe(false);
    const key = `Bearer ${newApiKey(findUser("oauthowner")!, "full")}`;
    const list = (await (await mcp(key)).json()) as Listed;
    expect(list.result.tools.every((t) => t.title && t.annotations)).toBe(true);
    const search = list.result.tools.find((t) => t.name === "media_search")!;
    expect(search).toMatchObject({ title: "Media search", annotations: { readOnlyHint: true, destructiveHint: false } });
    expect(list.result.tools.find((t) => t.name === "editor_delete")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});
