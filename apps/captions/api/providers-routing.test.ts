import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), "providers-routing-"));
const { aiFor } = await import("./ai-complete");
const { pairDevice } = await import("./lib/devices");
const { limitFallbacks, providerSettings, routeFor, saveSettings } = await import("./lib/providers");
const { saveMyKey } = await import("./my-keys");
const { createUser } = await import("./users");

// Who answers which job: an unnamed call never reaches a provider, a member never reaches the owner's logins, and an
// admin reaches only the workspace's providers on its own Macs.
const instance = (id: string, device: string) => ({ id, driver: "claude" as const, name: id, enabled: true, device });
const settings = (instances: ReturnType<typeof instance>[]) => ({
  instances,
  default: { instance: instances[0]!.id, model: "claude-opus-5-5", effort: "xhigh" as const },
  jobs: {},
});

let alexMac: string;
let samMac: string;
let jordanMac: string;

beforeAll(() => {
  createUser("alex", "password1", { role: "admin" });
  createUser("sam", "password1", { role: "admin" });
  createUser("jordan", "password1", { role: "team" });
  createUser("casey", "password1", { role: "team" });
  alexMac = pairDevice("alex", "Alex's Mac").device.id;
  samMac = pairDevice("sam", "Sam's Mac").device.id;
  jordanMac = pairDevice("jordan", "Jordan's Mac").device.id;
});

describe("an unnamed AI call is refused", () => {
  it("routeFor with no name is null, even when the workspace has a runnable Mac", async () => {
    await saveSettings(settings([instance("claude_alex", alexMac)]));
    expect(routeFor(undefined, true, "notes")).toBeNull();
    expect(routeFor("", true, "notes")).toBeNull();
  });

  it("aiFor with no name, or a visitor, runs nowhere", () => {
    expect(aiFor(undefined, "notes", "Video Notes")).toMatchObject({ only: [], off: "This AI call names no account" });
    expect(aiFor({ username: "alex", role: "visitor" }, "notes", "Video Notes")).toMatchObject({ only: [] });
  });
});

describe("a member", () => {
  it("never gets the workspace's providers, and runs on its own key or is refused", async () => {
    await saveSettings(settings([instance("claude_alex", alexMac)]));
    expect(routeFor("jordan", false, "captions")).toBeNull();
    expect(aiFor({ username: "jordan", role: "team" }, "captions", "Caption Studio").off).toMatch(/No AI for your account/);

    saveMyKey("jordan", "ANTHROPIC_API_KEY", "sk-ant-test-1234");
    expect(aiFor({ username: "jordan", role: "team" }, "captions", "Caption Studio")).toMatchObject({
      only: ["anthropic"],
      apiKey: "sk-ant-test-1234",
    });
  });

  it("a Workshop turn can run on a saved Anthropic API key for people with no Mac of their own", () => {
    expect(aiFor({ username: "jordan", role: "team" }, "workshop", "Content Workshop")).toMatchObject({
      only: ["anthropic"],
      apiKey: "sk-ant-test-1234",
    });
  });

  it("gets its own provider on its own Mac, not the workspace's", async () => {
    await saveSettings(
      { instances: [instance("claude_jordan", jordanMac)], default: { instance: "claude_jordan", model: "claude-opus-5-5", effort: "low" }, jobs: {} },
      "jordan",
    );
    expect(routeFor("jordan", false, "captions")).toMatchObject({ scope: "jordan", device: jordanMac });
    expect(routeFor("casey", false, "captions")).toBeNull();
  });
});

describe("an admin", () => {
  it("uses the workspace's providers on the workspace's own Mac", async () => {
    const workerMac = pairDevice("workspace", "AI worker").device.id;
    await saveSettings(settings([instance("claude_worker", workerMac)]));
    expect(routeFor("alex", true, "workshop")).toMatchObject({ scope: "workspace", device: workerMac });
    expect(routeFor("casey", false, "workshop")).toBeNull();
  });

  it("uses the workspace's providers on its own Mac", async () => {
    await saveSettings(settings([instance("claude_alex", alexMac)]));
    expect(routeFor("alex", true, "workshop")).toMatchObject({ scope: "workspace", device: alexMac });
  });

  it("never uses another admin's workspace provider", async () => {
    await saveSettings(settings([instance("claude_sam", samMac)]));
    expect(routeFor("alex", true, "workshop")).toBeNull();
    expect(aiFor({ username: "alex", role: "admin" }, "workshop", "Workshop").off).toMatch(/No AI for your account/);
    expect(routeFor("sam", true, "workshop")).toMatchObject({ scope: "workspace", device: samMac });
  });

  it("a usage limit falls back only to the same owner's Macs", async () => {
    await saveSettings(settings([instance("claude_alex", alexMac), instance("claude_alex_2", alexMac), instance("claude_sam", samMac)]));
    const after = providerSettings().instances.find((i) => i.id === "claude_alex")!;
    const fallbacks = limitFallbacks("workspace", after, "claude-opus-5-5").map((f) => f.instance.id);
    expect(fallbacks).toEqual(["claude_alex_2"]);
  });
});

