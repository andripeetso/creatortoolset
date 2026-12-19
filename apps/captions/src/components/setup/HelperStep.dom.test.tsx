// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Computer } from "@/components/settings/StorageRows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const pc: Computer = {
  owner: "tinyacrobatics", id: "pc", name: "Video PC", online: true, createdAt: 1,
  report: { at: 1, drivers: [], homes: [], machine: { os: "linux", host: "studio", cpus: 8, memGb: 16 } },
  work: { v: 1, library: true, libraryOnly: true, steps: [] },
};
vi.mock("@/lib/providers", () => ({ useProviders: () => ({ data: { devices: [pc] } }) }));
vi.mock("@/lib/local-cache", () => ({ useCachedLoad: (path: string) => ({
  data: path === "/api/devices/worker-address" ? { url: "https://studio.example.com" } : { folders: [] },
}) }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ role: "member" }) }));
const { HelperSetup, workOf } = await import("./HelperStep");

it("offers the right command for this computer and the public release on this Mac", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<HelperSetup device="pc" version="1.2.3" />));
    expect(host.textContent).toContain("Media Library only");
    expect(host.textContent).toContain("Linux version unknown");
    expect(host.textContent).not.toMatch(/Test run|Update Creator Toolset/);
    const click = async (label: string) => act(async () => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === label)!.click());
    await click("Change work");
    expect(host.querySelector("pre")?.textContent).toContain("'change' 'https://studio.example.com' 'pc' 'editor'");
    await click("Match this Mac");
    expect(host.querySelector("pre")?.textContent).toContain("'update' 'https://studio.example.com' 'pc' 'keep' '1.2.3'");
    expect(host.textContent).toContain("Media Library only");
  } finally {
    await act(async () => root.unmount());
  }
});

it("recognizes speech and copy work even when the helper can list folders", () => {
  expect(workOf({ report: pc.report, kinds: ["transcribe", "helper-check", "copy", "folder-list"] })).toBe("transcripts");
  expect(workOf({ report: pc.report, kinds: ["helper-check", "copy", "folder-list"] })).toBe("copies");
});
