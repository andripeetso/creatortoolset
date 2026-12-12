import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DRIVER_MODELS, type ProviderInstance } from "../../contracts/providers";

process.env.DATA_DIR = mkdtempSync(path.join(os.tmpdir(), "codex-models-data-"));
const { pairDevice, reportOf, saveReport } = await import("./devices");
const { claudeLoginModels, clearClaudeModelsCache, clearOpencodeModelsCache, opencodeLoginModels, parseAcpCatalogFromSession, parseClaudeInitModelInfo, parseClaudeInitModels } = await import("./local-ai");
const { codexLoginModelInfo, codexLoginModels, liveModelInfoFor, liveModelsFor, modelsFor, parseSettings, reportModelInfoFor, reportModelsFor } = await import("./providers");

const codex: ProviderInstance = { id: "codex", driver: "codex", name: "Codex", enabled: true };
let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "codex-home-"));
  process.env.CT_LOCAL = "1";
  process.env.CODEX_HOME = home;
});
afterEach(() => {
  delete process.env.CT_LOCAL;
  delete process.env.CODEX_HOME;
  clearClaudeModelsCache();
  clearOpencodeModelsCache();
  rmSync(home, { recursive: true, force: true });
});

describe("Codex's model list follows the login on this Mac", () => {
  it("uses a just-requested account catalog ahead of the old cache on the same Mac", async () => {
    writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "cached", visibility: "list" }] }));
    const { device } = pairDevice("alex", "Studio");
    saveReport(device.id, {
      at: Date.now(), drivers: [{ driver: "codex", installed: true, modelsCached: false, models: ["live"] }], homes: [],
      machine: { cpus: 8, memGb: 16, host: os.hostname() },
    });
    const inst = { ...codex, device: device.id };
    expect(await liveModelInfoFor(inst)).toEqual([{ id: "live" }]);
    expect(reportModelsFor({ ...inst, home })).toEqual([]);
    expect(await liveModelInfoFor({ ...inst, home })).toEqual([{ id: "cached" }]);
    saveReport(device.id, {
      at: Date.now(), drivers: [{ driver: "codex", installed: true, modelsCached: false, models: ["live"] }],
      homes: [{ driver: "codex", home, modelsCached: false, models: ["work"] }],
      machine: { cpus: 8, memGb: 16, host: os.hostname() },
    });
    expect(await liveModelInfoFor({ ...inst, home })).toEqual([{ id: "work" }]);
    expect(reportModelsFor(inst)).toEqual(["live"]);
    for (const fallback of [{}, { modelsCached: true, models: ["older"] }]) {
      saveReport(device.id, {
        at: Date.now(), drivers: [{ driver: "codex", installed: true, ...fallback }],
        homes: [{ driver: "codex", home, ...fallback }],
        machine: { cpus: 8, memGb: 16, host: os.hostname() },
      });
      expect(modelsFor(inst)).toEqual(["live"]);
      expect(await liveModelsFor({ ...inst, home })).toEqual(["work"]);
    }
    saveReport(device.id, {
      at: Date.now(), drivers: [{ driver: "codex", installed: true, signedIn: false }],
      homes: [{ driver: "codex", home, modelsCached: false, models: ["new"] }],
    });
    expect(await liveModelsFor({ ...inst, home })).toEqual(["new"]);
  });

  it("offers the listed slugs by priority, skipping hidden ones, and never the fallback", () => {
    writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [
      { slug: "gpt-hidden", visibility: "hide", priority: 1 },
      { slug: "gpt-new", visibility: "list", priority: 2 },
      { slug: "gpt-older", visibility: "list", priority: 3 },
    ] }));
    expect(codexLoginModels()).toEqual(["gpt-new", "gpt-older"]);
    expect(modelsFor(codex)).toEqual(["gpt-new", "gpt-older"]);
  });

  it("falls back to the driver's list when the cache is missing, and off the Mac's server it never reads the cache", () => {
    expect(modelsFor(codex)).toEqual(DRIVER_MODELS.codex);
    writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-new", visibility: "list", priority: 1 }] }));
    delete process.env.CT_LOCAL;
    expect(modelsFor(codex)).toEqual(DRIVER_MODELS.codex);
  });
});

