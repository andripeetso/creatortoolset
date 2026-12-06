import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AuthVars } from "../auth";
import type { SessionUser } from "../users";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "ws-rbac-"));
process.env.DATA_DIR = DATA_DIR;
process.env.APP_SECRET = "ws-rbac-test-secret";
process.env.CT_SERVER = "cloud";

const { createUser, findUser, mayChange, mayUse } = await import("../users");
const {
  acceptInvite,
  addSpend,
  budgetLeft,
  canManageWorkspace,
  createInvite,
  createWorkspace,
  hasWorkspaceRole,
  reserveBudget,
  reservedSpend,
  setMemberWorkspaceRole,
  setTeamAi,
  updateMember,
  workspacePermissionsOf,
  workspaceRoleOf,
  workspaceSpentThisMonth,
  workspacesOf,
} = await import("./workspaces");
const { inRequestWorkspace, workspaceScope } = await import("./workspace-scope");
const { workspaceApp } = await import("../workspace");
const { createStyle, stylesView, workspaceStylesFile } = await import("../editor/styles");
const {
  animationApp,
  carouselApp,
  createAnimation,
  stylesOf,
  workspaceAnimationStylesFile,
} = await import("../editor/animation-styles");
const {
  keepWorkspaceMemory,
  listWorkspaceMemory,
  memoryBlock,
  memoryFor,
  perWorkspace,
  removeWorkspaceMemory,
  workspaceMemoryFile,
} = await import("./memory");
const { addWorkspaceSkill, listSkills, listWorkspaceSkills, skillText, workspaceSkillsFile } = await import("./skills");
const { getWorkspaceKey, serviceKeysApp, workspaceKeysFile } = await import("../service-keys");
const { hasKey, keyFor, myKeysApp, teamAiKey } = await import("../my-keys");
const { libraryDb, newLibrarySettings } = await import("../library/db");
const {
  canReferenceLibraryFromWorkspace,
  homeOf,
  isOrgSharedLibrary,
  mayWrite,
  setLibrarySharedAcrossOrg,
} = await import("../library/access");
const { rowsWorkspace } = await import("../editor/broll");
const { MAX_ANIMATION_STYLES, MAX_EDITING_STYLES } = await import("../../contracts/editor-styles");

// Lightweight Hono app mounting the WS-14 routes with workspace-scope + session auth middleware
const app = new Hono<{ Variables: AuthVars }>();
app.use("/api/*", async (c, next) => {
  const uname = c.req.header("x-test-user");
  const u = uname ? findUser(uname) : null;
  if (!u) return c.json({ error: "Unauthorized" }, 401);
  c.set("user", {
    username: u.username,
    role: u.role,
    off: u.off,
    read: u.read,
    cloud: true,
    ...(c.req.header("x-test-view-only") === "1" ? { viewOnly: true } : {}),
  });
  return next();
});
app.use("/api/*", inRequestWorkspace);
app.route("/api/workspace", workspaceApp);
app.route("/api/service-keys", serviceKeysApp);
app.route("/api/my-keys", myKeysApp);
app.route("/api/editor/animation-styles", animationApp);
app.route("/api/editor/carousel-styles", carouselApp);

