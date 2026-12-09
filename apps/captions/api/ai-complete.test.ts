import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "ai-complete-")); // the usage tally lands here, not in ~/.caption-studio
const {
  AiProviderError,
  apiUsage,
  completeWithFallback,
  isOutOfTokens,
  OUT_OF_TOKENS_CODE,
  OUT_OF_TOKENS_MSG,
  aiFor,
  macLabelOf,
  chosenKey,
  onApiKey,
  streamWithFallback,
} = await import("./ai-complete");
const { saveMyKey } = await import("./my-keys");
const { capEffort, providerChecks, routeFor, saveSettings } = await import("./lib/providers");
const { completeVisionWithFallback } = await import("./ai-vision");
const { turnOff, turnOn } = await import("./work/on-computer");
const { MacClaudeError, macUsageSince, relayRoutes } = await import("./lib/mac-claude");
const { pairDevice } = await import("./lib/devices");
const { createUser } = await import("./users");
createUser("alex", "password1", { role: "admin" }); // the workspace's providers run on an admin's Mac
const mac = pairDevice("alex", "Alex's Mac").device;
const macClaudeApp = relayRoutes(() => mac.id);
const onMac = { instance: "claude_work", driver: "claude" as const, model: "claude-opus-5-5", effort: "xhigh" as const, device: mac.id, scope: "workspace" as const };

function jsonResp(status: number, data: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data),
  };
}

function openaiContent(text: string) {
  return { choices: [{ message: { content: text } }] };
}

function anthropicContent(text: string) {
  return { content: [{ type: "text", text }] };
}

const quotaBody = {
  error: {
    code: "insufficient_quota",
    message: "You exceeded your current quota",
  },
};

const anthropicQuotaBody = {
  error: {
    type: "invalid_request_error",
    message: "Your credit balance is too low to access the Anthropic API",
  },
};

describe("isOutOfTokens", () => {
  it("treats OpenAI quota exhaustion as out of tokens", () => {
    expect(isOutOfTokens(429, JSON.stringify(quotaBody))).toBe(true);
  });

  it("treats Anthropic credit exhaustion as out of tokens", () => {
    expect(isOutOfTokens(400, JSON.stringify(anthropicQuotaBody))).toBe(true);
  });

  it("does not treat a plain rate limit as out of tokens", () => {
    expect(
      isOutOfTokens(429, JSON.stringify({ error: { message: "Rate limit reached" } }))
    ).toBe(false);
  });

  it("treats HTTP 402 as out of tokens", () => {
    expect(isOutOfTokens(402, "")).toBe(true);
  });
});

describe("a Mac answer is named for the CLI that ran it", () => {
  const onMacWith = (driver: "claude" | "codex") => ({ only: ["mac" as const], mac: { label: "Claude (Mac)", provider: { instance: driver, driver, model: "m", effort: "low" as const } } });
  it("Codex answers as Codex (Mac), Claude as Claude (Mac)", () => {
    expect(macLabelOf(onMacWith("codex"))).toBe("Codex (Mac)");
    expect(macLabelOf(onMacWith("claude"))).toBe("Claude (Mac)");
    expect(macLabelOf({ only: ["mac"] })).toBe("Claude (Mac)");
  });
});