describe("Claude live model list", () => {
  it("resolves active aliases from initialize control_response, with fallback when no aliases exist", () => {
    expect(
      parseClaudeInitModels([
        { value: "default", resolvedModel: "claude-opus-5-5" },
        { value: "opus", resolvedModel: "claude-opus-5-5" },
        { value: "fable", resolvedModel: "claude-fable-5-2" },
        { value: "sonnet", resolvedModel: "claude-sonnet-5-5" },
        { value: "haiku", resolvedModel: "claude-haiku-5-5" },
        { value: "claude-old-1", resolvedModel: "claude-old-1" },
      ]),
    ).toEqual(["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5", "claude-haiku-5-5"]);

    expect(parseClaudeInitModels([{ value: "default" }, { value: "gateway-model-a" }, { value: "gateway-model-b" }])).toEqual(["gateway-model-a", "gateway-model-b"]);
  });

  it("probes a Claude CLI initialize handshake, isolates env, reads home settings.json env, and backs off on failure", async () => {
    const workHome = path.join(home, ".claude-work");
    mkdirSync(workHome, { recursive: true });
    writeFileSync(path.join(workHome, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gw.example", ANTHROPIC_API_KEY: "should-strip" } }));

    const fake = path.join(home, "claude");
    writeFileSync(
      fake,
      `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request" && m.request?.subtype === "initialize") {
    const leaked = process.env.ANTHROPIC_API_KEY ? [{ value: "default", resolvedModel: "leaked-key" }] : null;
    const custom = leaked ?? (process.env.CLAUDE_CONFIG_DIR
      ? [{ value: "default", resolvedModel: process.env.ANTHROPIC_BASE_URL === "https://gw.example" ? "gateway-sonnet" : "missing-gw" }]
      : [{ value: "default", resolvedModel: "claude-opus-5-5" }, { value: "fable", resolvedModel: "claude-fable-5-2" }]);
    process.stdout.write(JSON.stringify({ type: "control_response", response: { request_id: m.request_id, response: { models: custom } } }) + "\\n");
  }
});
`,
    );
    chmodSync(fake, 0o755);
    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "parent-secret";
    try {
      expect(await claudeLoginModels(undefined, { bin: fake })).toEqual(["claude-opus-5-5", "claude-fable-5-2"]);
      expect(await claudeLoginModels(workHome, { bin: fake })).toEqual(["gateway-sonnet"]);
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }

    const calls = path.join(home, "claude-fail-calls.txt");
    const bad = path.join(home, "bad-claude");
    writeFileSync(bad, `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(calls)}, "1\\n"); process.exit(1);\n`);
    chmodSync(bad, 0o755);
    clearClaudeModelsCache();
    expect(await claudeLoginModels(undefined, { bin: bad })).toEqual([]);
    expect(await claudeLoginModels(undefined, { bin: bad })).toEqual([]);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
  });
});

describe("Mac report live models, remote isolation, saveReport preservation, and /report sanitization", () => {
  it("uses reported per-home models first, never probes this Mac for a remote Mac, and drops stale home models on sign-out", async () => {
    writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "local-only-codex", visibility: "list", priority: 1 }] }));
    const { device } = pairDevice("alex", "Studio");
    saveReport(device.id, {
      at: Date.now(),
      drivers: [
        { driver: "antigravity", installed: true, signedIn: true, models: ["gemini-4-neon", "gemini-4-carbon"] },
        { driver: "claude", installed: true, signedIn: true, models: ["claude-opus-5-5", "claude-fable-5-2"] },
        { driver: "codex", installed: true, signedIn: true },
      ],
      homes: [
        { driver: "claude", home: "/Users/alex/.claude", models: ["claude-opus-5-5", "claude-fable-5-2"] },
        { driver: "claude", home: "/Users/alex/.claude-work", models: ["claude-sonnet-5-5"] },
      ],
      machine: { cpus: 8, memGb: 16, host: "other-mac.local" },
    });

    const agyInst: ProviderInstance = { id: "agy", driver: "antigravity", name: "Antigravity", enabled: true, device: device.id };
    const workClaude: ProviderInstance = { id: "cw", driver: "claude", name: "Work", enabled: true, device: device.id, home: "/Users/alex/.claude-work" };
    const remoteCodex: ProviderInstance = { id: "rc", driver: "codex", name: "Remote Codex", enabled: true, device: device.id };
    expect(reportModelsFor(agyInst)).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(await liveModelsFor(agyInst)).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(reportModelsFor(workClaude)).toEqual(["claude-sonnet-5-5"]);
    // Even with CT_LOCAL=1, a remote Mac with no reported Codex models must never fall through to this Mac's Codex cache
    expect(modelsFor(remoteCodex)).toEqual(DRIVER_MODELS.codex);
    expect(await liveModelsFor(remoteCodex)).toEqual(DRIVER_MODELS.codex);

    // a light report omitting models preserves prior lists while installed & signed in, and drops them when signed out
    saveReport(device.id, {
      at: Date.now() + 1000,
      drivers: [
        { driver: "antigravity", installed: true, signedIn: true },
        { driver: "claude", installed: true, signedIn: false },
      ],
      homes: [{ driver: "claude", home: "/Users/alex/.claude-work" }],
      machine: { cpus: 8, memGb: 16, host: "other-mac.local" },
    });
    expect(reportOf(device.id)?.drivers.find((d) => d.driver === "antigravity")?.models).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(reportOf(device.id)?.drivers.find((d) => d.driver === "claude")?.models).toBeUndefined();
    expect(reportOf(device.id)?.homes.find((h) => h.home === "/Users/alex/.claude-work")?.models).toBeUndefined();
    expect(reportModelsFor(workClaude)).toEqual([]);
  });

  it("sanitizes reported model lists in POST /report (rejects bad names, dedupes, caps at 200)", async () => {
    const { relayRoutes } = await import("./mac-claude");
    const { device } = pairDevice("alex", "Mini");
    const relay = relayRoutes(() => device.id);
    const many = Array.from({ length: 210 }, (_, i) => `model-${i}`);
    const res = await relay.request("/report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        drivers: [{ driver: "antigravity", installed: true, signedIn: true, models: ["  gemini-4-neon ", "bad model!", "", 42, "gemini-4-neon", ...many] }],
        homes: [{ driver: "claude", home: "/Users/alex/.claude", models: ["claude-opus-5-5", "bad\nname", "claude-opus-5-5"] }],
        machine: { host: "mini.local" },
      }),
    });
    expect(res.status).toBe(200);
    const agyModelsReported = reportOf(device.id)?.drivers.find((d) => d.driver === "antigravity")?.models ?? [];
    expect(agyModelsReported).toHaveLength(200);
    expect(agyModelsReported[0]).toBe("gemini-4-neon");
    expect(agyModelsReported).not.toContain("bad model!");
    expect(reportOf(device.id)?.homes.find((h) => h.home === "/Users/alex/.claude")?.models).toEqual(["claude-opus-5-5"]);
  });
});

