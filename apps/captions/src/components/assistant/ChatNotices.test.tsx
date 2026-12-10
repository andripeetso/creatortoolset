// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage, AssistantView } from "@contracts/assistant";
import { ErrorBox, ModelSwapDivider, PendingModelSwap, formatChatError, isModelSwap, modelSwapsOf } from "./ChatNotices";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  document.body.innerHTML = "";
});

function render(node: React.ReactNode) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root!.render(node));
}

describe("formatChatError", () => {
  it("strips redundant Mac and provider prefixes for provider errors", () => {
    expect(
      formatChatError(
        "Claude on the Mac: Claude: Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead",
      ),
    ).toEqual({
      title: "Provider error",
      body: "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use a different provider",
    });
  });

  it("keeps plain non-provider errors under Error and preserves line breaks", () => {
    expect(formatChatError('"a.wav": denied\n"b.wav": denied')).toEqual({
      title: "Error",
      body: '"a.wav": denied\n"b.wav": denied',
    });
    expect(formatChatError("Could not open file on the Mac: permission denied")).toEqual({
      title: "Error",
      body: "Could not open file on the Mac: permission denied",
    });
  });

  it("never returns an empty body", () => {
    expect(formatChatError("Claude on the Mac: ")).toEqual({ title: "Provider error", body: "Claude on the Mac:" });
    expect(formatChatError("", true)).toEqual({ title: "Provider error", body: "Reply failed" });
  });
});

describe("ErrorBox", () => {
  it("renders a boxed alert with cleaned text, wrappable links, and optional dismiss", () => {
    const onDismiss = vi.fn();
    render(
      <ErrorBox
        text="Claude on the Mac: Claude: Pay at https://claude.ai/settings/billing or use an API key"
        at={Date.now()}
        onDismiss={onDismiss}
      />,
    );
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Provider error");
    expect(alert?.textContent).toContain("Pay at https://claude.ai/settings/billing or use a different provider");
    expect(alert?.textContent).not.toContain("Claude on the Mac:");
    const link = alert?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://claude.ai/settings/billing");
    expect(link?.className).not.toContain("break-all");
    expect(link?.className).toContain("[overflow-wrap:anywhere]");
    const dismiss = alert?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss error"]');
    act(() => dismiss?.click());
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe("modelSwapsOf & ModelSwapDivider", () => {
  const claudeOpus = { instance: "claude", driver: "claude", model: "claude-opus-5-5", name: "Claude Code" };
  const claudeSonnet = { instance: "claude", driver: "claude", model: "claude-sonnet-5-5", name: "Claude Code" };
  const opencodeNeon = { instance: "opencode", driver: "opencode", model: "google-ai-plan/gemini-4-neon", name: "OpenCode" };

  it("detects model swaps and places dividers before the user turn that went to the new model", () => {
    const messages: AssistantMessage[] = [
      { id: "u1", role: "user", text: "Hi", at: 1 },
      { id: "r1", role: "assistant", text: "Hey", at: 2, status: "done", ai: claudeOpus },
      { id: "u2", role: "user", text: "Continue", at: 3 },
      { id: "r2", role: "assistant", text: "On it", at: 4, status: "done", ai: opencodeNeon },
      { id: "u3", role: "user", text: "Same model", at: 5 },
      { id: "r3", role: "assistant", text: "Still here", at: 6, status: "done", ai: opencodeNeon },
    ];
    const { swaps, lastAi } = modelSwapsOf(messages);
    expect([...swaps.entries()]).toEqual([[2, { from: claudeOpus, to: opencodeNeon }]]);
    expect(lastAi).toEqual(opencodeNeon);
    expect(isModelSwap(claudeOpus, claudeSonnet)).toBe(true);
    expect(isModelSwap(opencodeNeon, opencodeNeon)).toBe(false);
  });

  it("renders Context handoff for cross-provider swaps and Model swap for same-provider swaps", () => {
    render(
      <div>
        <ModelSwapDivider from={claudeOpus} to={opencodeNeon} pending />
        <ModelSwapDivider from={claudeOpus} to={claudeSonnet} />
      </div>,
    );
    const seps = [...document.querySelectorAll('[role="separator"]')];
    expect(seps).toHaveLength(2);
    expect(seps[0]!.textContent).toContain("Context handoff pending");
    expect(seps[0]!.textContent).toContain("Opus 5.5");
    expect(seps[0]!.textContent).toContain("Gemini 4 Neon");
    expect(seps[1]!.textContent).toContain("Model swap");
    expect(seps[1]!.textContent).toContain("Opus 5.5");
    expect(seps[1]!.textContent).toContain("Sonnet 5.5");
  });

  it("disambiguates two different instances that share the same model name", () => {
    render(
      <ModelSwapDivider
        from={{ instance: "claude-a", driver: "claude", model: "claude-opus-5-5", name: "Personal" }}
        to={{ instance: "claude-b", driver: "claude", model: "claude-opus-5-5", name: "Work" }}
      />,
    );
    const sep = document.querySelector('[role="separator"]');
    expect(sep?.textContent).toContain("Personal · Opus 5.5");
    expect(sep?.textContent).toContain("Work · Opus 5.5");
  });
});

describe("PendingModelSwap", () => {
  const claudeSel = { instance: "claude", model: "claude-opus-5-5", effort: "recommended" as const };
  const opencodeSel = { instance: "opencode", model: "google-ai-plan/gemini-4-neon", effort: "recommended" as const };
  const baseView: AssistantView = {
    id: "c1",
    provider: "claude",
    aiName: "Claude Code",
    tools: true,
    defaultAi: claudeSel,
    messages: [
      { id: "u1", role: "user", text: "Hi", at: 1 },
      { id: "r1", role: "assistant", text: "Hello", at: 2, status: "done" },
    ],
    past: [],
    pending: null,
    navigate: null,
  };

  it("shows a pending swap on legacy chats without m.ai and when resetting back to default (picked = null)", () => {
    // Legacy chat (no lastAi): picking a new model shows pending handoff from defaultAi
    render(<PendingModelSwap view={baseView} picked={opencodeSel} />);
    expect(document.querySelector('[role="separator"]')?.textContent).toContain("Context handoff pending");
    expect(document.querySelector('[role="separator"]')?.textContent).toContain("Opus 5.5");
    expect(document.querySelector('[role="separator"]')?.textContent).toContain("Gemini 4 Neon");

    // Chat previously on opencode, reset back to default (picked = null) -> shows handoff back to defaultAi
    act(() => root!.unmount());
    root = null;
    document.body.innerHTML = "";
    render(
      <PendingModelSwap
        view={{ ...baseView, ai: opencodeSel }}
        picked={null}
        lastAi={{ instance: "opencode", driver: "opencode", model: "google-ai-plan/gemini-4-neon", name: "OpenCode" }}
      />,
    );
    const back = document.querySelector('[role="separator"]')?.textContent ?? "";
    expect(back).toContain("Context handoff pending");
    expect(back.indexOf("Opus 5.5")).toBeGreaterThan(back.indexOf("Gemini 4 Neon"));

    // Matching selection renders nothing
    act(() => root!.unmount());
    root = null;
    document.body.innerHTML = "";
    render(<PendingModelSwap view={baseView} picked={claudeSel} />);
    expect(document.querySelector('[role="separator"]')).toBeNull();
  });
});