describe("Media Library descriptions", () => {
  it("with no pick of its own takes the Content Analyzer's, then its own once picked", async () => {
    const two = [instance("claude_a", jordanMac), instance("claude_b", jordanMac)];
    const sel = (id: string) => ({ instance: id, model: "claude-haiku-5-5", effort: "low" as const });
    await saveSettings({ instances: two, default: sel("claude_a"), jobs: { analyzer: sel("claude_b") } }, "jordan");
    expect(routeFor("jordan", false, "library")?.instance.id).toBe("claude_b");
    await saveSettings({ instances: two, default: sel("claude_b"), jobs: { analyzer: sel("claude_b"), library: sel("claude_a") } }, "jordan");
    expect(routeFor("jordan", false, "library")?.instance.id).toBe("claude_a");
  });
});

describe("chat-picked model scope", () => {
  it("routeFor honors an explicit workspace instance even when the user also has personal settings, and aiScope overrides every job", async () => {
    const { aiScope } = await import("./ai-complete");
    const ag = { id: "ag_alex", driver: "antigravity" as const, name: "Antigravity", enabled: true, device: alexMac };
    await saveSettings({
      instances: [instance("claude_alex", alexMac), ag],
      default: { instance: "claude_alex", model: "claude-opus-5-5", effort: "high" },
      jobs: { editor: { instance: "claude_alex", model: "claude-sonnet-5-5", effort: "medium" } },
    });
    await saveSettings(
      { instances: [instance("claude_own", alexMac)], default: { instance: "claude_own", model: "claude-opus-5-5", effort: "low" }, jobs: {} },
      "alex",
    );
    const picked = { instance: "ag_alex", model: "gemini-4-neon", effort: "high" as const };
    // Direct explicit pick resolves the workspace Antigravity instance instead of being shadowed by ownSettings
    expect(routeFor("alex", true, "editor", picked)).toMatchObject({ scope: "workspace", instance: { id: "ag_alex", driver: "antigravity" }, selection: { model: "gemini-4-neon" } });
    // Inside aiScope, every job runs on the chat-picked model; outside, normal settings apply
    expect(aiFor({ username: "alex", role: "admin" }, "editor", "AI Editor").mac?.provider?.instance).toBe("claude_own");
    aiScope.run(picked, () => {
      for (const job of ["editor", "workshop", "notes", "analyzer"] as const) {
        const opts = aiFor({ username: "alex", role: "admin" }, job, "Chat task");
        expect(opts.mac?.provider?.instance).toBe("ag_alex");
        expect(opts.mac?.provider?.model).toBe("gemini-4-neon");
      }
    });
    expect(aiFor({ username: "alex", role: "admin" }, "editor", "AI Editor").mac?.provider?.instance).toBe("claude_own");
  });

  it("serveAi routes both text and preferKey vision calls through edit.ai instead of Settings default or an Anthropic API key", async () => {
    const { Hono } = await import("hono");
    const { aiScope } = await import("./ai-complete");
    const { relayRoutes } = await import("./lib/mac-claude");
    const { homeOf } = await import("./library/access");
    const { createEdit } = await import("./editor/store");
    const { serveAi } = await import("./work/serve");

    saveMyKey("alex", "ANTHROPIC_API_KEY", "sk-ant-should-not-be-used");
    const picked = { instance: "ag_alex", model: "gemini-4-neon", effort: "high" as const };
    const edit = await aiScope.run(picked, () => createEdit("alex", { title: "Picked-model edit" }, true, undefined, homeOf("alex")));
    expect(edit?.ai).toEqual(picked);

    const relay = new Hono();
    relay.route("/relay", relayRoutes(() => alexMac));
    const answerNext = async () => {
      const waitRes = await relay.request("/relay/wait", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const req = (await waitRes.json()) as { id: string; instance?: string; driver?: string; model?: string };
      await relay.request(`/relay/${req.id}/done`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "ok" }) });
      return req;
    };

    const job = { version_id: `${edit!.id}:`, actor: "alex" } as Parameters<typeof serveAi>[0];

    const [textRes, textProv] = await Promise.all([serveAi(job, { system: "s", user: "u", job: "editor" }), answerNext()]);
    expect(textRes).toMatchObject({ text: "ok", mac: true });
    expect(textProv).toMatchObject({ instance: "ag_alex", driver: "antigravity", model: "gemini-4-neon" });

    const [visionRes, visionProv] = await Promise.all([
      serveAi(job, { system: "s", user: "u", job: "analyzer", images: [{ jpegBase64: "AA==" }], preferKey: true }),
      answerNext(),
    ]);
    expect(visionRes).toMatchObject({ text: "ok", provider: "ag_alex", mac: true });
    expect(visionProv).toMatchObject({ instance: "ag_alex", driver: "antigravity", model: "gemini-4-neon" });
  }, 20_000);
});
