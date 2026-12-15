// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { VIDEO_SKILLS } from "@contracts/video-skills";
import { useAuth } from "@/lib/auth";
import { useWorkspace } from "@/lib/workspace";
import { SkillSuggestions, SkillHistory } from "./PersonalSkills";
import { SkillsView } from "./SkillsView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const skill = (id: string, name: string, place?: string) => ({ id, name, when: place ? "" : "Use for hooks", body: "x", on: true, createdAt: 1, updatedAt: 1, ...(place ? { place } : {}) });
vi.mock("@/lib/local-cache", () => ({
  useCachedLoad: (url: string | null) => ({ data: url === "/api/skills" ? { skills: [skill("a", "Hooks"), skill("b", "Pacing", "editor.script"), skill("c", "Fact check", "workshop.review")], shared: [] } : null, error: null, refresh: async () => {} }),
}));

it("offers suggestions only after opting in and can exclude an active personal skill without turning the skill off", async () => {
  useAuth.setState({ me: { username: "ada", role: "admin", cloud: false, off: [] } });
  const workspace = { id: "tiny", name: "Tiny Acrobatics", owner: "ada", audience: "", voice: "", cta: "", notes: "", createdAt: 1, updatedAt: 1 };
  useWorkspace.setState({ projects: [workspace], currentProjectId: "tiny" });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const hooks = { id: "a", name: "Hooks", when: "For reels", body: "Show the result.", on: true, createdAt: 1, updatedAt: 3 };
  const render = (enabled: boolean) => act(() => root.render(
    <SkillSuggestions skills={[hooks, { ...hooks, id: "b", name: "Hidden", projectIds: ["other"] }]} learning={{ tiny: { enabled, excluded: ["a"] } }} onChanged={async () => {}} />
  ));
  render(false);
  expect(host.textContent).toContain("Tiny Acrobatics");
  expect(host.textContent).not.toContain("Hooks");
  render(true);
  expect(host.textContent).not.toContain("Hidden");
  const option = host.querySelector<HTMLButtonElement>('[aria-label="Suggest updates to Hooks"]')!;
  expect(option.getAttribute("aria-checked")).toBe("false");
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ enabled: true, excluded: [] }));
  await act(async () => option.click());
  expect(fetch).toHaveBeenCalledWith("/api/skills/learning/tiny", expect.objectContaining({ method: "PUT", body: JSON.stringify({ skill: "a", excluded: false }) }));
  fetch.mockResolvedValueOnce(Response.json([{ ...hooks, body: "First version", updatedAt: 1, reason: "Revised opening" }]));
  await act(async () => root.render(<SkillHistory skill={hooks} onChanged={async () => {}} onClose={vi.fn()} />));
  const form = [...document.querySelectorAll("form")].find(f => f.textContent?.includes("First version"))!;
  expect(form.textContent).toContain("Revised opening");
  fetch.mockResolvedValueOnce(Response.json(hooks));
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(fetch).toHaveBeenCalledWith("/api/skills/a/restore", expect.objectContaining({ body: JSON.stringify({ revision: 1, expected: 3 }) }));
  fetch.mockRestore();
  act(() => { root.unmount(); useWorkspace.setState({ projects: [], currentProjectId: null }); });
  host.remove();
});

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

it("fills a plain file's usage on drop and file selection, keeping a line the creator typed", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(<SkillsView />));
  const file = new File(["# Online documentary\n\nCheck the sources."], "notes.md");
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(drop, "dataTransfer", { value: { types: ["Files"], files: [file], items: [] } });
  await act(async () => { host.querySelector("h2")!.dispatchEvent(drop); });
  const line = [...document.querySelectorAll<HTMLInputElement>('input[aria-label="When to use it"]')].at(-1)!;
  expect(line.value).toBe(VIDEO_SKILLS.documentary.when);
  const picker = line.closest("form")!.querySelector<HTMLInputElement>('input[type="file"]')!;
  const choose = async (next: File) => {
    Object.defineProperty(picker, "files", { value: [next], configurable: true });
    await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
  };
  let finish!: (value: string) => void;
  const slow = new File(["# Older"], "older.md");
  Object.defineProperty(slow, "text", { value: () => new Promise<string>(resolve => { finish = resolve; }) });
  await choose(slow);
  await choose(new File(["# Editing interviews\n\nKeep the question."], "notes.md"));
  await act(async () => { finish("# Older\nUse when editing an earlier draft."); });
  expect(line.value).toBe("Use for requests about Editing interviews.");
  expect(line.closest("form")!.querySelector("textarea")?.value).toContain("Keep the question.");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(line, "Only for interviews in the studio.");
    line.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await choose(file);
  expect(line.value).toBe("Only for interviews in the studio.");
  act(() => root.unmount());
  host.remove();
});

it("keeps a matching personal skill’s saved usage when the file has no description", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(<SkillsView />));
  const file = new File(["# Hooks\n\nUse when writing a general introduction."], "notes.md");
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(drop, "dataTransfer", { value: { types: ["Files"], files: [file], items: [] } });
  await act(async () => { host.querySelector("h2")!.dispatchEvent(drop); });
  expect([...document.querySelectorAll<HTMLInputElement>('input[aria-label="When to use it"]')].at(-1)?.value).toBe("Use for hooks");
  act(() => root.unmount());
  host.remove();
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
