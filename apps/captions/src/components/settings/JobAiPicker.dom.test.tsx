// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderInstance, ProviderSettings, ProvidersView } from "@contracts/providers";
import { useAuth } from "@/lib/auth";
import { DefaultAiButton, JobAiPicker, JobAiSwitcher } from "./JobAiPicker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { toastError, saveOwnMock, saveWorkspaceMock, retryFailedProvider, providersMock, keysMock } = vi.hoisted(() => ({
  keysMock: { list: [] as { env: string; set: boolean }[] },
  toastError: vi.fn(),
  saveOwnMock: vi.fn(),
  saveWorkspaceMock: vi.fn(),
  retryFailedProvider: vi.fn(async () => null),
  providersMock: {
    data: null as ProvidersView | null,
    set: vi.fn(),
    refresh: vi.fn(() => Promise.resolve()),
  },
}));

vi.mock("sonner", () => ({
  toast: { error: toastError },
}));

vi.mock("@/lib/providers", async (orig) => {
  const actual = await orig<typeof import("@/lib/providers")>();
  return {
    ...actual,
    useProviders: () => providersMock,
    retryFailedProvider,
    saveOwn: saveOwnMock,
    saveWorkspace: saveWorkspaceMock,
  };
});

vi.mock("./MyKeysSection", async (orig) => ({
  ...(await orig<typeof import("./MyKeysSection")>()),
  useMyKeys: () => ({ data: keysMock.list }),
}));

// cmdk calls scrollIntoView on items when opening
if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = () => {};
}

const mkInst = (id: string, name: string, enabled = true): ProviderInstance => ({
  id,
  name,
  driver: "claude",
  enabled,
  device: "d1",
});

const mkSettings = (overrides: Partial<ProviderSettings> = {}): ProviderSettings => ({
  instances: [mkInst("claude-1", "Claude"), mkInst("codex-off", "Codex Off", false)],
  default: { instance: "claude-1", model: "claude-sonnet-4-6", effort: "recommended" },
  jobs: {},
  ...overrides,
});

const mkView = (settings: ProviderSettings, editable = true): ProvidersView =>
  ({
    using: "workspace",
    own: null,
    workspace: { settings, editable },
    devices: [{ id: "d1", name: "Mac", owner: "sam", createdAt: 0, lastSeen: 0, online: true }],
    checks: {},
    models: { "workspace:claude-1": ["claude-sonnet-4-6", "claude-opus-4-6"] },
    usage: [],
    limits: [],
  }) as unknown as ProvidersView;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  keysMock.list = [];
  toastError.mockReset();
  saveOwnMock.mockReset();
  saveWorkspaceMock.mockReset();
  retryFailedProvider.mockClear();
  providersMock.data = null;
  providersMock.set.mockReset();
  providersMock.refresh.mockReset();
  providersMock.refresh.mockImplementation(() => Promise.resolve());
});

async function render(el: React.ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(el));
  return host;
}