const call = (
  method: string,
  url: string,
  username: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<Response> =>
  Promise.resolve(
    app.request(url, {
      method,
      headers: {
        "x-test-user": username,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(extraHeaders ?? {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

function seedBrand(owner: string, id: string, name: string): string {
  const dir = path.join(DATA_DIR, "workshop", "projects");
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({ id, owner, name, createdAt: now, updatedAt: now }),
  );
  return id;
}

// Seed non-admin agency owner, multi-workspace members, and outsider
createUser("agencyowner", "owner-pass-1", { role: "user" });
createUser("alex", "alex-pass-1", { role: "team" });
createUser("sam", "sam-pass-1", { role: "team" });
createUser("outsider", "outsider-pass-1", { role: "user" });

// Create two client workspaces (brands) owned by agencyowner
const clientA = seedBrand("agencyowner", "client-alpha", "Client Alpha");
const clientB = seedBrand("agencyowner", "client-beta", "Client Beta");

// Create an agency team owned by non-admin agencyowner with budget cap
const agencyTeam = createWorkspace("agencyowner", "Agency Prime");
setTeamAi(agencyTeam, { budgetUsd: 10 });
expect(workspacesOf("agencyowner").some((w) => w.id === agencyTeam.id)).toBe(true);

// Invite alex and sam into Agency Prime via invite flow
const invAlex = createInvite(agencyTeam, { username: "agencyowner", role: "owner" }, { ai: "budget", budgetUsd: 6, workspaces: [clientA, clientB] });
acceptInvite(invAlex.token, "alex");
const invSam = createInvite(agencyTeam, { username: "agencyowner", role: "owner" }, { ai: "budget", budgetUsd: 6, workspaces: [clientA] });
acceptInvite(invSam.token, "sam");

// Assign alex: editor in Client Alpha, viewer in Client Beta
setMemberWorkspaceRole(agencyTeam, "alex", "owner", clientA, { role: "editor" });
setMemberWorkspaceRole(agencyTeam, "alex", "owner", clientB, { role: "viewer" });
setMemberWorkspaceRole(agencyTeam, "sam", "owner", clientA, { role: "editor" });

describe("WS-14 (a) Per-workspace RBAC & membership-scoped permissions", () => {
  it("resolves editor in Client A and viewer in Client B independently without mutating global users.json", async () => {
    expect(workspaceRoleOf("alex", clientA)).toBe("editor");
    expect(workspaceRoleOf("alex", clientB)).toBe("viewer");
    expect(hasWorkspaceRole("alex", clientA, "editor")).toBe(true);
    expect(hasWorkspaceRole("alex", clientB, "editor")).toBe(false);
    expect(hasWorkspaceRole("alex", clientB, "viewer")).toBe(true);

    const alexRecord = findUser("alex")!;
    const alexSession: SessionUser = {
      username: "alex",
      role: alexRecord.role,
      off: alexRecord.off,
      read: alexRecord.read,
      cloud: true,
    };

    const permsA = workspacePermissionsOf("alex", clientA);
    const permsB = workspacePermissionsOf("alex", clientB);
    expect(permsA?.role).toBe("editor");
    expect(permsB?.role).toBe("viewer");

    // Can write in Client A, blocked from writing in Client B (but can still read/use in Client B)
    expect(mayChange(alexSession, "editor", permsA)).toBe(true);
    expect(mayChange(alexSession, "editor", permsB)).toBe(false);
    expect(mayUse(alexSession, "editor", permsB)).toBe(true);

    // Explicit viewOnly still blocks writes even for an editor; plain browser (no viewOnly) succeeds
    expect(mayChange({ ...alexSession, viewOnly: true }, "editor", permsA)).toBe(false);
    expect(mayChange({ ...alexSession, viewOnly: undefined }, "editor", permsA)).toBe(true);

    // PATCH /api/workspace/members/alex disables "analyzer" in this workspace ONLY — global users.json untouched
    const patchRes = await call(
      "PATCH",
      `/api/workspace/members/alex?workspaceId=${agencyTeam.id}`,
      "agencyowner",
      { off: ["analyzer"], workspaceRoles: { [clientA]: { role: "editor" }, [clientB]: { role: "viewer" } } },
    );
    expect(patchRes.status).toBe(200);
    expect(findUser("alex")?.off).not.toContain("analyzer");
    expect(mayUse(alexSession, "analyzer", workspacePermissionsOf("alex", clientA))).toBe(false);
    // Global session without workspace perms is unaffected
    expect(mayUse(alexSession, "analyzer")).toBe(true);

    // Library mayWrite respects per-workspace RBAC: editor in A can write, viewer in B cannot
    const libA = `lib-a-${Date.now()}`;
    const libB = `lib-b-${Date.now()}`;
    const now = Date.now();
    libraryDb()
      .prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(libA, homeOf("agencyowner"), "Alpha Footage", "local", newLibrarySettings({ projectId: clientA }), now);
    libraryDb()
      .prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(libB, homeOf("agencyowner"), "Beta Footage", "local", newLibrarySettings({ projectId: clientB }), now);

    expect(await mayWrite("alex", libA, "asset-a", "ver-a")).toBe(true);
    expect(await mayWrite("alex", libB, "asset-b", "ver-b")).toBe(false);
  });
});

describe("WS-14 (b) Workspace-scoped editing styles & animation/carousel styles", () => {
  it("stores styles under $DATA_DIR/workspaces/<wsId>/styles.json, shares within workspace, isolates across workspaces, and enforces per-workspace caps", () => {
    const madeA = createStyle("agencyowner", { name: "Alpha Hook Cut", pace: "tight" }, undefined, false, clientA);
    expect(typeof madeA).toBe("object");
    expect(existsSync(workspaceStylesFile(clientA))).toBe(true);

    // Teammate sam in Client A sees Alpha Hook Cut; Client B does NOT see it
    const viewAForSam = stylesView("sam", clientA, "sam");
    expect(viewAForSam.styles.some((s) => s.name === "Alpha Hook Cut")).toBe(true);

    const viewBForOwner = stylesView("agencyowner", clientB, "agencyowner");
    expect(viewBForOwner.styles.some((s) => s.name === "Alpha Hook Cut")).toBe(false);

    // Fill Client A up to MAX_EDITING_STYLES: Client A rejects the next one, while Client B still has its own independent cap
    for (let i = 1; i < MAX_EDITING_STYLES; i++) {
      const r = createStyle("agencyowner", { name: `Alpha Style ${i}` }, undefined, false, clientA);
      expect(typeof r).toBe("object");
    }
    const overA = createStyle("agencyowner", { name: "Alpha Overflow" }, undefined, false, clientA);
    expect(typeof overA).toBe("string");

    const madeB = createStyle("agencyowner", { name: "Beta Minimal Cut" }, undefined, false, clientB);
    expect(typeof madeB).toBe("object");
    expect(existsSync(workspaceStylesFile(clientB))).toBe(true);
  });

  it("stores animation styles per workspace, enforces RBAC (editor writes in A, viewer gets 403 in B), and enforces independent caps", async () => {
    // Editor alex creates an animation style in Client A via HTTP
    const createInA = await call(
      "POST",
      "/api/editor/animation-styles",
      "alex",
      { name: "Alpha Motion" },
      { "x-ct-workspace": clientA },
    );
    expect(createInA.status).toBe(200);
    expect(existsSync(workspaceAnimationStylesFile(clientA))).toBe(true);

    // Teammate sam sees it in Client A; Client B does not
    expect(stylesOf("sam", "animation", clientA).some((s) => s.name === "Alpha Motion")).toBe(true);
    expect(stylesOf("agencyowner", "animation", clientB).some((s) => s.name === "Alpha Motion")).toBe(false);

    // Viewer alex is blocked (403) from creating or mutating animation/carousel styles in Client B
    const createInBAsViewer = await call(
      "POST",
      "/api/editor/animation-styles",
      "alex",
      { name: "Beta Illegal Motion" },
      { "x-ct-workspace": clientB },
    );
    expect(createInBAsViewer.status).toBe(403);

    const carouselInBAsViewer = await call(
      "POST",
      "/api/editor/carousel-styles",
      "alex",
      { name: "Beta Illegal Carousel" },
      { "x-ct-workspace": clientB },
    );
    expect(carouselInBAsViewer.status).toBe(403);

    // Independent per-workspace cap on animation styles
    for (let i = 1; i < MAX_ANIMATION_STYLES; i++) {
      const r = createAnimation("agencyowner", { name: `Alpha Anim ${i}` }, "animation", clientA);
      expect(typeof r).toBe("object");
    }
    const overAnimA = createAnimation("agencyowner", { name: "Alpha Anim Over" }, "animation", clientA);
    expect(typeof overAnimA).toBe("string");

    const animB = createAnimation("agencyowner", { name: "Beta Anim 1" }, "animation", clientB);
    expect(typeof animB).toBe("object");
    expect(existsSync(workspaceAnimationStylesFile(clientB))).toBe(true);
  });
});

describe("WS-14 (c) Shared workspace brand memory & workspace-level custom skills", () => {
  it("defaults perWorkspace to true and shares workspace brand memory across members of A without leaking into B", async () => {
    expect(perWorkspace("agencyowner")).toBe(true);
    expect(perWorkspace("alex")).toBe(true);

    const kept = keepWorkspaceMemory(clientA, "Alpha brand always uses warm pastel lighting", [
      { id: "m1", text: "Remember that Alpha brand always uses warm pastel lighting.", at: Date.now() },
    ]);
    expect("fact" in kept).toBe(true);
    expect(existsSync(workspaceMemoryFile(clientA))).toBe(true);
    expect(listWorkspaceMemory(clientA, "Client Alpha").map((f) => f.text)).toContain("Alpha brand always uses warm pastel lighting");

    const sessionFor = (username: string): SessionUser => {
      const u = findUser(username)!;
      return { username: u.username, role: u.role, off: u.off, read: u.read, cloud: true };
    };

    // Both agencyowner and teammate sam see Alpha's brand memory when scoped to Client A
    const blockOwnerA = await workspaceScope.run({ id: clientA }, () => memoryBlock(sessionFor("agencyowner")));
    const blockSamA = await workspaceScope.run({ id: clientA }, () => memoryBlock(sessionFor("sam")));
    expect(blockOwnerA).toContain("Alpha brand always uses warm pastel lighting");
    expect(blockSamA).toContain("Alpha brand always uses warm pastel lighting");

    const forAlexA = memoryFor("alex", clientA);
    expect(forAlexA.here.some((f) => f.text === "Alpha brand always uses warm pastel lighting")).toBe(true);

    // Client B NEVER receives Client A's brand memory
    const blockOwnerB = await workspaceScope.run({ id: clientB }, () => memoryBlock(sessionFor("agencyowner")));
    const forAlexB = memoryFor("alex", clientB);
    expect(blockOwnerB).not.toContain("warm pastel lighting");
    expect(forAlexB.here.some((f) => f.text.includes("warm pastel lighting"))).toBe(false);

    if ("fact" in kept) {
      expect(removeWorkspaceMemory(clientA, kept.fact.id)).toBe(true);
    }
  });

  it("loads workspace-level custom skills for members of A and never leaks them into B", async () => {
    const skill = await addWorkspaceSkill(clientA, {
      name: "Alpha Hook Formula",
      place: "editor.script",
      when: "Writing Alpha scripts",
      body: "Open with a 2-second visual contrast before stating the hook.",
    });
    expect(existsSync(workspaceSkillsFile(clientA))).toBe(true);
    expect((await listWorkspaceSkills(clientA)).map((s) => s.id)).toContain(skill.id);

    // Teammate sam in Client A gets the skill; Client B does NOT
    const skillsA = await listSkills("sam", clientA);
    const skillsB = await listSkills("sam", clientB);
    expect(skillsA.some((s) => s.id === skill.id)).toBe(true);
    expect(skillsB.some((s) => s.id === skill.id)).toBe(false);

    const resolvedA = await skillText("sam", [skill.id], clientA);
    const resolvedB = await skillText("sam", [skill.id], clientB);
    expect(resolvedA).toContain("2-second visual contrast");
    expect(resolvedB).toBe("");
  });
});

describe("WS-14 (d) Workspace-scoped AES-256-GCM encrypted service keys", () => {
  it("allows non-admin workspace owner to store encrypted keys, resolves for members, blocks outsiders & platform admin endpoints", async () => {
    const rawDgKey = "dg_live_super_secret_alpha_9876";
    const rawAnthropicKey = "sk-ant-workspace-secret-4321";

    expect(canManageWorkspace("agencyowner", agencyTeam.id)).toBe(true);
    expect(canManageWorkspace("alex", agencyTeam.id)).toBe(false);
    expect(canManageWorkspace("outsider", agencyTeam.id)).toBe(false);

    // Non-admin workspace owner CANNOT access platform admin server keys
    expect((await call("GET", "/api/service-keys", "agencyowner")).status).toBe(403);
    expect((await call("PUT", "/api/service-keys/DEEPGRAM_API_KEY", "agencyowner", { value: rawDgKey })).status).toBe(403);

    // Non-admin workspace owner CAN set workspace-scoped encrypted keys via /api/service-keys/workspace/:wsId/:env & /api/my-keys/workspace/:wsId/:env
    const putDg = await call("PUT", `/api/service-keys/workspace/${agencyTeam.id}/DEEPGRAM_API_KEY`, "agencyowner", { value: rawDgKey });
    expect(putDg.status).toBe(200);
    const putAnt = await call("PUT", `/api/my-keys/workspace/${agencyTeam.id}/ANTHROPIC_API_KEY`, "agencyowner", { value: rawAnthropicKey });
    expect(putAnt.status).toBe(200);

    // Verify encrypted at rest (raw key is NEVER present in plaintext on disk)
    const encFile = workspaceKeysFile(agencyTeam.id);
    expect(existsSync(encFile)).toBe(true);
    const diskContent = readFileSync(encFile, "utf-8");
    expect(diskContent).not.toContain(rawDgKey);
    expect(diskContent).not.toContain(rawAnthropicKey);
    expect(JSON.parse(diskContent)).toMatchObject({ v: 1 });
    expect(getWorkspaceKey(agencyTeam.id, "DEEPGRAM_API_KEY")).toBe(rawDgKey);

    // GET returns masked last4 only
    const listRes = await call("GET", `/api/service-keys/workspace/${agencyTeam.id}`, "agencyowner");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { env: string; last4?: string; source: string | null }[];
    const dgRow = listBody.find((k) => k.env === "DEEPGRAM_API_KEY");
    expect(dgRow).toMatchObject({ env: "DEEPGRAM_API_KEY", source: "settings", last4: "9876" });
    expect(JSON.stringify(listBody)).not.toContain(rawDgKey);

    // Non-managing member & outsider get 403 on workspace key config routes
    expect((await call("GET", `/api/service-keys/workspace/${agencyTeam.id}`, "alex")).status).toBe(403);
    expect((await call("PUT", `/api/service-keys/workspace/${agencyTeam.id}/DEEPGRAM_API_KEY`, "alex", { value: "hacked" })).status).toBe(403);
    expect((await call("GET", `/api/my-keys/workspace/${agencyTeam.id}`, "outsider")).status).toBe(403);

    // Workspace members resolve keys via keyFor / hasKey / teamAiKey; outsider does NOT
    expect(hasKey("alex", "DEEPGRAM_API_KEY", agencyTeam.id)).toBe(true);
    expect(keyFor("alex", "DEEPGRAM_API_KEY", agencyTeam.id)).toEqual({ key: rawDgKey });
    expect(teamAiKey("alex", "editor", agencyTeam.id)).toEqual({ key: rawAnthropicKey });

    expect(hasKey("outsider", "DEEPGRAM_API_KEY", agencyTeam.id)).toBe(false);
    expect(keyFor("outsider", "DEEPGRAM_API_KEY", agencyTeam.id).key).toBe("");
  });
});

describe("WS-14 (e) Atomic budget reservations & per-workspace spend", () => {
  it("prevents concurrent overspend against member and workspace monthly caps and supports commit/release", () => {
    // Agency Prime has team budgetUsd = $10; alex & sam each have member budgetUsd = $6
    // Reserve $4 for alex -> succeeds (reserved = $4)
    const r1 = reserveBudget(agencyTeam.id, "alex", 4);
    expect(r1.ok).toBe(true);
    expect(reservedSpend(agencyTeam.id, "alex")).toBe(4);

    // Second concurrent reservation of $3 for alex -> exceeds alex's $6 member cap (4 + 3 > 6)
    const r2 = reserveBudget(agencyTeam.id, "alex", 3);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.reason).toBe("member budget");
      expect(r2.leftUsd).toBe(2);
    }

    // Concurrent reservation of $5 for sam -> succeeds (team reserved = 4 + 5 = 9 <= 10)
    const r3 = reserveBudget(agencyTeam.id, "sam", 5);
    expect(r3.ok).toBe(true);

    // Concurrent reservation of $2 for alex -> within alex's member cap (4 + 2 = 6), BUT exceeds team cap (9 + 2 = 11 > 10)!
    const r4 = reserveBudget(agencyTeam.id, "alex", 2);
    expect(r4.ok).toBe(false);
    if (!r4.ok) {
      expect(r4.reason).toBe("team budget");
      expect(r4.leftUsd).toBe(1);
    }

    // Releasing sam's reservation frees the team budget immediately
    if (r3.ok) r3.reservation.release();
    expect(reservedSpend(agencyTeam.id, "sam")).toBe(0);

    // Committing alex's reservation moves spend from reserved to per-workspace ledger
    if (r1.ok) r1.reservation.commit(3.5);
    expect(reservedSpend(agencyTeam.id, "alex")).toBe(0);
    expect(workspaceSpentThisMonth(agencyTeam.id, "alex")).toBe(3.5);
    expect(budgetLeft("alex", agencyTeam.id)).toBe(2.5);

    // Direct addSpend with workspaceId increments per-workspace spend ledger
    addSpend("sam", 1.5, agencyTeam.id);
    expect(workspaceSpentThisMonth(agencyTeam.id, "sam")).toBe(1.5);
    expect(workspaceSpentThisMonth(agencyTeam.id)).toBe(5);

    // Exhaust alex's member budget and verify keyFor refuses workspace key
    const r5 = reserveBudget(agencyTeam.id, "alex", 2.5);
    expect(r5.ok).toBe(true);
    if (r5.ok) r5.reservation.commit(2.5);
    expect(budgetLeft("alex", agencyTeam.id)).toBe(0);
    expect(keyFor("alex", "DEEPGRAM_API_KEY", agencyTeam.id).key).toBe("");
    // Restore budget for cleanliness
    updateMember(agencyTeam, "alex", "owner", { budgetUsd: 20 });
  });
});

describe("WS-14 (f) Shared agency libraries (sharedAcrossOrg)", () => {
  it("allows referencing org-shared Stock B-roll from both Client A and Client B while blocking Client B private library from Client A and blocking outsiders", () => {
    const now = Date.now();
    const stockLib = `lib-stock-${now}`;
    const privateLibA = `lib-priv-a-${now}`;
    const privateLibB = `lib-priv-b-${now}`;
    const d = libraryDb();

    d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      stockLib,
      homeOf("agencyowner"),
      "Agency Stock B-roll",
      "local",
      newLibrarySettings({ projectId: clientA }),
      now,
    );
    d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      privateLibA,
      homeOf("agencyowner"),
      "Client Alpha Private",
      "local",
      newLibrarySettings({ projectId: clientA }),
      now,
    );
    d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      privateLibB,
      homeOf("agencyowner"),
      "Client Beta Private",
      "local",
      newLibrarySettings({ projectId: clientB }),
      now,
    );

    // Mark Agency Stock B-roll as org-shared
    expect(isOrgSharedLibrary(stockLib)).toBe(false);
    expect(setLibrarySharedAcrossOrg(stockLib, true)).toBe(true);
    expect(isOrgSharedLibrary(stockLib)).toBe(true);

    // Owner and org members (alex, sam) can reference Stock B-roll from BOTH Client A and Client B
    expect(canReferenceLibraryFromWorkspace("agencyowner", stockLib, clientA)).toBe(true);
    expect(canReferenceLibraryFromWorkspace("agencyowner", stockLib, clientB)).toBe(true);
    expect(canReferenceLibraryFromWorkspace("alex", stockLib, clientA)).toBe(true);
    expect(canReferenceLibraryFromWorkspace("alex", stockLib, clientB)).toBe(true);
    expect(canReferenceLibraryFromWorkspace("sam", stockLib, clientA)).toBe(true);

    // Outsider is blocked from org-shared Stock B-roll
    expect(canReferenceLibraryFromWorkspace("outsider", stockLib, clientA)).toBe(false);

    // Client B's private library is BLOCKED from Client A even for the agency owner and alex
    expect(canReferenceLibraryFromWorkspace("agencyowner", privateLibB, clientA)).toBe(false);
    expect(canReferenceLibraryFromWorkspace("alex", privateLibB, clientA)).toBe(false);
    // ...while allowed inside Client B itself
    expect(canReferenceLibraryFromWorkspace("agencyowner", privateLibB, clientB)).toBe(true);
    expect(canReferenceLibraryFromWorkspace("alex", privateLibB, clientB)).toBe(true);

    // Editor B-roll rowsWorkspace allows mixing Client A private clips + org-shared Stock B-roll inside Client A
    const fakeRow = (library_id: string, id: string) =>
      ({
        id,
        asset_id: `a-${id}`,
        library_id,
        title: id,
        probe: null,
        filed_roll: "b",
      }) as Parameters<typeof rowsWorkspace>[1][number];

    expect(
      rowsWorkspace("agencyowner", [fakeRow(privateLibA, "v1"), fakeRow(stockLib, "v2")], clientA),
    ).toBe(homeOf("agencyowner"));

    // Mixing Client A + Client B private clips is rejected
    expect(
      rowsWorkspace("agencyowner", [fakeRow(privateLibA, "v1"), fakeRow(privateLibB, "v3")], clientA),
    ).toBeNull();

    // Standalone org-shared Stock B-roll works for org member sam in Client A, rejected for outsider
    expect(rowsWorkspace("sam", [fakeRow(stockLib, "v2")], clientA)).toBe(homeOf("sam"));
    expect(rowsWorkspace("outsider", [fakeRow(stockLib, "v2")], clientA)).toBeNull();

    // Untagged private library (no projectId, owned by agencyowner) must NOT leak to non-owner teammates (#33)
    const personalPrivate = `lib-personal-${now}`;
    d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      personalPrivate,
      homeOf("agencyowner"),
      "Owner Personal Private",
      "local",
      "{}",
      now,
    );
    expect(canReferenceLibraryFromWorkspace("agencyowner", personalPrivate)).toBe(true);
    expect(canReferenceLibraryFromWorkspace("alex", personalPrivate)).toBe(false);
    expect(canReferenceLibraryFromWorkspace("alex", personalPrivate, clientA)).toBe(false);
    expect(canReferenceLibraryFromWorkspace("sam", personalPrivate)).toBe(false);
  });
});

