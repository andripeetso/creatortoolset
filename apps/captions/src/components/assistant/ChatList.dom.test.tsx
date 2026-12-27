// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { AssistantChat } from "@contracts/assistant";
import { ChatList } from "./ChatList";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const chat = (id: string, more: Partial<AssistantChat> = {}): AssistantChat => ({ id, title: id, at: Date.now(), last: "", count: 1, ...more });
const button = (title: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${title}"]`)!;
const row = (title: string) => button(title).closest("li")!;
const marked = () => [...document.querySelectorAll("li.chat-row")].filter((el) => el.classList.contains("bg-zinc-500/10"));
const key = (el: HTMLElement, key: string) => act(() => {
  el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
});

function mount(chats: AssistantChat[]) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const onOpen = vi.fn();
  const onNew = vi.fn();
  const reload = vi.fn();
  const render = (rows: AssistantChat[], open = onOpen, activeDraftId?: string) => act(() => {
    root.render(<MemoryRouter><ChatList chats={rows} onOpen={open} onNew={onNew} reload={reload} activeDraftId={activeDraftId} /></MemoryRouter>);
  });
  render(chats);
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!;
  const search = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return { render, onOpen, reload, search, press: (k: string) => key(input, k) };
}

it("keeps the keyboard position through a reorder and opens the current row with the latest handler", () => {
  const a = chat("A", { open: true });
  const b = chat("B");
  const c = chat("C");
  const { render, press, onOpen } = mount([a, b, c]);
  press("ArrowUp");
  expect(row("A").classList.contains("bg-zinc-500/15")).toBe(true);
  expect(button("A").getAttribute("aria-current")).toBe("true");
  press("ArrowDown");
  expect(marked()).toEqual([row("B")]);
  render([a, c, b]);
  expect(marked()).toEqual([row("C")]);
  press("Enter");
  expect(onOpen).toHaveBeenCalledWith("C");
  const open = vi.fn();
  render([a, c, b], open);
  act(() => button("B").click());
  expect(open).toHaveBeenCalledExactlyOnceWith("B");
  render([a, c, b], open, "draft");
  expect(button("A").hasAttribute("aria-current")).toBe(false);
});

it("opens a sending chat without offering saved-chat actions, then shows its saved row", () => {
  const sending = { ...chat("Draft"), sending: true, working: true as const };
  const { render, onOpen, press } = mount([sending]);
  expect(row("Draft").querySelectorAll("button")).toHaveLength(1);
  press("Enter");
  expect(onOpen).toHaveBeenCalledWith("Draft");
  render([chat("Draft", { title: "Saved" })]);
  expect(row("Saved").querySelector('[title="Snooze"]')).toBeTruthy();
  act(() => button("Saved").click());
  expect(onOpen).toHaveBeenLastCalledWith("Draft");
});

it("resets the cursor on search, includes matching folds and respects the workspace filter", () => {
  vi.stubGlobal("localStorage", { getItem: (key: string) => key === "ct-chats-workspace" ? "one" : null });
  const { search, press, onOpen } = mount([
    chat("A"), chat("B", { workspace: "one" }), chat("C", { workspace: "two", last: "clip" }),
    chat("D", { snoozed: Date.now() + 600_000, last: "clip" }), chat("E", { settled: true, last: "clip" }),
  ]);
  press("ArrowDown");
  press("ArrowDown");
  search("clip");
  expect(marked()).toHaveLength(0);
  press("Enter");
  expect(onOpen).toHaveBeenLastCalledWith("D");
  search("clip");
  press("ArrowDown");
  press("ArrowDown");
  press("ArrowDown");
  expect(marked()).toEqual([row("E")]);
  press("ArrowUp");
  expect(marked()).toEqual([row("D")]);
  press("Escape");
  expect(button("D")).toBeNull();
  search("absent");
  press("Enter");
  expect(onOpen).toHaveBeenCalledTimes(1);
});

it("refreshes unchanged rows' ages and snooze countdowns on navigation", () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const old = now - 10 * 86400_000;
  const { search, press } = mount([
    chat("Clip A"), chat("Clip B"), chat("Clip C", { at: old }), chat("Clip D", { snoozed: now + 600_000 }),
  ]);
  search("clip");
  const time = (title: string) => row(title).querySelector(".chat-row-when")!.textContent;
  expect(time("Clip B")).toBe("now");
  expect(time("Clip C")).toBe(new Date(old).toLocaleDateString([], { month: "short", day: "numeric" }));
  expect(time("Clip D")).toBe("10m");
  clock.mockReturnValue(now + 120_000);
  press("ArrowDown");
  expect(time("Clip B")).toBe("2m");
  expect(time("Clip D")).toBe("8m");
});

it("keeps the context menu and rename input on the intended chat", async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const { reload, onOpen } = mount([chat("A"), chat("B")]);
  await act(async () => {
    row("B").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  expect(row("B").dataset.menu).toBe("true");
  const rename = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Rename chat");
  await act(async () => rename!.click());
  expect(row("B").dataset.menu).toBeUndefined();
  key(row("B").querySelector("input")!, "Escape");
  expect(row("B").querySelector("input")).toBeNull();
  key(button("A"), "F2");
  const input = row("A").querySelector("input")!;
  input.value = " New   title ";
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(fetch).toHaveBeenCalledWith("/api/assistant/chats/A/title", expect.objectContaining({ body: JSON.stringify({ title: "New title" }) }));
  expect(reload).toHaveBeenCalledOnce();
  expect(onOpen).not.toHaveBeenCalled();
});
