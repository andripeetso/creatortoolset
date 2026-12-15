// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DocumentEditor } from "./DocumentEditor";
import { LiveSlide } from "./LiveSlide";
import * as workshop from "@/lib/workshop";
import type { LayoutHint } from "@/lib/carousel-preview";
import { contrast, resolveStyle } from "@/lib/carousel-style";

vi.mock("@/components/assistant/AiPicker", () => ({ AiPicker: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const doc = {
  id: "piece", sessionId: "session", kind: "carousel", title: "The walk",
  blocks: [{ id: "b1", text: "A new morning", author: "user" }, { id: "b2", text: "Take a walk", author: "user" }],
  frameworkIds: [], versions: [],
} as unknown as workshop.WorkshopDocument;

function press(host: HTMLElement, label: string) {
  act(() => {
    [...host.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)?.trim() === label)!.click();
  });
}

it("shows unsaved edits immediately and opens the same slide in Swipe without making a design", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const changed = vi.fn();
  try {
    await act(async () => root.render(<DocumentEditor doc={doc} locked={false} saving={false} onChange={changed} visualize aiAvailable={false} />));
    expect(host.querySelectorAll(".live-slide")).toHaveLength(2);
    expect(host.querySelector("[role=dialog]")).toBeNull();
    const field = host.querySelectorAll("textarea")[1]!;
    field.focus();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Go **outside**");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelectorAll(".live-copy")[1]!.textContent).toBe("Go outside");
    expect(document.activeElement).toBe(field);
    press(host, "Enlarge slide 2");
    press(host, "Image plan");
    expect(host.querySelector("[role=dialog]")?.textContent).toContain("3 / 3");
    press(host, "Live layouts");
    expect(host.querySelector("[role=dialog]")?.textContent).toContain("2 / 2");
    expect(host.querySelector('[role=dialog] [aria-label="Slide 2 of 2"] mark')?.textContent).toBe("outside");
    expect(changed).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("tries compact type before flagging excess copy and clears the warning after an edit", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (source: string) => act(async () => root.render(
    <LiveSlide source={source} sessionId="session" role="cover" number={1} count={1} theme="Paper" />,
  ));
  try {
    await render("");
    const copy = host.querySelector<HTMLElement>(".live-copy")!;
    // Simulate a frame that holds twice as much text in compact type.
    Object.defineProperties(copy, {
      clientHeight: { value: 100 },
      scrollHeight: { get: () => copy.textContent!.length * (copy.hasAttribute("data-compact") ? 1 : 2) },
    });
    await render("A".repeat(80));
    expect(copy.hasAttribute("data-compact")).toBe(true);
    expect(host.textContent).not.toContain("Too much text");
    await render("B".repeat(150));
    expect(copy.textContent).toBe("B".repeat(150));
    expect(host.textContent).toContain("Too much text");
    await render("Short");
    expect(host.textContent).not.toContain("Too much text");
    expect(copy.hasAttribute("data-compact")).toBe(false);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("badges each mockup, shuffles the whole deck locally and discards a superseded style request", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const changed = vi.fn();
  const describe = vi.spyOn(workshop, "describeCarouselStyle");
  let finish!: (result: Awaited<ReturnType<typeof workshop.describeCarouselStyle>>) => void;
  describe.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const colours = () => [...host.querySelectorAll<HTMLElement>(".live-slide")].map((el) => el.style.getPropertyValue("--accent"));
  localStorage.setItem("workshop.autoLayout", "0");
  try {
    await act(async () => root.render(<DocumentEditor doc={doc} locked={false} saving={false} onChange={changed} visualize onLayouts={async () => {}} />));
    for (const slide of host.querySelectorAll(".live-slide")) expect(slide.textContent).toContain("MOCKUP");
    const initial = colours();
    press(host, "Shuffle");
    expect(colours()[0]).not.toBe(initial[0]);
    expect(colours()[0]).toBe(colours()[1]);
    expect(describe).not.toHaveBeenCalled();
    press(host, "Undo style");
    expect(colours()).toEqual(initial);
    press(host, "All slides");
    press(host, "Describe");
    const input = host.querySelector<HTMLInputElement>('[aria-label="Describe the mockup style"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Sunset pink");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    press(host, "Apply style");
    expect(describe.mock.calls[0]?.[2]).toBe("Sunset pink");
    press(host, "Punch");
    expect(describe.mock.calls[0]?.[4].aborted).toBe(true);
    await act(async () => finish({ style: resolveStyle("Serif") }));
    expect(new Set(colours())).toEqual(new Set([resolveStyle("Punch").accent]));
    press(host, "Image plan");
    expect(host.querySelector('[role=dialog]')?.textContent?.match(/MOCKUP/g)?.length).toBeGreaterThan(2);
    expect(changed).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    describe.mockRestore();
    localStorage.removeItem("workshop.autoLayout");
    localStorage.removeItem("workshop.slideStyle");
  }
});

it("keeps a style request across views and chooses readable text on dark and accent slides", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const style = { ...resolveStyle("Serif"), paper: "#ffffff", ink: "#767676", accent: "#aaaaaa" };
  let finish!: () => void;
  const describe = vi.spyOn(workshop, "describeCarouselStyle").mockImplementationOnce(() =>
    new Promise((resolve) => { finish = () => resolve({ style }); }));
  localStorage.setItem("workshop.autoLayout", "0");
  try {
    await act(async () => root.render(<DocumentEditor doc={doc} locked={false} saving={false} onChange={() => {}} visualize onLayouts={async () => {}} />));
    press(host, "Describe");
    const input = host.querySelector<HTMLInputElement>("form input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Silver and grey");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    press(host, "Apply style");
    press(host, "All slides");
    press(host, "Swipe");
    expect(host.querySelector<HTMLInputElement>("[role=dialog] form input")?.value).toBe("Silver and grey");
    expect(describe.mock.calls[0]?.[4].aborted).toBe(false);
    await act(async () => finish());
    expect(describe).toHaveBeenCalledTimes(1);
    for (const slide of host.querySelectorAll<HTMLElement>(".live-slide")) {
      const colour = (name: string) => slide.style.getPropertyValue(name);
      expect(colour("--accent")).toBe(style.accent);
      expect(contrast(colour("--on-dark"), style.ink)).toBeGreaterThanOrEqual(4.5);
      const foreground = colour("--on-accent");
      expect(Math.max(contrast(style.accent, foreground), contrast(foreground, style.accent))).toBeGreaterThanOrEqual(4.5);
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    describe.mockRestore();
    localStorage.removeItem("workshop.autoLayout");
    localStorage.removeItem("workshop.slideStyle");
  }
});

it("pauses on a failed batch but automatically suggests layouts for the next edit", async () => {
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const suggest = vi.spyOn(workshop, "suggestCarouselLayouts").mockRejectedValueOnce(new Error("Unavailable"))
    .mockResolvedValueOnce({ hints: [{ layout: "center", phrase: "Next" }] });
  const render = (text: string) => act(async () => root.render(
    <DocumentEditor doc={{ ...doc, blocks: [{ ...doc.blocks[0]!, text }] }} locked={false}
      saving={false} onChange={() => {}} visualize onLayouts={async () => {}} />,
  ));
  try {
    await render("First draft");
    await act(async () => vi.advanceTimersByTime(1000));
    expect(host.textContent).toContain("Retry");
    await act(async () => vi.advanceTimersByTime(3000));
    expect(suggest).toHaveBeenCalledTimes(1);
    await render("Next draft");
    expect(host.textContent).not.toContain("Retry");
    await act(async () => vi.advanceTimersByTime(1000));
    expect(suggest.mock.calls[1]?.[2]).toEqual(["Next draft"]);
    expect(host.querySelector(".live-copy mark")?.textContent).toBe("Next");
  } finally {
    act(() => root.unmount());
    host.remove();
    suggest.mockRestore();
    vi.useRealTimers();
  }
});

it("coalesces changes, ignores stale hints and cancels the background pass when closed", async () => {
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let finish!: (result: { hints: LayoutHint[] }) => void;
  const suggest = vi.spyOn(workshop, "suggestCarouselLayouts").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const render = (text: string, visualize = true) => act(async () => root.render(
    <DocumentEditor doc={{ ...doc, blocks: [{ ...doc.blocks[0]!, text }, doc.blocks[1]!] }} locked={false}
      saving={false} onChange={() => {}} visualize={visualize} onLayouts={async () => {}} />,
  ));
  try {
    await render("First");
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(suggest.mock.calls[0]?.[2]).toEqual(["First", "Take a walk"]);
    await render("Second");
    await render("Third");
    await act(async () => finish({ hints: [{ layout: "center", phrase: "First" }, { layout: "poster", phrase: "walk" }] }));
    expect(host.querySelector(".live-copy")?.textContent).toBe("Third");
    expect(host.querySelector(".live-copy")?.getAttribute("data-layout")).toBe("poster");
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(suggest).toHaveBeenCalledTimes(2);
    expect(suggest.mock.calls[1]?.[2]).toEqual(["Third"]);
    await render("Third", false);
    expect(suggest.mock.calls[1]?.[4].aborted).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
    suggest.mockRestore();
    vi.useRealTimers();
  }
});
