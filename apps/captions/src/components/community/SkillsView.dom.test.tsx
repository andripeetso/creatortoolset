// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SkillsView } from "./SkillsView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/local-cache", () => ({ useCachedLoad: () => ({ data: { skills: [], shared: [] }, error: null, refresh: async () => {} }) }));

it("each place is headed by a short name, and a skill file dropped on one opens its Add dialog filled in", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  act(() => createRoot(host).render(<SkillsView />));
  const titles = [...host.querySelectorAll("h2")].map((h) => h.textContent);
  expect(titles).toEqual(["Assistant", "Content Workshop writing", "Content Workshop checks", "Content Analyzer ideas", "Caption Studio lines", "Editor scripts"]);

  const file = new File(["---\nname: Faceless documentary\ndescription: Use for a narrated video.\n---\n\n# Faceless documentary\n\nThe narration is the clock."], "SKILL.md", { type: "text/markdown" });
  const e = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files: [file], items: [] } });
  // dropped on the Assistant's heading; the file is read after the event
  await act(async () => {
    host.querySelector("h2")!.dispatchEvent(e);
    await new Promise((r) => setTimeout(r, 0));
  });

  expect(e.defaultPrevented).toBe(true);
  expect(document.querySelector<HTMLInputElement>('input[aria-label="Name"]')!.value).toBe("Faceless documentary");
  expect(document.querySelector<HTMLInputElement>('input[aria-label="When to use it"]')!.value).toBe("Use for a narrated video.");
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Skill"]')!.value).toContain("The narration is the clock.");
});
