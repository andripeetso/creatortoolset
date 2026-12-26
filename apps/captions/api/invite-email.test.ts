import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// Settings → Team's "Send invite": the link emailed through Resend (api/lib/mail.ts), only on a server with its keys.
process.env.DATA_DIR = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "invite-email-"));
process.env.APP_SECRET = "invite-email-secret";
process.env.CT_MODE = "hosted";
delete process.env.RESEND_API_KEY;
delete process.env.MAIL_FROM;

const { default: app } = await import("./boot");
const { env } = await import("./lib/env");

const call = (method: string, url: string, cookie?: string, body?: unknown) =>
  Promise.resolve(
    app.request(`https://tools.example.com${url}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
const login = async () =>
  ((await call("POST", "/api/auth/login", undefined, { username: env.adminUsername, password: env.appSecret })).headers.get("set-cookie") ?? "").split(";")[0];
const invites = async (cookie: string) => ((await (await call("GET", "/api/workspace", cookie)).json()) as { invites: { email?: string }[]; mail?: boolean });
const makeInvite = async (cookie: string, body: unknown = {}) => {
  const res = await call("POST", "/api/workspace/invites", cookie, body);
  expect(res.status).toBe(200);
  return (await res.json()) as { invite: { id: string }; token: string };
};

afterEach(() => vi.unstubAllGlobals());

it("emails the invite link only when the server has Resend's keys, and keeps no link it failed to send", async () => {
  const cookie = await login();
  expect((await invites(cookie)).mail).toBe(false);
  expect((await call("POST", "/api/workspace/invites", cookie, { email: "ann@example.com" })).status).toBe(400);

  process.env.RESEND_API_KEY = "re_test";
  process.env.MAIL_FROM = "Creator Toolset <invites@example.com>";
  const sent: { to: string[]; text: string; from: string }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe("https://api.resend.com/emails");
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ id: "1" });
  });
  expect((await call("POST", "/api/workspace/invites", cookie, { email: "not an email" })).status).toBe(400);
  const made = await call("POST", "/api/workspace/invites", cookie, { email: " Ann@Example.com " });
  expect(made.status).toBe(200);
  const { token } = (await made.json()) as { token: string };
  expect(sent).toHaveLength(1);
  expect(sent[0].to).toEqual(["ann@example.com"]);
  expect(sent[0].text).toContain(`https://tools.example.com/join/${token}`);
  expect((await invites(cookie)).invites.map((i) => i.email)).toEqual(["ann@example.com"]);

  vi.stubGlobal("fetch", async () => Response.json({ message: "domain not verified" }, { status: 403 }));
  const failed = await call("POST", "/api/workspace/invites", cookie, { email: "bo@example.com" });
  expect(failed.status).toBe(500);
  expect(((await failed.json()) as { error: string }).error).toContain("domain not verified");
  expect((await invites(cookie)).invites).toHaveLength(1);
});

it("the join page names the inviter by their name, and the new account keeps the name it was given", async () => {
  const cookie = await login();
  const { findUser, setDisplayName } = await import("./users");
  setDisplayName(findUser(env.adminUsername)!, "Andri");
  vi.stubGlobal("fetch", async () => Response.json({ id: "1" }));
  const { token } = (await (await call("POST", "/api/workspace/invites", cookie, {})).json()) as { token: string };
  expect(((await (await call("GET", `/api/auth/invite/${token}`)).json()) as { invitedBy: string }).invitedBy).toBe("Andri");
  expect((await call("POST", `/api/auth/invite/${token}`, undefined, { name: " Ann Lee ", username: "ann", password: "ann-secret-123" })).status).toBe(200);
  expect(findUser("ann")?.displayName).toBe("Ann Lee");
});

