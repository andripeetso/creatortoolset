import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "action-check-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "action-check-test-secret";

const { createUser } = await import("../users");
const { noteMachine, pairDevice, touchDevice, updateDevicePool } = await import("../lib/devices");
const { acceptInvite, createInvite, createWorkspace } = await import("../lib/workspaces");
const { actionCard } = await import("../../contracts/library");
const { libraryDb } = await import("./db");
const { changeStorage } = await import("../devices-storage");
const { recheckAction } = await import("./action-check");

let teamId = "";
let otherTeamId = "";

beforeAll(() => {
  createUser("owner", "password123", { role: "admin" });
  createUser("teammate", "password123", { role: "user" });
  createUser("stranger", "password123", { role: "user" });

  // Give owner and teammate a ready Media Library so ensureUseFolder advances to the folder card instead of setup
  const now = Date.now();
  libraryDb().exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES
      ('lib_owner', 'owner', 'Tiny Acrobatics', 'local', '{"setupAt":${now}}', ${now}),
      ('lib_mate', 'teammate', 'Tiny Acrobatics', 'local', '{"setupAt":${now}}', ${now});
  `);

  const team = createWorkspace("owner", "Tiny Acrobatics Team");
  teamId = team.id;
  const inv = createInvite(team, { username: "owner", role: "owner" }, { ai: "own" });
  acceptInvite(inv.token, "teammate");

  const other = createWorkspace("stranger", "Other Studio");
  otherTeamId = other.id;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("recheckAction host lookup across own and team workers", () => {
  it("resolves a missing own computer by hostname (case & .local insensitive)", async () => {
    const own = pairDevice("teammate", "Mate Mac").device;
    noteMachine(own.id, { host: "Mate-Studio.local", os: "darwin", arch: "arm64", cores: 8, memGb: 16 });
    touchDevice(own.id);

    const card = actionCard({
      kind: "projects",
      workspace: teamId,
      workspaceName: "Tiny Acrobatics Team",
      device: null,
      deviceName: "mate-studio",
      path: "~/Movies/Creator Toolset/Tiny Acrobatics Team/Project files",
    });
    expect(card.missing).toBe("computer");

    const next = await recheckAction("teammate", card);
    expect(next).not.toBeNull();
    expect(next!.kind).toBe("projects");
    if (next!.kind === "projects") {
      expect(next!.device).toBe(own.id);
      expect(next!.missing).toBeUndefined();
    }
  });

  it("resolves an authorized workspace-scoped team worker by hostname and clears once the folder is configured", async () => {
    const worker = pairDevice("owner", "Render Box").device;
    noteMachine(worker.id, { host: "render-box.local", os: "linux", arch: "x64", cores: 16, memGb: 64 });
    touchDevice(worker.id);
    updateDevicePool(worker.id, { scope: "workspace", workspaceIds: [teamId] });

    const card = actionCard({
      kind: "exports",
      workspace: teamId,
      workspaceName: "Tiny Acrobatics Team",
      device: null,
      deviceName: "RENDER-BOX",
      path: "~/Movies/Creator Toolset/Tiny Acrobatics Team/Exports",
    });

    const upgraded = await recheckAction("teammate", card);
    expect(upgraded).not.toBeNull();
    expect(upgraded!.kind).toBe("exports");
    if (upgraded!.kind === "exports") {
      expect(upgraded!.device).toBe(worker.id);
      expect(upgraded!.missing).toBeUndefined();
    }

    // Once teammate adds a matching Exports folder on that worker, recheck clears the card
    await changeStorage("teammate", (st) => {
      st.folders.push({
        id: "fld_exports",
        role: "library",
        name: "Exports",
        workspace: teamId,
        origin: { host: worker.id, path: "/mnt/exports" },
        reach: {},
        createdAt: Date.now(),
      });
    });
    expect(await recheckAction("teammate", card)).toBeNull();
  });

  it("resolves a workspace-owned worker for an admin by hostname", async () => {
    const wsWorker = pairDevice("workspace", "Studio Worker").device;
    noteMachine(wsWorker.id, { host: "studio-ai-box", os: "linux", arch: "x64", cores: 8, memGb: 32 });
    touchDevice(wsWorker.id);

    const card = actionCard({
      kind: "projects",
      workspace: teamId,
      workspaceName: "Tiny Acrobatics Team",
      device: null,
      deviceName: "studio-ai-box.local",
      path: "~/Movies/Creator Toolset/Tiny Acrobatics Team/Project files",
    });

    const next = await recheckAction("owner", card);
    expect(next).not.toBeNull();
    if (next && next.kind === "projects") {
      expect(next.device).toBe(wsWorker.id);
      expect(next.missing).toBeUndefined();
    }
  });

  it("does not resolve another user's personal device or an unauthorized workspace worker", async () => {
    const personal = pairDevice("stranger", "Stranger Laptop").device;
    noteMachine(personal.id, { host: "stranger-laptop", os: "darwin", arch: "arm64", cores: 8, memGb: 16 });
    touchDevice(personal.id);

    const otherWorker = pairDevice("stranger", "Other Pool").device;
    noteMachine(otherWorker.id, { host: "other-pool-box", os: "linux", arch: "x64", cores: 8, memGb: 32 });
    touchDevice(otherWorker.id);
    updateDevicePool(otherWorker.id, { scope: "workspace", workspaceIds: [otherTeamId] });

    for (const host of ["stranger-laptop", "other-pool-box"]) {
      const card = actionCard({
        kind: "projects",
        workspace: teamId,
        workspaceName: "Tiny Acrobatics Team",
        device: null,
        deviceName: host,
        path: "~/Movies/Creator Toolset/Tiny Acrobatics Team/Project files",
      });
      const res = await recheckAction("teammate", card);
      expect(res).not.toBeNull();
      if (res && res.kind === "projects") {
        expect(res.device).toBeNull();
        expect(res.missing).toBe("computer");
      }
    }
  });
});
