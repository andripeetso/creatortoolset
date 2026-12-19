import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readiness } from "../contracts/tools";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "provider-recovery-"));
process.env.APP_SECRET = "test-secret";
const { haveFor } = await import("./setup");
const { createUser } = await import("./users");
const { pairDevice, touchDevice, saveReport } = await import("./lib/devices");
const { saveSettings, recordCheck, noteCallOutcome, currentCheck, providerChecks } = await import("./lib/providers");
const { saveLimits } = await import("./lib/limits");
const { viewFor, checkInstance } = await import("./providers");
const { relayRoutes } = await import("./lib/mac-claude");
const { aiFor, readyFor } = await import("./ai-complete");

function fixture(username: string) {
  const user = { username, role: "team" as const, cloud: true, off: [] };
  createUser(username, "password1", { role: "team" });
  const device = pairDevice(username, "My Mac").device.id;
  touchDevice(device);
  const make = (driver: string) => ({ driver, device, enabled: true, name: driver, id: driver, model: driver + "-model" });
  const notes = make("codex"), editor = make("claude");
  const report = (signedIn: boolean) => saveReport(device, { at: Date.now() + 1, homes: [], drivers: [
    { driver: "claude", installed: true, signedIn }, { driver: "codex", installed: true, signedIn: true },
  ] });
  report(true);
  const pick = (i: typeof notes) => ({ instance: i.id, model: i.model, effort: "high" as const });
  const settings = { instances: [notes, editor], default: pick(notes), jobs: { editor: pick(editor) } };
  return { user, device, notes, editor, settings, report };
}

it("uses Editor's own provider and keeps setup complete through failed requests without hiding live health", async () => {
  const scope = "tiny";
  const { user, notes, editor, settings, report } = fixture(scope);
  await saveSettings(settings, scope);
  for (const i of settings.instances) await noteCallOutcome(scope, i.id, true, undefined, undefined, i);
  const complete = async () => readiness("editor", [...await haveFor(user), "library", "deviceTranscripts"]).ready;
  await noteCallOutcome(scope, notes.id, false, "Timed out", undefined, notes);
  expect(readyFor(aiFor(user, "notes", "check"))).toBe(false);
  expect(readyFor(aiFor(user, "editor", "check"))).toBe(true);
  expect(await complete()).toBe(true);
  const view = await viewFor(user);
  expect(view.fallbacks?.["tiny:codex"]).toEqual(["claude"]);
  expect(view.checks["tiny:codex"]?.answeredAt).toBeGreaterThan(0);
  await noteCallOutcome(scope, notes.id, true, undefined, undefined, notes);
  await noteCallOutcome(scope, editor.id, false, "Timed out", undefined, editor);
  expect(await complete()).toBe(true);
  expect(readyFor(aiFor(user, "editor", "check"))).toBe(false);
  report(false);
  expect(await complete()).toBe(false);
  expect(await haveFor(user)).toContain("ai");
});

it("uses a reset deadline or a fresh reading for this login without inventing a successful answer", async () => {
  const scope = "limits";
  const { notes, device, settings } = fixture(scope);
  await saveSettings(settings, scope);
  const key = scope + ":" + notes.id;
  const check = { ok: true, model: notes.model, ms: 1, at: 100, note: "Plan limit" };
  await recordCheck(key, { ...check, resetAt: 200 });
  expect(currentCheck(scope, notes, 199)?.note).toBe("Plan limit");
  expect(currentCheck(scope, notes, 200)).toBeUndefined();
  await recordCheck(key, { ...check, note: undefined, at: 201 });
  await recordCheck(key, { ...check, at: 202 });
  delete providerChecks()[key];
  const saved = (await import("./lib/providers")).ownSettings(scope)!.instances[0]!;
  const reading = (usedPercent: number, isDefault: boolean) => saveLimits(device, { identities: [{
    driver: "codex", home: "/Users/me/.codex", isDefault, label: "Personal", state: "ok",
    windows: [{ id: "primary", label: "Weekly", kind: "weekly", usedPercent, resetsAt: 500 }],
  }] }, 205);
  reading(2, false);
  expect(currentCheck(scope, saved, 210)?.note).toBe("Plan limit");
  reading(100, true);
  expect(currentCheck(scope, saved, 210)?.note).toBe("Plan limit");
  reading(2, true);
  expect(currentCheck(scope, saved, 210)).toMatchObject({ ok: true, at: 201 });
  expect(currentCheck(scope, saved, 210)?.note).toBeUndefined();
});

it("sends the exact job model and effort to the Mac without replacing the login's default check", async () => {
  const scope = "jobtest";
  const { device, notes, settings } = fixture(scope);
  const s = { ...settings, jobs: { editor: { instance: notes.id, model: "video-model", effort: "low" as const } } };
  await saveSettings(s, scope);
  await noteCallOutcome(scope, notes.id, true, undefined, undefined, notes);
  const relay = relayRoutes(() => device);
  const result = checkInstance(scope, notes, s, "editor");
  const request = await (await relay.request("/wait", { method: "POST" })).json() as { id: string };
  expect(request).toMatchObject({ model: "video-model", effort: "low" });
  await relay.request("/" + request.id + "/done", { method: "POST", body: JSON.stringify({ text: "ready" }), headers: { "Content-Type": "application/json" } });
  expect(await result).toMatchObject({ ok: true, model: "video-model" });
  expect(providerChecks()["jobtest:codex"]?.model).toBe(notes.model);
});
