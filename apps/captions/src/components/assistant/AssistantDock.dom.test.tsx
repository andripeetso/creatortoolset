// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useAuth } from "@/lib/auth";
import { AssistantDock } from "./AssistantDock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  useAuth.setState({ me: null });
});

/** The bubble of a chat that ends in `last`, once Hide until restart was picked from its right-click menu. */
async function afterHide(last: object) {
  const view = { id: "c", provider: "claude", aiName: "Claude Code", tools: true, messages: [{ id: "u", role: "user", text: "Hi", at: 1 }, last], past: [], pending: null, navigate: null };
  vi.stubGlobal("fetch", async (url: string) => (String(url) === "/api/assistant" ? Response.json(view) : new Response(null, { status: 404 })));
  useAuth.setState({ me: { username: "admin" } as never });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<MemoryRouter><AssistantDock /></MemoryRouter>));
  await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  const bubble = () => document.querySelector("button[data-assistant-dock]");
  act(() => void bubble()!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
  const hide = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === "Hide until restart")!;
  await act(async () => hide.click());
  return bubble();
}

it("Hide until restart takes the bubble away", async () => {
  expect(await afterHide({ id: "r", role: "assistant", text: "Hello", at: 2, status: "done" })).toBeNull();
});

it("a reply that waits for a yes or no keeps the bubble, hidden or not", async () => {
  const asks = { id: "r", role: "assistant", text: "", at: 2, status: "thinking", approvals: [{ id: "a", status: "waiting", title: "Run a command", detail: "" }] };
  expect(await afterHide(asks)).not.toBeNull();
});
