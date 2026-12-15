// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { designFocus, matchesFocus } from "@/lib/design/focus";
import { SavedSlides } from "./SavedSlides";

vi.mock("@/lib/designs", () => ({
  getDesign: async () => ({ native: { at: 4500, frames: [
    { id: 3, w: 10, h: 10, name: "Slide" },
    { id: 7, w: 10, h: 10, name: "Slide", video: true },
  ] } }),
}));

it("plays a saved movie next to the script and opens the corresponding frame even with duplicate names", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MemoryRouter><SavedSlides id="carousel" /></MemoryRouter>));
    expect(host.querySelector("img")?.getAttribute("src")).toBe("/api/designs/carousel/native/frames/0?v=4500");
    await act(async () => host.querySelectorAll("button")[1]!.click());
    expect(host.querySelector("video")?.getAttribute("src")).toBe("/api/designs/carousel/native/frames/1/video?v=4500");
    const href = host.querySelector("a")!.getAttribute("href")!;
    expect(href).toBe("/design/carousel?frame=7");
    const focus = designFocus(new URL(href, "https://example.invalid").search)!;
    expect(matchesFocus("Slide", focus, 3)).toBe(false);
    expect(matchesFocus("Slide", focus, 7)).toBe(true);
  } finally { await act(async () => root.unmount()); }
});