describe("JobAiPicker", () => {
  it("refreshes a failed default on return, retrying only after the backoff and stopping once it recovers", async () => {
    const settings = mkSettings();
    const view = mkView(settings);
    providersMock.data = view;
    const failure = { ok: false, ms: 0, at: Date.now(), model: settings.default.model, error: "Timed out" };
    view.checks["workspace:claude-1"] = failure;
    useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [] } });
    const clock = vi.spyOn(Date, "now").mockReturnValue(failure.at);
    try {
      const host = await render(<MemoryRouter><DefaultAiButton /></MemoryRouter>);
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(providersMock.refresh).toHaveBeenCalledTimes(1);
      expect(retryFailedProvider).not.toHaveBeenCalled();
      clock.mockReturnValue(failure.at + 5 * 60_000);
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(retryFailedProvider).toHaveBeenCalledWith("workspace", "claude-1", failure.at);
      view.checks["workspace:claude-1"] = { ok: true, ms: 0, at: Date.now(), model: settings.default.model };
      await act(async () => root!.render(<MemoryRouter><DefaultAiButton /></MemoryRouter>));
      expect(host.querySelector('[title="Ready"]')).toBeTruthy();
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(retryFailedProvider).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("names the status of each login and links to Providers without changing the model", async () => {
    const settings = mkSettings({ instances: [mkInst("claude-1", "Main"), { ...mkInst("second", "Second"), model: "" }, mkInst("third", "Third")] });
    providersMock.data = mkView(settings);
    providersMock.data.checks = {
      "workspace:claude-1": { ok: false, ms: 0, at: 1, model: settings.default.model, error: "Authentication required" },
      "workspace:second": { ok: false, ms: 0, at: 1, model: "", error: "Unavailable" },
    };
    useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [] } });
    const host = await render(<MemoryRouter><DefaultAiButton /></MemoryRouter>);
    await act(async () => host.querySelector("button")!.click());
    const tabs = Array.from(document.querySelectorAll('[data-provider-rail] [role="tab"]'));
    expect(tabs.map((t) => t.getAttribute("aria-description"))).toEqual(["Needs sign-in", "Request failed", "Not tested"]);
    expect(tabs[0]?.textContent).toContain("Needs sign-in");
    const manage = document.querySelector<HTMLAnchorElement>('a[href="/settings/providers"]')!;
    expect(manage.textContent).toContain("Manage providers");
    await act(async () => manage.click());
    expect(document.querySelector("[data-provider-rail]")).toBeNull();
    expect(saveWorkspaceMock).not.toHaveBeenCalled();
  });

  it.each(["other-model", "", "job-model"])("shows a passing check only for the selected job model (tested %s)", async (model) => {
    const set = mkSettings({ instances: [mkInst("claude-1", "Claude")] });
    const host = await render(
      <JobAiPicker label="Captions AI" sel={{ ...set.default, model: "job-model" }}
        fallback={set.default} set={set} listModels={() => ["job-model", "other-model"]}
        checkOf={() => ({ model, at: 1, ms: 1, ok: true })} onChange={vi.fn()} />,
    );
    const title = model === "job-model" ? "Ready" : "Not checked yet";
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Captions AI"]')!;
    expect(trigger.querySelector(`[title="${title}"]`)).toBeTruthy();
    await act(async () => trigger.click());
    expect(document.querySelectorAll(`[title="${title}"]`).length).toBeGreaterThan(1);
  });

  it("preserves stored custom models, offers Provider default, and disables Thinking when no provider is selected", async () => {
    const onChange = vi.fn();
    const set = mkSettings({
      default: { instance: "", model: "", effort: "recommended" },
    });
    const host = await render(
      <JobAiPicker
        label="Captions AI"
        sel={{ instance: "claude-1", model: "claude-custom-preview", effort: "recommended" }}
        fallback={set.default}
        set={set}
        listModels={() => ["claude-sonnet-4-6"]}
        onChange={onChange}
      />,
    );

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Captions AI"]')!;
    await act(async () => trigger.click());

    const popoverText = document.body.textContent ?? "";
    expect(popoverText).toContain("Provider default");
    expect(popoverText).toContain("Claude Custom Preview");

    // Re-render with no provider selected at all: Thinking buttons must be disabled
    await act(async () =>
      root!.render(
        <JobAiPicker
          label="Default AI"
          sel={set.default}
          set={set}
          listModels={() => ["claude-sonnet-4-6"]}
          onChange={onChange}
        />,
      ),
    );
    const highBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("High"),
    )!;
    expect(highBtn.disabled).toBe(true);
    await act(async () => highBtn.click());
    expect(onChange).not.toHaveBeenCalled();
  });

  it("groups provider/model entries by sub-provider and lets you pick a typed custom model ID", async () => {
    const onChange = vi.fn();
    const oc: ProviderInstance = { id: "opencode", name: "OpenCode", driver: "opencode", enabled: true, device: "d1" };
    const set: ProviderSettings = {
      instances: [oc],
      default: { instance: "opencode", model: "google-ai-plan/gemini-4-neon", effort: "high" },
      jobs: {},
    };
    const host = await render(
      <JobAiPicker
        label="Default AI"
        sel={set.default}
        set={set}
        listModels={() => ["google-ai-plan/gemini-4-neon", "opencode-go/deepseek-v4-pro"]}
        onChange={onChange}
      />,
    );
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Default AI"]')!;
    expect(trigger.textContent).toContain("Gemini 4 Neon");
    expect(trigger.textContent).toContain("OpenCode · Google AI Plan");

    await act(async () => trigger.click());
    expect(document.body.textContent).toContain("OpenCode · Google AI Plan");
    expect(document.body.textContent).toContain("OpenCode · OpenCode Go");
    expect(document.body.textContent).toContain("DeepSeek V4 Pro");

    // Pick a custom model ID by typing it directly into the search input
    const input = document.body.querySelector<HTMLInputElement>("input[cmdk-input]")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "ollama/qwen3:32b");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const customItem = Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]")).find((el) =>
      el.textContent?.includes("ollama/qwen3:32b"),
    )!;
    expect(customItem).toBeTruthy();
    await act(async () => customItem.click());
    expect(onChange).toHaveBeenCalledWith({ instance: "opencode", model: "ollama/qwen3:32b", effort: "high" });
  });

  it("shows provider rail (Favorites + providers), respects hiddenModels, filters efforts by ModelInfo, and picks Mode", async () => {
    const onChange = vi.fn();
    const claude: ProviderInstance = { id: "claude", name: "Claude", driver: "claude", enabled: true, device: "d1" };
    const oc: ProviderInstance = {
      id: "opencode",
      name: "OpenCode",
      driver: "opencode",
      enabled: true,
      device: "d1",
      favoriteModels: ["google-ai-plan/gemini-4-neon"],
      hiddenModels: ["opencode/hidden-one"],
    };
    const set: ProviderSettings = {
      instances: [claude, oc],
      default: { instance: "opencode", model: "google-ai-plan/gemini-4-neon", effort: "high" },
      jobs: {},
    };
    const host = await render(
      <JobAiPicker
        label="Default AI"
        sel={set.default}
        set={set}
        listModels={(i) =>
          i.id === "opencode"
            ? ["google-ai-plan/gemini-4-neon", "opencode/hidden-one"]
            : ["claude-opus-5-5"]
        }
        listModelInfo={(i) =>
          i.id === "opencode"
            ? [
                {
                  id: "google-ai-plan/gemini-4-neon",
                  name: "Gemini 4 Neon",
                  subProvider: "Google AI Ultra plan",
                  efforts: ["low", "high"],
                  modes: [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }],
                },
              ]
            : [{ id: "claude-opus-5-5", efforts: ["low", "high", "max"] }]
        }
        onChange={onChange}
      />,
    );

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Default AI"]')!;
    await act(async () => trigger.click());

    // Hidden model is excluded; real sub-provider name is shown; unsupported effort "Max" is hidden; Mode options appear
    expect(document.body.textContent).toContain("OpenCode · Google AI Ultra plan");
    expect(document.body.textContent).not.toContain("Hidden One");
    expect(document.body.textContent).not.toContain("Max");
    expect(document.body.textContent).toContain("Mode");
    expect(document.body.textContent).toContain("Plan");

    // Left rail has Favorites + Claude + OpenCode; switching to Favorites shows starred model
    const favTab = document.body.querySelector<HTMLButtonElement>('button[role="tab"][aria-label="Favorites"]')!;
    await act(async () => favTab.click());
    expect(document.body.textContent).toContain("Gemini 4 Neon");

    // Pick Plan mode
    const planBtn = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Plan")!;
    await act(async () => planBtn.click());
    expect(onChange).toHaveBeenCalledWith({
      instance: "opencode",
      model: "google-ai-plan/gemini-4-neon",
      effort: "high",
      mode: "plan",
    });

    // Switching from OpenCode (with mode: "plan") to Claude must NOT leak mode: "plan" onto Claude
    onChange.mockReset();
    await act(async () =>
      root!.render(
        <JobAiPicker
          label="Default AI"
          sel={{ instance: "opencode", model: "google-ai-plan/gemini-4-neon", effort: "high", mode: "plan" }}
          set={set}
          listModels={(i) => (i.id === "opencode" ? ["google-ai-plan/gemini-4-neon"] : ["claude-opus-5-5"])}
          listModelInfo={(i) =>
            i.id === "opencode"
              ? [{ id: "google-ai-plan/gemini-4-neon", modes: [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }] }]
              : [{ id: "claude-opus-5-5", efforts: ["low", "high", "max"] }]
          }
          onChange={onChange}
        />,
      ),
    );
    await act(async () => trigger.click());
    const claudeTab = document.body.querySelector<HTMLButtonElement>('button[role="tab"][aria-label="Claude"]')!;
    await act(async () => claudeTab.click());
    const claudeItem = Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]")).find((el) =>
      el.textContent?.includes("Claude Opus 5.5"),
    )!;
    await act(async () => claudeItem.click());
    expect(onChange).toHaveBeenCalledWith({
      instance: "claude",
      model: "claude-opus-5-5",
      effort: "high",
    });
  });
});

