import { describe, expect, it } from "vitest";
import { addInstanceTo, driverFields, removeInstanceFrom, retainedJobChecks, type ProviderInstance, type ProviderSettings, type ProvidersView } from "@contracts/providers";
import {
  autoTestDue,
  checkForJob,
  nextProviderReset,
  effectiveSelection,
  groupModelsByProvider,
  modelChoices,
  modelDisplayName,
  modelInfoOf,
  modelName,
  modelShortName,
  modelSubProvider,
  modelsOf,
  orderModelsForInstance,
  shortSelectionLabel,
  splitModelId,
  supportedEffortsFor,
  visibleModelsForPicker,
} from "./providers";

const ready = { enabled: true, runs: true, online: true, reportAt: 100, installed: true };

describe("autoTestDue: when Providers tests an AI by itself", () => {
  it("tests an AI with nothing on record, on a computer that is online and has the tool", () => {
    expect(autoTestDue({ ...ready })).toBe(true);
  });

  it("never re-tests an AI that already has a result, whether it passed or failed, unless the computer reported since a failure", () => {
    expect(autoTestDue({ ...ready, check: { ok: true, at: 50 } })).toBe(false);
    expect(autoTestDue({ ...ready, check: { ok: false, at: 50 } })).toBe(true); // reported at 100 after the failure at 50
    expect(autoTestDue({ ...ready, reportAt: 40, check: { ok: false, at: 50 } })).toBe(false);
  });

  it("skips auto-testing when the computer already reported signedIn: false, and still respects the five-minute backoff when signedIn stays true", () => {
    expect(autoTestDue({ ...ready, signedIn: false })).toBe(false);
    const failedAt = 1_000_000;
    const signInFailed = {
      ...ready,
      reportAt: failedAt + 2_000,
      signedIn: true,
      check: { ok: false, at: failedAt },
    };
    expect(autoTestDue({ ...signInFailed, now: failedAt + 3_000 })).toBe(false);
    expect(autoTestDue({ ...signInFailed, now: failedAt + 5 * 60_000 })).toBe(true);
  });
});

describe("modelChoices: a stored model is offered even when the tool's list lacks it", () => {
  it("adds the stored model to the list, once, and never drops it for the first model", () => {
    expect(modelChoices(["a", "b"], "c")).toEqual(["a", "b", "c"]);
    expect(modelChoices(["a", "b"], "a")).toEqual(["a", "b"]);
    expect(modelChoices([], "")).toEqual([]);
  });
});

describe("effectiveSelection: the model an AI really runs with", () => {
  const set = (over: Partial<ProviderSettings> = {}): ProviderSettings => ({
    instances: [claude("claude", { model: "claude-opus-5-5", effort: "xhigh" }), claude("claude_work")],
    default: { instance: "claude", model: "claude-sonnet-5-5", effort: "medium" },
    jobs: {},
    ...over,
  });
  const models = ["claude-opus-5-5", "claude-sonnet-5-5"];

  it("shows the Default's model and thinking level for the AI that is the Default (what the Default row says)", () => {
    const s = set();
    expect(effectiveSelection(s, s.instances[0]!, models)).toEqual({ model: "claude-sonnet-5-5", effort: "medium" });
  });

  it("shows the AI's own model and effort for another AI, falling back to the tool's first model and the Default's effort", () => {
    const s = set();
    expect(effectiveSelection(s, s.instances[1]!, models)).toEqual({ model: "claude-opus-5-5", effort: "medium" });
    expect(effectiveSelection(s, claude("x", { model: "claude-haiku-5-5", effort: "low" }), models)).toEqual({ model: "claude-haiku-5-5", effort: "low" });
  });
});



const claude = (id: string, extra: Partial<ProviderInstance> = {}): ProviderInstance => ({ id, driver: "claude", name: id, enabled: true, device: "d1", ...extra });

describe("addInstanceTo", () => {

  it("keeps the Default when another AI is added, and replaces an AI with the same id", () => {
    const first = addInstanceTo(null, claude("claude"));
    expect(first.default.effort).toBe("recommended");
    const second = addInstanceTo(first, claude("claude_work"));
    expect(second.default.instance).toBe("claude");
    const again = addInstanceTo(second, claude("claude", { name: "Renamed" }));
    expect(again.instances.map((i) => i.name)).toEqual(["Renamed", "claude_work"]);
  });
});

describe("removeInstanceFrom", () => {
  it("moves Default to the first enabled remaining AI and drops job picks pointing at the removed AI", () => {
    const base: ProviderSettings = {
      instances: [
        claude("claude"),
        claude("off_one", { enabled: false }),
        { id: "codex", driver: "codex", name: "Codex", enabled: true, device: "d1", model: "gpt-6-luna", effort: "high" },
      ],
      default: { instance: "claude", model: "claude-opus-5-5", effort: "xhigh" },
      jobs: {
        analyzer: { instance: "claude", model: "claude-sonnet-5-5", effort: "high" },
        captions: { instance: "codex", model: "gpt-6-luna", effort: "low" },
      },
    };
    const next = removeInstanceFrom(base, "claude");
    expect(next.instances.map((i) => i.id)).toEqual(["off_one", "codex"]);
    expect(next.default).toEqual({ instance: "codex", model: "gpt-6-luna", effort: "high" });
    expect(next.jobs).toEqual({ captions: { instance: "codex", model: "gpt-6-luna", effort: "low" } });
  });

  it("clears Default and jobs when removing the last AI", () => {
    const base: ProviderSettings = {
      instances: [claude("claude")],
      default: { instance: "claude", model: "claude-opus-5-5", effort: "high" },
      jobs: { analyzer: { instance: "claude", model: "claude-opus-5-5", effort: "high" } },
    };
    expect(removeInstanceFrom(base, "claude")).toEqual({
      instances: [],
      default: { instance: "", model: "", effort: "high" },
      jobs: {},
    });
  });
});

