// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { Clapperboard, NotebookPen, Sparkles } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useChatMode } from "@/lib/chat-mode";
import { defaultWorkTab, workTabs, type WorkItem } from "@/lib/work";
import { WorkPicker } from "./WorkPicker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mockItems: WorkItem[] | null = [];
vi.mock("@/lib/work", async () => {
  const actual = await vi.importActual<typeof import("@/lib/work")>("@/lib/work");
  return { ...actual, useRecentWork: () => mockItems };
});

const edit = (id: string, title: string, at: number, open?: string): WorkItem => ({
  key: `edit:${id}`,
  kind: "Edit",
  icon: Clapperboard,
  title,
  to: `/editor/${id}`,
  ...(open ? { open } : {}),
  at,
});

const session = (id: string, title: string, at: number, pinned = false): WorkItem => ({
  key: `session:${id}`,
  kind: "Workshop",
  icon: NotebookPen,
  title,
  to: `/workshop/sessions/${id}`,
  at,
  ...(pinned ? { pinned: true } : {}),
});

let root: Root | null = null;

function PathSpy() {
  return <span data-testid="path">{useLocation().pathname}</span>;
}

function renderPicker(initialPath = "/", props?: { onPickWork?: (path: string) => void; onSomethingNew?: () => void }) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <MemoryRouter initialEntries={[initialPath]}>
        <PathSpy />
        <WorkPicker {...props} />
      </MemoryRouter>,
    );
  });
  return host;
}

function setInput(el: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  document.body.innerHTML = "";
  mockItems = [];
  useChatMode.setState({ on: false, bare: true, page: false });
});

describe("workTabs and defaultWorkTab", () => {
  it("puts Workshop first, then Pinned when present, then Edits and other kinds", () => {
    const items: WorkItem[] = [
      edit("e1", "Christmas — Video 1", 100),
      session("s1", "ThemedBirthdayCafe", 50, true),
      { key: "design:d1", kind: "Design", icon: Sparkles, title: "Carousel 1", to: "/designs/d1", at: 80 },
    ];
    const tabs = workTabs(items);
    expect(tabs.map((t) => [t.id, t.label])).toEqual([
      ["kind:Workshop", "Workshop"],
      ["pinned", "Pinned"],
      ["kind:Edit", "Edits"],
      ["kind:Design", "Design"],
    ]);
    // Workshop is default even though Edit is newer
    expect(defaultWorkTab(tabs)).toBe("kind:Workshop");
    // When an Edit is already open beside the chat, open on Edits
    expect(defaultWorkTab(tabs, items[0])).toBe("kind:Edit");
  });

  it("falls back to Edits when there are no Workshop sessions", () => {
    const tabs = workTabs([edit("e1", "Clip 1", 10)]);
    expect(tabs.map((t) => t.id)).toEqual(["kind:Edit"]);
    expect(defaultWorkTab(tabs)).toBe("kind:Edit");
  });
});

