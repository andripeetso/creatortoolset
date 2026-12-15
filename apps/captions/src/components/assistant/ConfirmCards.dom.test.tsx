// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AssistantConfirm } from "@contracts/assistant";
import { answerConfirm, undoSkillSave } from "@/lib/assistant";
import { undoable } from "@/lib/undo";
import { ConfirmCards } from "./ConfirmCards";

vi.mock("@/lib/assistant", () => ({ answerConfirm: vi.fn(async () => ({ ok: true, data: {} })), undoSkillSave: vi.fn() }));
vi.mock("@/lib/undo", () => ({ undoable: vi.fn() }));

it("opens a review with evidence and scope, sends only edited fields and offers undo after saving", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const draft = { name: "Opening", when: "For reels", body: "Show the landing." };
  const card: AssistantConfirm = {
    id: "draft", question: "Update Opening?", at: 1, status: "waiting", no: "Dismiss",
    skill: {
      draft, before: { ...draft, body: "Start on takeoff.", id: "skill", updatedAt: 1 },
      suggested: true, quotes: ["Show the landing first", "Start at the end"], scope: "Tiny Acrobatics", reason: "Open on the result.",
    },
  };
  act(() => root.render(<ConfirmCards confirms={[card]} onView={vi.fn()} />));
  expect(host.textContent).toContain("Review skill");
  expect(host.textContent).toContain("Dismiss");
  act(() => host.querySelector("button")!.click());
  expect(answerConfirm).not.toHaveBeenCalled();
  const form = document.querySelector("form")!;
  for (const text of ["Tiny Acrobatics", "Start on takeoff.", "Show the landing first", "Start at the end", "Open on the result."])
    expect(form.textContent).toContain(text);
  const area = form.querySelector("textarea")!;
  expect(area.value).toBe(draft.body);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Lead with a clear landing.");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(answerConfirm).toHaveBeenCalledWith("draft", true, { when: "For reels", body: "Lead with a clear landing." });
  expect(undoable).toHaveBeenCalledOnce();
  vi.mocked(undoable).mock.calls[0]![1]();
  expect(undoSkillSave).toHaveBeenCalledWith("draft");
  act(() => root.unmount());
  host.remove();
});
