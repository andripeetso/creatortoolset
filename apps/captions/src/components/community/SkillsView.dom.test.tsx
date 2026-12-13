// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { VIDEO_SKILLS } from "@contracts/video-skills";
import { useAuth } from "@/lib/auth";
import { SkillsView } from "./SkillsView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const skill = (id: string, name: string, place?: string) => ({ id, name, when: place ? "" : "Use for hooks", body: "x", on: true, createdAt: 1, updatedAt: 1, ...(place ? { place } : {}) });
vi.mock("@/lib/local-cache", () => ({
  useCachedLoad: () => ({ data: { skills: [skill("a", "Hooks"), skill("b", "Pacing", "editor.script"), skill("c", "Fact check", "workshop.review")], shared: [] }, error: null, refresh: async () => {} }),
}));

it("skills are one list, each tagged with where it is used, and a skill file dropped on it opens Add filled in", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  act(() => createRoot(host).render(<SkillsView />));
  expect([...host.querySelectorAll("h2")].map((h) => h.textContent)).toEqual(["Skills", "Built-in video skills"]);
  expect([...host.querySelectorAll('[data-slot="badge"]')].map((b) => b.textContent)).toEqual(["Assistant", "Editor", "Content Workshop checks"]);

  const file = new File(["---\nname: Faceless documentary\ndescription: Use for a narrated video.\n---\n\n# Faceless documentary\n\nThe narration is the clock."], "SKILL.md", { type: "text/markdown" });
  const e = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files: [file], items: [] } });
  // the file is read after the event
  await act(async () => {
    host.querySelector("h2")!.dispatchEvent(e);
    await new Promise((r) => setTimeout(r, 0));
  });

  expect(e.defaultPrevented).toBe(true);
  expect(document.querySelector<HTMLInputElement>('input[aria-label="Name"]')!.value).toBe("Faceless documentary");
  expect(document.querySelector('[aria-label="Tool"]')!.textContent).toBe("Assistant");
  expect(document.querySelector<HTMLInputElement>('input[aria-label="When to use it"]')!.value).toBe("Use for a narrated video.");
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Skill"]')!.value).toContain("The narration is the clock.");
});

it("opens the shipped instructions for editing and keeps video skills off unrelated tools", () => {
  useAuth.setState({ me: { username: "ada", role: "admin", cloud: false, off: [] } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(<SkillsView places={["editor.script"]} />));
  const edit = host.querySelector<HTMLButtonElement>('button[aria-label="Edit Online documentary"]')!;
  expect(host.querySelector('[aria-label="Turn Online documentary on or off"]')?.getAttribute("aria-checked")).toBe("true");
  act(() => edit.click());
  expect([...document.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="Editing"]')].at(-1)?.value).toBe(VIDEO_SKILLS.documentary.cut);
  expect([...document.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="Narration"]')].at(-1)?.value).toContain("voice_plan");
  act(() => root.render(<SkillsView places={["workshop.review"]} />));
  expect(host.textContent).not.toContain("Online documentary");
  act(() => root.unmount());
  host.remove();
});

it("offers an update to a matching personal skill in its current tool without saving it", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(<SkillsView />));
  const file = new File(["---\nname: Pacing\n---\n\nListen to each transition."], "Pacing.md", { type: "text/markdown" });
  const e = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files: [file], items: [] } });
  await act(async () => {
    host.querySelector("h2")!.dispatchEvent(e);
    await new Promise(r => setTimeout(r, 0));
  });
  expect(document.body.textContent).toContain("Save updates the existing skill.");
  expect([...document.querySelectorAll('[aria-label="Tool"]')].at(-1)?.textContent).toBe("Editor");
  expect([...document.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="Skill"]')].at(-1)?.value).toContain("Listen to each transition.");
  act(() => root.unmount());
});
