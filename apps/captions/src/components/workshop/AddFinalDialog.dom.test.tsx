// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  uploadFinal: vi.fn(async () => ({ assetId: "a1" })),
  putFinal: vi.fn(async () => ({ linked: true })),
  link: vi.fn(async () => ({ linked: true as const })),
}));
const finals = {
  linked: true,
  libraryId: "lib",
  finalsId: "fin",
  upload: "all" as const,
  pieces: [
    { id: "d1", kind: "carousel" as const, title: "Carousel", linked: true, finalsIds: ["p1"] },
    { id: "d2", kind: "carousel" as const, title: "Would You Catch Them?", linked: false, finalsIds: [] },
  ],
};
vi.mock("@/lib/library", async (orig) => ({ ...(await orig<typeof import("@/lib/library")>()), uploadFinal: m.uploadFinal, linkPieceToSession: m.link }));
vi.mock("@/lib/workshop", async (orig) => ({ ...(await orig<typeof import("@/lib/workshop")>()), putFinal: m.putFinal, getSessionFinals: async () => finals }));
vi.mock("@/pages/library/Import", () => ({ sourceRowsHere: async () => [] }));
const { AddFinalDialog } = await import("./AddFinalDialog");

const byText = (sel: string, text: string) => [...document.body.querySelectorAll<HTMLElement>(sel)].find((el) => el.textContent?.includes(text));

it("in a project with several pieces: dropped files wait for their piece, and finals already sent can be moved", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  try {
    // what the button knew is old (no finals yet): the dialog reads the list again as it opens
    const old = { ...finals, pieces: finals.pieces.map((p) => ({ ...p, linked: false, finalsIds: [] })) };
    await act(async () => root.render(<AddFinalDialog ask={{ id: "s1", title: "Tiny Acrobatics", libraryId: "lib", finals: old }} onClose={() => {}} />));

    // finals sent to the wrong piece: moved to the other one
    await act(async () => byText("button", "Move finals")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    await act(async () => byText("[role=menuitem]", "Would You Catch Them?")!.click());
    expect(m.link).toHaveBeenCalledWith("s1", "p1", "d2");

    const input = document.body.querySelector<HTMLInputElement>("input[type=file]")!;
    Object.defineProperty(input, "files", { value: [new File(["x"], "2.png", { type: "image/png" }), new File(["x"], "1.png", { type: "image/png" })], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(byText("span", "2 files")).toBeTruthy();
    expect(m.uploadFinal).not.toHaveBeenCalled(); // nothing is sent on a guess

    await act(async () => byText("[role=group] button", "Would You Catch Them?")!.click());
    await vi.waitFor(() => expect(m.putFinal).toHaveBeenCalledTimes(2));
    expect(m.putFinal).toHaveBeenCalledWith("s1", "a1", expect.objectContaining({ docId: "d2" }));
  } finally {
    await act(async () => root.unmount());
  }
});
