// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { EditInsightPanel } from "./EditInsightPanel";
import { useAssistant } from "@/lib/assistant";
import type { EditorDraft } from "@/lib/editor";

vi.mock("@/lib/editor", () => ({
  checkDraft: async () => ({ saved: false, evidence: {
    revision: 3, current: false, at: 2, frameSeconds: [1], issues: 1, explanations: ["Picture repetition could not be checked."],
  } }),
  editInsight: async () => ({
    revision: 3, sources: 2, durationSeconds: 6, feedbackCount: 1, preferences: "Wide shots",
    review: { assetId: "render", n: 1 }, evidence: { current: false, at: 1, frameSeconds: [], issues: 0 },
  }),
}));

it("keeps old checks distinct and quotes the exact moment and selected layer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const draft = { rev: 3, timeline: { fps: 25 }, filed: { assetId: "render", n: 1 },
    view: { tracks: [{ items: [{ rec: 0, len: 100, label: "Title", track: "V2", key: "V2:0" }] }] } } as unknown as EditorDraft;
  const click = async (name: string) => act(async () => {
    const el = [...document.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === name || b.textContent === name);
    expect(el).toBeTruthy();
    el!.click();
  });
  try {
    await act(async () => root.render(<EditInsightPanel id="e" name="v1" draft={draft} dirty={false} url="/saved.mp4" />));
    await click("Edit details");
    expect(document.body.textContent).toContain("Previous render only");
    expect(document.querySelector("textarea")?.value).toBe("Wide shots");
    await click("Check render");
    expect(document.body.textContent).toContain("Picture repetition could not be checked.");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("could not be saved");
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "currentTime", { value: 2 });
    await click("Mark a point");
    await click("Select point in frame");
    const layer = document.querySelector("select")!;
    await act(async () => { layer.value = "V2:0"; layer.dispatchEvent(new Event("change", { bubbles: true })); });
    await click("Ask about this");
    const note = useAssistant.getState().quote!;
    expect(JSON.parse(note.slice(note.indexOf("{")))).toMatchObject({
      edit: "e", version: "v1", revision: 3, frame: 50, layer: "V2:0", point: { x: .5, y: .5 },
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
