import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "devices-"));
const { deviceForToken, forViewer, listDevices, pairDevice, reportOf, saveReport, setDeviceWork } = await import("./devices");
const { moveBalance, readBalance, writeBalance } = await import("./balance");
import type { Device, MacReport } from "../../contracts/providers";

// Re-pairing the same Mac (same owner, same name) replaces its row and revokes the old token.
describe("pairDevice", () => {
  it("keeps one app row per owner and name, and the old token stops working", () => {
    const first = pairDevice("tinyacrobatics", "Tiny Mac");
    const second = pairDevice("tinyacrobatics", "Tiny Mac");
    const rows = listDevices((d) => d.owner === "tinyacrobatics");
    expect(rows.map((d) => d.id)).toEqual([second.device.id]);
    expect(deviceForToken(`Bearer ${first.token}`)).toBeNull();
    expect(deviceForToken(`Bearer ${second.token}`)?.id).toBe(second.device.id);
  });

  it("keeps a different name, and another owner's Mac with the same name", () => {
    pairDevice("tinyacrobatics", "Tiny Studio");
    pairDevice("otheruser", "Tiny Mac");
    const mine = listDevices((d) => d.owner === "tinyacrobatics").map((d) => d.name).sort();
    expect(mine).toEqual(["Tiny Mac", "Tiny Studio"]);
    expect(listDevices((d) => d.owner === "otheruser")).toHaveLength(1);
  });

  it("never adopts a library-only worker for a machine id; the worker's own re-pair (no machine id) keeps its id", () => {
    const box = pairDevice("tinybox", "Tiny Box");
    setDeviceWork(box.device.id, { v: 9, steps: [], library: true, libraryOnly: true });
    const app = pairDevice("tinybox", "Tiny Box", "1.0", "hw-tiny-box-1");
    expect(app.device.id).not.toBe(box.device.id);
    expect(deviceForToken(`Bearer ${box.token}`)?.id).toBe(box.device.id);
    const again = pairDevice("tinybox", "Tiny Box");
    expect(again.device.id).toBe(box.device.id);
    expect(again.replaced).toEqual([]);
    expect(deviceForToken(`Bearer ${box.token}`)).toBeNull();
    expect(listDevices((d) => d.owner === "tinybox")).toHaveLength(2);
  });

  it("names a same-name device with another machine id as left only after a quiet day", () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    try {
      const old = pairDevice("tinylost", "Tiny Mac", "1.0", "hw-tiny-old-1");
      expect(pairDevice("tinylost", "Tiny Mac", "1.0", "hw-tiny-new-1").left).toEqual([]);
      vi.setSystemTime(Date.UTC(2026, 0, 3));
      const next = pairDevice("tinylost", "Tiny Mac", "1.0", "hw-tiny-new-2");
      expect(next.left).toContain(old.device.id);
      expect(deviceForToken(`Bearer ${old.token}`)?.id).toBe(old.device.id);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("moveBalance", () => {
  it("moves a re-paired computer's weight, libraries and originals to its new id, and keeps the new id's own", async () => {
    await writeBalance("tinybal", { on: true, weights: { dev_a: 3, dev_n: 1, dev_x: 2 }, libraries: { dev_a: ["lib_1"] }, originals: { dev_a: true } });
    await moveBalance("tinybal", ["dev_a"], "dev_b");
    expect(await readBalance("tinybal")).toEqual({ on: true, weights: { dev_b: 3, dev_n: 1, dev_x: 2 }, libraries: { dev_b: ["lib_1"] }, originals: { dev_b: true } });
    await moveBalance("tinybal", ["dev_x"], "dev_n");
    expect((await readBalance("tinybal")).weights).toEqual({ dev_b: 3, dev_n: 1 });
  });
});

// A report can come from two reporters for one Mac; a report with no disk list keeps the last one.
describe("saveReport disks", () => {
  it("keeps the last disk list when a report comes without one, and takes an empty list when it is sent", () => {
    const { device } = pairDevice("tinyacrobatics", "Tiny Disks");
    const machine = (disks?: unknown[]) => ({ os: "mac", host: "tiny", cpus: 8, ...(disks ? { disks } : {}) }) as unknown as MacReport["machine"];
    const report = (at: number, disks?: unknown[]): MacReport => ({ at, drivers: [], homes: [], machine: machine(disks) });
    saveReport(device.id, report(1, [{ name: "footage", path: "/Volumes/footage", freeGb: 3 }]));
    saveReport(device.id, report(2));
    expect(reportOf(device.id)?.machine?.disks?.map((x) => x.name)).toEqual(["footage"]);
    saveReport(device.id, report(3, []));
    expect(reportOf(device.id)?.machine?.disks).toEqual([]);
  });
  it("keeps the Mac app's Cache folder when the editor worker's report comes without one", () => {
    const { device } = pairDevice("tinyacrobatics", "Tiny Cache");
    const report = (at: number, cacheFolder?: string): MacReport => ({ at, drivers: [], homes: [], machine: { cpus: 8, memGb: 16, ...(cacheFolder ? { cacheFolder } : {}) } });
    saveReport(device.id, report(1, "/Volumes/SSD/Creator Toolset Cache"));
    saveReport(device.id, report(2));
    expect(reportOf(device.id)?.machine?.cacheFolder).toBe("/Volumes/SSD/Creator Toolset Cache");
    saveReport(device.id, report(3, "/Volumes/Other/cache"));
    expect(reportOf(device.id)?.machine?.cacheFolder).toBe("/Volumes/Other/cache");
    // picked or the automatic default: kept with the folder through the editor worker's report
    saveReport(device.id, { at: 3, drivers: [], homes: [], machine: { cpus: 8, memGb: 16, cacheFolder: "/Volumes/Other/cache", cacheFolderPicked: true } });
    saveReport(device.id, report(3));
    expect(reportOf(device.id)?.machine).toMatchObject({ cacheFolder: "/Volumes/Other/cache", cacheFolderPicked: true });
    // its disk unplugged: the Mac app says none, and the server forgets it
    saveReport(device.id, { at: 4, drivers: [], homes: [], machine: { cpus: 8, memGb: 16, cacheFolder: "" } });
    saveReport(device.id, report(5));
    expect(reportOf(device.id)?.machine?.cacheFolder).toBe("");
  });

  it("clears stale disks when disksCleared is true while keeping existing safety when omitted", async () => {
    const { parseMachine } = await import("../../contracts/providers");
    const { noteMachine } = await import("./devices");
    const { currentSeq } = await import("./sync");
    const { device } = pairDevice("tinyacrobatics", "Tiny Explicit Clear");
    const disk = { name: "NAS", path: "/Volumes/NAS", freeGb: 100, network: true as const };

    saveReport(device.id, { at: 1, drivers: [], homes: [], machine: parseMachine({ cpus: 8, memGb: 16, disks: [disk] }) });
    expect(reportOf(device.id)?.machine?.disks).toEqual([disk]);

    // An empty list without disksCleared through parseMachine preserves existing disks (secondary reporter safety)
    saveReport(device.id, { at: 2, drivers: [], homes: [], machine: parseMachine({ cpus: 8, memGb: 16, disks: [] }) });
    expect(reportOf(device.id)?.machine?.disks).toEqual([disk]);

    // disksCleared: false also preserves prior disks
    saveReport(device.id, { at: 3, drivers: [], homes: [], machine: { cpus: 8, memGb: 16, disksCleared: false } });
    expect(reportOf(device.id)?.machine?.disks).toEqual([disk]);

    // disksCleared: true with a non-empty disk list keeps the reported disks
    saveReport(device.id, { at: 4, drivers: [], homes: [], machine: { cpus: 8, memGb: 16, disks: [disk], disksCleared: true } });
    expect(reportOf(device.id)?.machine?.disks).toEqual([disk]);
    expect(reportOf(device.id)?.machine?.disksCleared).toBeUndefined();

    // Explicit disksCleared: true through parseMachine clears stale disks and notifies share change
    const seqBefore = currentSeq();
    const parsedClear = parseMachine({ cpus: 8, memGb: 16, disks: [], disksCleared: true });
    expect(parsedClear?.disksCleared).toBe(true);
    saveReport(device.id, { at: 5, drivers: [], homes: [], machine: parsedClear });
    expect(reportOf(device.id)?.machine?.disks).toEqual([]);
    expect(reportOf(device.id)?.machine?.disksCleared).toBeUndefined();
    expect(currentSeq()).toBeGreaterThan(seqBefore);

    // noteMachine also respects disksCleared: true when clearing stale disks
    saveReport(device.id, { at: 6, drivers: [], homes: [], machine: { cpus: 8, memGb: 16, disks: [disk] } });
    noteMachine(device.id, { cpus: 8, memGb: 16 });
    expect(reportOf(device.id)?.machine?.disks).toEqual([disk]);
    noteMachine(device.id, { cpus: 8, memGb: 16, disksCleared: true });
    expect(reportOf(device.id)?.machine?.disks).toEqual([]);
    expect(reportOf(device.id)?.machine?.disksCleared).toBeUndefined();
  });
});

// Disks are the owner's: another account that sees the Mac (an admin, for a workspace or another admin's Mac) gets none.
describe("forViewer", () => {
  it("shows a Mac's disks only to its owner", () => {
    const d = { id: "x", owner: "tinyacrobatics", report: { at: 1, drivers: [], homes: [], machine: { os: "mac", host: "h", cpus: 1, disks: [{ name: "footage", path: "/Volumes/footage", freeGb: 3 }] } } } as unknown as Device;
    expect(forViewer("tinyacrobatics", d).report?.machine?.disks).toHaveLength(1);
    expect(forViewer("someadmin", d).report?.machine?.disks).toBeUndefined();
    expect(forViewer("someadmin", d).report?.machine?.host).toBe("h");
    const c = { ...d, report: { ...d.report!, machine: { ...d.report!.machine!, disks: undefined, cacheFolder: "/Volumes/SSD/cache" } } } as Device;
    expect(forViewer("tinyacrobatics", c).report?.machine?.cacheFolder).toBe("/Volumes/SSD/cache");
    expect(forViewer("someadmin", c).report?.machine?.cacheFolder).toBeUndefined();
    const p = { ...c, report: { ...c.report!, machine: { ...c.report!.machine!, cacheFolderPicked: true } } } as Device;
    expect(forViewer("someadmin", p).report?.machine?.cacheFolderPicked).toBeUndefined();
  });
  it("keeps the team's AI worker's disks for the admins who are sent it", () => {
    const w = { id: "w", owner: "workspace", report: { at: 1, drivers: [], homes: [], machine: { os: "mac", host: "h", cpus: 1, disks: [{ name: "footage", path: "/Volumes/footage", freeGb: 3 }] } } } as unknown as Device;
    expect(forViewer("someadmin", w).report?.machine?.disks).toHaveLength(1);
  });
});

// Its owner hears "devices" when a Mac comes online and when its CLIs change, not on every call or report.
describe("device notices", () => {
  it("announces the online flip once and a report only when its drivers change", async () => {
    const { currentSeq } = await import("./sync");
    const { touchDevice } = await import("./devices");
    const { device } = pairDevice("tinyacrobatics", "Tiny Notices");
    const report = (signedIn: boolean): MacReport => ({ at: Date.now(), drivers: [{ driver: "claude", installed: true, signedIn }], homes: [] });
    const s0 = currentSeq();
    touchDevice(device.id);
    touchDevice(device.id);
    expect(currentSeq() - s0).toBe(1);
    saveReport(device.id, report(false));
    saveReport(device.id, { ...report(false), at: Date.now() + 1 });
    expect(currentSeq() - s0).toBe(2);
    saveReport(device.id, report(true));
    expect(currentSeq() - s0).toBe(3);
  });

  // The team's own computer has no account as its owner ("workspace"): the admins are the ones shown it.
  it("tells every admin, and no one else, when the team's own computer comes online or its tools change", async () => {
    const { currentSeq, syncApp } = await import("./sync");
    const { touchDevice } = await import("./devices");
    const { createUser } = await import("../users");
    createUser("tinyadmin", "tiny-password", { role: "admin" });
    createUser("otheradmin", "tiny-password", { role: "admin" });
    createUser("tinymember", "tiny-password");
    const { device } = pairDevice("workspace", "Tiny Team Mac");
    const s0 = currentSeq();
    touchDevice(device.id);
    expect(currentSeq() - s0).toBe(2); // one notice per admin
    saveReport(device.id, { at: Date.now(), drivers: [{ driver: "claude", installed: true, signedIn: true }], homes: [] });
    expect(currentSeq() - s0).toBe(4);
    // who heard: the newest "devices" change each account's stream says hello with
    const heard = async (username: string) => {
      const app = new Hono<{ Variables: { user: { username: string } } }>();
      app.use("*", async (c, next) => (c.set("user", { username }), next()));
      app.route("/", syncApp as never);
      const ac = new AbortController();
      const res = await app.request("/events", { signal: ac.signal });
      const first = new TextDecoder().decode((await res.body!.getReader().read()).value);
      ac.abort();
      return (JSON.parse(/data: (.*)/.exec(first)![1]) as { topics: Record<string, number> }).topics.devices ?? 0;
    };
    expect(await heard("tinyadmin")).toBeGreaterThan(s0);
    expect(await heard("otheradmin")).toBeGreaterThan(s0);
    expect(await heard("tinymember")).toBe(0);
  });

  // An admin's computer is in every admin's list (api/devices.ts), so each of them hears its changes; a member's is its own.
  it("tells every admin about an admin's computer, and only the member about a member's", async () => {
    const { currentSeq } = await import("./sync");
    const { renameDevice, revokeDevice, touchDevice } = await import("./devices");
    const s0 = currentSeq();
    const { device } = pairDevice("tinyadmin", "Tiny Admin Mac");
    expect(currentSeq() - s0).toBe(2); // tinyadmin and otheradmin
    touchDevice(device.id);
    renameDevice(device.id, "Tiny Studio Mac");
    saveReport(device.id, { at: Date.now(), drivers: [], homes: [] }, "0.12.0");
    expect(currentSeq() - s0).toBe(8);
    await revokeDevice(device.id);
    expect(currentSeq() - s0).toBe(10);
    const s1 = currentSeq();
    const mine = pairDevice("tinymember", "Tiny Member Mac").device;
    touchDevice(mine.id);
    expect(currentSeq() - s1).toBe(2); // the member alone, twice
  });
});