describe("Security hardening regressions (#6, #8, #33)", () => {
  it("prevents workspace-only admin from modifying team settings, self/owner/admins, or assigning admin role (#6)", async () => {
    const { removeMember } = await import("./workspaces");

    // Promote alex to workspace-level admin in clientA only (still team role: member)
    setMemberWorkspaceRole(agencyTeam, "alex", "owner", clientA, { role: "admin" });

    // Workspace-only admin cannot PATCH /api/workspace (team settings)
    expect((await call("PATCH", "/api/workspace", "alex", { name: "Hijacked" })).status).toBe(403);
    // Cannot modify owner or self via member endpoint
    expect((await call("PATCH", "/api/workspace/members/agencyowner", "alex", { budgetUsd: 1 })).status).toBe(403);
    expect((await call("PATCH", "/api/workspace/members/alex", "alex", { budgetUsd: 999 })).status).toBe(403);
    expect((await call("DELETE", "/api/workspace/members/agencyowner", "alex")).status).toBe(403);
    expect((await call("DELETE", "/api/workspace/members/alex", "alex")).status).toBe(403);

    // Workspace-only admin cannot escalate or grant brands via PATCH member
    const escalMember = await call("PATCH", "/api/workspace/members/sam", "alex", {
      workspaceRoles: { [clientA]: "admin", [clientB]: "editor" },
    });
    expect(escalMember.status).toBe(403);
    expect(workspaceRoleOf("sam", clientA)).not.toBe("admin");
    expect(workspaceRoleOf("sam", clientB)).toBeNull();

    // Direct workspaces.ts guards reject non-owner admin escalation
    expect(() => updateMember(agencyTeam, "agencyowner", "admin", { budgetUsd: 0 }, "alex")).toThrow();
    expect(() => updateMember(agencyTeam, "alex", "admin", { budgetUsd: 999 }, "alex")).toThrow();
    expect(() => removeMember(agencyTeam, "agencyowner", "admin", "alex")).toThrow();
    expect(() => setMemberWorkspaceRole(agencyTeam, "sam", "admin", clientA, { role: "admin" }, "alex")).toThrow();
    expect(() => createInvite(agencyTeam, { username: "alex", role: "admin" } as never, { workspaceRoles: { [clientA]: "admin" as never } })).toThrow();
  });

  it("isolates workspace keys across unrelated teams and rolls up brand reservations into team budget (#8)", async () => {
    // Create an unrelated second team with alex as a member, and NO workspace key on team2
    const team2 = createWorkspace("Other Agency", "outsider");
    const inv = createInvite(team2, team2.members[0]!, { workspaces: ["brand-other"] });
    acceptInvite(inv.token, "alex");

    // Asking for team2's key must NOT leak agencyTeam's key
    expect(keyFor("alex", "DEEPGRAM_API_KEY", team2.id).key).toBe("");
    expect(keyFor("alex", "DEEPGRAM_API_KEY", "brand-other").key).toBe("");
    expect(keyFor("alex", "DEEPGRAM_API_KEY", agencyTeam.id).key).toBe("dg_live_super_secret_alpha_9876");

    // Brand-level reservation enforces parent team's remaining cap ($2.50 left of $10) and rolls up into reservedSpend(agencyTeam.id)
    const rBrandOver = reserveBudget(clientA, "alex", 3);
    expect(rBrandOver.ok).toBe(false);
    if (!rBrandOver.ok) expect(rBrandOver.reason).toBe("team budget");

    const rBrand = reserveBudget(clientA, "alex", 2);
    expect(rBrand.ok).toBe(true);
    expect(reservedSpend(agencyTeam.id)).toBeGreaterThanOrEqual(2);
    // Team-level call while brand reservation is held sees rolled-up spend and refuses overspend
    const rTeam = reserveBudget(agencyTeam.id, "sam", 1);
    expect(rTeam.ok).toBe(false);
    if (!rTeam.ok) expect(rTeam.reason).toBe("team budget");
    if (rBrand.ok) rBrand.reservation.release();
  });

  it("binds workspace key ciphertext to workspaceId via HKDF+AAD and fails closed in mayWrite for unknown users (#33)", async () => {
    // Copy agencyTeam's encrypted key file under a different workspace id -> AAD/HKDF mismatch must fail decryption
    const srcFile = workspaceKeysFile(agencyTeam.id);
    const raw = JSON.parse(readFileSync(srcFile, "utf-8")) as { v: number; kdf?: string };
    expect(raw.kdf).toBe("hkdf");
    const otherWsId = `tampered-ws-${Date.now()}`;
    const dstFile = workspaceKeysFile(otherWsId);
    mkdirSync(path.dirname(dstFile), { recursive: true });
    writeFileSync(dstFile, readFileSync(srcFile));
    expect(getWorkspaceKey(otherWsId, "DEEPGRAM_API_KEY")).toBe("");

    // mayWrite fails closed for unknown username
    expect(await mayWrite("nonexistent-ghost-user", "any-lib", "any-asset", "any-ver")).toBe(false);
  });
});