describe("aiFor: who asks, for what job → which provider", () => {
  const hub = { id: "claude_work", driver: "claude" as const, name: "Claude (work)", enabled: true, home: "/Users/me/.claude-work", device: mac.id };
  const codex = { id: "codex", driver: "codex" as const, name: "Codex", enabled: true, device: mac.id };
  beforeEach(async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "anthropic-key");
    await saveSettings({
      instances: [hub, codex, { id: "off", driver: "claude", name: "Off", enabled: false }],
      default: { instance: "claude_work", model: "claude-opus-5-5", effort: "xhigh" },
      jobs: { captions: { instance: "codex", model: "gpt-5-codex", effort: "high" }, analyzer: { instance: "off", model: "claude-opus-5-5", effort: "low" } },
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("sends an account's job to its provider, the job's own pick or the default, the session's own pick first", () => {
    const admin = { username: "alex", role: "admin" as const };
    expect(aiFor(admin, "workshop", "Workshop")).toMatchObject({
      only: ["mac"],
      mac: { label: "Workshop", provider: { instance: "claude_work", driver: "claude", home: "/Users/me/.claude-work", model: "claude-opus-5-5", effort: "xhigh" } },
    });
    expect(aiFor(admin, "captions", "Caption Studio").mac?.provider).toMatchObject({ instance: "codex", model: "gpt-5-codex", effort: "high" });
    // a provider that is off is skipped: the default answers
    expect(aiFor(admin, "analyzer", "Idea board").mac?.provider?.instance).toBe("claude_work");
    expect(aiFor(admin, "workshop", "Workshop", { instance: "codex", model: "gpt-5", effort: "low" }).mac?.provider).toMatchObject({ instance: "codex", model: "gpt-5" });
    // nobody named: no AI at all, never the server's own providers
    expect(aiFor(undefined, "notes", "Video Notes")).toEqual({ only: [], off: "This AI call names no account" });
  });

  it("a call that names no route never reaches a provider", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(completeWithFallback("sys", "user", undefined, (t) => t, { mac: { label: "Unnamed" } })).rejects.toThrow("This AI call names no account");
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("never answers a share-link visitor, not even on the server's key", () => {
    expect(aiFor({ username: "visitor", role: "visitor" }, "captions", "Caption Studio")).toEqual({ only: [], off: "This AI call names no account" });
  });

  it("a call with no provider on says why instead of running anywhere", async () => {
    await expect(completeWithFallback("sys", "user", undefined, (t) => t, { only: [], off: "No AI for this call" })).rejects.toMatchObject({ message: "No AI for this call" });
  });

  it("hands the Mac the provider's CLI, identity folder, model and effort", async () => {
    const wait = macClaudeApp.request("/wait", { method: "POST" });
    const answer = completeWithFallback("sys", "user", undefined, (t) => t, aiFor({ username: "alex", role: "admin" }, "workshop", "Workshop"));
    const req = (await (await wait).json()) as Record<string, unknown>;
    expect(req).toMatchObject({ instance: "claude_work", driver: "claude", home: "/Users/me/.claude-work", model: "claude-opus-5-5", effort: "xhigh" });
    await macClaudeApp.request(`/${req.id}/done`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "ok", usage: { input: 10, output: 5, cost_usd: 0.01 } }) });
    expect(await answer).toBe("ok");
    await vi.waitFor(async () => {
      const tally = Object.values(await macUsageSince(Date.now() - 60_000)).map((h) => h.Workshop).find(Boolean);
      expect(tally?.by?.["workspace:claude_work"]).toMatchObject({ calls: 1, tokens: 15 });
    });
  });

  it("a usage limit moves the call to the next provider that is on (and only a limit does)", async () => {
    const opts = aiFor({ username: "alex", role: "admin" }, "workshop", "Workshop");
    const wait = macClaudeApp.request("/wait", { method: "POST" });
    const answer = completeWithFallback("sys", "user", undefined, (t) => t, opts).catch((e: unknown) => e);
    const first = (await (await wait).json()) as { id: string };
    const wait2 = macClaudeApp.request("/wait", { method: "POST" });
    await macClaudeApp.request(`/${first.id}/fail`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "You've hit your limit", limit: true }) });
    const second = (await (await wait2).json()) as Record<string, unknown>;
    expect(second).toMatchObject({ instance: "codex", driver: "codex" });
    await macClaudeApp.request(`/${second.id}/done`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "from codex" }) });
    expect(await answer).toBe("from codex");
  });
});

describe("apiUsage", () => {
  it("counts tokens as the Mac does and prices them per million, or $0 for an unlisted model", () => {
    const u = apiUsage({ input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 100 }, "claude-opus-5-5");
    expect(u.tokens).toBe(6300);
    expect(u.costUsd).toBeCloseTo(0.0095, 9);
    expect(apiUsage({ input_tokens: 5 }, "claude-unlisted")).toEqual({ tokens: 5, costUsd: 0, input: 5, cacheRead: 0, cacheWrite: 0, output: 0, model: "claude-unlisted" });
  });
});

