// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useAuth } from "@/lib/auth";
import { useChatMode } from "@/lib/chat-mode";
import { persistChatBubble } from "@/lib/settings";
import { AssistantDock } from "./AssistantDock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  useAuth.setState({ me: null });
  useChatMode.setState({ on: false, bare: false, page: true });
  persistChatBubble(true);
});

async function mountDock(last: object) {
  const view = { id: "c", provider: "claude", aiName: "Claude Code", tools: true, messages: [{ id: "u", role: "user", text: "Hi", at: 1 }, last], past: [], pending: null, navigate: null };
  vi.stubGlobal("fetch", async (url: string) => (String(url) === "/api/assistant" ? Response.json(view) : new Response(null, { status: 404 })));
  useAuth.setState({ me: { username: "admin" } as never });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<MemoryRouter><AssistantDock /></MemoryRouter>));
  await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  return () => document.querySelector<HTMLButtonElement>("button[data-assistant-dock]");
}

function openMenuItem(bubble: HTMLButtonElement, label: string) {
  act(() => void bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === label)!;
}

it("Hide until restart takes the bubble away, and Chat Mode brings it back", async () => {
  const bubble = await mountDock({ id: "r", role: "assistant", text: "Hello", at: 2, status: "done" });
  const hide = openMenuItem(bubble()!, "Hide until restart");
  await act(async () => hide.click());
  expect(bubble()).toBeNull();
  await act(async () => useChatMode.setState({ on: true }));
  await act(async () => useChatMode.setState({ on: false }));
  expect(bubble()).not.toBeNull();
});

it("Turn off persists off across Chat Mode until switched back on in Appearance", async () => {
  const bubble = await mountDock({ id: "r", role: "assistant", text: "Hello", at: 2, status: "done" });
  const off = openMenuItem(bubble()!, "Turn off");
  await act(async () => off.click());
  expect(bubble()).toBeNull();
  await act(async () => useChatMode.setState({ on: true }));
  await act(async () => useChatMode.setState({ on: false }));
  expect(bubble()).toBeNull();
  await act(async () => persistChatBubble(true));
  expect(bubble()).not.toBeNull();
});

it("a reply that waits for a yes or no disables Hide and keeps the bubble even when turned off", async () => {
  persistChatBubble(false);
  const asks = { id: "r", role: "assistant", text: "", at: 2, status: "thinking", approvals: [{ id: "a", status: "waiting", title: "Run a command", detail: "" }] };
  const bubble = await mountDock(asks);
  expect(bubble()).not.toBeNull();
  const hide = openMenuItem(bubble()!, "Hide until restart");
  expect(hide.getAttribute("aria-disabled")).toBe("true");
  await act(async () => hide.click());
  expect(bubble()).not.toBeNull();
});

it("Control-click on Mac does not grab the bubble to drag", async () => {
  const bubble = await mountDock({ id: "r", role: "assistant", text: "Hello", at: 2, status: "done" });
  const el = bubble()!;
  const capture = vi.fn();
  el.setPointerCapture = capture;
  act(() => void el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: true, pointerId: 1 })));
  expect(capture).not.toHaveBeenCalled();
});
