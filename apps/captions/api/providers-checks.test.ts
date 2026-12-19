import { mkdirSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { beforeAll, describe, expect, it } from "vitest";
import type { ProviderSettings, ProvidersView } from "../contracts/providers";
import type { AuthVars } from "./auth";
import type { SessionUser } from "./users";

// Scratch where CT_SCRATCH_DIR says (an external disk), else the system temp folder.
const scratch = process.env.CT_SCRATCH_DIR ?? os.tmpdir();
mkdirSync(scratch, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(scratch, "provider-checks-"));
process.env.APP_SECRET = "test-secret";

const { providersApp } = await import("./providers");
const { ownSettings, providerChecks, saveSettings, noteCallOutcome } = await import("./lib/providers");
const { createUser, listUsers } = await import("./users");

let who: SessionUser = { username: "ana", role: "team", cloud: true, off: [] };
const app = new Hono<{ Variables: AuthVars }>();
app.use("*", async (c, next) => {
  c.set("user", who);
  await next();
});
app.route("/api/providers", providersApp);

const view = async (): Promise<ProvidersView> => (await (await app.request("/api/providers")).json()) as ProvidersView;
const KEY = "ana:claude_ana";
const savedAt = Date.now() - 60_000;

beforeAll(async () => {
  createUser("ana", "password1", { role: "team" });
  const set: ProviderSettings = {
    instances: [{ id: "claude_ana", driver: "claude", name: "Claude", enabled: true, device: "mac-ana", lastCheck: { ok: true, at: savedAt, ms: 3300 } }],
    default: { instance: "claude_ana", model: "", effort: "xhigh" },
    jobs: {},
  };
  await saveSettings(set, "ana");
});

describe("a saved check outlives this process", () => {
  it("the page shows the AI's saved result when this process has no result in memory (a restart)", async () => {
    delete providerChecks()[KEY];
    expect((await view()).checks[KEY]).toMatchObject({ ok: true, at: savedAt, ms: 3300 });
  });

  it("keeps the model a test actually ran after restart and clears it on an account change", async () => {
    const { recordCheck } = await import("./lib/providers");
    const original = ownSettings("ana")!;
    await recordCheck(KEY, { ok: false, at: Date.now(), ms: 25, model: "previous" });
    delete providerChecks()[KEY];
    expect((await view()).checks[KEY]?.model).toBe("previous");
    await recordCheck(KEY, { ok: true, at: Date.now(), ms: 35, model: "next" });
    await saveSettings({ ...original, instances: original.instances.map((i) => ({ ...i, lastCheck: undefined, home: "/Users/me/.claude-work" })) }, "ana");
    expect((await view()).checks[KEY]).toBeUndefined();
    await saveSettings(original, "ana");
  });

  it("an in-memory result from this process wins over the saved one", async () => {
    providerChecks()[KEY] = { ok: false, at: Date.now(), ms: 0, error: "Timed out" };
    expect((await view()).checks[KEY]).toMatchObject({ ok: false, error: "Timed out" });
    delete providerChecks()[KEY];
  });
});

describe("calls completing close together", () => {
  it("records recovery even if the previous failure is still being saved", async () => {
    const inst = { id: "work", driver: "claude" as const, name: "Work", enabled: true, device: "mac-ana" };
    await saveSettings({ instances: [inst], default: { instance: inst.id, model: "", effort: "high" }, jobs: {} }, "recover");
    await noteCallOutcome("recover", inst.id, true);
    await Promise.all([noteCallOutcome("recover", inst.id, false, "Timed out"), noteCallOutcome("recover", inst.id, true)]);
    expect(providerChecks()["recover:work"]?.ok).toBe(true);
    expect(ownSettings("recover")?.instances[0]?.lastCheck?.ok).toBe(true);
  });

  it.each(["replaced", "removed"])("ignores a late success after the login is %s", async (state) => {
    const scope = "run_" + state;
    const inst = { id: "work", driver: "claude" as const, name: "Work", enabled: true, device: "mac-ana" };
    const settings: ProviderSettings = { instances: [inst], default: { instance: inst.id, model: "first", effort: "high" }, jobs: {} };
    await saveSettings(settings, scope);
    const instances = state === "removed" ? [] : [{ ...inst, home: "/Users/me/.claude-other" }];
    await saveSettings({ ...settings, instances }, scope);
    await noteCallOutcome(scope, inst.id, true, undefined, undefined, { ...inst, model: "first" });
    expect(ownSettings(scope)?.instances).toEqual(instances);
    expect(providerChecks()[`${scope}:${inst.id}`]).toBeUndefined();
  });
});

describe("retrying a red default in the picker", () => {
  it("allows the saved job model to be tested again after the personal key is removed", async () => {
    const { pairDevice, touchDevice } = await import("./lib/devices");
    const { relayRoutes } = await import("./lib/mac-claude");
    const { saveMyKey } = await import("./my-keys");
    const { device } = pairDevice("ana", "Studio");
    touchDevice(device.id);
    const relay = relayRoutes(() => device.id);
    const prior = ownSettings("ana")!;
    const inst = { id: "personal", driver: "codex", name: "Codex", enabled: true, device: device.id };
    const selection = { instance: inst.id, model: "video", effort: "low" as const };
    const test = () => app.request("/api/providers/ana/personal/check?job=editor", { method: "POST" });
    try {
      await saveSettings({ ...prior, instances: [...prior.instances, inst], jobs: { editor: selection }, keyJobs: ["editor"] }, "ana");
      saveMyKey("ana", "ANTHROPIC_API_KEY", "own-test-key");
      expect((await test()).status).toBe(409);
      saveMyKey("ana", "ANTHROPIC_API_KEY", null);
      const result = test();
      const request = await (await relay.request("/wait", { method: "POST" })).json() as { id: string; model: string };
      expect(request.model).toBe("video");
      await relay.request(`/${request.id}/done`, { method: "POST", body: JSON.stringify({ text: "ready" }), headers: { "Content-Type": "application/json" } });
      expect(await (await result).json()).toMatchObject({ ok: true, model: "video" });
    } finally {
      saveMyKey("ana", "ANTHROPIC_API_KEY", null);
      await saveSettings(prior, "ana");
    }
  });

  it("rechecks only the current failure after a newer report and skips another window's stale retry", async () => {
    const { pairDevice, saveReport, touchDevice } = await import("./lib/devices");
    const { relayRoutes } = await import("./lib/mac-claude");
    const { recordCheck } = await import("./lib/providers");
    const { device } = pairDevice("ana", "Studio");
    const relay = relayRoutes(() => device.id);
    const inst = { id: "retry", driver: "codex", name: "Codex", enabled: true, device: device.id };
    const selection = { instance: inst.id, model: "model-one", effort: "high" as const };
    const prior = ownSettings("ana")!;
    await saveSettings({ instances: [...prior.instances, inst], default: selection, jobs: {} }, "ana");
    const failed = Date.now() - 10 * 60_000;
    const retry = async (at: number) => (await app.request(`/api/providers/ana/retry/check?retry=${at}`, { method: "POST" })).json();
    const report = (at: number) => saveReport(device.id, { at, drivers: [{ driver: "codex", installed: true, signedIn: true }], homes: [] });
    try {
      touchDevice(device.id);
      report(failed - 1);
      await recordCheck("ana:retry", { ok: false, ms: 0, model: selection.model, at: failed });
      expect(await retry(failed)).toBeNull();
      report(Date.now());
      expect(await retry(failed - 1000)).toBeNull();
      const result = retry(failed);
      const request = await (await relay.request("/wait", { method: "POST" })).json() as { id: string; model: string };
      expect(request.model).toBe(selection.model);
      await relay.request(`/${request.id}/done`, { method: "POST", body: JSON.stringify({ text: "ready" }), headers: { "Content-Type": "application/json" } });
      expect(await result).toMatchObject({ ok: true, model: selection.model });
      expect(await retry(failed)).toBeNull();
    } finally {
      await saveSettings(prior, "ana");
    }
  });
});

describe("the team's AI", () => {
  // It belongs to no account: the admins are shown it (viewFor), so each of them hears when it starts or stops answering.
  it("tells every admin when its check changes, and nobody when the same result comes again", async () => {
    const { recordCheck } = await import("./lib/providers");
    const { currentSeq } = await import("./lib/sync");
    createUser("tinyadmin", "password1", { role: "admin" });
    createUser("otheradmin", "password1", { role: "admin" });
    await saveSettings({ instances: [{ id: "claude_team", driver: "claude", name: "Claude", enabled: true, device: "mac-team" }], default: { instance: "claude_team", model: "", effort: "xhigh" }, jobs: {} }, "workspace");
    // one notice per admin (the two above and any the server starts with), none for ana
    const admins = listUsers().filter((u) => u.role === "admin").length;
    expect(admins).toBeGreaterThanOrEqual(2);
    const s0 = currentSeq();
    await recordCheck("workspace:claude_team", { ok: true, ms: 900, at: Date.now() });
    expect(currentSeq() - s0).toBe(admins);
    await recordCheck("workspace:claude_team", { ok: true, ms: 800, at: Date.now() });
    expect(currentSeq() - s0).toBe(admins);
    await recordCheck("workspace:claude_team", { ok: false, ms: 0, at: Date.now(), error: "Not signed in" });
    expect(currentSeq() - s0).toBe(admins * 2);
  });
});

describe("a real call's outcome is the AI's check, written only when it changes or is old", () => {

  it("a failure is written at once, with its plain reason, and the same failure again is not", async () => {
    await noteCallOutcome("ana", "claude_ana", false, "Claude took over 20 minutes");
    const first = ownSettings("ana")?.instances[0]?.lastCheck;
    expect(first?.ok).toBe(false);
    expect(providerChecks()[KEY]).toMatchObject({ ok: false, error: "Claude took over 20 minutes" });
    await noteCallOutcome("ana", "claude_ana", false, "Claude took over 20 minutes");
    expect(ownSettings("ana")?.instances[0]?.lastCheck?.at).toBe(first?.at);
  });

  it("a plan's limit is kept as the AI's note at once, and the next answer clears it at once", async () => {
    const line = "Your Claude plan's weekly limit is reached; it resets 5pm.";
    await noteCallOutcome("ana", "claude_ana", true, undefined, line);
    expect(ownSettings("ana")?.instances[0]?.lastCheck).toMatchObject({ ok: true, note: line });
    await noteCallOutcome("ana", "claude_ana", true);
    expect(ownSettings("ana")?.instances[0]?.lastCheck?.note).toBeUndefined();
  });
});

describe("saveReport clears stale sign-in check failures only on signedIn false -> true", () => {
  it("clears a default-home sign-in failure on false -> true, while keeping true -> true expired tokens, non-sign-in errors, and secondary homes intact", async () => {
    const { pairDevice, saveReport } = await import("./lib/devices");
    const { recordCheck } = await import("./lib/providers");
    const { device } = pairDevice("ana", "Ana Mac");
    const devId = device.id;
    await saveSettings(
      {
        instances: [
          { id: "agy_def", driver: "antigravity", name: "Antigravity", enabled: true, device: devId },
          { id: "claude_def", driver: "claude", name: "Claude", enabled: true, device: devId },
          { id: "claude_work", driver: "claude", name: "Claude (work)", enabled: true, device: devId, home: "/Users/ana/.claude-work" },
          { id: "codex_timeout", driver: "codex", name: "Codex", enabled: true, device: devId },
        ],
        default: { instance: "claude_def", model: "", effort: "xhigh" },
        jobs: {},
      },
      "ana",
    );

    // Initial report: antigravity & codex signed out, claude already signed in (e.g. expired token or default signed in while work folder isn't)
    saveReport(devId, {
      at: 100,
      drivers: [
        { driver: "antigravity", installed: true, signedIn: false },
        { driver: "claude", installed: true, signedIn: true },
        { driver: "codex", installed: true, signedIn: false },
      ],
      homes: [],
    });

    await recordCheck("ana:agy_def", { ok: false, ms: 0, at: 150, error: "Antigravity is not signed in on this Mac." });
    await recordCheck("ana:claude_def", { ok: false, ms: 0, at: 150, error: "Not logged in · run /login" });
    await recordCheck("ana:claude_work", { ok: false, ms: 0, at: 150, error: "Not logged in · run /login" });
    await recordCheck("ana:codex_timeout", { ok: false, ms: 0, at: 150, error: "Timed out" });

    // Next report: antigravity & codex flip false -> true; claude stays true -> true
    saveReport(devId, {
      at: 200,
      drivers: [
        { driver: "antigravity", installed: true, signedIn: true },
        { driver: "claude", installed: true, signedIn: true },
        { driver: "codex", installed: true, signedIn: true },
      ],
      homes: [],
    });

    const v = await view();
    // false -> true sign-in failure is cleared from both memory and saved lastCheck
    expect(v.checks["ana:agy_def"]).toBeUndefined();
    expect(ownSettings("ana")?.instances.find((i) => i.id === "agy_def")?.lastCheck).toBeUndefined();
    // true -> true expired-token failure stays intact
    expect(v.checks["ana:claude_def"]).toMatchObject({ ok: false, error: "Not logged in · run /login" });
    // secondary home stays intact even if claude flips false -> true
    saveReport(devId, { at: 250, drivers: [{ driver: "claude", installed: true, signedIn: false }], homes: [] });
    saveReport(devId, { at: 300, drivers: [{ driver: "claude", installed: true, signedIn: true }], homes: [] });
    const v2 = await view();
    expect(v2.checks["ana:claude_def"]).toBeUndefined();
    expect(v2.checks["ana:claude_work"]).toMatchObject({ ok: false, error: "Not logged in · run /login" });
    // non-sign-in failure ("Timed out") is never cleared on false -> true
    expect(v2.checks["ana:codex_timeout"]).toMatchObject({ ok: false, error: "Timed out" });
  });
});