describe("Antigravity's model list on a Server", () => {
  it("reads the server's own Antigravity models, not only on This Mac", () => {
    const app = mkdtempSync(path.join(os.tmpdir(), "agy-app-"));
    const root = path.join(app, "antigravity");
    const tokenDir = path.join(root, "profile", "antigravity-acp");
    mkdirSync(tokenDir, { recursive: true });
    writeFileSync(path.join(tokenDir, "acp_token.json"), "{}");
    const tokenMtime = statSync(path.join(tokenDir, "acp_token.json")).mtimeMs;
    writeFileSync(path.join(root, "models.json"), JSON.stringify({ version: "x", tokenMtime, at: Date.now(), models: ["gemini-a", "gemini-b"] }));
    process.env.CT_APP_FOLDER = app;
    delete process.env.CT_LOCAL;
    try {
      const agy: ProviderInstance = { id: "agy", driver: "antigravity", name: "Antigravity", enabled: true };
      expect(modelsFor(agy)).toEqual(["gemini-a", "gemini-b"]);
      // Non-admin scopes or custom binaryPath on a Server must never probe the server's own Antigravity install
      expect(modelsFor(agy, { allowServerLocal: false })).toEqual([]);
      expect(modelsFor({ ...agy, binaryPath: "/tmp/custom-agy" })).toEqual([]);
    } finally {
      delete process.env.CT_APP_FOLDER;
      rmSync(app, { recursive: true, force: true });
    }
  });
});

