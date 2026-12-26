// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { downloadText } from "@/lib/download";
import { ReferenceSection } from "./ReferenceSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/lib/download", () => ({ downloadText: vi.fn() }));
vi.mock("@/lib/auth", () => ({ useMe: () => ({ role: "admin", viewOnly: false }) }));
vi.mock("./workspace-pick", async original => ({
  ...await original<typeof import("./workspace-pick")>(),
  useSettingsWorkspace: () => ({ id: "one", many: false }), WorkspacePick: () => null,
}));

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("opens the original from the selected workspace and keeps live skills read-only", async () => {
  const hit = { id: "skill:steps", kind: "skill", title: "Steps", revision: 5 };
  const read = vi.fn(async (url: string) => Response.json(url.includes("skill") ?
    { ...hit, revisions: [5], text: "Hold through the landing." } : { hits: [hit], total: 1 }));
  vi.stubGlobal("fetch", read);
  vi.useFakeTimers();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<ReferenceSection />));
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(document.body.textContent).toContain("Steps");
    const open = Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Open");
    await act(async () => open!.click());
    expect(read).toHaveBeenLastCalledWith("/api/context/skill%3Asteps", expect.objectContaining({ method: "GET" }));
    const material = document.querySelector("textarea");
    expect(material?.value).toBe("Hold through the landing.");
    expect(material?.readOnly).toBe(true);
    const exportSkill = Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Export SKILL.md");
    await act(async () => exportSkill!.click());
    expect(read).toHaveBeenLastCalledWith("/api/context/skill%3Asteps?format=markdown&revision=5", expect.anything());
    expect(downloadText).toHaveBeenCalledWith("SKILL.md", "Hold through the landing.");
  } finally { act(() => root.unmount()); }
});

it("selects saved references for export and distinguishes a pointer from a saved original", async () => {
  const hit = { id: "original", kind: "reference", title: "Take", revision: 1 };
  vi.stubGlobal("fetch", async (url: string) => Response.json(
    url.includes("history=related") ? { history: { unavailable: ["missing"], related: { items: [{ title: "First note", id: "first", revision: 2, direct: true }] } } } :
    url.includes("/first?revision=2") ? { title: "First note", quote: "Watch the feet", revision: 2 } :
    url.includes("original") ?
    { ...hit, revisions: [1], source: "take.mp4", attachment: { state: "pointer", reason: "Only the path was supplied." } } :
    { hits: [hit], total: 1 }));
  vi.useFakeTimers();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<ReferenceSection />));
    await act(async () => vi.advanceTimersByTimeAsync(200));
    await act(async () => document.querySelector<HTMLInputElement>('[aria-label="Select Take"]')!.click());
    expect(document.body.textContent).toContain("Export selected (1)");
    const open = Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Open");
    await act(async () => open!.click());
    expect(document.body.textContent).toContain("Location only");
    expect(document.body.textContent).toContain("Only the path was supplied.");
    const click = (title: string) => act(async () => Array.from(document.querySelectorAll("button")).find(b => b.textContent === title)!.click());
    await click("Show related records");
    expect(document.body.textContent).toContain("Linked record or revision unavailable · missing");
    await click("First note · Linked");
    expect(document.body.textContent).toContain("Watch the feet");
    expect(document.body.textContent).toContain("Location only");
  } finally { act(() => root.unmount()); }
});

it("uses the same portable export for one saved revision and a selection", async () => {
  vi.useFakeTimers();
  const item = { id: "one", title: "Move", kind: "reference", revision: 2, revisions: [2,1], source: "camera.mov" };
  const requests: [string, string, string][] = [];
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (url.includes("/export")) {
      requests.push([url, options.method!, String(options.body)]);
      return Response.json([{ ...item, part_id: item.id }]);
    }
    return Response.json(url.includes("/one") ? item : { hits: [item], total: 1 });
  });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<ReferenceSection />));
    await act(async () => vi.advanceTimersByTimeAsync(200));
    const click = (title: string) => act(async () => Array.from(document.querySelectorAll("button")).find(b => b.textContent === title)!.click());
    await act(async () => document.querySelector<HTMLInputElement>('[aria-label="Select Move"]')!.click());
    await click("Export selected (1)");
    await click("Open");
    await click("Export saved revision");
    expect(requests).toEqual([
      ["/api/context/export", "POST", '["one"]'],
      ["/api/context/export?revision=2", "POST", '["one"]'],
    ]);
  } finally { act(() => root.unmount()); }
});