describe("JobAiPicker on the person's own key", () => {
  it("offers Anthropic API once they added the key, picks it, and shows it as the job's AI", async () => {
    const set = mkSettings();
    const pickKey = vi.fn();
    const picker = (on: boolean | null) => (
      <JobAiPicker label="Notes AI" fallback={set.default} set={set} listModels={() => ["claude-sonnet-4-6"]} ownKey={on === null ? undefined : { on, pick: pickKey }} onChange={vi.fn()} />
    );
    // no key of their own: nothing offered
    const host = await render(picker(null));
    const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="Notes AI"]')!;
    await act(async () => trigger().click());
    expect(document.body.textContent).not.toContain("Anthropic API");
    await act(async () => trigger().click());

    await act(async () => root!.render(picker(false)));
    expect(trigger().textContent).toContain("Default");
    await act(async () => trigger().click());
    const item = Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]")).find((i) => i.textContent?.includes("Anthropic API"))!;
    await act(async () => item.click());
    expect(pickKey).toHaveBeenCalledTimes(1);

    await act(async () => root!.render(picker(true)));
    expect(trigger().textContent).toContain("Anthropic API");
    expect(trigger().textContent).toContain("Your own key");
    // the key takes no thinking level: a press there must not move the job off it
    await act(async () => trigger().click());
    const high = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent?.includes("High"))!;
    expect(high.disabled).toBe(true);
  });

  it("the inline switcher shows a job on the key as that, and a pick there takes the job off the key", async () => {
    const own = mkSettings({ keyJobs: ["captions"] });
    providersMock.data = { ...mkView(mkSettings(), false), using: "own", own, models: { "sam:claude-1": ["claude-sonnet-4-6", "claude-opus-4-6"] } } as unknown as ProvidersView;
    keysMock.list = [{ env: "ANTHROPIC_API_KEY", set: true }];
    useAuth.setState({ required: true, me: { username: "sam", role: "user", cloud: false, off: [] } });
    saveOwnMock.mockResolvedValueOnce(providersMock.data);
    const host = await render(<JobAiSwitcher job="captions" label="Caption AI" />);
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Caption AI"]')!;
    expect(trigger.textContent).toContain("Anthropic API");
    await act(async () => trigger.click());
    const item = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes("Claude Opus 4.6"))!;
    await act(async () => item.click());
    expect(saveOwnMock).toHaveBeenCalledWith(expect.objectContaining({ keyJobs: [], jobs: { captions: expect.objectContaining({ instance: "claude-1", model: "claude-opus-4-6" }) } }));
  });
});

