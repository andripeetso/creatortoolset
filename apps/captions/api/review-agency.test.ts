import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVars } from "./auth";
import type { ReviewNotificationEvent } from "./review";
import type { SessionUser } from "./users";

const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "review-agency-"));
process.env.DATA_DIR = dataDir;
process.env.APP_SECRET = "review-agency-test-secret";

afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const BRAND_A = "aaaaaaaa-0000-4000-8000-000000000001";
const BRAND_B = "bbbbbbbb-0000-4000-8000-000000000002";
const OTHER_TEAM_BRAND = "cccccccc-0000-4000-8000-000000000003";

// Seed Workshop brand projects
const projectsDir = path.join(dataDir, "workshop", "projects");
mkdirSync(projectsDir, { recursive: true });
writeFileSync(
  path.join(projectsDir, `${BRAND_A}.json`),
  JSON.stringify({ id: BRAND_A, owner: "agency_owner", name: "Brand A", createdAt: 1, updatedAt: 1 }),
);
writeFileSync(
  path.join(projectsDir, `${BRAND_B}.json`),
  JSON.stringify({ id: BRAND_B, owner: "agency_owner", name: "Brand B", createdAt: 2, updatedAt: 2 }),
);
writeFileSync(
  path.join(projectsDir, `${OTHER_TEAM_BRAND}.json`),
  JSON.stringify({ id: OTHER_TEAM_BRAND, owner: "outsider", name: "Outsider Brand", createdAt: 3, updatedAt: 3 }),
);

// Seed default workspaces per user
const wsUsersDir = path.join(dataDir, "workshop", "users");
mkdirSync(wsUsersDir, { recursive: true });
writeFileSync(path.join(wsUsersDir, "agency_owner.json"), JSON.stringify({ currentProjectId: BRAND_A }));
writeFileSync(path.join(wsUsersDir, "teammate_a.json"), JSON.stringify({ currentProjectId: BRAND_A }));
writeFileSync(path.join(wsUsersDir, "teammate_b.json"), JSON.stringify({ currentProjectId: BRAND_B }));
writeFileSync(path.join(wsUsersDir, "outsider.json"), JSON.stringify({ currentProjectId: OTHER_TEAM_BRAND }));

// Seed multi-team workspaces.json:
// - Team 1 (agency): agency_owner (owner), teammate_a (granted BRAND_A), teammate_b (granted BRAND_B)
// - Team 2 (other): outsider (owner)
writeFileSync(
  path.join(dataDir, "workspaces.json"),
  JSON.stringify({
    workspaces: [
      {
        id: "team-agency",
        name: "Agency Team",
        plan: "team",
        comped: false,
        createdAt: 1,
        members: [
          { username: "agency_owner", role: "owner", ai: "own", budgetUsd: 0, joinedAt: 1 },
          { username: "teammate_a", role: "member", ai: "own", budgetUsd: 0, joinedAt: 2, workspaces: [BRAND_A] },
          { username: "teammate_b", role: "member", ai: "own", budgetUsd: 0, joinedAt: 3, workspaces: [BRAND_B] },
        ],
      },
      {
        id: "team-outsider",
        name: "Outsider Team",
        plan: "team",
        comped: false,
        createdAt: 1,
        members: [{ username: "outsider", role: "owner", ai: "own", budgetUsd: 0, joinedAt: 1 }],
      },
    ],
    invites: [],
    spend: {},
  }),
);

// Pre-load library/routes before editor/routes to avoid unrelated sibling watch/locate circular init order
await import("./library/routes");
const { inRequestWorkspace } = await import("./lib/workspace-scope");
const { createUser } = await import("./users");
const {
  reviewApp,
  answerComments,
  onReviewEvent,
  reviewJobsDone,
} = await import("./review");
const { workshopApp, workshopShareApp } = await import("./workshop");
const { editorApp } = await import("./editor/routes");
const { homeOf } = await import("./library/access");
const { createEdit, draftRev, editRev, saveDraft, serialFor } = await import("./editor/store");
const { emptyTracks } = await import("./editor/timeline");
const { announce, announceWrites, syncApp, workspaceSubscribers } = await import("./lib/sync");

// Create real persisted non-admin accounts so findUser() works for Finals eligibility & RBAC
createUser("agency_owner", "pass1234", { role: "user" });
createUser("teammate_a", "pass1234", { role: "user" });
createUser("teammate_b", "pass1234", { role: "user" });
createUser("outsider", "pass1234", { role: "user" });

