// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ReferenceSection } from "./ReferenceSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
  } finally { act(() => root.unmount()); }
});
