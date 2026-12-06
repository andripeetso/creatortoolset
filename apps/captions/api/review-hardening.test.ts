import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVars } from "./auth";

const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "review-hardening-"));
process.env.DATA_DIR = dataDir;
process.env.APP_SECRET = "review-hardening-secret-key-for-tests";
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const WS_ID = "11111111-0000-4000-8000-000000000001";

// Create workspace "WS_ID" owned by "owner", with a viewer member "bob" (role = "viewer", review = "read")
const wsDir = path.join(dataDir, "workshop", "projects");
mkdirSync(wsDir, { recursive: true });
writeFileSync(
  path.join(wsDir, `${WS_ID}.json`),
  JSON.stringify({ id: WS_ID, owner: "owner", name: "Studio", createdAt: 1, updatedAt: 1 }),
);
const wsUsersDir = path.join(dataDir, "workshop", "users");
mkdirSync(wsUsersDir, { recursive: true });
writeFileSync(path.join(wsUsersDir, "owner.json"), JSON.stringify({ currentProjectId: WS_ID }));
writeFileSync(path.join(wsUsersDir, "bob.json"), JSON.stringify({ currentProjectId: WS_ID }));

writeFileSync(
  path.join(dataDir, "workspaces.json"),
  JSON.stringify({
    workspaces: [
      {
        id: "team-studio",
        name: "Studio Team",
        plan: "team",
        comped: false,
        createdAt: 1,
        members: [
          { username: "owner", role: "owner", ai: "own", budgetUsd: 0, joinedAt: 1 },
          {
            username: "bob",
            role: "member",
            rbacRole: "viewer",
            read: ["review"],
            ai: "own",
            budgetUsd: 0,
            joinedAt: 2,
            workspaces: [WS_ID],
            workspaceRoles: { [WS_ID]: { role: "viewer", read: ["review"] } },
          },
        ],
      },
    ],
    invites: [],
    spend: {},
  }),
);

const {
  getReviewByShareToken,
  getReviewFromIndex,
  openReviewIndexDb,
  rebuildReviewIndexIfEmpty,
  upsertReviewIndex,
} = await import("./review-index");
const { reviewApp, addVersion, reviewJobsDone } = await import("./review");
const { inRequestWorkspace } = await import("./lib/workspace-scope");

let actingUser = "owner";
const app = new Hono<{ Variables: AuthVars }>();
app.use("*", async (c, next) => {
  if (actingUser) c.set("user", { username: actingUser, role: "user", cloud: false, off: [] });
  await next();
});
app.use("*", inRequestWorkspace);
app.route("/api/review", reviewApp);

const wsHeaders = { "x-ct-workspace": WS_ID };