describe("OpenCode live model list and customModels", () => {

  it("probes `opencode models` on This Mac, caches results, backs off on failure, and merges customModels", async () => {
    const fake = path.join(home, "opencode");
    writeFileSync(
      fake,
      `#!/usr/bin/env node
if (process.argv[2] === "models") {
  process.stdout.write("google-ai-plan/gemini-4-neon\\nopencode-go/deepseek-v4-pro\\n");
  process.exit(0);
}
process.exit(1);
`,
    );
    chmodSync(fake, 0o755);

    const oc: ProviderInstance = {
      id: "opencode",
      driver: "opencode",
      name: "OpenCode",
      enabled: true,
      binaryPath: fake,
      customModels: ["ollama/qwen3:32b", "google-ai-plan/gemini-4-neon"],
    };
    expect(await opencodeLoginModels({ bin: fake })).toEqual(["google-ai-plan/gemini-4-neon", "opencode-go/deepseek-v4-pro"]);
    expect(await liveModelsFor(oc)).toEqual(["google-ai-plan/gemini-4-neon", "opencode-go/deepseek-v4-pro", "ollama/qwen3:32b"]);
    expect(modelsFor(oc)).toEqual(["google-ai-plan/gemini-4-neon", "opencode-go/deepseek-v4-pro", "ollama/qwen3:32b"]);

    const calls = path.join(home, "opencode-fail-calls.txt");
    const bad = path.join(home, "bad-opencode");
    writeFileSync(bad, `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(calls)}, (process.argv[2] || "") + "\\n"); process.exit(1);\n`);
    chmodSync(bad, 0o755);
    expect(await opencodeLoginModels({ bin: bad })).toEqual([]);
    // Second call hits the 60 s failure backoff without spawning again
    expect(await opencodeLoginModels({ bin: bad })).toEqual([]);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["acp", "models"]);
  });

  it("preserves an explicit tool default on a secondary account while leaving legacy picks unset", () => {
    const parsed = parseSettings({
      instances: [
        { id: "personal", driver: "codex", name: "Personal", enabled: true },
        { id: "work", driver: "codex", name: "Work", enabled: true, model: "" },
      ],
      default: { instance: "personal", model: "personal-model", effort: "high" },
      jobs: {},
    });
    expect(parsed.instances.map((i) => i.model)).toEqual([undefined, ""]);
  });

  it("validates, trims, and dedupes customModels in parseSettings", () => {
    const parsed = parseSettings({
      instances: [
        {
          id: "opencode",
          driver: "opencode",
          name: "OpenCode",
          enabled: true,
          customModels: [" google-ai-plan/gemini-4-neon ", "ollama/qwen3:32b", "google-ai-plan/gemini-4-neon"],
        },
      ],
      default: { instance: "opencode", model: "google-ai-plan/gemini-4-neon", effort: "high" },
      jobs: {},
    });
    expect(parsed.instances[0]?.customModels).toEqual(["google-ai-plan/gemini-4-neon", "ollama/qwen3:32b"]);

    expect(() =>
      parseSettings({
        instances: [{ id: "opencode", driver: "opencode", name: "OpenCode", enabled: true, customModels: ["bad model!"] }],
        default: { instance: "opencode", model: "", effort: "high" },
        jobs: {},
      }),
    ).toThrow(/not valid/i);
  });

  it("parses rich ACP session catalogs, Claude effort capabilities, Codex metadata, and instance curation fields", () => {
    const acp = parseAcpCatalogFromSession({
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "google-ai-plan/gemini-4-neon",
          options: [
            { value: "google-ai-plan/gemini-4-neon", name: "Google AI Ultra plan / Gemini 4 Neon" },
            { value: "opencode-go/gpt-6-luna", name: "OpenCode Go / GPT-6 Luna" },
          ],
        },
        {
          id: "effort",
          category: "thought_level",
          currentValue: "default",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Xhigh" },
            { value: "default", name: "Default" },
          ],
        },
        {
          id: "mode",
          category: "mode",
          currentValue: "build",
          options: [
            { value: "build", name: "Build" },
            { value: "plan", name: "Plan" },
          ],
        },
      ],
    });
    expect(acp).toEqual([
      {
        id: "google-ai-plan/gemini-4-neon",
        name: "Gemini 4 Neon",
        subProvider: "Google AI Ultra plan",
        efforts: ["low", "medium", "high", "xhigh"],
        modes: [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }],
      },
      {
        id: "opencode-go/gpt-6-luna",
        name: "GPT-6 Luna",
        subProvider: "OpenCode Go",
        efforts: ["low", "medium", "high", "xhigh"],
        modes: [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }],
      },
    ]);

    expect(
      parseClaudeInitModelInfo([
        { value: "opus", resolvedModel: "claude-opus-5-5", supportedEffortLevels: ["low", "medium", "high", "max"] },
        { value: "haiku", resolvedModel: "claude-haiku-5-5", supportsEffort: false },
      ]),
    ).toEqual([
      { id: "claude-opus-5-5", efforts: ["low", "medium", "high", "max"] },
      { id: "claude-haiku-5-5", efforts: [] },
    ]);

    writeFileSync(
      path.join(home, "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-6-luna", visibility: "list", priority: 1, display_name: "GPT-6-Luna", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
        ],
      }),
    );
    expect(codexLoginModelInfo()).toEqual([{ id: "gpt-6-luna", name: "GPT-6-Luna", efforts: ["low", "high"] }]);

    const curated = parseSettings({
      instances: [
        {
          id: "opencode",
          driver: "opencode",
          name: "OpenCode",
          enabled: true,
          mode: "plan",
          hiddenModels: ["opencode/big-pickle"],
          favoriteModels: ["google-ai-plan/gemini-4-neon"],
          modelOrder: ["google-ai-plan/gemini-4-neon", "opencode-go/gpt-6-luna"],
        },
      ],
      default: { instance: "opencode", model: "google-ai-plan/gemini-4-neon", effort: "high", mode: "plan" },
      jobs: {},
    });
    expect(curated.instances[0]).toMatchObject({
      mode: "plan",
      hiddenModels: ["opencode/big-pickle"],
      favoriteModels: ["google-ai-plan/gemini-4-neon"],
      modelOrder: ["google-ai-plan/gemini-4-neon", "opencode-go/gpt-6-luna"],
    });
    expect(curated.default.mode).toBe("plan");

    // MacReport modelInfo is preserved across light reports
    const { device } = pairDevice("alex", "RichMac");
    saveReport(device.id, {
      at: Date.now(),
      drivers: [{ driver: "opencode", installed: true, models: ["google-ai-plan/gemini-4-neon"], modelInfo: acp }],
      homes: [],
    });
    expect(reportModelInfoFor({ id: "oc", driver: "opencode", name: "OpenCode", enabled: true, device: device.id })).toEqual(acp);
    saveReport(device.id, { at: Date.now() + 1000, drivers: [{ driver: "opencode", installed: true }], homes: [] });
    expect(reportModelInfoFor({ id: "oc", driver: "opencode", name: "OpenCode", enabled: true, device: device.id })).toEqual(acp);
  });
});
