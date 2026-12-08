import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ANIMATOR_CLI_KIND } from "../contracts/devices";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "animator-relay-"));
process.env.DATA_DIR = dir;

vi.mock("./effectcraft", async (orig) => ({
  ...(await orig<typeof import("./effectcraft")>()),
  effectcraftStatus: () => ({ cli: false, app: false }),
}));

const { pairDevice, setDeviceKinds, touchDevice } = await import("./lib/devices");
const {
  animatorCliJob,
  clearInterruptedAnimatorRelay,
  interruptedAnimatorRelays,
  reconcileAnimatorRelay,
  reloadAnimatorRelayForTest,
  runAnimatorBuild,
} = await import("./animator-relay");

const mac = pairDevice("tiny", "Tiny Mac");

beforeAll(() => {
  setDeviceKinds(mac.device.id, [ANIMATOR_CLI_KIND]);
  touchDevice(mac.device.id);
});

afterAll(() => {
  reloadAnimatorRelayForTest();
  rmSync(dir, { recursive: true, force: true });
});

describe("animator relay persistence across restarts", () => {
  it("completes a remote build, then reconciles an interrupted task across restart without ID reuse", async () => {
    const itemDir = path.join(dir, "anim-1");
    mkdirSync(itemDir, { recursive: true });
    const projPath = path.join(itemDir, "project.ec");
    const scriptPath = path.join(itemDir, "build.js");

    // 1. Normal round-trip succeeds and clears pending state
    const build1 = runAnimatorBuild("tiny", "anim-1", itemDir, projPath, scriptPath, "// script 1");
    await vi.waitFor(() => expect(animatorCliJob.waits("tiny", mac.device.id)).toBe(true));
    const claimed1 = animatorCliJob.claim(mac.device);
    expect(claimed1).not.toBeNull();
    const id1 = claimed1!.id;
    const ans1 = await animatorCliJob.answer(mac.device.id, id1, {
      info: { compName: "Tiny Acrobatics", width: 1080, height: 1920, fps: 30, duration: 4, layers: [] },
      output: "ok",
      projectBase64: Buffer.from("proj-bytes").toString("base64"),
    });
    expect("reply" in ans1).toBe(true);
    const res1 = await build1;
    expect(res1.info.compName).toBe("Tiny Acrobatics");
    expect(interruptedAnimatorRelays("tiny", "anim-1")).toEqual([]);

    // 2. Start a second remote task, claim it, and leave an orphaned staged clip file before simulated restart
    const orphanPart = path.join(itemDir, ".relay-clip-123-orphan.part");
    writeFileSync(orphanPart, "partial");
    const build2 = runAnimatorBuild("tiny", "anim-2", itemDir, projPath, scriptPath, "// script 2");
    void build2.catch(() => {});
    await vi.waitFor(() => expect(animatorCliJob.waits("tiny", mac.device.id)).toBe(true));
    const claimed2 = animatorCliJob.claim(mac.device)!;
    const id2 = claimed2.id;
    expect(id2).toBeGreaterThan(id1);
    const inputFile2 = path.join(itemDir, `.relay-in-${id2}.json`);
    expect(existsSync(inputFile2)).toBe(true);

    // Inject the orphan part path into the persisted pending record to verify cleanup on restart too
    const stateFile = path.join(dir, "animator-relay.json");
    const { readFileSync } = await import("node:fs");
    const persisted = JSON.parse(readFileSync(stateFile, "utf8")) as {
      lastId: number;
      pending: Record<string, { outClipPath?: string }>;
      interrupted: Record<string, unknown>;
    };
    persisted.pending[String(id2)]!.outClipPath = orphanPart;
    writeFileSync(stateFile, JSON.stringify(persisted));

    // 3. Simulate a server restart under a new boot ID WITHOUT running startup reconciliation yet
    reloadAnimatorRelayForTest(false);
    // Read-only polling/inspection must not mutate disk or delete orphaned files
    expect(animatorCliJob.waits("tiny", mac.device.id)).toBe(false);
    expect(interruptedAnimatorRelays("tiny", "anim-2")).toEqual([]);
    expect(existsSync(inputFile2)).toBe(true);
    expect(existsSync(orphanPart)).toBe(true);

    // Explicit startup reconciliation cleans up orphans once and is idempotent on repeat calls
    expect(reconcileAnimatorRelay()).toBe(1);
    expect(reconcileAnimatorRelay()).toBe(0);

    // Orphaned relay temp files were cleaned up and the task is recorded as interrupted
    expect(existsSync(inputFile2)).toBe(false);
    expect(existsSync(orphanPart)).toBe(false);
    const interrupted = interruptedAnimatorRelays("tiny", "anim-2");
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]).toMatchObject({ id: id2, device: mac.device.id, owner: "tiny", animId: "anim-2", op: "build" });

    // Late Mac callbacks for the interrupted task return 409 (and unknown IDs still return 404)
    const lateAnswer = await animatorCliJob.answer(mac.device.id, id2, { output: "too late" });
    expect(lateAnswer).toMatchObject({ status: 409 });
    const lateFile = await animatorCliJob.file!(mac.device.id, id2, projPath, "proj.aep");
    expect(lateFile).toMatchObject({ status: 409 });
    expect(animatorCliJob.fail(mac.device.id, id2, "aborted")).toBe(true);
    const unknownAnswer = await animatorCliJob.answer(mac.device.id, 99999, { output: "nope" });
    expect(unknownAnswer).toMatchObject({ status: 404 });

    // 4. Next ask after restart allocates a strictly higher ID (never collides with id2)
    const build3 = runAnimatorBuild("tiny", "anim-3", itemDir, projPath, scriptPath, "// script 3");
    await vi.waitFor(() => expect(animatorCliJob.waits("tiny", mac.device.id)).toBe(true));
    const claimed3 = animatorCliJob.claim(mac.device)!;
    expect(claimed3.id).toBeGreaterThan(id2);
    await animatorCliJob.answer(mac.device.id, claimed3.id, {
      info: { compName: "After Restart", width: 1080, height: 1920, fps: 30, duration: 3, layers: [] },
      output: "ok",
    });
    const res3 = await build3;
    expect(res3.info.compName).toBe("After Restart");

    // 5. Clearing interrupted entries persists across another reload
    expect(clearInterruptedAnimatorRelay("tiny", "anim-2")).toBe(1);
    reloadAnimatorRelayForTest();
    expect(interruptedAnimatorRelays("tiny", "anim-2")).toEqual([]);
  });
});
