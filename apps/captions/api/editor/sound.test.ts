import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-sound-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-sound-test-secret";
delete process.env.CT_LOCAL;
// the server's video work off: a source's measuring waits for one of the asker's computers
vi.mock("../work/server-work", async (real) => ({ ...(await real<typeof import("../work/server-work")>()), serverWorks: () => false }));

const { createUser, setOff } = await import("../users");
const app = (await import("../boot")).default;
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { libraryDb } = await import("../library/db");
const { WAITS_FOR_COMPUTER } = await import("../library/jobs");
const { LOUD_WAIT_MS, NO_COMPUTER, soundOf } = await import("./sound");

const cookies: Record<string, string> = {};
async function login(username: string) {
  setOff(createUser(username, "password1", { role: "user" }), []);
  const res = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
}
const ask = (user: string, body: unknown) =>
  app.request("/api/editor/sound", { method: "POST", headers: { cookie: cookies[user]!, "content-type": "application/json" }, body: JSON.stringify(body) });

beforeAll(async () => {
  for (const u of ["maker", "other"]) await login(u);
  libraryDb().exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_a', 'maker', 'A', 'local', '{}', 0), ('lib_b', 'other', 'B', 'local', '{}', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_a', 'lib_a', 'video', 'Tiny Acrobatics take', 'maker', 0), ('ast_b', 'lib_b', 'video', 'Theirs', 'other', 0);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES
      ('ver_a', 'ast_a', 1, 'k1', 1, 'x1', 'ready', 'maker', 0), ('ver_b', 'ast_b', 1, 'k2', 1, 'x2', 'ready', 'other', 0);
  `);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(rootReplaced)("POST /api/editor/sound (Normalize's measuring)", () => {
  it("another account's clip, or one that is not there, is Not found; no list is refused", async () => {
    expect(await (await ask("maker", { sources: ["ver_b", "ver_nope"] })).json()).toEqual({ ver_b: { error: "Not found" }, ver_nope: { error: "Not found" } });
    expect((await ask("maker", { sources: [] })).status).toBe(400);
  });

  it("waits for a computer with the file, then gives up plainly; asking again starts over", async () => {
    expect(await (await ask("maker", { sources: ["ver_a"] })).json()).toEqual({ ver_a: { line: WAITS_FOR_COMPUTER } });
    // still waiting a moment later: the same task, not placed again
    expect(await soundOf("maker", ["ver_a"], Date.now() + 1000)).toEqual({ ver_a: { line: WAITS_FOR_COMPUTER } });
    expect(await soundOf("maker", ["ver_a"], Date.now() + LOUD_WAIT_MS + 1000)).toEqual({ ver_a: { error: NO_COMPUTER } });
    expect(await soundOf("maker", ["ver_a"])).toEqual({ ver_a: { line: WAITS_FOR_COMPUTER } });
  });

  it("uses the workspace owner's storage folders and shared mounts when a teammate normalizes a shared clip", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { noteMachine, pairDevice, setDeviceWork, touchDevice } = await import("../lib/devices");
    const { changeStorage } = await import("../devices-storage");
    const { acceptInvite, createInvite, createWorkspace } = await import("../lib/workspaces");
    const { taskFor } = await import("../work/tasks");
    const { LOUDNESS_TASK } = await import("./analyze");

    // Seed a brand project for `maker` and grant `other` access via team invite so `other` sees `lib_a`
    const makerProjectId = "proj-maker";
    const projectsDir = path.join(dir, "workshop", "projects");
    mkdirSync(projectsDir, { recursive: true });
    writeFileSync(path.join(projectsDir, `${makerProjectId}.json`), JSON.stringify({ id: makerProjectId, owner: "maker", name: "Tiny Acrobatics", createdAt: Date.now() }));
    const team = createWorkspace("maker", "Maker Team");
    const inv = createInvite(team, { username: "maker", role: "owner" }, { ai: "own", workspaces: [makerProjectId] });
    acceptInvite(inv.token, "other");

    // `maker` has a Mac with an SMB share `/Volumes/Footage` configured as a footage folder
    const makerMac = pairDevice("maker", "Maker Mac").device;
    noteMachine(makerMac.id, {
      host: "maker-mac",
      os: "darwin",
      arch: "arm64",
      cores: 8,
      memGb: 16,
      disks: [{ name: "Footage", path: "/Volumes/Footage", freeGb: 100, totalGb: 1000, network: true, fs: "smbfs", server: "nas.local", share: "tiny-footage" }],
    });
    await changeStorage("maker", (st) => {
      st.folders.push({
        id: "fld_maker_share",
        role: "footage",
        name: "Footage",
        workspace: "maker",
        origin: { host: makerMac.id, path: "/Volumes/Footage" },
        reach: {},
        createdAt: Date.now(),
      });
    });

    // `other` has an online Mac with the loudness task that mounts the SAME SMB share at `/Volumes/TeamNAS`,
    // without configuring any footage folders in `other`'s own storage file
    const otherMac = pairDevice("other", "Teammate Mac").device;
    noteMachine(otherMac.id, {
      host: "teammate-mac",
      os: "darwin",
      arch: "arm64",
      cores: 8,
      memGb: 16,
      disks: [{ name: "TeamNAS", path: "/Volumes/TeamNAS", freeGb: 100, totalGb: 1000, network: true, fs: "smbfs", server: "nas", share: "tiny-footage" }],
    });
    setDeviceWork(otherMac.id, { tasks: [LOUDNESS_TASK] });
    touchDevice(otherMac.id);

    // Seed a clip kept on `makerMac` under `/Volumes/Footage/day1/clip.mp4`
    libraryDb().exec(`
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_shared', 'lib_a', 'video', 'Shared clip', 'maker', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, mac_path, mac_device, bytes, sha256, state, created_by, created_at)
        VALUES ('ver_shared', 'ast_shared', 1, 'mac:ver_shared', '/Volumes/Footage/day1/clip.mp4', '${makerMac.id}', 100, 'sha-shared', 'ready', 'maker', 0);
    `);

    const res = await soundOf("other", ["ver_shared"]);
    expect(res.ver_shared?.error).toBeUndefined();
    const task = taskFor(LOUDNESS_TASK, "ver_shared");
    expect(task).toBeTruthy();
    expect(task?.input).toEqual({
      version: "ver_shared",
      sourceKey: "mac:ver_shared",
      device: otherMac.id,
      paths: { src: "/Volumes/TeamNAS/day1/clip.mp4" },
    });
  });
});
