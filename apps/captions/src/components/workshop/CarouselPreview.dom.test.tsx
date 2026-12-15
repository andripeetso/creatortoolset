// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DocumentEditor } from "./DocumentEditor";
import * as workshop from "@/lib/workshop";
import type { LayoutHint } from "@/lib/carousel-preview";
import { resolveStyle } from "@/lib/carousel-style";

vi.mock("@/components/assistant/AiPicker", () => ({ AiPicker: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const doc = {
  id: "piece", sessionId: "session", kind: "carousel", title: "The walk",
  blocks: [{ id: "b1", text: "A new morning", author: "user" }, { id: "b2", text: "Take a walk", author: "user" }],
  frameworkIds: [], versions: [],
} as unknown as workshop.WorkshopDocument;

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
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Enlarge slide 2"]')!.click());
    expect(host.querySelector('[role=dialog] [aria-label="Slide 2 of 2"] mark')?.textContent).toBe("outside");
    expect(changed).toHaveBeenCalledTimes(1);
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
  const press = (label: string) => act(() => {
    [...host.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)?.trim() === label)!.click();
  });
  const colours = () => [...host.querySelectorAll<HTMLElement>(".live-slide")].map((el) => el.style.getPropertyValue("--accent"));
  localStorage.setItem("workshop.autoLayout", "0");
  try {
    await act(async () => root.render(<DocumentEditor doc={doc} locked={false} saving={false} onChange={changed} visualize onLayouts={async () => {}} />));
    for (const slide of host.querySelectorAll(".live-slide")) expect(slide.textContent).toContain("MOCKUP");
    const initial = colours();
    press("Shuffle");
    expect(colours()[0]).not.toBe(initial[0]);
    expect(colours()[0]).toBe(colours()[1]);
    expect(describe).not.toHaveBeenCalled();
    press("Undo style");
    expect(colours()).toEqual(initial);
    press("All slides");
    press("Describe");
    const input = host.querySelector<HTMLInputElement>('[aria-label="Describe the mockup style"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Sunset pink");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    press("Apply style");
    expect(describe.mock.calls[0]?.[2]).toBe("Sunset pink");
    press("Punch");
    expect(describe.mock.calls[0]?.[4].aborted).toBe(true);
    await act(async () => finish({ style: resolveStyle("Serif") }));
    expect(new Set(colours())).toEqual(new Set([resolveStyle("Punch").accent]));
    press("Image plan");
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
