import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WORK_V } from "../../contracts/work";
import type { JobRow } from "../library/jobs";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "device-pools-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "device-pools-test-secret";

const { createUser, setOff, setRead } = await import("../users");
// Pre-load workspaces and library/routes so concurrent Wave 4 edits in sync.ts / library/worker.ts don't hit circular init order
await import("../lib/workspaces");
await import("../library/routes");
const app = (await import("../boot")).default;
const { libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const {
  DEFAULT_MAC_SLOTS,
  canClaimFor,
  deviceMaxSlots,
  deviceOf,
  devicesForActor,
  hasReachableDeviceFor,
  pairDevice,
  parseDevicePoolPatch,
  saveReport,
  setDeviceMaxSlots,
  setDeviceScope,
  setDeviceWork,
  touchDevice,
  updateDevicePool,
} = await import("../lib/devices");
const {
  acceptInvite,
  addSpend,
  createInvite,
  createWorkspace,
  setTeamAi,
  updateMember,
  workspaceById,
} = await import("../lib/workspaces");
const { computers } = await import("../editor/reach");
const { claimForComputer } = await import("../editor/worker");
const { claimLibraryForComputer, computerTakesLibrary } = await import("./library-package");
const { poolDeviceAvailable } = await import("./server-work");
const { claimTask, startTask, taskKind, tasksWait } = await import("./tasks");
const { aiFor, isLightweightLabel, onApiKey } = await import("../ai-complete");
const {
  hasWorkspaceProviderFor,
  routeFor,
  saveSettings,
  saveWorkspaceSettings,
  workspaceScope,
} = await import("../lib/providers");
const { saveMyKey } = await import("../my-keys");

// the system web view the Mac app's window is drawn in: no "Safari/" in what it says of itself (users.ts plainBrowser)
const MAC_APP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const BIG_MACHINE = { os: "mac" as const, cpus: 24, memGb: 64, freeGb: 48, load: 0.1 };
const SMALL_MACHINE = { os: "mac" as const, cpus: 8, memGb: 16, freeGb: 6, load: 0.2 };

// Register a test computer task kind that only runs on computers (not server)
const TEST_TASK_KIND = "pool_test_render";
taskKind<{ note: string }, { ok: boolean }>(TEST_TASK_KIND, {
  canRunOnServer: () => false,
  run: async () => ({ result: { ok: true } }),
  apply: () => {},
});

const cookies: Record<string, string> = {};
async function login(username: string, role: "admin" | "team" | "user" = "team", ua = CHROME_UA) {
  const u = createUser(username, "password1", { role });
  setOff(u, []);
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": ua },
    body: JSON.stringify({ username, password: "password1" }),
  });
  cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
  return u;
}

function addAsset(libraryId: string, projectId: string | null, versionId: string, actor: string, uploaded = true) {
  const settings = projectId ? JSON.stringify({ projectId }) : "{}";
  libraryDb().exec(`
    INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, settings, created_at)
      VALUES ('${libraryId}', '${actor}', 'Lib ${libraryId}', 'local', '${settings}', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at)
      VALUES ('ast_${versionId}', '${libraryId}', 'video', '${versionId}', '${actor}', 0, NULL);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, mac_path, mac_device)
      VALUES ('${versionId}', 'ast_${versionId}', 1, '${uploaded ? `src_${versionId}` : `mac:${versionId}`}', 1024, 'sha_${versionId}', 'ready', '${actor}', 0, NULL, NULL);
    ${uploaded ? `INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('${versionId}', 'proxy', 'prx_${versionId}', 512);` : ""}
  `);
}

let wsAId = "";
let wsBId = "";
let studioMacAId = "";
let personalMacAId = "";
let orgMacId = "";