describe("JobAiSwitcher", () => {
  it("hides disabled providers, disables itself in viewOnly mode, and hides when workspace is not editable", async () => {
    const settings = mkSettings();
    providersMock.data = mkView(settings, false);
    useAuth.setState({ required: true, me: { username: "sam", role: "team", cloud: false, off: [] } });

    const host = await render(<JobAiSwitcher job="captions" label="Caption AI" />);
    expect(host.querySelector('button[aria-label="Caption AI"]')).toBeNull();

    // Admin in viewOnly browser sees a disabled button
    providersMock.data = mkView(settings, true);
    await act(async () => {
      useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [], viewOnly: true } });
      root!.render(<JobAiSwitcher job="captions" label="Caption AI" />);
    });
    const btn = host.querySelector<HTMLButtonElement>('button[aria-label="Caption AI"]')!;
    expect(btn.disabled).toBe(true);

    // Editable admin sees enabled providers only (not Codex Off)
    await act(async () => {
      useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [] } });
      root!.render(<JobAiSwitcher job="captions" label="Caption AI" />);
    });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Caption AI"]')!.click());
    expect(document.body.textContent).toContain("Claude");
    expect(document.body.textContent).not.toContain("Codex Off");
  });

  it("with no job, changes the Default and leaves every job's own pick alone", async () => {
    const jobs = { captions: { instance: "claude-1", model: "claude-sonnet-4-6", effort: "high" as const } };
    providersMock.data = mkView(mkSettings({ jobs }), true);
    useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [] } });
    saveWorkspaceMock.mockImplementationOnce((next: ProviderSettings) => Promise.resolve(next));

    const host = await render(<MemoryRouter><JobAiSwitcher label="Default AI" /></MemoryRouter>);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Default AI"]')!.click());
    expect(document.body.textContent).not.toContain("Use default");
    const item = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes("Claude Opus 4.6"))!;
    await act(async () => item.click());
    expect(saveWorkspaceMock).toHaveBeenCalledWith(expect.objectContaining({ jobs, default: expect.objectContaining({ instance: "claude-1", model: "claude-opus-4-6" }) }));
  });

  it("keeps the thinking level in the bar's tooltip and job buttons, leaving just the model in the bar", async () => {
    providersMock.data = mkView(mkSettings({
      default: { instance: "claude-1", model: "claude-sonnet-4-6", effort: "high" },
    }));
    useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [] } });
    const host = await render(<><DefaultAiButton /><JobAiSwitcher job="captions" label="Caption AI" /></>);
    const bar = host.querySelector<HTMLButtonElement>('button[aria-label="Default AI"]')!;
    expect(bar.textContent).toBe("Sonnet 4.6");
    expect(bar.title).toContain("High");
    expect(host.querySelector('button[aria-label="Caption AI"]')!.textContent).toBe("Sonnet 4.6 High");
  });

  it("as the bar's always-on button, takes the bar's look, and is not there in a plain browser that only views", async () => {
    providersMock.data = mkView(mkSettings(), true);
    useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [] } });
    const host = await render(<DefaultAiButton />);
    const cls = host.querySelector<HTMLButtonElement>('button[aria-label="Default AI"]')!.className;
    expect(cls).toContain("bg-transparent");
    expect(cls).not.toMatch(/zinc/);

    await act(async () => {
      useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [], viewOnly: true } });
      root!.render(<DefaultAiButton />);
    });
    expect(host.querySelector("button")).toBeNull();
  });

  it("reverts, toasts, and does not call onSwitched when saving fails; calls onSwitched on success", async () => {
    const settings = mkSettings();
    const view = mkView(settings, true);
    providersMock.data = view;
    useAuth.setState({ required: true, me: { username: "sam", role: "admin", cloud: false, off: [] } });
    const onSwitched = vi.fn();

    saveWorkspaceMock.mockRejectedValueOnce(new Error("Server rejected"));
    const host = await render(<JobAiSwitcher job="captions" label="Caption AI" onSwitched={onSwitched} />);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Caption AI"]')!.click());
    const opusItem = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes("Claude Opus 4.6"),
    ) as HTMLElement;
    await act(async () => opusItem.click());

    expect(onSwitched).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith("Server rejected");
    expect(providersMock.set).toHaveBeenLastCalledWith(view);

    // Now succeed
    saveWorkspaceMock.mockResolvedValueOnce({
      ...settings,
      jobs: { captions: { instance: "claude-1", model: "claude-opus-4-6", effort: "recommended" } },
    });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Caption AI"]')!.click());
    const opusItem2 = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes("Claude Opus 4.6"),
    ) as HTMLElement;
    await act(async () => opusItem2.click());
    expect(onSwitched).toHaveBeenCalledTimes(1);
  });
});