function makeApp(route: Hono<{ Variables: AuthVars }>, defaultUser: SessionUser) {
  const app = new Hono<{ Variables: AuthVars }>();
  app.use("*", async (c, next) => {
    const asUser = c.req.header("x-test-user");
    if (asUser === "visitor") {
      c.set("user", { username: "visitor", role: "visitor", cloud: false, off: [] });
    } else if (asUser) {
      c.set("user", { username: asUser, role: asUser === "admin" ? "admin" : "user", cloud: false, off: [] });
    } else {
      c.set("user", defaultUser);
    }
    await next();
  });
  app.use("*", inRequestWorkspace);
  app.route("/", route);
  return app;
}

const ownerUser: SessionUser = { username: "agency_owner", role: "user", cloud: false, off: [] };
const reviewTestApp = makeApp(reviewApp, ownerUser);

const jsonReq = (method: string, body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

async function uploadReviewAsset(
  user: string,
  name: string,
  workspace: string,
  extra: { assetId?: string; projectId?: string } = {},
) {
  const bytes = Buffer.from(`fake-video:${name}:${Date.now()}`);
  const initRes = await reviewTestApp.request(
    "/uploads",
    jsonReq("POST", { name, size: bytes.length, ...extra }, { "x-test-user": user, "x-ct-workspace": workspace }),
  );
  if (initRes.status !== 200) return { status: initRes.status, body: await initRes.json() };
  const init = (await initRes.json()) as { id: string; partSize: number };
  await reviewTestApp.request(`/uploads/${init.id}/parts/1`, {
    method: "POST",
    headers: {
      "x-test-user": user,
      "upload-length": String(bytes.length),
      "upload-part-size": String(init.partSize),
      "content-length": String(bytes.length),
    },
    body: bytes,
  });
  const doneRes = await reviewTestApp.request(`/uploads/${init.id}/complete`, {
    method: "POST",
    headers: { "x-test-user": user },
  });
  await reviewJobsDone();
  return { status: doneRes.status, body: await doneRes.json() };
}

describe("WS-16: Workspace-scoped Review access, cross-workspace stack guard, and per-user seenAt", () => {
  it("lets a granted workspace teammate list, open, and upload V2 to a client asset while isolating other workspaces", async () => {
    const upA = await uploadReviewAsset("agency_owner", "BrandA_Cut.mp4", BRAND_A);
    expect(upA.status).toBe(200);
    const assetA = upA.body as { id: string; name: string; versions: { n: number }[] };

    const upB = await uploadReviewAsset("agency_owner", "BrandB_Cut.mp4", BRAND_B);
    expect(upB.status).toBe(200);
    const assetB = upB.body as { id: string; name: string };

    // Teammate A (granted BRAND_A) sees BrandA_Cut, not BrandB_Cut
    const listA = (await (
      await reviewTestApp.request("/", { headers: { "x-test-user": "teammate_a", "x-ct-workspace": BRAND_A } })
    ).json()) as { id: string; name: string }[];
    expect(listA.map((x) => x.id)).toContain(assetA.id);
    expect(listA.map((x) => x.id)).not.toContain(assetB.id);

    // Teammate A can open BrandA_Cut directly and upload V2 onto it
    const getA = await reviewTestApp.request(`/assets/${assetA.id}`, {
      headers: { "x-test-user": "teammate_a", "x-ct-workspace": BRAND_A },
    });
    expect(getA.status).toBe(200);

    const v2 = await uploadReviewAsset("teammate_a", "BrandA_Cut_V2.mp4", BRAND_A, { assetId: assetA.id });
    expect(v2.status).toBe(200);
    expect((v2.body as { versions: { n: number }[] }).versions.map((v) => v.n)).toEqual([1, 2]);

    // Teammate A is denied BrandB_Cut (both read and V2 upload)
    expect(
      (await reviewTestApp.request(`/assets/${assetB.id}`, { headers: { "x-test-user": "teammate_a", "x-ct-workspace": BRAND_B } })).status,
    ).toBe(404);
    const deniedV2 = await uploadReviewAsset("teammate_a", "Sneak.mp4", BRAND_B, { assetId: assetB.id });
    expect(deniedV2.status).toBe(404);

    // Outsider in another team is denied BrandA_Cut
    expect(
      (await reviewTestApp.request(`/assets/${assetA.id}`, { headers: { "x-test-user": "outsider" } })).status,
    ).toBe(404);

    // Cross-workspace stacking is blocked with 403 cross_workspace_stack (even for the owner!)
    const crossWsStack = await reviewTestApp.request(
      `/assets/${assetA.id}/stack`,
      jsonReq("POST", { from: assetB.id }, { "x-test-user": "agency_owner" }),
    );
    expect(crossWsStack.status).toBe(403);
    expect(await crossWsStack.json()).toMatchObject({ code: "cross_workspace_stack" });

    // Cross-project stacking inside the same workspace is also blocked with 403 cross_workspace_stack
    const folder1 = (await (
      await reviewTestApp.request("/projects", jsonReq("POST", { name: "Campaign 1" }, { "x-test-user": "agency_owner", "x-ct-workspace": BRAND_A }))
    ).json()) as { id: string };
    const folder2 = (await (
      await reviewTestApp.request("/projects", jsonReq("POST", { name: "Campaign 2" }, { "x-test-user": "agency_owner", "x-ct-workspace": BRAND_A }))
    ).json()) as { id: string };
    const f1Asset = (await uploadReviewAsset("agency_owner", "F1.mp4", BRAND_A, { projectId: folder1.id })).body as { id: string };
    const f2Asset = (await uploadReviewAsset("agency_owner", "F2.mp4", BRAND_A, { projectId: folder2.id })).body as { id: string };

    const crossProjStack = await reviewTestApp.request(
      `/assets/${f1Asset.id}/stack`,
      jsonReq("POST", { from: f2Asset.id }, { "x-test-user": "agency_owner" }),
    );
    expect(crossProjStack.status).toBe(403);
    expect(await crossProjStack.json()).toMatchObject({ code: "cross_workspace_stack" });
  });

  it("tracks unread comment counts independently per user via seenAtByUser", async () => {
    const up = await uploadReviewAsset("agency_owner", "SeenTrack.mp4", BRAND_A);
    const asset = up.body as { id: string };
    const shareRes = await reviewTestApp.request(
      `/assets/${asset.id}`,
      jsonReq("PATCH", { share: { enabled: true } }, { "x-test-user": "agency_owner" }),
    );
    const token = ((await shareRes.json()) as { share: { token: string } }).share.token;

    // External reviewer leaves a comment
    const cmRes = await reviewTestApp.request(
      `/s/${token}/comments`,
      jsonReq(
        "POST",
        { version: 1, text: "Tighten the intro", author: "Client Reviewer" },
        { "x-test-user": "visitor", "x-review-key": "guest-reviewer-key-123456" },
      ),
    );
    expect(cmRes.status).toBe(200);

    const unreadFor = async (user: string) => {
      const list = (await (
        await reviewTestApp.request("/", { headers: { "x-test-user": user, "x-ct-workspace": BRAND_A } })
      ).json()) as { id: string; newComments: number }[];
      return list.find((x) => x.id === asset.id)?.newComments;
    };

    expect(await unreadFor("agency_owner")).toBe(1);
    expect(await unreadFor("teammate_a")).toBe(1);

    // agency_owner opens the asset -> unread drops to 0 for agency_owner, stays 1 for teammate_a
    await reviewTestApp.request(`/assets/${asset.id}`, { headers: { "x-test-user": "agency_owner" } });
    expect(await unreadFor("agency_owner")).toBe(0);
    expect(await unreadFor("teammate_a")).toBe(1);

    // teammate_a opens the asset -> unread drops to 0 for teammate_a too
    await reviewTestApp.request(`/assets/${asset.id}`, { headers: { "x-test-user": "teammate_a" } });
    expect(await unreadFor("teammate_a")).toBe(0);
  });
});

describe("WS-16: Enterprise Review & Workshop share-link security, multi-stage approvals, lock & hooks", () => {
  it("enforces Review share scope (view_only / comment / approve), password unlock cookie, and expiry (410)", async () => {
    const up = await uploadReviewAsset("agency_owner", "ClientCut.mp4", BRAND_A);
    const asset = up.body as { id: string };

    // 1. Configure share link with scope: "view_only" and password
    const patch1 = await reviewTestApp.request(
      `/assets/${asset.id}`,
      jsonReq(
        "PATCH",
        { share: { enabled: true, scope: "view_only", password: "top-secret-client-pass" } },
        { "x-test-user": "agency_owner" },
      ),
    );
    expect(patch1.status).toBe(200);
    const patched = (await patch1.json()) as { share: { token: string; hasPassword: boolean; scope: string; passwordHash?: string } };
    expect(patched.share.hasPassword).toBe(true);
    expect(patched.share.scope).toBe("view_only");
    expect(patched.share.passwordHash).toBeUndefined();
    const token = patched.share.token;

    // Without password -> 401 password_required
    const noPass = await reviewTestApp.request(`/s/${token}`, { headers: { "x-test-user": "visitor" } });
    expect(noPass.status).toBe(401);
    expect(await noPass.json()).toMatchObject({ code: "password_required" });

    // Wrong password on /unlock -> 401 invalid_password
    const badUnlock = await reviewTestApp.request(
      `/s/${token}/unlock`,
      jsonReq("POST", { password: "wrong-password" }, { "x-test-user": "visitor" }),
    );
    expect(badUnlock.status).toBe(401);
    expect(await badUnlock.json()).toMatchObject({ code: "invalid_password" });

    // Correct password on /unlock -> 200 + HttpOnly cookie
    const goodUnlock = await reviewTestApp.request(
      `/s/${token}/unlock`,
      jsonReq("POST", { password: "top-secret-client-pass" }, { "x-test-user": "visitor" }),
    );
    expect(goodUnlock.status).toBe(200);
    const setCookieHeader = goodUnlock.headers.get("set-cookie") ?? "";
    expect(setCookieHeader).toContain("HttpOnly");
    const cookiePair = setCookieHeader.split(";")[0]!;

    // GET /s/:token with cookie succeeds
    const getWithCookie = await reviewTestApp.request(`/s/${token}`, {
      headers: { "x-test-user": "visitor", cookie: cookiePair },
    });
    expect(getWithCookie.status).toBe(200);

    // view_only blocks comments and approvals with 403 scope_forbidden
    const viewOnlyComment = await reviewTestApp.request(
      `/s/${token}/comments`,
      jsonReq(
        "POST",
        { version: 1, text: "Blocked", author: "Client" },
        { "x-test-user": "visitor", cookie: cookiePair, "x-review-key": "guest-reviewer-key-abcdef" },
      ),
    );
    expect(viewOnlyComment.status).toBe(403);
    expect(await viewOnlyComment.json()).toMatchObject({ code: "scope_forbidden" });

    // 2. Switch scope to "comment" -> allows comment, blocks approval with 403 scope_forbidden
    await reviewTestApp.request(
      `/assets/${asset.id}`,
      jsonReq("PATCH", { share: { scope: "comment" } }, { "x-test-user": "agency_owner" }),
    );
    const commentOk = await reviewTestApp.request(
      `/s/${token}/comments`,
      jsonReq(
        "POST",
        { version: 1, text: "Love the pacing", author: "Client" },
        { "x-test-user": "visitor", cookie: cookiePair, "x-review-key": "guest-reviewer-key-abcdef" },
      ),
    );
    expect(commentOk.status).toBe(200);

    const commentApproveDenied = await reviewTestApp.request(
      `/s/${token}/approval`,
      jsonReq("POST", { status: "approved", author: "Client" }, { "x-test-user": "visitor", cookie: cookiePair }),
    );
    expect(commentApproveDenied.status).toBe(403);
    expect(await commentApproveDenied.json()).toMatchObject({ code: "scope_forbidden" });

    // 3. Expired share returns 410 link_expired on both GET and /unlock
    await reviewTestApp.request(
      `/assets/${asset.id}`,
      jsonReq("PATCH", { share: { expiresAt: new Date(Date.now() - 60_000).toISOString() } }, { "x-test-user": "agency_owner" }),
    );
    const expiredGet = await reviewTestApp.request(`/s/${token}`, {
      headers: { "x-test-user": "visitor", cookie: cookiePair },
    });
    expect(expiredGet.status).toBe(410);
    expect(await expiredGet.json()).toMatchObject({ code: "link_expired" });

    const expiredUnlock = await reviewTestApp.request(
      `/s/${token}/unlock`,
      jsonReq("POST", { password: "top-secret-client-pass" }, { "x-test-user": "visitor" }),
    );
    expect(expiredUnlock.status).toBe(410);
    expect(await expiredUnlock.json()).toMatchObject({ code: "link_expired" });
  });

  it("records multi-stage approvals, locks on approve (423), allows owner-only unlock, and dispatches onReviewEvent hooks", async () => {
    const events: ReviewNotificationEvent[] = [];
    const unsub = onReviewEvent((ev) => {
      events.push(ev);
    });

    try {
      const up = await uploadReviewAsset("agency_owner", "ApprovalLock.mp4", BRAND_A);
      const asset = up.body as { id: string };

      const shareRes = await reviewTestApp.request(
        `/assets/${asset.id}`,
        jsonReq(
          "PATCH",
          { lockOnApprove: true, share: { enabled: true, scope: "approve" } },
          { "x-test-user": "agency_owner" },
        ),
      );
      const token = ((await shareRes.json()) as { share: { token: string } }).share.token;

      // Comment + answerComments triggers comment.added and comment.answered hooks
      const cmRes = await reviewTestApp.request(
        `/assets/${asset.id}/comments`,
        jsonReq("POST", { version: 1, text: "Check color grade" }, { "x-test-user": "teammate_a" }),
      );
      const cm = (await cmRes.json()) as { id: string };
      await answerComments(asset.id, 1, "agency_owner", [{ id: cm.id, reply: "Adjusted LUT", resolve: true }]);

      // Stage 1: internal approval by teammate
      const internalApproval = await reviewTestApp.request(
        `/assets/${asset.id}/approval`,
        jsonReq("POST", { status: "needs_review", stage: "internal" }, { "x-test-user": "teammate_a" }),
      );
      expect(internalApproval.status).toBe(200);

      // Stage 2: client approval via share link -> triggers lockOnApprove
      const clientApproval = await reviewTestApp.request(
        `/s/${token}/approval`,
        jsonReq(
          "POST",
          { status: "approved", stage: "client", author: "Jane Client", email: "jane@client.co" },
          { "x-test-user": "visitor" },
        ),
      );
      expect(clientApproval.status).toBe(200);
      const approvedAsset = (await clientApproval.json()) as {
        lockedAt: string | null;
        approvals: { stage: string; status: string; by: string; email?: string; version?: number }[];
      };
      expect(approvedAsset.lockedAt).toBeTruthy();
      expect(approvedAsset.approvals).toHaveLength(2);
      expect(approvedAsset.approvals[0]).toMatchObject({ stage: "internal", status: "needs_review", by: "teammate_a" });
      expect(approvedAsset.approvals[1]).toMatchObject({
        stage: "client",
        status: "approved",
        by: "Jane Client",
        email: "jane@client.co",
      });

      // Locked asset rejects new comments, approvals, and version uploads with 423 approval_locked
      const lockedComment = await reviewTestApp.request(
        `/s/${token}/comments`,
        jsonReq(
          "POST",
          { version: 1, text: "Too late", author: "Jane Client" },
          { "x-test-user": "visitor", "x-review-key": "guest-reviewer-key-locked1" },
        ),
      );
      expect(lockedComment.status).toBe(423);
      expect(await lockedComment.json()).toMatchObject({ code: "approval_locked" });

      const lockedApproval = await reviewTestApp.request(
        `/assets/${asset.id}/approval`,
        jsonReq("POST", { status: "changes" }, { "x-test-user": "teammate_a" }),
      );
      expect(lockedApproval.status).toBe(423);
      expect(await lockedApproval.json()).toMatchObject({ code: "approval_locked" });

      const lockedUpload = await uploadReviewAsset("teammate_a", "V2_Locked.mp4", BRAND_A, { assetId: asset.id });
      expect(lockedUpload.status).toBe(423);
      expect(lockedUpload.body).toMatchObject({ code: "approval_locked" });

      // Non-owner teammate cannot unlock (403)
      const teammateUnlock = await reviewTestApp.request(
        `/assets/${asset.id}`,
        jsonReq("PATCH", { locked: false }, { "x-test-user": "teammate_a" }),
      );
      expect(teammateUnlock.status).toBe(403);

      // Owner unlocks -> comments work again
      const ownerUnlock = await reviewTestApp.request(
        `/assets/${asset.id}`,
        jsonReq("PATCH", { locked: false }, { "x-test-user": "agency_owner" }),
      );
      expect(ownerUnlock.status).toBe(200);
      expect(((await ownerUnlock.json()) as { lockedAt: string | null }).lockedAt).toBeNull();

      const afterUnlockComment = await reviewTestApp.request(
        `/assets/${asset.id}/comments`,
        jsonReq("POST", { version: 1, text: "Re-opened for caption tweak" }, { "x-test-user": "teammate_a" }),
      );
      expect(afterUnlockComment.status).toBe(200);

      // Give microtask queue a tick so non-blocking listeners complete
      await new Promise((r) => setTimeout(r, 20));
      const types = events.map((e) => e.type);
      expect(types).toContain("version.added");
      expect(types).toContain("comment.added");
      expect(types).toContain("comment.answered");
      expect(types).toContain("approval.changed");
    } finally {
      unsub();
    }
  });

  it("enforces password, expiry, and scope on Workshop share links", async () => {
    // Seed a Workshop session + doc for non-admin user agency_owner
    const sessionId = "dddddddd-0000-4000-8000-000000000001";
    const docId = "eeeeeeee-0000-4000-8000-000000000001";
    const sdir = path.join(dataDir, "workshop", "sessions", sessionId);
    mkdirSync(path.join(sdir, "docs"), { recursive: true });
    writeFileSync(
      path.join(sdir, "meta.json"),
      JSON.stringify({
        id: sessionId,
        owner: "agency_owner",
        projectId: BRAND_A,
        title: "Agency Launch Script",
        query: "",
        sources: [],
        drafts: [],
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    writeFileSync(
      path.join(sdir, "docs", `${docId}.json`),
      JSON.stringify({
        id: docId,
        sessionId,
        kind: "reel",
        title: "Launch Reel",
        frameworkIds: [],
        versions: [],
        nextBlock: 2,
        nextVersion: 1,
        createdAt: 1,
        updatedAt: 2,
        blocks: [{ id: "b1", text: "Hook + body + CTA", author: "user", at: 1 }],
      }),
    );

    const wsHost = new Hono<{ Variables: AuthVars }>();
    wsHost.use("*", async (c, next) => {
      const asUser = c.req.header("x-test-user");
      if (asUser && asUser !== "visitor") {
        c.set("user", { username: asUser, role: "user", cloud: false, off: [] });
      } else if (asUser === "visitor") {
        c.set("user", { username: "visitor", role: "visitor", cloud: false, off: [] });
      } else {
        c.set("user", ownerUser);
      }
      await next();
    });
    wsHost.use("*", inRequestWorkspace);
    wsHost.route("/api/workshop", workshopApp);
    wsHost.route("/api/workshop-share", workshopShareApp);

    // Create a Workshop share link, then configure password + view_only scope via PATCH /api/workshop-share/:token
    const createdRes = await wsHost.request(
      `/api/workshop/sessions/${sessionId}/shares`,
      jsonReq("POST", { docIds: [docId] }, { "x-test-user": "agency_owner" }),
    );
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as { token: string };

    const secRes = await wsHost.request(
      `/api/workshop-share/${created.token}`,
      jsonReq("PATCH", { password: "ws-secret", scope: "view_only" }, { "x-test-user": "agency_owner" }),
    );
    expect(secRes.status).toBe(200);
    const secBody = (await secRes.json()) as { hasPassword: boolean; scope: string; passwordHash?: string };
    expect(secBody.hasPassword).toBe(true);
    expect(secBody.scope).toBe("view_only");
    expect(secBody.passwordHash).toBeUndefined();

    // Missing password -> 401 password_required
    const noPass = await wsHost.request(`/api/workshop-share/${created.token}`, { headers: { "x-test-user": "visitor" } });
    expect(noPass.status).toBe(401);
    expect(await noPass.json()).toMatchObject({ code: "password_required" });

    // Wrong password on /unlock -> 401 invalid_password
    const wrongPass = await wsHost.request(
      `/api/workshop-share/${created.token}/unlock`,
      jsonReq("POST", { password: "wrong" }, { "x-test-user": "visitor" }),
    );
    expect(wrongPass.status).toBe(401);
    expect(await wrongPass.json()).toMatchObject({ code: "invalid_password" });

    // Correct password on /unlock -> sets HttpOnly cookie
    const unlocked = await wsHost.request(
      `/api/workshop-share/${created.token}/unlock`,
      jsonReq("POST", { password: "ws-secret" }, { "x-test-user": "visitor" }),
    );
    expect(unlocked.status).toBe(200);
    const cookie = (unlocked.headers.get("set-cookie") ?? "").split(";")[0]!;

    // GET succeeds with cookie
    const okGet = await wsHost.request(`/api/workshop-share/${created.token}`, {
      headers: { "x-test-user": "visitor", cookie },
    });
    expect(okGet.status).toBe(200);

    // view_only blocks POST /progress with 403 scope_forbidden
    const blockedProgress = await wsHost.request(
      `/api/workshop-share/${created.token}/progress`,
      jsonReq("POST", { docId, status: "producing", by: "Freelancer" }, { "x-test-user": "visitor", cookie }),
    );
    expect(blockedProgress.status).toBe(403);
    expect(await blockedProgress.json()).toMatchObject({ code: "scope_forbidden" });

    // Upgrade scope to deliver + set past expiresAt -> 410 link_expired
    const patchRes = await wsHost.request(
      `/api/workshop-share/${created.token}`,
      jsonReq("PATCH", { scope: "deliver", expiresAt: new Date(Date.now() - 10_000).toISOString() }, { "x-test-user": "agency_owner" }),
    );
    expect(patchRes.status).toBe(200);
    const expired = await wsHost.request(`/api/workshop-share/${created.token}`, {
      headers: { "x-test-user": "visitor", cookie },
    });
    expect(expired.status).toBe(410);
    expect(await expired.json()).toMatchObject({ code: "link_expired" });
  });
});

describe("WS-16: Editor optimistic concurrency (baseRev / If-Match) & per-edit serialFor", () => {
  const edApp = makeApp(editorApp, ownerUser);

  const makeTimeline = (duration: number) => ({
    name: "v1",
    fps: 30,
    width: 1080,
    height: 1920,
    duration,
    sources: {
      local_still: {
        versionId: "local_still",
        name: "Title card",
        path: "Title card.png",
        fps: 30,
        tc: 0,
        dur: 0,
        w: 1080,
        h: 1920,
        local: true as const,
        localSize: 1024,
        mediaKind: "image" as const,
      },
    },
    tracks: {
      ...emptyTracks(),
      V1: {
        name: "Speaker",
        items: [{ src: "local_still", in: 0, len: duration * 30, rec: 0 }],
      },
    },
    markers: [],
  });

  const makeNleTimeline = async (duration: number) => {
    const { toNle } = await import("../src/lib/nle/draft");
    return toNle(makeTimeline(duration));
  };

  it("rejects stale concurrent PUT /timeline and PATCH /:id with 409 version_conflict + currentRev and emits ETags", async () => {
    const edit = await createEdit(
      "agency_owner",
      { name: "Agency Cut" },
      false,
      BRAND_A,
      homeOf("agency_owner"),
    );
    expect(edit).toBeTruthy();
    const editId = edit!.id;
    await saveDraft(editId, "v1", { timeline: makeTimeline(10), notes: ["initial"] });

    // GET /:id and GET /:id/drafts/v1 emit ETag and rev
    const getEditRes = await edApp.request(`/${editId}`, { headers: { "x-test-user": "agency_owner" } });
    expect(getEditRes.status).toBe(200);
    const editEtag = getEditRes.headers.get("etag");
    const editBody = (await getEditRes.json()) as { rev: number };
    expect(editEtag).toBe(`"rev-${editBody.rev}"`);

    const getDraftRes = await edApp.request(`/${editId}/drafts/v1`, { headers: { "x-test-user": "agency_owner" } });
    expect(getDraftRes.status).toBe(200);
    const draftBody = (await getDraftRes.json()) as { rev: number };
    const startRev = draftBody.rev;
    expect(getDraftRes.headers.get("etag")).toBe(`"rev-${startRev}"`);

    const nle12 = await makeNleTimeline(12);
    const nle15 = await makeNleTimeline(15);
    const nle20 = await makeNleTimeline(20);

    // Two concurrent PUT /timeline requests with the SAME baseRev: exactly 1 wins, 1 gets 409 version_conflict
    const [r1, r2] = await Promise.all([
      edApp.request(
        `/${editId}/drafts/v1/timeline`,
        jsonReq("PUT", { timeline: nle12, render: false, baseRev: startRev }, { "x-test-user": "agency_owner" }),
      ),
      edApp.request(
        `/${editId}/drafts/v1/timeline`,
        jsonReq("PUT", { timeline: nle15, render: false, baseRev: startRev }, { "x-test-user": "agency_owner" }),
      ),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const winner = r1.status === 200 ? r1 : r2;
    const loser = r1.status === 409 ? r1 : r2;
    const winJson = (await winner.json()) as { rev: number };
    const loseJson = (await loser.json()) as { code: string; currentRev: number };
    expect(winJson.rev).toBe(startRev + 1);
    expect(winner.headers.get("etag")).toBe(`"rev-${startRev + 1}"`);
    expect(loseJson).toMatchObject({ code: "version_conflict", currentRev: startRev + 1 });

    // If-Match header also enforces optimistic concurrency on PUT /timeline
    const staleIfMatch = await edApp.request(
      `/${editId}/drafts/v1/timeline`,
      jsonReq(
        "PUT",
        { timeline: nle20, render: false },
        { "x-test-user": "agency_owner", "if-match": `"rev-${startRev}"` },
      ),
    );
    expect(staleIfMatch.status).toBe(409);
    expect(await staleIfMatch.json()).toMatchObject({ code: "version_conflict", currentRev: startRev + 1 });

    const freshIfMatch = await edApp.request(
      `/${editId}/drafts/v1/timeline`,
      jsonReq(
        "PUT",
        { timeline: nle20, render: false },
        { "x-test-user": "agency_owner", "if-match": `"rev-${startRev + 1}"` },
      ),
    );
    expect(freshIfMatch.status).toBe(200);
    expect(draftRev(editId, "v1")).toBe(startRev + 2);

    // PATCH /:id enforces baseRev / If-Match as well
    const curEditRev = editRev(editId);
    const [p1, p2] = await Promise.all([
      edApp.request(
        `/${editId}`,
        jsonReq("PATCH", { name: "Rename A", baseRev: curEditRev }, { "x-test-user": "agency_owner" }),
      ),
      edApp.request(
        `/${editId}`,
        jsonReq("PATCH", { name: "Rename B", baseRev: curEditRev }, { "x-test-user": "agency_owner" }),
      ),
    ]);
    expect([p1.status, p2.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const patchLoser = p1.status === 409 ? p1 : p2;
    expect(await patchLoser.json()).toMatchObject({ code: "version_conflict", currentRev: curEditRev + 1 });
  });

  it("serializes mutations on the same editId while allowing different edits to proceed concurrently", async () => {
    const order: string[] = [];
    let releaseA1!: () => void;
    const a1Gate = new Promise<void>((r) => (releaseA1 = r));

    const pA1 = serialFor("edit-alpha", async () => {
      order.push("A1-start");
      await a1Gate;
      order.push("A1-end");
    });
    const pA2 = serialFor("edit-alpha", async () => {
      order.push("A2-start");
      order.push("A2-end");
    });
    const pB1 = serialFor("edit-beta", async () => {
      order.push("B1-start");
      order.push("B1-end");
    });

    // B1 must finish while A1 is still blocked, and A2 must wait until A1 finishes
    await pB1;
    expect(order).toEqual(["A1-start", "B1-start", "B1-end"]);

    releaseA1();
    await Promise.all([pA1, pA2]);
    expect(order).toEqual(["A1-start", "B1-start", "B1-end", "A1-end", "A2-start", "A2-end"]);
  });
});

describe("WS-16: Workspace-scoped SSE live sync fan-out", () => {
  async function openStream(user: string) {
    const app = new Hono<{ Variables: { user: { username: string } } }>();
    app.use("*", async (c, next) => {
      c.set("user", { username: user });
      await next();
    });
    app.route("/api/sync", syncApp as never);
    const ac = new AbortController();
    const res = await app.request("/api/sync/events", { signal: ac.signal });
    const reader = res.body!.getReader();
    const events: { event: string; data: string }[] = [];
    let buf = "";
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += new TextDecoder().decode(value);
          for (let i; (i = buf.indexOf("\n\n")) >= 0; ) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const ev = /event: (.*)/.exec(block)?.[1] ?? "";
            if (ev && ev !== "ping") events.push({ event: ev, data: /data: (.*)/.exec(block)?.[1] ?? "" });
          }
        }
      } catch {
        /* aborted */
      }
    })();
    await new Promise((r) => setTimeout(r, 25));
    return {
      events,
      close: async () => {
        ac.abort();
        await Promise.race([pump, new Promise((r) => setTimeout(r, 50))]);
      },
    };
  }

  it("fans out workspace writes to teammates in the same workspace and never leaks across workspaces or teams", async () => {
    expect(workspaceSubscribers("agency_owner", BRAND_A).sort()).toEqual(["agency_owner", "teammate_a"]);
    expect(workspaceSubscribers("agency_owner", BRAND_B).sort()).toEqual(["agency_owner", "teammate_b"]);
    expect(workspaceSubscribers("outsider", OTHER_TEAM_BRAND)).toEqual(["outsider"]);

    await reviewJobsDone();

    const [sOwner, sTeamA, sTeamB, sOutsider] = await Promise.all([
      openStream("agency_owner"),
      openStream("teammate_a"),
      openStream("teammate_b"),
      openStream("outsider"),
    ]);

    try {
      // Simulate a write by teammate_a in BRAND_A via announceWrites middleware
      const writeApp = new Hono<{ Variables: { user: { username: string } } }>();
      writeApp.use("*", async (c, next) => {
        c.set("user", { username: "teammate_a" });
        await next();
      });
      writeApp.use("/api/*", announceWrites as never);
      writeApp.post("/api/review/assets/1/comments", (c) => c.json({ ok: true }));

      await writeApp.request("/api/review/assets/1/comments", {
        method: "POST",
        headers: { "x-ct-workspace": BRAND_A, "x-ct-client": "tab-a" },
      });

      // Personal assistant topic must stay owner-only even when workspaceId is passed
      announce("agency_owner", "assistant", null, "chat-personal", BRAND_A);

      await new Promise((r) => setTimeout(r, 60));

      // a review write an earlier test left finishing in the background is announced late: only this test's own (tab-a) counts
      const changes = (s: { events: { event: string; data: string }[] }) =>
        s.events
          .filter((e) => e.event === "change")
          .map((e) => JSON.parse(e.data) as { topic: string; origin: string | null })
          .filter((c) => c.topic !== "review" || c.origin === "tab-a");

      // agency_owner hears teammate_a's BRAND_A review write AND their own assistant write
      expect(changes(sOwner).map((c) => c.topic)).toEqual(["review", "assistant"]);
      // teammate_a hears the BRAND_A review write, NOT agency_owner's assistant write
      expect(changes(sTeamA).map((c) => c.topic)).toEqual(["review"]);
      // teammate_b (only granted BRAND_B) receives ZERO events from BRAND_A
      expect(changes(sTeamB)).toEqual([]);
      // outsider (different team) receives ZERO events
      expect(changes(sOutsider)).toEqual([]);
    } finally {
      await Promise.all([sOwner.close(), sTeamA.close(), sTeamB.close(), sOutsider.close()]);
    }
  });
});