beforeAll(async () => {
  // Disable server-side rendering for test users so work routes cleanly to compute pool devices
  mkdirSync(path.join(dir, "balance"), { recursive: true });
  for (const u of ["admina", "editora", "editorb", "dualmember", "outsider"]) {
    writeFileSync(path.join(dir, "balance", `${u}.json`), JSON.stringify({ on: true, weights: { server: 0 } }));
  }

  await login("admina", "admin");
  await login("editora", "team"); // has no Mac of their own: NEVER pairs one
  await login("editorb", "team");
  await login("dualmember", "team");
  await login("outsider", "team");
  const reader = await login("readera", "user");
  setRead(reader, ["editor"]);

  // Team Workspace A: admina (owner), editora (member), dualmember (member)
  const wsA = createWorkspace("admina", "Studio A");
  wsAId = wsA.id;
  const invEditorA = createInvite(wsA, { username: "admina", role: "owner" }, { ai: "own", rbacRole: "editor" });
  acceptInvite(invEditorA.token, "editora");
  const invDualA = createInvite(wsA, { username: "admina", role: "owner" }, { ai: "own", rbacRole: "editor" });
  acceptInvite(invDualA.token, "dualmember");

  // Team Workspace B: editorb (owner), dualmember (member)
  const wsB = createWorkspace("editorb", "Studio B");
  wsBId = wsB.id;
  const invDualB = createInvite(wsB, { username: "editorb", role: "owner" }, { ai: "own", rbacRole: "editor" });
  acceptInvite(invDualB.token, "dualmember");

  // Studio Mac A: workspace-scoped shared compute pool for Workspace A (owned by admina)
  const studioA = pairDevice("admina", "Studio A Mac Studio");
  studioMacAId = studioA.device.id;
  setDeviceScope(studioMacAId, "workspace", [wsAId]);
  setDeviceWork(studioMacAId, { v: WORK_V, steps: ["preview"], library: true, libraryAt: Date.now(), tasks: [TEST_TASK_KIND], at: Date.now() });
  saveReport(studioMacAId, { drivers: [], homes: [], at: Date.now(), machine: BIG_MACHINE });
  touchDevice(studioMacAId);

  // Personal Mac A: default personal scope (owned by admina) — must NEVER serve other members
  const personalA = pairDevice("admina", "AdminA Personal Laptop");
  personalMacAId = personalA.device.id;
  setDeviceWork(personalMacAId, { v: WORK_V, steps: ["preview"], library: true, libraryAt: Date.now(), tasks: [TEST_TASK_KIND], at: Date.now() });
  saveReport(personalMacAId, { drivers: [], homes: [], at: Date.now(), machine: SMALL_MACHINE });
  touchDevice(personalMacAId);

  // Org Mac: org-scoped compute pool (owned by admina, offline unless explicitly tested)
  const org = pairDevice("admina", "Agency Org Render Node");
  orgMacId = org.device.id;
  setDeviceScope(orgMacId, "org");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("1. Workspace-scoped studio Mac vs personal-scoped Mac claiming", () => {
  it("canClaimFor enforces personal, workspace, and org device scopes", () => {
    const personal = deviceOf(personalMacAId)!;
    const studioA = deviceOf(studioMacAId)!;
    const org = deviceOf(orgMacId)!;

    // Personal Mac: only its owner
    expect(canClaimFor(personal, { actor: "admina" })).toBe(true);
    expect(canClaimFor(personal, { actor: "editora", workspaceId: wsAId })).toBe(false);
    expect(canClaimFor(personal, { actor: "editorb", workspaceId: wsBId })).toBe(false);

    // Workspace-scoped Mac: owner + Workspace A members, never Workspace B or outsiders
    expect(canClaimFor(studioA, { actor: "admina", workspaceId: wsAId })).toBe(true);
    expect(canClaimFor(studioA, { actor: "editora", workspaceId: wsAId })).toBe(true);
    expect(canClaimFor(studioA, { actor: "editora" })).toBe(true);
    expect(canClaimFor(studioA, { actor: "editorb", workspaceId: wsBId })).toBe(false);
    expect(canClaimFor(studioA, { actor: "editorb" })).toBe(false);
    expect(canClaimFor(studioA, { actor: "outsider" })).toBe(false);

    // Org-scoped Mac (owned by admina): claims across admina's teams, never another tenant's team or outsiders
    expect(canClaimFor(org, { actor: "editora", workspaceId: wsAId })).toBe(true);
    expect(canClaimFor(org, { actor: "editorb", workspaceId: wsBId })).toBe(false);
    expect(canClaimFor(org, { actor: "outsider" })).toBe(false);
  });

  it("editora (no personal Mac) sees Studio A Mac in computers() & poolDeviceAvailable(), never personalMacA", () => {
    const actorDevices = devicesForActor("editora", wsAId).map((d) => d.id);
    expect(actorDevices).toContain(studioMacAId);
    expect(actorDevices).not.toContain(personalMacAId);

    expect(hasReachableDeviceFor("editora", wsAId)).toBe(true);
    expect(poolDeviceAvailable(wsAId, "editora")).toBe(true);
    expect(poolDeviceAvailable(wsBId, "editorb")).toBe(false);

    const comps = computers("editora", wsAId).map((c) => c.x.id);
    expect(comps).toContain(studioMacAId);
    expect(comps).not.toContain(personalMacAId);
  });

  it("studioMacA claims editora's queued editor step, while personalMacA refuses it", async () => {
    addAsset("lib_editora_ed", "editora", "ver_ed_a1", "editora", true);
    const created = await app.request("/api/editor", {
      method: "POST",
      headers: { cookie: cookies.editora!, "content-type": "application/json", "user-agent": MAC_APP_UA },
      body: JSON.stringify({ name: "Browser Edit A", sources: ["ver_ed_a1"] }),
    });
    expect(created.status).toBe(200);
    const { id: editId } = (await created.json()) as { id: string };
    libraryDb().exec("DELETE FROM edit_jobs");

    enqueueJob(libraryDb(), "editora", `${editId}:main`, "preview", "editora", false, "edit_jobs");
    const step = libraryDb().prepare("SELECT * FROM edit_jobs WHERE version_id = ? AND kind = 'preview'").get(`${editId}:main`) as unknown as JobRow;

    const personalClaim = await claimForComputer(deviceOf(personalMacAId)!);
    expect(personalClaim).toBeNull();

    const studioClaim = await claimForComputer(deviceOf(studioMacAId)!);
    expect(studioClaim?.job.id).toBe(step.id);
    expect(studioClaim?.job.actor).toBe("editora");

    // Clean up step
    libraryDb().exec("UPDATE edit_jobs SET state = 'done', device = NULL WHERE state IN ('queued', 'running')");
  });

  it("studioMacA claims editora's library job, while personalMacA refuses it", async () => {
    addAsset("lib_wsA_pkg", wsAId, "ver_lib_a1", "editora", true);
    enqueueJob(libraryDb(), "lib_wsA_pkg", "ver_lib_a1", "wave", "editora", false, "jobs");
    const jobRow = libraryDb().prepare("SELECT * FROM jobs WHERE version_id = 'ver_lib_a1' AND kind = 'wave'").get() as unknown as JobRow;

    expect(computerTakesLibrary(jobRow)).toBe(true);
    expect(await claimLibraryForComputer(deviceOf(personalMacAId)!)).toBeNull();

    const claimed = await claimLibraryForComputer(deviceOf(studioMacAId)!);
    expect(claimed?.job.id).toBe(jobRow.id);

    // Clean up library job
    libraryDb().prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(jobRow.id);
  });

  it("studioMacA claims editora's computer task, while personalMacA refuses it", async () => {
    const started = await startTask(TEST_TASK_KIND, "ref-a1", "editora", wsAId, { note: "hello" });
    expect(started.state).toBe("queued");

    expect(tasksWait(deviceOf(personalMacAId)!)).toBe(false);
    expect(claimTask(deviceOf(personalMacAId)!)).toBeNull();

    expect(tasksWait(deviceOf(studioMacAId)!)).toBe(true);
    const claimed = claimTask(deviceOf(studioMacAId)!);
    expect(claimed?.task.actor).toBe("editora");
    expect(claimed?.task.kind).toBe(TEST_TASK_KIND);

    // Clean up task
    libraryDb().exec("DELETE FROM computer_tasks");
  });
});

describe("2. Cross-workspace isolation", () => {
  it("studioMacA (scoped to Workspace A) NEVER claims editor, library, or task jobs from Workspace B", async () => {
    // Editor step for editorb (member of Workspace B only)
    addAsset("lib_editorb_ed", "editorb", "ver_ed_b1", "editorb", true);
    const resB = await app.request("/api/editor", {
      method: "POST",
      headers: { cookie: cookies.editorb!, "content-type": "application/json", "user-agent": MAC_APP_UA },
      body: JSON.stringify({ name: "Workspace B Edit", sources: ["ver_ed_b1"] }),
    });
    expect(resB.status).toBe(200);
    const { id: editB } = (await resB.json()) as { id: string };
    libraryDb().exec("DELETE FROM edit_jobs");
    enqueueJob(libraryDb(), "editorb", `${editB}:main`, "preview", "editorb", false, "edit_jobs");

    expect(await claimForComputer(deviceOf(studioMacAId)!)).toBeNull();
    libraryDb().exec("DELETE FROM edit_jobs");

    // Library job in Workspace B for dualmember (who belongs to BOTH wsA and wsB!)
    addAsset("lib_wsB_dual", wsBId, "ver_lib_b_dual", "dualmember", true);
    enqueueJob(libraryDb(), "lib_wsB_dual", "ver_lib_b_dual", "wave", "dualmember", false, "jobs");

    // Explicit workspaceId=wsBId MUST block studioMacA even though dualmember is also in wsA!
    expect(canClaimFor(deviceOf(studioMacAId)!, { actor: "dualmember", workspaceId: wsBId })).toBe(false);
    expect(await claimLibraryForComputer(deviceOf(studioMacAId)!)).toBeNull();
    libraryDb().exec("DELETE FROM jobs");

    // Computer task tagged with Workspace B for dualmember
    await startTask(TEST_TASK_KIND, "ref-b-dual", "dualmember", wsBId, { note: "wsB only" });
    expect(tasksWait(deviceOf(studioMacAId)!)).toBe(false);
    expect(claimTask(deviceOf(studioMacAId)!)).toBeNull();
    libraryDb().exec("DELETE FROM computer_tasks");
  });
});

describe("3. The browser is for viewing (boot.ts)", () => {
  it("a plain browser (Chrome UA) is view-only and its writes are refused, while the Mac app's window writes", async () => {
    const check = async (ua: string) =>
      ((await (await app.request("/api/auth/check", { method: "GET", headers: { cookie: cookies.editora!, "user-agent": ua } })).json()) as { user: { viewOnly?: boolean } }).user.viewOnly;
    expect(await check(CHROME_UA)).toBe(true);
    expect(await check(MAC_APP_UA)).toBeUndefined();

    for (const url of ["/api/editor", "/api/assistant/chats", "/api/auth/api-key"]) {
      const post = (ua: string) =>
        app.request(url, { method: "POST", headers: { cookie: cookies.editora!, "user-agent": ua, "content-type": "application/json" }, body: "{}" });
      const browser = await post(CHROME_UA);
      expect([url, browser.status, ((await browser.json()) as { code?: string }).code]).toEqual([url, 403, "READ_ONLY"]);
      const mac = await post(MAC_APP_UA);
      const body = mac.status === 403 ? ((await mac.json()) as { code?: string }) : {};
      expect([url, mac.status, body.code]).not.toEqual([url, 403, "READ_ONLY"]);
    }
  });

  it("per-account WRITE_GATES (read-only tool grants) return 403 READ_ONLY in the Mac app's window too", async () => {
    const res = await app.request("/api/editor", {
      method: "POST",
      headers: { cookie: cookies.readera!, "user-agent": MAC_APP_UA, "content-type": "application/json" },
      body: JSON.stringify({ name: "Blocked", sources: [] }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "READ_ONLY" });
  });
});

describe("4. Cloud API key for Content Workshop & workspace-level shared AI providers", () => {
  it("cloud ANTHROPIC_API_KEY answers job === 'workshop' for people with no Mac of their own", () => {
    saveMyKey("outsider", "ANTHROPIC_API_KEY", "sk-ant-cloud-workshop-test");
    const route = aiFor({ username: "outsider", role: "team" }, "workshop", "Content Workshop");
    expect(route).toMatchObject({
      only: ["anthropic"],
      apiKey: "sk-ant-cloud-workshop-test",
    });
    expect(route.off).toBeUndefined();

    const direct = onApiKey("outsider", "workshop", "Content Workshop");
    expect(direct).toMatchObject({
      only: ["anthropic"],
      apiKey: "sk-ant-cloud-workshop-test",
    });
  });

  it("workspace-level shared providers route authorized workspace members, isolate personal Macs, and enforce spend caps", async () => {
    const inst = (id: string, device: string) => ({
      id,
      driver: "claude" as const,
      name: id,
      enabled: true,
      device,
    });

    // Save a per-workspace provider on studioMacA (workspace-scoped) AND one on personalMacA (personal-scoped)
    await saveWorkspaceSettings(wsAId, {
      instances: [inst("claude_studio_a", studioMacAId), inst("claude_personal_leak", personalMacAId)],
      default: { instance: "claude_studio_a", model: "claude-opus-5-5", effort: "high" },
      jobs: {
        captions: { instance: "claude_personal_leak", model: "claude-opus-5-5", effort: "high" },
      },
    });

    // Authorized member editora routes onto studioMacA under ws:<wsAId> scope
    const okRoute = routeFor("editora", false, "workshop", undefined, wsAId);
    expect(okRoute).toMatchObject({
      scope: workspaceScope(wsAId),
      device: studioMacAId,
      instance: { id: "claude_studio_a" },
    });

    // Personal Mac in workspace settings is NEVER routed to another member (falls back to studioMacA, never personalMacA)
    const capRoute = routeFor("editora", false, "captions", undefined, wsAId);
    expect(capRoute?.device).toBe(studioMacAId);
    expect(capRoute?.device).not.toBe(personalMacAId);

    // Non-member editorb CANNOT use Workspace A's shared provider
    expect(routeFor("editorb", false, "workshop", undefined, wsAId)).toBeNull();
    expect(hasWorkspaceProviderFor("editorb", false, "workshop", wsAId)).toBe(false);

    // Enforce per-member spend cap on workspace-level AI
    const wsA = workspaceById(wsAId)!;
    updateMember(wsA, "editora", "owner", { ai: "budget", budgetUsd: 5 });
    addSpend("editora", 5, wsAId);

    expect(routeFor("editora", false, "workshop", undefined, wsAId)).toBeNull();
    const memberCap = aiFor({ username: "editora", role: "team" }, "workshop", "Content Workshop", undefined, { workspaceId: wsAId });
    expect(memberCap.only).toEqual([]);
    expect(memberCap.off).toMatch(/Budget used up/);

    // Raise editora's member budget, then exhaust the workspace-level team budget cap
    updateMember(wsA, "editora", "owner", { budgetUsd: 100 });
    setTeamAi(wsA, { budgetUsd: 10 });
    addSpend("admina", 10, wsAId);

    expect(routeFor("editora", false, "workshop", undefined, wsAId)).toBeNull();
    const teamCap = aiFor({ username: "editora", role: "team" }, "workshop", "Content Workshop", undefined, { workspaceId: wsAId });
    expect(teamCap.only).toEqual([]);
    expect(teamCap.off).toMatch(/Team budget used up/);

    // Reset team budget so other tests aren't affected
    setTeamAi(wsA, { budgetUsd: null });
    updateMember(wsA, "editora", "owner", { ai: "own", budgetUsd: 0 });
  });
});

describe("5. Configurable Mac concurrency slots & lightweight chat-titling decoupling", () => {
  it("deviceMaxSlots resolves explicit maxSlots -> env override -> CPU scaling -> default 4", () => {
    const prevEnv = process.env.CT_MAC_SLOTS;
    delete process.env.CT_MAC_SLOTS;
    try {
      // Fallback default
      expect(deviceMaxSlots(null)).toBe(DEFAULT_MAC_SLOTS);
      expect(deviceMaxSlots({})).toBe(4);

      // Hardware CPU scaling: floor(cpus / 2) clamped to [4, 16]
      expect(deviceMaxSlots({ report: { drivers: [], homes: [], at: 0, machine: { os: "mac", cpus: 24, memGb: 64, freeGb: 48, load: 0 } } })).toBe(12);
      expect(deviceMaxSlots({ report: { drivers: [], homes: [], at: 0, machine: { os: "mac", cpus: 64, memGb: 128, freeGb: 96, load: 0 } } })).toBe(16);
      expect(deviceMaxSlots({ report: { drivers: [], homes: [], at: 0, machine: { os: "mac", cpus: 4, memGb: 8, freeGb: 4, load: 0 } } })).toBe(4);

      // Env override takes precedence over CPU scaling
      process.env.CT_MAC_SLOTS = "9";
      expect(deviceMaxSlots({ report: { drivers: [], homes: [], at: 0, machine: { os: "mac", cpus: 24, memGb: 64, freeGb: 48, load: 0 } } })).toBe(9);

      // Explicit per-device maxSlots takes precedence over env and CPU scaling
      setDeviceMaxSlots(studioMacAId, 14);
      expect(deviceMaxSlots(deviceOf(studioMacAId)!)).toBe(14);

      // Pool patch validation & persistence
      const parsed = parseDevicePoolPatch({ scope: "workspace", workspaceIds: [wsAId], maxSlots: 10 });
      expect(parsed).toEqual({ scope: "workspace", workspaceIds: [wsAId], maxSlots: 10 });
      const updated = updateDevicePool(studioMacAId, parsed);
      expect(updated?.maxSlots).toBe(10);
      expect(deviceMaxSlots(deviceOf(studioMacAId)!)).toBe(10);

      // Clearing explicit maxSlots falls back to env
      setDeviceMaxSlots(studioMacAId, null);
      expect(deviceMaxSlots(deviceOf(studioMacAId)!)).toBe(9);
    } finally {
      if (prevEnv === undefined) delete process.env.CT_MAC_SLOTS;
      else process.env.CT_MAC_SLOTS = prevEnv;
    }
  });

  it("lightweight chat-titling calls ('Chat names' / 'nameChat') decouple from Mac CLI slots", async () => {
    expect(isLightweightLabel("Chat names")).toBe(true);
    expect(isLightweightLabel("nameChat")).toBe(true);
    expect(isLightweightLabel("Content Workshop")).toBe(false);

    // Give admina a personal Mac provider
    await saveSettings(
      {
        instances: [{ id: "claude_admin_personal", driver: "claude", name: "Claude", enabled: true, device: personalMacAId }],
        default: { instance: "claude_admin_personal", model: "claude-opus-5-5", effort: "xhigh" },
        jobs: {},
      },
      "admina",
    );

    // Without an API key: lightweight calls fall back to Mac with background: true and effort capped to "low"
    const macLight = aiFor({ username: "admina", role: "admin" }, "notes", "Chat names", undefined, { workspaceId: wsAId });
    expect(macLight.only).toEqual(["mac"]);
    expect(macLight.maxEffort).toBe("low");
    expect(macLight.mac?.background).toBe(true);
    expect(macLight.mac?.provider?.effort).toBe("low");

    // With an Anthropic API key saved but not picked for the job: every call stays on the Mac provider, titling in the background
    saveMyKey("admina", "ANTHROPIC_API_KEY", "sk-ant-lightweight-key");
    const normalCall = aiFor({ username: "admina", role: "admin" }, "workshop", "Content Workshop");
    expect(normalCall.only).toEqual(["mac"]);
    expect(aiFor({ username: "admina", role: "admin" }, "notes", "Chat names")).toMatchObject({ only: ["mac"], maxEffort: "low" });

    // Once the job is switched to the key (Settings → Providers → AI by job): titling routes directly to the API (never taking a Mac CLI slot)
    await saveSettings(
      {
        instances: [{ id: "claude_admin_personal", driver: "claude", name: "Claude", enabled: true, device: personalMacAId }],
        default: { instance: "claude_admin_personal", model: "claude-opus-5-5", effort: "xhigh" },
        jobs: {},
        keyJobs: ["notes"],
      },
      "admina",
    );
    const apiLight = aiFor({ username: "admina", role: "admin" }, "notes", "Chat names");
    expect(apiLight).toMatchObject({
      only: ["anthropic"],
      apiKey: "sk-ant-lightweight-key",
      effort: "low",
    });

    const apiNameChat = aiFor({ username: "admina", role: "admin" }, "notes", "nameChat");
    expect(apiNameChat).toMatchObject({
      only: ["anthropic"],
      apiKey: "sk-ant-lightweight-key",
      effort: "low",
    });
  });

  it("blocks explicit non-matching workspace targets on workspace devices and blocks cross-owner personal Mac fallbacks (#7)", async () => {
    const { limitFallbacks } = await import("../lib/providers");
    const studioA = deviceOf(studioMacAId)!;

    // editora is a member of wsAId, but when a job explicitly targets wsBId, studioA (scoped to wsAId) must refuse
    expect(canClaimFor(studioA, { actor: "editora", workspaceId: wsBId })).toBe(false);
    expect(canClaimFor(studioA, { actor: "editora", workspaceIds: [wsBId] })).toBe(false);

    // limitFallbacks must never fall back from a shared device to another user's personal Mac
    const fbForEditor = limitFallbacks(
      "workspace",
      { id: "inst_studio", driver: "claude", name: "Studio", enabled: true, device: studioMacAId },
      "claude-opus-5-5",
      "editora",
      wsAId,
    );
    expect(fbForEditor.some((f) => f.device === personalMacAId)).toBe(false);
  });
});