it("access set on a pending invite is what the person gets once they join", async () => {
  const cookie = await login();
  const { findUser } = await import("./users");
  const { invite, token } = await makeInvite(cookie);
  const set = await call("PATCH", `/api/workspace/invites/${invite.id}`, cookie, { off: ["design", 42], scripts: true });
  expect(set.status).toBe(200);
  const shown = ((await set.json()) as { invites: { id: string; off: string[]; scripts: boolean }[] }).invites.find((i) => i.id === invite.id);
  expect(shown).toMatchObject({ off: ["design"], scripts: true });
  expect((await call("PATCH", `/api/workspace/invites/${invite.id}`, cookie, { scripts: "yes" })).status).toBe(400);
  expect((await call("PATCH", "/api/workspace/invites/nope", cookie, { scripts: true })).status).toBe(404);

  expect((await call("POST", `/api/auth/invite/${token}`, undefined, { name: "Bo", username: "bo", password: "bo-secret-12" })).status).toBe(200);
  // WS-14: invite access restrictions are stored per-workspace on membership, never mutating global users.json
  expect(findUser("bo")?.off).not.toContain("design");
  const view = (await (await call("GET", "/api/workspace", cookie)).json()) as { members: { username: string; off?: string[]; scripts?: boolean }[] };
  expect(view.members.find((m) => m.username === "bo")).toMatchObject({ off: ["design"], scripts: true });
});

async function makeBrand(owner = env.adminUsername, id = "bbbbbbbb-0000-4000-8000-0000000000aa") {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const dir = path.join(process.env.DATA_DIR!, "workshop", "projects");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, owner, name: "Tiny Acrobatics", createdAt: 1, updatedAt: 1 }));
  return id;
}

it("the email and the join page name the workspaces the invite gives and the server, else the server alone", async () => {
  const cookie = await login();
  const id = await makeBrand();
  process.env.RESEND_API_KEY = "re_test";
  process.env.MAIL_FROM = "Creator Toolset <invites@example.com>";
  const sent: { subject: string; text: string }[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => (sent.push(JSON.parse(String(init.body))), Response.json({ id: "1" })));
  const { token } = (await (await call("POST", "/api/workspace/invites", cookie, { email: "cy@example.com", workspaces: [id] })).json()) as { token: string };
  expect(sent[0]!.subject).toContain("to Tiny Acrobatics on Creator Toolset");
  expect(sent[0]!.text).toContain("work in Tiny Acrobatics on tools.example.com");
  expect(await (await call("GET", `/api/auth/invite/${token}`)).json()).toMatchObject({ workspace: "Team", target: "Tiny Acrobatics", server: "tools.example.com" });
  await call("POST", "/api/workspace/invites", cookie, { email: "di@example.com" });
  expect(sent[1]!.text).toContain("work in tools.example.com.");
});

it("a used link says so: a member who opens it again is in, anyone else can't join with it, and it leaves the pending list", async () => {
  const cookie = await login();
  const { invite, token } = await makeInvite(cookie);
  const url = `/api/auth/invite/${token}`;
  const pending = async () => ((await (await call("GET", "/api/workspace", cookie)).json()) as { invites: { id: string }[] }).invites.some((i) => i.id === invite.id);
  // the owner trying their own link does not use it up
  expect((await call("POST", url, cookie, {})).status).toBe(200);
  expect(await pending()).toBe(true);

  const joined = await call("POST", url, undefined, { name: "Ed", username: "ed", password: "ed-secret-123" });
  const ed = (joined.headers.get("set-cookie") ?? "").split(";")[0];
  expect(await (await call("GET", url, ed)).json()).toMatchObject({ used: true, member: true, signedInAs: "ed" });
  expect(await (await call("GET", url)).json()).toMatchObject({ used: true, member: false });
  expect((await call("POST", url, ed, {})).status).toBe(200);
  expect((await call("POST", url, undefined, { name: "Flo", username: "flo", password: "flo-secret-12" })).status).toBe(410);
  expect((await import("./users")).findUser("flo")).toBeNull();
  expect(await pending()).toBe(false);
});