describe("Anthropic usage, effort and Stop", () => {
  const parse = (text: string) => JSON.parse(text) as { breaks: number[] };
  const sse = (events: object[]) => events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("ANTHROPIC_API_KEY", "anthropic-key");
    vi.stubEnv("ANTHROPIC_BASE_URL", "");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("reads a JSON answer's usage, tallies it as (API), and sends the effort asked for", async () => {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      jsonResp(200, {
        ...anthropicContent('{"breaks":[0]}'),
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 100 },
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const onUsage = vi.fn();
    await completeWithFallback("sys", "user", undefined, parse, { only: ["anthropic"], onUsage, mac: { label: "Test" }, effort: "high" });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ output_config: { effort: "high" } });
    expect(onUsage.mock.calls[0][0].tokens).toBe(6300);
    expect(onUsage.mock.calls[0][0].costUsd).toBeCloseTo(0.0095, 9);
    await vi.waitFor(async () =>
      expect(Object.values(await macUsageSince(Date.now() - 60_000)).flatMap((h) => Object.keys(h))).toContain("Test (API)")
    );
  });

  it("reads a stream's usage from message_start and message_delta", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          sse([
            { type: "message_start", message: { usage: { input_tokens: 1000, output_tokens: 1, cache_read_input_tokens: 5000, cache_creation_input_tokens: 100 } } },
            { type: "content_block_delta", delta: { type: "text_delta", text: '{"breaks":' } },
            { type: "content_block_delta", delta: { type: "text_delta", text: "[0]}" } },
            { type: "message_delta", usage: { output_tokens: 300 } },
            { type: "message_stop" },
          ]),
          { status: 200 }
        )
      )
    );
    const onUsage = vi.fn();
    const out = await streamWithFallback("sys", "user", undefined, parse, { onUsage }, { only: ["anthropic"] });
    expect(out.result).toEqual({ breaks: [0] });
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0][0].tokens).toBe(6400);
    expect(onUsage.mock.calls[0][0].costUsd).toBeCloseTo(0.0115, 9);
  });

  it("a stream the model declined or that ran out of room is no answer", async () => {
    const stream = (stop: object) =>
      vi.fn(async (_url: string, _init?: RequestInit) =>
        new Response(sse([{ type: "content_block_delta", delta: { type: "text_delta", text: '{"breaks":[0]}' } }, { type: "message_delta", delta: stop, usage: { output_tokens: 3 } }, { type: "message_stop" }]), { status: 200 }),
      );
    const ask = (f: ReturnType<typeof stream>) => (vi.stubGlobal("fetch", f), streamWithFallback("sys", "user", undefined, parse, {}, { only: ["anthropic"] }));
    await expect(ask(stream({ stop_reason: "max_tokens" }))).rejects.toThrow("cut off before it finished");
    await expect(ask(stream({ stop_reason: "refusal", stop_details: { category: "cyber" } }))).rejects.toThrow("declined this request (cyber)");
    const ok = stream({ stop_reason: "end_turn" });
    expect((await ask(ok)).result).toEqual({ breaks: [0] });
  });

  it("reports what a stream had used when it is cut", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          sse([
            { type: "message_start", message: { usage: { input_tokens: 1000, output_tokens: 1 } } },
            { type: "content_block_delta", delta: { type: "text_delta", text: '{"br' } },
            { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
          ]),
          { status: 200 }
        )
      )
    );
    const onUsage = vi.fn();
    await expect(streamWithFallback("sys", "user", undefined, parse, { onUsage }, { only: ["anthropic"] })).rejects.toBeInstanceOf(AiProviderError);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0][0].tokens).toBe(1001);
  });

  it("a Stop on the Mac rejects as stopped and never reaches the API key", async () => {
    const fetchMock = vi.fn(() => jsonResp(200, anthropicContent('{"breaks":[0]}')));
    vi.stubGlobal("fetch", fetchMock);
    const wait = macClaudeApp.request("/wait", { method: "POST" }); // the Mac is polling
    await new Promise((r) => setTimeout(r, 5));
    const stop = new AbortController();
    const answer = completeWithFallback("sys", "user", stop.signal, parse, { only: ["mac", "anthropic"], mac: { provider: onMac } }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    stop.abort();
    expect(await answer).toBeInstanceOf(MacClaudeError);
    expect(await answer).toMatchObject({ kind: "stopped", message: "Stopped" });
    expect(fetchMock).not.toHaveBeenCalled();
    await wait;
  });

  it("a Mac failure, or an answer that does not parse, never reaches the API key", async () => {
    const fetchMock = vi.fn(() => jsonResp(200, anthropicContent('{"breaks":[0]}')));
    vi.stubGlobal("fetch", fetchMock);
    const wait = macClaudeApp.request("/wait", { method: "POST" });
    const answer = completeWithFallback("sys", "user", undefined, parse, { only: ["mac", "anthropic"], mac: { provider: onMac } }).catch((e: unknown) => e);
    const { id } = (await (await wait).json()) as { id: string };
    await macClaudeApp.request(`/${id}/fail`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "Claude broke" }) });
    expect(await answer).toMatchObject({ kind: "failed" });

    const wait2 = macClaudeApp.request("/wait", { method: "POST" });
    const answer2 = completeWithFallback("sys", "user", undefined, () => { throw new Error("neither a reply nor edits"); }, { only: ["mac", "anthropic"], mac: { provider: onMac } }).catch((e: unknown) => e);
    const { id: id2 } = (await (await wait2).json()) as { id: string };
    const wait3 = macClaudeApp.request("/wait", { method: "POST" });
    await macClaudeApp.request(`/${id2}/done`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Sure, here is a note." }) });
    // asked once more, shown its answer and why it could not be read; a second answer out of form is the failure
    const again = (await (await wait3).json()) as { id: string; user: string };
    expect(again.user).toContain("could not be read (neither a reply nor edits). It began:\nSure, here is a note.");
    await macClaudeApp.request(`/${again.id}/done`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Still a note." }) });
    expect(await answer2).toMatchObject({ kind: "failed" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a connected AI's answer out of form is asked for again, and the second one is read", async () => {
    const parse = (t: string) => JSON.parse(t) as { ok: boolean };
    const wait = macClaudeApp.request("/wait", { method: "POST" });
    const answer = completeWithFallback("sys", "user", undefined, parse, { only: ["mac"], mac: { provider: onMac } });
    const { id } = (await (await wait).json()) as { id: string };
    const wait2 = macClaudeApp.request("/wait", { method: "POST" });
    await macClaudeApp.request(`/${id}/done`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Here you go!" }) });
    const { id: id2 } = (await (await wait2).json()) as { id: string };
    await macClaudeApp.request(`/${id2}/done`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: '{"ok":true}' }) });
    expect(await answer).toEqual({ ok: true });
  });
});