describe("driverFields", () => {
  it("shows only the Advanced fields the Mac reads for the tool", () => {
    expect(driverFields("codex")).toEqual({ home: true, program: false, args: false, env: false });
    expect(driverFields("claude")).toEqual({ home: true, program: false, args: false, env: true });
    expect(driverFields("grok")).toEqual({ home: false, program: false, args: false, env: false });
    expect(driverFields("cursor")).toEqual({ home: false, program: true, args: true, env: true });
  });
});

describe("shortSelectionLabel: the message box's AI button", () => {
  it("drops the maker's name, omits Recommended, and names the AI when it has no model of its own", () => {
    expect(shortSelectionLabel({ instance: "claude", model: "claude-opus-5-5", effort: "recommended" }, "Claude")).toBe("Opus 5.5");
    expect(shortSelectionLabel({ instance: "claude", model: "claude-opus-5-5", effort: "high" }, "Claude")).toBe("Opus 5.5 High");
    expect(shortSelectionLabel({ instance: "codex", model: "gpt-5", effort: "xhigh" }, "Codex")).toBe("GPT 5 Extra high");
    expect(shortSelectionLabel({ instance: "codex", model: "", effort: "low" }, "Codex")).toBe("Codex Low");
  });
});

describe("modelsOf: reads scoped live model lists from ProvidersView", () => {
  const agy = (id: string): ProviderInstance => ({ id, driver: "antigravity", name: "Antigravity", enabled: true, device: "d1" });
  const baseView = (over: Partial<ProvidersView> = {}): ProvidersView => ({
    workspace: null,
    own: null,
    using: "own",
    devices: [],
    checks: {},
    models: {},
    usage: [],
    limits: [],
    teamAi: null,
    ...over,
  });

  it("advances to the next future reset even if an earlier check is still present", () => {
    const check = { ok: true, at: 10, ms: 0 };
    const view = baseView({ checks: { first: { ...check, resetAt: 100 }, second: { ...check, resetAt: 200 } } });
    expect(nextProviderReset(view, 99)).toBe(100);
    expect(nextProviderReset(view, 100)).toBe(200);
    expect(nextProviderReset(view, 201)).toBe(Infinity);
  });

  it("shows the exact job test in the picker without overwriting the default", () => {
    const i = agy("one");
    const selection = { instance: i.id, model: "model", effort: "low" as const, mode: "build" };
    const own: ProviderSettings = { instances: [i], default: { ...selection, effort: "high" }, jobs: { editor: selection } };
    const check = { model: "model", ok: false, at: 100, ms: 10 };
    const view = baseView({ own, checks: { "sam:one": { ...check, ok: true } }, jobChecks: { sam: [{ selection, check }] } });
    expect(checkForJob(view, "sam", own, i, "editor")).toEqual(check);
    expect(checkForJob(view, "sam", own, i)?.ok).toBe(true);
    const replaced = { ...own, instances: [{ ...i, home: "/Users/tiny/second" }] };
    expect(retainedJobChecks([{ selection, check }], [i], replaced)).toEqual([]);
    own.jobs.editor = { ...selection, mode: "plan" };
    expect(checkForJob(view, "sam", own, i, "editor")).toBeUndefined();
  });

  it("matches `${scope}:${id}` for own and workspace instances even when both share an id", () => {
    const wsInst = agy("antigravity");
    const ownInst = agy("antigravity");
    const view = baseView({
      workspace: { settings: { instances: [wsInst], default: { instance: "antigravity", model: "", effort: "high" }, jobs: {} }, editable: true },
      own: { instances: [ownInst], default: { instance: "antigravity", model: "", effort: "high" }, jobs: {} },
      models: {
        "workspace:antigravity": ["gemini-4-neon", "gemini-4-carbon"],
        "alex:antigravity": ["gemini-4-hydrogen"],
      },
    });
    expect(modelsOf(view, wsInst)).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(modelsOf(view, ownInst)).toEqual(["gemini-4-hydrogen"]);
  });

  it("falls back to view.using scope and empty list for drivers with no hardcoded models", () => {
    const inst = agy("antigravity");
    expect(modelsOf(baseView({ using: "workspace", models: { "workspace:antigravity": ["gemini-4-neon"] } }), inst)).toEqual(["gemini-4-neon"]);
    expect(modelsOf(baseView({ using: "own", models: { "alex:antigravity": ["gemini-4-carbon"] } }), inst)).toEqual(["gemini-4-carbon"]);
    expect(modelsOf(baseView(), inst)).toEqual([]);
  });

  it("merges instance customModels with discovered models without duplicates", () => {
    const oc: ProviderInstance = {
      id: "opencode",
      driver: "opencode",
      name: "OpenCode",
      enabled: true,
      device: "d1",
      customModels: ["ollama/qwen3:32b", "google-ai-plan/gemini-4-neon"],
    };
    const view = baseView({
      using: "workspace",
      models: { "workspace:opencode": ["google-ai-plan/gemini-4-neon", "opencode-go/gpt-6-luna"] },
    });
    expect(modelsOf(view, oc)).toEqual(["google-ai-plan/gemini-4-neon", "opencode-go/gpt-6-luna", "ollama/qwen3:32b"]);
  });
});