it("checks the second team's rule and reports actual workspace access when a member returns", async () => {
  const { createUser, linkIdentity } = await import("./users");
  const { addMember, createInvite, createWorkspace, inviteByToken, setSignInWith, updateMember, workspaceOf, workspaceRoleOf } = await import("./lib/workspaces");
  const { sessionCookieFor } = await import("./auth");
  const owner = createUser("second-owner", "owner-password");
  linkIdentity(owner, { provider: "google", sub: "second-google", email: "" });
  const team = createWorkspace(owner.username, "Second team");
  const brand = await makeBrand(owner.username, "bbbbbbbb-0000-4000-8000-0000000000bb");
  const guest = createUser("two-teams", "guest-password");
  addMember(workspaceOf(env.adminUsername)!, guest.username);
  const cookie = sessionCookieFor(guest.username, false)!;
  setSignInWith(team, owner.username, ["google"]);
  const { token } = createInvite(team, team.members[0]!, { workspaces: [brand] });
  const url = `/api/auth/invite/${token}`;
  const info = async () => (await call("GET", url, cookie)).json();
  expect(await info()).toMatchObject({ needsLink: true, member: false });
  expect((await call("POST", url, undefined, { username: "wrong-method", password: "guest-password" })).status).toBe(403);
  expect((await call("POST", url, cookie, {})).status).toBe(403);
  expect(inviteByToken(token)?.used).toBe(false);
  linkIdentity(guest, { provider: "google", sub: "guest-google", email: "" });
  expect((await call("POST", url, cookie, {})).status).toBe(200);
  expect(workspaceRoleOf(guest.username, brand)).toBe("editor");
  expect(await info()).not.toHaveProperty("missingWorkspaces");
  updateMember(team, guest.username, "owner", { workspaces: [] });
  expect(await info()).toMatchObject({ member: true, missingWorkspaces: "Tiny Acrobatics" });
  const fresh = createInvite(team, team.members[0]!, { workspaces: [brand] });
  const other = `/api/auth/invite/${fresh.token}`;
  expect(await (await call("GET", other, cookie)).json()).toMatchObject({ member: true, missingWorkspaces: "Tiny Acrobatics" });
  await call("POST", other, cookie, {});
  expect(inviteByToken(fresh.token)?.used).toBe(false);
  expect(workspaceRoleOf(guest.username, brand)).toBeNull();
});

it("refuses an edit if the invite is accepted while the server checks workspace ownership", async () => {
  const cookie = await login();
  const brand = await makeBrand();
  const { invite, token } = await makeInvite(cookie, { workspaces: [brand] });
  const projects = await import("./lib/workshop/workspace");
  const read = projects.ownedProjects;
  const duringEdit = vi.spyOn(projects, "ownedProjects").mockImplementationOnce(async (owner) => {
    const joined = await call("POST", `/api/auth/invite/${token}`, undefined, { username: "early", password: "early-password" });
    expect(joined.status).toBe(200);
    return read(owner);
  });
  try {
    const change = await call("PATCH", `/api/workspace/invites/${invite.id}`, cookie, { workspaces: [] });
    expect(change.status).toBe(409);
    expect(await change.json()).toMatchObject({ error: expect.stringContaining("Members") });
  } finally {
    duringEdit.mockRestore();
  }
  const { inviteByToken, workspaceRoleOf } = await import("./lib/workspaces");
  expect(workspaceRoleOf("early", brand)).toBe("editor");
  expect(inviteByToken(token)?.invite.workspaces).toEqual([brand]);
  expect((await call("DELETE", `/api/workspace/invites/${invite.id}`, cookie)).status).toBe(404);
  expect(inviteByToken(token)?.used).toBe(true);
});

it("removing a workspace from an open invite also removes its role", async () => {
  const cookie = await login();
  const brand = await makeBrand();
  const { invite, token } = await makeInvite(cookie, { workspaceRoles: { [brand]: "reviewer" } });
  expect((await call("PATCH", `/api/workspace/invites/${invite.id}`, cookie, { workspaces: [] })).status).toBe(200);
  expect((await call("POST", `/api/auth/invite/${token}`, undefined, { username: "later", password: "later-password" })).status).toBe(200);
  expect((await import("./lib/workspaces")).workspaceRoleOf("later", brand)).toBeNull();
});