describe("onApiKey: the Descriptions model on the person's own Anthropic key", () => {
  it("runs the Descriptions model when it is a Claude one; another provider's pick, or another job, keeps the default", async () => {
    saveMyKey("alex", "ANTHROPIC_API_KEY", "own-anthropic-key");
    const claude = { id: "claude_own", driver: "claude" as const, name: "Claude (own)", enabled: true };
    const other = { id: "codex_own", driver: "codex" as const, name: "Codex (own)", enabled: true };
    await saveSettings({ instances: [claude, other], default: { instance: "claude_own", model: "claude-opus-5-5", effort: "low" }, jobs: { library: { instance: "claude_own", model: "claude-sonnet-5", effort: "medium" } } }, "alex");
    expect(onApiKey("alex", "library", "Media Library describe")).toMatchObject({ only: ["anthropic"], apiKey: "own-anthropic-key", model: "claude-sonnet-5", effort: "medium" });
    expect(onApiKey("alex", "analyzer", "Idea board")).not.toHaveProperty("model");
    await saveSettings({ instances: [claude, other], default: { instance: "claude_own", model: "claude-opus-5-5", effort: "low" }, jobs: { library: { instance: "claude_own", model: "claude-sonnet-5", effort: "recommended" } } }, "alex");
    vi.stubEnv("ANTHROPIC_EFFORT", "");
    expect(onApiKey("alex", "library", "Media Library describe")).toMatchObject({ only: ["anthropic"], apiKey: "own-anthropic-key", model: "claude-sonnet-5" });
    expect(onApiKey("alex", "library", "Media Library describe")).not.toHaveProperty("effort");
    expect(onApiKey("alex", "library", "Media Library describe", "low")?.effort).toBe("low");
    vi.stubEnv("ANTHROPIC_EFFORT", "xhigh");
    expect(onApiKey("alex", "library", "Media Library describe", "recommended")?.effort).toBe("high");
    vi.stubEnv("ANTHROPIC_EFFORT", "");
    await saveSettings({ instances: [claude, other], default: { instance: "claude_own", model: "claude-opus-5-5", effort: "low" }, jobs: { library: { instance: "codex_own", model: "gpt-5-codex", effort: "high" } } }, "alex");
    expect(onApiKey("alex", "library", "Media Library describe")).not.toHaveProperty("model");
    saveMyKey("alex", "ANTHROPIC_API_KEY", null);
  });

  it("a key the person added goes ahead of their connected AI only for a job they switched to it", async () => {
    saveMyKey("alex", "ANTHROPIC_API_KEY", "own-anthropic-key");
    const claude = { id: "claude_own", driver: "claude" as const, name: "Claude (own)", enabled: true };
    const set = { instances: [claude], default: { instance: "claude_own", model: "claude-opus-5-5", effort: "low" as const }, jobs: {} };
    await saveSettings(set, "alex");
    expect(chosenKey("alex", "library", "Media Library describe")).toBeNull();
    await saveSettings({ ...set, keyJobs: ["library"] }, "alex");
    expect(chosenKey("alex", "library", "Media Library describe")).toMatchObject({ only: ["anthropic"], apiKey: "own-anthropic-key" });
    expect(chosenKey("alex", "analyzer", "Idea board")).toBeNull();
    // every job honours the switch (Settings → Providers → AI by job): the one switched goes to the key though a
    // connected AI could answer, the others stay on the AI, and so do a chat's own pick, chat names and Content Workshop
    const runnable = { ...set, instances: [{ ...claude, device: mac.id }] };
    await saveSettings({ ...runnable, keyJobs: ["analyzer", "workshop"] }, "alex");
    expect(aiFor("alex", "analyzer", "Idea board").only).toEqual(["anthropic"]);
    expect(aiFor("alex", "captions", "Captions").only).toEqual(["mac"]);
    expect(aiFor("alex", "captions", "Chat names").only).toEqual(["mac"]);
    expect(aiFor("alex", "analyzer", "Idea board", runnable.default).only).toEqual(["mac"]);
    expect(aiFor("alex", "workshop", "Content Workshop").only).toEqual(["mac"]);
    expect(aiFor("alex", "analyzer", "Chat names").only).toEqual(["anthropic"]);
    // the switch with no key left: nothing, so the connected AI answers
    saveMyKey("alex", "ANTHROPIC_API_KEY", null);
    expect(chosenKey("alex", "library", "Media Library describe")).toBeNull();
    // nor the server's key, which onApiKey would hand an admin: the switch is for their own key only
    process.env.ANTHROPIC_API_KEY = "server-anthropic-key";
    expect(chosenKey("alex", "analyzer", "Idea board")).toBeNull();
    delete process.env.ANTHROPIC_API_KEY;
    await saveSettings(set, "alex");
  });
});