describe("provider-prefixed model formatting and grouping", () => {
  it("splits, formats, shortens, and groups provider/model slugs cleanly", () => {
    expect(splitModelId("google-ai-plan/gemini-4-neon")).toEqual({ provider: "google-ai-plan", model: "gemini-4-neon" });
    expect(splitModelId("claude-opus-5-5")).toEqual({ model: "claude-opus-5-5" });
    expect(modelShortName("google-ai-plan/gemini-4-neon")).toBe("Gemini 4 Neon");
    expect(modelName("google-ai-plan/gemini-4-neon")).toBe("Gemini 4 Neon · Google AI Plan");
    expect(modelName("claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(shortSelectionLabel({ instance: "opencode", model: "google-ai-plan/gemini-4-neon", effort: "high" }, "OpenCode")).toBe("Gemini 4 Neon High");
    expect(groupModelsByProvider(["google-ai-plan/gemini-4-neon", "opencode-go/deepseek-v4-pro", "google-ai-plan/gemini-4-carbon"])).toEqual([
      { provider: "google-ai-plan", label: "Google AI Plan", models: ["google-ai-plan/gemini-4-neon", "google-ai-plan/gemini-4-carbon"] },
      { provider: "opencode-go", label: "OpenCode Go", models: ["opencode-go/deepseek-v4-pro"] },
    ]);
    expect(groupModelsByProvider(["claude-opus-5-5", "claude-sonnet-5-5"])).toEqual([
      { models: ["claude-opus-5-5", "claude-sonnet-5-5"] },
    ]);
  });

  it("uses rich ModelInfo metadata for display names, sub-providers, efforts, ordering, and picker visibility", () => {
    const info = [
      { id: "google-ai-plan/gemini-4-neon", name: "Gemini 4 Neon", subProvider: "Google AI Ultra plan", efforts: ["low", "high"] as const },
      { id: "opencode/fast-lite", name: "Fast Lite", subProvider: "OpenCode", efforts: [] as const },
    ];
    const infoMap = new Map(info.map((m) => [m.id, { ...m, efforts: [...m.efforts] }]));
    expect(modelDisplayName("google-ai-plan/gemini-4-neon", infoMap.get("google-ai-plan/gemini-4-neon"))).toBe("Gemini 4 Neon");
    expect(modelSubProvider("google-ai-plan/gemini-4-neon", infoMap.get("google-ai-plan/gemini-4-neon"))).toBe("Google AI Ultra plan");
    expect(supportedEffortsFor(infoMap.get("google-ai-plan/gemini-4-neon"))).toEqual(["recommended", "low", "high"]);
    expect(supportedEffortsFor(infoMap.get("opencode/fast-lite"))).toEqual([]);
    expect(supportedEffortsFor(undefined)).toEqual(["recommended", "low", "medium", "high", "xhigh", "max"]);

    const inst = {
      favoriteModels: ["b"],
      hiddenModels: ["c"],
      modelOrder: ["d", "a"],
      customModels: ["x"],
    };
    expect(orderModelsForInstance(["a", "b", "c", "d", "x"], inst)).toEqual(["b", "d", "a", "x", "c"]);
    expect(visibleModelsForPicker(["a", "b", "c", "d", "x"], inst)).toEqual(["b", "d", "a", "x"]);
    expect(visibleModelsForPicker(["a", "b", "c", "d", "x"], inst, ["c"])).toEqual(["b", "d", "a", "x", "c"]);

    const view = {
      workspace: null,
      own: null,
      using: "workspace" as const,
      devices: [],
      checks: {},
      models: { "workspace:oc": ["google-ai-plan/gemini-4-neon"] },
      modelInfo: { "workspace:oc": [{ id: "google-ai-plan/gemini-4-neon", name: "Gemini 4 Neon", subProvider: "Google AI Ultra plan" }] },
      usage: [],
      limits: [],
      teamAi: null,
    };
    expect(modelInfoOf(view, { id: "oc", driver: "opencode", name: "OpenCode", enabled: true, customModels: ["ollama/qwen3:32b"] })).toEqual([
      { id: "google-ai-plan/gemini-4-neon", name: "Gemini 4 Neon", subProvider: "Google AI Ultra plan" },
      { id: "ollama/qwen3:32b" },
    ]);
  });
});