describe("review-index bootstrap, conflict safety, and trashed share exclusion", () => {
  it("runs bootstrap disk scan at most once even on an empty directory, coalesces concurrent callers, and preserves concurrent upserts", async () => {
    const idxDir = mkdtempSync(path.join(dataDir, "idx-"));
    const db = openReviewIndexDb(path.join(idxDir, "review-index.db"));
    try {
      let scans = 0;
      const [a, b] = await Promise.all([
        rebuildReviewIndexIfEmpty(async () => {
          scans++;
          await new Promise((r) => setTimeout(r, 20));
          return [];
        }, db),
        rebuildReviewIndexIfEmpty(async () => {
          scans++;
          return [];
        }, db),
      ]);
      expect(a).toBe(0);
      expect(b).toBe(0);
      expect(scans).toBe(1);

      // Subsequent call after empty bootstrap must not re-scan disk
      const c = await rebuildReviewIndexIfEmpty(async () => {
        scans++;
        return [];
      }, db);
      expect(c).toBe(0);
      expect(scans).toBe(1);

      // Fresh DB: ON CONFLICT(id) DO NOTHING must not clobber a concurrent newer upsert
      const db2 = openReviewIndexDb(path.join(idxDir, "review-index-2.db"));
      try {
        const inserted = await rebuildReviewIndexIfEmpty(async () => {
          upsertReviewIndex(
            {
              id: "asset-race",
              name: "Fresh Name",
              owner: "owner",
              workspace: WS_ID,
              createdAt: 1,
              updatedAt: 200,
              versions: [],
            },
            db2,
          );
          return [
            {
              id: "asset-race",
              name: "Stale Name",
              owner: "owner",
              workspace: WS_ID,
              createdAt: 1,
              updatedAt: 100,
              versions: [],
            },
          ];
        }, db2);
        expect(inserted).toBe(0);
        expect(getReviewFromIndex("asset-race", db2)?.name).toBe("Fresh Name");
      } finally {
        db2.close();
      }
    } finally {
      db.close();
    }
  });

  it("excludes trashed assets from getReviewByShareToken", () => {
    const idxDir = mkdtempSync(path.join(dataDir, "idx-trash-"));
    const db = openReviewIndexDb(path.join(idxDir, "review-index.db"));
    try {
      upsertReviewIndex(
        {
          id: "asset-trashed",
          name: "Trashed Clip",
          owner: "owner",
          workspace: WS_ID,
          share: { token: "tok-trashed", enabled: true },
          createdAt: 1,
          updatedAt: 1,
          trashedAt: Date.now(),
          versions: [],
        },
        db,
      );
      expect(getReviewByShareToken("tok-trashed", db)).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("review RBAC, lockOnApprove gating, share password hardening, and trash index cleanup", () => {
  it("enforces workspace RBAC, gates lockOnApprove on manager rights, hardens share password auth, and removes index row on permanent trash delete", async () => {
    actingUser = "owner";
    const created = (await addVersion(
      undefined,
      { owner: "owner", workspace: WS_ID, name: "Cut 1.mp4", mime: "video/mp4", bytes: 4 },
      async (dest) => writeFileSync(dest, "data"),
    ))!;
    await reviewJobsDone();
    const assetId = created.meta.id;

    // 1. Viewer member "bob" (role=viewer, review=read) can view the asset with manage=false,
    //    but is blocked from uploading, creating projects, deleting, or managing trash.
    actingUser = "bob";
    const viewRes = await app.request(`/api/review/assets/${assetId}`, { headers: wsHeaders });
    expect(viewRes.status).toBe(200);
    const viewJson = (await viewRes.json()) as { manage?: boolean };
    expect(viewJson.manage).toBe(false);

    const initRes = await app.request("/api/review/uploads", {
      method: "POST",
      headers: { "content-type": "application/json", ...wsHeaders },
      body: JSON.stringify({ name: "unauth.mp4", size: 4 }),
    });
    expect(initRes.status).toBe(403);

    const projRes = await app.request("/api/review/projects", {
      method: "POST",
      headers: { "content-type": "application/json", ...wsHeaders },
      body: JSON.stringify({ name: "Unauthorized Folder" }),
    });
    expect(projRes.status).toBe(403);

    const delAsViewer = await app.request(`/api/review/assets/${assetId}`, { method: "DELETE", headers: wsHeaders });
    expect([403, 404]).toContain(delAsViewer.status);

    // 2. Owner enables password-protected share link
    actingUser = "owner";
    const shareRes = await app.request(`/api/review/assets/${assetId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...wsHeaders },
      body: JSON.stringify({ share: { enabled: true, password: "secret-pass", scope: "approve" } }),
    });
    expect(shareRes.status).toBe(200);
    const assetAfterShare = (await shareRes.json()) as { share?: { token: string; hasPassword: boolean } };
    expect(assetAfterShare.share?.hasPassword).toBe(true);
    const token = assetAfterShare.share!.token;

    // 3. Query-string ?password= is ignored (still returns 401 locked)
    actingUser = "";
    const qsRes = await app.request(`/api/review/s/${token}?password=secret-pass`);
    expect(qsRes.status).toBe(401);

    // 4. Rate-limiting returns 429 + Retry-After after repeated wrong unlock attempts
    let lastStatus = 0;
    let retryAfter: string | null = null;
    for (let i = 0; i < 12; i++) {
      const r = await app.request(`/api/review/s/${token}/unlock`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.77" },
        body: JSON.stringify({ password: "wrong" }),
      });
      lastStatus = r.status;
      retryAfter = r.headers.get("retry-after");
      if (r.status === 429) break;
    }
    expect(lastStatus).toBe(429);
    expect(Number(retryAfter)).toBeGreaterThan(0);

    // 5. Valid unlock from a fresh client sets a path-scoped HttpOnly cookie
    const unlockOk = await app.request(`/api/review/s/${token}/unlock`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.88" },
      body: JSON.stringify({ password: "secret-pass" }),
    });
    expect(unlockOk.status).toBe(200);
    const setCookie = unlockOk.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`Path=/api/review/s/${token}`);
    expect(setCookie).toContain("HttpOnly");

    // 6. Unauthenticated share viewer cannot force lockOnApprove=true on approval
    const approveRes = await app.request(`/api/review/s/${token}/approval`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-share-password": "secret-pass",
        "x-forwarded-for": "198.51.100.89",
      },
      body: JSON.stringify({ status: "approved", author: "Client", lockOnApprove: true }),
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as { approval: { status: string }; lockedAt: string | null };
    expect(approved.approval.status).toBe("approved");
    expect(approved.lockedAt).toBeNull();

    // 7. Moving to trash hides share token; viewer cannot empty trash; permanent trash deletion removes review_index row
    actingUser = "owner";
    const delRes = await app.request(`/api/review/assets/${assetId}`, { method: "DELETE", headers: wsHeaders });
    expect(delRes.status).toBe(200);
    expect(getReviewByShareToken(token)).toBeNull();

    actingUser = "bob";
    const emptyAsViewer = await app.request("/api/review/trash", { method: "DELETE", headers: wsHeaders });
    expect(emptyAsViewer.status).toBe(403);

    actingUser = "owner";
    const purgeRes = await app.request(`/api/review/trash/${assetId}`, { method: "DELETE", headers: wsHeaders });
    expect(purgeRes.status).toBe(200);
    expect(getReviewFromIndex(assetId)).toBeNull();
  });
});