describe("effort ceilings, large-prompt step-down, and single-shot timeout failover", () => {
  const admin = { username: "alex", role: "admin" as const };
  const claudeInst = { id: "claude_p", driver: "claude" as const, name: "Claude Primary", enabled: true, device: mac.id };
  const codexInst = { id: "codex_fb", driver: "codex" as const, name: "Codex Fallback", enabled: true, device: mac.id };
  const postRelay = (p: string, body: unknown = {}) =>
    macClaudeApp.request(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    delete providerChecks()["workspace:claude_p"];
    delete providerChecks()["workspace:codex_fb"];
    await saveSettings({
      instances: [claudeInst, codexInst],
      default: { instance: "claude_p", model: "claude-opus-5-5", effort: "xhigh" },
      jobs: {},
    });
  });

  afterEach(() => {
    turnOff();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("capEffort picks the lower rank and routeFor populates source accurately", async () => {
    expect(capEffort("xhigh", "high")).toBe("high");
    expect(capEffort("low", "high")).toBe("low");
    expect(capEffort("max", "medium")).toBe("medium");
    expect(capEffort("medium", "medium")).toBe("medium");
    expect(capEffort("recommended", "low")).toBe("low");
    expect(capEffort("recommended", "medium")).toBe("medium");
    expect(capEffort("recommended", "high")).toBe("recommended");
    expect(capEffort("xhigh", "recommended")).toBe("recommended");
    expect(capEffort("low", "recommended")).toBe("low");

    expect(routeFor("alex", true, "editor")?.source).toBe("default");
    expect(routeFor("alex", true, "editor", { instance: "codex_fb", model: "gpt-6-luna", effort: "high" })?.source).toBe("own");

    await saveSettings({
      instances: [claudeInst, codexInst],
      default: { instance: "claude_p", model: "claude-opus-5-5", effort: "xhigh" },
      jobs: { editor: { instance: "claude_p", model: "claude-opus-5-5", effort: "xhigh" } },
    });
    expect(routeFor("alex", true, "editor")?.source).toBe("job");

    await saveSettings({
      instances: [{ ...claudeInst, enabled: false }, codexInst],
      default: { instance: "claude_p", model: "claude-opus-5-5", effort: "xhigh" },
      jobs: {},
    });
    expect(routeFor("alex", true, "editor")?.source).toBe("fallback");
  });

  it("respects configured effort for editor without silent ceiling, honors explicit maxEffort, and applies ceiling to onApiKey & onComputer", async () => {
    // editor inheriting default xhigh -> preserved (no silent cap to high)
    expect(aiFor(admin, "editor", "Editor").mac?.provider?.effort).toBe("xhigh");
    // non-editor job stays xhigh
    expect(aiFor(admin, "workshop", "Workshop").mac?.provider?.effort).toBe("xhigh");
    // explicit jobs.editor xhigh -> preserved
    await saveSettings({
      instances: [claudeInst, codexInst],
      default: { instance: "claude_p", model: "claude-opus-5-5", effort: "xhigh" },
      jobs: { editor: { instance: "claude_p", model: "claude-opus-5-5", effort: "xhigh" } },
    });
    expect(aiFor(admin, "editor", "Editor").mac?.provider?.effort).toBe("xhigh");
    // explicit maxEffort: "low" overrides even explicit jobs.editor
    expect(aiFor(admin, "editor", "Editor", undefined, { maxEffort: "low" }).mac?.provider?.effort).toBe("low");

    // onApiKey obeys explicit ceiling and defaults direct Anthropic effort to high
    vi.stubEnv("ANTHROPIC_EFFORT", "");
    saveMyKey("alex", "ANTHROPIC_API_KEY", "own-key");
    expect(onApiKey("alex", "editor", "Editor")?.effort).toBeUndefined(); // uses anthropicParams default ("high")
    expect(onApiKey("alex", "editor", "Editor", "low")?.effort).toBe("low");
    vi.stubEnv("ANTHROPIC_EFFORT", "xhigh");
    expect(onApiKey("alex", "editor", "Editor", "high")?.effort).toBe("high");
    saveMyKey("alex", "ANTHROPIC_API_KEY", null);

    // direct Anthropic API defaults to effort "high" and gives max_tokens >= 32000 headroom
    vi.stubEnv("ANTHROPIC_EFFORT", "");
    const fetchMock = vi.fn((_url?: unknown, _init?: RequestInit) => jsonResp(200, anthropicContent("ok")));
    vi.stubGlobal("fetch", fetchMock);
    await completeWithFallback("sys", "user", undefined, (t) => t, { only: ["anthropic"], apiKey: "k", mac: { label: "Test" } });
    const reqBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { output_config: { effort: string }; max_tokens: number };
    expect(reqBody.output_config.effort).toBe("high");
    expect(reqBody.max_tokens).toBeGreaterThanOrEqual(32000);
    vi.unstubAllGlobals();

    // onComputer propagates maxEffort into serverAnswer payload
    const seenBodies: unknown[] = [];
    turnOn(
      { v: 1, job: { id: 1, kind: "script", editId: "e1", variant: "v1", actor: "alex", workspaceId: "w1" }, edit: {}, own: [], rows: {}, files: [], caches: {}, ai: { editor: null, analyzer: null } },
      {},
      {
        ai: async (body) => {
          seenBodies.push(body);
          return { text: "ok", provider: "mac", mac: true };
        },
        call: async () => null,
        say: () => {},
        review: () => {},
      },
    );
    const serverOpts = aiFor(admin, "editor", "Editor", undefined, { maxEffort: "low" });
    expect(serverOpts).toMatchObject({ only: ["server"], maxEffort: "low" });
    expect(await completeWithFallback("sys", "user", undefined, (t) => t, serverOpts)).toBe("ok");
    expect(seenBodies[0]).toMatchObject({ job: "editor", maxEffort: "low" });
  });

  it("preserves configured effort on large single-shot prompts > 30k chars (no silent medium downgrade)", async () => {
    const big = "a".repeat(30_001);
    const runAndInspect = async (opts: Parameters<typeof completeWithFallback>[4]) => {
      const wait = postRelay("/wait");
      const p = completeWithFallback("sys", big, undefined, (t) => t, opts);
      const req = (await (await wait).json()) as { id: string; effort: string };
      await postRelay(`/${req.id}/done`, { text: "ok" });
      await p;
      return req.effort;
    };

    const base = aiFor(admin, "workshop", "Workshop");
    expect(await runAndInspect(base)).toBe("xhigh");
    expect(await runAndInspect({ ...base, fixed: true })).toBe("xhigh");
    expect(await runAndInspect({ ...base, mac: { ...base.mac, session: { key: "s1" } } })).toBe("xhigh");
    expect(await runAndInspect({ ...base, mac: { ...base.mac, mcp: { url: "http://localhost/mcp", token: "t" } } })).toBe("xhigh");
  });

  it("recovers from 9m primary timeout via same-provider medium step-down without poisoning primary health", async () => {
    vi.useFakeTimers();
    const opts = aiFor(admin, "workshop", "Workshop");
    const answer = completeWithFallback("sys", "plan", undefined, (t) => t, opts);

    const req1 = (await (await postRelay("/wait")).json()) as { id: string; instance: string; effort: string };
    expect(req1).toMatchObject({ instance: "claude_p", effort: "xhigh" });

    // keep alive with empty heartbeats (no text delta) until 9m timeout
    for (let i = 0; i < 27; i++) {
      await vi.advanceTimersByTimeAsync(20_000);
      if (i < 26) await postRelay(`/${req1.id}/text`, { text: "" });
    }

    const req2 = (await (await postRelay("/wait")).json()) as { id: string; instance: string; effort: string };
    expect(req2).toMatchObject({ instance: "claude_p", effort: "medium" });
    await postRelay(`/${req2.id}/done`, { text: "recovered" });

    expect(await answer).toBe("recovered");
    expect(providerChecks()["workspace:claude_p"]?.ok).not.toBe(false);
  });

  it("escalates 9m primary -> 6m medium -> 3m fallback (at <= medium), reporting winning provider without poisoning primary", async () => {
    vi.useFakeTimers();
    let winner = "";
    const opts = { ...aiFor(admin, "workshop", "Workshop"), onProvider: (id: string) => (winner = id) };
    const answer = completeWithFallback("sys", "plan", undefined, (t) => t, opts);

    const waitAndTimeout = async (minutes: number) => {
      const req = (await (await postRelay("/wait")).json()) as { id: string; instance: string; effort: string };
      for (let i = 0; i < minutes * 3; i++) {
        await vi.advanceTimersByTimeAsync(20_000);
        if (i < minutes * 3 - 1) await postRelay(`/${req.id}/text`, { text: "" });
      }
      return req;
    };

    const req1 = await waitAndTimeout(9);
    expect(req1).toMatchObject({ instance: "claude_p", effort: "xhigh" });

    const req2 = await waitAndTimeout(6);
    expect(req2).toMatchObject({ instance: "claude_p", effort: "medium" });

    const req3 = (await (await postRelay("/wait")).json()) as { id: string; instance: string; effort: string };
    expect(req3).toMatchObject({ instance: "codex_fb", effort: "medium" });
    await postRelay(`/${req3.id}/done`, { text: "from fallback" });

    expect(await answer).toBe("from fallback");
    expect(winner).toBe("codex_fb");
    expect(providerChecks()["workspace:claude_p"]).toBeUndefined();
  });

  it("does not retry timeout once a text delta has streamed, and respects abort before retrying", async () => {
    // 1) hadDelta prevents retry
    const opts = aiFor(admin, "workshop", "Workshop");
    const streamed = streamWithFallback("sys", "plan", undefined, (t) => t, {}, opts).catch((e: unknown) => e);
    const r1 = (await (await postRelay("/wait")).json()) as { id: string };
    await postRelay(`/${r1.id}/text`, { text: "partial output" });
    await postRelay(`/${r1.id}/fail`, { error: "timed out", timeout: true });
    expect(await streamed).toMatchObject({ kind: "timeout" });

    // 2) abort stops failover cleanly
    const ac = new AbortController();
    const aborted = completeWithFallback("sys", "plan", ac.signal, (t) => t, opts).catch((e: unknown) => e);
    const r2 = (await (await postRelay("/wait")).json()) as { id: string };
    ac.abort();
    await postRelay(`/${r2.id}/fail`, { error: "timed out", timeout: true });
    expect(await aborted).toMatchObject({ kind: "stopped" });
  });

  it("completeVisionWithFallback returns the winning fallback provider id", async () => {
    const vision = completeVisionWithFallback("sys", "describe", [{ jpegBase64: "AA==" }], undefined, (t) => t, admin, { job: "editor", maxEffort: "low" });
    const req1 = (await (await postRelay("/wait")).json()) as { id: string; instance: string; effort: string };
    expect(req1).toMatchObject({ instance: "claude_p", effort: "low" });
    await postRelay(`/${req1.id}/fail`, { error: "limit reached", limit: true });
    const req2 = (await (await postRelay("/wait")).json()) as { id: string; instance: string; effort: string };
    expect(req2).toMatchObject({ instance: "codex_fb", effort: "low" });
    await postRelay(`/${req2.id}/done`, { text: "seen" });
    expect(await vision).toEqual({ value: "seen", provider: "codex_fb" });
  });

  it("recommended effort omits effort on the Mac relay wire, steps down to medium on timeout, and resolves to Anthropic default", async () => {
    await saveSettings({
      instances: [claudeInst, codexInst],
      default: { instance: "claude_p", model: "claude-opus-5-5", effort: "recommended" },
      jobs: {},
    });
    const opts = aiFor(admin, "editor", "Editor");
    expect(opts.mac?.provider?.effort).toBe("recommended");
    const run = completeWithFallback("sys", "edit", undefined, (t) => t, opts);

    const req1 = (await (await postRelay("/wait")).json()) as { id: string; instance: string; effort?: string };
    expect(req1.instance).toBe("claude_p");
    expect(req1.effort).toBeUndefined();
    await postRelay(`/${req1.id}/fail`, { error: "timed out", timeout: true });

    const req2 = (await (await postRelay("/wait")).json()) as { id: string; instance: string; effort?: string };
    expect(req2).toMatchObject({ instance: "claude_p", effort: "medium" });
    await postRelay(`/${req2.id}/done`, { text: "ok" });
    expect(await run).toBe("ok");

    vi.stubEnv("ANTHROPIC_EFFORT", "");
    const { anthropicParams } = await import("./ai-complete");
    expect(anthropicParams("recommended")).toMatchObject({ output_config: { effort: "high" } });
    vi.stubEnv("ANTHROPIC_EFFORT", "recommended");
    expect(anthropicParams()).toMatchObject({ output_config: { effort: "high" } });

    // direct API calls enforce recommended/high caps even when ANTHROPIC_EFFORT=xhigh
    vi.stubEnv("ANTHROPIC_EFFORT", "xhigh");
    const fetchMock = vi.fn((_url?: unknown, _init?: RequestInit) => jsonResp(200, anthropicContent("ok")));
    vi.stubGlobal("fetch", fetchMock);
    await completeWithFallback("sys", "user", undefined, (t) => t, { only: ["anthropic"], apiKey: "k", effort: "recommended", maxEffort: "high", mac: { label: "Test" } });
    await completeWithFallback("sys", "user", undefined, (t) => t, { only: ["anthropic"], apiKey: "k", maxEffort: "recommended", mac: { label: "Test" } });
    expect((JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { output_config: { effort: string } }).output_config.effort).toBe("high");
    expect((JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as { output_config: { effort: string } }).output_config.effort).toBe("high");
    vi.unstubAllGlobals();
    vi.stubEnv("ANTHROPIC_EFFORT", "");
  });

  it("apiDefaultEffort normalizes casing/whitespace and falls back to high for invalid or recommended values", async () => {
    const { apiDefaultEffort, anthropicParams } = await import("./ai-complete");
    try {
      vi.stubEnv("ANTHROPIC_EFFORT", "HIGH");
      expect(apiDefaultEffort()).toBe("high");
      vi.stubEnv("ANTHROPIC_EFFORT", " low ");
      expect(apiDefaultEffort()).toBe("low");
      expect(anthropicParams()).toMatchObject({ output_config: { effort: "low" } });
      vi.stubEnv("ANTHROPIC_EFFORT", " high ");
      expect(apiDefaultEffort()).toBe("high");
      vi.stubEnv("ANTHROPIC_EFFORT", "minimal");
      expect(apiDefaultEffort()).toBe("high");
      expect(anthropicParams()).toMatchObject({ output_config: { effort: "high" } });
      vi.stubEnv("ANTHROPIC_EFFORT", "RECOMMENDED");
      expect(apiDefaultEffort()).toBe("high");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});


describe("an Anthropic answer that did not finish", () => {
  it("names a declined request and a cut-off answer, and asks for neither again", async () => {
    const { contentFromAnthropic, AiProviderError } = await import("./ai-complete");
    const body = (o: object) => JSON.stringify(o);
    const fails = (b: string) => {
      try {
        contentFromAnthropic(b);
      } catch (e) {
        return e as InstanceType<typeof AiProviderError>;
      }
      throw new Error("it answered");
    };
    const declined = fails(body({ stop_reason: "refusal", stop_details: { category: "bio" }, content: [] }));
    expect(declined.message).toBe("The model declined this request (bio)");
    expect(declined.retryable).toBe(false);
    // half an answer is none: the text that came before the cut is not passed on as the answer
    const cut = fails(body({ stop_reason: "max_tokens", content: [{ type: "text", text: '{"a": [1, 2' }] }));
    expect(cut.message).toBe("The model's answer was cut off before it finished");
    expect(cut.retryable).toBe(false);
    expect(contentFromAnthropic(body({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }))).toBe("ok");
  });
});