describe("WorkPicker", () => {
  it("opens on Workshop by default without showing Edits, and switches categories via the left rail", () => {
    const now = Date.now();
    mockItems = [
      edit("e1", "ChristmasGiftDiscount — Video 1", now - 60_000),
      edit("e2", "ChristmasGiftDiscount — Video 2", now - 120_000),
      session("s1", "ThemedBirthdayCafe", now - 86_400_000, true),
      session("s2", "KidsNeedToSwim", now - 172_800_000),
    ];
    const onPickWork = vi.fn();
    renderPicker("/", { onPickWork });

    const trigger = document.querySelector<HTMLButtonElement>('button[title="What this chat works on"]')!;
    act(() => trigger.click());

    // Default tab is Workshop: Workshop sessions are visible, Edits are NOT
    expect(document.body.textContent).toContain("ThemedBirthdayCafe");
    expect(document.body.textContent).toContain("KidsNeedToSwim");
    expect(document.body.textContent).not.toContain("ChristmasGiftDiscount — Video 1");

    // Left rail has Workshop, Pinned, Edits
    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.getAttribute("aria-label"))).toEqual(["Workshop", "Pinned", "Edits"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");

    // Switching to Pinned shows only pinned items
    act(() => tabs[1]!.click());
    expect(document.body.textContent).toContain("ThemedBirthdayCafe");
    expect(document.body.textContent).not.toContain("KidsNeedToSwim");

    // Switching to Edits shows Edits and hides Workshop
    act(() => tabs[2]!.click());
    expect(document.body.textContent).toContain("ChristmasGiftDiscount — Video 1");
    expect(document.body.textContent).toContain("ChristmasGiftDiscount — Video 2");
    expect(document.body.textContent).not.toContain("ThemedBirthdayCafe");

    // Picking an edit calls onPickWork and navigates
    const editItem = Array.from(document.querySelectorAll('[cmdk-item]')).find((el) => el.textContent?.includes("Video 2")) as HTMLElement;
    act(() => editItem.click());
    expect(onPickWork).toHaveBeenCalledWith("/editor/e2");
    expect(document.querySelector('[data-testid="path"]')?.textContent).toBe("/editor/e2");
  });

  it("offers a one-click jump without duplicating Pinned, and keeps Enter on inner buttons from triggering cmdk", () => {
    const now = Date.now();
    mockItems = [
      edit("e1", "ChristmasGiftDiscount — Video 1", now - 60_000),
      session("s1", "ThemedBirthdayCafe", now - 86_400_000, true),
    ];
    const onPickWork = vi.fn();
    renderPicker("/", { onPickWork });

    act(() => document.querySelector<HTMLButtonElement>('button[title="What this chat works on"]')!.click());

    // Enter on the Clear search button must not bubble to cmdk and pick the highlighted Workshop item
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Search Workshop"]')!;
    act(() => setInput(input, "Themed"));
    const clearBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!;
    const clearEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => clearBtn.dispatchEvent(clearEnter));
    expect(clearEnter.defaultPrevented).toBe(false);
    expect(onPickWork).not.toHaveBeenCalled();

    // Searching for an edit on Workshop jumps to Edits, and Enter on the jump button is not prevented by cmdk
    act(() => setInput(input, "Video 1"));
    expect(document.body.textContent).toContain("No matches in Workshop");
    const jump = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("Show 1 in Edits"))!;
    expect(jump).toBeTruthy();
    const jumpEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => jump.dispatchEvent(jumpEnter));
    expect(jumpEnter.defaultPrevented).toBe(false);

    act(() => jump.click());
    expect(document.body.textContent).toContain("ChristmasGiftDiscount — Video 1");

    // Searching for a pinned Workshop item from Edits shows only Workshop (not a duplicate Pinned button)
    const editsInput = document.querySelector<HTMLInputElement>('input[aria-label="Search Edits"]')!;
    act(() => setInput(editsInput, "Themed"));
    expect(document.body.textContent).toContain("Show 1 in Workshop");
    expect(document.body.textContent).not.toContain("Show 1 in Pinned");
  });

  it("caps unfiltered rows at 30 while still searching the full list", () => {
    const now = Date.now();
    mockItems = Array.from({ length: 35 }, (_, i) => session(`s${i + 1}`, `Session #${i + 1}`, now - i * 1000));
    renderPicker("/");

    act(() => document.querySelector<HTMLButtonElement>('button[title="What this chat works on"]')!.click());
    expect(document.querySelectorAll('[cmdk-item]').length).toBe(30);
    expect(document.body.textContent).toContain("Type to search 5 more");

    const input = document.querySelector<HTMLInputElement>('input[aria-label="Search Workshop"]')!;
    act(() => setInput(input, "Session #35"));
    expect(document.querySelectorAll('[cmdk-item]').length).toBe(1);
    expect(document.body.textContent).toContain("Session #35");
  });

  it("opens on the active Edit tab when beside an edit, and Something new clears it", () => {
    const now = Date.now();
    useChatMode.setState({ on: true, page: true, bare: false });
    mockItems = [
      edit("e1", "ChristmasGiftDiscount — Video 1", now - 60_000),
      session("s1", "ThemedBirthdayCafe", now - 86_400_000),
    ];
    const onSomethingNew = vi.fn();
    renderPicker("/editor/e1", { onSomethingNew });

    const trigger = document.querySelector<HTMLButtonElement>('button[title="What this chat works on"]')!;
    expect(trigger.textContent).toContain("ChristmasGiftDiscount — Video 1");
    act(() => trigger.click());

    const editsTab = document.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Edits"]')!;
    expect(editsTab.getAttribute("aria-selected")).toBe("true");
    expect(document.body.textContent).toContain("ChristmasGiftDiscount — Video 1");

    const newBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("Something new"))!;
    act(() => newBtn.click());
    expect(onSomethingNew).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="tablist"]')).toBeNull();
  });

  it("hides the left rail when only one category exists", () => {
    const now = Date.now();
    mockItems = [session("s1", "ThemedBirthdayCafe", now - 1000)];
    renderPicker("/");

    act(() => document.querySelector<HTMLButtonElement>('button[title="What this chat works on"]')!.click());
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    expect(document.body.textContent).toContain("ThemedBirthdayCafe");
  });
});
